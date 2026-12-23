// Optional backend: the same loop interface on top of the KISS wasm kernel
// (kiss-core-wasm c454bd8 / v0.0.51). OFF by default; chosen with agentBackend: "kiss".
// The wasm and its JS glue are NOT in this repository: they are loaded lazily from
// `kiss.url` (browser: the kiss_core_wasm.js glue; the .wasm next to it or at kiss.wasmUrl)
// or through `kiss.loader()` (Node tests: see kiss_node_loader.js).
//
// KISS problems found in the B7 spike, and how this adapter closes each one:
//  1. KISS calls the model again after an abort during a tool  -> the provider refuses once stopped.
//  2. A late approval acts after abort                          -> the shared gate (core.js) re-checks the signal.
//  3. History trimming orphans tool results                     -> KISS gets a fresh agent per run with a high
//     message cap; the provider builds every request itself with core.js trimHistory (pairs kept).
//  4. The turn limit raises no error                             -> the provider counts turns and the run throws max_turns.
//  5. Error paths console.error content                          -> no onEvent is handed to KISS and emit is never called.
//  6. Thrown tool errors reach the model unsanitised             -> tools never throw into KISS (core.js formats errors).
//  7. Tools run in parallel by default                           -> every tool is registered with executionMode "sequential".
// Same results and errors as loop.js: { text, stopReason, turns, messages, toolRuns, used } / AgentError.

import { AgentError, createRegistry, toolSpecs, resolveLimits, makeEmitter, runToolCall, trimHistory, toUnits, assistantToolMessage } from "./core.js";
import { createAgentLoop } from "./loop.js";

export const KISS_PIN = Object.freeze({ commit: "c454bd8", version: "0.0.51" });
const KISS_MAX_TURNS = 64;

let cached = null; // one load per page; a failed load can be retried

/** Load the KISS module: { KissAgent }. */
export async function loadKiss(kiss = {}) {
  if (typeof kiss.loader === "function") return kiss.loader();
  if (!kiss.url) throw new AgentError("invalid_config", "The KISS backend needs kiss.url (where kiss_core_wasm.js is served) or kiss.loader.");
  if (!cached || cached.url !== kiss.url) {
    const p = (async () => {
      const mod = await import(/* @vite-ignore */ kiss.url);
      await mod.default({ module_or_path: kiss.wasmUrl ?? new URL("kiss_core_wasm_bg.wasm", kiss.url) });
      return mod;
    })();
    cached = { url: kiss.url, p };
    p.catch(() => { if (cached?.p === p) cached = null; });
  }
  return cached.p;
}

const textOfBlocks = (c) => (typeof c === "string" ? c : Array.isArray(c) ? c.filter((b) => b?.type === "text").map((b) => b.text ?? "").join("") : "");

/** KISS messages -> OpenAI-style messages. */
export function fromKiss(messages) {
  const out = [];
  for (const m of messages ?? []) {
    if (m?.role === "user") out.push({ role: "user", content: textOfBlocks(m.content) });
    else if (m?.role === "assistant") {
      const blocks = Array.isArray(m.content) ? m.content : [];
      const text = textOfBlocks(blocks);
      const calls = blocks.filter((b) => b?.type === "toolCall").map((b) => ({ id: b.id, name: b.name, arguments: b.arguments ?? {}, ...(b.argumentsError ? { argumentsError: b.argumentsError } : {}) }));
      out.push(calls.length ? assistantToolMessage(text, calls) : { role: "assistant", content: text });
    } else if (m?.role === "toolResult") out.push({ role: "tool", tool_call_id: m.toolCallId, content: textOfBlocks(m.content) });
  }
  return out;
}

export function createKissAgentLoop({ engine, tools = [], approve, limits, onEvent, eventContent = false, system, maxTokens = 1024, temperature = 0.3, kiss = {} } = {}) {
  if (!engine || typeof engine.chat !== "function") throw new AgentError("invalid_config", "The KISS backend needs an engine with chat().");
  const reg = createRegistry(tools);
  const lim = resolveLimits(limits);
  if (lim.maxTurns > KISS_MAX_TURNS - 1) lim.maxTurns = KISS_MAX_TURNS - 1; // one spare turn for the limit check
  const specs = toolSpecs(reg);
  // Engines without tools: KISS adds nothing, so the plain single-shot path is shared.
  const plain = createAgentLoop({ engine, tools: [], approve, limits: lim, onEvent, eventContent, system, maxTokens, temperature });

  async function run(messages, { signal } = {}) {
    if (engine.capabilities?.tools !== true || reg.size === 0) return plain.run(messages, { signal });
    const emit = makeEmitter(onEvent, eventContent);
    const history = toUnits(Array.isArray(messages) ? messages : []).flat();
    const last = history[history.length - 1];
    if (last?.role !== "user") throw new AgentError("invalid_config", "The KISS backend runs from a user message: the history must end with one.");
    const prior = history.slice(0, -1);
    const input = textOfBlocks(last.content);

    const { KissAgent } = await loadKiss(kiss);
    const runCtl = new AbortController(); // aborts on the caller's signal or on a limit
    let agent = null;
    let stopped = false;
    const stop = () => { stopped = true; runCtl.abort(); try { agent?.abort(); } catch { /* closed */ } };
    const onUserAbort = () => stop();
    const st = { reg, approve, limits: lim, signal: runCtl.signal, emit, used: { cost: 0, bytes: 0 } };
    let turns = 0, toolRuns = 0, limitError = null, engineError = null, pendingLimitCalls = null, lastText = "";
    if (signal?.aborted) return finish("aborted");
    signal?.addEventListener?.("abort", onUserAbort, { once: true });

    const provider = async (request, _emit, kissSignal) => {
      if (stopped || runCtl.signal.aborted) throw new Error("stopped"); // KISS bug 1: no model call after abort
      turns += 1;
      const conv = [...prior, ...fromKiss(request.context?.messages)];
      const sent = trimHistory(conv, lim);
      const msgs = system ? [{ role: "system", content: system }, ...sent.messages] : sent.messages;
      emit("model_call", { turn: turns, messages: msgs.length, dropped: sent.dropped });
      const ctl = new AbortController();
      const relay = () => ctl.abort();
      kissSignal?.addEventListener?.("abort", relay, { once: true });
      runCtl.signal.addEventListener("abort", relay, { once: true });
      const onAbort = () => { try { engine.interrupt?.(); } catch { /* ignore */ } };
      ctl.signal.addEventListener("abort", onAbort, { once: true });
      let res;
      try {
        res = await engine.chat({ messages: msgs, maxTokens, temperature, signal: ctl.signal, tools: specs }, (t) => emit("text_delta", { chars: String(t).length }, { text: t }));
      } catch (e) {
        engineError = e;
        throw new Error("engine failed");
      } finally {
        kissSignal?.removeEventListener?.("abort", relay);
        runCtl.signal.removeEventListener("abort", relay);
      }
      if (stopped || res?.finish === "abort") throw new Error("stopped");
      const text = res.text ?? "";
      lastText = text;
      const calls = Array.isArray(res.toolCalls) ? res.toolCalls : [];
      const content = text ? [{ type: "text", text }] : [];
      if (!calls.length) return { content, stopReason: res.finish === "length" ? "length" : "stop" };
      emit("tool_calls", { turn: turns, calls: calls.map((c) => ({ id: c.id, name: c.name })) }, { args: calls.map((c) => c.arguments) });
      if (turns >= lim.maxTurns) {
        // KISS bug 4: its own limit is silent. Stop here, run nothing, and raise after the prompt.
        pendingLimitCalls = { text, calls };
        return { content: [{ type: "text", text: "" }], stopReason: "stop" };
      }
      return {
        content: [...content, ...calls.map((c) => ({ type: "toolCall", id: c.id, name: c.name, arguments: c.arguments ?? {}, ...(c.argumentsError ? { argumentsError: c.argumentsError } : {}) }))],
        stopReason: "toolUse",
      };
    };

    try {
      agent = KissAgent.create({ model: { id: "pocagi", provider: "host", api: "host" }, maxTurns: lim.maxTurns + 1, maxHistoryMessages: 1000 }, provider);
      for (const spec of specs) {
        agent.registerTool({ ...spec, executionMode: "sequential" }, async (args, ctx) => {
          const call = { id: ctx?.toolCallId, name: spec.name, arguments: args };
          if (stopped) return { content: "Error (aborted): The user stopped the run.", isError: true };
          emit("tool_start", { id: call.id, name: call.name });
          let r;
          try {
            r = await runToolCall(call, st);
          } catch (e) {
            if (e instanceof AgentError) {
              limitError = e;
              emit("limit", { code: e.code, limit: e.limit });
              stop();
              return { content: `Error (not_run): ${e.message}`, isError: true };
            }
            return { content: "Error (tool_failed): the tool failed.", isError: true };
          }
          if (r.aborted) return { content: "Error (aborted): The user stopped the run.", isError: true };
          if (r.ran) toolRuns += 1;
          else emit("tool_result", { id: call.id, name: call.name, ok: false, ran: false }, { content: r.content });
          return { content: r.content, isError: r.isError };
        });
      }
      emit("run_start", { backend: "kiss", tools: reg.size, singleShot: false });
      const result = await agent.prompt(input);
      const out = [...prior, ...fromKiss(agent.messages())];
      if (engineError && !stopped) throw engineError;
      if (limitError) throw Object.assign(limitError, { messages: closeCalls(out), turns });
      if (pendingLimitCalls) {
        // Replace KISS's empty closing turn with the unanswered tool calls, each marked not run.
        if (out.at(-1)?.role === "assistant" && !out.at(-1).tool_calls) out.pop();
        out.push(assistantToolMessage(pendingLimitCalls.text, pendingLimitCalls.calls));
        for (const c of pendingLimitCalls.calls) out.push({ role: "tool", tool_call_id: c.id, content: "Error (not_run): turn limit reached" });
        emit("limit", { code: "max_turns", limit: lim.maxTurns });
        throw new AgentError("max_turns", `The agent stopped after ${lim.maxTurns} model turns without a final answer.`, { limit: lim.maxTurns, messages: out, turns });
      }
      if (stopped || result?.stopReason === "aborted" || result?.stopReason === "error") return finish("aborted", closeCalls(out));
      if (result?.stopReason === "toolUse") throw new AgentError("max_turns", "KISS stopped at its own turn limit.", { limit: lim.maxTurns, messages: closeCalls(out), turns });
      return finish(result?.stopReason === "length" ? "length" : "stop", out, result?.text ?? lastText);
    } finally {
      signal?.removeEventListener?.("abort", onUserAbort);
      try { agent?.close(); } catch { /* already closed */ }
    }

    function closeCalls(msgs) {
      return toUnits(msgs).flat(); // fills a result for any call KISS left unanswered
    }
    function finish(stopReason, msgs = history, text = "") {
      emit("run_end", { stopReason, turns, toolRuns });
      return { text: stopReason === "aborted" ? lastText : text, stopReason, turns, messages: msgs, toolRuns, used: { ...st.used } };
    }
  }

  return { backend: "kiss", tools: specs, limits: lim, run };
}
