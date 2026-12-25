// Pure routing decision for the service worker (src/pwa/sw.js).
// No globals, no I/O, so it can be unit-tested in Node (test/pwa_routes.test.js).
//
// decide(req, ctx) -> "staged" | "network-first" | "cache-first" | "bypass"
//   req: { url, method, mode }      (url may be absolute or relative to ctx.origin)
//   ctx: { origin, build, scope?, activeBuild?, manifestHas? }
//        build        the 14-digit stamp this sw.js was built with
//        scope        absolute scope URL (default: origin + "/")
//        activeBuild  a peer-delivered build that is active, or null (spec 10.5)
//        verifying    D5 is on (stamped, pinned worker)
//        manifestHas  (relPath) -> bool: is the path in the active manifest (the peer build's when activeBuild is
//                     set, else the worker's own build's)
//
// Rules, in order (spec 10.6):
//   0. <scope>__pocagi/* (chunk and manifest stores) and sw.js / sw_kill.js themselves -> bypass. The worker never
//      answers its own script (10.9): sw.js matches SHELL_RE, so it is excluded explicitly.
//   1. Anything but GET (HEAD only when staged), anything cross-origin (Hugging Face, relay, Helia) -> bypass.
//   2. A request carrying build_check= -> bypass. The reload notice relies on seeing the live index.html. (With D5
//      on, a navigation carrying it is routed like any other.)
//   3. A peer-delivered build is active: navigations and every path in its manifest -> staged (answered from
//      verified chunks, never from the network); everything else -> bypass.
//   4. Own build active: navigations (index.html, or an .html file of the manifest: stagedPath) -> network-first (caller applies the 3 s timeout, the cached
//      shell fallback and the D5 check); model weights -> bypass; shell assets carrying ?v=<this build> -> cache-first
//      (D5 check on a miss).
//      With D5 on, a shell asset carrying ?v=<another build> -> network-first, checked against that build's signed
//      manifest.
//   5. Unstamped same-origin assets listed in the own manifest -> network-first with the hash check (spec 10.6, 13.5).
//   6. With D5 on, any other in-scope .js/.mjs/.wasm -> network-first, where the unlisted file gets a 502.
//   7. Everything else -> bypass.
//
// OUTSIDE D5 (spec 10.6.2). The worker checks none of these:
//   - sw.js and sw_kill.js, the first visit (no worker yet), and a worker without pins or a stamp;
//   - cross-origin and non-GET requests (and HEAD), build_check= fetches, __pocagi/*;
//   - model and weight paths (MODEL_RE: /models/, "weights", .bin .onnx .gguf ...), whatever they contain;
//   - same-origin files outside the scope, and unlisted files that are not .js/.mjs/.wasm (with no ?v= of another
//     build): images, fonts, data, unstamped css. A script served under such a name is not caught.

export const NAV_TIMEOUT_MS = 3000;

const MODEL_RE = /(\/models?\/|weights|\.(bin|safetensors|gguf|onnx|task|tflite)$)/i;
const SHELL_RE = /\.(js|mjs|wasm|css|html|woff2?|ttf|otf|gz|traineddata|json)$/i;
const CODE_RE = /\.(js|mjs|wasm)$/i;
const WORKER_SCRIPT_RE = /(^|\/)(sw|sw_kill)\.js$/i;

/** Path of a same-origin URL relative to the scope ("" for the scope root), or null when outside the scope. */
export function relPath(url, ctx) {
  const sp = new URL(ctx.scope || `${ctx.origin}/`).pathname;
  return url.pathname.startsWith(sp) ? url.pathname.slice(sp.length) : null;
}

/**
 * The manifest path a request maps to. A navigation to an .html file the manifest lists (pay.html) is that file;
 * every other navigation and directory path is the app, index.html.
 */
export function stagedPath(req, url, ctx) {
  const path = url.pathname;
  const rel = relPath(url, ctx);
  if (path === "/" || path.endsWith("/") || path.endsWith("/index.html")) return "index.html";
  if (req.mode === "navigate" && !(rel?.endsWith(".html") && ctx.manifestHas?.(rel))) return "index.html";
  return rel;
}

export function decide(req, ctx) {
  const method = (req.method || "GET").toUpperCase();
  let url;
  try {
    url = new URL(req.url, ctx.origin);
  } catch (_) {
    return "bypass";
  }
  if (url.origin !== ctx.origin) return "bypass";
  const path = url.pathname;
  if (path.includes("/__pocagi/") || WORKER_SCRIPT_RE.test(path)) return "bypass";
  if (method !== "GET" && method !== "HEAD") return "bypass";
  // The reload probe fetches; a navigation carrying build_check would run unchecked HTML, so D5 takes it.
  if (url.searchParams.has("build_check") && !(ctx.verifying && req.mode === "navigate")) return "bypass";

  const isNav = req.mode === "navigate" || path === "/" || path.endsWith("/") || path.endsWith("/index.html");
  const rel = relPath(url, ctx);
  // With D5 on, a shell asset stamped by ANOTHER build (the first load after a deploy) is checked against that build.
  const v = url.searchParams.get("v");
  const otherStamp = !!ctx.verifying && v !== ctx.build && /^\d{14}$/.test(v ?? "") && SHELL_RE.test(path) && !MODEL_RE.test(path);

  // With D5 on, code no manifest lists is still routed, so the worker can refuse it.
  const code = !!ctx.verifying && method === "GET" && !!rel && CODE_RE.test(path) && !MODEL_RE.test(path);

  if (ctx.activeBuild && ctx.activeBuild !== ctx.build) {
    if (isNav) return "staged";
    if (rel && !MODEL_RE.test(path) && ctx.manifestHas && ctx.manifestHas(rel)) return "staged";
    return code || (otherStamp && method === "GET") ? "network-first" : "bypass";
  }

  if (method !== "GET") return "bypass";
  if (isNav) return "network-first";
  if (MODEL_RE.test(path)) return "bypass";
  if (SHELL_RE.test(path) && url.searchParams.get("v") === ctx.build) return "cache-first";
  if (code || otherStamp || (rel && ctx.manifestHas && ctx.manifestHas(rel))) return "network-first";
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
