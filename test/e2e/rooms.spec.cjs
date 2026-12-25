// Team rooms e2e: invite link, member list with device capability, a wrong-secret outsider that
// sees nothing, and "borrow a peer's GPU" from a browser that has no WebGPU.
//
// Signalling goes over the local libp2p relay with the hub disabled (no internet needed); the
// relay carries every room's setup frames, so this also proves rooms are kept apart on a shared medium.
// Run: E2E_CHANNEL=chrome PW_PREFIX=~/pocagi-wt/.pw POCAGI_ROOT=<web_demo> E2E_PORT=8832 \
//      POCAGI_RELAY_BIN=~/pocagi-wt/.target-relay/release/pocagi-relay bash test/e2e/run.sh test/e2e/rooms.spec.cjs
const { test, expect } = require("@playwright/test");
const { ROOM, origin, LIVE } = require("./helpers.cjs");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const PORT = process.env.E2E_PORT || 8787;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DEAD_HUB = "ws://127.0.0.1:1/swarm";
const RELAY_PORT = process.env.E2E_RELAY_PORT || "9291";
const RELAY_BIN =
  process.env.POCAGI_RELAY_BIN || path.join(__dirname, "..", "..", "relay", "target", "release", "pocagi-relay");
// Locally the peers signal through a pocagi-relay the spec starts. A deployed page (E2E_LIVE) can't dial a plain ws://
// on 127.0.0.1 (mixed content), so there the room uses what real visitors get: its default signalling over the
// public backends.
const COMMON = LIVE
  ? { plan_first: "0", hub: DEAD_HUB }
  : { plan_first: "0", hub: DEAD_HUB, signal: "relay", relay: `/ip4/127.0.0.1/tcp/${RELAY_PORT}/ws` };

function query(params, bare = false) {
  return "?" + new URLSearchParams({ anchor: "swarm", test: "1", ...(bare ? { plan_first: "0" } : COMMON), ...params }).toString();
}

class Peer {
  constructor(name, page, params, bare = false) {
    this.bare = bare;
    this.name = name;
    this.page = page;
    this.params = params;
    this.console = [];
  }
  static async open(browser, name, params, hash = "", bare = false) {
    const context = await browser.newContext();
    const page = await context.newPage();
    const peer = new Peer(name, page, params, bare);
    peer.context = context;
    page.on("console", (m) => peer.console.push(m.text()));
    await page.goto(`${origin(name)}/${query(params, bare)}${hash}`);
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
    const tail = this.console.filter((l) => /signal|relay|webrtc|room/i.test(l)).slice(-6);
    throw new Error(`${this.name}: timeout waiting for ${what}; last: ${JSON.stringify({ room: last?.room, borrow: last?.borrow, peers: last?.peers?.length, status: last?.status })?.slice(0, 1500)}; console: ${JSON.stringify(tail)}`);
  }
  // Swap the query in place (a real navigation would drop the connection).
  async command(extra) {
    await this.page.evaluate((q) => history.replaceState(null, "", q + location.hash), query({ ...this.params, ...extra }, this.bare));
  }
  async close() { await this.context.close(); }
}

const log = (s) => (s.sessions[0]?.log || []).map((l) => l.text);
const quorum = (s) => log(s).some((t) => /closed: Quorum/.test(t)) && s.tree.some((n) => n.state === "closed");
const others = (s) => (s.room?.members || []).filter((m) => !m.me);

let relay = null;
let peers = [];
test.beforeAll(async () => {
  if (!fs.existsSync(RELAY_BIN)) return;
  relay = spawn(RELAY_BIN, [], { env: { ...process.env, RELAY_PORT }, stdio: "ignore" });
  await sleep(1500);
});
test.afterAll(() => relay?.kill());
test.afterEach(async () => {
  for (const p of peers) await p.close().catch(() => {});
  peers = [];
});

test("team room: invite, member list, outsider with the wrong secret sees nothing, borrow a peer's GPU", async ({ browser }) => {
  test.skip(!relay && !LIVE, `relay binary not built at ${RELAY_BIN}`);
  test.setTimeout(300_000);

  // A creates the room (named by the test room so runs never meet), then connects into it.
  const a = await Peer.open(browser, "p1", { room: ROOM, action: "create_room", lend: "1" });
  peers.push(a);
  const created = await a.waitSnap((s) => s.room?.team && s.room.invite, 60_000, "room created");
  expect(created.room.invite, "invite carries the secret in the fragment").toMatch(/#swarm\?room=.+&k=.+/);
  expect(created.room.transport_room, "transport room is derived, not the bare name").not.toBe(created.room.name);
  const frag = new URL(created.room.invite).hash;
  const wrongFrag = frag.replace(/k=[^&]+/, "k=wrongsecret01234567890");
  expect(wrongFrag).not.toBe(frag);
  await a.command({ room: ROOM, action: "connect", lend: "1" });
  await a.waitSnap((s) => s.has_agent, 60_000, "A connected");

  // B joins with the link and has no WebGPU.
  const b = await Peer.open(browser, "p2", { action: "connect", nogpu: "1" }, frag);
  peers.push(b);
  const bs = await b.waitSnap((s) => s.room?.team, 60_000, "B in the team room");
  expect(bs.room.name).toBe(created.room.name);
  expect(bs.room.transport_room).toBe(created.room.transport_room);

  const sa = await a.waitSnap((s) => others(s).length === 1, 120_000, "A sees B");
  const sb = await b.waitSnap((s) => others(s).length === 1, 120_000, "B sees A");
  const bFromA = others(sa)[0];
  expect(bFromA.webgpu, "A sees that B has no WebGPU").toBe(false);
  expect(bFromA.lending, "B is not lending").toBe(false);
  const aFromB = others(sb)[0];
  expect(aFromB.webgpu).toBe(true);
  expect(aFromB.lending, "A lends its GPU").toBe(true);
  expect(aFromB.model_ready).toBe(true);

  // M3: B has no WebGPU and A is lending, so the picker offers "Borrow a peer's GPU".
  expect(sb.borrow.offer).toBe("available");
  expect(sb.borrow.peer).toBe(aFromB.id);
  expect((await a.snap()).borrow.offer, "A has a GPU: nothing to borrow").toBe("not_needed");

  // C knows the room name but not the secret: it is in a different signalling room and sees nothing.
  const c = await Peer.open(browser, "p3", { action: "connect" }, wrongFrag);
  peers.push(c);
  const cs = await c.waitSnap((s) => s.room?.team && s.has_agent, 60_000, "C connected with the wrong secret");
  expect(cs.room.name).toBe(created.room.name);
  expect(cs.room.transport_room).not.toBe(created.room.transport_room);

  // The question goes to the lender and comes back.
  await b.command({ action: "submit", text: "hello borrowed gpu", nogpu: "1" });
  const done = await b.waitSnap((s) => quorum(s), 90_000, "borrowed task closed Quorum");
  const node = done.tree.find((n) => n.assignee);
  expect(node?.assignee, "answered by the lender").toBe(aFromB.short);

  // Long enough for presence frames to have crossed the shared relay several times.
  await sleep(20_000);
  const cEnd = await c.snap();
  expect(others(cEnd), "outsider sees no members").toHaveLength(0);
  expect(cEnd.peers, "outsider has no peers").toHaveLength(0);
  expect(cEnd.tree, "outsider sees no tasks").toHaveLength(0);
  expect(cEnd.opened, "outsider opened no sealed message").toBe(0);
  expect(others(await a.snap()), "A still sees only B").toHaveLength(1);

  // The lender leaves: the borrower is told there is nothing to borrow any more.
  await a.close();
  peers = peers.filter((p) => p !== a);
  const gone = await b.waitSnap((s) => s.borrow.offer === "no_lender", 60_000, "lender gone");
  expect(others(gone)).toHaveLength(0);
});

// A signed setup frame used to carry a sealed key per known peer, so from the second link on it was
// over floodsub's 2048-byte limit: the browser lost its relay connection and nobody else could join.
test("four members joining one at a time all meet over the relay", async ({ browser }) => {
  test.skip(!relay && !LIVE, `relay binary not built at ${RELAY_BIN}`);
  test.setTimeout(400_000);
  const first = await Peer.open(browser, "p1", { room: ROOM, action: "create_room" });
  peers.push(first);
  const created = await first.waitSnap((s) => s.room?.team && s.room.invite, 60_000, "room created");
  const frag = new URL(created.room.invite).hash;
  await first.command({ room: ROOM, action: "connect" });
  await first.waitSnap((s) => s.has_agent, 60_000, "p1 connected");
  for (const name of ["p2", "p3", "p4"]) {
    peers.push(await Peer.open(browser, name, { action: "connect" }, frag));
    const n = peers.length - 1;
    for (const p of peers) await p.waitSnap((s) => others(s).length === n, 60_000, `${p.name} sees ${n} others`);
  }
});

// H2: a borrowed turn is a direct task for the chosen lender only, and carries the chat text but
// not the document answers from earlier in the conversation (unless the user opts in per turn).
test("borrowed turn reaches only the chosen lender and leaves document answers out", async ({ browser }) => {
  test.skip(!relay && !LIVE, `relay binary not built at ${RELAY_BIN}`);
  test.setTimeout(360_000);

  const a = await Peer.open(browser, "p1", { room: ROOM, action: "create_room", lend: "1" }, "", true);
  peers.push(a);
  const created = await a.waitSnap((s) => s.room?.team && s.room.invite, 60_000, "room created");
  expect(created.room.invite.split("#")[0], "the secret is not in the query string").not.toMatch(/k=/);
  const frag = new URL(created.room.invite).hash;
  const secret = /k=([^&]+)/.exec(frag)[1];
  expect(secret.length, "generated secret has at least 22 base64url chars (128 bits)").toBeGreaterThanOrEqual(22);
  await a.command({ room: ROOM, action: "connect", lend: "1" });
  await a.waitSnap((s) => s.has_agent, 60_000, "A connected");

  const b = await Peer.open(browser, "p2", { action: "connect", nogpu: "1" }, frag, true);
  peers.push(b);
  await b.waitSnap((s) => others(s).length === 1, 120_000, "B sees A");
  // The third lending peer joins once B and A are linked (a mesh forms more reliably one join at a time).
  const d = await Peer.open(browser, "p4", { action: "connect", lend: "1" }, frag, true);
  peers.push(d);
  await b.waitSnap((s) => s.has_agent && s.room?.team, 60_000, "B connected");
  const ds = await d.waitSnap((s) => s.has_agent && s.room?.team, 60_000, "D connected");
  expect(ds.room.name).toBe(created.room.name);
  const sb = await b.waitSnap((s) => others(s).length === 2 && s.borrow?.offer === "available", 150_000, "B sees two lenders").catch(async (e) => {
    const dump = async (n, p) => { const x = await p.snap(); return `${n}: ${JSON.stringify({ m: x?.room?.members?.map((m) => m.short + (m.me ? "*" : "")), peers: x?.peers?.length, status: x?.status })}`; };
    throw new Error(e.message.slice(0, 300) + "\n" + (await dump("A", a)) + "\n" + (await dump("D", d)) + "\nDconsole: " + JSON.stringify(d.console.filter((l) => /signal|relay|webrtc|room|mesh/i.test(l)).slice(-8)));
  });
  const lenderId = sb.borrow.peer;
  // Which of A and D was chosen? The one whose own member id is the borrow target.
  await a.waitSnap((s) => others(s).length === 2, 120_000, "A sees B and D");
  const lenderPeer = (await a.snap()).room.members.find((m) => m.me).id === lenderId ? a : d;
  const bystander = lenderPeer === a ? d : a;

  // Without opt-in: the lender gets the chat history only.
  await b.command({ action: "borrow_submit", text: "hello borrowed gpu one", nogpu: "1" });
  const got = await lenderPeer.waitSnap((s) => (s.borrow_received || []).some((m) => m.includes("hello borrowed gpu one")), 90_000, "lender received the turn");
  const turn = got.borrow_received.find((m) => m.includes("hello borrowed gpu one"));
  expect(turn).toContain("earlier chat question");
  expect(turn, "document answer left out").not.toContain("DOCSECRET");
  expect(turn).not.toContain("Q3 payroll");
  await b.waitSnap((s) => quorum(s), 90_000, "borrowed task closed");

  // The other lending peer never received it: not in its model input, not in its task tree.
  await sleep(8_000);
  const by = await bystander.snap();
  expect(by.borrow_received || [], "a third lending peer in the room received nothing").toHaveLength(0);
  expect(by.tree.filter((n) => /borrowed|hello borrowed/.test(n.label || "")), "no task for the bystander").toHaveLength(0);
  expect(log(await b.snap()).some((t) => t.includes("[stub] hello borrowed gpu one")), "the lender's answer came back to B").toBe(true);

  // With the per-turn opt-in the document context is included.
  await b.command({ action: "borrow_submit", text: "hello borrowed gpu two", docs: "1", nogpu: "1" });
  const got2 = await lenderPeer.waitSnap((s) => (s.borrow_received || []).some((m) => m.includes("hello borrowed gpu two")), 90_000, "lender received the opted-in turn");
  expect(got2.borrow_received.find((m) => m.includes("hello borrowed gpu two"))).toContain("DOCSECRET-PAYROLL");
  await sleep(5_000);
  expect((await bystander.snap()).borrow_received || [], "still nothing for the bystander").toHaveLength(0);
});
