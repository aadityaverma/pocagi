import { test } from "node:test";
import assert from "node:assert/strict";
import { schemaToGbnf, parseGbnf, gbnfAccepts, UnsupportedSchemaError, lit } from "../src/ui/engines/gbnf.js";
import { checkSchema } from "../src/mobile/schema_check.js";
import { replySchema, wrappedReplySchema, replyEbnf, EXAMPLES, EXAMPLES_V2, EXAMPLES_VIZ } from "../src/ui/catalog.js";
import { toGbnf } from "../src/ui/engines/openai_compat.js";

const accepts = (schema, value) => gbnfAccepts(schemaToGbnf(schema), JSON.stringify(value));
const acceptsRaw = (schema, text) => gbnfAccepts(schemaToGbnf(schema), text);

test("rule names use only letters, digits and '-' (llama.cpp rejects '_')", () => {
  const g = schemaToGbnf(replySchema({ profile: "full" }));
  for (const line of g.split("\n")) assert.match(line, /^[A-Za-z0-9-]+ ::= /);
  assert.ok(!/^[^:]*_/m.test(g));
});

test("primitives, const, enum and lengths", () => {
  assert.ok(accepts({ type: "string" }, "hi"));
  assert.ok(accepts({ type: "string" }, 'a "quoted" \\ line\n'));
  assert.ok(!accepts({ type: "string" }, 5));
  assert.ok(accepts({ type: "string", minLength: 2, maxLength: 3 }, "abc"));
  assert.ok(!accepts({ type: "string", minLength: 2, maxLength: 3 }, "abcd"));
  assert.ok(!accepts({ type: "string", minLength: 2 }, "a"));
  assert.ok(accepts({ type: "integer" }, -12));
  assert.ok(!accepts({ type: "integer" }, 1.5));
  assert.ok(!acceptsRaw({ type: "integer" }, "012"));
  assert.ok(accepts({ type: "number" }, 1.25));
  assert.ok(acceptsRaw({ type: "number" }, "1e5"));
  assert.ok(accepts({ type: "boolean" }, false));
  assert.ok(accepts({ type: "null" }, null));
  assert.ok(accepts({ const: "text" }, "text"));
  assert.ok(!accepts({ const: "text" }, "texts"));
  assert.ok(accepts({ enum: ["red", "green", 3] }, 3));
  assert.ok(!accepts({ enum: ["red", "green"] }, "blue"));
  assert.ok(accepts({ type: ["string", "null"] }, null));
  assert.ok(accepts({}, { any: [1, "x", null, { y: true }] }));
});

test("objects: required keys in order, optional tails, no extra keys", () => {
  const s = {
    type: "object",
    properties: { a: { type: "string" }, b: { type: "number" }, c: { type: "boolean" } },
    required: ["a"],
    additionalProperties: false,
  };
  assert.ok(accepts(s, { a: "x" }));
  assert.ok(accepts(s, { a: "x", b: 1 }));
  assert.ok(accepts(s, { a: "x", b: 1, c: true }));
  assert.ok(accepts(s, { a: "x", c: true }));
  assert.ok(!accepts(s, { b: 1 }));
  assert.ok(!accepts(s, { a: "x", d: 1 }));
  assert.ok(acceptsRaw(s, '{"a": "x", "b": 2}'), "a single space after ':' and ',' is allowed");
  assert.ok(!acceptsRaw(s, '{"a":   "x"}'), "runs of spaces are not");
  const none = { type: "object", properties: { p: { type: "string" }, q: { type: "string" } } };
  assert.ok(accepts(none, {}));
  assert.ok(accepts(none, { q: "y" }));
  assert.ok(accepts(none, { p: "x", q: "y" }));
  assert.ok(accepts({ type: "object" }, { free: ["form"] }));
});

test("arrays: items, prefixItems, minItems/maxItems", () => {
  const a = { type: "array", items: { type: "integer" }, minItems: 1, maxItems: 3 };
  assert.ok(!accepts(a, []));
  assert.ok(accepts(a, [1]));
  assert.ok(accepts(a, [1, 2, 3]));
  assert.ok(!accepts(a, [1, 2, 3, 4]));
  assert.ok(accepts({ type: "array", items: { type: "string" } }, []));
  assert.ok(accepts({ type: "array", items: { type: "string" } }, ["a", "b", "c", "d", "e"]));
  const p = { type: "array", prefixItems: [{ const: "x" }, { type: "number" }], items: { type: "boolean" }, minItems: 2, maxItems: 4 };
  assert.ok(accepts(p, ["x", 1]));
  assert.ok(accepts(p, ["x", 1, true, false]));
  assert.ok(!accepts(p, ["x"]));
  assert.ok(!accepts(p, ["x", 1, true, false, true]));
  assert.ok(!accepts(p, ["y", 1]));
  const opt = { type: "array", prefixItems: [{ type: "string" }, { type: "number" }], items: false };
  assert.ok(accepts(opt, []));
  assert.ok(accepts(opt, ["a"]));
  assert.ok(accepts(opt, ["a", 2]));
  assert.ok(!accepts(opt, ["a", 2, 3]));
});

test("$defs/$ref (incl. recursion) and anyOf", () => {
  const tree = {
    $defs: { node: { type: "object", properties: { v: { type: "integer" }, kids: { type: "array", items: { $ref: "#/$defs/node" } } }, required: ["v", "kids"], additionalProperties: false } },
    $ref: "#/$defs/node",
  };
  assert.ok(accepts(tree, { v: 1, kids: [{ v: 2, kids: [] }, { v: 3, kids: [{ v: 4, kids: [] }] }] }));
  assert.ok(!accepts(tree, { v: 1, kids: [{ v: "2", kids: [] }] }));
  const any = { anyOf: [{ type: "string" }, { type: "object", properties: { n: { type: "number" } }, required: ["n"], additionalProperties: false }] };
  assert.ok(accepts(any, "s"));
  assert.ok(accepts(any, { n: 1 }));
  assert.ok(!accepts(any, { m: 1 }));
});

test("unsupported keywords throw UnsupportedSchemaError instead of loosening the constraint", () => {
  for (const s of [{ type: "string", pattern: "^a" }, { type: "string", format: "date" }, { allOf: [{}] }, { type: "number", minimum: 0 }, { not: {} }]) {
    assert.throws(() => schemaToGbnf(s), UnsupportedSchemaError);
  }
  assert.throws(() => schemaToGbnf({ $ref: "http://example.com/x" }), UnsupportedSchemaError);
});

test("pocagi's reply schema: grammar and schema agree on every few-shot example, per profile", () => {
  const all = [...EXAMPLES, ...EXAMPLES_V2, ...EXAMPLES_VIZ];
  for (const profile of ["full", "core", "viz"]) {
    const schema = replySchema({ profile });
    const g = parseGbnf(schemaToGbnf(schema));
    let valid = 0;
    for (const ex of all) {
      const schemaOk = checkSchema(schema, ex.reply).length === 0;
      if (schemaOk) valid++;
      assert.equal(gbnfAccepts(g, JSON.stringify(ex.reply)), schemaOk, `${profile}: "${ex.user}"`);
    }
    assert.ok(valid > 0, `${profile}: at least one example is valid`);
  }
});

test("pocagi's reply schema: broken replies are rejected by the grammar", () => {
  const schema = replySchema({ profile: "full" });
  const g = parseGbnf(schemaToGbnf(schema));
  const good = [{ type: "text", md: "Hello" }, { type: "button", label: "Go" }];
  assert.equal(checkSchema(schema, good).length, 0);
  assert.ok(gbnfAccepts(g, JSON.stringify(good)));
  const bad = [
    [{ type: "text", md: "only text" }], // a widget is required
    [{ type: "button", label: "Go" }, { type: "text", md: "x" }], // text first
    [{ type: "text", md: "x" }, { type: "button", label: "Go", extra: 1 }], // no extra keys
    [{ type: "text", md: "x" }, { type: "nope", label: "Go" }], // unknown type
    [{ type: "text", md: "x" }, { type: "button" }], // missing label
  ];
  for (const b of bad) {
    assert.ok(checkSchema(schema, b).length > 0, JSON.stringify(b));
    assert.ok(!gbnfAccepts(g, JSON.stringify(b)), JSON.stringify(b));
  }
  // Truncated output (max tokens) is not a sentence of the grammar.
  assert.ok(!gbnfAccepts(g, JSON.stringify(good).slice(0, -2)));
});

test("the wrapped (object-root) schema converts too", () => {
  const s = wrappedReplySchema({ profile: "full" });
  const reply = { nodes: [{ type: "text", md: "Hi" }, { type: "button", label: "Go" }] };
  assert.equal(checkSchema(s, reply).length, 0);
  assert.ok(accepts(s, reply));
});

test("the xgrammar EBNF, renamed for GBNF, parses and accepts the compact reply format", () => {
  const g = toGbnf(replyEbnf());
  const parsed = parseGbnf(g);
  assert.ok(gbnfAccepts(parsed, '[{"type":"text","md":"Hi"},{"type":"button","label":"Go"}]'));
  assert.ok(!gbnfAccepts(parsed, '[{"type":"text","md":"Hi"}]'));
});

test("lit escapes quotes, backslashes and newlines", () => {
  assert.equal(lit('a"b\\c\nd'), '"a\\"b\\\\c\\nd"');
  const g = `root ::= ${lit('"x"\n')}`;
  assert.ok(gbnfAccepts(g, '"x"\n'));
});

test("parseGbnf catches undefined rules and a missing root", () => {
  assert.throws(() => parseGbnf("root ::= missing"), /undefined rule "missing"/);
  assert.throws(() => parseGbnf('other ::= "x"'), /no root rule/);
});
