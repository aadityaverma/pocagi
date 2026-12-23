// Peer-to-peer sharing of WebLLM model shards (backlog 2.9).
//
// Shape: the egui WebRTC mesh opens a pre-negotiated data channel (id 1,
// "model") on every peer connection and hands it to `globalThis.pocagiModelShare
// .addPeer(peerId, channel)`. Everything here runs on the MAIN thread (data
// channels are not transferable to workers). The worker, before engine.load,
// asks the main thread for each missing shard (`share_get` message); a shard
// obtained from a peer is hash-verified, written to the Cache API under the
// exact URL key WebLLM uses, so WebLLM then sees a cache hit. Anything we could
// not get from a peer is simply left for WebLLM to download from Hugging Face.
//
// Wire protocol on the channel (one channel per peer):
//   text  {t:"have", urls:[...]}                 holdings (sent on open / refresh)
//   text  {t:"want", id, url}                    request a shard
//   text  {t:"meta", id, size}                   response header
//   bin   [u32be id][u32be seq][payload<=CHUNK]  data
//   text  {t:"end", id, n}                       n chunks were sent
//   text  {t:"none"|"busy", id}                  refusal (not held / rate limited)
// Never trusted: bytes are accepted only if sha256 matches the expected hash
// (from the HF tree API) and size matches.

export const CHUNK = 16 * 1024; // universally safe SCTP message size
export const HIGH_WATER = 1024 * 1024;
export const STALL_MS = 10_000;
export const MAX_UPLOADS = 2;
export const SHARD_RE = /params_shard_\d+\.bin$/;

/**
 * The shared upload counter of R0 9.5: this module (channel 1) and release/peer.js (channel 2) count against the same
 * object, so at most MAX_UPLOADS uploads run across both. It lives on globalThis so separate bundles find it too.
 */
export function sharedUploadSlots(g = globalThis) {
  return (g.__pocagiUploadSlots ??= { n: 0 });
}

// ---------- pure helpers ----------

export function chunkBytes(bytes, size = CHUNK) {
  const out = [];
  for (let off = 0; off < bytes.length; off += size) out.push(bytes.subarray(off, Math.min(off + size, bytes.length)));
  return out;
}

export function encodeChunk(id, seq, payload) {
  const buf = new Uint8Array(8 + payload.length);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, id);
  dv.setUint32(4, seq);
  buf.set(payload, 8);
  return buf;
}

export function decodeChunk(buf) {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (u8.length < 8) return null;
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  return { id: dv.getUint32(0), seq: dv.getUint32(4), payload: u8.subarray(8) };
}

/** Reassembles out-of-order-tolerant chunks into one buffer of a known size. */
export class Reassembler {
  constructor(size) {
    this.size = size;
    this.parts = new Map();
    this.got = 0;
  }
  add(seq, payload) {
    if (this.parts.has(seq)) return;
    this.parts.set(seq, payload);
    this.got += payload.length;
  }
  /** Joined bytes, or null if what arrived is not exactly `size` contiguous bytes. */
  finish(expectedChunks) {
    if (this.got !== this.size) return null;
    if (expectedChunks !== undefined && this.parts.size !== expectedChunks) return null;
    const out = new Uint8Array(this.size);
    let off = 0;
    for (let i = 0; i < this.parts.size; i++) {
      const p = this.parts.get(i);
      if (!p) return null;
      out.set(p, off);
      off += p.length;
    }
    return out;
  }
}

export async function sha256Hex(bytes) {
  const d = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
  return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** True iff bytes have the expected length and sha256. */
export async function verifyShard(bytes, { size, sha256 }) {
  if (!bytes || !sha256) return false;
  if (size !== undefined && bytes.length !== size) return false;
  return (await sha256Hex(bytes)) === sha256.toLowerCase();
}

/** HF `/api/models/<repo>/tree/main` -> Map(path -> {sha256,size}) for LFS files. */
export function parseLfsOids(tree) {
  const m = new Map();
  for (const f of Array.isArray(tree) ? tree : []) {
    if (f?.lfs?.oid) m.set(f.path, { sha256: f.lfs.oid, size: f.lfs.size ?? f.size });
  }
  return m;
}

/** `https://huggingface.co/<repo>` -> repo path for the API. */
export function repoFromModelUrl(modelUrl) {
  return new URL(modelUrl).pathname.replace(/^\/|\/$/g, "");
}

export const DRAIN_TIMEOUT_MS = 30_000;
const drainHooks = new WeakMap(); // channel -> Set of waiters to wake on close/error

function closeWaiters(ch) {
  let set = drainHooks.get(ch);
  if (set) return set;
  drainHooks.set(ch, (set = new Set()));
  for (const ev of ["onclose", "onerror"]) {
    const prev = ch[ev];
    ch[ev] = (e) => {
      for (const wake of [...set]) wake(new Error("closed"));
      prev?.call(ch, e);
    };
  }
  return set;
}

/**
 * Wait until the send buffer has room. Always settles: resolves when it drains, rejects when the channel closes or
 * errors, or after `timeoutMs` (a peer that stops reading), so the caller's upload slot is released.
 */
export function waitDrain(ch, timeoutMs = DRAIN_TIMEOUT_MS) {
  if (ch.readyState !== undefined && ch.readyState !== "open") return Promise.reject(new Error("closed"));
  if (ch.bufferedAmount < HIGH_WATER) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const waiters = closeWaiters(ch);
    const prevLow = ch.onbufferedamountlow;
    let timer = null;
    const done = (err) => {
      clearTimeout(timer);
      waiters.delete(done);
      ch.onbufferedamountlow = prevLow ?? null;
      if (err) reject(err);
      else resolve();
    };
    timer = setTimeout(() => done(new Error("drain timeout")), timeoutMs);
    timer?.unref?.(); // Node tests: a stuck fake channel must not hold the process
    waiters.add(done);
    ch.bufferedAmountLowThreshold = HIGH_WATER / 2;
    ch.onbufferedamountlow = () => done();
  });
}

// ---------- a link to one peer ----------

class PeerLink {
  constructor(peerId, channel, owner) {
    this.peerId = peerId;
    this.ch = channel;
    this.owner = owner;
    this.have = new Set();
    this.bad = false;
    this.uploading = 0;
    this.downloading = 0;
    this.slotWaiters = [];
    this.pending = new Map(); // id -> download state
    channel.binaryType = "arraybuffer";
    channel.onmessage = (ev) => this.onMessage(ev.data);
    const open = () => this.owner.advertiseTo(this);
    if (channel.readyState === "open") open();
    else channel.onopen = open;
    channel.onclose = () => this.owner.removePeer(peerId, this);
  }

  send(obj) {
    this.ch.send(JSON.stringify(obj));
  }

  onMessage(data) {
    if (typeof data !== "string") {
      const c = decodeChunk(data);
      const d = c && this.pending.get(c.id);
      if (d) {
        // the channel may reorder: a chunk can beat its `meta`, and `end` can beat the last chunks
        if (d.reasm) d.reasm.add(c.seq, c.payload);
        else d.early.push(c);
        d.touch();
        d.check();
      }
      return;
    }
    let m;
    try {
      m = JSON.parse(data);
    } catch {
      return;
    }
    if (m.t === "sync") {
      this.owner.advertiseTo(this); // peer asks for a fresh holdings list
    } else if (m.t === "have" && Array.isArray(m.urls)) {
      this.have = new Set(m.urls.filter((u) => typeof u === "string"));
      console.info(`Model share: ${this.peerId} advertises ${this.have.size} shard(s)`);
      this.owner.onHave?.();
    } else if (m.t === "want") {
      this.serve(m.id, m.url);
    } else if (m.t === "meta") {
      const d = this.pending.get(m.id);
      if (d) {
        d.reasm = new Reassembler(m.size);
        for (const c of d.early.splice(0)) d.reasm.add(c.seq, c.payload);
        d.touch();
        d.check();
      }
    } else if (m.t === "end") {
      const d = this.pending.get(m.id);
      if (d) {
        d.expectedChunks = m.n;
        d.check();
      }
    } else if (m.t === "none" || m.t === "busy") {
      const d = this.pending.get(m.id);
      if (d) d.fail(m.t);
    }
  }

  /** Serve a cached shard, read-only, at most MAX_UPLOADS at once. */
  async serve(id, url) {
    const full = this.uploading >= MAX_UPLOADS || this.owner.slots.n >= MAX_UPLOADS;
    if (!SHARD_RE.test(String(url)) || full) {
      this.send({ t: full ? "busy" : "none", id });
      return;
    }
    this.uploading++;
    this.owner.uploading++;
    this.owner.slots.n++;
    try {
      const bytes = await this.owner.readCached(url);
      if (!bytes) {
        this.send({ t: "none", id });
        return;
      }
      this.send({ t: "meta", id, size: bytes.length });
      const chunks = chunkBytes(bytes);
      for (let i = 0; i < chunks.length; i++) {
        try {
          await waitDrain(this.ch, this.owner.drainMs);
        } catch {
          this.ch.close?.(); // closed, or the peer stopped reading
          return;
        }
        if (this.ch.readyState !== "open") return;
        this.ch.send(encodeChunk(id, i, chunks[i]));
      }
      this.send({ t: "end", id, n: chunks.length });
    } catch {
      try {
        this.send({ t: "none", id });
      } catch {
        /* channel gone */
      }
    } finally {
      this.uploading--;
      this.owner.uploading--;
      this.owner.slots.n--;
    }
  }

  /** Download `url` from this peer; rejects on refusal, stall, or closed channel. */
  async download(url, { stallMs }) {
    // the serving side allows MAX_UPLOADS at once: queue here instead of being told "busy"
    while (this.downloading >= MAX_UPLOADS) await new Promise((r) => this.slotWaiters.push(r));
    this.downloading++;
    try {
      return await this.download1(url, { stallMs });
    } finally {
      this.downloading--;
      this.slotWaiters.shift()?.();
    }
  }

  download1(url, { stallMs }) {
    const id = this.owner.nextId++;
    return new Promise((resolve, reject) => {
      let timer;
      const state = {
        reasm: null,
        early: [],
        expectedChunks: undefined,
        check: () => {
          // finish once `end` has arrived AND every byte is here (stall timer covers a lost tail)
          if (state.expectedChunks === undefined || !state.reasm) return;
          if (state.reasm.got < state.reasm.size || state.reasm.parts.size < state.expectedChunks) return;
          state.done(state.expectedChunks);
        },
        touch: () => {
          clearTimeout(timer);
          timer = setTimeout(() => state.fail("stall"), stallMs);
        },
        fail: (why) => {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(new Error(why));
        },
        done: (n) => {
          clearTimeout(timer);
          this.pending.delete(id);
          const out = state.reasm?.finish(n);
          if (out) resolve(out);
          else reject(new Error("incomplete"));
        },
      };
      this.pending.set(id, state);
      state.touch();
      try {
        this.send({ t: "want", id, url });
      } catch (e) {
        state.fail(String(e?.message ?? e));
      }
    });
  }
}

// ---------- the sharing hub (main thread) ----------

export class ModelShare {
  /**
   * @param {object} deps
   * @param {() => Promise<string[]>} deps.listCachedShards cached shard URLs
   * @param {(url:string) => Promise<Uint8Array|null>} deps.readCached
   * @param {number} [deps.stallMs]
   * @param {{n:number}} [deps.slots] upload counter; default: the one shared with release/peer.js
   */
  constructor({ listCachedShards, readCached, stallMs = STALL_MS, haveWaitMs = 10_000, busyRetryMs = 500, slots = sharedUploadSlots(), drainMs = DRAIN_TIMEOUT_MS }) {
    this.slots = slots;
    this.drainMs = drainMs;
    this.listCachedShards = listCachedShards;
    this.readCached = readCached;
    this.stallMs = stallMs;
    this.peers = new Map();
    this.uploading = 0;
    this.nextId = 1;
    this.stats = { fromPeers: 0, rejected: 0, fallbacks: 0 };
    this.haveWaiters = new Set();
    this.waitedForHave = false;
    this.haveWaitMs = haveWaitMs;
    this.busyRetryMs = busyRetryMs;
  }

  onHave() {
    for (const fn of [...this.haveWaiters]) fn();
  }

  /**
   * No connected peer lists `url` yet: a peer may still be loading, or its holdings message
   * may be late or lost. Ask for a fresh list and wait (once per session) for one that has it.
   */
  async waitForHolder(url) {
    const has = () => [...this.peers.values()].some((p) => !p.bad && p.have.has(url));
    if (has() || !this.peers.size || this.waitedForHave || !this.haveWaitMs) return has();
    for (const link of this.peers.values()) {
      try {
        link.send({ t: "sync" });
      } catch {
        /* channel closed meanwhile */
      }
    }
    await new Promise((resolve) => {
      const done = () => {
        if (!has()) return;
        clearTimeout(timer);
        this.haveWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(() => {
        this.haveWaiters.delete(done);
        resolve();
      }, this.haveWaitMs);
      this.haveWaiters.add(done);
    });
    if (!has()) this.waitedForHave = true; // peers really have nothing: do not stall every shard
    return has();
  }

  addPeer(peerId, channel) {
    this.peers.get(peerId)?.ch.close?.();
    this.peers.set(peerId, new PeerLink(peerId, channel, this));
    console.info(`Model share: peer ${peerId} linked (${this.peers.size} peer(s))`);
  }

  /** Remove `peerId`; with `link`, only if the map still holds that exact link (a late close of a replaced channel must not drop its successor). */
  removePeer(peerId, link) {
    if (link !== undefined && this.peers.get(peerId) !== link) return false;
    return this.peers.delete(peerId);
  }

  async advertiseTo(link) {
    try {
      const urls = await this.listCachedShards();
      console.info(`Model share: advertising ${urls.length} cached shard(s) to ${link.peerId} (channel ${link.ch.readyState})`);
      link.send({ t: "have", urls });
    } catch (e) {
      console.info(`Model share: advertise to ${link.peerId} failed: ${e?.message ?? e}`);
    }
  }

  /** Re-advertise to everyone (after a model finished loading). */
  async advertiseAll() {
    for (const link of this.peers.values()) await this.advertiseTo(link);
  }

  /**
   * Try peers that advertise `url`, in turn, until one delivers bytes that
   * verify. Returns the bytes, or null (caller falls back to Hugging Face).
   * A peer that sends bytes failing verification is marked bad for the session.
   */
  async getShard(url, expected) {
    if (!expected?.sha256) return null; // no trusted hash: never accept peer bytes
    await this.waitForHolder(url);
    const candidates = [...this.peers.values()].filter((p) => !p.bad && p.have.has(url));
    if (!candidates.length) {
      console.info(`Model share: no peer advertises ${url.split("/").pop()} (${this.peers.size} peer(s), have: ${[...this.peers.values()].map((p) => p.have.size).join(",")})`);
    }
    for (const link of candidates) {
      try {
        let bytes;
        for (let tries = 0; ; tries++) {
          try {
            bytes = await link.download(url, { stallMs: this.stallMs });
            break;
          } catch (e) {
            if (String(e?.message) !== "busy" || tries >= 20) throw e; // other lanes of this peer are uploading: retry shortly
            await new Promise((r) => setTimeout(r, this.busyRetryMs));
          }
        }
        if (await verifyShard(bytes, expected)) {
          this.stats.fromPeers++;
          return bytes;
        }
        link.bad = true;
        this.stats.rejected++;
      } catch (e) {
        // refusal/stall: try the next peer, do not mark bad (may just be busy)
        console.info(`Model share: ${link.peerId} did not deliver ${url.split("/").pop()}: ${e?.message ?? e}`);
      }
    }
    this.stats.fallbacks++;
    return null;
  }
}

/** Browser wiring: Cache API accessors for scope "webllm/model". */
export function installModelShare(g = globalThis) {
  const scope = "webllm/model";
  const share = new ModelShare({
    listCachedShards: async () => {
      const c = await g.caches.open(scope);
      return (await c.keys()).map((r) => r.url).filter((u) => SHARD_RE.test(u));
    },
    readCached: async (url) => {
      const c = await g.caches.open(scope);
      const r = await c.match(new Request(url));
      return r ? new Uint8Array(await r.arrayBuffer()) : null;
    },
  });
  g.pocagiModelShare = share;
  return share;
}

// ---------- worker-side prefetch ----------

/**
 * Before engine.load: for each shard missing from the cache that a peer might
 * hold, ask `getFromPeers`; put verified bytes into the cache. Everything else
 * is left for WebLLM's own (Hugging Face) download. Never throws on peer
 * trouble: sharing is an optimisation.
 *
 * @param {object} o
 * @param {string} o.modelUrl e.g. https://huggingface.co/mlc-ai/<repo>
 * @param {typeof fetch} o.fetchImpl
 * @param {{match:Function,put:Function}} o.cache the "webllm/model" cache
 * @param {(url:string, expected:{sha256:string,size:number}) => Promise<Uint8Array|null>} o.getFromPeers
 * @param {number} [o.concurrency]
 * @param {(shards:{url:string,sha256:string,size:number}[]) => void} [o.onShards]
 */
export async function prefetchViaPeers({ modelUrl, fetchImpl, cache, getFromPeers, concurrency = 3, onShards }) {
  const base = `${modelUrl.replace(/\/$/, "")}/resolve/main/`;
  const result = { fromPeers: 0, skipped: 0 };
  let records;
  let lfs;
  try {
    const [cacheJson, tree] = await Promise.all([
      fetchImpl(new URL("tensor-cache.json", base).href).then((r) => r.json()),
      fetchImpl(`https://huggingface.co/api/models/${repoFromModelUrl(modelUrl)}/tree/main`).then((r) => r.json()),
    ]);
    records = cacheJson.records ?? [];
    lfs = parseLfsOids(tree);
  } catch {
    return result; // offline from HF API: let WebLLM do its normal thing
  }
  const todo = [];
  const all = [];
  for (const rec of records) {
    const url = new URL(rec.dataPath, base).href;
    const exp = lfs.get(rec.dataPath);
    if (!SHARD_RE.test(rec.dataPath) || !exp) continue; // non-LFS files always from HF
    all.push({ url, sha256: exp.sha256, size: exp.size });
    if (await cache.match(url)) continue;
    todo.push({ url, exp });
  }
  try {
    onShards?.(all); // every LFS shard of this model with its HF hash (for provide-after-load)
  } catch {
    /* informational */
  }
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const { url, exp } = todo[next++];
      let bytes = null;
      try {
        bytes = await getFromPeers(url, exp);
      } catch {
        bytes = null;
      }
      if (bytes) {
        await cache.put(url, new Response(bytes, { headers: { "content-type": "application/octet-stream" } }));
        result.fromPeers++;
      } else {
        result.skipped++;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, todo.length) }, worker));
  return result;
}
