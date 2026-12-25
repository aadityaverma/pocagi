// Kept separate from the worker so it is unit-testable under `node --test`
// without a browser, a worker, or a 260 MB model download.

/**
 * ONNX Runtime's CPU-only build, next to the page at `base`. Left alone, transformers.js loads the .jsep build, which
 * also carries WebGPU: twice the size, about 3 times slower in Safari 17.1, and there every reply stopped after about
 * 100 tokens with "RangeError: Maximum call stack size exceeded", as did each one after it.
 */
export function cpuRuntimePaths(base) {
  const at = (ext) => new URL(`ort-wasm-simd-threaded.${ext}`, base).href;
  return { mjs: at("mjs"), wasm: at("wasm") };
}

export function buildPipelineOptions(cfg) {
  return {
    dtype: cfg.dtype ?? "q4f16",
    device: "wasm",
  };
}

export function buildGenerateOptions(cfg) {
  // Greedy, and deliberately free of repetition_penalty /
  // no_repeat_ngram_size: a widget spec repeats attribute names by nature, and
  // penalising that measurably destroyed structured output.
  return {
    max_new_tokens: cfg.maxNewTokens ?? 110,
    do_sample: cfg.doSample ?? false,
  };
}
