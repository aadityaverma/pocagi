// Tool calling for WebLLM through constrained JSON (M2, F4). WebLLM's own tools API only covers
// its Hermes models; the phone models (LFM2.5-350M, Qwen3-0.6B) get tool calls here instead: the
// model must answer with one JSON object, either a call or a final answer, and xgrammar enforces
// the shape, the tool names and each tool's argument schema. Pure functions, unit-tested; the
// WebLLM engine uses them only when its load config asks (cfg.webllmTools), so desktop WebLLM is
// unchanged.

/** OpenAI-style or neutral tool definitions -> [{name, description, parameters}]. */
export function neutralTools(tools = []) {
  return tools.map((t) => {
    const f = t?.type === "function" && t.function ? t.function : t;
    return { name: f.name, description: f.description ?? "", parameters: f.parameters ?? { type: "object", properties: {} } };
  });
}

/** The reply schema: one call to a known tool with valid arguments, or a final answer. */
export function toolReplySchema(tools) {
  const calls = neutralTools(tools).map((t) => ({
    type: "object",
    properties: { tool: { const: t.name }, arguments: t.parameters },
    required: ["tool", "arguments"],
    additionalProperties: false,
  }));
  const answer = { type: "object", properties: { answer: { type: "string", minLength: 1 } }, required: ["answer"], additionalProperties: false };
  return { anyOf: [...calls, answer] };
}

/** The instruction that tells the model the JSON shape and the tools. */
export function toolInstruction(tools) {
  const list = neutralTools(tools)
    .map((t) => `- ${t.name}: ${t.description}\n  arguments: ${JSON.stringify(t.parameters)}`)
    .join("\n");
  return [
    "You can use these tools:",
    list,
    'Reply with exactly one JSON object. To use a tool: {"tool": "<name>", "arguments": {...}}.',
    'To answer the user: {"answer": "<your answer>"}.',
    "After a tool result arrives, answer from it. If a tool failed, say so plainly; never make up the result.",
  ].join("\n");
}

/**
 * The agent loop's history (assistant tool_calls, role "tool" results) as plain chat turns a
 * template without tool roles accepts, plus the tool instruction in the system message.
 */
export function toPlainMessages(messages = [], tools = []) {
  const out = [];
  const instruction = toolInstruction(tools);
  let hasSystem = false;
  for (const m of messages) {
    if (m.role === "system") {
      out.push({ role: "system", content: `${m.content ?? ""}\n\n${instruction}` });
      hasSystem = true;
    } else if (m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const c = m.tool_calls[0];
      let args = {};
      try {
        args = JSON.parse(c.function?.arguments ?? "{}");
      } catch {
        args = {};
      }
      out.push({ role: "assistant", content: JSON.stringify({ tool: c.function?.name, arguments: args }) });
    } else if (m.role === "tool") {
      out.push({ role: "user", content: `Tool result:\n${String(m.content ?? "")}` });
    } else if (m.role === "assistant") {
      out.push({ role: "assistant", content: JSON.stringify({ answer: String(m.content ?? "") }) });
    } else {
      out.push({ role: m.role, content: m.content });
    }
  }
  if (!hasSystem) out.unshift({ role: "system", content: instruction });
  // A template that wants user/assistant alternation: merge consecutive user turns.
  const merged = [];
  for (const m of out) {
    const prev = merged.at(-1);
    if (prev && prev.role === "user" && m.role === "user") prev.content = `${prev.content}\n\n${m.content}`;
    else merged.push({ ...m });
  }
  return merged;
}

/**
 * The model's JSON reply -> { text, toolCalls? } in the agent loop's shape. A reply that is not
 * the expected JSON (cut off at max tokens) comes back as text, never as a half call.
 */
export function parseToolReply(raw, tools = [], idOf = (i) => `call_${i + 1}`) {
  let v;
  try {
    v = JSON.parse(String(raw ?? "").trim());
  } catch {
    return { text: String(raw ?? "") };
  }
  const names = new Set(neutralTools(tools).map((t) => t.name));
  if (v && typeof v.tool === "string" && names.has(v.tool)) {
    const args = v.arguments && typeof v.arguments === "object" && !Array.isArray(v.arguments) ? v.arguments : {};
    return { text: "", toolCalls: [{ id: idOf(0), name: v.tool, arguments: args }] };
  }
  if (v && typeof v.answer === "string") return { text: v.answer };
  return { text: String(raw ?? "") };
}
