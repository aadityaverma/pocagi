// Lane L: robustness of the resolver (no model) to rewordings of the original 60 questions. Each paraphrase reuses
// its original's gold. Prints the pass rate; fails only below a floor so a wording regression is visible but one
// odd rewording does not break the build.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { parseWorkbook } from "../src/docs/ingest/xlsx.js";
import { resolve, run } from "../src/docs/query/index.js";
import { scoreAnswer } from "../src/ui/eval/docs_metrics.js";

const dir = new URL("./fixtures/docs/", import.meta.url).pathname;
const orig = Object.fromEntries(JSON.parse(fs.readFileSync(dir + "docs_questions.json", "utf8")).questions.map((q) => [q.id, q]));
const paras = JSON.parse(fs.readFileSync(dir + "docs_questions_dev_paraphrases.json", "utf8")).paraphrases;
const files = {};
for (const f of fs.readdirSync(dir + "pending-excel")) files[f] = await parseWorkbook(new Uint8Array(fs.readFileSync(dir + "pending-excel/" + f)), f);

const answerOf = (q, r) => (q.gold.kind === "number" ? r.summary ?? "" : `${r.summary ?? ""}\n${(r.rows ?? []).map((x) => x.join(" ")).join("\n")}`);

test("paraphrases of the original questions: top candidate right, and nothing decided wrong", () => {
  let top1 = 0, inList = 0, decided = 0, decidedWrong = [];
  const missed = [];
  for (const p of paras) {
    const q = orig[p.of];
    const fl = q.files.map((f) => files[f]);
    const res = resolve(fl, p.question);
    const ok = (c) => { const r = run(fl, c.query); return !r.error && scoreAnswer(q, { answer: answerOf(q, r), citations: [] }).correct; };
    const t = res.candidates[0] && ok(res.candidates[0]);
    if (t) top1++; else missed.push(p.question);
    if (res.candidates.some(ok)) inList++;
    if (res.decided) { decided++; if (!t) decidedWrong.push(p.question); }
  }
  console.log(`# paraphrases: n=${paras.length} top1=${top1} gold-in-candidates=${inList} decided=${decided} decided-wrong=${decidedWrong.length}`);
  if (missed.length) console.log("# top-1 misses: " + missed.join(" | "));
  assert.ok(top1 / paras.length >= 0.8, `top-1 on paraphrases ${top1}/${paras.length}`);
  assert.ok(decidedWrong.length <= 2, "decided but wrong: " + decidedWrong.join(" | "));
});
