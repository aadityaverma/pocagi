//! Per-install secrets: the localhost bearer token and the swarm identity seed.
//!
//! Each is 32 random bytes, stored as hex in an owner-only file (mode 0600 in
//! a 0700 directory on unix; on Windows the profile folder's ACL applies).
//! They are never logged; the token is printed only when the owner asks.

use crate::policy::{hex_decode, hex_encode};
use rand::RngCore;
use sha2::{Digest, Sha256};
use std::io::{Error, ErrorKind, Read, Write};
use std::path::Path;

/// Load the secret at `path`, creating it first if it does not exist.
pub fn load_or_create(path: &Path) -> std::io::Result<[u8; 32]> {
    if let Some(dir) = path.parent().filter(|d| !d.as_os_str().is_empty() && !d.exists()) {
        let mut b = std::fs::DirBuilder::new();
        b.recursive(true);
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut b, 0o700);
        b.create(dir)?;
    }
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
    match opts.open(path) {
        Ok(mut f) => {
            let mut s = [0u8; 32];
            rand::rngs::OsRng.fill_bytes(&mut s);
            f.write_all(hex_encode(&s).as_bytes())?;
            Ok(s)
        }
        Err(e) if e.kind() == ErrorKind::AlreadyExists => read(path),
        Err(e) => Err(e),
    }
}

fn read(path: &Path) -> std::io::Result<[u8; 32]> {
    let f = std::fs::File::open(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if f.metadata()?.permissions().mode() & 0o077 != 0 {
            return Err(Error::new(ErrorKind::PermissionDenied, format!("{} is readable by others; chmod 600 it or delete it", path.display())));
        }
    }
    let mut text = String::new();
    f.take(128).read_to_string(&mut text)?;
    hex_decode(text.trim())
        .and_then(|b| b.try_into().ok())
        .ok_or_else(|| Error::new(ErrorKind::InvalidData, format!("{} is not a 32-byte hex secret", path.display())))
}

/// The localhost bearer token. `Debug` never shows it.
#[derive(Clone)]
pub struct Token(String);

impl Token {
    pub fn from_secret(secret: &[u8; 32]) -> Token {
        Token(hex_encode(secret))
    }

    /// Constant-time comparison (over hashes, so the length does not leak).
    pub fn matches(&self, candidate: &str) -> bool {
        let a = Sha256::digest(self.0.as_bytes());
        let b = Sha256::digest(candidate.as_bytes());
        a.iter().zip(b.iter()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
    }

    /// The token text, for showing or exporting to the owner only.
    pub fn reveal_to_owner(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for Token {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Token(<redacted>)")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn created_once_owner_only_and_never_shown_by_debug() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("state/ws-token");
        let a = load_or_create(&p).unwrap();
        assert_eq!(load_or_create(&p).unwrap(), a);
        let t = Token::from_secret(&a);
        assert!(t.matches(t.reveal_to_owner()));
        assert!(!t.matches("") && !t.matches(&t.reveal_to_owner()[1..]));
        assert!(!format!("{t:?}").contains(t.reveal_to_owner()));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600);
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o644)).unwrap();
            assert!(load_or_create(&p).is_err(), "a world-readable secret is refused");
        }
    }
}
