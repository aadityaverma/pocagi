// A7 eval: word problems with exact answers, scored with and without the
// calculator fallback. Engine-agnostic (browser with a real model, node with a fake).
import { runUiTurn } from "../harness.js";
import { needsCalcFallback } from "../calc_fallback.js";

/** Every string value in a node tree. */
function strings(v, out = []) {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => strings(x, out));
  else if (v && typeof v === "object") Object.values(v).forEach((x) => strings(x, out));
  return out;
}

/** Numbers written in a reply ("1,15,000", "43,391.16", "8.5%"). */
export function numbersIn(nodes) {
  const text = strings(nodes).join("\n");
  const found = [];
  for (const m of text.matchAll(/\d[\d,]*(?:\.\d+)?/g)) {
    const n = Number(m[0].replace(/,/g, ""));
    if (Number.isFinite(n)) found.push(n);
  }
  return found;
}

export const close = (a, b, rel = 0.005) => Math.abs(a - b) <= Math.max(Math.abs(b) * rel, 0.011);

/** @returns {"right"|"wrong"|"no-number"} -- "wrong" = states numbers, none is the answer (confident wrong). */
export function gradeReply(nodes, answer) {
  const nums = numbersIn(nodes);
  if (nums.some((n) => close(n, answer))) return "right";
  return nums.length ? "wrong" : "no-number";
}

/**
 * @param fixture { problems:[{id,text,answer}], negatives:[{id,text}] }
 * @param opts { calcFallback, seed, temperature, maxTokens }
 */
export async function runCalcEval(engine, fixture, opts = {}) {
  const rows = [];
  for (const p of fixture.problems) {
    const r = await runUiTurn(engine, [{ role: "user", content: p.text }], opts);
    rows.push({
      id: p.id, kind: p.kind, fired: !!r.calc, formula: r.calc?.formula ?? null,
      formulaRight: r.calc ? close(r.calc.value, p.answer) : null,
      grade: gradeReply(r.nodes, p.answer),
    });
  }
  const neg = [];
  for (const n of fixture.negatives ?? []) {
    const r = await runUiTurn(engine, [{ role: "user", content: n.text }], opts);
    neg.push({ id: n.id, fired: !!r.calc });
  }
  return { rows, neg, summary: summarizeCalc(rows, neg) };
}

export function summarizeCalc(rows, neg = []) {
  const n = rows.length || 1;
  const right = rows.filter((r) => r.grade === "right").length;
  const wrong = rows.filter((r) => r.grade === "wrong").length;
  const fired = rows.filter((r) => r.fired);
  return {
    n: rows.length,
    accuracy: right / n,
    confidentWrong: wrong / n,
    noNumber: rows.filter((r) => r.grade === "no-number").length / n,
    fired: fired.length / n,
    formulaRight: fired.length ? fired.filter((r) => r.formulaRight).length / fired.length : null,
    falseTriggers: neg.filter((x) => x.fired).length,
    negatives: neg.length,
  };
}

/** Trigger precision/recall on a fixture (pure, no model). */
export function triggerStats(fixture) {
  const tp = fixture.problems.filter((p) => needsCalcFallback(p.text)).length;
  const fp = fixture.negatives.filter((p) => needsCalcFallback(p.text)).length;
  return {
    recall: tp / fixture.problems.length,
    precision: tp + fp ? tp / (tp + fp) : 1,
    missed: fixture.problems.filter((p) => !needsCalcFallback(p.text)).map((p) => p.id),
    falsePositives: fixture.negatives.filter((p) => needsCalcFallback(p.text)).map((p) => p.id),
  };
}
