// Deterministic half of the A7 eval (no model): trigger precision/recall, and
// extraction + evaluation of the reference formulas as an oracle upper bound.
//   node scripts/eval_calc.mjs
import fs from "node:fs";
import { triggerStats, runCalcEval } from "../src/ui/eval/calc_eval.js";

const fx = JSON.parse(fs.readFileSync(new URL("../test/fixtures/calc_word_problems.json", import.meta.url)));
console.log("trigger", triggerStats(fx));

const byQ = new Map(fx.problems.map((p) => [p.text, p]));
const oracle = {
  name: "oracle", capabilities: { constrained: false },
  async chat(req) {
    const q = req.messages.at(-1).content.split("\n\n[Calculation")[0];
    const p = byQ.get(q);
    if (req.maxTokens === 48) return { text: p ? p.formula : "no idea", tokens: 10 };
    return { text: JSON.stringify([{ type: "text", md: "Here you go." }]), tokens: 5 };
  },
};
const on = await runCalcEval(oracle, fx, { calcFallback: true, route: false });
console.log("oracle formula, fallback on:", on.summary);
const off = await runCalcEval(oracle, fx, { calcFallback: false, route: false });
console.log("no fallback (model writes no numbers):", off.summary);
