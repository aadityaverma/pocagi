// A fake HTTP server for the search tests: no real network. `route(host, path)` handlers are
// keyed "host/path"; a fetchImpl rewrites https://host/path?query to http://127.0.0.1:port/host/path?query.
import http from "node:http";

export async function startFake() {
  const routes = new Map();
  const seen = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    seen.push({ path: u.pathname, search: u.searchParams, headers: req.headers });
    const h = routes.get(u.pathname.replace(/^\//, ""));
    if (!h) { res.writeHead(404); return res.end("no route"); }
    h(req, res, u);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const fetchImpl = (url, init) => {
    const u = new URL(url);
    return fetch(`http://127.0.0.1:${port}/${u.host}${u.pathname}${u.search}`, init);
  };
  return {
    seen,
    fetchImpl,
    on: (key, h) => routes.set(key, h),
    json: (key, body, status = 200, headers = {}) =>
      routes.set(key, (_q, res) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(typeof body === "function" ? JSON.stringify(body()) : JSON.stringify(body)); }),
    close: () => { server.closeAllConnections?.(); server.close(); },
  };
}
