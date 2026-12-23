// B7: tool calling in the OpenAI-compatible engine. Fixtures only, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createOpenAICompatEngine, createToolCallAccumulator, toOpenAITools, createFallbackChain } from "../src/ui/engines/openai_compat.js";
import { maskMessages } from "../src/ui/search/mask.js";

const FIX = JSON.parse(fs.readFileSync(new URL("./fixtures/tool_streams.json", import.meta.url), "utf8"));
const CASES = Object.keys(FIX).filter((k) => !k.startsWith("_"));

/** A fetch that answers /models and streams `chunks` for /chat/completions; records request bodies. */
function fakeFetch({ chunks = [], json, status = 200, error } = {}) {
  const bodies = [];
  const fetchImpl = async (url, init) => {
    if (url.endsWith("/models")) return new Response(JSON.stringify({ data: [{ id: "m1" }] }), { headers: { "content-type": "application/json" } });
    bodies.push(JSON.parse(init.body));
    if (status !== 200) return new Response(JSON.stringify({ error: { message: error } }), { status, headers: { "content-type": "application/json" } });
    if (json) return new Response(JSON.stringify(json), { headers: { "content-type": "application/json" } });
    const sse = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
    return new Response(sse, { headers: { "content-type": "text/event-stream" } });
  };
  return { fetchImpl, bodies };
}

async function engineFor(fx, cfg = {}) {
  const f = fakeFetch(fx);
  const e = createOpenAICompatEngine({ fetchImpl: f.fetchImpl });
  await e.load({ baseUrl: "http://127.0.0.1:8091", modelId: "m1", ...cfg });
  return { e, ...f };
}
const TOOLS = [{ name: "web_search", description: "Search", parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } }];

for (const name of CASES) {
  test(`accumulator: ${name}`, () => {
    const acc = createToolCallAccumulator();
    for (const c of FIX[name].chunks) {
      const ch = c.choices?.[0];
      if (ch?.delta?.tool_calls) acc.push(ch.delta.tool_calls);
    }
    assert.deepEqual(acc.finish(), FIX[name].calls);
  });

  test(`engine stream: ${name}`, async () => {
    const { e } = await engineFor({ chunks: FIX[name].chunks });
    const toks = [];
    const r = await e.chat({ messages: [{ role: "user", content: "hi" }], tools: TOOLS }, (t) => toks.push(t));
    assert.deepEqual(r.toolCalls, FIX[name].calls);
    assert.equal(r.finish, FIX[name].finish);
    assert.equal(r.text, FIX[name].text ?? "");
    assert.equal(toks.join(""), FIX[name].text ?? "");
  });
}

test("engine declares tools and sends them in OpenAI shape without a grammar", async () => {
  const { e, bodies } = await engineFor({ chunks: [{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }] }, { provider: "llamacpp" });
  assert.equal(e.capabilities.tools, true);
  const r = await e.chat({ messages: [{ role: "user", content: "hi" }], tools: TOOLS, toolChoice: "auto", responseFormat: { type: "grammar", grammar: "root ::= x" }, maxTokens: 1024 });
  assert.equal(r.toolCalls, undefined);
  assert.deepEqual(bodies[0].tools, [{ type: "function", function: TOOLS[0] }]);
  assert.equal(bodies[0].tool_choice, "auto");
  assert.equal(bodies[0].grammar, undefined, "llama.cpp rejects a grammar together with tools");
  assert.equal(bodies[0].max_tokens, 1024);
  // Without tools nothing changes.
  await e.chat({ messages: [{ role: "user", content: "hi" }] });
  assert.equal(bodies[1].tools, undefined);
});

test("toOpenAITools passes OpenAI-shaped tools through", () => {
  const t = { type: "function", function: { name: "x", parameters: {} } };
  assert.deepEqual(toOpenAITools([t]), [t]);
  assert.deepEqual(toOpenAITools(undefined), []);
});

test("non-streamed reply with message.tool_calls", async () => {
  const json = { choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "c9", type: "function", function: { name: "web_search", arguments: "{\"query\":\"q\"}" } }] }, finish_reason: "tool_calls" }] };
  const { e } = await engineFor({ json });
  const r = await e.chat({ messages: [{ role: "user", content: "hi" }], tools: TOOLS });
  assert.deepEqual(r.toolCalls, [{ id: "c9", name: "web_search", arguments: { query: "q" } }]);
});

test("llama-server without --jinja gives a typed, readable error", async () => {
  const { e } = await engineFor({ status: 500, error: "tools param requires --jinja flag" });
  await assert.rejects(e.chat({ messages: [{ role: "user", content: "hi" }], tools: TOOLS }), (err) => err.code === "permanent" && /--jinja/.test(err.message));
});

test("req.signal aborts the request; an aborted reply returns no tool calls", async () => {
  let release;
  const fetchImpl = async (url, init) => {
    if (url.endsWith("/models")) return new Response(JSON.stringify({ data: [{ id: "m1" }] }));
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(FIX.openai.chunks[1])}\n\n`));
        release = () => c.error(Object.assign(new Error("aborted"), { name: "AbortError" }));
        init.signal.addEventListener("abort", () => release());
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  };
  const e = createOpenAICompatEngine({ fetchImpl });
  await e.load({ baseUrl: "http://127.0.0.1:8091", modelId: "m1" });
  const ctl = new AbortController();
  const p = e.chat({ messages: [{ role: "user", content: "hi" }], tools: TOOLS, signal: ctl.signal });
  await new Promise((r) => setTimeout(r, 10));
  ctl.abort();
  const r = await p;
  assert.equal(r.finish, "abort");
  assert.equal(r.toolCalls, undefined);
  // Already aborted: nothing is sent.
  const r2 = await e.chat({ messages: [{ role: "user", content: "hi" }], signal: ctl.signal });
  assert.equal(r2.finish, "abort");
});

test("masking covers tool-call arguments and tool results sent to a cloud host", async () => {
  const f = fakeFetch({ chunks: [{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }] });
  const e = createOpenAICompatEngine({ fetchImpl: f.fetchImpl });
  await e.load({ baseUrl: "https://api.example.com/v1", modelId: "m1", allowCloud: true, apiKey: "sk-test-123456789" });
  const messages = [
    { role: "user", content: "find a@b.io" },
    { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "web_search", arguments: "{\"query\":\"mail a@b.io or call +91 98765 43210\"}" } }] },
    { role: "tool", tool_call_id: "c1", content: "result for ABCDE1234F" },
    { role: "user", content: [{ type: "text", text: "and x@y.org" }, { type: "image_url", image_url: { url: "data:" } }] },
  ];
  await e.chat({ messages, tools: TOOLS });
  const sent = JSON.stringify(f.bodies[0].messages);
  for (const s of ["a@b.io", "98765", "ABCDE1234F", "x@y.org"]) assert.ok(!sent.includes(s), `${s} leaked`);
  const args = JSON.parse(f.bodies[0].messages[1].tool_calls[0].function.arguments);
  assert.match(args.query, /\[REDACTED:email\].*\[REDACTED:phone\]/);
  assert.deepEqual(e.lastMasked, { email: 3, phone: 1, pan: 1 });
  assert.equal(messages[1].tool_calls[0].function.arguments.includes("a@b.io"), true, "input not mutated");
});

test("masking: a local host is not masked; object arguments are masked deeply", async () => {
  const { e, bodies } = await engineFor({ chunks: [{ choices: [{ delta: { content: "ok" } }] }] });
  await e.chat({ messages: [{ role: "tool", tool_call_id: "c", content: "a@b.io" }] });
  assert.equal(bodies[0].messages[0].content, "a@b.io");
  const r = maskMessages([{ role: "assistant", tool_calls: [{ id: "c", function: { name: "f", arguments: { q: ["a@b.io"] } } }] }]);
  assert.deepEqual(r.messages[0].tool_calls[0].function.arguments, { q: ["[REDACTED:email]"] });
  const same = [{ role: "assistant", tool_calls: [{ id: "c", function: { name: "f", arguments: "{}" } }] }];
  assert.equal(maskMessages(same).messages[0], same[0]);
});

test("the fallback chain passes tools through and exposes the tools capability", async () => {
  const f = fakeFetch({ chunks: FIX.llamacpp.chunks });
  const chain = createFallbackChain({ providers: [{ baseUrl: "http://127.0.0.1:8091", modelId: "m1" }], fetchImpl: f.fetchImpl });
  await chain.load({});
  assert.equal(chain.capabilities.tools, true);
  const r = await chain.chat({ messages: [{ role: "user", content: "hi" }], tools: TOOLS });
  assert.deepEqual(r.toolCalls, FIX.llamacpp.calls);
});
