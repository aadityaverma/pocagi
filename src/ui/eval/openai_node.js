// Run the widget-JSON eval from Node against an OpenAI-compatible server (llama-server, Ollama, ...).
// Usage:
//   node src/ui/eval/openai_node.js --base-url http://127.0.0.1:8091 --model lfm3-omni \
//     --set base --arms schema,ebnf,none --out summary.json
// or the same through env: POCAGI_EVAL_BASE_URL, POCAGI_EVAL_MODEL, POCAGI_EVAL_API_KEY.
// A real server is a measurement, not a unit test: nothing here runs under `npm test` except with fakes.

import { writeFile } from "node:fs/promises";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createOpenAICompatEngine } from "../engines/openai_compat.js";
import { runEval } from "./run.js";
import { recordMetrics } from "./metrics.js";
import { PROMPTS, QUICK, RICH_PROMPTS, VIZ_PROMPTS } from "./prompts.js";

const ARM_DEFS = {
  schema: { name: "schema", constraint: "schema" },
  ebnf: { name: "grammar", constraint: "ebnf" },
  none: { name: "unconstrained", constraint: "none" },
};
export const SETS = { base: PROMPTS, rich: RICH_PROMPTS, viz: VIZ_PROMPTS };

const FLAGS = {
  "--base-url": "baseUrl", "--model": "model", "--api-key": "apiKey", "--set": "set", "--arms": "arms",
  "--temperature": "temperature", "--max-tokens": "maxTokens", "--seed": "seed", "--ctx": "ctx",
  "--limit": "limit", "--out": "out", "--provider": "provider",
};

/** argv (after the script name) + env -> options. Throws a readable error on a bad flag. */
export function parseArgs(argv, env = {}) {
  const o = {
    baseUrl: env.POCAGI_EVAL_BASE_URL, model: env.POCAGI_EVAL_MODEL, apiKey: env.POCAGI_EVAL_API_KEY,
    set: "base", arms: "schema,ebnf,none", temperature: 0.3, maxTokens: 400, seed: 7, provider: "auto",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--quick") { o.quick = true; continue; }
    const key = FLAGS[a];
    if (!key) throw new Error(`Unknown option ${a}`);
    if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
    o[key] = argv[++i];
  }
  for (const k of ["temperature", "maxTokens", "seed", "ctx", "limit"]) if (o[k] !== undefined) o[k] = Number(o[k]);
  if (!o.baseUrl) throw new Error("Give the server with --base-url (or POCAGI_EVAL_BASE_URL)");
  if (!SETS[o.set]) throw new Error(`--set must be one of ${Object.keys(SETS).join(", ")}`);
  o.arms = String(o.arms).split(",").map((s) => s.trim()).filter(Boolean).map((k) => {
    if (!ARM_DEFS[k]) throw new Error(`Unknown arm "${k}"; use ${Object.keys(ARM_DEFS).join(", ")}`);
    return { ...ARM_DEFS[k] };
  });
  if (!o.arms.length) throw new Error("--arms is empty");
  return o;
}

export function pickPrompts({ set = "base", quick, limit } = {}) {
  let p = quick && set === "base" ? QUICK : SETS[set];
  if (limit > 0) p = p.slice(0, limit);
  return p;
}

/**
 * Per-arm numbers the table in docs/b2 needs, on top of metrics.summarize:
 * validity = strict JSON parse; schemaMatch = no issue at all; repairRate = parsed but needed
 * the deterministic repair layer; fallbackRate = nothing usable (parse_failed); tokens/s over
 * all replies of the arm.
 */
export function armStats(records) {
  const n = records.length || 1;
  const m = records.map(recordMetrics);
  const rate = (f) => m.filter(f).length / n;
  const ms = records.reduce((a, r) => a + (r.stats?.elapsedMs ?? 0), 0);
  const tok = records.reduce((a, r) => a + (r.stats?.tokens ?? 0), 0);
  return {
    n: records.length,
    validity: rate((x) => x.strictParse),
    schemaMatch: rate((x) => x.cleanPass),
    repairRate: rate((x) => x.lenientParse && !x.cleanPass),
    fallbackRate: rate((x) => !x.lenientParse),
    widgetRate: rate((x) => x.hasWidget),
    cutOffRate: rate((x) => x.cutOff),
    avgLatencyS: ms / n / 1000,
    avgTokens: tok / n,
    tokensPerSec: ms > 0 ? tok / (ms / 1000) : 0,
    errors: records.filter((r) => r.error).length,
  };
}

export async function runNode(opts, { fetchImpl, log = () => {}, engine, onRecord } = {}) {
  const eng = engine ?? createOpenAICompatEngine({ fetchImpl });
  const cfg = { baseUrl: opts.baseUrl, modelId: opts.model ?? "", autoModel: !opts.model, provider: opts.provider, apiKey: opts.apiKey, contextWindow: opts.ctx };
  const label = await eng.load(cfg, () => {});
  const prompts = pickPrompts(opts);
  log(`engine ${label}; constrained=${eng.capabilities.constrained}; ${prompts.length} prompts x ${opts.arms.length} arms`);
  const res = await runEval(eng, prompts, opts.arms, {
    temperature: opts.temperature, maxTokens: opts.maxTokens, seed: opts.seed,
    onRecord: (r, i) => { onRecord?.(r, i); log(`${i}/${prompts.length * opts.arms.length} ${r.arm}/${r.promptId} ${Math.round(r.stats?.elapsedMs ?? 0)}ms ${r.error ?? ""}`); },
  });
  const stats = {};
  for (const a of opts.arms) stats[a.name] = armStats(res.records.filter((r) => r.arm === a.name));
  await eng.unload?.();
  return { engine: label, constrained: eng.capabilities.constrained, provider: eng.provider, set: opts.set, stats, summaries: res.summaries, table: res.table, records: res.records };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const opts = parseArgs(process.argv.slice(2), process.env);
    // Every finished reply is appended at once, so a killed run keeps what it measured.
    const live = opts.out ? opts.out.replace(/\.json$/, "") + "-records.jsonl" : null;
    if (live) await writeFile(live, "");
    const r = await runNode(opts, { log: (s) => console.error(s), onRecord: (rec) => live && appendFileSync(live, JSON.stringify(rec) + "\n") });
    console.log(r.table);
    console.log(JSON.stringify(r.stats, null, 2));
    if (opts.out) {
      const { records: _r, ...small } = r; // the records are in the .jsonl next to it
      await writeFile(opts.out, JSON.stringify({ ...small, at: new Date().toISOString() }, null, 2));
    }
  } catch (e) {
    console.error(String(e?.message ?? e));
    process.exit(1);
  }
}
