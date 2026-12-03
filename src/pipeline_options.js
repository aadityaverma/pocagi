// Kept separate from the worker so it is unit-testable under `node --test`
// without a browser, a worker, or a 260 MB model download.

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
