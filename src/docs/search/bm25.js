// BM25 over search units (lane H). Small and exact: the corpus is a few thousand units at most, so the
// index is rebuilt lazily after any change instead of being persisted.

const STOP = new Set("a an and are as at be but by for from has have he her his i if in into is it its me my no not of on or our she so that the their them then there these they this to was we were what when where which who why will with you your do does did how".split(" "));

/** Light, symmetric suffix stemmer: enough to match "invoices" with "invoice" and "payments" with "payment". */
export function stem(w) {
  if (w.length <= 3 || /^\d/.test(w)) return w;
  if (w.endsWith("ies") && w.length > 4) return w.slice(0, -3) + "y";
  if (w.endsWith("sses")) return w.slice(0, -2);
  if (w.endsWith("ing") && w.length > 5) return w.slice(0, -3);
  if (w.endsWith("ed") && w.length > 4) return w.slice(0, -2);
  if (w.endsWith("es") && w.length > 4 && /(x|z|ch|sh|s)es$/.test(w)) return w.slice(0, -2);
  if (w.endsWith("s") && !w.endsWith("ss") && w.length > 3) return w.slice(0, -1);
  return w;
}

export function tokenize(text, { stop = true } = {}) {
  const norm = String(text).toLowerCase().replace(/(\d),(?=\d{3}\b)/g, "$1");
  const out = [];
  for (const m of norm.matchAll(/[\p{L}\p{N}]+(?:\.\d+)?/gu)) {
    const t = m[0];
    if (stop && STOP.has(t)) continue;
    out.push(stem(t));
  }
  return out;
}

export class Bm25Index {
  constructor({ k1 = 1.2, b = 0.75 } = {}) {
    this.k1 = k1;
    this.b = b;
    this.units = []; // all units, in insertion order
    this._dirty = true;
  }

  /** Replace everything indexed for `file`. */
  setFile(file, units) {
    this.units = this.units.filter((u) => u.file !== file).concat(units);
    this._dirty = true;
  }

  removeFile(file) {
    this.setFile(file, []);
  }

  _build() {
    this.tf = []; // per unit: Map term -> count
    this.len = [];
    this.df = new Map();
    this.post = new Map(); // term -> [unit index]
    let total = 0;
    this.units.forEach((u, i) => {
      const toks = tokenize(u.search);
      const m = new Map();
      for (const t of toks) m.set(t, (m.get(t) || 0) + 1);
      this.tf.push(m);
      this.len.push(toks.length);
      total += toks.length;
      for (const t of m.keys()) {
        this.df.set(t, (this.df.get(t) || 0) + 1);
        let p = this.post.get(t);
        if (!p) this.post.set(t, (p = []));
        p.push(i);
      }
    });
    this.avg = this.units.length ? total / this.units.length : 0;
    this._dirty = false;
  }

  /** @returns {{unit:object, score:number}[]} best first; units with no matching term are omitted. */
  search(query, { filter = null, k = 50 } = {}) {
    if (this._dirty) this._build();
    const terms = [...new Set(tokenize(query))];
    const N = this.units.length;
    const scores = new Map();
    for (const t of terms) {
      const p = this.post.get(t);
      if (!p) continue;
      const df = this.df.get(t);
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      for (const i of p) {
        if (filter && !filter(this.units[i])) continue;
        const tf = this.tf[i].get(t);
        const norm = 1 - this.b + this.b * (this.len[i] / (this.avg || 1));
        scores.set(i, (scores.get(i) || 0) + (idf * tf * (this.k1 + 1)) / (tf + this.k1 * norm));
      }
    }
    return [...scores].sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, k).map(([i, score]) => ({ unit: this.units[i], score }));
  }
}
