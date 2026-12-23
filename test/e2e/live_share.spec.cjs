// Live share check: only with E2E_LIVE (e.g. https://pocagi.com). Publishes a real encrypted copy to the deployed
// /api/share, opens the link in a fresh browser context (signature valid, answer shown, key gone from the address
// bar), checks the stored bytes are not readable without the key, then deletes the copy with its delete token.
//
//   E2E_LIVE=https://pocagi.com PW_PREFIX=$HOME/pocagi-wt/.pw E2E_CHANNEL=chrome POCAGI_ROOT=$PWD/web_demo \
//     bash test/e2e/run.sh live_share.spec.cjs
const { test, expect } = require("@playwright/test");
const { DocsPage, sleep, LIVE, VIEWPORT } = require("./helpers.cjs");

test.skip(!LIVE, "set E2E_LIVE to run against the deployed site");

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

test("publish to the live server, open in a fresh browser, delete the copy", async ({ browser }) => {
  test.setTimeout(240_000);
  const c1 = await browser.newContext({ viewport: VIEWPORT });
  const d = await DocsPage.open(browser, { context: c1, hash: "" });
  await d.page.waitForFunction(() => window.__anchor === "home", null, { timeout: 60_000, polling: 150 });
  await d.page.evaluate(() => { window.__landingCmd = "sample:0"; });
  await d.page.waitForFunction(() => window.__anchor === "llmchat", null, { timeout: 30_000, polling: 150 });
  await d.waitReady(1, 120_000);
  await sleep(1500);
  const mark = (await d.log()).length;
  await d.ask("total tax by state");
  await d.waitAnswer(mark, 90_000);
  await sleep(1500);
  await d.page.evaluate(() => { window.__shareCmd = "open"; });
  const dlg = await until(d.page, "__share", (s) => s.open && !s.building && (s.text || s.errors.length), 60_000);
  expect(dlg.errors, "preview errors").toEqual([]);

  // keep the publish reply (it carries the delete token) so the test can remove its copy afterwards
  await d.page.evaluate(() => {
    const orig = pocagiShare.publish;
    pocagiShare.publish = async (...a) => { const r = await orig(...a); window.__pubReply = r; return r; };
  });
  await d.page.evaluate(() => { window.__shareCmd = "publish:server"; });
  const pub = await until(d.page, "__share", (s) => s.link || s.errors.length, 60_000);
  expect(pub.errors).toEqual([]);
  expect(pub.link.startsWith(`${LIVE}/`)).toBe(true);
  const link = pub.link;
  const id = link.match(/#share=s1\.([A-Za-z0-9_-]{22})\./)[1];

  // the server holds only ciphertext: no question text in the raw bytes
  const raw = await (await fetch(`${LIVE}/api/share/${id}`)).arrayBuffer();
  expect(raw.byteLength).toBeGreaterThan(28);
  expect(Buffer.from(raw).toString("latin1")).not.toContain("total tax");

  const c2 = await browser.newContext({ viewport: VIEWPORT });
  const v = await DocsPage.open(browser, { context: c2, hash: link.slice(link.indexOf("#")) });
  const view = await until(v.page, "__shareView", (s) => s.state !== "loading", 60_000);
  expect(view.state).toBe("valid");
  expect(view.text).toContain("total tax by state");
  expect(await v.page.evaluate(() => location.hash)).toBe("");

  // a wrong token is refused; then the dialog's "Delete from server" removes the copy (the token stays in the page)
  const { deleteToken } = JSON.parse(await d.page.evaluate(() => window.__pubReply));
  expect((await fetch(`${LIVE}/api/share/${id}`, { method: "DELETE", headers: { "X-Delete-Token": "wrong" } })).status).toBe(403);
  expect((await until(d.page, "__share", (s) => s.mine.includes(id), 10_000)).mine).toContain(id);
  await d.page.evaluate(() => { window.__shareCmd = "delete:last"; });
  let del;
  try {
    del = await until(d.page, "__share", (s) => !s.deleting && (s.deleted || s.deleteError), 30_000);
  } finally {
    if (!del?.deleted) await fetch(`${LIVE}/api/share/${id}`, { method: "DELETE", headers: { "X-Delete-Token": deleteToken } }); // never leave the copy behind
  }
  expect(del.deleteError).toBeNull();
  expect(del.deleted).toMatch(/^Deleted from pocagi\.com/);
  expect(del.link, "the link box is gone").toBeNull();
  expect(del.mine).not.toContain(id);
  expect((await fetch(`${LIVE}/api/share/${id}`)).status, "gone after delete").toBe(404);
  const reopen = await DocsPage.open(browser, { context: c2, hash: link.slice(link.indexOf("#")) });
  expect((await until(reopen.page, "__shareView", (s) => s.state !== "loading", 60_000)).code).toBe("notfound");
  await c1.close(); await c2.close();
});
