// A tiny static "origin" for the release suite, in the spec's own process (no bun, no POCAGI_ROOT server): one listener
// serves a different build directory per Host name, can be switched "down" per host, and records every request.
//
// Why not server/app.ts: the cases need two origins that serve different builds at the same time (A on N+1, B on N) and
// an origin that can die in the middle of a test. Headers match server/app.ts (COOP/COEP/CORP on everything, no-store on
// index.html and sw.js).
//
// For test/e2e/release_review.spec.cjs a single path of a host can also be answered with anything else (`override`):
// another status, another body, or a redirect.
//
// Hosts look like rel-a-1.localhost:<port>. Chromium resolves *.localhost to loopback and treats it as a secure
// context, so a service worker registers; every host is its own origin with its own storage.
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "application/javascript", ".json": "application/json",
  ".wasm": "application/wasm", ".css": "text/css; charset=utf-8", ".webmanifest": "application/manifest+json",
  ".png": "image/png", ".ico": "image/x-icon",
};

async function startOrigin({ port = Number(process.env.E2E_RELEASE_PORT || 0) } = {}) {
  const hosts = new Map(); // name -> { root, down, hits: [{path, down, at}], overrides: Map(path -> spec) }
  const get = (name) => { if (!hosts.has(name)) hosts.set(name, { root: null, down: false, hits: [], overrides: new Map() }); return hosts.get(name); };

  const server = http.createServer((req, res) => {
    const name = String(req.headers.host || "").split(":")[0];
    const h = get(name);
    const url = new URL(req.url, "http://x");
    h.hits.push({ path: url.pathname, down: h.down, at: Date.now() });
    const o = h.overrides.get(url.pathname);
    if (h.down || (!h.root && !o)) { req.socket.destroy(); return; } // a dead origin: the connection just dies
    if (o) {
      res.writeHead(o.status ?? (o.location ? 302 : 200), {
        "content-type": TYPES[path.extname(url.pathname)] || "text/html; charset=utf-8",
        "cross-origin-opener-policy": "same-origin",
        "cross-origin-embedder-policy": "require-corp",
        "cross-origin-resource-policy": "same-origin",
        "cache-control": "no-store",
        ...(o.location ? { location: o.location } : {}),
        ...o.headers,
      });
      res.end(o.body ?? "");
      return;
    }
    let rel = decodeURIComponent(url.pathname);
    if (rel.endsWith("/")) rel += "index.html";
    const file = path.normalize(path.join(h.root, rel));
    if (!file.startsWith(h.root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404, { "content-type": "text/plain" }); res.end("not found"); return;
    }
    const headers = {
      "content-type": TYPES[path.extname(file)] || "application/octet-stream",
      "cross-origin-opener-policy": "same-origin",
      "cross-origin-embedder-policy": "require-corp",
      "cross-origin-resource-policy": "same-origin",
    };
    if (/(^|\/)(index\.html|sw\.js)$/.test(rel) || rel.startsWith("/release/")) headers["cache-control"] = "no-store";
    res.writeHead(200, headers);
    fs.createReadStream(file).pipe(res);
  });
  const listen = (addr) => new Promise((ok, bad) => { server.once("error", bad); server.listen(port, addr, () => { server.off("error", bad); ok(); }); });
  try { await listen("::"); } catch { await listen("0.0.0.0"); }
  const actualPort = server.address().port;

  return {
    port: actualPort,
    url: (host) => `http://${host}.localhost:${actualPort}`,
    /** Serve `siteDir` (a build's origin directory) for this host name. */
    serve(host, siteDir) { const h = get(`${host}.localhost`); h.root = path.resolve(siteDir); h.down = false; },
    /**
     * Answer `pathname` of this host (any query) with `spec` = { status?, body?, headers?, location? } instead of the
     * file; `headers` (lower-case names) replace the defaults. null removes it. A host with only overrides serves them.
     */
    override(host, pathname, spec) {
      const { overrides } = get(`${host}.localhost`);
      if (spec) overrides.set(pathname, spec);
      else overrides.delete(pathname);
    },
    setDown(host, down) { get(`${host}.localhost`).down = !!down; },
    /** Requests this origin has seen for the host (including ones refused while down). */
    hits(host) { return get(`${host}.localhost`).hits.slice(); },
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
  };
}

module.exports = { startOrigin };
