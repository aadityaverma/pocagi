// Scoring helpers for the document-chat question set (test/fixtures/docs/docs_questions.json).
// Pure functions over plain data, so they are testable without a model.
//
// A question: { id, category, files, question, gold, source, gold_pending? }
//   gold: {kind:"number", value, unit, rel_tol, abs_tol} | {kind:"text", facts:[[alt,...],...]} | {kind:"refusal"}
// A record (what the app answered): { answer: string, citations: [string | {file,sheet,range,page,section}] }
import { parseA1 } from "../../docs/model/types.js";

const MULT = {
  k: 1e3, thousand: 1e3, lakh: 1e5, lakhs: 1e5, lac: 1e5, lacs: 1e5, l: 1e5,
  m: 1e6, mn: 1e6, million: 1e6, crore: 1e7, crores: 1e7, cr: 1e7, bn: 1e9, billion: 1e9,
};

const NUM_RE = /(?<![\w.])([-+]?)\s?(?:[₹$€£]|rs\.?|inr|usd)?\s?(\d[\d,]*(?:\.\d+)?|\.\d+)\s?(%|percent\b|per cent\b|lakhs?\b|lacs?\b|crores?\b|cr\b|thousand\b|million\b|mn\b|billion\b|bn\b|[kKmM]\b)?/gi;

/** Every number in a piece of text, normalised: "₹1,23,456" -> 123456, "1.2 lakh" -> 120000, "12%" -> {value:12, percent:true}. */
export function extractNumbers(text) {
  const out = [];
  for (const m of String(text ?? "").matchAll(NUM_RE)) {
    let v = Number(m[2].replace(/,/g, ""));
    if (!Number.isFinite(v)) continue;
    if (m[1] === "-") v = -v;
    const suf = (m[3] || "").toLowerCase();
    const percent = suf === "%" || suf === "percent" || suf === "per cent";
    if (!percent && suf && MULT[suf]) v *= MULT[suf];
    out.push({ value: v, percent, raw: m[0].trim() });
  }
  return out;
}

/** Parse a string that is just one number ("₹1,23,456", "12%", "1.2 lakh"); null if none. */
export function parseNumber(text) {
  const n = extractNumbers(text);
  return n.length ? n[0].value : null;
}

const tolOf = (gold) => Math.max(gold.abs_tol ?? 0, (gold.rel_tol ?? 0) * Math.abs(gold.value));
const close = (a, b, tol) => Math.abs(a - b) <= tol + 1e-9;

/** Does any number in the answer match the gold number within tolerance? A fraction (0.125) matches a percent gold (12.5). */
export function numericMatch(answer, gold) {
  const tol = tolOf(gold);
  for (const c of extractNumbers(answer)) {
    if (close(c.value, gold.value, tol)) return { ok: true, matched: c.raw };
    if (gold.unit === "percent" && !c.percent && close(c.value * 100, gold.value, tol)) return { ok: true, matched: c.raw };
  }
  return { ok: false, matched: null };
}

const norm = (s) =>
  String(s ?? "")
    .toLowerCase()
    .replace(/(\d),(?=\d{3}\b)/g, "$1")
    .replace(/[“”"'`]/g, "")
    .replace(/[^\p{L}\p{N}.%/:\-+ ]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

/** Fraction of key facts present in the answer. Each fact is a list of acceptable spellings. */
export function keyFactCoverage(answer, facts) {
  if (!facts.length) return 1;
  const a = " " + norm(answer) + " ";
  const hit = facts.filter((alts) => alts.some((x) => a.includes(norm(x)))).length;
  return hit / facts.length;
}

const REFUSAL_RE = new RegExp(
  [
    "not (?:\\w+ )?(?:in|found|mentioned|stated|specified|provided|available|covered|given|included|listed)",
    "no (?:\\w+ )?(?:information|mention|data|record|details?|reference)",
    "(?:can(?:no|')t|could(?:n't| not)|unable to|did(?:n't| not)) (?:\\w+ )?(?:find|locate|see)",
    "(?:does(?:n't| not)|do(?:n't| not)) (?:\\w+ )?(?:say|mention|contain|specify|include|state|cover)",
    "isn't (?:\\w+ )?(?:mentioned|stated|in)",
    "nothing (?:in|about)",
  ].join("|"),
  "i",
);
/** Does the answer say the documents don't contain the answer? */
export function isRefusal(answer) {
  return REFUSAL_RE.test(String(answer ?? ""));
}

// ---- citations
function rangeOverlap(a, b) {
  const box = (r) => {
    const [x, y = x] = String(r).split(":");
    const p = parseA1(x), q = parseA1(y);
    return p && q ? { c1: Math.min(p.col, q.col), c2: Math.max(p.col, q.col), r1: Math.min(p.row, q.row), r2: Math.max(p.row, q.row) } : null;
  };
  const A = box(a), B = box(b);
  return !!A && !!B && A.c1 <= B.c2 && B.c1 <= A.c2 && A.r1 <= B.r2 && B.r1 <= A.r2;
}
const CELL_RE = /(?:'([^']+)'|([A-Za-z_][\w.]*))!(\$?[A-Za-z]{1,3}\$?\d+(?::\$?[A-Za-z]{1,3}\$?\d+)?)/g;

/** Normalise a citation (string or object) to {file, sheet, range, page, section, text}. */
export function normalizeCitation(c) {
  if (c && typeof c === "object") return { file: c.file, sheet: c.sheet, range: c.range?.replace(/\$/g, ""), page: c.page, section: c.section, text: [c.section, c.label].filter(Boolean).join(" ") };
  const s = String(c ?? "");
  const out = { text: s };
  const f = /([\w\-]+\.(?:xlsx|xlsm|xls|csv|docx|pdf|png|jpe?g))/i.exec(s);
  if (f) out.file = f[1];
  CELL_RE.lastIndex = 0;
  const m = CELL_RE.exec(s);
  if (m) {
    out.sheet = m[1] || m[2];
    out.range = m[3].replace(/\$/g, "").toUpperCase();
  }
  const p = /\b(?:pp?\.?|pages?)\s*(\d+)/i.exec(s);
  if (p) out.page = Number(p[1]);
  return out;
}

/** Is `citation` a correct pointer to `source`? level: "none" | "file" | "sheet" | "range"|"page"|"section". */
export function citationMatch(citation, source) {
  if (!source) return { ok: null, level: "n/a" };
  const c = normalizeCitation(citation);
  const base = (x) => String(x ?? "").toLowerCase().replace(/^.*\//, "");
  if (c.file && base(c.file) !== base(source.file)) return { ok: false, level: "none" };
  if (source.sheet) {
    if (!c.sheet) return { ok: false, level: new RegExp(`\\b${source.sheet}\\b`, "i").test(c.text) ? "sheet" : c.file ? "file" : "none" };
    if (c.sheet.toLowerCase() !== source.sheet.toLowerCase()) return { ok: false, level: c.file ? "file" : "none" };
    if (!c.range) return { ok: false, level: "sheet" };
    return rangeOverlap(c.range, source.range) ? { ok: true, level: "range" } : { ok: false, level: "sheet" };
  }
  if (source.page != null && c.page === source.page) return { ok: true, level: "page" };
  if (source.section) {
    const t = norm(c.text + " " + (c.section ?? ""));
    const sec = norm(source.section);
    const num = /^[\d.]+/.exec(sec)?.[0];
    const hasNum = num && new RegExp(`(?:^|[^\\d.])${num.replace(/\./g, "\\.")}(?![\\d]|\\.\\d)`).test(t);
    if ((sec !== num && t.includes(sec)) || hasNum) return { ok: true, level: "section" };
  }
  if (source.page != null && source.section == null && source.quote == null && c.page == null) return { ok: false, level: c.file ? "file" : "none" };
  return { ok: false, level: c.file ? "file" : "none" };
}

/** True when at least one citation points at the question's source. null if the question has no source (unanswerable). */
export function citationCorrect(citations, source) {
  if (!source || (!source.sheet && source.page == null && !source.section)) return null;
  return (citations ?? []).some((c) => citationMatch(c, source).ok);
}

// ---- per question and per run
/** Score one record against one question. */
export function scoreAnswer(q, rec) {
  const answer = rec?.answer ?? "";
  const g = q.gold;
  let correct, detail = {};
  if (g.kind === "number") {
    const r = numericMatch(answer, g);
    correct = r.ok && !isRefusal(answer);
    detail = { matched: r.matched };
  } else if (g.kind === "text") {
    const cov = keyFactCoverage(answer, g.facts);
    correct = cov === 1;
    detail = { coverage: cov };
  } else if (g.kind === "refusal") {
    correct = isRefusal(answer);
    detail = { refused: correct };
  } else throw new Error("unknown gold kind " + g.kind);
  return { id: q.id, category: q.category, correct, cited: g.kind === "refusal" ? null : citationCorrect(rec?.citations, q.source), pending: !!q.gold_pending, ...detail };
}

/** Aggregate scores by category: accuracy, citation rate (answerable questions), refusal accuracy. `skipPending` drops questions still waiting on Excel gold. */
export function summarizeDocs(scores, { skipPending = false } = {}) {
  const rows = skipPending ? scores.filter((s) => !s.pending) : scores;
  const cats = {};
  const bump = (key, s) => {
    const c = (cats[key] ??= { n: 0, correct: 0, cited: 0, citable: 0 });
    c.n++;
    if (s.correct) c.correct++;
    if (s.cited !== null) {
      c.citable++;
      if (s.cited) c.cited++;
    }
  };
  for (const s of rows) {
    bump(s.category, s);
    bump("all", s);
  }
  for (const c of Object.values(cats)) {
    c.accuracy = c.n ? c.correct / c.n : 0;
    c.citationRate = c.citable ? c.cited / c.citable : null;
  }
  const refusals = rows.filter((s) => s.refused !== undefined);
  return { byCategory: cats, refusalAccuracy: refusals.length ? refusals.filter((s) => s.correct).length / refusals.length : null };
}
