// Multi-peer swarm e2e. Each peer is its own origin (pN.pocagi.com.localhost) in its
// own browser context, so each gets its own sessionStorage peer id. State is read
// from the `#snap=<json>` hash the WASM app writes in test mode, not from pixels.
const { test, expect } = require("@playwright/test");

const PORT = process.env.E2E_PORT || 8787;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// `anchor=swarm` must come first: a known bug misses `test=1` as the first param.
function query(params) {
  const q = new URLSearchParams({ anchor: "swarm", test: "1", ...params });
  return "?" + q.toString();
}

class Peer {
  constructor(name, page, params) {
    this.name = name;
    this.page = page;
    this.params = params;
  }
  static async open(browser, name, params = {}, { action = "connect" } = {}) {
    const context = await browser.newContext();
    const page = await context.newPage();
    const peer = new Peer(name, page, params);
    peer.context = context;
    await page.goto(
      `http://${name}.pocagi.com.localhost:${PORT}/${query({ ...params, action })}`,
    );
    await peer.waitSnap((s) => s.has_agent, 60_000);
    peer.id = await page.evaluate(() => sessionStorage.getItem("pocagi.swarm.peer_id"));
    return peer;
  }
  async snap() {
    return this.page.evaluate(() => {
      const h = location.hash;
      if (!h.startsWith("#snap=")) return null;
      let raw = h.slice(6);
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
    throw new Error(`${this.name}: timeout waiting for ${what}; last snap: ${JSON.stringify(last)?.slice(0, 1500)}`);
  }
  // Changing the query via a real navigation would drop the hub connection, so swap it in place.
  async submit(text) {
    await this.page.evaluate((q) => history.replaceState(null, "", q + location.hash), query({ ...this.params, action: "submit", text }));
  }
  async close() { await this.context.close(); }
}

const rootNode = (s) => s.tree.find((n) => n.task_id === n.root_id) || s.tree[0];
const peerCount = (s) => s.peers.length;
const isClosed = (n) => n && n.state !== "pending";
const log = (s) => (s.sessions[0]?.log || []).map((l) => l.text);
// The close reason only appears in the session log ("— closed: Quorum"); tree nodes just flip state to "closed".
const quorum = (s) => log(s).some((t) => /closed: Quorum/.test(t)) && s.tree.some((n) => n.state === "closed");

async function waitMesh(peers) {
  for (const p of peers) {
    await p.waitSnap((s) => peerCount(s) >= peers.length - 1, 45_000, "peer discovery");
  }
}

let peers = [];
test.afterEach(async () => {
  for (const p of peers) await p.close().catch(() => {});
  peers = [];
});

const FAST = { plan_first: "0", lease_ms: process.env.E2E_LEASE_MS || "3000" };

test("1 streaming: task is assigned, partial then final lines, closes Quorum", async ({ browser }) => {
  const p1 = await Peer.open(browser, "p1", { plan_first: "0" });
  const p2 = await Peer.open(browser, "p2", { plan_first: "0" });
  peers = [p1, p2];
  await waitMesh(peers);
  await p1.submit("hello swarm");
  const s = await p1.waitSnap((s) => quorum(s), 60_000, "task closed Quorum");
  const n = s.tree.find((n) => n.assignee) || rootNode(s);
  expect(n.assignee, "assigned to a peer").toBeTruthy();
  expect(s.partials, "partial stream lines seen").toBeGreaterThan(0);
  expect(log(s).length).toBeGreaterThan(0);
});

test("2 heartbeats: holder holds 20s on a 3s lease, stays on attempt 1, closes Quorum", async ({ browser }) => {
  const opts = { ...FAST, hold_ms: "20000" };
  const p1 = await Peer.open(browser, "p1", opts);
  const p2 = await Peer.open(browser, "p2", opts);
  peers = [p1, p2];
  await waitMesh(peers);
  await p1.submit("failover me");
  await p1.waitSnap((s) => s.tree.some((n) => n.assignee), 30_000, "assignment");
  const end = Date.now() + 120_000;
  let s;
  while (Date.now() < end) {
    s = await p1.snap();
    expect(Math.max(0, ...s.tree.map((n) => n.attempt || 0)), "never reassigned").toBeLessThanOrEqual(1);
    if (quorum(s)) break;
    await sleep(500);
  }
  expect(quorum(s), "closed Quorum").toBe(true);
});

test("2b faster peer joins mid-task, task stays on attempt 1", async ({ browser }) => {
  test.setTimeout(240_000);
  const t0 = Date.now();
  const step = (m) => console.log(`[2b +${Math.round((Date.now() - t0) / 1000)}s] ${m}`);
  const opts = { ...FAST, hold_ms: "20000" };
  const p1 = await Peer.open(browser, "p1", opts);
  const p2 = await Peer.open(browser, "p2", opts);
  peers = [p1, p2];
  step("p1,p2 open");
  await waitMesh(peers);
  step("mesh");
  await p1.submit("failover me");
  await p1.waitSnap((s) => s.tree.some((n) => n.assignee), 30_000, "assignment");
  step("assigned; opening p3");
  const p3 = await Peer.open(browser, "p3", { ...opts, tok_per_s: "300" });
  peers.push(p3);
  step("p3 open");
  const end = Date.now() + 120_000;
  let s;
  while (Date.now() < end) {
    s = await p1.snap();
    expect(Math.max(0, ...s.tree.map((n) => n.attempt || 0)), "never reassigned").toBeLessThanOrEqual(1);
    if (quorum(s)) break;
    await sleep(500);
  }
  expect(quorum(s), "closed Quorum").toBe(true);
});

// 3 and 4: fixed in another lane (backlog 1.1 / 1.2); un-fixme once that lands.
test.fixme("3 faster p3 joins late, holder p2 is closed -> reassigned to p3 and completes", async ({ browser }) => {
  // backlog 1.1/1.2: today the task is offered only to dead p2 and closes `Expired`.
  const opts = { ...FAST, hold_ms: "20000" };
  const p1 = await Peer.open(browser, "p1", opts);
  const p2 = await Peer.open(browser, "p2", opts);
  peers = [p1, p2];
  await waitMesh(peers);
  await p1.submit("failover me");
  const a = await p1.waitSnap((s) => s.tree.some((n) => n.assignee), 30_000, "assignment");
  const holder = a.tree.find((n) => n.assignee).assignee;
  const p3 = await Peer.open(browser, "p3", { ...opts, tok_per_s: "300", hold_ms: "0" });
  peers.push(p3);
  const victim = peers.find((p) => p.id && holder.includes(p.id.slice(0, 4))) || p2;
  await victim.close();
  const s = await p1.waitSnap((s) => quorum(s), 60_000, "completion on p3");
  expect(s.tree.find((n) => n.assignee).assignee).toContain(p3.id.slice(0, 4));
});

test.fixme("4 p3 present from start, holder p2 killed -> reassigned to p3", async ({ browser }) => {
  // backlog 1.1/1.2: today it is reassigned back to dead p2.
  const opts = { ...FAST, hold_ms: "20000" };
  const p1 = await Peer.open(browser, "p1", opts);
  const p2 = await Peer.open(browser, "p2", opts);
  const p3 = await Peer.open(browser, "p3", { ...opts, tok_per_s: "300", hold_ms: "0" });
  peers = [p1, p2, p3];
  await waitMesh(peers);
  await p1.submit("failover me");
  const a = await p1.waitSnap((s) => s.tree.some((n) => n.assignee), 30_000, "assignment");
  const holder = a.tree.find((n) => n.assignee).assignee;
  const victim = peers.find((p) => p.id && holder.includes(p.id.slice(0, 4)));
  await victim.close();
  const s = await p1.waitSnap((s) => quorum(s), 60_000, "completion on a live peer");
  expect(s.tree.find((n) => n.assignee).assignee).not.toContain(victim.id.slice(0, 4));
});

test.fixme("5 backgrounded/hidden holder page still renews its lease", async ({ browser }) => {
  // backlog 1.4: egui's frame loop stalls on hidden pages, so heartbeats stop.
  const opts = { ...FAST, hold_ms: "20000" };
  const p1 = await Peer.open(browser, "p1", opts);
  const p2 = await Peer.open(browser, "p2", opts);
  peers = [p1, p2];
  await waitMesh(peers);
  await p1.submit("failover me");
  const a = await p1.waitSnap((s) => s.tree.some((n) => n.assignee), 30_000, "assignment");
  const holder = a.tree.find((n) => n.assignee).assignee;
  const hp = peers.find((p) => p.id && holder.includes(p.id.slice(0, 4)));
  // Hide the holder: a second page in the same context takes the foreground, and
  // we ask CDP to put the holder page into the hidden lifecycle state.
  const front = await hp.context.newPage();
  await front.goto("about:blank");
  await front.bringToFront();
  const cdp = await hp.context.newCDPSession(hp.page);
  await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: false });
  await cdp.send("Page.setWebLifecycleState", { state: "frozen" }).catch(() => {});
  await sleep(10_000);
  await cdp.send("Page.setWebLifecycleState", { state: "active" }).catch(() => {});
  const s = await p1.snap();
  expect(Math.max(0, ...s.tree.map((n) => n.attempt || 0)), "lease renewed while hidden").toBeLessThanOrEqual(1);
});
