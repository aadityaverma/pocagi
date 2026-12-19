// Page side of the documents eval (browser). Drives the app's own bridges: `pocagiDocs` (the docs worker:
// parse, index, embed, resolve, run, search) and `webllm` (the WebLLM worker, with the app's prompts and the
// docs_choice grammar), through the same turn logic as the chat (docs_flow.js, a port of docs_chat.rs).
// Loaded by docs_eval.html next to webllm_bridge.js; Playwright calls window.docsEval.*.
import { runDocsTurn, MODEL_OPTIONS, BUDGET_TOKENS } from "./docs_flow.js";
import { VARIANTS } from "./docs_prompt_variants.js";

const FIXTURES = [
  "sales_ledger.xlsx", "budget_vs_actuals.xlsx", "loan_model.xlsx", "inventory.xlsx",
  "service_terms.docx", "service_terms.pdf", "meeting_notes.docx", "ops_report_q3.pdf", "ops_report_p2.png", "scanned_invoice.pdf",
];
const j = async (p) => JSON.parse(await p);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let ids = {};
let budget = BUDGET_TOKENS;
let loaded = null;

async function loadFiles({ timeoutMs = 600000 } = {}) {
  const t0 = performance.now();
  await pocagiDocs.ready();
  for (const name of FIXTURES) {
    const r = await fetch(`eval_fixtures/${name}`);
    if (!r.ok) throw new Error(`fixture ${name}: ${r.status}`);
    ids[name] = await pocagiDocs.add(name, new Uint8Array(await r.arrayBuffer()));
  }
  let list;
  for (;;) {
    list = await j(pocagiDocs.list());
    if (list.every((f) => f.stage === "ready" || f.stage === "error")) break;
    if (performance.now() - t0 > timeoutMs) break;
    await sleep(500);
  }
  return { ms: Math.round(performance.now() - t0), files: list.map((f) => ({ name: f.name, stage: f.stage, detail: f.detail, semantic: f.semantic, issues: f.issues })) };
}

async function loadModel(modelId) {
  const t0 = performance.now();
  const cfg = { modelId, dtype: "q4f16", maxNewTokens: 110, doSample: false, engine: "webllm" };
  const progress = [];
  const info = await webllm.initModel(JSON.stringify(cfg), (p) => { if (progress.length < 3 || /grammar/i.test(String(p))) progress.push(String(p).slice(0, 80)); });
  loaded = JSON.parse(webllm.loadedModel() || "{}");
  const plan = loaded?.plan ?? null;
  budget = plan?.budget ?? BUDGET_TOKENS;
  return { ms: Math.round(performance.now() - t0), loaded, plan, budget };
}

function makeIo(useModel) {
  return {
    resolve: async ({ q, files }) => j(pocagiDocs.resolve(JSON.stringify({ q, files }))),
    cards: async ({ files }) => j(pocagiDocs.cards(JSON.stringify({ files }))),
    run: async (query) => j(pocagiDocs.run(JSON.stringify(query))),
    search: async ({ q, files, k }) => j(pocagiDocs.search(JSON.stringify({ q, files, k }))),
    model: async (kind, input) => {
      if (!useModel) throw new Error("no model loaded");
      const messages = webllm.docsPrompt(kind, JSON.stringify(input));
      let acc = "";
      await webllm.generate(messages, (t) => { acc += t; }, JSON.stringify(MODEL_OPTIONS[kind]));
      return acc;
    },
  };
}

async function run(questions, opts = {}) {
  const { useModel = true } = opts;
  const io = makeIo(useModel);
  const out = [];
  for (const q of questions) {
    const files = opts.mixed ? Object.values(ids) : q.files.map((n) => ids[n]);
    const t0 = performance.now();
    let rec;
    try {
      rec = await runDocsTurn(q.question, files, io, { budget });
    } catch (e) {
      rec = { outcome: "failed", plain: "", citations: [], error: String(e?.message ?? e), steps: [], modelCalls: [] };
    }
    rec.totalMs = Math.round(performance.now() - t0);
    out.push({ id: q.id, rec: JSON.parse(JSON.stringify(rec)) });
  }
  return out;
}

async function searchOnly(queries, k = 6) {
  const out = [];
  for (const { id, q, files } of queries) {
    const t0 = performance.now();
    const r = await j(pocagiDocs.search(JSON.stringify({ q, files: files.map((n) => ids[n]), k })));
    out.push({ id, ms: Math.round(performance.now() - t0), semantic: r.semantic, passages: r.passages.map((p) => ({ block: p.block, name: p.name, score: p.score, parts: p.parts, text: p.text })) });
  }
  return out;
}

/** Prompt variants on fixed inputs: [{key, kind, variant, input}] -> [{key, text, ms}]. No docs worker needed. */
async function promptEval(items) {
  const out = [];
  for (const it of items) {
    const t0 = performance.now();
    let text = "", error;
    try {
      const messages = JSON.stringify(VARIANTS[it.kind][it.variant](it.input));
      await webllm.generate(messages, (t) => { text += t; }, JSON.stringify(MODEL_OPTIONS[it.kind]));
    } catch (e) { error = String(e?.message ?? e); }
    out.push({ key: it.key, text, error, ms: Math.round(performance.now() - t0) });
  }
  return out;
}

window.docsEval = { promptEval, loadFiles, loadModel, run, searchOnly, ids: () => ids, unload: async () => { await webllm.unloadModel(); } };
window.docsEvalReady = true;
