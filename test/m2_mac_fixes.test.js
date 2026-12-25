// Fixes from the MacBook Air M2 check (2026-12-25): F1 the app's default is not a pick, F2 Core
// profile on phone T1, F4 tool calls on phone T1 through constrained JSON.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { planLoad, isExplicitPick, profileFor, PHONE_T1_PROFILE, PHONE_T1_TOOLS } from "../src/mobile/load_plan.js";
import { chooseTier, tierLabel } from "../src/device_tier.js";
import { toolReplySchema, toolInstruction, toPlainMessages, parseToolReply, neutralTools } from "../src/ui/engines/json_tools.js";
import { createWebLLMEngine } from "../src/ui/engines/webllm.js";
import { schemaToGbnf, gbnfAccepts } from "../src/ui/engines/gbnf.js";
import { checkSchema } from "../src/mobile/schema_check.js";
import { createPocagiTools } from "../src/agent/tools.js";
import { assistantToolMessage } from "../src/agent/core.js";

const UA = {
  iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1",
  android: "Mozilla/5.0 (Linux; Android 14; Pixel 7a) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
};
const gpu = { available: true, f16: true, limits: { maxStorageBuffersPerShaderStage: 10 } };
const pick = (facts, preferred = null, override) => {
  const c = chooseTier(facts, override ? { override } : {});
  return { ...c, label: tierLabel(c), preferred };
};
const android8 = { gpu, deviceMemoryGB: 8, cores: 8, userAgent: UA.android, isolated: true };
const iphone = { gpu, cores: 6, userAgent: UA.iphone, isolated: true };

// ---------------------------------------------------------------- F1
test("F1: the app's own default (SmolLM2-360M, any of its ids) is not a pick", () => {
  for (const id of ["SmolLM2-360M-Instruct-q4f16_1-MLC", "HuggingFaceTB/SmolLM2-360M-Instruct"]) {
    assert.equal(isExplicitPick({ modelId: id }), false, id);
    assert.equal(isExplicitPick({ mlcModelId: id }), false, id);
  }
  assert.equal(isExplicitPick({}), false);
  assert.equal(isExplicitPick({ modelId: "Qwen3-0.6B-q4f16_1-MLC" }), true);
  assert.equal(isExplicitPick({ modelId: "Llama-3.1-8B-Instruct-q4f16_1-MLC" }), true);
  // The picker's flag, when the Rust side sends it, decides either way.
  assert.equal(isExplicitPick({ modelId: "SmolLM2-360M-Instruct-q4f16_1-MLC", explicitPick: true }), true);
  assert.equal(isExplicitPick({ modelId: "Qwen3-0.6B-q4f16_1-MLC", explicitPick: false }), false);
});

test("F1: the Load button's default gets the phone default, or the remembered model (the Air's 3 cases)", () => {
  const appDefault = { modelId: "SmolLM2-360M-Instruct-q4f16_1-MLC" };
  // T2 with nothing remembered -> LFM2.5
  assert.equal(planLoad(appDefault, pick(android8, null, "T2")).cfg.modelId, "lfm2.5-350m");
  // T2 and T1 with qwen3-0.6b remembered -> Qwen3
  assert.equal(planLoad(appDefault, pick(android8, "qwen3-0.6b", "T2")).cfg.modelId, "qwen3-0.6b");
  assert.equal(planLoad(appDefault, pick(android8, "qwen3-0.6b")).cfg.mlcModelId, "Qwen3-0.6B-q4f16_1-MLC");
  // Before the catalog arrives the id is the HF one: same result, and no "too large" note.
  const early = planLoad({ modelId: "HuggingFaceTB/SmolLM2-360M-Instruct" }, pick(iphone));
  assert.equal(early.cfg.mlcModelId, "LFM2.5-350M-q4f16_1-MLC");
  assert.doesNotMatch(early.reason, /too large/);
});

test("F1: an explicit pick still wins, and an explicit SmolLM2 pick is honoured once the picker says so", () => {
  assert.equal(planLoad({ modelId: "Qwen3-0.6B-q4f16_1-MLC" }, pick(android8, "lfm2.5-350m")).cfg.mlcModelId, "Qwen3-0.6B-q4f16_1-MLC");
  const smol = planLoad({ modelId: "SmolLM2-360M-Instruct-q4f16_1-MLC", explicitPick: true }, pick(android8));
  assert.equal(smol.cfg.phoneModel, "smollm2-360m");
  const big = planLoad({ modelId: "Llama-3.1-8B-Instruct-q4f16_1-MLC" }, pick(android8));
  assert.match(big.reason, /too large for this device/);
});

// ---------------------------------------------------------------- F2
test("F2: phone T1 loads the Core profile with a cap; T2 and desktop keep the requested profile", () => {
  assert.equal(PHONE_T1_PROFILE, "core");
  const t1 = planLoad({ profile: "full" }, pick(android8));
  assert.equal(t1.cfg.profile, "core");
  assert.equal(t1.cfg.phoneProfileCap, "core");
  assert.equal(planLoad({}, pick(android8)).cfg.profile, "core", "no profile asked = the Full default, capped");
  const t2 = planLoad({ profile: "full" }, pick(android8, null, "T2"));
  assert.equal(t2.cfg.profile, "full", "T2 has 2k: Full passed 20/20 on the Air");
  assert.equal(t2.cfg.phoneProfileCap, undefined);
});

test("F2: profileFor maps a request to the cap, so generate() neither overflows nor recycles the worker", () => {
  const cfg = { phoneProfileCap: "core" };
  assert.equal(profileFor("full", cfg), "core");
  assert.equal(profileFor("viz", cfg), "core");
  assert.equal(profileFor("core", cfg), "core");
  assert.equal(profileFor(undefined, cfg), undefined);
  assert.equal(profileFor("full", {}), "full", "no cap: unchanged (desktop)");
  const src = readFileSync(new URL("../src/webllm_bridge.js", import.meta.url), "utf8");
  const gen = src.slice(src.indexOf("export async function generate"));
  assert.ok(gen.indexOf("profileFor(options.profile") < gen.indexOf("recycleForProfile(options.profile)"), "mapped before the recycle check");
});

// ---------------------------------------------------------------- F4
const tools = createPocagiTools({ search: async () => ({}) }).map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));

test("F4: JSON tool calls stay off on phone T1 until they work on a device; never on T2", () => {
  assert.equal(PHONE_T1_TOOLS, false);
  assert.equal(planLoad({}, pick(android8)).cfg.webllmTools, undefined);
  assert.equal(planLoad({}, pick(android8, null, "T2")).cfg.webllmTools, undefined);
});

test("F4: the tool reply schema allows exactly a known call with valid arguments, or an answer", () => {
  const s = toolReplySchema(tools);
  const ok = [
    { tool: "web_search", arguments: { query: "pune weather" } },
    { tool: "render_widget", arguments: { nodes: [{ type: "text", md: "x" }] } },
    { answer: "It is sunny." },
  ];
  const bad = [
    { tool: "rm_rf", arguments: {} },
    { tool: "web_search", arguments: {} },
    { tool: "web_search", arguments: { query: "" } },
    { answer: "" },
    { tool: "web_search", arguments: { query: "x" }, answer: "both" },
  ];
  const g = schemaToGbnf(s); // the same subset xgrammar gets; also checks the schema converts
  for (const v of ok) {
    assert.deepEqual(checkSchema(s, v), [], JSON.stringify(v));
    assert.ok(gbnfAccepts(g, JSON.stringify(v)), JSON.stringify(v));
  }
  for (const v of bad) {
    assert.ok(checkSchema(s, v).length > 0, JSON.stringify(v));
    assert.ok(!gbnfAccepts(g, JSON.stringify(v)), JSON.stringify(v));
  }
  assert.deepEqual(neutralTools([{ type: "function", function: { name: "a", parameters: { type: "object" } } }])[0].name, "a");
  assert.match(toolInstruction(tools), /never make up the result/);
});

test("F4: parseToolReply gives the agent loop's shape; anything else is text, never a half call", () => {
  assert.deepEqual(parseToolReply('{"tool":"web_search","arguments":{"query":"q"}}', tools), { text: "", toolCalls: [{ id: "call_1", name: "web_search", arguments: { query: "q" } }] });
  assert.deepEqual(parseToolReply('{"answer":"Done."}', tools), { text: "Done." });
  assert.deepEqual(parseToolReply('{"tool":"web_sea', tools), { text: '{"tool":"web_sea' });
  assert.deepEqual(parseToolReply('{"tool":"nope","arguments":{}}', tools), { text: '{"tool":"nope","arguments":{}}' });
});

test("F4: the loop's tool history becomes plain turns with the instruction in the system message", () => {
  const msgs = [
    { role: "system", content: "You are the pocagi assistant." },
    { role: "user", content: "weather?" },
    assistantToolMessage("", [{ id: "c1", name: "web_search", arguments: { query: "weather" } }]),
    { role: "tool", tool_call_id: "c1", content: "Error (transient): search failed" },
  ];
  const out = toPlainMessages(msgs, tools);
  assert.equal(out[0].role, "system");
  assert.match(out[0].content, /^You are the pocagi assistant\.\n\nYou can use these tools:/);
  assert.deepEqual(JSON.parse(out[2].content), { tool: "web_search", arguments: { query: "weather" } });
  assert.deepEqual(out[3], { role: "user", content: "Tool result:\nError (transient): search failed" });
  assert.ok(!out.some((m) => m.role === "tool"));
  // No system message: one is added; consecutive user turns are merged.
  const plain = toPlainMessages([{ role: "user", content: "a" }, { role: "tool", content: "r" }], tools);
  assert.equal(plain[0].role, "system");
  assert.equal(plain.length, 2);
  assert.equal(plain[1].content, "a\n\nTool result:\nr");
});

function fakeWebllm(chunks) {
  const sent = [];
  const lib = {
    async CreateMLCEngine() {
      return {
        async resetChat() {},
        chat: { completions: { async create(o) { sent.push(o); return (async function* () { yield* chunks; })(); } } },
        interruptGenerate() {},
        async unload() {},
      };
    },
  };
  return { lib, sent };
}
const chunk = (content, finish = null) => ({ choices: [{ delta: content ? { content } : {}, finish_reason: finish }] });

test("F4: the WebLLM engine reports tools only with webllmTools, and returns parsed tool calls", async () => {
  const off = createWebLLMEngine({ lib: fakeWebllm([]).lib });
  await off.load({ mlcModelId: "LFM2.5-350M-q4f16_1-MLC" });
  assert.equal(off.capabilities.tools, false, "desktop WebLLM: unchanged");

  const { lib, sent } = fakeWebllm([chunk('{"tool":"web_'), chunk('search","arguments":{"query":"pune"}}'), chunk(null, "stop")]);
  const e = createWebLLMEngine({ lib });
  await e.load({ mlcModelId: "LFM2.5-350M-q4f16_1-MLC", webllmTools: true });
  assert.equal(e.capabilities.tools, true);
  const streamed = [];
  const r = await e.chat({ messages: [{ role: "user", content: "weather in pune" }], tools }, (t) => streamed.push(t));
  assert.deepEqual(r.toolCalls, [{ id: "call_1", name: "web_search", arguments: { query: "pune" } }]);
  assert.equal(r.text, "");
  assert.deepEqual(streamed, [], "no raw JSON reaches the chat");
  assert.equal(sent[0].response_format.type, "json_object");
  assert.ok(JSON.parse(sent[0].response_format.schema).anyOf.length === tools.length + 1);
  assert.equal(sent[0].messages[0].role, "system");
});

test("F4: an answer turn streams the answer text; a turn without tools is the old path", async () => {
  const a = fakeWebllm([chunk('{"answer":"Sunny, 31°C."}'), chunk(null, "stop")]);
  const e = createWebLLMEngine({ lib: a.lib });
  await e.load({ mlcModelId: "x-MLC", webllmTools: true });
  const streamed = [];
  const r = await e.chat({ messages: [{ role: "user", content: "q" }], tools }, (t) => streamed.push(t));
  assert.equal(r.text, "Sunny, 31°C.");
  assert.deepEqual(streamed, ["Sunny, 31°C."]);
  assert.equal(r.toolCalls, undefined);

  const b = fakeWebllm([chunk("Hel"), chunk("lo", "stop")]);
  const plain = createWebLLMEngine({ lib: b.lib });
  await plain.load({ mlcModelId: "x-MLC", webllmTools: true });
  const s2 = [];
  const r2 = await plain.chat({ messages: [{ role: "user", content: "hi" }], responseFormat: { type: "json_object", schema: "{}" } }, (t) => s2.push(t));
  assert.deepEqual(s2, ["Hel", "lo"]);
  assert.equal(r2.text, "Hello");
  assert.deepEqual(b.sent[0].response_format, { type: "json_object", schema: "{}" });
});
