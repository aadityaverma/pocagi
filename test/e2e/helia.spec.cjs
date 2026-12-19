// Helia lane e2e: (a) a model shard travels browser -> browser by CID with Hugging
// Face unreachable; (b) signalling works over the helia gossipsub backend alone, and
// with nostr/torrent/mqtt/relay all blocked.
//
// Network: both browsers talk to a LOCAL libp2p node (test/e2e/helia_relay.mjs:
// websockets + circuit-relay v2 + gossipsub) via `helia_only=1&helia_boot=<addr>`, so
// the run does not depend on the flaky public IPFS network. Public connectivity (the
// default config with no helia_boot) is NOT exercised here; see the report.
// Run: E2E_CHANNEL=chrome PW_PREFIX=~/pocagi-wt/.pw POCAGI_ROOT=<web_demo> E2E_PORT=8793 \
//      bash test/e2e/run.sh test/e2e/helia.spec.cjs
const { test, expect } = require("@playwright/test");
const { ROOM } = require("./helpers.cjs");
const path = require("node:path");

const PORT = process.env.E2E_PORT || 8787;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DEAD_HUB = "ws://127.0.0.1:1/swarm";
const SHARD_URL = "https://huggingface.co/mlc-ai/fake-model/resolve/main/params_shard_0.bin";

// Recent Chrome gates page -> 127.0.0.1 sockets behind Local Network Access checks;
// the local libp2p fixture needs them off (test-only flag, nothing to do with the app).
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

let relay = null;
test.beforeAll(async () => {
  const { startRelay } = await import(path.join(__dirname, "helia_relay.mjs"));
  relay = await startRelay(["pocagi/shards/v1", `pocagi/signal/${ROOM}`]);
});
test.afterAll(async () => relay?.stop());

const origin = (name) => `http://${name}.pocagi.com.localhost:${PORT}`;
const blockHF = (context) => context.route(/^https:\/\/([^/]*\.)?(huggingface\.co|hf\.co)\//, (r) => r.abort());

const HARNESS = `<!doctype html><meta charset=utf-8><title>helia harness</title><script src="webllm_bridge.js"></script>`;

let contexts = [];
test.afterEach(async () => {
  for (const c of contexts) await c.close().catch(() => {});
  contexts = [];
});

async function harnessPage(browser, name) {
  const context = await browser.newContext();
  contexts.push(context);
  const hf = [];
  context.on("request", (r) => /huggingface\.co|hf\.co/.test(r.url()) && hf.push(r.url()));
  await blockHF(context);
  await context.route(`${origin(name)}/helia_harness.html*`, (r) => r.fulfill({ contentType: "text/html", body: HARNESS }));
  const page = await context.newPage();
  const logs = [];
  page.on("console", (m) => logs.push(m.text()));
  await page.goto(`${origin(name)}/helia_harness.html?room=${ROOM}&share_model=1&helia_only=1&helia_boot=${encodeURIComponent(relay.addr)}`);
  return { context, page, hf, logs };
}

test("(a) a shard is fetched browser-to-browser by CID via Helia with Hugging Face blocked", async ({ browser }) => {
  test.setTimeout(240_000);
  const A = await harnessPage(browser, "p1");
  const B = await harnessPage(browser, "p2");

  // A holds a ~3 MiB "shard" in the Cache API (a multi-block DAG), and provides it after verifying.
  const meta = await A.page.evaluate(async (url) => {
    const bytes = new Uint8Array(3 * 1024 * 1024 + 123);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + (i >> 8)) & 255;
    const cache = await caches.open("webllm/model");
    await cache.put(url, new Response(bytes));
    const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const sha256 = Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
    const t0 = performance.now();
    const ok = await globalThis.pocagiShardSource.provide({ sha256, size: bytes.length }, bytes);
    const st = (await globalThis.pocagiHelia.get()).status();
    return { sha256, size: bytes.length, ok, addMs: Math.round(performance.now() - t0), peerId: st.peerId };
  }, SHARD_URL);
  expect(meta.ok, "A verified and provided the shard").toBe(true);

  // B has no cache, no WebRTC peers; the only way to get it is Helia. It polls while the
  // gossip/dial/bitswap machinery comes up (announce interval is 20 s).
  const result = await B.page.evaluate(async ({ url, sha256, size }) => {
    const end = Date.now() + 150_000;
    let bytes = null;
    while (Date.now() < end) {
      bytes = await globalThis.pocagiShardSource.get(url, { sha256, size });
      if (bytes) break;
      await new Promise((r) => setTimeout(r, 2000));
    }
    const d = bytes ? new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)) : null;
    return {
      got: !!bytes,
      len: bytes?.length ?? 0,
      sha: d ? Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("") : null,
      stats: globalThis.pocagiShardSource.stats,
      helia: (await globalThis.pocagiHelia.get()).status(),
    };
  }, { url: SHARD_URL, sha256: meta.sha256, size: meta.size });
  console.log(`[helia shard] ${JSON.stringify(result.stats)} B connections=${result.helia.connections}`);
  expect(result.got, `B received the shard (A: ${meta.peerId}); B console tail: ${B.logs.slice(-5).join(" | ")}`).toBe(true);
  expect(result.sha).toBe(meta.sha256);
  expect(result.len).toBe(meta.size);
  expect(result.stats.helia, "bytes came through Helia, not WebRTC peers").toBe(1);
  expect(result.stats.peers).toBe(0);
  expect(A.hf.concat(B.hf), "no request ever reached Hugging Face").toEqual([]);
});

// ---- (b) signalling -----------------------------------------------------------------

function query(params) {
  return "?" + new URLSearchParams({ anchor: "swarm", test: "1", room: ROOM, ...params }).toString();
}

class Peer {
  constructor(name, page, context) {
    this.name = name;
    this.page = page;
    this.context = context;
    this.console = [];
  }
  static async open(browser, name, params, { route } = {}) {
    const context = await browser.newContext();
    contexts.push(context);
    if (route) await route(context);
    const page = await context.newPage();
    const peer = new Peer(name, page, context);
    page.on("console", (m) => peer.console.push(m.text()));
    await page.goto(`${origin(name)}/${query({ ...params, action: "connect" })}`);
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
  async waitSnap(pred, timeout, what) {
    const end = Date.now() + timeout;
    let last = null;
    while (Date.now() < end) {
      last = await this.snap();
      if (last && pred(last)) return last;
      await sleep(250);
    }
    const tail = this.console.filter((l) => /signal|helia|relay|webrtc|libp2p/i.test(l)).slice(-8);
    throw new Error(`${this.name}: timeout waiting for ${what}; last snap: ${JSON.stringify(last)?.slice(0, 800)}; console: ${JSON.stringify(tail)}`);
  }
  signalStatus() {
    return this.page.evaluate(() => globalThis.pocagiSignal?.last?.status?.() ?? null);
  }
}

async function twoPeers(browser, params, extra = {}) {
  const base = { plan_first: "0", hub: DEAD_HUB, helia_only: "1", helia_boot: relay.addr, ...params };
  const p1 = await Peer.open(browser, "p1", base, extra);
  const p2 = await Peer.open(browser, "p2", base, extra);
  for (const p of [p1, p2]) await p.waitSnap((s) => s.has_agent, 60_000, "agent");
  for (const p of [p1, p2]) await p.waitSnap((s) => s.peers.length >= 1, 150_000, "peer discovery over helia signalling + WebRTC");
  return [p1, p2];
}

test("(b) signal=helia alone: two peers find each other over gossipsub and connect over WebRTC", async ({ browser }) => {
  test.setTimeout(300_000);
  const [p1, p2] = await twoPeers(browser, { signal: "helia" });
  for (const p of [p1, p2]) {
    const st = await p.signalStatus();
    expect(Object.keys(st.backends)).toEqual(["helia"]);
    expect(st.backends.helia.state).toBe("up");
    expect(st.peers, `${p.name}: one logical peer`).toBe(1);
  }
});

test("(b) nostr/torrent/mqtt/relay all blocked: helia still carries the signalling", async ({ browser }) => {
  test.setTimeout(300_000);
  const blockAll = async (context) => {
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1|localhost|[^/]*\.localhost)/, (ws) => Promise.resolve(ws.close()).catch(() => {}));
  };
  const [p1, p2] = await twoPeers(browser, { signal: "nostr,torrent,mqtt,relay,helia", relay: "/ip4/127.0.0.1/tcp/1/ws" }, { route: blockAll });
  for (const p of [p1, p2]) {
    const st = await p.signalStatus();
    expect(st.backends.helia.links, `${p.name}: linked via helia`).toBeGreaterThan(0);
    for (const b of ["nostr", "torrent", "mqtt", "relay"]) expect(st.backends[b].links, `${p.name}: ${b} blocked`).toBe(0);
    expect(st.peers).toBe(1);
  }
});
