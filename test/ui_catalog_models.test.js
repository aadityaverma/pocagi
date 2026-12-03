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
