import { test } from "node:test";
import assert from "node:assert/strict";
import { decide, canCacheIndex, NAV_TIMEOUT_MS } from "../src/pwa/routes.js";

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
