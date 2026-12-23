// The egui B1-B3 screens' bridge needs: typed errors across the worker, lastProviderInfo,
// clearing the key-bearing config on unload, the worker's fallback chain, and pocagiSearch.webSearch.
import test from "node:test";
import assert from "node:assert/strict";

const workers = [];
class FakeWorker {
  constructor() {
    this.posted = [];
    this.onmessage = null;
    workers.push(this);
  }
  postMessage(m) {
    this.posted.push(m);
    if (m.type === "generate") {
      setTimeout(() => {
        this.onmessage?.({ data: { type: "provider", data: { host: "b.example", switched: true } } });
        this.onmessage?.({ data: { type: "finished", req: m.req, data: { elapsedMs: 1, tokens: 1, context: null } } });
      }, 0);
    }
  }
  say(msg) {
    this.onmessage({ data: msg });
  }
  terminate() {}
}
globalThis.Worker = FakeWorker;
Object.defineProperty(globalThis, "navigator", { value: { deviceMemory: 8 }, configurable: true });
const bridge = await import("../src/webllm_bridge.js");
const KEY = "sk-test-0123456789abcdef";

test("a load error keeps the engine's typed code and retryAfterMs", async () => {
  await bridge.unloadModel();
  const p = bridge.initModel(JSON.stringify({ engine: "openai", baseUrl: "https://a.example", modelId: "m", apiKey: KEY }), null);
  workers.at(-1).say({ type: "error", req: null, data: "Error: slow down", code: "rate_limited", retryAfterMs: 7000 });
  await assert.rejects(p, (e) => e.code === "rate_limited" && e.retryAfterMs === 7000 && !e.message.includes(KEY));
});

test("a generate error keeps the typed code", async () => {
  await bridge.unloadModel();
  const p = bridge.initModel(JSON.stringify({ engine: "openai", baseUrl: "https://a.example", modelId: "m" }), null);
  const w = workers.at(-1);
  w.postMessage = (m) => {
    w.posted.push(m);
    if (m.type === "generate") setTimeout(() => w.say({ type: "error", req: m.req, data: "Error: bad key", code: "auth_failed" }), 0);
  };
  w.say({ type: "ready", data: { engine: "openai", model: "m" } });
  await p;
  await assert.rejects(bridge.generate(JSON.stringify([{ role: "user", content: "q" }]), () => {}), (e) => e.code === "auth_failed");
});

test("lastProviderInfo reports who answered, never a key, and resets on unload", async () => {
  await bridge.unloadModel();
  assert.equal(bridge.lastProviderInfo(), "");
  const p = bridge.initModel(JSON.stringify({ engine: "openai", baseUrl: "https://a.example", modelId: "m", apiKey: KEY }), null);
  const w = workers.at(-1);
  w.say({ type: "provider", data: { host: "a.example", switched: false } });
  w.say({ type: "ready", data: { engine: "openai", model: "m" } });
  await p;
  assert.deepEqual(JSON.parse(bridge.lastProviderInfo()), { host: "a.example", switched: false });
  await bridge.generate(JSON.stringify([{ role: "user", content: "q" }]), () => {});
  assert.deepEqual(JSON.parse(bridge.lastProviderInfo()), { host: "b.example", switched: true });
  assert.ok(!bridge.lastProviderInfo().includes(KEY));
  await bridge.unloadModel();
  assert.equal(bridge.lastProviderInfo(), "");
});

test("unloadModel forgets the key-bearing config: a later profile switch cannot resend it", async () => {
  await bridge.unloadModel();
  const p = bridge.initModel(JSON.stringify({ engine: "openai", baseUrl: "https://a.example", modelId: "m", apiKey: KEY }), null);
  workers.at(-1).say({ type: "ready", data: { engine: "openai", model: "m" } });
  await p;
  await bridge.unloadModel();
  const before = workers.length;
  // a generate with a profile change reloads from lastConfigJson when one is kept
  const g = bridge.generate(JSON.stringify([{ role: "user", content: "q" }]), () => {}, JSON.stringify({ ui: "json", profile: "lite" })).catch(() => {});
  await new Promise((r) => setTimeout(r, 10));
  const sent = workers.slice(before).flatMap((w) => w.posted).filter((m) => m.type === "init");
  assert.ok(!JSON.stringify(sent).includes(KEY));
  void g;
});

test("pocagiSearch.webSearch returns query, block, items and typed errors as JSON", async () => {
  assert.equal(typeof globalThis.pocagiSearch?.webSearch, "function");
  const { createWebSearch } = await import("../src/search_bridge.js");
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(String(url));
    return new Response(JSON.stringify({ results: [{ title: "Pocagi docs", url: "https://docs.example/a", content: "about pocagi" }] }), { headers: { "content-type": "application/json" } });
  };
  const ws = createWebSearch({ fetchImpl, onBytes: () => {} });
  const out = JSON.parse(await ws("pocagi mail me at x@y.org", JSON.stringify({ sources: ["searxng"], maxTokens: 300 })));
  assert.ok(!out.query.includes("x@y.org"), "the query is masked before it is sent");
  assert.ok(seen.every((u) => !u.includes("x%40y.org") && !u.includes("x@y.org")));
  assert.ok(Array.isArray(out.items) && Array.isArray(out.errors) && typeof out.block === "string");
  if (out.items.length) assert.equal(out.items[0].host, "docs.example");
  const bad = JSON.parse(await createWebSearch({ fetchImpl: async () => new Response("nope", { status: 429, headers: { "retry-after": "3" } }) })("q", "{}"));
  assert.ok(bad.errors.length >= 1 && bad.errors.every((e) => typeof e.code === "string"));
});
