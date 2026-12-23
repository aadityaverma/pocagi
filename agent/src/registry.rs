//! Concurrent-session limit and the "pause all" kill switch.
//!
//! Every running process the agent starts (PTY shell or `run_command`) holds a
//! [`Slot`]. `pause_all` flips the paused flag, kills every registered process
//! tree and makes `reserve` fail until `resume`. A tray button (a later lane)
//! calls [`Registry::pause_all`] directly.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

type Killer = Box<dyn Fn() + Send + Sync>;

#[derive(Debug, PartialEq, Eq)]
pub enum ReserveError {
    Paused,
    LimitReached(usize),
}

impl std::fmt::Display for ReserveError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ReserveError::Paused => write!(f, "agent is paused (kill switch engaged)"),
            ReserveError::LimitReached(n) => write!(f, "concurrent session limit reached ({n})"),
        }
    }
}

pub struct Registry {
    paused: AtomicBool,
    max: usize,
    inner: Mutex<Inner>,
}

#[derive(Default)]
struct Inner {
    next: u64,
    active: HashMap<u64, Option<Killer>>,
}

impl Registry {
    pub fn new(max_sessions: usize) -> Arc<Registry> {
        Arc::new(Registry {
            paused: AtomicBool::new(false),
            max: max_sessions,
            inner: Mutex::new(Inner::default()),
        })
    }

    pub fn is_paused(&self) -> bool {
        self.paused.load(Ordering::SeqCst)
    }

    pub fn active_count(&self) -> usize {
        self.lock().active.len()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Reserve a slot, or fail if paused or at the limit.
    pub fn reserve(self: &Arc<Self>) -> Result<Slot, ReserveError> {
        let mut g = self.lock();
        if self.is_paused() {
            return Err(ReserveError::Paused);
        }
        if g.active.len() >= self.max {
            return Err(ReserveError::LimitReached(self.max));
        }
        g.next += 1;
        let id = g.next;
        g.active.insert(id, None);
        Ok(Slot { id, reg: self.clone() })
    }

    /// Kill every session and refuse new ones until [`Registry::resume`].
    /// Returns how many processes were killed.
    pub fn pause_all(&self) -> usize {
        let killers: Vec<Killer> = {
            let mut g = self.lock();
            self.paused.store(true, Ordering::SeqCst);
            g.active.values_mut().filter_map(|k| k.take()).collect()
        };
        let n = killers.len();
        for k in killers {
            k();
        }
        n
    }

    pub fn resume(&self) {
        self.paused.store(false, Ordering::SeqCst);
    }
}

/// RAII guard for one concurrent session.
pub struct Slot {
    id: u64,
    reg: Arc<Registry>,
}

impl Slot {
    /// Register how to kill this slot's process tree. If the agent was paused
    /// in the meantime the process is killed immediately.
    pub fn set_killer(&self, k: impl Fn() + Send + Sync + 'static) {
        let mut g = self.reg.lock();
        if self.reg.is_paused() {
            drop(g);
            k();
            return;
        }
        if let Some(slot) = g.active.get_mut(&self.id) {
            *slot = Some(Box::new(k));
        }
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        self.reg.lock().active.remove(&self.id);
    }
}
