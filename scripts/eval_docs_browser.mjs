#!/usr/bin/env node
// Documents eval in headless Chrome. Run under the machine lock, one model per process:
//   ~/egui-wt/heavy-locked.sh node scripts/eval_docs_browser.mjs --model SmolLM2-360M-Instruct-q4f16_1-MLC --port 8811 --tag baseline
//   --model none   the no-model path through the same page (docs worker + embeddings, no WebLLM)
//   --sets main,heldout   --headed   --only data-01,doc-03
// Needs: scripts/eval_docs_build.sh done, and a server on --port: POCAGI_ROOT=$PWD/web_demo PORT=8811 POCAGI_ALLOW_LOCALHOST=1 bun server/app.ts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as L from "./eval_docs_lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const arg = (n, d) => { const i = process.argv.indexOf("--" + n); return i < 0 ? d : (process.argv[i + 1] ?? true); };
const model = arg("model", "SmolLM2-360M-Instruct-q4f16_1-MLC");
const port = arg("port", "8811");
const tag = arg("tag", "run");
const MIXED = process.argv.includes("--mixed");
const sets = String(arg("sets", "main,heldout")).split(",");
const only = arg("only", null)?.split(",");
const { chromium } = await import(path.join(os.homedir(), "pocagi-wt/.pw/node_modules/playwright/index.mjs"));

const ctx = await chromium.launchPersistentContext(path.join(root, ".eval-profile"), {
  channel: "chrome", headless: !process.argv.includes("--headed"),
  args: ["--enable-unsafe-webgpu", "--use-angle=metal", "--enable-features=Vulkan"],
});
const page = ctx.pages()[0] || await ctx.newPage();
page.on("console", (m) => { const t = m.text(); if (/abort|error|fail|OCR|ocr/i.test(t)) console.error("[console]", t.slice(0, 200)); });
page.on("pageerror", (e) => console.error("[pageerror]", String(e).slice(0, 200)));
page.on("crash", () => console.error("PAGE CRASH"));
const T0 = Date.now();
const out = { model, tag, startedAt: new Date().toISOString() };
try {
  await page.goto(`http://127.0.0.1:${port}/docs_eval.html`);
  await page.waitForFunction(() => window.docsEvalReady, null, { timeout: 30000 });
  out.webgpu = await page.evaluate(async () => { const a = await navigator.gpu?.requestAdapter(); return a ? "yes" : "none"; });
  console.error("webgpu:", out.webgpu);
  out.files = await page.evaluate(() => window.docsEval.loadFiles());
  console.error("files:", out.files.ms, "ms", out.files.files.map((f) => `${f.name}:${f.stage}${f.semantic ? "+sem" : ""}`).join(" "));
  const useModel = model !== "none";
  if (useModel) {
    out.load = await page.evaluate((m) => window.docsEval.loadModel(m), model);
    console.error("model:", JSON.stringify(out.load).slice(0, 300));
  }
  out.results = {};
  for (const [set, file] of [["main", "docs_questions.json"], ["heldout", "docs_questions_heldout.json"]]) {
    if (!sets.includes(set)) continue;
    let qs = L.loadQuestions(file);
    if (only) qs = qs.filter((q) => only.includes(q.id));
    // a warm-up question keeps the first-use costs (grammar matcher, first prefill) out of the latency numbers
    if (useModel && set === sets[0]) await page.evaluate(() => window.docsEval.run([{ id: "warm", question: "what is the total revenue?", files: ["sales_ledger.xlsx"], gold: {} }], { useModel: true }));
    const raw = await page.evaluate(([q, u, m]) => window.docsEval.run(q, { useModel: u, mixed: m }), [qs.map(({ id, question, files }) => ({ id, question, files })), useModel, MIXED]);
    out.results[set] = raw.map(({ id, rec }) => {
      const q = qs.find((x) => x.id === id);
      return { ...L.scoreRecord(q, rec), id, category: q.category, pending: !!q.gold_pending, ms: rec.totalMs, route: rec.route, decided: rec.decided, plain: rec.plain, citations: rec.citations, table: rec.table, whatif: rec.whatif, query: rec.query, choice: rec.choice, modelCalls: rec.modelCalls, steps: rec.steps, error: rec.error };
    });
    console.error(L.formatSummary(L.summarizeRows(out.results[set]), `${model} / ${set}`));
  }
} catch (e) {
  out.error = String(e?.stack ?? e);
  console.error("FAILED", out.error.slice(0, 600));
}
out.totalS = Math.round((Date.now() - T0) / 1000);
const safe = model.replace(/[^\w.-]+/g, "_");
fs.mkdirSync(path.join(root, "docs/eval-docs-data"), { recursive: true });
fs.writeFileSync(path.join(root, `docs/eval-docs-data/browser-${safe}-${tag}.json`), JSON.stringify(out, null, 1));
await ctx.close();
console.error("done in", out.totalS, "s");
process.exit(out.error ? 1 : 0);
