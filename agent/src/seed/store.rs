//! Local release store: `chunks/<sha256>`, `manifests/<build>.json` and the
//! newest announcement. Chunks are hashed on write and again on read, at most
//! [`KEEP_BUILDS`] builds are kept, and the manifest is written last, so a
//! build exists only when all of it is there.

use super::manifest::{is_hex, sha256_hex, verify_manifest, Manifest, ReleaseKey, Trust, CHUNK_SIZE, MAX_MANIFEST_BYTES};
use crate::policy::hex_encode;
use rand::RngCore;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs;
use std::io::{Error, ErrorKind, Read};
use std::path::{Path, PathBuf};

pub const KEEP_BUILDS: usize = 2;

/// A verified, complete build and the manifest bytes peers receive.
#[derive(Clone)]
pub struct Build {
    pub manifest: Manifest,
    pub bytes: Vec<u8>,
}

#[derive(Clone)]
pub struct ChunkStore {
    dir: PathBuf,
}

/// Read at most `max` bytes; a longer file is an error.
pub(super) fn read_capped(path: &Path, max: usize) -> std::io::Result<Vec<u8>> {
    let mut out = Vec::new();
    fs::File::open(path)?.take(max as u64 + 1).read_to_end(&mut out)?;
    if out.len() > max {
        return Err(Error::new(ErrorKind::InvalidData, "file over its size limit"));
    }
    Ok(out)
}

/// Write through a temporary file, so a reader never sees half a file.
pub(super) fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut r = [0u8; 8];
    rand::rngs::OsRng.fill_bytes(&mut r);
    let tmp = path.with_extension(format!("tmp-{}", hex_encode(&r)));
    fs::write(&tmp, bytes)?;
    fs::rename(&tmp, path).inspect_err(|_| {
        let _ = fs::remove_file(&tmp);
    })
}

fn bad(what: &str) -> Error {
    Error::new(ErrorKind::InvalidData, what.to_string())
}

impl ChunkStore {
    pub fn open(dir: impl Into<PathBuf>) -> std::io::Result<ChunkStore> {
        let dir = dir.into();
        fs::create_dir_all(dir.join("chunks"))?;
        fs::create_dir_all(dir.join("manifests"))?;
        Ok(ChunkStore { dir })
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// Only a 64-hex name ever becomes a path.
    fn chunk_path(&self, hash: &str) -> Option<PathBuf> {
        is_hex(hash, 64).then(|| self.dir.join("chunks").join(hash))
    }

    pub fn put(&self, hash: &str, bytes: &[u8]) -> std::io::Result<()> {
        let path = self.chunk_path(hash).ok_or_else(|| bad("not a chunk hash"))?;
        if bytes.len() > CHUNK_SIZE || sha256_hex(bytes) != hash {
            return Err(bad("chunk does not match its hash"));
        }
        write_atomic(&path, bytes)
    }

    /// The chunk, or `None` if it is not held. A damaged entry is deleted.
    pub fn get(&self, hash: &str) -> Option<Vec<u8>> {
        let path = self.chunk_path(hash)?;
        match read_capped(&path, CHUNK_SIZE) {
            Ok(b) if sha256_hex(&b) == hash => Some(b),
            Err(e) if e.kind() == ErrorKind::NotFound => None,
            _ => {
                let _ = fs::remove_file(&path);
                None
            }
        }
    }

    /// Record a verified manifest once every chunk is present and every file
    /// hashes to what it says, then drop what two builds no longer need.
    pub fn commit(&self, manifest: &Manifest, bytes: &[u8], keys: &[ReleaseKey], now_ms: u64) -> std::io::Result<()> {
        for f in &manifest.files {
            let mut whole = Sha256::new();
            let mut size = 0u64;
            for h in &f.chunks {
                let c = self.get(h).ok_or_else(|| bad("a chunk is missing"))?;
                size += c.len() as u64;
                whole.update(&c);
            }
            if size != f.size || hex_encode(&whole.finalize()) != f.sha256 {
                return Err(bad("a file does not match the manifest"));
            }
        }
        write_atomic(&self.dir.join("manifests").join(format!("{}.json", manifest.build)), bytes)?;
        self.collect_garbage(keys, now_ms)
    }

    /// Committed builds whose signature still verifies, newest first.
    pub fn builds(&self, keys: &[ReleaseKey], now_ms: u64) -> Vec<Build> {
        let trust = Trust { keys, min_build: None, installed: None, now_ms };
        let Ok(dir) = fs::read_dir(self.dir.join("manifests")) else { return Vec::new() };
        let mut out: Vec<Build> = dir
            .flatten()
            .filter_map(|e| {
                let bytes = read_capped(&e.path(), MAX_MANIFEST_BYTES).ok()?;
                let manifest = verify_manifest(&bytes, &trust).ok()?;
                (e.file_name().to_str()? == format!("{}.json", manifest.build)).then_some(Build { manifest, bytes })
            })
            .collect();
        out.sort_by(|a, b| b.manifest.build.cmp(&a.manifest.build));
        out.truncate(KEEP_BUILDS);
        out
    }

    /// Drop a revoked build's manifest; its chunks go at the next commit.
    pub fn remove_build(&self, build: &str) {
        if build.len() == 14 && build.bytes().all(|b| b.is_ascii_digit()) {
            let _ = fs::remove_file(self.dir.join("manifests").join(format!("{build}.json")));
        }
    }

    fn collect_garbage(&self, keys: &[ReleaseKey], now_ms: u64) -> std::io::Result<()> {
        let keep = self.builds(keys, now_ms);
        let names: HashSet<String> = keep.iter().map(|b| format!("{}.json", b.manifest.build)).collect();
        let chunks: HashSet<&str> = keep.iter().flat_map(|b| &b.manifest.files).flat_map(|f| &f.chunks).map(String::as_str).collect();
        for (sub, wanted) in [("manifests", &names as &dyn Has), ("chunks", &chunks as &dyn Has)] {
            for entry in fs::read_dir(self.dir.join(sub))? {
                let entry = entry?;
                if !entry.file_name().to_str().is_some_and(|n| wanted.has(n)) {
                    fs::remove_file(entry.path())?;
                }
            }
        }
        Ok(())
    }
}

trait Has {
    fn has(&self, name: &str) -> bool;
}
impl Has for HashSet<String> {
    fn has(&self, name: &str) -> bool {
        self.contains(name)
    }
}
impl Has for HashSet<&str> {
    fn has(&self, name: &str) -> bool {
        self.contains(name)
    }
}
