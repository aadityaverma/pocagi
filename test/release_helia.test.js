// Unit tests (no network) for src/release/helia.js: add/fetch round trip, trust gate, announcements, CAR export.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { CID } from "multiformats/cid";
import { HeliaRelease, RELEASE_TOPIC, chunkCid, exportCar, blockstoreNode } from "../src/release/helia.js";
import { signRecord, activeKeys, newTrustState } from "../src/release/manifest.js";

const K = JSON.parse(readFileSync(new URL("./fixtures/release/keys.json", import.meta.url))).keys;
const PINS = [{ keyId: K.release_A.keyId, pk: K.release_A.pk, role: "release" }];
const NOW = Date.UTC(2026, 11, 23, 12, 0, 0);
const hex = (b) => createHash("sha256").update(b).digest("hex");
const bytesOf = (n, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + seed) & 255);

class Net {
  constructor() { this.blocks = new Map(); this.subs = new Map(); }
  node(id, { stall = false } = {}) {
    const net = this;
    return {
      published: [],
      selfId: () => id,
      async blockPut(cid, b) { net.blocks.set(cid, b); },
      async blockGet(cid, { signal } = {}) {
        const b = net.blocks.get(cid);
        if (!b || stall) await new Promise((_, rej) => signal?.addEventListener("abort", () => rej(signal.reason)));
        return b;
      },
      async provide() {},
      async publish(topic, text) {
        this.published.push(text);
        for (const [who, fn] of net.subs.get(topic) ?? []) if (who !== id) fn(text, id);
      },
      subscribe(topic, fn) {
        if (!net.subs.has(topic)) net.subs.set(topic, new Set());
        const e = [id, fn];
        net.subs.get(topic).add(e);
        return () => net.subs.get(topic).delete(e);
      },
    };
  }
}
const trust = (over = {}) => () => ({ active: activeKeys(newTrustState({ pinned: PINS })), installed: null, staged: null, revoked: { builds: [], keys: [] }, now: NOW, ...over });
const ann = (over = {}) => signRecord("latest", { schema: "pocagi.latest/v1", build: "20261223120000", manifestHash: "ab".repeat(32), keyId: K.release_A.keyId, ts: Math.floor(NOW / 1000), ...over }, K.release_A.seed);

test("chunkCid is a real CIDv1 raw sha2-256 of the chunk", () => {
  const b = bytesOf(1000);
  const cid = CID.parse(chunkCid(hex(b)));
  assert.equal(cid.version, 1);
  assert.equal(cid.code, 0x55);
  assert.equal(Buffer.from(cid.multihash.digest).toString("hex"), hex(b));
});

test("round trip: provide on A, fetch on B", async () => {
  const net = new Net();
  const a = new HeliaRelease({ node: net.node("A"), trust: trust() });
  const b = new HeliaRelease({ node: net.node("B"), trust: trust() });
  const bytes = bytesOf(262144);
  const cid = await a.provide(hex(bytes), bytes);
  assert.equal(cid, chunkCid(hex(bytes)));
  assert.ok(a.has(hex(bytes)));
  assert.deepEqual(await b.fetch(hex(bytes), bytes.length), bytes);
  assert.equal(b.stats.fetched, 1);
});

test("a tampered block is rejected, wrong size too", async () => {
  const net = new Net();
  const b = new HeliaRelease({ node: net.node("B"), trust: trust() });
  const good = bytesOf(500);
  const bad = bytesOf(500, 9);
  net.blocks.set(chunkCid(hex(good)), bad); // same length, wrong content
  assert.equal(await b.fetch(hex(good), 500), null);
  net.blocks.set(chunkCid(hex(good)), good.subarray(0, 400));
  assert.equal(await b.fetch(hex(good), 500), null);
  assert.equal(b.stats.rejectedChunk, 2);
});

test("unknown CID: stalls then null; bad args null; oversize refused", async () => {
  const net = new Net();
  const b = new HeliaRelease({ node: net.node("B"), trust: trust(), stallMs: 30 });
  assert.equal(await b.fetch(hex(bytesOf(10)), 10), null);
  assert.equal(await b.fetch("zz", 10), null);
  assert.equal(await b.fetch(hex(bytesOf(10)), 262145), null);
  const a = new HeliaRelease({ node: net.node("A"), trust: trust() });
  await assert.rejects(a.provide(hex(bytesOf(10)), new Uint8Array(262145)));
});

test("announcements: good one becomes a hint once; bad ones are ignored", async () => {
  const net = new Net();
  const hints = [];
  const r = new HeliaRelease({ node: net.node("R"), trust: trust(), onHint: (h) => hints.push(h) });
  const sender = net.node("S");
  const m = await ann();
  await sender.publish(RELEASE_TOPIC, JSON.stringify(m));
  await sender.publish(RELEASE_TOPIC, JSON.stringify(m)); // duplicate
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(hints.length, 1);
  assert.equal(hints[0].build, "20261223120000");
  // bad signature, unknown key, garbage, oversize, not newer
  const bad = { ...m, build: "20261223130000" };
  await sender.publish(RELEASE_TOPIC, JSON.stringify(bad));
  await sender.publish(RELEASE_TOPIC, JSON.stringify(await ann({ keyId: "0".repeat(16) })));
  await sender.publish(RELEASE_TOPIC, "not json");
  await sender.publish(RELEASE_TOPIC, "x".repeat(2000));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(hints.length, 1);
  assert.equal(r.stats.rejectedAnn, 4);
  const old = new HeliaRelease({ node: net.node("O"), trust: trust({ installed: { build: "20261224000000", hash: "cd".repeat(32) } }), onHint: (h) => hints.push(h) });
  await sender.publish(RELEASE_TOPIC, JSON.stringify(await ann()));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(old.stats.hints, 0);
});

test("equivocation: second hash for same build is kept out and counted", async () => {
  const net = new Net();
  const hints = [];
  const r = new HeliaRelease({ node: net.node("R"), trust: trust(), onHint: (h) => hints.push(h) });
  await r.onMessage(JSON.stringify(await ann()), "S");
  await r.onMessage(JSON.stringify(await ann({ manifestHash: "cd".repeat(32) })), "S");
  assert.equal(hints.length, 1);
  assert.equal(r.stats.equivocations, 1);
});

test("rebroadcast: only verified announcements, at most once per 10 minutes", async () => {
  const net = new Net();
  let t = NOW;
  const node = net.node("A");
  const r = new HeliaRelease({ node, trust: trust(), now: () => t });
  const text = JSON.stringify(await ann());
  assert.equal(await r.publishAnnouncement(text), true);
  assert.equal(await r.publishAnnouncement(text), false);
  t += 11 * 60 * 1000;
  assert.equal(await r.publishAnnouncement(text), true);
  assert.equal(await r.publishAnnouncement(JSON.stringify({ ...(await ann()), build: "20261223130000" }), { force: true }), false);
  assert.equal(node.published.length, 2);
});

function readCar(car) {
  const vi = (o) => { let n = 0, s = 0, b; do { b = car[o++]; n += (b & 127) * 2 ** s; s += 7; } while (b & 128); return [n, o]; };
  let [hl, o] = vi(0);
  const header = car.subarray(o, o + hl);
  o += hl;
  const blocks = [];
  while (o < car.length) {
    let len;
    [len, o] = vi(o);
    const cid = car.subarray(o, o + 36);
    blocks.push({ cid: CID.decode(cid), data: car.subarray(o + 36, o + len) });
    o += len;
  }
  return { header, blocks };
}

test("CAR export holds exactly the build's distinct chunks, each verifying", async () => {
  const c1 = bytesOf(262144, 1), c2 = bytesOf(100, 2), c3 = bytesOf(50, 3);
  const store = new Map([c1, c2, c3].map((b) => [hex(b), b]));
  const m = { chunkSize: 262144, files: [
    { path: "a", size: 262244, chunks: [hex(c1), hex(c2)] },
    { path: "b", size: 100, chunks: [hex(c2)] }, // shared chunk, one block
    { path: "c", size: 50, chunks: [hex(c3)] },
    { path: "e", size: 0, chunks: [] },
  ] };
  store.set("f".repeat(64), bytesOf(5, 7)); // in store but not in the build
  const car = await exportCar(m, async (h) => store.get(h));
  const { header, blocks } = readCar(car);
  assert.deepEqual([...blocks.map((b) => hex(b.data))].sort(), [hex(c1), hex(c2), hex(c3)].sort());
  assert.equal(blocks.length, 3);
  for (const b of blocks) assert.equal(b.cid.toString(), chunkCid(hex(b.data)));
  assert.ok(Buffer.from(header).includes(Buffer.from(blocks[0].cid.bytes))); // root = first chunk
  // a missing or corrupted chunk aborts the export
  await assert.rejects(exportCar(m, async (h) => (h === hex(c2) ? undefined : store.get(h))));
  await assert.rejects(exportCar(m, async (h) => (h === hex(c2) ? bytesOf(100, 99) : store.get(h))));
});

test("blockstoreNode adapts a helia-like blockstore", async () => {
  const mem = new Map(); const provided = [];
  const helia = { blockstore: { put: async (c, b) => mem.set(c.toString(), b), get: async (c) => mem.get(c.toString()), has: async (c) => mem.has(c.toString()) }, routing: { provide: async (c) => provided.push(c.toString()) } };
  const n = blockstoreNode(helia, CID, { subscribe() {}, publish: async () => {} });
  const b = bytesOf(64);
  const r = new HeliaRelease({ node: n, trust: trust() });
  await r.provide(hex(b), b);
  assert.deepEqual(await r.fetch(hex(b), 64), b);
  assert.equal(provided[0], chunkCid(hex(b)));
});
