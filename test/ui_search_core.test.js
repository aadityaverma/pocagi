import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startFake } from "./_search_fake.js";
import { mergeResults, normalizeUrl } from "../src/ui/search/rank.js";
import { createSearch, sourcesBlock, sourceList } from "../src/ui/search/index.js";
import { runUiTurn, prepareUiRequest } from "../src/ui/harness.js";
import { estimateTokens } from "../src/ui/context.js";

let f;
before(async () => { f = await startFake(); });
after(() => f.close());
const noSleep = async () => {};

// ---- dedup and ranking ------------------------------------------------------------------------

test("normalizeUrl ignores scheme-less differences: www, fragment, trailing slash, tracking params", () => {
  const a = normalizeUrl("https://www.Example.com/a/?utm_source=x&b=2&a=1#top");
  assert.equal(a, normalizeUrl("https://example.com/a?a=1&b=2"));
  assert.notEqual(a, normalizeUrl("https://example.com/other"));
});

const R = (title, url, o = {}) => ({ title, url, snippet: "", source: o.source ?? "s1", date: o.date });

test("duplicate URLs are merged across sources; the URL found twice ranks first", () => {
  const out = mergeResults([
    [R("A", "https://a.org/x"), R("B", "https://b.org/y")],
    [R("B again", "https://www.b.org/y/", { source: "s2" }), R("C", "https://c.org/z", { source: "s2" })],
  ]);
  assert.deepEqual(out.map((r) => r.url), ["https://b.org/y", "https://a.org/x", "https://c.org/z"]);
  assert.deepEqual(out[0].also, ["s2"]);
  assert.equal(out.filter((r) => /b\.org/.test(r.url)).length, 1);
});

test("merge keeps the snippet and date from whichever copy has them", () => {
  const out = mergeResults([[R("A", "https://a.org/x")], [{ ...R("A", "https://a.org/x", { source: "s2" }), snippet: "text", date: "2024-01-01T00:00:00.000Z" }]]);
  assert.equal(out[0].snippet, "text");
  assert.equal(out[0].date, "2024-01-01T00:00:00.000Z");
});

test("ties go to the newer result, then to source order", () => {
  const out = mergeResults([
    [R("old", "https://a.org/old", { date: "2020-01-01T00:00:00.000Z" })],
    [R("new", "https://a.org/new", { date: "2024-01-01T00:00:00.000Z", source: "s2" })],
    [R("undated", "https://a.org/none", { source: "s3" })],
  ]);
  assert.deepEqual(out.map((r) => r.title), ["new", "old", "undated"]);
});

test("limit caps the merged list", () => {
  const list = Array.from({ length: 10 }, (_, i) => R(`t${i}`, `https://a.org/${i}`));
  assert.equal(mergeResults([list], { limit: 4 }).length, 4);
});

// ---- createSearch ------------------------------------------------------------------------------

function seed() {
  f.json("en.wikipedia.org/w/api.php", { query: { pages: [{ index: 1, title: "Cats", fullurl: "https://en.wikipedia.org/wiki/Cat", extract: "Small felines." }] } });
  f.json("s.example/search", { results: [{ title: "Cat facts", url: "https://en.wikipedia.org/wiki/Cat/", content: "dup of wiki" }, { title: "Pets", url: "https://pets.org/cats", content: "c" }] });
}

test("search merges sources, drops the duplicate URL and reports per-source status", async () => {
  seed();
  const s = createSearch({ fetchImpl: f.fetchImpl, sleep: noSleep, settings: { sources: ["wikipedia", "searxng"], baseUrls: { searxng: "https://s.example" } } });
  const out = await s.search("cats");
  assert.deepEqual(out.results.map((r) => r.url).sort(), ["https://en.wikipedia.org/wiki/Cat", "https://pets.org/cats"]);
  assert.deepEqual(out.sources.map((x) => [x.id, x.ok, x.status]), [["wikipedia", true, 200], ["searxng", true, 200]]);
  assert.deepEqual(out.errors, []);
});

test("a source that fails does not hide the others; its typed error is reported", async () => {
  seed();
  f.json("s.example/search", {}, 500);
  const s = createSearch({ fetchImpl: f.fetchImpl, sleep: noSleep, settings: { sources: ["wikipedia", "searxng"], baseUrls: { searxng: "https://s.example" } } });
  const out = await s.search("cats");
  assert.equal(out.results.length, 1);
  assert.equal(out.errors[0].code, "transient");
  assert.equal(out.errors[0].source, "searxng");
});

test("SearXNG without a page origin or address is reported, not guessed", async () => {
  const s = createSearch({ fetchImpl: f.fetchImpl, settings: { sources: ["searxng"] } });
  const out = await s.search("x");
  assert.equal(out.errors[0].code, "permanent");
  assert.match(out.errors[0].message, /not set up/);
});

test("the query is masked before it is sent; nothing personal reaches the server", async () => {
  seed();
  const s = createSearch({ fetchImpl: f.fetchImpl, settings: { sources: ["wikipedia"] } });
  const out = await s.search("is jane@example.com in the news? ABCDE1234F");
  assert.equal(out.query, "is [REDACTED:email] in the news? [REDACTED:pan]");
  assert.deepEqual(out.masked, { pan: 1, email: 1 });
  const sent = f.seen.at(-1).search.get("gsrsearch");
  assert.ok(!/jane|ABCDE/.test(sent));
  const raw = createSearch({ fetchImpl: f.fetchImpl, settings: { sources: ["wikipedia"], mask: false } });
  assert.match((await raw.search("jane@example.com")).query, /jane@/);
});

test("global deny list produces blocked errors alongside the results", async () => {
  seed();
  const s = createSearch({ fetchImpl: f.fetchImpl, sleep: noSleep, settings: { sources: ["searxng"], baseUrls: { searxng: "https://s.example" }, policy: { deny: ["pets.org"] } } });
  const out = await s.search("cats");
  assert.ok(out.results.every((r) => !/pets\.org/.test(r.url)));
  assert.ok(out.errors.some((e) => e.code === "blocked" && e.domain === "pets.org"));
});

test("searxFilters drops values the server would reject", async () => {
  const { searxFilters } = await import("../src/ui/search/index.js");
  assert.deepEqual(searxFilters({ language: "en", time_range: "day", categories: "it" }), { language: "en", time_range: "day", categories: "it" });
  assert.deepEqual(searxFilters({ language: "english", time_range: "decade", categories: "files" }), {});
  assert.deepEqual(searxFilters({ language: "en-gb" }), {});
});

test("an empty query makes no request", async () => {
  const n = f.seen.length;
  const out = await createSearch({ fetchImpl: f.fetchImpl }).search("   ");
  assert.equal(out.results.length, 0);
  assert.equal(f.seen.length, n);
});

test("search bytes go to onBytes (the privacy meter feed)", async () => {
  seed();
  const b = { sent: 0, received: 0 };
  const s = createSearch({ fetchImpl: f.fetchImpl, settings: { sources: ["wikipedia"] }, onBytes: (x) => { b.sent += x.sent ?? 0; b.received += x.received ?? 0; } });
  await s.search("cats");
  assert.ok(b.sent > 0 && b.received > 0);
});

test("a key given to a source is not echoed in the outcome", async () => {
  const KEY = "tok-SECRET-123456";
  const registry = { paid: { id: "paid", label: "Paid", baseUrl: "https://paid.example", endpoint: "/q", params: { q: "{q}" }, resultsPath: "r", map: { title: "t", url: "u" }, auth: { type: "bearer" }, retries: 0 } };
  f.on("paid.example/q", (_q, res) => { res.writeHead(401, { "content-type": "application/json" }); res.end(JSON.stringify({ error: `bad ${KEY}` })); });
  const out = await createSearch({ registry, fetchImpl: f.fetchImpl, keys: { paid: KEY }, settings: { sources: ["paid"] } }).search("q");
  assert.equal(out.errors[0].code, "auth_failed");
  assert.ok(!JSON.stringify(out).includes(KEY));
});

// ---- sources block + harness hook -----------------------------------------------------------------

const outcome = (n) => ({ query: "cats", results: Array.from({ length: n }, (_, i) => ({ title: `Title ${i}`, url: `https://site${i}.org/p`, snippet: "x".repeat(300), date: "2024-05-06T00:00:00.000Z", source: "wikipedia", provenance: { fetchedAt: "t", status: 200 } })), errors: [], masked: {} });

test("sourcesBlock numbers results, marks them untrusted, and stays within the token cap", () => {
  const b = sourcesBlock(outcome(6), { maxTokens: 200 });
  assert.match(b.text, /untrusted/);
  assert.match(b.text, /\[1\] Title 0 \(site0\.org, 2024-05-06\)/);
  assert.ok(estimateTokens(b.text) <= 200 + 4, `${estimateTokens(b.text)} tokens`);
  assert.ok(b.items.length > 0 && b.items.length < 6);
  assert.equal(b.text.split("\n").filter((l) => /^\[\d+\]/.test(l)).length, b.items.length);
  assert.equal(sourcesBlock(outcome(3), { maxTokens: 5 }).text, ""); // nothing fits: no block at all
  assert.equal(sourcesBlock(outcome(0)).text, "");
});

test("sourceList carries url, host, source, fetch time and status for the UI", () => {
  const l = sourceList(outcome(1).results);
  assert.deepEqual(l[0], { n: 1, title: "Title 0", url: "https://site0.org/p", host: "site0.org", source: "wikipedia", date: "2024-05-06T00:00:00.000Z", fetchedAt: "t", status: 200 });
});

function fakeEngine(seenReqs) {
  return {
    name: "fake",
    capabilities: { constrained: false },
    async chat(req) {
      seenReqs.push(req);
      return { text: JSON.stringify({ nodes: [{ type: "text", md: "ok" }] }), tokens: 1, finish: "stop", elapsedMs: 1 };
    },
  };
}
const turns = [{ role: "user", content: "who are the cats of Egypt?" }];

test("harness: search off leaves the request and result shape unchanged", async () => {
  const seen = [];
  const calls = [];
  const res = await runUiTurn(fakeEngine(seen), turns, { search: { enabled: false, run: async (q) => calls.push(q) } });
  assert.equal(calls.length, 0);
  assert.ok(!("sources" in res));
  assert.ok(!seen[0].messages.at(-1).content.includes("Web results"));
  const base = prepareUiRequest(fakeEngine([]), turns).request.messages;
  assert.deepEqual(seen[0].messages, base);
});

test("harness: search on runs first, adds a Sources block to the last user message, returns the source list", async () => {
  const seen = [];
  const queries = [];
  const res = await runUiTurn(fakeEngine(seen), turns, { search: { enabled: true, run: async (q) => { queries.push(q); return outcome(3); } } });
  assert.deepEqual(queries, ["who are the cats of Egypt?"]);
  const last = seen[0].messages.at(-1);
  assert.equal(last.role, "user");
  assert.match(last.content, /Web results for "cats"/);
  assert.match(last.content, /\[1\] Title 0/);
  assert.equal(res.sources.items.length, 3);
  assert.equal(res.sources.items[0].host, "site0.org");
  assert.deepEqual(res.sources.errors, []);
  assert.equal(res.nodes[0].md, "ok");
});

test("harness: the block shrinks to the context budget that is left", async () => {
  const big = outcome(8);
  const used = prepareUiRequest(fakeEngine([]), turns, { contextBudget: 100000 }).context.used;
  const budget = used + 250; // room for a few results only
  const seen = [];
  const res = await runUiTurn(fakeEngine(seen), turns, { contextBudget: budget, search: { enabled: true, run: async () => big, maxTokens: 5000 } });
  const total = seen[0].messages.reduce((n, m) => n + estimateTokens(m.content), 0);
  assert.ok(total <= budget + 4, `${total} > ${budget}`);
  assert.ok(res.sources.items.length > 0 && res.sources.items.length < 8);
  // no room at all: no block, no sources listed, the turn still answers
  const tight = [];
  const r2 = await runUiTurn(fakeEngine(tight), turns, { contextBudget: used, search: { enabled: true, run: async () => big } });
  assert.ok(!tight[0].messages.at(-1).content.includes("Web results"));
  assert.equal(r2.sources.items.length, 0);
  assert.equal(r2.nodes[0].md, "ok");
});

test("harness: a failing search never fails the turn, and its errors come back", async () => {
  const seen = [];
  const err = { code: "timeout", message: "x", source: "wikipedia" };
  const r1 = await runUiTurn(fakeEngine(seen), turns, { search: { enabled: true, run: async () => ({ query: "q", results: [], errors: [err], sources: [] }) } });
  assert.deepEqual(r1.sources.errors, [err]);
  assert.equal(r1.nodes[0].md, "ok");
  const r2 = await runUiTurn(fakeEngine(seen), turns, { search: { enabled: true, run: async () => { throw new Error("boom with sk-abcdefghijkl"); } } });
  assert.equal(r2.sources.errors[0].code, "permanent");
  assert.ok(!JSON.stringify(r2.sources).includes("sk-abc"));
  assert.equal(r2.nodes[0].md, "ok");
});

test("harness: the search runs on what the user typed, not on widget changes", async () => {
  const q = [];
  await runUiTurn(fakeEngine([]), [{ role: "user", content: "weather in Pune\n\nMy changes to your UI:\nslider=3" }], { search: { enabled: true, run: async (t) => { q.push(t); return outcome(0); } } });
  assert.deepEqual(q, ["weather in Pune"]);
});
