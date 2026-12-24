// Release e2e (spec specs/R0-release-v1.md, lane R3-e2e): a browser upgrades its app shell from another browser's
// storage, with the origin dead, and refuses everything the signed release rules say it must refuse.
//
//   A  a seeder tab: its origin serves build N+1, and its service worker holds N+1 committed (spec 10.4).
//   B  a visitor on build N whose origin is switched off (the server drops its connections) for the test.
//
// Needs a Chromium (Playwright) and `npm install` (esbuild builds the service worker). Never run it on the Linux PC
// (GPU crashes); see test/e2e/RELEASE-E2E.md. Builds and keys are generated per run (test/e2e/release/builds.cjs):
// two small `web_demo` variants, or the real one if POCAGI_ROOT is set. Keys are throw-away TEST keys.
const { test, expect } = require("@playwright/test");
const path = require("node:path");
const { makeFixtures, makeRevoke } = require("./release/builds.cjs");
const { startOrigin } = require("./release/origin.cjs");
const { PagePeer, DiskPeer, Tamper, pull, chunksOf } = require("./release/peers.cjs");

const HELPERS = path.join(__dirname, "release", "page_helpers.js");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let fx; // fixtures: builds n0 < n1 < n2 (+ n2x equivocation, n2bad wrong key)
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
/** A fresh browser context (its own storage, service worker and Cache API) whose origin serves `build`. */
async function open(browser, label, build) {
  const host = `rel-${label}-${++counter}`;
  origin.serve(host, build.siteDir);
  const context = await browser.newContext();
  contexts.push(context);
  await context.addInitScript({ path: HELPERS });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const url = `${origin.url(host)}/`;
  await page.goto(url);
  // the worker installs (it fetches and verifies its own manifest from the origin, D5), activates and claims the page
  await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 30_000 });
  const t = { host, context, page, url, errors, build };
  const st = await status(t);
  expect(st.installedBuild, "the worker installed with its own build").toBe(build.stamp);
  expect(await page.evaluate(() => __rel.documentBuild())).toBe(build.stamp);
  return t;
}
const status = (t) => t.page.evaluate(() => __rel.sw({ t: "status" }));
const send = (t, msg) => t.page.evaluate((m) => __rel.sw(m), msg);
const events = (t) => t.page.evaluate(() => __rel.events.slice());
async function waitEvent(t, pred, what, timeout = 15_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const hit = (await events(t)).find(pred);
    if (hit) return hit;
    await sleep(100);
  }
  throw new Error(`no ${what}; got ${JSON.stringify(await events(t))}`);
}
// POCAGI_ROOT mode runs the real app, which has none of the generated pages' elements (#build, #variant), global
// (app.js) or payload.json. copyReal (release/builds.cjs) adds e2e-variant.json to each build instead: a release file
// with the build's stamp and variant, served by the worker like any other.
const REAL = !!process.env.POCAGI_ROOT;

/** The page is release `build`, down to the content of its files (an equivocation has the same stamp). */
async function expectShows(page, build, what) {
  expect(await page.evaluate(() => __rel.documentBuild()), what).toBe(build.stamp);
  if (!REAL) {
    expect(await page.locator("#build").textContent(), what).toBe(build.stamp);
    expect(await page.locator("#variant").textContent(), what).toBe(build.variant);
    return;
  }
  const marker = await page.evaluate(async () => { const { stamp, variant } = await (await fetch("./e2e-variant.json")).json(); return { stamp, variant }; });
  expect(marker, what).toEqual({ stamp: build.stamp, variant: build.variant });
}
// What a page may still ask its origin for while it is down: the browser's own sw.js update probe, and (since R4-03,
// ba6c4d3) the signed release records the page checks on every start: keyrot/revoke records and latest.json. Aditya
// decided to keep those checks when the origin is unreachable (2026-12-24), so a revoked key is still looked for.
// None of them carries build bytes; anything else reaching the origin is still a failure.
const RECORD_PROBE = /^\/release\/((keyrot|revoke)-\d+|latest)\.json(\?.*)?$/;
const nonSwHits = (host, from) => origin.hits(host).slice(from)
  .filter((h) => !/^\/(sw\.js|favicon\.ico)/.test(h.path) && !RECORD_PROBE.test(h.path));
const probeHits = (host, from) => origin.hits(host).slice(from).filter((h) => RECORD_PROBE.test(h.path));

/** A seeder: origin serves `build`; the tab stages it from its own origin and commits it, so it holds a committed copy. */
async function seeder(browser, build) {
  const a = await open(browser, "a", build);
  const seed = await a.page.evaluate((m) => __rel.seedFromOrigin(m), build.manifest);
  expect(seed.mismatched, "the origin served the signed bytes").toEqual([]);
  const begin = await send(a, { t: "stage-begin", manifest: build.manifest });
  expect(begin, JSON.stringify(begin)).toMatchObject({ ok: true });
  const commit = await send(a, { t: "stage-commit", build: build.stamp, manifestHash: build.hash, source: "origin" });
  expect(commit, JSON.stringify(commit)).toMatchObject({ ok: true, bad: [], missing: [] });
  expect((await status(a)).committed).toEqual([{ build: build.stamp, manifestHash: build.hash }]);
  return a;
}

/** B: starts on `n1` (origin up), then its origin is switched off. */
async function visitorOffline(browser) {
  const b = await open(browser, "b", fx.n1);
  origin.setDown(b.host, true);
  b.downAt = origin.hits(b.host).length;
  return b;
}

/** B pulls n2 from A, commits it, switches to it and reloads: now it runs N+1 with the origin down. */
async function upgrade(b, a) {
  const peer = new PagePeer(a.page);
  const got = await pull(b.page, peer, fx.n2);
  expect(got.begin, JSON.stringify(got.begin)).toMatchObject({ ok: true });
  expect(got.commit, JSON.stringify(got.commit)).toMatchObject({ ok: true });
  expect(await send(b, { t: "switch-build", build: fx.n2.stamp })).toMatchObject({ ok: true });
  await b.page.reload();
  await b.page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 30_000 });
  return got;
}

const isolation = (page) => page.evaluate(() => ({
  isolated: self.crossOriginIsolated === true,
  sab: typeof SharedArrayBuffer === "function",
}));

// ---- 1. B upgrades from A over peers, with no origin contact -----------------------------------------------------
test("B upgrades from A over peers with the origin down", async ({ browser }) => {
  test.setTimeout(180_000);
  const a = await seeder(browser, fx.n2);
  const b = await visitorOffline(browser);
  const aHits = origin.hits(a.host).length;

  const peer = new PagePeer(a.page);
  const got = await pull(b.page, peer, fx.n2);
  expect(got.begin, JSON.stringify(got.begin)).toMatchObject({ ok: true, build: fx.n2.stamp, manifestHash: fx.n2.hash });
  expect(got.rejected).toEqual([]);
  expect(got.commit, JSON.stringify(got.commit)).toMatchObject({ ok: true, bad: [], missing: [] });
  // B's chunk store starts empty (its own build lives in the origin cache), so it needs every distinct chunk of N+1 once
  const distinct = new Set(chunksOf(fx.n2));
  expect(new Set(got.begin.need)).toEqual(distinct);
  expect(got.fetched.length).toBe(distinct.size);
  expect(new Set(peer.served)).toEqual(distinct);

  // no origin contact for B, and A's origin was not asked for anything either: the bytes came from A's storage
  expect(nonSwHits(b.host, b.downAt), "B asked its (dead) origin for nothing but release records while upgrading").toEqual([]);
  expect(nonSwHits(a.host, aHits), "A's origin was not asked for build bytes either").toEqual([]);

  const staged = await waitEvent(b, (e) => e && e.t === "staged" && e.build === fx.n2.stamp, "staged event");
  expect(staged).toMatchObject({ source: "peers", manifestHash: fx.n2.hash });
  expect((await status(b)).committed).toEqual([{ build: fx.n2.stamp, manifestHash: fx.n2.hash }]);
  expect((await status(b)).installedBuild, "staging alone does not switch (spec 7.3)").toBe(fx.n1.stamp);

  expect(await send(b, { t: "switch-build", build: fx.n2.stamp })).toMatchObject({ ok: true });
  await b.page.reload();
  await expectShows(b.page, fx.n2, "the page is now N+1");
  expect(nonSwHits(b.host, b.downAt), "nothing but sw.js and the release-record probes reached the origin").toEqual([]);
  // The records are only ever fetched, never anything under release/chunks or the site files.
  expect(probeHits(b.host, b.downAt).every((h) => !/chunk|\.wasm|\.js$/.test(h.path))).toBe(true);
  expect(b.errors).toEqual([]);
});

// ---- 2. a tampered chunk is refused ------------------------------------------------------------------------------
test("a tampered chunk is refused, by an honest page and by the worker when the page is hostile", async ({ browser }) => {
  test.setTimeout(180_000);
  const a = await seeder(browser, fx.n2);
  const b = await visitorOffline(browser);
  const victim = chunksOf(fx.n2).find((h) => !chunksOf(fx.n1).includes(h)); // a chunk B has to fetch

  // (a) an honest page hashes what it receives: the bad chunk is dropped, never stored, and the retry works
  const flaky = new Tamper(new PagePeer(a.page), [victim], { once: true });
  const first = await pull(b.page, flaky, fx.n2);
  expect(flaky.tampered).toEqual([victim]);
  expect(first.rejected).toEqual([{ hash: victim, why: "hash" }]);
  expect(await b.page.evaluate((h) => __rel.getChunk(h), victim), "the bad bytes were not written").toBeNull();
  expect(first.commit, "an incomplete stage cannot be committed").toMatchObject({ ok: false, reason: "incomplete", missing: [victim] });
  const retry = await pull(b.page, flaky, fx.n2); // the next source is honest
  expect(retry.fetched).toContain(victim);
  expect(retry.commit, JSON.stringify(retry.commit)).toMatchObject({ ok: true });

  // (b) a hostile page writes the tampered bytes anyway: the worker re-hashes at stage-commit and refuses
  const b2 = await visitorOffline(browser);
  const evil = new Tamper(new PagePeer(a.page), [victim]);
  const bad = await pull(b2.page, evil, fx.n2, { hostile: true });
  expect(bad.commit, JSON.stringify(bad.commit)).toMatchObject({ ok: false, reason: "bad-chunk", bad: [victim] });
  expect(await b2.page.evaluate((h) => __rel.getChunk(h), victim), "the worker deleted the bad chunk").toBeNull();
  expect((await status(b2)).committed, "nothing was committed").toEqual([]);
  expect(await send(b2, { t: "switch-build", build: fx.n2.stamp })).toMatchObject({ ok: false, reason: "not-committed" });
  expect(await b2.page.evaluate(() => __rel.documentBuild())).toBe(fx.n1.stamp);
  expect((await status(b2)).installedBuild).toBe(fx.n1.stamp);
});

// ---- 3. an older signed build is refused -------------------------------------------------------------------------
test("an older build with a valid signature is refused as a rollback", async ({ browser }) => {
  test.setTimeout(120_000);
  const b = await visitorOffline(browser); // installed: n1
  const rogue = new DiskPeer(fx.n0); // properly signed by the right key, but older than what B runs
  const got = await pull(b.page, rogue, fx.n0);
  expect(got.begin, JSON.stringify(got.begin)).toMatchObject({ ok: false, reason: "rollback" });
  expect(rogue.served, "no chunk was even requested").toEqual([]);
  // and a page that pushes the chunks and asks for a commit anyway gets nowhere
  const hostile = await pull(b.page, rogue, fx.n0, { hostile: true });
  expect(hostile.commit).toBeNull();
  expect(await send(b, { t: "stage-commit", build: fx.n0.stamp, manifestHash: fx.n0.hash })).toMatchObject({ ok: false, reason: "no-stage" });
  expect(await send(b, { t: "switch-build", build: fx.n0.stamp })).toMatchObject({ ok: false });
  const st = await status(b);
  expect(st.installedBuild).toBe(fx.n1.stamp);
  expect(st.committed).toEqual([]);
});

// ---- 4. a wrong-key manifest is refused --------------------------------------------------------------------------
test("a manifest signed by a key the client does not pin is refused", async ({ browser }) => {
  test.setTimeout(120_000);
  const b = await visitorOffline(browser);
  const rogue = new DiskPeer(fx.n2bad); // well-formed, newer, internally consistent, signed by an attacker key
  expect(fx.n2bad.manifest.keyId).not.toBe(fx.keys.good.release.keyId);
  const got = await pull(b.page, rogue, fx.n2bad);
  expect(got.begin, JSON.stringify(got.begin)).toMatchObject({ ok: false, reason: "unknown-key" });
  expect(rogue.served).toEqual([]);
  expect((await status(b)).committed).toEqual([]);
  // a manifest with the right keyId but the attacker's signature is a bad signature, not a key problem
  const forged = { ...fx.n2bad.manifest, keyId: fx.keys.good.release.keyId };
  expect(await send(b, { t: "stage-begin", manifest: forged })).toMatchObject({ ok: false, reason: "bad-sig" });
});

// ---- 5. B boots offline on N+1 -----------------------------------------------------------------------------------
test("after upgrading, B boots from its own storage on N+1 with the origin down", async ({ browser }) => {
  test.setTimeout(180_000);
  const a = await seeder(browser, fx.n2);
  const b = await visitorOffline(browser);
  await upgrade(b, a);
  await a.context.close(); // no peer left either

  await b.page.close();
  const fresh = await b.context.newPage(); // a new tab, a cold start: the worker answers the navigation from chunks
  const resp = await fresh.goto(b.url);
  expect(resp.status()).toBe(200);
  await expectShows(fresh, fx.n2);
  // other staged files load too (app.js sets a global, payload.json is served with its signed content type)
  if (REAL) test.info().annotations.push({ type: "skipped-assertion", description: "window.__E2E_BUILD: only the generated app.js sets it" });
  else expect(await fresh.evaluate(() => window.__E2E_BUILD ?? null)).toBe(fx.n2.stamp);
  const name = REAL ? "e2e-variant.json" : "payload.json"; // the real build has no payload.json
  const payload = await fresh.evaluate(async (n) => { const r = await fetch(`./${n}`); return { ct: r.headers.get("content-type"), n: (await r.arrayBuffer()).byteLength, src: r.headers.get("x-pocagi-source") }; }, name);
  const f = fx.n2.manifest.files.find((x) => x.path === name);
  expect(payload).toEqual({ ct: f.type, n: f.size, src: "staged" });
  expect(nonSwHits(b.host, b.downAt)).toEqual([]);
});

// ---- 6. equivocation is refused ----------------------------------------------------------------------------------
test("a second signed manifest for the same build is refused as equivocation and the first stays", async ({ browser }) => {
  test.setTimeout(180_000);
  const a = await seeder(browser, fx.n2);
  const b = await visitorOffline(browser);
  await upgrade(b, a);
  expect(fx.n2x.manifest.build).toBe(fx.n2.manifest.build);
  expect(fx.n2x.hash).not.toBe(fx.n2.hash);

  const rogue = new DiskPeer(fx.n2x); // same stamp, same key, other content
  const got = await pull(b.page, rogue, fx.n2x);
  expect(got.begin, JSON.stringify(got.begin)).toMatchObject({ ok: false, reason: "equivocation" });
  expect(rogue.served).toEqual([]);
  const ev = await waitEvent(b, (e) => e && e.t === "equivocation", "equivocation event");
  expect(ev.build).toBe(fx.n2.stamp);
  const st = await status(b);
  expect(st.installedBuild).toBe(fx.n2.stamp);
  expect(st.committed).toEqual([{ build: fx.n2.stamp, manifestHash: fx.n2.hash }]);
  await b.page.reload();
  await expectShows(b.page, fx.n2, "still the first release");
});

// ---- 7. a revoke makes the client fall back ----------------------------------------------------------------------
test("a signed revoke of the active build makes B fall back to the origin's build", async ({ browser }) => {
  test.setTimeout(180_000);
  const a = await seeder(browser, fx.n2);
  const b = await visitorOffline(browser);
  await upgrade(b, a);
  expect(await b.page.evaluate(() => __rel.documentBuild())).toBe(fx.n2.stamp);

  // a revoke by anything but a pinned rotation key does nothing
  const forged = await makeRevoke({ ...fx, keys: { good: { ...fx.keys.good, rotation: fx.keys.attacker.rotation } } }, { builds: [fx.n2.stamp] });
  expect(await send(b, { t: "trust-record", record: forged })).toMatchObject({ ok: false });
  expect((await status(b)).active).toBe(fx.n2.stamp);

  origin.setDown(b.host, false); // the revoke fallback sends the page back to the origin (spec 7.2 step 3)
  const record = await makeRevoke(fx, { builds: [fx.n2.stamp], fallback: fx.n1.stamp, reason: "e2e: bad build" });
  expect(await send(b, { t: "trust-record", record })).toMatchObject({ ok: true });
  const fb = await waitEvent(b, (e) => e && e.t === "switch-fallback", "switch-fallback event");
  expect(fb).toMatchObject({ build: fx.n1.stamp, reload: true });
  await waitEvent(b, (e) => e && e.t === "revoked", "revoked event");

  const st = await status(b);
  expect(st.active).toBe(fx.n1.stamp);
  expect(st.installedBuild).toBe(fx.n1.stamp);
  expect(st.committed, "the revoked build was evicted").toEqual([]);
  await b.page.reload();
  expect(await b.page.evaluate(() => __rel.documentBuild()), "the page is back on the origin's build").toBe(fx.n1.stamp);
  // and the revoked build cannot be staged again, from A or anyone
  const again = await pull(b.page, new PagePeer(a.page), fx.n2);
  expect(again.begin, JSON.stringify(again.begin)).toMatchObject({ ok: false, reason: "revoked" });
});

// ---- 8. COOP/COEP/CORP survive the switch ------------------------------------------------------------------------
test("after switching to a staged build the page is cross-origin isolated and staged responses carry the headers", async ({ browser }) => {
  test.setTimeout(180_000);
  const a = await seeder(browser, fx.n2);
  const b = await visitorOffline(browser);
  expect(await isolation(b.page), "baseline: the origin build is isolated").toEqual({ isolated: true, sab: true });

  const peer = new PagePeer(a.page);
  const got = await pull(b.page, peer, fx.n2);
  expect(got.commit).toMatchObject({ ok: true });
  expect(await send(b, { t: "switch-build", build: fx.n2.stamp })).toMatchObject({ ok: true });
  const nav = await b.page.reload();
  expect(await b.page.evaluate(() => __rel.documentBuild())).toBe(fx.n2.stamp);

  expect(await isolation(b.page), "isolation survives the switch").toEqual({ isolated: true, sab: true });
  const h = nav.headers();
  expect(h["x-pocagi-source"]).toBe("staged");
  expect(h["cross-origin-opener-policy"]).toBe("same-origin");
  expect(h["cross-origin-embedder-policy"]).toBe("require-corp");
  expect(h["cross-origin-resource-policy"]).toBe("same-origin");
  expect(h["content-type"]).toBe("text/html; charset=utf-8");

  // every staged file, not only the document (workers need COEP on their own response, spec 11.1)
  for (const f of fx.n2.manifest.files) {
    const r = await b.page.evaluate(async (p) => {
      const res = await fetch(`./${p}`);
      return { status: res.status, h: Object.fromEntries(res.headers), n: (await res.arrayBuffer()).byteLength };
    }, f.path);
    expect(r.status, f.path).toBe(200);
    expect(r.n, f.path).toBe(f.size);
    expect(r.h["content-type"], f.path).toBe(f.type);
    expect(r.h["cross-origin-embedder-policy"], f.path).toBe("require-corp");
    expect(r.h["cross-origin-opener-policy"], f.path).toBe("same-origin");
    expect(r.h["cross-origin-resource-policy"], f.path).toBe("same-origin");
    expect(r.h["x-content-type-options"], f.path).toBe("nosniff");
    expect(r.h["cache-control"], f.path).toBe("no-store");
    expect(r.h["x-pocagi-source"], f.path).toBe("staged");
    expect(r.h["content-encoding"], f.path).toBeUndefined();
  }
  // a dedicated worker started by the staged page is isolated too
  const workerIsolated = await b.page.evaluate(() => new Promise((resolve, reject) => {
    const url = URL.createObjectURL(new Blob(["postMessage(self.crossOriginIsolated)"], { type: "text/javascript" }));
    const w = new Worker(url);
    w.onmessage = (e) => resolve(e.data);
    w.onerror = (e) => reject(new Error(String(e.message)));
  }));
  expect(workerIsolated).toBe(true);
});
