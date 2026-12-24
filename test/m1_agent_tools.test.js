// M1 decisions 2026-12-25 (Aditya: "Web search only"; "but with better model keep the option of
// widgets"): every tool by default; only a weak model+tier drops tools. Qwen3-0.6B on T2 drops
// render_widget unless the user opts in; LFM2.5-350M on T2 has the Agent off; T1 keeps widgets.
import test from "node:test";
import assert from "node:assert/strict";
import { createAgentBridge, agentPolicy } from "../src/agent_bridge.js";
import { agentPolicyFor, agentToolAllowed, tierOfEngine, fitModel, modelById, AGENT_WIDGETS_SETTING } from "../src/mobile_models.js";
import { readAgentWidgetsPref, writeAgentWidgetsPref } from "../src/mobile/agent_prefs.js";
import { createDeviceBridge } from "../src/device_bridge.js";
import { chooseTier } from "../src/device_tier.js";
import { summarizeRecords, renderSummary, parseJsonl } from "../src/mobile/validate_outputs.js";
import { readFileSync } from "node:fs";

function rig(info, { widgetsPref = () => false } = {}) {
  const sent = [];
  const bridge = createAgentBridge({
    generate: async (messagesJson, onToken, optionsJson) => {
      sent.push({ messages: JSON.parse(messagesJson), options: JSON.parse(optionsJson) });
      return { text: "ok", toolCalls: [], finish: "stop", tokens: 1, elapsedMs: 1 };
    },
    interrupt: () => {},
    loaded: () => info,
    helper: () => undefined,
    createSearch: () => ({ run: async () => ({ query: "", results: [], errors: [], sources: [] }) }),
    widgetsPref,
  });
  return { bridge, sent };
}
const run = async (bridge, opts) => JSON.parse(await bridge.run(JSON.stringify([{ role: "user", content: "hi" }]), JSON.stringify(opts), () => {}));
const names = (sent) => (sent[0]?.options.tools ?? []).map((t) => t.name ?? t.function?.name);

test("the policy data: every tool by default; Qwen3 T2 render_widget weak; LFM2.5 T2 off", () => {
  assert.deepEqual(agentPolicyFor("qwen3-0.6b", "T2").weak, ["render_widget"]);
  assert.deepEqual(agentPolicyFor("Qwen3-0.6B-Q4_K_M.gguf", "T2").weak, ["render_widget"]);
  assert.equal(agentPolicyFor("LFM2.5-350M-Q4_K_M.gguf", "T2").off, true);
  for (const [m, t] of [["Qwen3-0.6B-q4f16_1-MLC", "T1"], ["LFM2.5-350M-q4f16_1-MLC", "T1"], ["some-larger-model-added-later", "T2"], ["gpt-server", "T1"]]) {
    assert.deepEqual(agentPolicyFor(m, t), { off: false, weak: [], why: null }, `${m} ${t}`);
  }
  assert.equal(tierOfEngine("wllama"), "T2");
  assert.equal(tierOfEngine("webllm"), "T1");
  assert.equal(tierOfEngine("openai"), null);
  // The opt-in re-adds render_widget only: never another weak tool, never when the Agent is off.
  const weak = { off: false, weak: ["render_widget", "fetch"], why: null };
  assert.equal(agentToolAllowed(weak, "render_widget"), false);
  assert.equal(agentToolAllowed(weak, "render_widget", { allowWeakWidgets: true }), true);
  assert.equal(agentToolAllowed(weak, "fetch", { allowWeakWidgets: true }), false);
  assert.equal(agentToolAllowed(weak, "web_search"), true);
  assert.equal(agentToolAllowed({ off: true, weak: [], why: null }, "render_widget", { allowWeakWidgets: true }), false);
  // Copies: a caller cannot change the data.
  agentPolicyFor("qwen3-0.6b", "T2").weak.push("web_search");
  assert.deepEqual(agentPolicyFor("qwen3-0.6b", "T2").weak, ["render_widget"]);
});

test("picker data carries the Agent policy per model for the tier it runs on", () => {
  const iphone = chooseTier({ gpu: { available: true, f16: true }, cores: 6, userAgent: "iPhone", isolated: true });
  assert.deepEqual(fitModel(modelById("qwen3-0.6b"), iphone).agent.weak, ["render_widget"]);
  assert.equal(fitModel(modelById("lfm2.5-350m"), chooseTier({ gpu: { available: false }, cores: 8, userAgent: "Android", deviceMemoryGB: 4, isolated: true })).agent.off, true);
  assert.deepEqual(fitModel(modelById("lfm2.5-350m"), iphone).agent, { off: false, weak: [], why: null }, "T1: every tool");
});

test("Qwen3 on T2 drops render_widget by default, even when widgets are asked for", async () => {
  const info = { engine: "wllama", model: "Qwen3-0.6B-Q4_K_M.gguf", tools: true };
  assert.deepEqual(agentPolicy(info).weak, ["render_widget"]);
  const { bridge, sent } = rig(info);
  assert.equal(bridge.available(), true);
  const out = await run(bridge, { widgets: true, search: true });
  assert.equal(out.stopReason, "stop");
  assert.deepEqual(names(sent), ["web_search"]);
  assert.ok(!sent[0].messages[0].content.includes("render_widget"), "the system prompt does not mention a tool it lacks");
});

test("LFM2.5 on T2: the Agent is off, with a clear reason; nothing is sent to the model", async () => {
  const { bridge, sent } = rig({ engine: "wllama", model: "LFM2.5-350M-Q4_K_M.gguf", tools: true });
  assert.equal(bridge.available(), false);
  const out = await run(bridge, { widgets: true, search: true });
  assert.equal(out.error.code, "not_available");
  assert.match(out.error.message, /Agent is off for this model on this tier: its tool calls were unreliable in testing/);
  assert.equal(sent.length, 0);
});

test("the opt-in re-adds render_widget for Qwen3 on T2: per run, or from the stored setting", async () => {
  const info = { engine: "wllama", model: "Qwen3-0.6B-Q4_K_M.gguf", tools: true };
  const perRun = rig(info);
  await run(perRun.bridge, { widgets: true, search: true, allowWeakWidgets: true });
  assert.deepEqual(names(perRun.sent).sort(), ["render_widget", "web_search"]);
  assert.ok(perRun.sent[0].messages[0].content.includes("render_widget"));
  const stored = rig(info, { widgetsPref: () => true });
  await run(stored.bridge, { widgets: true, search: true });
  assert.deepEqual(names(stored.sent).sort(), ["render_widget", "web_search"]);
  // A run can still say no, over the stored setting; and the opt-in never shows widgets the caller didn't ask for.
  const no = rig(info, { widgetsPref: () => true });
  await run(no.bridge, { widgets: true, search: true, allowWeakWidgets: false });
  assert.deepEqual(names(no.sent), ["web_search"]);
  const noWidgets = rig(info, { widgetsPref: () => true });
  await run(noWidgets.bridge, { widgets: false, search: true });
  assert.deepEqual(names(noWidgets.sent), ["web_search"]);
  // The opt-in does not turn the Agent on for LFM2.5 on T2.
  const lfm = rig({ engine: "wllama", model: "LFM2.5-350M-Q4_K_M.gguf", tools: true }, { widgetsPref: () => true });
  assert.equal(lfm.bridge.available(), false);
});

test("the setting: off by default, stored, labelled; pocagiDevice reads and writes it", () => {
  class Mem { constructor() { this.m = new Map(); } getItem(k) { return this.m.get(k) ?? null; } setItem(k, v) { this.m.set(k, v); } removeItem(k) { this.m.delete(k); } }
  assert.equal(AGENT_WIDGETS_SETTING.default, false);
  assert.equal(AGENT_WIDGETS_SETTING.label, "Let the agent draw widgets (may not render on small models)");
  const st = new Mem();
  assert.equal(readAgentWidgetsPref(st), false);
  writeAgentWidgetsPref(true, st);
  assert.equal(readAgentWidgetsPref(st), true);
  writeAgentWidgetsPref(false, st);
  assert.equal(readAgentWidgetsPref(st), false);
  const blocked = { getItem() { throw new Error("SecurityError"); }, setItem() { throw new Error("SecurityError"); }, removeItem() {} };
  assert.equal(readAgentWidgetsPref(blocked), false);
  assert.equal(writeAgentWidgetsPref(true, blocked), true, "never throws");
  const dev = createDeviceBridge({ storage: st, probe: async () => ({}) });
  assert.equal(dev.agentWidgets(), false);
  dev.setAgentWidgets(true);
  assert.equal(dev.agentWidgets(), true);
  assert.equal(dev.agentWidgetsSetting.key, AGENT_WIDGETS_SETTING.key);
});

test("T1 GPU builds, desktop/server engines and unknown larger models keep widgets", async () => {
  for (const info of [
    { engine: "webllm", model: "Qwen3-0.6B-q4f16_1-MLC", tools: true },
    { engine: "webllm", model: "LFM2.5-350M-q4f16_1-MLC", tools: true },
    { engine: "openai", model: "llama3", tools: true },
    { engine: "wllama", model: "SomeLarger-8B-Q4_K_M.gguf", tools: true }, // not marked weak
  ]) {
    const { bridge, sent } = rig(info);
    assert.equal(bridge.available(), true, info.model);
    await run(bridge, { widgets: true, search: true });
    assert.deepEqual(names(sent).sort(), ["render_widget", "web_search"], info.model);
  }
});

test("validator: Qwen3 T2 is scored without its weak render_widget (passes the rule); render_widget is still reported", () => {
  const recs = [];
  for (const id of ["tool-weather", "tool-news", "tool-price", "tool-define", "tool-hindi"]) {
    recs.push({ tier: "T2", model: "qwen3-0.6b", promptId: id, kind: "tool", toolCalls: [{ name: "web_search", arguments: { query: id } }] });
  }
  for (const id of ["tool-widget-list", "tool-widget-progress"]) {
    recs.push({ tier: "T2", model: "qwen3-0.6b", promptId: id, kind: "tool", toolCalls: [{ name: "render_widget", arguments: { nodes: [{ type: "progress-bar" }] } }] });
  }
  recs.push({ tier: "T2", model: "lfm2.5-350m", promptId: "tool-weather", kind: "tool", toolCalls: [{ name: "web_search", arguments: { query: "x" } }] });
  recs.push({ tier: "T1", model: "Qwen3-0.6B-q4f16_1-MLC", promptId: "tool-widget-list", kind: "tool", toolCalls: [{ name: "render_widget", arguments: { nodes: [{ type: "progress-bar" }] } }] });
  const s = summarizeRecords(recs);
  const q2 = s.groups.find((g) => g.tier === "T2" && g.family === "qwen3-0.6b");
  assert.equal(q2.tool.n, 7);
  assert.equal(q2.tool.scored, 5);
  assert.equal(q2.tool.pass, 1);
  assert.equal(q2.agent, true);
  assert.equal(q2.agentNote, "render_widget dropped by default (weak here); scored without it");
  assert.deepEqual(q2.tool.byTool.render_widget, { n: 2, pass: 0, rate: 0 });
  assert.equal(q2.failures.length, 0);
  assert.equal(q2.referenceFailures.length, 2);
  const l2 = s.groups.find((g) => g.tier === "T2" && g.family === "lfm2.5-350m");
  assert.equal(l2.agent, false);
  assert.equal(l2.agentNote, "off by decision for this model and tier");
  const q1 = s.groups.find((g) => g.tier === "T1");
  assert.deepEqual(q1.tool.weak, []);
  assert.equal(q1.agent, false, "T1 is scored on every tool, as before");
  const md = renderSummary(s);
  assert.match(md, /100% \(without render_widget, 5\)/);
  assert.match(md, /OFF \(decision\)/);
  assert.match(md, /qwen3-0\.6b: web_search 5\/5, render_widget 0\/2/);
});

test("the stored MacBook Air run re-scores to: Qwen3 T2 Agent on, LFM2.5 T2 Agent off", () => {
  const { records } = parseJsonl(readFileSync(new URL("../bench/mobile-runs/2026-12-25-t2-macbook-air.jsonl", import.meta.url), "utf8"));
  const s = summarizeRecords(records);
  const q = s.groups.find((g) => g.family === "qwen3-0.6b");
  const l = s.groups.find((g) => g.family === "lfm2.5-350m");
  assert.deepEqual([q.tool.scored, q.tool.pass, q.agent], [5, 1, true]);
  assert.equal(q.tool.byTool.render_widget.pass, 0);
  assert.equal(l.agent, false);
  assert.equal(l.tool.byTool.web_search.pass, 3);
  assert.equal(q.generativeUi, true);
  assert.equal(l.generativeUi, true);
});
