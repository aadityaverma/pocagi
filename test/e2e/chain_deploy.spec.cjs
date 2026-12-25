// The contract deploy page (contracts/deploy) in a real browser, on a throwaway Anvil on loopback. The "wallet"
// forwards to Anvil's unlocked test accounts. Needs `npm ci` in contracts/.
const fs = require("node:fs");
const path = require("node:path");
const { test, expect } = require("@playwright/test");
const { LIVE } = require("./helpers.cjs");

const CONTRACTS = path.join(__dirname, "..", "..", "contracts");
test.skip(!!LIVE || !fs.existsSync(path.join(CONTRACTS, "node_modules")), "local only, with contracts/ installed");

let chain, server;
test.beforeEach(async () => {
  chain = await (await import(path.join(CONTRACTS, "test", "chain.mjs"))).startChain();
  server = await (await import(path.join(CONTRACTS, "deploy", "serve.mjs"))).startServer();
});
test.afterEach(() => { server?.stop(); chain?.stop(); });

async function open(browser, answer = (m, p) => chain.rpc(m, p)) {
  const context = await browser.newContext(), errors = [];
  await context.exposeFunction("__eth", async (m, p) => {
    try { return { ok: await (m === "eth_requestAccounts" || m === "eth_accounts" ? [chain.accounts[1]] : answer(m, p)) }; } catch (e) { return { code: e.code, message: e.message }; }
  });
  await context.addInitScript(() => {
    window.ethereum = { request: async ({ method, params }) => { const r = await window.__eth(method, params); if ("ok" in r) return r.ok; throw Object.assign(new Error(r.message), { code: r.code }); } };
  });
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error" && !/favicon/.test(m.text() + m.location().url)) errors.push(m.text()); });
  await page.goto(server.url);
  return { page, errors, close: () => context.close() };
}

test("deploys both contracts after one was declined, and shows the values for pay.html", async ({ browser }) => {
  let sends = 0;
  const { page, errors, close } = await open(browser, (m, p) => {
    if (m === "eth_sendTransaction" && ++sends === 2) throw Object.assign(new Error("User rejected"), { code: 4001 });
    return chain.rpc(m, p);
  });
  await expect(page.locator("#chain")).toHaveValue("84532");
  await expect(page.locator("#deploy")).toBeDisabled();
  await page.selectOption("#chain", "31337");
  await page.click("#connect");
  await expect(page.locator("#msg")).toHaveText("Connected.");
  await page.click("#deploy");
  await expect(page.locator("#msg")).toHaveText("You declined that one in the wallet, so it was not sent. Press Deploy to continue.", { timeout: 15_000 });
  await expect(page.locator("#done")).toBeHidden();
  await expect(page.locator("#reset")).toBeVisible();
  await page.click("#deploy");
  await expect(page.locator("#msg")).toHaveText("Both contracts are deployed, and their code matches this build.", { timeout: 15_000 });
  expect(sends, "the first contract was not deployed twice").toBe(3);
  const contract = await page.locator("#contract").textContent(), token = await page.locator("#token").textContent();
  expect((await chain.read(contract, "token()"))[0]).toBe(BigInt(token));
  await page.screenshot({ fullPage: true, path: process.env.SHOT_DIR && `${process.env.SHOT_DIR}/deploy.png` });
  expect(errors).toEqual([]);
  await close();
});

test("a wallet on a real network is refused before anything is signed", async ({ browser }) => {
  const seen = [];
  const { page, close } = await open(browser, (m) => { seen.push(m); return m === "eth_chainId" ? "0x2105" : null; });
  await page.click("#connect");
  await expect(page.locator("#msg")).toContainText("switch the wallet to Base Sepolia");
  await expect(page.locator("#deploy")).toBeDisabled();
  expect(seen).not.toContain("eth_sendTransaction");
  await close();
});
