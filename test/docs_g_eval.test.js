// Lane G: offline accuracy on the eval set. No model: resolve, then run candidates[0].
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { parseWorkbook } from "../src/docs/ingest/xlsx.js";
import { resolve, run } from "../src/docs/query/index.js";
import { buildGraph } from "../src/docs/formula/index.js";
import { scoreAnswer } from "../src/ui/eval/docs_metrics.js";
import { demoWorkbook } from "./docs_g_helpers.js";

const dir = new URL("./fixtures/docs/", import.meta.url).pathname;
const qs = JSON.parse(fs.readFileSync(dir + "docs_questions.json", "utf8")).questions.filter((q) => ["data", "cell", "whatif"].includes(q.category));
const files = {};
for (const f of fs.readdirSync(dir + "pending-excel")) files[f] = await parseWorkbook(new Uint8Array(fs.readFileSync(dir + "pending-excel/" + f)), f);

const answerOf = (q, r) => {
  const rows = (r.rows ?? []).map((x) => x.join(" ")).join("\n");
  // numbers are judged on the code-written summary alone; names also on the rows
  return q.gold.kind === "number" ? r.summary ?? "" : `${r.summary ?? ""}\n${rows}`;
};
const correct = (q, fl, cand) => {
  const r = run(fl, cand.query);
  return !r.error && scoreAnswer(q, { answer: answerOf(q, r), citations: r.sources.map((s) => `${s.name} ${s.ref}`) }).correct;
};

const stats = {};
const rows = [];
for (const q of qs) {
  const fl = q.files.map((f) => files[f]);
  const res = resolve(fl, q.question);
  const ok = res.candidates[0] ? correct(q, fl, res.candidates[0]) : false;
  const inList = res.candidates.some((c) => correct(q, fl, c));
  const key = q.category + (q.gold_pending ? " (gold pending Excel)" : "");
  const s = (stats[key] ??= { n: 0, decidedCorrect: 0, decidedWrong: 0, undecided: 0, undecidedRightInCandidates: 0, top1Correct: 0 });
  s.n++;
  if (ok) s.top1Correct++;
  if (res.decided) ok ? s.decidedCorrect++ : s.decidedWrong++;
  else { s.undecided++; if (inList) s.undecidedRightInCandidates++; }
  rows.push({ id: q.id, decided: res.decided, ok, inList });
}

test("offline accuracy on data, cell and what-if questions (no model)", () => {
  console.log("\n# eval set, resolve + run candidates[0], no model");
  for (const [k, s] of Object.entries(stats)) console.log(`# ${k}: n=${s.n} decided-correct=${s.decidedCorrect} decided-wrong=${s.decidedWrong} undecided=${s.undecided} (right query among candidates: ${s.undecidedRightInCandidates}) top1-correct=${s.top1Correct}`);
  const wrong = rows.filter((r) => r.decided && !r.ok).map((r) => r.id);
  assert.deepEqual(wrong, [], "decided but wrong must be empty");
  const all = Object.values(stats);
  const n = all.reduce((a, s) => a + s.n, 0);
  assert.ok(all.reduce((a, s) => a + s.decidedCorrect, 0) / n >= 0.6, "most questions are decided");
  assert.ok(all.reduce((a, s) => a + s.top1Correct, 0) / n >= 0.9, "candidates[0] is right for at least 90%");
  assert.deepEqual(rows.filter((r) => !r.decided && !r.inList).map((r) => r.id), [], "every undecided question has the right query among the candidates");
});

test("run() reuses a formula graph supplied by the caller", () => {
  const wb = demoWorkbook("ctxgraph");
  let asked = 0;
  const graph = buildGraph(wb.workbook);
  const r = run([wb], { kind: "cell", file: wb.id, ref: "Inputs!B4" }, { graph: (id) => { asked++; return id === wb.id ? graph : null; } });
  assert.ok(asked >= 1);
  assert.ok(Math.abs(r.rows[0][0] - 110) < 1e-9);
});
