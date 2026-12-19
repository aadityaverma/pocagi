// Multi-peer swarm e2e. Each peer is its own origin (pN.pocagi.com.localhost) in its
// own browser context, so each gets its own sessionStorage peer id. State is read
// from the `#snap=<json>` hash the WASM app writes in test mode, not from pixels.
const { test, expect } = require("@playwright/test");
const { ROOM } = require("./helpers.cjs");

const PORT = process.env.E2E_PORT || 8787;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// `anchor=swarm` first is no longer required (backlog 1.6, see test 6), kept for continuity.
function query(params) {
  const q = new URLSearchParams({ anchor: "swarm", test: "1", room: ROOM, ...params });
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

// 3 and 4 pin backlog 1.1 / 1.2 (failover re-offer and stale bids).
test("3 holder dies, p3 joins after the first offer -> reassigned to p3 and completes", async ({ browser }) => {
  // backlog 1.1: before the fix the new attempt was offered only to the attempt-1
  // peers (dead p2) and the task closed `Expired`. The holder is closed first, then
  // p3 opens, so p3 can only be found by re-reading the live peer list.
  const opts = { ...FAST, hold_ms: "30000" };
  const p1 = await Peer.open(browser, "p1", opts);
  const p2 = await Peer.open(browser, "p2", opts);
  peers = [p1, p2];
  await waitMesh(peers);
  await p1.submit("failover me");
  const a = await p1.waitSnap((s) => s.tree.some((n) => n.assignee), 30_000, "assignment");
  const holder = a.tree.find((n) => n.assignee).assignee;
  expect(p2.id).toContain(holder);
  await p2.close();
  const p3 = await Peer.open(browser, "p3", { ...opts, tok_per_s: "300", hold_ms: "0" });
  peers.push(p3);
  const s = await p1.waitSnap((s) => quorum(s), 60_000, "completion on p3");
  expect(s.tree.find((n) => n.assignee).assignee).toContain(p3.id.slice(0, 4));
});

test("4 p3 present from start, holder killed -> a surviving peer completes the task", async ({ browser }) => {
  // General failover check. The root assigns to the first bid that arrives, so the
  // browser cannot force the dead holder to be the fastest bidder; that exact case
  // (backlog 1.2, a stale fast bid winning again) is pinned by the unit tests
  // `dead_fast_holder_is_never_reassigned_after_expiry` and
  // `stale_attempt_one_bid_is_ignored_during_attempt_two` in swarm/agent.rs.
  const opts = { ...FAST, hold_ms: "20000" };
  const p1 = await Peer.open(browser, "p1", opts);
  const p2 = await Peer.open(browser, "p2", opts);
  const p3 = await Peer.open(browser, "p3", opts);
  peers = [p1, p2, p3];
  await waitMesh(peers);
  await p1.submit("failover me");
  const a = await p1.waitSnap((s) => s.tree.some((n) => n.assignee), 30_000, "assignment");
  const holder = a.tree.find((n) => n.assignee).assignee;
  const victim = peers.find((p) => p.id && holder.includes(p.id.slice(0, 4)));
  expect(victim, "the holder is one of the helper pages").toBeTruthy();
  await victim.close();
  const s = await p1.waitSnap((s) => quorum(s), 60_000, "completion on a live peer");
  expect(s.tree.find((n) => n.assignee).assignee).not.toContain(victim.id.slice(0, 4));
});

test("5 holder whose frames stop (hidden tab) still renews its lease and answers", async ({ browser }) => {
  // backlog 1.4: a hidden tab stops requestAnimationFrame, which used to stop the
  // agent (no Renew, no answer). Stall rAF on the holder only; its timers keep
  // running, as in a real hidden tab, so the swarm ticker must carry the work.
  const opts = { ...FAST, hold_ms: "12000" };
  const p1 = await Peer.open(browser, "p1", opts);
  const p2 = await Peer.open(browser, "p2", opts);
  peers = [p1, p2];
  await waitMesh(peers);
  await p1.submit("failover me");
  const a = await p1.waitSnap((s) => s.tree.some((n) => n.assignee), 30_000, "assignment");
  const holder = a.tree.find((n) => n.assignee).assignee;
  const hp = peers.find((p) => p.id && holder.includes(p.id.slice(0, 4)));
  await hp.page.evaluate(() => { window.requestAnimationFrame = () => 0; });
  const s = await p1.waitSnap((s) => quorum(s), 60_000, "completion by the frame-stalled holder");
  expect(Math.max(0, ...s.tree.map((n) => n.attempt || 0)), "no reassignment while frames were stalled").toBeLessThanOrEqual(1);
  expect(s.tree.find((n) => n.assignee).assignee).toContain(hp.id.slice(0, 4));
});

test("6 test mode is detected when test=1 is the first URL parameter", async ({ browser }) => {
  // backlog 1.6: the leading `?` used to hide `test=1` when it came first, so the
  // canned test model never loaded (the page still connected, because `action=`
  // is read separately). p2 sees p1's model readiness in its Hello.
  const p2 = await Peer.open(browser, "p2", { plan_first: "0" });
  const context = await browser.newContext();
  const page = await context.newPage();
  peers = [p2, { close: () => context.close() }];
  await page.goto(`http://p1.pocagi.com.localhost:${PORT}/?test=1&action=connect&anchor=swarm&plan_first=0`);
  const s = await p2.waitSnap((s) => s.peers.length >= 1, 45_000, "p1 discovered");
  await sleep(3_000);
  const again = await p2.snap();
  expect(again.peers.some((p) => p.model_ready), "p1 loaded the canned test model").toBe(true);
});

for (const mode of ["1", "tamper"]) {
  test(`7 a peer with forged signatures (forge=${mode}) is ignored by the others`, async ({ browser }) => {
    // backlog 2.6/1.7: with swarm-signed, envelopes whose signature or origin
    // doesn't verify are dropped and counted; the forger never joins the mesh.
    const p1 = await Peer.open(browser, "p1", FAST);
    const p2 = await Peer.open(browser, "p2", FAST);
    const p3 = await Peer.open(browser, "p3", { ...FAST, forge: mode });
    peers = [p1, p2, p3];
    await p1.waitSnap((s) => peerCount(s) >= 1, 45_000, "honest peer discovery");
    const s = await p1.waitSnap((s) => (s.dropped_forged || 0) > 0, 30_000, "forged envelopes dropped");
    expect(s.signed_required, "build enforces signatures").toBe(true);
    await sleep(3_000);
    const after = await p1.snap();
    expect(after.peers.map((p) => p.id), "forger is not a known peer").not.toContain(p3.id);
    expect(after.peers.map((p) => p.id)).toContain(p2.id);
  });
}
