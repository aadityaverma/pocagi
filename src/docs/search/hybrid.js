// Hybrid search (lane H): BM25 plus embeddings, merged by reciprocal rank fusion.
// BM25 alone answers until a file's vectors are ready; `semantic` in the result says whether embeddings took part.
import { Bm25Index } from "./bm25.js";
import { dotQ } from "./embed.js";

export const RRF_K = 60;

export class SearchIndex {
  /** @param {{embedder?: object|null, queryTimeoutMs?: number}} [opts] */
  constructor({ embedder = null, queryTimeoutMs = 8000 } = {}) {
    this.embedder = embedder;
    this.queryTimeoutMs = queryTimeoutMs;
    this.bm25 = new Bm25Index();
    this.vectors = new Map(); // file id -> {rec, index: Map key -> row}
    this.units = new Map(); // file id -> units
  }

  setUnits(file, units) {
    this.units.set(file, units);
    this.bm25.setFile(file, units);
    this.vectors.delete(file);
  }

  /** Vectors apply only if they cover exactly the file's current units. */
  setVectors(file, rec) {
    const units = this.units.get(file);
    if (!units || !rec || rec.count !== units.length) return false;
    const index = new Map();
    rec.keys.forEach((k, i) => index.set(k, i));
    if (!units.every((u) => index.has(u.key))) return false;
    this.vectors.set(file, { rec, index });
    return true;
  }

  hasVectors(file) {
    return this.vectors.has(file);
  }

  removeFile(file) {
    this.units.delete(file);
    this.vectors.delete(file);
    this.bm25.removeFile(file);
  }

  /** Embed the query unless that would be slow: model still loading -> BM25 only (the load continues). */
  async _queryVector(q, files) {
    const emb = this.embedder;
    if (!emb || ![...files].some((f) => this.vectors.has(f))) return null;
    try {
      const p = emb.embed([q], { query: true }).then((v) => v[0]);
      if (emb.loaded) return await p;
      p.catch(() => {});
      return await Promise.race([p, new Promise((r) => setTimeout(() => r(null), this.queryTimeoutMs))]);
    } catch {
      return null;
    }
  }

  /**
   * @param {string} q
   * @param {{files?: string[], k?: number, cardsK?: number, pool?: number}} [opts] `files`: ids to search (default all)
   * @returns {Promise<{passages: object[], cards: object[], semantic: boolean}>}
   */
  async search(q, { files, k = 6, cardsK = 3, pool = 50 } = {}) {
    const allowed = new Set(files && files.length ? files : this.units.keys());
    const inScope = (u) => allowed.has(u.file);
    const lex = this.bm25.search(q, { filter: inScope, k: pool });
    const qv = await this._queryVector(q, allowed);
    let sem = [];
    if (qv) {
      const scored = [];
      for (const f of allowed) {
        const v = this.vectors.get(f);
        if (!v) continue;
        for (const u of this.units.get(f) || []) scored.push({ unit: u, score: dotQ(v.rec, v.index.get(u.key), qv) });
      }
      sem = scored.sort((a, b) => b.score - a.score).slice(0, pool);
    }
    const fused = new Map();
    const add = (list, part) => list.forEach((r, rank) => {
      let e = fused.get(r.unit);
      if (!e) fused.set(r.unit, (e = { unit: r.unit, score: 0, parts: {} }));
      e.score += 1 / (RRF_K + rank + 1);
      e.parts[part] = r.score;
    });
    add(lex, "bm25");
    add(sem, "semantic");
    const ranked = [...fused.values()].sort((a, b) => b.score - a.score);
    const passage = (e) => ({
      file: e.unit.file,
      name: e.unit.name,
      block: e.unit.block,
      text: e.unit.text,
      prov: e.unit.prov,
      score: e.score,
      parts: e.parts,
    });
    return {
      passages: ranked.slice(0, k).map(passage),
      cards: ranked.filter((e) => e.unit.kind === "card").slice(0, cardsK).map((e) => ({
        file: e.unit.file, name: e.unit.name, table: e.unit.block, text: e.unit.text,
      })),
      semantic: !!qv,
    };
  }
}
