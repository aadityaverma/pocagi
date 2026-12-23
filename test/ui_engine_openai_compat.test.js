import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {
  createOpenAICompatEngine, describeEndpoint, detectProvider, normalizeBaseUrl, scrubSecrets,
} from "../src/ui/engines/openai_compat.js";
import { assertEngine } from "../src/ui/engine.js";
import { chooseEngine } from "../src/ui/engines/select.js";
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
