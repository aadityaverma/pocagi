//! PTY shell sessions (`portable-pty`). Output is streamed by a reader thread
//! into a bounded buffer; callers long-poll it with [`ShellManager::read`].

use crate::exec::kill_tree;
use crate::proto::ShellRead;
use crate::registry::{Registry, ReserveError, Slot};
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

#[derive(Default)]
struct Buf {
    data: VecDeque<u8>,
    dropped: u64,
    eof: bool,
}

struct Session {
    buf: Arc<(Mutex<Buf>, Condvar)>,
    writer: Mutex<Box<dyn Write + Send>>,
    child: Mutex<Box<dyn Child + Send + Sync>>,
    _master: Mutex<Box<dyn MasterPty + Send>>,
    _slot: Slot,
    pid: Option<u32>,
    opened: Instant,
    cwd: String,
}

/// Info about a finished session, for the audit log.
#[derive(Debug, Clone)]
pub struct Closed {
    pub exit_code: Option<i32>,
    pub duration_ms: u64,
    pub cwd: String,
}

#[derive(Debug)]
pub enum ShellError {
    Refused(ReserveError),
    NoSuchSession,
    Failed(String),
}

impl std::fmt::Display for ShellError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ShellError::Refused(r) => write!(f, "{r}"),
            ShellError::NoSuchSession => write!(f, "no such shell session"),
            ShellError::Failed(e) => write!(f, "{e}"),
        }
    }
}

pub struct ShellManager {
    registry: Arc<Registry>,
    sessions: Mutex<HashMap<u64, Arc<Session>>>,
    next: AtomicU64,
    max_buffer: usize,
    shell: String,
}

impl ShellManager {
    pub fn new(registry: Arc<Registry>, max_buffer: usize, shell: Option<String>) -> Self {
        ShellManager {
            registry,
            sessions: Mutex::new(HashMap::new()),
            next: AtomicU64::new(1),
            max_buffer,
            shell: shell.unwrap_or_else(default_shell),
        }
    }

    pub fn open(&self, cwd: &Path) -> Result<u64, ShellError> {
        let slot = self.registry.reserve().map_err(ShellError::Refused)?;
        let pair = native_pty_system()
            .openpty(PtySize { rows: 30, cols: 120, pixel_width: 0, pixel_height: 0 })
            .map_err(|e| ShellError::Failed(e.to_string()))?;
        let mut cmd = CommandBuilder::new(&self.shell);
        cmd.cwd(cwd);
        cmd.env("TERM", "xterm-256color");
        let child =
            pair.slave.spawn_command(cmd).map_err(|e| ShellError::Failed(e.to_string()))?;
        drop(pair.slave);
        let pid = child.process_id();
        if let Some(pid) = pid {
            slot.set_killer(move || kill_tree(pid));
        }
        let mut reader =
            pair.master.try_clone_reader().map_err(|e| ShellError::Failed(e.to_string()))?;
        let writer = pair.master.take_writer().map_err(|e| ShellError::Failed(e.to_string()))?;
        let buf = Arc::new((Mutex::new(Buf::default()), Condvar::new()));
        let rbuf = buf.clone();
        let cap = self.max_buffer;
        std::thread::spawn(move || {
            let mut chunk = [0u8; 4096];
            loop {
                let n = match reader.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => n,
                };
                let mut b = rbuf.0.lock().unwrap();
                b.data.extend(&chunk[..n]);
                while b.data.len() > cap {
                    b.data.pop_front();
                    b.dropped += 1;
                }
                rbuf.1.notify_all();
            }
            rbuf.0.lock().unwrap().eof = true;
            rbuf.1.notify_all();
        });
        let id = self.next.fetch_add(1, Ordering::SeqCst);
        let s = Session {
            buf,
            writer: Mutex::new(writer),
            child: Mutex::new(child),
            _master: Mutex::new(pair.master),
            _slot: slot,
            pid,
            opened: Instant::now(),
            cwd: cwd.display().to_string(),
        };
        self.sessions.lock().unwrap().insert(id, Arc::new(s));
        Ok(id)
    }

    fn get(&self, id: u64) -> Result<Arc<Session>, ShellError> {
        self.sessions.lock().unwrap().get(&id).cloned().ok_or(ShellError::NoSuchSession)
    }

    pub fn write(&self, id: u64, data: &str) -> Result<(), ShellError> {
        let s = self.get(id)?;
        let mut w = s.writer.lock().unwrap();
        w.write_all(data.as_bytes()).and_then(|_| w.flush()).map_err(|e| ShellError::Failed(e.to_string()))
    }

    /// Return output produced since the last read, waiting up to `wait` for
    /// some to arrive. A session that has exited and been drained is closed
    /// and removed; the returned `Closed` is `Some` exactly once for it.
    pub fn read(&self, id: u64, wait: Duration) -> Result<(ShellRead, Option<Closed>), ShellError> {
        let s = self.get(id)?;
        let deadline = Instant::now() + wait;
        let (data, dropped, eof) = {
            let mut g = s.buf.0.lock().unwrap();
            while g.data.is_empty() && !g.eof {
                let left = deadline.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    break;
                }
                g = s.buf.1.wait_timeout(g, left).unwrap().0;
            }
            let data: Vec<u8> = g.data.drain(..).collect();
            let dropped = std::mem::take(&mut g.dropped);
            (data, dropped, g.eof)
        };
        let status = s.child.lock().unwrap().try_wait().ok().flatten();
        let exited = status.as_ref().map(|st| st.exit_code() as i32);
        let mut closed = None;
        if data.is_empty() && (eof || status.is_some()) {
            let code = exited.unwrap_or_else(|| self.reap(&s));
            closed = self.finish(id, &s, Some(code));
        }
        Ok((
            ShellRead { data: String::from_utf8_lossy(&data).into_owned(), dropped_bytes: dropped, exited: closed.as_ref().and_then(|c| c.exit_code).or(exited) },
            closed,
        ))
    }

    fn reap(&self, s: &Session) -> i32 {
        s.child.lock().unwrap().wait().map(|st| st.exit_code() as i32).unwrap_or(-1)
    }

    fn finish(&self, id: u64, s: &Session, code: Option<i32>) -> Option<Closed> {
        self.sessions.lock().unwrap().remove(&id)?;
        Some(Closed { exit_code: code, duration_ms: s.opened.elapsed().as_millis() as u64, cwd: s.cwd.clone() })
    }

    /// Kill a session's process tree and forget it.
    pub fn kill(&self, id: u64) -> Result<Closed, ShellError> {
        let s = self.get(id)?;
        if let Some(pid) = s.pid {
            kill_tree(pid);
        }
        let _ = s.child.lock().unwrap().kill();
        let code = self.reap(&s);
        Ok(self.finish(id, &s, Some(code)).unwrap_or(Closed {
            exit_code: Some(code),
            duration_ms: s.opened.elapsed().as_millis() as u64,
            cwd: s.cwd.clone(),
        }))
    }

    /// Drop bookkeeping for sessions whose processes were killed by pause-all.
    pub fn forget_all(&self) -> Vec<(u64, Closed)> {
        let drained: Vec<(u64, Arc<Session>)> = self.sessions.lock().unwrap().drain().collect();
        drained
            .into_iter()
            .map(|(id, s)| {
                let code = self.reap(&s);
                (id, Closed { exit_code: Some(code), duration_ms: s.opened.elapsed().as_millis() as u64, cwd: s.cwd.clone() })
            })
            .collect()
    }

    pub fn count(&self) -> usize {
        self.sessions.lock().unwrap().len()
    }
}

#[cfg(windows)]
fn default_shell() -> String {
    std::env::var("COMSPEC").unwrap_or_else(|_| "cmd.exe".into())
}

#[cfg(not(windows))]
fn default_shell() -> String {
    std::env::var("SHELL").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| "/bin/sh".into())
}
