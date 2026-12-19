// signal=helia through the REAL `pocagi-relay` binary (Rust libp2p: floodsub + gossipsub)
// instead of the js relay used by helia.spec.cjs. Two browsers dial it over WebSocket
// via `helia_boot=<multiaddr>`; they share only the relay's gossipsub
// topic `pocagi/signal/swarm`, find each other there and connect over WebRTC.
//
// The binary is $POCAGI_RELAY_BIN, else relay/dist, else a debug build under
// $CARGO_TARGET_DIR (default relay/target). Build: `cargo build` in relay/.
// Run: E2E_CHANNEL=chrome PW_PREFIX=~/pocagi-wt/.pw POCAGI_ROOT=<web_demo> \
//      bash test/e2e/run.sh test/e2e/helia_rust_relay.spec.cjs
const { test, expect } = require("@playwright/test");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const PORT = process.env.E2E_PORT || 8787;
const RELAY_PORT = Number(process.env.E2E_RELAY_PORT || 19090);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DEAD_HUB = "ws://127.0.0.1:1/swarm";

test.use({
  launchOptions: {
    args: [
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
      "--disable-features=LocalNetworkAccessChecks,BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessChecks",
    ],
  },
});

function findBinary() {
  const root = path.join(__dirname, "..", "..");
  const cands = [
    process.env.POCAGI_RELAY_BIN,
    path.join(root, "relay", "dist", `pocagi-relay-${os.platform() === "darwin" ? "host" : "x86_64-linux"}`),
    process.env.CARGO_TARGET_DIR && path.join(process.env.CARGO_TARGET_DIR, "release", "pocagi-relay"),
    process.env.CARGO_TARGET_DIR && path.join(process.env.CARGO_TARGET_DIR, "debug", "pocagi-relay"),
    path.join(root, "relay", "target", "release", "pocagi-relay"),
    path.join(root, "relay", "target", "debug", "pocagi-relay"),
  ].filter(Boolean);
  return cands.find((p) => fs.existsSync(p));
}

let proc = null;
let relayLog = [];
test.beforeAll(async () => {
  const bin = findBinary();
  if (!bin) throw new Error("pocagi-relay binary not found; run `cargo build` in relay/ or set POCAGI_RELAY_BIN");
  proc = spawn(bin, [], { env: { ...process.env, RELAY_PORT: String(RELAY_PORT), RUST_LOG: "info,pocagi_relay=debug,libp2p_gossipsub=warn" } });
  proc.stderr.on("data", (d) => relayLog.push(...String(d).split("\n").filter(Boolean)));
  proc.stdout.on("data", (d) => relayLog.push(...String(d).split("\n").filter(Boolean)));
  const end = Date.now() + 15_000;
  while (!relayLog.some((l) => l.includes("listening on")) && Date.now() < end) await sleep(100);
  expect(relayLog.some((l) => l.includes("listening on")), `relay started: ${relayLog.join(" | ")}`).toBe(true);
});
test.afterAll(() => proc?.kill());

const origin = (name) => `http://${name}.pocagi.com.localhost:${PORT}`;
let contexts = [];
test.afterEach(async () => {
  for (const c of contexts) await c.close().catch(() => {});
  contexts = [];
});

function query(params) {
  return "?" + new URLSearchParams({ anchor: "swarm", test: "1", ...params }).toString();
}

class Peer {
  constructor(name, page) {
    this.name = name;
    this.page = page;
    this.console = [];
  }
  static async open(browser, name, params) {
    const context = await browser.newContext();
    contexts.push(context);
    const page = await context.newPage();
    const peer = new Peer(name, page);
    page.on("console", (m) => peer.console.push(m.text()));
    await page.goto(`${origin(name)}/${query({ ...params, action: "connect" })}`);
    return peer;
  }
  snap() {
    return this.page.evaluate(() => {
      const h = location.hash;
      if (!h.startsWith("#snap=")) return null;
      const raw = h.slice(6);
      try { return JSON.parse(raw); } catch { /* maybe encoded */ }
      try { return JSON.parse(decodeURIComponent(raw)); } catch { return null; }
    });
  }
  async waitSnap(pred, timeout, what) {
    const end = Date.now() + timeout;
    let last = null;
    while (Date.now() < end) {
      last = await this.snap();
      if (last && pred(last)) return last;
      await sleep(250);
    }
    const tail = this.console.filter((l) => /signal|helia|relay|webrtc|libp2p/i.test(l)).slice(-8);
    throw new Error(`${this.name}: timeout waiting for ${what}; last snap: ${JSON.stringify(last)?.slice(0, 800)}; console: ${JSON.stringify(tail)}; relay: ${JSON.stringify(relayLog.slice(-10))}`);
  }
  signalStatus() {
    return this.page.evaluate(() => globalThis.pocagiSignal?.last?.status?.() ?? null);
  }
}

test("signal=helia: two browsers meet through the Rust pocagi-relay (gossipsub) and connect over WebRTC", async ({ browser }) => {
  test.setTimeout(300_000);
  // `helia_boot` is Helia's own relay override. (`relay=` would also start the app's separate
  // floodsub transport against the same binary, which is not what this test is about.)
  const base = {
    plan_first: "0",
    hub: DEAD_HUB,
    helia_only: "1",
    helia_boot: `/ip4/127.0.0.1/tcp/${RELAY_PORT}/ws`,
    signal: "helia",
  };
  const p1 = await Peer.open(browser, "p1", base);
  const p2 = await Peer.open(browser, "p2", base);
  for (const p of [p1, p2]) await p.waitSnap((s) => s.has_agent, 60_000, "agent");
  for (const p of [p1, p2]) await p.waitSnap((s) => s.peers.length >= 1, 150_000, "peer discovery via the Rust relay");
  for (const p of [p1, p2]) {
    const st = await p.signalStatus();
    expect(Object.keys(st.backends)).toEqual(["helia"]);
    expect(st.backends.helia.state).toBe("up");
    expect(st.peers, `${p.name}: one logical peer`).toBe(1);
  }
  const log = relayLog.join("\n");
  expect(log, "the relay carried the signal topic on demand").toContain("carrying pocagi/signal/");
  expect((log.match(/peer joined/g) ?? []).length, "both browsers connected to the relay").toBeGreaterThanOrEqual(2);
});
