//! `pocagi-agent` binary. Run it by hand; it never installs or autostarts.
//!
//! pocagi-agent --root DIR [--root DIR ...] [--audit-log FILE] [--ws 127.0.0.1:PORT]
//!              [--allow-origin ORIGIN ...] [--state-dir DIR] [--show-token]
//!              [--max-sessions N] [--no-stdio]
//!
//! Until lane C2's policy is wired in, the authorizer refuses every call
//! (`DenyAll`). Build with `--features test-util` and pass `--dev-allow-all`
//! for local development only.

use pocagi_agent::mcp::McpServer;
use pocagi_agent::net::browser::BrowserGate;
use pocagi_agent::net::secret::{load_or_create, Token};
use pocagi_agent::ws::{bind_loopback, serve};
use pocagi_agent::{Agent, Authorizer, Config, DenyAll};
use std::path::PathBuf;
use std::sync::Arc;

fn usage() -> ! {
    eprintln!("usage: pocagi-agent --root DIR [--root DIR ...] [--audit-log FILE] [--ws 127.0.0.1:PORT] [--allow-origin ORIGIN ...] [--state-dir DIR] [--max-sessions N] [--no-stdio]");
    eprintln!("       pocagi-agent [--state-dir DIR] --show-token");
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
            _ => usage(),
        }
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
    if roots.is_empty() {
        usage();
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
    let mut cfg = Config::new(roots, audit);
    cfg.max_sessions = max_sessions;
    let agent = match Agent::new(cfg, authz) {
        Ok(a) => Arc::new(a),
        Err(e) => {
            eprintln!("cannot start: {e}");
            std::process::exit(1)
        }
    };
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
}
