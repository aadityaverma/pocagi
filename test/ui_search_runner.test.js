import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startFake } from "./_search_fake.js";
import { runSource } from "../src/ui/search/runner.js";
import { SOURCES, resolveSource } from "../src/ui/search/sources.js";
import { SearchError, parseRetryAfter } from "../src/ui/search/errors.js";

let f;
before(async () => { f = await startFake(); });
after(() => f.close());
const noSleep = { sleep: async () => {} };
const run = (id, q, o = {}, settings) => runSource(resolveSource(id, settings), q, { fetchImpl: f.fetchImpl, ...noSleep, ...o });

// ---- each source's parsing ----------------------------------------------------------------

test("searxng: json results, needs a configured base url, sends format=json", async () => {
  // default is same-origin: it needs a page origin to resolve against, and goes to <origin>/search
  assert.equal(resolveSource("searxng"), null);
  assert.equal(resolveSource("searxng", { origin: "https://pocagi.com" }).baseUrl, "https://pocagi.com/");
  assert.equal(resolveSource("searxng", { origin: "https://pocagi.com", baseUrls: { searxng: "" } }).baseUrl, "https://pocagi.com/"); // empty = unset
  assert.equal(resolveSource("searxng", { origin: "https://pocagi.com", baseUrls: { searxng: "https://own.example" } }).baseUrl, "https://own.example");
  f.json("pocagi.test/search", { results: [{ title: "Same", url: "https://a.org/s", content: "" }] });
  const same = await run("searxng", "q", {}, { origin: "https://pocagi.test" });
  assert.ok(same.ok, same.error?.message);
  assert.equal(f.seen.at(-1).path, "/pocagi.test/search");
  f.json("s.example/search", { results: [{ title: "T1", url: "https://a.org/x", content: "C1", publishedDate: "2024-03-01T00:00:00" }, { title: "T2", url: "https://b.org/y", content: "C2" }] });
  const r = await run("searxng", "cats", {}, { baseUrls: { searxng: "https://s.example" } });
  assert.ok(r.ok, r.error?.message);
  assert.deepEqual(r.results.map((x) => x.title), ["T1", "T2"]);
  assert.equal(r.results[0].snippet, "C1");
  assert.match(r.results[0].date, /^2024-03-01/);
  const q = f.seen.at(-1).search;
  assert.equal(q.get("format"), "json");
  assert.equal(q.get("q"), "cats");
});

test("searxng: a base url with a path prefix is kept", async () => {
  f.json("s.example/searx/search", { results: [{ title: "P", url: "https://p.org/", content: "" }] });
  const r = await run("searxng", "x", {}, { baseUrls: { searxng: "https://s.example/searx/" } });
  assert.ok(r.ok, r.error?.message);
});

test("wikipedia: search plus intro summary in one request, in rank order", async () => {
  f.json("en.wikipedia.org/w/api.php", { query: { pages: [
    { pageid: 2, index: 2, title: "Second", fullurl: "https://en.wikipedia.org/wiki/Second", extract: "Two." },
    { pageid: 1, index: 1, title: "First", fullurl: "https://en.wikipedia.org/wiki/First", extract: "One." },
  ] } });
  const r = await run("wikipedia", "numbers");
  assert.deepEqual(r.results.map((x) => [x.title, x.snippet]), [["First", "One."], ["Second", "Two."]]);
  const q = f.seen.at(-1).search;
  assert.equal(q.get("origin"), "*");
  assert.equal(q.get("exintro"), "1");
});

test("wikidata: entity search with a url built from the id", async () => {
  f.json("www.wikidata.org/w/api.php", { search: [{ id: "Q42", label: "Douglas Adams", description: "English writer" }] });
  const r = await run("wikidata", "adams");
  assert.deepEqual(r.results[0].url, "https://www.wikidata.org/wiki/Q42");
  assert.equal(r.results[0].snippet, "English writer");
});

test("openalex: prefers the doi, falls back to the openalex id", async () => {
  f.json("api.openalex.org/works", { results: [
    { id: "https://openalex.org/W1", display_name: "Paper A", doi: "https://doi.org/10.1/a", publication_date: "2023-05-02" },
    { id: "https://openalex.org/W2", display_name: "Paper B", doi: null, publication_date: "2020-01-01" },
  ] });
  const r = await run("openalex", "x");
  assert.deepEqual(r.results.map((x) => x.url), ["https://doi.org/10.1/a", "https://openalex.org/W2"]);
  assert.match(r.results[0].date, /^2023-05-02/);
});

test("arxiv: parses the Atom feed", async () => {
  f.on("export.arxiv.org/api/query", (_q, res) => {
    res.writeHead(200, { "content-type": "application/atom+xml" });
    res.end(`<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>q</title>
      <entry><id>http://arxiv.org/abs/2401.00001v1</id><published>2024-01-01T00:00:00Z</published><title>Deep
      Things</title><summary> We study   things. </summary></entry></feed>`);
  });
  const r = await run("arxiv", "things");
  assert.equal(r.results[0].title, "Deep Things");
  assert.equal(r.results[0].snippet, "We study things.");
  assert.equal(r.results[0].url, "http://arxiv.org/abs/2401.00001v1");
});

test("arxiv: a reply that is not Atom is schema_invalid", async () => {
  f.on("export.arxiv.org/api/query", (_q, res) => { res.writeHead(200); res.end("<html>nope</html>"); });
  const r = await run("arxiv", "x");
  assert.equal(r.error.code, "schema_invalid");
});

test("crossref: array title, date-parts, JATS abstract stripped", async () => {
  f.json("api.crossref.org/works", { message: { items: [{ title: ["A Study"], URL: "https://doi.org/10.2/b", issued: { "date-parts": [[2021, 7, 4]] }, abstract: "<jats:p>Hello <b>there</b></jats:p>" }] } });
  const r = await run("crossref", "study");
  assert.equal(r.results[0].title, "A Study");
  assert.match(r.results[0].date, /^2021-07-04/);
  assert.equal(r.results[0].snippet, "Hello there");
});

test("ddg instant: abstract becomes the lead result, nested topic groups are flattened", async () => {
  f.json("api.duckduckgo.com/", { Heading: "Cat", AbstractURL: "https://en.wikipedia.org/wiki/Cat", AbstractText: "A small animal.",
    RelatedTopics: [{ Text: "Kitten - young cat", FirstURL: "https://duckduckgo.com/Kitten" }, { Name: "Group", Topics: [{ Text: "Lion - big cat", FirstURL: "https://duckduckgo.com/Lion" }] }] });
  const r = await run("ddg_instant", "cat");
  assert.deepEqual(r.results.map((x) => x.title), ["Cat", "Kitten - young cat", "Lion - big cat"]);
});

test("ddg instant: no abstract and no topics gives an empty, successful result", async () => {
  f.json("api.duckduckgo.com/", { Heading: "", AbstractURL: "", RelatedTopics: [] });
  const r = await run("ddg_instant", "zzzz");
  assert.ok(r.ok);
  assert.equal(r.results.length, 0);
});

test("every built-in source documents its CORS and terms status", () => {
  for (const s of Object.values(SOURCES)) {
    assert.ok(s.cors && s.terms, `${s.id} lacks cors/terms notes`);
    assert.equal(s.auth.type, "none"); // no paid keyed source ships yet
  }
});

// ---- provenance ----------------------------------------------------------------------------

test("each result carries source, fetch time and HTTP status, never page content", async () => {
  f.json("www.wikidata.org/w/api.php", { search: [{ id: "Q1", label: "Universe", description: "all" }] });
  const r = await run("wikidata", "u", { now: () => Date.parse("2026-01-02T03:04:05Z") });
  const p = r.results[0].provenance;
  assert.equal(p.status, 200);
  assert.equal(p.fetchedAt, "2026-01-02T03:04:05.000Z");
  assert.equal(p.via, "wikidata");
  assert.equal(p.endpoint, "https://www.wikidata.org/w/api.php"); // no query string
});

// ---- pagination ----------------------------------------------------------------------------

test("pagination stops at max_pages even when the source has more", async () => {
  let calls = 0;
  f.on("pg.example/search", (_q, res, u) => {
    calls += 1;
    const p = Number(u.searchParams.get("pageno"));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ results: [{ title: `r${p}a`, url: `https://x.org/${p}a` }, { title: `r${p}b`, url: `https://x.org/${p}b` }] }));
  });
  const src = { ...resolveSource("searxng", { baseUrls: { searxng: "https://pg.example" } }), pagination: { type: "page", param: "pageno", max_pages: 3 } };
  const r = await runSource(src, "q", { fetchImpl: f.fetchImpl, limit: 2, ...noSleep });
  assert.equal(calls, 3);
  assert.equal(r.pages, 3);
  assert.equal(r.results.length, 6);
});

test("pagination stops early on an empty page, and offset/cursor styles work", async () => {
  let calls = 0;
  f.on("pg2.example/search", (_q, res, u) => {
    calls += 1;
    res.writeHead(200, { "content-type": "application/json" });
    const start = Number(u.searchParams.get("start"));
    res.end(JSON.stringify({ results: start === 0 ? [{ title: "a", url: "https://x.org/a" }] : [], next: start === 0 ? "c2" : null }));
  });
  const base = { id: "t", baseUrl: "https://pg2.example", endpoint: "/search", params: { q: "{q}" }, resultsPath: "results", map: { title: "title", url: "url" }, auth: { type: "none" } };
  await runSource({ ...base, pagination: { type: "offset", param: "start", size: 1, max_pages: 5 } }, "q", { fetchImpl: f.fetchImpl, limit: 1 });
  assert.equal(calls, 2);
  calls = 0;
  const seenCursor = [];
  f.on("pg3.example/search", (_q, res, u) => {
    seenCursor.push(u.searchParams.get("cur"));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ results: [{ title: "a", url: `https://x.org/${seenCursor.length}` }], next: seenCursor.length < 9 ? `c${seenCursor.length}` : null }));
  });
  await runSource({ ...base, baseUrl: "https://pg3.example", pagination: { type: "cursor", param: "cur", cursorPath: "next", max_pages: 3 } }, "q", { fetchImpl: f.fetchImpl, limit: 1 });
  assert.deepEqual(seenCursor, [null, "c1", "c2"]);
});

// ---- typed errors and retry rules ------------------------------------------------------------

const hits = (key, statuses, headers = {}) => {
  const state = { n: 0 };
  f.on(key, (_q, res) => {
    const st = statuses[Math.min(state.n++, statuses.length - 1)];
    res.writeHead(st, { "content-type": "application/json", ...headers });
    res.end(st === 200 ? JSON.stringify({ search: [{ id: "Q1", label: "ok" }] }) : JSON.stringify({ error: "x" }));
  });
  return state;
};

test("401 is auth_failed and is not retried", async () => {
  const s = hits("www.wikidata.org/w/api.php", [401]);
  const r = await run("wikidata", "q");
  assert.equal(r.error.code, "auth_failed");
  assert.equal(s.n, 1);
});

test("404 and 400 are permanent and not retried", async () => {
  for (const st of [404, 400]) {
    const s = hits("www.wikidata.org/w/api.php", [st]);
    const r = await run("wikidata", "q");
    assert.equal(r.error.code, "permanent");
    assert.equal(s.n, 1);
  }
});

test("403 from SearXNG means this network is blocklisted: blocked, not retried", async () => {
  const st = hits("k.example/search", [403]);
  const r = await run("searxng", "q", {}, { baseUrls: { searxng: "https://k.example" } });
  assert.equal(r.error.code, "blocked");
  assert.equal(r.error.message, "Search is blocked for this network.");
  assert.equal(st.n, 1);
});

test("403 on another keyless source is permanent, on a keyed one auth_failed", async () => {
  hits("www.wikidata.org/w/api.php", [403]);
  assert.equal((await run("wikidata", "q")).error.code, "permanent");
  hits("k.example/search", [403]);
  const keyed = { ...resolveSource("searxng", { baseUrls: { searxng: "https://k.example" } }), auth: { type: "bearer" }, statusErrors: undefined };
  const r2 = await runSource(keyed, "q", { fetchImpl: f.fetchImpl, key: "tok-1234567", ...noSleep });
  assert.equal(r2.error.code, "auth_failed");
});

test("live /search contract: 400 and 405 permanent; 502, 503, 504 transient (retried once); 429 rate_limited with Retry-After", async () => {
  const cfg = { baseUrls: { searxng: "https://c.example" } };
  for (const [status, code, tries] of [[400, "permanent", 1], [405, "permanent", 1], [503, "transient", 2], [502, "transient", 2], [504, "transient", 2], [429, "rate_limited", 2]]) {
    const st = hits("c.example/search", [status], status === 429 ? { "retry-after": "3" } : {});
    const r = await run("searxng", "q", {}, cfg);
    assert.equal(r.error.code, code, `HTTP ${status}`);
    assert.equal(st.n, tries, `HTTP ${status} tries`);
    if (status === 429) assert.equal(r.error.retryAfterMs, 3000);
  }
});

test("searxng: query is capped at 256 chars; optional filters are sent only when valid; pages are capped at 5; never cached", async () => {
  f.json("c.example/search", { results: [{ title: "x", url: "https://x.org/1", content: "", engine: "wikipedia" }] });
  const cfg = { baseUrls: { searxng: "https://c.example" } };
  let init;
  const spy = (u, i) => { init = i; return f.fetchImpl(u, i); };
  const r = await run("searxng", "é".repeat(400), { fetchImpl: spy, vars: { language: "en-GB", time_range: "week", categories: "news" } }, cfg);
  assert.equal(f.seen.at(-1).search.get("q").length, 256);
  assert.equal(f.seen.at(-1).search.get("language"), "en-GB");
  assert.equal(f.seen.at(-1).search.get("time_range"), "week");
  assert.equal(f.seen.at(-1).search.get("categories"), "news");
  assert.equal(init.cache, "no-store");
  assert.equal(r.results[0].engine, "wikipedia");
  await run("searxng", "q", {}, cfg);
  assert.equal(f.seen.at(-1).search.has("language"), false); // empty = omitted
  const many = { ...resolveSource("searxng", cfg), pagination: { type: "page", param: "pageno", max_pages: 50 } };
  f.on("c.example/search", (_q, res, u) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ results: [{ title: "p", url: `https://x.org/${u.searchParams.get("pageno")}` }] })); });
  const big = await runSource(many, "q", { fetchImpl: f.fetchImpl, limit: 1 });
  assert.equal(big.pages, 5);
});

test("429 is rate_limited with retryAfterMs, retried once then surfaced", async () => {
  const s = hits("www.wikidata.org/w/api.php", [429], { "retry-after": "2" });
  const slept = [];
  const r = await run("wikidata", "q", { sleep: async (ms) => slept.push(ms) });
  assert.equal(r.error.code, "rate_limited");
  assert.equal(r.error.retryAfterMs, 2000);
  assert.equal(s.n, 2); // 1 try + 1 retry (retries: 1)
  assert.deepEqual(slept, [2000]);
});

test("a rate limit that clears is retried and succeeds", async () => {
  const s = hits("www.wikidata.org/w/api.php", [429, 200], { "retry-after": "1" });
  const r = await run("wikidata", "q");
  assert.ok(r.ok);
  assert.equal(s.n, 2);
});

test("a very long Retry-After is reported, not waited out", async () => {
  const s = hits("www.wikidata.org/w/api.php", [429], { "retry-after": "600" });
  const slept = [];
  const r = await run("wikidata", "q", { sleep: async (ms) => slept.push(ms) });
  assert.equal(r.error.code, "rate_limited");
  assert.equal(r.error.retryAfterMs, 600000);
  assert.equal(s.n, 1);
  assert.deepEqual(slept, []);
});

test("5xx is transient and retried up to the cap", async () => {
  const s = hits("www.wikidata.org/w/api.php", [503]);
  const src = { ...resolveSource("wikidata"), retries: 3 };
  const r = await runSource(src, "q", { fetchImpl: f.fetchImpl, ...noSleep });
  assert.equal(r.error.code, "transient");
  assert.equal(s.n, 4);
});

test("a transient failure that recovers succeeds", async () => {
  hits("www.wikidata.org/w/api.php", [502, 200]);
  const r = await run("wikidata", "q");
  assert.ok(r.ok);
});

test("a connection that cannot be made is transient", async () => {
  const r = await runSource(resolveSource("wikidata"), "q", { fetchImpl: () => Promise.reject(new TypeError("fetch failed")), ...noSleep });
  assert.equal(r.error.code, "transient");
  assert.match(r.error.message, /CORS/);
});

test("a server that never answers times out (and is not retried)", async () => {
  let n = 0;
  f.on("www.wikidata.org/w/api.php", () => { n += 1; /* never responds */ });
  const src = { ...resolveSource("wikidata"), timeoutMs: 60 };
  const t0 = Date.now();
  const r = await runSource(src, "q", { fetchImpl: f.fetchImpl, ...noSleep });
  assert.equal(r.error.code, "timeout");
  assert.equal(n, 1);
  assert.ok(Date.now() - t0 < 2000);
});

test("a body that stalls after the headers also times out", async () => {
  f.on("www.wikidata.org/w/api.php", (_q, res) => { res.writeHead(200, { "content-type": "application/json" }); res.write('{"search":['); });
  const r = await runSource({ ...resolveSource("wikidata"), timeoutMs: 80 }, "q", { fetchImpl: f.fetchImpl, ...noSleep });
  assert.equal(r.error.code, "timeout");
});

test("bad JSON and a missing results list are schema_invalid", async () => {
  f.on("www.wikidata.org/w/api.php", (_q, res) => { res.writeHead(200); res.end("not json"); });
  assert.equal((await run("wikidata", "q")).error.code, "schema_invalid");
  f.json("www.wikidata.org/w/api.php", { unexpected: true });
  assert.equal((await run("wikidata", "q")).error.code, "schema_invalid");
});

test("every error is a SearchError with a code from the documented set", async () => {
  hits("www.wikidata.org/w/api.php", [500]);
  const r = await run("wikidata", "q");
  assert.ok(r.error instanceof SearchError);
  assert.equal(r.error.source, "wikidata");
  assert.ok(["auth_failed", "rate_limited", "timeout", "transient", "permanent", "schema_invalid", "blocked"].includes(r.error.code));
});

test("parseRetryAfter reads seconds and dates", () => {
  assert.equal(parseRetryAfter("3"), 3000);
  assert.equal(parseRetryAfter("Wed, 21 Oct 2026 07:28:10 GMT", Date.parse("Wed, 21 Oct 2026 07:28:00 GMT")), 10000);
  assert.equal(parseRetryAfter("soon"), undefined);
  assert.equal(parseRetryAfter(undefined), undefined);
});

// ---- keys never leak ------------------------------------------------------------------------

test("a key is sent in the configured place and never appears in an error", async () => {
  const KEY = "sk-SECRET-search-key-98765";
  const mk = (auth) => ({ id: "paid", baseUrl: "https://paid.example", endpoint: "/q", params: { q: "{q}" }, resultsPath: "r", map: { title: "t", url: "u" }, auth, retries: 0 });
  const echo = (st) => f.on("paid.example/q", (req, res, u) => { res.writeHead(st, { "content-type": "application/json" }); res.end(JSON.stringify({ r: [], echo: `${req.headers.authorization} ${req.headers["x-api-key"]} ${u.search}` })); });
  echo(200);
  await runSource(mk({ type: "bearer" }), "q", { fetchImpl: f.fetchImpl, key: KEY });
  assert.equal(f.seen.at(-1).headers.authorization, `Bearer ${KEY}`);
  await runSource(mk({ type: "header", name: "X-Api-Key" }), "q", { fetchImpl: f.fetchImpl, key: KEY });
  assert.equal(f.seen.at(-1).headers["x-api-key"], KEY);
  await runSource(mk({ type: "query", name: "api_key" }), "q", { fetchImpl: f.fetchImpl, key: KEY });
  assert.equal(f.seen.at(-1).search.get("api_key"), KEY);
  for (const st of [401, 403, 429, 500, 404]) {
    echo(st);
    for (const auth of [{ type: "bearer" }, { type: "query", name: "api_key" }]) {
      const r = await runSource(mk(auth), "q", { fetchImpl: f.fetchImpl, key: KEY, ...noSleep });
      assert.ok(!JSON.stringify(r.error.toJSON()).includes(KEY), `key leaked in ${st}`);
      assert.ok(!String(r.error.message).includes("api_key"));
    }
  }
  const nokey = await runSource(mk({ type: "bearer" }), "q", { fetchImpl: f.fetchImpl });
  assert.equal(nokey.error.code, "auth_failed");
  // a failing fetch whose own message contains the key is replaced by a fixed message
  const r = await runSource(mk({ type: "query", name: "api_key" }), "q", { fetchImpl: () => Promise.reject(new TypeError(`bad url ?api_key=${KEY}`)), key: KEY, ...noSleep });
  assert.ok(!r.error.message.includes(KEY));
});

// ---- allow / deny ---------------------------------------------------------------------------

test("a denied result domain yields a blocked error, not a silent drop", async () => {
  f.json("www.wikidata.org/w/api.php", { search: [{ id: "Q1", label: "A" }] });
  const r = await run("wikidata", "q", { policy: { deny: ["wikidata.org"] } });
  assert.equal(r.error.code, "blocked"); // the source host itself is denied
  f.json("api.openalex.org/works", { results: [{ id: "https://openalex.org/W1", display_name: "P", doi: "https://doi.org/10.1/a" }, { id: "https://openalex.org/W2", display_name: "Q", doi: "https://bad.example/p" }] });
  const r2 = await run("openalex", "q", { policy: { deny: ["bad.example"] } });
  assert.ok(r2.ok);
  assert.deepEqual(r2.results.map((x) => x.title), ["P"]);
  assert.equal(r2.blocked.length, 1);
  assert.equal(r2.blocked[0].code, "blocked");
  assert.equal(r2.blocked[0].domain, "bad.example");
});

test("an allow list blocks everything off the list; subdomains match; deny wins", async () => {
  f.json("api.openalex.org/works", { results: [
    { id: "https://openalex.org/W1", display_name: "P", doi: "https://www.doi.org/10.1/a" },
    { id: "https://openalex.org/W2", display_name: "Q", doi: "https://other.example/p" },
  ] });
  const r = await run("openalex", "q", { policy: { allow: ["openalex.org", "doi.org"] } });
  assert.deepEqual(r.results.map((x) => x.title), ["P"]);
  assert.equal(r.blocked[0].domain, "other.example");
  const r2 = await run("openalex", "q", { policy: { allow: ["doi.org"], deny: ["www.doi.org"] } });
  assert.equal(r2.error.code, "blocked"); // api.openalex.org is not on the allow list
  // per-source policy
  const src = { ...resolveSource("openalex"), policy: { deny: ["doi.org"] } };
  const r3 = await runSource(src, "q", { fetchImpl: f.fetchImpl, ...noSleep });
  assert.equal(r3.results.length, 1);
  assert.equal(r3.blocked.length, 1);
});

test("bytes sent and received are reported for the privacy meter", async () => {
  f.json("www.wikidata.org/w/api.php", { search: [{ id: "Q1", label: "A" }] });
  const b = { sent: 0, received: 0 };
  await run("wikidata", "q", { onBytes: (x) => { b.sent += x.sent ?? 0; b.received += x.received ?? 0; } });
  assert.ok(b.sent > 20);
  assert.ok(b.received > 20);
});
