import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseAndValidate, isPlaceholder } from "../src/ui/deterministic.js";
import {
  EXAMPLES, EXAMPLES_V2, EXAMPLES_VIZ, replySchema, replyEbnf, LIMITS, NODE_TYPES, CORE_TYPES, FULL_TYPES, VIZ_TYPES, typesFor,
} from "../src/ui/catalog.js";

const cases = JSON.parse(readFileSync(new URL("./fixtures/ui_nodes_cases.json", import.meta.url)));

for (const c of cases) {
  test(`golden: ${c.name}`, () => {
    const got = parseAndValidate(c.input);
    assert.deepEqual(got.nodes, c.nodes);
    assert.deepEqual(got.issues, [...c.issues].sort());
  });
}

test("every few-shot example validates with zero issues", () => {
  for (const ex of [...EXAMPLES, ...EXAMPLES_V2, ...EXAMPLES_VIZ]) {
    const got = parseAndValidate(JSON.stringify(ex.reply));
    assert.deepEqual(got.issues, [], `example "${ex.user}"`);
    assert.deepEqual(got.nodes, ex.reply);
  }
});

test("the examples cover every node type of their profile", () => {
  const cover = (exs) => {
    const seen = new Set();
    const walk = (n) => { seen.add(n.type); (n.children ?? []).forEach(walk); };
    exs.forEach((e) => e.reply.forEach(walk));
    return seen;
  };
  const core = cover(EXAMPLES);
  assert.deepEqual(CORE_TYPES.filter((t) => !core.has(t)), [], "core examples miss a core type");
  const full = cover([...EXAMPLES, ...EXAMPLES_V2]);
  assert.deepEqual(FULL_TYPES.filter((t) => !full.has(t)), [], "full examples miss a type");
  const viz = cover(EXAMPLES_VIZ);
  assert.deepEqual(VIZ_TYPES.filter((t) => !viz.has(t)), [], "visualisation examples miss a type");
  const all = cover([...EXAMPLES, ...EXAMPLES_V2, ...EXAMPLES_VIZ]);
  assert.deepEqual(NODE_TYPES.filter((t) => !all.has(t)), [], "the `all` profile's examples miss a type");
});

test("profiles restrict the schema's node types", () => {
  const names = (sch) => Object.keys(sch.$defs);
  assert.deepEqual(names(replySchema({ profile: "core" })).sort(), [...typesFor("core")].sort());
  assert.deepEqual(names(replySchema({ profile: "full" })).sort(), [...FULL_TYPES].sort());
  assert.deepEqual(names(replySchema({ profile: "viz" })).sort(), [...CORE_TYPES, ...VIZ_TYPES].sort());
  assert.deepEqual(names(replySchema({ profile: "all" })).sort(), [...NODE_TYPES].sort());
  assert.equal(NODE_TYPES.length, 37);
  const sch = replySchema({ profile: "full" });
  const first = sch.prefixItems[1].anyOf.map((r) => r.$ref.replace("#/$defs/", ""));
  for (const passive of ["text", "heading", "divider", "spinner", "badge", "callout"])
    assert.ok(!first.includes(passive), `${passive} must not satisfy the widget slot`);
  const vizFirst = replySchema({ profile: "viz" }).prefixItems[1].anyOf.map((r) => r.$ref.replace("#/$defs/", ""));
  for (const v of VIZ_TYPES) assert.ok(vizFirst.includes(v), `${v} can follow the leading text`);
});

test("wrapper object is unwrapped, also when salvaging", () => {
  assert.deepEqual(parseAndValidate('{"nodes":[{"type":"text","md":"Hi"}]}').nodes, [{ type: "text", md: "Hi" }]);
  const s = parseAndValidate('{"nodes":[{"type":"text","md":"Hi"},{"type":"button","lab');
  assert.deepEqual(s.nodes, [{ type: "text", md: "Hi" }]);
  assert.deepEqual(s.issues, ["salvaged"]);
});

test("empty reply yields no nodes and no issue; prose-only brackets fall back", () => {
  assert.deepEqual(parseAndValidate("  "), { nodes: [], issues: [] });
  const r = parseAndValidate("See [1] for details");
  assert.deepEqual(r.nodes, [{ type: "text", md: "See [1] for details" }]);
  assert.ok(r.issues.includes("parse_failed"));
});

test("counts code points, not UTF-16 units", () => {
  const md = "😀".repeat(LIMITS.textMd);
  assert.equal(parseAndValidate(JSON.stringify([{ type: "text", md }])).issues.length, 0);
  assert.deepEqual(parseAndValidate(JSON.stringify([{ type: "text", md: md + "x" }])).issues, ["truncated"]);
});

test("placeholder detection", () => {
  for (const p of ["string", "TEXT", "Item 3", "Option", "<name>", "[label]", "{x}", "Lorem ipsum dolor", "...", "…", "TBD", "Name 2", "Value 1"])
    assert.ok(isPlaceholder(p), p);
  for (const p of ["Dark mode", "Volume", "Itemized receipt", "Names list", "Day 1 hike", "Name", "Title", "Value", "Email"])
    assert.ok(!isPlaceholder(p), p);
});

test("schema and grammar are derived from the same limits", () => {
  const s = replySchema();
  assert.equal(s.maxItems, LIMITS.topLevelNodes);
  assert.equal(s.prefixItems[0].$ref, "#/$defs/text");
  assert.equal(s.$defs.text.properties.type.const, "text");
  const e = replyEbnf();
  for (const t of CORE_TYPES) assert.ok(e.includes(`${t}_node ::=`), t);
  assert.ok(e.includes(`{0,${LIMITS.topLevelNodes - 1}}`));
});

import { buildSystemPrompt, buildMessages } from "../src/ui/prompt.js";
import { resolveMlcModelId, DEFAULT_MLC_MODEL } from "../src/ui/models.js";
import { assertEngine } from "../src/ui/engine.js";
import { runUiTurn, buildResponseFormat } from "../src/ui/harness.js";

test("system prompt shows realistic examples and no blank template", () => {
  const p = buildSystemPrompt();
  assert.ok(p.includes("Request: I'm packing for a weekend hike"));
  assert.ok(!/<[a-z ]+>/.test(p.split("Examples:")[0]), "rules must not show <placeholder> templates");
  assert.ok(buildSystemPrompt({ profile: "core" }).length < 4000, "core prompt stays small for a 360M model");
  assert.ok(p.length < 9000, `full prompt is ${p.length} chars`);
});

test("buildMessages keeps only user/assistant turns and caps history", () => {
  const turns = Array.from({ length: 10 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `m${i}` }));
  turns.push({ role: "system", content: "x" });
  const m = buildMessages(turns, { maxTurns: 4 });
  assert.equal(m[0].role, "system");
  assert.deepEqual(m.slice(1).map((x) => x.content), ["m6", "m7", "m8", "m9"]);
});

test("model id mapping", () => {
  assert.equal(resolveMlcModelId({ modelId: "HuggingFaceTB/SmolLM2-360M-Instruct", dtype: "q4f16" }), "SmolLM2-360M-Instruct-q4f16_1-MLC");
  assert.equal(resolveMlcModelId({ modelId: "HuggingFaceTB/SmolLM2-1.7B-Instruct", dtype: "q4" }), "SmolLM2-1.7B-Instruct-q4f32_1-MLC");
  assert.equal(resolveMlcModelId({ modelId: "Foo-MLC" }), "Foo-MLC");
  assert.equal(resolveMlcModelId({ modelId: "unknown/model" }), DEFAULT_MLC_MODEL);
  assert.equal(resolveMlcModelId({ mlcModelId: "X" }), "X");
});

function fakeEngine(constrained, reply) {
  const calls = [];
  return {
    calls,
    name: "fake",
    capabilities: { constrained },
    async load() {},
    async chat(req, onToken) { calls.push(req); onToken?.(reply); return { text: reply, tokens: 3, elapsedMs: 1 }; },
    interrupt() {},
    async unload() {},
  };
}

test("harness passes the schema only to engines that can constrain", async () => {
  const reply = JSON.stringify([{ type: "text", md: "Hi" }]);
  const a = fakeEngine(true, reply);
  const ra = await runUiTurn(assertEngine(a), [{ role: "user", content: "hello" }]);
  assert.equal(a.calls[0].responseFormat.type, "json_object");
  assert.equal(ra.constrained, true);
  assert.deepEqual(ra.nodes, [{ type: "text", md: "Hi" }]);

  const b = fakeEngine(false, reply);
  const rb = await runUiTurn(assertEngine(b), [{ role: "user", content: "hello" }]);
  assert.equal(b.calls[0].responseFormat, undefined);
  assert.equal(rb.constrained, false);

  const c = fakeEngine(true, reply);
  await runUiTurn(c, [{ role: "user", content: "x" }], { constraint: "none" });
  assert.equal(c.calls[0].responseFormat, undefined, "the eval's 'off' arm");
  assert.equal(buildResponseFormat("ebnf").type, "grammar");
});

test("assertEngine rejects an incomplete engine", () => {
  assert.throws(() => assertEngine({ name: "bad", capabilities: { constrained: true } }), /missing/);
});

import { prepareUiRequest, DEFAULT_SAMPLING } from "../src/ui/harness.js";

test("omitted (undefined) options keep the harness defaults, explicit ones override", () => {
  const eng = { capabilities: { constrained: true } };
  const t = [{ role: "user", content: "x" }];
  const a = prepareUiRequest(eng, t, { sampling: undefined, temperature: undefined });
  assert.deepEqual(a.request.sampling, DEFAULT_SAMPLING);
  assert.equal(a.request.temperature, 0.3);
  const b = prepareUiRequest(eng, t, { sampling: {}, temperature: 0.7 });
  assert.deepEqual(b.request.sampling, {});
  assert.equal(b.request.temperature, 0.7);
});

test("the gallery covers every node type and every page validates cleanly", () => {
  const g = JSON.parse(readFileSync(new URL("./fixtures/gallery.json", import.meta.url)));
  const seen = new Set();
  const walk = (n) => { seen.add(n.type); (n.children ?? []).forEach(walk); };
  for (const page of g.pages) {
    const got = parseAndValidate(JSON.stringify(page.nodes));
    assert.deepEqual(got.issues, [], page.title);
    assert.deepEqual(got.nodes, page.nodes, page.title);
    got.nodes.forEach(walk);
  }
  assert.deepEqual(NODE_TYPES.filter((t) => !seen.has(t)), [], "gallery misses a type");
});

test("every $ref in the schema resolves, and each node is defined once", () => {
  for (const profile of ["core", "full"]) {
    const sch = replySchema({ profile });
    const text = JSON.stringify(sch);
    for (const m of text.matchAll(/"\$ref":"#\/\$defs\/([a-z]+)"/g)) assert.ok(sch.$defs[m[1]], `${profile}: ${m[1]}`);
    assert.ok(text.length < 26000, `${profile} schema is ${text.length} chars`);
  }
});
