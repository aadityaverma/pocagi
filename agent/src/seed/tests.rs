//! Loopback and fakes only: an in-memory origin and in-process channels.

use super::canon::canon_without;
use super::channel::{fake::FakeChannel, fake::Sent, Frame};
use super::manifest::{sha256_hex, verify_announcement, verify_manifest, Installed, ReleaseKey, Trust, CHUNK_SIZE};
use super::origin::{FetchError, OriginClient};
use super::store::ChunkStore;
use super::{Caps, SeedConfig, Seeder, UploadSlots};
use crate::audit::AuditLog;
use crate::policy::{hex_decode, hex_encode, ManualClock, OwnerConsole, Policy, PolicyConfig, PolicyEngine};
use ed25519_dalek::{Signer, SigningKey};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

/// The test clock: 2026-12-23T12:00:00Z, the time in the JS vectors.
pub(crate) const NOW: u64 = 1_798_027_200_000;

fn fixture(name: &str) -> Value {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../test/fixtures/release/");
    serde_json::from_str(&std::fs::read_to_string(format!("{path}{name}")).unwrap()).unwrap()
}

fn vectors() -> Value {
    fixture("vectors.json")
}

fn signer(name: &str) -> SigningKey {
    let seed = hex_decode(fixture("keys.json")["keys"][name]["seed"].as_str().unwrap()).unwrap();
    SigningKey::from_bytes(&seed.try_into().unwrap())
}

fn key(name: &str) -> ReleaseKey {
    ReleaseKey::from_hex(fixture("keys.json")["keys"][name]["pk"].as_str().unwrap()).unwrap()
}

pub(crate) fn release_key_hex() -> String {
    fixture("keys.json")["keys"]["release_A"]["pk"].as_str().unwrap().into()
}

fn keys() -> Vec<ReleaseKey> {
    vec![key("release_A")]
}

fn trust(keys: &[ReleaseKey]) -> Trust<'_> {
    Trust { keys, min_build: None, installed: None, now_ms: NOW }
}

fn sign(domain: &str, mut record: Value, name: &str) -> Vec<u8> {
    let msg = format!("{domain}{}", canon_without(&record, "sig").unwrap());
    record["sig"] = hex_encode(&signer(name).sign(msg.as_bytes()).to_bytes()).into();
    serde_json::to_vec(&record).unwrap()
}

fn data(n: usize, k: usize) -> Vec<u8> {
    (0..n).map(|i| ((i * k + 7) & 255) as u8).collect()
}

/// A signed manifest over `files`, its chunks and its announcement.
pub(crate) struct Release {
    pub(crate) build: String,
    manifest: Vec<u8>,
    latest: Vec<u8>,
    chunks: HashMap<String, Vec<u8>>,
}

fn release(build: &str, files: &[(&str, Vec<u8>)]) -> Release {
    let mut chunks = HashMap::new();
    let list: Vec<Value> = files
        .iter()
        .map(|(path, bytes)| {
            let hashes: Vec<String> = bytes
                .chunks(CHUNK_SIZE)
                .map(|c| {
                    chunks.insert(sha256_hex(c), c.to_vec());
                    sha256_hex(c)
                })
                .collect();
            json!({ "path": path, "size": bytes.len(), "type": "application/octet-stream", "sha256": sha256_hex(bytes), "chunks": hashes })
        })
        .collect();
    let id = key("release_A").id().to_string();
    let manifest = sign(
        "pocagi.release.v1\0",
        json!({ "schema": "pocagi.release/v1", "build": build, "prev": null, "createdAt": "2026-12-23T12:00:00Z", "chunkSize": CHUNK_SIZE, "keyId": id, "files": list }),
        "release_A",
    );
    let hash = verify_manifest(&manifest, &trust(&keys())).unwrap().hash;
    let latest = sign(
        "pocagi.latest.v1\0",
        json!({ "schema": "pocagi.latest/v1", "build": build, "manifestHash": hash, "keyId": id, "ts": NOW / 1000 }),
        "release_A",
    );
    Release { build: build.into(), manifest, latest, chunks }
}

/// The release in the JS vectors: a 302144-byte file and a small page.
pub(crate) fn vector_release() -> Release {
    let v = vectors();
    let big = data(v["bigLen"].as_u64().unwrap() as usize, 31);
    let page = hex_decode(v["pageHex"].as_str().unwrap()).unwrap();
    let chunks = [&big[..CHUNK_SIZE], &big[CHUNK_SIZE..], &page[..]];
    Release {
        build: "20261223120000".into(),
        manifest: v["release"]["text"].as_str().unwrap().into(),
        latest: v["latest"]["text"].as_str().unwrap().into(),
        chunks: chunks.iter().map(|c| (sha256_hex(c), c.to_vec())).collect(),
    }
}

#[derive(Default)]
pub(crate) struct FakeOrigin {
    files: HashMap<String, Vec<u8>>,
    asked: RefCell<Vec<String>>,
}

impl FakeOrigin {
    pub(crate) fn publish(r: &Release) -> FakeOrigin {
        let mut o = FakeOrigin::default();
        o.files.insert("release/latest.json".into(), r.latest.clone());
        o.files.insert(format!("release/manifest-{}.json", r.build), r.manifest.clone());
        for (h, c) in &r.chunks {
            o.files.insert(format!("release/chunk/{h}"), c.clone());
        }
        o
    }
}

impl OriginClient for FakeOrigin {
    fn get(&self, path: &str, _max: usize) -> std::io::Result<Vec<u8>> {
        self.asked.borrow_mut().push(path.into());
        self.files.get(path).cloned().ok_or_else(|| std::io::Error::other("404"))
    }
}

struct Rig {
    dir: tempfile::TempDir,
    engine: PolicyEngine,
    owner: OwnerConsole,
    time: Arc<AtomicU64>,
    slots: UploadSlots,
}

impl Rig {
    /// Granted and enabled unless a test says otherwise.
    fn new() -> Rig {
        let (engine, owner) = Policy::new(PolicyConfig::default(), Arc::new(ManualClock::new(NOW / 1000)));
        owner.set_seeding(true, "test");
        Rig { dir: tempfile::tempdir().unwrap(), engine, owner, time: Arc::new(AtomicU64::new(NOW)), slots: UploadSlots::default() }
    }

    fn config(&self) -> SeedConfig {
        let mut c = SeedConfig::new(keys());
        c.enabled = true;
        c
    }

    fn store(&self) -> ChunkStore {
        ChunkStore::open(self.dir.path().join("seed")).unwrap()
    }

    fn audit_text(&self) -> String {
        std::fs::read_to_string(self.dir.path().join("audit.jsonl")).unwrap()
    }

    fn seeder(&self, cfg: SeedConfig) -> Seeder {
        let audit = Arc::new(AuditLog::open(self.dir.path().join("audit.jsonl")).unwrap());
        let time = self.time.clone();
        Seeder::new(cfg, self.store(), self.engine.clone(), audit, self.slots.clone()).with_clock(move || time.load(Ordering::SeqCst))
    }

    /// A seeder that has fetched `r`.
    fn holding(&self, r: &Release, caps: Caps) -> Seeder {
        let mut cfg = self.config();
        cfg.caps = caps;
        let mut s = self.seeder(cfg);
        s.sync(&FakeOrigin::publish(r)).unwrap();
        s
    }

    fn advance(&self, ms: u64) {
        self.time.fetch_add(ms, Ordering::SeqCst);
    }
}

fn connect(s: &mut Seeder, peer: &str) -> FakeChannel {
    let ch = FakeChannel::default();
    assert!(s.add_peer(peer, Box::new(ch.clone())));
    ch
}

fn want(s: &mut Seeder, peer: &str, id: u64, k: &str, h: &str) {
    s.on_frame(peer, Frame::Text(&json!({ "t": "want", "id": id, "k": k, "h": h }).to_string()));
}

/// The `t` of each text frame sent since the last call.
fn kinds(ch: &FakeChannel) -> Vec<String> {
    ch.texts().iter().map(|m| m["t"].as_str().unwrap().to_string()).collect()
}

/// Three small chunks, one per file.
fn small() -> (Release, Vec<String>) {
    let r = release("20261223120000", &[("a", data(1000, 3)), ("b", data(1000, 5)), ("c", data(1000, 9))]);
    let h = [3, 5, 9].map(|k| sha256_hex(&data(1000, k))).to_vec();
    (r, h)
}

// ---- cross-check against the JavaScript reference ----

#[test]
fn canonical_bytes_hash_and_signature_match_js() {
    let v = vectors();
    for (name, domain) in [("release", "pocagi.release.v1\0"), ("tricky", "pocagi.release.v1\0"), ("latest", "pocagi.latest.v1\0")] {
        let case = &v[name];
        let record: Value = serde_json::from_str(case["text"].as_str().unwrap()).unwrap();
        let msg = format!("{domain}{}", canon_without(&record, "sig").unwrap());
        assert_eq!(hex_encode(msg.as_bytes()), case["signedBytesHex"].as_str().unwrap(), "{name}");
        assert_eq!(hex_encode(&Sha256::digest(msg.as_bytes())), case["hash"].as_str().unwrap(), "{name}");
        assert_eq!(hex_encode(&signer("release_A").sign(msg.as_bytes()).to_bytes()), case["sig"].as_str().unwrap(), "{name}");
    }
    for name in ["release", "tricky"] {
        let m = verify_manifest(v[name]["text"].as_str().unwrap().as_bytes(), &trust(&keys())).unwrap();
        assert_eq!(m.hash, v[name]["hash"].as_str().unwrap());
    }
    let a = verify_announcement(v["latest"]["text"].as_str().unwrap().as_bytes(), &keys(), NOW).unwrap();
    assert_eq!(a.manifest_hash, v["release"]["hash"].as_str().unwrap());
}

/// Replays the session recorded from `peer.js` and expects the same frames.
#[test]
fn channel_frames_match_the_js_server() {
    let rig = Rig::new();
    let mut r = vector_release();
    r.latest.clear();
    let mut s = rig.seeder(rig.config());
    // Fetch with the signed announcement, then drop it: the recording has none.
    let mut origin = FakeOrigin::publish(&r);
    origin.files.insert("release/latest.json".into(), vectors()["latest"]["text"].as_str().unwrap().into());
    s.sync(&origin).unwrap();
    std::fs::remove_file(rig.store().dir().join("latest.json")).unwrap();
    s.reload();

    let v = vectors();
    let ch = FakeChannel::default();
    for step in v["steps"].as_array().unwrap() {
        match step["send"].as_str() {
            None => assert!(s.add_peer("p", Box::new(ch.clone()))),
            Some(text) => s.on_frame("p", Frame::Text(text)),
        }
        s.pump();
        let got: Vec<Value> = ch
            .take()
            .into_iter()
            .map(|f| match f {
                Sent::Text(t) => json!({ "text": serde_json::from_str::<Value>(&t).unwrap() }),
                Sent::Binary(b) => json!({ "head": hex_encode(&b[..8]), "len": b.len() - 8, "sha256": sha256_hex(&b[8..]) }),
            })
            .collect();
        let expected: Vec<Value> = step["got"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| match f["text"].as_str() {
                Some(t) => json!({ "text": serde_json::from_str::<Value>(t).unwrap() }),
                None => f.clone(),
            })
            .collect();
        assert_eq!(got, expected, "after {}", step["send"]);
        rig.advance(1000);
    }
}

// ---- verification ----

#[test]
fn a_wrong_key_or_an_altered_manifest_is_refused() {
    let r = vector_release();
    let why = |bytes: &[u8], keys: &[ReleaseKey]| verify_manifest(bytes, &trust(keys)).map(|_| ()).unwrap_err();
    assert_eq!(why(&r.manifest, &[key("release_B")]), "unknown-key");
    assert_eq!(why(&r.manifest, &[]), "unknown-key");
    let altered = String::from_utf8(r.manifest.clone()).unwrap().replace("app.wasm", "apq.wasm");
    assert_eq!(why(altered.as_bytes(), &keys()), "bad-sig");
    // Signed by another key but claiming the pinned one.
    let mut m: Value = serde_json::from_slice(&r.manifest).unwrap();
    m.as_object_mut().unwrap().remove("sig");
    assert_eq!(why(&sign("pocagi.release.v1\0", m.clone(), "release_B"), &keys()), "bad-sig");
    // A share signature never validates as a release.
    assert_eq!(why(&sign("pocagi.share.v1\0", m.clone(), "release_A"), &keys()), "bad-sig");
    for (field, value, reason) in [
        ("schema", json!("pocagi.release/v2"), "schema-newer"),
        ("chunkSize", json!(1024), "bad-shape"),
        ("build", json!("20261399000000"), "bad-shape"),
        ("build", json!("20270101000000"), "future"),
        ("prev", json!("20261223120000"), "bad-shape"),
    ] {
        let mut bad = m.clone();
        bad[field] = value;
        assert_eq!(why(&sign("pocagi.release.v1\0", bad, "release_A"), &keys()), reason, "{field}");
    }
    for path in ["sw.js", "../x", "/x", "a//b", "models/x", "x.gguf", "a?b"] {
        let mut bad = m.clone();
        bad["files"][0]["path"] = path.into();
        assert_eq!(why(&sign("pocagi.release.v1\0", bad, "release_A"), &keys()), "bad-shape", "{path}");
    }
    let t = Trust { min_build: Some("20261224000000"), ..trust(&[]) };
    let keys = keys();
    assert_eq!(verify_manifest(&r.manifest, &Trust { keys: &keys, ..t }).unwrap_err(), "min-build");
    let newer = Installed { build: "20261224000000", hash: "" };
    assert_eq!(verify_manifest(&r.manifest, &Trust { installed: Some(newer), ..trust(&keys) }).unwrap_err(), "rollback");
    let same = Installed { build: "20261223120000", hash: "00" };
    assert_eq!(verify_manifest(&r.manifest, &Trust { installed: Some(same), ..trust(&keys) }).unwrap_err(), "equivocation");
}

// ---- store and fetching ----

#[test]
fn a_tampered_chunk_is_refused_on_fetch_and_on_read() {
    let rig = Rig::new();
    let (r, h) = small();
    let mut s = rig.seeder(rig.config());
    let mut origin = FakeOrigin::publish(&r);
    origin.files.insert(format!("release/chunk/{}", h[1]), data(1000, 11));
    assert_eq!(s.sync(&origin), Err(FetchError::BadChunk(h[1].clone())));
    assert!(rig.store().builds(&keys(), NOW).is_empty(), "nothing is committed");
    assert!(rig.store().get(&h[1]).is_none());
    assert!(rig.store().put(&h[1], b"other").is_err());

    s.sync(&FakeOrigin::publish(&r)).unwrap();
    let ch = connect(&mut s, "p");
    ch.take();
    // Damaged on disk afterwards: never served, and deleted.
    let path = rig.store().dir().join("chunks").join(&h[0]);
    std::fs::write(&path, data(1000, 11)).unwrap();
    want(&mut s, "p", 1, "c", &h[0]);
    s.pump();
    assert_eq!(kinds(&ch), ["none"]);
    assert!(!path.exists());
    assert_eq!(rig.slots.in_use(), 0);
}

#[test]
fn a_wrong_origin_signature_fetches_no_chunks() {
    let rig = Rig::new();
    let (r, _) = small();
    let mut cfg = rig.config();
    cfg.keys = vec![key("release_B")];
    let origin = FakeOrigin::publish(&r);
    assert_eq!(rig.seeder(cfg).sync(&origin), Err(FetchError::Refused("unknown-key")));
    assert_eq!(*origin.asked.borrow(), ["release/latest.json"]);
}

#[test]
fn only_two_builds_are_kept_and_old_ones_are_not_refetched() {
    let rig = Rig::new();
    let shared = data(500, 13);
    let builds: Vec<Release> = ["20261220000000", "20261221000000", "20261222000000"]
        .iter()
        .enumerate()
        .map(|(i, b)| release(b, &[("own", data(100, 2 * i + 3)), ("shared", shared.clone())]))
        .collect();
    let mut s = rig.seeder(rig.config());
    for (i, r) in builds.iter().enumerate() {
        let got = s.sync(&FakeOrigin::publish(r)).unwrap();
        assert_eq!(got.chunks, if i == 0 { 2 } else { 1 }, "only changed chunks move");
    }
    let held: Vec<String> = rig.store().builds(&keys(), NOW).iter().map(|b| b.manifest.build.clone()).collect();
    assert_eq!(held, ["20261222000000", "20261221000000"]);
    assert!(rig.store().get(&sha256_hex(&data(100, 3))).is_none(), "the oldest build's chunk is gone");
    assert!(rig.store().get(&sha256_hex(&shared)).is_some());
    assert_eq!(std::fs::read_dir(rig.store().dir().join("manifests")).unwrap().count(), 2);
    assert_eq!(s.sync(&FakeOrigin::publish(&builds[0])), Err(FetchError::Refused("rollback")));

    let mut cfg = rig.config();
    cfg.min_build = Some("20261222000000".into());
    let mut raised = rig.seeder(cfg);
    assert_eq!(connect(&mut raised, "p").texts()[0]["builds"].as_array().unwrap().len(), 1, "below the floor");

    let ch = connect(&mut s, "p");
    let msgs = ch.texts();
    assert_eq!(msgs[0]["builds"].as_array().unwrap().len(), 2);
    assert_eq!(msgs[1]["t"], "announce");
    assert_eq!(msgs[1]["msg"]["build"], "20261222000000");
}

// ---- opt-in ----

#[test]
fn off_unless_the_config_and_the_owner_both_say_so() {
    let rig = Rig::new();
    let (r, h) = small();
    assert!(!SeedConfig::new(keys()).enabled);
    let (fresh, _console) = Policy::new(PolicyConfig::default(), Arc::new(ManualClock::new(0)));
    assert!(!fresh.seeding_allowed(), "no grant at start");

    // Fill the store first, so only the switches decide.
    drop(rig.holding(&r, Caps::default()));
    for (enabled, granted) in [(false, false), (false, true), (true, false)] {
        rig.owner.set_seeding(granted, "test");
        let mut cfg = rig.config();
        cfg.enabled = enabled;
        let mut s = rig.seeder(cfg);
        let origin = FakeOrigin::publish(&r);
        assert_eq!(s.sync(&origin), Err(FetchError::Off));
        assert!(origin.asked.borrow().is_empty(), "no traffic while off");
        let ch = connect(&mut s, "p");
        want(&mut s, "p", 1, "c", &h[0]);
        s.pump();
        let msgs = ch.texts();
        assert_eq!(msgs[0], json!({ "t": "have", "builds": [] }));
        assert_eq!(msgs[1], json!({ "t": "none", "id": 1 }));
        assert_eq!(msgs.len(), 2);
    }
}

#[test]
fn pause_all_stops_an_upload_and_withdraws_the_offer() {
    let rig = Rig::new();
    let (r, h) = small();
    let mut s = rig.holding(&r, Caps::default());
    let (busy, idle) = (connect(&mut s, "busy"), connect(&mut s, "idle"));
    busy.set_stuck(true);
    want(&mut s, "busy", 1, "c", &h[0]);
    assert!(s.pump());
    idle.take();
    rig.owner.pause_all();
    assert!(!s.pump());
    assert!(busy.closed());
    assert_eq!(rig.slots.in_use(), 0);
    assert_eq!(idle.texts(), [json!({ "t": "have", "builds": [] })]);
    assert!(rig.audit_text().contains("0 of 1000 bytes, seeding switched off"));
    rig.owner.resume();
    s.pump();
    assert_eq!(idle.texts()[0]["builds"].as_array().unwrap().len(), 1);
}

// ---- caps and limits ----

#[test]
fn upload_slots_are_shared_and_one_per_peer() {
    let rig = Rig::new();
    let (r, h) = small();
    let mut s = rig.holding(&r, Caps::default());
    let chans: Vec<FakeChannel> = ["a", "b", "c"].iter().map(|p| connect(&mut s, p)).collect();
    chans.iter().for_each(|c| {
        c.take();
        c.set_stuck(true);
    });
    want(&mut s, "a", 1, "c", &h[0]);
    want(&mut s, "a", 2, "c", &h[1]);
    assert_eq!(kinds(&chans[0]), ["meta", "busy"], "one upload per peer");
    // Another channel of this process holds the second slot.
    let other = rig.slots.try_take(2).unwrap();
    want(&mut s, "b", 1, "c", &h[0]);
    assert_eq!(kinds(&chans[1]), ["busy"]);
    drop(other);
    want(&mut s, "b", 2, "c", &h[0]);
    want(&mut s, "c", 1, "c", &h[0]);
    assert_eq!(kinds(&chans[1]), ["meta"]);
    assert_eq!(kinds(&chans[2]), ["busy"], "two uploads at most");
    chans.iter().for_each(|c| c.set_stuck(false));
    assert!(!s.pump());
    assert_eq!(rig.slots.in_use(), 0);
    assert_eq!(kinds(&chans[0]), ["end"]);
}

#[test]
fn a_peer_that_stops_reading_loses_the_slot() {
    let rig = Rig::new();
    let (r, h) = small();
    let mut s = rig.holding(&r, Caps::default());
    let ch = connect(&mut s, "p");
    ch.set_stuck(true);
    want(&mut s, "p", 1, "c", &h[0]);
    rig.advance(29_000);
    assert!(s.pump());
    rig.advance(1_000);
    assert!(!s.pump());
    assert!(ch.closed());
    assert_eq!((rig.slots.in_use(), s.peer_count()), (0, 0));
}

#[test]
fn daily_and_per_peer_budgets_hold_across_a_restart() {
    let rig = Rig::new();
    let (r, h) = small();
    let caps = Caps { per_peer_daily_bytes: 2000, daily_bytes: 3000, ..Caps::default() };
    let ask = |s: &mut Seeder, ch: &FakeChannel, peer: &str, id: u64| {
        ch.take();
        want(s, peer, id, "c", &h[0]);
        s.pump();
        kinds(ch)[0].clone()
    };
    let mut s = rig.holding(&r, caps.clone());
    let a = connect(&mut s, "a");
    assert_eq!(ask(&mut s, &a, "a", 1), "meta");
    assert_eq!(ask(&mut s, &a, "a", 2), "meta");
    assert_eq!(ask(&mut s, &a, "a", 3), "busy", "per-peer budget");
    drop(s);
    let mut cfg = rig.config();
    cfg.caps = caps;
    let mut s = rig.seeder(cfg);
    let (a, b) = (connect(&mut s, "a"), connect(&mut s, "b"));
    assert_eq!(ask(&mut s, &a, "a", 4), "busy", "remembered");
    assert_eq!(ask(&mut s, &b, "b", 1), "meta");
    assert_eq!(s.budget_left("b"), 0);
    assert_eq!(ask(&mut s, &b, "b", 2), "none", "daily total used up: not serving");
    let c = connect(&mut s, "c");
    assert_eq!(c.texts()[0], json!({ "t": "have", "builds": [] }));
    rig.advance(86_400_000);
    assert_eq!(ask(&mut s, &a, "a", 5), "meta", "a new day");
}

#[test]
fn every_served_byte_is_in_the_audit_log() {
    let rig = Rig::new();
    let (r, h) = small();
    let mut s = rig.holding(&r, Caps::default());
    connect(&mut s, "p");
    want(&mut s, "p", 1, "c", &h[0]);
    s.pump();
    let log = AuditLog::read_all(rig.dir.path().join("audit.jsonl")).unwrap();
    assert_eq!(log[0].tool, "seed.fetch");
    assert!(log[0].summary.contains("3000 bytes in 3 chunks"), "{}", log[0].summary);
    assert_eq!((log[1].tool.as_str(), log[1].peer.id.as_str()), ("seed.serve", "bundle:p"));
    assert_eq!(log[1].summary, format!("chunk {}: 1000 of 1000 bytes, done", h[0]));
    assert_eq!((s.stats.served, s.stats.served_bytes, s.stats.sent_bytes), (1, 1000, 1000));
}

#[test]
fn request_floods_are_slowed_then_cut_off() {
    let rig = Rig::new();
    let (r, _) = small();
    let mut s = rig.holding(&r, Caps::default());
    let ch = connect(&mut s, "p");
    ch.take();
    let missing = "0".repeat(64);
    for id in 0..9 {
        want(&mut s, "p", id, "c", &missing);
    }
    let msgs = ch.texts();
    assert_eq!(msgs[7]["t"], "none");
    assert_eq!(msgs[8], json!({ "t": "busy", "id": 8, "retryMs": 1000 }));
    for id in 9..80 {
        want(&mut s, "p", id, "c", &missing);
    }
    assert!(ch.closed(), "over 64 excess wants in a second");
    assert_eq!(s.stats.violations, 1);

    // One strike per second of abuse: five close the link.
    let ch = connect(&mut s, "q");
    for round in 0..5 {
        assert!(!ch.closed(), "round {round}");
        rig.advance(1000);
        for id in 0..20 {
            want(&mut s, "q", id, "c", &missing);
        }
    }
    assert!(ch.closed());
}

#[test]
fn gossip_floods_and_duplicate_ids_close_the_link() {
    let rig = Rig::new();
    let (r, h) = small();
    let mut s = rig.holding(&r, Caps::default());
    let ch = connect(&mut s, "p");
    ch.take();
    for _ in 0..102 {
        s.on_frame("p", Frame::Text(r#"{"t":"sync"}"#));
    }
    assert_eq!(kinds(&ch), ["have", "have"], "the burst, then ignored");
    assert!(!ch.closed());
    s.on_frame("p", Frame::Text(r#"{"t":"sync"}"#));
    assert!(ch.closed());

    let ch = connect(&mut s, "d");
    ch.set_stuck(true);
    want(&mut s, "d", 7, "c", &h[0]);
    want(&mut s, "d", 7, "c", &h[1]);
    assert!(ch.closed());
    assert_eq!(rig.slots.in_use(), 0);
}

#[test]
fn the_announcement_is_repeated_every_ten_minutes() {
    let rig = Rig::new();
    let (r, _) = small();
    let mut s = rig.holding(&r, Caps::default());
    let ch = connect(&mut s, "p");
    assert_eq!(kinds(&ch), ["have", "announce"]);
    rig.advance(599_000);
    s.pump();
    assert!(ch.texts().is_empty());
    rig.advance(1_000);
    s.pump();
    assert_eq!(kinds(&ch), ["announce"]);
}

// ---- rotation and revoke records (6.4, 7.2) ----

const ROTATE: &str = "pocagi.keyrot.v1\0";
const REVOKE: &str = "pocagi.revoke.v1\0";

fn record(domain: &str, body: Value, by: &str) -> Value {
    let mut body = body;
    body["createdAt"] = "2026-12-23T12:00:00Z".into();
    body["keyId"] = key(by).id().into();
    serde_json::from_slice(&sign(domain, body, by)).unwrap()
}

fn revoke(seq: u64, builds: &[&str], by: &str) -> Value {
    record(REVOKE, json!({ "schema": "pocagi.revoke/v1", "seq": seq, "builds": builds, "keys": [] }), by)
}

/// Adds release_B and lets release_A sign nothing after `until`.
fn rotate(seq: u64, until: &str) -> Value {
    let add = json!([{ "keyId": key("release_B").id(), "pk": fixture("keys.json")["keys"]["release_B"]["pk"], "role": "release" }]);
    let retire = json!([{ "keyId": key("release_A").id(), "validUntilBuild": until }]);
    record(ROTATE, json!({ "schema": "pocagi.keyrot/v1", "seq": seq, "add": add, "retire": retire }), "rotation_A")
}

/// The same release, signed by release_B.
fn by_b(build: &str, files: &[(&str, Vec<u8>)]) -> Release {
    let mut r = release(build, files);
    let mut m: Value = serde_json::from_slice(&r.manifest).unwrap();
    m["keyId"] = key("release_B").id().into();
    r.manifest = sign("pocagi.release.v1\0", m, "release_B");
    let keys = [key("release_B")];
    let mut a: Value = serde_json::from_slice(&r.latest).unwrap();
    a["keyId"] = key("release_B").id().into();
    a["manifestHash"] = verify_manifest(&r.manifest, &trust(&keys)).unwrap().hash.into();
    r.latest = sign("pocagi.latest.v1\0", a, "release_B");
    r
}

fn pinned_rotation(rig: &Rig) -> SeedConfig {
    let mut c = rig.config();
    c.rotation_keys = vec![key("rotation_A")];
    c
}

fn announce(s: &mut Seeder, peer: &str, msg: &Value) {
    s.on_frame(peer, Frame::Text(&json!({ "t": "announce", "msg": msg }).to_string()));
}

#[test]
fn records_signed_by_the_js_tooling_are_accepted() {
    let v = fixture("records.json");
    let mut t = super::records::TrustState::new(keys(), vec![key("rotation_A")]);
    t.apply(&v["keyrot"]).unwrap();
    t.apply(&v["revoke"]).unwrap();
    assert_eq!(t.revoked_builds, ["20261223120000"]);
    let js: Vec<&str> = v["active"].as_array().unwrap().iter().filter(|k| k["role"] == "release").map(|k| k["keyId"].as_str().unwrap()).collect();
    assert_eq!(t.release_keys().iter().map(ReleaseKey::id).collect::<Vec<_>>(), js);
}

#[test]
fn a_bad_record_changes_nothing() {
    let mut t = super::records::TrustState::new(keys(), vec![key("rotation_A")]);
    // Only a pinned rotation key signs records.
    assert_eq!(t.apply(&revoke(1, &["20261223120000"], "release_A")), Err("unknown-key"));
    let mut altered = revoke(1, &[], "rotation_A");
    altered["builds"] = json!(["20261223120000"]);
    assert_eq!(t.apply(&altered), Err("bad-sig"));
    let mut bad = rotate(1, "20261223120000");
    bad["add"][0]["role"] = "rotation".into();
    assert_eq!(t.apply(&bad), Err("rotation-key-add"));
    let own = json!({ "keyId": key("rotation_A").id() });
    let r = record(REVOKE, json!({ "schema": "pocagi.revoke/v1", "seq": 1, "builds": [], "keys": [own] }), "rotation_A");
    assert_eq!(t.apply(&r), Err("rotation-key-revoke"));
    assert!(t.max_seq == 0 && t.revoked_builds.is_empty() && t.release_keys().len() == 1);
    t.apply(&revoke(2, &[], "rotation_A")).unwrap();
    assert_eq!(t.apply(&revoke(2, &["20261223120000"], "rotation_A")), Err("replay"));
    // Without a pinned rotation key nothing is accepted.
    let mut none = super::records::TrustState::new(keys(), Vec::new());
    assert_eq!(none.apply(&revoke(1, &[], "rotation_A")), Err("unknown-key"));
}

#[test]
fn a_revoked_build_is_no_longer_served() {
    let rig = Rig::new();
    let (r, h) = small();
    let mut s = rig.seeder(pinned_rotation(&rig));
    s.sync(&FakeOrigin::publish(&r)).unwrap();
    let ch = connect(&mut s, "p");
    ch.set_stuck(true);
    want(&mut s, "p", 1, "c", &h[0]);
    assert!(s.pump());
    ch.take();

    announce(&mut s, "p", &revoke(1, &[&r.build], "rotation_A"));
    assert_eq!(rig.slots.in_use(), 0, "the upload in flight stops");
    let msgs = ch.texts();
    assert_eq!(msgs[0], json!({ "t": "none", "id": 1 }));
    assert_eq!(msgs[1], json!({ "t": "have", "builds": [] }));
    want(&mut s, "p", 2, "c", &h[1]);
    assert_eq!(kinds(&ch), ["none"]);
    assert!(rig.audit_text().contains("0 of 1000 bytes, revoked"));
    assert_eq!(s.sync(&FakeOrigin::publish(&r)), Err(FetchError::Refused("revoked")));

    // The record is kept, and verified again, across a restart.
    drop(s);
    let mut s = rig.seeder(pinned_rotation(&rig));
    assert_eq!(s.sync(&FakeOrigin::publish(&r)), Err(FetchError::Refused("revoked")));
}

#[test]
fn a_rotated_key_is_accepted_and_an_unknown_one_refused() {
    let rig = Rig::new();
    let (old, _) = small();
    let new = by_b("20261223130000", &[("a", data(1000, 11))]);
    let mut s = rig.seeder(pinned_rotation(&rig));
    s.sync(&FakeOrigin::publish(&old)).unwrap();
    assert_eq!(s.sync(&FakeOrigin::publish(&new)), Err(FetchError::Refused("unknown-key")));

    let mut origin = FakeOrigin::publish(&new);
    origin.files.insert("release/keyrot-1.json".into(), serde_json::to_vec(&rotate(1, &old.build)).unwrap());
    assert_eq!(s.sync(&origin).unwrap().build, new.build);
    let ch = connect(&mut s, "p");
    assert_eq!(ch.texts()[0]["builds"].as_array().unwrap().len(), 2, "the old key's last build is still served");

    // The retired key signs nothing newer.
    let late = release("20261223140000", &[("a", data(1000, 13))]);
    assert_eq!(s.sync(&FakeOrigin::publish(&late)), Err(FetchError::Refused("key-retired")));
}

#[test]
fn a_record_that_skips_numbers_waits_for_the_origin() {
    let rig = Rig::new();
    let (r, _) = small();
    let mut s = rig.seeder(pinned_rotation(&rig));
    s.sync(&FakeOrigin::publish(&r)).unwrap();
    let ch = connect(&mut s, "p");
    ch.take();
    announce(&mut s, "p", &revoke(2, &[&r.build], "rotation_A"));
    assert!(s.wants_fetch() && ch.texts().is_empty());
    let mut origin = FakeOrigin::publish(&r);
    origin.files.insert("release/revoke-1.json".into(), serde_json::to_vec(&revoke(1, &[], "rotation_A")).unwrap());
    let _ = s.sync(&origin);
    assert!(!s.wants_fetch());
    assert_eq!(ch.texts().last().unwrap(), &json!({ "t": "have", "builds": [] }));
}
