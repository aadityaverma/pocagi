// Embeddings (lane H): bge-small-en-v1.5 (q8) through transformers.js on WASM, never WebGPU (the chat
// model owns the GPU). The embedder interface is injectable so Node tests use a deterministic fake:
//
//   {model: string, dim: number, loaded: boolean, load(): Promise<void>,
//    embed(texts: string[], {query?: boolean}): Promise<Float32Array[]>}   (vectors L2-normalised)

export const DEFAULT_EMBED = Object.freeze({
  model: "Xenova/bge-small-en-v1.5",
  dtype: "q8",
  dim: 384,
  /** Where the model comes from. Self-hosting later: set host and pathTemplate (see configure in the worker). */
  host: "https://huggingface.co/",
  pathTemplate: "{model}/resolve/{revision}/",
  batch: 16,
  queryPrefix: "Represent this sentence for searching relevant passages: ",
});

export function defaultThreads(hw) {
  const n = hw ?? globalThis.navigator?.hardwareConcurrency ?? 2;
  return Math.max(1, Math.min(4, Math.floor(n / 2)));
}

/** float vector (unit length) -> int8 with one scale per vector. */
export function quantize(vec) {
  let max = 0;
  for (let i = 0; i < vec.length; i++) { const a = Math.abs(vec[i]); if (a > max) max = a; }
  const scale = max > 0 ? max / 127 : 1;
  const q = new Int8Array(vec.length);
  for (let i = 0; i < vec.length; i++) q[i] = Math.round(vec[i] / scale);
  return { q, scale };
}

/** Pack many vectors into the record the store keeps. */
export function packVectors(vectors, { model, keys, sig }) {
  const dim = vectors.length ? vectors[0].length : 0;
  const data = new Int8Array(vectors.length * dim);
  const scales = new Float32Array(vectors.length);
  vectors.forEach((v, i) => {
    const { q, scale } = quantize(v);
    data.set(q, i * dim);
    scales[i] = scale;
  });
  return { model, dim, count: vectors.length, keys, sig, data, scales };
}

/** Dot product of a float query with stored vector `i` (cosine, since both are unit length). */
export function dotQ(rec, i, qv) {
  const { dim, data, scales } = rec;
  let s = 0;
  const o = i * dim;
  for (let j = 0; j < dim; j++) s += qv[j] * data[o + j];
  return s * scales[i];
}

/**
 * The real embedder. `cfg`: {model, dtype, host, pathTemplate, threads, wasmPaths, onProgress, batch}.
 * transformers.js is imported on first use, so the base worker stays small.
 */
export function createTransformersEmbedder(cfg = {}) {
  const c = { ...DEFAULT_EMBED, ...cfg };
  let extractor = null;
  let loading = null;
  const self = {
    model: c.model,
    dim: c.dim,
    loaded: false,
    load() {
      loading ||= (async () => {
        const tf = await import("@huggingface/transformers");
        const { env, pipeline } = tf;
        env.allowLocalModels = false;
        env.useBrowserCache = true;
        if (c.host) env.remoteHost = c.host;
        if (c.pathTemplate) env.remotePathTemplate = c.pathTemplate;
        const wasm = env.backends.onnx.wasm;
        if (c.wasmPaths) wasm.wasmPaths = c.wasmPaths;
        wasm.numThreads = c.threads ?? defaultThreads();
        extractor = await pipeline("feature-extraction", c.model, {
          dtype: c.dtype,
          device: "wasm",
          progress_callback: (r) => c.onProgress?.(r),
        });
        self.loaded = true;
      })().catch((e) => {
        loading = null;
        throw e;
      });
      return loading;
    },
    async embed(texts, { query = false } = {}) {
      await self.load();
      const out = [];
      const input = query ? texts.map((t) => c.queryPrefix + t) : texts;
      for (let i = 0; i < input.length; i += c.batch) {
        const t = await extractor(input.slice(i, i + c.batch), { pooling: "mean", normalize: true });
        const dim = t.dims[t.dims.length - 1];
        for (let r = 0; r < t.dims[0]; r++) out.push(Float32Array.from(t.data.subarray(r * dim, (r + 1) * dim)));
      }
      return out;
    },
  };
  return self;
}
