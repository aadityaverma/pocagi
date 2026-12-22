import { test } from "node:test";
import assert from "node:assert/strict";
import { prebuiltAppConfig } from "@mlc-ai/web-llm";
import { buildCatalog, webllmEntries, verdict, familyOf, paramsOf, cpuEquivalent, MIN_UI_CONTEXT, CPU_MODELS } from "../src/ui/catalog_models.js";

const capable = { webgpu: true, f16: true, maxStorageBuffersPerShaderStage: 16, maxBufferSize: 4294967292 };

test("WebLLM's real prebuilt list: chat models only, with metadata", () => {
  const e = webllmEntries(prebuiltAppConfig.model_list);
  assert.ok(e.length >= 150, `${e.length} chat models`);
  assert.ok(e.every((m) => m.id && m.engine === "webllm" && m.ctx > 0));
  assert.ok(!e.some((m) => /embed|snowflake-arctic|vision|Phi-3.5-vision/i.test(m.id)), "embedding and vision models are excluded");
  const smol = e.find((m) => m.id === "SmolLM2-360M-Instruct-q4f16_1-MLC");
  assert.equal(smol.family, "SmolLM"); assert.equal(smol.params, "360M"); assert.ok(smol.needsF16);
});

test("families and parameter counts are parsed from ids", () => {
  assert.equal(familyOf("Llama-3.2-1B-Instruct-q4f16_1-MLC"), "Llama");
  assert.equal(familyOf("Qwen2.5-1.5B-Instruct-q4f16_1-MLC"), "Qwen");
  assert.equal(paramsOf("Llama-3.2-1B-Instruct-q4f16_1-MLC"), "1B");
  assert.equal(paramsOf("Qwen2.5-0.5B-Instruct-q4f16_1-MLC"), "0.5B");
  assert.equal(paramsOf("SmolLM2-135M-Instruct-q0f16-MLC"), "135M");
});

test("the reported Firefox/Safari GPU (9 storage buffers) makes every WebLLM model incompatible, CPU ones fine", () => {
  const c = buildCatalog(prebuiltAppConfig.model_list, { webgpu: true, f16: true, maxStorageBuffersPerShaderStage: 9, maxBufferSize: 2 ** 31 });
  assert.ok(c.models.filter((m) => m.engine === "webllm").every((m) => !m.compatible && /=9, needs 10/.test(m.why)));
  assert.ok(c.models.filter((m) => m.engine === "transformers").every((m) => m.compatible));
  assert.equal(c.device.recommendedEngine, "transformers");
});

test("shader-f16 models are flagged on GPUs without it; others stay usable", () => {
  const noF16 = { ...capable, f16: false };
  const e = webllmEntries(prebuiltAppConfig.model_list);
  const f16 = e.find((m) => m.needsF16), f32 = e.find((m) => !m.needsF16);
  assert.match(verdict(f16, noF16).why, /shader-f16/);
  assert.ok(verdict(f32, noF16).compatible);
});

test("short-context variants are marked unfit for generative UI", () => {
  const c = buildCatalog(prebuiltAppConfig.model_list, capable);
  const short = c.models.find((m) => m.ctx < MIN_UI_CONTEXT);
  assert.ok(short && short.uiCapable === false, "a 1k-context model exists and is flagged");
  assert.equal(c.models.find((m) => m.id === "SmolLM2-360M-Instruct-q4f16_1-MLC").uiCapable, true);
  assert.equal(c.device.recommendedEngine, "webllm");
});

test("a WebLLM pick that can't start falls back to the matching CPU model", () => {
  assert.equal(cpuEquivalent("SmolLM2-135M-Instruct-q4f16_1-MLC"), "HuggingFaceTB/SmolLM2-135M-Instruct");
  assert.equal(cpuEquivalent("Qwen2.5-0.5B-Instruct-q4f16_1-MLC"), "onnx-community/Qwen2.5-0.5B-Instruct");
  assert.equal(cpuEquivalent("Llama-3.2-3B-Instruct-q4f16_1-MLC"), "HuggingFaceTB/SmolLM2-360M-Instruct");
  assert.ok(CPU_MODELS.every((m) => m.sizeMB > 0));
});

// ---- tiers (M1) ----
import { tiers, vramBudgetMB } from "../src/ui/catalog_models.js";

const list = prebuiltAppConfig.model_list;
const profile = (d) => buildCatalog(list, d);
const bigGpu = { webgpu: true, f16: true, maxStorageBuffersPerShaderStage: 16, maxBufferSize: 4294967292, deviceMemoryGB: 8 };
const smallGpu = { webgpu: true, f16: true, maxStorageBuffersPerShaderStage: 16, maxBufferSize: 2 ** 30, deviceMemoryGB: 4 };
const midGpu = { webgpu: true, f16: true, maxStorageBuffersPerShaderStage: 16, maxBufferSize: 2 ** 32, deviceMemoryGB: 4 };

test("tiers on a big GPU: all three, instruction-tuned q4f16, within budget", () => {
  const t = profile(bigGpu).tiers;
  assert.equal(t.instant.id, "SmolLM2-360M-Instruct-q4f16_1-MLC");
  assert.equal(t.balanced.id, "Qwen2.5-1.5B-Instruct-q4f16_1-MLC");
  assert.equal(t.smart.id, "Llama-3.2-3B-Instruct-q4f16_1-MLC");
  for (const k of ["instant", "balanced", "smart"]) assert.ok(t[k].sizeMB > 0 && t[k].why && t[k].engine === "webllm");
  assert.ok(t.instant.sizeMB < t.balanced.sizeMB && t.balanced.sizeMB < t.smart.sizeMB);
});

test("tiers on a small GPU: Smart is withheld with a reason that names the memory", () => {
  const c = profile(midGpu);
  assert.equal(vramBudgetMB(midGpu), 2000);
  assert.ok(c.tiers.balanced.id);
  assert.equal(c.tiers.smart.id, null);
  assert.match(c.tiers.smart.reason, /needs about \d+ MB.*about 2000 MB/);
});

test("tiers on a tiny GPU buffer: only Instant, others say why", () => {
  const t = profile(smallGpu).tiers;
  assert.equal(t.instant.id, "SmolLM2-360M-Instruct-q4f16_1-MLC");
  assert.equal(t.balanced.id, null);
  assert.match(t.balanced.reason, /about 859 MB/);
  assert.equal(t.smart.id, null);
});

test("tiers with no GPU: Instant is the CPU model, bigger tiers need WebGPU", () => {
  const t = profile({ webgpu: false }).tiers;
  assert.equal(t.instant.id, "HuggingFaceTB/SmolLM2-360M-Instruct");
  assert.equal(t.instant.engine, "transformers");
  assert.match(t.balanced.reason, /no WebGPU/);
  assert.match(t.smart.reason, /no WebGPU/);
});

test("tiers without shader-f16 only pick models that pass verdict() without f16", () => {
  const t = profile({ ...bigGpu, f16: false }).tiers;
  assert.equal(t.instant.id, "HuggingFaceTB/SmolLM2-360M-Instruct", "the 360M WebLLM build needs f16, so Instant falls back to CPU");
  const c = profile({ ...bigGpu, f16: false });
  for (const k of ["balanced", "smart"]) assert.ok(c.models.find((m) => m.id === t[k].id).compatible, "chosen model passes verdict() without f16");
});

test("a GPU that fails verdict() gets no tiers even when memory is plentiful", () => {
  const t = profile({ ...bigGpu, maxStorageBuffersPerShaderStage: 9 }).tiers;
  assert.equal(t.instant.engine, "transformers");
  assert.match(t.balanced.reason, /=9, needs 10/);
});

test("tiers is pure and never picks Coder/Math/short-context models", () => {
  const c = profile(bigGpu);
  assert.deepEqual(tiers(c, bigGpu), c.tiers);
  for (const k of ["balanced", "smart"]) assert.ok(!/Coder|Math|Base|Reasoning/.test(c.tiers[k].id));
});
