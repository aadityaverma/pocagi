import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { prepareMessages, templateTools, createStreamFilter, parseToolCalls } from "../src/lfm3/tools.js";
import { createLfm3Engine } from "../src/lfm3/chat_engine.js";
import { createAgentLoop } from "../src/agent/loop.js";
import { MODELS, Q4F16S_BASE } from "../src/lfm3/files.js";

const TOOLS = [
  { name: "web_search", description: "Search the web", parameters: { type: "object", properties: { query: { type: "string" }, count: { type: "integer" }, fresh: { type: "boolean" }, sites: { type: "array" } }, required: ["query"] } },
  { name: "highlight", description: "Point at an element", parameters: { type: "object", properties: { selector: { type: "string" } } } },
];

const call = (name, params) =>
  `<tool_call>\n<function=${name}>\n${Object.entries(params).map(([k, v]) => `<parameter=${k}>\n${v}\n</parameter>\n`).join("")}</function>\n</tool_call>`;

test("parses a call in the official format, typed by the tool's schema", () => {
  const r = parseToolCalls(`Let me look.${call("web_search", { query: "weather in Pune", count: "3", fresh: "true", sites: '["imd.gov.in"]' })}`, TOOLS);
  assert.equal(r.text, "Let me look.");
  assert.deepEqual(r.toolCalls, [{ id: "call_1", name: "web_search", arguments: { query: "weather in Pune", count: 3, fresh: true, sites: ["imd.gov.in"] } }]);
});

test("a string parameter keeps its text as written, even when it looks like JSON or spans lines", () => {
  const r = parseToolCalls(call("web_search", { query: "42" }) + "\n\n" + call("highlight", { selector: "line one\nline two" }), TOOLS);
  assert.equal(r.toolCalls.length, 2);
  assert.deepEqual(r.toolCalls[0].arguments, { query: "42" });
  assert.deepEqual(r.toolCalls[1], { id: "call_2", name: "highlight", arguments: { selector: "line one\nline two" } });
});

test("no call: the whole reply is text", () => {
  assert.deepEqual(parseToolCalls("  Just an answer.  ", TOOLS), { text: "Just an answer.", toolCalls: [] });
});

test("unreadable or half-written calls carry argumentsError instead of arguments", () => {
  let r = parseToolCalls(call("web_search", { query: "x", count: "three" }), TOOLS);
  assert.deepEqual(r.toolCalls[0].arguments, {});
  assert.match(r.toolCalls[0].argumentsError, /count.*not a number/);
  r = parseToolCalls("<tool_call>\n<function=web_search>\n<parameter=query>\nhal", TOOLS);
  assert.equal(r.toolCalls[0].name, "web_search");
  assert.match(r.toolCalls[0].argumentsError, /cut off/);
  r = parseToolCalls("<tool_call>\nhello\n</tool_call>", TOOLS);
  assert.match(r.toolCalls[0].argumentsError, /names no function/);
  r = parseToolCalls(call("web_search", { query: "x", sites: "imd" }), TOOLS);
  assert.match(r.toolCalls[0].argumentsError, /sites/);
});

test("an unknown tool or untyped parameter is read as JSON when it is JSON, else as text", () => {
  const r = parseToolCalls(call("other", { n: "7", s: "plain words", o: '{"a":1}' }), TOOLS);
  assert.deepEqual(r.toolCalls[0].arguments, { n: 7, s: "plain words", o: { a: 1 } });
});

test("the stream filter never shows call text, even when the tag is split across deltas", () => {
  const f = createStreamFilter();
  const parts = ["Let me ", "check.<to", "ol_", "call>\n<function=web_search>", "..."];
  assert.equal(parts.map((p) => f.push(p)).join("") + f.flush(), "Let me check.");
  const g = createStreamFilter();
  // A "<" that turns out not to start a tag is shown once the next text arrives, or at the end.
  assert.equal(g.push("a <b") + g.push(" c <t") + g.flush(), "a <b c <t");
});

test("prepareMessages turns OpenAI argument strings into objects for the template", () => {
  const out = prepareMessages([
    { role: "user", content: "hi" },
    { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "web_search", arguments: '{"query":"x"}' } }, { id: "c2", type: "function", function: { name: "highlight", arguments: "not json" } }] },
    { role: "tool", tool_call_id: "c1", content: "results" },
  ]);
  assert.deepEqual(out[1].tool_calls.map((c) => c.function.arguments), [{ query: "x" }, {}]);
  assert.equal(out[0].content, "hi");
  assert.equal(out[2].role, "tool");
});

test("templateTools accepts neutral and OpenAI specs", () => {
  const t = templateTools([TOOLS[1], { type: "function", function: { name: "f", parameters: { type: "object" } } }, { nope: 1 }]);
  assert.deepEqual(t.map((x) => x.function.name), ["highlight", "f"]);
  assert.equal(t[0].type, "function");
});

test("the shrunken decoder downloads from the published repo, pinned to one commit", () => {
  assert.equal(MODELS["lfm3-omni-2b-q4f16s"].base, Q4F16S_BASE);
  assert.match(Q4F16S_BASE, /^https:\/\/huggingface\.co\/aadityaverma\/LFM3-Omni-2B-q4f16s-ONNX\/resolve\/[0-9a-f]{40}\/$/);
  assert.equal(MODELS["lfm3-omni-2b-q4f16"].base, undefined);
});

// ---------------------------------------------------------------- engine + agent loop

function fakeBridge(replies) {
  const seen = [];
  return {
    seen,
    aborted: 0,
    load: async (o) => { seen.push({ load: o }); return { cached: true, loadMs: 0 }; },
    async generate(messages, opts) {
      seen.push({ messages, opts });
      const raw = replies.shift();
      const tooled = Array.isArray(opts.tools);
      const filter = tooled ? createStreamFilter() : null;
      for (const piece of raw.match(/.{1,5}/gs) ?? []) {
        const d = filter ? filter.push(piece) : piece;
        if (d) opts.onToken?.(d);
      }
      if (filter) { const t = filter.flush(); if (t) opts.onToken?.(t); }
      const parsed = tooled ? parseToolCalls(raw, opts.tools) : { text: raw, toolCalls: [] };
      return { text: parsed.text, stop: "eos", tokens: 9, ...(parsed.toolCalls.length ? { toolCalls: parsed.toolCalls } : {}) };
    },
    abort() { this.aborted += 1; },
    unload() {},
  };
}

test("the engine declares tools and passes them through", async () => {
  const fb = fakeBridge([call("web_search", { query: "pune" })]);
  const e = createLfm3Engine({ bridge: () => fb });
  assert.equal(e.capabilities.tools, true);
  await e.load({ modelId: "lfm3-omni-2b-q4f16s" });
  assert.equal(fb.seen[0].load.model, "lfm3-omni-2b-q4f16s");
  const shown = [];
  const r = await e.chat({ messages: [{ role: "user", content: "weather?" }], tools: TOOLS }, (t) => shown.push(t));
  assert.equal(shown.join(""), "");
  assert.deepEqual(r.toolCalls, [{ id: "call_1", name: "web_search", arguments: { query: "pune" } }]);
  assert.equal(r.finish, "stop");
  assert.deepEqual(fb.seen[1].opts.tools, TOOLS);
});

test("the agent loop runs a tool with the in-browser engine and answers from its result", async () => {
  const fb = fakeBridge([`Checking.${call("web_search", { query: "pune weather" })}`, "It is 24 °C in Pune."]);
  const engine = createLfm3Engine({ bridge: () => fb });
  const ran = [];
  const loop = createAgentLoop({
    engine,
    tools: [{ ...TOOLS[0], readOnly: true, execute: async (args) => { ran.push(args); return "Pune: 24 °C, clear."; } }],
  });
  const out = await loop.run([{ role: "user", content: "Weather in Pune?" }]);
  assert.deepEqual(ran, [{ query: "pune weather" }]);
  assert.equal(out.text, "It is 24 °C in Pune.");
  assert.equal(out.turns, 2);
  // The second call saw the first call and its result in OpenAI form (the worker prepares them).
  const second = fb.seen[1].messages;
  assert.equal(second.at(-1).role, "tool");
  assert.match(second.at(-1).content, /24 °C/);
  assert.equal(JSON.parse(second.at(-2).tool_calls[0].function.arguments).query, "pune weather");
});

test("an aborted run asks the bridge to stop", async () => {
  const fb = fakeBridge(["x"]);
  fb.generate = async () => { throw new Error("aborted"); };
  const e = createLfm3Engine({ bridge: () => fb });
  const ac = new AbortController();
  ac.abort();
  assert.equal((await e.chat({ messages: [], signal: ac.signal })).finish, "abort");
});

// ---------------------------------------------------------------- the official template

// The official chat_template.jinja (LiquidAI/LFM3-Omni-2B-ONNX, pinned in files.js) is a model file, not
// part of this repo. Set LFM3_TEMPLATE to its path to check the prompt against it.
const TEMPLATE = process.env.LFM3_TEMPLATE;
test("the official template lists the tools and renders a past call so the parser reads it back", { skip: !(TEMPLATE && existsSync(TEMPLATE)) && "LFM3_TEMPLATE not set" }, async () => {
  const { Template } = await import("@huggingface/jinja");
  const { stripGenerationTags } = await import("../src/lfm3/text.js");
  const tpl = new Template(stripGenerationTags(readFileSync(TEMPLATE, "utf8")));
  const messages = prepareMessages([
    { role: "user", content: "Weather in Pune?" },
    { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "web_search", arguments: '{"query":"pune weather","count":3}' } }] },
    { role: "tool", tool_call_id: "c1", content: "Pune: 24 °C" },
  ]);
  const text = tpl.render({ messages, tools: templateTools(TOOLS), add_generation_prompt: true, enable_thinking: false, bos_token: "<|startoftext|>" });
  assert.match(text, /<tools>\n\{"name": "web_search"/);
  assert.match(text, /<tool_response>\nPune: 24 °C\n<\/tool_response>/);
  assert.ok(text.endsWith("<|im_start|>assistant\n<think></think>"), JSON.stringify(text.slice(-60)));
  const past = text.slice(text.indexOf("<tool_call>"), text.indexOf("</tool_call>") + "</tool_call>".length);
  assert.deepEqual(parseToolCalls(past, TOOLS).toolCalls[0].arguments, { query: "pune weather", count: 3 });
});
