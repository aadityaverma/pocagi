import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { needsCalcFallback, extractFormula, evaluateFormula, formatNumber, buildCalcMessages, factLine, calcNodeMd, CALC_MAX_TOKENS } from "../src/ui/calc_fallback.js";
import { runUiTurn } from "../src/ui/harness.js";
import { triggerStats, gradeReply, runCalcEval } from "../src/ui/eval/calc_eval.js";

const fx = JSON.parse(fs.readFileSync(new URL("./fixtures/calc_word_problems.json", import.meta.url)));

test("fixture: >= 50 problems, >= 20 negatives, reference formulas validate and match answers", () => {
  assert.ok(fx.problems.length >= 50);
  assert.ok(fx.negatives.length >= 20);
  for (const p of fx.problems) {
    const ex = extractFormula(p.formula);
    assert.ok(ex.ok, `${p.id}: ${ex.error}`);
    const ev = evaluateFormula(ex.formula);
    assert.ok(ev.ok, p.id);
    assert.ok(Math.abs(ev.value - p.answer) < 1e-4 * Math.max(1, Math.abs(p.answer)), p.id);
  }
  // independent closed-form spot checks (not through the engine)
  const r = 0.085 / 12, n = 240;
  assert.ok(Math.abs(fx.problems[0].answer - (5e6 * r) / (1 - (1 + r) ** -n)) < 1e-3);
  assert.ok(Math.abs(fx.problems.find((p) => p.formula === "=1200*1.05").answer - 1260) < 1e-9);
});

test("trigger: precision 1 and recall >= 0.95 on the eval set", () => {
  const s = triggerStats(fx);
  assert.deepEqual(s.falsePositives, []);
  assert.ok(s.recall >= 0.95, JSON.stringify(s.missed));
});

test("trigger: percent sign works (word-boundary bug) and plain chat does not fire", () => {
  assert.ok(needsCalcFallback("what is 18% of 2750"));
  assert.ok(needsCalcFallback("How much is 12% off 500?"));
  assert.ok(!needsCalcFallback("plan a 4 day trip"));
  assert.ok(!needsCalcFallback("explain compound interest"));
  assert.ok(!needsCalcFallback(""));
});

test("extractFormula: fences, prose, commas, rupee sign; rejects names, cell refs, unknown functions", () => {
  assert.equal(extractFormula("=PMT(0.085/12, 240, -5000000)").formula, "=PMT(0.085/12,240,-5000000)");
  assert.equal(extractFormula("```\n=2500*0.18\n```").formula, "=2500*0.18");
  assert.equal(extractFormula("=PMT(0.1/12,120,-5,000,000) is the EMI.").formula, "=PMT(0.1/12,120,-5000000)");
  assert.equal(extractFormula("=2500*0.18.").formula, "=2500*0.18");
  assert.equal(extractFormula("=LN(2)/LN(1.08)").ok, true);
  assert.equal(extractFormula("The answer is 450").ok, false);
  assert.equal(extractFormula("=A1+B2").ok, false);
  assert.equal(extractFormula("=LOG10(100)").ok, false); // not whitelisted, rejected by the tokenizer rules
  assert.equal(extractFormula("=HYPERLINK(1)").ok, false);
  assert.equal(extractFormula("=NOW()").ok, false);
  assert.equal(extractFormula("=Sheet2!A1").ok, false);
});

test("evaluate + format", () => {
  assert.equal(evaluateFormula("=PMT(0.085/12,240,-5000000)").display, "43,391");
  assert.equal(evaluateFormula("=1/0").ok, false);
  assert.equal(formatNumber(1234567.8), "12,34,568");
  assert.equal(formatNumber(18.456), "18.46");
  assert.equal(formatNumber(-250.5), "-250.5");
});

test("never says verified; fact line and node show the formula", () => {
  const c = { formula: "=PMT(0.085/12,240,-5000000)", display: "43,391" };
  assert.match(factLine(c), /^\[Calculation: =PMT\(0\.085\/12,240,-5000000\) → 43,391\. Show this formula and result to the user\.\]$/);
  assert.ok(!/verif/i.test(factLine(c) + calcNodeMd(c) + JSON.stringify(buildCalcMessages("x"))));
  assert.ok(calcNodeMd({ formula: "=" + "1+".repeat(95) + "1", display: "9" }).length <= 200);
});

test("formula turn: temperature 0, <= 48 tokens, no response_format", async () => {
  let seen;
  const eng = { capabilities: { constrained: true }, async chat(req) { (seen ??= []).push(req); return { text: seen.length === 1 ? "=2500*0.18" : '[{"type":"text","md":"ok"}]' }; } };
  const r = await runUiTurn(eng, [{ role: "user", content: "What is 18% GST on 2,500?" }], { calcFallback: true });
  const f = seen[0];
  assert.equal(f.temperature, 0);
  assert.equal(f.maxTokens, CALC_MAX_TOKENS);
  assert.equal(f.responseFormat, undefined);
  assert.equal(r.calc.display, "450");
  // second request: fact on the last user message, constrained as usual
  const last = seen[1].messages.filter((m) => m.role === "user").at(-1).content;
  assert.match(last, /\[Calculation: =2500\*0\.18 → 450\./);
  assert.ok(seen[1].responseFormat);
  // deterministic formula node in the reply, after the model's lead text
  assert.equal(r.nodes[0].md, "ok");
  assert.match(r.nodes[1].md, /=2500\*0\.18.*450/);
});

test("default off: no extra model call, no calc", async () => {
  let calls = 0;
  const eng = { capabilities: { constrained: false }, async chat() { calls++; return { text: '[{"type":"text","md":"ok"}]' }; } };
  const r = await runUiTurn(eng, [{ role: "user", content: "What is 18% GST on 2,500?" }], {});
  assert.equal(calls, 1);
  assert.ok(!r.calc);
});

test("fallback failure (bad formula, non-trigger, throw) leaves the normal turn untouched", async () => {
  for (const [text, first] of [["What is 18% GST on 2,500?", "I think 450"], ["plan a 4 day trip to Kyoto", "=1+1"]]) {
    let n = 0;
    const eng = { capabilities: { constrained: false }, async chat() { n++; return { text: n === 1 && /GST/.test(text) ? first : '[{"type":"text","md":"ok"}]' }; } };
    const r = await runUiTurn(eng, [{ role: "user", content: text }], { calcFallback: true });
    assert.equal(r.calc, null);
    assert.equal(r.nodes.length, 1);
  }
  const boom = { capabilities: { constrained: false }, n: 0, async chat() { if (!this.n++) throw new Error("x"); return { text: '[{"type":"text","md":"ok"}]' }; } };
  const r = await runUiTurn(boom, [{ role: "user", content: "What is 18% GST on 2,500?" }], { calcFallback: true });
  assert.equal(r.calc, null);
});

test("gradeReply and runCalcEval with an oracle", async () => {
  assert.equal(gradeReply([{ type: "text", md: "EMI is ₹43,391" }], 43391.16), "right");
  assert.equal(gradeReply([{ type: "text", md: "about 41,000" }], 43391.16), "wrong");
  assert.equal(gradeReply([{ type: "text", md: "depends" }], 5), "no-number");
  const byQ = new Map(fx.problems.map((p) => [p.text, p]));
  const eng = { capabilities: { constrained: false }, async chat(req) {
    if (req.maxTokens === CALC_MAX_TOKENS) return { text: byQ.get(req.messages.at(-1).content)?.formula ?? "?" };
    return { text: '[{"type":"text","md":"done"}]' };
  } };
  const { summary } = await runCalcEval(eng, fx, { calcFallback: true, route: false });
  assert.ok(summary.accuracy >= 0.95);
  assert.equal(summary.confidentWrong, 0);
  assert.equal(summary.falseTriggers, 0);
});
