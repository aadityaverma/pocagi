//! Append-only audit log (JSON Lines).
//!
//! The file is opened with `O_APPEND` and only ever written by appending whole
//! lines; this module offers no way to rewrite or truncate it. A local user
//! with file permissions can still edit the file. [`AuditLog::open_chained`]
//! (the Android build) makes that visible: each line carries a SHA-256 over the
//! previous line's hash and itself, and `<log>.head`, MACed under a
//! [`KeyGuard`] key, records the length and last hash, so edits, removals and
//! truncation are detected. Only the head needs the key: a hardware key store
//! is slow, and is asked once per write or check, not once per line.

use crate::keyguard::KeyGuard;
use crate::policy::hex_encode;
use crate::proto::AuditEntry;
use sha2::{Digest, Sha256};
use std::io::{Error, ErrorKind};
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

pub struct AuditLog {
    path: PathBuf,
    inner: Mutex<Inner>,
}

struct Inner {
    file: File,
    chain: Option<Chain>,
}

struct Chain {
    guard: Arc<dyn KeyGuard>,
    count: u64,
    last: String,
}

/// `<log>.head`, next to the log.
pub fn head_path(log: &Path) -> PathBuf {
    let mut p = log.as_os_str().to_owned();
    p.push(".head");
    p.into()
}

fn invalid(what: impl Into<String>) -> Error {
    Error::new(ErrorKind::InvalidData, what.into())
}

fn mac_hex(guard: &dyn KeyGuard, label: &str, text: &str) -> std::io::Result<String> {
    guard.mac(format!("{label}\0{text}").as_bytes()).map(|m| hex_encode(&m)).map_err(Error::other)
}

fn line_hash(prev: &str, json: &str) -> String {
    hex_encode(&Sha256::digest(format!("{prev}\n{json}")))
}

fn write_head(path: &Path, chain: &Chain) -> std::io::Result<()> {
    let body = format!("{} {}", chain.count, chain.last);
    let tag = mac_hex(&*chain.guard, "audit-head", &body)?;
    let head = head_path(path);
    let tmp = head.with_extension("tmp");
    std::fs::write(&tmp, format!("{body} {tag}"))?;
    std::fs::rename(tmp, head)
}

/// Walk the whole chain. Returns how many lines it has and the last hash.
fn verify(path: &Path, guard: &dyn KeyGuard) -> std::io::Result<(u64, String)> {
    let read = |p: &Path| match std::fs::read_to_string(p) {
        Ok(t) => Ok(Some(t)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    };
    let log = read(path)?.unwrap_or_default();
    let Some(head) = read(&head_path(path))? else {
        return if log.is_empty() { Ok((0, String::new())) } else { Err(invalid("audit log without its head")) };
    };
    // `count last tag`; `last` is empty for an empty log.
    let mut parts = head.split(' ');
    let (Some(count), Some(last), Some(tag), None) = (parts.next(), parts.next(), parts.next(), parts.next()) else {
        return Err(invalid("bad audit head"));
    };
    if mac_hex(guard, "audit-head", &format!("{count} {last}"))? != tag {
        return Err(invalid("audit head was changed"));
    }
    let count: u64 = count.parse().map_err(|_| invalid("bad audit head"))?;
    if !log.is_empty() && !log.ends_with('\n') {
        return Err(invalid("audit log ends in half a line"));
    }
    let (mut n, mut prev, mut at_head) = (0u64, String::new(), String::new());
    for line in log.lines() {
        let (entry, hash) = line
            .strip_suffix("\"}")
            .and_then(|l| l.rsplit_once(",\"hash\":\""))
            .ok_or_else(|| invalid("audit line without a hash"))?;
        if line_hash(&prev, &format!("{entry}}}")) != hash {
            return Err(invalid(format!("audit chain broken at line {}", n + 1)));
        }
        prev = hash.to_string();
        n += 1;
        if n == count {
            at_head = prev.clone();
        }
    }
    // One line past the head is a stop between writing the line and the head.
    if n < count || n > count + 1 || at_head != last {
        return Err(invalid("audit log was cut or replaced"));
    }
    Ok((n, prev))
}

impl AuditLog {
    pub fn open(path: impl AsRef<Path>) -> std::io::Result<AuditLog> {
        Self::open_with(path.as_ref(), None)
    }

    /// As [`open`](Self::open), with the chain checked now and extended by
    /// every entry. A broken chain is `ErrorKind::InvalidData`.
    pub fn open_chained(path: impl AsRef<Path>, guard: Arc<dyn KeyGuard>) -> std::io::Result<AuditLog> {
        let path = path.as_ref();
        let (count, last) = verify(path, &*guard)?;
        let chain = Chain { guard, count, last };
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        write_head(path, &chain)?;
        Self::open_with(path, Some(chain))
    }

    /// Check that the files still hold exactly what was written through this
    /// handle. Always true for an unchained log.
    pub fn verify_chain(&self) -> std::io::Result<()> {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(c) = &g.chain else { return Ok(()) };
        if verify(&self.path, &*c.guard)? != (c.count, c.last.clone()) {
            return Err(invalid("audit log was cut or replaced"));
        }
        Ok(())
    }

    fn open_with(path: &Path, chain: Option<Chain>) -> std::io::Result<AuditLog> {
        let path = path.to_path_buf();
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)?;
            }
        }
        let file = OpenOptions::new().create(true).append(true).open(&path)?;
        Ok(AuditLog { path, inner: Mutex::new(Inner { file, chain }) })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Append one entry. Failure to log is returned so callers can refuse to
    /// proceed (an unlogged action is a policy violation).
    pub fn append(&self, entry: &AuditEntry) -> std::io::Result<()> {
        let mut line = serde_json::to_string(entry).map_err(std::io::Error::other)?;
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let Inner { file, chain } = &mut *g;
        let mut hash = None;
        if let Some(c) = chain {
            let h = line_hash(&c.last, &line);
            line.pop(); // the closing brace
            line.push_str(&format!(",\"hash\":\"{h}\"}}"));
            hash = Some(h);
        }
        line.push('\n');
        file.write_all(line.as_bytes())?;
        file.flush()?;
        if let (Some(c), Some(h)) = (chain, hash) {
            c.count += 1;
            c.last = h;
            write_head(&self.path, c)?;
        }
        Ok(())
    }

    /// Read all entries back (for viewers and tests).
    pub fn read_all(path: impl AsRef<Path>) -> std::io::Result<Vec<AuditEntry>> {
        let text = std::fs::read_to_string(path)?;
        Ok(text.lines().filter_map(|l| serde_json::from_str(l).ok()).collect())
    }
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keyguard::TestGuard;
    use crate::proto::{Decision, Peer};

    fn entry(n: u64) -> AuditEntry {
        AuditEntry {
            ts_ms: n,
            peer: Peer::new("p", "p"),
            tool: "t".into(),
            summary: format!("entry {n}"),
            cwd: None,
            decision: Decision::Allow,
            exit_code: None,
            duration_ms: 0,
        }
    }

    fn open(path: &Path) -> std::io::Result<AuditLog> {
        AuditLog::open_chained(path, Arc::new(TestGuard(1)))
    }

    fn filled() -> (tempfile::TempDir, PathBuf) {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("audit.jsonl");
        let log = open(&p).unwrap();
        for n in 0..3 {
            log.append(&entry(n)).unwrap();
        }
        log.verify_chain().unwrap();
        (d, p)
    }

    #[test]
    fn a_chain_survives_a_restart_and_stays_readable() {
        let (_d, p) = filled();
        open(&p).unwrap().append(&entry(3)).unwrap();
        open(&p).unwrap();
        assert_eq!(AuditLog::read_all(&p).unwrap().len(), 4);
    }

    #[test]
    fn edits_removals_cuts_and_deletion_are_detected() {
        type Damage = fn(&str) -> String;
        let damage: [Damage; 5] = [
            |t| t.replace("entry 1", "entry X"),
            |t| t.lines().enumerate().filter(|(i, _)| *i != 1).map(|(_, l)| format!("{l}\n")).collect(),
            |t| t.lines().take(2).map(|l| format!("{l}\n")).collect(),
            |_| String::new(),
            |t| format!("{t}{{\"hash\":\"0\"}}\n"),
        ];
        for (i, f) in damage.iter().enumerate() {
            let (_d, p) = filled();
            let log = open(&p).unwrap();
            std::fs::write(&p, f(&std::fs::read_to_string(&p).unwrap())).unwrap();
            assert!(log.verify_chain().is_err(), "running: {i}");
            assert!(open(&p).is_err(), "restart: {i}");
        }
        // A chain redone around an edit still does not match the MACed head.
        let (_d, p) = filled();
        let mut prev = String::new();
        let redone: String = std::fs::read_to_string(&p)
            .unwrap()
            .lines()
            .map(|l| {
                let entry = format!("{}}}", l.rsplit_once(",\"hash\"").unwrap().0).replace("entry 1", "entry X");
                prev = line_hash(&prev, &entry);
                format!("{},\"hash\":\"{prev}\"}}\n", &entry[..entry.len() - 1])
            })
            .collect();
        std::fs::write(&p, redone).unwrap();
        assert!(open(&p).is_err(), "redone chain");
        let (_d, p) = filled();
        std::fs::remove_file(head_path(&p)).unwrap();
        assert!(open(&p).is_err(), "head removed");
        let (_d, p) = filled();
        assert!(AuditLog::open_chained(&p, Arc::new(TestGuard(2))).is_err(), "another key");
    }
}
