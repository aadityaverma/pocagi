#!/usr/bin/env node
// Prompt-variant comparison on the ORIGINAL 60 questions only (never the held-out set).
//   node scripts/eval_docs_prompts.mjs capture                 -> docs/eval-docs-data/prompt-items.json (no model)
//   ~/egui-wt/heavy-locked.sh node scripts/eval_docs_prompts.mjs run --model <id> --variants choice:v0,A,B;narrate:v0,A,B;answer:v0,A,B,C
//   node scripts/eval_docs_prompts.mjs score [files...]        -> tables
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as L from "./eval_docs_lib.mjs";
import { runDocsTurn, parseChoice, numbersAreGrounded, limitSentences, fmtCell } from "../src/ui/eval/docs_flow.js";
import { scoreAnswer, isRefusal } from "../src/ui/eval/docs_metrics.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(root, "docs/eval-docs-data");
const ITEMS = path.join(OUT, "prompt-items.json");
const mode = process.argv[2];
const arg = (n, d) => { const i = process.argv.indexOf("--" + n); return i < 0 ? d : (process.argv[i + 1] ?? true); };

if (mode === "capture") {
  const { core, ids } = await L.loadCorpus({ embedder: null, log: console.error });
  const qs = L.loadQuestions("docs_questions.json");
  const items = [];
  for (const q of qs) {
    const files = q.files.map((n) => ids[n]);
    const base = L.makeIo(core, ids, async () => { throw new Error("capture"); });
    // reference flow, to see the route and the answer-prompt input
    const ref = await runDocsTurn(q.question, files, base);
    if (q.category === "document") {
      const a = ref.modelCalls.find((m) => m.kind === "answer");
      if (a) items.push({ key: `answer:${q.id}`, kind: "answer", qid: q.id, input: a.input });
      continue;
    }
    const res = await core.resolve({ q: q.question, files });
    const cands = res.candidates.slice(0, 4);
    // which candidate is right? run each alone
    let gold = -1;
    let narrateInput = null;
    for (let i = 0; i < cands.length; i++) {
      const io1 = { ...base, resolve: async () => ({ ...res, candidates: [cands[i]], decided: true }) };
      const r = await runDocsTurn(q.question, files, io1);
      const s = L.scoreRecord(q, r);
      if (s.correct) { gold = i; narrateInput = r.modelCalls.find((m) => m.kind === "narrate")?.input ?? null; break; }
    }
    if (gold >= 0 && narrateInput) items.push({ key: `narrate:${q.id}`, kind: "narrate", qid: q.id, input: narrateInput });
    if (cands.length >= 2 && gold >= 0) {
      const cards = await core.cards({ files: [...new Set(cands.map((c) => c.query.file))] });
      const { relevantCards } = await import("../src/ui/eval/docs_flow.js");
      const input = { q: q.question, candidates: cands.map((c) => ({ why: c.why })), cards: relevantCards({ candidates: cands }, cards) };
      items.push({ key: `choice:${q.id}`, kind: "choice", qid: q.id, goldIdx: gold, decided: res.decided, input });
      // the same question with the right option moved to position 1: does the model discriminate, or just follow the prior?
      const sw = cands.map((c) => ({ why: c.why }));
      [sw[gold], sw[gold === 0 ? 1 : 0]] = [sw[gold === 0 ? 1 : 0], sw[gold]];
      items.push({ key: `choice:${q.id}~swap`, kind: "choice", qid: q.id, goldIdx: gold === 0 ? 1 : 0, swapped: true, input: { ...input, candidates: sw } });
    }
  }
  fs.writeFileSync(ITEMS, JSON.stringify(items, null, 1));
  const n = (k) => items.filter((i) => i.kind === k).length;
  console.log(`captured choice=${n("choice")} narrate=${n("narrate")} answer=${n("answer")}`);
  process.exit(0);
}

if (mode === "run") {
  const model = arg("model");
  const spec = Object.fromEntries(String(arg("variants", "choice:v0,A,B;narrate:v0,A,B;answer:v0,A,B,C")).split(";").map((s) => { const [k, v] = s.split(":"); return [k, v.split(",")]; }));
  const items = JSON.parse(fs.readFileSync(ITEMS, "utf8"));
  const jobs = [];
  for (const it of items) for (const v of spec[it.kind] ?? []) jobs.push({ key: `${it.key}|${v}`, kind: it.kind, variant: v, input: it.input });
  const { chromium } = await import(path.join(os.homedir(), "pocagi-wt/.pw/node_modules/playwright/index.mjs"));
  const ctx = await chromium.launchPersistentContext(path.join(root, ".eval-profile"), { channel: "chrome", headless: true, args: ["--enable-unsafe-webgpu", "--use-angle=metal", "--enable-features=Vulkan"] });
  const page = ctx.pages()[0] || await ctx.newPage();
  page.on("pageerror", (e) => console.error("[pageerror]", String(e).slice(0, 200)));
  await page.goto(`http://127.0.0.1:${arg("port", "8811")}/docs_eval.html`);
  await page.waitForFunction(() => window.docsEvalReady, null, { timeout: 30000 });
  const load = await page.evaluate((m) => window.docsEval.loadModel(m), model);
  console.error("loaded", model, load.ms, "ms");
  const res = [];
  for (let i = 0; i < jobs.length; i += 40) {
    res.push(...await page.evaluate((j) => window.docsEval.promptEval(j), jobs.slice(i, i + 40)));
    console.error(`${Math.min(i + 40, jobs.length)}/${jobs.length}`);
  }
  await ctx.close();
  fs.writeFileSync(path.join(OUT, `prompts-${model.replace(/[^\w.-]+/g, "_")}-${arg("tag", "run")}.json`), JSON.stringify({ model, jobs: jobs.map(({ key, kind, variant }) => ({ key, kind, variant })), res }, null, 1));
  process.exit(0);
}

if (mode === "score") {
  const items = Object.fromEntries(JSON.parse(fs.readFileSync(ITEMS, "utf8")).map((i) => [i.key, i]));
  const qs = Object.fromEntries(L.loadQuestions("docs_questions.json").map((q) => [q.id, q]));
  const files = process.argv.slice(3).filter((f) => !f.startsWith("--"));
  const FENCE = /<<<|DOCUMENT|\bFacts:|\bRows:|>>>/;
  for (const f of files) {
    const data = JSON.parse(fs.readFileSync(f, "utf8"));
    const agg = {};
    for (const r of data.res) {
      const [ikey, variant] = r.key.split("|");
      const it = items[ikey], q = qs[it.qid];
      const kk = it.swapped ? "choice(swapped)" : it.kind;
      const a = ((agg[kk] ??= {})[variant] ??= { n: 0, ok: 0, extra: {}, ms: 0 });
      a.n++; a.ms += r.ms;
      const add = (k, v) => { a.extra[k] = (a.extra[k] ?? 0) + (v ? 1 : 0); };
      if (it.kind === "choice") {
        const c = parseChoice(r.text);
        const ok = c.t === "index" && c.i === it.goldIdx;
        a.ok += ok ? 1 : 0; add("picks0", c.t === "index" && c.i === 0); add("none", c.t === "none");
      } else if (it.kind === "narrate") {
        const text = limitSentences(r.text.trim(), 2);
        const res = { summary: it.input.summary, notes: [], rows: it.input.rows.map((x) => x.map((v) => (isNaN(Number(v)) || v === "" ? v : Number(v)))), totalRows: it.input.total, columns: it.input.columns };
        const grounded = !!text && numbersAreGrounded(text, it.input.q, res, it.input.rows);
        const clean = !FENCE.test(r.text);
        const shown = grounded && clean;
        const answers = shown && scoreAnswer(q, { answer: text, citations: [] }).correct;
        a.ok += answers ? 1 : 0; add("clean", clean); add("grounded", grounded); add("shown", shown); add("empty", !text);
      } else if (it.kind === "answer") {
        const t = r.text.trim();
        const norm = t.toLowerCase().replace(/\./g, "");
        const refused = norm.includes("not in documents") || isRefusal(t);
        const ok = q.gold.kind === "refusal" ? refused : !refused && scoreAnswer(q, { answer: t, citations: [] }).correct;
        a.ok += ok ? 1 : 0; add("refused", refused);
      }
    }
    console.log(`\n${data.model}`);
    for (const [kind, byV] of Object.entries(agg)) for (const [v, a] of Object.entries(byV)) console.log(`  ${kind.padEnd(7)} ${v.padEnd(3)} ok ${a.ok}/${a.n}  ${Object.entries(a.extra).map(([k, n]) => `${k}=${n}`).join(" ")}  ${Math.round(a.ms / a.n)} ms/call`);
  }
  process.exit(0);
}
