//! Fetching the newest build from the origin. Every byte is untrusted until it
//! matches a manifest signed by a configured key.

use super::manifest::{
    sha256_hex, verify_announcement, verify_manifest, Installed, ReleaseKey, Trust, MAX_ANNOUNCE_BYTES, MAX_MANIFEST_BYTES,
};
use super::records::{record_seq, TrustState, MAX_RECORD_BYTES};
use super::store::{write_atomic, ChunkStore};
use serde_json::Value;

/// The HTTP side, pluggable so tests use no network.
pub trait OriginClient {
    /// `path` is relative to the origin's base URL. More than `max` bytes, a
    /// redirect or a non-200 status is an error.
    fn get(&self, path: &str, max: usize) -> std::io::Result<Vec<u8>>;
}

#[derive(Debug, PartialEq, Eq)]
pub enum FetchError {
    /// Seeding is off, or was switched off while fetching.
    Off,
    Http(String),
    /// A signed record was refused; the reason code.
    Refused(&'static str),
    BadChunk(String),
    Store(String),
}

impl std::fmt::Display for FetchError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}
impl std::error::Error for FetchError {}

#[derive(Debug, PartialEq, Eq)]
pub struct Fetched {
    pub build: String,
    /// Bytes downloaded (chunks only).
    pub bytes: u64,
    pub chunks: usize,
}

/// Records the origin has past `state`'s last one, each verified and applied to
/// `state` (as `probeRecords` in update.js). Stops after 4 numbers with nothing.
pub fn probe_records(client: &dyn OriginClient, state: &mut TrustState, keep_going: &dyn Fn() -> bool) -> Vec<Value> {
    let mut found = Vec::new();
    let mut seq = state.max_seq;
    let mut misses = 0;
    while state.takes_records() && misses < 4 && found.len() < 64 && seq < i64::MAX {
        seq += 1;
        misses += 1;
        for kind in ["keyrot", "revoke"] {
            if !keep_going() {
                return found;
            }
            let Ok(bytes) = client.get(&format!("release/{kind}-{seq}.json"), 2 * MAX_RECORD_BYTES) else { continue };
            let Ok(record) = serde_json::from_slice::<Value>(&bytes) else { continue };
            if record_seq(&record) == Some(seq) && state.apply(&record).is_ok() {
                found.push(record);
                misses = 0;
                break;
            }
        }
    }
    found
}

/// Bring the store up to the origin's `release/latest.json`. `keep_going` is
/// asked before every request.
pub fn fetch_latest(
    client: &dyn OriginClient,
    store: &ChunkStore,
    keys: &[ReleaseKey],
    min_build: Option<&str>,
    now_ms: u64,
    revoked: &[String],
    keep_going: &dyn Fn() -> bool,
) -> Result<Fetched, FetchError> {
    let get = |path: &str, max: usize| {
        if !keep_going() {
            return Err(FetchError::Off);
        }
        let bytes = client.get(path, max).map_err(|e| FetchError::Http(format!("{path}: {e}")))?;
        if bytes.len() > max {
            return Err(FetchError::Http(format!("{path}: over {max} bytes")));
        }
        Ok(bytes)
    };
    let latest = get("release/latest.json", MAX_ANNOUNCE_BYTES)?;
    let ann = verify_announcement(&latest, keys, now_ms).map_err(FetchError::Refused)?;
    if revoked.contains(&ann.build) {
        return Err(FetchError::Refused("revoked"));
    }
    let bytes = get(&format!("release/manifest-{}.json", ann.build), MAX_MANIFEST_BYTES)?;
    let held = store.builds(keys, now_ms);
    let installed = held.first().map(|b| Installed { build: &b.manifest.build, hash: &b.manifest.hash });
    let manifest = verify_manifest(&bytes, &Trust { keys, min_build, installed, now_ms }).map_err(FetchError::Refused)?;
    if manifest.build != ann.build || manifest.hash != ann.manifest_hash {
        return Err(FetchError::Refused("not-the-announced-manifest"));
    }
    let mut fetched = Fetched { build: manifest.build.clone(), bytes: 0, chunks: 0 };
    for (hash, len) in manifest.chunks() {
        if store.get(hash).is_some() {
            continue;
        }
        let chunk = get(&format!("release/chunk/{hash}"), len)?;
        if chunk.len() != len || sha256_hex(&chunk) != hash {
            return Err(FetchError::BadChunk(hash.to_string()));
        }
        store.put(hash, &chunk).map_err(|e| FetchError::Store(e.to_string()))?;
        fetched.bytes += len as u64;
        fetched.chunks += 1;
    }
    let store_err = |e: std::io::Error| FetchError::Store(e.to_string());
    store.commit(&manifest, &bytes, keys, now_ms).map_err(store_err)?;
    write_atomic(&store.dir().join("latest.json"), &latest).map_err(store_err)?;
    Ok(fetched)
}
