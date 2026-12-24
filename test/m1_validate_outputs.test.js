import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  scoreUi,
  scoreTool,
  summarizeRecords,
  renderSummary,
  parseJsonl,
  DEVICE_UI_PROMPTS,
  DEVICE_TOOL_PROMPTS,
  toolSchemas,
} from "../src/mobile/validate_outputs.js";
import { defaultModelFor, PHONE_MODELS, ggufUrl } from "../src/mobile_models.js";
import { chooseTier } from "../src/device_tier.js";
import { verifyAsset, sha256, copyWllamaAssets } from "../scripts/copy_wllama_assets.mjs";

const good = JSON.stringify([{ type: "text", md: "Plan" }, { type: "button", label: "Start" }]);

test("the device prompt sets are fixed: 20 UI prompts, 10 tool prompts with known tools", () => {
  assert.equal(DEVICE_UI_PROMPTS.length, 20);
  assert.equal(new Set(DEVICE_UI_PROMPTS.map((p) => p.id)).size, 20);
  assert.equal(DEVICE_TOOL_PROMPTS.length, 10);
  const names = Object.keys(toolSchemas());
  for (const p of DEVICE_TOOL_PROMPTS) assert.ok(names.includes(p.expectTool), p.expectTool);
});

test("scoreUi: strict + schema-valid passes; prose-wrapped JSON is usable but not a pass; truncation fails", () => {
  const ok = scoreUi({ raw: good });
  assert.deepEqual([ok.pass, ok.strictJson, ok.schemaValid, ok.usable], [true, true, true, true]);
  const fenced = scoreUi({ raw: "Here:\n```json\n" + good + "\n```" });
  assert.equal(fenced.pass, false);
  assert.equal(fenced.strictJson, false);
  const cut = scoreUi({ raw: good.slice(0, -4), finish: "length" });
  assert.equal(cut.pass, false);
  assert.equal(cut.cutOff, true);
  const noWidget = scoreUi({ raw: JSON.stringify([{ type: "text", md: "only text" }]) });
  assert.equal(noWidget.strictJson, true);
  assert.equal(noWidget.schemaValid, false);
  assert.equal(noWidget.pass, false);
  const wrapped = scoreUi({ raw: JSON.stringify({ nodes: JSON.parse(good) }) });
  assert.equal(wrapped.pass, true);
});

test("scoreTool: right tool with valid args passes; wrong tool, bad args, no call fail", () => {
  assert.equal(scoreTool({ expectTool: "web_search", toolCalls: [{ name: "web_search", arguments: { query: "pune weather" } }] }).pass, true);
  assert.match(scoreTool({ expectTool: "web_search", toolCalls: [{ name: "render_widget", arguments: { nodes: [{}] } }] }).issues[0], /expected web_search/);
  assert.match(scoreTool({ expectTool: "web_search", toolCalls: [{ name: "web_search", arguments: {} }] }).issues[0], /query is required/);
  assert.match(scoreTool({ toolCalls: [{ name: "rm_rf", arguments: {} }] }).issues[0], /unknown tool/);
  assert.match(scoreTool({ toolCalls: [{ name: "web_search", argumentsError: "not an object" }] }).issues[0], /not JSON/);
  assert.equal(scoreTool({}).called, false);
});

test("summarize the synthetic fixture: per tier/model rates and the 90% on/off decision", () => {
  const { records, errors } = parseJsonl(readFileSync(new URL("./fixtures/mobile/recorded_sample.jsonl", import.meta.url), "utf8"));
  assert.deepEqual(errors, []);
  const s = summarizeRecords(records);
  const t1 = s.groups.find((g) => g.tier === "T1");
  const t2 = s.groups.find((g) => g.tier === "T2");
  assert.equal(t1.ui.pass, 1);
  assert.equal(t1.generativeUi, true);
  assert.equal(t1.agent, null, "no tool records = not measured, not off");
  assert.equal(t2.ui.n, 4);
  assert.equal(t2.ui.pass, 0.25);
  assert.equal(t2.ui.cutOff, 0.25);
  assert.equal(t2.tool.pass, 0.25);
  assert.equal(t2.generativeUi, false);
  assert.equal(t2.agent, false);
  assert.ok(t2.failures.length >= 6);
  assert.ok(Math.abs(t1.tokPerSec - 40) < 1e-9);
  const md = renderSummary(s);
  assert.match(md, /\| T2 \| fixture-gguf \| – \| 4 \| 25% \|/);
  assert.match(md, /\| OFF \| OFF \|/);
  assert.match(md, /not measured/);
});

test("parseJsonl skips comments/blank lines and reports bad lines with their position", () => {
  const { records, errors } = parseJsonl('// c\n\n{"tier":"T1","model":"m","promptId":"p","raw":"[]"}\nnot json\n{"tier":"T1"}\n', "f.jsonl");
  assert.equal(records.length, 1);
  assert.equal(errors.length, 2);
  assert.match(errors[0], /^f\.jsonl:4:/);
  assert.match(errors[1], /needs tier, model and promptId/);
});

test("model defaults: same model on T1 and T2, f32 build without shader-f16, caps respected, none on T3", () => {
  const android = (o) => chooseTier({ gpu: { available: true, f16: true }, deviceMemoryGB: 8, cores: 8, userAgent: "Android", isolated: true, ...o });
  const t1 = defaultModelFor(android()).build;
  assert.equal(t1.mlcModelId, "LFM2.5-350M-q4f16_1-MLC");
  assert.equal(t1.contextWindow, 1024);
  assert.equal(t1.tierFallback.engine, "wllama", "a T1 load carries its T2 step-down");
  assert.equal(defaultModelFor(android({ gpu: { available: true, f16: false } })).build.mlcModelId, "LFM2.5-350M-q4f32_1-MLC");
  const t2 = defaultModelFor(android({ gpu: { available: false }, deviceMemoryGB: 3 })).build;
  assert.equal(t2.engine, "wllama");
  assert.equal(t2.ggufUrl, "https://huggingface.co/LiquidAI/LFM2.5-350M-GGUF/resolve/main/LFM2.5-350M-Q4_K_M.gguf");
  assert.equal(t2.threads, 4);
  assert.ok(t2.bytes <= 400e6);
  assert.equal(defaultModelFor(android({ deviceMemoryGB: 1 })), null);
  assert.equal(defaultModelFor({ tier: "T2", capMB: 100, threads: 1 }), null, "nothing fits a 100 MB cap");
  for (const m of PHONE_MODELS) assert.match(ggufUrl(m.gguf), /^https:\/\/huggingface\.co\/[^/]+\/[^/]+\/resolve\/main\/.+\.gguf$/);
});

test("wllama assets: a file is copied only when its sha256 and size match the pin", async () => {
  const pins = { assets: { "x.wasm": { bytes: 3, sha256: sha256(Buffer.from("abc")) } } };
  assert.ok(verifyAsset("x.wasm", Buffer.from("abc"), pins));
  assert.throws(() => verifyAsset("x.wasm", Buffer.from("abd"), pins), /does not match the pin .*; refusing to copy/);
  assert.throws(() => verifyAsset("y.wasm", Buffer.from("abc"), pins), /no pin/);
  // Independent of what npm installed: the installed copy is stubbed in every case.
  const notInstalled = () => { throw new Error("Cannot find module"); };
  const dest = mkdtempSync(join(tmpdir(), "wllama-assets-"));
  // Not installed: the script fetches, the bytes are wrong, nothing is written.
  const fetchImpl = async () => ({ ok: true, arrayBuffer: async () => new TextEncoder().encode("tampered").buffer });
  await assert.rejects(copyWllamaAssets(dest, { fetchImpl, readLocal: notInstalled }), /refusing to copy/);
  assert.equal(existsSync(join(dest, "wllama.wasm")), false);
  await assert.rejects(copyWllamaAssets(dest, { allowFetch: false, readLocal: notInstalled }), /fetching is off/);
  // Installed, but the installed file is not the pinned one: refused too, and nothing is fetched.
  let fetched = 0;
  const tamperedInstall = () => Buffer.from("not the pinned wasm");
  await assert.rejects(
    copyWllamaAssets(dest, { readLocal: tamperedInstall, fetchImpl: async () => { fetched++; throw new Error("no"); } }),
    /does not match the pin .*; refusing to copy/,
  );
  assert.equal(fetched, 0);
  assert.equal(existsSync(join(dest, "wllama.wasm")), false);
  // Installed and matching (a small injected pin set): copied, byte for byte.
  const small = { version: "0.0.0", assets: { "w.wasm": { from: "@x/y/w.wasm", bytes: 3, sha256: sha256(Buffer.from("abc")) } } };
  const out = await copyWllamaAssets(dest, { pins: small, readLocal: () => Buffer.from("abc") });
  assert.deepEqual(out, [join(dest, "w.wasm")]);
  assert.equal(readFileSync(join(dest, "w.wasm"), "utf8"), "abc");
});

test("render_widget calls are scored by the renderer's own tool: the Air run's bad shapes all fail", async () => {
  const { checkWidgetCall } = await import("../src/mobile/validate_outputs.js");
  const call = (promptId, args) => scoreTool({ promptId, expectTool: "render_widget", toolCalls: [{ id: "c", name: "render_widget", arguments: args }] });
  // Shapes seen on the MacBook Air T2 run (2026-12-25), reduced:
  const bad = {
    "empty arguments": call("tool-widget-form", {}),
    "nodes without a type": call("tool-widget-slider", { nodes: [{ text: "Volume" }] }),
    "text node with `text` instead of `md`": call("tool-widget-list", { nodes: [{ type: "text", text: "Check all items" }] }),
    "slider with no range": call("tool-widget-slider", { nodes: [{ type: "slider", description: "Pick a volume from 0 to 100" }] }),
    "unknown type progress-bar": call("tool-widget-progress", { nodes: [{ type: "progress-bar", value: 0.4 }] }),
    "unknown type dropdown": call("tool-widget-combo", { nodes: [{ type: "dropdown", label: "Choose a city" }] }),
  };
  for (const [what, r] of Object.entries(bad)) {
    assert.equal(r.pass, false, what);
    assert.equal(r.renders, false, what);
    assert.ok(r.issues.some((i) => /does not render/.test(i)), `${what}: ${r.issues}`);
  }
  assert.match(bad["unknown type progress-bar"].issues.join(), /unknown_type/);

  const slider = call("tool-widget-slider", { nodes: [{ type: "text", md: "Pick a volume" }, { type: "slider", label: "Volume", min: 0, max: 100, value: 50 }] });
  assert.deepEqual([slider.pass, slider.renders], [true, true]);
  // It renders, but is not what the prompt asked for.
  const wrong = call("tool-widget-slider", { nodes: [{ type: "text", md: "Volume is 50" }] });
  assert.equal(wrong.renders, true);
  assert.equal(wrong.pass, false);
  assert.match(wrong.issues[0], /without the slider asked for/);
  // A form needs both an input and a button; a node inside a section counts.
  const form = checkWidgetCall(
    { nodes: [{ type: "text", md: "RSVP" }, { type: "section", title: "Form", open: true, children: [{ type: "input", label: "Name", kind: "text", value: "", hint: "Your name" }, { type: "button", label: "Send" }] }] },
    ["input", "button"],
  );
  assert.deepEqual(form.issues, [], JSON.stringify(form));
  // A record may name its own expected nodes.
  assert.equal(scoreTool({ promptId: "custom", expectNodes: ["progress"], toolCalls: [{ name: "render_widget", arguments: { nodes: [{ type: "text", md: "40%" }, { type: "progress", label: "Reading", value: 0.4 }] } }] }).pass, true);
});

test("the summary splits tool pass rates by tool", () => {
  const recs = [
    { tier: "T2", model: "m", promptId: "tool-weather", kind: "tool", toolCalls: [{ name: "web_search", arguments: { query: "pune" } }] },
    { tier: "T2", model: "m", promptId: "tool-widget-progress", kind: "tool", toolCalls: [{ name: "render_widget", arguments: { nodes: [{ type: "progress-bar", value: 0.4 }] } }] },
  ];
  const s = summarizeRecords(recs);
  assert.deepEqual(s.groups[0].tool.byTool, { web_search: { n: 1, pass: 1, rate: 1 }, render_widget: { n: 1, pass: 0, rate: 0 } });
  assert.match(renderSummary(s), /T2 m: web_search 1\/1, render_widget 0\/1/);
});
