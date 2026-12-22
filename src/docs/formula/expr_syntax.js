// Pure half of the widget-formula evaluator (A6): tokenizer, syntax check and
// input-name rules. No engine import, so `src/ui/deterministic.js` can validate
// formulas without loading fast-formula-parser. The Rust viewer
// (`ui_nodes/formula.rs`) implements the SAME rules; the shared golden cases
// live in test/fixtures/ui_formula_cases.json.
//
// A widget formula is a small subset of the spreadsheet language: numbers, `%`,
// `+ - * / ^`, comparisons, parentheses, a whitelist of functions, and names of
// other widgets (slider / number labels, slugged). No strings, no cell
// references, no sheet names, no volatile or external functions.

export const MAX_FORMULA_LEN = 200;
export const MAX_DEPTH = 8;
export const MAX_TOKENS = 120;

/** Functions a widget formula may call (all implemented by the engine and by Rust). */
export const FORMULA_FUNCTIONS = Object.freeze({
  PMT: [3, 5], FV: [3, 5], PV: [3, 5], NPER: [3, 5],
  SUM: [1, 8], AVERAGE: [1, 8], MIN: [1, 8], MAX: [1, 8],
  ABS: [1, 1], ROUND: [2, 2], SQRT: [1, 1], POWER: [2, 2], EXP: [1, 1], LN: [1, 1], MOD: [2, 2],
  IF: [3, 3],
});

/** @returns {{toks: object[]}|{error: string}} */
export function tokenize(src) {
  const toks = [];
  const n = src.length;
  let i = 0;
  while (i < n) {
    const ch = src[i];
    if (ch === " " || ch === "\t") { i++; continue; }
    if ((ch >= "0" && ch <= "9") || (ch === "." && src[i + 1] >= "0" && src[i + 1] <= "9")) {
      let j = i;
      while (src[j] >= "0" && src[j] <= "9") j++;
      if (src[j] === ".") { j++; while (src[j] >= "0" && src[j] <= "9") j++; }
      toks.push({ t: "num", v: Number(src.slice(i, j)) });
      i = j;
      continue;
    }
    if ((ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "_") {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_]/.test(src[j])) j++;
      const s = src.slice(i, j);
      let k = j;
      while (src[k] === " ") k++;
      toks.push({ t: src[k] === "(" ? "func" : "name", s });
      i = j;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (two === "<=" || two === ">=" || two === "<>") { toks.push({ t: "op", s: two }); i += 2; continue; }
    if ("+-*/^%<>=".includes(ch)) { toks.push({ t: "op", s: ch }); i++; continue; }
    if (ch === "(") { toks.push({ t: "open" }); i++; continue; }
    if (ch === ")") { toks.push({ t: "close" }); i++; continue; }
    if (ch === ",") { toks.push({ t: "comma" }); i++; continue; }
    return { error: `unexpected character '${ch}'` };
  }
  if (toks.length > MAX_TOKENS) return { error: "formula too long" };
  return { toks };
}

/** Recursive-descent syntax check with the same precedence the evaluators use. */
function checkSyntax(toks, names) {
  let p = 0;
  let depth = 0;
  const peek = () => toks[p];
  const fail = (m) => { throw new Error(m); };
  const isOp = (t, set) => t && t.t === "op" && set.includes(t.s);
  function cmp() {
    let ok = add();
    while (isOp(peek(), ["<", ">", "=", "<=", ">=", "<>"])) { p++; ok = add(); }
    return ok;
  }
  function add() {
    mul();
    while (isOp(peek(), ["+", "-"])) { p++; mul(); }
  }
  function mul() {
    pow();
    while (isOp(peek(), ["*", "/"])) { p++; pow(); }
  }
  function pow() {
    unary();
    while (isOp(peek(), ["^"])) { p++; unary(); }
  }
  function unary() {
    if (isOp(peek(), ["-", "+"])) { p++; if (++depth > MAX_DEPTH) fail("formula nested too deeply"); unary(); depth--; return; }
    postfix();
  }
  function postfix() {
    atom();
    while (isOp(peek(), ["%"])) p++;
  }
  function atom() {
    const t = peek();
    if (!t) fail("formula ends early");
    p++;
    if (t.t === "num") return;
    if (t.t === "name") {
      if (!names.has(t.s.toLowerCase())) fail(`unknown name ${t.s}`);
      return;
    }
    if (t.t === "open") {
      if (++depth > MAX_DEPTH) fail("formula nested too deeply");
      cmp();
      if (peek()?.t !== "close") fail("missing )");
      p++;
      depth--;
      return;
    }
    if (t.t === "func") {
      const name = t.s.toUpperCase();
      const arity = FORMULA_FUNCTIONS[name];
      if (!arity) fail(`function ${name} not allowed`);
      if (peek()?.t !== "open") fail("missing (");
      p++;
      if (++depth > MAX_DEPTH) fail("formula nested too deeply");
      let count = 0;
      if (peek()?.t !== "close") {
        for (;;) {
          cmp();
          count++;
          if (peek()?.t === "comma") { p++; continue; }
          break;
        }
      }
      if (peek()?.t !== "close") fail("missing )");
      p++;
      depth--;
      if (count < arity[0] || count > arity[1]) fail(`${name} takes ${arity[0]}..${arity[1]} arguments`);
      return;
    }
    fail("unexpected token");
  }
  cmp();
  if (p < toks.length) fail("unexpected token after the formula");
}

/**
 * Check one widget formula against the declared input names.
 * @param {string} formula with or without a leading "="
 * @param {Iterable<string>} names declared input names (case-sensitive, already slugged)
 * @returns {{ok: true, toks: object[]}|{ok: false, error: string}}
 */
export function checkFormula(formula, names) {
  if (typeof formula !== "string") return { ok: false, error: "not text" };
  let src = formula.trim();
  if (src.startsWith("=")) src = src.slice(1);
  if (!src.trim()) return { ok: false, error: "empty formula" };
  if (formula.trim().length > MAX_FORMULA_LEN) return { ok: false, error: "formula too long" };
  const lex = tokenize(src);
  if (lex.error) return { ok: false, error: lex.error };
  try {
    checkSyntax(lex.toks, names instanceof Set ? names : new Set(names));
  } catch (e) {
    return { ok: false, error: e.message };
  }
  return { ok: true, toks: lex.toks };
}

/** "Interest rate (%)" -> "interest_rate". ASCII only; empty when nothing usable. */
export function slugName(label) {
  let s = String(label ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  if (/^[0-9]/.test(s)) s = `_${s}`;
  return s;
}

/**
 * Input names of a node tree, in document order: slider and number labels,
 * slugged; a repeated slug gets `_2`, `_3`. Section children count.
 * @returns {Map<string, object>} name -> node
 */
export function inputVars(nodes) {
  const out = new Map();
  const visit = (n) => {
    if (!n || typeof n !== "object") return;
    if (n.type === "section" && Array.isArray(n.children)) { n.children.forEach(visit); return; }
    if (n.type !== "slider" && n.type !== "number") return;
    const base = slugName(n.label);
    if (!base) return;
    let name = base;
    for (let k = 2; out.has(name); k++) name = `${base}_${k}`;
    out.set(name, n);
  };
  nodes.forEach(visit);
  return out;
}
