// The spreadsheet-first landing (lane A5) in a real browser.
//
//   PW_PREFIX=$HOME/pocagi-wt/.pw E2E_CHANNEL=chrome POCAGI_ROOT=$PWD/web_demo \
//     ~/egui-wt/heavy-locked.sh bash test/e2e/run.sh test/e2e/landing.spec.cjs
//
// The app is an egui canvas. State is read from `window.__anchor` (the selected tab, written by
// the app each frame) and `pocagiDocs.list()`; the sample button is driven through the
// `window.__landingCmd = "sample:N"` hook (same code path as clicking "Try a sample").
const { test, expect } = require("@playwright/test");
const { DocsPage, sleep } = require("./helpers.cjs");

const SHOTS = process.env.LANDING_SHOTS || "/private/tmp/claude-501/s/836710816655/scratchpad";
let pages = [];
test.afterEach(async () => {
  for (const p of pages) await p.close();
  pages = [];
});
const open = async (browser, opts) => {
  const d = await DocsPage.open(browser, opts);
  pages.push(d);
  return d;
};
const anchor = (d) => d.page.evaluate(() => window.__anchor);
const waitAnchor = async (d, want, timeout = 15_000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if ((await anchor(d)) === want) return;
    await sleep(150);
  }
  throw new Error(`anchor is ${await anchor(d)}, wanted ${want}`);
};

test("no hash: the landing is the first screen, the meter reads 0 B", async ({ browser }) => {
  const d = await open(browser, { hash: "" });
  await waitAnchor(d, "home");
  expect(await d.page.evaluate(() => pocagiMeter.snapshot().files.sent)).toBe(0);
  await d.page.screenshot({ path: `${SHOTS}/landing_home.png` });
});

test("a sample reaches ready in Documents and the app opens the LLM Chat", async ({ browser }) => {
  const d = await open(browser, { hash: "" });
  await waitAnchor(d, "home");
  await d.page.evaluate(() => { window.__landingCmd = "sample:0"; });
  await waitAnchor(d, "llmchat");
  const list = await d.waitReady(1, 90_000);
  expect(list[0].name).toBe("gst_invoice_register.xlsx");
  expect(list[0].kind).toBe("xlsx");
  expect(list[0].workbook.formulas).toBeGreaterThan(50);
  expect(await d.page.evaluate(() => pocagiMeter.snapshot().files.sent)).toBe(0);
  await sleep(800);
  await d.page.screenshot({ path: `${SHOTS}/landing_after_sample.png` });
});

test("a file dropped on the landing is added to Documents", async ({ browser }) => {
  const d = await open(browser, { hash: "" });
  await waitAnchor(d, "home");
  await d.drop([{ name: "stock.csv", buffer: Buffer.from("region,units\nNorth,10\nSouth,4\n") }]);
  await waitAnchor(d, "llmchat");
  const list = await d.waitReady(1, 60_000);
  expect(list[0].name).toBe("stock.csv");
});

test("#LlmChat, #swarm, ?anchor=cv and #demo deep links still open their tabs", async ({ browser }) => {
  for (const [url, want] of [["#LlmChat", "llmchat"], ["#swarm", "swarm"], ["#demo", "demo"], ["#home", "home"]]) {
    const d = await open(browser, { hash: url });
    await waitAnchor(d, want);
  }
  const d = await open(browser, { hash: "", params: { anchor: "cv" } });
  await waitAnchor(d, "cv");
});
