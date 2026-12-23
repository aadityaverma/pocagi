// Unit tests for src/signal_trystero.js: backend selection, one logical peer
// across several backends, signed-hello accept/reject (stub crypto), backend
// failure isolation, and the relay backend's signed setup messages.
import test from "node:test";
import assert from "node:assert/strict";
import { roomFromSearch, ROOM_ID, BACKEND_ORDER, DEFAULT_URLS, parseSignalParam, startSignal, fingerprintOf, linkBinding, setupBinding, SIG_TAG } from "../src/signal_trystero.js";

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
async function until(pred, ms = 1500) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return;
    await tick(5);
  }
  assert.ok(pred(), "condition not met in time");
}

// ---- stub identity: "signature" is only valid for the pid that claims it ----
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

// ---- fake Trystero: one Hub per backend; clients join and see each other ----
class Hub {
  constructor(name) {
    this.name = name;
    this.clients = new Map(); // peerId -> client
    this.sent = 0;
    this.mitm = false; // true: each side sees a fingerprint that does not match the other's
  }
  joinRoom(selfId) {
    const hub = this;
    const handlers = { hello: [], msg: [], model: [], join: [], leave: [] };
    const client = { selfId, handlers, left: false, fp: `sha-256 FP:${selfId}` };
    const room = {
      getSelf: async () => ({ peerId: selfId }),
      getPeers: () => {
        const out = {};
        for (const [id, c] of hub.clients) {
          if (id === selfId) continue;
          const remote = hub.mitm ? `sha-256 EVIL:${id}` : c.fp;
          out[id] = {
            connection: {
              currentLocalDescription: { sdp: `a=fingerprint:${client.fp}` },
              currentRemoteDescription: { sdp: `a=fingerprint:${remote}` },
            },
          };
        }
        return out;
      },
      makeAction: (name) => ({
        send: async (data, { target } = {}) => {
          hub.sent++;
          const peer = hub.clients.get(target);
          if (!peer || peer.left) return;
          queueMicrotask(() => peer.handlers[name].forEach((h) => h(data, { peerId: selfId })));
        },
        onMessage: (h) => handlers[name].push(h),
      }),
      onPeerJoin: (h) => {
        handlers.join.push(h);
        for (const id of hub.clients.keys()) if (id !== selfId) queueMicrotask(() => h({ peerId: id }));
      },
      onPeerLeave: (h) => handlers.leave.push(h),
      onError: () => {},
      leave: () => hub.leave(selfId),
    };
    for (const [id, c] of hub.clients) c.handlers.join.forEach((h) => queueMicrotask(() => h({ peerId: selfId })));
    hub.clients.set(selfId, client);
    return room;
  }
  leave(selfId) {
    const c = this.clients.get(selfId);
    if (!c) return;
    c.left = true;
    this.clients.delete(selfId);
    for (const o of this.clients.values()) o.handlers.leave.forEach((h) => h({ peerId: selfId }));
  }
}

function world(names = BACKEND_ORDER.filter((n) => n !== "relay")) {
  const hubs = Object.fromEntries(names.map((n) => [n, new Hub(n)]));
  let n = 0;
  const client = (me, extra = {}) => {
    const got = [];
    const events = [];
    const loaders = {};
    for (const [name, hub] of Object.entries(hubs)) {
      const selfId = `${me}-${name}-${n++}`;
      loaders[name] = async () => ({ joinRoom: () => hub.joinRoom(selfId) });
    }
    const handle = startSignal({
      me,
      backends: extra.backends ?? Object.keys(hubs),
      loaders: { ...loaders, ...(extra.loaders ?? {}) },
      ...(extra.crypto ?? crypto(me)),
      onMessage: (pid, text) => got.push([pid, text]),
      onPeer: (pid, up) => events.push([pid, up]),
      ...extra.opts,
    });
    return { me, handle, got, events };
  };
  return { hubs, client };
}

test("parseSignalParam: single, list, auto and junk", () => {
  assert.deepEqual(parseSignalParam("nostr"), ["nostr"]);
  assert.deepEqual(parseSignalParam("TORRENT"), ["torrent"]);
  assert.deepEqual(parseSignalParam("mqtt"), ["mqtt"]);
  assert.deepEqual(parseSignalParam("relay"), ["relay"]);
  assert.deepEqual(parseSignalParam("auto"), BACKEND_ORDER);
  assert.deepEqual(parseSignalParam(undefined), BACKEND_ORDER);
  assert.deepEqual(parseSignalParam("mqtt,nostr,mqtt"), ["mqtt", "nostr"], "caller order kept, no duplicates");
  assert.deepEqual(parseSignalParam("bogus"), BACKEND_ORDER);
  assert.deepEqual(BACKEND_ORDER, ["nostr", "torrent", "mqtt", "relay"], "primary first, our relay last");
});

test("default urls: 2-3 public endpoints per Trystero backend, all wss", () => {
  for (const b of ["nostr", "torrent", "mqtt"]) {
    assert.ok(DEFAULT_URLS[b].length >= 2 && DEFAULT_URLS[b].length <= 3, b);
    for (const u of DEFAULT_URLS[b]) assert.match(u, /^wss:\/\//);
  }
});

test("fingerprintOf / bindings are stable strings", () => {
  assert.equal(fingerprintOf("v=0\r\na=fingerprint:SHA-256 aa:bb\r\n"), "sha-256 AA:BB");
  assert.equal(fingerprintOf("nothing"), "");
  assert.equal(linkBinding({ backend: "nostr", room: "r", from: "a", to: "b", lfp: "x", rfp: "y" }), "pocagi.link.v1|nostr|r|a|b|x|y");
});

test("selection: only the requested backend is started", async () => {
  const w = world();
  const a = w.client("aaaa", { backends: ["torrent"] });
  const b = w.client("bbbb", { backends: ["torrent"] });
  await until(() => a.handle.peers().length === 1 && b.handle.peers().length === 1);
  assert.deepEqual(Object.keys(a.handle.status().backends), ["torrent"]);
  assert.equal(w.hubs.nostr.clients.size, 0);
  assert.equal(w.hubs.mqtt.clients.size, 0);
  a.handle.close();
  b.handle.close();
});

test("two peers link, are keyed by swarm peer id (not Trystero id), and exchange messages", async () => {
  const w = world();
  const a = w.client("aaaa", { backends: ["nostr"] });
  const b = w.client("bbbb", { backends: ["nostr"] });
  await until(() => a.handle.peers().includes("bbbb") && b.handle.peers().includes("aaaa"));
  assert.equal(a.handle.send("bbbb", "hi"), true);
  assert.equal(b.handle.broadcast("yo"), 1);
  await until(() => b.got.length === 1 && a.got.length === 1);
  assert.deepEqual(b.got[0], ["aaaa", "hi"]);
  assert.deepEqual(a.got[0], ["bbbb", "yo"]);
  assert.equal(a.handle.send("nobody", "x"), false);
  a.handle.close();
  b.handle.close();
});

test("dedupe: same peer over every backend is one logical peer; best backend carries traffic", async () => {
  const w = world();
  const a = w.client("aaaa");
  const b = w.client("bbbb");
  await until(() => a.handle.status().backends.mqtt.links === 1 && a.handle.status().backends.nostr.links === 1 && a.handle.status().backends.torrent.links === 1);
  assert.deepEqual(a.handle.peers(), ["bbbb"]);
  assert.deepEqual(a.events, [["bbbb", true]], "peer-join reported once");
  const before = { n: w.hubs.nostr.sent, t: w.hubs.torrent.sent, m: w.hubs.mqtt.sent };
  a.handle.send("bbbb", "one");
  await until(() => b.got.length === 1);
  assert.equal(w.hubs.nostr.sent - before.n, 1, "nostr (primary) carried it");
  assert.equal(w.hubs.torrent.sent, before.t);
  assert.equal(w.hubs.mqtt.sent, before.m);
  assert.equal(b.got.length, 1, "delivered once, not once per backend");

  // Primary dies: traffic moves to torrent, peer stays up.
  w.hubs.nostr.leave([...w.hubs.nostr.clients.keys()].find((k) => k.startsWith("bbbb")));
  await until(() => a.handle.status().backends.nostr.links === 0);
  assert.deepEqual(a.handle.peers(), ["bbbb"]);
  const t0 = w.hubs.torrent.sent;
  assert.equal(a.handle.send("bbbb", "two"), true);
  await until(() => b.got.length === 2);
  assert.equal(w.hubs.torrent.sent - t0, 1, "fell over to the next backend");
  assert.deepEqual(a.events, [["bbbb", true]], "no spurious peer-down while a link remains");
  a.handle.close();
  b.handle.close();
});

test("peer-down is reported once the last link goes", async () => {
  const w = world();
  const a = w.client("aaaa", { backends: ["nostr"] });
  const b = w.client("bbbb", { backends: ["nostr"] });
  await until(() => a.handle.peers().length === 1);
  b.handle.close();
  await until(() => a.handle.peers().length === 0);
  assert.deepEqual(a.events, [["bbbb", true], ["bbbb", false]]);
  a.handle.close();
});

test("forged hello (bad signature) is rejected: no peer, traffic dropped", async () => {
  const w = world(["nostr"]);
  const a = w.client("aaaa", { backends: ["nostr"] });
  // Mallory claims to be bbbb but cannot sign as bbbb.
  const mallory = w.client("bbbb", {
    backends: ["nostr"],
    crypto: {
      signLink: (binding) => JSON.stringify({ pid: "bbbb", binding, sig: "forged" }),
      verifyLink: crypto("bbbb").verifyLink,
    },
  });
  await tick(150);
  assert.deepEqual(a.handle.peers(), []);
  assert.ok(a.handle.status().stats.rejectedHello >= 1);
  mallory.handle.send("aaaa", "let me in"); // mallory trusts honest aaaa, but aaaa must not trust mallory
  await tick(50);
  assert.equal(a.got.length, 0);
  assert.ok(a.handle.status().stats.droppedUnauth >= 1);
  a.handle.close();
  mallory.handle.close();
});

test("a valid hello replayed on another connection (wrong fingerprints) is rejected", async () => {
  const w = world(["nostr"]);
  w.hubs.nostr.mitm = true; // each side sees a fingerprint that the other never signed
  const a = w.client("aaaa", { backends: ["nostr"] });
  const b = w.client("bbbb", { backends: ["nostr"] });
  await tick(150);
  assert.deepEqual(a.handle.peers(), []);
  assert.deepEqual(b.handle.peers(), []);
  assert.ok(a.handle.status().stats.rejectedHello >= 1);
  a.handle.close();
  b.handle.close();
});

test("a hello that names a different recipient is rejected", async () => {
  const w = world(["nostr"]);
  const a = w.client("aaaa", { backends: ["nostr"] });
  // Valid signature as bbbb, but over a binding addressed to someone else.
  const replayer = w.client("bbbb", {
    backends: ["nostr"],
    crypto: {
      signLink: (binding) => crypto("bbbb").signLink(binding.replace(/\|[^|]*\|(sha-256[^|]*)\|(sha-256[^|]*)$/, "|someone-else|$1|$2")),
      verifyLink: crypto("bbbb").verifyLink,
    },
  });
  await tick(150);
  assert.deepEqual(a.handle.peers(), []);
  a.handle.close();
  replayer.handle.close();
});

test("a backend that fails to load does not stop the others; all failing is reported", async () => {
  const w = world();
  const boom = async () => {
    throw new Error("relay unreachable");
  };
  const a = w.client("aaaa", { loaders: { nostr: boom } });
  const b = w.client("bbbb", { loaders: { nostr: boom } });
  await until(() => a.handle.peers().length === 1);
  const st = a.handle.status();
  assert.equal(st.backends.nostr.state, "error");
  assert.match(st.backends.nostr.error, /unreachable/);
  assert.equal(st.backends.torrent.state, "up");
  assert.equal(st.allFailed, false);
  assert.equal(a.handle.send("bbbb", "still works"), true);
  await until(() => b.got.length === 1);
  a.handle.close();
  b.handle.close();

  const dead = w.client("cccc", { loaders: { nostr: boom, torrent: boom, mqtt: boom }, backends: ["nostr", "torrent", "mqtt"] });
  await until(() => dead.handle.status().allFailed);
  assert.match(dead.handle.status().error, /unreachable/);
  dead.handle.close();
});

test("joinRoom throwing synchronously is contained", async () => {
  const w = world();
  const a = w.client("aaaa", { loaders: { mqtt: async () => ({ joinRoom: () => { throw new Error("no ws"); } }) }, backends: ["mqtt", "nostr"] });
  await until(() => a.handle.status().backends.mqtt.state === "error");
  await until(() => a.handle.status().backends.nostr.state === "up");
  a.handle.close();
});

test("messages before the hello completes are dropped and counted", async () => {
  const w = world(["nostr"]);
  const a = w.client("aaaa", { backends: ["nostr"] });
  // A raw client that skips the hello entirely.
  const rawRoom = w.hubs.nostr.joinRoom("raw-1");
  const msg = rawRoom.makeAction("msg");
  const hello = rawRoom.makeAction("hello");
  await tick(30);
  const aId = [...w.hubs.nostr.clients.keys()].find((k) => k.startsWith("aaaa"));
  await msg.send("sneaky", { target: aId });
  await hello.send({ t: "hello", proof: "garbage" }, { target: aId });
  await tick(50);
  assert.equal(a.got.length, 0);
  assert.ok(a.handle.status().stats.droppedUnauth >= 1);
  assert.deepEqual(a.handle.peers(), []);
  a.handle.close();
});

test("model share: one shim per peer id over any backend, bytes flow both ways, shim closes with the last link", async () => {
  const w = world(["nostr", "torrent"]);
  const mk = (me) => {
    const peers = new Map();
    return { peers, hook: { addPeer: (pid, ch) => peers.set(pid, ch) } };
  };
  const ma = mk("aaaa");
  const mb = mk("bbbb");
  const a = w.client("aaaa", { opts: { modelShare: ma.hook } });
  const b = w.client("bbbb", { opts: { modelShare: mb.hook } });
  await until(() => ma.peers.size === 1 && mb.peers.size === 1);
  const chA = ma.peers.get("bbbb");
  const chB = mb.peers.get("aaaa");
  assert.equal(chA.readyState, "open");
  const got = [];
  chB.onmessage = (ev) => got.push(ev.data);
  chA.send("text");
  chA.send(new Uint8Array([1, 2, 3]));
  await until(() => got.length === 2);
  assert.equal(got[0], "text");
  assert.deepEqual([...new Uint8Array(got[1])], [1, 2, 3]);
  let closed = false;
  chA.onclose = () => (closed = true);
  b.handle.close();
  await until(() => closed);
  assert.equal(chA.readyState, "closed");
  a.handle.close();
});

// ---- relay backend (libp2p floodsub carries our own signed setup messages) ----

class FakePC {
  static all = [];
  constructor() {
    this.calls = [];
    this.connectionState = "new";
    FakePC.all.push(this);
  }
  createDataChannel(label, init) {
    const ch = { label, init, readyState: "connecting", send() {}, close() {} };
    (this.channels ??= []).push(ch);
    return ch;
  }
  async createOffer() { return { type: "offer", sdp: "OFFER-SDP" }; }
  async createAnswer() { return { type: "answer", sdp: "ANSWER-SDP" }; }
  async setLocalDescription(d) { this.calls.push(["local", d.type]); }
  async setRemoteDescription(d) { this.calls.push(["remote", d.type, d.sdp]); }
  async addIceCandidate(c) { this.calls.push(["ice", c.candidate]); }
  close() { this.calls.push(["close"]); }
}

function relayClient(me, now = () => Date.now()) {
  const out = [];
  const c = startSignal({
    me,
    backends: ["relay"],
    relay: { send: (t) => out.push(JSON.parse(t)) },
    RTCPeerConnection: FakePC,
    now,
    ...crypto(me),
    onMessage() {},
    onPeer() {},
  });
  return { c, out };
}

function signed(from, to, t, body, ts = Date.now(), sigAs = from) {
  const proof = crypto(sigAs).signLink(setupBinding({ t, from, to, ts, body }));
  return JSON.stringify({ [SIG_TAG]: 1, t, from, to, ts, body, proof });
}

test("relay: announces presence, answers a signed offer, ignores forged/stale/misaddressed/replayed setup", async () => {
  FakePC.all = [];
  const { c, out } = relayClient("zzzz"); // higher id waits for offers
  await until(() => out.some((m) => m.t === "presence"));
  assert.equal(c.status().backends.relay.state, "up");

  // forged: claims to be aaaa, signed by mallory
  c.relayIn(signed("aaaa", "zzzz", "offer", "EVIL", Date.now(), "mallory"));
  await tick(30);
  assert.equal(FakePC.all.length, 0);
  assert.equal(c.status().stats.rejectedSetup, 1);

  // stale
  c.relayIn(signed("aaaa", "zzzz", "offer", "OLD", Date.now() - 10 * 60_000));
  await tick(30);
  assert.equal(FakePC.all.length, 0);

  // addressed to someone else: silently not ours
  c.relayIn(signed("aaaa", "other", "offer", "NOT-FOR-US"));
  await tick(30);
  assert.equal(FakePC.all.length, 0);

  // tampered body: signature was over a different body
  const tampered = JSON.parse(signed("aaaa", "zzzz", "offer", "GOOD"));
  tampered.body = "SWAPPED";
  c.relayIn(JSON.stringify(tampered));
  await tick(30);
  assert.equal(FakePC.all.length, 0);

  // valid
  const good = signed("aaaa", "zzzz", "offer", "REAL-OFFER-SDP");
  c.relayIn(good);
  await until(() => out.some((m) => m.t === "answer"));
  assert.deepEqual(FakePC.all[0].calls.slice(0, 2), [["remote", "offer", "REAL-OFFER-SDP"], ["local", "answer"]]);
  const ans = out.find((m) => m.t === "answer");
  assert.equal(ans.to, "aaaa");
  assert.equal(crypto("zzzz").verifyLink(ans.proof).binding, setupBinding({ t: "answer", from: "zzzz", to: "aaaa", ts: ans.ts, body: ans.body }), "our answer is signed too");

  // replay of the same valid offer is not acted on twice
  const n = FakePC.all.length;
  c.relayIn(good);
  await tick(30);
  assert.equal(FakePC.all.length, n);
  c.close();
});

test("relay: lower id offers on seeing a signed presence; model channel is negotiated id 1 when sharing is on", async () => {
  FakePC.all = [];
  const out = [];
  const c = startSignal({
    me: "aaaa",
    backends: ["relay"],
    relay: { send: (t) => out.push(JSON.parse(t)) },
    RTCPeerConnection: FakePC,
    modelShare: { addPeer() {} },
    ...crypto("aaaa"),
  });
  c.relayIn(signed("bbbb", "*", "presence", ""));
  await until(() => out.some((m) => m.t === "offer"));
  const pc = FakePC.all[0];
  assert.equal(pc.channels[0].label, "model");
  assert.deepEqual(pc.channels[0].init, { negotiated: true, id: 1 });
  assert.equal(pc.channels[1].label, "swarm");
  // unsigned presence is ignored
  const before = FakePC.all.length;
  c.relayIn(JSON.stringify({ [SIG_TAG]: 1, t: "presence", from: "cccc", to: "*", ts: Date.now(), body: "", proof: "nope" }));
  await tick(30);
  assert.equal(FakePC.all.length, before);
  c.close();
});

test("relay backend without a libp2p transport reports an error but others carry on", async () => {
  const w = world(["nostr"]);
  const a = w.client("aaaa", { backends: ["nostr", "relay"] });
  await until(() => a.handle.status().backends.relay.state === "error");
  await until(() => a.handle.status().backends.nostr.state === "up");
  assert.equal(a.handle.status().allFailed, false);
  a.handle.close();
});

test("room= URL parameter: a safe name picks the signalling room, anything else keeps the default", async () => {
  assert.equal(roomFromSearch("?test=1&room=e2e-ab_12"), "e2e-ab_12");
  assert.equal(roomFromSearch("?room="), null);
  assert.equal(roomFromSearch("?room=a/b"), null);
  assert.equal(roomFromSearch("?room=" + "x".repeat(65)), null);
  assert.equal(roomFromSearch(""), null);
  assert.equal(roomFromSearch(undefined), null);
  const seen = [];
  globalThis.location = { search: "?room=e2e-room-1" };
  try {
    const c = startSignal({
      me: "aaaa", backends: ["nostr"], ...crypto("aaaa"),
      loaders: { nostr: async () => ({ joinRoom: (cfg, room) => { seen.push(room); throw new Error("stop"); } }) },
    });
    await new Promise((r) => setTimeout(r, 50));
    c.close();
  } finally { delete globalThis.location; }
  assert.ok(seen.length, "joinRoom was called");
  assert.notEqual(seen[0], ROOM_ID);
  assert.ok(JSON.stringify(seen[0]).includes("e2e-room-1"), JSON.stringify(seen[0]));
});

// ---- team rooms: setup frames on a shared medium are scoped to their room ----

function roomRelayClient(me, roomId) {
  const out = [];
  const c = startSignal({
    me,
    roomId,
    backends: ["relay"],
    relay: { send: (t) => out.push(JSON.parse(t)) },
    RTCPeerConnection: FakePC,
    now: () => Date.now(),
    ...crypto(me),
    onMessage() {},
    onPeer() {},
  });
  return { c, out };
}

function signedIn(room, from, to, t, body, ts = Date.now()) {
  const proof = crypto(from).signLink(setupBinding({ t, from, to, ts, body, room }));
  return JSON.stringify({ [SIG_TAG]: 1, t, from, to, ts, body, ...(room && room !== ROOM_ID ? { room } : {}), proof });
}

test("setupBinding: the default room keeps the original binding; other rooms are bound in", () => {
  const base = { t: "offer", from: "a", to: "b", ts: 1, body: "x" };
  assert.equal(setupBinding(base), "pocagi.sig.v1|offer|a|b|1|x");
  assert.equal(setupBinding({ ...base, room: ROOM_ID }), "pocagi.sig.v1|offer|a|b|1|x");
  assert.equal(setupBinding({ ...base, room: "team-1-abcd" }), "pocagi.sig.v1|offer|a|b|1|x|team-1-abcd");
});

test("relay in a team room: our frames carry the room, other rooms' frames are ignored, same-room offers are answered", async () => {
  FakePC.all = [];
  const { c, out } = roomRelayClient("zzzz", "team-1-abcd");
  await until(() => out.some((m) => m.t === "presence"));
  assert.equal(out[0].room, "team-1-abcd");
  assert.equal(crypto("zzzz").verifyLink(out[0].proof).binding, setupBinding({ t: "presence", from: "zzzz", to: "*", ts: out[0].ts, body: "", room: "team-1-abcd" }));

  // an offer signed for another room, an old-format (no room) offer, and one whose room tag was rewritten
  c.relayIn(signedIn("team-2-ffff", "aaaa", "zzzz", "offer", "OTHER-ROOM"));
  c.relayIn(signedIn(ROOM_ID, "aaaa", "zzzz", "offer", "NO-ROOM"));
  const rewritten = JSON.parse(signedIn("team-2-ffff", "aaaa", "zzzz", "offer", "REWRITTEN"));
  rewritten.room = "team-1-abcd";
  c.relayIn(JSON.stringify(rewritten));
  await tick(40);
  assert.equal(FakePC.all.length, 0, "nothing from another room reaches a peer connection");
  assert.equal(c.status().stats.rejectedSetup, 1, "the rewritten tag fails the signature");

  c.relayIn(signedIn("team-1-abcd", "aaaa", "zzzz", "offer", "SAME-ROOM"));
  await until(() => out.some((m) => m.t === "answer"));
  assert.deepEqual(FakePC.all[0].calls.slice(0, 2), [["remote", "offer", "SAME-ROOM"], ["local", "answer"]]);
  assert.equal(out.find((m) => m.t === "answer").room, "team-1-abcd");
});

test("relay in the default room is unchanged: no room field, old-format frames accepted", async () => {
  FakePC.all = [];
  const { c, out } = roomRelayClient("zzzz", undefined);
  await until(() => out.some((m) => m.t === "presence"));
  assert.equal("room" in out[0], false);
  c.relayIn(signedIn(undefined, "aaaa", "zzzz", "offer", "OLD-PEER"));
  await until(() => out.some((m) => m.t === "answer"));
  assert.equal(FakePC.all.length, 1);
});

test("channel 2 \"bundle\": negotiated on the Trystero connection and handed to pocagiBundle", async () => {
  const made = [], added = [];
  const hub = new Hub("mqtt");
  const loader = (selfId) => async () => ({
    joinRoom: () => {
      const room = hub.joinRoom(selfId);
      const getPeers = room.getPeers;
      room.getPeers = () => {
        const out = getPeers();
        for (const [id, p] of Object.entries(out)) {
          p.connection.createDataChannel = (label, opts) => {
            const ch = { label, opts, selfId, id };
            made.push(ch);
            return ch;
          };
        }
        return out;
      };
      return room;
    },
  });
  const start = (me) => startSignal({
    me, backends: ["mqtt"], loaders: { mqtt: loader(`id-${me}`) }, ...crypto(me),
    bundle: { addPeer: (peerId, ch) => added.push([me, peerId, ch]) },
  });
  const a = start("a"), b = start("b");
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(added.map(([me, peerId]) => [me, peerId]).sort(), [["a", "mqtt:id-b"], ["b", "mqtt:id-a"]]);
  for (const ch of made) assert.deepEqual([ch.label, ch.opts, ch.binaryType], ["bundle", { negotiated: true, id: 2 }, "arraybuffer"]);
  a.close();
  b.close();
});
