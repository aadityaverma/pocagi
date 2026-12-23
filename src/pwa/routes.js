// Pure routing decision for the service worker (src/pwa/sw.js).
// No globals, no I/O, so it can be unit-tested in Node (test/pwa_routes.test.js).
//
// decide(req, ctx) -> "network-first" | "cache-first" | "bypass"
//   req: { url, method, mode }      (url may be absolute or relative to ctx.origin)
//   ctx: { origin, build }          build = the 14-digit stamp this sw.js was built with
//
// Rules, in order:
//   1. Anything but GET, anything cross-origin (Hugging Face, relay, Helia) -> bypass.
//   2. Any request carrying build_check= -> bypass. The reload notice relies on
//      seeing the live index.html, so it must never come from a cache.
//   3. Navigations and the index.html / root path -> network-first (the caller
//      applies a short timeout and falls back to the cached index for this build).
//   4. Model weights and anything that looks like a model file -> bypass. WebLLM
//      keeps those in Cache API "webllm/model"; we never copy them.
//   5. Shell assets (js, wasm, css, fonts, ocr data) that carry ?v=<this build>
//      -> cache-first. The stamp in the URL means a cached copy can never be stale.
//   6. Everything else (unstamped or other-build assets, API paths) -> bypass.

export const NAV_TIMEOUT_MS = 3000;

const MODEL_RE = /(\/models?\/|weights|\.(bin|safetensors|gguf|onnx|task|tflite)$)/i;
const SHELL_RE = /\.(js|mjs|wasm|css|html|woff2?|ttf|otf|gz|traineddata|json)$/i;

export function decide(req, ctx) {
  const method = (req.method || "GET").toUpperCase();
  if (method !== "GET") return "bypass";

  let url;
  try {
    url = new URL(req.url, ctx.origin);
  } catch (_) {
    return "bypass";
  }
  if (url.origin !== ctx.origin) return "bypass";
  if (url.searchParams.has("build_check")) return "bypass";

  const path = url.pathname;
  if (req.mode === "navigate" || path === "/" || path.endsWith("/") || path.endsWith("/index.html")) {
    return "network-first";
  }
  if (MODEL_RE.test(path)) return "bypass";
  if (SHELL_RE.test(path) && url.searchParams.get("v") === ctx.build) return "cache-first";
  return "bypass";
}

// canCacheIndex(meta, ctx) -> boolean. Decides whether a navigation response may replace the
// offline shell (the single "index.html" cache entry) for this build. Pure: the caller passes
// the response's metadata and body text.
//   meta: { status, type, redirected, url, contentType, body }
//   ctx:  { origin, build }
// Refused: non-200, opaque/error/cors responses, redirects, cross-origin URLs, paths other than
// "/" or an index.html (so a link to another page or /api/* never overwrites the shell), a
// Content-Type other than text/html, and any body not stamped with this build (v=<build>).
export function canCacheIndex(meta, ctx) {
  if (!meta || meta.status !== 200) return false;
  if (meta.type !== "basic" || meta.redirected === true) return false;
  if (!meta.url) return false;
  let url;
  try {
    url = new URL(meta.url, ctx.origin);
  } catch (_) {
    return false;
  }
  if (url.origin !== ctx.origin) return false;
  const p = url.pathname;
  if (!(p === "/" || p.endsWith("/") || p.endsWith("/index.html"))) return false;
  const ct = String(meta.contentType || "").trim().toLowerCase();
  if (!(ct === "text/html" || ct.startsWith("text/html;"))) return false;
  if (typeof meta.body !== "string" || !meta.body.includes(`v=${ctx.build}`)) return false;
  return true;
}
