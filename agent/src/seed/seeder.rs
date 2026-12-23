//! The serving side of channel 2 "bundle" (spec 9.2 and 9.5), following
//! `src/release/peer.js`: the same frames, rate limits, budgets and shared
//! upload slots. It only serves; builds come from the origin.
//!
//! Single-threaded and without I/O of its own: the carrier calls
//! [`Seeder::on_frame`] for what arrives and [`Seeder::pump`] to send.

use super::channel::{BundleChannel, Frame};
use super::manifest::{is_hex, verify_announcement, ReleaseKey};
use super::origin::{fetch_latest, probe_records, FetchError, Fetched, OriginClient};
use super::records::{describe, record_seq, TrustState};
use super::store::{read_capped, write_atomic, Build, ChunkStore};
use crate::audit::{now_ms, AuditLog};
use crate::policy::PolicyEngine;
use crate::proto::{AuditEntry, Decision, Peer};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

/// Frame payload size.
const FRAME: usize = 16 * 1024;
const MB: u64 = 1_000_000;
const DRAIN_TIMEOUT_MS: u64 = 30_000;
const STRIKE_DECAY_MS: u64 = 10_000;
const GOSSIP_INTERVAL_MS: u64 = 10_000;
const GOSSIP_BURST: f64 = 2.0;
const MAX_GOSSIP_DROPPED: u64 = 100;
const ANNOUNCE_INTERVAL_MS: u64 = 10 * 60_000;
const MAX_BUDGET_PEERS: usize = 256;
const MAX_PEERS: usize = 64;
const MAX_TEXT: usize = 64 * 1024;
const MAX_RECORDS: usize = 64;
/// Records from peers waiting for the ones before them.
const MAX_PENDING_RECORDS: usize = 8;
/// Audit entries for protocol violations per minute.
const MAX_VIOLATION_AUDITS: u32 = 60;

/// The browser's defaults (`DEFAULT_CAPS` in peer.js).
#[derive(Clone, Debug)]
pub struct Caps {
    pub max_uploads: usize,
    pub per_peer_uploads: usize,
    pub daily_bytes: u64,
    pub per_peer_daily_bytes: u64,
    pub wants_per_second: usize,
    pub max_violations: u32,
    pub flood_wants: usize,
}

impl Default for Caps {
    fn default() -> Caps {
        Caps {
            max_uploads: 2,
            per_peer_uploads: 1,
            daily_bytes: 500 * MB,
            per_peer_daily_bytes: 150 * MB,
            wants_per_second: 8,
            max_violations: 5,
            flood_wants: 64,
        }
    }
}

pub struct SeedConfig {
    /// Off unless the config says otherwise. The owner must also grant it
    /// ([`crate::policy::OwnerConsole::set_seeding`]).
    pub enabled: bool,
    pub keys: Vec<ReleaseKey>,
    /// Pinned rotation keys (6.1). Without one, no record is accepted.
    pub rotation_keys: Vec<ReleaseKey>,
    pub min_build: Option<String>,
    pub caps: Caps,
}

impl SeedConfig {
    pub fn new(keys: Vec<ReleaseKey>) -> SeedConfig {
        SeedConfig { enabled: false, keys, rotation_keys: Vec::new(), min_build: None, caps: Caps::default() }
    }
}

/// The upload counter every upload channel of this process shares (9.5).
#[derive(Clone, Default)]
pub struct UploadSlots(Arc<AtomicUsize>);

impl UploadSlots {
    pub fn try_take(&self, max: usize) -> Option<Slot> {
        self.0
            .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |n| (n < max).then_some(n + 1))
            .ok()
            .map(|_| Slot(self.0.clone()))
    }

    pub fn in_use(&self) -> usize {
        self.0.load(Ordering::SeqCst)
    }
}

/// Freed on drop.
pub struct Slot(Arc<AtomicUsize>);

impl Drop for Slot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

#[derive(Default, Serialize, Deserialize)]
struct Budget {
    /// Days since the unix epoch (UTC).
    day: u64,
    total: u64,
    peers: BTreeMap<String, u64>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Stats {
    /// Uploads started and bytes charged to the budget.
    pub served: u64,
    pub served_bytes: u64,
    /// Bytes actually put on the wire.
    pub sent_bytes: u64,
    pub violations: u64,
}

struct Upload {
    id: u32,
    /// `chunk <hash>` or `manifest <hash>`, for the audit log.
    what: String,
    /// The chunk or manifest hash.
    hash: String,
    bytes: Vec<u8>,
    sent: usize,
    last_progress: u64,
    _slot: Slot,
}

struct Bucket {
    tokens: f64,
    at: u64,
}

struct Link {
    channel: Box<dyn BundleChannel>,
    upload: Option<Upload>,
    want_times: VecDeque<u64>,
    excess: VecDeque<u64>,
    strikes: u32,
    strike_at: u64,
    buckets: HashMap<&'static str, Bucket>,
    dropped: (u64, u64),
}

impl Link {
    fn send(&mut self, v: Value) {
        // A dead channel is noticed by the next pump.
        let _ = self.channel.send_text(&v.to_string());
    }
}

/// `Err` is a protocol violation: the link is closed.
type Outcome = Result<(), &'static str>;

pub struct Seeder {
    cfg: SeedConfig,
    store: ChunkStore,
    grants: PolicyEngine,
    audit: Arc<AuditLog>,
    slots: UploadSlots,
    clock: Box<dyn Fn() -> u64 + Send>,
    storage_low: Box<dyn Fn() -> bool + Send>,
    builds: Vec<Build>,
    chunks: HashSet<String>,
    /// The signed latest-build message, only if we hold that build.
    announcement: Option<Value>,
    /// What was last broadcast, and when.
    announced: (Option<Value>, u64),
    links: HashMap<String, Link>,
    budget: Budget,
    advertised: bool,
    audit_broken: bool,
    violation_audits: (u64, u32),
    pub stats: Stats,
    trust: TrustState,
    /// Accepted records, by seq; kept in `records.json` and verified again on load.
    records: Vec<Value>,
    pending_records: Vec<Value>,
}

/// A fetch from the origin, which can run on its own thread.
pub struct FetchJob {
    store: ChunkStore,
    trust: TrustState,
    min_build: Option<String>,
    now_ms: u64,
    grants: PolicyEngine,
}

pub struct FetchOutcome {
    records: Vec<Value>,
    result: Result<Fetched, FetchError>,
}

impl FetchJob {
    /// New records first, then the newest build they allow. Stops when
    /// seeding is switched off or paused.
    pub fn run(mut self, client: &dyn OriginClient) -> FetchOutcome {
        let on = || self.grants.seeding_allowed();
        let records = probe_records(client, &mut self.trust, &on);
        let result = fetch_latest(
            client,
            &self.store,
            &self.trust.release_keys(),
            self.min_build.as_deref(),
            self.now_ms,
            &self.trust.revoked_builds,
            &on,
        );
        FetchOutcome { records, result }
    }
}

impl Seeder {
    pub fn new(cfg: SeedConfig, store: ChunkStore, grants: PolicyEngine, audit: Arc<AuditLog>, slots: UploadSlots) -> Seeder {
        let budget = read_capped(&store.dir().join("budget.json"), 64 * 1024)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        let trust = TrustState::new(cfg.keys.clone(), cfg.rotation_keys.clone());
        let mut kept: Vec<Value> = read_capped(&store.dir().join("records.json"), 512 * 1024)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        kept.sort_by_key(|r| record_seq(r).unwrap_or(0));
        let mut s = Seeder {
            trust,
            records: Vec::new(),
            pending_records: Vec::new(),
            cfg,
            store,
            grants,
            audit,
            slots,
            clock: Box::new(now_ms),
            storage_low: Box::new(|| false),
            builds: Vec::new(),
            chunks: HashSet::new(),
            announcement: None,
            announced: (None, 0),
            links: HashMap::new(),
            budget,
            advertised: false,
            audit_broken: false,
            violation_audits: (0, 0),
            stats: Stats::default(),
        };
        for record in kept {
            if s.trust.apply(&record).is_ok() {
                s.records.push(record);
            }
        }
        s.reload();
        s.announced = (s.announcement.clone(), s.now());
        s
    }

    pub fn with_clock(mut self, clock: impl Fn() -> u64 + Send + 'static) -> Seeder {
        self.clock = Box::new(clock);
        self.reload();
        self.announced = (self.announcement.clone(), self.now());
        self
    }

    /// Serving stops while this says storage is low.
    pub fn with_storage_probe(mut self, low: impl Fn() -> bool + Send + 'static) -> Seeder {
        self.storage_low = Box::new(low);
        self
    }

    fn now(&self) -> u64 {
        (self.clock)()
    }

    /// The config flag and the owner's grant, and not paused.
    pub fn allowed(&self) -> bool {
        self.cfg.enabled && self.grants.seeding_allowed()
    }

    /// Re-read the store (after a fetch).
    pub fn reload(&mut self) {
        let now = self.now();
        let keys = self.trust.release_keys();
        self.builds = self.store.builds(&keys, now);
        self.builds.retain(|b| !self.trust.revoked_builds.contains(&b.manifest.build));
        // A raised floor also stops serving what is already held.
        let floor = self.cfg.min_build.as_deref().unwrap_or("");
        self.builds.retain(|b| b.manifest.build.as_str() >= floor);
        self.chunks = self.builds.iter().flat_map(|b| &b.manifest.files).flat_map(|f| f.chunks.clone()).collect();
        let newest = self.builds.first();
        self.announcement = read_capped(&self.store.dir().join("latest.json"), 1024).ok().and_then(|bytes| {
            let a = verify_announcement(&bytes, &keys, now).ok()?;
            let held = newest.is_some_and(|b| b.manifest.build == a.build && b.manifest.hash == a.manifest_hash);
            held.then(|| serde_json::from_slice(&bytes).ok()).flatten()
        });
    }

    /// Fetch the origin's newest build. Does nothing while seeding is off.
    pub fn sync(&mut self, client: &dyn OriginClient) -> Result<Fetched, FetchError> {
        let outcome = self.fetch_job().ok_or(FetchError::Off)?.run(client);
        self.finish_fetch(outcome)
    }

    /// What [`sync`](Self::sync) does, to run elsewhere; `None` while off.
    pub fn fetch_job(&mut self) -> Option<FetchJob> {
        self.allowed().then(|| FetchJob {
            store: self.store.clone(),
            trust: self.trust.clone(),
            min_build: self.cfg.min_build.clone(),
            now_ms: self.now(),
            grants: self.grants.clone(),
        })
    }

    pub fn finish_fetch(&mut self, outcome: FetchOutcome) -> Result<Fetched, FetchError> {
        let FetchOutcome { records, result } = outcome;
        for record in records {
            let _ = self.apply_record("origin", record);
        }
        // Records from peers that had to wait: the origin's came first.
        let mut pending = std::mem::take(&mut self.pending_records);
        pending.sort_by_key(|r| record_seq(r).unwrap_or(0));
        for record in pending {
            let _ = self.apply_record("peer", record);
        }
        let (decision, summary) = match &result {
            Ok(f) => (Decision::Allow, format!("build {}: {} bytes in {} chunks", f.build, f.bytes, f.chunks)),
            Err(e) => (Decision::deny(e.to_string()), "fetch failed".to_string()),
        };
        self.record("origin", "seed.fetch", summary, decision);
        self.reload();
        self.advertise_all();
        if self.advertised {
            self.rebroadcast();
        }
        result
    }

    // ---- rotation and revoke records (6.4, 7.2) ----

    /// A record from a peer skipped numbers: fetch, so the earlier ones are
    /// seen before it is applied.
    pub fn wants_fetch(&self) -> bool {
        !self.pending_records.is_empty()
    }

    fn record_from_peer(&mut self, peer: &str, record: Value) {
        let Some(seq) = record_seq(&record) else { return };
        if seq <= self.trust.max_seq + 1 || !self.allowed() {
            let _ = self.apply_record(peer, record);
        } else if self.pending_records.len() < MAX_PENDING_RECORDS && self.trust.clone().apply(&record).is_ok() {
            self.pending_records.push(record);
        }
    }

    /// Verify and apply a record. What it revokes or retires stops being served
    /// at once, uploads in flight included.
    pub fn apply_record(&mut self, from: &str, record: Value) -> Result<(), &'static str> {
        self.trust.apply(&record)?;
        self.record(from, "seed.record", describe(&record), Decision::Allow);
        self.records.push(record);
        let excess = self.records.len().saturating_sub(MAX_RECORDS);
        self.records.drain(..excess);
        if let Ok(bytes) = serde_json::to_vec(&self.records) {
            let _ = write_atomic(&self.store.dir().join("records.json"), &bytes);
        }
        for build in &self.trust.revoked_builds {
            self.store.remove_build(build);
        }
        self.reload();
        let peers: Vec<String> = self.links.keys().cloned().collect();
        for peer in peers {
            let Some(mut link) = self.links.remove(&peer) else { continue };
            let gone = link.upload.as_ref().is_some_and(|u| {
                !self.chunks.contains(&u.hash) && !self.builds.iter().any(|b| b.manifest.hash == u.hash)
            });
            if gone {
                let id = link.upload.as_ref().map(|u| u.id);
                self.finish(&peer, &mut link, "revoked");
                link.send(json!({ "t": "none", "id": id }));
            }
            self.links.insert(peer, link);
        }
        self.advertise_all();
        Ok(())
    }

    /// Unlogged serving is not allowed: after a failed write nothing is served.
    fn record(&mut self, peer: &str, tool: &str, summary: String, decision: Decision) {
        // The peer id is chosen by the peer.
        let id: String = peer.chars().take(64).collect();
        let entry = AuditEntry {
            ts_ms: now_ms(),
            peer: Peer::new(format!("bundle:{id}"), "release peer"),
            tool: tool.into(),
            summary,
            cwd: None,
            decision,
            exit_code: None,
            duration_ms: 0,
        };
        if self.audit.append(&entry).is_err() {
            self.audit_broken = true;
        }
    }

    // ---- caps (9.5) ----

    fn roll_day(&mut self) {
        let day = self.now() / 86_400_000;
        // A clock that moves back does not give the allowance again.
        if day > self.budget.day {
            self.budget = Budget { day, total: 0, peers: BTreeMap::new() };
        }
    }

    /// Bytes still allowed to `peer` today. A peer chooses its own id, so only
    /// the daily total bounds one that keeps changing it.
    pub fn budget_left(&mut self, peer: &str) -> u64 {
        self.roll_day();
        let total = self.cfg.caps.daily_bytes.saturating_sub(self.budget.total);
        let own = self.cfg.caps.per_peer_daily_bytes.saturating_sub(self.budget.peers.get(peer).copied().unwrap_or(0));
        total.min(own)
    }

    fn charge(&mut self, peer: &str, n: u64) {
        self.roll_day();
        self.budget.total += n;
        *self.budget.peers.entry(peer.to_string()).or_insert(0) += n;
        // Made-up ids must not fill the file: forget the smallest users.
        while self.budget.peers.len() > MAX_BUDGET_PEERS {
            let Some(least) = self.budget.peers.iter().min_by_key(|(_, n)| **n).map(|(k, _)| k.clone()) else { break };
            self.budget.peers.remove(&least);
        }
        self.stats.served += 1;
        self.stats.served_bytes += n;
        if let Ok(bytes) = serde_json::to_vec(&self.budget) {
            let _ = write_atomic(&self.store.dir().join("budget.json"), &bytes);
        }
    }

    fn may_serve(&mut self) -> bool {
        self.roll_day();
        self.allowed()
            && !self.audit_broken
            && !self.builds.is_empty()
            && self.budget.total < self.cfg.caps.daily_bytes
            && !(self.storage_low)()
    }

    // ---- peers ----

    /// A channel that is open. False if too many peers are connected.
    pub fn add_peer(&mut self, peer: &str, mut channel: Box<dyn BundleChannel>) -> bool {
        self.remove_peer(peer);
        if self.links.len() >= MAX_PEERS {
            channel.close();
            return false;
        }
        let link = Link {
            channel,
            upload: None,
            want_times: VecDeque::new(),
            excess: VecDeque::new(),
            strikes: 0,
            strike_at: 0,
            buckets: HashMap::new(),
            dropped: (0, self.now()),
        };
        self.links.insert(peer.to_string(), link);
        if self.may_serve() == self.advertised {
            self.advertise_to(peer);
        } else {
            self.advertise_all();
        }
        if let Some(msg) = self.announcement.clone().filter(|_| self.advertised) {
            self.reply(peer, json!({ "t": "announce", "msg": msg }));
        }
        true
    }

    pub fn remove_peer(&mut self, peer: &str) {
        if let Some(mut link) = self.links.remove(peer) {
            self.finish(peer, &mut link, "link closed");
            link.channel.close();
        }
    }

    pub fn peer_count(&self) -> usize {
        self.links.len()
    }

    /// `have`: the builds we serve, or none while we may not serve.
    fn advertise_to(&mut self, peer: &str) {
        let builds: Vec<Value> = if self.may_serve() {
            self.builds.iter().map(|b| json!({ "build": b.manifest.build, "manifestHash": b.manifest.hash })).collect()
        } else {
            Vec::new()
        };
        self.reply(peer, json!({ "t": "have", "builds": builds }));
    }

    fn advertise_all(&mut self) {
        self.advertised = self.may_serve();
        let peers: Vec<String> = self.links.keys().cloned().collect();
        for p in peers {
            self.advertise_to(&p);
        }
    }

    /// The signed latest-build message, when it is new and every 10 minutes (8.3).
    fn rebroadcast(&mut self) {
        let now = self.now();
        let Some(msg) = self.announcement.clone() else { return };
        if self.announced.0.as_ref() == Some(&msg) && now < self.announced.1 + ANNOUNCE_INTERVAL_MS {
            return;
        }
        let frame = json!({ "t": "announce", "msg": msg });
        for link in self.links.values_mut() {
            link.send(frame.clone());
        }
        self.announced = (Some(msg), now);
    }

    /// Close an upload's books: what was sent goes to the audit log.
    fn finish(&mut self, peer: &str, link: &mut Link, outcome: &str) {
        let Some(u) = link.upload.take() else { return };
        let summary = format!("{}: {} of {} bytes, {outcome}", u.what, u.sent, u.bytes.len());
        self.record(peer, "seed.serve", summary, Decision::Allow);
    }

    fn violation(&mut self, peer: &str, why: &'static str) {
        self.stats.violations += 1;
        let minute = self.now() / 60_000;
        if self.violation_audits.0 != minute {
            self.violation_audits = (minute, 0);
        }
        if self.violation_audits.1 < MAX_VIOLATION_AUDITS {
            self.violation_audits.1 += 1;
            self.record(peer, "seed.peer", "protocol violation; link closed".into(), Decision::deny(why));
        }
        self.remove_peer(peer);
    }

    // ---- receiving ----

    pub fn on_frame(&mut self, peer: &str, frame: Frame) {
        // We never ask a peer for anything, so binary frames are unsolicited.
        let Frame::Text(text) = frame else { return };
        if text.len() > MAX_TEXT || !self.links.contains_key(peer) {
            return;
        }
        let Ok(m) = serde_json::from_str::<Value>(text) else { return };
        let outcome = match m.get("t").and_then(Value::as_str) {
            Some("sync") => self.allow_gossip(peer, "sync").map(|ok| {
                if ok {
                    self.advertise_to(peer)
                }
            }),
            // Latest-build hints are not used: only the origin is fetched from.
            // Records are signed, so a peer may bring them. Both are rate limited.
            Some("announce") => {
                let msg = m.get("msg").filter(|msg| record_seq(msg).is_some()).cloned();
                self.allow_gossip(peer, if msg.is_some() { "record" } else { "announce" }).map(|ok| {
                    if let Some(msg) = msg.filter(|_| ok) {
                        self.record_from_peer(peer, msg);
                    }
                })
            }
            Some("want") => self.want(peer, &m),
            _ => Ok(()),
        };
        if let Err(why) = outcome {
            self.violation(peer, why);
        }
    }

    /// Token bucket per frame type. A frame over the rate is ignored; a peer
    /// that keeps sending is closed.
    fn allow_gossip(&mut self, peer: &str, kind: &'static str) -> Result<bool, &'static str> {
        let now = self.now();
        let Some(link) = self.links.get_mut(peer) else { return Ok(false) };
        let b = link.buckets.entry(kind).or_insert(Bucket { tokens: GOSSIP_BURST, at: now });
        b.tokens = GOSSIP_BURST.min(b.tokens + now.saturating_sub(b.at) as f64 / GOSSIP_INTERVAL_MS as f64);
        b.at = now;
        if b.tokens >= 1.0 {
            b.tokens -= 1.0;
            return Ok(true);
        }
        let (n, at) = &mut link.dropped;
        let forgiven = now.saturating_sub(*at) / GOSSIP_INTERVAL_MS;
        if forgiven > 0 {
            *n = n.saturating_sub(forgiven);
            *at = now;
        }
        *n += 1;
        if *n > MAX_GOSSIP_DROPPED {
            return Err("gossip flood");
        }
        Ok(false)
    }

    /// 0 if the want may be served, else how long the peer should wait.
    fn rate_wait(&mut self, peer: &str) -> Result<u64, &'static str> {
        let now = self.now();
        let caps = self.cfg.caps.clone();
        let Some(link) = self.links.get_mut(peer) else { return Ok(0) };
        let old = |t: &u64| now.saturating_sub(*t) >= 1000;
        while link.want_times.front().is_some_and(old) {
            link.want_times.pop_front();
        }
        if link.want_times.len() < caps.wants_per_second {
            link.want_times.push_back(now);
            return Ok(0);
        }
        while link.excess.front().is_some_and(old) {
            link.excess.pop_front();
        }
        link.excess.push_back(now);
        let forgiven = now.saturating_sub(link.strike_at) / STRIKE_DECAY_MS;
        if forgiven > 0 {
            link.strikes = link.strikes.saturating_sub(u32::try_from(forgiven).unwrap_or(u32::MAX));
            link.strike_at = now;
        }
        if link.excess.len() == caps.wants_per_second + 1 {
            if link.strikes == 0 {
                link.strike_at = now;
            }
            link.strikes += 1;
        }
        if link.strikes >= caps.max_violations || link.excess.len() > caps.flood_wants {
            return Err("request rate");
        }
        let first = link.want_times.front().copied().unwrap_or(now);
        Ok((first + 1000).saturating_sub(now).max(1))
    }

    fn want(&mut self, peer: &str, m: &Value) -> Outcome {
        let id = m.get("id").and_then(Value::as_f64);
        let Some(id) = id.filter(|i| i.fract() == 0.0 && (0.0..=f64::from(u32::MAX)).contains(i)) else { return Ok(()) };
        let id = id as u32;
        if self.links.get(peer).and_then(|l| l.upload.as_ref()).is_some_and(|u| u.id == id) {
            return Err("duplicate want id");
        }
        let wait = self.rate_wait(peer)?;
        if wait > 0 {
            self.reply(peer, json!({ "t": "busy", "id": id, "retryMs": wait }));
            return Ok(());
        }
        let none = json!({ "t": "none", "id": id });
        let kind = m.get("k").and_then(Value::as_str);
        let hash = m.get("h").and_then(Value::as_str).filter(|h| is_hex(h, 64));
        let (Some(kind @ ("c" | "m")), Some(hash)) = (kind, hash) else {
            self.reply(peer, none);
            return Ok(());
        };
        if !self.may_serve() {
            self.reply(peer, none);
            return Ok(());
        }
        let manifest = self.builds.iter().find(|b| kind == "m" && b.manifest.hash == hash).map(|b| b.bytes.clone());
        if if kind == "c" { !self.chunks.contains(hash) } else { manifest.is_none() } {
            self.reply(peer, none);
            return Ok(());
        }
        let busy = json!({ "t": "busy", "id": id });
        let max = self.cfg.caps.max_uploads;
        // One upload per link is all the state holds, so a higher per-peer cap has no effect.
        let free = self.cfg.caps.per_peer_uploads > 0 && self.links.get(peer).is_some_and(|l| l.upload.is_none());
        let slot = if free && self.budget_left(peer) > 0 { self.slots.try_take(max) } else { None };
        let Some(slot) = slot else {
            self.reply(peer, busy);
            return Ok(());
        };
        let Some(bytes) = manifest.or_else(|| self.store.get(hash)) else {
            self.reply(peer, none);
            return Ok(());
        };
        if bytes.len() as u64 > self.budget_left(peer) {
            self.reply(peer, busy);
            return Ok(());
        }
        self.charge(peer, bytes.len() as u64);
        let now = self.now();
        let what = format!("{} {hash}", if kind == "c" { "chunk" } else { "manifest" });
        if let Some(link) = self.links.get_mut(peer) {
            link.send(json!({ "t": "meta", "id": id, "size": bytes.len() }));
            link.upload = Some(Upload { id, what, hash: hash.to_string(), bytes, sent: 0, last_progress: now, _slot: slot });
        }
        Ok(())
    }

    fn reply(&mut self, peer: &str, v: Value) {
        if let Some(link) = self.links.get_mut(peer) {
            link.send(v);
        }
    }

    // ---- sending ----

    /// Send what the channels have room for. Call often; true while uploads
    /// remain. Turning seeding off or pausing aborts them.
    pub fn pump(&mut self) -> bool {
        let serving = self.may_serve();
        if serving != self.advertised {
            self.advertise_all();
        }
        if serving {
            self.rebroadcast();
        }
        let allowed = self.allowed() && !self.audit_broken;
        let now = self.now();
        let peers: Vec<String> = self.links.keys().cloned().collect();
        let mut busy = false;
        for peer in peers {
            let Some(mut link) = self.links.remove(&peer) else { continue };
            let end = if !link.channel.is_open() {
                Some("link closed")
            } else if link.upload.is_some() && !allowed {
                Some("seeding switched off")
            } else {
                self.send_frames(&mut link, now)
            };
            match end {
                Some("done") => self.finish(&peer, &mut link, "done"),
                Some(why) => {
                    self.finish(&peer, &mut link, why);
                    link.channel.close();
                    continue;
                }
                None => busy |= link.upload.is_some(),
            }
            self.links.insert(peer, link);
        }
        busy
    }

    fn send_frames(&mut self, link: &mut Link, now: u64) -> Option<&'static str> {
        let u = link.upload.as_mut()?;
        while u.sent < u.bytes.len() {
            if !link.channel.writable() {
                return (now.saturating_sub(u.last_progress) >= DRAIN_TIMEOUT_MS).then_some("drain timeout");
            }
            let end = u.bytes.len().min(u.sent + FRAME);
            let mut frame = Vec::with_capacity(8 + end - u.sent);
            frame.extend_from_slice(&u.id.to_be_bytes());
            frame.extend_from_slice(&((u.sent / FRAME) as u32).to_be_bytes());
            frame.extend_from_slice(&u.bytes[u.sent..end]);
            if link.channel.send_binary(&frame).is_err() {
                return Some("send failed");
            }
            self.stats.sent_bytes += (end - u.sent) as u64;
            u.sent = end;
            u.last_progress = now;
        }
        let _ = link.channel.send_text(&json!({ "t": "end", "id": u.id, "n": u.bytes.len().div_ceil(FRAME) }).to_string());
        Some("done")
    }
}
