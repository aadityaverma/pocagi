import { test } from "node:test";
import assert from "node:assert/strict";
import { route, hintLine } from "../src/ui/route.js";
import { RICH_PROMPTS, PROMPTS } from "../src/ui/eval/prompts.js";
import { replySchema, NODE_TYPES, typesFor } from "../src/ui/catalog.js";
import { prepareUiRequest } from "../src/ui/harness.js";

const first = (t) => route(t)?.[0];

test("routes clear requests to the element that fits", () => {
  const cases = {
    "book a dentist appointment": "date",
    "rate the restaurant I ate at last night": "rating",
    "pick a color theme for my blog": "color",
    "contact form for my freelance design studio": "input",
    "compare three laptops by price, battery and weight": "table",
    "server health overview with uptime and error rate": "stat",
    "explain how a for loop works in python": "code",
    "rank my top programming languages to learn": "sortable",
    "project folder structure for a web app": "tree",
    "deploy pipeline status, tests are still running": "spinner",
    "choose a pizza size and toppings": "radio",
    "todo list for moving into a new apartment": "checklist",
  };
  for (const [text, want] of Object.entries(cases)) assert.equal(first(text), want, text);
});

test("returns null when nothing matches, and caps at three types", () => {
  assert.equal(route("hello there"), null);
  assert.ok(route("book a form to compare code and rate colors").length <= 3);
});

test("every routed type is a real node type", () => {
  for (const p of [...PROMPTS, ...RICH_PROMPTS]) for (const t of route(p.text) ?? []) assert.ok(NODE_TYPES.includes(t), `${p.id}: ${t}`);
});

test("a routed first slot narrows the schema, and may include passive types", () => {
  const sch = replySchema({ profile: "full", first: ["spinner", "progress"] });
  assert.deepEqual(sch.prefixItems[1].anyOf.map((r) => r.$ref), ["#/$defs/spinner", "#/$defs/progress"]);
  assert.equal(replySchema({ profile: "core", first: ["date"] }).prefixItems[1].anyOf.length > 1, true, "types outside the profile are ignored");
});

test("the harness routes the last user turn, hints the prompt, and leaves history intact", () => {
  const eng = { capabilities: { constrained: true } };
  const turns = [{ role: "user", content: "plan a trip" }, { role: "assistant", content: "ok" }, { role: "user", content: "book a dentist appointment" }];
  const { request, routed } = prepareUiRequest(eng, turns, {});
  assert.deepEqual(routed, ["date"]);
  assert.ok(request.messages.at(-1).content.includes(hintLine(["date"])));
  assert.equal(turns[2].content, "book a dentist appointment", "caller's turns must not be mutated");
  // Default is hint-only: the schema stays constant so it is compiled once.
  const constSchema = JSON.parse(request.responseFormat.schema).prefixItems[1].anyOf.length;
  assert.ok(constSchema > 1, "routing must not narrow the schema by default");
  const narrow = prepareUiRequest(eng, turns, { route: "narrow" });
  assert.equal(JSON.parse(narrow.request.responseFormat.schema).prefixItems[1].anyOf.length, 1);
  const off = prepareUiRequest(eng, turns, { route: false });
  assert.equal(off.routed, null);
});

test("warmUp issues one tiny constrained request, and skips unconstrained engines", async () => {
  const { warmUp } = await import("../src/ui/harness.js");
  const calls = [];
  const mk = (constrained) => ({ capabilities: { constrained }, async chat(req) { calls.push(req); return { text: "" }; } });
  await warmUp(mk(true));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].maxTokens, 1);
  assert.equal(calls[0].responseFormat.type, "json_object");
  await warmUp(mk(false));
  assert.equal(calls.length, 1, "no grammar to compile on an engine that cannot constrain");
});

test("routing ignores the UI state block the app appends", () => {
  const eng = { capabilities: { constrained: true } };
  const t = [{ role: "user", content: "hello there\n\nCurrent UI state:\n- Volume = 4 (slider)\n- Enable = true" }];
  assert.equal(prepareUiRequest(eng, t, {}).routed, null);
});

test("routes visualisation requests to charts, graphs and the rest", () => {
  const cases = {
    "plot sine and cosine": "chart",
    "show the loss curve of my training run": "chart",
    "monthly sales as a bar chart": "bars",
    "distribution of exam scores with quartiles": "boxplot",
    "temperature readings with uncertainty": "band",
    "correlation between four metrics": "heatmap",
    "timeline of the incident phases": "timeline",
    "market share of the top browsers": "bubbles",
    "dependency graph of my microservices": "graph",
    "markov chain for the weather": "graph",
    "control flow of a login function": "cfg",
    "flowchart for the signup process": "cfg",
  };
  for (const [text, want] of Object.entries(cases)) assert.equal(route(text)?.[0], want, text);
});

test("hints only name types the active profile offers", () => {
  assert.equal(route("dependency graph of my microservices", { types: typesFor("core") }), null);
  assert.equal(route("dependency graph of my microservices", { types: typesFor("viz") })[0], "graph");
  assert.ok(!route("book a dentist appointment", { types: typesFor("viz") })?.includes("date"), "date is not in viz");
  const eng = { capabilities: { constrained: true } };
  const t = [{ role: "user", content: "dependency graph of my microservices" }];
  assert.equal(prepareUiRequest(eng, t, { profile: "core" }).routed, null);
  assert.deepEqual(prepareUiRequest(eng, t, { profile: "viz" }).routed[0], "graph");
});

import { focusExamples, buildSystemPrompt, examplesFor } from "../src/ui/prompt.js";

test("focusExamples keeps only examples that show a routed type, best match last, at most 2", () => {
  const pool = examplesFor("viz");
  const picked = focusExamples(pool, ["boxplot", "chart"]);
  assert.ok(picked.length >= 1 && picked.length <= 2);
  const last = picked.at(-1).reply.map((n) => n.type);
  assert.ok(last.includes("boxplot"), "the best match is last");
  assert.deepEqual(focusExamples(pool, undefined), pool, "no focus -> unchanged");
  assert.deepEqual(focusExamples(pool, ["no-such-type"]), pool, "no match -> unchanged");
});

test("a focused prompt is shorter than the full one and shows the routed example", () => {
  const full = buildSystemPrompt({ profile: "viz" });
  const focused = buildSystemPrompt({ profile: "viz", focus: ["cfg"] });
  assert.ok(focused.length < full.length);
  assert.ok(focused.includes('"type":"cfg"'));
  assert.ok(!focused.includes('"type":"bubbles"'), "unrelated viz examples are left out");
});

test("the harness focuses the system prompt on the routed types by default", () => {
  const eng = { capabilities: { constrained: true } };
  const t = [{ role: "user", content: "control flow of a login function" }];
  const on = prepareUiRequest(eng, t, { profile: "viz" }).request.messages[0].content;
  assert.ok(on.includes('"type":"cfg"') && !on.includes('"type":"bubbles"'));
  const off = prepareUiRequest(eng, t, { profile: "viz", focus: false }).request.messages[0].content;
  assert.ok(off.includes('"type":"bubbles"'));
});
