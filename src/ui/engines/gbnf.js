// JSON Schema -> GBNF (llama.cpp grammar), for the wllama engine (T2), so Generative UI keeps
// constrained output where there is no WebGPU/xgrammar.
//
// Covers the subset pocagi's schemas use (catalog.replySchema / wrappedReplySchema, tool
// parameters): type (incl. a list of types), properties, required, additionalProperties,
// const, enum, anyOf/oneOf, $ref to #/$defs or #/definitions, items, prefixItems,
// minItems/maxItems, minLength/maxLength, and {} (any JSON value). Anything else (pattern,
// format, allOf, not, if/then, numeric bounds...) throws UnsupportedSchemaError, so the caller
// can fall back to wllama's own response_format instead of silently loosening the constraint.
//
// Rule names use only letters, digits and '-' (llama.cpp's GBNF rejects '_').
// Object keys come out in `properties` order: required keys always, optional keys each as an
// optional tail in order. Every string the grammar accepts is valid against the schema; it is a
// subset only in key order, which a model following the few-shot examples writes anyway.

export class UnsupportedSchemaError extends Error {
  constructor(what, path) {
    super(`JSON schema feature not supported by the GBNF converter: ${what} at ${path || "#"}`);
    this.name = "UnsupportedSchemaError";
  }
}

const IGNORED = new Set(["$schema", "$id", "title", "description", "$comment", "examples", "default", "$defs", "definitions", "strict"]);
const HANDLED = new Set([
  "type", "properties", "required", "additionalProperties", "const", "enum", "anyOf", "oneOf", "$ref",
  "items", "prefixItems", "minItems", "maxItems", "minLength", "maxLength",
]);

/** A GBNF string literal for `s`. */
export function lit(s) {
  return `"${String(s).replace(/[\\"\n\r\t]/g, (c) => ({ "\\": "\\\\", '"': '\\"', "\n": "\\n", "\r": "\\r", "\t": "\\t" })[c])}"`;
}

const PRIMS = {
  // ws: at most one space. Unbounded whitespace is a known way for a small model to loop.
  ws: `" "?`,
  char: `[^"\\\\\\x7F\\x00-\\x1F] | "\\\\" (["\\\\/bfnrt] | "u" [0-9a-fA-F]{4})`,
  string: `"\\"" char* "\\""`,
  integer: `"-"? ("0" | [1-9] [0-9]{0,15})`,
  number: `"-"? ("0" | [1-9] [0-9]{0,15}) ("." [0-9]{1,16})? ([eE] [-+]? [0-9]{1,3})?`,
  boolean: `"true" | "false"`,
  null: `"null"`,
  value: `object | array | string | number | boolean | null`,
  object: `"{" ws ( string ws ":" ws value ( ws "," ws string ws ":" ws value )* )? ws "}"`,
  array: `"[" ws ( value ( ws "," ws value )* )? ws "]"`,
};
const PRIM_DEPS = {
  string: ["char"],
  value: ["object", "array", "string", "number", "boolean", "null"],
  object: ["ws", "string", "value"],
  array: ["ws", "value"],
};

/**
 * @param {object|string} schema a JSON schema (object or its JSON text)
 * @returns {string} GBNF with a `root` rule
 */
export function schemaToGbnf(schema) {
  const root = typeof schema === "string" ? JSON.parse(schema) : schema;
  const rules = new Map(); // name -> body
  const prims = new Set();
  const refs = new Map(); // "#/$defs/x" -> rule name
  const usePrim = (name) => {
    if (prims.has(name)) return name;
    prims.add(name);
    for (const d of PRIM_DEPS[name] ?? []) usePrim(d);
    return name;
  };
  const taken = new Set(Object.keys(PRIMS).concat("root"));
  const fresh = (hint) => {
    let base = String(hint).replace(/[^A-Za-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase() || "r";
    if (/^[0-9]/.test(base)) base = `r-${base}`;
    let name = base;
    for (let i = 2; taken.has(name); i++) name = `${base}-${i}`;
    taken.add(name);
    return name;
  };

  const resolve = (ref, path) => {
    const m = /^#\/(\$defs|definitions)\/(.+)$/.exec(ref);
    if (!m) throw new UnsupportedSchemaError(`$ref "${ref}"`, path);
    const key = m[2].replace(/~1/g, "/").replace(/~0/g, "~");
    const target = root[m[1]]?.[key];
    if (!target) throw new Error(`$ref "${ref}" at ${path} points at nothing`);
    if (!refs.has(ref)) {
      const name = fresh(key);
      refs.set(ref, name);
      rules.set(name, null); // reserve: recursive refs see the name
      rules.set(name, visit(target, `${ref}`, name));
    }
    return refs.get(ref);
  };

  /** Returns a GBNF expression for `s`. `hint` names any helper rules. */
  function visit(s, path, hint) {
    if (s === true || s === undefined) return usePrim("value");
    if (s === false) throw new UnsupportedSchemaError("false schema", path);
    if (typeof s !== "object" || s === null) throw new Error(`schema at ${path} is not an object`);
    for (const k of Object.keys(s)) {
      if (!HANDLED.has(k) && !IGNORED.has(k)) throw new UnsupportedSchemaError(k, path);
    }
    if (s.$ref) return resolve(s.$ref, path);
    if ("const" in s) return lit(JSON.stringify(s.const));
    if (Array.isArray(s.enum)) {
      if (!s.enum.length) throw new UnsupportedSchemaError("empty enum", path);
      return group(s.enum.map((v) => lit(JSON.stringify(v))));
    }
    const alts = s.anyOf ?? s.oneOf;
    if (Array.isArray(alts)) {
      // oneOf is treated as anyOf: a grammar cannot express "exactly one".
      return group(alts.map((a, i) => named(visit(a, `${path}/${s.anyOf ? "anyOf" : "oneOf"}/${i}`, `${hint}-${i}`), `${hint}-alt`)));
    }
    let type = s.type;
    if (Array.isArray(type)) return group(type.map((t) => visit({ ...s, type: t }, path, `${hint}-${t}`)));
    if (type === undefined) {
      if (s.properties) type = "object";
      else if (s.items !== undefined || s.prefixItems) type = "array";
      else return usePrim("value");
    }
    switch (type) {
      case "string":
        return stringExpr(s, path);
      case "integer":
      case "number":
      case "boolean":
      case "null":
        return usePrim(type);
      case "object":
        return objectExpr(s, path, hint);
      case "array":
        return arrayExpr(s, path, hint);
      default:
        throw new UnsupportedSchemaError(`type "${type}"`, path);
    }
  }

  // Long expressions get their own rule, which keeps the grammar readable and its size linear.
  function named(expr, hint) {
    if (/^[A-Za-z0-9-]+$/.test(expr) || /^"(?:\\.|[^"\\])*"$/.test(expr)) return expr;
    const name = fresh(hint);
    rules.set(name, expr);
    return name;
  }

  function stringExpr(s, path) {
    const min = s.minLength ?? 0;
    const max = s.maxLength;
    if (!Number.isInteger(min) || min < 0 || (max !== undefined && (!Number.isInteger(max) || max < min))) {
      throw new Error(`bad minLength/maxLength at ${path}`);
    }
    if (min === 0 && max === undefined) return usePrim("string");
    usePrim("char");
    const rep = max === undefined ? `{${min},}` : min === max ? `{${min}}` : `{${min},${max}}`;
    return `"\\"" char${rep} "\\""`;
  }

  function objectExpr(s, path, hint) {
    const props = s.properties ?? {};
    const keys = Object.keys(props);
    if (!keys.length) {
      if (s.additionalProperties === false) return `"{" ws "}"`;
      return usePrim("object");
    }
    if (s.additionalProperties !== undefined && s.additionalProperties !== false) {
      throw new UnsupportedSchemaError("additionalProperties other than false next to properties", path);
    }
    usePrim("ws");
    const req = new Set(s.required ?? []);
    for (const r of req) if (!(r in props)) throw new Error(`required "${r}" has no property at ${path}`);
    const kv = (k) => `${lit(JSON.stringify(k))} ws ":" ws ${named(visit(props[k], `${path}/properties/${k}`, `${hint}-${k}`), `${hint}-${k}`)}`;
    const required = keys.filter((k) => req.has(k));
    const optional = keys.filter((k) => !req.has(k));
    // Required keys in order; then each optional key as an optional piece, in order.
    // With no required key, the first present optional key carries no leading comma.
    let body;
    if (required.length) {
      body = required.map(kv).join(` ws "," ws `) + optional.map((k) => ` ( ws "," ws ${kv(k)} )?`).join("");
    } else {
      // ( k1 rest1 | k2 rest2 | ... )?  where rest_i is the optional tail after key i.
      const tail = (i) => optional.slice(i + 1).map((k) => ` ( ws "," ws ${kv(k)} )?`).join("");
      body = `( ${optional.map((k, i) => `${kv(k)}${tail(i)}`).join(" | ")} )?`;
    }
    return `"{" ws ${body} ws "}"`;
  }

  function arrayExpr(s, path, hint) {
    usePrim("ws");
    const prefix = (s.prefixItems ?? []).map((p, i) => named(visit(p, `${path}/prefixItems/${i}`, `${hint}-p${i}`), `${hint}-p${i}`));
    const extra = s.items === false ? null : s.items === undefined && s.prefixItems ? usePrim("value") : named(visit(s.items, `${path}/items`, `${hint}-item`), `${hint}-item`);
    const min = s.minItems ?? 0;
    const max = s.maxItems;
    if (max !== undefined && max < min) throw new Error(`maxItems < minItems at ${path}`);
    // Elements in order: prefix[0..], then `extra` repeated. Element i is required when i < min.
    const cap = max ?? Infinity;
    const total = extra === null ? Math.min(prefix.length, cap) : cap;
    if (min > total) throw new Error(`minItems ${min} cannot be met at ${path}`);
    const el = (i) => (i < prefix.length ? prefix[i] : extra);
    // Build from the end: seq(i) = elements i.. with their leading commas.
    // Explicit elements: all prefix items, plus extras up to `min`. Then a counted tail of extras.
    const explicit = Math.min(Math.max(prefix.length, min), total);
    const tailMax = total === Infinity ? Infinity : total - explicit;
    const sep = `ws "," ws`;
    let tail = "";
    if (extra !== null && tailMax > 0) {
      const rep = tailMax === Infinity ? "*" : `{0,${tailMax}}`;
      tail = ` ( ${sep} ${extra} )${rep}`;
    }
    // seq from index i: element i (with comma unless i==0) then the rest; optional when i >= min.
    let rest = tail;
    for (let i = explicit - 1; i >= 0; i--) {
      const piece = `${i === 0 ? "" : `${sep} `}${el(i)}${rest}`;
      rest = i >= min ? ` ( ${piece} )?` : ` ${piece}`;
      if (i === 0) rest = rest.trimStart();
    }
    let inner = rest;
    if (explicit === 0) {
      // Only extras (no prefix, min 0): ( extra ( , extra ){0,max-1} )?
      if (extra === null || total === 0) inner = "";
      else {
        const rep = total === Infinity ? "*" : `{0,${total - 1}}`;
        inner = `( ${extra} ( ${sep} ${extra} )${rep} )?`;
      }
    }
    return `"[" ws ${inner}${inner ? " " : ""}ws "]"`;
  }

  function group(exprs) {
    return exprs.length === 1 ? exprs[0] : `( ${exprs.join(" | ")} )`;
  }

  const rootExpr = visit(root, "#", "root");
  const out = [`root ::= ${rootExpr}`];
  for (const [name, body] of rules) out.push(`${name} ::= ${body}`);
  for (const p of Object.keys(PRIMS)) if (prims.has(p)) out.push(`${p} ::= ${PRIMS[p]}`);
  return out.join("\n");
}

// ----------------------------------------------------------------------------
// A small GBNF matcher, so the tests (and the validator harness) can check that a grammar
// accepts a string without llama.cpp. Backtracking over the parsed grammar; fine for the
// sizes the tests use, not meant for production decoding.

/** Parse GBNF into { rules: Map<name, alt[]> } where alt = item[] and item = {kind,...,min,max}. */
export function parseGbnf(src) {
  const rules = new Map();
  let i = 0;
  const s = String(src);
  const skip = () => {
    for (;;) {
      while (i < s.length && /[ \t\r\n]/.test(s[i])) i++;
      if (s[i] === "#") {
        while (i < s.length && s[i] !== "\n") i++;
        continue;
      }
      return;
    }
  };
  const name = () => {
    const m = /^[A-Za-z0-9-]+/.exec(s.slice(i));
    if (!m) throw new Error(`GBNF: expected a rule name at ${i}: ${s.slice(i, i + 20)}`);
    i += m[0].length;
    return m[0];
  };
  const esc = () => {
    const c = s[i++];
    if (c === "x") { const h = s.slice(i, i + 2); i += 2; return String.fromCharCode(parseInt(h, 16)); }
    if (c === "u") { const h = s.slice(i, i + 4); i += 4; return String.fromCharCode(parseInt(h, 16)); }
    return { n: "\n", r: "\r", t: "\t", "\\": "\\", '"': '"', "[": "[", "]": "]", "-": "-" }[c] ?? c;
  };
  const atom = () => {
    skip();
    const c = s[i];
    if (c === '"') {
      i++;
      let t = "";
      while (s[i] !== '"') {
        if (i >= s.length) throw new Error("GBNF: unterminated string");
        if (s[i] === "\\") { i++; t += esc(); } else t += s[i++];
      }
      i++;
      return { kind: "lit", text: t };
    }
    if (c === "[") {
      i++;
      const neg = s[i] === "^";
      if (neg) i++;
      const ranges = [];
      while (s[i] !== "]") {
        if (i >= s.length) throw new Error("GBNF: unterminated class");
        let a = s[i] === "\\" ? (i++, esc()) : s[i++];
        let b = a;
        if (s[i] === "-" && s[i + 1] !== "]") { i++; b = s[i] === "\\" ? (i++, esc()) : s[i++]; }
        ranges.push([a.charCodeAt(0), b.charCodeAt(0)]);
      }
      i++;
      return { kind: "class", neg, ranges };
    }
    if (c === "(") {
      i++;
      const alts = alternatives();
      skip();
      if (s[i++] !== ")") throw new Error("GBNF: expected )");
      return { kind: "group", alts };
    }
    return { kind: "ref", name: name() };
  };
  const quant = (a) => {
    const c = s[i];
    if (c === "*") { i++; return { ...a, min: 0, max: Infinity }; }
    if (c === "+") { i++; return { ...a, min: 1, max: Infinity }; }
    if (c === "?") { i++; return { ...a, min: 0, max: 1 }; }
    if (c === "{") {
      const m = /^\{(\d+)(,(\d*))?\}/.exec(s.slice(i));
      if (!m) throw new Error("GBNF: bad {}");
      i += m[0].length;
      return { ...a, min: +m[1], max: m[2] ? (m[3] === "" ? Infinity : +m[3]) : +m[1] };
    }
    return { ...a, min: 1, max: 1 };
  };
  const sequence = () => {
    const items = [];
    for (;;) {
      skip();
      const c = s[i];
      if (c === undefined || c === "|" || c === ")") return items;
      // a new rule starts: name followed by ::=
      if (/^[A-Za-z0-9-]+\s*::=/.test(s.slice(i))) return items;
      items.push(quant(atom()));
    }
  };
  function alternatives() {
    const alts = [sequence()];
    for (;;) {
      skip();
      if (s[i] !== "|") return alts;
      i++;
      alts.push(sequence());
    }
  }
  for (;;) {
    skip();
    if (i >= s.length) break;
    const n = name();
    skip();
    if (s.slice(i, i + 3) !== "::=") throw new Error(`GBNF: expected ::= after ${n}`);
    i += 3;
    rules.set(n, alternatives());
  }
  for (const alts of rules.values()) {
    const check = (it) => {
      if (it.kind === "ref" && !rules.has(it.name)) throw new Error(`GBNF: undefined rule "${it.name}"`);
      if (it.kind === "group") it.alts.forEach((a) => a.forEach(check));
    };
    alts.forEach((a) => a.forEach(check));
  }
  if (!rules.has("root")) throw new Error("GBNF: no root rule");
  return { rules };
}

/** Does `text` match the grammar's root, in full? */
export function gbnfAccepts(grammar, text) {
  const { rules } = typeof grammar === "string" ? parseGbnf(grammar) : grammar;
  const memo = new Map();
  // Returns the set of end positions reachable matching `alts` from pos.
  const matchAlts = (alts, pos) => {
    const ends = new Set();
    for (const seq of alts) for (const e of matchSeq(seq, 0, pos)) ends.add(e);
    return ends;
  };
  const matchSeq = (seq, k, pos) => {
    if (k === seq.length) return new Set([pos]);
    const out = new Set();
    for (const e of matchRep(seq[k], pos)) for (const f of matchSeq(seq, k + 1, e)) out.add(f);
    return out;
  };
  const matchOnce = (it, pos) => {
    if (it.kind === "lit") return text.startsWith(it.text, pos) ? new Set([pos + it.text.length]) : new Set();
    if (it.kind === "class") {
      if (pos >= text.length) return new Set();
      const c = text.charCodeAt(pos);
      const inR = it.ranges.some(([a, b]) => c >= a && c <= b);
      return inR !== it.neg ? new Set([pos + 1]) : new Set();
    }
    if (it.kind === "group") return matchAlts(it.alts, pos);
    const key = `${it.name}@${pos}`;
    if (memo.has(key)) return memo.get(key);
    memo.set(key, new Set()); // left recursion guard
    const r = matchAlts(rules.get(it.name), pos);
    memo.set(key, r);
    return r;
  };
  const matchRep = (it, pos) => {
    let frontier = new Set([pos]);
    const out = new Set(it.min === 0 ? [pos] : []);
    for (let n = 1; n <= it.max && frontier.size; n++) {
      const next = new Set();
      for (const p of frontier) for (const e of matchOnce(it, p)) if (e !== p || n === 1) next.add(e);
      if (n >= it.min) for (const e of next) out.add(e);
      // Stop when no progress (an item that matched empty).
      const progressed = [...next].filter((e) => !frontier.has(e));
      if (!progressed.length) break;
      frontier = new Set(progressed);
    }
    return out;
  };
  return matchAlts(rules.get("root"), 0).has(text.length);
}
