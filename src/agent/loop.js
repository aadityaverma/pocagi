// pocagi's own agent loop (the default backend). Plain JS, no dependencies.
//
//   const loop = createAgentLoop({ engine, tools, approve, limits, onEvent, eventContent, system });
//   const out = await loop.run(messages, { signal });
//   out = { text, stopReason: "stop"|"length"|"aborted", turns, messages, toolRuns, used }
//
// messages are OpenAI-style ({role, content, tool_calls?, tool_call_id?}). A limit throws an
// AgentError (code max_turns | budget_exceeded | tool_bytes_exceeded) whose `messages` is the
// history so far with every tool call answered. Engine errors (rate_limited, auth_failed, ...)
// pass through unchanged. See docs/agent-loop.md.
//
// Guarantees: no model call and no tool start after abort; a side-effecting tool runs only
// after approve() said yes AND the signal is still live; tool errors go back to the model as
// tool results; history sent to the model never splits a tool call from its result; nothing
// is written to the console.

import { AgentError, createRegistry, toolSpecs, resolveLimits, makeEmitter, runToolCall, trimHistory, toUnits, assistantToolMessage } from "./core.js";

export { AgentError } from "./core.js";

export function createAgentLoop({ engine, tools = [], approve, limits, onEvent, eventContent = false, system, maxTokens = 1024, temperature = 0.3 } = {}) {
  if (!engine || typeof engine.chat !== "function") throw new AgentError("invalid_config", "createAgentLoop needs an engine with chat().");
  const reg = createRegistry(tools);
  const lim = resolveLimits(limits);
  const specs = toolSpecs(reg);

  async function run(messages, { signal } = {}) {
    const emit = makeEmitter(onEvent, eventContent);
    const history = toUnits(Array.isArray(messages) ? messages : []).flat();
    const st = { reg, approve, limits: lim, signal, emit, used: { cost: 0, bytes: 0 } };
    // Engines without tool support (WebLLM, transformers.js) stay single-shot: a plain chat.
    const tooled = engine.capabilities?.tools === true && reg.size > 0;
    let turns = 0;
    let toolRuns = 0;
    let text = "";
    emit("run_start", { backend: "pocagi", tools: tooled ? reg.size : 0, singleShot: !tooled });
    const done = (stopReason) => {
      emit("run_end", { stopReason, turns, toolRuns });
      return { text, stopReason, turns, messages: history, toolRuns, used: { ...st.used } };
    };
    const answerRest = (calls, from, code, why) => {
      for (const c of calls.slice(from)) history.push({ role: "tool", tool_call_id: c.id, content: `Error (${code}): ${why}` });
    };

    for (;;) {
      if (signal?.aborted) return done("aborted");
      turns += 1;
      const sent = trimHistory(history, lim);
      const msgs = system ? [{ role: "system", content: system }, ...sent.messages] : sent.messages;
      emit("model_call", { turn: turns, messages: msgs.length, dropped: sent.dropped });
      const onAbort = () => { try { engine.interrupt?.(); } catch { /* ignore */ } };
      signal?.addEventListener?.("abort", onAbort, { once: true });
      let res;
      try {
        res = await engine.chat(
          { messages: msgs, maxTokens, temperature, signal, ...(tooled ? { tools: specs } : {}) },
          (t) => emit("text_delta", { chars: String(t).length }, { text: t }),
        );
      } finally {
        signal?.removeEventListener?.("abort", onAbort);
      }
      if (signal?.aborted || res?.finish === "abort") {
        text = res?.text ?? "";
        return done("aborted");
      }
      const calls = tooled && Array.isArray(res.toolCalls) ? res.toolCalls : [];
      text = res.text ?? "";
      if (!calls.length) {
        history.push({ role: "assistant", content: text });
        return done(res.finish === "length" ? "length" : "stop");
      }
      history.push(assistantToolMessage(text, calls));
      emit("tool_calls", { turn: turns, calls: calls.map((c) => ({ id: c.id, name: c.name })) }, { args: calls.map((c) => c.arguments) });
      if (turns >= lim.maxTurns) {
        // The last allowed turn still asked for tools: none of them runs.
        answerRest(calls, 0, "not_run", "turn limit reached");
        emit("limit", { code: "max_turns", limit: lim.maxTurns });
        throw new AgentError("max_turns", `The agent stopped after ${lim.maxTurns} model turns without a final answer.`, { limit: lim.maxTurns, messages: history, turns });
      }
      for (let i = 0; i < calls.length; i++) {
        let r;
        emit("tool_start", { id: calls[i].id, name: calls[i].name });
        try {
          r = await runToolCall(calls[i], st);
        } catch (e) {
          answerRest(calls, i, "not_run", e?.message ?? "limit reached");
          if (e instanceof AgentError) {
            emit("limit", { code: e.code, limit: e.limit });
            e.messages = history;
            e.turns = turns;
          }
          throw e;
        }
        if (r.aborted) {
          answerRest(calls, i, "aborted", "The user stopped the run.");
          return done("aborted");
        }
        if (r.ran) toolRuns += 1;
        else emit("tool_result", { id: calls[i].id, name: calls[i].name, ok: false, ran: false }, { content: r.content });
        history.push({ role: "tool", tool_call_id: calls[i].id, content: r.content });
      }
    }
  }

  return { backend: "pocagi", tools: specs, limits: lim, run };
}
