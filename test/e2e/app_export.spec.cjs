// Sheet -> app (lane A4) in a real browser: open the loan EMI sample, build a Live app with the interest rate as the
// input and the EMI as the output, download the HTML, open that file in a fresh page with the network blocked, change
// the input and check the output moves and equals the workbook engine. Then a Snapshot of the same sheet.
//
//   PW_PREFIX=$HOME/pocagi-wt/.pw E2E_CHANNEL=chrome POCAGI_ROOT=$PWD/web_demo E2E_PORT=8831 \
//     ~/egui-wt/heavy-locked.sh bash test/e2e/run.sh test/e2e/app_export.spec.cjs
//
// The app is an egui canvas, so the dialog is driven with window.__landingCmd (sample) and window.__appCmd (the same
// code as the clicks: open, input:, output:, mode:, approve:all, confirm, build, export) and read back from window.__app.
const { test, expect } = require("@playwright/test");
const fs = require("node:fs");
const path = require("node:path");
const { DocsPage, sleep } = require("./helpers.cjs");

const SHOTS = process.env.APP_SHOTS || "/private/tmp/claude-501/s/836710816655/scratchpad";
const SAMPLE = path.join(__dirname, "..", "..", "samples", "loan_emi_schedule.xlsx");
const VIEWPORT = { width: 1200, height: 900 };

let closers = [];
test.afterEach(async () => { for (const c of closers) await c.close().catch(() => {}); closers = []; });

const state = (page) => page.evaluate(() => { try { return JSON.parse(window.__app || "null"); } catch { return null; } });
const until = async (page, pred, what, timeout = 30_000) => {
  const end = Date.now() + timeout;
  let last = null;
  while (Date.now() < end) {
    last = await state(page);
    if (last && pred(last)) return last;
    await sleep(150);
  }
  throw new Error(`${what}; last: ${JSON.stringify(last)?.slice(0, 900)}`);
};
/** One hook command per frame: wait until the app has taken it. */
const cmd = async (page, c) => {
  await page.evaluate((x) => { window.__appCmd = x; }, c);
  await page.waitForFunction(() => window.__appCmd === null || window.__appCmd === undefined, null, { timeout: 10_000, polling: 100 });
  await sleep(200);
};
const settled = (s) => s.open && !s.suggesting && !s.previewing && !s.building;

async function openLoan(browser) {
  const context = await browser.newContext({ viewport: VIEWPORT });
  closers.push(context);
  const d = await DocsPage.open(browser, { context, hash: "" });
  await d.page.waitForFunction(() => window.__anchor === "home", null, { timeout: 30_000, polling: 150 });
  await d.page.evaluate(() => { window.__landingCmd = "sample:2"; }); // Loan EMI schedule
  await d.page.waitForFunction(() => window.__anchor === "llmchat", null, { timeout: 30_000, polling: 150 });
  await d.waitReady(1, 90_000);
  await sleep(1500);
  await cmd(d.page, "open");
  const s = await until(d.page, (x) => settled(x) && x.inputs.length > 0 && x.outputs.length > 0, "the dialog never listed candidates");
  return { d, s };
}

/** The workbook engine's answer, computed in node from the same sample file. */
async function engine(set, watch) {
  const { parseWorkbook } = await import("../../src/docs/ingest/xlsx.js");
  const { buildGraph, whatIf, recalc } = await import("../../src/docs/formula/index.js");
  const parsed = await parseWorkbook(new Uint8Array(fs.readFileSync(SAMPLE)), "loan_emi_schedule.xlsx");
  const g0 = buildGraph(parsed.workbook);
  const g = { ...g0, vals: new Map([...g0.vals, ...recalc(g0)._vals]) }; // the sample ships without saved values
  const r = whatIf(g, { set, watch }).after;
  return watch.map((w) => r[w].v);
}
const fmt2 = (x) => x.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Open an exported file in a brand new, offline context; collect every request it makes. */
async function openOffline(browser, file) {
  const context = await browser.newContext({ viewport: VIEWPORT, offline: true });
  closers.push(context);
  const requests = [];
  await context.route(/^(https?|wss?):/, (route) => { requests.push(route.request().url()); route.abort(); });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("request", (r) => { if (!r.url().startsWith("file:") && !r.url().startsWith("data:")) requests.push(r.url()); });
  await page.goto("file://" + file);
  await page.waitForFunction(() => document.getElementById("root")?.getAttribute("data-state"), null, { timeout: 15_000 });
  return { page, requests, errors };
}
const vals = (page) => page.locator(".app .val").allTextContents();

test("Live: build with rate as input and EMI as output, export, open offline, change the rate, match the engine", async ({ browser }, testInfo) => {
  const { d, s } = await openLoan(browser);
  // the candidates are what feeds formulas: rate first, EMI among the labelled formulas
  expect(s.inputs.slice(0, 3).map((i) => i.cell)).toEqual(["Inputs!B2", "Inputs!B1", "Inputs!B3"]);
  expect(s.outputs.map((o) => o.cell)).toContain("Inputs!B4");
  await cmd(d.page, "input:Inputs!B2|Interest rate|0.01|0.2|0.0005");
  await cmd(d.page, "output:Inputs!B4|Monthly EMI");
  const prev = await until(d.page, (x) => settled(x) && x.constants && x.constants.length, "no preview of the slice");
  // Live embeds typed-in values: they are listed, and nothing builds until each is approved and the list is confirmed
  expect(prev.constants.sort()).toEqual(["Inputs!B1", "Inputs!B3"]);
  expect(prev.needsApproval.sort()).toEqual(["Inputs!B1", "Inputs!B3"]);
  expect(prev.canBuild).toBe(false);
  await cmd(d.page, "build");
  await sleep(800);
  expect((await state(d.page)).built).toBe(false);
  await d.page.screenshot({ path: `${SHOTS}/app_export_dialog_unapproved.png` });
  await cmd(d.page, "approve:all");
  await until(d.page, (x) => settled(x) && x.needsApproval.length === 0, "approvals did not settle");
  await cmd(d.page, "build");
  await sleep(800);
  expect((await state(d.page)).built, "the confirmation is still missing").toBe(false);
  await cmd(d.page, "confirm");
  const ready = await until(d.page, (x) => settled(x) && x.canBuild, "build never became possible");
  expect(ready.previewErrors).toEqual([]);
  await d.page.screenshot({ path: `${SHOTS}/app_export_dialog_ready.png` });
  await cmd(d.page, "build");
  const built = await until(d.page, (x) => x.built, "the app was never built");
  expect(built.htmlBytes).toBeGreaterThan(10_000);
  expect(built.htmlBytes).toBeLessThan(80_000);
  testInfo.annotations.push({ type: "live loan app HTML bytes", description: String(built.htmlBytes) });
  console.log(`live loan app HTML: ${built.htmlBytes} bytes`);

  const [download] = await Promise.all([d.page.waitForEvent("download"), cmd(d.page, "export")]);
  expect(download.suggestedFilename()).toMatch(/^pocagi-app-\d{4}-\d{2}-\d{2}\.html$/);
  const file = testInfo.outputPath("loan_app.html");
  fs.copyFileSync(await download.path(), file);
  const html = fs.readFileSync(file, "utf8");
  expect(html).toContain("Content-Security-Policy");
  expect(html).toContain("connect-src 'none'");
  for (const bad of ["fetch(", "XMLHttpRequest", "WebSocket", "import(", "eval(", "new Function"]) expect(html, bad).not.toContain(bad);
  // nothing from outside the slice: no schedule, no other labels, no sheet names
  for (const word of ["Schedule", "Opening balance", "Total interest", "Annual interest rate", "Inputs"]) expect(html, word).not.toContain(word);
  expect(html).toContain("-PMT(B2/12,B3,B1)");

  const o = await openOffline(browser, file);
  expect(await o.page.locator("#root").getAttribute("data-state")).toBe("valid");
  expect(await o.page.locator("#root").textContent()).toContain("Signature valid");
  const start = await vals(o.page);
  expect(start).toHaveLength(1);
  const [emi0] = await engine({}, ["Inputs!B4"]);
  expect(start[0]).toBe(fmt2(emi0));
  await o.page.screenshot({ path: `${SHOTS}/app_export_live_open.png` });
  for (const rate of [0.07, 0.125, 0.0333]) {
    const num = o.page.locator('.app input[type="number"]');
    await num.fill(String(rate));
    await num.dispatchEvent("change");
    const [want] = await engine({ "Inputs!B2": rate }, ["Inputs!B4"]);
    await expect.poll(async () => (await vals(o.page))[0], { timeout: 5_000 }).toBe(fmt2(want));
    expect((await vals(o.page))[0]).not.toBe(start[0]);
  }
  // the slider drives it too
  await o.page.locator('.app input[type="range"]').evaluate((el) => { el.value = "0.1"; el.dispatchEvent(new Event("input")); });
  const [w10] = await engine({ "Inputs!B2": 0.1 }, ["Inputs!B4"]);
  await expect.poll(async () => (await vals(o.page))[0]).toBe(fmt2(w10));
  await o.page.screenshot({ path: `${SHOTS}/app_export_live_changed.png` });
  expect(o.requests.filter((u) => !u.startsWith("file:"))).toEqual([]);
  expect(o.errors).toEqual([]);

  // a changed byte in the file: the signature fails and the app does not start
  const bad = testInfo.outputPath("loan_app_tampered.html");
  fs.writeFileSync(bad, html.replace("-PMT(B2/12,B3,B1)", "-PMT(B2/12,B3,B1)*2"));
  const t = await openOffline(browser, bad);
  expect(await t.page.locator("#root").getAttribute("data-state")).toBe("bad");
  expect(await t.page.locator(".app").count()).toBe(0);
});

test("Snapshot: the size is shown before building, the file is tiny, and values snap to the nearest precomputed step", async ({ browser }, testInfo) => {
  const { d } = await openLoan(browser);
  await cmd(d.page, "mode:snapshot");
  await cmd(d.page, "input:Inputs!B2|Interest rate|0.06|0.12|0.005");
  await cmd(d.page, "output:Inputs!B4|Monthly EMI");
  const prev = await until(d.page, (x) => settled(x) && x.mode === "snapshot" && x.estimateBytes, "no size estimate");
  expect(prev.snapshot).toBe(13 * 1 * 8); // 13 points x 1 output x 8 bytes, shown before building
  expect(prev.estimateBytes).toBeLessThan(25_000);
  // M2: a Snapshot grid is computed from the typed-in cells and can reveal one, so they need the same approval as Live
  expect(prev.canBuild, "typed-in cells behind the grid are not approved yet").toBe(false);
  expect(prev.needsApproval.sort()).toEqual(["Inputs!B1", "Inputs!B3"]);
  await cmd(d.page, "approve:all");
  await cmd(d.page, "confirm");
  await until(d.page, (x) => settled(x) && x.needsApproval.length === 0 && x.canBuild, "approving the typed-in cells did not enable Build");
  await d.page.screenshot({ path: `${SHOTS}/app_export_snapshot_dialog.png` });
  // an oversize grid is refused with the reason, before anything is built
  await cmd(d.page, "input:Inputs!B2|Interest rate|0.0001|0.5|0.00001");
  const over = await until(d.page, (x) => settled(x) && !x.canBuild, "the oversize grid was not blocked");
  expect(over.snapshot, "49,991 combinations, over the 20,000 limit, still shown").toBe(49_991 * 8);
  await cmd(d.page, "input:Inputs!B2|Interest rate|0.06|0.12|0.005");
  await until(d.page, (x) => settled(x) && x.canBuild, "the grid did not recover");
  await cmd(d.page, "build");
  const built = await until(d.page, (x) => x.built, "the snapshot was never built");
  expect(built.htmlBytes).toBeLessThan(25_000);
  const [download] = await Promise.all([d.page.waitForEvent("download"), cmd(d.page, "export")]);
  const file = testInfo.outputPath("loan_snapshot.html");
  fs.copyFileSync(await download.path(), file);
  const html = fs.readFileSync(file, "utf8");
  expect(html).not.toContain("functionsIn"); // no evaluator in a Snapshot file
  expect(html).not.toContain("PMT");
  const o = await openOffline(browser, file);
  expect(await o.page.locator("#root").getAttribute("data-state")).toBe("valid");
  expect(await o.page.locator("#root").textContent()).toContain("Snapshot: nearest precomputed value");
  const num = o.page.locator('.app input[type="number"]');
  await num.fill("0.0724");
  await num.dispatchEvent("change");
  const [want] = await engine({ "Inputs!B2": 0.07 }, ["Inputs!B4"]); // 0.0724 snaps to the 0.07 step
  await expect.poll(async () => (await vals(o.page))[0]).toBe(fmt2(want));
  expect(await num.inputValue()).toBe("0.07");
  expect(o.requests.filter((u) => !u.startsWith("file:"))).toEqual([]);
  expect(o.errors).toEqual([]);
});
