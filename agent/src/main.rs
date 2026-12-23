//! `pocagi-agent` binary. Run it by hand; it never installs or autostarts.
//!
//! pocagi-agent --root DIR [--root DIR ...] [--audit-log FILE] [--ws 127.0.0.1:PORT]
//!              [--allow-origin ORIGIN ...] [--state-dir DIR] [--show-token]
//!              [--max-sessions N] [--no-stdio]
//!              [--seed --release-key HEX [--rotation-key HEX] [--min-build STAMP] [--origin URL]
//!               [--room NAME] [--broker URL ...] [--stun HOST:PORT|none]]
//!     pocagi-agent [--state-dir DIR] --grant-seeding | --revoke-seeding | --pause-all | --resume
//!
//! Seeding releases to browser peers needs both `--seed` and the owner's
//! grant (`--grant-seeding`); `--pause-all` stops it, and the shells of that
//! process. A seeding agent keeps running after stdin closes, until killed.
//!
//! Until lane C2's policy is wired in, the authorizer refuses every call
//! (`DenyAll`). Build with `--features test-util` and pass `--dev-allow-all`
//! for local development only.

use pocagi_agent::audit::AuditLog;
use pocagi_agent::carrier::mqtt::{MqttBroker, Rendezvous, DEFAULT_BROKERS};
use pocagi_agent::carrier::rtc::default_ip;
use pocagi_agent::carrier::switches::{Change, Switches};
use pocagi_agent::carrier::trystero::{Identity, Room, APP_ID, DEFAULT_ROOM};
use pocagi_agent::carrier::{Carrier, CarrierConfig, DEFAULT_STUN};
use pocagi_agent::mcp::McpServer;
use pocagi_agent::net::link::check_url;
use pocagi_agent::policy::{Policy, PolicyConfig, SystemClock};
use pocagi_agent::seed::http::{HttpsOrigin, DEFAULT_BASE};
use pocagi_agent::seed::manifest::ReleaseKey;
use pocagi_agent::seed::store::ChunkStore;
use pocagi_agent::seed::{SeedConfig, Seeder, UploadSlots};
use pocagi_agent::net::browser::BrowserGate;
use pocagi_agent::net::secret::{load_or_create, Token};
use pocagi_agent::ws::{bind_loopback, serve};
use pocagi_agent::{Agent, Authorizer, Config, DenyAll};
use std::path::PathBuf;
use std::sync::Arc;

fn usage() -> ! {
    eprintln!("usage: pocagi-agent --root DIR [--root DIR ...] [--audit-log FILE] [--ws 127.0.0.1:PORT] [--allow-origin ORIGIN ...] [--state-dir DIR] [--max-sessions N] [--no-stdio]");
    eprintln!("       seeding: --seed --release-key HEX [--rotation-key HEX] [--min-build STAMP] [--origin URL] [--room NAME] [--broker URL ...] [--stun HOST:PORT|none]");
    eprintln!("       pocagi-agent [--state-dir DIR] --show-token | --grant-seeding | --revoke-seeding | --pause-all | --resume");
    std::process::exit(2)
}

fn default_state_dir() -> PathBuf {
    let base = std::env::var_os("XDG_STATE_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/state")))
        .or_else(|| std::env::var_os("LOCALAPPDATA").map(PathBuf::from))
        .unwrap_or_else(|| PathBuf::from("."));
    base.join("pocagi-agent")
}

#[derive(Default)]
struct Seeding {
    release_keys: Vec<String>,
    rotation_keys: Vec<String>,
    min_build: Option<String>,
    origin: Option<String>,
    room: Option<String>,
    brokers: Vec<String>,
    stun: Option<String>,
}

fn fail(what: impl std::fmt::Display) -> ! {
    eprintln!("{what}");
    std::process::exit(2)
}

/// The seeding thread, and the only holder of its owner console. It follows the
/// switch files; "pause all" also stops the agent's shells.
fn seed(opts: Seeding, state_dir: PathBuf, audit: PathBuf, agent: Option<Arc<Agent>>) -> std::thread::JoinHandle<()> {
    let keys = |list: &[String]| list.iter().map(|k| ReleaseKey::from_hex(k).unwrap_or_else(|e| fail(e))).collect::<Vec<_>>();
    let release = keys(&opts.release_keys);
    if release.is_empty() {
        fail("--seed needs at least one --release-key (the pinned release public key)");
    }
    let rotation = keys(&opts.rotation_keys);
    let origin = HttpsOrigin::new(opts.origin.as_deref().unwrap_or(DEFAULT_BASE)).unwrap_or_else(|e| fail(e));
    let room = Room::new(APP_ID, opts.room.as_deref().unwrap_or(DEFAULT_ROOM));
    let urls = if opts.brokers.is_empty() { DEFAULT_BROKERS.map(String::from).to_vec() } else { opts.brokers };
    if let Some(e) = urls.iter().find_map(|u| check_url(u).err()) {
        fail(e);
    }
    let stun = Some(opts.stun.unwrap_or_else(|| DEFAULT_STUN.into())).filter(|s| s != "none");
    let store = ChunkStore::open(state_dir.join("seed")).unwrap_or_else(|e| fail(format!("seed store: {e}")));
    let audit = Arc::new(AuditLog::open(audit).unwrap_or_else(|e| fail(format!("audit log: {e}"))));
    let min_build = opts.min_build;
    // Its own thread: the carrier and the seeder are single-threaded.
    std::thread::spawn(move || {
        // Takes a few thousand key generations, so not on the main thread.
        let me = Identity::answering();
        let topics = vec![room.root_topic(), room.peer_topic(&me.peer_id)];
        let brokers: Vec<MqttBroker> = urls.iter().filter_map(|u| MqttBroker::new(u, topics.clone()).ok()).collect();
        let (engine, owner) = Policy::new(PolicyConfig::default(), Arc::new(SystemClock));
        let mut switches = Switches::new(&state_dir);
        eprintln!("seeding: room {:?}, peer {}; off until --grant-seeding", room.room_id, me.peer_id);
        let mut cfg = SeedConfig::new(release);
        cfg.enabled = true;
        cfg.rotation_keys = rotation;
        cfg.min_build = min_build;
        let seeder = Seeder::new(cfg, store, engine, audit, UploadSlots::default());
        let rendezvous = brokers.into_iter().map(|b| Box::new(b) as Box<dyn Rendezvous>).collect();
        let carrier_cfg = CarrierConfig { room, ip: default_ip(), stun };
        let mut carrier = Carrier::new(carrier_cfg, me, rendezvous, seeder).with_origin(Arc::new(origin));
        carrier.run(|| {
            match (switches.apply(&owner), &agent) {
                (Some(Change::Paused), Some(a)) => drop(a.pause_all("owner")),
                (Some(Change::Resumed), Some(a)) => a.resume("owner"),
                _ => {}
            }
            true
        });
    })
}

fn main() {
    let mut roots = Vec::new();
    let mut audit = None;
    let mut state_dir = default_state_dir();
    let mut origins = Vec::new();
    let mut show_token = false;
    let mut ws_addr = None;
    let mut max_sessions = 4;
    let mut stdio = true;
    let mut allow_all = false;
    let mut seeding = false;
    let mut seed_opts = Seeding::default();
    let mut switch: Option<String> = None;
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        match a.as_str() {
            "--root" => roots.push(PathBuf::from(args.next().unwrap_or_else(|| usage()))),
            "--audit-log" => audit = Some(PathBuf::from(args.next().unwrap_or_else(|| usage()))),
            "--state-dir" => state_dir = PathBuf::from(args.next().unwrap_or_else(|| usage())),
            "--allow-origin" => origins.push(args.next().unwrap_or_else(|| usage())),
            "--show-token" => show_token = true,
            "--ws" => ws_addr = Some(args.next().unwrap_or_else(|| usage())),
            "--max-sessions" => max_sessions = args.next().and_then(|v| v.parse().ok()).unwrap_or_else(|| usage()),
            "--no-stdio" => stdio = false,
            "--dev-allow-all" => allow_all = true,
            "--seed" => seeding = true,
            "--release-key" => seed_opts.release_keys.push(args.next().unwrap_or_else(|| usage())),
            "--rotation-key" => seed_opts.rotation_keys.push(args.next().unwrap_or_else(|| usage())),
            "--min-build" => seed_opts.min_build = Some(args.next().unwrap_or_else(|| usage())),
            "--origin" => seed_opts.origin = Some(args.next().unwrap_or_else(|| usage())),
            "--room" => seed_opts.room = Some(args.next().unwrap_or_else(|| usage())),
            "--broker" => seed_opts.brokers.push(args.next().unwrap_or_else(|| usage())),
            "--stun" => seed_opts.stun = Some(args.next().unwrap_or_else(|| usage())),
            "--grant-seeding" | "--revoke-seeding" | "--pause-all" | "--resume" => switch = Some(a),
            _ => usage(),
        }
    }
    if let Some(s) = switch {
        let done = match s.as_str() {
            "--grant-seeding" => Switches::set_grant(&state_dir, true),
            "--revoke-seeding" => Switches::set_grant(&state_dir, false),
            "--pause-all" => Switches::set_paused(&state_dir, true),
            _ => Switches::set_paused(&state_dir, false),
        };
        if let Err(e) = done {
            fail(format!("{s}: {e}"));
        }
        eprintln!("{s}: done. A running agent follows within a second.");
        return;
    }
    let token_path = state_dir.join("ws-token");
    let token = || {
        let secret = load_or_create(&token_path).unwrap_or_else(|e| {
            eprintln!("token: {e}");
            std::process::exit(1)
        });
        Token::from_secret(&secret)
    };
    if show_token {
        // Only on request, and only to stdout: never to a log.
        println!("{}", token().reveal_to_owner());
        return;
    }
    let audit = audit.unwrap_or_else(|| state_dir.join("audit.jsonl"));
    // Seeding alone needs no folders: then there is no tool server at all.
    if roots.is_empty() {
        if !seeding || ws_addr.is_some() {
            usage();
        }
        let _ = seed(seed_opts, state_dir, audit, None).join();
        return;
    }
    let authz: Arc<dyn Authorizer> = if allow_all {
        #[cfg(feature = "test-util")]
        {
            eprintln!("WARNING: --dev-allow-all: every call is authorised");
            Arc::new(pocagi_agent::AllowAll)
        }
        #[cfg(not(feature = "test-util"))]
        {
            eprintln!("--dev-allow-all needs a build with --features test-util");
            std::process::exit(2)
        }
    } else {
        Arc::new(DenyAll)
    };
    let mut cfg = Config::new(roots, audit.clone());
    cfg.max_sessions = max_sessions;
    let agent = match Agent::new(cfg, authz) {
        Ok(a) => Arc::new(a),
        Err(e) => {
            eprintln!("cannot start: {e}");
            std::process::exit(1)
        }
    };
    let seed_thread = seeding.then(|| seed(seed_opts, state_dir.clone(), audit, Some(agent.clone())));
    let server = McpServer::new(agent);
    let mut ws_thread = None;
    if let Some(addr) = ws_addr {
        let addr = addr.parse().unwrap_or_else(|_| usage());
        let listener = bind_loopback(addr).unwrap_or_else(|e| {
            eprintln!("{e}");
            std::process::exit(1)
        });
        let mut gate = BrowserGate::new(token());
        for o in &origins {
            gate = gate.allow_origin(o).unwrap_or_else(|e| {
                eprintln!("{e}");
                std::process::exit(2)
            });
        }
        eprintln!("listening on ws://{}", listener.local_addr().unwrap());
        eprintln!("print the access token with --show-token (stored in {})", token_path.display());
        let s = server.clone();
        ws_thread = Some(std::thread::spawn(move || serve(listener, s, Arc::new(gate))));
    }
    if stdio {
        let stdin = std::io::stdin();
        let _ = pocagi_agent::stdio::serve(&server, stdin.lock(), std::io::stdout());
    }
    if let Some(t) = ws_thread {
        let _ = t.join();
    }
    if let Some(t) = seed_thread {
        let _ = t.join();
    }
}
