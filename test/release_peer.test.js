import { test } from "node:test";
import assert from "node:assert/strict";
import { BundlePeers, DEFAULT_CAPS, MB } from "../src/release/peer.js";
import { encodeChunk, decodeChunk } from "../src/model_share.js";
import { sha256Hex, manifestHash } from "../src/release/manifest.js";

const bytesOf = (n, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + seed) & 255);
const settle = (ms = 10) => new Promise((r) => setTimeout(r, ms));
const CS = 40000; // small chunk size for the tests: 3 wire frames per chunk

function pair() {
  const mk = () => ({ readyState: "open", bufferedAmount: 0, binaryType: "", closed: false, sent: [],
    onmessage: null, onopen: null, onclose: null, peer: null,
    send(d) { this.sent.push(d); const p = this.peer; queueMicrotask(() => p.onmessage?.({ data: d })); },
    close() { this.closed = true; this.readyState = "closed"; this.onclose?.(); } });
  const a = mk(), b = mk();
  a.peer = b; b.peer = a;
  return [a, b];
}

async function fakeManifest(chunkHashes, size) {
  const m = { schema: "pocagi.release/v1", build: "20261223120000", prev: null, createdAt: "2026-12-23T12:00:00Z",
    chunkSize: 262144, keyId: "3f9a1c0b7d2e44a8", sig: "0".repeat(128),
    files: [{ path: "app.wasm", size, type: "application/wasm", sha256: "1".repeat(64), chunks: chunkHashes }] };
  return { m, bytes: new TextEncoder().encode(JSON.stringify(m)), hash: await manifestHash(m) };
}

// A server hub holding `chunks` (Map hash -> bytes) as one committed build.
async function serverHub(chunks, over = {}) {
  const hashes = [...chunks.keys()];
  const mf = await fakeManifest(hashes.length ? [hashes[0]] : [], 100);
  const build = { build: "20261223120000", manifestHash: mf.hash, chunks: hashes, manifest: mf.bytes };
  const hub = new BundlePeers({
    store: { get: async (h) => chunks.get(h) ?? null },
    committed: () => [build],
    caps: { enabled: true, ...(over.caps || {}) },
    chunkSize: CS, stallMs: 60, busyRetryMs: 5,
    env: { isMobile: () => false, ...(over.env || {}) },
    slots: over.slots || { n: 0 },
    meter: over.meter, storageLow: over.storageLow,
  });
  return { hub, mf, build };
}
const clientHub = (over = {}) => new BundlePeers({ store: { get: async () => null }, committed: () => [], caps: { enabled: false },
  chunkSize: CS, stallMs: 60, busyRetryMs: 5, env: { isMobile: () => false }, slots: { n: 0 }, ...over });

async function connect(server, client) {
  const [a, b] = pair();
  server.addPeer("client", a);
  client.addPeer("server", b);
  await settle();
  return { a, b };
}
async function oneChunk(seed = 1, n = CS - 123) {
  const data = bytesOf(n, seed);
  return { data, h: await sha256Hex(data) };
}

test("defaults: off, 2 uploads, 500 MB/day, 150 MB/peer, 8 wants/s", () => {
  assert.equal(DEFAULT_CAPS.enabled, false);
  assert.equal(DEFAULT_CAPS.maxUploads, 2);
  assert.equal(DEFAULT_CAPS.dailyBytes, 500 * MB);
  assert.equal(DEFAULT_CAPS.perPeerDailyBytes, 150 * MB);
  assert.equal(DEFAULT_CAPS.wantsPerSecond, 8);
});

test("a chunk is fetched by hash, verified, and counted on the hosting meter", async () => {
  const { data, h } = await oneChunk();
  const marks = [];
  const { hub: server, build } = await serverHub(new Map([[h, data]]), { meter: { mark: (c, n) => marks.push([c, n]) } });
  const client = clientHub();
  await connect(server, client);
  assert.deepEqual([...client.peers.get("server").builds.keys()], [build.build]);
  const got = await client.getChunk(h, { build: build.build, size: data.length });
  assert.deepEqual(got, data);
  assert.equal(client.stats.fromPeers, 1);
  assert.ok(marks.length >= 3 && marks.every(([c]) => c === "hosting"));
  assert.equal(marks.reduce((s, [, n]) => s + n, 0), data.length);
  assert.equal(server.slots.n, 0);
});

test("a manifest is fetched by manifestHash and checked against it", async () => {
  const { data, h } = await oneChunk();
  const { hub: server, mf } = await serverHub(new Map([[h, data]]));
  const client = clientHub();
  await connect(server, client);
  const got = await client.getManifest(mf.hash);
  assert.deepEqual(got, mf.m);
  assert.equal(await client.getManifest("e".repeat(64)), null); // not held: none
});

test("want for a hash we do not hold gets `none`; a manifest hash is not a chunk hash", async () => {
  const { data, h } = await oneChunk();
  const { hub: server, mf } = await serverHub(new Map([[h, data]]));
  const client = clientHub();
  const { b } = await connect(server, client);
  const replies = [];
  const orig = b.onmessage;
  b.onmessage = (ev) => { if (typeof ev.data === "string") replies.push(JSON.parse(ev.data)); orig(ev); };
  for (const [id, k, hh] of [[101, "c", "a".repeat(64)], [102, "c", mf.hash], [103, "m", h], [104, "x", h], [105, "c", "../etc/passwd"], [106, "c", h.toUpperCase()]]) {
    b.send(JSON.stringify({ t: "want", id, k, h: hh }));
  }
  await settle();
  const byId = (id) => replies.find((r) => r.id === id)?.t;
  for (const id of [101, 102, 103, 104, 105, 106]) assert.equal(byId(id), "none", `id ${id}`);
  assert.equal(server.stats.served, 0);
});

test("a bad hash marks the peer bad, closes the link, and the bytes are not handed on", async () => {
  const { data, h } = await oneChunk();
  const evil = data.slice(); evil[10] ^= 1; // same length, wrong bytes
  const { hub: server } = await serverHub(new Map([[h, evil]]));
  // the server's own store verification would refuse, so lie about the hash it holds
  server.store.get = async () => evil;
  server.caps.enabled = true;
  // bypass the server-side self check by serving from a raw lying peer instead
  const client = clientHub();
  const [a, b] = pair();
  client.addPeer("evil", b);
  a.onmessage = ({ data: d }) => {
    const m = JSON.parse(d);
    if (m.t !== "want") return;
    a.send(JSON.stringify({ t: "meta", id: m.id, size: evil.length }));
    const frames = [];
    for (let o = 0, i = 0; o < evil.length; o += 16384, i++) frames.push(encodeChunk(m.id, i, evil.subarray(o, o + 16384)));
    frames.forEach((f) => a.send(f));
    a.send(JSON.stringify({ t: "end", id: m.id, n: frames.length }));
  };
  a.send(JSON.stringify({ t: "have", builds: [{ build: "20261223120000", manifestHash: "b".repeat(64) }] }));
  await settle();
  const link = client.peers.get("evil");
  assert.deepEqual(await client.getChunk(h, { build: "20261223120000" }), null);
  assert.equal(link.bad, true);
  assert.equal(client.stats.rejected, 1);
  assert.equal(b.closed, true);
  assert.equal(client.peers.has("evil"), false);
});

test("after a bad peer, the next peer serves the chunk", async () => {
  const { data, h } = await oneChunk();
  const evil = data.slice(); evil[0] ^= 255;
  const client = clientHub();
  const [a, b] = pair();
  client.addPeer("evil", b);
  a.onmessage = ({ data: d }) => {
    const m = JSON.parse(d);
    if (m.t !== "want") return;
    a.send(JSON.stringify({ t: "meta", id: m.id, size: evil.length }));
    for (let o = 0, i = 0; o < evil.length; o += 16384, i++) a.send(encodeChunk(m.id, i, evil.subarray(o, o + 16384)));
    a.send(JSON.stringify({ t: "end", id: m.id, n: Math.ceil(evil.length / 16384) }));
  };
  a.send(JSON.stringify({ t: "have", builds: [{ build: "20261223120000", manifestHash: "b".repeat(64) }] }));
  const { hub: good } = await serverHub(new Map([[h, data]]));
  const [c, d] = pair();
  good.addPeer("client", c);
  client.addPeer("good", d);
  await settle();
  assert.deepEqual(await client.getChunk(h, { build: "20261223120000" }), data);
  assert.equal(client.peers.get("evil"), undefined);
});

async function liar(onWant) {
  const client = clientHub();
  const [a, b] = pair();
  client.addPeer("liar", b);
  a.onmessage = ({ data: d }) => { const m = JSON.parse(d); if (m.t === "want") onWant(a, m); };
  a.send(JSON.stringify({ t: "have", builds: [{ build: "20261223120000", manifestHash: "b".repeat(64) }] }));
  await settle();
  return { client, a, b };
}

test("oversize meta closes the link and marks the peer bad", async () => {
  const { client, b } = await liar((a, m) => a.send(JSON.stringify({ t: "meta", id: m.id, size: CS + 1 })));
  const link = client.peers.get("liar");
  assert.equal(await client.getChunk("c".repeat(64), { build: "20261223120000" }), null);
  assert.equal(link.bad, true);
  assert.equal(b.closed, true);
  assert.equal(client.stats.violations, 1);
});

test("a manifest meta over 1 MiB, a negative size and a wrong size are violations", async () => {
  for (const [size, want] of [[1024 * 1024 + 1, null], [-5, null]]) {
    const { client, b } = await liar((a, m) => a.send(JSON.stringify({ t: "meta", id: m.id, size })));
    assert.equal(await client.getManifest("d".repeat(64), { build: "20261223120000" }), null);
    assert.equal(b.closed, true, `size ${size}`);
  }
  const { client, b } = await liar((a, m) => a.send(JSON.stringify({ t: "meta", id: m.id, size: 10 })));
  assert.equal(await client.getChunk("c".repeat(64), { build: "20261223120000", size: 20 }), null); // manifest says 20
  assert.equal(b.closed, true);
});

test("more bytes than meta.size is a violation; unsolicited binary is dropped", async () => {
  const { client, b } = await liar((a, m) => {
    a.send(JSON.stringify({ t: "meta", id: m.id, size: 10 }));
    a.send(encodeChunk(m.id, 0, bytesOf(100)));
  });
  b.onmessage({ data: encodeChunk(999, 0, bytesOf(50)) }); // no such request
  assert.equal(client.peers.get("liar").bad, false);
  assert.equal(await client.getChunk("c".repeat(64), { build: "20261223120000" }), null);
  assert.equal(b.closed, true);
});

test("a stalled peer is skipped without being marked bad", async () => {
  const { client, b } = await liar(() => {});
  assert.equal(await client.getChunk("c".repeat(64), { build: "20261223120000" }), null);
  assert.equal(client.peers.get("liar").bad, false);
  assert.equal(b.closed, false);
});

test("a repeated want id is a violation", async () => {
  const { data, h } = await oneChunk();
  const { hub: server } = await serverHub(new Map([[h, data]]));
  const client = clientHub();
  const { a, b } = await connect(server, client);
  b.send(JSON.stringify({ t: "want", id: 7, k: "c", h }));
  b.send(JSON.stringify({ t: "want", id: 7, k: "c", h }));
  await settle(20);
  assert.equal(a.closed, true);
  assert.equal(server.stats.violations, 1);
});

test("opt-in: off by default means no `have`, `none` for every want; configure turns it on", async () => {
  const { data, h } = await oneChunk();
  const { hub: server, build } = await serverHub(new Map([[h, data]]), { caps: { enabled: false } });
  const client = clientHub();
  await connect(server, client);
  assert.equal(client.peers.get("server").builds.size, 0);
  assert.equal(await client.getChunk(h), null);
  server.configure({ enabled: true });
  await settle();
  assert.deepEqual([...client.peers.get("server").builds.keys()], [build.build]);
  assert.deepEqual(await client.getChunk(h, { build: build.build }), data);
  server.configure({ enabled: false });
  await settle();
  assert.equal(client.peers.get("server").builds.size, 0);
});

test("daily budget: when exhausted, `busy` and the advertisement stops; a new UTC day resets", async () => {
  const { data, h } = await oneChunk();
  let t = Date.parse("2026-12-23T10:00:00Z");
  const { hub: server } = await serverHub(new Map([[h, data]]), { caps: { dailyBytes: data.length + 10, perPeerDailyBytes: 1e9 }, env: { isMobile: () => false, now: () => t } });
  const client = clientHub();
  await connect(server, client);
  assert.deepEqual(await client.getChunk(h), data);
  assert.equal(server.budget.total, data.length);
  assert.equal(await client.getChunk(h), null); // second one does not fit
  assert.equal(await server.mayServe(), true); // 10 bytes left
  server.charge("x", 10);
  assert.equal(await server.mayServe(), false);
  await server.advertiseAll();
  await settle();
  assert.equal(client.peers.get("server").builds.size, 0);
  t = Date.parse("2026-12-24T00:00:01Z");
  assert.equal(await server.mayServe(), true);
  assert.equal(server.budgetLeft("client"), data.length + 10);
});

test("per-peer daily budget is separate from the daily total", async () => {
  const { data, h } = await oneChunk();
  const { hub: server } = await serverHub(new Map([[h, data]]), { caps: { perPeerDailyBytes: data.length, dailyBytes: 1e9 } });
  const c1 = clientHub(), c2 = clientHub();
  await connect(server, c1);
  const [a, b] = pair();
  server.addPeer("second", a);
  c2.addPeer("server", b);
  await settle();
  assert.deepEqual(await c1.getChunk(h), data);
  assert.equal(await c1.getChunk(h), null); // "client" used its 150 MB share
  assert.deepEqual(await c2.getChunk(h), data); // "second" has its own
});

test("at most 2 uploads at once across all peers; 1 per peer; the counter is shared", async () => {
  const { data, h } = await oneChunk();
  const slots = { n: 0 };
  const { hub: server } = await serverHub(new Map([[h, data]]), { slots });
  // slow channels: uploads stay in flight while bufferedAmount is high
  const clients = [];
  const raw = [];
  for (let i = 0; i < 4; i++) {
    const c = clientHub();
    const [a, b] = pair();
    a.bufferedAmount = 5 * 1024 * 1024; // stuck: waitDrain never resolves
    server.addPeer("p" + i, a);
    c.addPeer("server", b);
    clients.push(c); raw.push(b);
  }
  await settle();
  const replies = [];
  raw.forEach((b, i) => { const o = b.onmessage; b.onmessage = (ev) => { if (typeof ev.data === "string") replies.push([i, JSON.parse(ev.data)]); o(ev); }; });
  raw.slice(0, 3).forEach((b, i) => b.send(JSON.stringify({ t: "want", id: 1, k: "c", h })));
  await settle(30);
  assert.equal(slots.n, 2);
  assert.deepEqual(replies.filter(([, r]) => r.t === "busy").map(([i]) => i), [2]);
  raw[0].send(JSON.stringify({ t: "want", id: 2, k: "c", h })); // same peer again: 1 per peer
  await settle(20);
  assert.equal(replies.filter(([i, r]) => i === 0 && r.t === "busy").length, 1);
  assert.equal(slots.n, 2);
  // a second hub (model channel) sharing the same counter is refused too
  const other = await serverHub(new Map([[h, data]]), { slots });
  const [a, b] = pair();
  other.hub.addPeer("q", a);
  const got = [];
  b.onmessage = ({ data: d }) => { if (typeof d === "string") got.push(JSON.parse(d)); };
  b.send(JSON.stringify({ t: "want", id: 1, k: "c", h }));
  await settle(20);
  assert.ok(got.some((r) => r.t === "busy"));
});

test("request rate limit: busy after 8 wants in a second, abuse in several seconds closes the link", async () => {
  const { data, h } = await oneChunk();
  let now = 1_000_000;
  const { hub: server } = await serverHub(new Map([[h, data]]), { caps: { maxViolations: 3 }, env: { isMobile: () => false, now: () => now } });
  const client = clientHub();
  const { a, b } = await connect(server, client);
  const replies = [];
  const o = b.onmessage;
  b.onmessage = (ev) => { if (typeof ev.data === "string") replies.push(JSON.parse(ev.data)); o(ev); };
  for (let i = 1; i <= 8; i++) b.send(JSON.stringify({ t: "want", id: i, k: "c", h: "a".repeat(64) }));
  await settle();
  assert.equal(replies.filter((r) => r.t === "none").length, 8);
  for (let i = 9; i <= 16; i++) b.send(JSON.stringify({ t: "want", id: i, k: "c", h: "a".repeat(64) }));
  await settle();
  assert.equal(replies.filter((r) => r.t === "busy" && r.retryMs === 1000).length, 8);
  assert.equal(a.closed, false);
  for (let second = 1; second <= 3; second++) {
    assert.equal(a.closed, false);
    now += 1000;
    for (let i = 1; i <= 17; i++) b.send(JSON.stringify({ t: "want", id: second * 100 + i, k: "c", h: "a".repeat(64) }));
    await settle();
  }
  assert.equal(a.closed, true); // third second of abuse
});

test("mobile: serve only on wifi/ethernet while visible; unknown connection means no", async () => {
  const { data, h } = await oneChunk();
  const env = { isMobile: () => true, connectionType: () => "wifi", visible: () => true };
  const { hub: server } = await serverHub(new Map([[h, data]]), { env });
  Object.assign(env, { isMobile: () => true }); // `serverHub` copies the env object: drive the hub's own
  const e = server.env;
  assert.equal(await server.mayServe(), true);
  e.connectionType = () => "cellular"; assert.equal(await server.mayServe(), false);
  e.connectionType = () => undefined; assert.equal(await server.mayServe(), false);
  e.connectionType = () => "ethernet"; assert.equal(await server.mayServe(), true);
  e.visible = () => false; assert.equal(await server.mayServe(), false);
  e.isMobile = () => false; assert.equal(await server.mayServe(), true); // desktop ignores both
});

test("storage low stops serving", async () => {
  const { data, h } = await oneChunk();
  let low = false;
  const { hub: server } = await serverHub(new Map([[h, data]]), { storageLow: () => low });
  const client = clientHub();
  await connect(server, client);
  low = true;
  assert.equal(await client.getChunk(h), null);
  low = false;
  assert.deepEqual(await client.getChunk(h), data);
});

test("a corrupt store entry is never served", async () => {
  const { data, h } = await oneChunk();
  const bad = data.slice(); bad[3] ^= 9;
  const { hub: server } = await serverHub(new Map([[h, bad]]));
  const client = clientHub();
  await connect(server, client);
  assert.equal(await client.getChunk(h), null);
  assert.equal(client.peers.get("server").bad, false); // it said `none`, it did not lie
});

test("announcements: relayed as given, oversize dropped", async () => {
  const seen = [];
  const server = clientHub({ onAnnounce: (m, p) => seen.push([m, p]) });
  const client = clientHub();
  await connect(server, client);
  const msg = { schema: "pocagi.latest/v1", build: "20261223120000", manifestHash: "a".repeat(64), keyId: "x", ts: 1, sig: "0".repeat(128) };
  assert.equal(client.announce(msg), 1);
  assert.equal(client.announce({ ...msg, pad: "x".repeat(2000) }), 0);
  await settle();
  assert.deepEqual(seen, [[msg, "client"]]);
});

test("transport-neutral: a plain adapter (no RTCDataChannel) works end to end", async () => {
  const { data, h } = await oneChunk();
  const { hub: server } = await serverHub(new Map([[h, data]]));
  const client = clientHub();
  const mk = () => {
    const t = { peer: null, fns: {}, open: true,
      send(d) { const p = this.peer; queueMicrotask(() => p.fns.msg?.(d)); },
      close() { this.open = false; this.fns.close?.(); },
      isOpen() { return this.open; }, drain: async () => {},
      onMessage(f) { this.fns.msg = f; }, onOpen(f) { this.fns.open = f; }, onClose(f) { this.fns.close = f; } };
    return t;
  };
  const a = mk(), b = mk();
  a.peer = b; b.peer = a;
  server.addPeer("client", a);
  client.addPeer("server", b);
  await settle();
  assert.deepEqual(await client.getChunk(h), data);
});
