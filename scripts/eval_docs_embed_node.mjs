// Node embedder for the eval: same model, dtype, pooling and query prefix as src/docs/search/embed.js,
// but through onnxruntime-node and the file-system cache (embed.js forces the browser cache, which Node lacks).
import { DEFAULT_EMBED } from "../src/docs/search/embed.js";

export function createNodeEmbedder(cfg = {}) {
  const c = { ...DEFAULT_EMBED, ...cfg };
  let extractor = null, loading = null;
  const self = {
    model: c.model, dim: c.dim, loaded: false,
    load() {
      loading ||= (async () => {
        const { env, pipeline } = await import("@huggingface/transformers");
        env.useBrowserCache = false; env.useFSCache = true; env.allowLocalModels = false;
        extractor = await pipeline("feature-extraction", c.model, { dtype: c.dtype });
        self.loaded = true;
      })();
      return loading;
    },
    async embed(texts, { query = false } = {}) {
      await self.load();
      const input = query ? texts.map((t) => c.queryPrefix + t) : texts;
      const out = [];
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
