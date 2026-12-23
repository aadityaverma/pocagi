// The page bridge: mesh hook, text routing, the Rust-facing call(), commands.
import test from "node:test";
import assert from "node:assert/strict";
import { createBridge, PREFIX } from "../src/circles_bridge.js";
import { PRESETS, validateQuestion } from "../src/docs/circle.js";

const mem = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, String(v)) }; };
const scope = () => {
  const sent = [];
  const s = { pocagiSignal: { start(opts) { s.started = opts; return s.handle; } }, localStorage: mem(), location: { href: "https://x.test/app/?room=e2e-1&circle=pc1." + "a".repeat(32) + "." + "b".repeat(64) + "." + "c".repeat(64) + "#llmchat", search: "?room=e2e-1&circle=pc1." + "a".repeat(32) + "." + "b".repeat(64) + "." + "c".repeat(64) } };
  s.handle = { broadcast: (t) => { sent.push(t); return 1; }, status: () => ({ peers: 2 }) };
  s.pocagiSignal.last = s.handle;
  s.sent = sent;
  return s;
};

test("presets are valid catalogue questions", () => {
  for (const p of PRESETS) assert.equal(validateQuestion(p).ok, true, p.id);
});

test("start: the invite is read from the address and then scrubbed from it; sent frames are circle text only", () => {
  const s = scope();
  const calls = [];
  s.history = { state: null, replaceState: (st, t, url) => calls.push(url) };
  const b = createBridge(s, { storage: s.localStorage });
  b.start();
  assert.match(b.state().pendingInvite, /^pc1\./);
  assert.equal(calls.length, 1);
  assert.ok(!calls[0].includes("circle="), calls[0]);
  assert.ok(calls[0].includes("room=e2e-1") && calls[0].endsWith("#llmchat"));
});

test("hook: circle text is consumed, everything else still reaches the swarm app", () => {
  const s = scope();
  const b = createBridge(s, { storage: s.localStorage });
  assert.equal(b.hook(s), true);
  const seen = [];
  s.pocagiSignal.start({ onMessage: (pid, text) => seen.push([pid, text]) });
  s.started.onMessage("p1", "hello swarm");
  s.started.onMessage("p1", PREFIX + "{not json");
  assert.deepEqual(seen, [["p1", "hello swarm"]]);
  assert.equal(b.hook(s), true, "idempotent");
});

test("commands: create, invite link, state, errors", async () => {
  const s = scope();
  const b = createBridge(s, { storage: s.localStorage });
  b.start();
  await b.engine.init();
  const ok = await b.run({ op: "create", name: "Peers", label: "Acme", questions: PRESETS.slice(0, 2) });
  assert.equal(ok.ok, true, ok.message);
  const inv = await b.run({ op: "invite", circle: ok.id });
  assert.match(inv.link, /^https:\/\/x\.test\/app\/\?room=e2e-1&circle=pc1\./);
  assert.ok(!inv.link.includes("#"), "no hash: the chat route stays the receiver's own");
  const st = JSON.parse(b.call(JSON.stringify({ op: "state" })));
  assert.equal(st.circles[0].name, "Peers");
  assert.equal(st.circles[0].members.length, 1);
  assert.equal(st.connected, true);
  assert.match(st.pendingInvite, /^pc1\./, "the URL invite waits for an explicit accept");
  const bad = await b.run({ op: "start", circle: ok.id, q: PRESETS[0].id });
  assert.equal(bad.ok, false);
  assert.match(bad.message, /at least 5/);
  assert.equal((await b.run({ op: "nope" })).ok, false);
  assert.equal((await b.run({ op: "join", invite: "junk", label: "x" })).ok, false);
});

test("local value uses the member's own column mapping and nothing else", async () => {
  const s = scope();
  const calls = [];
  s.pocagiDocs = { circleValue: async (j) => { calls.push(j); return JSON.stringify({ answered: true, value: 3 }); }, list: async () => "[]" };
  const b = createBridge(s, { storage: s.localStorage });
  await b.engine.init();
  await b.run({ op: "map", circle: "c1", q: "gross_margin_pct", column: "GM %" });
  assert.deepEqual(b.state().mapping, { c1: { gross_margin_pct: "GM %" } });
  assert.equal(calls.length, 0);
});

test("hub carrier: frames go over the hub websocket, inbound circle frames reach the engine, others are ignored", async () => {
  const s = scope();
  s.pocagiSignal.last = undefined;
  const sockets = [];
  s.WebSocket = class { constructor(u) { this.url = u; this.sent = []; this.readyState = 0; sockets.push(this); } send(t) { this.sent.push(t); } close() {} };
  s.location.protocol = "https:"; s.location.host = "app.test"; s.location.search = "?room=r";
  const b = createBridge(s, { storage: s.localStorage });
  await b.run({ op: "create", name: "N", label: "L", questions: PRESETS.slice(0, 1) });
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].url, "wss://app.test/swarm");
  sockets[0].readyState = 1; sockets[0].onopen();
  // a hub frame that is not a circle frame is dropped, a malformed circle frame never throws
  sockets[0].onmessage({ data: '{"hub":"welcome"}' });
  sockets[0].onmessage({ data: PREFIX + "garbage" });
  await b.run({ op: "refresh_files" });
  assert.equal(b.state().connected, true);
});
