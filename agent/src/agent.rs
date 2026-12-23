//! The agent: tool dispatch, authorization, limits, audit.
//!
//! Every call takes the same path: paused? -> jail-resolve paths ->
//! [`Authorizer::check`] -> run -> audit. Denials and refusals are audited too.

use crate::audit::{now_ms, AuditLog};
use crate::authorizer::Authorizer;
use crate::exec;
use crate::jail::Jail;
use crate::proto::{AuditEntry, Decision, Peer, ToolResult};
use crate::registry::Registry;
use crate::shell::{Closed, ShellError, ShellManager};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Debug, Clone)]
pub struct Config {
    /// Allowed folders (the jail). Must exist.
    pub roots: Vec<PathBuf>,
    pub audit_path: PathBuf,
    /// Max concurrent shells + running commands.
    pub max_sessions: usize,
    pub default_timeout: Duration,
    pub max_timeout: Duration,
    /// Cap for `run_command` output and per-shell unread buffer.
    pub max_output_bytes: usize,
    pub max_file_bytes: usize,
    /// Override the PTY shell program (default `$SHELL`, `/bin/sh`, or `%COMSPEC%`).
    pub shell: Option<String>,
}

impl Config {
    pub fn new(roots: Vec<PathBuf>, audit_path: PathBuf) -> Config {
        Config {
            roots,
            audit_path,
            max_sessions: 4,
            default_timeout: Duration::from_secs(30),
            max_timeout: Duration::from_secs(300),
            max_output_bytes: 1 << 20,
            max_file_bytes: 4 << 20,
            shell: None,
        }
    }
}

pub struct Agent {
    cfg: Config,
    jail: Jail,
    audit: AuditLog,
    authz: Arc<dyn Authorizer>,
    registry: Arc<Registry>,
    shells: ShellManager,
    owners: Mutex<HashMap<u64, String>>,
}

impl Agent {
    pub fn new(cfg: Config, authz: Arc<dyn Authorizer>) -> std::io::Result<Agent> {
        let jail = Jail::new(cfg.roots.clone())?;
        let audit = AuditLog::open(&cfg.audit_path)?;
        let registry = Registry::new(cfg.max_sessions);
        let shells = ShellManager::new(registry.clone(), cfg.max_output_bytes, cfg.shell.clone());
        Ok(Agent { cfg, jail, audit, authz, registry, shells, owners: Mutex::new(HashMap::new()) })
    }

    pub fn jail(&self) -> &Jail {
        &self.jail
    }
    pub fn audit_path(&self) -> &std::path::Path {
        self.audit.path()
    }
    pub fn is_paused(&self) -> bool {
        self.registry.is_paused()
    }

    /// Kill switch: kill every shell and running command, refuse new ones
    /// until [`Agent::resume`]. Returns the number of processes killed.
    pub fn pause_all(&self, who: &str) -> usize {
        let n = self.registry.pause_all();
        let closed = self.shells.forget_all();
        for (id, c) in &closed {
            let owner = self.owners.lock().unwrap().remove(id).unwrap_or_default();
            self.log_exit(&owner, c);
        }
        self.log_system(who, "pause_all", format!("killed {n}"));
        n
    }

    pub fn resume(&self, who: &str) {
        self.registry.resume();
        self.log_system(who, "resume", String::new());
    }

    fn log_system(&self, who: &str, tool: &str, summary: String) {
        let _ = self.audit.append(&AuditEntry {
            ts_ms: now_ms(),
            peer: Peer::new(who, who),
            tool: tool.into(),
            summary,
            cwd: None,
            decision: Decision::Allow,
            exit_code: None,
            duration_ms: 0,
        });
    }

    /// Record a connection or message a transport turned away. `reason` must
    /// not contain secrets or message contents.
    pub fn audit_refusal(&self, who: &str, tool: &str, reason: &str) {
        let _ = self.audit.append(&AuditEntry {
            ts_ms: now_ms(),
            peer: Peer::new(who, who),
            tool: tool.into(),
            summary: String::new(),
            cwd: None,
            decision: Decision::deny(reason),
            exit_code: None,
            duration_ms: 0,
        });
    }

    fn log_exit(&self, owner: &str, c: &Closed) {
        let _ = self.audit.append(&AuditEntry {
            ts_ms: now_ms(),
            peer: Peer::new(owner, owner),
            tool: "shell.exit".into(),
            summary: String::new(),
            cwd: Some(c.cwd.clone()),
            decision: Decision::Allow,
            exit_code: c.exit_code,
            duration_ms: c.duration_ms,
        });
    }

    /// Execute one tool call on behalf of `peer`.
    pub fn call(&self, peer: &Peer, tool: &str, args: &Value) -> ToolResult {
        let start = Instant::now();
        let mut cwd: Option<String> = None;
        let mut exit_code: Option<i32> = None;
        let mut decision = Decision::Allow;
        let result = self.run(peer, tool, args, &mut cwd, &mut exit_code, &mut decision);
        let entry = AuditEntry {
            ts_ms: now_ms(),
            peer: peer.clone(),
            tool: tool.to_string(),
            summary: summarize(tool, args),
            cwd,
            decision,
            exit_code,
            duration_ms: start.elapsed().as_millis() as u64,
        };
        if let Err(e) = self.audit.append(&entry) {
            return ToolResult::err(format!("audit log write failed: {e}"));
        }
        result
    }

    fn run(
        &self,
        peer: &Peer,
        tool: &str,
        args: &Value,
        cwd: &mut Option<String>,
        exit_code: &mut Option<i32>,
        decision: &mut Decision,
    ) -> ToolResult {
        macro_rules! deny {
            ($reason:expr) => {{
                let r: String = $reason;
                *decision = Decision::deny(r.clone());
                return ToolResult::err(r);
            }};
        }
        if !TOOLS.contains(&tool) {
            deny!(format!("unknown tool: {tool}"));
        }
        if self.registry.is_paused() {
            deny!("agent is paused (kill switch engaged)".to_string());
        }
        // Resolve paths through the jail; hand the resolved form to the authorizer.
        let mut checked = args.clone();
        let mut path: Option<PathBuf> = None;
        match tool {
            "shell.open" | "run_command" => match self.jail.resolve_dir(str_arg(args, "cwd")) {
                Ok(p) => {
                    *cwd = Some(p.display().to_string());
                    checked["cwd"] = json!(p.display().to_string());
                    path = Some(p);
                }
                Err(e) => deny!(format!("cwd refused: {e}")),
            },
            "read_file" | "write_file" | "list_dir" => {
                let Some(raw) = str_arg(args, "path") else { return ToolResult::err("missing 'path'") };
                match self.jail.resolve(raw) {
                    Ok(p) => {
                        *cwd = p.parent().map(|d| d.display().to_string());
                        checked["path"] = json!(p.display().to_string());
                        path = Some(p);
                    }
                    Err(e) => deny!(format!("path refused: {e}")),
                }
            }
            _ => {}
        }
        if let d @ Decision::Deny { .. } = self.authz.check(peer, tool, &checked) {
            let reason = match &d {
                Decision::Deny { reason } => reason.clone(),
                _ => unreachable!(),
            };
            *decision = d;
            return ToolResult::err(format!("denied: {reason}"));
        }
        // Re-check after a possibly long approval wait.
        if self.registry.is_paused() {
            deny!("agent is paused (kill switch engaged)".to_string());
        }

        match tool {
            "system_info" => ToolResult::ok(self.system_info()),
            "list_dir" => self.list_dir(&path.unwrap()),
            "read_file" => self.read_file(&path.unwrap()),
            "write_file" => self.write_file(&path.unwrap(), args),
            "run_command" => {
                let Some(command) = str_arg(args, "command") else { return ToolResult::err("missing 'command'") };
                let secs = args.get("timeout_secs").and_then(Value::as_f64).unwrap_or(self.cfg.default_timeout.as_secs_f64());
                let timeout = Duration::from_secs_f64(secs.clamp(0.05, self.cfg.max_timeout.as_secs_f64()));
                match exec::run_command(&self.registry, command, &path.unwrap(), timeout, self.cfg.max_output_bytes) {
                    Ok(out) => {
                        *exit_code = out.exit_code;
                        ToolResult { is_error: out.exit_code != Some(0), content: serde_json::to_value(out).unwrap() }
                    }
                    Err(e) => ToolResult::err(e.to_string()),
                }
            }
            "shell.open" => match self.shells.open(&path.unwrap()) {
                Ok(id) => {
                    self.owners.lock().unwrap().insert(id, peer.id.clone());
                    ToolResult::ok(json!({ "session": id }))
                }
                Err(e) => ToolResult::err(e.to_string()),
            },
            "shell.write" | "shell.read" | "shell.kill" => {
                let Some(id) = args.get("session").and_then(Value::as_u64) else {
                    return ToolResult::err("missing 'session'");
                };
                if self.owners.lock().unwrap().get(&id) != Some(&peer.id) {
                    return ToolResult::err(ShellError::NoSuchSession.to_string());
                }
                self.shell_op(tool, id, args, exit_code)
            }
            _ => unreachable!(),
        }
    }

    fn shell_op(&self, tool: &str, id: u64, args: &Value, exit_code: &mut Option<i32>) -> ToolResult {
        let owner = self.owners.lock().unwrap().get(&id).cloned().unwrap_or_default();
        match tool {
            "shell.write" => {
                let data = str_arg(args, "data").unwrap_or("");
                match self.shells.write(id, data) {
                    Ok(()) => ToolResult::ok(json!({ "written": data.len() })),
                    Err(e) => ToolResult::err(e.to_string()),
                }
            }
            "shell.read" => {
                let wait = args.get("wait_ms").and_then(Value::as_u64).unwrap_or(200).min(10_000);
                match self.shells.read(id, Duration::from_millis(wait)) {
                    Ok((r, closed)) => {
                        if let Some(c) = closed {
                            self.owners.lock().unwrap().remove(&id);
                            self.log_exit(&owner, &c);
                            *exit_code = c.exit_code;
                        }
                        ToolResult::ok(serde_json::to_value(r).unwrap())
                    }
                    Err(e) => ToolResult::err(e.to_string()),
                }
            }
            _ => match self.shells.kill(id) {
                Ok(c) => {
                    self.owners.lock().unwrap().remove(&id);
                    self.log_exit(&owner, &c);
                    *exit_code = c.exit_code;
                    ToolResult::ok(json!({ "killed": true, "exit_code": c.exit_code }))
                }
                Err(e) => ToolResult::err(e.to_string()),
            },
        }
    }

    fn system_info(&self) -> Value {
        use sysinfo::System;
        let mut sys = System::new();
        sys.refresh_memory();
        json!({
            "agent_version": env!("CARGO_PKG_VERSION"),
            "os": System::name(),
            "os_version": System::os_version(),
            "kernel": System::kernel_version(),
            "hostname": System::host_name(),
            "arch": std::env::consts::ARCH,
            "cpus": std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1),
            "memory_total": sys.total_memory(),
            "memory_available": sys.available_memory(),
            "allowed_roots": self.jail.roots().iter().map(|r| r.display().to_string()).collect::<Vec<_>>(),
            "max_sessions": self.cfg.max_sessions,
            "active_sessions": self.registry.active_count(),
            "paused": self.registry.is_paused(),
        })
    }

    fn list_dir(&self, p: &std::path::Path) -> ToolResult {
        let rd = match std::fs::read_dir(p) {
            Ok(r) => r,
            Err(e) => return ToolResult::err(e.to_string()),
        };
        let mut entries: Vec<Value> = rd
            .filter_map(Result::ok)
            .map(|e| {
                let md = e.metadata().ok();
                let kind = match md.as_ref().map(|m| m.file_type()) {
                    Some(t) if t.is_symlink() => "symlink",
                    Some(t) if t.is_dir() => "dir",
                    Some(_) => "file",
                    None => "unknown",
                };
                json!({ "name": e.file_name().to_string_lossy(), "type": kind, "size": md.map(|m| m.len()) })
            })
            .collect();
        entries.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
        ToolResult::ok(json!({ "entries": entries }))
    }

    fn read_file(&self, p: &std::path::Path) -> ToolResult {
        use std::io::Read;
        let f = match std::fs::File::open(p) {
            Ok(f) => f,
            Err(e) => return ToolResult::err(e.to_string()),
        };
        let cap = self.cfg.max_file_bytes;
        let mut buf = Vec::new();
        if let Err(e) = f.take(cap as u64 + 1).read_to_end(&mut buf) {
            return ToolResult::err(e.to_string());
        }
        let truncated = buf.len() > cap;
        buf.truncate(cap);
        ToolResult::ok(json!({ "content": String::from_utf8_lossy(&buf), "truncated": truncated }))
    }

    fn write_file(&self, p: &std::path::Path, args: &Value) -> ToolResult {
        let Some(content) = str_arg(args, "content") else { return ToolResult::err("missing 'content'") };
        if content.len() > self.cfg.max_file_bytes {
            return ToolResult::err(format!("content exceeds {} bytes", self.cfg.max_file_bytes));
        }
        if args.get("create_dirs").and_then(Value::as_bool).unwrap_or(false) {
            if let Some(parent) = p.parent() {
                if let Err(e) = std::fs::create_dir_all(parent) {
                    return ToolResult::err(e.to_string());
                }
            }
        }
        match std::fs::write(p, content) {
            Ok(()) => ToolResult::ok(json!({ "written": content.len() })),
            Err(e) => ToolResult::err(e.to_string()),
        }
    }
}

pub const TOOLS: &[&str] = &[
    "system_info", "list_dir", "read_file", "write_file", "run_command",
    "shell.open", "shell.write", "shell.read", "shell.kill",
];

fn str_arg<'a>(args: &'a Value, k: &str) -> Option<&'a str> {
    args.get(k).and_then(Value::as_str)
}

/// Bounded summary for the audit log. File bodies are never logged.
fn summarize(tool: &str, args: &Value) -> String {
    let clip = |s: &str| -> String { s.chars().take(200).collect() };
    match tool {
        "run_command" => clip(str_arg(args, "command").unwrap_or("")),
        "read_file" | "list_dir" => clip(str_arg(args, "path").unwrap_or("")),
        "write_file" => format!("{} ({} bytes)", clip(str_arg(args, "path").unwrap_or("")), str_arg(args, "content").map_or(0, str::len)),
        "shell.write" => format!("session {} ({} bytes)", args["session"], str_arg(args, "data").map_or(0, str::len)),
        "shell.read" | "shell.kill" => format!("session {}", args["session"]),
        _ => String::new(),
    }
}

/// JSON Schema descriptions for MCP `tools/list`.
pub fn tool_definitions() -> Value {
    let obj = |props: Value, req: &[&str]| json!({ "type": "object", "properties": props, "required": req });
    json!([
        { "name": "system_info", "description": "OS, CPU, memory, allowed folders and agent state.", "inputSchema": obj(json!({}), &[]) },
        { "name": "list_dir", "description": "List a directory inside the allowed folders.", "inputSchema": obj(json!({"path": {"type":"string"}}), &["path"]) },
        { "name": "read_file", "description": "Read a text file inside the allowed folders (size-capped).", "inputSchema": obj(json!({"path": {"type":"string"}}), &["path"]) },
        { "name": "write_file", "description": "Write a text file inside the allowed folders.", "inputSchema": obj(json!({"path": {"type":"string"}, "content": {"type":"string"}, "create_dirs": {"type":"boolean"}}), &["path","content"]) },
        { "name": "run_command", "description": "Run one command with a timeout and output cap. The folder jail only sets the starting directory; it does not confine the command.", "inputSchema": obj(json!({"command": {"type":"string"}, "cwd": {"type":"string"}, "timeout_secs": {"type":"number"}, "why": {"type":"string"}}), &["command"]) },
        { "name": "shell.open", "description": "Open an interactive PTY shell in an allowed folder. Returns a session id.", "inputSchema": obj(json!({"cwd": {"type":"string"}}), &[]) },
        { "name": "shell.write", "description": "Send input (keystrokes) to a shell session.", "inputSchema": obj(json!({"session": {"type":"integer"}, "data": {"type":"string"}}), &["session","data"]) },
        { "name": "shell.read", "description": "Read output produced since the last read; waits up to wait_ms.", "inputSchema": obj(json!({"session": {"type":"integer"}, "wait_ms": {"type":"integer"}}), &["session"]) },
        { "name": "shell.kill", "description": "Kill a shell session and its process tree.", "inputSchema": obj(json!({"session": {"type":"integer"}}), &["session"]) }
    ])
}
