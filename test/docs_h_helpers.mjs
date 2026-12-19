// Shared fakes for lane H tests.
import { tokenize } from "../src/docs/search/bm25.js";

/** Deterministic embedder: every word hashes to a dimension; words in the same concept group share one. */
export function fakeEmbedder({ dim = 64, groups = [], failLoad = false, delay = 0, loadDelay = 0 } = {}) {
  const concept = new Map();
  groups.forEach((g, i) => g.forEach((w) => concept.set(tokenize(w)[0], `g${i}`)));
  const h = (s) => { let x = 2166136261; for (let i = 0; i < s.length; i++) x = Math.imul(x ^ s.charCodeAt(i), 16777619) >>> 0; return x % dim; };
  const e = {
    model: "fake/embedder",
    dim,
    batch: 4,
    loaded: false,
    calls: 0,
    async load() {
      if (failLoad) throw new Error("model download failed");
      if (loadDelay) await new Promise((r) => setTimeout(r, loadDelay));
      e.loaded = true;
    },
    async embed(texts, { query = false } = {}) {
      await e.load();
      e.calls++;
      if (delay) await new Promise((r) => setTimeout(r, delay));
      return texts.map((t) => {
        const v = new Float32Array(dim);
        for (const tok of tokenize(t)) v[h(concept.get(tok) || tok)] += 1;
        let n = Math.hypot(...v) || 1;
        return v.map((x) => x / n);
      });
    },
  };
  return e;
}

export const para = (id, text, prov = {}) => ({ id, kind: "paragraph", text, prov: { source: "text", ...prov } });
export const heading = (id, text, level = 1, prov = {}) => ({ id, kind: "heading", level, text, prov: { source: "text", ...prov } });

export function docFile(id, name, blocks, extra = {}) {
  return { version: 1, id, name, kind: "docx", size: 1, parsedAt: 1, doc: { blocks }, issues: [], ...extra };
}
