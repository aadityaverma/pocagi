// R4 security review: channel-2 and update-flow findings (docs/W4-security-review.md). todo = not fixed yet.
import { test } from "node:test";
import assert from "node:assert/strict";
import { BundlePeers, channelTransport, installBundlePeers } from "../src/release/peer.js";
import { sha256Hex, signRecord } from "../src/release/manifest.js";
import { Updater } from "../src/release/update.js";
import { encodeChunk } from "../src/model_share.js";
import { PINS, NOW, B_OLD, B_NEW, K, makeRelease, fakeStore, fakeSw, fakePeers, fakeOrigin, settle } from "./release_update_helpers.mjs";

const TODO = { todo: true };

/** A transport the test drives by hand (the adapter shape peer.js accepts). */
function wire(over = {}) {
  const t = {
    out: [], closed: false, recv: () => {}, gone: () => {},
    send(d) { t.out.push(d); }, close() { t.closed = true; t.gone(); }, isOpen: () => !t.closed, drain: async () => {},
    onMessage(fn) { t.recv = fn; }, onOpen() {}, onClose(fn) { t.gone = fn; }, ...over,
  };
  return t;
}
const json = (o) => JSON.stringify(o);
const hubWith = async (chunkBytes, over = {}) => {
  const h = await sha256Hex(chunkBytes);
  const hub = new BundlePeers({
    store: { get: async () => chunkBytes }, committed: () => [{ build: B_NEW, manifestHash: "a".repeat(64), chunks: [h], manifest: "{}" }],
    caps: { enabled: true }, slots: { n: 0 }, ...over,
  });
  return { hub, h };
};

function updater(extra = {}) {
  const store = fakeStore();
  const sw = fakeSw({ store });
  sw.installedBuild = B_OLD;
  return new Updater({ pinned: PINS, store, sw, now: () => NOW, origin: "https://pocagi.test/", ...extra });
}

test("R4-07 an unsigned peer `have` cannot block the real signed announcement for that build", async () => {
  const rel = await makeRelease(B_NEW);
  const u = updater({ fetch: async () => new Response("", { status: 404 }) });
  await u.consider({ build: B_NEW, manifestHash: "f".repeat(64), from: "evil", carrier: "have" });
  const ann = await signRecord("latest", { schema: "pocagi.latest/v1", build: B_NEW, manifestHash: rel.hash, keyId: K.release_A.keyId, ts: NOW / 1000 }, K.release_A.seed);
  const r = await u.onAnnouncement(ann, { carrier: "origin" });
  assert.notEqual(r.reason, "equivocation");
});

test("R4-08 a flood of unsigned `have` claims does not become a flood of origin requests", async () => {
  let requests = 0;
  const u = updater({ fetch: async () => { requests++; return new Response("", { status: 404 }); } });
  await Promise.all(Array.from({ length: 200 }, (_, i) => u.consider({ build: String(20261222100000 + i), manifestHash: "e".repeat(64), carrier: "have" })));
  assert.ok(requests <= 10, `${requests} origin requests`);
});

test("R4-09 announcements from one peer are rate limited (R0 12.1: 1 per 10 s)", async () => {
  let seen = 0;
  const hub = new BundlePeers({ store: {}, committed: () => [], onAnnounce: () => seen++ });
  const t = wire();
  hub.addPeer("evil", t);
  for (let i = 0; i < 500; i++) t.recv(json({ t: "announce", msg: { i } }));
  assert.ok(seen <= 2, `${seen} announcements reached the verifier`);
});

test("R4-09 `sync` and `announce` refill at 1 per 10 s; a sustained flood closes the link", async () => {
  let now = NOW, seen = 0, haves = 0;
  const hub = new BundlePeers({ store: {}, committed: () => [], onAnnounce: () => seen++, env: { now: () => now } });
  const t = wire({ send(d) { if (JSON.parse(d).t === "have") haves++; } });
  hub.addPeer("p", t);
  await settle();
  haves = 0;
  for (let i = 0; i < 20; i++) { t.recv(json({ t: "sync" })); t.recv(json({ t: "announce", msg: {} })); }
  await settle();
  assert.deepEqual([seen, haves], [2, 2]);
  now += 10_000;
  t.recv(json({ t: "sync" }));
  t.recv(json({ t: "announce", msg: {} }));
  await settle();
  assert.deepEqual([seen, haves], [3, 3]);
  assert.equal(t.closed, false);
  for (let i = 0; i < 200; i++) t.recv(json({ t: "sync" }));
  assert.equal(t.closed, true);
});

test("R4-10 a peer trickling empty frames cannot hold a chunk request open for ever", async () => {
  const hub = new BundlePeers({ store: {}, committed: () => [], stallMs: 40, chunkSize: 1000 });
  let seq = 0, timer;
  const t = wire({ send(d) {
    const m = JSON.parse(d);
    if (m.t !== "want") return;
    t.recv(json({ t: "meta", id: m.id, size: 1000 }));
    timer = setInterval(() => t.recv(encodeChunk(m.id, seq++, new Uint8Array(0))), 10);
  } });
  hub.addPeer("evil", t);
  const out = await Promise.race([hub.getChunk("a".repeat(64), { size: 1000 }), settle(600).then(() => "still pending")]);
  clearInterval(timer);
  t.close();
  assert.equal(out, null);
});

test("R4-10 repeated or tiny frames cannot outlast the overall deadline, and a peer that keeps doing it is skipped", async () => {
  for (const frame of [(id) => encodeChunk(id, 0, new Uint8Array(1)), (id, seq) => encodeChunk(id, seq, new Uint8Array(1))]) {
    const hub = new BundlePeers({ store: {}, committed: () => [], stallMs: 40, chunkSize: 100_000, minBytesPerSecond: 1_000_000 });
    let timer, seq = 0;
    const t = wire({ send(d) {
      const m = JSON.parse(d);
      if (m.t !== "want") return;
      clearInterval(timer);
      t.recv(json({ t: "meta", id: m.id, size: 100_000 }));
      timer = setInterval(() => t.recv(frame(m.id, seq++)), 10);
    } });
    hub.addPeer("evil", t);
    t.recv(json({ t: "have", builds: [{ build: B_NEW, manifestHash: "a".repeat(64) }] }));
    for (let i = 0; i < 3; i++) {
      const out = await Promise.race([hub.getChunk("a".repeat(64), { size: 100_000 }), settle(1000).then(() => "still pending")]);
      assert.equal(out, null);
    }
    clearInterval(timer);
    assert.equal(hub.peersFor(B_NEW).length, 0, "skipped after three timeouts");
    t.close();
  }
});

test("R4-11 a peer that closes while the send buffer is full gives its upload slot back", async () => {
  const { hub, h } = await hubWith(new Uint8Array(1000));
  const ch = { readyState: "open", bufferedAmount: 1 << 30, send() {}, close() { this.readyState = "closed"; this.onclose?.(); } };
  hub.addPeer("evil", channelTransport(ch));
  ch.onmessage({ data: json({ t: "want", id: 1, k: "c", h }) });
  await settle(30);
  assert.equal(hub.slots.n, 1, "upload in progress");
  ch.close();
  await settle(30);
  assert.equal(hub.slots.n, 0, "slot leaked: two such peers stop all seeding until reload");
});

test("R4-11 a peer that stops reading is timed out and loses its upload slot", async () => {
  for (const make of [
    () => channelTransport({ readyState: "open", bufferedAmount: 1 << 30, send() {}, close() { this.readyState = "closed"; } }),
    () => wire({ drain: () => new Promise(() => {}) }), // a native adapter whose drain never settles
  ]) {
    const { hub, h } = await hubWith(new Uint8Array(1000), { drainMs: 20 });
    const t = make();
    let recv;
    const onMessage = t.onMessage;
    t.onMessage = (fn) => { recv = fn; onMessage(fn); };
    hub.addPeer("evil", t);
    recv(json({ t: "want", id: 1, k: "c", h }));
    await settle(80);
    assert.equal(hub.slots.n, 0);
    assert.equal(t.isOpen(), false);
  }
});

test("R4-15 the daily upload budget survives a reload", () => {
  const ls = new Map();
  const g = () => ({ localStorage: { getItem: (k) => ls.get(k) ?? null, setItem: (k, v) => ls.set(k, v) }, navigator: {} });
  const deps = { store: {}, committed: () => [] }; // exactly what bootRelease passes
  installBundlePeers(deps, g()).charge("p", 150_000_000);
  assert.equal(installBundlePeers(deps, g()).budgetLeft("p"), 0);
});

test("R4-15 two tabs share one budget, and made-up peer ids cannot grow the store without bound", () => {
  const ls = new Map();
  const g = { localStorage: { getItem: (k) => ls.get(k) ?? null, setItem: (k, v) => ls.set(k, v) }, navigator: {} };
  const deps = { store: {}, committed: () => [] };
  const a = installBundlePeers(deps, g), b = installBundlePeers(deps, g);
  a.charge("p", 100);
  b.charge("q", 50);
  a.charge("p", 1);
  assert.equal(b.budgetLeft("p"), 150_000_000 - 101);
  assert.equal(b.budget.total, 151);
  for (let i = 0; i < 1000; i++) a.charge(`sybil-${i}`, 1);
  assert.equal(Object.keys(a.budget.peers).length <= 256, true);
  assert.equal(Object.keys(JSON.parse([...ls.values()][0]).peers).length <= 256, true);
  assert.equal(a.budget.total, 1151); // the daily total still counts every byte
});

test("R4-18 an honest peer asking for chunks back to back is not disconnected", async () => {
  const { hub, h } = await hubWith(new Uint8Array(10), { now: () => NOW });
  const t = wire();
  hub.addPeer("honest", t);
  for (let id = 1; id <= 20; id++) { t.recv(json({ t: "want", id, k: "c", h })); await settle(2); }
  assert.equal(t.closed, false, "closed for request rate after 13 wants");
});

test("R4-18 a peer that backs off is never disconnected, strikes decay, and a flood closes at once", async () => {
  let now = NOW;
  const { hub, h } = await hubWith(new Uint8Array(10), { env: { now: () => now } });
  const t = wire();
  hub.addPeer("honest", t);
  let id = 1;
  const want = async (n) => { for (let i = 0; i < n; i++) t.recv(json({ t: "want", id: id++, k: "c", h })); await settle(10); };
  for (let second = 0; second < 30; second++, now += 1000) await want(10); // 8 served, 2 refused, then it waits
  assert.equal(t.closed, false);
  for (let i = 0; i < 6; i++, now += 60_000) await want(20); // an occasional burst, a minute apart
  assert.equal(t.closed, false);
  await want(100);
  assert.equal(t.closed, true);
});

test("R4-07 a `have` for the real (build, hash) that fails to fetch does not make the signed announcement a duplicate", async () => {
  const rel = await makeRelease(B_NEW);
  const u = updater({ fetch: async () => new Response("", { status: 404 }), peerFetch: () => true });
  assert.equal((await u.consider({ build: B_NEW, manifestHash: rel.hash, from: "p", carrier: "have" })).ok, false);
  const ann = await signRecord("latest", { schema: "pocagi.latest/v1", build: B_NEW, manifestHash: rel.hash, keyId: K.release_A.keyId, ts: NOW / 1000 }, K.release_A.seed);
  const r = await u.onAnnouncement(ann, { carrier: "origin" });
  assert.equal(r.reason, "http-404", "the signed announcement was tried");
});

test("R4-08 `have` claims are deduplicated and capped per peer and overall, and never reach the origin", async () => {
  let origin = 0, asked = 0, now = NOW;
  const peers = { caps: {}, getManifest: async () => { asked++; return null; }, sync() {} };
  const u = updater({ peers, peerFetch: () => true, now: () => now, fetch: async () => { origin++; return new Response("", { status: 404 }); } });
  const claim = (i, from) => u.consider({ build: String(20261222100000 + i), manifestHash: "e".repeat(64), from, carrier: "have" });
  const burst = await Promise.all(Array.from({ length: 50 }, (_, i) => claim(i, "a")));
  assert.equal(asked, 1, "one pending candidate");
  assert.equal(burst.filter((r) => r.reason === "busy").length, 49);
  assert.equal((await claim(0, "a")).reason, "duplicate");
  for (let i = 1; i < 10; i++) await claim(i, "a");
  assert.equal(asked, 4, "per peer");
  for (let i = 0; i < 100; i++) await claim(100 + i, `sybil-${i}`);
  assert.equal(asked, 16, "overall");
  assert.equal(origin, 0);
  now += 60_000;
  await claim(1, "a");
  assert.equal(asked, 17, "a new window");
});

test("R4-17 without the \"Fetch from peers\" consent no peer is asked for anything; the origin serves the update", async () => {
  const rel = await makeRelease(B_NEW);
  const ann = await signRecord("latest", { schema: "pocagi.latest/v1", build: B_NEW, manifestHash: rel.hash, keyId: K.release_A.keyId, ts: NOW / 1000 }, K.release_A.seed);
  const none = [undefined, () => false, () => { throw new Error("storage blocked"); }];
  for (const peerFetch of none) {
    const peers = fakePeers(rel);
    let syncs = 0;
    peers.sync = () => syncs++;
    const origin = fakeOrigin([rel]);
    const u = updater({ peers, fetch: origin.fetch, ...(peerFetch ? { peerFetch } : {}) }).attach();
    peers.onHave({ peerId: "p", builds: new Map([[B_NEW, rel.hash]]) });
    await settle(20);
    assert.equal(origin.urls.length, 0);
    const r = await u.onAnnouncement(ann, { carrier: "peer" });
    assert.deepEqual([r.ok, r.source], [true, "origin"]);
    assert.deepEqual([peers.manifests, peers.calls.length, syncs], [0, 0, 0]);
  }
});

test("R4-17 opting in to hosting counts as consent; withdrawing it stops peer requests at once", async () => {
  const rel = await makeRelease(B_NEW);
  const peers = fakePeers(rel);
  peers.caps.enabled = true;
  const u = updater({ peers });
  assert.ok(await u.getChunk([...rel.chunks.keys()][0], { build: B_NEW, size: [...rel.chunks.values()][0].length }, new Set()));
  peers.caps.enabled = false;
  assert.equal(await u.getChunk([...rel.chunks.keys()][0], { build: B_NEW, size: [...rel.chunks.values()][0].length }, new Set()), null);
  assert.equal(peers.calls.length, 1);
});
