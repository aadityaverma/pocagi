import { test } from "node:test";
import assert from "node:assert/strict";
import { chooseEngine, isGpuCapabilityError, WEBLLM_REQUIRED_LIMITS } from "../src/ui/engines/select.js";

test("a GPU below WebLLM's storage-buffer limit gets the CPU engine (the reported failure)", () => {
  const c = chooseEngine({ hasWebGPU: true, limits: { maxStorageBuffersPerShaderStage: 9 } });
  assert.equal(c.engine, "transformers");
  assert.match(c.reason, /=9, WebLLM needs 10/);
});

test("a capable GPU keeps WebLLM", () => {
  assert.equal(chooseEngine({ hasWebGPU: true, limits: { maxStorageBuffersPerShaderStage: 10 } }).engine, "webllm");
  assert.equal(chooseEngine({ hasWebGPU: true, limits: { maxStorageBuffersPerShaderStage: 16 } }).engine, "webllm");
});

test("no WebGPU, or an explicit request, means the CPU engine", () => {
  assert.equal(chooseEngine({ hasWebGPU: false }).engine, "transformers");
  assert.equal(chooseEngine({ requested: "transformers", hasWebGPU: true, limits: { maxStorageBuffersPerShaderStage: 16 } }).engine, "transformers");
});

test("the exact runtime error from the field is recognised as a GPU-capability failure", () => {
  const field = "Error: Cannot initialize runtime because of requested maxStorageBuffersPerShaderStage exceeds limit. requested=10, limit=9. ";
  assert.ok(isGpuCapabilityError(new Error(field)));
  assert.ok(isGpuCapabilityError(field));
  assert.ok(!isGpuCapabilityError(new Error("NetworkError: failed to fetch params_shard_3.bin")), "network errors must not silently switch engines");
  assert.equal(WEBLLM_REQUIRED_LIMITS.maxStorageBuffersPerShaderStage, 10);
});
