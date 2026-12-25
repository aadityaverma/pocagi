// Non-hub transports e2e (backlog 1.11 / 2.10): two browsers connect over WebRTC with
// the hub DISABLED, each signalling backend forced alone via `signal=`.
//
// How the hub is disabled: `hub=ws://127.0.0.1:1/swarm` (nothing listens on port 1)
// makes rung B go Down at once; the chain then tries rung A (libp2p, default relay
// address is not listening either) and lands on rung C, the WebRTC mesh. So these
// tests exercise the real escalation B -> A -> C as well. No param is needed to pin C.
//
// Public backends (Nostr relays, WebTorrent trackers, MQTT brokers) need internet and
// are third-party: a failure of one of those specs may be the network, not the code.
// Run: E2E_CHANNEL=chrome PW_PREFIX=~/pocagi-wt/.pw POCAGI_ROOT=<web_demo> E2E_PORT=8791 \
//      bash test/e2e/run.sh test/e2e/transports.spec.cjs
const { test, expect } = require("@playwright/test");
const { ROOM, origin, LIVE } = require("./helpers.cjs");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const PORT = process.env.E2E_PORT || 8787;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DEAD_HUB = "ws://127.0.0.1:1/swarm";
const DEAD_RELAY = "/ip4/127.0.0.1/tcp/1/ws";
const RELAY_PORT = process.env.E2E_RELAY_PORT || "9191";
const RELAY_BIN =
  process.env.POCAGI_RELAY_BIN || path.join(__dirname, "..", "..", "relay", "target", "release", "pocagi-relay");

function query(params) {
  return "?" + new URLSearchParams({ anchor: "swarm", test: "1", room: ROOM, ...params }).toString();
}

class Peer {
  constructor(name, page, params) {
    this.name = name;
    this.page = page;
    this.params = params;
    this.console = [];
  }
  static async open(browser, name, params = {}, { route } = {}) {
    const context = await browser.newContext();
    if (route) await route(context);
    const page = await context.newPage();
    const peer = new Peer(name, page, params);
    peer.context = context;
    page.on("console", (m) => peer.console.push(m.text()));
    await page.goto(`${origin(name)}/${query({ ...params, action: "connect" })}`);
    await peer.waitSnap((s) => s.has_agent, 60_000);
    return peer;
  }
  async snap() {
    return this.page.evaluate(() => {
      const h = location.hash;
      if (!h.startsWith("#snap=")) return null;
      const raw = h.slice(6);
      try { return JSON.parse(raw); } catch { /* maybe encoded */ }
      try { return JSON.parse(decodeURIComponent(raw)); } catch { return null; }
    });
  }
  async waitSnap(pred, timeout = 30_000, what = "condition") {
    const end = Date.now() + timeout;
    let last = null;
    while (Date.now() < end) {
      last = await this.snap();
      if (last && pred(last)) return last;
      await sleep(250);
    }
    const tail = this.console.filter((l) => /signal|trystero|relay|webrtc|nostr|torrent|mqtt/i.test(l)).slice(-8);
    throw new Error(`${this.name}: timeout waiting for ${what}; last snap: ${JSON.stringify(last)?.slice(0, 1200)}; console: ${JSON.stringify(tail)}`);
  }
  async submit(text) {
    await this.page.evaluate((q) => history.replaceState(null, "", q + location.hash), query({ ...this.params, action: "submit", text }));
  }
  /** Backend status of the JS signalling handle (`pocagiSignal.last`, see webllm_bridge.js). */
  async signalStatus() {
    return this.page.evaluate(() => globalThis.pocagiSignal?.last?.status?.() ?? null);
  }
  async close() {
    // Drop route handlers first: a WebSocket route still running when its context closes (the Nostr block in the
    // fallback test) rejects with "Target page, context or browser has been closed", which Playwright pins on
    // whichever test runs next.
    await this.context.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {});
    await this.context.close();
  }
}

const log = (s) => (s.sessions[0]?.log || []).map((l) => l.text);
const quorum = (s) => log(s).some((t) => /closed: Quorum/.test(t)) && s.tree.some((n) => n.state === "closed");

let peers = [];
test.afterEach(async () => {
  for (const p of peers) await p.close().catch(() => {});
  peers = [];
});

async function connectAndRun(browser, params, label, extra = {}) {
  // A dead hub and a dead relay: rungs B and A go down, so the peers must meet over WebRTC (rung C). Without the dead
  // relay a deployed site (E2E_LIVE) connects over its public libp2p relay and never exercises the Trystero backends.
  const dead = { plan_first: "0", hub: DEAD_HUB, relay: DEAD_RELAY };
  const p1 = await Peer.open(browser, "p1", { ...dead, ...params }, extra);
  const p2 = await Peer.open(browser, "p2", { ...dead, ...params }, extra);
  peers = [p1, p2];
  // Discovery needs: hub down -> A down -> C up, signalling backend rendezvous, a WebRTC
  // connection, and a Hello over it.
  for (const p of peers) await p.waitSnap((s) => s.peers.length >= 1, 120_000, `${label}: peer discovery over WebRTC`);
  await p1.submit(`hello over ${label}`);
  const s = await p1.waitSnap((s) => quorum(s), 90_000, `${label}: task closed Quorum`);
  expect(s.tree.find((n) => n.assignee), "a peer was assigned the task").toBeTruthy();
  return [p1, p2];
}

for (const backend of ["nostr", "torrent", "mqtt"]) {
  test(`${backend} alone: two peers connect over WebRTC with the hub disabled and complete a task`, async ({ browser }) => {
    test.setTimeout(300_000);
    await connectAndRun(browser, { signal: backend }, backend);
  });
}

test("auto: all backends run together; a peer reachable over several is still one logical peer", async ({ browser }) => {
  test.setTimeout(300_000);
  const [p1, p2] = await connectAndRun(browser, { signal: "auto" }, "auto");
  // Give the slower backends time to link, then check dedupe.
  await sleep(15_000);
  for (const p of [p1, p2]) {
    const st = await p.signalStatus();
    expect(st.peers, `${p.name}: one logical peer`).toBe(1);
    const linked = Object.entries(st.backends).filter(([, b]) => b.links > 0).map(([k]) => k);
    console.log(`[auto] ${p.name} linked via ${linked.join(",")}`);
    expect(linked.length, `${p.name}: at least one backend linked`).toBeGreaterThan(0);
  }
});

test("model sharing survives on Trystero connections: pocagiModelShare gets one open channel per peer", async ({ browser }) => {
  test.setTimeout(300_000);
  const [p1, p2] = await connectAndRun(browser, { signal: "nostr", share_model: "1" }, "nostr+share_model");
  for (const p of [p1, p2]) {
    const ch = await p.page.evaluate(() => {
      const peers = globalThis.pocagiModelShare?.peers;
      if (!peers) return null;
      return [...peers.entries()].map(([id, link]) => ({ id, state: link.ch.readyState }));
    });
    expect(ch, `${p.name}: pocagiModelShare installed`).not.toBeNull();
    expect(ch.length, `${p.name}: one share channel for the one logical peer`).toBe(1);
    expect(ch[0].state).toBe("open");
  }
});

test("fallback: primary (Nostr) blocked, redundant backends still connect the peers", async ({ browser }) => {
  test.setTimeout(300_000);
  const blockNostr = async (context) => {
    // WebSockets are not covered by context.route; routeWebSocket (Playwright >= 1.48) is.
    await context.routeWebSocket(/^wss:\/\/(nos\.lol|relay\.primal\.net|relay\.nostr\.net)\b/, (ws) => Promise.resolve(ws.close()).catch(() => {}));
  };
  // Preference order with Nostr first, run together.
  const [p1, p2] = await connectAndRun(browser, { signal: "nostr,torrent,mqtt" }, "nostr-blocked", { route: blockNostr });
  for (const p of [p1, p2]) {
    const st = await p.signalStatus();
    expect(st.backends.nostr.links, `${p.name}: nothing came over the blocked primary`).toBe(0);
    const others = st.backends.torrent.links + st.backends.mqtt.links;
    expect(others, `${p.name}: connected through a redundant backend`).toBeGreaterThan(0);
  }
});

// ---- our libp2p relay as a signalling path --------------------------------------------

test.describe("local libp2p relay", () => {
  let relay = null;
  test.beforeAll(async () => {
    if (!fs.existsSync(RELAY_BIN)) return;
    relay = spawn(RELAY_BIN, [], { env: { ...process.env, RELAY_PORT }, stdio: "ignore" });
    await sleep(1500);
  });
  test.afterAll(() => relay?.kill());

  test("relay alone: signed offer/answer over floodsub connects two peers (hub disabled)", async ({ browser }) => {
    // Live (E2E_LIVE): an https page can't dial ws://127.0.0.1, so this checks the deployed public relay instead.
    test.skip(!relay && !LIVE, `relay binary not built at ${RELAY_BIN} (cd relay && cargo build --release)`);
    test.setTimeout(240_000);
    const addr = LIVE ? `/dns4/relay.${new URL(LIVE).hostname}/tcp/443/wss` : `/ip4/127.0.0.1/tcp/${RELAY_PORT}/ws`;
    await connectAndRun(browser, { signal: "relay", relay: addr }, "relay");
  });
});

// ---- transport A (libp2p streaming + failover): blocked on swarm_demo.rs -----------------
// Rung A dials `default_relay_addr()` (page host, :8443, /wss). A local relay speaks plain
// ws on :9090, so the page needs a `relay=<multiaddr>` test parameter (poll_test_ui in
// swarm_demo.rs, lane R's file):
//     if let Some(relay) = query_param(&search, "relay") { self.relay_addr = relay; }
// next to the existing `hub` override. Until that lands this spec cannot reach the local
// relay, so it is fixme (it is written against the final param names). Signalling over the
// same relay already works (see "relay alone" above) because webrtc_mesh.rs reads `relay=`
// itself.
test.describe("libp2p transport A over a local relay", () => {
  let relay = null;
  test.beforeAll(async () => {
    if (!fs.existsSync(RELAY_BIN)) return;
    relay = spawn(RELAY_BIN, [], { env: { ...process.env, RELAY_PORT }, stdio: "ignore" });
    await sleep(1500);
  });
  test.afterAll(() => relay?.kill());

  // Upstream floodsub caps a message at 2048 bytes and closes the connection on a larger one, so an ordinary long
  // question used to cost the asker its relay connection. This relay has its message rate limit raised: a long answer
  // streams more messages than the default 20/s allows, which is a separate limit from the one under test.
  test("a question and an answer well over 2 KB cross the relay and the connection stays up", async ({ browser }) => {
    test.skip(!relay, `relay binary not built at ${RELAY_BIN} (cd relay && cargo build --release)`);
    test.setTimeout(120_000);
    const port = String(Number(RELAY_PORT) + 1);
    const own = spawn(RELAY_BIN, [], { env: { ...process.env, RELAY_PORT: port, RELAY_FLOOD_RATE: "5000", RELAY_FLOOD_BURST: "5000" }, stdio: "ignore" });
    try {
      await sleep(1500);
      const params = { plan_first: "0", hub: DEAD_HUB, relay: `/ip4/127.0.0.1/tcp/${port}/ws`, signal: "nostr" };
      peers = [];
      for (const name of ["p1", "p2"]) peers.push(await Peer.open(browser, name, params));
      const [p1] = peers;
      const onRelay = (s) => /^A · libp2p/.test(s.status);
      for (const p of peers) await p.waitSnap((s) => s.peers.length >= 1 && onRelay(s), 60_000, "A up");
      await p1.submit("long " + "lorem ipsum dolor sit amet ".repeat(100) + "THE-END"); // ~2.7 KB
      const s = await p1.waitSnap((x) => quorum(x) || !onRelay(x), 45_000, "long task closed over A");
      expect(s.status, "the asker is still on the relay").toMatch(/^A · libp2p/);
      expect(quorum(s), "answered").toBe(true);
      expect(log(s).some((t) => /\[stub\]/.test(t) && t.includes("THE-END")), "the whole question came back in the answer").toBe(true);
      expect((await peers[1].snap()).status, "the other peer never left the relay").toMatch(/^A · libp2p/);
    } finally {
      own.kill();
    }
  });

  test("streams partial lines over libp2p, then fails over to WebRTC (C) when the relay dies", async ({ browser }) => {
    test.skip(!relay, `relay binary not built at ${RELAY_BIN} (cd relay && cargo build --release)`);
    test.setTimeout(300_000);
    // tok_per_s=6: a realistic generation speed. rust-libp2p floodsub opens one substream
    // per message, so frames sent within the same millisecond can arrive in any order; with
    // the default (instant) stub the Result overtakes every Token and the root rightly
    // ignores late tokens. Spaced tokens, as a real model produces, stream live.
    const params = { plan_first: "0", hub: DEAD_HUB, relay: `/ip4/127.0.0.1/tcp/${RELAY_PORT}/ws`, signal: "nostr", tok_per_s: "6" };
    const p1 = await Peer.open(browser, "p1", params);
    const p2 = await Peer.open(browser, "p2", params);
    peers = [p1, p2];
    for (const p of peers) await p.waitSnap((s) => s.peers.length >= 1 && /libp2p/.test(s.status), 60_000, "A up");
    await p1.submit("stream over libp2p");
    const s = await p1.waitSnap((s) => quorum(s), 90_000, "task closed over A");
    expect(s.partials, "partial stream lines seen").toBeGreaterThan(0);
    relay.kill(); // failover: A goes Down, the chain escalates to C
    for (const p of peers) await p.waitSnap((s) => /webrtc/.test(s.status) && s.peers.length >= 1, 120_000, "failover to C");
    await p1.submit("after failover");
    try {
      await p1.waitSnap((s) => log(s).filter((t) => /closed: Quorum/.test(t)).length >= 2, 90_000, "second task closed over C");
    } catch (e) {
      const q = await p2.snap();
      console.log("[P2DBG]", JSON.stringify({status: q.status, peers: q.peers, in_flight: q.in_flight, opened: q.opened, sealed: q.sealed, undec: q.dropped_undecryptable, forged: q.dropped_forged, unsigned: q.dropped_unsigned, declines: q.declines, tree: q.tree}));
      throw e;
    }
  });
});
