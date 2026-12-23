// Agent core shared by both loop backends (our own loop.js and the optional KISS backend):
// typed errors, the tool registry with argument checks, the one approval rule, result caps,
// history trimming that keeps tool pairs together, and an event emitter that can never throw.
//
// Privacy: nothing here writes to the console. Events carry metadata only unless the host
// passes `eventContent: true`.

export const AGENT_ERROR_CODES = ["max_turns", "budget_exceeded", "tool_bytes_exceeded", "invalid_tool", "invalid_config"];

export class AgentError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = "AgentError";
    this.code = code;
    Object.assign(this, extra); // messages (history so far, every tool call answered), limit, used
  }
}

export const DEFAULT_LIMITS = Object.freeze({
  maxTurns: 8, // model calls per run
  maxToolResultBytes: 16 * 1024, // a longer tool result is cut to this and marked
  maxTotalToolBytes: 256 * 1024, // all tool results in one run
  budget: Infinity, // sum of the tools' `cost` per run (e.g. paid API calls)
  maxHistoryMessages: 60, // sent to the model per call (system and the last user message are kept)
  maxHistoryBytes: 256 * 1024,
});

const NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const enc = new TextEncoder();
export const byteLen = (s) => enc.encode(String(s)).length;

/** Validate tool definitions; returns a Map name -> tool. */
export function createRegistry(tools = []) {
  const reg = new Map();
  for (const t of tools) {
    if (!t || !NAME_RE.test(String(t.name ?? ""))) throw new AgentError("invalid_tool", `A tool name must be 1-64 letters, digits, _ or - (got "${String(t?.name ?? "").slice(0, 64)}").`);
    if (reg.has(t.name)) throw new AgentError("invalid_tool", `Two tools are named "${t.name}".`);
    if (typeof t.execute !== "function") throw new AgentError("invalid_tool", `Tool "${t.name}" has no execute().`);
    const parameters = t.parameters ?? { type: "object", properties: {} };
    if (parameters.type !== "object") throw new AgentError("invalid_tool", `Tool "${t.name}": parameters must be a JSON schema of type object.`);
    // Anything not explicitly read-only needs approval.
    reg.set(t.name, { ...t, parameters, readOnly: t.readOnly === true, cost: Number(t.cost) > 0 ? Number(t.cost) : 0 });
  }
  return reg;
}

/** What the model sees for each tool. */
export const toolSpecs = (reg) => [...reg.values()].map((t) => ({ name: t.name, description: t.description ?? "", parameters: t.parameters }));

// ---- a small JSON-schema check (the subset tool schemas use) ----------------

const typeOf = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v);
const typeOk = (v, t) => {
  const got = typeOf(v);
  return got === t || (t === "number" && got === "integer");
};

/** Returns a list of problems ([] when valid). Supports type, required, properties,
 * additionalProperties:false, enum, const, items, min/maxLength, minimum/maximum, min/maxItems. */
export function validateArgs(schema, value, path = "arguments", out = []) {
  if (!schema || typeof schema !== "object" || out.length >= 8) return out;
  const types = schema.type === undefined ? null : [].concat(schema.type);
  if (types && !types.some((t) => typeOk(value, t))) {
    out.push(`${path} must be ${types.join(" or ")} (got ${typeOf(value)})`);
    return out;
  }
  if (schema.enum && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) out.push(`${path} must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(", ")}`);
  if ("const" in schema && JSON.stringify(schema.const) !== JSON.stringify(value)) out.push(`${path} must be ${JSON.stringify(schema.const)}`);
  if (typeof value === "string") {
    if (schema.minLength != null && value.length < schema.minLength) out.push(`${path} must have at least ${schema.minLength} characters`);
    if (schema.maxLength != null && value.length > schema.maxLength) out.push(`${path} must have at most ${schema.maxLength} characters`);
  }
  if (typeof value === "number") {
    if (schema.minimum != null && value < schema.minimum) out.push(`${path} must be >= ${schema.minimum}`);
    if (schema.maximum != null && value > schema.maximum) out.push(`${path} must be <= ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems != null && value.length < schema.minItems) out.push(`${path} must have at least ${schema.minItems} items`);
    if (schema.maxItems != null && value.length > schema.maxItems) out.push(`${path} must have at most ${schema.maxItems} items`);
    if (schema.items) value.forEach((v, i) => validateArgs(schema.items, v, `${path}[${i}]`, out));
  }
  if (typeOf(value) === "object") {
    for (const k of schema.required ?? []) if (!(k in value)) out.push(`${path}.${k} is required`);
    const props = schema.properties ?? {};
    for (const [k, v] of Object.entries(value)) {
      if (props[k]) validateArgs(props[k], v, `${path}.${k}`, out);
      else if (schema.additionalProperties === false) out.push(`${path}.${k} is not allowed`);
    }
  }
  return out;
}

// ---- events ----------------------------------------------------------------

/** An emitter that swallows handler errors (silently: no console) and strips content unless asked. */
export function makeEmitter(onEvent, eventContent = false) {
  return (type, meta = {}, content = undefined) => {
    if (typeof onEvent !== "function") return;
    try {
      onEvent(eventContent && content !== undefined ? { type, ...meta, ...content } : { type, ...meta });
    } catch {
      /* a broken handler must not break the run, and must not log */
    }
  };
}

// ---- abort helpers ---------------------------------------------------------

/** Resolve with `{aborted:true}` as soon as `signal` aborts, else with the promise's value. */
export function raceAbort(promise, signal) {
  if (!signal) return Promise.resolve(promise).then((value) => ({ value }));
  if (signal.aborted) {
    Promise.resolve(promise).catch(() => {}); // the late result is ignored
    return Promise.resolve({ aborted: true });
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve({ aborted: true });
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve({ value }); },
      (error) => { signal.removeEventListener("abort", onAbort); signal.aborted ? resolve({ aborted: true }) : reject(error); },
    );
  });
}

// ---- running one tool call ---------------------------------------------------

const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);
const scrubTokens = (s) => String(s).replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[key hidden]").replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "[key hidden]");

/** Cut a string to at most `max` UTF-8 bytes (on a character boundary). */
export function capBytes(text, max) {
  const n = byteLen(text);
  if (n <= max) return { text, truncated: false, bytes: n };
  let lo = 0, hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (byteLen(text.slice(0, mid)) <= max) lo = mid;
    else hi = mid - 1;
  }
  return { text: `${text.slice(0, lo)}\n[truncated: the tool result was ${n} bytes, the limit is ${max}]`, truncated: true, bytes: n };
}

/** Normalise what execute() returned into { content: string, isError }. */
export function normaliseResult(r) {
  if (typeof r === "string") return { content: r, isError: false };
  if (r && typeof r === "object" && "content" in r) {
    return { content: typeof r.content === "string" ? r.content : JSON.stringify(r.content), isError: r.isError === true };
  }
  return { content: r === undefined ? "" : JSON.stringify(r), isError: false };
}

const errorText = (code, message) => `Error (${code}): ${message}`;

/**
 * The per-run state the gate needs: { reg, approve, limits, signal, emit, used: {cost, bytes} }.
 * Returns { content, isError, ran, aborted? }; throws AgentError only for budget/total-byte limits.
 * The one approval rule: read-only tools run on their own; every other tool awaits
 * approve({tool, args, cost}) and the abort signal is re-checked after the wait.
 */
export async function runToolCall(call, st) {
  const { reg, approve, limits, signal, emit } = st;
  const meta = { id: call.id, name: call.name };
  const tool = reg.get(call.name);
  if (!tool) return { content: errorText("unknown_tool", `There is no tool named "${clip(String(call.name ?? ""), 64)}". Available: ${[...reg.keys()].join(", ")}.`), isError: true, ran: false };
  if (call.argumentsError) return { content: errorText("invalid_arguments", call.argumentsError), isError: true, ran: false };
  const args = call.arguments ?? {};
  const problems = validateArgs(tool.parameters, args);
  if (problems.length) return { content: errorText("invalid_arguments", problems.join("; ")), isError: true, ran: false };

  if (st.used.cost + tool.cost > limits.budget) {
    throw new AgentError("budget_exceeded", `Running ${tool.name} would exceed the run's budget (${limits.budget}).`, { limit: limits.budget, used: st.used.cost });
  }
  if (!tool.readOnly) {
    emit("approval_request", { ...meta, cost: tool.cost }, { args });
    let ok = false;
    if (typeof approve === "function") {
      let r;
      try {
        r = await raceAbort(approve({ tool: tool.name, args, cost: tool.cost, id: call.id }), signal);
      } catch {
        r = { value: false };
      }
      if (r.aborted || signal?.aborted) return { aborted: true };
      ok = r.value === true;
    }
    if (signal?.aborted) return { aborted: true };
    emit("approval_result", { ...meta, approved: ok });
    if (!ok) return { content: errorText("denied", "The user did not approve this action."), isError: true, ran: false };
  }
  if (signal?.aborted) return { aborted: true };
  st.used.cost += tool.cost;
  const started = Date.now();
  let res;
  try {
    const r = await raceAbort(Promise.resolve().then(() => tool.execute(args, { signal, id: call.id })), signal);
    if (r.aborted) return { aborted: true };
    res = normaliseResult(r.value);
  } catch (e) {
    res = { content: errorText(String(e?.code ?? "tool_failed"), clip(scrubTokens(e?.message ?? String(e)), 500)), isError: true };
  }
  const capped = capBytes(res.content, limits.maxToolResultBytes);
  st.used.bytes += byteLen(capped.text);
  if (st.used.bytes > limits.maxTotalToolBytes) {
    throw new AgentError("tool_bytes_exceeded", `Tool results in this run passed ${limits.maxTotalToolBytes} bytes.`, { limit: limits.maxTotalToolBytes, used: st.used.bytes });
  }
  emit("tool_result", { ...meta, ok: !res.isError, bytes: capped.bytes, truncated: capped.truncated, ms: Date.now() - started }, { content: capped.text });
  return { content: capped.text, isError: res.isError, ran: true };
}

// ---- history -----------------------------------------------------------------

/** Group messages into units: an assistant tool-call message with its tool results is one unit. */
export function toUnits(messages) {
  const units = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === "tool") continue; // orphan result (its call is not before it): dropped
    if (m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const ids = new Set(m.tool_calls.map((c) => c.id));
      const unit = [m];
      let j = i + 1;
      while (j < messages.length && messages[j].role === "tool") {
        if (ids.has(messages[j].tool_call_id)) unit.push(messages[j]);
        j++;
      }
      // Every call must have a result: fill a missing one so the pair stays valid.
      for (const c of m.tool_calls) {
        if (!unit.some((x) => x.role === "tool" && x.tool_call_id === c.id)) unit.push({ role: "tool", tool_call_id: c.id, content: errorText("not_run", "This call was not run.") });
      }
      units.push(unit);
      i = j - 1;
    } else units.push([m]);
  }
  return units;
}

/**
 * Trim history for one model call. System messages and the last user message are always kept;
 * the oldest other units go first, and a tool call never loses its result (or the reverse).
 */
export function trimHistory(messages, { maxHistoryMessages = Infinity, maxHistoryBytes = Infinity } = {}) {
  const units = toUnits(messages);
  const lastUser = units.map((u) => u[0].role).lastIndexOf("user");
  const pinned = (u, i) => u[0].role === "system" || i === lastUser || i === units.length - 1;
  const size = (u) => u.reduce((n, m) => n + byteLen(JSON.stringify(m)), 0);
  let count = units.reduce((n, u) => n + u.length, 0);
  let bytes = units.reduce((n, u) => n + size(u), 0);
  const keep = units.map(() => true);
  for (let i = 0; i < units.length && (count > maxHistoryMessages || bytes > maxHistoryBytes); i++) {
    if (pinned(units[i], i)) continue;
    keep[i] = false;
    count -= units[i].length;
    bytes -= size(units[i]);
  }
  const out = units.filter((_, i) => keep[i]).flat();
  return { messages: out, dropped: messages.length - out.length };
}

/** Assistant message carrying tool calls, in OpenAI form. */
export const assistantToolMessage = (text, calls) => ({
  role: "assistant",
  content: text ?? "",
  tool_calls: calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.argumentsError ? "{}" : JSON.stringify(c.arguments ?? {}) } })),
});

export const resolveLimits = (limits = {}) => {
  const l = { ...DEFAULT_LIMITS };
  for (const [k, v] of Object.entries(limits ?? {})) if (k in DEFAULT_LIMITS && typeof v === "number" && (v > 0 || (k === "budget" && v === 0))) l[k] = v;
  l.maxTurns = Math.max(1, Math.floor(l.maxTurns));
  return l;
};
