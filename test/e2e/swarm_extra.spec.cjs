// Backlog browser tests that had never run in a browser (lane N):
//   (b) the chat's "Ask the swarm" toggle answered by a second tab,
//   (c) a shared poll updating across two tabs,
//   (d) voting with 3 or more peers (real quorum, not the test mode's quorum of 1),
//   (e) a real model transfer between peers (E2E_MODEL=1 only: WebGPU and a ~376 MB download).
// (a), a signalling room of its own per run, is `room=` in helpers.cjs, used by every spec.
//
// Signalling here is the local hub of the test server (same as swarm.spec); the room only matters
// for the public backends (transports.spec, helia.spec). The chat tabs are plain egui canvases:
// helpers.cjs drives them by position and reads the rendered state from the app's autosave.
const { test, expect } = require("@playwright/test");
const { ROOM, sleep, DocsPage, SwarmPeer, PORT } = require("./helpers.cjs");
const path = require("node:path");

// Recent Chrome gates page -> 127.0.0.1 sockets behind Local Network Access checks; test (e) talks to a
// local libp2p node (as helia.spec.cjs does), so turn them off (test-only flag).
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

let peers = [];
test.afterEach(async () => {
  for (const p of peers) await p.close().catch(() => {});
  peers = [];
});
const track = (p) => (peers.push(p), p);

const FAST = { plan_first: "0" };
const CHAT = { docs_embed: "0" };

// ---- (a) the room of this run --------------------------------------------------------------------------

test("a the built signalling bundle joins this run's own room, not the public one", async ({ browser }) => {
  const d = track(await DocsPage.open(browser, { host: "p1", params: CHAT }));
  const joined = await d.page.evaluate(async () => {
    const mod = await import("/signal_trystero.js");
    const rooms = [];
    const h = mod.startSignal({
      me: "aaaa",
      backends: ["nostr"],
      loaders: { nostr: async () => ({ joinRoom: (_cfg, room) => { rooms.push(room); throw new Error("stop"); } }) },
      signLink: async () => "x",
      verifyLink: async () => null,
      onMessage() {},
      onPeer() {},
    });
    await new Promise((r) => setTimeout(r, 300));
    h.close();
    return { rooms, publicRoom: mod.ROOM_ID, parsed: mod.roomFromSearch(location.search) };
  });
  expect(joined.parsed).toBe(ROOM);
  expect(ROOM).toMatch(/^e2e-[0-9a-f]{12}$/);
  expect(joined.rooms.length).toBeGreaterThan(0);
  expect(JSON.stringify(joined.rooms[0])).toContain(ROOM);
  expect(JSON.stringify(joined.rooms[0])).not.toContain(`"${joined.publicRoom}"`);
});

// ---- (b) chat "Ask the swarm", answered by a second tab -------------------------------------------

test("b chat 'Ask the swarm': a question typed in tab A is answered by tab B", async ({ browser }, testInfo) => {
  test.setTimeout(300_000);
  const b = track(await SwarmPeer.open(browser, "p2", FAST));
  const a = track(await DocsPage.open(browser, { host: "p1", params: CHAT }));
  await a.click(15, 250); // tick "Ask the swarm": the chat joins the tab's swarm session
  const s0 = await b.waitSnap((s) => s.peers.some((p) => p.nickname === "chat"), 45_000, "the chat tab joined");
  expect(s0.peers.find((p) => p.nickname === "chat").model_ready, "the chat tab only asks, it never answers").toBe(false);
  await sleep(3_000); // B's canned model is announced to the newcomer
  await a.ask("hello swarm", { fresh: false });
  const s = await b.waitSnap((s) => s.tree.some((n) => n.label === "hello swarm" && n.assignee), 60_000, "B assigned the chat's task");
  const node = s.tree.find((n) => n.label === "hello swarm");
  expect(b.id, "assigned to the second tab").toContain(node.assignee);
  await b.waitSnap((s) => s.tree.some((n) => n.label === "hello swarm" && n.state !== "pending"), 60_000, "task closed");
  await sleep(1500);
  await a.shot(testInfo, "chat-after-answer");
  // A's own transcript (autosave): a finished turn whose source line names B
  const st = await a.savedState(new RegExp(`source:Some\\("[^"]*${b.id.slice(0, 4)}`), 45_000);
  expect(st).toContain('typed:"hello swarm"');
  expect(st).not.toMatch(/answered locally/);
  expect(a.errors).toEqual([]);
});

// ---- (c) a shared poll across two tabs ---------------------------------------------------------------

// A reply with a poll (a `radio` node). With no model the chat cannot produce one, so tab A starts from
// a saved conversation that already holds it, exactly what eframe persists; sharing is the real UI.
const POLL_SEED =
  '(chat:(ui_mode:true,transcript:[(typed:"poll",sent:"poll",reply:(ui:true,nodes:[(node:(type:"radio",label:"Lunch?",options:["pizza","sushi","tacos"],selected:"pizza"),state:Static,children:[])],done:true))]),selected_anchor:LlmChat)';

const votesOf = (saved, option) => {
  // `shared:(widgets:[(... votes ...)])` in the autosave; the vote map is keyed by voter
  const i = saved.indexOf("shared:(");
  return i < 0 ? "" : saved.slice(i, i + 2500);
};

test("c shared poll: tab A shares it, tab B sees it, votes from both tabs reach both", async ({ browser }, testInfo) => {
  test.setTimeout(300_000);
  const a = track(await DocsPage.open(browser, { host: "p1", params: CHAT, seed: POLL_SEED }));
  const b = track(await DocsPage.open(browser, { host: "p2", params: CHAT }));
  await a.click(15, 325); // A: "Ask the swarm" (joins the session; shared widgets only sync while it is open)
  await b.click(15, 250);
  await sleep(5_000);
  await a.click(75, 247); // A: "Share poll "Lunch?""
  await sleep(2_500);
  await a.shot(testInfo, "A-shared");
  await b.shot(testInfo, "B-sees-poll");
  // B received it: its own autosave holds the widget
  const bs = await b.savedState(/Lunch\?/, 45_000);
  expect(votesOf(bs)).toContain("pizza");
  // B votes "sushi", A votes "pizza"
  await b.click(45, 265);
  await a.click(45, 319);
  await sleep(2_500);
  await a.shot(testInfo, "A-after-votes");
  await b.shot(testInfo, "B-after-votes");
  // wait for an autosave that contains both votes on both tabs
  const both = async (d) => {
    const end = Date.now() + 45_000;
    let v = "";
    while (Date.now() < end) {
      v = votesOf((await d.page.evaluate(() => localStorage.getItem("app"))) || "");
      if (countVotes(v) >= 2) return v;
      await sleep(1000);
    }
    return v;
  };
  const [va, vb] = await Promise.all([both(a), both(b)]);
  console.log(`[poll] A saved: ${va.slice(0, 400)}`);
  console.log(`[poll] B saved: ${vb.slice(0, 400)}`);
  expect(countVotes(va), "A holds both votes").toBeGreaterThanOrEqual(2);
  expect(countVotes(vb), "B holds both votes").toBeGreaterThanOrEqual(2);
  const map = (v) => Object.fromEntries([...v.matchAll(/"([0-9a-f]{16})":\(\(lamport:\d+,peer:"[0-9a-f]{16}"\),(\d+)\)/g)].map((m) => [m[1], Number(m[2])]));
  expect(map(va), "both tabs hold the same tally").toEqual(map(vb));
  expect(Object.values(map(va)).sort(), "one vote for pizza (A), one for sushi (B)").toEqual([0, 1]);
});

// the vote map in the autosave: votes:{"<voter>":((lamport:N,peer:"<voter>"),<option index>),...}
function countVotes(v) {
  return (v.match(/"[0-9a-f]{16}":\(\(lamport/g) || []).length;
}

// ---- (d) voting with three or more peers ----------------------------------------------------------------

test("d voting with 3 peers: the two other peers vote (the root does not), the root closes through a merge with the agreement shown", async ({ browser }) => {
  test.setTimeout(240_000);
  const opts = { ...FAST, quorum: "3" };
  const ps = [];
  for (const n of ["p1", "p2", "p3"]) ps.push(track(await SwarmPeer.open(browser, n, opts)));
  for (const p of ps) await p.waitSnap((s) => s.peers.length >= 2, 60_000, "three-peer mesh");
  await ps[0].submit("vote on this");
  const s = await ps[0].waitSnap((s) => s.merged.length > 0, 90_000, "a vote merged");
  const m = s.merged[0];
  console.log(`[vote] 3 peers: ${JSON.stringify(m)}`);
  expect(m.voters, "the quorum (3) is capped at the pool of eligible peers: both non-root peers voted").toBe(2);
  expect(m.agreement).toMatch(/\d+\/\d+/);
  const [agree, of] = m.agreement.match(/(\d+)\/(\d+)/).slice(1).map(Number);
  expect(agree).toBeLessThanOrEqual(of);
  expect(agree, "identical canned answers agree").toBe(of);
});

test("d2 voting with 4 peers: three voters reach the real quorum of 3", async ({ browser }) => {
  test.setTimeout(300_000);
  const opts = { ...FAST, quorum: "3" };
  const ps = [];
  for (const n of ["p1", "p2", "p3", "p4"]) ps.push(track(await SwarmPeer.open(browser, n, opts)));
  for (const p of ps) await p.waitSnap((s) => s.peers.length >= 3, 90_000, "four-peer mesh");
  await ps[1].submit("vote on this too");
  const s = await ps[1].waitSnap((s) => s.merged.length > 0, 120_000, "a vote merged");
  console.log(`[vote] 4 peers: ${JSON.stringify(s.merged[0])}`);
  expect(s.merged[0].voters, "quorum 3 of the 3 eligible non-root peers").toBe(3);
  expect(s.merged[0].agreement).toBe("3/3 agree");
});

// ---- (e) a real model transfer (E2E_MODEL=1) ------------------------------------------------------------

test("e [E2E_MODEL=1] a model loaded in tab A reaches tab B peer to peer, with Hugging Face's weights blocked for B", async ({ browser }, testInfo) => {
  test.skip(!process.env.E2E_MODEL, "set E2E_MODEL=1 (WebGPU, ~376 MB download from Hugging Face for tab A)");
  test.setTimeout(1_500_000);
  const { startRelay } = await import(path.join(__dirname, "helia_relay.mjs"));
  const relay = await startRelay(["pocagi/shards/v1", `pocagi/signal/${ROOM}`]);
  const contexts = [];
  try {
    const mk = async (name) => {
      const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
      contexts.push(context);
      return { context, name };
    };
    const weights = /^https:\/\/([^/]*\.)?(huggingface\.co|hf\.co)\/[^?]*params_shard_\d+\.bin/;
    const A = await mk("p1");
    const B = await mk("p2");
    await B.context.route(weights, (r) => r.abort());
    const open = (c) =>
      DocsPage.open(browser, {
        host: c.name,
        context: c.context,
        params: { share_model: "1", signal: "helia", helia_only: "1", helia_boot: relay.addr, hub: "ws://127.0.0.1:1/swarm" },
      });
    const pa = track(await open(A));
    const gpu = await pa.page.evaluate(async () => !!(navigator.gpu && (await navigator.gpu.requestAdapter())));
    test.skip(!gpu, "no WebGPU adapter in this browser");
    const pb = track(await open(B));
    await pa.click(321, 76); // A: Load model (downloads from Hugging Face, then provides its shards by CID)
    await pa.waitConsole(/Model initialized/, 900_000);
    await pb.click(321, 76); // B: Load model; the weights can only come from A
    await pb.waitConsole(/Model initialized/, 900_000);
    const stats = await pb.page.evaluate(() => ({ ...(globalThis.pocagiShardSource?.stats ?? {}) }));
    console.log(`[model transfer] B shard sources: ${JSON.stringify(stats)}`);
    expect(stats.helia + stats.peers, "B got shards from a peer").toBeGreaterThan(0);
    await pb.shot(testInfo, "B-loaded");
  } finally {
    for (const c of contexts) await c.close().catch(() => {});
    await relay.stop();
  }
});
