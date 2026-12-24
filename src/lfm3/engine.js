// LFM3-Omni-2B text generation over the official ONNX export (LiquidAI/LFM3-Omni-2B-ONNX, decoder_q4f16),
// for onnxruntime-web on WebGPU. Pure core: the ONNX session, the tensor class and the tokenizer are
// injected, so it runs in unit tests with fakes. Spec: wf/specs/B4-lfm3-omni-webgpu.md, section 2.
//
// Decoder inputs: input_ids, attention_mask, position_ids (all i64), logits_to_keep [1], the unused
// modality inputs (image/video/audio features [0,2048] f32, audio_out_codes [0,12] i64), and caches:
// past_conv.N [1,2048,7] fp16 for the conv layers, past_key_values.N.key/.value [1,4,past,128] fp16 for
// the attention layers. Outputs: logits [1,k,vocab] f32, hidden_states, present_conv.N, present.N.key/value.

export const PREFILL_CHUNK = 1024; // the export's README: prefill in chunks of at most 1,024 tokens
export const HIDDEN = 2048;
export const CONV_LEN = 7;
export const KV_HEADS = 4;
export const HEAD_DIM = 128;

/** Reads cache layout from config.json's text config: which layers are conv and which are attention. */
export function cacheLayout(config) {
  const t = config.text_config ?? config;
  const types = t.layer_types;
  if (!Array.isArray(types)) throw new Error("config.json has no layer_types");
  const conv = [];
  const attn = [];
  types.forEach((ty, i) => (ty === "conv" ? conv : attn).push(i));
  return {
    conv,
    attn,
    hidden: t.hidden_size ?? HIDDEN,
    convLen: t.conv_L_cache ?? CONV_LEN,
    kvHeads: t.num_key_value_heads ?? KV_HEADS,
    headDim: t.head_dim ?? HEAD_DIM,
    vocab: t.vocab_size,
  };
}

/** Index of the largest logit in row `row` of a [1, k, vocab] logits tensor (greedy decoding). */
export function argmaxRow(data, vocab, row) {
  const off = row * vocab;
  let best = 0;
  let bestV = -Infinity;
  for (let i = 0; i < vocab; i++) {
    const v = data[off + i];
    if (v > bestV) { bestV = v; best = i; }
  }
  return best;
}

function i64(Tensor, values, dims) {
  return new Tensor("int64", BigInt64Array.from(values, (v) => BigInt(v)), dims);
}

function abortError() {
  const e = new Error("Generation aborted");
  e.name = "AbortError";
  return e;
}

/**
 * @param {object} o
 * @param {{run(feeds: object): Promise<object>}} o.session  an ort.InferenceSession over decoder_q4f16
 * @param {Function} o.Tensor  ort.Tensor
 * @param {object} o.layout  from cacheLayout(config)
 * @param {number[]} o.eosIds  stop tokens (generation_config.json eos_token_id)
 */
export function createEngine({ session, Tensor, layout, eosIds }) {
  const eos = new Set(eosIds);
  const { conv, attn, hidden, convLen, kvHeads, headDim, vocab } = layout;
  const emptyF32 = (cols) => new Tensor("float32", new Float32Array(0), [0, cols]);

  function freshCache() {
    const c = {};
    for (const n of conv) c[`past_conv.${n}`] = new Tensor("float16", new Uint16Array(hidden * convLen), [1, hidden, convLen]);
    for (const n of attn) {
      c[`past_key_values.${n}.key`] = new Tensor("float16", new Uint16Array(0), [1, kvHeads, 0, headDim]);
      c[`past_key_values.${n}.value`] = new Tensor("float16", new Uint16Array(0), [1, kvHeads, 0, headDim]);
    }
    return c;
  }

  function nextCache(out) {
    const c = {};
    for (const n of conv) c[`past_conv.${n}`] = out[`present_conv.${n}`];
    for (const n of attn) {
      c[`past_key_values.${n}.key`] = out[`present.${n}.key`];
      c[`past_key_values.${n}.value`] = out[`present.${n}.value`];
    }
    return c;
  }

  function dispose(tensors) {
    for (const t of Object.values(tensors)) t?.dispose?.();
  }

  /** One decoder call over `ids`, starting at position `past`; returns {logits, cache} (and the raw output). */
  async function step(ids, past, cache, codes = null) {
    const L = ids.length;
    const feeds = {
      input_ids: i64(Tensor, ids, [1, L]),
      attention_mask: i64(Tensor, new Array(past + L).fill(1), [1, past + L]),
      position_ids: i64(Tensor, Array.from({ length: L }, (_, i) => past + i), [1, L]),
      logits_to_keep: i64(Tensor, [1], [1]),
      image_features: emptyF32(hidden),
      video_features: emptyF32(hidden),
      audio_features: emptyF32(hidden),
      audio_out_codes: codes
        ? new Tensor("int64", BigInt64Array.from(codes, (c) => BigInt(c)), [1, 12])
        : new Tensor("int64", new BigInt64Array(0), [0, 12]),
      ...cache,
    };
    const out = await session.run(feeds);
    return { logits: out.logits, hidden: out.hidden_states, cache: nextCache(out) };
  }

  /**
   * For speech.js: a decoder call that feeds a speech frame's 12 codes at an <|audio_out|> and returns the
   * final-norm hidden state of the last position. Disposes the cache it was given.
   * With `gpuHidden` and a one-position step whose hidden state stays on the GPU, returns that tensor itself (the
   * caller disposes it) so the depth decoder can read it without a round trip through the CPU.
   */
  const decoder = {
    freshCache,
    dispose,
    async step(ids, past, cache, { codes, gpuHidden = false } = {}) {
      const r = await step(ids, past, cache, codes ?? null);
      dispose(cache);
      r.logits?.dispose?.();
      const h = r.hidden;
      if (gpuHidden && h.location === "gpu-buffer" && h.dims[1] === 1) return { hidden: h, cache: r.cache };
      const data = h.location && h.location !== "cpu" ? await h.getData() : h.data; // the worker keeps it on the GPU
      const rows = h.dims[1];
      const last = Float32Array.from(data.subarray((rows - 1) * hidden, rows * hidden));
      h.dispose?.();
      return { hidden: last, cache: r.cache };
    },
  };

  /**
   * Greedy generation from prompt token ids.
   * @param {number[]} promptIds
   * @param {{maxTokens?: number, signal?: AbortSignal, onToken?: (id: number) => void}} [opts]
   * @returns {Promise<{ids: number[], stop: "eos"|"length", prefillMs: number, decodeMs: number}>}
   */
  async function generate(promptIds, { maxTokens = 512, signal, onToken } = {}) {
    if (!promptIds.length) throw new Error("Empty prompt");
    let cache = freshCache();
    let past = 0;
    let logits = null;
    const t0 = performance.now();
    try {
      for (let i = 0; i < promptIds.length; i += PREFILL_CHUNK) {
        if (signal?.aborted) throw abortError();
        const chunk = promptIds.slice(i, i + PREFILL_CHUNK);
        logits?.dispose?.();
        const r = await step(chunk, past, cache);
        r.hidden?.dispose?.();
        dispose(cache);
        cache = r.cache;
        logits = r.logits;
        past += chunk.length;
      }
      const t1 = performance.now();
      const ids = [];
      let stop = "length";
      for (let n = 0; n < maxTokens; n++) {
        if (signal?.aborted) throw abortError();
        const data = logits.data ?? (await logits.getData());
        const rows = logits.dims[1];
        const id = argmaxRow(data, vocab ?? logits.dims[2], rows - 1);
        logits.dispose?.();
        logits = null;
        if (eos.has(id)) { stop = "eos"; break; }
        ids.push(id);
        onToken?.(id);
        if (n === maxTokens - 1) break;
        const r = await step([id], past, cache);
        r.hidden?.dispose?.();
        dispose(cache);
        cache = r.cache;
        logits = r.logits;
        past += 1;
      }
      return { ids, stop, prefillMs: t1 - t0, decodeMs: performance.now() - t1 };
    } finally {
      logits?.dispose?.();
      dispose(cache);
    }
  }

  return { generate, decoder };
}
