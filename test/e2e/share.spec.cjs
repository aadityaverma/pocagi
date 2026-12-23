// Share the analysis (lane A2-ui) in a real browser: ask a document question on a sample workbook, open the Share
// dialog, publish an encrypted copy to the (test-only, in-memory) blob endpoint, open the link in a fresh browser
// context and check the viewer; a tampered blob and a broken link show their errors; nothing from the source sheet's
// rows is in the decrypted blob.
//
//   PW_PREFIX=$HOME/pocagi-wt/.pw E2E_CHANNEL=chrome POCAGI_ROOT=$PWD/web_demo \
//     ~/egui-wt/heavy-locked.sh bash test/e2e/run.sh test/e2e/share.spec.cjs
//
// The app is an egui canvas, so state is read from the mirrors it writes: window.__share (the dialog),
// window.__shareView (the viewer); and driven with the hooks window.__landingCmd / window.__shareCmd, which run the
// same code as clicking the sample / "Share…" / Publish / Download HTML.
const { test, expect } = require("@playwright/test");
const fs = require("node:fs");
const path = require("node:path");
const { DocsPage, sleep } = require("./helpers.cjs");
const { createBlobStore } = require("./share_blob.cjs");

const SHOTS = process.env.SHARE_SHOTS || "/private/tmp/claude-501/s/836710816655/scratchpad";
const SAMPLE = path.join(__dirname, "..", "..", "samples", "gst_invoice_register.xlsx");
const VIEWPORT = { width: 1200, height: 800 };

let closers = [];
test.afterEach(async () => { for (const c of closers) await c.close().catch(() => {}); closers = []; });

const until = async (page, name, pred, timeout = 30_000) => {
  const end = Date.now() + timeout;
  let last = null;
  while (Date.now() < end) {
    last = await page.evaluate((n) => { try { return JSON.parse(window[n] || "null"); } catch { return null; } }, name);
    if (last && pred(last)) return last;
    await sleep(150);
  }
  throw new Error(`${name} never matched; last: ${JSON.stringify(last)?.slice(0, 600)}`);
};

async function newContext(browser, store, opts) {
  const context = await browser.newContext({ viewport: VIEWPORT });
  closers.push(context);
  await store.install(context, opts);
  return context;
}

/** Sample workbook -> a data answer -> the Share dialog with a ready preview. */
async function answerAndPreview(browser, store) {
  const context = await newContext(browser, store);
  const d = await DocsPage.open(browser, { context, hash: "" });
  await d.page.waitForFunction(() => window.__anchor === "home", null, { timeout: 30_000, polling: 150 });
  await d.page.evaluate(() => { window.__landingCmd = "sample:0"; });
  await d.page.waitForFunction(() => window.__anchor === "llmchat", null, { timeout: 30_000, polling: 150 });
  await d.waitReady(1, 90_000);
  await sleep(1500);
  const mark = (await d.log()).length;
  await d.ask("total tax by state");
  await d.waitAnswer(mark, 60_000);
  await sleep(1500);
  await d.page.evaluate(() => { window.__shareCmd = "open"; });
  const dlg = await until(d.page, "__share", (s) => s.open && !s.building && (s.text || s.errors.length), 30_000);
  return { d, dlg };
}

const sealing = () => import("../../src/share/seal.js");

test("publish an encrypted copy, open it in a fresh context, tamper with it", async ({ browser }, testInfo) => {
  const store = createBlobStore();
  const { d, dlg } = await answerAndPreview(browser, store);
  expect(dlg.errors, "preview errors").toEqual([]);
  expect(dlg.text).toContain("total tax by state");
  expect(dlg.summary).toMatch(/0 rows, file name hidden/);
  await d.page.screenshot({ path: `${SHOTS}/share_dialog.png` });

  // nothing has been written to the server before Publish
  expect(store.blobs.size).toBe(0);
  await d.page.evaluate(() => { window.__shareCmd = "publish:server"; });
  const pub = await until(d.page, "__share", (s) => s.link || s.errors.length, 30_000);
  expect(pub.errors).toEqual([]);
  expect(pub.link).toMatch(/#share=s1\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/);
  expect(store.blobs.size).toBe(1);
  expect(await d.page.evaluate(() => pocagiMeter.snapshot().files.sent)).toBeGreaterThan(0);
  await d.page.screenshot({ path: `${SHOTS}/share_published.png` });

  // ---- leak scan: decrypt the stored blob in Node, compare with the source workbook's raw cells
  const { parseLink, openBlob } = await sealing();
  const link = pub.link;
  const p = parseLink(link);
  const [id, rec] = store.only();
  expect(p.id).toBe(id);
  const env = await openBlob(new Uint8Array(rec.bytes), p.key);
  const text = JSON.stringify(env);
  // The leak scans read only what the share says: the signature, key, timestamp and build stamp are random or
  // build-dependent digits that would match a sheet number by chance (~4% of runs for pk+sig alone).
  const { pk: _pk, sig: _sig, createdAt: _at, app: _app, ...said } = env;
  const content = JSON.stringify(said);
  const { parseWorkbook } = await import("../../src/docs/ingest/xlsx.js");
  const parsed = await parseWorkbook(new Uint8Array(fs.readFileSync(SAMPLE)), "gst_invoice_register.xlsx");
  const cells = parsed.workbook.sheets.flatMap((s) => s.cells);
  // data cells only: column headers (row 1) are labels the share may name
  const rawStrings = new Set(cells.filter((c) => c.t === "string" && c.v.length > 3 && !/^[A-Z]+1$/.test(c.a)).map((c) => c.v));
  // group labels the share may carry (State column of >= 3 rows) are allowed; everything else string-valued is not
  const groups = env.nodes.filter((n) => n.type === "table").flatMap((n) => n.rows.map((r) => r[0]));
  expect(groups.length, "the share has group rows").toBeGreaterThan(0);
  const leaked = [...rawStrings].filter((s) => content.includes(s) && !groups.includes(s) && !["Group", "Value"].includes(s));
  expect(leaked, "raw cell strings found in the shared blob").toEqual([]);
  expect(text).not.toContain("gst_invoice_register");
  expect(text).not.toContain("Invoices!");
  const rawNums = cells.filter((c) => c.t === "number" && Math.abs(c.v) >= 1000).map((c) => c.v);
  // whole numbers only: 1620 inside 21620 or a.1620 is not that cell
  const plain = content.replace(/(\d),(?=\d{3}\b)/g, "$1");
  const numLeaks = rawNums.filter((n) => new RegExp(`(?<![\\d.])${String(n).replace(".", "\\.")}(?![\\d])`).test(plain));
  const aggregates = new Set((content.match(/[\d,]{5,}/g) || []).map((x) => x.replace(/,/g, "")));
  expect(numLeaks.filter((n) => !aggregates.has(String(n))), "raw numbers in the blob").toEqual([]);

  // ---- a fresh browser context opens the link: verified, shows the answer, and the key is gone from the address bar
  const ctx2 = await newContext(browser, store);
  const v = await DocsPage.open(browser, { context: ctx2, hash: link.slice(link.indexOf("#")) });
  const view = await until(v.page, "__shareView", (s) => s.state !== "loading", 30_000);
  expect(view.state).toBe("valid");
  expect(view.banner).toBe("Signature valid. Not changed since signing.");
  expect(view.text).toContain("total tax by state");
  expect(view.text).toContain("Group | Value");
  expect(view.peerId).toMatch(/^[0-9a-f]{16}$/);
  expect(await v.page.evaluate(() => location.hash)).toBe("");
  expect(await v.page.evaluate(() => (performance.getEntriesByType("resource").map((r) => r.name).join(" ")))).not.toContain("share=");
  await sleep(800);
  await v.page.screenshot({ path: `${SHOTS}/share_viewer.png` });

  // ---- a tampered blob: re-encrypted with the right key but changed content (signature no longer matches)
  const { sealShare } = await sealing();
  env.question = "total tax by state (edited)";
  const { blob } = await sealShare(env, { key: p.key });
  store.replace(id, blob);
  const ctx3 = await newContext(browser, store);
  const t = await DocsPage.open(browser, { context: ctx3, hash: link.slice(link.indexOf("#")) });
  const bad = await until(t.page, "__shareView", (s) => s.state !== "loading", 30_000);
  expect(bad.state).toBe("failed");
  expect(bad.code).toBe("bad");
  expect(bad.message).toBe("This share was changed or is not signed. It was not opened.");
  expect(bad.text, "nothing is rendered").toBe("");
  await t.page.screenshot({ path: `${SHOTS}/share_bad_signature.png` });

  // ---- a damaged link (wrong key) and an unreachable server
  const wrongKey = link.replace(/\.[A-Za-z0-9_-]{43}$/, "." + "A".repeat(43));
  const ctx4 = await newContext(browser, store);
  const w = await DocsPage.open(browser, { context: ctx4, hash: wrongKey.slice(wrongKey.indexOf("#")) });
  const inc = await until(w.page, "__shareView", (s) => s.state !== "loading", 30_000);
  expect(inc.code).toBe("incomplete");
  expect(inc.message).toBe("The link is incomplete. Ask the sender to copy it again.");

  const ctx5 = await newContext(browser, store, { down: true });
  const u = await DocsPage.open(browser, { context: ctx5, hash: link.slice(link.indexOf("#")) });
  const unr = await until(u.page, "__shareView", (s) => s.state !== "loading", 30_000);
  expect(unr.code).toBe("unreachable");
});

test("Delete from server: removes the copy, the link stops opening, the list survives a new page", async ({ browser }) => {
  const store = createBlobStore();
  const { d } = await answerAndPreview(browser, store);
  const publish = async (prev) => {
    await d.page.evaluate(() => { window.__shareCmd = "publish:server"; });
    const s = await until(d.page, "__share", (x) => (x.link && x.link !== prev && x.mine.length > 0 && x.mine.some((m) => x.link.includes(m))) || x.errors.length, 30_000);
    expect(s.errors).toEqual([]);
    return s;
  };
  const one = await publish(null);
  const id1 = one.link.match(/s1\.([A-Za-z0-9_-]{22})\./)[1];
  const two = await publish(one.link);
  const id2 = two.link.match(/s1\.([A-Za-z0-9_-]{22})\./)[1];
  expect(two.mine).toEqual([id2, id1]);
  expect(store.blobs.size).toBe(2);

  // another page of the same browser sees both (they are kept in this browser), and never the delete tokens
  const other = await d.page.context().newPage();
  await other.goto(d.page.url());
  await other.waitForFunction(() => globalThis.pocagiShare?.mine, null, { timeout: 30_000 });
  const listed = JSON.parse(await other.evaluate(() => pocagiShare.mine()));
  expect(listed.shares.map((r) => r.id)).toEqual([id2, id1]);
  expect(listed.shares[0].title).toContain("total tax by state");
  expect(JSON.stringify(listed)).not.toMatch(/deleteToken/);
  await other.close();

  // delete the older one from the list: the current link stays
  await d.page.evaluate((id) => { window.__shareCmd = `delete:${id}`; }, id1);
  let s = await until(d.page, "__share", (x) => !x.deleting && (x.deleted || x.deleteError), 30_000);
  expect(s.deleteError).toBeNull();
  expect(s.mine).toEqual([id2]);
  expect(s.link).toBe(two.link);
  expect([...store.blobs.keys()]).toEqual([id2]);
  await d.page.screenshot({ path: `${SHOTS}/share_deleted_one.png` });

  // delete the current one: its link box goes away
  await d.page.evaluate(() => { window.__shareCmd = "delete:last"; });
  s = await until(d.page, "__share", (x) => !x.deleting && x.mine.length === 0 && (x.deleted || x.deleteError), 30_000);
  expect(s.deleteError).toBeNull();
  expect(s.deleted).toMatch(/^Deleted from pocagi\.com/);
  expect(s.link).toBeNull();
  expect(store.blobs.size).toBe(0);
  expect(store.log.filter(([m]) => m === "DELETE")).toEqual([["DELETE", 204], ["DELETE", 204]]);

  // the deleted link no longer opens
  const ctx = await newContext(browser, store);
  const v = await DocsPage.open(browser, { context: ctx, hash: one.link.slice(one.link.indexOf("#")) });
  const gone = await until(v.page, "__shareView", (x) => x.state !== "loading", 30_000);
  expect(gone.code).toBe("notfound");
});

test("Download HTML hands a standalone file to the browser", async ({ browser }) => {
  const store = createBlobStore();
  const { d } = await answerAndPreview(browser, store);
  const [download] = await Promise.all([d.page.waitForEvent("download"), d.page.evaluate(() => { window.__shareCmd = "html"; })]);
  expect(download.suggestedFilename()).toMatch(/^pocagi-share-\d{4}-\d{2}-\d{2}\.html$/);
  const html = fs.readFileSync(await download.path(), "utf8");
  expect(html).toContain("Content-Security-Policy");
  expect(html).toContain("total tax by state");
  for (const bad of ["fetch(", "XMLHttpRequest", "WebSocket", "import("]) expect(html, bad).not.toContain(bad);
  expect(store.blobs.size, "nothing is uploaded for a file export").toBe(0);
});
