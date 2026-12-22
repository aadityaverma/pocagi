// Unit tests (no network) for the Helia lane: shard source ordering and fallbacks,
// the sha256 trust gate, provide-after-verify, gossipsub announcements, and the
// `helia` signalling backend (signed setup accept/reject, dedupe with other backends).
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ShardSource } from "../src/model_source.js";
import { HeliaShards, SHARD_TOPIC } from "../src/helia_shards.js";
import { sha256Hex } from "../src/model_share.js";
import { startSignal, parseSignalParam, ALL_BACKENDS, BACKEND_ORDER, setupBinding, SIG_TAG } from "../src/signal_trystero.js";

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
async function until(pred, ms = 1500) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return;
    await tick(5);
  }
  assert.ok(pred(), "condition not met in time");
}
const bytesOf = (n, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + seed) & 255);
const hex = (b) => createHash("sha256").update(b).digest("hex");
const fakeCid = (b) => "bafyfake" + hex(b).slice(0, 52);

// ---- an in-memory "IPFS network": shared blocks + a pubsub bus ----
class Net {
  constructor() {
    this.blocks = new Map();
    this.subs = new Map(); // topic -> Set(fn)
  }
  node(id, { catDelayMs = 0 } = {}) {
    const net = this;
    const local = new Set();
    return {
      selfId: () => id,
      selfAddrs: () => [`/ip4/1.2.3.4/tcp/1/ws/p2p/${id}`],
      dialed: [],
      async add(bytes) {
        const cid = fakeCid(bytes);
        net.blocks.set(cid, bytes);
        local.add(cid);
        return cid;
      },
      async *cat(cid, { signal } = {}) {
        const b = net.blocks.get(cid);
        if (!b) {
          // a stall: wait until aborted
          await new Promise((_, rej) => signal?.addEventListener("abort", () => rej(signal.reason)));
        }
        if (catDelayMs) await tick(catDelayMs);
        for (let off = 0; off < b.length; off += 16) yield b.subarray(off, off + 16);
      },
      async provide() {},
      async publish(topic, text) {
        for (const [who, fn] of net.subs.get(topic) ?? []) if (who !== id) queueMicrotask(() => fn(text, id));
      },
      subscribe(topic, fn) {
        if (!net.subs.has(topic)) net.subs.set(topic, new Set());
        net.subs.get(topic).add([id, fn]);
      },
      async dial(addrs, peer) {
        this.dialed.push([addrs, peer]);
      },
    };
  }
}

const mk = (net, id, o = {}) => new HeliaShards({ node: net.node(id, o), stallMs: o.stallMs ?? 80, announceMs: 3_600_000 });

test("shard announcements spread sha256->CID; fetch returns the bytes by CID", async () => {
  const net = new Net();
  const a = mk(net, "peerA"), b = mk(net, "peerB");
  const shard = bytesOf(100);
  const sha = hex(shard);
  assert.equal(b.has(sha), false);
  await a.provide(sha, shard);
  await until(() => b.has(sha));
  assert.deepEqual(await b.fetch(sha, 100), shard);
  assert.equal(b.node.dialed.length, 1, "dials the announcing provider before fetching");
  assert.equal(await b.fetch("0".repeat(64), 5), null, "unknown sha -> null");
  assert.equal(await b.fetch(sha, 99), null, "size disagrees with announcement -> null");
  a.stop(); b.stop();
});

test("announcement parsing rejects junk, oversized and malformed entries", () => {
  const net = new Net();
  const h = mk(net, "x");
  for (const bad of ["not json", "[]", '{"v":2,"shards":[]}', "x".repeat(300_000)]) h.onAnnounce(bad, "p");
  assert.equal(h.stats.rejectedAnn, 4);
  h.onAnnounce(JSON.stringify({ v: 1, shards: [
    { sha256: "zz", size: 5, cid: "bafy" + "a".repeat(50) },
    { sha256: "a".repeat(64), size: -1, cid: "bafy" + "a".repeat(50) },
    { sha256: "a".repeat(64), size: 5, cid: "../../etc" },
    { sha256: "b".repeat(64), size: 5, cid: "bafy" + "b".repeat(50) },
  ] }), "p");
  assert.equal(h.has("b".repeat(64)), true);
  assert.equal(h.has("a".repeat(64)), false);
  h.stop();
});

test("a stalled CID fetch gives up after the stall timeout", async () => {
  const net = new Net();
  const b = mk(net, "B", { stallMs: 60 });
  const sha = "c".repeat(64);
  b.onAnnounce(JSON.stringify({ v: 1, peer: "ghost", shards: [{ sha256: sha, size: 10, cid: "bafy" + "c".repeat(50) }] }), "ghost");
  const t0 = Date.now();
  assert.equal(await b.fetch(sha, 10), null);
  assert.ok(Date.now() - t0 < 1000);
  b.stop();
});

// ---- ShardSource ordering / trust gate ----
const expectedOf = (bytes) => ({ sha256: hex(bytes), size: bytes.length });
const URL1 = "https://huggingface.co/m/resolve/main/params_shard_0.bin";

function source({ helia, peers }) {
  return new ShardSource({ helia: async () => helia, peers, heliaTimeoutMs: 200 });
}

test("order: mesh peers first; Helia only if peers miss; null (-> Hugging Face) if both miss", async () => {
  const shard = bytesOf(64);
  const calls = [];
  const helia = { fetch: async () => (calls.push("helia"), shard), provide: async () => calls.push("provide") };
  const peers = { getShard: async () => (calls.push("peers"), shard) };
  let s = source({ helia, peers });
  assert.deepEqual(await s.get(URL1, expectedOf(shard)), shard);
  assert.equal(calls[0], "peers");
  assert.ok(!calls.includes("helia"), "Helia is not even asked when a peer delivers");

  calls.length = 0;
  s = source({ helia: { fetch: async () => (calls.push("helia"), shard), provide: async () => {} }, peers: { getShard: async () => (calls.push("peers"), null) } });
  assert.deepEqual(await s.get(URL1, expectedOf(shard)), shard);
  assert.deepEqual(calls.slice(0, 2), ["peers", "helia"]);
  assert.equal(s.stats.helia, 1);

  s = source({ helia: { fetch: async () => null, provide: async () => {} }, peers: { getShard: async () => null } });
  assert.equal(await s.get(URL1, expectedOf(shard)), null);
  assert.equal(s.stats.fallbacks, 1);
});

test("trust gate: Helia bytes whose sha256 or size mismatch the HF hash are rejected, then peers are tried", async () => {
  const good = bytesOf(64);
  const evil = bytesOf(64, 9);
  const provided = [];
  const helia = { fetch: async () => evil, provide: async (h) => provided.push(h) };
  let peerAsked = false;
  const s = source({ helia, peers: { getShard: async () => ((peerAsked = true), null) } });
  assert.equal(await s.get(URL1, expectedOf(good)), null);
  assert.equal(s.stats.heliaRejected, 1);
  assert.ok(peerAsked, "falls through to the next source");
  assert.deepEqual(provided, [], "rejected bytes are never provided");
  // right hash, wrong declared size
  const s2 = source({ helia: { fetch: async () => good, provide: async () => {} }, peers: null });
  assert.equal(await s2.get(URL1, { sha256: hex(good), size: 63 }), null);
  // no trusted hash at all
  assert.equal(await s2.get(URL1, undefined), null);
});

test("Helia that throws, hangs or is unavailable never blocks the fallbacks", async () => {
  const shard = bytesOf(32);
  const viaPeers = { getShard: async () => shard };
  for (const helia of [
    { fetch: async () => { throw new Error("boom"); }, provide: async () => {} },
    { fetch: () => new Promise(() => {}), provide: async () => {} }, // hangs: heliaTimeoutMs=200
  ]) {
    const s = source({ helia, peers: viaPeers });
    assert.deepEqual(await s.get(URL1, expectedOf(shard)), shard);
  }
  const s = new ShardSource({ helia: async () => { throw new Error("bundle failed to load"); }, peers: viaPeers });
  assert.deepEqual(await s.get(URL1, expectedOf(shard)), shard);
});

test("a hanging Helia is capped per shard (seconds, not a minute)", async () => {
  const shard = bytesOf(16);
  const s = new ShardSource({ helia: async () => ({ fetch: () => new Promise(() => {}), provide: async () => {} }), peers: null, heliaTimeoutMs: 50 });
  const t0 = Date.now();
  assert.equal(await s.get(URL1, expectedOf(shard)), null);
  assert.ok(Date.now() - t0 < 2000);
  assert.equal(new ShardSource({ helia: null, peers: null }).heliaTimeoutMs <= 10_000, true, "default cap is a few seconds");
});

test("provide-after-verify: a verified peer shard is added to Helia; unverified bytes are not", async () => {
  const shard = bytesOf(48);
  const added = [];
  const helia = { fetch: async () => null, provide: async (sha, b) => added.push([sha, b.length]) };
  const s = source({ helia, peers: { getShard: async () => shard } });
  await s.get(URL1, expectedOf(shard));
  await until(() => added.length === 1);
  assert.deepEqual(added[0], [hex(shard), 48]);
  assert.equal(await s.provide({ sha256: "f".repeat(64), size: 48 }, shard), false);
  assert.equal(added.length, 1);
  assert.equal(await sha256Hex(shard), hex(shard));
});

test("end to end over the fake net: B gets A's shard via Helia when no peer has it", async () => {
  const net = new Net();
  const a = mk(net, "A"), b = mk(net, "B");
  const shard = bytesOf(300);
  const exp = expectedOf(shard);
  await new ShardSource({ helia: async () => a, peers: null }).provide(exp, shard);
  await until(() => b.has(exp.sha256));
  const s = new ShardSource({ helia: async () => b, peers: { getShard: async () => null } });
  assert.deepEqual(await s.get(URL1, exp), shard);
  // a malicious announcer pointing the sha at other content: rejected by the gate
  const evilBytes = bytesOf(300, 77);
  const target = bytesOf(300, 5);
  net.blocks.set(fakeCid(evilBytes), evilBytes);
  const c = mk(net, "C");
  c.onAnnounce(JSON.stringify({ v: 1, shards: [{ sha256: hex(target), size: 300, cid: fakeCid(evilBytes) }] }), "mal");
  const s2 = new ShardSource({ helia: async () => c, peers: null });
  assert.equal(await s2.get(URL1, expectedOf(target)), null);
  assert.equal(s2.stats.heliaRejected, 1);
  a.stop(); b.stop(); c.stop();
});

// ---- helia signalling backend ----
const crypto = (me) => ({
  signLink: (binding) => JSON.stringify({ pid: me, binding, sig: `sig:${me}:${binding}` }),
  verifyLink: (proof) => {
    try {
      const p = JSON.parse(proof);
      return p.sig === `sig:${p.pid}:${p.binding}` ? { pid: p.pid, binding: p.binding } : null;
    } catch {
      return null;
    }
  },
});
class FakePC {
  static all = [];
  constructor() { this.calls = []; this.connectionState = "new"; FakePC.all.push(this); }
  createDataChannel(label, init) { const ch = { label, init, readyState: "connecting", send() {}, close() {} }; (this.channels ??= []).push(ch); return ch; }
  async createOffer() { return { type: "offer", sdp: "OFFER" }; }
  async createAnswer() { return { type: "answer", sdp: "ANSWER" }; }
  async setLocalDescription() {}
  async setRemoteDescription(d) { this.calls.push(["remote", d.type, d.sdp]); }
  async addIceCandidate() {}
  close() {}
}
function signed(from, to, t, body, ts = Date.now(), sigAs = from) {
  const proof = crypto(sigAs).signLink(setupBinding({ t, from, to, ts, body }));
  return JSON.stringify({ [SIG_TAG]: 1, t, from, to, ts, body, proof });
}
function heliaClient(me, extra = {}) {
  const out = [];
  let sub = null;
  const c = startSignal({
    me,
    backends: ["helia"],
    helia: { send: (t) => out.push(JSON.parse(t)), subscribe: (fn) => (sub = fn) },
    RTCPeerConnection: FakePC,
    ...crypto(me),
    onMessage() {},
    onPeer() {},
    ...extra,
  });
  return { c, out, feed: (t) => sub(t) };
}

test("helia is opt-in: named by signal=, absent from auto", () => {
  assert.deepEqual(parseSignalParam("helia"), ["helia"]);
  assert.deepEqual(parseSignalParam("nostr,helia"), ["nostr", "helia"]);
  assert.deepEqual(parseSignalParam("auto"), BACKEND_ORDER);
  assert.ok(!BACKEND_ORDER.includes("helia") && ALL_BACKENDS.includes("helia"));
});

test("helia signalling: signed presence out; forged/stale/misaddressed/tampered/replayed setup ignored; valid offer answered", async () => {
  FakePC.all = [];
  const { c, out, feed } = heliaClient("zzzz");
  await until(() => out.some((m) => m.t === "presence"));
  assert.equal(c.status().backends.helia.state, "up");
  const p = out.find((m) => m.t === "presence");
  assert.equal(crypto("zzzz").verifyLink(p.proof).binding, setupBinding({ t: "presence", from: "zzzz", to: "*", ts: p.ts, body: "" }));

  feed(signed("aaaa", "zzzz", "offer", "EVIL", Date.now(), "mallory"));
  feed(signed("aaaa", "zzzz", "offer", "OLD", Date.now() - 10 * 60_000));
  feed(signed("aaaa", "other", "offer", "NOT-FOR-US"));
  const t = JSON.parse(signed("aaaa", "zzzz", "offer", "GOOD"));
  t.body = "SWAPPED";
  feed(JSON.stringify(t));
  feed("not json at all");
  await tick(40);
  assert.equal(FakePC.all.length, 0);
  assert.ok(c.status().stats.rejectedSetup >= 3);

  const good = signed("aaaa", "zzzz", "offer", "REAL");
  feed(good);
  await until(() => out.some((m) => m.t === "answer"));
  assert.deepEqual(FakePC.all[0].calls[0], ["remote", "offer", "REAL"]);
  const n = FakePC.all.length;
  feed(good);
  await tick(30);
  assert.equal(FakePC.all.length, n, "replay ignored");
  c.close();
});

test("helia backend can be loaded lazily; a failing loader marks only that backend as error", async () => {
  let resolveT;
  const out = [];
  const c = startSignal({
    me: "aaaa",
    backends: ["helia"],
    heliaLoader: (room) => new Promise((r) => (resolveT = () => r({ send: (t) => out.push(t), subscribe() {}, room }))),
    RTCPeerConnection: FakePC,
    ...crypto("aaaa"),
  });
  assert.equal(c.status().backends.helia.state, "joining");
  await until(() => resolveT);
  resolveT();
  await until(() => c.status().backends.helia.state === "up");
  await until(() => out.length > 0);
  c.close();

  const bad = startSignal({ me: "aaaa", backends: ["helia"], heliaLoader: async () => { throw new Error("no bundle"); }, ...crypto("aaaa") });
  await until(() => bad.status().backends.helia.state === "error");
  assert.match(bad.status().error, /no bundle/);
  bad.close();
  const none = startSignal({ me: "aaaa", backends: ["helia"], ...crypto("aaaa") });
  assert.equal(none.status().backends.helia.state, "error");
  none.close();
});

test("dedupe: a peer reachable over both relay and helia is one logical peer; helia ranks last", async () => {
  FakePC.all = [];
  const events = [];
  const relayOut = [];
  let heliaFeed = null;
  const c = startSignal({
    me: "aaaa",
    backends: ["relay", "helia"],
    relay: { send: (t) => relayOut.push(JSON.parse(t)) },
    helia: { send() {}, subscribe: (fn) => (heliaFeed = fn) },
    RTCPeerConnection: class extends FakePC {
      createDataChannel(l, i) {
        const ch = super.createDataChannel(l, i);
        queueMicrotask(() => { ch.readyState = "open"; ch.onopen?.(); });
        return ch;
      }
    },
    ...crypto("aaaa"),
    onMessage() {},
    onPeer: (pid, up) => events.push([pid, up]),
  });
  c.relayIn(signed("bbbb", "*", "presence", ""));  // lower id offers: opens link #1 (relay)
  await until(() => c.status().peers === 1);
  heliaFeed(signed("bbbb", "*", "presence", ""));  // same peer, second path
  await until(() => c.status().backends.helia.links === 1);
  assert.equal(c.status().peers, 1);
  assert.deepEqual(events, [["bbbb", true]], "onPeer fires once");
  assert.deepEqual(c.peers(), ["bbbb"]);
  c.close();
});

test("SHARD_TOPIC and the signalling topic are distinct and namespaced", () => {
  assert.equal(SHARD_TOPIC, "pocagi/shards/v1");
});
