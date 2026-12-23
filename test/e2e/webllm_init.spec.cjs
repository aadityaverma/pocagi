// A model load that fails in the real worker must reject initModel (the app awaits it: a promise that never
// settles left LLM Chat on its last progress line, "done", with Send disabled). A bare page loads only
// webllm_bridge.js (global `webllm`); no model is downloaded.
//   - an unknown model id: the worker's own init fails and reports an error with no request key;
//   - a worker script that throws at module scope: Worker.onerror;
//   - then a second load on a fresh worker still runs (it gets past the failed one).
const { test, expect } = require("@playwright/test");

const ORIGIN = require("./helpers.cjs").origin("docs");
const HARNESS = `<!doctype html><meta charset=utf-8><title>webllm init harness</title><script src="webllm_bridge.js?v=t1"></script>`;
const ISOLATED = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" };

async function harness(browser, { brokenWorker = false } = {}) {
  const context = await browser.newContext();
  await context.route(`${ORIGIN}/webllm_init_harness.html*`, (r) => r.fulfill({ contentType: "text/html", body: HARNESS, headers: ISOLATED }));
  if (brokenWorker) {
    await context.route(/\/webllm_worker\.js(\?|$)/, (r) =>
      r.fulfill({ contentType: "text/javascript", body: `throw new Error("broken worker build");`, headers: { ...ISOLATED, "Cross-Origin-Resource-Policy": "same-origin" } }));
  }
  const page = await context.newPage();
  await page.goto(`${ORIGIN}/webllm_init_harness.html`);
  await page.waitForFunction(() => typeof globalThis.webllm?.initModel === "function", null, { timeout: 30_000 });
  return { context, page };
}

/** initModel in the page: {ok} | {error}, or {pending:true} if it has not settled within `ms`. */
const load = (page, config, ms) =>
  page.evaluate(([cfg, ms_]) => {
    const progress = [];
    const p = webllm.initModel(JSON.stringify(cfg), (t) => progress.push(String(t))).then(() => ({ ok: true }), (e) => ({ error: String(e?.message ?? e) }));
    return Promise.race([p, new Promise((r) => setTimeout(() => r({ pending: true }), ms_))]).then((r) => ({ ...r, progress }));
  }, [config, ms]);

test("an unknown model fails the load instead of hanging, and the next load gets a fresh worker", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await harness(browser);
  const r = await load(page, { mlcModelId: "no-such-model-q0f0-MLC", engine: "webllm" }, 45_000);
  expect(r.pending, `the load never settled; progress: ${r.progress.join(" | ")}`).toBeUndefined();
  expect(r.error).toBeTruthy();
  expect(await page.evaluate(() => webllm.loadedModel())).toBe("");
  // a second bad load also settles (it runs on a new worker, not the failed one)
  const again = await load(page, { mlcModelId: "still-not-a-model-MLC", engine: "webllm" }, 45_000);
  expect(again.pending).toBeUndefined();
  expect(again.error).toBeTruthy();
  await context.close();
});

test("a worker that crashes on start fails the load with the reason", async ({ browser }) => {
  test.setTimeout(60_000);
  const { context, page } = await harness(browser, { brokenWorker: true });
  const r = await load(page, { mlcModelId: "Qwen2.5-0.5B-Instruct-q4f16_1-MLC" }, 20_000);
  expect(r.pending, "the load never settled").toBeUndefined();
  expect(r.error).toMatch(/^Worker error/);
  await context.close();
});
