//! The owner's switches for seeding, as two files in the state directory, set
//! from a local terminal: `seed-grant` (the grant of spec "opt-in only") and
//! `paused` ("pause all"). Nothing a peer sends can create them.

use crate::policy::OwnerConsole;
use std::path::{Path, PathBuf};

const GRANT: &str = "seed-grant";
const PAUSED: &str = "paused";

pub struct Switches {
    dir: PathBuf,
    paused: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Change {
    Paused,
    Resumed,
}

fn set(path: PathBuf, on: bool) -> std::io::Result<()> {
    if on {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        std::fs::write(path, b"")
    } else {
        match std::fs::remove_file(path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
    }
}

impl Switches {
    pub fn new(state_dir: &Path) -> Switches {
        Switches { dir: state_dir.to_path_buf(), paused: false }
    }

    pub fn set_grant(state_dir: &Path, on: bool) -> std::io::Result<()> {
        set(state_dir.join(GRANT), on)
    }

    pub fn set_paused(state_dir: &Path, on: bool) -> std::io::Result<()> {
        set(state_dir.join(PAUSED), on)
    }

    /// Bring `owner` in line with the files. A file that cannot be checked
    /// means no grant, and paused.
    pub fn apply(&mut self, owner: &OwnerConsole) -> Option<Change> {
        owner.set_seeding(self.dir.join(GRANT).try_exists().unwrap_or(false), "owner");
        let paused = self.dir.join(PAUSED).try_exists().unwrap_or(true);
        if paused == self.paused {
            return None;
        }
        self.paused = paused;
        if paused {
            owner.pause_all();
            Some(Change::Paused)
        } else {
            owner.resume();
            Some(Change::Resumed)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::policy::{ManualClock, Policy, PolicyConfig};
    use std::sync::Arc;

    #[test]
    fn seeding_needs_the_grant_file_and_no_pause() {
        let dir = tempfile::tempdir().unwrap();
        let (engine, owner) = Policy::new(PolicyConfig::default(), Arc::new(ManualClock::new(0)));
        let mut s = Switches::new(dir.path());
        assert_eq!(s.apply(&owner), None);
        assert!(!engine.seeding_allowed(), "off by default");
        Switches::set_grant(dir.path(), true).unwrap();
        s.apply(&owner);
        assert!(engine.seeding_allowed());
        Switches::set_paused(dir.path(), true).unwrap();
        assert_eq!(s.apply(&owner), Some(Change::Paused));
        assert!(!engine.seeding_allowed());
        Switches::set_paused(dir.path(), false).unwrap();
        assert_eq!(s.apply(&owner), Some(Change::Resumed));
        assert!(engine.seeding_allowed());
        Switches::set_grant(dir.path(), false).unwrap();
        s.apply(&owner);
        assert!(!engine.seeding_allowed());
    }
}
