// pocagi.release/v1 update flow (specs/R0-release-v1.md 8.2, 9.3, 10.2, 10.3): upgrade this browser to a newer build
// obtained from peers, with the origin as the last rung.
//
//   hint (Helia gossip / peer announce / peer `have` / origin latest.json)      -> verifyAnnouncement (hint only)
//   manifest (peers, then origin)                                               -> verifyManifest (pins + active keys,
//                                                                                  no rollback, no equivocation)
//   rotation / revoke records (origin on boot and every poll, gossip) -> applyTrust here, then `trust-record`
//   service worker `stage-begin`                                               -> {need:[sha256...]}
//   each needed chunk: peers -> Helia -> origin                                 -> hash checked here, then store.put
//   service worker `stage-commit` (re-fetch `bad`/`missing`, 3 rounds)          -> the sw re-verifies everything
//   notice "from peers, verified"; on accept `switch-build`, then reload
//
// Trust: nothing here is the trust root. The page pre-verifies so it can refuse early and cheaply; the service worker
// verifies again with its own pins and is the only thing that can make a staged build servable (10.4).
//
// Every dependency is injected, so tests run in Node with fakes:
//   store  { put(h, bytes), has?(h), committed() -> [{build, manifestHash, chunks, manifest}] (sync or async) }
//   peers  { getManifest(mh, {build}), getChunk(h, {build, size}), sync?() }           (peer.js BundlePeers)
//   helia  { fetch(sha256, size), provide?(sha256, bytes) }                             (helia.js HeliaRelease)
//   sw     { request(msg) -> Promise<reply>, onMessage?(fn) }                           (see browserSw)
//   fetch, now, estimate, notice, reload, timers
import { verifyAnnouncement, verifyManifest, parseManifest, sha256Hex, newTrustState, activeKeys, applyTrust, LIMITS } from "./manifest.js";
import { manifestChunks } from "./store.js";

export const COMMIT_ROUNDS = 3;
export const POLL_MS = 5 * 60 * 1000;
export const RETRY_MS = 60 * 1000;
const HEX64 = /^[0-9a-f]{64}$/;
const STAMP = /^\d{14}$/;
const MAX_HINTS = 256;
export const HAVE_WINDOW_MS = 60 * 1000;
export const HAVE_PER_PEER = 4; // unsigned claims tried per peer per window
export const HAVE_TOTAL = 16; // and over all peers
export const RECORDS_KEY = "pocagi.release.records.v1"; // verified records, re-verified on load
export const RECORD_GAP = 4; // this many sequence numbers without a record end the origin probe
export const MAX_RECORDS = 64;
export const PEER_FETCH_KEY = "pocagi.peerFetch.v1"; // "1" = the user turned "Fetch from peers" on (12.6)
const SOURCE_RANK = { peers: 0, helia: 1, origin: 2 };

/** "peers" | "origin" | "mixed" as the sw's commit record wants it (helia counts as peers). */
export function sourceLabel(used) {
  const p = used.has("peers") || used.has("helia");
  const o = used.has("origin");
  return p && o ? "mixed" : o ? "origin" : "peers";
}
/** The text of the existing "new version" notice, per 10.2: peers get the "from peers, verified" mark. */
export function noticeText(source) {
  if (source === "peers") return "A new version of pocagi is available (from peers, verified).";
  if (source === "mixed") return "A new version of pocagi is available (from peers and the origin, verified).";
  return "A new version of pocagi is available (verified).";
}

const RECORD_SCHEMAS = ["pocagi.keyrot/v1", "pocagi.revoke/v1"];
/** A rotation or revoke record (object or JSON text) within the size limit, else null. Not verified. */
function asRecord(msg) {
  try {
    const text = typeof msg === "string" ? msg : JSON.stringify(msg);
    if (text.length > LIMITS.recordBytes * 2) return null;
    const r = JSON.parse(text);
    return RECORD_SCHEMAS.includes(r?.schema) ? r : null;
  } catch {
    return null;
  }
}

const newer = (a, b) => !b || a > b; // 14-digit stamps compare as strings

export class Updater {
  /**
   * @param {object} d
   * @param {{keyId:string,pk:string,role:string}[]} d.pinned release pins (sw.js carries the same list)
   * @param {object} d.store @param {object} [d.peers] @param {object} [d.helia] @param {object} d.sw
   * @param {Function} [d.fetch] @param {string} [d.origin] base URL of the origin, ending in "/"
   * @param {() => number} [d.now] @param {(()=>Promise<{usage?:number,quota?:number}>)} [d.estimate]
   * @param {(info:{build:string,manifestHash:string,source:string,text:string})=>void} [d.notice]
   * @param {() => void} [d.reload] @param {object} [d.revoked] @param {string} [d.minBuild]
   * @param {() => boolean} [d.seed] provide fetched chunks to Helia after commit (default: peers.caps.enabled)
   * @param {() => boolean} [d.peerFetch] the "Fetch from peers" consent (12.6), read before every peer request;
   *        default: only a user who opted in to hosting
   * @param {{getItem:Function,setItem:Function}} [d.storage] keeps the verified records across reloads
   * @param {(ev:object)=>void} [d.onEvent] observer (refusals, stages) for logs and tests
   */
  constructor(d) {
    this.store = d.store;
    this.peers = d.peers ?? null;
    this.helia = d.helia ?? null;
    this.sw = d.sw;
    this.fetch = d.fetch ?? globalThis.fetch?.bind(globalThis);
    this.origin = d.origin ?? (globalThis.location ? new URL("./", globalThis.location.href).href : "/");
    this.now = d.now ?? Date.now;
    this.estimate = d.estimate ?? null;
    this.noticeFn = d.notice ?? (() => {});
    this.reloadFn = d.reload ?? (() => globalThis.location?.reload());
    this.onEvent = d.onEvent ?? (() => {});
    this.seedFn = d.seed ?? (() => !!this.peers?.caps?.enabled);
    this.minBuild = d.minBuild;
    this.peerFetch = d.peerFetch ?? (() => this.peers?.caps?.enabled === true);
    this.timers = d.timers ?? globalThis;
    this.concurrency = d.concurrency ?? 4;
    this.originTimeoutMs = d.originTimeoutMs ?? 30_000;
    this.trustState = newTrustState({ pinned: d.pinned, revoked: d.revoked });
    this.storage = d.storage ?? null;
    this.records = []; // verified and applied, by seq
    this.recordsLoaded = false;
    this.unrelayed = []; // verified, but the service worker could not be reached yet
    this.recordQueue = Promise.resolve();
    this.cache = []; // committed builds, for the sync callback peer.js wants
    this.sw_ = { installedBuild: null, committed: [] };
    this.hints = new Map(); // `${build}:${hash}` -> {state:"seen"|"busy"|"done"|"refused", at}
    this.firstHash = new Map(); // build -> first SIGNED manifestHash seen (announcement or manifest): first wins
    this.pendingHave = false; // at most one unsigned claim is being tried
    this.haveTried = new Map(); // `${build}:${hash}` -> {at, peer}: the unsigned claims of the current window
    this.queue = Promise.resolve();
    this.staged = null; // {build, manifestHash, source}
    this.stats = { hints: 0, dropped: 0, refused: 0, equivocations: 0, staged: 0, fromPeers: 0, fromHelia: 0, fromOrigin: 0, badChunks: 0 };
    this.lastRefusal = null;
    this.poll = null;
  }

  // ---- trust -------------------------------------------------------------------------------------------------------

  active() {
    return activeKeys(this.trustState);
  }
  /** Options for verifyAnnouncement/verifyManifest. `installed` is null while the hash of the running build is unknown. */
  vopts() {
    const inst = this.sw_.installedBuild;
    const known = this.sw_.committed.find((c) => c.build === inst);
    return {
      active: this.active(), revoked: this.trustState.revoked, minBuild: this.minBuild, now: this.now(),
      installed: inst && known ? { build: inst, hash: known.manifestHash } : null,
    };
  }
  /** Best build we already hold or run (committed or installed). */
  best() {
    let b = this.sw_.installedBuild;
    for (const c of this.sw_.committed) if (newer(c.build, b)) b = c.build;
    return b ?? null;
  }
  // ---- rotation and revoke records (6.4, 7.2) -----------------------------------------------------------------------
  // The page verifies each record with its pins, keeps it for its own checks and relays it to the worker, which verifies
  // it again and is the authority. All of it is serialised: `seq` is one increasing counter for both kinds.

  recordTask(fn) {
    const run = this.recordQueue.then(fn);
    this.recordQueue = run.catch(() => {});
    return run;
  }

  /** A record from gossip (object or JSON text). A verified one that skips numbers first fetches those from the origin. */
  handleRecord(msg) {
    const record = asRecord(msg);
    if (!record) return Promise.resolve({ ok: false, reason: "bad-shape" });
    return this.recordTask(async () => {
      await this.loadRecords();
      const check = await applyTrust(this.trustState, record);
      if (!check.ok) return { ok: false, reason: check.reason };
      if (record.seq > this.trustState.maxRotSeq + 1) {
        await this.probeRecords(); // applying a later record first would refuse the earlier ones for good
        if (this.records.some((r) => r.sig === record.sig)) return { ok: true };
      }
      return this.applyRecord(record);
    });
  }
  onRecordHint = (record) => this.handleRecord(record).catch(() => {});

  /** Fetch every record the origin has past the last one seen. Nothing from there is trusted until verified. */
  syncRecords() {
    return this.recordTask(async () => {
      await this.loadRecords();
      await this.flushRecords();
      return this.probeRecords();
    });
  }

  async applyRecord(record) {
    const a = await applyTrust(this.trustState, record);
    if (!a.ok) return { ok: false, reason: a.reason };
    this.trustState = a.state;
    this.records = [...this.records, record].slice(-MAX_RECORDS);
    try { this.storage?.setItem(RECORDS_KEY, JSON.stringify(this.records)); } catch { /* this page only */ }
    for (const [k, v] of this.hints) if (v.state === "refused") this.hints.delete(k); // a new key may accept it now
    if (a.effects.kind === "revoke" && this.staged && (record.keys.length || record.builds.includes(this.staged.build))) this.staged = null;
    this.onEvent({ t: "record", schema: record.schema, seq: record.seq });
    return this.relayRecord(record);
  }

  /** The existing `trust-record` message. `replay` means the worker already has it. */
  async relayRecord(record) {
    let r;
    try { r = await this.sw.request({ t: "trust-record", record }); } catch {
      this.unrelayed.push(record);
      return { ok: false, reason: "no-sw" };
    }
    return r?.ok || r?.reason === "replay" ? { ok: true } : { ok: false, reason: r?.reason ?? "refused" };
  }
  async flushRecords() {
    for (const record of this.unrelayed.splice(0)) await this.relayRecord(record); // failures queue again, in order
  }

  /** Records kept by an earlier page: the origin may no longer serve them. Each is verified again. */
  async loadRecords() {
    if (this.recordsLoaded) return;
    this.recordsLoaded = true;
    let kept = [];
    try {
      const list = JSON.parse(this.storage?.getItem(RECORDS_KEY) ?? "[]");
      if (Array.isArray(list)) kept = list.slice(-MAX_RECORDS).map(asRecord).filter(Boolean).sort((x, y) => x.seq - y.seq);
    } catch { /* unreadable: the origin probe starts over */ }
    for (const record of kept) await this.applyRecord(record);
  }

  /** `/release/{keyrot,revoke}-<seq>.json` from the next seq on, until RECORD_GAP numbers in a row have nothing. */
  async probeRecords() {
    if (!this.fetch) return { ok: false, reason: "no-fetch" };
    let applied = 0;
    for (let seq = this.trustState.maxRotSeq + 1, misses = 0; misses < RECORD_GAP && applied < MAX_RECORDS; seq++) {
      misses++;
      for (const kind of ["keyrot", "revoke"]) {
        let record;
        try {
          const res = await this.timedFetch(`${this.origin}release/${kind}-${seq}.json`, { cache: "no-store" });
          if (!res.ok) continue;
          record = asRecord(await res.text());
        } catch {
          return { ok: false, reason: "origin-unreachable", applied };
        }
        if (record?.schema !== `pocagi.${kind}/v1` || record.seq !== seq) continue;
        await this.applyRecord(record);
        if (this.trustState.maxRotSeq === seq) {
          applied++;
          misses = 0;
          break;
        }
      }
    }
    return { ok: true, applied };
  }

  /** May we ask peers for anything (which tells them what build we want)? Unknown counts as no. */
  mayFetchFromPeers() {
    try { return this.peerFetch() === true; } catch { return false; }
  }

  // ---- sw state ----------------------------------------------------------------------------------------------------

  async refresh() {
    try {
      const s = await this.sw.request({ t: "status" });
      if (s?.ok !== false && s) this.sw_ = { installedBuild: s.installedBuild ?? null, committed: Array.isArray(s.committed) ? s.committed : [] };
    } catch { /* no controller yet: treat as nothing known */ }
    await this.refreshCommitted();
  }
  /** The chunk store's committed builds, kept in memory because BundlePeers calls `committed()` synchronously. */
  async refreshCommitted() {
    try { this.cache = (await this.store.committed()) ?? []; } catch { /* keep the last list */ }
    return this.cache;
  }
  /** Pass this to `new BundlePeers({ committed: updater.committed })`. */
  committed = () => this.cache;

  // ---- hints -------------------------------------------------------------------------------------------------------

  /** Wire the channels: peer announcements, peer `have`, Helia's `onHint`, and the sw's `staged` push. Idempotent. */
  attach() {
    const peers = this.peers;
    if (peers) {
      const prevHave = peers.onHave;
      peers.onHave = (link) => {
        try { prevHave?.call(peers, link); } catch { /* ignore */ }
        if (!this.mayFetchFromPeers()) return;
        // newest first: one claim is tried at a time
        for (const [build, mh] of [...(link.builds ?? [])].sort((a, b) => (a[0] < b[0] ? 1 : -1))) {
          this.consider({ build, manifestHash: mh, from: link.peerId, carrier: "have" }).catch(() => {});
        }
      };
      const prevAnn = peers.onAnnounce;
      peers.onAnnounce = (msg, peerId) => {
        try { prevAnn?.(msg, peerId); } catch { /* ignore */ }
        this.onAnnouncement(msg, { from: peerId, carrier: "peer" }).catch(() => {});
      };
    }
    this.sw.onMessage?.((m) => this.onSwMessage(m));
    return this;
  }

  /** `hint` for HeliaRelease's `onHint` (already verified by helia.js, verified again here: cheap). */
  onHint = (h) => this.consider({ build: h.build, manifestHash: h.manifestHash, from: h.from, carrier: "helia" }).catch(() => {});

  /**
   * A signed announcement (object or JSON text) from any carrier. Verified; only then does it start anything. The same
   * carriers bring rotation and revoke records (8.4): `schema` tells them apart.
   */
  async onAnnouncement(msg, { from, carrier = "peer" } = {}) {
    if (asRecord(msg)) return this.handleRecord(msg);
    await this.refresh();
    const o = this.vopts();
    const r = await verifyAnnouncement(msg, { active: o.active, installed: o.installed, staged: this.best(), now: o.now, revoked: o.revoked });
    if (!r.ok) {
      if (r.reason === "equivocation") this.stats.equivocations++;
      else if (r.reason === "not-newer") { // signature was good: a second hash for a build we already hold is equivocation
        try {
          const a = typeof msg === "string" ? JSON.parse(msg) : msg;
          const mine = this.sw_.committed.find((c) => c.build === a.build) ?? this.cache.find((c) => c.build === a.build);
          if (mine && mine.manifestHash !== a.manifestHash) this.stats.equivocations++;
        } catch { /* not ours to count */ }
      }
      this.stats.dropped++;
      this.onEvent({ t: "dropped", carrier, reason: r.reason });
      return r;
    }
    return this.consider({ build: r.build, manifestHash: r.manifestHash, from, carrier });
  }

  /** Check the origin's records, then its `latest.json`. Nothing there is trusted until verified. */
  async checkOrigin() {
    if (!this.fetch) return { ok: false, reason: "no-fetch" };
    await this.syncRecords().catch(() => {});
    try {
      const res = await this.timedFetch(`${this.origin}release/latest.json`, { cache: "no-store" });
      if (!res.ok) return { ok: false, reason: `http-${res.status}` };
      const text = await res.text();
      if (text.length > LIMITS.announceBytes * 2) return { ok: false, reason: "too-big" };
      return await this.onAnnouncement(text, { carrier: "origin" });
    } catch (e) {
      return { ok: false, reason: "origin-unreachable", detail: String(e?.message ?? e) };
    }
  }
  start({ intervalMs = POLL_MS } = {}) {
    this.stop();
    this.poll = this.timers.setInterval(() => { this.checkOrigin().catch(() => {}); }, intervalMs);
    return this;
  }
  stop() {
    if (this.poll != null) this.timers.clearInterval(this.poll);
    this.poll = null;
  }

  /**
   * A (build, manifestHash) claim. Signed announcements arrive here after verification. A peer's `have` (carrier "have")
   * is unsigned: it may start a fetch whose result is verified in full, but it never establishes the hash of a build
   * and leaves nothing behind when it fails, so it cannot block the signed announcement.
   * Serialised: one update at a time; duplicates are dropped; a refused pair is not retried, a failed one after RETRY_MS.
   */
  consider(h) {
    const { build, manifestHash: mh } = h;
    if (!STAMP.test(build ?? "") || !HEX64.test(mh ?? "")) return Promise.resolve({ ok: false, reason: "bad-shape" });
    this.stats.hints++;
    const first = this.firstHash.get(build);
    const unsigned = h.carrier === "have";
    if (first !== undefined && first !== mh) {
      if (unsigned) return Promise.resolve({ ok: false, reason: "conflicts-signed" });
      this.stats.equivocations++; // keep the first (8.2 step 3), count the second
      this.onEvent({ t: "equivocation-hint", build, from: h.from });
      return Promise.resolve({ ok: false, reason: "equivocation" });
    }
    const key = `${build}:${mh}`;
    const prev = this.hints.get(key);
    if (prev && (prev.state !== "seen" || this.now() - prev.at < RETRY_MS)) return Promise.resolve({ ok: false, reason: "duplicate" });
    if (unsigned) {
      if (!this.mayFetchFromPeers()) return Promise.resolve({ ok: false, reason: "no-consent" });
      const no = this.admitHave(key, h.from);
      if (no) return Promise.resolve({ ok: false, reason: no });
      this.pendingHave = true;
    } else {
      this.setFirstHash(build, mh);
      this.mark(h, key, "seen");
    }
    let run = this.queue.then(() => this.update(h, key));
    if (unsigned) run = run.finally(() => { this.pendingHave = false; });
    this.queue = run.catch(() => {});
    return run;
  }

  /** Why an unsigned claim is not tried now, or null (and then it is counted). A later `have` may bring it back. */
  admitHave(key, peer) {
    const now = this.now();
    for (const [k, v] of this.haveTried) if (now - v.at >= HAVE_WINDOW_MS) this.haveTried.delete(k);
    if (this.haveTried.has(key)) return "duplicate";
    if (this.pendingHave) return "busy";
    if (this.haveTried.size >= HAVE_TOTAL || [...this.haveTried.values()].filter((v) => v.peer === peer).length >= HAVE_PER_PEER) return "have-limit";
    this.haveTried.set(key, { at: now, peer });
    return null;
  }

  // ---- the flow ----------------------------------------------------------------------------------------------------

  setFirstHash(build, mh) {
    if (this.firstHash.has(build)) return;
    if (this.firstHash.size >= MAX_HINTS) this.firstHash.delete(this.firstHash.keys().next().value);
    this.firstHash.set(build, mh);
  }
  /** Remember the state of a signed hint. Unsigned ones are never remembered. */
  mark(h, key, state) {
    if (h.carrier === "have") return;
    if (!this.hints.has(key) && this.hints.size >= MAX_HINTS) this.hints.delete(this.hints.keys().next().value);
    this.hints.set(key, { state, at: this.now() });
  }

  refuse(h, key, reason, detail, extra = {}) {
    this.stats.refused++;
    this.lastRefusal = { reason, detail };
    this.mark(h, key, extra.retry ? "seen" : "refused");
    this.onEvent({ t: "refused", reason, detail, ...extra });
    return { ok: false, reason, detail };
  }

  async update(h, key) {
    const { build, manifestHash: mh, from } = h;
    await this.recordQueue; // judge the manifest with every record already in hand
    await this.refresh();
    const best = this.best();
    if (!newer(build, best)) {
      this.mark(h, key, "done");
      return { ok: false, reason: "not-newer" };
    }
    const have = this.sw_.committed.find((c) => c.build === build);
    if (have) {
      this.mark(h, key, "done");
      return have.manifestHash === mh ? { ok: true, build, manifestHash: mh, already: true } : this.refuse(h, key, "equivocation", build);
    }

    // 2. manifest: peers first, then origin. Each candidate is fully verified; a bad one falls through to the next source.
    // an unsigned claim never causes an origin request: the signed latest.json is polled anyway
    const got = await this.fetchManifest(build, mh, { origin: h.carrier !== "have" });
    if (!got.ok) return this.refuse(h, key, got.reason, got.detail, { retry: got.retry });
    const manifest = got.manifest;
    this.setFirstHash(build, mh); // the manifest is signed: this is now the hash of this build
    if (this.firstHash.get(build) !== mh) return this.refuse(h, key, "equivocation", build);
    const sources = new Set([got.source]);
    const needBytes = manifestChunks(manifest).reduce((s, c) => s + c.size, 0);

    // storage guard (10.3): at least the new bytes + 20% free; the store/sw make room by 10.7 first.
    if (this.estimate) {
      try {
        const e = await this.estimate();
        if (e && Number.isFinite(e.quota) && Number.isFinite(e.usage) && e.quota - e.usage < needBytes * 1.2) {
          // the store evicts older builds on beginStage (D6); only stop if even that cannot fit in the quota itself
          if (e.quota < needBytes * 1.2) return this.refuse(h, key, "quota", "storage too small", { retry: true });
        }
      } catch { /* unknown: let the sw decide */ }
    }

    // 3. stage-begin
    let begin;
    try { begin = await this.sw.request({ t: "stage-begin", manifest }); } catch (e) { return this.refuse(h, key, "no-sw", String(e?.message ?? e), { retry: true }); }
    if (!begin?.ok) return this.refuse(h, key, begin?.reason ?? "stage-refused", begin?.detail);
    const hash = begin.manifestHash ?? mh;
    if (hash !== mh) return this.refuse(h, key, "hash-mismatch", "sw hashed a different manifest");

    // 4. chunks, then commit; on `bad`/`missing` re-fetch just those (3 rounds)
    const sizes = new Map(manifestChunks(manifest).map((c) => [c.sha256, c.size]));
    let need = begin.committed ? [] : [...(begin.need ?? [])];
    const fetched = new Map(); // hash -> bytes, kept for Helia seeding after the commit
    const avoidPeers = new Set();
    let commit = null;
    for (let round = 1; round <= COMMIT_ROUNDS; round++) {
      const r = await this.fetchChunks(need, { build, sizes, used: sources, fetched, avoidPeers, manifestHash: mh });
      if (!r.ok) return this.refuse(h, key, r.reason, r.detail, { retry: true });
      try { commit = await this.sw.request({ t: "stage-commit", build, manifestHash: mh, source: sourceLabel(sources) }); } catch (e) { return this.refuse(h, key, "no-sw", String(e?.message ?? e), { retry: true }); }
      if (commit?.ok) break;
      if (commit?.reason === "no-stage") { // a restarted sw lost its stage: begin again once, the store still has the chunks
        const b = await this.sw.request({ t: "stage-begin", manifest }).catch(() => null);
        if (!b?.ok) return this.refuse(h, key, b?.reason ?? "no-stage", b?.detail);
        need = [...(b.need ?? [])];
        continue;
      }
      const bad = commit?.bad ?? [], missing = commit?.missing ?? [];
      if (!bad.length && !missing.length) return this.refuse(h, key, commit?.reason ?? "commit-refused", commit?.detail);
      for (const h of bad) { avoidPeers.add(h); this.stats.badChunks++; }
      need = [...new Set([...bad, ...missing])];
      commit = null;
    }
    if (!commit?.ok) return this.refuse(h, key, "commit-failed", `gave up after ${COMMIT_ROUNDS} rounds`, { retry: true });

    // 5. committed
    this.mark({}, key, "done");
    this.stats.staged++;
    await this.refresh();
    const source = sourceLabel(sources);
    if (this.seedFn() && this.helia?.provide) for (const [h, bytes] of fetched) this.helia.provide(h, bytes).catch?.(() => {});
    this.peers?.advertiseAll?.();
    this.announceStaged({ build, manifestHash: mh, source });
    return { ok: true, build, manifestHash: mh, source, from };
  }

  announceStaged(info) {
    if (this.staged && !newer(info.build, this.staged.build)) return;
    const text = noticeText(info.source);
    this.staged = { ...info, text };
    this.onEvent({ t: "staged", ...info });
    try { this.noticeFn({ ...info, text }); } catch { /* UI only */ }
  }

  /** The sw says a build is committed (maybe another tab did it): show the notice once. */
  onSwMessage(m) {
    if (m?.t === "staged" && STAMP.test(m.build ?? "")) {
      this.refresh().then(() => {
        if (newer(m.build, this.sw_.installedBuild)) this.announceStaged({ build: m.build, manifestHash: m.manifestHash, source: m.source ?? "peers" });
      }).catch(() => {});
    } else if (m?.t === "revoked" || m?.t === "switch-fallback") {
      this.onEvent({ t: m.t, ...m });
    }
  }

  /** User accepted the notice: switch-build, then reload. */
  async switchAndReload(build = this.staged?.build) {
    if (!build) return { ok: false, reason: "nothing-staged" };
    const r = await this.sw.request({ t: "switch-build", build });
    if (!r?.ok) return { ok: false, reason: r?.reason ?? "refused", detail: r?.detail };
    this.reloadFn();
    return { ok: true, build };
  }

  // ---- manifest ----------------------------------------------------------------------------------------------------

  /** Verify a candidate against pins, rollback and equivocation, and the announced (build, hash). */
  async check(manifest) {
    const p = parseManifest(manifest);
    if (!p.ok) return p;
    const o = this.vopts();
    const v = await verifyManifest(p.manifest, { active: o.active, installed: o.installed, minBuild: o.minBuild, now: o.now, revoked: o.revoked });
    if (!v.ok) return v;
    return { ok: true, manifest: p.manifest, hash: v.hash };
  }

  async fetchManifest(build, mh, { origin = true } = {}) {
    let last = { reason: "unavailable", detail: "no source had the manifest", retry: true };
    const accept = async (m, source) => {
      const c = await this.check(m);
      if (!c.ok) { last = { reason: c.reason, detail: c.detail, retry: false }; return null; }
      if (c.manifest.build !== build || c.hash !== mh) { last = { reason: "hash-mismatch", detail: "manifest is not the announced one", retry: false }; return null; }
      return { ok: true, manifest: c.manifest, hash: c.hash, source };
    };
    if (this.peers?.getManifest && this.mayFetchFromPeers()) {
      try {
        this.peers.sync?.();
        const m = await this.peers.getManifest(mh, { build });
        if (m) { const ok = await accept(m, "peers"); if (ok) return ok; }
      } catch { /* next source */ }
    }
    if (origin && this.fetch) {
      try {
        const res = await this.timedFetch(`${this.origin}release/manifest-${build}.json`, { cache: "no-store" });
        if (res.ok) {
          const bytes = new Uint8Array(await res.arrayBuffer());
          if (bytes.length <= LIMITS.manifestBytes) { const ok = await accept(bytes, "origin"); if (ok) { this.stats.fromOrigin++; return ok; } }
          else last = { reason: "bad-shape", detail: "manifest over 1 MiB", retry: false };
        } else if (last.retry) last = { reason: `http-${res.status}`, detail: "origin manifest", retry: true };
      } catch (e) { if (last.retry) last = { reason: "origin-unreachable", detail: String(e?.message ?? e), retry: true }; }
    }
    return { ok: false, ...last };
  }

  // ---- chunks ------------------------------------------------------------------------------------------------------

  timedFetch(url, init = {}) {
    const ctl = new AbortController();
    const t = this.timers.setTimeout(() => ctl.abort(new Error("timeout")), this.originTimeoutMs);
    return this.fetch(url, { ...init, signal: ctl.signal }).finally(() => this.timers.clearTimeout(t));
  }

  /** One chunk: peers, then Helia, then the origin. Returns {bytes, source} or null. Hash and size are checked here. */
  async getChunk(h, { build, size }, avoidPeers) {
    const good = async (bytes) => bytes instanceof Uint8Array && bytes.length === size && (await sha256Hex(bytes)) === h;
    if (this.peers?.getChunk && !avoidPeers.has(h) && this.mayFetchFromPeers()) {
      try {
        const b = await this.peers.getChunk(h, { build, size });
        if (b && (await good(b))) { this.stats.fromPeers++; return { bytes: b, source: "peers" }; }
        if (b) { this.stats.badChunks++; this.onEvent({ t: "bad-chunk", source: "peers", hash: h }); this.peers.reportBad?.(h); }
      } catch { /* next */ }
    }
    if (this.helia?.fetch) {
      try {
        const b = await this.helia.fetch(h, size);
        if (b && (await good(b))) { this.stats.fromHelia++; return { bytes: b, source: "helia" }; }
        if (b) { this.stats.badChunks++; this.onEvent({ t: "bad-chunk", source: "helia", hash: h }); }
      } catch { /* next */ }
    }
    if (this.fetch) {
      try {
        const res = await this.timedFetch(`${this.origin}release/chunk/${h}`, { cache: "no-store" });
        if (res.ok) {
          const b = new Uint8Array(await res.arrayBuffer());
          if (await good(b)) { this.stats.fromOrigin++; return { bytes: b, source: "origin" }; }
          this.stats.badChunks++;
          this.onEvent({ t: "bad-chunk", source: "origin", hash: h });
        }
      } catch { /* give up on this chunk */ }
    }
    return null;
  }

  /** Fetch and store `need`, a few at a time. Fails (without storing anything wrong) if a chunk has no good source. */
  async fetchChunks(need, { build, sizes, used, fetched, avoidPeers }) {
    let i = 0, fail = null;
    const worker = async () => {
      while (!fail) {
        const h = need[i++];
        if (h === undefined) return;
        const size = sizes.get(h);
        if (size === undefined) { fail = { reason: "bad-need", detail: `sw asked for a chunk not in the manifest: ${h}` }; return; }
        const c = await this.getChunk(h, { build, size }, avoidPeers);
        if (!c) { fail = { reason: "chunk-unavailable", detail: h }; return; }
        try { await this.store.put(h, c.bytes); } catch (e) { fail = { reason: e?.code === "quota" ? "quota" : "store", detail: String(e?.message ?? e) }; return; }
        used.add(c.source);
        fetched.set(h, c.bytes);
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.concurrency, need.length) }, worker));
    return fail ? { ok: false, ...fail } : { ok: true };
  }
}

// ---- browser glue ----------------------------------------------------------------------------------------------------

/** sw adapter: postMessage with a transferred MessagePort (10.2). */
export function browserSw(g = globalThis, { timeoutMs = 120_000 } = {}) {
  const sc = g.navigator?.serviceWorker;
  return {
    request(msg) {
      const target = sc?.controller;
      if (!target) return Promise.reject(new Error("no service worker controller"));
      return new Promise((resolve, reject) => {
        const ch = new g.MessageChannel();
        const t = setTimeout(() => reject(new Error("service worker timeout")), timeoutMs);
        ch.port1.onmessage = (ev) => { clearTimeout(t); resolve(ev.data); };
        target.postMessage({ v: 1, ...msg }, [ch.port2]);
      });
    },
    onMessage(fn) { sc?.addEventListener("message", (ev) => fn(ev.data)); },
  };
}

// Replaced by the release pin step on the bundle (scripts/release_manifest.mjs pins); an unpinned build has none.
const PINNED = typeof __PINNED_KEYS__ === "undefined" ? [] : __PINNED_KEYS__;

/**
 * Page bootstrap. Inert (returns null) unless this is a stamped build that carries release pins and a service worker.
 * Publishes `globalThis.pocagiRelease` (the Updater) and, if the swarm has not made one, the channel-2 hub
 * (`pocagiBundle`, caps off until the user opts in) with `committed` wired to the Updater.
 */
export function bootRelease(g = globalThis, { pinned = PINNED, build } = {}) {
  try {
    if (!Array.isArray(pinned) || !pinned.length) return null;
    if (!g.navigator?.serviceWorker) return null;
    const stamp = build ?? (() => { try { return new URL(g.document.currentScript.src).searchParams.get("v"); } catch { return null; } })();
    if (!STAMP.test(stamp ?? "")) return null;
    // late import keeps this module free of store.js side effects when inert
    return (async () => {
      const { createChunkStore } = await import("./store.js");
      // The service worker keys its store by its registration scope (sw.js); read the same keys, or the page never
      // sees what the worker committed and advertises nothing to peers.
      const store = createChunkStore({ scope: await storeScope(g) });
      const u = new Updater({
        peerFetch: () => u.peers?.caps?.enabled === true || g.localStorage?.getItem(PEER_FETCH_KEY) === "1",
        storage: (() => { try { return g.localStorage; } catch { return null; } })(),
        pinned, store, peers: g.pocagiBundle ?? null, helia: g.pocagiReleaseHelia ?? null, sw: browserSw(g),
        estimate: () => g.navigator.storage.estimate(),
        notice: (info) => g.__pocagiStaged?.(info),
      });
      g.pocagiRelease = u;
      if (!g.pocagiBundle) { // the swarm hands data channel 2 to this hub; it serves nothing until the user opts in
        const { installBundlePeers } = await import("./peer.js");
        u.peers = installBundlePeers({ store, committed: u.committed }, g);
      }
      await u.refresh();
      u.syncRecords().catch(() => {}); // queued first, so no update is judged without them
      u.attach().start();
      u.checkOrigin().catch(() => {});
      return u;
    })();
  } catch {
    return null;
  }
}

/** The scope the service worker's chunk store uses (sw.js passes `self.registration.scope`), seen from a page. */
export async function storeScope(g = globalThis) {
  try {
    const reg = await g.navigator?.serviceWorker?.getRegistration?.();
    if (reg?.scope) return reg.scope;
  } catch { /* fall through */ }
  return new URL("./", g.location.href).href;
}

