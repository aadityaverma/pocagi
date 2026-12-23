//! Rotation and revoke records (spec 6.4 and 7.2), following `verifyKeyRot`,
//! `verifyRevoke`, `applyTrust` and `activeKeys` in `src/release/manifest.js`.
//! Only the pinned rotation keys sign records; a record can add `release` keys
//! only, and `seq` only goes up.

use super::canon::{canon_without, safe_int};
use super::manifest::{is_hex, rfc3339_utc, sha256_hex, signed_bytes, stamp_secs, text, check_sig, ReleaseKey};
use serde_json::Value;

pub const KEYROT_SCHEMA: &str = "pocagi.keyrot/v1";
pub const REVOKE_SCHEMA: &str = "pocagi.revoke/v1";
const KEYROT_DOMAIN: &str = "pocagi.keyrot.v1\0";
const REVOKE_DOMAIN: &str = "pocagi.revoke.v1\0";
pub const MAX_RECORD_BYTES: usize = 4096;

/// The `seq` of something shaped like a record, unverified.
pub fn record_seq(record: &Value) -> Option<i64> {
    matches!(text(record, "schema"), Some(KEYROT_SCHEMA | REVOKE_SCHEMA))
        .then(|| record.get("seq").and_then(safe_int))
        .flatten()
}

/// A retired or revoked key; with a build, it still verifies up to that build.
type Withdrawn = (String, Option<String>);

#[derive(Clone, Debug, Default)]
pub struct TrustState {
    release: Vec<ReleaseKey>,
    rotation: Vec<ReleaseKey>,
    added: Vec<ReleaseKey>,
    withdrawn: Vec<Withdrawn>,
    pub revoked_builds: Vec<String>,
    pub max_seq: i64,
}

fn opt_build(v: Option<&Value>) -> Result<Option<String>, &'static str> {
    match v {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) if stamp_secs(s).is_some() => Ok(Some(s.clone())),
        _ => Err("bad-shape"),
    }
}

fn list<'a>(v: &'a Value, key: &str) -> Result<&'a Vec<Value>, &'static str> {
    v.get(key).and_then(Value::as_array).ok_or("bad-shape")
}

fn key_id(v: &Value) -> Result<&str, &'static str> {
    text(v, "keyId").filter(|k| is_hex(k, 16)).ok_or("bad-shape")
}

impl TrustState {
    /// `release` and `rotation` are the pins.
    pub fn new(release: Vec<ReleaseKey>, rotation: Vec<ReleaseKey>) -> TrustState {
        TrustState { release, rotation, ..TrustState::default() }
    }

    /// Whether any record could ever verify.
    pub fn takes_records(&self) -> bool {
        !self.rotation.is_empty()
    }

    fn known(&self) -> impl Iterator<Item = &ReleaseKey> {
        self.release.iter().chain(&self.added)
    }

    fn is_rotation(&self, id: &str) -> bool {
        self.rotation.iter().any(|k| k.id() == id)
    }

    /// The release keys that may sign now, each with the last build it may sign.
    pub fn release_keys(&self) -> Vec<ReleaseKey> {
        let mut out: Vec<ReleaseKey> = Vec::new();
        'keys: for k in self.known() {
            if out.iter().any(|o| o.id() == k.id()) {
                continue;
            }
            let mut k = k.clone();
            let id = k.id().to_string();
            for (_, until) in self.withdrawn.iter().filter(|w| w.0 == id) {
                let Some(until) = until else { continue 'keys };
                if k.valid_until.as_ref().is_none_or(|v| until < v) {
                    k.valid_until = Some(until.clone());
                }
            }
            out.push(k);
        }
        out
    }

    /// Verify one record and apply it. Nothing changes on an error.
    pub fn apply(&mut self, record: &Value) -> Result<(), &'static str> {
        let size = canon_without(record, "").map_err(|_| "bad-shape")?.len();
        if size > MAX_RECORD_BYTES {
            return Err("too-big");
        }
        let (rotation_record, domain) = match text(record, "schema") {
            Some(KEYROT_SCHEMA) => (true, KEYROT_DOMAIN),
            Some(REVOKE_SCHEMA) => (false, REVOKE_DOMAIN),
            _ => return Err("bad-shape"),
        };
        let seq = record.get("seq").and_then(safe_int).filter(|s| *s >= 1).ok_or("bad-shape")?;
        if !text(record, "createdAt").is_some_and(rfc3339_utc) || !text(record, "sig").is_some_and(|s| is_hex(s, 128)) {
            return Err("bad-shape");
        }
        let signer = key_id(record)?;
        let signer = self.rotation.iter().find(|k| k.id() == signer).ok_or("unknown-key")?.clone();
        if seq <= self.max_seq {
            return Err("replay");
        }
        let mut next = self.clone();
        if rotation_record {
            next.rotate(record)?;
        } else {
            next.revoke(record)?;
        }
        check_sig(&signer, &signed_bytes(domain, record)?, record)?;
        next.max_seq = seq;
        *self = next;
        Ok(())
    }

    fn rotate(&mut self, record: &Value) -> Result<(), &'static str> {
        for a in list(record, "add")? {
            let pk = text(a, "pk").filter(|p| is_hex(p, 64)).ok_or("bad-shape")?;
            let id = key_id(a)?;
            match text(a, "role") {
                Some("release") => {}
                Some("rotation") => return Err("rotation-key-add"),
                _ => return Err("bad-shape"),
            }
            let key = ReleaseKey::from_hex(pk).map_err(|_| "bad-shape")?;
            if key.id() != id || self.known().any(|k| k.id() == id) || self.is_rotation(id) {
                return Err("bad-shape");
            }
            self.added.push(key);
        }
        for r in list(record, "retire")? {
            let (id, until) = match r {
                Value::String(id) if is_hex(id, 16) => (id.as_str(), None),
                Value::Object(_) => (key_id(r)?, opt_build(r.get("validUntilBuild"))?),
                _ => return Err("bad-shape"),
            };
            if self.is_rotation(id) {
                return Err("rotation-key-retire");
            }
            self.withdrawn.push((id.to_string(), until));
        }
        Ok(())
    }

    fn revoke(&mut self, record: &Value) -> Result<(), &'static str> {
        for b in list(record, "builds")? {
            let b = b.as_str().filter(|b| stamp_secs(b).is_some()).ok_or("bad-shape")?;
            if !self.revoked_builds.iter().any(|r| r == b) {
                self.revoked_builds.push(b.to_string());
            }
        }
        for k in list(record, "keys")? {
            let id = key_id(k)?;
            let until = opt_build(k.get("validUntilBuild"))?;
            if self.is_rotation(id) {
                return Err("rotation-key-revoke");
            }
            self.withdrawn.push((id.to_string(), until));
        }
        opt_build(record.get("fallback"))?;
        if record.get("reason").is_some_and(|r| !r.is_string()) {
            return Err("bad-shape");
        }
        Ok(())
    }
}

/// Short name of a record for the audit log.
pub(super) fn describe(record: &Value) -> String {
    let schema = text(record, "schema").unwrap_or("?");
    let seq = record.get("seq").and_then(safe_int).unwrap_or(0);
    format!("{schema} seq {seq} ({})", &sha256_hex(record.to_string().as_bytes())[..16])
}
