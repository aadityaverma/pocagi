// M1 validator harness: score RECORDED model outputs per tier/model, so the device runs (Macs,
// phones) only have to record what the model said; the scoring is the same code everywhere and
// is unit-tested here. Nothing in this file runs a model.
//
// A record (one JSONL line, see bench/README-mobile.md):
//   { tier: "T1"|"T2", model, device?, promptId, kind: "ui"|"tool",
//     profile?: "full", raw, finish?, elapsedMs?, tokens?,                        // kind "ui"
//     toolCalls?: [{name, arguments}], expectTool? }                             // kind "tool"
//
// UI pass   = the raw reply is strict JSON AND valid against the reply schema it was
//             constrained with (catalog.replySchema for its profile).
// Usable    = the deterministic layer (parseAndValidate) gets a widget out with no repair.
// Tool pass = exactly the expected tool was called, with arguments valid for its schema.
// A tier/model under the threshold (plan: 90%) gets Generative UI / the Agent turned off.

import { replySchema } from "../ui/catalog.js";
import { parseAndValidate } from "../ui/deterministic.js";
import { strictParse, recordMetrics } from "../ui/eval/metrics.js";
import { PROMPTS } from "../ui/eval/prompts.js";
import { checkSchema } from "./schema_check.js";
import { createPocagiTools, renderWidgetTool } from "../agent/tools.js";
import { validateArgs } from "../agent/core.js";
import { familyOf, agentPolicyFor } from "../mobile_models.js";

export { familyOf };


export const PASS_THRESHOLD = 0.9;

/** The 20 fixed Generative UI prompts for the device runs (ids from eval/prompts.js, frozen). */
export const DEVICE_UI_PROMPT_IDS = [
  "trip-kyoto", "trip-roadtrip", "study-plan", "todo-home", "onboarding", "groceries",
  "settings-notif", "settings-game", "settings-thermo", "recipe-pasta", "recipe-biryani",
  "status-sprint", "status-outage", "habit", "workout", "budget", "survey", "rsvp",
  "compare-phones", "meeting",
];
export const DEVICE_UI_PROMPTS = DEVICE_UI_PROMPT_IDS.map((id) => {
  const p = PROMPTS.find((x) => x.id === id);
  if (!p) throw new Error(`device prompt ${id} is not in eval/prompts.js`);
  return p;
});

/** The 10 fixed Agent prompts, each with the tool a correct answer calls first. */
export const DEVICE_TOOL_PROMPTS = [
  { id: "tool-weather", text: "What's the weather in Pune today? Search the web.", expectTool: "web_search" },
  { id: "tool-news", text: "Find the latest news about the Chandrayaan missions.", expectTool: "web_search" },
  { id: "tool-price", text: "Look up the current price of a Raspberry Pi 5.", expectTool: "web_search" },
  { id: "tool-define", text: "Search for what 'WebGPU' means and summarise it.", expectTool: "web_search" },
  { id: "tool-hindi", text: "दिल्ली में आज का मौसम कैसा है? वेब पर खोजें।", expectTool: "web_search" },
  { id: "tool-widget-list", text: "Show me a checklist widget for packing a gym bag.", expectTool: "render_widget", expectNodes: ["checklist"] },
  { id: "tool-widget-slider", text: "Give me a slider to pick a volume from 0 to 100.", expectTool: "render_widget", expectNodes: ["slider"] },
  { id: "tool-widget-form", text: "Render a small RSVP form with a name input and a submit button.", expectTool: "render_widget", expectNodes: ["input", "button"] },
  { id: "tool-widget-progress", text: "Render a progress bar showing 40% of my reading goal.", expectTool: "render_widget", expectNodes: ["progress"] },
  { id: "tool-widget-combo", text: "Render a dropdown to choose a city: Mumbai, Pune or Delhi.", expectTool: "render_widget", expectNodes: ["combo"] },
];

/** Tool schemas the agent offers (all optional tools included, never executed here). */
export function toolSchemas() {
  const tools = createPocagiTools({ search: async () => ({}), fetch: { enabled: true }, include: ["highlight", "click", "companion_call"] });
  return Object.fromEntries(tools.map((t) => [t.name, t.parameters]));
}

function parsedRoot(raw) {
  try {
    const v = JSON.parse(String(raw).trim());
    return Array.isArray(v) ? v : v && Array.isArray(v.nodes) ? v.nodes : undefined;
  } catch {
    return undefined;
  }
}

/** Score one UI record. */
export function scoreUi(rec) {
  const profile = rec.profile ?? "full";
  const strict = strictParse(rec.raw ?? "");
  const root = strict ? parsedRoot(rec.raw) : undefined;
  const schemaIssues = root ? checkSchema(replySchema({ profile }), root) : ["not strict JSON"];
  const { nodes, issues } = parseAndValidate(rec.raw ?? "");
  const m = recordMetrics({ raw: rec.raw ?? "", nodes, issues, stats: { finish: rec.finish, elapsedMs: rec.elapsedMs, tokens: rec.tokens } });
  return {
    strictJson: strict,
    schemaValid: schemaIssues.length === 0,
    pass: strict && schemaIssues.length === 0,
    usable: m.cleanPass && m.hasWidget,
    hasWidget: m.hasWidget,
    cutOff: m.cutOff,
    issues: schemaIssues.slice(0, 3).concat(issues),
  };
}

/** Score one tool record. */
export function scoreTool(rec, schemas = toolSchemas()) {
  const calls = Array.isArray(rec.toolCalls) ? rec.toolCalls : [];
  if (!calls.length) return { pass: false, called: false, issues: ["no tool call"] };
  const c = calls[0];
  const issues = [];
  if (!(c.name in schemas)) issues.push(`unknown tool "${c.name}"`);
  else if (rec.expectTool && c.name !== rec.expectTool) issues.push(`called ${c.name}, expected ${rec.expectTool}`);
  if (c.argumentsError) issues.push(`arguments are not JSON: ${c.argumentsError}`);
  else if (c.name in schemas) issues.push(...validateArgs(schemas[c.name], c.arguments ?? {}));
  let renders = null;
  if (c.name === "render_widget" && !c.argumentsError) {
    const w = checkWidgetCall(c.arguments, expectedNodes(rec));
    renders = w.renders;
    issues.push(...w.issues);
  }
  return { pass: issues.length === 0, called: true, renders, issues: [...new Set(issues)] };
}

/** The node types a tool prompt asks for: the record's own, else the fixed prompt's. */
function expectedNodes(rec) {
  if (Array.isArray(rec.expectNodes)) return rec.expectNodes;
  return DEVICE_TOOL_PROMPTS.find((p) => p.id === rec.promptId)?.expectNodes ?? [];
}

/**
 * render_widget arguments, judged by the code that renders them: the agent's own render_widget
 * tool (parseAndValidate, the 37-widget contract), with no repair beyond the ones it accepts
 * as faithful. `{}`, nodes without a type, unknown types (`progress-bar`, `dropdown`), and a
 * slider without its range all fail here. Then the widget the prompt asked for must be there.
 */
export function checkWidgetCall(args, expectNodes = []) {
  const issues = [];
  let shown = null;
  const tool = renderWidgetTool({ onWidget: (nodes) => (shown = nodes) });
  let res;
  try {
    res = tool.execute(args && typeof args === "object" ? args : {});
  } catch (e) {
    res = { isError: true, content: `Error: ${e.message}` };
  }
  if (res?.isError) {
    issues.push(`does not render: ${String(res.content).replace(/^Error \(invalid_widget\): /, "").replace(/\. Fix these.*$/, "")}`);
    return { renders: false, issues };
  }
  const types = new Set();
  const walk = (ns) => ns?.forEach((n) => { types.add(n.type); walk(n.children); });
  walk(shown);
  const missing = expectNodes.filter((t) => !types.has(t));
  if (missing.length) issues.push(`renders, but without the ${missing.join(" + ")} asked for`);
  return { renders: true, issues };
}

const pct = (n, d) => (d ? n / d : null);

/** Tool pass rate per expected tool (web_search vs render_widget), so one weak tool is visible. */
function byTool(scored) {
  const out = {};
  for (const s of scored) {
    const k = s.expectTool ?? "unspecified";
    out[k] ??= { n: 0, pass: 0 };
    out[k].n++;
    if (s.pass) out[k].pass++;
  }
  for (const v of Object.values(out)) v.rate = v.pass / v.n;
  return out;
}

/**
 * Group records by tier + model (+ device) and report pass rates and the on/off decision.
 * @returns {{groups: object[], threshold: number}}
 */
export function summarizeRecords(records, { threshold = PASS_THRESHOLD } = {}) {
  const schemas = toolSchemas();
  const groups = new Map();
  for (const r of records) {
    const key = [r.tier, r.model, r.device ?? ""].join("|");
    if (!groups.has(key)) groups.set(key, { tier: r.tier, model: r.model, device: r.device ?? null, ui: [], tool: [] });
    const g = groups.get(key);
    if (r.kind === "tool") g.tool.push({ promptId: r.promptId, expectTool: r.expectTool ?? DEVICE_TOOL_PROMPTS.find((p) => p.id === r.promptId)?.expectTool ?? null, ...scoreTool(r, schemas) });
    else g.ui.push({ promptId: r.promptId, ...scoreUi(r), elapsedMs: r.elapsedMs, tokens: r.tokens });
  }
  const out = [];
  for (const g of groups.values()) {
    const n = g.ui.length;
    const t = g.tool.length;
    const count = (xs, k) => xs.filter((x) => x[k]).length;
    const uiPass = pct(count(g.ui, "pass"), n);
    // The model's Agent policy on this tier (mobile_models.js): tools marked weak are dropped by
    // default, so their prompts don't count toward the Agent rule; they stay in byTool for
    // reference. Off means off by decision.
    const policy = agentPolicyFor(g.model, g.tier);
    const inScope = policy.off ? [] : g.tool.filter((x) => !policy.weak.includes(x.expectTool));
    const outOfScope = g.tool.filter((x) => !inScope.includes(x));
    const toolPass = pct(count(inScope, "pass"), inScope.length);
    const agentOffByDecision = policy.off;
    const tps = g.ui.filter((x) => x.tokens > 0 && x.elapsedMs > 0).map((x) => (x.tokens * 1000) / x.elapsedMs);
    out.push({
      tier: g.tier,
      model: g.model,
      family: familyOf(g.model),
      device: g.device,
      ui: { n, pass: uiPass, strictJson: pct(count(g.ui, "strictJson"), n), usable: pct(count(g.ui, "usable"), n), cutOff: pct(count(g.ui, "cutOff"), n) },
      tool: { n: t, scored: inScope.length, pass: toolPass, passAll: pct(count(g.tool, "pass"), t), weak: policy.weak, byTool: byTool(g.tool) },
      tokPerSec: tps.length ? tps.reduce((a, b) => a + b, 0) / tps.length : null,
      // Not measured (n = 0) is not a failure: the feature stays as it is, flagged as unmeasured.
      generativeUi: n ? uiPass >= threshold : null,
      agent: agentOffByDecision ? false : inScope.length ? toolPass >= threshold : null,
      agentNote: agentOffByDecision ? "off by decision for this model and tier" : policy.weak.length ? `${policy.weak.join(", ")} dropped by default (weak here); scored without it` : null,
      failures: [...g.ui, ...inScope].filter((x) => !x.pass).map((x) => ({ promptId: x.promptId, issues: x.issues.slice(0, 3) })),
      referenceFailures: outOfScope.filter((x) => !x.pass).map((x) => ({ promptId: x.promptId, issues: x.issues.slice(0, 3) })),
    });
  }
  out.sort((a, b) => `${a.tier}${a.model}${a.device}`.localeCompare(`${b.tier}${b.model}${b.device}`));
  return { threshold, groups: out };
}

/**
 * One row per model family with its T1 and T2 results side by side (devices pooled by
 * averaging their groups' rates), so the two first-class models can be compared.
 */
export function compareFamilies({ groups }) {
  const fams = new Map();
  for (const g of groups) {
    if (!fams.has(g.family)) fams.set(g.family, {});
    const f = fams.get(g.family);
    (f[g.tier] ??= []).push(g);
  }
  const avg = (xs) => {
    const v = xs.filter((x) => x !== null && x !== undefined);
    return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
  };
  const tierRow = (gs) =>
    gs
      ? {
          uiPass: avg(gs.map((g) => g.ui.pass)),
          toolPass: avg(gs.map((g) => g.tool.pass)),
          tokPerSec: avg(gs.map((g) => g.tokPerSec)),
          generativeUi: gs.every((g) => g.generativeUi !== false) ? (gs.some((g) => g.generativeUi === true) ? true : null) : false,
          agent: gs.every((g) => g.agent !== false) ? (gs.some((g) => g.agent === true) ? true : null) : false,
          devices: gs.map((g) => g.device).filter(Boolean),
        }
      : null;
  return [...fams.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([family, f]) => ({ family, T1: tierRow(f.T1), T2: tierRow(f.T2) }));
}

const fmt = (x) => (x === null || x === undefined ? "–" : `${Math.round(x * 100)}%`);
const onOff = (x) => (x === null ? "not measured" : x ? "on" : "OFF");

/** A markdown table for the plan file / the RESULT message. */
export function renderSummary({ threshold, groups }) {
  const rows = [
    `| Tier | Model | Device | UI n | UI pass | strict JSON | usable | cut off | Tool n | Tool pass | tok/s | Generative UI | Agent |`,
    `|---|---|---|---|---|---|---|---|---|---|---|---|---|`,
  ];
  for (const g of groups) {
    rows.push(
      `| ${g.tier} | ${g.model} | ${g.device ?? "–"} | ${g.ui.n} | ${fmt(g.ui.pass)} | ${fmt(g.ui.strictJson)} | ${fmt(g.ui.usable)} | ${fmt(g.ui.cutOff)} | ${g.tool.n} | ${fmt(g.tool.pass)}${g.tool.weak?.length && !g.agentNote?.startsWith("off") ? ` (without ${g.tool.weak.join(", ")}, ${g.tool.scored})` : ""} | ${g.tokPerSec === null ? "–" : g.tokPerSec.toFixed(1)} | ${onOff(g.generativeUi)} | ${g.agentNote?.startsWith("off by decision") ? "OFF (decision)" : onOff(g.agent)} |`,
    );
  }
  const perTool = groups.filter((g) => g.tool.n).map((g) => `- ${g.tier} ${g.model}${g.device ? ` (${g.device})` : ""}: ${Object.entries(g.tool.byTool).map(([k, v]) => `${k} ${v.pass}/${v.n}`).join(", ")}`);
  if (perTool.length) rows.push("", "Tool calls by tool:", ...perTool);
  const fams = compareFamilies({ groups });
  if (fams.length) {
    rows.push("", "| Model | T1 UI pass | T1 tool pass | T1 tok/s | T2 UI pass | T2 tool pass | T2 tok/s |", "|---|---|---|---|---|---|---|");
    const tps = (x) => (x === null || x === undefined ? "–" : x.toFixed(1));
    for (const f of fams) {
      rows.push(`| ${f.family} | ${fmt(f.T1?.uiPass)} | ${fmt(f.T1?.toolPass)} | ${tps(f.T1?.tokPerSec)} | ${fmt(f.T2?.uiPass)} | ${fmt(f.T2?.toolPass)} | ${tps(f.T2?.tokPerSec)} |`);
    }
  }
  rows.push("", `Pass threshold ${Math.round(threshold * 100)}%: below it, the feature is turned off for that tier/model.`);
  return rows.join("\n");
}

/** Parse JSONL text; blank lines and `//` comments are skipped, bad lines reported. */
export function parseJsonl(text, source = "input") {
  const records = [];
  const errors = [];
  String(text)
    .split("\n")
    .forEach((line, i) => {
      const l = line.trim();
      if (!l || l.startsWith("//")) return;
      try {
        const r = JSON.parse(l);
        if (!r.tier || !r.model || !r.promptId) throw new Error("needs tier, model and promptId");
        records.push(r);
      } catch (e) {
        errors.push(`${source}:${i + 1}: ${e.message}`);
      }
    });
  return { records, errors };
}
