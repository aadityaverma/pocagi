// Release chunks over a Helia-like node (specs/R0-release-v1.md sections 5, 8.4, 9.4) + CAR export for S4.
//
// TRUST: a CID only *locates* bytes. Chunks are stored as raw blocks with a sha2-256 multihash, so the CID is a pure
// function of the chunk's sha256 (no index lookup needed), but nothing that comes back from the network is believed:
// fetch() re-hashes and returns null on any mismatch. Announcements on the gossip topic are HINTS: they are checked
// with verifyAnnouncement() before anyone acts, and the manifest (fetched and verified elsewhere) stays the authority.
//
// Pure: network access comes in through the injected `node`:
//   node.blockPut(cid, bytes)            -> Promise<void>     store a raw block under `cid` (string, base32 CIDv1)
//   node.blockGet(cid, {signal})         -> Promise<Uint8Array>  rejects/aborts on failure
//   node.blockHas?(cid)                  -> Promise<boolean>
//   node.provide?(cid)                   -> Promise<void>     (best effort)
//   node.publish(topic, text) / node.subscribe(topic, (text, fromPeer) => void)
//   node.dial?(addrs, peer) / node.selfAddrs?() / node.selfId?()
// `blockstoreNode(helia, CID)` adapts a real Helia node (helia.blockstore + helia.routing).
import { verifyAnnouncement, sha256Hex, LIMITS } from "./manifest.js";
import { manifestChunks } from "./store.js";

export const RELEASE_TOPIC = "pocagi/release/v1";
export const MAX_CHUNK = LIMITS.chunkSize;
export const MAX_ENTRIES = 4096;
export const REBROADCAST_MS = 10 * 60 * 1000;
const HEX64 = /^[0-9a-f]{64}$/;
const MAX_SEEN = 256;

// ---- CIDv1 raw + sha2-256, base32 lower ("b" multibase) -------------------------------------------------------
const B32 = "abcdefghijklmnopqrstuvwxyz234567";
const hexToBytes = (h) => Uint8Array.from(h.match(/../g), (x) => parseInt(x, 16));
function b32(bytes) {
  let bits = 0, val = 0, out = "";
  for (const b of bytes) {
    val = (val << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(val >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits) out += B32[(val << (5 - bits)) & 31];
  return out;
}
/** Binary CIDv1(raw, sha2-256) for a chunk hash (36 bytes). */
export function chunkCidBytes(sha256) {
  if (!HEX64.test(sha256)) throw new Error("bad sha256");
  const out = new Uint8Array(36);
  out.set([0x01, 0x55, 0x12, 0x20]);
  out.set(hexToBytes(sha256), 4);
  return out;
}
export const chunkCid = (sha256) => "b" + b32(chunkCidBytes(sha256));

// ---- adapter for a real Helia node -------------------------------------------------------------------------------
/** `CID` is multiformats' CID class (injected so this file stays dependency-free). */
export function blockstoreNode(helia, CID, extra = {}) {
  return {
    ...extra,
    async blockPut(cid, bytes) {
      await helia.blockstore.put(CID.parse(cid), bytes);
    },
    async blockGet(cid, opts) {
      return helia.blockstore.get(CID.parse(cid), opts);
    },
    async blockHas(cid) {
      return helia.blockstore.has(CID.parse(cid));
    },
    async provide(cid) {
      await helia.routing.provide(CID.parse(cid));
    },
  };
}

// ---- CAR v1 -------------------------------------------------------------------------------------------------------
export function varint(n) {
  const o = [];
  while (n >= 0x80) {
    o.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  }
  o.push(n);
  return Uint8Array.from(o);
}
export const cat = (parts) => {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
};
const te = new TextEncoder();
export function carHeader(rootCids) {
  // dag-cbor {roots:[tag42(0x00||cid)...], version:1}; keys sorted by length then bytes.
  const parts = [Uint8Array.of(0xa2), Uint8Array.of(0x65), te.encode("roots")];
  if (rootCids.length > 23) throw new Error("too many roots");
  parts.push(Uint8Array.of(0x80 | rootCids.length));
  for (const c of rootCids) parts.push(Uint8Array.of(0xd8, 0x2a, 0x58, c.length + 1, 0x00), c);
  parts.push(Uint8Array.of(0x67), te.encode("version"), Uint8Array.of(0x01));
  const h = cat(parts);
  return cat([varint(h.length), h]);
}

/**
 * CARv1 of exactly the chunks of a manifest, one raw block per distinct sha256, in manifest order. The root is the
 * first chunk (CAR readers want a root; this is not a DAG). `getChunk(sha256)` returns bytes (e.g. the chunk store's
 * `get`). Every chunk is re-hashed; a missing or mismatching chunk throws, so a CAR never carries unverified bytes.
 */
export async function exportCar(manifest, getChunk) {
  const seen = new Set();
  const blocks = [];
  for (const { sha256, size } of manifestChunks(manifest)) {
    if (seen.has(sha256)) continue;
    seen.add(sha256);
    const bytes = await getChunk(sha256);
    if (!bytes) throw new Error(`missing chunk ${sha256}`);
    if (bytes.length !== size || (await sha256Hex(bytes)) !== sha256) throw new Error(`bad chunk ${sha256}`);
    const cid = chunkCidBytes(sha256);
    blocks.push(cat([varint(cid.length + bytes.length), cid, bytes]));
  }
  if (!blocks.length) throw new Error("no chunks");
  const first = chunkCidBytes(manifestChunks(manifest)[0].sha256);
  return cat([carHeader([first]), ...blocks]);
}

// ---- the lane object ----------------------------------------------------------------------------------------------
export class HeliaRelease {
  /**
   * @param {object} o
   * @param {object} o.node see header
   * @param {() => object} o.trust returns verifyAnnouncement options: {active, installed, staged, revoked, now?}
   * @param {(hint:{build:string,manifestHash:string,from?:string})=>void} [o.onHint] called for each new verified hint
   * @param {(record:object)=>void} [o.onRecord] a rotation or revoke record from the topic, NOT verified here
   * @param {number} [o.stallMs] abort a block fetch that takes longer than this
   */
  constructor({ node, trust, onHint = () => {}, onRecord = () => {}, stallMs = 10_000, now = Date.now }) {
    this.node = node;
    this.trust = trust;
    this.onHint = onHint;
    this.onRecord = onRecord;
    this.stallMs = stallMs;
    this.now = now;
    this.own = new Map(); // sha256 -> size, chunks we hold in the node
    this.seen = new Map(); // build -> manifestHash (first wins)
    this.lastRebroadcast = new Map(); // build -> ms
    this.stats = { added: 0, fetched: 0, rejectedChunk: 0, rejectedAnn: 0, equivocations: 0, hints: 0 };
    this.unsub = node.subscribe(RELEASE_TOPIC, (text, from) => {
      this.onMessage(text, from).catch(() => {});
    });
  }

  has(sha256) {
    return this.own.has(sha256);
  }

  /** Add already-VERIFIED chunk bytes (caller checked the manifest hash) and announce them to the DHT. */
  async provide(sha256, bytes) {
    if (!HEX64.test(sha256) || bytes.length > MAX_CHUNK) throw new Error("bad chunk");
    if (this.own.has(sha256)) return chunkCid(sha256);
    if (this.own.size >= MAX_ENTRIES) throw new Error("index full");
    const cid = chunkCid(sha256);
    await this.node.blockPut(cid, bytes);
    this.own.set(sha256, bytes.length);
    this.stats.added++;
    this.node.provide?.(cid)?.catch?.(() => {});
    return cid;
  }

  /** Forget chunks no kept build references (index only; the node's own GC owns the blocks). */
  retain(sha256Set) {
    for (const h of [...this.own.keys()]) if (!sha256Set.has(h)) this.own.delete(h);
  }

  /** Fetch UNTRUSTED bytes for `sha256`; resolves to bytes whose length is `size` and hash matches, else null. Never throws. */
  async fetch(sha256, size, { providers = [] } = {}) {
    if (!HEX64.test(sha256) || !Number.isSafeInteger(size) || size < 0 || size > MAX_CHUNK) return null;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(new Error("stall")), this.stallMs);
    try {
      for (const p of providers.slice(0, 8)) {
        try {
          await this.node.dial?.(p.addrs ?? [], p.peer);
        } catch {
          /* routing may still find someone */
        }
      }
      const got = await this.node.blockGet(chunkCid(sha256), { signal: ctl.signal });
      if (!(got instanceof Uint8Array) || got.length !== size || (await sha256Hex(got)) !== sha256) {
        this.stats.rejectedChunk++;
        return null;
      }
      this.stats.fetched++;
      return got;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Gossip message handler. Drops anything that is not a good, new, signed announcement. */
  async onMessage(text, from) {
    if (typeof text !== "string" || te.encode(text).length > LIMITS.recordBytes) return this.#drop();
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return this.#drop();
    }
    if (msg?.schema === "pocagi.keyrot/v1" || msg?.schema === "pocagi.revoke/v1") return this.onRecord(msg);
    if (te.encode(text).length > LIMITS.announceBytes) return this.#drop();
    let opts;
    try {
      opts = this.trust();
    } catch {
      return this.#drop();
    }
    const r = await verifyAnnouncement(text, { ...opts, now: opts.now ?? this.now() });
    if (!r.ok) {
      if (r.reason === "equivocation") this.stats.equivocations++;
      return this.#drop();
    }
    const prev = this.seen.get(r.build);
    if (prev !== undefined) {
      if (prev !== r.manifestHash) this.stats.equivocations++;
      return;
    }
    if (this.seen.size >= MAX_SEEN) this.seen.delete(this.seen.keys().next().value);
    this.seen.set(r.build, r.manifestHash);
    this.stats.hints++;
    this.onHint({ build: r.build, manifestHash: r.manifestHash, from });
  }
  #drop() {
    this.stats.rejectedAnn++;
  }

  /**
   * Re-publish a signed announcement we hold (8.3): at most once per REBROADCAST_MS per build, and only if it still
   * verifies. Never builds or edits one. Returns true when published.
   */
  async publishAnnouncement(text, { force = false } = {}) {
    const opts = this.trust();
    const r = await verifyAnnouncement(text, { ...opts, installed: null, staged: null, now: opts.now ?? this.now() });
    if (!r.ok) return false;
    const t = this.now();
    const last = this.lastRebroadcast.get(r.build);
    if (!force && last !== undefined && t - last < REBROADCAST_MS) return false;
    this.lastRebroadcast.set(r.build, t);
    await this.node.publish(RELEASE_TOPIC, text);
    return true;
  }

  /** CAR of a build's chunks, read from `getChunk` (see exportCar). */
  exportCar(manifest, getChunk) {
    return exportCar(manifest, getChunk);
  }

  stop() {
    this.unsub?.();
  }
}
