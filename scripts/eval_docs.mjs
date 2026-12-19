#!/usr/bin/env node
// Documents eval, Node side. Usage:
//   node scripts/eval_docs.mjs nomodel [--tag baseline]      resolve -> run -> code-only answer, both question sets
//   node scripts/eval_docs.mjs search                        BM25 vs hybrid ablation + cosine floor (needs the bge-small download once)
// Results go to docs/eval-docs-data/<name>.json. Model runs are in the browser: scripts/eval_docs_browser.mjs.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as L from "./eval_docs_lib.mjs";
import { runDocsTurn } from "../src/ui/eval/docs_flow.js";
import { summarizeDocs } from "../src/ui/eval/docs_metrics.js";

const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "docs", "eval-docs-data");
fs.mkdirSync(OUT, { recursive: true });
const arg = (n, d) => { const i = process.argv.indexOf("--" + n); return i < 0 ? d : (process.argv[i + 1] ?? true); };
const mode = process.argv[2];

export async function runSet(core, ids, byId, questions, model = null, mixed = false) {
  const io = L.makeIo(core, ids, model);
  const out = [];
  for (const q of questions) {
    const files = mixed ? Object.values(ids) : q.files.map((n) => ids[n]); // mixed: every fixture enabled at once, like a real user
    const t0 = performance.now();
    const rec = await runDocsTurn(q.question, files, io);
    rec.totalMs = Math.round(performance.now() - t0);
    out.push({ q, rec });
  }
  return out;
}

if (mode === "nomodel") {
  const tag = arg("tag", "baseline");
  const mixed = process.argv.includes("--mixed");
  const { core, ids, byId } = await L.loadCorpus({ embedder: null, log: console.error });
  // block id -> text, for the quote-citation check (the search units hold every block's text)
  const res = {};
  for (const [set, file] of [["main", "docs_questions.json"], ["heldout", "docs_questions_heldout.json"]]) {
    const qs = L.loadQuestions(file);
    const rows = await runSet(core, ids, byId, qs, null, mixed);
    res[set] = rows.map(({ q, rec }) => ({ ...L.scoreRecord(q, rec), id: q.id, category: q.category, pending: !!q.gold_pending, ms: rec.totalMs, route: rec.route, decided: rec.decided, outcome: rec.outcome, plain: rec.plain, citations: rec.citations, table: rec.table, whatif: rec.whatif, query: rec.query, candidates: rec.candidates?.slice(0, 4).map((c) => ({ why: c.why, score: c.score })), modelCalls: rec.modelCalls?.length ?? 0, passages: rec.passages }));
  }
  fs.writeFileSync(path.join(OUT, `nomodel-${tag}.json`), JSON.stringify(res, null, 1));
  console.log("wrote", path.join(OUT, `nomodel-${tag}.json`));
  process.exit(0);
}

if (mode === "report") {
  const f = process.argv[3];
  let res = JSON.parse(fs.readFileSync(f, "utf8"));
  if (res.results) res = res.results;
  const detail = process.argv.includes("--detail");
  for (const set of ["main", "heldout"]) {
    if (!res[set]) continue;
    console.log(L.formatSummary(L.summarizeRows(res[set]), set));
    if (detail && set === "main") for (const r of res[set]) if (!r.pending && (!r.correct || r.citedAny === false)) console.log(`   FAIL ${r.id} [${r.route}/${r.decided ? "decided" : "model"}] correct=${r.correct} cited=${r.citedAny} :: ${String(r.answerShown).replace(/\n/g, " ").slice(0, 160)}`);
    if (set === "main") {
      const pend = res[set].filter((r) => r.pending);
      console.log(`  pending-Excel (diagnostic only, gold not verified by Excel): agree ${pend.filter((r) => r.correct).length}/${pend.length}; differ: ${pend.filter((r) => !r.correct).map((r) => r.id).join(" ") || "-"}`);
    }
  }
  process.exit(0);
}

// ---------------------------------------------------------------- search ablation + cosine floor
if (mode === "search") {
  const { createNodeEmbedder } = await import("./eval_docs_embed_node.mjs");
  const emb = createNodeEmbedder();
  const t0 = Date.now();
  const { core, ids } = await L.loadCorpus({ embedder: emb, log: console.error });
  console.error("corpus + embeddings:", Date.now() - t0, "ms");
  const squash = (s) => String(s ?? "").toLowerCase().replace(/(\d),(?=\d{3}\b)/g, "$1").replace(/[^\p{L}\p{N}.%]+/gu, " ").trim();
  const sets = {
    "main docs (60-set)": L.loadQuestions("docs_questions.json").filter((q) => q.category === "document" && q.source?.quote).map((q) => ({ id: q.id, q: q.question, files: q.files, quote: q.source.quote })),
    "held-out docs": L.loadQuestions("docs_questions_heldout.json").filter((q) => q.category === "document" && q.source?.quote).map((q) => ({ id: q.id, q: q.question, files: q.files, quote: q.source.quote })),
  };
  const para = JSON.parse(fs.readFileSync(L.FX + "docs_search_paraphrases.json", "utf8"));
  sets["paraphrases (low word overlap)"] = para.answerable;
  const rankOf = (list, quote) => { const i = list.findIndex((p) => squash(p.text).includes(squash(quote))); return i < 0 ? Infinity : i + 1; };
  const arms = {};
  const perQ = [];
  const cos = { answerable: [], negative: [] };
  for (const [setName, qs] of Object.entries(sets)) {
    for (const x of qs) {
      const r = await core.search({ q: x.q, files: x.files.map((n) => ids[n]), k: 1000 });
      if (!r.semantic) throw new Error("semantic search did not run for " + x.id);
      const all = r.passages;
      const hybrid = all;
      const bm25 = all.filter((p) => p.parts.bm25 !== undefined).sort((a, b) => b.parts.bm25 - a.parts.bm25);
      const sem = all.filter((p) => p.parts.semantic !== undefined).sort((a, b) => b.parts.semantic - a.parts.semantic);
      // informational: the same RRF with the semantic list weighted 2x (not what the app ships)
      const w2 = new Map();
      const addW = (list, w) => list.forEach((p, i) => w2.set(p, (w2.get(p) ?? 0) + w / (60 + i + 1)));
      addW(bm25, 1); addW(sem, 2);
      const hybridW = [...w2.entries()].sort((a, b) => b[1] - a[1]).map(([p]) => p);
      const ranks = { bm25: rankOf(bm25, x.quote), semantic: rankOf(sem, x.quote), hybrid: rankOf(hybrid, x.quote), "hybrid (semantic x2)": rankOf(hybridW, x.quote) };
      for (const [arm, rk] of Object.entries(ranks)) {
        const a = ((arms[setName] ??= {})[arm] ??= { n: 0, r1: 0, r3: 0, r5: 0, mrr: 0, miss: 0 });
        a.n++; if (rk <= 1) a.r1++; if (rk <= 3) a.r3++; if (rk <= 5) a.r5++; a.mrr += rk === Infinity ? 0 : 1 / rk; if (rk === Infinity) a.miss++;
      }
      perQ.push({ set: setName, id: x.id, q: x.q, ranks, topCos: sem[0]?.parts.semantic, goldCos: sem.find((p) => squash(p.text).includes(squash(x.quote)))?.parts.semantic });
      cos.answerable.push({ id: x.id, set: setName, top: sem[0]?.parts.semantic ?? 0 });
    }
  }
  const neg = [...para.negatives, ...L.loadQuestions("docs_questions.json").filter((q) => q.gold.kind === "refusal" && q.category === "document").map((q) => ({ id: q.id, q: q.question, files: q.files })), ...L.loadQuestions("docs_questions_heldout.json").filter((q) => q.gold.kind === "refusal" && q.category === "document").map((q) => ({ id: q.id, q: q.question, files: q.files }))];
  for (const x of neg) {
    const r = await core.search({ q: x.q, files: x.files.map((n) => ids[n]), k: 1000 });
    const sem = r.passages.filter((p) => p.parts.semantic !== undefined).sort((a, b) => b.parts.semantic - a.parts.semantic);
    cos.negative.push({ id: x.id, q: x.q, top: sem[0]?.parts.semantic ?? 0 });
  }
  // Table
  const f = (n, d) => (n / d).toFixed(2);
  console.log("\nset | arm | n | recall@1 | recall@3 | recall@5 | MRR | misses");
  for (const [setName, byArm] of Object.entries(arms)) for (const [arm, a] of Object.entries(byArm)) console.log(`${setName} | ${arm} | ${a.n} | ${f(a.r1, a.n)} | ${f(a.r3, a.n)} | ${f(a.r5, a.n)} | ${f(a.mrr, a.n)} | ${a.miss}`);
  // pooled
  const pooled = {};
  for (const byArm of Object.values(arms)) for (const [arm, a] of Object.entries(byArm)) { const p = (pooled[arm] ??= { n: 0, r1: 0, r3: 0, r5: 0, mrr: 0, miss: 0 }); for (const k of Object.keys(p)) p[k] += a[k]; }
  for (const [arm, a] of Object.entries(pooled)) console.log(`ALL | ${arm} | ${a.n} | ${f(a.r1, a.n)} | ${f(a.r3, a.n)} | ${f(a.r5, a.n)} | ${f(a.mrr, a.n)} | ${a.miss}`);
  // Cosine floor: refuse when the best cosine in scope is below the floor.
  const A = cos.answerable.map((x) => x.top).sort((a, b) => a - b), N = cos.negative.map((x) => x.top).sort((a, b) => a - b);
  const q = (arr, p) => arr[Math.min(arr.length - 1, Math.floor(p * arr.length))];
  console.log(`\ntop-1 cosine, answerable (n=${A.length}): min ${A[0].toFixed(3)} p10 ${q(A, .1).toFixed(3)} median ${q(A, .5).toFixed(3)} max ${A[A.length - 1].toFixed(3)}`);
  console.log(`top-1 cosine, unanswerable (n=${N.length}): min ${N[0].toFixed(3)} median ${q(N, .5).toFixed(3)} p90 ${q(N, .9).toFixed(3)} max ${N[N.length - 1].toFixed(3)}`);
  let best = null;
  console.log("floor | answerable kept | unanswerable refused | balanced acc");
  for (let t = 0.40; t <= 0.85; t += 0.01) {
    const keep = A.filter((x) => x >= t).length / A.length, refuse = N.filter((x) => x < t).length / N.length, bal = (keep + refuse) / 2;
    if (Math.round(t * 100) % 2 === 0) console.log(`${t.toFixed(2)} | ${keep.toFixed(2)} | ${refuse.toFixed(2)} | ${bal.toFixed(2)}`);
    if (!best || bal > best.bal + 1e-9) best = { t, keep, refuse, bal };
  }
  console.log("best balanced floor:", JSON.stringify(best));
  fs.writeFileSync(path.join(OUT, "search-ablation.json"), JSON.stringify({ arms, pooled, perQ, cos, best }, null, 1));
  process.exit(0);
}

// ---------------------------------------------------------------- markdown comparison
if (mode === "compare") {
  const files = process.argv.slice(3).filter((f) => !f.startsWith("--"));
  const cell = (c, k) => (c && c.n ? `${c[k]}/${c.n}` : "-");
  for (const set of ["main", "heldout"]) {
    console.log(`\n### ${set === "main" ? "Original 60 (40 scoreable)" : "Held-out (38)"}\n`);
    console.log("| run | numeric+text correct | data | cell | what-if | document | refusals | cited (strict) | cited (lenient) | latency median / p95 (ms) |");
    console.log("|---|---|---|---|---|---|---|---|---|---|");
    for (const f of files) {
      let res = JSON.parse(fs.readFileSync(f, "utf8"));
      const label = path.basename(f).replace(/\.json$/, "").replace(/^browser-/, "").replace(/-q4f16_1-MLC/, "");
      res = res.results ?? res;
      if (!res[set]) continue;
      const s = L.summarizeRows(res[set]);
      const a = s.cats.all;
      console.log(`| ${label} | ${a.correct}/${a.n} | ${cell(s.cats.data, "correct")} | ${cell(s.cats.cell, "correct")} | ${cell(s.cats.whatif, "correct")} | ${cell(s.cats.document, "correct")} | ${s.refusal.correct}/${s.refusal.n} | ${a.cited}/${a.citable} | ${a.citedLenient}/${a.citable} | ${s.latency.median} / ${s.latency.p95} |`);
    }
  }
  process.exit(0);
}

if (mode === "latency") {
  const files = process.argv.slice(3);
  const med = (a) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor((a.length - 1) / 2)] : null);
  console.log("| run | set | questions | median total | resolve | run | search | choice | narrate | answer | model-call share |");
  console.log("|---|---|---|---|---|---|---|---|---|---|---|");
  for (const f of files) {
    const res = JSON.parse(fs.readFileSync(f, "utf8"));
    const label = path.basename(f).replace(/\.json$/, "").replace(/^browser-/, "").replace(/-q4f16_1-MLC/, "");
    for (const set of ["main", "heldout"]) {
      const rows = (res.results ?? res)[set]; if (!rows) continue;
      const step = (name) => med(rows.flatMap((r) => (r.steps ?? []).filter((s) => s.step === name).map((s) => s.ms)));
      const mk = (kind) => med(rows.flatMap((r) => (r.modelCalls ?? []).filter((m) => m.kind === kind && !m.error).map((m) => m.ms)));
      const total = rows.reduce((a, r) => a + (r.ms ?? 0), 0), model = rows.reduce((a, r) => a + (r.modelCalls ?? []).reduce((b, m) => b + m.ms, 0), 0);
      console.log(`| ${label} | ${set} | ${rows.length} | ${med(rows.map((r) => r.ms))} | ${step("resolve")} | ${step("run")} | ${step("search")} | ${mk("choice") ?? "-"} | ${mk("narrate") ?? "-"} | ${mk("answer") ?? "-"} | ${total ? Math.round((100 * model) / total) + "%" : "-"} |`);
    }
  }
  process.exit(0);
}
