// B7: core helpers (schema check, trimming, caps, registry) and the pocagi tools. No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { validateArgs, trimHistory, capBytes, createRegistry, resolveLimits, toUnits, raceAbort } from "../src/agent/core.js";
import { fetchTool, htmlToText, renderWidgetTool, createPocagiTools, highlightTool, clickTool, companionTool, webSearchTool } from "../src/agent/tools.js";

test("validateArgs covers the schema subset tools use", () => {
  const s = { type: "object", properties: { q: { type: "string", minLength: 1, maxLength: 3 }, n: { type: "integer", minimum: 1, maximum: 5 }, k: { enum: ["a", "b"] }, xs: { type: "array", maxItems: 2, items: { type: "number" } } }, required: ["q"], additionalProperties: false };
  assert.deepEqual(validateArgs(s, { q: "ab", n: 2, k: "a", xs: [1, 2.5] }), []);
  const bad = validateArgs(s, { n: 1.5, k: "c", xs: [1, "x", 3], extra: 1 });
  assert.ok(bad.includes("arguments.q is required"));
  assert.ok(bad.some((x) => /arguments\.n must be integer/.test(x)));
  assert.ok(bad.some((x) => /arguments\.k must be one of/.test(x)));
  assert.ok(bad.some((x) => /arguments\.xs must have at most 2/.test(x)));
  assert.ok(bad.some((x) => /arguments\.xs\[1\] must be number/.test(x)));
  assert.ok(bad.includes("arguments.extra is not allowed"));
  assert.deepEqual(validateArgs({ type: "object" }, []), ["arguments must be object (got array)"]);
});

test("registry: bad names, duplicates and missing execute are typed errors; default is not read-only", () => {
  assert.throws(() => createRegistry([{ name: "bad name", execute() {} }]), (e) => e.code === "invalid_tool");
  assert.throws(() => createRegistry([{ name: "a", execute() {} }, { name: "a", execute() {} }]), (e) => e.code === "invalid_tool");
  assert.throws(() => createRegistry([{ name: "a" }]), (e) => e.code === "invalid_tool");
  assert.throws(() => createRegistry([{ name: "a", execute() {}, parameters: { type: "string" } }]), (e) => e.code === "invalid_tool");
  assert.equal(createRegistry([{ name: "a", execute() {} }]).get("a").readOnly, false);
});

test("limits: defaults, overrides, budget 0", () => {
  const l = resolveLimits({ maxTurns: 2.7, budget: 0, maxToolResultBytes: -1, bogus: 3 });
  assert.equal(l.maxTurns, 2);
  assert.equal(l.budget, 0);
  assert.equal(l.maxToolResultBytes, 16 * 1024);
  assert.equal(l.bogus, undefined);
});

test("capBytes cuts on a character boundary", () => {
  const r = capBytes("aé".repeat(10), 7);
  assert.equal(r.truncated, true);
  assert.equal(r.bytes, 30);
  assert.equal(r.text.split("\n")[0], "aéaéa"); // 7 bytes exactly
  assert.equal(capBytes("abc", 3).truncated, false);
});

test("toUnits fills a missing result and drops orphans", () => {
  const msgs = [
    { role: "tool", tool_call_id: "z", content: "orphan" },
    { role: "user", content: "q" },
    { role: "assistant", content: "", tool_calls: [{ id: "a" }, { id: "b" }] },
    { role: "tool", tool_call_id: "a", content: "A" },
    { role: "tool", tool_call_id: "x", content: "not ours" },
  ];
  const flat = toUnits(msgs).flat();
  assert.deepEqual(flat.map((m) => m.tool_call_id ?? m.role), ["user", "assistant", "a", "b"]);
  assert.match(flat[3].content, /not_run/);
});

test("trimHistory drops oldest units, never the system prompt or the last user message", () => {
  const msgs = [{ role: "system", content: "s" }, { role: "user", content: "q1" }, { role: "assistant", content: "a1" }, { role: "user", content: "q2" }];
  for (let i = 0; i < 5; i++) msgs.push({ role: "assistant", content: "", tool_calls: [{ id: `c${i}` }] }, { role: "tool", tool_call_id: `c${i}`, content: "r" });
  const out = trimHistory(msgs, { maxHistoryMessages: 6 });
  assert.deepEqual(out.messages.map((m) => m.tool_call_id || m.content || m.role), ["s", "q2", "assistant", "c3", "assistant", "c4"]);
  assert.equal(out.dropped, 8);
  // Byte limit too.
  const big = trimHistory([{ role: "user", content: "x".repeat(1000) }, { role: "assistant", content: "y" }, { role: "user", content: "z" }], { maxHistoryBytes: 100 });
  assert.deepEqual(big.messages.map((m) => m.content), ["y", "z"]);
});

test("raceAbort resolves on abort and ignores the late value", async () => {
  const ctl = new AbortController();
  let release;
  const p = raceAbort(new Promise((r) => (release = r)), ctl.signal);
  ctl.abort();
  assert.deepEqual(await p, { aborted: true });
  release(1);
  assert.deepEqual(await raceAbort(Promise.resolve(2)), { value: 2 });
});

test("render_widget: benign repairs pass with a note; fatal issues return an error", () => {
  const t = renderWidgetTool();
  assert.equal(t.readOnly, true);
  assert.match(t.execute({ nodes: [{ type: "stat", label: "A", value: "1" }, { type: "text", md: "hi" }] }), /^ok: rendered 2 nodes \(repaired: .*reordered_text\)/);
  const bad = t.execute({ nodes: [{ type: "hologram" }] });
  assert.equal(bad.isError, true);
  assert.match(bad.content, /unknown_type/);
});

test("htmlToText drops scripts, styles, comments and tags and decodes entities", () => {
  const html = "<html><head><style>p{}</style><script>alert('SECRET')</script></head><body><!-- c --><h1>Title &amp; more</h1><p>One&nbsp;two &#8377; &#x41;</p></body></html>";
  assert.equal(htmlToText(html), "Title & more\nOne two ₹ A");
});

function pageFetch(map) {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(url);
    const r = map[url];
    if (!r) return new Response("nope", { status: 404 });
    return new Response(r.body, { status: r.status ?? 200, headers: { "content-type": r.type ?? "text/html" } });
  };
  return { fetchImpl, seen };
}

test("fetch: off by default, refuses local/private hosts, other schemes and credentials", async () => {
  await assert.rejects(fetchTool().execute({ url: "https://example.org/" }), (e) => e.code === "permanent" && /turned off/.test(e.message));
  const f = pageFetch({});
  const t = fetchTool({ enabled: true, fetchImpl: f.fetchImpl });
  for (const url of ["http://127.0.0.1:8080/", "http://192.168.1.2/", "http://localhost/", "http://router.local/"]) {
    await assert.rejects(t.execute({ url }), (e) => e.code === "blocked", url);
  }
  await assert.rejects(t.execute({ url: "file:///etc/passwd" }), (e) => e.code === "permanent");
  await assert.rejects(t.execute({ url: "https://u:p@example.org/" }), (e) => e.code === "permanent");
  assert.equal(f.seen.length, 0);
});

test("fetch: domain policy (deny wins, allow list), redirects re-checked, typed HTTP errors", async () => {
  const f = pageFetch({ "https://news.example.org/a": { body: "<p>Hello</p>" }, "https://x.example.com/": { body: "", status: 429 }, "https://y.example.com/": { body: "", status: 503 } });
  const meter = { sent: 0, received: 0 };
  const t = fetchTool({ enabled: true, fetchImpl: f.fetchImpl, policy: { deny: ["bad.example.org"] }, onBytes: (b) => { meter.sent += b.sent ?? 0; meter.received += b.received ?? 0; } });
  const ok = JSON.parse(await t.execute({ url: "https://news.example.org/a" }));
  assert.deepEqual(ok, { url: "https://news.example.org/a", status: 200, text: "Hello" });
  assert.ok(meter.sent > 0 && meter.received > 0);
  await assert.rejects(t.execute({ url: "https://bad.example.org/x" }), (e) => e.code === "blocked");
  await assert.rejects(t.execute({ url: "https://x.example.com/" }), (e) => e.code === "rate_limited");
  await assert.rejects(t.execute({ url: "https://y.example.com/" }), (e) => e.code === "transient");
  const only = fetchTool({ enabled: true, fetchImpl: f.fetchImpl, policy: { allow: ["wikipedia.org"] } });
  await assert.rejects(only.execute({ url: "https://news.example.org/a" }), (e) => e.code === "blocked");
  // A redirect to a denied host is refused after the fact.
  const redir = fetchTool({ enabled: true, policy: { deny: ["evil.example"] }, fetchImpl: async () => Object.defineProperty(new Response("<p>x</p>", { headers: { "content-type": "text/html" } }), "url", { value: "https://evil.example/" }) });
  await assert.rejects(redir.execute({ url: "https://fine.example.org/" }), (e) => e.code === "blocked" && /redirected/.test(e.message));
  // Binary is refused; a big page is cut at the byte cap.
  const bin = fetchTool({ enabled: true, fetchImpl: async () => new Response("x", { headers: { "content-type": "image/png" } }) });
  await assert.rejects(bin.execute({ url: "https://a.example.org/i.png" }), (e) => e.code === "permanent");
  const huge = fetchTool({ enabled: true, maxBytes: 1000, fetchImpl: async () => new Response("a".repeat(50_000), { headers: { "content-type": "text/plain" } }) });
  const r = JSON.parse(await huge.execute({ url: "https://a.example.org/big" }));
  assert.equal(r.cutAtBytes, 1000);
  assert.ok(r.text.length < 50_000);
});

test("stubs: highlight is read-only, click and companion_call need approval; without a host they fail typed", async () => {
  assert.equal(highlightTool().readOnly, true);
  assert.equal(clickTool().readOnly, false);
  assert.equal(companionTool().readOnly, false);
  await assert.rejects(clickTool().execute({ selector: "#a" }), (e) => e.code === "not_available");
  await assert.rejects(highlightTool().execute({ selector: "#a" }), (e) => e.code === "not_available");
  await assert.rejects(companionTool().execute({ server: "s", tool: "t" }), (e) => e.code === "not_available");
  assert.equal(await companionTool({ callCompanion: async () => ({ ok: 1 }) }).execute({ server: "s", tool: "t" }), "{\"ok\":1}");
});

test("createPocagiTools: search and fetch only when set up; click only when asked", () => {
  const names = (o) => createPocagiTools(o).map((t) => t.name);
  assert.deepEqual(names(), ["render_widget"]);
  assert.deepEqual(names({ search: { search() {} }, fetch: { enabled: true } }), ["render_widget", "web_search", "fetch"]);
  assert.deepEqual(names({ fetch: { enabled: false }, include: ["highlight", "click", "companion_call"] }), ["render_widget", "highlight", "click", "companion_call"]);
});

test("web_search returns sources only and surfaces errors when nothing came back", async () => {
  const t = webSearchTool({ search: { async search(q) { return { query: q, results: [], errors: [{ code: "rate_limited", message: "slow down" }] }; } } });
  await assert.rejects(t.execute({ query: "x" }), (e) => e.code === "rate_limited");
  await assert.rejects(webSearchTool().execute({ query: "x" }), (e) => e.code === "permanent");
});
