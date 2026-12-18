// sha256 -> CID index and shard fetch/provide over a Helia-like node (backlog 2.9b).
//
// TRUST: a CID is only a *locator* here. The trust anchor stays the SHA-256 that
// Hugging Face publishes for each LFS shard: whatever this module returns is
// untrusted bytes, and the caller (src/model_source.js) runs verifyShard() against
// the HF hash before anyone uses them. A peer that announces a bogus sha256->CID
// pair can only waste a fetch; it can never get bytes accepted.
//
// Why unixfs and not raw blocks: shards are tens of MB and a bitswap block is at
// most ~1-2 MiB, so a shard must be a DAG anyway. unixfs gives exactly that
// (chunking + a root CID that is deterministic for the same bytes and options,
// so two browsers that independently add the same shard get the same CID), and
// `cat` streams, which lets us enforce a per-chunk stall timeout.
//
// Pure: everything network-ish comes in through the injected `node`:
//   node.add(bytes)            -> Promise<string cid>
//   node.cat(cid, {signal})    -> AsyncIterable<Uint8Array>
//   node.has?(cid)             -> Promise<boolean>
//   node.provide?(cid)         -> Promise<void>      (best effort)
//   node.publish(topic, text)  -> Promise<void>
//   node.subscribe(topic, (text, fromPeer) => void)
//   node.dial?(addrs)          -> Promise<void>      (best effort)
//   node.selfAddrs?()          -> string[]
//   node.selfId?()             -> string

export const SHARD_TOPIC = "pocagi/shards/v1";
export const ANNOUNCE_MS = 20_000;
const HEX64 = /^[0-9a-f]{64}$/;
const CID_RE = /^[A-Za-z0-9]{40,120}$/;
const MAX_CIDS_PER_SHA = 4;
const MAX_ENTRIES = 4096;
const MAX_ADDRS = 6;
const MAX_MSG = 256 * 1024;

export function validAnnouncement(m) {
  return !!m && m.v === 1 && Array.isArray(m.shards);
}

export class ShardIndex {
  constructor() {
    this.map = new Map(); // sha256 -> { size, cids:[], providers:Map(peer->addrs) }
  }
  /** Record a (sha256,size,cid) triple; returns true if it was new information. */
  add(sha256, size, cid, provider) {
    if (!HEX64.test(sha256) || !CID_RE.test(cid) || !Number.isSafeInteger(size) || size <= 0) return false;
    let e = this.map.get(sha256);
    if (!e) {
      if (this.map.size >= MAX_ENTRIES) return false;
      e = { size, cids: [], providers: new Map() };
      this.map.set(sha256, e);
    }
    let fresh = false;
    if (e.size === size && !e.cids.includes(cid) && e.cids.length < MAX_CIDS_PER_SHA) {
      e.cids.push(cid);
      fresh = true;
    }
    if (provider?.peer && e.providers.size < 16) {
      e.providers.set(provider.peer, (provider.addrs ?? []).slice(0, MAX_ADDRS));
    }
    return fresh;
  }
  lookup(sha256) {
    return this.map.get(sha256) ?? null;
  }
  entries() {
    return [...this.map.entries()];
  }
  toJSON() {
    return this.entries().map(([sha256, e]) => ({ sha256, size: e.size, cid: e.cids[0] }));
  }
}

export class HeliaShards {
  /**
   * @param {object} o
   * @param {object} o.node see header
   * @param {object} [o.storage] {getItem,setItem} for persisting our own map
   * @param {number} [o.stallMs] abort a fetch that makes no progress this long
   */
  constructor({ node, storage = null, stallMs = 10_000, announceMs = ANNOUNCE_MS, setTimer = setInterval, clearTimer = clearInterval }) {
    this.node = node;
    this.storage = storage;
    this.stallMs = stallMs;
    this.index = new ShardIndex();
    this.own = new Set(); // sha256 we hold ourselves
    this.stats = { added: 0, fetched: 0, announced: 0, rejectedAnn: 0 };
    try {
      for (const s of JSON.parse(storage?.getItem("pocagi.helia.shards") ?? "[]")) {
        if (this.index.add(s.sha256, s.size, s.cid)) this.own.add(s.sha256);
      }
    } catch {
      /* corrupt: start empty */
    }
    node.subscribe(SHARD_TOPIC, (text, from) => this.onAnnounce(text, from));
    this.timer = setTimer(() => this.announce().catch(() => {}), announceMs);
    this.timer?.unref?.();
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
  }

  onAnnounce(text, from) {
    let m;
    try {
      if (typeof text !== "string" || text.length > MAX_MSG) throw new Error("size");
      m = JSON.parse(text);
    } catch {
      this.stats.rejectedAnn++;
      return;
    }
    if (!validAnnouncement(m)) {
      this.stats.rejectedAnn++;
      return;
    }
    const provider = { peer: typeof m.peer === "string" ? m.peer : from, addrs: Array.isArray(m.addrs) ? m.addrs.filter((a) => typeof a === "string") : [] };
    for (const s of m.shards.slice(0, 512)) {
      if (s && typeof s.sha256 === "string" && typeof s.cid === "string") {
        this.index.add(s.sha256.toLowerCase(), s.size, s.cid, provider);
      }
    }
  }

  async announce() {
    if (!this.own.size) return;
    const shards = [...this.own].map((sha256) => {
      const e = this.index.lookup(sha256);
      return { sha256, size: e.size, cid: e.cids[0] };
    });
    await this.node.publish(
      SHARD_TOPIC,
      JSON.stringify({ v: 1, peer: this.node.selfId?.() ?? "", addrs: (this.node.selfAddrs?.() ?? []).slice(0, MAX_ADDRS), shards }),
    );
    this.stats.announced++;
  }

  /** Add already-VERIFIED bytes (caller checked sha256) and announce them. */
  async provide(sha256, bytes) {
    sha256 = sha256.toLowerCase();
    if (this.own.has(sha256)) return this.index.lookup(sha256).cids[0];
    const cid = await this.node.add(bytes);
    this.index.add(sha256, bytes.length, cid);
    this.own.add(sha256);
    this.stats.added++;
    try {
      this.storage?.setItem("pocagi.helia.shards", JSON.stringify([...this.own].map((h) => ({ sha256: h, size: this.index.lookup(h).size, cid: this.index.lookup(h).cids[0] }))));
    } catch {
      /* quota */
    }
    this.node.provide?.(cid)?.catch?.(() => {});
    this.announce().catch(() => {});
    return cid;
  }

  has(sha256) {
    return this.index.lookup(sha256.toLowerCase())?.cids.length > 0;
  }

  /**
   * Fetch UNTRUSTED bytes for `sha256` by CID. Resolves to Uint8Array or null
   * (no known CID, stall, wrong size, any error). Never throws.
   */
  async fetch(sha256, size) {
    const e = this.index.lookup(sha256.toLowerCase());
    if (!e || (size !== undefined && e.size !== size)) return null;
    for (const [peer, addrs] of e.providers) {
      if (peer === this.node.selfId?.()) continue;
      try {
        await this.node.dial?.(addrs, peer);
      } catch {
        /* unreachable provider: bitswap/routing may still find another */
      }
    }
    for (const cid of e.cids) {
      const ctl = new AbortController();
      let timer;
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => ctl.abort(new Error("stall")), this.stallMs);
      };
      try {
        arm();
        const parts = [];
        let got = 0;
        for await (const chunk of this.node.cat(cid, { signal: ctl.signal })) {
          arm();
          got += chunk.length;
          if (got > e.size) throw new Error("oversize");
          parts.push(chunk);
        }
        if (got !== e.size) continue;
        const out = new Uint8Array(got);
        let off = 0;
        for (const p of parts) {
          out.set(p, off);
          off += p.length;
        }
        this.stats.fetched++;
        return out;
      } catch {
        /* next cid */
      } finally {
        clearTimeout(timer);
      }
    }
    return null;
  }

  stop() {
    this.clearTimer?.(this.timer);
  }
}
