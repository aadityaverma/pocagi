// Merge results across sources: drop duplicate URLs, rank, prefer newer when tied.

const TRACKING = /^(utm_|fbclid$|gclid$|mc_|ref$|ref_src$)/i;

export function normalizeUrl(u) {
  try {
    const x = new URL(u);
    x.hash = "";
    x.hostname = x.hostname.toLowerCase().replace(/^www\./, "");
    for (const k of [...x.searchParams.keys()]) if (TRACKING.test(k)) x.searchParams.delete(k);
    x.searchParams.sort();
    const path = x.pathname.replace(/\/+$/, "") || "/";
    return `${x.hostname}${x.port ? `:${x.port}` : ""}${path}${x.search}`;
  } catch {
    return String(u);
  }
}

/**
 * @param {Array<Array>} perSource result lists, each already in that source's own order
 * Reciprocal-rank fusion: a URL found by several sources outranks one found by a single source.
 * Ties go to the newer date, then to the earlier source in the list.
 */
export function mergeResults(perSource, { limit = 8 } = {}) {
  const byKey = new Map();
  perSource.forEach((list, si) => {
    list.forEach((r, rank) => {
      const key = normalizeUrl(r.url);
      const score = 1 / (60 + rank);
      const cur = byKey.get(key);
      if (!cur) {
        byKey.set(key, { ...r, score, also: [], order: si * 1000 + rank });
        return;
      }
      cur.score += score;
      if (!cur.snippet && r.snippet) cur.snippet = r.snippet;
      if (!cur.date && r.date) cur.date = r.date;
      if (cur.source !== r.source && !cur.also.includes(r.source)) cur.also.push(r.source);
    });
  });
  const t = (d) => (d ? Date.parse(d) || 0 : 0);
  return [...byKey.values()]
    .sort((a, b) => b.score - a.score || t(b.date) - t(a.date) || a.order - b.order)
    .slice(0, limit)
    .map(({ order, ...r }) => r);
}
