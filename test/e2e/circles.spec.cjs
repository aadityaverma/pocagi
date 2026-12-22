// Benchmarking circles, five browsers in a private room (`room=e2e-...`, from helpers.cjs; never the public room).
// Each page loads a small generated workbook (CSV) with a known mean, shares one column, and talks through the real swarm
// mesh via `globalThis.pocagiCircles` (src/circles_bridge.js). The owner creates the circle and invites, the others join,
// a round publishes the true mean; then one member leaves (4 members: refused, minimum 5) and a different organisation takes
// the seat (5 members, one swapped: refused by the churn rule). Circle traffic on the data channels is sealed: the test
// records every `[[circle]]` frame sent and checks that no question id or value appears in it.
const { test, expect } = require("@playwright/test");
const { ROOM, sleep, SwarmPeer } = require("./helpers.cjs");

let peers = [];
test.afterEach(async () => {
  for (const p of peers) await p.close().catch(() => {});
  peers = [];
});

const QUESTION = { id: "gross_margin_pct", label: "Gross margin (%)", column: "margin", stat: "mean", lo: 0, hi: 100, step: 0.1 };
// member i's margin rows average exactly 40 + 3 * i (six rows, so at least 3 stand behind the number)
const csvFor = (mean) => `region,margin,memo\n${[mean, mean, mean, mean + 1, mean - 1, mean].map((v, i) => `East,${v},secret-${i}`).join("\n")}\n`;

async function openPeer(browser, name, mean) {
  const p = await SwarmPeer.open(browser, name, { plan_first: "0", docs_embed: "0" });
  p.mean = mean;
  await p.page.evaluate(() => {
    window.__circleFrames = [];
    const orig = RTCDataChannel.prototype.send;
    RTCDataChannel.prototype.send = function (d) { if (typeof d === "string" && d.startsWith("[[circle]]")) window.__circleFrames.push(d); return orig.call(this, d); };
  });
  await p.page.waitForFunction(() => globalThis.pocagiCircles && globalThis.pocagiDocs?.add, null, { polling: 250 });
  const id = await p.page.evaluate(async (csv) => globalThis.pocagiDocs.add("margins.csv", new TextEncoder().encode(csv)), csvFor(mean));
  await p.page.waitForFunction(async () => JSON.parse(await pocagiDocs.list()).every((f) => f.stage === "ready"), null, { polling: 300, timeout: 60_000 });
  await p.page.evaluate(([i]) => pocagiDocs.setFlags(i, JSON.stringify({ shareAnswers: true, columns: ["margin"] })), [id]);
  return p;
}
const run = (p, cmd) => p.page.evaluate((c) => globalThis.pocagiCircles.run(c), cmd);
const state = (p) => p.page.evaluate(() => globalThis.pocagiCircles.state());
async function until(p, pred, timeout, what) {
  const end = Date.now() + timeout;
  let v;
  while (Date.now() < end) { v = await state(p); if (pred(v)) return v; await sleep(250); }
  throw new Error(`${p.name}: timeout waiting for ${what}; last: ${JSON.stringify(v)?.slice(0, 1500)}`);
}
const circleOf = (v) => v.circles[0];
async function meshUp(ps) {
  for (const p of ps) await p.waitSnap((s) => s.peers.length >= ps.length - 1, 90_000, "peer discovery");
}
async function admit(owner, circle, member, label) {
  const inv = (await run(owner, { op: "invite", circle })).invite;
  expect((await run(member, { op: "join", invite: inv, label })).ok).toBe(true);
  const v = await until(owner, (s) => circleOf(s).pending.some((x) => x.label === label), 60_000, `${label}'s request`);
  await run(owner, { op: "approve", circle, key: circleOf(v).pending.find((x) => x.label === label).key });
}

test("five organisations: the published mean is the true mean; 4 members and a swapped member are refused", async ({ browser }) => {
  test.setTimeout(600_000);
  expect(ROOM, "a private room, never the public one").toMatch(/^e2e-[0-9a-f]{12}$/);
  const means = [40, 43, 46, 49, 52];
  const ps = [];
  for (let i = 0; i < 5; i++) { const p = await openPeer(browser, `p${i + 1}`, means[i]); peers.push(p); ps.push(p); }
  await meshUp(ps);
  const [owner, ...others] = ps;

  const created = await run(owner, { op: "create", name: "Bakeries", label: "Org 1", questions: [QUESTION] });
  expect(created.ok, created.message).toBe(true);
  const circle = created.id;
  for (const [i, p] of others.entries()) await admit(owner, circle, p, `Org ${i + 2}`);
  for (const p of ps) await until(p, (s) => circleOf(s)?.status === "active" && circleOf(s).members.length === 5, 60_000, "5 members");

  // each member maps the question to its own column and the bridge reads it from its own workbook
  const started = await run(owner, { op: "start", circle, q: QUESTION.id });
  expect(started.ok, started.message).toBe(true);
  for (const p of ps) await until(p, (s) => ["done", "aborted"].includes(circleOf(s).round?.status), 120_000, "round finished");
  const truth = Math.round((means.reduce((a, b) => a + b, 0) / means.length) * 10) / 10;
  for (const p of ps) {
    const r = circleOf(await state(p)).round;
    expect(r.status, `${p.name}: ${r.reason}`).toBe("done");
    expect(r.result.value, p.name).toBe(truth);
    expect(r.result.answered).toBe(5);
  }

  // nothing readable crossed the data channels
  for (const p of ps) {
    const frames = await p.page.evaluate(() => window.__circleFrames);
    expect(frames.length, `${p.name} sent circle frames`).toBeGreaterThan(0);
    for (const f of frames) { expect(f).not.toContain("gross_margin"); expect(f).not.toContain("margin"); expect(f).not.toMatch(/"(value|v|q)":/); }
  }

  // one member leaves: 4 members cannot run it (minimum 5)
  const leaver = ps[4];
  expect((await run(leaver, { op: "leave", circle })).ok).toBe(true);
  await until(owner, (s) => circleOf(s).members.length === 4, 60_000, "owner sees 4 members");
  const four = await run(owner, { op: "start", circle, q: QUESTION.id });
  expect(four.ok).toBe(false);
  expect(four.message).toMatch(/at least 5/);

  // another organisation takes the seat: five again, but one member swapped from the last round: refused
  await leaver.close();
  peers = peers.filter((x) => x !== leaver);
  const newcomer = await openPeer(browser, "p6", 55);
  peers.push(newcomer);
  await meshUp([...ps.slice(0, 4), newcomer]);
  await admit(owner, circle, newcomer, "Org 6");
  await until(owner, (s) => circleOf(s).members.length === 5, 60_000, "owner sees 5 members again");
  const swapped = await run(owner, { op: "start", circle, q: QUESTION.id });
  expect(swapped.ok).toBe(false);
  expect(swapped.message).toMatch(/changed too little/);
  // and the earlier result is still the only one published
  expect(circleOf(await state(owner)).results.length).toBe(1);
});
