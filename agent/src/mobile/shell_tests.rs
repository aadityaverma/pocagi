//! The companion's side of the shell, against a fake one.

use super::*;
use crate::keyguard::TestGuard;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

#[derive(Default)]
struct Fake {
    ran: Mutex<Vec<(String, u64, usize)>>,
    reply: Mutex<String>,
    down: AtomicBool,
    /// Block in `run` until killed.
    hang: AtomicBool,
    killed: AtomicUsize,
    /// `kill_all` gets no confirmation.
    deaf: AtomicBool,
}

impl CommandShell for Fake {
    fn connected(&self) -> bool {
        !self.down.load(Ordering::SeqCst)
    }
    fn run(&self, command: &str, timeout_ms: u64, max_output: usize) -> Result<CommandOutput, String> {
        let kills = self.killed.load(Ordering::SeqCst);
        lock(&self.ran).push((command.into(), timeout_ms, max_output));
        let start = Instant::now();
        while self.hang.load(Ordering::SeqCst) && self.killed.load(Ordering::SeqCst) == kills {
            assert!(start.elapsed() < Duration::from_secs(10), "never killed");
            std::thread::sleep(Duration::from_millis(5));
        }
        if self.killed.load(Ordering::SeqCst) != kills {
            return Err("killed".into());
        }
        parse_result(&lock(&self.reply))
    }
    fn kill_all(&self) -> bool {
        self.killed.fetch_add(1, Ordering::SeqCst);
        !self.deaf.load(Ordering::SeqCst)
    }
}

fn rig() -> (tempfile::TempDir, Arc<Mobile>, Arc<Fake>) {
    let d = tempfile::tempdir().unwrap();
    let fake = Arc::new(Fake { reply: Mutex::new("0 0 0\nhello\n".into()), ..Fake::default() });
    let m = Mobile::open(d.path(), "", Arc::new(TestGuard(1))).unwrap().with_shell(fake.clone());
    (d, Arc::new(m), fake)
}

fn queue(m: &Mobile, command: &str) -> String {
    m.request_command(command, None).unwrap()["id"].as_str().unwrap().into()
}

fn ran(f: &Fake) -> usize {
    lock(&f.ran).len()
}

fn audit(m: &Mobile) -> Vec<AuditEntry> {
    AuditLog::read_all(m.state_dir.join("audit.jsonl")).unwrap()
}

#[test]
fn a_shell_command_is_sent_only_after_approval_and_recorded() {
    let (_d, m, f) = rig();
    let asked = m.request_command("ls -l | wc -l", None).unwrap();
    assert_eq!(asked["shell"], true);
    assert_eq!(ran(&f), 0);
    let out = m.approve(asked["id"].as_str().unwrap()).unwrap();
    assert_eq!(out["output"], "hello\n");
    assert_eq!(lock(&f.ran)[0], ("ls -l | wc -l".to_string(), 30_000, 65536));
    let log = audit(&m);
    let done = log.iter().find(|e| e.tool == "shell.done").unwrap();
    assert!(done.summary.starts_with("6 bytes out: ls -l | wc -l"), "{}", done.summary);
    assert_eq!(done.exit_code, Some(0));
    assert!(log.iter().any(|e| e.tool == "shell.run"));
}

#[test]
fn nothing_is_sent_without_a_grant_or_after_it_is_revoked() {
    let (_d, m, f) = rig();
    let stranger = SigningKey::from_bytes(&[9; 32]).verifying_key().to_bytes();
    assert!(m.request_from(stranger, "id", None).unwrap_err().contains("unpaired"));

    let grant = |role| {
        let mut spec = GrantSpec::new(stranger, role);
        spec.folders = vec![m.sandbox.clone()];
        m.console.add_grant(spec, "test").unwrap();
        m.save_grants().unwrap();
    };
    grant(Role::Viewer);
    assert!(m.request_from(stranger, "id", None).is_err(), "viewers have no shell");
    grant(Role::Operator);
    let id = m.request_from(stranger, "id", None).unwrap()["id"].as_str().unwrap().to_string();
    m.revoke(&peer_to_hex(&stranger)).unwrap();
    assert!(m.approve(&id).is_err());
    assert_eq!(ran(&f), 0);

    grant(Role::Operator);
    let id = m.request_from(stranger, "id", None).unwrap()["id"].as_str().unwrap().to_string();
    m.approve(&id).unwrap();
    assert_eq!(ran(&f), 1);
    assert!(audit(&m).iter().any(|e| e.tool == "shell.done" && e.peer.id == peer_to_hex(&stranger)));
}

#[test]
fn a_changed_grant_means_nothing_is_sent() {
    let (d, m, f) = rig();
    let id = queue(&m, "id");
    let state = d.path().join("agent/state.json");
    let text = std::fs::read_to_string(&state).unwrap();
    std::fs::write(&state, text.replace("false", "true ")).unwrap();
    assert!(m.approve(&id).unwrap_err().contains("refusing everything"));
    assert!(m.request_command("id", None).is_err());
    assert_eq!(ran(&f), 0);
    assert!(f.killed.load(Ordering::SeqCst) > 0, "the shell is ended too");
}

#[test]
fn the_kill_switch_stops_a_running_shell_command() {
    let (_d, m, f) = rig();
    f.hang.store(true, Ordering::SeqCst);
    let id = queue(&m, "sleep 100");
    let other = queue(&m, "id");
    let runner = {
        let m = m.clone();
        std::thread::spawn(move || m.approve(&id))
    };
    while ran(&f) == 0 {
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(m.approve(&other).unwrap_err().contains("already running"));
    m.stop().unwrap();
    let out = runner.join().unwrap().unwrap();
    assert_eq!(out["output"], "stopped");
    assert_eq!(out["exit_code"], Value::Null);
    assert!(m.request_command("id", None).is_err());
    assert_eq!(ran(&f), 1);
    assert!(audit(&m).iter().any(|e| e.tool == "shell.done"));
}

#[test]
fn a_shell_that_does_not_confirm_the_kill_is_reported() {
    let (_d, m, f) = rig();
    f.deaf.store(true, Ordering::SeqCst);
    assert!(m.stop().unwrap_err().contains("Force stop"));
    assert_eq!(m.status()["stopped"], true);
    assert!(audit(&m).iter().any(|e| e.tool == "shell.kill_unconfirmed"));
}

#[test]
fn the_output_cap_holds_whatever_the_shell_says() {
    let (_d, m, f) = rig();
    // 3-byte characters, so the cap falls inside one.
    *lock(&f.reply) = format!("- 1 0\n{}", "\u{20ac}".repeat(30_000));
    let out = m.approve(&queue(&m, "yes")).unwrap();
    assert_eq!(out["output"].as_str().unwrap().len(), 65535);
    assert_eq!((out["truncated"].as_bool(), out["timed_out"].as_bool()), (Some(true), Some(true)));
}

#[test]
fn a_failed_run_is_recorded() {
    let (_d, m, f) = rig();
    *lock(&f.reply) = "!the shell app stopped".into();
    assert_eq!(m.approve(&queue(&m, "id")).unwrap_err(), "the shell app stopped");
    assert!(audit(&m).iter().any(|e| e.tool == "shell.failed"));
}

#[test]
fn what_was_approved_decides_where_it_runs() {
    let (_d, m, f) = rig();
    // Asked for the shell; it is gone by approval: not run as a file command.
    let id = queue(&m, "write x y");
    f.down.store(true, Ordering::SeqCst);
    assert!(m.approve(&id).unwrap_err().contains("not connected"));
    assert!(!m.sandbox.join("x").exists());
    // Without the shell app the built-ins answer, and say so.
    let asked = m.request_command("write x y", None).unwrap();
    assert_eq!(asked["shell"], false);
    f.down.store(false, Ordering::SeqCst);
    m.approve(asked["id"].as_str().unwrap()).unwrap();
    assert!(m.sandbox.join("x").exists());
    assert_eq!(ran(&f), 0);
}

#[test]
fn a_waiting_request_keeps_the_target_it_was_shown_with() {
    let (_d, m, f) = rig();
    let id = queue(&m, "rm x");
    f.down.store(true, Ordering::SeqCst);
    assert!(m.request_command("rm x", None).unwrap_err().contains("deny that first"));
    assert_eq!(m.pending()[0]["shell"], true);
    m.deny(&id).unwrap();
    assert_eq!(m.request_command("rm x", None).unwrap()["shell"], false);
}

#[test]
fn a_reply_that_makes_no_sense_is_an_error() {
    for bad in ["", "0 0 0", "x 0 0\n", "0 2 0\n", "0 0\n"] {
        assert!(parse_result(bad).is_err(), "{bad:?}");
    }
}
