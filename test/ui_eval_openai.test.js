import { test } from "node:test";
import assert from "node:assert/strict";
import { parseArgs, pickPrompts, armStats, runNode } from "../src/ui/eval/openai_node.js";
import { buildCatalog, LFM3_LOCAL_ENTRY } from "../src/ui/catalog_models.js";
import { createOpenAICompatEngine } from "../src/ui/engines/openai_compat.js";

const sse = (parts) => {
  const body = parts.map((p) => `data: ${JSON.stringify({ choices: [{ delta: { content: p } }] })}\n\n`).join("") +
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { completion_tokens: 9 } })}\n\ndata: [DONE]\n\n`;
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
};

function fakeServer({ ids = ["lfm3-omni"], reply = '[{"type":"text","md":"hi"}]' } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: init.body ? JSON.parse(init.body) : null });
    if (url.endsWith("/models")) return new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }), { headers: { "content-type": "application/json" } });
    return sse([reply]);
  };
  return { fetchImpl, calls };
}

test("parseArgs: flags, env defaults and errors", () => {
  const o = parseArgs(["--model", "m", "--arms", "schema,none", "--max-tokens", "123"], { POCAGI_EVAL_BASE_URL: "http://127.0.0.1:1" });
  assert.equal(o.baseUrl, "http://127.0.0.1:1");
  assert.equal(o.model, "m");
  assert.equal(o.maxTokens, 123);
  assert.deepEqual(o.arms.map((a) => a.constraint), ["schema", "none"]);
  assert.throws(() => parseArgs([], {}), /--base-url/);
  assert.throws(() => parseArgs(["--base-url", "http://x", "--bogus", "1"]), /Unknown option/);
  assert.throws(() => parseArgs(["--base-url", "http://x", "--arms", "zzz"]), /Unknown arm/);
  assert.throws(() => parseArgs(["--base-url", "http://x", "--set"]), /needs a value/);
});

test("pickPrompts: quick and limit", () => {
  assert.equal(pickPrompts({ set: "base" }).length, 30);
  assert.equal(pickPrompts({ set: "base", quick: true }).length, 10);
  assert.equal(pickPrompts({ set: "viz", limit: 3 }).length, 3);
});

test("armStats: validity, repair, fallback, tokens/s", () => {
  const ok = { raw: '[{"type":"text","md":"a"}]', nodes: [{ type: "text", md: "a" }], issues: [], stats: { elapsedMs: 1000, tokens: 20, finish: "stop" } };
  const repaired = { raw: 'x [{"type":"text","md":"a"}]', nodes: [{ type: "text", md: "a" }], issues: ["salvaged"], stats: { elapsedMs: 1000, tokens: 10, finish: "stop" } };
  const failed = { raw: "nope", nodes: [], issues: ["parse_failed"], stats: { elapsedMs: 2000, tokens: 10, finish: "length" } };
  const s = armStats([ok, repaired, failed, ok]);
  assert.equal(s.n, 4);
  assert.equal(s.validity, 0.5);
  assert.equal(s.schemaMatch, 0.5);
  assert.equal(s.repairRate, 0.25);
  assert.equal(s.fallbackRate, 0.25);
  assert.equal(s.cutOffRate, 0.25);
  assert.equal(s.tokensPerSec, 60 / 5);
});

test("runNode against a fake llama.cpp: constrained arms send schema/grammar, none sends neither", async () => {
  const { fetchImpl, calls } = fakeServer();
  const r = await runNode(
    { baseUrl: "http://127.0.0.1:8091", model: "lfm3-omni", set: "base", limit: 2, arms: parseArgs(["--base-url", "x"]).arms, temperature: 0.3, maxTokens: 50, seed: 7, provider: "auto" },
    { fetchImpl },
  );
  assert.equal(r.constrained, true);
  const chats = calls.filter((c) => c.body);
  assert.equal(chats.length, 6);
  assert.equal(chats[0].body.response_format.type, "json_schema");
  assert.ok(chats[2].body.grammar);
  assert.equal(chats[4].body.response_format, undefined);
  assert.equal(chats[4].body.grammar, undefined);
  assert.equal(r.stats.schema.n, 2);
  assert.equal(r.stats.schema.validity, 1);
  assert.equal(r.stats.schema.errors, 0);
});

test("runNode without --model uses the server's first model", async () => {
  const { fetchImpl, calls } = fakeServer({ ids: ["whatever.gguf"] });
  await runNode({ baseUrl: "http://127.0.0.1:8091", set: "base", limit: 1, arms: [{ name: "u", constraint: "none" }], maxTokens: 20, seed: 1, provider: "auto" }, { fetchImpl });
  assert.equal(calls.find((c) => c.body).body.model, "whatever.gguf");
});

test("LFM3-Omni preset: local, no cloud opt-in, accepted by B1 load()", async () => {
  const c = buildCatalog([], { webgpu: false });
  const p = c.models.find((m) => m.id === "lfm3-omni-local");
  assert.ok(p && p.engine === "openai" && p.label === "LFM3-Omni (this computer)" && p.ctx === 16384 && p.offDevice && p.localOnly);
  assert.equal(p.config.allowCloud, false);
  assert.notEqual(c.device.recommendedEngine, "openai");
  for (const t of Object.values(c.tiers)) assert.notEqual(t.id, p.id);
  p.config.baseUrl = "http://127.0.0.1:1"; // mutation of the copy must not leak
  assert.equal(LFM3_LOCAL_ENTRY.config.baseUrl, "http://127.0.0.1:8091");

  const { fetchImpl } = fakeServer({ ids: ["lfm3-omni"] });
  const e = createOpenAICompatEngine({ fetchImpl });
  await e.load({ ...LFM3_LOCAL_ENTRY.config }, () => {});
  assert.equal(e.capabilities.constrained, true);
  assert.equal(e.ctx, 16384);
  assert.equal(e.endpoint.kind, "local");
});

test("preset with a differently named server model falls back to the first listed id; explicit wrong names still fail", async () => {
  const { fetchImpl } = fakeServer({ ids: ["other-name"] });
  const e = createOpenAICompatEngine({ fetchImpl });
  const label = await e.load({ ...LFM3_LOCAL_ENTRY.config }, () => {});
  assert.match(label, /other-name/);
  const e2 = createOpenAICompatEngine({ fetchImpl });
  await assert.rejects(e2.load({ baseUrl: "http://127.0.0.1:8091", modelId: "lfm3-omni" }), /no model named/);
  const e3 = createOpenAICompatEngine({ fetchImpl });
  await assert.rejects(e3.load({ baseUrl: "http://127.0.0.1:8091" }), /Enter the model name/);
});

test("toGbnf renames underscored rules but not literals or classes", async () => {
  const { toGbnf } = await import("../src/ui/engines/openai_compat.js");
  const g = 'root ::= text_node "a_b\\"_c" [^"\\\\_x]\ntext_node ::= "{" s_md\n';
  assert.equal(toGbnf(g), 'root ::= text-node "a_b\\"_c" [^"\\\\_x]\ntext-node ::= "{" s-md\n');
});
