// pocagi.release/v1 peer exchange: data channel 2 "bundle" (specs/R0-release-v1.md 5, 9).
//
// The egui mesh opens a pre-negotiated channel (id 2, "bundle") next to the model
// channel and hands it to `globalThis.pocagiBundle.addPeer(peerId, channel)`.
// Everything runs on the MAIN thread. This is `model_share.js` generalised:
//
//   text  {t:"have", builds:[{build, manifestHash}]}   committed builds only (<= 2)
//   text  {t:"sync"}                                    ask for a fresh `have`
//   text  {t:"announce", msg}                           signed latest-build hint (8.1, <= 1 KiB)
//   text  {t:"want", id, k:"c"|"m", h}                  chunk by sha256 / manifest by manifestHash
//   text  {t:"meta", id, size}   bin [u32 id][u32 seq][<=16 KiB]   text {t:"end", id, n}
//   text  {t:"none"|"busy", id}
//
// Differences from channel 1, all deliberate: requests are by content hash and
// never by URL; a server answers only for chunks of builds it has committed; a
// received chunk is hashed here and NEVER handed on (or stored) before it matches;
// a hash/size mismatch or a protocol violation marks the peer `bad` and closes the link.
//
// Transport-neutral: the codec and state machine below touch no DOM, window,
// navigator or RTCDataChannel. A link talks to a small transport adapter:
//   { send(textOrBytes), close(), isOpen(), drain():Promise,
//     onMessage(fn(data)), onOpen(fn), onClose(fn) }
// `data` is a string (JSON text) or a Uint8Array/ArrayBuffer (binary frame).
// `channelTransport(rtcDataChannel)` is the browser adapter; a native companion
// (or a test) passes its own object to `addPeer`. Browser-only wiring (meter,
// navigator.connection, document visibility, shared slots) is confined to
// `browserEnv` / `installBundlePeers` at the bottom.
//
// Trust: bytes from a peer are untrusted. `getManifest` returns a parsed manifest
// whose manifestHash matches the request; its signature is still checked by the
// caller (manifest.js verifyManifest).

import { CHUNK, STALL_MS, DRAIN_TIMEOUT_MS, waitDrain, chunkBytes, encodeChunk, decodeChunk, Reassembler, sharedUploadSlots } from "../model_share.js";
import { LIMITS, parseManifest, manifestHash, sha256Hex } from "./manifest.js";

export { STALL_MS, sharedUploadSlots };
export const MAX_MANIFEST_BYTES = 1024 * 1024;
export const MAX_ANNOUNCE_BYTES = 1024;
export const MAX_BUILDS = 2;
export const MB = 1_000_000;
export const DEFAULT_CAPS = Object.freeze({
  enabled: false, // D2: opt-in, off by default
  maxUploads: 2, // across both channels and all peers
  perPeerUploads: 1,
  dailyBytes: 500 * MB,
  perPeerDailyBytes: 150 * MB,
  wantsPerSecond: 8,
  maxViolations: 5, // rate-limit strikes before the link is closed
  floodWants: 64, // wants over the rate within one second: closed at once
});
export const STRIKE_DECAY_MS = 10_000; // one rate strike is forgiven this often
export const MAX_BUSY_WAIT_MS = 2_000;
/** A request must average at least this, on top of the stall time, or it is abandoned (12.1 slow-loris). */
export const MIN_BYTES_PER_SECOND = 16 * 1024;
export const MAX_TIMEOUTS = 3; // consecutive stalled or too-slow requests before a peer is skipped
export const GOSSIP_INTERVAL_MS = 10_000; // 12.1: `announce` and `sync` are each 1 per 10 s per peer ...
export const GOSSIP_BURST = 2; // ... with room for the one sent on open
export const MAX_GOSSIP_DROPPED = 100; // ignored frames (less one per interval) before the link is closed
const HEX64 = /^[0-9a-f]{64}$/;
const isRecord = (msg) => msg?.schema === "pocagi.keyrot/v1" || msg?.schema === "pocagi.revoke/v1";
const gossipLimit = (msg) => (isRecord(msg) ? LIMITS.recordBytes : MAX_ANNOUNCE_BYTES);
export const BUDGET_KEY = "pocagi.hosting.budget.v1";
export const MAX_BUDGET_PEERS = 256;

const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);

/** Adapter for a browser RTCDataChannel (or anything shaped like one). */
export function channelTransport(ch) {
  ch.binaryType = "arraybuffer";
  return {
    send: (d) => ch.send(d),
    close: () => ch.close?.(),
    isOpen: () => ch.readyState === "open",
    drain: () => waitDrain(ch),
    onMessage: (fn) => { ch.onmessage = (ev) => fn(ev.data); },
    onOpen: (fn) => { ch.onopen = fn; },
    onClose: (fn) => { ch.onclose = fn; },
  };
}
const isTransport = (x) => x && typeof x.drain === "function" && typeof x.isOpen === "function";

class BundleLink {
  constructor(peerId, transport, owner) {
    this.peerId = peerId;
    this.ch = transport;
    this.owner = owner;
    this.builds = new Map(); // build -> manifestHash the peer advertises
    this.bad = false;
    this.uploading = 0;
    this.serving = new Set(); // ids we are answering (a repeat is a violation)
    this.downloading = false;
    this.slotWaiters = [];
    this.pending = new Map(); // id -> download state
    this.wantTimes = [];
    this.strikes = 0;
    this.strikeAt = 0; // last strike or last forgiveness
    this.excess = []; // times of the wants refused for rate, last second
    this.timeouts = 0;
    this.buckets = {}; // frame type -> {tokens, at}
    this.dropped = { n: 0, at: owner.now() };
    this.closeWaiters = new Set(); // reject pending drains when the link goes away
    transport.onMessage((data) => this.onMessage(data));
    const open = () => this.owner.advertiseTo(this);
    if (transport.isOpen()) open();
    else transport.onOpen(open);
    transport.onClose(() => {
      for (const d of [...this.pending.values()]) d.fail("closed");
      this.abortSends();
      this.owner.removePeer(peerId, this);
    });
  }

  /** Token bucket per frame type. A frame over the rate is ignored; a peer that keeps sending is closed. */
  allow(type) {
    const now = this.owner.now();
    const b = (this.buckets[type] ??= { tokens: GOSSIP_BURST, at: now });
    b.tokens = Math.min(GOSSIP_BURST, b.tokens + Math.max(0, now - b.at) / GOSSIP_INTERVAL_MS);
    b.at = now;
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return true;
    }
    const d = this.dropped;
    const forgiven = Math.floor((now - d.at) / GOSSIP_INTERVAL_MS);
    if (forgiven > 0) {
      d.n = Math.max(0, d.n - forgiven);
      d.at = now;
    }
    if (++d.n > MAX_GOSSIP_DROPPED) this.violation(`${type} flood`);
    return false;
  }

  send(obj) {
    this.ch.send(JSON.stringify(obj));
  }

  abortSends() {
    for (const fail of [...this.closeWaiters]) fail(new Error("closed"));
  }

  /** `transport.drain()` bounded by the link: rejects on close and after `drainMs`, whatever the adapter does. */
  drain() {
    return new Promise((resolve, reject) => {
      let timer = null;
      const done = (err) => {
        clearTimeout(timer);
        this.closeWaiters.delete(done);
        if (err) reject(err);
        else resolve();
      };
      this.closeWaiters.add(done);
      timer = setTimeout(() => done(new Error("drain timeout")), this.owner.drainMs);
      timer?.unref?.();
      this.ch.drain().then(() => done(), (e) => done(e));
    });
  }

  close() {
    this.abortSends();
    try {
      this.ch.close();
    } catch {
      /* already closed */
    }
  }

  /** Protocol violation: the peer is bad for the session and the link is closed. */
  violation(why) {
    this.bad = true;
    this.owner.stats.violations++;
    console.info(`Bundle: ${this.peerId} violated the protocol (${why}); closing`);
    for (const d of [...this.pending.values()]) d.fail("violation");
    this.close();
    this.owner.removePeer(this.peerId, this);
  }

  onMessage(data) {
    if (this.bad) return;
    if (typeof data !== "string") {
      const c = decodeChunk(data);
      const d = c && this.pending.get(c.id);
      if (!d) return; // unsolicited binary: dropped
      if (c.payload.length > CHUNK) return this.violation("frame over 16 KiB");
      if (c.payload.length === 0) return this.violation("empty frame");
      if (c.seq >= Math.ceil(d.limit / 1024) + 1) return this.violation("frame sequence out of range");
      const before = d.reasm ? d.reasm.got : d.early.length;
      if (d.reasm) {
        d.reasm.add(c.seq, c.payload);
        if (d.reasm.got > d.reasm.size) return this.violation("more bytes than meta.size");
      } else {
        d.early.push(c);
        if (d.early.length > Math.ceil(d.limit / CHUNK) + 1) return this.violation("too many frames before meta");
      }
      if ((d.reasm ? d.reasm.got : d.early.length) > before) d.touch(); // only progress restarts the stall timer
      d.check();
      return;
    }
    if (data.length > 64 * 1024) return; // no legitimate text frame is this large
    let m;
    try {
      m = JSON.parse(data);
    } catch {
      return;
    }
    if (!m || typeof m !== "object") return;
    switch (m.t) {
      case "sync":
        if (this.allow("sync")) this.owner.advertiseTo(this);
        break;
      case "have":
        this.onHave(m);
        break;
      case "announce": // latest-build hints and, with their own bucket, rotation and revoke records (8.4)
        if (this.allow(isRecord(m.msg) ? "record" : "announce")) this.owner.onAnnounceFrom(this, m.msg, data);
        break;
      case "want":
        this.serve(m);
        break;
      case "meta": {
        const d = this.pending.get(m.id);
        if (!d) break;
        if (!Number.isSafeInteger(m.size) || m.size < 0 || m.size > d.limit || d.reasm) {
          return this.violation(`bad meta size ${m.size}`);
        }
        if (d.size !== undefined && m.size !== d.size) return this.violation("meta size differs from the manifest");
        d.reasm = new Reassembler(m.size);
        for (const c of d.early.splice(0)) d.reasm.add(c.seq, c.payload);
        if (d.reasm.got > d.reasm.size) return this.violation("more bytes than meta.size");
        d.touch();
        d.check();
        break;
      }
      case "end": {
        const d = this.pending.get(m.id);
        if (!d) break;
        d.expectedChunks = m.n;
        d.check();
        break;
      }
      case "none":
      case "busy": {
        const d = this.pending.get(m.id);
        if (d) d.fail(m.t, m.retryMs);
        break;
      }
      default:
    }
  }

  onHave(m) {
    if (!Array.isArray(m.builds)) return;
    const next = new Map();
    for (const b of m.builds.slice(0, MAX_BUILDS)) {
      if (b && typeof b.build === "string" && /^\d{14}$/.test(b.build) && HEX64.test(String(b.manifestHash))) next.set(b.build, b.manifestHash);
    }
    this.builds = next;
    this.owner.onHave?.(this);
  }

  // ---- serving -----------------------------------------------------------

  /**
   * Rate limit (9.5). Returns 0 when the want may be served, else how long the peer should wait (the link is closed on
   * sustained abuse). A requester that backs off after `busy` overshoots by a few and earns no strike; a second in which
   * it sends over twice the rate is one strike, and strikes decay.
   */
  rateWait() {
    const now = this.owner.now();
    const { wantsPerSecond, maxViolations, floodWants } = this.owner.caps;
    this.wantTimes = this.wantTimes.filter((t) => now - t < 1000);
    if (this.wantTimes.length < wantsPerSecond) {
      this.wantTimes.push(now);
      return 0;
    }
    this.excess = this.excess.filter((t) => now - t < 1000);
    this.excess.push(now);
    const forgiven = Math.floor((now - this.strikeAt) / STRIKE_DECAY_MS);
    if (forgiven > 0) {
      this.strikes = Math.max(0, this.strikes - forgiven);
      this.strikeAt = now;
    }
    if (this.excess.length === wantsPerSecond + 1) {
      if (!this.strikes) this.strikeAt = now;
      this.strikes++;
    }
    if (this.strikes >= maxViolations || this.excess.length > floodWants) this.violation("request rate");
    return Math.max(1, this.wantTimes[0] + 1000 - now);
  }

  async serve(m) {
    const id = m.id;
    if (!Number.isInteger(id) || id < 0 || id > 0xffffffff) return; // cannot even name the answer
    if (this.serving.has(id)) return this.violation("duplicate want id");
    this.serving.add(id); // held for the whole answer, refusals included
    try {
      await this.serve1(m, id);
    } finally {
      this.serving.delete(id);
    }
  }

  async serve1(m, id) {
    const o = this.owner;
    const retryMs = this.rateWait();
    if (retryMs) {
      if (!this.bad) this.send({ t: "busy", id, retryMs });
      return;
    }
    if (m.k !== "c" && m.k !== "m") return this.send({ t: "none", id });
    const h = m.h;
    if (typeof h !== "string" || !HEX64.test(h)) return this.send({ t: "none", id });
    if (!(await o.mayServe())) return this.send({ t: "none", id });
    const manifest = m.k === "m" ? o.manifestBytes(h) : null;
    if (m.k === "c" ? !o.holdsChunk(h) : !manifest) return this.send({ t: "none", id });
    if (this.uploading >= o.caps.perPeerUploads || o.slots.n >= o.caps.maxUploads || o.budgetLeft(this.peerId) <= 0) {
      return this.send({ t: "busy", id });
    }
    this.uploading++;
    o.slots.n++;
    let sent = 0;
    try {
      let bytes = manifest;
      if (m.k === "c") {
        bytes = await o.store.get(h);
        // never serve a corrupt or truncated store entry
        if (!bytes || bytes.length > o.chunkSize || (await sha256Hex(bytes)) !== h) bytes = null;
      }
      if (!bytes) return this.send({ t: "none", id });
      if (bytes.length > o.budgetLeft(this.peerId)) return this.send({ t: "busy", id });
      o.charge(this.peerId, bytes.length);
      this.send({ t: "meta", id, size: bytes.length });
      const frames = chunkBytes(bytes);
      for (let i = 0; i < frames.length; i++) {
        try {
          await this.drain();
        } catch {
          this.close(); // closed, or the peer stopped reading
          return;
        }
        if (!this.ch.isOpen()) return;
        this.ch.send(encodeChunk(id, i, frames[i]));
        sent += frames[i].length;
        if (m.k === "c") o.markServed(frames[i].length);
      }
      this.send({ t: "end", id, n: frames.length });
    } catch {
      try {
        this.send({ t: "none", id });
      } catch {
        /* channel gone */
      }
    } finally {
      this.uploading--;
      o.slots.n--;
    }
  }

  // ---- downloading -------------------------------------------------------

  /** One request at a time per link: the server allows one upload per peer. */
  async download(k, h, { limit, size, stallMs }) {
    while (this.downloading) await new Promise((r) => this.slotWaiters.push(r));
    this.downloading = true;
    try {
      return await this.download1(k, h, { limit, size, stallMs });
    } finally {
      this.downloading = false;
      this.slotWaiters.shift()?.();
    }
  }

  download1(k, h, { limit, size, stallMs }) {
    const id = this.owner.nextId++;
    return new Promise((resolve, reject) => {
      let timer, deadline;
      const stop = () => {
        clearTimeout(timer);
        clearTimeout(deadline);
        this.pending.delete(id);
      };
      const state = {
        limit,
        size, // expected exact size when the manifest told us
        reasm: null,
        early: [],
        expectedChunks: undefined,
        check: () => {
          if (state.expectedChunks === undefined || !state.reasm) return;
          if (state.reasm.got < state.reasm.size || state.reasm.parts.size < state.expectedChunks) return;
          state.done(state.expectedChunks);
        },
        touch: () => {
          clearTimeout(timer);
          timer = setTimeout(() => state.fail("stall"), stallMs);
        },
        fail: (why, retryMs) => {
          stop();
          if (why === "stall" || why === "too-slow") this.timeouts++;
          reject(Object.assign(new Error(why), { retryMs }));
        },
        done: (n) => {
          stop();
          this.timeouts = 0;
          const out = state.reasm?.finish(n);
          if (out) resolve(out);
          else reject(new Error("incomplete"));
        },
      };
      this.pending.set(id, state);
      // the overall deadline of this request: no sequence of frames moves it
      deadline = setTimeout(() => state.fail("too-slow"), stallMs + ((size ?? limit) / this.owner.minBytesPerSecond) * 1000);
      state.touch();
      try {
        this.send({ t: "want", id, k, h });
      } catch (e) {
        state.fail(String(e?.message ?? e));
      }
    });
  }
}

// ---------- the hub ----------

export class BundlePeers {
  /**
   * @param {object} deps
   * @param {{get:(h:string)=>Promise<Uint8Array|null>}} deps.store chunk store (store.js)
   * @param {() => {build:string, manifestHash:string, chunks:string[], manifest:Uint8Array|string}[]} deps.committed
   *        committed builds, newest first, at most 2 are advertised; `chunks` is the hash list, `manifest` the bytes served
   * @param {() => Promise<boolean>|boolean} [deps.storageLow] true while storage is low (10.7): stop serving
   * @param {object} [deps.caps] overrides of DEFAULT_CAPS (R3-ui calls `configure`)
   * @param {{mark:(cat:string,n:number)=>void}} [deps.meter] (installBundlePeers passes globalThis.pocagiMeter)
   * @param {object} [deps.env] {now, isMobile, connectionType, visible}; absent = desktop, always allowed (see browserEnv)
   * @param {(msg:object, peerId:string)=>void} [deps.onAnnounce] a parsed announcement from a peer (hint only)
   * @param {{load:()=>object|null, save:(o:object)=>void}} [deps.persist] daily budget persistence, re-read before each
   *        use so tabs share it (installBundlePeers passes localStorage)
   */
  constructor({ store, committed, storageLow, caps, meter, env, onAnnounce, persist, slots, stallMs = STALL_MS, busyRetryMs = 500, chunkSize = LIMITS.chunkSize, drainMs = DRAIN_TIMEOUT_MS, minBytesPerSecond = MIN_BYTES_PER_SECOND } = {}) {
    this.store = store;
    this.committed = committed;
    this.storageLow = storageLow;
    this.caps = { ...DEFAULT_CAPS, ...(caps || {}) };
    this.meter = meter;
    this.env = env || {};
    this.onAnnounce = onAnnounce;
    this.persist = persist;
    this.slots = slots || { n: 0 };
    this.stallMs = stallMs;
    this.drainMs = drainMs;
    this.minBytesPerSecond = minBytesPerSecond;
    this.busyRetryMs = busyRetryMs;
    this.chunkSize = chunkSize;
    this.peers = new Map();
    this.nextId = 1;
    this.stats = { fromPeers: 0, rejected: 0, violations: 0, served: 0, servedBytes: 0 };
    this.budget = { day: null, total: 0, peers: {} };
    this.syncBudget();
    this.hiddenSince = null;
  }

  now() {
    return this.env.now ? this.env.now() : Date.now();
  }

  /** R3-ui: change caps (including the opt-in). Re-advertises, so a switch-off takes effect at once. */
  configure(patch) {
    const wasOn = this.caps.enabled;
    Object.assign(this.caps, patch || {});
    if (wasOn !== this.caps.enabled || patch?.dailyBytes !== undefined) this.advertiseAll();
  }

  // ---- caps (9.5) ----

  /** Today's budget: ours merged with what is stored (another tab, or this one before a reload). The larger wins. */
  syncBudget() {
    try {
      const b = this.persist?.load?.();
      if (!b || typeof b.day !== "string" || !Number.isFinite(b.total)) return;
      if (this.budget.day !== null && b.day < this.budget.day) return;
      if (b.day !== this.budget.day) this.budget = { day: b.day, total: 0, peers: {} };
      this.budget.total = Math.max(this.budget.total, b.total);
      for (const [id, n] of Object.entries(b.peers || {})) {
        if (Number.isFinite(n)) this.budget.peers[id] = Math.max(this.budget.peers[id] || 0, n);
      }
    } catch {
      /* a broken store only resets the budget */
    }
  }
  rollDay() {
    this.syncBudget();
    const day = utcDay(this.now());
    if (this.budget.day !== day) this.budget = { day, total: 0, peers: {} };
  }
  /**
   * Bytes still allowed to `peerId` today: the smaller of the daily and per-peer allowance.
   * LIMIT: a data channel carries no stable identity, the id is the peer's own choice, so a peer that changes its id
   * gets a new per-peer allowance. Only the daily total bounds such a peer.
   */
  budgetLeft(peerId) {
    this.rollDay();
    return Math.min(this.caps.dailyBytes - this.budget.total, this.caps.perPeerDailyBytes - (this.budget.peers[peerId] || 0));
  }
  charge(peerId, n) {
    this.rollDay();
    this.budget.total += n;
    this.budget.peers[peerId] = (this.budget.peers[peerId] || 0) + n;
    const used = Object.entries(this.budget.peers);
    if (used.length > MAX_BUDGET_PEERS) { // made-up ids must not fill the store: forget the smallest users
      this.budget.peers = Object.fromEntries(used.sort((a, b) => b[1] - a[1]).slice(0, MAX_BUDGET_PEERS));
    }
    this.stats.servedBytes += n;
    this.stats.served++;
    try {
      this.persist?.save?.(this.budget);
    } catch {
      /* best effort */
    }
  }
  markServed(n) {
    try {
      this.meter?.mark?.("hosting", n);
    } catch {
      /* the meter is best effort */
    }
  }

  /** Opt-in, mobile rules, storage, daily budget: may we serve anything at all right now? */
  async mayServe() {
    if (!this.caps.enabled) return false;
    if (this.committed().length === 0) return false;
    this.rollDay();
    if (this.budget.total >= this.caps.dailyBytes) return false;
    if (this.env.isMobile?.()) {
      const type = this.env.connectionType?.();
      if (type !== "wifi" && type !== "ethernet") return false; // unknown counts as no
      if (this.env.visible && !this.env.visible()) return false; // never in the background on mobile (this also covers the 5 min rule)
    }
    try {
      if (this.storageLow && (await this.storageLow())) return false;
    } catch {
      /* unknown: do not block */
    }
    return true;
  }

  // ---- holdings ----

  builds() {
    return this.committed().slice(0, MAX_BUILDS);
  }
  holdsChunk(h) {
    for (const b of this.builds()) if (b.chunks.includes(h)) return true;
    return false;
  }
  /** Bytes of a committed manifest by its manifestHash, else null. */
  manifestBytes(h) {
    for (const b of this.builds()) {
      if (b.manifestHash === h) return typeof b.manifest === "string" ? new TextEncoder().encode(b.manifest) : b.manifest;
    }
    return null;
  }

  async advertiseTo(link) {
    try {
      const serving = await this.mayServe();
      const builds = serving ? this.builds().map((b) => ({ build: b.build, manifestHash: b.manifestHash })) : [];
      link.send({ t: "have", builds }); // not serving: advertise nothing
    } catch (e) {
      console.info(`Bundle: advertise to ${link.peerId} failed: ${e?.message ?? e}`);
    }
  }
  async advertiseAll() {
    for (const link of this.peers.values()) await this.advertiseTo(link);
  }

  // ---- peers ----

  /** `channel`: a transport adapter (see the header) or, in a page, an RTCDataChannel. */
  addPeer(peerId, channel) {
    this.peers.get(peerId)?.ch.close();
    this.peers.set(peerId, new BundleLink(peerId, isTransport(channel) ? channel : channelTransport(channel), this));
  }
  removePeer(peerId, link) {
    if (link !== undefined && this.peers.get(peerId) !== link) return false;
    return this.peers.delete(peerId);
  }

  /** Peers (not bad) that advertise `build`, or any build when `build` is omitted. */
  peersFor(build) {
    return [...this.peers.values()].filter((p) => !p.bad && p.timeouts < MAX_TIMEOUTS && (build === undefined || p.builds.has(String(build))));
  }

  // ---- announcements (8.1, 8.3): a hint, relayed verbatim ----

  onAnnounceFrom(link, msg, raw) {
    if (!msg || typeof msg !== "object" || JSON.stringify(msg).length > gossipLimit(msg)) return; // dropped unparsed-ish
    try {
      this.onAnnounce?.(msg, link.peerId);
    } catch {
      /* the consumer must not break the link */
    }
  }
  /** Send a signed announcement or record to every peer (the caller applies the 10 min rule of 8.3). */
  announce(msg) {
    if (JSON.stringify(msg).length > gossipLimit(msg)) return 0;
    let n = 0;
    for (const link of this.peers.values()) {
      try {
        link.send({ t: "announce", msg });
        n++;
      } catch {
        /* channel closed meanwhile */
      }
    }
    return n;
  }
  /** Ask every peer for a fresh `have` (e.g. before a fetch). */
  sync() {
    for (const link of this.peers.values()) {
      try {
        link.send({ t: "sync" });
      } catch {
        /* closed */
      }
    }
  }

  // ---- fetching ----

  async fetchFrom(link, k, h, opts) {
    for (let tries = 0; ; tries++) {
      try {
        return await link.download(k, h, { ...opts, stallMs: this.stallMs });
      } catch (e) {
        if (String(e?.message) !== "busy" || tries >= 5 || link.bad) throw e;
        // back off: what the server asked for (bounded), else a little longer each time
        const asked = Number.isFinite(e.retryMs) ? Math.min(e.retryMs, MAX_BUSY_WAIT_MS) : 0;
        await new Promise((r) => setTimeout(r, Math.max(asked, this.busyRetryMs * (tries + 1))));
      }
    }
  }

  /**
   * One chunk by hash from the peers that advertise `build`, one after another.
   * Returns verified bytes, or null (the caller goes on to Helia, then the origin).
   * The bytes are not stored here. A wrong hash or size marks that peer bad.
   *
   * @param {string} h sha256 of the chunk
   * @param {{build?:string, size?:number}} [o] `size` is the exact size from the manifest
   */
  async getChunk(h, { build, size } = {}) {
    if (!HEX64.test(h)) return null;
    const limit = size ?? this.chunkSize;
    for (const link of this.peersFor(build)) {
      try {
        const bytes = await this.fetchFrom(link, "c", h, { limit: Math.min(limit, this.chunkSize), size });
        if (bytes.length <= this.chunkSize && (size === undefined || bytes.length === size) && (await sha256Hex(bytes)) === h) {
          this.stats.fromPeers++;
          return bytes;
        }
        this.stats.rejected++;
        link.violation("chunk hash mismatch");
      } catch (e) {
        console.info(`Bundle: ${link.peerId} did not deliver ${h.slice(0, 8)}: ${e?.message ?? e}`);
      }
    }
    return null;
  }

  /**
   * A manifest by manifestHash. Returns the parsed manifest (shape-checked, hash
   * matched) or null. Its signature is the caller's job (manifest.js verifyManifest).
   */
  async getManifest(mh, { build } = {}) {
    if (!HEX64.test(mh)) return null;
    for (const link of this.peersFor(build)) {
      try {
        const bytes = await this.fetchFrom(link, "m", mh, { limit: MAX_MANIFEST_BYTES });
        let parsed = null;
        try {
          const r = parseManifest(bytes);
          parsed = r.ok ? r.manifest : null;
        } catch {
          parsed = null;
        }
        if (parsed && (await manifestHash(parsed)) === mh) {
          this.stats.fromPeers++;
          return parsed;
        }
        this.stats.rejected++;
        link.violation("manifest does not match its hash");
      } catch (e) {
        console.info(`Bundle: ${link.peerId} did not deliver manifest ${mh.slice(0, 8)}: ${e?.message ?? e}`);
      }
    }
    return null;
  }
}

/** Browser-only environment probes for the 9.5 mobile rules. */
export function browserEnv(g = globalThis) {
  return {
    isMobile: () => !!g.navigator?.userAgentData?.mobile || /Android|iPhone|iPad|iPod|Mobile/i.test(g.navigator?.userAgent || ""),
    connectionType: () => g.navigator?.connection?.type,
    visible: () => g.document?.visibilityState !== "hidden",
  };
}

/** The daily budget in localStorage: survives a reload and is shared by the tabs of this origin. */
export function browserPersist(g = globalThis, key = BUDGET_KEY) {
  return { // every access may throw (private mode, blocked storage); the hub catches it
    load: () => JSON.parse(g.localStorage.getItem(key) ?? "null"),
    save: (o) => g.localStorage.setItem(key, JSON.stringify(o)),
  };
}

/** Browser wiring: creates the hub and publishes it for the egui mesh. */
export function installBundlePeers(deps, g = globalThis) {
  const hub = new BundlePeers({ env: browserEnv(g), meter: g.pocagiMeter, slots: sharedUploadSlots(g), persist: browserPersist(g), ...deps });
  g.pocagiBundle = hub;
  return hub;
}
