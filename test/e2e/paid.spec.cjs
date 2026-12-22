// Paid Priority lane, Stage 1 (mock credits), three browsers in a private room (`room=e2e-...`, from
// helpers.cjs; never the public room). A buys Priority, B sells it, C is a plain Free peer with no
// `paid=1`. All state is read from the `#snap=` hash and from the mock wallet (`pocagiBilling.state()`).
const { test, expect } = require("@playwright/test");
const { ROOM, sleep, SwarmPeer } = require("./helpers.cjs");

let peers = [];
test.afterEach(async () => {
  for (const p of peers) await p.close().catch(() => {});
  peers = [];
});
const track = (p) => (peers.push(p), p);

const PRICE = 2000; // millicredits per 1000 tokens (2 credits): large enough to see in a short answer
const wallet = (p) => p.page.evaluate(() => globalThis.pocagiBilling.state());

test("three peers: A buys Priority from B, A's debit equals B's credit, and a Free peer without paid=1 still works", async ({ browser }) => {
  test.setTimeout(300_000);
  expect(ROOM, "a private room, never the public one").toMatch(/^e2e-[0-9a-f]{12}$/);
  const base = { plan_first: "0" };
  const a = track(await SwarmPeer.open(browser, "p1", { ...base, paid: "1", priority: "1", max_price: "5000" }));
  const b = track(await SwarmPeer.open(browser, "p2", { ...base, paid: "1", sell: String(PRICE), tok_per_s: "3" }));
  const c = track(await SwarmPeer.open(browser, "p3", base)); // no paid=1: a plain Free peer

  // A sees that B (and only B) advertises Priority
  const s0 = await a.waitSnap((s) => s.peers.some((p) => p.id === b.id && p.lane === "priority") && s.peers.some((p) => p.id === c.id), 90_000, "A saw B's Priority advert and C");
  expect(s0.peers.find((p) => p.id === c.id).lane, "the plain peer advertises Free").toBe("free");
  expect(s0.paid, "A has the paid lane on").toBeTruthy();
  expect((await c.waitSnap((s) => s.has_agent)).paid, "C does not (no paid=1)").toBeNull();

  const w0 = { a: await wallet(a), b: await wallet(b) };
  expect(w0.a.balance_mc, "a fresh wallet starts at 1000 credits").toBe(1_000_000);

  // a Priority task: ~300 characters of answer, so a receipt at a 64-token boundary and a last one
  const text = "priority " + "lorem ipsum dolor sit amet ".repeat(11); // the canned model streams "[stub] " plus this text back
  await a.submit(text);
  const done = await a.waitSnap((s) => s.merged.length > 0, 90_000, "A's Priority task merged");
  await sleep(6_000); // the last receipt and the settlement arrive after the Result

  const sa = await a.waitSnap((s) => s.paid && s.paid.spent_mc > 0, 30_000, "A settled");
  const sb = await b.waitSnap((s) => s.paid && s.paid.earned_mc > 0, 30_000, "B credited");
  expect(sa.paid.spent_mc, "A's debit equals B's credit").toBe(sb.paid.earned_mc);
  expect(sb.paid.served_priority).toBeGreaterThanOrEqual(1);
  const w1 = { a: await wallet(a), b: await wallet(b) };
  expect(w0.a.balance_mc - w1.a.balance_mc, "A's wallet fell by exactly that").toBe(sa.paid.spent_mc);
  expect(w1.b.balance_mc - w0.b.balance_mc, "B's wallet rose by exactly that").toBe(sb.paid.earned_mc);
  expect(w1.a.held_mc, "nothing is left on hold").toBe(0);
  const node = done.tree.find((n) => n.task_id === n.root_id);
  expect(b.id, "the answer came from the Priority seller, not the Free peer").toMatch(new RegExp("^" + node.assignee));

  // the Free peer (no paid=1) still asks and is answered; nobody is charged for Free
  const aBefore = (await wallet(a)).balance_mc;
  await c.submit("free hello");
  await c.waitSnap((s) => s.merged.length > 0, 90_000, "C's Free task answered");
  await sleep(1_500);
  expect((await wallet(a)).balance_mc, "Free costs nothing").toBe(aBefore);
  expect((await wallet(b)).earned_mc, "and earns nothing").toBe(sb.paid.earned_mc);
  expect((await c.snap()).paid).toBeNull();
});
