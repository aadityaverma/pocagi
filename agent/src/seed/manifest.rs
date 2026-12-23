//! Verifier for `pocagi.release/v1` manifests and `pocagi.latest/v1`
//! announcements (spec `R0-release-v1.md` 4, 7.1, 8), following
//! `src/release/manifest.js`: a manifest is accepted whole or refused, never
//! repaired.
//!
//! Rotation and revoke records (6.4, 7.2) are in [`super::records`], which
//! hands the keys that may still sign to these functions.

use super::canon::{canon_without, safe_int};
use crate::policy::{hex_decode, hex_encode};
use ed25519_dalek::{Signature, VerifyingKey};
use serde_json::Value;
use sha2::{Digest, Sha256};

pub const SCHEMA: &str = "pocagi.release/v1";
pub const LATEST_SCHEMA: &str = "pocagi.latest/v1";
const RELEASE_DOMAIN: &str = "pocagi.release.v1\0";
const LATEST_DOMAIN: &str = "pocagi.latest.v1\0";
pub const CHUNK_SIZE: usize = 262_144;
pub const MAX_MANIFEST_BYTES: usize = 1024 * 1024;
pub const MAX_ANNOUNCE_BYTES: usize = 1024;
const MAX_FILES: usize = 512;
const MAX_TOTAL: u64 = 256 * 1024 * 1024;
const MAX_PATH: usize = 200;
const FUTURE_SECS: i64 = 24 * 3600;
const ANNOUNCE_MAX_AGE_SECS: i64 = 30 * 24 * 3600;
const CONTENT_TYPES: [&str; 14] = [
    "application/wasm", "application/javascript", "text/html; charset=utf-8", "text/css; charset=utf-8",
    "application/json", "application/manifest+json", "image/png", "image/x-icon",
    "font/woff2", "font/woff", "font/ttf", "font/otf",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/octet-stream",
];

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex_encode(&Sha256::digest(bytes))
}

pub fn is_hex(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// A pinned `release` public key.
#[derive(Clone, Debug)]
pub struct ReleaseKey {
    id: String,
    key: VerifyingKey,
    /// Set by a rotation or revoke record: nothing newer is accepted from it.
    pub(super) valid_until: Option<String>,
}

impl ReleaseKey {
    /// From 64 hex characters; the key id is derived, never taken on trust.
    pub fn from_hex(pk: &str) -> Result<ReleaseKey, String> {
        let bytes: [u8; 32] = hex_decode(pk).and_then(|b| b.try_into().ok()).ok_or("release key: want 64 hex characters")?;
        let key = VerifyingKey::from_bytes(&bytes).map_err(|_| "release key: not an Ed25519 public key")?;
        Ok(ReleaseKey { id: sha256_hex(&bytes)[..16].to_string(), key, valid_until: None })
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    fn signs(&self, build: &str) -> bool {
        self.valid_until.as_ref().is_none_or(|v| build <= v.as_str())
    }
}

#[derive(Clone, Debug)]
pub struct FileEntry {
    pub path: String,
    pub size: u64,
    pub sha256: String,
    pub chunks: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct Manifest {
    /// The 14-digit stamp; equal-length digit strings order like numbers.
    pub build: String,
    pub files: Vec<FileEntry>,
    /// `manifestHash`: sha256 of the signed bytes.
    pub hash: String,
}

impl Manifest {
    /// Every chunk once, with the length it must have.
    pub fn chunks(&self) -> Vec<(&str, usize)> {
        let mut seen = std::collections::HashSet::new();
        let mut out = Vec::new();
        for f in &self.files {
            for (i, h) in f.chunks.iter().enumerate() {
                let len = (f.size - (i * CHUNK_SIZE) as u64).min(CHUNK_SIZE as u64) as usize;
                if seen.insert(h.as_str()) {
                    out.push((h.as_str(), len));
                }
            }
        }
        out
    }
}

/// The newest build already held, for the no-rollback rule.
#[derive(Clone, Copy)]
pub struct Installed<'a> {
    pub build: &'a str,
    pub hash: &'a str,
}

pub struct Trust<'a> {
    pub keys: &'a [ReleaseKey],
    /// Nothing older is accepted (7.1).
    pub min_build: Option<&'a str>,
    pub installed: Option<Installed<'a>>,
    pub now_ms: u64,
}

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468
}

/// `YYYYMMDDHHMMSS` as unix seconds, or `None` when it is not a real date.
pub fn stamp_secs(s: &str) -> Option<i64> {
    if s.len() != 14 || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let n = |a: usize, b: usize| s[a..b].parse::<i64>().unwrap_or(0);
    let (y, mo, d, h, mi, se) = (n(0, 4), n(4, 6), n(6, 8), n(8, 10), n(10, 12), n(12, 14));
    let leap = y % 4 == 0 && (y % 100 != 0 || y % 400 == 0);
    let days = match mo {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => 28 + i64::from(leap),
        _ => return None,
    };
    // JavaScript reads years 0 to 99 as 1900+, so the JS verifier refuses them.
    if y < 100 || d < 1 || d > days || h > 23 || mi > 59 || se > 59 {
        return None;
    }
    Some(days_from_civil(y, mo, d) * 86_400 + h * 3600 + mi * 60 + se)
}

pub(super) fn rfc3339_utc(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() < 20 || b[b.len() - 1] != b'Z' {
        return false;
    }
    let shape = b"0000-00-00T00:00:00";
    if !shape.iter().zip(b).all(|(p, c)| if *p == b'0' { c.is_ascii_digit() } else { p == c }) {
        return false;
    }
    let frac = &b[19..b.len() - 1];
    if !(frac.is_empty() || (frac.len() > 1 && frac[0] == b'.' && frac[1..].iter().all(u8::is_ascii_digit))) {
        return false;
    }
    let n = |a: usize| s[a..a + 2].parse::<u8>().unwrap_or(99);
    (1..=12).contains(&n(5)) && (1..=31).contains(&n(8)) && n(11) <= 24 && n(14) <= 59 && n(17) <= 59
}

fn path_ok(p: &str) -> bool {
    let lower = p.to_ascii_lowercase();
    let slashed = format!("/{lower}");
    let model = slashed.contains("/model/")
        || slashed.contains("/models/")
        || lower.contains("weights")
        || [".bin", ".safetensors", ".gguf", ".onnx", ".task", ".tflite"].iter().any(|e| lower.ends_with(e));
    !p.is_empty()
        && p.len() <= MAX_PATH
        && p.bytes().all(|b| (0x21..=0x7e).contains(&b) && !b"?#\\%".contains(&b))
        && p.split('/').all(|s| !matches!(s, "" | "." | ".."))
        && lower != "sw.js"
        && !model
}

pub(super) fn text<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key)?.as_str()
}

fn parse_file(f: &Value) -> Option<FileEntry> {
    let path = text(f, "path").filter(|p| path_ok(p))?;
    let size = u64::try_from(safe_int(f.get("size")?)?).ok().filter(|s| *s <= MAX_TOTAL)?;
    text(f, "type").filter(|t| CONTENT_TYPES.contains(t))?;
    let sha256 = text(f, "sha256").filter(|h| is_hex(h, 64))?;
    let list = f.get("chunks")?.as_array()?;
    if list.len() as u64 != size.div_ceil(CHUNK_SIZE as u64) {
        return None;
    }
    let chunks = list.iter().map(|c| c.as_str().filter(|h| is_hex(h, 64)).map(str::to_string)).collect::<Option<_>>()?;
    Some(FileEntry { path: path.into(), size, sha256: sha256.into(), chunks })
}

pub(super) fn signed_bytes(domain: &str, record: &Value) -> Result<Vec<u8>, &'static str> {
    let mut out = domain.as_bytes().to_vec();
    out.extend_from_slice(canon_without(record, "sig").map_err(|_| "bad-shape")?.as_bytes());
    Ok(out)
}

pub(super) fn check_sig(key: &ReleaseKey, msg: &[u8], record: &Value) -> Result<(), &'static str> {
    let sig: [u8; 64] = text(record, "sig").and_then(hex_decode).and_then(|b| b.try_into().ok()).ok_or("bad-shape")?;
    key.key.verify_strict(msg, &Signature::from_bytes(&sig)).map_err(|_| "bad-sig")
}

/// Parse and fully verify a manifest as received. The error is the JS reason
/// code: `bad-shape`, `bad-schema`, `schema-newer`, `unknown-key`, `bad-sig`,
/// `min-build`, `future`, `rollback`, `equivocation`.
pub fn verify_manifest(bytes: &[u8], trust: &Trust) -> Result<Manifest, &'static str> {
    if bytes.len() > MAX_MANIFEST_BYTES {
        return Err("bad-shape");
    }
    let m: Value = serde_json::from_slice(bytes).map_err(|_| "bad-shape")?;
    let schema = text(&m, "schema").ok_or("bad-shape")?;
    if schema != SCHEMA {
        let newer = schema.strip_prefix("pocagi.release/v").and_then(|v| v.parse::<u64>().ok()).is_some_and(|v| v > 1);
        return Err(if newer { "schema-newer" } else { "bad-schema" });
    }
    let build = text(&m, "build").filter(|b| stamp_secs(b).is_some()).ok_or("bad-shape")?;
    match m.get("prev") {
        Some(Value::Null) => {}
        Some(Value::String(p)) if stamp_secs(p).is_some() && p.as_str() < build => {}
        _ => return Err("bad-shape"),
    }
    if !text(&m, "createdAt").is_some_and(rfc3339_utc) || m.get("chunkSize").and_then(safe_int) != Some(CHUNK_SIZE as i64) {
        return Err("bad-shape");
    }
    let key_id = text(&m, "keyId").filter(|k| is_hex(k, 16)).ok_or("bad-shape")?;
    let list = m.get("files").and_then(Value::as_array).filter(|l| l.len() <= MAX_FILES).ok_or("bad-shape")?;
    let mut files: Vec<FileEntry> = Vec::with_capacity(list.len());
    let mut total = 0u64;
    for f in list {
        let f = parse_file(f).ok_or("bad-shape")?;
        total += f.size;
        if total > MAX_TOTAL || files.last().is_some_and(|last| last.path >= f.path) {
            return Err("bad-shape");
        }
        files.push(f);
    }
    if !text(&m, "sig").is_some_and(|s| is_hex(s, 128)) {
        return Err("bad-shape");
    }
    let msg = signed_bytes(RELEASE_DOMAIN, &m)?;
    let key = trust.keys.iter().find(|k| k.id == key_id).ok_or("unknown-key")?;
    check_sig(key, &msg, &m)?;
    if !key.signs(build) {
        return Err("key-retired");
    }
    if trust.min_build.is_some_and(|min| build < min) {
        return Err("min-build");
    }
    if stamp_secs(build).unwrap_or(i64::MAX) > (trust.now_ms / 1000) as i64 + FUTURE_SECS {
        return Err("future");
    }
    let hash = sha256_hex(&msg);
    if let Some(i) = trust.installed {
        if build < i.build {
            return Err("rollback");
        }
        if build == i.build && hash != i.hash {
            return Err("equivocation");
        }
    }
    Ok(Manifest { build: build.into(), files, hash })
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Announcement {
    pub build: String,
    pub manifest_hash: String,
}

/// A signed latest-build hint (8.1). The manifest stays the authority.
pub fn verify_announcement(bytes: &[u8], keys: &[ReleaseKey], now_ms: u64) -> Result<Announcement, &'static str> {
    if bytes.len() > MAX_ANNOUNCE_BYTES {
        return Err("too-big");
    }
    let a: Value = serde_json::from_slice(bytes).map_err(|_| "bad-shape")?;
    let build = text(&a, "build").filter(|b| stamp_secs(b).is_some()).ok_or("bad-shape")?;
    let hash = text(&a, "manifestHash").filter(|h| is_hex(h, 64)).ok_or("bad-shape")?;
    let key_id = text(&a, "keyId").filter(|k| is_hex(k, 16)).ok_or("bad-shape")?;
    let ts = a.get("ts").and_then(safe_int).filter(|t| *t >= 0).ok_or("bad-shape")?;
    if text(&a, "schema") != Some(LATEST_SCHEMA) || !text(&a, "sig").is_some_and(|s| is_hex(s, 128)) {
        return Err("bad-shape");
    }
    let key = keys.iter().find(|k| k.id == key_id).ok_or("unknown-key")?;
    check_sig(key, &signed_bytes(LATEST_DOMAIN, &a)?, &a)?;
    if !key.signs(build) {
        return Err("key-retired");
    }
    let now = (now_ms / 1000) as i64;
    if ts > now + FUTURE_SECS {
        return Err("ts-future");
    }
    if ts < now - ANNOUNCE_MAX_AGE_SECS {
        return Err("ts-old");
    }
    if stamp_secs(build).unwrap_or(i64::MAX) > now + FUTURE_SECS {
        return Err("future");
    }
    Ok(Announcement { build: build.into(), manifest_hash: hash.into() })
}
