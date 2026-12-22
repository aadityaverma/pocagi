// evalExpr(expr, vars): evaluate ONE widget formula with named numeric inputs by
// building a one-sheet workbook and running it through the real formula engine
// (graph.js buildGraph + engine.js recalc). Input names become cells A1..An;
// the formula is rewritten token by token so a name can never be read as a cell
// reference, and nothing outside the whitelist in expr_syntax.js reaches the
// engine (no strings, sheets, cell refs, volatile or external functions).
import { buildGraph } from "./graph.js";
import { recalc } from "./engine.js";
import { supportedFunctions } from "./functions.js";
import { checkFormula, FORMULA_FUNCTIONS } from "./expr_syntax.js";

export { checkFormula, FORMULA_FUNCTIONS, MAX_FORMULA_LEN, inputVars, slugName } from "./expr_syntax.js";

/** Whitelisted functions the engine does not really implement (should be none). */
export function missingFunctions() {
  const have = new Set(supportedFunctions());
  return Object.keys(FORMULA_FUNCTIONS).filter((f) => !have.has(f));
}

const SHORT = {
  "#DIV/0!": "division by zero",
  "#NUM!": "number out of range",
  "#VALUE!": "wrong kind of value",
  "#NAME?": "unknown name",
  "#REF!": "bad reference",
  "#N/A": "not available",
};

const fail = (error, reason) => ({ ok: false, error, reason: reason ?? SHORT[error] ?? error });

/**
 * @param {string} expr formula, with or without a leading "="
 * @param {Record<string, number>} vars input name -> number (names are matched case-insensitively)
 * @returns {{ok: true, value: number}|{ok: false, error: string, reason: string}}
 */
export function evalExpr(expr, vars = {}) {
  const names = new Map();
  for (const [k, v] of Object.entries(vars ?? {})) {
    if (typeof v !== "number" || !Number.isFinite(v)) return fail("#VALUE!", `input ${k} is not a number`);
    names.set(k.toLowerCase(), v);
  }
  const chk = checkFormula(expr, names.keys());
  if (!chk.ok) return fail(/unknown name|not allowed/.test(chk.error) ? "#NAME?" : "#VALUE!", chk.error);

  const order = [...names.keys()];
  const cells = order.map((k, i) => ({ a: `A${i + 1}`, t: "number", v: names.get(k) }));
  const parts = chk.toks.map((t) => {
    switch (t.t) {
      case "num": return String(t.v);
      case "name": return `$A$${order.indexOf(t.s.toLowerCase()) + 1}`;
      case "func": return t.s.toUpperCase();
      case "op": return t.s;
      case "open": return "(";
      case "close": return ")";
      default: return ",";
    }
  });
  cells.push({ a: "C1", t: "number", v: 0, f: parts.join("") });
  let res;
  try {
    const graph = buildGraph({
      sheets: [{ name: "S", hidden: false, range: `A1:C${Math.max(1, order.length)}`, cells, merges: [], tables: [] }],
      names: [],
    });
    res = recalc(graph, { budget: { maxRangeCells: 1000, maxReads: 20000, maxMs: 200 } });
  } catch {
    return fail("#VALUE!");
  }
  if (res.budgetExceeded) return fail("#NUM!", "formula too expensive");
  const cell = res.values["S!C1"];
  if (!cell) return fail("#VALUE!");
  if (cell.t === "error") return fail(String(cell.v));
  if (cell.t !== "number" || !Number.isFinite(cell.v)) return fail("#VALUE!");
  return { ok: true, value: cell.v };
}
