// Strict JSON parsing for shares: rejects duplicate object keys (JSON.parse silently keeps the last one, which
// would let two readers disagree about what was signed) and enforces a nesting limit.

export function parseStrictJson(text, maxDepth = 32) {
  let i = 0;
  const fail = (m) => { throw new Error(`json: ${m} at ${i}`); };
  const ws = () => { while (i < text.length && " \t\n\r".includes(text[i])) i++; };
  const value = (depth) => {
    if (depth > maxDepth) fail("too deep");
    ws();
    const c = text[i];
    if (c === "{") {
      i++;
      const o = Object.create(null);
      ws();
      if (text[i] === "}") { i++; return fromNull(o); }
      for (;;) {
        ws();
        if (text[i] !== '"') fail("key expected");
        const k = string();
        if (k in o) fail(`duplicate key ${JSON.stringify(k)}`);
        ws();
        if (text[i++] !== ":") fail("colon expected");
        o[k] = value(depth + 1);
        ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i++] === "}") return fromNull(o);
        fail("bad object");
      }
    }
    if (c === "[") {
      i++;
      const a = [];
      ws();
      if (text[i] === "]") { i++; return a; }
      for (;;) {
        a.push(value(depth + 1));
        ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i++] === "]") return a;
        fail("bad array");
      }
    }
    if (c === '"') return string();
    const m = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(i, i + 40));
    if (!m) fail("unexpected token");
    i += m[0].length;
    return JSON.parse(m[0]);
  };
  const string = () => {
    const start = i++;
    while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
    if (text[i] !== '"') fail("unterminated string");
    i++;
    return JSON.parse(text.slice(start, i));
  };
  // plain objects (with Object.prototype) so callers and canon treat them like JSON.parse output
  const fromNull = (o) => Object.defineProperties({}, Object.fromEntries(Object.keys(o).map((k) => [k, { value: o[k], enumerable: true, writable: true, configurable: true }])));
  const v = value(0);
  ws();
  if (i !== text.length) fail("trailing data");
  return v;
}
