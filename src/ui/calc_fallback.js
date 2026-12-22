// Calculator fallback (A7). For prose questions that need a number, a short
// unconstrained turn writes ONE `=FORMULA` line; the formula engine evaluates
// it; the reply then SHOWS the formula and result so the user can check the
// set-up. The engine checks arithmetic, not whether the model understood the
// problem, so nothing here ever says "verified".
//
// Reuses src/docs/formula/expr_syntax.js (tokenizer + whitelist) and expr.js
// (evalExpr); there is no second tokenizer or evaluator. OFF by default.

import { checkFormula, FORMULA_FUNCTIONS, evalExpr } from "../docs/formula/expr.js";

export const CALC_MAX_TOKENS = 48;

const INTENT = new RegExp(
  [
    "\\bemi\\b", "\\binterest\\b", "\\bsip\\b", "\\bgst\\b", "\\btds\\b", "\\bdiscount", "\\bcagr\\b",
    "\\bper ?cent", "\\bpercent", "\\bhow (much|many|long)\\b", "\\bcheaper\\b", "\\bcheapest\\b", "\\bcostlier\\b",
    "\\bsav(e|ing|ings)\\b", "\\bbreak.?even\\b", "\\bcompound", "\\bloan\\b", "\\bprofit\\b", "\\bloss\\b",
    "\\bhike\\b", "\\bworth\\b", "\\baverage\\b", "\\bsplit\\b", "\\bdifference\\b", "\\bin total\\b", "\\bmaturity\\b", "\\btotal\\b",
    "\\bcalculate\\b", "\\bcompute\\b", "\\bpay\\b", "\\boff\\b", "\\bdouble\\b", "\\bfuture value\\b",
    "\\binstalments?\\b", "\\bmonthly\\b", "\\bper (unit|km|kg|litre|liter|month|year)\\b",
    "\\bwhat('s| is) \\d[\\d.,]*\\s?%", "\\bwhat percent", "\\bincrease\\b", "\\bdecrease\\b", "\\bfell\\b", "\\brose\\b",
  ].join("|"),
  "i",
);
const HAS_NUMBER = /\d/;
// "%" after a digit: `\b%` never matches (both sides are non-word), so test the digit.
const PERCENT = /\d\s?%/;
const QUESTION_CUE = /\b(what|how|calculate|compute|find|work out|is it|which)\b|\?/i;

/** Does this typed text look like a word problem that needs arithmetic? */
export function needsCalcFallback(text) {
  const t = String(text ?? "");
  if (!HAS_NUMBER.test(t)) return false;
  if (INTENT.test(t)) return true;
  return PERCENT.test(t) && QUESTION_CUE.test(t) && /\b(of|off|from|to)\b/i.test(t);
}

const SYSTEM = [
  "You are a calculator. Write ONE spreadsheet formula that answers the question, using only numbers from the question.",
  "Reply with a single line that starts with = and nothing else. No words, no units.",
  `Allowed functions: ${Object.keys(FORMULA_FUNCTIONS).join(", ")}. Operators + - * / ^ and %.`,
  "Write a rate as a fraction (8.5% = 0.085). Money amounts in full rupees (5 lakh = 500000, 1 crore = 10000000).",
  "Monthly loan: PMT(rate/12, months, -principal). Savings growth: FV(rate, periods, -payment).",
].join(" ");

const SHOTS = [
  ["EMI on 10 lakh at 9% for 10 years", "=PMT(0.09/12,120,-1000000)"],
  ["What is 18% GST on 2,500?", "=2500*0.18"],
  ["Price fell from 80 to 68, what percent decrease?", "=(80-68)/80*100"],
];

/** Messages for the formula turn (few-shot as chat turns; no response_format). */
export function buildCalcMessages(text) {
  const msgs = [{ role: "system", content: SYSTEM }];
  for (const [q, a] of SHOTS) msgs.push({ role: "user", content: q }, { role: "assistant", content: a });
  msgs.push({ role: "user", content: String(text) });
  return msgs;
}

/**
 * Pull one formula out of the model's reply and validate it with the shared
 * tokenizer + whitelist (no inputs, so any name is rejected).
 * @returns {{ok:true, formula:string}|{ok:false, error:string}}
 */
export function extractFormula(raw) {
  const lines = String(raw ?? "").replace(/```[a-z]*/gi, "").split("\n").map((l) => l.trim().replace(/^`+|`+$/g, "").trim());
  const line = lines.find((l) => l.startsWith("="));
  if (!line) return { ok: false, error: "no formula line" };
  let f = line.replace(/[₹]/g, "").replace(/\d{1,3}(?:,\d{3}){2,}/g, (m) => m.replace(/,/g, ""));
  // Prose after the formula ("= ... (monthly EMI)", trailing full stop): trim back until it validates.
  for (let cut = f.length; cut >= 2; cut--) {
    const cand = f.slice(0, cut).trim().replace(/[.;:]+$/, "");
    if (cand.length < 2) continue;
    const chk = checkFormula(cand, []);
    if (chk.ok) return { ok: true, formula: cand.replace(/\s+/g, "") };
    if (cut < f.length - 60) break;
  }
  const chk = checkFormula(f, []);
  return { ok: false, error: chk.ok ? "unparsed" : chk.error };
}

/** 43391.2 -> "43,391"; Indian grouping; 2 decimals only when |v| < 100 or not whole-ish. */
export function formatNumber(v) {
  const abs = Math.abs(v);
  const dec = abs >= 1000 ? 0 : abs >= 100 ? 1 : 2;
  let s = abs.toFixed(dec);
  if (dec) s = s.replace(/\.?0+$/, "");
  const [int, frac] = s.split(".");
  const g = int.length > 3 ? int.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ",") + "," + int.slice(-3) : int;
  return (v < 0 ? "-" : "") + g + (frac ? `.${frac}` : "");
}

/** Evaluate a validated formula through the shared engine. */
export function evaluateFormula(formula) {
  const r = evalExpr(formula, {});
  return r.ok ? { ok: true, value: r.value, display: formatNumber(r.value) } : { ok: false, error: r.reason };
}

export function factLine({ formula, display }) {
  return `[Calculation: =${formula.replace(/^=/, "")} → ${display}. Show this formula and result to the user.]`;
}

/** The deterministic text shown in the reply when the fallback fired. */
export function calcNodeMd({ formula, display }, maxLen = 200) {
  const md = `Calculation: \`=${formula.replace(/^=/, "")}\` → **${display}** (check the set-up)`;
  if (md.length <= maxLen) return md;
  return `Calculation result: **${display}**`;
}

/**
 * Run the fallback for one typed question.
 * @returns {Promise<null|{formula,value,display,raw,tokens}>} null when it does not apply or fails
 */
export async function runCalcFallback(engine, text, { seed, onError } = {}) {
  if (!needsCalcFallback(text)) return null;
  try {
    const res = await engine.chat({ messages: buildCalcMessages(text), temperature: 0, maxTokens: CALC_MAX_TOKENS, seed }, () => {});
    const ex = extractFormula(res.text);
    if (!ex.ok) return null;
    const ev = evaluateFormula(ex.formula);
    if (!ev.ok) return null;
    return { formula: ex.formula, value: ev.value, display: ev.display, raw: res.text, tokens: res.tokens };
  } catch (e) {
    onError?.(e);
    return null;
  }
}
