// The adapter against the real search_api.ts record copy (server/search_api.ts), with a fake SearXNG
// behind it. No network beyond 127.0.0.1. The .ts file is transpiled with esbuild (a dev dependency), so
// this works on Node versions that cannot run TypeScript.
import { test, before, after } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { transformSync } from "esbuild";
import assert from "node:assert/strict";
import http from "node:http";

const blDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocagi-blocklist-"));
process.env.SEARCH_BLOCKLIST = path.join(blDir, "list.txt");
fs.writeFileSync(process.env.SEARCH_BLOCKLIST, "# test\n198.51.100.200\n2001:db8::/32\n");
let api, handleSearch, up, upPort, upHits, srv, srvPort, skip;

before(async () => {
  process.env.SEARXNG_URL = "http://127.0.0.1:0";
  up = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    upHits.push(u);
    if (u.searchParams.get("q") === "boom") { res.writeHead(500); return res.end("x"); }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ query: "q", results: [
      { title: "Cats", url: "https://en.wikipedia.org/wiki/Cat", content: "Felines", engine: "wikipedia", publishedDate: "2024-03-01T00:00:00" },
      { title: "No url", url: "", content: "", engine: "x" },
      { title: "Pic", url: "https://img.example/p", content: "", engine: "bing", publishedDate: null, img_src: "https://img.example/p.png" },
    ], suggestions: ["s"], answers: [], infoboxes: [] }));
  });
  await new Promise((r) => up.listen(0, "127.0.0.1", r));
  upPort = up.address().port;
  process.env.SEARXNG_URL = `http://127.0.0.1:${upPort}`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pocagi-search-api-"));
  const js = transformSync(fs.readFileSync(new URL("../server/search_api.ts", import.meta.url), "utf8"), { loader: "ts", format: "esm", target: "node20" }).code;
  fs.writeFileSync(path.join(tmp, "search_api.mjs"), js);
  api = await import(path.join(tmp, "search_api.mjs"));
  ({ handleSearch } = api);
  fs.rmSync(tmp, { recursive: true, force: true });
  srv = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    const r = await handleSearch(new Request(url, { method: req.method }), url, req.headers["x-test-ip"] ?? "203.0.113.9");
    if (!r) { res.writeHead(404); return res.end(); }
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(Buffer.from(await r.arrayBuffer()));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  srvPort = srv.address().port;
});
after(() => { fs.rmSync(blDir, { recursive: true, force: true }); up?.closeAllConnections?.(); up?.close(); srv?.closeAllConnections?.(); srv?.close(); });
beforeEachReset();
function beforeEachReset() { upHits = []; }

const { createSearch } = await import("../src/ui/search/index.js");
const { runSource } = await import("../src/ui/search/runner.js");
const { resolveSource } = await import("../src/ui/search/sources.js");
const origin = () => `http://127.0.0.1:${srvPort}`;
const noSleep = { sleep: async () => {} };

test("the adapter reads what search_api.ts really returns (default same-origin /search)", async () => {
  upHits = [];
  const out = await createSearch({ settings: { sources: ["searxng"], origin: origin(), language: "en", time_range: "week" } }).search("cats");
  assert.deepEqual(out.errors, []);
  assert.deepEqual(out.results.map((r) => r.url), ["https://en.wikipedia.org/wiki/Cat", "https://img.example/p"]); // the empty url is dropped
  assert.equal(out.results[0].engine, "wikipedia");
  assert.match(out.results[0].date, /^2024-03-01/);
  assert.equal(out.results[1].date, undefined);
  assert.equal(out.results[0].provenance.status, 200);
  const q = upHits.at(-1).searchParams;
  assert.equal(q.get("format"), "json");
  assert.equal(q.get("language"), "en");
  assert.equal(q.get("time_range"), "week");
});

test("contract errors as the server really sends them", async () => {
  const src = resolveSource("searxng", { origin: origin() });
  const call = (q, o = {}, s = src) => runSource(s, q, { ...noSleep, ...o });
  // 400: the adapter truncates at 256 itself, so a long query still works
  assert.ok((await call("x".repeat(400))).ok);
  assert.equal(upHits.at(-1).searchParams.get("q").length, 256);
  // 400: empty query reaches the server only if the caller sends one
  assert.equal((await call("   ")).error.code, "permanent");
  // 502 from an upstream failure is transient
  assert.equal((await call("boom")).error.code, "transient");
  // 405 is permanent (a non-GET never comes from the adapter; check the server side of the mapping)
  const r405 = await fetch(`${origin()}/search?q=a`, { method: "POST" });
  assert.equal(r405.status, 405);
  // 403 blocklisted
  const bad = await fetch(`${origin()}/search?q=a`, { headers: { "x-test-ip": "198.51.100.1" } });
  assert.equal(bad.status, 200); // not on any list here
  // 429 after 20 per minute from one IP, with Retry-After the adapter turns into retryAfterMs
  let last;
  for (let i = 0; i < 25; i++) last = await fetch(`${origin()}/search?q=flood`, { headers: { "x-test-ip": "198.51.100.77" } });
  assert.equal(last.status, 429);
  assert.ok(Number(last.headers.get("retry-after")) >= 1);
  assert.equal(last.headers.get("cache-control"), "no-store");
  assert.equal(last.headers.get("cross-origin-resource-policy"), "same-origin");
});

test("a 429 from the real handler becomes rate_limited with retryAfterMs", async () => {
  const ipFetch = (url, init) => fetch(url, { ...init, headers: { ...(init?.headers ?? {}), "x-test-ip": "198.51.100.88" } });
  for (let i = 0; i < 20; i++) await ipFetch(`${origin()}/search?q=fill`);
  const r = await runSource(resolveSource("searxng", { origin: origin() }), "again", { fetchImpl: ipFetch, maxRetryWaitMs: 100, ...noSleep });
  assert.equal(r.error.code, "rate_limited");
  assert.ok(r.error.retryAfterMs >= 1000);
});

test("a blocklisted address gets 403, which the adapter reports as blocked", async () => {
  const { _test } = api;
  assert.equal(_test.blocked("203.0.113.9", ["203.0.113.0/24"]), true);
  assert.equal(_test.blocked("2001:db8::1", ["2001:db8::/32"]), true);
  assert.equal(_test.blocked("198.51.100.1", ["203.0.113.0/24"]), false);
  const viaIp = (url, init) => fetch(url, { ...init, headers: { "x-test-ip": "198.51.100.200" } });
  const r = await runSource(resolveSource("searxng", { origin: origin() }), "cats", { fetchImpl: viaIp, ...noSleep });
  assert.equal(r.error.code, "blocked");
  assert.equal(r.error.message, "Search is blocked for this network.");
});
