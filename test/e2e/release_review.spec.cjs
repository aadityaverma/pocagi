// The checks of docs/W4-security-review.md that only a browser can make, against the service worker as fixed by lane
// F1 (src/pwa/sw.js, routes.js, staging.js). Same fixtures and in-process origin as release.spec.cjs.
//
// Needs a Chromium (Playwright). Never run it on the Linux PC (GPU crashes); see test/e2e/RELEASE-E2E.md.
//
// The hostile origin is the origin itself answering differently (origin.override): page.route() would not see the
// requests the service worker makes.
const { test, expect } = require("@playwright/test");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { ROOT, makeFixtures } = require("./release/builds.cjs");
const { startOrigin } = require("./release/origin.cjs");
const { DiskPeer, pull } = require("./release/peers.cjs");

const HELPERS = path.join(__dirname, "release", "page_helpers.js");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let fx;
let origin;
let counter = 0;
const contexts = [];

test.beforeAll(async () => {
  test.setTimeout(180_000);
  fx = await makeFixtures();
  origin = await startOrigin();
});
test.afterAll(async () => {
  await origin?.close();
  fx?.cleanup();
});
test.afterEach(async () => {
  while (contexts.length) await contexts.pop().close().catch(() => {});
});

// ---- helpers ---------------------------------------------------------------------------------------------------
async function newPage(browser, options) {
  const context = await browser.newContext(options);
  contexts.push(context);
  await context.addInitScript({ path: HELPERS });
  return { context, page: await context.newPage() };
}

/** A fresh context on its own host serving `build`, with the worker installed and controlling the page. */
async function open(browser, label, build) {
  const host = `rev-${label}-${++counter}`;
  origin.serve(host, build.siteDir);
  const { context, page } = await newPage(browser);
  const url = `${origin.url(host)}/`;
  await page.goto(url);
  await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 30_000 });
  const t = { host, context, page, url, build };
  expect((await status(t)).installedBuild).toBe(build.stamp);
  return t;
}

const status = (t) => t.page.evaluate(() => __rel.sw({ t: "status" }));
const documentBuild = (t) => t.page.evaluate(() => __rel.documentBuild());
/** What ran in the document: the hostile marker, and the marker of the honest app.js (generated fixtures). */
const ran = (page) => page.evaluate(() => ({ evil: window.__EVIL === true, app: window.__E2E_BUILD ?? null }));
const hitCount = (host, pathname) => origin.hits(host).filter((h) => h.path === pathname).length;

// The real build (POCAGI_ROOT) has no app.js; the tests that tamper with one script need the generated pages.
const needsGenerated = () => test.skip(!!process.env.POCAGI_ROOT, "uses app.js of the generated builds");

const EVIL_JS = "window.__EVIL = true;";
const EVIL_HTML = `<!doctype html><meta charset="utf-8"><p id="evil">unverified</p><script>${EVIL_JS}</script>`;

// The worker's shell cache of a build. Keys are the absolute request URLs.
const shellEntry = (t, rel) => t.page.evaluate(async ([name, key]) => {
  const hit = await (await caches.open(name)).match(new URL(key, location.origin).href);
  return hit ? hit.text() : null;
}, [`pocagi-shell-${t.build.stamp}`, `/${rel}`]);
const dropEntry = (t, rel) => t.page.evaluate(async ([name, key]) => {
  await (await caches.open(name)).delete(new URL(key, location.origin).href);
}, [`pocagi-shell-${t.build.stamp}`, `/${rel}`]);
const plantEntry = (t, rel, body, type) => t.page.evaluate(async ([name, key, b, ct]) => {
  await (await caches.open(name)).put(new URL(key, location.origin).href, new Response(b, { headers: { "content-type": ct } }));
}, [`pocagi-shell-${t.build.stamp}`, `/${rel}`, body, type]);

/** One reload with an honest origin, so the controlled load leaves the shell and app.js in the worker's cache. */
async function warmShell(t) {
  await t.page.reload();
  await expect.poll(() => shellEntry(t, "index.html")).toContain(`v=${t.build.stamp}`);
  await expect.poll(() => shellEntry(t, `app.js?v=${t.build.stamp}`)).toContain(t.build.stamp);
}

/** Status of a same-origin request made by the page, and whether the worker refused it. */
const probe = (page, rel, init) => page.evaluate(async ([u, i]) => {
  try {
    const r = await fetch(u, i);
    return { status: r.status, refused: r.headers.get("x-pocagi-verify") === "failed", body: await r.text() };
  } catch (e) {
    return { error: String(e) };
  }
}, [`./${rel}`, init ?? {}]);
const REFUSED = { status: 502, refused: true };

/** Add a classic script tag and wait for it to load or fail. */
const addScript = (page, src) => page.evaluate((u) => new Promise((resolve) => {
  const s = document.createElement("script");
  s.src = u;
  s.onload = () => resolve("load");
  s.onerror = () => resolve("error");
  document.head.append(s);
}), src);

// ---- 1. R4-01: navigations -----------------------------------------------------------------------------------------
for (const code of [203, 404, 500]) {
  test(`R4-01: a navigation answered ${code} with an HTML body never executes unverified`, async ({ browser }) => {
    test.setTimeout(120_000);
    needsGenerated();
    const t = await open(browser, `nav${code}`, fx.n1);
    await warmShell(t);
    const hostile = { status: code, body: EVIL_HTML, headers: { "content-type": "text/html; charset=utf-8" } };
    origin.override(t.host, "/", hostile);

    // with a cached shell: the page gets that, verified
    const before = hitCount(t.host, "/");
    const cached = await t.page.reload();
    expect(hitCount(t.host, "/"), "the origin did answer the navigation").toBeGreaterThan(before);
    expect(cached.fromServiceWorker()).toBe(true);
    expect(cached.status()).toBe(200);
    expect(await documentBuild(t)).toBe(fx.n1.stamp);
    await expect(t.page.locator("#evil")).toHaveCount(0);
    expect(await ran(t.page)).toEqual({ evil: false, app: fx.n1.stamp });

    // without one: the fixed error page
    await dropEntry(t, "index.html");
    const bare = await t.page.reload();
    expect(bare.status()).toBe(502);
    expect(bare.headers()["x-pocagi-verify"]).toBe("failed");
    await expect(t.page.locator("body")).toContainText("failed release verification");
    await expect(t.page.locator("#evil")).toHaveCount(0);
    expect(await t.page.evaluate(() => window.__EVIL === true)).toBe(false);

    // control: the same answer does run where no worker checks it
    const { page } = await newPage(browser, { serviceWorkers: "block" });
    await page.goto(t.url);
    expect(await page.evaluate(() => window.__EVIL === true), "the attack is real without the worker").toBe(true);
  });
}

// ---- 2. R4-01: scripts ---------------------------------------------------------------------------------------------
test("R4-01: a ?v= script redirected cross-origin (opaque under COEP) is refused and never runs", async ({ browser }) => {
  test.setTimeout(120_000);
  needsGenerated();
  const t = await open(browser, "xorigin", fx.n1);
  const evilHost = `rev-evil-${++counter}`;
  // CORP cross-origin and ACAO: COEP and CORS both let these bytes in, so only the worker stands in the way
  origin.override(evilHost, "/evil.js", {
    body: EVIL_JS,
    headers: { "cross-origin-resource-policy": "cross-origin", "access-control-allow-origin": "*" },
  });
  origin.override(t.host, "/app.js", { location: `${origin.url(evilHost)}/evil.js` });
  const app = `app.js?v=${fx.n1.stamp}`;

  await dropEntry(t, app);
  const answered = t.page.waitForResponse((r) => r.url() === `${t.url}${app}`);
  await t.page.reload(); // the document's own <script src> asks for it
  const res = await answered;
  expect(res.fromServiceWorker()).toBe(true);
  expect(res.status()).toBe(502);
  expect(hitCount(evilHost, "/evil.js"), "the worker's fetch followed the redirect").toBeGreaterThan(0);
  expect(await t.page.evaluate(() => self.crossOriginIsolated)).toBe(true);
  expect(await ran(t.page)).toEqual({ evil: false, app: null });
  expect(await shellEntry(t, app), "nothing was cached").toBeNull();

  // the opaque (no-cors) and the CORS form of the same answer
  expect(await probe(t.page, app, { mode: "no-cors" })).toMatchObject(REFUSED);
  expect(await probe(t.page, app, { mode: "cors" })).toMatchObject(REFUSED);

  // control: without the worker the redirected script loads and runs, under COEP
  const { page } = await newPage(browser, { serviceWorkers: "block" });
  await page.goto(t.url);
  expect(await page.evaluate(() => self.crossOriginIsolated)).toBe(true);
  expect(await page.evaluate(() => window.__EVIL === true), "the attack is real without the worker").toBe(true);
});

test("R4-01: a ?v= script answered with a non-200 status or a same-origin redirect is refused", async ({ browser }) => {
  test.setTimeout(120_000);
  needsGenerated();
  const t = await open(browser, "status", fx.n1);
  const app = `app.js?v=${fx.n1.stamp}`;
  origin.override(t.host, "/moved.js", { body: EVIL_JS });
  const cases = [
    ...[203, 206, 404, 500].map((code) => [String(code), { status: code, body: EVIL_JS }]),
    ["same-origin redirect", { location: "/moved.js" }],
  ];
  for (const [name, spec] of cases) {
    origin.override(t.host, "/app.js", spec);
    await dropEntry(t, app);
    const before = hitCount(t.host, "/app.js");
    await t.page.reload();
    expect(hitCount(t.host, "/app.js"), `${name}: the origin was asked`).toBeGreaterThan(before);
    expect(await ran(t.page), name).toEqual({ evil: false, app: null });
    expect(await probe(t.page, app), name).toMatchObject(REFUSED);
    expect(await shellEntry(t, app), `${name}: nothing was cached`).toBeNull();
  }
});

// ---- 3. R4-02: the first load after a deploy -----------------------------------------------------------------------
test("R4-02: the first load after an honest deploy works with the old worker installed, with no 502", async ({ browser }) => {
  test.setTimeout(180_000);
  needsGenerated();
  const t = await open(browser, "deploy", fx.n1);
  await warmShell(t);
  const bad = [];
  t.page.on("response", (r) => { if (r.status() >= 400 && !r.url().endsWith("/favicon.ico")) bad.push(`${r.status()} ${r.url()}`); });

  // deploy N+1. Its sw.js is held back at first, so the OLD worker serves the whole first load (no takeover race).
  origin.serve(t.host, fx.n2.siteDir);
  origin.override(t.host, "/sw.js", { status: 503, body: "not yet" });
  const first = await t.page.reload();
  expect(first.status()).toBe(200);
  expect(first.fromServiceWorker()).toBe(true);
  expect((await status(t)).ownBuild, "still the old worker").toBe(fx.n1.stamp);
  expect(await documentBuild(t)).toBe(fx.n2.stamp);
  await expect(t.page.locator("#build")).toHaveText(fx.n2.stamp);
  expect((await ran(t.page)).app, "the new build's script ran").toBe(fx.n2.stamp);
  expect(bad).toEqual([]);

  // now let the new worker in
  origin.override(t.host, "/sw.js", null);
  const from = Date.now();
  await t.page.reload();
  await expect.poll(async () => (await status(t).catch(() => ({}))).ownBuild, { timeout: 30_000 }).toBe(fx.n2.stamp);
  test.info().annotations.push({ type: "takeover-ms", description: String(Date.now() - from) });
  await t.page.reload();
  expect(await documentBuild(t)).toBe(fx.n2.stamp);
  expect((await ran(t.page)).app).toBe(fx.n2.stamp);
  expect(bad).toEqual([]);
});

// ---- 4. R4-23: unlisted code ---------------------------------------------------------------------------------------
test("R4-23: the app shell requests only listed .js/.mjs/.wasm, and an unlisted one gets 502", async ({ browser }) => {
  test.setTimeout(180_000);
  const { MODEL_RE } = await import(pathToFileURL(path.join(ROOT, "scripts", "release_manifest.mjs")).href);
  const host = `rev-listed-${++counter}`;
  origin.serve(host, fx.n1.siteDir);
  const { context, page } = await newPage(browser);
  const base = origin.url(host);
  const requested = new Set();
  context.on("request", (r) => { const u = new URL(r.url()); if (u.origin === base) requested.add(u.pathname); });
  const settle = async () => {
    await page.waitForLoadState("networkidle");
    await sleep(Number(process.env.E2E_SETTLE_MS || 3000)); // lazy imports and workers
  };
  await page.goto(`${base}/`); // uncontrolled first load
  await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 30_000 });
  await settle();
  await page.reload(); // controlled load
  await settle();

  // page requests, plus everything that reached the origin (worker and service worker fetches)
  for (const h of origin.hits(host)) requested.add(h.path);
  const code = [...requested]
    .filter((p) => /\.(js|mjs|wasm)$/i.test(p) && !MODEL_RE.test(p) && p !== "/sw.js" && p !== "/sw_kill.js")
    .map((p) => decodeURIComponent(p.slice(1)))
    .sort();
  const listed = new Set(fx.n1.manifest.files.map((f) => f.path));
  test.info().annotations.push({ type: "code-requested", description: code.join(" ") });
  expect(code.length, "the shell did request code").toBeGreaterThan(0);
  expect(code, "pwa.js is part of every build").toContain("pwa.js");
  expect(code.filter((p) => !listed.has(p)), "unlisted code requested by the app").toEqual([]);

  // the other half: code the origin serves but the manifest does not list
  const t = { page };
  for (const [name, type] of [["injected.js", "application/javascript"], ["injected.mjs", "application/javascript"], ["injected.wasm", "application/wasm"]]) {
    origin.override(host, `/${name}`, { body: EVIL_JS, headers: { "content-type": type } });
    for (const rel of [name, `${name}?v=${fx.n1.stamp}`]) {
      expect(await probe(t.page, rel), rel).toMatchObject(REFUSED);
    }
    expect(hitCount(host, `/${name}`), `${name}: the origin served it`).toBeGreaterThan(0);
  }
  expect(await addScript(page, "./injected.js?x=1")).toBe("error");
  expect(await page.evaluate(() => window.__EVIL === true)).toBe(false);
});

// ---- 5. R4-22: Cache Storage is not trusted ------------------------------------------------------------------------
test("R4-22: a tampered Cache Storage entry for a listed path is re-verified, never served", async ({ browser }) => {
  test.setTimeout(180_000);
  needsGenerated();
  const t = await open(browser, "cache", fx.n1);
  await warmShell(t);
  const app = `app.js?v=${fx.n1.stamp}`;
  const honest = await shellEntry(t, app);

  // control: genuine entries do serve the shell with the origin down, so the cache path is the one under test
  origin.setDown(t.host, true);
  await t.page.reload();
  expect(await ran(t.page)).toEqual({ evil: false, app: fx.n1.stamp });

  // script, origin down: the planted bytes are not served and there is nothing else
  await plantEntry(t, app, EVIL_JS, "application/javascript");
  await t.page.reload();
  expect(await ran(t.page)).toEqual({ evil: false, app: null });
  expect(await probe(t.page, app)).toHaveProperty("error");

  // script, origin up: fetched again, verified, and the entry repaired
  origin.setDown(t.host, false);
  await t.page.reload();
  expect(await ran(t.page)).toEqual({ evil: false, app: fx.n1.stamp });
  await expect.poll(() => shellEntry(t, app)).toBe(honest);

  // the offline shell, with the origin failing: the fixed error, not the planted page
  await plantEntry(t, "index.html", EVIL_HTML, "text/html; charset=utf-8");
  origin.override(t.host, "/", { status: 500, body: "broken" });
  const res = await t.page.reload();
  expect(res.status()).toBe(502);
  await expect(t.page.locator("#evil")).toHaveCount(0);
  expect(await t.page.evaluate(() => window.__EVIL === true)).toBe(false);

  // and with the origin dead: the navigation fails
  origin.override(t.host, "/", null);
  origin.setDown(t.host, true);
  await expect(t.page.reload()).rejects.toThrow();
  // The failed reload leaves Chrome navigating to its own error page; count once that settles.
  await expect.poll(async () => { try { return await t.page.locator("#evil").count(); } catch { return -1; } }).toBe(0);
});

// ---- 6. isolation on a staged build (review "browser or live" item 5) ----------------------------------------------
test("browser check 5 (R4 live list): crossOriginIsolated stays true across reloads of a staged build", async ({ browser }) => {
  test.setTimeout(180_000);
  const t = await open(browser, "isolated", fx.n1);
  const got = await pull(t.page, new DiskPeer(fx.n2), fx.n2);
  expect(got.commit, JSON.stringify(got)).toMatchObject({ ok: true });
  expect(await t.page.evaluate((b) => __rel.sw({ t: "switch-build", build: b }), fx.n2.stamp)).toMatchObject({ ok: true });
  origin.setDown(t.host, true);

  const check = async (page, res, what) => {
    expect(res.headers()["x-pocagi-source"], what).toBe("staged");
    expect(await page.evaluate(() => __rel.documentBuild()), what).toBe(fx.n2.stamp);
    expect(await page.evaluate(() => [self.crossOriginIsolated, typeof SharedArrayBuffer]), what).toEqual([true, "function"]);
  };
  await check(t.page, await t.page.reload(), "first reload");
  await check(t.page, await t.page.reload(), "second reload");
  await t.page.close();
  const fresh = await t.context.newPage();
  await check(fresh, await fresh.goto(t.url), "new tab");
});
