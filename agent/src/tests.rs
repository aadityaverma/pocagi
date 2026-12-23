//! Behavioural tests. Only harmless commands (echo, sleep, cat, head) in temp dirs.

use crate::audit::AuditLog;
use crate::mcp::McpServer;
use crate::proto::{AuditEntry, Decision, Peer};
use crate::*;
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::{Duration, Instant};

struct Fix {
    dir: tempfile::TempDir,
    agent: Arc<Agent>,
    peer: Peer,
}

fn fix_with(authz: Arc<dyn Authorizer>, tweak: impl FnOnce(&mut Config)) -> Fix {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("root");
    std::fs::create_dir(&root).unwrap();
    let mut cfg = Config::new(vec![root], dir.path().join("audit/audit.jsonl"));
    cfg.shell = Some("/bin/sh".into());
    tweak(&mut cfg);
    let agent = Arc::new(Agent::new(cfg, authz).unwrap());
    Fix { dir, agent, peer: Peer::new("test", "test peer") }
}
fn fix() -> Fix {
    fix_with(Arc::new(AllowAll), |_| {})
}
impl Fix {
    fn call(&self, tool: &str, args: Value) -> crate::proto::ToolResult {
        self.agent.call(&self.peer, tool, &args)
    }
    fn audit(&self) -> Vec<AuditEntry> {
        AuditLog::read_all(self.agent.audit_path()).unwrap()
    }
    fn open_shell(&self) -> u64 {
        let r = self.call("shell.open", json!({}));
        assert!(!r.is_error, "{:?}", r.content);
        r.content["session"].as_u64().unwrap()
    }
    fn read_until(&self, id: u64, needle: &str) -> String {
        let mut all = String::new();
        let end = Instant::now() + Duration::from_secs(10);
        while Instant::now() < end && !all.contains(needle) {
            let r = self.call("shell.read", json!({"session": id, "wait_ms": 200}));
            all.push_str(r.content["data"].as_str().unwrap_or(""));
        }
        all
    }
}

#[test]
fn shell_opens_and_streams() {
    let f = fix();
    let id = f.open_shell();
    assert!(!f.call("shell.write", json!({"session": id, "data": "echo hello-pocagi; pwd\n"})).is_error);
    let out = f.read_until(id, "hello-pocagi");
    assert!(out.contains("hello-pocagi"), "got {out:?}");
    // starts in the allowed folder
    let root = f.agent.jail().roots()[0].display().to_string();
    let out2 = if out.contains(&root) { out } else { f.read_until(id, &root) };
    assert!(out2.contains(&root), "cwd not in root: {out2:?}");
    assert!(!f.call("shell.kill", json!({"session": id})).is_error);
    assert!(f.call("shell.read", json!({"session": id})).is_error); // gone
}

#[test]
fn shell_is_private_to_its_peer() {
    let f = fix();
    let id = f.open_shell();
    let other = Peer::new("other", "other");
    let r = f.agent.call(&other, "shell.write", &json!({"session": id, "data": "echo x\n"}));
    assert!(r.is_error);
    f.call("shell.kill", json!({"session": id}));
}

#[cfg(unix)]
fn alive(pid: i32) -> bool {
    unsafe { libc::kill(pid, 0) == 0 }
}

#[cfg(unix)]
#[test]
fn timeout_kills_process_tree() {
    let f = fix();
    let t = Instant::now();
    // Background grandchild prints its pid, then both sleep.
    let r = f.call("run_command", json!({"command": "sleep 30 & echo $!; wait", "timeout_secs": 0.5}));
    assert!(t.elapsed() < Duration::from_secs(8));
    assert_eq!(r.content["timed_out"], json!(true));
    let pid: i32 = r.content["output"].as_str().unwrap().trim().parse().unwrap();
    std::thread::sleep(Duration::from_millis(200));
    // A killed child may linger as a zombie of init for a moment; poll briefly.
    let end = Instant::now() + Duration::from_secs(3);
    while alive(pid) && Instant::now() < end {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(!alive(pid), "grandchild {pid} survived timeout");
}

#[test]
fn command_ok_and_exit_code() {
    let f = fix();
    let r = f.call("run_command", json!({"command": "echo hi; exit 3"}));
    assert_eq!(r.content["exit_code"], json!(3));
    assert_eq!(r.content["output"].as_str().unwrap().trim(), "hi");
    assert_eq!(r.content["timed_out"], json!(false));
}

#[test]
fn output_cap_holds() {
    let f = fix_with(Arc::new(AllowAll), |c| c.max_output_bytes = 1000);
    let r = f.call("run_command", json!({"command": "head -c 500000 /dev/zero | tr '\\0' a; sleep 30", "timeout_secs": 20}));
    assert_eq!(r.content["truncated"], json!(true));
    assert_eq!(r.content["timed_out"], json!(false));
    assert!(r.content["output"].as_str().unwrap().len() <= 1000);
    assert!(r.content["duration_ms"].as_u64().unwrap() < 10_000);
}

#[test]
fn shell_buffer_is_capped() {
    let f = fix_with(Arc::new(AllowAll), |c| c.max_output_bytes = 2000);
    let id = f.open_shell();
    f.call("shell.write", json!({"session": id, "data": "head -c 100000 /dev/zero | tr '\\0' b; echo DONE-MARK\n"}));
    std::thread::sleep(Duration::from_millis(1500));
    let r = f.call("shell.read", json!({"session": id, "wait_ms": 500}));
    assert!(r.content["data"].as_str().unwrap().len() <= 2000);
    assert!(r.content["dropped_bytes"].as_u64().unwrap() > 0);
    f.call("shell.kill", json!({"session": id}));
}

#[test]
fn jail_refuses_dotdot_absolute_and_symlink() {
    let f = fix();
    let root = f.agent.jail().roots()[0].clone();
    std::fs::write(f.dir.path().join("secret.txt"), "top secret").unwrap();
    assert!(!f.call("write_file", json!({"path": "ok.txt", "content": "fine"})).is_error);
    assert_eq!(f.call("read_file", json!({"path": "ok.txt"})).content["content"], json!("fine"));

    let dd = f.call("read_file", json!({"path": "../secret.txt"}));
    assert!(dd.is_error && dd.content["error"].as_str().unwrap().contains("'..'"));
    let abs = f.call("read_file", json!({"path": f.dir.path().join("secret.txt").to_str().unwrap()}));
    assert!(abs.is_error && abs.content["error"].as_str().unwrap().contains("outside"));
    assert!(f.call("write_file", json!({"path": "/tmp/pocagi-should-not-exist", "content": "x"})).is_error);
    assert!(f.call("list_dir", json!({"path": "/"})).is_error);
    assert!(f.call("shell.open", json!({"cwd": "/"})).is_error);
    assert!(f.call("run_command", json!({"command": "echo no", "cwd": "../"})).is_error);

    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(f.dir.path(), root.join("out")).unwrap();
        for tool_args in [
            ("read_file", json!({"path": "out/secret.txt"})),
            ("list_dir", json!({"path": "out"})),
            ("write_file", json!({"path": "out/new.txt", "content": "x"})),
        ] {
            let r = f.call(tool_args.0, tool_args.1);
            assert!(r.is_error, "{} through symlink should fail", tool_args.0);
        }
        assert!(!f.dir.path().join("new.txt").exists());
    }
}

#[test]
fn list_dir_works() {
    let f = fix();
    f.call("write_file", json!({"path": "sub/a.txt", "content": "a", "create_dirs": true}));
    let r = f.call("list_dir", json!({"path": "sub"}));
    assert_eq!(r.content["entries"][0]["name"], json!("a.txt"));
}

#[test]
fn audit_entries_are_written() {
    let f = fix();
    f.call("system_info", json!({}));
    f.call("run_command", json!({"command": "echo audited; exit 2"}));
    f.call("read_file", json!({"path": "../nope"}));
    let id = f.open_shell();
    f.call("shell.kill", json!({"session": id}));
    let a = f.audit();
    let cmd = a.iter().find(|e| e.tool == "run_command").unwrap();
    assert_eq!(cmd.peer.id, "test");
    assert_eq!(cmd.exit_code, Some(2));
    assert_eq!(cmd.decision, Decision::Allow);
    assert!(cmd.summary.contains("audited") && cmd.cwd.is_some());
    let bad = a.iter().find(|e| e.tool == "read_file").unwrap();
    assert!(matches!(bad.decision, Decision::Deny { .. }));
    assert!(a.iter().any(|e| e.tool == "system_info"));
    assert!(a.iter().any(|e| e.tool == "shell.exit"));
    // append-only: a second agent on the same file keeps earlier lines
    let n = a.len();
    f.call("system_info", json!({}));
    assert_eq!(f.audit().len(), n + 1);
}

#[test]
fn denied_calls_are_refused_and_audited() {
    let f = fix_with(Arc::new(DenyAll), |_| {});
    let r = f.call("run_command", json!({"command": "echo should-not-run"}));
    assert!(r.is_error);
    let a = f.audit();
    assert!(matches!(a[0].decision, Decision::Deny { .. }));
    assert_eq!(a[0].exit_code, None);
}

#[test]
fn authorizer_sees_resolved_paths() {
    struct Spy(std::sync::Mutex<Vec<Value>>);
    impl Authorizer for Spy {
        fn check(&self, _: &Peer, _: &str, args: &Value) -> Decision {
            self.0.lock().unwrap().push(args.clone());
            Decision::Allow
        }
    }
    let spy = Arc::new(Spy(Default::default()));
    let f = fix_with(spy.clone(), |_| {});
    f.call("read_file", json!({"path": "x.txt"}));
    let seen = spy.0.lock().unwrap()[0]["path"].as_str().unwrap().to_string();
    assert!(std::path::Path::new(&seen).is_absolute() && seen.ends_with("x.txt"));
}

#[test]
fn pause_all_kills_sessions_and_refuses_new() {
    let f = fix();
    let a = f.open_shell();
    let b = f.open_shell();
    f.call("shell.write", json!({"session": a, "data": "sleep 30\n"}));
    // a long command in another thread
    let agent = f.agent.clone();
    let peer = f.peer.clone();
    let h = std::thread::spawn(move || agent.call(&peer, "run_command", &json!({"command": "sleep 30", "timeout_secs": 60})));
    std::thread::sleep(Duration::from_millis(500));
    assert_eq!(f.agent.pause_all("test-ui"), 3);
    let t = Instant::now();
    let r = h.join().unwrap();
    assert!(t.elapsed() < Duration::from_secs(10), "running command was not killed");
    assert!(r.content["output"].is_string() || r.is_error);
    assert!(f.agent.is_paused());
    for tool in ["shell.open", "run_command", "system_info"] {
        let r = f.call(tool, json!({"command": "echo x"}));
        assert!(r.is_error && r.content["error"].as_str().unwrap().contains("paused"), "{tool}");
    }
    assert!(f.call("shell.read", json!({"session": b})).is_error);
    f.agent.resume("test-ui");
    assert!(!f.call("system_info", json!({})).is_error);
    let id = f.open_shell();
    f.call("shell.kill", json!({"session": id}));
    let log = f.audit();
    assert!(log.iter().any(|e| e.tool == "pause_all") && log.iter().any(|e| e.tool == "resume"));
}

#[test]
fn concurrent_session_limit() {
    let f = fix_with(Arc::new(AllowAll), |c| c.max_sessions = 2);
    let a = f.open_shell();
    let b = f.open_shell();
    let r = f.call("shell.open", json!({}));
    assert!(r.is_error && r.content["error"].as_str().unwrap().contains("limit"));
    assert!(f.call("run_command", json!({"command": "echo x"})).is_error);
    f.call("shell.kill", json!({"session": a}));
    assert!(!f.call("run_command", json!({"command": "echo x"})).is_error);
    f.call("shell.kill", json!({"session": b}));
}

#[test]
fn mcp_initialize_list_call() {
    let f = fix();
    let s = McpServer::new(f.agent.clone());
    let r = s.handle(&f.peer, &json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}})).unwrap();
    assert_eq!(r["result"]["serverInfo"]["name"], json!("pocagi-agent"));
    assert!(s.handle(&f.peer, &json!({"jsonrpc":"2.0","method":"notifications/initialized"})).is_none());
    let r = s.handle(&f.peer, &json!({"jsonrpc":"2.0","id":2,"method":"tools/list"})).unwrap();
    assert_eq!(r["result"]["tools"].as_array().unwrap().len(), crate::agent::TOOLS.len());
    let r = s.handle(&f.peer, &json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"run_command","arguments":{"command":"echo mcp"}}})).unwrap();
    assert_eq!(r["result"]["isError"], json!(false));
    assert_eq!(r["result"]["structuredContent"]["output"].as_str().unwrap().trim(), "mcp");
}

#[test]
fn stdio_transport_roundtrip() {
    let f = fix();
    let s = McpServer::new(f.agent.clone());
    let input = "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}\nnot json\n";
    let mut out = Vec::new();
    stdio::serve(&s, input.as_bytes(), &mut out).unwrap();
    let lines: Vec<&str> = std::str::from_utf8(&out).unwrap().lines().collect();
    assert_eq!(lines.len(), 2);
    assert!(lines[1].contains("-32700"));
}

#[test]
fn ws_refuses_non_loopback_bind() {
    assert!(ws::bind_loopback("0.0.0.0:0".parse().unwrap()).is_err());
    assert!(ws::bind_loopback("192.168.1.10:0".parse().unwrap()).is_err());
    assert!(ws::bind_loopback("[::]:0".parse().unwrap()).is_err());
    assert!(ws::bind_loopback("127.0.0.1:0".parse().unwrap()).is_ok());
}

#[test]
fn ws_roundtrip_and_origin_refused() {
    let f = fix();
    let s = McpServer::new(f.agent.clone());
    let l = ws::bind_loopback("127.0.0.1:0".parse().unwrap()).unwrap();
    let addr = l.local_addr().unwrap();
    std::thread::spawn(move || ws::serve(l, s, Arc::new(ws::StrictLocalGate)));

    let (mut c, _) = tungstenite::connect(format!("ws://{addr}")).unwrap();
    c.send(tungstenite::Message::text(json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"system_info","arguments":{}}}).to_string())).unwrap();
    let reply: Value = serde_json::from_str(c.read().unwrap().to_text().unwrap()).unwrap();
    assert_eq!(reply["result"]["isError"], json!(false));
    assert!(f.audit().iter().any(|e| e.tool == "system_info" && e.peer.id.starts_with("ws:127.0.0.1")));

    use tungstenite::client::IntoClientRequest;
    let mut req = format!("ws://{addr}").into_client_request().unwrap();
    req.headers_mut().insert("Origin", "https://evil.example".parse().unwrap());
    assert!(tungstenite::connect(req).is_err());
}
