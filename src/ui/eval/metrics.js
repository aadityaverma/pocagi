// Pure metrics over eval records, so the numbers are testable without a model.
//
// A record is what runUiTurn returns plus { promptId, arm }:
//   { raw, nodes, issues, stats:{elapsedMs,tokens,finish} }

/** Strictly parseable: the raw reply IS a JSON array (or a {nodes:[]} wrapper), no repair. */
export function strictParse(raw) {
  try {
    const v = JSON.parse(String(raw).trim());
    return Array.isArray(v) || (v && typeof v === "object" && Array.isArray(v.nodes));
  } catch {
    return false;
  }
}

const widgetTypes = (nodes) => nodes.filter((n) => n.type !== "text" && n.type !== "heading");

const VIZ = new Set(["chart", "bars", "boxplot", "band", "heatmap", "timeline", "graph", "cfg", "bubbles"]);

// Nodes the user can act on (as opposed to decoration or status).
const INTERACTIVE = new Set([
  "checklist", "checkbox", "switch", "radio", "combo", "slider", "number", "input",
  "color", "date", "rating", "sortable", "button", "tabs", "tree", "section", "link",
]);

export function recordMetrics(r) {
  const fallback = r.issues.includes("parse_failed");
  const w = widgetTypes(r.nodes);
  return {
    strictParse: strictParse(r.raw),
    lenientParse: !fallback,
    // Every rule held with no repair needed, and the reply is real UI, not the fallback.
    cleanPass: !fallback && r.issues.length === 0,
    placeholder: r.issues.includes("placeholder"),
    salvaged: r.issues.includes("salvaged"),
    cutOff: r.stats?.finish === "length",
    nodeCount: fallback ? 0 : r.nodes.length,
    hasWidget: !fallback && w.length > 0,
    viz: !fallback && r.nodes.some((n) => VIZ.has(n.type)),
    interactive: !fallback && r.nodes.some((n) => INTERACTIVE.has(n.type)),
    distinctTypes: fallback ? 0 : new Set(r.nodes.map((n) => n.type)).size,
    elapsedMs: r.stats?.elapsedMs ?? 0,
    tokens: r.stats?.tokens ?? 0,
  };
}

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const rate = (xs) => mean(xs.map((x) => (x ? 1 : 0)));

export function summarize(records) {
  const m = records.map(recordMetrics);
  return {
    n: records.length,
    parseRate: rate(m.map((x) => x.strictParse)),
    lenientParseRate: rate(m.map((x) => x.lenientParse)),
    validationPassRate: rate(m.map((x) => x.cleanPass)),
    placeholderRate: rate(m.map((x) => x.placeholder)),
    widgetRate: rate(m.map((x) => x.hasWidget)),
    interactiveRate: rate(m.map((x) => x.interactive)),
    vizRate: rate(m.map((x) => x.viz)),
    cutOffRate: rate(m.map((x) => x.cutOff)),
    avgNodes: mean(m.map((x) => x.nodeCount)),
    avgDistinctTypes: mean(m.map((x) => x.distinctTypes)),
    avgLatencyS: mean(m.map((x) => x.elapsedMs)) / 1000,
    avgTokens: mean(m.map((x) => x.tokens)),
    // Only for vote arms: mean share of valid samples that agreed on the winning pattern.
    meanAgreement: records.some((r) => r.vote) ? mean(records.filter((r) => r.vote).map((r) => r.vote.agreement)) : null,
  };
}

const pct = (x) => `${(x * 100).toFixed(0)}%`;

/** Markdown comparison table: one column per arm. */
export function renderTable(summaries) {
  const arms = Object.keys(summaries);
  const rows = [
    ["replies", (s) => String(s.n)],
    ["strict parse rate", (s) => pct(s.parseRate)],
    ["lenient parse rate", (s) => pct(s.lenientParseRate)],
    ["validation pass rate (no repair)", (s) => pct(s.validationPassRate)],
    ["placeholder rate", (s) => pct(s.placeholderRate)],
    ["replies with >=1 widget", (s) => pct(s.widgetRate)],
    ["replies with >=1 interactive node", (s) => pct(s.interactiveRate)],
    ["replies with >=1 visualisation", (s) => pct(s.vizRate)],
    ["cut off at max tokens", (s) => pct(s.cutOffRate)],
    ["avg nodes / reply", (s) => s.avgNodes.toFixed(2)],
    ["avg distinct node types", (s) => s.avgDistinctTypes.toFixed(2)],
    ["avg latency (s)", (s) => s.avgLatencyS.toFixed(1)],
    ["avg tokens", (s) => s.avgTokens.toFixed(0)],
  ];
  if (arms.some((a) => summaries[a].meanAgreement != null)) {
    rows.push(["vote agreement (mean)", (s) => (s.meanAgreement == null ? "-" : pct(s.meanAgreement))]);
  }
  const head = `| metric | ${arms.join(" | ")} |\n|---|${arms.map(() => "---").join("|")}|`;
  const body = rows.map(([name, f]) => `| ${name} | ${arms.map((a) => f(summaries[a])).join(" | ")} |`);
  return [head, ...body].join("\n");
}

/** "Good" = a clean, repair-free reply with at least one widget. No ground truth exists, so this is the accuracy proxy. */
export const isGood = (r) => {
  const m = recordMetrics(r);
  return m.cleanPass && m.hasWidget;
};

/**
 * Per-question comparison of the vote arm (name starts "vote@") against the single arm
 * ("single@" with the same temperature). Returns null unless both arms are present.
 */
export function voteComparison(records) {
  const arms = [...new Set(records.map((r) => r.arm))];
  const out = [];
  for (const v of arms.filter((a) => a.startsWith("vote@"))) {
    const s = `single@${v.slice(5).split("x")[0]}`;
    if (!arms.includes(s)) continue;
    const perQuestion = records
      .filter((r) => r.arm === v)
      .map((vr) => {
        const sr = records.find((r) => r.arm === s && r.promptId === vr.promptId);
        return { promptId: vr.promptId, agreement: vr.vote?.agreement ?? null, voteGood: isGood(vr), singleGood: sr ? isGood(sr) : null };
      });
    const acc = (k) => rate(perQuestion.filter((q) => q[k] !== null).map((q) => q[k]));
    out.push({ voteArm: v, singleArm: s, perQuestion, voteAccuracy: acc("voteGood"), singleAccuracy: acc("singleGood"), meanAgreement: mean(perQuestion.map((q) => q.agreement ?? 0)) });
  }
  return out.length ? out : null;
}

export function renderComparison(cmp) {
  if (!cmp) return "";
  return cmp
    .map((c) => `${c.voteArm} vs ${c.singleArm}: accuracy(clean+widget) ${pct(c.voteAccuracy)} vs ${pct(c.singleAccuracy)}, mean agreement ${pct(c.meanAgreement)}\n` +
      c.perQuestion.map((q) => `  ${q.promptId}: agree ${pct(q.agreement ?? 0)} vote ${q.voteGood ? "ok" : "bad"} single ${q.singleGood ? "ok" : "bad"}`).join("\n"))
    .join("\n");
}
