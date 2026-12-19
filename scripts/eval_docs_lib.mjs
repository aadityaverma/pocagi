// Shared pieces of the documents eval (Node): load the fixtures into the real docs worker core, build the `io`
// that docs_flow.js drives, and score records. The browser runner (src/ui/eval/docs_browser.js) reuses
// docs_flow.js and docs_metrics.js but takes its `io` from the pocagiDocs bridge and the WebLLM bridge.
import "fake-indexeddb/auto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
Promise.withResolvers ??= function () { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
import { createDocsWorker } from "../src/docs/worker.js";
import { openStore } from "../src/docs/store/index.js";
import { scoreAnswer, citationMatch } from "../src/ui/eval/docs_metrics.js";

export const FX = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "test", "fixtures", "docs") + "/";
export const FILES = [
  ["sales_ledger.xlsx", "pending-excel/"], ["budget_vs_actuals.xlsx", "pending-excel/"], ["loan_model.xlsx", "pending-excel/"], ["inventory.xlsx", "pending-excel/"],
  ["service_terms.docx", ""], ["service_terms.pdf", ""], ["meeting_notes.docx", ""], ["ops_report_q3.pdf", ""], ["ops_report_p2.png", ""], ["scanned_invoice.pdf", ""],
];

export const loadQuestions = (name = "docs_questions.json") => JSON.parse(fs.readFileSync(FX + name, "utf8")).questions;

let dbn = 0;
/** All fixtures in one real docs worker core. `embedder: null` -> BM25 only. `ocr`: run tesseract in Node. */
export async function loadCorpus({ embedder = null, ocr = true, only = null, log = () => {} } = {}) {
  const deps = {
    openStore: () => openStore({ dbName: `eval${++dbn}-${Math.random().toString(36).slice(2)}` }),
    embedder,
  };
  if (ocr) {
    const { ocrPdfPages, ocrImage } = await import("../src/docs/ingest/ocr.js");
    deps.ocr = {
      async pdf(bytes, pages, { onProgress } = {}) { const issues = []; const blocks = await ocrPdfPages(bytes, pages, { onProgress, issues }); return { blocks, issues }; },
      async image(bytes, name, { onProgress } = {}) { return ocrImage(bytes, name, { onProgress }); },
      cancel() {},
    };
  }
  const core = createDocsWorker(deps);
  const ids = {};
  for (const [name, dir] of FILES) {
    if (only && !only.includes(name)) continue;
    ids[name] = await core.add(name, new Uint8Array(fs.readFileSync(FX + dir + name)));
  }
  await core.idle();
  const list = await core.list();
  for (const f of list) if (f.stage !== "ready") log(`warning: ${f.name} is ${f.stage} ${f.detail ?? ""}`);
  return { core, ids, byId: Object.fromEntries(Object.entries(ids).map(([n, i]) => [i, n])) };
}

/** The `io` docs_flow.js drives, over a core. `model`: async (kind, input) => string, or null (no model loaded). */
export function makeIo(core, ids, model = null) {
  const fileIds = (names) => names.map((n) => ids[n]);
  return {
    resolve: ({ q, files }) => core.resolve({ q, files }),
    cards: ({ files }) => core.cards({ files }),
    run: (query) => core.run(query),
    search: ({ q, files, k }) => core.search({ q, files, k }),
    model: model ?? (async () => { throw new Error("no model loaded"); }),
    fileIds,
  };
}

/** A Source from the bridge -> the citation object docs_metrics understands. */
export function toCitation(s) {
  const out = { file: s.name, page: s.page ?? undefined, section: s.section ?? undefined };
  if (s.ref) {
    const m = /^(?:'([^']+)'|([^!]+))!(.+)$/.exec(s.ref);
    if (m) { out.sheet = m[1] ?? m[2]; out.range = m[3]; } else out.range = s.ref;
  }
  return out;
}

const squash = (s) => String(s ?? "").toLowerCase().replace(/(\d),(?=\d{3}\b)/g, "$1").replace(/[^\p{L}\p{N}.%]+/gu, " ").trim();

/** Does a cited passage hold the gold quote? (document questions with a quote). Passages are the chunks the answer prompt saw. */
export function quoteCited(q, rec) {
  const quote = q.source?.quote;
  if (!quote) return null;
  const want = squash(quote);
  const cited = new Set((rec.citations ?? []).map((c) => c.block).filter(Boolean));
  return (rec.passagesUsed ?? []).some((p) => cited.has(p.block) && squash(p.text).includes(want));
}

/** Text a user would read for the question: numbers from the summary/narrative (plus tiny tables), names also from rows. */
export function visibleAnswer(q, rec) {
  const t = rec.table;
  const rows = (t?.rows ?? []).map((r) => r.join(" ")).join("\n");
  const small = (t?.rows ?? []).length <= 3;
  const whatif = rec.whatif ? JSON.stringify(rec.whatif.after ?? {}) : "";
  if (q.gold.kind === "number") return [rec.plain, small ? rows : "", whatif].join("\n");
  return [rec.plain, rows, rec.notes ?? ""].join("\n");
}

/** Score one record: metrics.js numeric/fact/refusal match, plus the citation checks. */
export function scoreRecord(q, rec) {
  const answer = rec.outcome === "failed" ? "" : visibleAnswer(q, rec);
  const cites = (rec.citations ?? []).map(toCitation);
  const s = scoreAnswer(q, { answer, citations: cites });
  // A refusal is also correct when the turn ends "not in documents" or asks for clarification with nothing cited.
  if (q.gold.kind === "refusal" && !s.correct && (rec.outcome === "not_in_documents")) { s.correct = true; s.refused = true; }
  s.citedQuote = q.gold.kind === "refusal" ? null : quoteCited(q, rec);
  s.citedAny = q.gold.kind === "refusal" ? null : (s.cited === true || s.citedQuote === true) ? true : s.cited === null && s.citedQuote === null ? null : false;
  // Lenient: a correct answer that cites a cell of the right file on another sheet (e.g. the workbook's own Summary cell
  // that holds the figure) points at a real, checkable source even though it is not the gold range.
  const fileOk = (rec.citations ?? []).some((c) => c.name && q.source?.file && c.name.toLowerCase() === q.source.file.toLowerCase() && c.ref);
  s.citedLenient = s.citedAny === null ? null : s.citedAny === true || (s.correct && fileOk);
  s.outcome = rec.outcome;
  s.answerShown = String(answer).slice(0, 300);
  return s;
}

export { citationMatch };

// ---- summaries
const pct = (n, d) => (d ? `${n}/${d}` : "-");
const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.floor((s.length - 1) / 2)]; };
const p95 = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1)]; };

/** Rows: scored records with {id, category, correct, cited, citedQuote, citedAny, refused, pending, ms}. Pending-Excel rows are left out. */
export function summarizeRows(rows, { includePending = false } = {}) {
  const use = includePending ? rows : rows.filter((r) => !r.pending);
  const by = (f) => use.filter(f);
  const cats = {};
  for (const cat of ["data", "cell", "whatif", "document", "all"]) {
    const rs = cat === "all" ? use : by((r) => r.category === cat);
    const answerable = rs.filter((r) => r.refused === undefined);
    const cit = answerable.filter((r) => r.citedAny !== null);
    const lenient = cit.filter((r) => r.citedLenient).length;
    cats[cat] = {
      n: rs.length, correct: rs.filter((r) => r.correct).length,
      answerable: answerable.length, answerableCorrect: answerable.filter((r) => r.correct).length,
      cited: cit.filter((r) => r.citedAny).length, citable: cit.length, citedLenient: lenient,
    };
  }
  const refusals = use.filter((r) => r.refused !== undefined);
  const ms = use.map((r) => r.ms).filter((x) => x != null);
  return {
    n: use.length, cats,
    refusal: { n: refusals.length, correct: refusals.filter((r) => r.correct).length },
    numeric: (() => { const nn = use.filter((r) => r.matched !== undefined || r.coverage === undefined && r.refused === undefined); return null; })(),
    latency: { median: median(ms), p95: p95(ms), mean: ms.length ? Math.round(ms.reduce((a, b) => a + b, 0) / ms.length) : null },
  };
}

export function formatSummary(sum, title = "") {
  const lines = [`${title}  (n=${sum.n}, pending-Excel excluded)`];
  for (const [cat, c] of Object.entries(sum.cats)) if (c.n) lines.push(`  ${cat.padEnd(9)} correct ${pct(c.correct, c.n).padEnd(6)} answerable ${pct(c.answerableCorrect, c.answerable).padEnd(6)} cited ${pct(c.cited, c.citable).padEnd(6)} cited-lenient ${pct(c.citedLenient, c.citable)}`);
  lines.push(`  refusal   ${pct(sum.refusal.correct, sum.refusal.n)}   latency median ${sum.latency.median} ms, p95 ${sum.latency.p95} ms`);
  return lines.join("\n");
}
