import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPipelineOptions, buildGenerateOptions, cpuRuntimePaths } from "../src/pipeline_options.js";

test("pipeline options carry dtype and always target wasm", () => {
  const o = buildPipelineOptions({ modelId: "m", dtype: "q4f16" });
  assert.equal(o.dtype, "q4f16");
  assert.equal(o.device, "wasm");
});

test("dtype falls back to q4f16 when absent", () => {
  assert.equal(buildPipelineOptions({}).dtype, "q4f16");
});

test("generate options are greedy and carry no repetition penalty", () => {
  const o = buildGenerateOptions({ maxNewTokens: 110, doSample: false });
  assert.equal(o.max_new_tokens, 110);
  assert.equal(o.do_sample, false);
  assert.equal(
    "repetition_penalty" in o,
    false,
    "penalties drop clean structured output from 3/10 to 1/10",
  );
  assert.equal("no_repeat_ngram_size" in o, false);
});

test("max_new_tokens falls back to 110", () => {
  assert.equal(buildGenerateOptions({}).max_new_tokens, 110);
});

test("the CPU engine loads the CPU-only ONNX Runtime build, beside the page", () => {
  assert.deepEqual(cpuRuntimePaths("https://x.test/app/webllm_worker.js?v=1"), {
    mjs: "https://x.test/app/ort-wasm-simd-threaded.mjs",
    wasm: "https://x.test/app/ort-wasm-simd-threaded.wasm",
  });
});
