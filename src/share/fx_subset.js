// "fx-subset/1": the small spreadsheet evaluator that ships inside a Live app export (spec A2 section 7).
// createFx() is ONE self-contained function with no outside references, so the exported HTML embeds its source
// (createFx.toString()) and the tests run the very same code. No eval, no new Function, no network, no clock, no
// randomness. Numbers and booleans only (a text cell or a text literal is refused when the app is built).
//
//   const fx = createFx();
//   const m = fx.model({ "S1!B2": 0.09, "S1!B4": "=-PMT(B2/12,B3,B1)", ... });   // cells: number | boolean | "=formula"
//   m.calc({ "S1!B2": 0.08 })  ->  { "S1!B4": 51234.5, ... }  (errors are {e:"#DIV/0!"})
//   fx.functionsIn("=-PMT(B2/12,B3,B1)") -> ["PMT"]  (throws on syntax the subset does not support)
//
// Same precedence as Excel (and the widget checker in formula/expr_syntax.js): comparison < + - < * / < ^ < % <
// prefix minus binds tighter than ^ (-2^2 = 4). A range may only appear as an argument of a function that takes lists.
export function createFx() {
  var NAMES = ["PMT", "FV", "PV", "NPER", "SUM", "AVERAGE", "MIN", "MAX", "COUNT", "ABS", "ROUND", "ROUNDUP", "ROUNDDOWN", "INT",
    "SQRT", "POWER", "EXP", "LN", "LOG10", "MOD", "IF", "AND", "OR", "NOT", "IFERROR"];
  var LISTY = { SUM: 1, AVERAGE: 1, MIN: 1, MAX: 1, COUNT: 1, AND: 1, OR: 1 };
  var ERR = function (e) { return { e: e }; };
  var isErr = function (v) { return v !== null && typeof v === "object" && !Array.isArray(v) && typeof v.e === "string"; };
  var colNum = function (s) { var n = 0; for (var i = 0; i < s.length; i++) n = n * 26 + (s.charCodeAt(i) - 64); return n; };
  var colStr = function (n) { var s = ""; while (n > 0) { var m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); } return s; };
  var MAXRANGE = 400;

  function tokenize(src) {
    var toks = [], i = 0, n = src.length, m;
    while (i < n) {
      var ch = src[i];
      if (ch === " " || ch === "\t") { i++; continue; }
      var rest = src.slice(i);
      if ((m = /^(?:\d+\.?\d*|\.\d+)/.exec(rest))) { toks.push({ t: "num", v: Number(m[0]) }); i += m[0].length; continue; }
      if ((m = /^(?:'((?:[^']|'')+)'|([A-Za-z_][A-Za-z0-9_.]*))!\$?([A-Za-z]{1,3})\$?(\d+)(?::\$?([A-Za-z]{1,3})\$?(\d+))?/.exec(rest))) {
        toks.push({ t: "ref", sheet: m[1] !== undefined ? m[1].replace(/''/g, "'") : m[2], c1: colNum(m[3].toUpperCase()), r1: +m[4], c2: m[5] ? colNum(m[5].toUpperCase()) : 0, r2: m[6] ? +m[6] : 0 });
        i += m[0].length; continue;
      }
      if ((m = /^\$?([A-Za-z]{1,3})\$?(\d+)(?::\$?([A-Za-z]{1,3})\$?(\d+))?(?![A-Za-z0-9_(])/.exec(rest))) {
        toks.push({ t: "ref", sheet: null, c1: colNum(m[1].toUpperCase()), r1: +m[2], c2: m[3] ? colNum(m[3].toUpperCase()) : 0, r2: m[4] ? +m[4] : 0 });
        i += m[0].length; continue;
      }
      if ((m = /^[A-Za-z_][A-Za-z0-9_.]*/.exec(rest))) {
        var w = m[0], k = i + w.length;
        while (src[k] === " ") k++;
        if (src[k] === "(") toks.push({ t: "func", s: w.toUpperCase() });
        else if (/^(TRUE|FALSE)$/i.test(w)) toks.push({ t: "num", v: /^t/i.test(w) ? true : false });
        else throw new Error("unsupported name " + w);
        i += w.length; continue;
      }
      var two = src.slice(i, i + 2);
      if (two === "<=" || two === ">=" || two === "<>") { toks.push({ t: "op", s: two }); i += 2; continue; }
      if ("+-*/^%<>=".indexOf(ch) >= 0) { toks.push({ t: "op", s: ch }); i++; continue; }
      if (ch === "(") { toks.push({ t: "open" }); i++; continue; }
      if (ch === ")") { toks.push({ t: "close" }); i++; continue; }
      if (ch === ",") { toks.push({ t: "comma" }); i++; continue; }
      throw new Error("unsupported character " + ch);
    }
    return toks;
  }

  // parse -> AST. node = {k:"num",v} | {k:"ref",...} | {k:"un",op,a} | {k:"bin",op,a,b} | {k:"pct",a} | {k:"fn",name,args}
  function parse(src) {
    var toks = tokenize(src), p = 0, funcs = [], depth = 0;
    var peek = function () { return toks[p]; };
    var isOp = function (t, set) { return t && t.t === "op" && set.indexOf(t.s) >= 0; };
    var enter = function () { if (++depth > 40) throw new Error("nested too deeply"); };
    function cmp() { var a = add(); while (isOp(peek(), ["<", ">", "=", "<=", ">=", "<>"])) { var o = toks[p++].s; a = { k: "bin", op: o, a: a, b: add() }; } return a; }
    function add() { var a = mul(); while (isOp(peek(), ["+", "-"])) { var o = toks[p++].s; a = { k: "bin", op: o, a: a, b: mul() }; } return a; }
    function mul() { var a = pow(); while (isOp(peek(), ["*", "/"])) { var o = toks[p++].s; a = { k: "bin", op: o, a: a, b: pow() }; } return a; }
    function pow() { var a = unary(); while (isOp(peek(), ["^"])) { p++; a = { k: "bin", op: "^", a: a, b: unary() }; } return a; }
    function unary() {
      if (isOp(peek(), ["-", "+"])) { var o = toks[p++].s; enter(); var a = unary(); depth--; return o === "-" ? { k: "un", a: a } : a; }
      var x = atom();
      while (isOp(peek(), ["%"])) { p++; x = { k: "pct", a: x }; }
      return x;
    }
    function atom() {
      var t = toks[p++];
      if (!t) throw new Error("formula ends early");
      if (t.t === "num") return { k: "num", v: t.v };
      if (t.t === "ref") return { k: "ref", sheet: t.sheet, c1: t.c1, r1: t.r1, c2: t.c2, r2: t.r2 };
      if (t.t === "open") { enter(); var e = cmp(); if (!toks[p] || toks[p].t !== "close") throw new Error("missing )"); p++; depth--; return e; }
      if (t.t === "func") {
        if (NAMES.indexOf(t.s) < 0) throw new Error("function " + t.s + " is not supported");
        if (!toks[p] || toks[p].t !== "open") throw new Error("missing (");
        p++; enter();
        var args = [];
        if (toks[p] && toks[p].t !== "close") for (;;) { args.push(cmp()); if (toks[p] && toks[p].t === "comma") { p++; continue; } break; }
        if (!toks[p] || toks[p].t !== "close") throw new Error("missing )");
        p++; depth--;
        if (funcs.indexOf(t.s) < 0) funcs.push(t.s);
        return { k: "fn", name: t.s, args: args };
      }
      throw new Error("unexpected token");
    }
    var tree = cmp();
    if (p < toks.length) throw new Error("unexpected token after the formula");
    return { tree: tree, funcs: funcs };
  }

  var strip = function (f) { f = String(f).trim(); return f.charAt(0) === "=" ? f.slice(1) : f; };

  // ---- Excel-compatible financial functions
  function pmt(r, n, pv, fv, ty) {
    if (n === 0) return ERR("#NUM!");
    if (r === 0) return -(pv + fv) / n;
    var g = Math.pow(1 + r, n);
    return -(pv * g + fv) * r / ((1 + r * ty) * (g - 1));
  }
  function fvf(r, n, pm, pv, ty) { if (r === 0) return -(pv + pm * n); var g = Math.pow(1 + r, n); return -(pv * g + pm * (1 + r * ty) * (g - 1) / r); }
  function pvf(r, n, pm, fv, ty) { if (r === 0) return -(fv + pm * n); var g = Math.pow(1 + r, n); return -(fv + pm * (1 + r * ty) * (g - 1) / r) / g; }
  function nper(r, pm, pv, fv, ty) {
    if (r === 0) return pm === 0 ? ERR("#NUM!") : -(pv + fv) / pm;
    var a = pm * (1 + r * ty) - fv * r, b = pm * (1 + r * ty) + pv * r;
    if (b === 0 || a / b <= 0) return ERR("#NUM!");
    return Math.log(a / b) / Math.log(1 + r);
  }
  function roundTo(x, d, mode) {
    var f = Math.pow(10, d), y = Math.abs(x) * f;
    var e = Math.abs(y) * 1e-15 * 4; // absorb binary noise like 1.005 * 100 = 100.49999999999999
    var z = mode === "up" ? Math.ceil(y - e) : mode === "down" ? Math.floor(y + e) : Math.floor(y + 0.5 + e);
    return (x < 0 ? -z : z) / f;
  }

  function evaluate(node, env) {
    switch (node.k) {
      case "num": return node.v;
      case "ref": {
        if (node.c2) return ERR("#VALUE!"); // a range outside a list function
        return env.cell(node.sheet, node.c1, node.r1);
      }
      case "un": { var a = num(evaluate(node.a, env)); return isErr(a) ? a : -a; }
      case "pct": { var b = num(evaluate(node.a, env)); return isErr(b) ? b : b / 100; }
      case "bin": {
        var l = evaluate(node.a, env), r = evaluate(node.b, env);
        if (isErr(l)) return l;
        if (isErr(r)) return r;
        if (node.op === "=" || node.op === "<>" || node.op === "<" || node.op === ">" || node.op === "<=" || node.op === ">=") {
          var x = l === null ? 0 : l, y = r === null ? 0 : r;
          if (typeof x === "boolean") x = +x; // numbers only in the subset: TRUE = 1 for comparisons too
          if (typeof y === "boolean") y = +y;
          return node.op === "=" ? x === y : node.op === "<>" ? x !== y : node.op === "<" ? x < y : node.op === ">" ? x > y : node.op === "<=" ? x <= y : x >= y;
        }
        var p = num(l), q = num(r);
        if (isErr(p)) return p;
        if (isErr(q)) return q;
        if (node.op === "+") return p + q;
        if (node.op === "-") return p - q;
        if (node.op === "*") return p * q;
        if (node.op === "/") return q === 0 ? ERR("#DIV/0!") : p / q;
        var pw = Math.pow(p, q);
        return Number.isFinite(pw) ? pw : (p === 0 && q < 0 ? ERR("#DIV/0!") : ERR("#NUM!"));
      }
      case "fn": return call(node, env);
    }
    return ERR("#VALUE!");
  }
  function num(v) {
    if (isErr(v)) return v;
    if (v === null) return 0;
    if (typeof v === "boolean") return v ? 1 : 0;
    return typeof v === "number" && Number.isFinite(v) ? v : ERR("#NUM!");
  }
  function list(args, env) { // flatten ranges and scalars to numbers; blanks in ranges are skipped, errors win
    var out = [];
    for (var i = 0; i < args.length; i++) {
      var a = args[i];
      if (a.k === "ref" && a.c2) {
        var vs = env.range(a);
        if (isErr(vs)) return vs;
        for (var j = 0; j < vs.length; j++) { if (isErr(vs[j])) return vs[j]; if (typeof vs[j] === "number") out.push(vs[j]); }
      } else {
        var v = evaluate(a, env);
        if (isErr(v)) return v;
        var nv = num(v);
        if (isErr(nv)) return nv;
        out.push(nv);
      }
    }
    return out;
  }
  function call(node, env) {
    var name = node.name, args = node.args, n = args.length;
    if (name === "IF") {
      if (n < 2 || n > 3) return ERR("#VALUE!");
      var c = evaluate(args[0], env);
      if (isErr(c)) return c;
      var t = num(c);
      if (isErr(t)) return t;
      return t !== 0 ? evaluate(args[1], env) : n === 3 ? evaluate(args[2], env) : false;
    }
    if (name === "IFERROR") {
      if (n !== 2) return ERR("#VALUE!");
      var v0 = evaluate(args[0], env);
      return isErr(v0) ? evaluate(args[1], env) : v0;
    }
    if (LISTY[name]) {
      var xs = list(args, env);
      if (isErr(xs)) return xs;
      var i;
      switch (name) {
        case "SUM": { var s = 0; for (i = 0; i < xs.length; i++) s += xs[i]; return s; }
        case "AVERAGE": { if (!xs.length) return ERR("#DIV/0!"); var t2 = 0; for (i = 0; i < xs.length; i++) t2 += xs[i]; return t2 / xs.length; }
        case "MIN": return xs.length ? Math.min.apply(null, xs) : 0;
        case "MAX": return xs.length ? Math.max.apply(null, xs) : 0;
        case "COUNT": return xs.length;
        case "AND": { if (!xs.length) return ERR("#VALUE!"); for (i = 0; i < xs.length; i++) if (xs[i] === 0) return false; return true; }
        case "OR": { if (!xs.length) return ERR("#VALUE!"); for (i = 0; i < xs.length; i++) if (xs[i] !== 0) return true; return false; }
      }
    }
    var a = [];
    for (var k = 0; k < n; k++) { var v = num(evaluate(args[k], env)); if (isErr(v)) return v; a.push(v); }
    var need = function (lo, hi) { return n >= lo && n <= hi; };
    switch (name) {
      case "PMT": return need(3, 5) ? pmt(a[0], a[1], a[2], a[3] || 0, a[4] ? 1 : 0) : ERR("#VALUE!");
      case "FV": return need(3, 5) ? fvf(a[0], a[1], a[2], a[3] || 0, a[4] ? 1 : 0) : ERR("#VALUE!");
      case "PV": return need(3, 5) ? pvf(a[0], a[1], a[2], a[3] || 0, a[4] ? 1 : 0) : ERR("#VALUE!");
      case "NPER": return need(3, 5) ? nper(a[0], a[1], a[2], a[3] || 0, a[4] ? 1 : 0) : ERR("#VALUE!");
      case "ABS": return need(1, 1) ? Math.abs(a[0]) : ERR("#VALUE!");
      case "ROUND": return need(2, 2) ? roundTo(a[0], Math.trunc(a[1]), "half") : ERR("#VALUE!");
      case "ROUNDUP": return need(2, 2) ? roundTo(a[0], Math.trunc(a[1]), "up") : ERR("#VALUE!");
      case "ROUNDDOWN": return need(2, 2) ? roundTo(a[0], Math.trunc(a[1]), "down") : ERR("#VALUE!");
      case "INT": return need(1, 1) ? Math.floor(a[0]) : ERR("#VALUE!");
      case "SQRT": return need(1, 1) ? (a[0] < 0 ? ERR("#NUM!") : Math.sqrt(a[0])) : ERR("#VALUE!");
      case "POWER": { if (!need(2, 2)) return ERR("#VALUE!"); var pw = Math.pow(a[0], a[1]); return Number.isFinite(pw) ? pw : (a[0] === 0 && a[1] < 0 ? ERR("#DIV/0!") : ERR("#NUM!")); }
      case "EXP": return need(1, 1) ? Math.exp(a[0]) : ERR("#VALUE!");
      case "LN": return need(1, 1) ? (a[0] <= 0 ? ERR("#NUM!") : Math.log(a[0])) : ERR("#VALUE!");
      case "LOG10": return need(1, 1) ? (a[0] <= 0 ? ERR("#NUM!") : Math.log10(a[0])) : ERR("#VALUE!");
      case "MOD": { if (!need(2, 2)) return ERR("#VALUE!"); if (a[1] === 0) return ERR("#DIV/0!"); var m = a[0] - a[1] * Math.floor(a[0] / a[1]); return m; }
      case "NOT": return need(1, 1) ? a[0] === 0 : ERR("#VALUE!");
    }
    return ERR("#NAME?");
  }

  return {
    functions: NAMES.slice(),
    colStr: colStr,
    /** Function names a formula calls; throws when the formula is outside the subset. */
    functionsIn: function (f) { return parse(strip(f)).funcs; },
    /** Compile a model from cells ({"Sheet!B2": number|boolean|"=formula"}); throws on an unsupported formula. */
    model: function (cells) {
      var keys = Object.keys(cells), vals = {}, asts = {};
      keys.forEach(function (k) {
        var v = cells[k];
        if (typeof v === "string") {
          if (v.charAt(0) !== "=") throw new Error("text cell " + k);
          asts[k] = parse(v.slice(1)).tree;
        } else if (typeof v === "number" && Number.isFinite(v)) vals[k] = v;
        else if (typeof v === "boolean") vals[k] = v;
        else throw new Error("bad cell " + k);
      });
      return {
        keys: keys,
        calc: function (overrides, want) {
          var memo = {}, busy = {}, ov = overrides || {};
          var get = function (key) {
            if (Object.prototype.hasOwnProperty.call(ov, key)) return ov[key];
            if (Object.prototype.hasOwnProperty.call(memo, key)) return memo[key];
            if (Object.prototype.hasOwnProperty.call(vals, key)) return vals[key];
            var ast = asts[key];
            if (!ast) return null;
            if (busy[key]) return ERR("#CYCLE!");
            busy[key] = 1;
            var sheet = key.slice(0, key.lastIndexOf("!"));
            var r = evaluate(ast, mkEnv(sheet));
            delete busy[key];
            memo[key] = r;
            return r;
          };
          var mkEnv = function (sheet) {
            return {
              cell: function (sh, c, r) { return get((sh === null ? sheet : sh) + "!" + colStr(c) + r); },
              range: function (a) {
                var sh = a.sheet === null ? sheet : a.sheet;
                var c0 = Math.min(a.c1, a.c2), c1 = Math.max(a.c1, a.c2), r0 = Math.min(a.r1, a.r2), r1 = Math.max(a.r1, a.r2);
                if ((c1 - c0 + 1) * (r1 - r0 + 1) > MAXRANGE) return ERR("#VALUE!");
                var out = [];
                for (var rr = r0; rr <= r1; rr++) for (var cc = c0; cc <= c1; cc++) out.push(get(sh + "!" + colStr(cc) + rr));
                return out;
              },
            };
          };
          var out = {};
          (want || keys).forEach(function (k) { if (asts[k] || Object.prototype.hasOwnProperty.call(vals, k)) out[k] = get(k); });
          return out;
        },
      };
    },
  };
}
