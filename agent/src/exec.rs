//! `run_command`: one-shot commands with a timeout and an output cap, plus
//! process-tree killing shared with the shell sessions.

use crate::proto::CommandOutput;
use crate::registry::{Registry, ReserveError};
use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Kill `pid` and all of its descendants (and, on unix, its process group).
/// Best effort: a process that double-forks and escapes between our snapshot
/// and the kill can survive.
#[cfg(feature = "desktop")]
pub fn kill_tree(pid: u32) {
    use sysinfo::{Pid, ProcessesToUpdate, System};
    let mut sys = System::new();
    sys.refresh_processes(ProcessesToUpdate::All, true);
    let mut victims = vec![Pid::from_u32(pid)];
    let mut i = 0;
    while i < victims.len() {
        let parent = victims[i];
        for (p, proc_) in sys.processes() {
            if proc_.parent() == Some(parent) && !victims.contains(p) {
                victims.push(*p);
            }
        }
        i += 1;
    }
    #[cfg(unix)]
    unsafe {
        libc::kill(-(pid as i32), libc::SIGKILL);
    }
    for p in victims.iter().rev() {
        if let Some(proc_) = sys.process(*p) {
            proc_.kill();
        }
    }
}

/// The same without `sysinfo` (the Android build): descendants from `/proc`.
#[cfg(all(unix, not(feature = "desktop")))]
pub fn kill_tree(pid: u32) {
    let parents: Vec<(u32, u32)> = std::fs::read_dir("/proc")
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let child: u32 = e.file_name().to_str()?.parse().ok()?;
            let stat = std::fs::read_to_string(e.path().join("stat")).ok()?;
            // `pid (comm) state ppid ...`; comm may itself hold spaces or ')'.
            let ppid = stat.rsplit_once(')')?.1.split_whitespace().nth(1)?.parse().ok()?;
            Some((child, ppid))
        })
        .collect();
    let mut victims = vec![pid];
    let mut i = 0;
    while i < victims.len() {
        let parent = victims[i];
        for &(child, ppid) in &parents {
            if ppid == parent && !victims.contains(&child) {
                victims.push(child);
            }
        }
        i += 1;
    }
    // SAFETY: kill(2) takes no pointers. A pid of 0 or 1 is never passed.
    unsafe {
        if pid > 1 {
            libc::kill(-(pid as i32), libc::SIGKILL);
        }
        for &p in victims.iter().rev().filter(|p| **p > 1) {
            libc::kill(p as i32, libc::SIGKILL);
        }
    }
}

#[cfg(windows)]
fn shell_command(cmd: &str) -> Command {
    let mut c = Command::new("cmd");
    c.args(["/C", cmd]);
    c
}

#[cfg(not(windows))]
fn shell_command(cmd: &str) -> Command {
    let mut c = Command::new("sh");
    c.args(["-c", cmd]);
    c
}

#[derive(Debug)]
pub enum ExecError {
    Refused(ReserveError),
    Spawn(String),
}

impl std::fmt::Display for ExecError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ExecError::Refused(r) => write!(f, "{r}"),
            ExecError::Spawn(e) => write!(f, "spawn failed: {e}"),
        }
    }
}

/// Run `command` through the platform shell in `cwd`.
///
/// stdout and stderr are merged into one capped buffer. Exceeding `max_output`
/// kills the process tree and sets `truncated`; exceeding `timeout` kills it
/// and sets `timed_out`.
pub fn run_command(
    registry: &Arc<Registry>,
    command: &str,
    cwd: &Path,
    timeout: Duration,
    max_output: usize,
) -> Result<CommandOutput, ExecError> {
    let slot = registry.reserve().map_err(ExecError::Refused)?;
    let start = Instant::now();
    let mut cmd = shell_command(command);
    cmd.current_dir(cwd).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = cmd.spawn().map_err(|e| ExecError::Spawn(e.to_string()))?;
    let pid = child.id();
    slot.set_killer(move || kill_tree(pid));

    let buf = Arc::new(Mutex::new(Vec::<u8>::new()));
    let total = Arc::new(AtomicUsize::new(0));
    let capped = Arc::new(AtomicBool::new(false));
    let mut readers = Vec::new();
    let streams: [Box<dyn Read + Send>; 2] =
        [Box::new(child.stdout.take().unwrap()), Box::new(child.stderr.take().unwrap())];
    for mut s in streams {
        let (buf, total, capped) = (buf.clone(), total.clone(), capped.clone());
        readers.push(std::thread::spawn(move || {
            let mut chunk = [0u8; 8192];
            while let Ok(n) = s.read(&mut chunk) {
                if n == 0 {
                    break;
                }
                let before = total.fetch_add(n, Ordering::SeqCst);
                let room = max_output.saturating_sub(before);
                if room > 0 {
                    buf.lock().unwrap().extend_from_slice(&chunk[..n.min(room)]);
                }
                if before + n > max_output {
                    capped.store(true, Ordering::SeqCst);
                    // Keep draining only until the supervisor kills the tree.
                }
            }
        }));
    }

    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) => {}
            Err(_) => break None,
        }
        if capped.load(Ordering::SeqCst) {
            kill_tree(pid);
        } else if start.elapsed() >= timeout {
            timed_out = true;
            kill_tree(pid);
        }
        if capped.load(Ordering::SeqCst) || timed_out {
            let _ = child.kill();
            break child.wait().ok();
        }
        std::thread::sleep(Duration::from_millis(10));
    };
    // Sweep leftovers (e.g. a backgrounded child holding the pipes open) so
    // the reader threads always finish.
    kill_tree(pid);
    for r in readers {
        let _ = r.join();
    }
    drop(slot);
    let output = String::from_utf8_lossy(&buf.lock().unwrap()).into_owned();
    Ok(CommandOutput {
        exit_code: status.and_then(|s| s.code()),
        timed_out,
        truncated: capped.load(Ordering::SeqCst),
        output,
        duration_ms: start.elapsed().as_millis() as u64,
    })
}
