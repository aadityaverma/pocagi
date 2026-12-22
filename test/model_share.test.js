import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CHUNK, chunkBytes, encodeChunk, decodeChunk, Reassembler, sha256Hex, verifyShard,
  parseLfsOids, ModelShare, prefetchViaPeers,
} from "../src/model_share.js";

const URL1 = "https://huggingface.co/mlc-ai/m/resolve/main/params_shard_0.bin";
const bytesOf = (n, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + seed) & 255);

// Two ends of a fake data channel; delivery is async like the real thing.
function pair() {
  const mk = () => ({ readyState: "open", bufferedAmount: 0, binaryType: "", closed: false,
    onmessage: null, onopen: null, onclose: null, peer: null,
    send(d) { const p = this.peer; queueMicrotask(() => p.onmessage?.({ data: d })); },
    close() { this.closed = true; } });
  const a = mk(), b = mk();
  a.peer = b; b.peer = a;
  return [a, b];
}
const holder = (map) => new ModelShare({
  listCachedShards: async () => [...map.keys()],
  readCached: async (u) => map.get(u) ?? null,
  stallMs: 50,
  haveWaitMs: 0,
});
const settle = () => new Promise((r) => setTimeout(r, 5));

async function connect(serverMap, clientMap = new Map()) {
  const server = holder(serverMap), client = holder(clientMap);
  const [a, b] = pair();
  server.addPeer("client", a);
  client.addPeer("server", b);
  await settle();
  return { server, client, a, b };
}

test("chunking and reassembly round-trip, including out of order", () => {
  const data = bytesOf(CHUNK * 3 + 100);
  const chunks = chunkBytes(data);
  assert.equal(chunks.length, 4);
  assert.ok(chunks.every((c) => c.length <= CHUNK));
  const r = new Reassembler(data.length);
  [3, 1, 0, 2].forEach((i) => {
    const d = decodeChunk(encodeChunk(9, i, chunks[i]));
    assert.equal(d.id, 9);
    r.add(d.seq, d.payload);
  });
  assert.deepEqual(r.finish(4), data);
});

test("truncated or short reassembly is rejected", () => {
  const data = bytesOf(CHUNK * 2);
  const ch = chunkBytes(data);
  const r = new Reassembler(data.length);
  r.add(0, ch[0]);
  assert.equal(r.finish(2), null);
  const r2 = new Reassembler(data.length);
  r2.add(0, ch[0]); r2.add(1, ch[1]);
  assert.equal(r2.finish(3), null); // sender claimed 3 chunks
});

test("hash verification: good, bad, truncated", async () => {
  const data = bytesOf(1000);
  const exp = { sha256: await sha256Hex(data), size: 1000 };
  assert.equal(await verifyShard(data, exp), true);
  const bad = data.slice(); bad[5] ^= 1;
  assert.equal(await verifyShard(bad, exp), false);
  assert.equal(await verifyShard(data.subarray(0, 999), exp), false);
  assert.equal(await verifyShard(data, { size: 1000 }), false); // no trusted hash
});

test("parseLfsOids keeps only LFS files", () => {
  const m = parseLfsOids([{ path: "a.bin", lfs: { oid: "ab", size: 3 } }, { path: "x.json", size: 1 }]);
  assert.deepEqual([...m], [["a.bin", { sha256: "ab", size: 3 }]]);
});

test("a shard transfers peer to peer and verifies", async () => {
  const data = bytesOf(CHUNK * 5 + 7);
  const { client } = await connect(new Map([[URL1, data]]));
  const got = await client.getShard(URL1, { sha256: await sha256Hex(data), size: data.length });
  assert.deepEqual(got, data);
  assert.equal(client.stats.fromPeers, 1);
});

test("a peer sending bad bytes is discarded and marked bad", async () => {
  const good = bytesOf(2000);
  const evil = bytesOf(2000, 99);
  const { client } = await connect(new Map([[URL1, evil]]));
  const exp = { sha256: await sha256Hex(good), size: 2000 };
  assert.equal(await client.getShard(URL1, exp), null);
  assert.equal(client.stats.rejected, 1);
  assert.equal(client.peers.get("server").bad, true);
  // Marked bad: not even asked again.
  assert.equal(await client.getShard(URL1, exp), null);
  assert.equal(client.stats.rejected, 1);
});

test("without an expected hash nothing is accepted from peers", async () => {
  const data = bytesOf(100);
  const { client } = await connect(new Map([[URL1, data]]));
  assert.equal(await client.getShard(URL1, undefined), null);
});

test("a stalled peer times out and yields null (fallback to HF)", async () => {
  const data = bytesOf(100);
  const { client, a } = await connect(new Map([[URL1, data]]));
  a.send = () => {}; // server side goes silent
  const exp = { sha256: await sha256Hex(data), size: 100 };
  const t0 = Date.now();
  assert.equal(await client.getShard(URL1, exp), null);
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(client.stats.fallbacks, 1);
});

test("falls through to the next peer after a refusal", async () => {
  const data = bytesOf(300);
  const exp = { sha256: await sha256Hex(data), size: 300 };
  const client = holder(new Map());
  const p1 = holder(new Map([[URL1, data]]));
  const p2 = holder(new Map([[URL1, data]]));
  for (const [name, srv] of [["p1", p1], ["p2", p2]]) {
    const [a, b] = pair();
    srv.addPeer("client", a);
    client.addPeer(name, b);
  }
  await settle();
  p1.readCached = async () => null; // advertised, but evicted since
  assert.deepEqual(await client.getShard(URL1, exp), data);
});

test("uploads are rate limited to two at once", async () => {
  const data = bytesOf(CHUNK * 4);
  let release;
  const gate = new Promise((r) => (release = r));
  const server = new ModelShare({
    listCachedShards: async () => [URL1],
    readCached: async () => { await gate; return data; },
  });
  const [a, b] = pair();
  const replies = [];
  server.addPeer("c", a);
  b.onmessage = (ev) => { if (typeof ev.data === "string") replies.push(JSON.parse(ev.data)); };
  for (let id = 1; id <= 3; id++) b.send(JSON.stringify({ t: "want", id, url: URL1 }));
  await settle();
  assert.deepEqual(replies.filter((m) => m.t === "busy").map((m) => m.id), [3]);
  release();
  await settle(); await settle();
  assert.equal(server.uploading, 0);
});

test("serving refuses non-shard URLs", async () => {
  const server = holder(new Map([["https://x/secret.json", bytesOf(5)]]));
  const [a, b] = pair();
  server.addPeer("c", a);
  const replies = [];
  b.onmessage = (ev) => typeof ev.data === "string" && replies.push(JSON.parse(ev.data));
  b.send(JSON.stringify({ t: "want", id: 1, url: "https://x/secret.json" }));
  await settle();
  assert.equal(replies.at(-1).t, "none");
});

test("prefetchViaPeers: only missing LFS shards go to peers; failures are left for HF", async () => {
  const s0 = bytesOf(50), s1 = bytesOf(60, 3);
  const modelUrl = "https://huggingface.co/mlc-ai/m";
  const tc = { records: [{ dataPath: "params_shard_0.bin" }, { dataPath: "params_shard_1.bin" }, { dataPath: "params_shard_2.bin" }] };
  const tree = [
    { path: "params_shard_0.bin", lfs: { oid: await sha256Hex(s0), size: 50 } },
    { path: "params_shard_1.bin", lfs: { oid: await sha256Hex(s1), size: 60 } },
    { path: "params_shard_2.bin", lfs: { oid: "dead", size: 1 } },
  ];
  const fetchImpl = async (u) => ({ json: async () => (u.endsWith("tensor-cache.json") ? tc : tree) });
  const store = new Map([["https://huggingface.co/mlc-ai/m/resolve/main/params_shard_2.bin", 1]]); // already cached
  const cache = { match: async (u) => store.get(u), put: async (u, r) => store.set(u, r) };
  const asked = [];
  const getFromPeers = async (u) => { asked.push(u); return u.endsWith("_0.bin") ? s0 : null; };
  const r = await prefetchViaPeers({ modelUrl, fetchImpl, cache, getFromPeers });
  assert.deepEqual(r, { fromPeers: 1, skipped: 1 });
  assert.equal(asked.length, 2); // shard_2 was cached already
  assert.ok(store.has("https://huggingface.co/mlc-ai/m/resolve/main/params_shard_0.bin"));
  assert.ok(!store.has("https://huggingface.co/mlc-ai/m/resolve/main/params_shard_1.bin"));
});

test("prefetchViaPeers is a no-op when the HF API is unreachable", async () => {
  const r = await prefetchViaPeers({ modelUrl: "https://huggingface.co/a/b", fetchImpl: async () => { throw new Error("offline"); },
    cache: {}, getFromPeers: async () => assert.fail("must not be asked") });
  assert.deepEqual(r, { fromPeers: 0, skipped: 0 });
});

test("removePeer is identity-checked: a late close of a replaced channel keeps the re-added peer", async () => {
  const hub = holder(new Map());
  const [a1] = pair();
  const [a2] = pair();
  hub.addPeer("P", a1);
  const first = hub.peers.get("P");
  hub.addPeer("P", a2); // mesh re-adds the same peer id
  const second = hub.peers.get("P");
  assert.notEqual(first, second);
  assert.ok(a1.closed, "old channel closed");
  a1.onclose(); // the old channel's close event fires late
  assert.equal(hub.peers.get("P"), second, "new link survives the late close");
  a2.onclose();
  assert.equal(hub.peers.has("P"), false, "closing the current link removes it");
  assert.equal(hub.removePeer("P"), false);
});

test("getShard waits for a late holdings message and asks the peer to re-send (sync)", async () => {
  const shard = bytesOf(40000);
  const server = new ModelShare({ listCachedShards: async () => [], readCached: async (u) => (u === URL1 ? shard : null), stallMs: 500, haveWaitMs: 0 });
  const client = new ModelShare({ listCachedShards: async () => [], readCached: async () => null, stallMs: 500, haveWaitMs: 2000 });
  const [a, b] = pair();
  server.addPeer("c", a);
  client.addPeer("s", b);
  await settle();
  assert.equal(client.peers.get("s").have.size, 0, "empty holdings advertised first");
  // the server obtains the shard later; only a sync request will make it advertise
  server.listCachedShards = async () => [URL1];
  const got = await client.getShard(URL1, { sha256: await sha256Hex(shard), size: shard.length });
  assert.deepEqual(got, shard);
  // nothing to wait for twice: peers that truly lack a shard do not stall every call
  const t0 = Date.now();
  assert.equal(await client.getShard(URL1.replace("0", "9"), { sha256: "a".repeat(64), size: 1 }), null);
  assert.ok(Date.now() - t0 < 2500);
});

test("download tolerates a reordering channel (end before the last chunks, chunks before meta)", async () => {
  const shard = bytesOf(5 * CHUNK + 100);
  const client = holder(new Map());
  const [a, b] = pair();
  client.addPeer("s", a);
  const link = client.peers.get("s");
  const p = link.download(URL1, { stallMs: 500 });
  const id = [...link.pending.keys()][0];
  const chunks = chunkBytes(shard);
  const deliver = (d) => a.onmessage({ data: d });
  deliver(encodeChunk(id, 2, chunks[2])); // chunk before meta
  deliver(JSON.stringify({ t: "meta", id, size: shard.length }));
  for (const i of [0, 1, 3]) deliver(encodeChunk(id, i, chunks[i]));
  deliver(JSON.stringify({ t: "end", id, n: chunks.length })); // end before the last chunks
  deliver(encodeChunk(id, 5, chunks[5]));
  deliver(encodeChunk(id, 4, chunks[4]));
  assert.deepEqual(await p, shard);
});

test("getShard retries a busy peer and never has more than MAX_UPLOADS downloads in flight per link", async () => {
  const map = new Map([[URL1, bytesOf(40000)]]);
  const { client } = await connect(map);
  client.busyRetryMs = 5;
  const link = client.peers.get("server") ?? [...client.peers.values()][0];
  let max = 0;
  const orig = link.download1.bind(link);
  link.download1 = (...a) => { max = Math.max(max, link.downloading); return orig(...a); };
  const exp = { sha256: await sha256Hex(map.get(URL1)), size: 40000 };
  const rs = await Promise.all([1, 2, 3, 4].map(() => client.getShard(URL1, exp)));
  assert.ok(rs.every(Boolean));
  assert.ok(max <= 2, `max in flight ${max}`);
});
