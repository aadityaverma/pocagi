// Both first-class phone models (LFM2.5-350M default, Qwen3-0.6B Apache-2.0): where each runs,
// why, their licences, the remembered choice, thinking off, and scoring both.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chooseTier, gpuBudgetMB } from "../src/device_tier.js";
import { fitModel, modelOptions, defaultModelFor, modelById, PHONE_MODELS, DEFAULT_MODEL_ID, LICENCES } from "../src/mobile_models.js";
import { createDeviceBridge, MODEL_PREF_KEY } from "../src/device_bridge.js";
import { createWllamaEngine } from "../src/ui/engines/wllama.js";
import { parseJsonl, summarizeRecords, compareFamilies, renderSummary, familyOf } from "../src/mobile/validate_outputs.js";

const UA = {
  iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1",
  android: "Mozilla/5.0 (Linux; Android 14; Pixel 7a) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  linux: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
};
const gpu = { available: true, f16: true, limits: { maxStorageBuffersPerShaderStage: 10 } };
const android = (gb, o = {}) => chooseTier({ gpu, deviceMemoryGB: gb, cores: 8, userAgent: UA.android, isolated: true, ...o });
const iphone = (o = {}) => chooseTier({ gpu, cores: 6, userAgent: UA.iphone, isolated: true, ...o });
const desktop = () => chooseTier({ gpu, deviceMemoryGB: 8, cores: 16, userAgent: UA.linux, isolated: true });
const qwen = modelById("qwen3-0.6b");
const lfm = modelById("lfm2.5-350m");

class MemStorage {
  constructor() { this.m = new Map(); }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
  setItem(k, v) { this.m.set(k, String(v)); }
  removeItem(k) { this.m.delete(k); }
}

test("GPU budget: iOS ~1 GB, Android scales with RAM, desktop unlimited", () => {
  assert.equal(gpuBudgetMB({ os: "ios", mobile: true }, undefined), 1000);
  assert.equal(gpuBudgetMB({ os: "android", mobile: true }, 4), 1024);
  assert.equal(gpuBudgetMB({ os: "android", mobile: true }, 8), 2048);
  assert.equal(gpuBudgetMB({ os: "android", mobile: true }, undefined), 1000);
  assert.equal(gpuBudgetMB({ os: "desktop", mobile: false }, 8), null);
  assert.equal(iphone().gpuBudgetMB, 1000);
});

test("both models are first-class with their licences; LFM2.5-350M is the default", () => {
  assert.equal(DEFAULT_MODEL_ID, "lfm2.5-350m");
  assert.equal(PHONE_MODELS[0].id, "lfm2.5-350m");
  assert.equal(PHONE_MODELS[1].id, "qwen3-0.6b");
  const opts = modelOptions(android(8));
  const l = opts.find((o) => o.id === "lfm2.5-350m");
  const q = opts.find((o) => o.id === "qwen3-0.6b");
  assert.equal(l.licence.name, "LFM Open License v1.0");
  assert.match(l.licence.note, /US\$10M/);
  assert.match(l.licence.url, /^https:\/\/huggingface\.co\/LiquidAI\//);
  assert.equal(q.licence.name, "Apache-2.0");
  assert.equal(q.noThinking, true);
  assert.equal(l.noThinking, false);
  for (const id of Object.keys(LICENCES)) assert.equal(LICENCES[id].id, id);
});

test("LFM2.5-350M runs on T1 everywhere the device is T1 (q4f16, or q4f32 without shader-f16), else T2", () => {
  for (const c of [android(4, {}), android(8), iphone(), desktop()]) {
    if (c.tier !== "T1") continue;
    const f = fitModel(lfm, c);
    assert.equal(f.tier, "T1", c.reason);
    assert.equal(f.build.mlcModelId, "LFM2.5-350M-q4f16_1-MLC");
  }
  assert.equal(fitModel(lfm, iphone({ gpu: { ...gpu, f16: false } })).build.mlcModelId, "LFM2.5-350M-q4f32_1-MLC");
  const t2 = fitModel(lfm, android(3));
  assert.equal(t2.tier, "T2");
  assert.equal(t2.build.ggufUrl, "https://huggingface.co/LiquidAI/LFM2.5-350M-GGUF/resolve/main/LFM2.5-350M-Q4_K_M.gguf");
});

test("Qwen3-0.6B: T1 only where the GPU budget covers ~1.4 GB; on an iPhone it runs on T2 and says why", () => {
  const big = fitModel(qwen, android(8));
  assert.equal(big.tier, "T1");
  assert.equal(big.build.mlcModelId, "Qwen3-0.6B-q4f16_1-MLC");
  assert.match(big.reason, /needs ~1403 MB of a ~2048 MB budget/);
  assert.equal(fitModel(qwen, desktop()).tier, "T1");

  const ip = fitModel(qwen, iphone());
  assert.equal(ip.tier, "T2");
  assert.equal(ip.fits, true);
  assert.match(ip.reason, /runs on the CPU \(T2\): it needs ~1403 MB of GPU memory and this device's budget is ~1000 MB/);
  assert.equal(ip.build.engine, "wllama");
  assert.equal(ip.build.ggufUrl, "https://huggingface.co/unsloth/Qwen3-0.6B-GGUF/resolve/main/Qwen3-0.6B-Q4_K_M.gguf");

  // A 6 GB Android has a 1536 MB budget: enough for q4f16 (1403), not for q4f32 (1925).
  assert.equal(fitModel(qwen, android(6)).tier, "T1");
  const noF16 = fitModel(qwen, android(6, { gpu: { ...gpu, f16: false } }));
  assert.equal(noF16.tier, "T2");
  assert.match(noF16.reason, /~1925 MB/);
});

test("Qwen3-0.6B's GGUF (397 MB) fits T2 on every device class, including the 400 MB small-Android cap", () => {
  for (const c of [android(3), android(4), android(8, { gpu: { available: false } }), iphone({ gpu: { available: false } }), iphone()]) {
    const f = fitModel(qwen, c);
    assert.equal(f.fits, true, c.reason);
    if (f.tier === "T2") assert.ok(f.build.bytes <= c.capMB * 1e6);
  }
  assert.equal(fitModel(qwen, android(1)).fits, false, "T3 devices run nothing locally");
  assert.match(fitModel(qwen, android(1)).reason, /nearby device \(T3\)/);
});

test("thinking mode is off for Qwen3 on both tiers, and never sent for LFM", () => {
  assert.deepEqual(fitModel(qwen, android(8)).build.extraBody, { enable_thinking: false });
  assert.deepEqual(fitModel(qwen, iphone()).build.chatTemplateKwargs, { enable_thinking: false });
  assert.deepEqual(fitModel(qwen, android(8)).build.tierFallback.chatTemplateKwargs, { enable_thinking: false });
  assert.equal(fitModel(lfm, android(8)).build.extraBody, undefined);
  assert.equal(fitModel(lfm, android(3)).build.chatTemplateKwargs, undefined);
});

test("the wllama engine sends chat_template_kwargs from the load config on every request", async () => {
  const sent = [];
  class Wllama {
    setCompat() {}
    async loadModelFromUrl() {}
    isMultithread() { return false; }
    async createChatCompletion(o) { sent.push(o); return (async function* () {})(); }
    async exit() {}
  }
  const e = createWllamaEngine({ Wllama });
  await e.load(fitModel(qwen, iphone()).build);
  await e.chat({ messages: [{ role: "user", content: "hi" }] });
  assert.deepEqual(sent[0].chat_template_kwargs, { enable_thinking: false });
  await e.load(fitModel(lfm, android(3)).build);
  await e.chat({ messages: [] });
  assert.equal(sent[1].chat_template_kwargs, undefined);
});

test("the WebLLM engine passes extra_body (enable_thinking) through", () => {
  const src = readFileSync(new URL("../src/ui/engines/webllm.js", import.meta.url), "utf8");
  assert.match(src, /extraBody = cfg\.extraBody \?\? null/);
  assert.match(src, /extra_body: extraBody/);
});

test("defaultModelFor: the user's pick wins where it fits, else the default", () => {
  assert.equal(defaultModelFor(android(8)).id, "lfm2.5-350m");
  assert.equal(defaultModelFor(android(8)).chosenBy, "default");
  const pick = defaultModelFor(iphone(), { preferred: "qwen3-0.6b" });
  assert.equal(pick.id, "qwen3-0.6b");
  assert.equal(pick.tier, "T2");
  assert.equal(pick.chosenBy, "you");
  assert.equal(defaultModelFor(android(8), { preferred: "nope" }).id, "lfm2.5-350m");
  assert.equal(defaultModelFor(android(1), { preferred: "qwen3-0.6b" }), null);
});

test("pocagiDevice remembers the user's model and uses it on the next choose()", async () => {
  const storage = new MemStorage();
  const facts = { gpu, cores: 6, userAgent: UA.iphone, isolated: true };
  const b = createDeviceBridge({ probe: async () => facts, storage });
  assert.equal((await b.choose()).model.id, "lfm2.5-350m");
  b.setModel("qwen3-0.6b");
  assert.equal(storage.getItem(MODEL_PREF_KEY), "qwen3-0.6b");
  const again = createDeviceBridge({ probe: async () => facts, storage }); // a reload
  const c = await again.choose();
  assert.equal(c.preferred, "qwen3-0.6b");
  assert.equal(c.model.id, "qwen3-0.6b");
  assert.equal(c.model.tier, "T2");
  assert.match(c.model.reason, /budget is ~1000 MB/);
  assert.equal(c.models.length, PHONE_MODELS.length);
  assert.throws(() => b.setModel("unknown-model"), /Unknown phone model/);
  b.setModel(null);
  assert.equal(storage.getItem(MODEL_PREF_KEY), null);
  // A stale stored id is ignored; blocked storage never breaks choose().
  storage.setItem(MODEL_PREF_KEY, "removed-model");
  assert.equal(again.model(), null);
  const blocked = { getItem() { throw new Error("SecurityError"); }, setItem() { throw new Error("SecurityError"); }, removeItem() {} };
  const bb = createDeviceBridge({ probe: async () => facts, storage: blocked });
  bb.setModel("qwen3-0.6b");
  assert.equal((await bb.choose()).model.id, "lfm2.5-350m");
  assert.equal((await bb.choose(undefined, { model: "qwen3-0.6b" })).model.id, "qwen3-0.6b");
});

test("validator: MLC and GGUF ids map to one family; both models are scored side by side", () => {
  assert.equal(familyOf("LFM2.5-350M-q4f32_1-MLC"), "lfm2.5-350m");
  assert.equal(familyOf("Qwen3-0.6B-Q4_K_M.gguf"), "qwen3-0.6b");
  assert.equal(familyOf("https://huggingface.co/unsloth/Qwen3-0.6B-GGUF/resolve/main/Qwen3-0.6B-Q4_K_M.gguf"), "qwen3-0.6b");
  assert.equal(familyOf("something-else"), "something-else");
  const { records, errors } = parseJsonl(readFileSync(new URL("./fixtures/mobile/recorded_two_models.jsonl", import.meta.url), "utf8"));
  assert.deepEqual(errors, []);
  const s = summarizeRecords(records);
  const fams = compareFamilies(s);
  assert.deepEqual(fams.map((f) => f.family), ["lfm2.5-350m", "qwen3-0.6b"]);
  const [l, q] = fams;
  assert.equal(l.T1.uiPass, 1);
  assert.equal(l.T1.toolPass, 1);
  assert.equal(l.T2.uiPass, 0.5);
  assert.equal(l.T2.generativeUi, false);
  assert.equal(q.T1.uiPass, 1);
  assert.equal(q.T2.uiPass, 0, "a leaked <think> block is not strict JSON");
  assert.equal(q.T2.toolPass, 1);
  assert.deepEqual(q.T2.devices, ["fixture-iphone-12"]);
  const md = renderSummary(s);
  assert.match(md, /\| qwen3-0\.6b \| 100% \| – \| 20\.0 \| 0% \| 100% \| 5\.0 \|/);
});
