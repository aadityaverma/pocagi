// The on-chain rail in real browsers (specs/P1-chain-rail.md): a buyer deposits on pay.html, the swarm answers and is
// paid by signature, the seller locks and claims on pay.html, and the money is read back from the chain.
// The chain is a throwaway Anvil on loopback; the "wallet" forwards to its unlocked test accounts.
// Needs `npm ci` in contracts/.
const fs = require("node:fs");
const path = require("node:path");
const { test, expect } = require("@playwright/test");
const { sleep, SwarmPeer, LIVE, origin } = require("./helpers.cjs");

const CONTRACTS = path.join(__dirname, "..", "..", "contracts");
test.skip(!!LIVE || !fs.existsSync(path.join(CONTRACTS, "node_modules")), "local only, with contracts/ installed");

let chain, peers = [];
test.afterEach(async () => {
  for (const p of peers) await p.close().catch(() => {});
  peers = [];
  chain?.stop();
});

test("deposit, paid answer, lock and claim, all from the browser", async ({ browser }, info) => {
  test.setTimeout(240_000);
  const { startChain } = await import(path.join(CONTRACTS, "test", "chain.mjs"));
  chain = await startChain();
  const token = await chain.deploy("TestCredit"), contract = await chain.deploy("PocagiTabs", token);
  const bal = async (a) => Number((await chain.read(token, "balanceOf(address)", a))[0]);
  const [, buyer, seller] = chain.accounts;

  const pay = {}; // pay.html of each peer, same browser context as its swarm page
  const setUp = (name, account) => async (context) => {
    await context.exposeFunction("__eth", (m, p) => (m === "eth_requestAccounts" || m === "eth_accounts" ? [account] : chain.rpc(m, p)));
    await context.addInitScript(() => { window.ethereum = { request: ({ method, params }) => window.__eth(method, params) }; });
    const page = (pay[name] = await context.newPage());
    page.on("pageerror", (e) => { throw e; });
    await page.goto(`${origin(name)}/pay.html`);
    await page.fill("#rpc", chain.url);
    await page.fill("#contract", contract);
    await page.fill("#token", token);
    await page.selectOption("#chain", "31337");
    await page.click("text=Save");
    await page.click("#connect");
    await expect(page.locator("#msg")).toHaveText("Connecting: done.");
    if (account !== buyer) return;
    await page.click("#mint");
    await expect(page.locator("#msg")).toHaveText("Getting test credits: done.", { timeout: 15_000 });
    await page.click("#deposit");
    await expect(page.locator("#msg")).toHaveText("Depositing (two approvals): done.", { timeout: 15_000 });
    await expect(page.locator("#spendable")).toHaveText("100");
  };

  const base = { plan_first: "0", paid: "1" };
  const b = await SwarmPeer.open(browser, "p2", { ...base, sell: "200", tok_per_s: "10" }, { route: setUp("p2", seller) });
  peers.push(b);
  const a = await SwarmPeer.open(browser, "p1", { ...base, priority: "1", max_price: "5000" }, { route: setUp("p1", buyer) });
  peers.push(a);
  const state = (p) => p.page.evaluate(() => globalThis.pocagiBilling.state());
  expect((await state(a)).rail, "the app uses the chain rail, not mock credits").toMatch(/^evm-31337-/);

  await a.waitSnap((s) => s.peers.some((p) => p.id === b.id && p.lane === "priority"), 90_000, "the buyer saw the seller");
  await a.submit("priority " + "lorem ipsum dolor sit amet ".repeat(11));
  await a.waitSnap((s) => s.merged.length > 0, 90_000, "the paid answer");
  const sa = await a.waitSnap((s) => s.paid && s.paid.spent_mc > 0, 30_000, "the buyer settled");
  const sb = await b.waitSnap((s) => s.paid && s.paid.earned_mc > 0, 30_000, "the seller was credited");
  expect(sb.paid.earned_mc).toBe(sa.paid.spent_mc);

  const page = pay.p2;
  await page.click("#refresh");
  await page.click("text=Lock on-chain");
  await expect(page.locator("#msg")).toHaveText("Locking the tab: done.", { timeout: 15_000 });
  await info.attach("seller", { body: await page.screenshot({ fullPage: true, path: process.env.SHOT_DIR && `${process.env.SHOT_DIR}/seller.png` }), contentType: "image/png" });
  await page.click("#sell button:has-text('Claim')");
  await expect(page.locator("#msg")).toHaveText("Claiming: done.", { timeout: 15_000 });
  expect(await bal(seller), "the seller's wallet holds exactly what the buyer agreed to").toBe(sa.paid.spent_mc);

  await pay.p1.click("#refresh");
  await expect(pay.p1.locator("#buy")).toContainText("locked on-chain");
  await pay.p1.screenshot({ fullPage: true, path: process.env.SHOT_DIR && `${process.env.SHOT_DIR}/buyer.png` });
  await sleep(200);
});

test("without set-up the page keeps mock credits and never loads the signing code", async ({ browser }) => {
  const seen = [];
  const p = await SwarmPeer.open(browser, "p3", { plan_first: "0", paid: "1" }, { route: async (c) => { c.on("request", (r) => seen.push(r.url())); } });
  peers.push(p);
  expect((await p.page.evaluate(() => globalThis.pocagiBilling.state())).rail).toBeUndefined();
  expect(seen.some((u) => u.includes("chain_bridge.js"))).toBe(false);
});
