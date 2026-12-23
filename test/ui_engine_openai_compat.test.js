import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {
  createOpenAICompatEngine, describeEndpoint, detectProvider, normalizeBaseUrl, scrubSecrets,
  PRESETS, applyPreset, dropEmpty, unsetIfEmpty, isFreeSlug, createFallbackChain, createServerEngine,
} from "../src/ui/engines/openai_compat.js";
import { assertEngine } from "../src/ui/engine.js";
import { chooseEngine } from "../src/ui/engines/select.js";
import { startFake } from "./_search_fake.js";
import { buildCatalog } from "../src/ui/catalog_models.js";

const KEY = "sk-test-SECRET-key-123456";
let server, port, seen, mode;

before(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : null });
      if (mode.status) {
        res.writeHead(mode.status, { "content-type": "application/json" });
        // A hostile server echoing the key back must not reach the user.
        return res.end(JSON.stringify({ error: { message: mode.message ?? `bad ${req.headers.authorization}` } }));
      }
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ data: (mode.models ?? ["m1"]).map((id) => ({ id })) }));
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (o) => res.write(`data: ${JSON.stringify(o)}\r\n\r\n`);
      const parts = mode.parts ?? ["Hel", "lo", " there"];
      let i = 0;
      const tick = () => {
        if (i < parts.length) {
          send({ choices: [{ delta: { content: parts[i++] } }] });
          return setTimeout(tick, mode.slow ? 30 : 0);
        }
        send({ choices: [{ delta: {}, finish_reason: "stop" }] });
        if (mode.usage) send({ choices: [], usage: { completion_tokens: mode.usage } });
        res.end("data: [DONE]\n\n");
      };
      tick();
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
});
after(() => server.closeAllConnections?.() || server.close());

const url = () => `http://127.0.0.1:${port}`;
const make = (extra = {}, cfg = {}) => {
  seen = [];
  mode = extra;
  const bytes = { sent: 0, received: 0 };
  const e = createOpenAICompatEngine({ onBytes: (b) => { bytes.sent += b.sent ?? 0; bytes.received += b.received ?? 0; } });
  return { e, bytes, cfg: { baseUrl: url(), modelId: "m1", apiKey: KEY, ...cfg } };
};
const chatReq = (o = {}) => ({ messages: [{ role: "user", content: "hi" }], ...o });

test("satisfies the engine contract", () => {
  assertEngine(createOpenAICompatEngine());
});

test("streams tokens, sends the key as a bearer token, and counts chunks without usage", async () => {
  const { e, cfg } = make();
  await e.load(cfg);
  const toks = [];
  const r = await e.chat(chatReq(), (t) => toks.push(t));
  assert.deepEqual(toks, ["Hel", "lo", " there"]);
  assert.equal(r.text, "Hello there");
  assert.equal(r.tokens, 3);
  assert.equal(r.finish, "stop");
  const post = seen.find((s) => s.method === "POST");
  assert.equal(post.url, "/v1/chat/completions");
  assert.equal(post.auth, `Bearer ${KEY}`);
  assert.equal(post.body.stream, true);
  assert.deepEqual(post.body.stream_options, { include_usage: true });
});

test("usage.completion_tokens wins over the chunk count", async () => {
  const { e, cfg } = make({ usage: 42 });
  await e.load(cfg);
  assert.equal((await e.chat(chatReq())).tokens, 42);
});

test("bytes sent and received are reported for the privacy meter", async () => {
  const { e, cfg, bytes } = make();
  await e.load(cfg);
  const before = { ...bytes };
  await e.chat(chatReq());
  assert.ok(bytes.sent > before.sent, "request body counted");
  assert.ok(bytes.received > before.received, "stream counted");
});

test("the base URL may be given with or without /v1 or the full path", () => {
  assert.equal(normalizeBaseUrl("http://h:1"), "http://h:1/v1");
  assert.equal(normalizeBaseUrl("http://h:1/v1/"), "http://h:1/v1");
  assert.equal(normalizeBaseUrl("https://api.openai.com/v1/chat/completions"), "https://api.openai.com/v1");
  assert.throws(() => normalizeBaseUrl("not a url"), /not a valid address/);
  assert.throws(() => normalizeBaseUrl("ftp://x"), /http/);
  assert.throws(() => normalizeBaseUrl(""), /server address/);
});

test("load errors: bad URL, missing model", async () => {
  const { e } = make();
  await assert.rejects(e.load({ baseUrl: "nope", modelId: "m" }), /not a valid address/);
  await assert.rejects(e.load({ baseUrl: url() }), /model name/);
});

test("load errors: 401 / 403 are explained, with and without a key", async () => {
  for (const status of [401, 403]) {
    const { e, cfg } = make({ status });
    await assert.rejects(e.load(cfg), new RegExp(`rejected the API key \\(HTTP ${status}\\)`));
    const n = make({ status });
    await assert.rejects(n.e.load({ ...n.cfg, apiKey: "" }), /requires an API key/);
  }
});

test("load error: unknown model lists what the server offers", async () => {
  const { e, cfg } = make({ models: ["alpha", "beta"] });
  await assert.rejects(e.load(cfg), /no model named "m1".*alpha, beta/);
});

test("chat error: 404 on the model", async () => {
  const { e, cfg } = make();
  await e.load(cfg);
  mode = { status: 404, message: "The model `m1` does not exist" };
  await assert.rejects(e.chat(chatReq()), /does not know the model "m1"/);
});

test("network failure on a localhost URL explains Chrome's local-network prompt", async () => {
  const dead = http.createServer();
  await new Promise((r) => dead.listen(0, "127.0.0.1", r));
  const p = dead.address().port;
  dead.close();
  const e = createOpenAICompatEngine();
  await assert.rejects(e.load({ baseUrl: `http://127.0.0.1:${p}`, modelId: "m" }), /Could not reach 127\.0\.0\.1:\d+.*Local network access.*CORS/s);
});

test("network failure on a remote URL mentions CORS, not the local-network prompt", async () => {
  const e = createOpenAICompatEngine({ fetchImpl: async () => { throw new TypeError("Failed to fetch"); } });
  const err = await e.load({ baseUrl: "https://example.com/v1", modelId: "m", allowCloud: true }).catch((x) => x);
  assert.match(err.message, /Could not reach example\.com.*CORS/);
  assert.doesNotMatch(err.message, /Local network access/);
});

test("a cloud endpoint is refused unless the user opted in", async () => {
  let called = false;
  const e = createOpenAICompatEngine({ fetchImpl: async () => { called = true; throw new Error("no"); } });
  await assert.rejects(e.load({ baseUrl: "https://api.openai.com/v1", modelId: "m", apiKey: KEY }), /cloud service.*off by default/s);
  assert.equal(called, false, "nothing was sent");
});

test("endpoint labels: local and private are off-device but described gently", () => {
  assert.equal(describeEndpoint("http://localhost:8091").kind, "local");
  assert.equal(describeEndpoint("http://192.168.1.5:8080").kind, "private");
  assert.equal(describeEndpoint("https://openrouter.ai/api/v1").kind, "cloud");
  for (const u of ["http://127.0.0.1", "http://10.0.0.2", "https://api.openai.com"]) assert.equal(describeEndpoint(u).offDevice, true);
  assert.match(describeEndpoint("http://127.0.0.1").label, /your own machine/);
});

test("interrupt aborts the stream and returns the partial text", async () => {
  const { e, cfg } = make({ slow: true, parts: Array(50).fill("x") });
  await e.load(cfg);
  const toks = [];
  const p = e.chat(chatReq(), (t) => { toks.push(t); if (toks.length === 3) e.interrupt(); });
  const r = await p;
  assert.equal(r.finish, "abort");
  assert.ok(r.text.length >= 3 && r.text.length < 50);
});

test("interrupt before a request exists is harmless", async () => {
  const { e, cfg } = make();
  await e.load(cfg);
  e.interrupt();
  assert.equal((await e.chat(chatReq())).text, "Hello there");
});

const schema = JSON.stringify({ type: "object", properties: { a: { type: "string" } } });
const rf = { type: "json_object", schema };
async function bodyFor(url, cfg, extra = {}) {
  seen = [];
  mode = {};
  const e = createOpenAICompatEngine({
    fetchImpl: (u, init) => fetch(String(u).replace(/^https?:\/\/[^/]+/, `http://127.0.0.1:${port}`), init),
  });
  await e.load({ baseUrl: url, modelId: "m1", allowCloud: true, ...cfg });
  await e.chat(chatReq({ responseFormat: rf, ...extra }));
  return { body: seen.find((s) => s.method === "POST").body, e };
}

test("llama.cpp: json_schema response_format, constrained", async () => {
  const { body, e } = await bodyFor("http://localhost:8091", {});
  assert.equal(body.response_format.type, "json_schema");
  assert.deepEqual(body.response_format.json_schema.schema, JSON.parse(schema));
  assert.equal(e.capabilities.constrained, true);
});

test("llama.cpp: a GBNF grammar is passed through", async () => {
  const { body } = await bodyFor("http://localhost:8091", {}, { responseFormat: { type: "grammar", grammar: "root ::= \"a\"" } });
  assert.equal(body.grammar, 'root ::= "a"');
});

test("Ollama: `format` carries the schema, constrained", async () => {
  const { body, e } = await bodyFor("http://localhost:11434", {});
  assert.deepEqual(body.format, JSON.parse(schema));
  assert.equal(e.capabilities.constrained, true);
  assert.equal(detectProvider("http://localhost:11434"), "ollama");
});

test("OpenAI: plain JSON mode, never strict json_schema, and constrained=false so repair runs", async () => {
  const { body, e } = await bodyFor("https://api.openai.com/v1", {});
  assert.deepEqual(body.response_format, { type: "json_object" });
  assert.equal(body.format, undefined);
  assert.equal(e.capabilities.constrained, false);
  assert.ok(body.messages.some((m) => /json/i.test(m.content)), "JSON mode needs the word JSON in the prompt");
  assert.equal(detectProvider("https://openrouter.ai/api/v1"), "openai");
});

test("an explicit provider overrides detection", async () => {
  const { body, e } = await bodyFor("http://localhost:8091", { provider: "openai" });
  assert.deepEqual(body.response_format, { type: "json_object" });
  assert.equal(e.capabilities.constrained, false);
});

test("the API key never appears in errors, even when the server echoes it", async () => {
  const msgs = [];
  for (const status of [400, 401, 404, 429, 500]) {
    const { e, cfg } = make({ status, message: `invalid key ${KEY} / Bearer ${KEY}` });
    const err = await e.load(cfg).catch((x) => x);
    if (err?.message) msgs.push(err.message); // 404 on /models is tolerated by design
    const { e: e2, cfg: cfg2 } = make({});
    await e2.load(cfg2);
    mode = { status, message: `invalid key ${KEY}` };
    msgs.push((await e2.chat(chatReq()).catch((x) => x)).message);
  }
  for (const m of msgs) assert.ok(!m.includes(KEY) && !m.includes("SECRET"), m);
  assert.equal(scrubSecrets(`x ${KEY} y Bearer abcdefghijkl`, KEY), "x [key hidden] y Bearer [key hidden]");
});

test("the key is never logged, and is not kept on the config after load", async () => {
  const logged = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  for (const k of Object.keys(orig)) console[k] = (...a) => logged.push(a.join(" "));
  try {
    const { e, cfg } = make();
    await e.load(cfg);
    await e.chat(chatReq());
    const bad = make({ status: 401 });
    await bad.e.load(bad.cfg).catch(() => {});
  } finally {
    Object.assign(console, orig);
  }
  assert.ok(!logged.join("\n").includes(KEY));
  const { e } = make();
  assert.equal(JSON.stringify(Object.entries(e)).includes(KEY), false);
});

test("worker routing: openai skips the GPU check; the catalogue offers the entry as off-device", () => {
  assert.equal(chooseEngine({ requested: "openai", hasWebGPU: false }).engine, "openai");
  const c = buildCatalog([], { webgpu: false });
  const byo = c.models.find((m) => m.engine === "openai");
  assert.ok(byo && byo.offDevice && byo.compatible && byo.byo);
  assert.notEqual(c.device.recommendedEngine, "openai");
  for (const t of Object.values(c.tiers)) assert.notEqual(t.engine, "openai");
});

test("meter: record() adds sent and received bytes", async () => {
  const { install } = await import("../src/privacy_meter.js");
  const m = install({});
  m.record("other", { sent: 10, received: 20 });
  assert.deepEqual(m.snapshot().other, { sent: 10, received: 20 });
});

// ---- B3 additions: free presets, fallback chain, empty-as-unset, masking for cloud ----------------

const sse = (parts) => (_req, res) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const p of parts) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: p } }] })}\n\n`);
  res.end("data: [DONE]\n\n");
};
const status = (st, headers = {}) => (_req, res) => { res.writeHead(st, { "content-type": "application/json", ...headers }); res.end(JSON.stringify({ error: { message: "nope" } })); };

test("empty and whitespace strings count as unset", async () => {
  assert.equal(unsetIfEmpty(""), undefined);
  assert.equal(unsetIfEmpty("  "), undefined);
  assert.equal(unsetIfEmpty("x"), "x");
  assert.equal(unsetIfEmpty(0), 0);
  assert.deepEqual(dropEmpty({ a: "", b: " ", c: "k", d: null, e: 0 }), { c: "k", e: 0 });
  // an empty baseUrl with a preset falls back to the preset; an empty apiKey sends no Authorization
  assert.equal(applyPreset({ preset: "nvidia-free", baseUrl: "", modelId: "m" }).baseUrl, "https://integrate.api.nvidia.com");
  const { e, cfg } = make();
  await e.load({ ...cfg, apiKey: "   ", provider: "", contextWindow: "" });
  assert.equal(seen.find((x) => x.url === "/v1/models").auth, undefined);
  assert.equal(e.ctx, 8192);
  assert.equal(e.provider, "llamacpp"); // empty provider = auto
});

test("presets: NVIDIA free tier points at integrate.api.nvidia.com; OpenRouter is free-only; both need the cloud opt-in", async () => {
  assert.equal(PRESETS["nvidia-free"].baseUrl, "https://integrate.api.nvidia.com");
  assert.equal(normalizeBaseUrl(PRESETS["nvidia-free"].baseUrl), "https://integrate.api.nvidia.com/v1");
  assert.equal(PRESETS["openrouter-free"].freeOnly, true);
  for (const preset of ["nvidia-free", "openrouter-free"]) {
    const e = createOpenAICompatEngine({});
    await assert.rejects(e.load({ preset, modelId: "meta/llama:free" }), /cloud service/);
  }
  assert.throws(() => applyPreset({ preset: "nope" }), /Unknown provider preset/);
});

test("OpenRouter (free models) refuses billed slugs before anything is sent", async () => {
  assert.ok(isFreeSlug("meta-llama/llama-3.3-70b-instruct:free"));
  assert.ok(!isFreeSlug("openai/gpt-4o"));
  assert.ok(!isFreeSlug("openai/gpt-4o:free:extended"));
  let calls = 0;
  const e = createOpenAICompatEngine({ fetchImpl: async () => { calls += 1; throw new Error("must not be called"); } });
  await assert.rejects(e.load({ preset: "openrouter-free", modelId: "openai/gpt-4o", allowCloud: true, apiKey: KEY }), /not a free model/);
  assert.equal(calls, 0);
  // freeOnly cannot be switched off from the config once the preset is chosen
  await assert.rejects(createOpenAICompatEngine({}).load({ preset: "openrouter-free", freeOnly: false, modelId: "openai/gpt-4o", allowCloud: true }), /not a free model/);
});

test("OpenRouter (free models) accepts a :free slug and talks to openrouter.ai", async () => {
  const f = await startFake();
  try {
    f.on("openrouter.ai/api/v1/models", (_q, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ data: [{ id: "a/b:free" }] })); });
    f.on("openrouter.ai/api/v1/chat/completions", sse(["hi"]));
    const e = createOpenAICompatEngine({ fetchImpl: f.fetchImpl });
    await e.load({ preset: "openrouter-free", modelId: "a/b:free", allowCloud: true, apiKey: KEY });
    assert.equal((await e.chat(chatReq())).text, "hi");
    assert.equal(f.seen.at(-1).headers.authorization, `Bearer ${KEY}`);
  } finally { f.close(); }
});

test("a free-only preset also refuses a billed model the server picked (autoModel)", async () => {
  const f = await startFake();
  try {
    f.on("openrouter.ai/api/v1/models", (_q, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ data: [{ id: "openai/gpt-4o" }, { id: "a/b:free" }] })); });
    const e = createOpenAICompatEngine({ fetchImpl: f.fetchImpl });
    await assert.rejects(e.load({ preset: "openrouter-free", autoModel: true, allowCloud: true, apiKey: KEY }), /not a free model/);
    assert.ok(!f.seen.some((r) => JSON.stringify(r).includes("chat/completions")));
  } finally { f.close(); }
});

test("HTTP failures carry a typed code (rate_limited with retryAfterMs, transient, auth_failed, permanent)", async () => {
  const f = await startFake();
  try {
    const codes = {};
    for (const [st, h] of [[429, { "retry-after": "7" }], [503, {}], [401, {}], [400, {}]]) {
      f.on("api.example.com/v1/models", status(st, h));
      const e = createOpenAICompatEngine({ fetchImpl: f.fetchImpl });
      try { await e.load({ baseUrl: "https://api.example.com", modelId: "m", allowCloud: true, apiKey: KEY }); } catch (err) { codes[st] = [err.code, err.retryAfterMs]; assert.ok(!err.message.includes(KEY)); }
    }
    assert.deepEqual(codes, { 429: ["rate_limited", 7000], 503: ["transient", undefined], 401: ["auth_failed", undefined], 400: ["permanent", undefined] });
    const e = createOpenAICompatEngine({ fetchImpl: () => Promise.reject(new TypeError("fetch failed")) });
    await assert.rejects(e.load({ baseUrl: "https://api.example.com", modelId: "m", allowCloud: true }), (err) => err.code === "transient");
  } finally { f.close(); }
});

const chainSetup = async (routes) => {
  const f = await startFake();
  for (const [host, behaviour] of Object.entries(routes)) {
    f.on(`${host}/v1/models`, (_q, res) => { res.writeHead(404); res.end(); });
    f.on(`${host}/v1/chat/completions`, behaviour);
  }
  return f;
};
const prov = (host, extra = {}) => ({ baseUrl: `https://${host}`, modelId: "m", apiKey: `key-for-${host}`, ...extra });

test("fallback chain: moves to the next provider on rate_limited and on transient, in order", async () => {
  for (const bad of [status(429), status(503)]) {
    const f = await chainSetup({ "a.example": bad, "b.example": status(502), "c.example": sse(["from c"]) });
    try {
      const moves = [];
      const chain = createFallbackChain({ providers: [prov("a.example"), prov("b.example"), prov("c.example")], fetchImpl: f.fetchImpl, onFallback: (m) => moves.push(m.code) });
      await chain.load({ allowCloud: true });
      assert.equal(chain.index, 0);
      const r = await chain.chat(chatReq());
      assert.equal(r.text, "from c");
      assert.equal(chain.index, 2);
      assert.equal(moves.length, 2);
      // each provider only ever got its own key
      for (const s of f.seen) assert.equal(s.headers.authorization, `Bearer key-for-${s.path.split("/")[1]}`);
    } finally { f.close(); }
  }
});

test("fallback chain: auth_failed and permanent stop the chain; the last failure is surfaced; mid-stream failures do not switch", async () => {
  let f = await chainSetup({ "a.example": status(401), "b.example": sse(["b"]) });
  let chain = createFallbackChain({ providers: [prov("a.example"), prov("b.example")], fetchImpl: f.fetchImpl });
  await chain.load({ allowCloud: true });
  await assert.rejects(chain.chat(chatReq()), (e) => e.code === "auth_failed" && !e.message.includes("key-for"));
  assert.ok(!f.seen.some((s) => s.path.startsWith("/b.example/v1/chat")));
  f.close();

  f = await chainSetup({ "a.example": status(429), "b.example": status(429) });
  chain = createFallbackChain({ providers: [prov("a.example"), prov("b.example")], fetchImpl: f.fetchImpl });
  await chain.load({ allowCloud: true });
  await assert.rejects(chain.chat(chatReq()), (e) => e.code === "rate_limited");
  f.close();

  // text already streamed, then the connection dies: surface it, do not replay on another provider
  f = await chainSetup({ "a.example": (_q, res) => { res.writeHead(200, { "content-type": "text/event-stream" }); res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "par" } }] })}\n\n`); setTimeout(() => res.destroy(), 20); }, "b.example": sse(["b"]) });
  chain = createFallbackChain({ providers: [prov("a.example"), prov("b.example")], fetchImpl: f.fetchImpl });
  await chain.load({ allowCloud: true });
  await assert.rejects(chain.chat(chatReq(), () => {}));
  assert.equal(chain.index, 0);
  f.close();
});

test("fallback chain: load moves on past a provider that is rate-limited, never shares keys, honours the cloud opt-in", async () => {
  const f = await startFake();
  try {
    f.on("a.example/v1/models", status(429));
    f.on("b.example/v1/models", (_q, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ data: [{ id: "m" }] })); });
    const chain = createFallbackChain({ providers: [prov("a.example", { apiKey: "" }), prov("b.example", { apiKey: "" })], fetchImpl: f.fetchImpl });
    await chain.load({ allowCloud: true, apiKey: "SHARED-SECRET-KEY" }); // a shared key must be ignored
    assert.equal(chain.index, 1);
    assert.ok(f.seen.every((s) => s.headers.authorization === undefined));
    const noOptIn = createFallbackChain({ providers: [prov("a.example")], fetchImpl: f.fetchImpl });
    await assert.rejects(noOptIn.load({}), /cloud service/);
    assert.throws(() => createFallbackChain({ providers: [] }), /at least one/);
  } finally { f.close(); }
});

test("personal data is masked in prompts sent to a cloud host, on by default, and not for local hosts", async () => {
  const f = await startFake();
  const bodies = [];
  try {
    f.on("api.example.com/v1/models", (_q, res) => { res.writeHead(404); res.end(); });
    f.on("api.example.com/v1/chat/completions", (req, res) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => { bodies.push(JSON.parse(b)); sse(["ok"])(req, res); }); });
    const msgs = { messages: [{ role: "user", content: "my mail is jane@example.com and PAN ABCDE1234F" }] };
    const e = createOpenAICompatEngine({ fetchImpl: f.fetchImpl });
    await e.load({ baseUrl: "https://api.example.com", modelId: "m", allowCloud: true });
    await e.chat(msgs);
    assert.equal(bodies[0].messages[0].content, "my mail is [REDACTED:email] and PAN [REDACTED:pan]");
    assert.deepEqual(e.lastMasked, { pan: 1, email: 1 });
    assert.equal(msgs.messages[0].content.includes("jane@"), true); // caller's data untouched

    const off = createOpenAICompatEngine({ fetchImpl: f.fetchImpl });
    await off.load({ baseUrl: "https://api.example.com", modelId: "m", allowCloud: true, maskPII: false });
    await off.chat(msgs);
    assert.match(bodies[1].messages[0].content, /jane@example\.com/);

    const pseudo = createOpenAICompatEngine({ fetchImpl: f.fetchImpl });
    await pseudo.load({ baseUrl: "https://api.example.com", modelId: "m", allowCloud: true, maskMode: "pseudonym" });
    await pseudo.chat(msgs);
    assert.match(bodies[2].messages[0].content, /\[email:[0-9a-f]{8}\]/);
  } finally { f.close(); }
  // local host: unchanged
  const { e, cfg } = make();
  await e.load(cfg);
  await e.chat({ messages: [{ role: "user", content: "mail jane@example.com" }] });
  assert.equal(seen.find((s) => s.method === "POST").body.messages[0].content, "mail jane@example.com");
});

test("createServerEngine: a plain engine without fallback; with fallback, primary first and each key stays with its host", async () => {
  assert.equal(createServerEngine({ baseUrl: "https://a.example", modelId: "m" }).index, undefined);
  const f = await startFake();
  try {
    const models = (id) => (_q, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ data: [{ id }] })); };
    f.on("a.example/v1/models", models("m"));
    f.on("a.example/v1/chat/completions", status(429, { "retry-after": "1" }));
    f.on("b.example/v1/models", models("n"));
    f.on("b.example/v1/chat/completions", sse(["from b"]));
    const cfg = { baseUrl: "https://a.example", modelId: "m", apiKey: "sk-primary-0123456789", allowCloud: true, fallback: [{ baseUrl: "https://b.example", modelId: "n", apiKey: "sk-backup-0123456789" }] };
    const e = createServerEngine(cfg, { fetchImpl: f.fetchImpl });
    await e.load(cfg);
    assert.equal(e.index, 0);
    assert.equal(e.host, "a.example");
    assert.equal((await e.chat(chatReq())).text, "from b");
    assert.equal(e.index, 1);
    assert.equal(e.host, "b.example");
    for (const r of f.seen) {
      const s = JSON.stringify(r);
      if (s.includes("b.example")) assert.ok(!s.includes("sk-primary"), "the primary key never reaches the backup host");
      if (s.includes("a.example")) assert.ok(!s.includes("sk-backup"));
    }
  } finally { f.close(); }
});
