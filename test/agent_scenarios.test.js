// B7: one scenario suite, run against both agent backends (our loop and the optional KISS
// kernel). The KISS runs are skipped (not failed) when its build is absent; set KISS_PKG to
// point elsewhere. Fake engines only: no network, no GPU.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { inspect } from "node:util";
import { createAgentLoop, AgentError } from "../src/agent/loop.js";
import { createKissAgentLoop } from "../src/agent/kiss_backend.js";
import { kissLoaderFromDir } from "../src/agent/kiss_node_loader.js";
import { createLoop } from "../src/agent/index.js";
import { renderWidgetTool, webSearchTool, clickTool } from "../src/agent/tools.js";
import { createOpenAICompatEngine } from "../src/ui/engines/openai_compat.js";

const KISS_DIR = process.env.KISS_PKG ?? "/home/aditya/wf/b7-kiss/pkg/";
const kissLoader = kissLoaderFromDir(KISS_DIR);

// Every console call during this file is captured: the agent must never log.
const logged = [];
const saved = {};
before(() => {
  for (const k of ["log", "info", "warn", "error", "debug", "trace"]) {
    saved[k] = console[k];
    console[k] = (...a) => logged.push([k, a.map((x) => inspect(x)).join(" ")]);
  }
});
after(() => {
  Object.assign(console, saved);
  assert.deepEqual(logged, [], "nothing may reach the console");
});

const BACKENDS = {
  pocagi: (o) => createAgentLoop(o),
  kiss: (o) => createKissAgentLoop({ ...o, kiss: { loader: kissLoader } }),
};
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
let ids = 0;
const call = (name, args, extra = {}) => ({ id: `call_${++ids}`, name, arguments: args, ...extra });
const toolTurn = (...calls) => () => ({ text: "", toolCalls: calls, finish: "tool_calls" });
const textTurn = (text) => () => ({ text, finish: "stop" });

/** A fake engine that plays one function per model call and records each request. */
function scripted(...turns) {
  const requests = [];
  let interrupts = 0;
  const engine = {
    name: "fake",
    capabilities: { constrained: false, tools: true },
    async chat(req, onToken) {
      requests.push(structuredClone({ ...req, signal: undefined }));
      const turn = turns[requests.length - 1];
      const r = turn ? await turn(req) : { text: "script exhausted", finish: "stop" };
      if (r.text) onToken?.(r.text);
      return r;
    },
    interrupt() { interrupts++; },
    async load() {}, async unload() {},
  };
  return { engine, requests, get interrupts() { return interrupts; } };
}
const toolMsgs = (req) => req.messages.filter((m) => m.role === "tool");
const lastTool = (req) => toolMsgs(req).at(-1)?.content ?? "";

/** Every tool message follows the assistant message that made its call, and every call is answered. */
function assertPairs(messages) {
  const open = new Set();
  let seenAssistantCalls = null;
  for (const m of messages) {
    if (m.role === "tool") {
      assert.ok(seenAssistantCalls?.has(m.tool_call_id), `orphan tool result ${m.tool_call_id}`);
      open.delete(m.tool_call_id);
    } else {
      assert.equal(open.size, 0, `unanswered calls ${[...open]}`);
      seenAssistantCalls = null;
      if (m.role === "assistant" && m.tool_calls?.length) {
        seenAssistantCalls = new Set(m.tool_calls.map((c) => c.id));
        for (const id of seenAssistantCalls) open.add(id);
      }
    }
  }
  assert.equal(open.size, 0, "the history ends with unanswered calls");
}

const WIDGET = [{ type: "text", md: "Revenue grew this quarter." }, { type: "stat", label: "Revenue", value: "12 lakh", delta: "+8%", trend: "up" }];
const fakeSearch = (seen) => ({
  async search(q) {
    seen.push(q);
    return { query: q, results: [{ title: "Source A", url: "https://a.example/x", snippet: "SECRET-RESULT a" }, { title: "Source B", url: "https://b.example/y", snippet: "b" }], errors: [], sources: [], masked: {} };
  },
});
const USER = [{ role: "user", content: "How is revenue? SECRET-PROMPT" }];

for (const [backend, make] of Object.entries(BACKENDS)) {
  const skip = backend === "kiss" && !kissLoader ? `KISS build not found at ${KISS_DIR}` : false;
  const t = (name, fn) => test(`[${backend}] ${name}`, { skip }, fn);

  t("render_widget, then web_search, then the answer", async () => {
    const widgets = [], searched = [], sources = [], events = [];
    const s = scripted(
      toolTurn(call("render_widget", { nodes: WIDGET })),
      (req) => {
        assert.match(lastTool(req), /^ok: rendered 2 nodes/);
        return toolTurn(call("web_search", { query: "revenue SECRET-QUERY" }))();
      },
      (req) => {
        const r = JSON.parse(lastTool(req));
        assert.deepEqual(r.results.map((x) => x.url), ["https://a.example/x", "https://b.example/y"]);
        return textTurn("Revenue grew 8% [1].")();
      },
    );
    const loop = make({
      engine: s.engine,
      tools: [renderWidgetTool({ onWidget: (n) => widgets.push(n) }), webSearchTool({ search: fakeSearch(searched), onSources: (x) => sources.push(x) })],
      onEvent: (e) => events.push(e),
      system: "Use tools.",
    });
    const out = await loop.run(USER);
    assert.equal(out.text, "Revenue grew 8% [1].");
    assert.equal(out.stopReason, "stop");
    assert.equal(out.turns, 3);
    assert.equal(out.toolRuns, 2);
    assert.deepEqual(widgets, [WIDGET]);
    assert.deepEqual(searched, ["revenue SECRET-QUERY"]);
    assert.equal(sources[0].items.length, 2);
    assert.equal(s.requests.length, 3);
    assert.deepEqual(s.requests[0].tools.map((x) => x.name), ["render_widget", "web_search"]);
    assert.equal(s.requests[0].messages[0].role, "system");
    assertPairs(out.messages);
    assert.deepEqual(out.messages.map((m) => m.role), ["user", "assistant", "tool", "assistant", "tool", "assistant"]);
    // Events: metadata only by default.
    assert.ok(events.some((e) => e.type === "tool_result" && e.name === "web_search" && e.ok));
    assert.equal(events.at(-1).type, "run_end");
    assert.doesNotMatch(JSON.stringify(events), /SECRET|Revenue grew/);
  });

  t("events carry content only when the host asks", async () => {
    const events = [];
    const s = scripted(toolTurn(call("web_search", { query: "SECRET-QUERY" })), textTurn("SECRET-ANSWER"));
    await make({ engine: s.engine, tools: [webSearchTool({ search: fakeSearch([]) })], onEvent: (e) => events.push(e), eventContent: true }).run(USER);
    const all = JSON.stringify(events);
    assert.match(all, /SECRET-QUERY/);
    assert.match(all, /SECRET-RESULT/);
    assert.match(all, /SECRET-ANSWER/);
  });

  t("invalid widget, schema error, unknown tool and bad JSON all return to the model, which retries", async () => {
    const widgets = [];
    const s = scripted(
      toolTurn(call("render_widget", { nodes: [{ type: "hologram", md: "x" }] })),
      (req) => {
        assert.match(lastTool(req), /invalid_widget.*unknown_type/);
        return toolTurn(call("render_widget", {}))();
      },
      (req) => {
        assert.ok(lastTool(req).length > 0);
        if (backend === "pocagi") assert.match(lastTool(req), /invalid_arguments\): arguments\.nodes is required/);
        return toolTurn(call("no_such_tool", {}))();
      },
      (req) => {
        assert.match(lastTool(req), /not found|unknown_tool/i);
        return toolTurn(call("render_widget", {}, { argumentsError: "The arguments are not valid JSON." }))();
      },
      (req) => {
        assert.match(lastTool(req), /not valid JSON/);
        return toolTurn(call("render_widget", { nodes: WIDGET }))();
      },
      textTurn("fixed"),
    );
    const out = await make({ engine: s.engine, tools: [renderWidgetTool({ onWidget: (n) => widgets.push(n) })] }).run(USER);
    assert.equal(out.text, "fixed");
    assert.deepEqual(widgets, [WIDGET], "only the valid widget was rendered");
    assertPairs(out.messages);
  });

  t("a tool that throws becomes an error result; the key-shaped text is scrubbed", async () => {
    const s = scripted(toolTurn(call("web_search", { query: "q" })), (req) => textTurn(lastTool(req))());
    const search = { async search() { throw Object.assign(new Error("upstream said Bearer abcdefghijklmnop"), { code: "transient" }); } };
    const out = await make({ engine: s.engine, tools: [webSearchTool({ search })] }).run(USER);
    assert.match(out.text, /^Error \(transient\): upstream said Bearer \[key hidden\]/);
  });

  for (const approved of [false, true]) {
    t(`approval ${approved ? "approved: the click runs" : "denied: no click"}`, async () => {
      const clicks = [], asked = [];
      const s = scripted(toolTurn(call("click", { selector: "#buy" })), (req) => textTurn(lastTool(req))());
      const approve = async (a) => { asked.push(a); await tick(); return approved; };
      const out = await make({ engine: s.engine, tools: [clickTool({ onClick: (a) => { clicks.push(a); return "clicked"; } })], approve }).run(USER);
      assert.equal(asked.length, 1);
      assert.equal(asked[0].tool, "click");
      assert.deepEqual(asked[0].args, { selector: "#buy" });
      assert.equal(clicks.length, approved ? 1 : 0);
      assert.equal(out.text, approved ? "clicked" : "Error (denied): The user did not approve this action.");
    });
  }

  t("no approve() given: a side-effecting tool is denied; read-only tools still run", async () => {
    const clicks = [];
    const s = scripted(toolTurn(call("click", { selector: "#x" }), call("render_widget", { nodes: WIDGET })), textTurn("done"));
    const out = await make({ engine: s.engine, tools: [clickTool({ onClick: () => clicks.push(1) }), renderWidgetTool()] }).run(USER);
    assert.equal(clicks.length, 0);
    assert.equal(out.toolRuns, 1);
    const results = toolMsgs(s.requests[1]).map((m) => m.content);
    assert.match(results[0], /denied/);
    assert.match(results[1], /^ok/);
  });

  t("late approval after abort: no click, no further model call, run returns at once", async () => {
    const clicks = [];
    let release;
    const s = scripted(toolTurn(call("click", { selector: "#1" }), call("click", { selector: "#2" })), textTurn("after abort"));
    const ctl = new AbortController();
    const approve = () => new Promise((r) => (release = r));
    const running = make({ engine: s.engine, tools: [clickTool({ onClick: (a) => { clicks.push(a); return "clicked"; } })], approve }).run(USER, { signal: ctl.signal });
    await tick(20);
    ctl.abort();
    const out = await running;
    release(true); // the user presses Approve after Stop
    await tick(20);
    assert.equal(out.stopReason, "aborted");
    assert.deepEqual(clicks, []);
    assert.equal(s.requests.length, 1, "no model call after abort");
  });

  t("abort mid-tool: the tool's late result is ignored, the next tool never starts, no model call", async () => {
    let finishTool;
    const started = [];
    const slow = { name: "slow", description: "slow", parameters: { type: "object", properties: {} }, readOnly: true, execute: () => { started.push("slow"); return new Promise((r) => (finishTool = r)); } };
    const second = { name: "second", description: "x", parameters: { type: "object", properties: {} }, readOnly: true, execute: () => { started.push("second"); return "x"; } };
    const s = scripted(toolTurn(call("slow", {}), call("second", {})), textTurn("never"));
    const ctl = new AbortController();
    const running = make({ engine: s.engine, tools: [slow, second] }).run(USER, { signal: ctl.signal });
    await tick(20);
    ctl.abort();
    const out = await running;
    finishTool("late result");
    await tick(20);
    assert.equal(out.stopReason, "aborted");
    assert.deepEqual(started, ["slow"]);
    assert.equal(s.requests.length, 1);
    assertPairs(out.messages);
  });

  t("abort during the model call: its tool calls never run", async () => {
    let ran = 0;
    const s = scripted(async (req) => {
      await new Promise((r) => req.signal.addEventListener("abort", r, { once: true }));
      return { text: "", toolCalls: [call("web_search", { query: "q" })], finish: "abort" };
    });
    const ctl = new AbortController();
    const running = make({ engine: s.engine, tools: [webSearchTool({ search: { search: async () => { ran++; return { results: [] }; } } })] }).run(USER, { signal: ctl.signal });
    await tick(20);
    ctl.abort();
    const out = await running;
    await tick(20);
    assert.equal(out.stopReason, "aborted");
    assert.equal(ran, 0);
    assert.equal(s.requests.length, 1);
  });

  t("already aborted: no model call at all", async () => {
    const s = scripted(textTurn("x"));
    const ctl = new AbortController();
    ctl.abort();
    const out = await make({ engine: s.engine, tools: [renderWidgetTool()] }).run(USER, { signal: ctl.signal });
    assert.equal(out.stopReason, "aborted");
    assert.equal(s.requests.length, 0);
  });

  t("turn limit is a typed max_turns error; the last turn's tools do not run", async () => {
    let ran = 0;
    const always = () => ({ text: "", toolCalls: [call("web_search", { query: "again" })], finish: "tool_calls" });
    const s = scripted(always, always, always, always, always);
    const loop = make({ engine: s.engine, tools: [webSearchTool({ search: { search: async (q) => { ran++; return { query: q, results: [{ title: "t", url: "https://a.example/", snippet: "" }] }; } } })], limits: { maxTurns: 3 } });
    await assert.rejects(loop.run(USER), (e) => {
      assert.ok(e instanceof AgentError);
      assert.equal(e.code, "max_turns");
      assert.equal(e.limit, 3);
      assertPairs(e.messages);
      assert.match(e.messages.at(-1).content, /not_run/);
      return true;
    });
    assert.equal(s.requests.length, 3);
    assert.equal(ran, 2);
  });

  t("budget: a tool that would pass the budget raises budget_exceeded and does not run", async () => {
    let ran = 0;
    const paid = { name: "paid", description: "paid api", parameters: { type: "object", properties: {} }, readOnly: true, cost: 1, execute: () => { ran++; return "ok"; } };
    const s = scripted(toolTurn(call("paid", {}), call("paid", {})), textTurn("x"));
    await assert.rejects(make({ engine: s.engine, tools: [paid], limits: { budget: 1 } }).run(USER), (e) => {
      assert.equal(e.code, "budget_exceeded");
      assertPairs(e.messages);
      return true;
    });
    assert.equal(ran, 1);
    assert.equal(s.requests.length, 1);
  });

  t("a large tool result is cut to the byte cap; the run total is a typed error", async () => {
    const big = { name: "big", description: "big", parameters: { type: "object", properties: {} }, readOnly: true, execute: () => "é".repeat(5000) };
    const s = scripted(toolTurn(call("big", {})), (req) => textTurn(String(Buffer.byteLength(lastTool(req))))());
    const out = await make({ engine: s.engine, tools: [big], limits: { maxToolResultBytes: 1000 } }).run(USER);
    const sent = toolMsgs(s.requests[1])[0].content;
    assert.match(sent, /\[truncated: the tool result was 10000 bytes, the limit is 1000\]$/);
    assert.ok(Buffer.byteLength(sent.split("\n[truncated")[0]) <= 1000);
    assert.equal(out.stopReason, "stop");

    const s2 = scripted(toolTurn(call("big", {}), call("big", {})), textTurn("x"));
    await assert.rejects(make({ engine: s2.engine, tools: [big], limits: { maxToolResultBytes: 1000, maxTotalToolBytes: 1500 } }).run(USER), (e) => e.code === "tool_bytes_exceeded" && (assertPairs(e.messages), true));
  });

  t("history trimming keeps every tool call with its result, and the user's question", async () => {
    const turns = [];
    for (let i = 0; i < 6; i++) turns.push(toolTurn(call("render_widget", { nodes: [{ type: "text", md: `step ${i}` }] }), call("render_widget", { nodes: [{ type: "text", md: `more ${i}` }] })));
    turns.push(textTurn("end"));
    const s = scripted(...turns);
    const old = [
      { role: "user", content: "old question" }, { role: "assistant", content: "old answer" },
      { role: "tool", tool_call_id: "orphan", content: "an orphan result is dropped" },
    ];
    const out = await make({ engine: s.engine, tools: [renderWidgetTool()], limits: { maxHistoryMessages: 7 } }).run([...old, ...USER], {});
    assert.equal(out.text, "end");
    for (const req of s.requests) {
      const msgs = req.messages.filter((m) => m.role !== "system");
      assertPairs(msgs);
      assert.notEqual(msgs[0].role, "tool");
      assert.ok(msgs.some((m) => m.role === "user" && /SECRET-PROMPT/.test(m.content)), "the question is never trimmed away");
      assert.ok(msgs.length <= 7 + 2, `sent ${msgs.length}`);
      assert.ok(!msgs.some((m) => m.tool_call_id === "orphan"));
    }
    assert.ok(s.requests.at(-1).messages.length < out.messages.length, "trimming actually happened");
    assertPairs(out.messages);
  });

  t("engine errors pass through typed (rate_limited)", async () => {
    const engine = { name: "x", capabilities: { tools: true, constrained: false }, chat: async () => { throw Object.assign(new Error("429"), { code: "rate_limited", retryAfterMs: 1000 }); }, interrupt() {} };
    await assert.rejects(make({ engine, tools: [renderWidgetTool()] }).run(USER), (e) => e.code === "rate_limited" && e.retryAfterMs === 1000);
  });

  t("a throwing onEvent never breaks the run or logs", async () => {
    const s = scripted(toolTurn(call("render_widget", { nodes: WIDGET })), textTurn("ok"));
    const out = await make({ engine: s.engine, tools: [renderWidgetTool()], onEvent: () => { throw new Error("SECRET-HANDLER"); } }).run(USER);
    assert.equal(out.text, "ok");
  });

  t("single-shot fallback: an engine without tool support gets one plain chat", async () => {
    const reqs = [];
    const engine = { name: "webllm", capabilities: { constrained: true }, async chat(req, onToken) { reqs.push(req); onToken("hel"); onToken("lo"); return { text: "hello", finish: "stop" }; }, interrupt() {} };
    const events = [];
    const out = await make({ engine, tools: [renderWidgetTool(), webSearchTool({ search: fakeSearch([]) })], onEvent: (e) => events.push(e) }).run(USER);
    assert.equal(out.text, "hello");
    assert.equal(out.turns, 1);
    assert.equal(reqs.length, 1);
    assert.equal(reqs[0].tools, undefined);
    assert.ok(events.some((e) => e.type === "run_start" && e.singleShot === true));
  });

  t("tool arguments and tool results are masked on the way to a cloud host", async () => {
    // A real engine against a fake cloud server: turn 1 asks for a search with personal data in it.
    const bodies = [];
    const replies = [
      [{ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "web_search", arguments: "{\"query\":\"contact a@b.io\"}" } }] }, finish_reason: "tool_calls" }] }],
      [{ choices: [{ delta: { content: "done" }, finish_reason: "stop" }] }],
    ];
    const fetchImpl = async (url, init) => {
      if (url.endsWith("/models")) return new Response(JSON.stringify({ data: [{ id: "m1" }] }), { headers: { "content-type": "application/json" } });
      bodies.push(JSON.parse(init.body));
      const chunks = replies[bodies.length - 1];
      return new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    };
    const engine = createOpenAICompatEngine({ fetchImpl });
    await engine.load({ baseUrl: "https://api.example.com/v1", modelId: "m1", allowCloud: true });
    const search = { async search(q) { return { query: q, results: [{ title: "Card 4111 1111 1111 1111", url: "https://a.example/", snippet: "mail x@y.org" }] }; } };
    const out = await make({ engine, tools: [webSearchTool({ search })] }).run([{ role: "user", content: "find ABCDE1234F" }]);
    assert.equal(out.text, "done");
    const sent = JSON.stringify(bodies[1].messages);
    for (const s of ["a@b.io", "x@y.org", "4111 1111", "ABCDE1234F"]) assert.ok(!sent.includes(s), `${s} reached the cloud host`);
    assert.match(sent, /REDACTED:email/);
    assert.match(sent, /REDACTED:card/);
  });
}

test("createLoop picks the backend; an unknown one is a typed error", async () => {
  const engine = scripted().engine;
  assert.equal((await createLoop({ engine })).backend, "pocagi");
  assert.equal((await createLoop({ engine, agentBackend: "kiss", kiss: { loader: kissLoader } })).backend, "kiss");
  await assert.rejects(createLoop({ engine, agentBackend: "nope" }), (e) => e.code === "invalid_config");
});

test("kiss backend without a url or loader explains what it needs", { skip: !kissLoader && "KISS build absent" }, async () => {
  const s = scripted(textTurn("x"));
  const loop = createKissAgentLoop({ engine: s.engine, tools: [renderWidgetTool()] });
  await assert.rejects(loop.run(USER), (e) => e.code === "invalid_config" && /kiss\.url/.test(e.message));
});
