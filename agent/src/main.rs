//! `pocagi-agent` binary. Run it by hand; it never installs or autostarts.
//!
//! pocagi-agent --root DIR [--root DIR ...] [--audit-log FILE] [--ws 127.0.0.1:PORT]
//!              [--max-sessions N] [--no-stdio]
//!
//! Until lane C2's policy is wired in, the authorizer refuses every call
//! (`DenyAll`). Build with `--features test-util` and pass `--dev-allow-all`
//! for local development only.

use pocagi_agent::mcp::McpServer;
use pocagi_agent::ws::{bind_loopback, serve, StrictLocalGate};
use pocagi_agent::{Agent, Authorizer, Config, DenyAll};
use std::path::PathBuf;
use std::sync::Arc;

fn usage() -> ! {
    eprintln!("usage: pocagi-agent --root DIR [--root DIR ...] [--audit-log FILE] [--ws 127.0.0.1:PORT] [--max-sessions N] [--no-stdio]");
    std::process::exit(2)
}

fn default_audit_path() -> PathBuf {
    let base = std::env::var_os("XDG_STATE_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/state")))
        .or_else(|| std::env::var_os("LOCALAPPDATA").map(PathBuf::from))
        .unwrap_or_else(|| PathBuf::from("."));
    base.join("pocagi-agent").join("audit.jsonl")
}

fn main() {
    let mut roots = Vec::new();
    let mut audit = default_audit_path();
    let mut ws_addr = None;
    let mut max_sessions = 4;
    let mut stdio = true;
    let mut allow_all = false;
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        match a.as_str() {
            "--root" => roots.push(PathBuf::from(args.next().unwrap_or_else(|| usage()))),
            "--audit-log" => audit = PathBuf::from(args.next().unwrap_or_else(|| usage())),
            "--ws" => ws_addr = Some(args.next().unwrap_or_else(|| usage())),
            "--max-sessions" => max_sessions = args.next().and_then(|v| v.parse().ok()).unwrap_or_else(|| usage()),
            "--no-stdio" => stdio = false,
            "--dev-allow-all" => allow_all = true,
            _ => usage(),
        }
    }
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
        eprintln!("listening on ws://{}", listener.local_addr().unwrap());
        let s = server.clone();
        ws_thread = Some(std::thread::spawn(move || serve(listener, s, Arc::new(StrictLocalGate))));
    }
    if stdio {
        let stdin = std::io::stdin();
        let _ = pocagi_agent::stdio::serve(&server, stdin.lock(), std::io::stdout());
    }
    if let Some(t) = ws_thread {
        let _ = t.join();
    }
}
