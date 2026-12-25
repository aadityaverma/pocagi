import { test } from "node:test";
import assert from "node:assert/strict";
import { decide, canCacheIndex, NAV_TIMEOUT_MS, stagedPath, relPath } from "../src/pwa/routes.js";

const ORIGIN = "https://pocagi.com";
const BUILD = "20261222120000";
const ctx = { origin: ORIGIN, build: BUILD };
const get = (url, mode = "no-cors") => ({ url, method: "GET", mode });

test("navigations and the index go network-first", () => {
  assert.equal(decide(get(`${ORIGIN}/`, "navigate"), ctx), "network-first");
  assert.equal(decide(get(`${ORIGIN}/some/page`, "navigate"), ctx), "network-first");
  assert.equal(decide(get(`${ORIGIN}/index.html`), ctx), "network-first");
  assert.equal(decide(get(`${ORIGIN}/`), ctx), "network-first");
  assert.ok(NAV_TIMEOUT_MS > 0 && NAV_TIMEOUT_MS <= 5000);
});

test("build_check requests always bypass, even as navigations or stamped assets", () => {
  assert.equal(decide(get(`${ORIGIN}/?build_check=1766400000000`), ctx), "bypass");
  assert.equal(decide(get(`${ORIGIN}/?build_check=1`, "navigate"), ctx), "bypass");
  assert.equal(decide(get(`${ORIGIN}/egui_demo_app.js?v=${BUILD}&build_check=1`), ctx), "bypass");
});

test("current-build shell assets are cache-first", () => {
  for (const f of ["webllm_bridge.js", "egui_demo_app.js", "egui_demo_app_bg.wasm", "ocr/lang/eng.traineddata.gz", "fonts/Ubuntu.woff2", "ort-wasm-simd-threaded.wasm"]) {
    assert.equal(decide(get(`${ORIGIN}/${f}?v=${BUILD}`), ctx), "cache-first", f);
  }
});

test("assets from another build are not cached under this build", () => {
  assert.equal(decide(get(`${ORIGIN}/egui_demo_app.js?v=20261220000000`), ctx), "bypass");
});

test("unstamped same-origin assets and non-shell paths bypass", () => {
  assert.equal(decide(get(`${ORIGIN}/webllm_worker.js`), ctx), "bypass");
  assert.equal(decide(get(`${ORIGIN}/favicon.ico`), ctx), "bypass");
  assert.equal(decide(get(`${ORIGIN}/api/share/abc`), ctx), "bypass");
});

test("model weights never enter the shell cache", () => {
  assert.equal(decide(get(`${ORIGIN}/models/SmolLM2/params_shard_0.bin?v=${BUILD}`), ctx), "bypass");
  assert.equal(decide(get(`${ORIGIN}/weights/model.safetensors?v=${BUILD}`), ctx), "bypass");
  assert.equal(decide(get(`${ORIGIN}/model.gguf?v=${BUILD}`), ctx), "bypass");
});

test("cross-origin requests bypass (Hugging Face, relay, Helia)", () => {
  assert.equal(decide(get(`https://huggingface.co/x/resolve/main/tokenizer.json?v=${BUILD}`), ctx), "bypass");
  assert.equal(decide(get("https://relay.pocagi.com/app.js"), ctx), "bypass");
  assert.equal(decide(get("https://pocagi.com.evil.example/egui_demo_app.js"), ctx), "bypass");
});

test("non-GET requests bypass", () => {
  assert.equal(decide({ url: `${ORIGIN}/`, method: "POST", mode: "navigate" }, ctx), "bypass");
  assert.equal(decide({ url: `${ORIGIN}/egui_demo_app.js?v=${BUILD}`, method: "PUT", mode: "no-cors" }, ctx), "bypass");
});

test("relative and unparsable URLs resolve safely", () => {
  assert.equal(decide(get(`./egui_demo_app.js?v=${BUILD}`), ctx), "cache-first");
  assert.equal(decide(get("http://[bad"), ctx), "bypass");
});

// ---- which navigation responses may replace the offline shell (L6) ----
const goodIndex = { status: 200, type: "basic", redirected: false, url: `${ORIGIN}/`, contentType: "text/html; charset=utf-8", body: `<script src="./egui_demo_app.js?v=${BUILD}"></script>` };
const cacheOk = (over = {}) => canCacheIndex({ ...goodIndex, ...over }, ctx);

test("the current build's index.html is cacheable as the shell", () => {
  assert.equal(cacheOk(), true);
  assert.equal(cacheOk({ url: `${ORIGIN}/index.html` }), true);
  assert.equal(cacheOk({ contentType: "TEXT/HTML" }), true);
});

test("errors, opaque and redirected responses are never cached", () => {
  assert.equal(cacheOk({ status: 404 }), false);
  assert.equal(cacheOk({ status: 500 }), false);
  assert.equal(cacheOk({ status: 0 }), false);
  assert.equal(cacheOk({ type: "opaque" }), false);
  assert.equal(cacheOk({ type: "opaqueredirect", status: 200 }), false);
  assert.equal(cacheOk({ type: "cors" }), false);
  assert.equal(cacheOk({ type: "error" }), false);
  assert.equal(cacheOk({ redirected: true }), false);
});

test("another same-origin page or an API response never replaces the shell", () => {
  assert.equal(cacheOk({ url: `${ORIGIN}/about` }), false);
  assert.equal(cacheOk({ url: `${ORIGIN}/api/share/abc` }), false);
  assert.equal(cacheOk({ url: `${ORIGIN}/fonts/x.html` }), false);
});

test("cross-origin response URLs are refused", () => {
  assert.equal(cacheOk({ url: "https://evil.example/" }), false);
  assert.equal(cacheOk({ url: "https://pocagi.com.evil.example/index.html" }), false);
  assert.equal(cacheOk({ url: "" }), false);
});

test("only text/html is cached", () => {
  assert.equal(cacheOk({ contentType: "application/octet-stream" }), false);
  assert.equal(cacheOk({ contentType: "application/json" }), false);
  assert.equal(cacheOk({ contentType: "" }), false);
  assert.equal(cacheOk({ contentType: null }), false);
});

test("a body not stamped with this build is refused", () => {
  assert.equal(cacheOk({ body: "<html>old build</html>" }), false);
  assert.equal(cacheOk({ body: `<script src="./egui_demo_app.js?v=20261220000000"></script>` }), false);
  assert.equal(cacheOk({ body: "" }), false);
  assert.equal(cacheOk({ body: undefined }), false);
});

test("missing metadata is refused", () => {
  assert.equal(canCacheIndex(null, ctx), false);
  assert.equal(canCacheIndex(undefined, ctx), false);
});

// ---- staged routing, internal paths and the worker script (spec 10.6, 10.9) ----

const PEER = "20261223100000";
const peerCtx = (paths = ["index.html", "egui_demo_app.js", "egui_demo_app_bg.wasm", "webllm_worker.js", "ort/ort-wasm.wasm"]) => ({
  origin: ORIGIN, build: BUILD, scope: `${ORIGIN}/`, activeBuild: PEER, manifestHas: (p) => paths.includes(p),
});

test("sw.js and sw_kill.js are never answered by the worker, whatever the mode, query or active build", () => {
  for (const c of [ctx, peerCtx(["sw.js", "sw_kill.js"]), { ...ctx, manifestHas: () => true }]) {
    for (const u of ["sw.js", "sw.js?v=" + BUILD, "sw_kill.js", "sub/sw.js", "SW.JS"]) {
      assert.equal(decide(get(`${ORIGIN}/${u}`), c), "bypass", u);
      assert.equal(decide(get(`${ORIGIN}/${u}`, "same-origin"), c), "bypass", u);
      assert.equal(decide({ url: `${ORIGIN}/${u}`, method: "GET", mode: "navigate" }, c), "bypass", u);
    }
  }
  // but a file that merely ends in "sw.js" is not the worker
  assert.equal(decide(get(`${ORIGIN}/answers.js?v=${BUILD}`), ctx), "cache-first");
});

test("<scope>__pocagi/* is never routed (page code can not read stores through fetch)", () => {
  for (const c of [ctx, peerCtx(), { ...ctx, scope: `${ORIGIN}/` }]) {
    for (const u of ["__pocagi/chunk/" + "a".repeat(64), "__pocagi/manifest/x", "__pocagi/commit/" + BUILD, "__pocagi/x.js?v=" + BUILD]) {
      assert.equal(decide(get(`${ORIGIN}/${u}`), c), "bypass", u);
      assert.equal(decide(get(`${ORIGIN}/${u}`, "navigate"), c), "bypass", u);
    }
  }
  assert.equal(decide(get(`${ORIGIN}/app/__pocagi/chunk/x`), { ...ctx, scope: `${ORIGIN}/app/` }), "bypass");
});

test("a peer-delivered build active: navigations and manifest paths are staged", () => {
  const c = peerCtx();
  assert.equal(decide(get(`${ORIGIN}/`, "navigate"), c), "staged");
  assert.equal(decide(get(`${ORIGIN}/some/page`, "navigate"), c), "staged");
  assert.equal(decide(get(`${ORIGIN}/index.html`), c), "staged");
  assert.equal(decide(get(`${ORIGIN}/egui_demo_app.js?v=${PEER}`), c), "staged");
  assert.equal(decide(get(`${ORIGIN}/egui_demo_app_bg.wasm`), c), "staged");
  assert.equal(decide(get(`${ORIGIN}/webllm_worker.js`), c), "staged", "unstamped manifest path (workers, ORT)");
  assert.equal(decide(get(`${ORIGIN}/ort/ort-wasm.wasm`), c), "staged");
  assert.equal(decide({ url: `${ORIGIN}/egui_demo_app.js`, method: "HEAD", mode: "no-cors" }, c), "staged");
});

test("a peer-delivered build active: the rest bypasses (no cache-first of the old build, no network for staged paths' neighbours)", () => {
  const c = peerCtx();
  assert.equal(decide(get(`${ORIGIN}/favicon.ico`), c), "bypass");
  assert.equal(decide(get(`${ORIGIN}/api/share/abc`), c), "bypass");
  assert.equal(decide(get(`${ORIGIN}/egui_demo_app.js?v=${BUILD}&build_check=1`), c), "bypass");
  assert.equal(decide(get(`${ORIGIN}/?build_check=1`, "navigate"), c), "bypass", "build_check still asks the origin");
  assert.equal(decide({ url: `${ORIGIN}/`, method: "POST", mode: "navigate" }, c), "bypass");
  assert.equal(decide(get("https://huggingface.co/x/tokenizer.json"), c), "bypass");
  assert.equal(decide(get(`${ORIGIN}/models/x/params.bin`), peerCtx(["models/x/params.bin"])), "bypass", "model paths never staged");
});

test("the worker's own build active (activeBuild null or equal to build): unchanged behaviour", () => {
  for (const c of [{ ...ctx, activeBuild: null }, { ...ctx, activeBuild: BUILD }]) {
    assert.equal(decide(get(`${ORIGIN}/`, "navigate"), c), "network-first");
    assert.equal(decide(get(`${ORIGIN}/egui_demo_app.js?v=${BUILD}`), c), "cache-first");
    assert.equal(decide(get(`${ORIGIN}/webllm_worker.js`), c), "bypass");
  }
});

test("own build: unstamped assets listed in the own manifest are network-first (hash checked by the worker)", () => {
  const c = { ...ctx, manifestHas: (p) => p === "webllm_worker.js" || p === "ort/ort-wasm.wasm" };
  assert.equal(decide(get(`${ORIGIN}/webllm_worker.js`), c), "network-first");
  assert.equal(decide(get(`${ORIGIN}/ort/ort-wasm.wasm`), c), "network-first");
  assert.equal(decide(get(`${ORIGIN}/favicon.ico`), c), "bypass");
  assert.equal(decide({ url: `${ORIGIN}/webllm_worker.js`, method: "HEAD", mode: "no-cors" }, c), "bypass");
  assert.equal(decide(get(`${ORIGIN}/models/m/weights.bin`), { ...c, manifestHas: () => true }), "bypass");
});

test("scoped deployments: manifest paths are relative to the scope", () => {
  const c = { origin: ORIGIN, build: BUILD, scope: `${ORIGIN}/app/`, activeBuild: PEER, manifestHas: (p) => p === "a.js" };
  assert.equal(decide(get(`${ORIGIN}/app/a.js`), c), "staged");
  assert.equal(decide(get(`${ORIGIN}/a.js`), c), "bypass");
  assert.equal(relPath(new URL(`${ORIGIN}/app/x/y.js`), c), "x/y.js");
  assert.equal(relPath(new URL(`${ORIGIN}/other/y.js`), c), null);
  assert.equal(stagedPath({ mode: "navigate" }, new URL(`${ORIGIN}/app/zzz`), c), "index.html");
  assert.equal(stagedPath({ mode: "no-cors" }, new URL(`${ORIGIN}/app/a.js`), c), "a.js");
});

test("a navigation to an .html file the manifest lists is that page; any other navigation is the app", () => {
  const c = { ...ctx, scope: `${ORIGIN}/`, manifestHas: (p) => ["index.html", "pay.html", "app.js"].includes(p) };
  const page = (u, mode = "navigate") => stagedPath({ mode }, new URL(u, ORIGIN), c);
  assert.equal(page("/pay.html"), "pay.html");
  assert.equal(page("/pay.html?x=1#y"), "pay.html");
  for (const u of ["/", "/index.html", "/some/page", "/other.html", "/app.js", "/sub/pay.html"]) assert.equal(page(u), "index.html", u);
  assert.equal(stagedPath({ mode: "navigate" }, new URL(`${ORIGIN}/pay.html`), ctx), "index.html", "no manifest, no pages");
  assert.equal(decide(get(`${ORIGIN}/pay.html`, "navigate"), c), "network-first");
});
