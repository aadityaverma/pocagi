// Text helpers for the resolver: tokens, stems, synonyms, fuzzy match, numbers in questions.

export const STOP = new Set(
  ("a an the of in on at to for from by with and or is are was were be been being do does did done have has had having i me my we our us you your it its this that these those there their them they " +
    "what which who whom whose how when where why will would can could should shall may might must please tell show give get let know want need find calculate compute " +
    "would any all some each every per than then so as if about into over under up down out off just only also very much many more most less least s " +
    "need needs now right currently today going got new happen happens happened here tell sheet sheets spreadsheet workbook file table column row rows columns").split(/\s+/),
);

// Words the router/aggregate rules read; they do not name columns.
export const CONTROL = new Set(
  ("total sum average avg mean median count number top calculated computed formula worked derived depend depends explain top best worst biggest largest highest lowest smallest least most max min maximum minimum single first second third last " +
    "how many much what which who list rank ranking show").split(/\s+/),
);

/** Split into lowercase tokens; camelCase and letter/digit boundaries split, "%" kept. */
export function tokenize(text) {
  const s = String(text ?? "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Za-z])(\d)/g, "$1 $2")
    .replace(/(\d)([A-Za-z])/g, "$1 $2")
    .replace(/['’]s\b/gi, "")
    .toLowerCase();
  return (s.match(/\d+(?:\.\d+)?|%|[a-z]+/g) || []).filter(Boolean);
}

export function stem(w) {
  if (/^\d/.test(w) || w === "%") return w;
  if (w.length <= 3) return w;
  let s = w;
  if (s.endsWith("ies") && s.length > 4) s = s.slice(0, -3) + "y";
  else if (/(sses|shes|ches|xes)$/.test(s)) s = s.slice(0, -2);
  else if (s.endsWith("ing") && s.length > 5) { s = s.slice(0, -3); if (/(.)\1$/.test(s) && !/(ll|ss)$/.test(s)) s = s.slice(0, -1); }
  else if (s.endsWith("ed") && s.length > 4) { s = s.slice(0, -2); if (/(.)\1$/.test(s) && !/(ll|ss)$/.test(s)) s = s.slice(0, -1); }
  else if (s.endsWith("ly") && s.length > 5) s = s.slice(0, -2);
  else if (s.endsWith("s") && !/(ss|us|is)$/.test(s)) s = s.slice(0, -1);
  if (s.endsWith("e") && s.length > 4) s = s.slice(0, -1); // revenue~revenu, sale~sal, price~pric
  return s;
}

// Synonym groups. Every member maps to the first one. Applied to both sides of a match.
const GROUPS = [
  ["revenue", "sale", "sell", "sold", "income", "turnover", "earning", "earn", "takings", "brought", "bring"],
  ["qty", "quantity", "unit", "piece", "pcs", "volume", "ship", "shipped"],
  ["cost", "expense", "spend", "spent", "expenditure", "outlay", "spending", "cheap", "cheapest", "expensive", "costly", "priciest", "costliest", "pricey"],
  ["variance", "overspend", "exceed", "blew", "overrun", "overshoot", "blow", "difference", "gap", "deviation"],
  ["price", "rate"],
  ["total", "overall", "entire", "whole", "altogether", "life", "lifetime", "grand", "aggregate"],
  ["emi", "installment", "instalment", "payment"],
  ["loan", "borrow", "borrowing", "mortgage", "borrowed"],
  ["tenure", "term", "duration", "period"],
  ["buffer", "cushion", "contingency", "headroom"],
  ["lead", "deliver", "delivery", "delivering", "shipping"],
  ["year", "annual", "yearly", "fy", "annum", "yr"],
  ["month", "monthly", "mo"],
  ["department", "dept", "team", "division"],
  ["region", "area", "zone", "territory"],
  ["product", "item", "goods"],
  ["supplier", "vendor"],
  ["customer", "client", "buyer"],
  ["category", "type", "kind", "class", "segment"],
  ["date", "day"],
  ["employee", "staff", "headcount", "people"],
  ["including", "incl", "include"],
  ["percent", "percentage", "pct", "%"],
  ["amount", "value", "worth"],
  ["stock", "inventory"],
  ["order", "orders", "transaction", "invoice"],
  ["balance", "outstanding", "remaining"],
  ["end", "maturity", "finish", "close", "ending"],
  ["start", "begin", "commence", "opening"],
];
const CANON = new Map();
for (const g of GROUPS) for (const w of g) { const k = stem(w); if (!CANON.has(k)) CANON.set(k, stem(g[0])); }
// "income" appears in two groups: revenue wins (first). "salary/earnings" fall through.

/** Canonical form of a word: stemmed, synonyms folded. */
export const canon = (w) => { const s = stem(w); return CANON.get(s) ?? s; };

/** Content tokens of a text, canonicalised, stopwords dropped. */
export function terms(text, { keepStop = false } = {}) {
  const out = [];
  for (const w of tokenize(text)) {
    if (!keepStop && STOP.has(w)) continue;
    out.push(canon(w));
  }
  return out;
}

/** Raw lowercase content words (stemmed only, no synonyms), for exact value matching. */
export const stems = (text) => tokenize(text).filter((w) => !STOP.has(w)).map(stem);

function lev(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (cur[j] < rowMin) rowMin = cur[j];
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

/** Similarity of two canonical terms, 0..1: 1 exact, 0.7 fuzzy (typo or shared long prefix), else 0. */
export function termSim(a, b) {
  if (a === b) return 1;
  if (a.length < 4 || b.length < 4 || /\d/.test(a + b)) return 0;
  const max = Math.max(a.length, b.length) >= 9 ? 2 : 1;
  if (lev(a, b, max) <= max) return 0.7;
  const p = Math.min(a.length, b.length);
  if (p >= 5 && a.slice(0, p) === b.slice(0, p)) return 0.65;
  return 0;
}

/** Best similarity of `t` against a list of terms. */
export function bestSim(t, list) {
  let best = 0;
  for (const x of list) { const s = termSim(t, x); if (s > best) best = s; if (best === 1) break; }
  return best;
}

/** Fraction of `target` terms present in `have` (weighted by similarity). */
export function coverage(target, have) {
  if (!target.length) return 0;
  let s = 0;
  for (const t of target) s += bestSim(t, have);
  return s / target.length;
}

// ---- numbers in questions
const WORD_NUM = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, fifteen: 15, twenty: 20 };
const ORD = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5 };
const MULT = { k: 1e3, thousand: 1e3, lakh: 1e5, lakhs: 1e5, lac: 1e5, lacs: 1e5, crore: 1e7, crores: 1e7, cr: 1e7, m: 1e6, mn: 1e6, million: 1e6, bn: 1e9, billion: 1e9 };
export const wordNumber = (w) => WORD_NUM[w] ?? null;
export const ordinal = (w) => ORD[w] ?? null;

/**
 * Numbers mentioned in a question, with the word that follows them as a unit hint.
 * @returns {{value:number, percent:boolean, unit:string|null, start:number, end:number, raw:string}[]}
 */
export function numbersIn(text) {
  const out = [];
  const re = /(?<![\w.])(\d[\d,]*(?:\.\d+)?|\.\d+)\s?(%|percent\b|per cent\b|lakhs?\b|lacs?\b|crores?\b|cr\b|thousand\b|million\b|mn\b|bn\b|billion\b|k\b|years?\b|yrs?\b|months?\b|days?\b|weeks?\b)?/gi;
  for (const m of String(text).matchAll(re)) {
    let v = Number(m[1].replace(/,/g, ""));
    if (!Number.isFinite(v)) continue;
    const suf = (m[2] || "").toLowerCase();
    const percent = suf === "%" || suf === "percent" || suf === "per cent";
    let unit = null;
    if (!percent && suf) {
      if (MULT[suf]) v *= MULT[suf];
      else unit = stem(suf);
    }
    out.push({ value: v, percent, unit, start: m.index, end: m.index + m[0].length, raw: m[0].trim() });
  }
  return out;
}

/** "1,23,456", "₹1,200.50", "12%", "(300)" -> number; null if it is not just a number. */
export function parseLooseNumber(s) {
  if (typeof s === "number") return s;
  const t = String(s ?? "").trim();
  if (!t) return null;
  const m = /^\(?\s*([-+]?)\s*(?:[₹$€£]|rs\.?\s?|inr\s?|usd\s?)?\s*([-+]?\d[\d,]*(?:\.\d+)?|\.\d+)\s*(%)?\s*\)?$/i.exec(t);
  if (!m) return null;
  let v = Number((m[1] + m[2]).replace(/,/g, ""));
  if (!Number.isFinite(v)) return null;
  if (/^\(/.test(t)) v = -Math.abs(v);
  if (m[3]) v /= 100;
  return v;
}
