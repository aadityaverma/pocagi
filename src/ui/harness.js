// The harness: one turn of "request in, validated nodes out", independent of
// the model and the engine. Prompt engineering (prompt.js), constrained
// decoding (catalog.js) and the deterministic layer (deterministic.js) are
// composed here and nowhere else.

import { lightReplySchema, replySchema, replyEbnf, typesFor } from "./catalog.js";
import { buildMessages } from "./prompt.js";
import { parseAndValidate } from "./deterministic.js";
import { route, hintLine } from "./route.js";
import { trimToBudget } from "./context.js";
import { runCalcFallback, factLine, calcNodeMd } from "./calc_fallback.js";
import { sourcesBlock, sourceList } from "./search/index.js";

/**
 * `constraint`: "schema" (json_object + schema), "light" (its shape only, for tablets), "ebnf" (grammar), "none".
 * An engine that cannot constrain gets none regardless.
 */
export function buildResponseFormat(constraint, profile = "full", first) {
  switch (constraint) {
    case "schema":
      return { type: "json_object", schema: JSON.stringify(replySchema({ profile, first })) };
    case "light":
      return { type: "json_object", schema: JSON.stringify(lightReplySchema({ profile })) };
    case "ebnf":
      return { type: "grammar", grammar: replyEbnf() };
    default:
      return undefined;
  }
}

// Penalties measured on the constrained arm: against plain schema decoding they
// took strict parse 80% -> 100%, replies with a widget 50% -> 90%, and removed
// the max-token cutoffs, because they stop the model looping on a node or digit.
// (An earlier finding that penalties hurt applied to the unconstrained 7-tag
// DSL, which this path does not use.)
export const DEFAULT_SAMPLING = { frequency_penalty: 0.4, presence_penalty: 0.4 };
export const DEFAULTS = {
  constraint: "schema",
  temperature: 0.3,
  maxTokens: 400,
  sampling: DEFAULT_SAMPLING,
  profile: "full",
  // true | "hint": tell the model which node types fit (default). "narrow": also
  // narrow the schema's first widget slot. EXPERIMENTAL: every distinct schema costs
  // a ~10 s grammar compile and several in a row exhaust the WASM heap (Aborted()).
  route: "hint",
  // Dynamic few-shot: show only the examples for the routed types (see prompt.focusExamples).
  focus: true,
};

/**
 * Run one UI turn.
 * @param engine an Engine (see engine.js)
 * @param turns  user/assistant turns; the system prompt is added here
 * @param opts   { constraint, temperature, maxTokens, seed, sampling }
 * @param onToken streamed raw text deltas
 * @returns {{ raw, nodes, issues, constrained, constraint, stats }}
 */
// An explicit `undefined` must not override a default (`{...a, k: undefined}`
// would), or an arm that merely omits `sampling` silently loses the penalties.
const defined = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));

// The app appends the user's widget changes after this marker. Route on what the
// user typed, not on widget labels from the previous reply.
export const CHANGES_MARKER = "\n\nMy changes to your UI:";
const LEGACY_STATE_MARKER = "\n\nCurrent UI state:";

/** The part of a user turn the user actually typed. */
export function typedText(content) {
  return String(content).split(CHANGES_MARKER)[0].split(LEGACY_STATE_MARKER)[0];
}

export function prepareUiRequest(engine, turns, opts = {}) {
  const o = { ...DEFAULTS, ...defined(opts) };
  const constraint = engine.capabilities.constrained ? o.constraint : "none";
  // Routing reads the LAST user turn. It narrows the schema's first widget slot
  // (only meaningful when constrained) and tells the model in plain words.
  const lastUser = [...turns].reverse().find((m) => m.role === "user")?.content ?? "";
  const routed = o.route ? route(typedText(lastUser), { types: typesFor(o.profile) }) : null;
  const withHint = routed
    ? turns.map((m, i) => (i === turns.length - 1 && m.role === "user" ? { ...m, content: m.content + hintLine(routed) } : m))
    : turns;
  const built = buildMessages(withHint, { profile: o.profile, focus: o.focus && routed ? routed : undefined });
  // Device-aware budget (from the worker's contextPlan); without one, send as built.
  const trimmed = o.contextBudget ? trimToBudget(built, o.contextBudget) : null;
  return {
    constraint,
    routed,
    context: trimmed ? { used: trimmed.used, budget: trimmed.budget, dropped: trimmed.dropped, shortened: trimmed.shortened } : null,
    request: {
      messages: trimmed ? trimmed.messages : built.map(({ pinned, ...m }) => m),
      temperature: o.temperature,
      maxTokens: o.maxTokens,
      seed: o.seed,
      sampling: o.sampling,
      responseFormat: buildResponseFormat(constraint, o.profile, o.route === "narrow" ? (routed ?? undefined) : undefined),
    },
  };
}

export async function runUiTurn(engine, turns, opts = {}, onToken) {
  const { constraint, request, routed, context } = prepareUiRequest(engine, turns, opts);
  // Web search (B3), OFF unless opts.search.enabled. Runs before generation on what the user
  // typed; the "Sources" block is appended to the last user message of this request only and
  // sized to what is left of the context budget. A failed search never fails the turn: the
  // reply is generated without it and the typed errors come back in `sources.errors`.
  let sources;
  if (opts.search?.enabled && typeof opts.search.run === "function") {
    const lastTyped = typedText([...turns].reverse().find((m) => m.role === "user")?.content ?? "");
    let outcome;
    try {
      outcome = await opts.search.run(lastTyped);
    } catch (e) {
      outcome = { query: "", results: [], errors: [{ code: "permanent", message: "Search failed before it could start." }], sources: [] };
    }
    const left = context ? Math.max(0, context.budget - context.used) : Infinity;
    const block = sourcesBlock(outcome, { maxTokens: Math.min(opts.search.maxTokens ?? 600, left) });
    if (block.text) {
      const msgs = request.messages.slice();
      const i = msgs.map((m) => m.role).lastIndexOf("user");
      if (i >= 0) msgs[i] = { ...msgs[i], content: `${msgs[i].content}\n\n${block.text}` };
      request.messages = msgs;
    }
    sources = { query: outcome.query, items: sourceList(block.items), errors: outcome.errors ?? [], masked: outcome.masked ?? {} };
  }
  // Calculator fallback (A7), OFF unless opts.calcFallback. Runs on what the user typed,
  // adds the formula + result as a fact to the last user message of this request only.
  let calc = null;
  if (opts.calcFallback) {
    const lastUser = [...turns].reverse().find((m) => m.role === "user")?.content ?? "";
    calc = await runCalcFallback(engine, typedText(lastUser), { seed: opts.seed });
    if (calc) {
      const msgs = request.messages.slice();
      const i = msgs.map((m) => m.role).lastIndexOf("user");
      if (i >= 0) msgs[i] = { ...msgs[i], content: `${msgs[i].content}\n\n${factLine(calc)}` };
      request.messages = msgs;
    }
  }
  const res = await engine.chat(request, onToken);
  const { nodes, issues } = parseAndValidate(res.text);
  // Deterministic: the reply always shows the formula when the fallback fired.
  if (calc) nodes.splice(Math.min(1, nodes.length), 0, { type: "text", md: calcNodeMd(calc) });
  return {
    ...(sources ? { sources } : {}),
    calc,
    raw: res.text,
    nodes,
    issues,
    constraint,
    routed,
    constrained: constraint !== "none",
    stats: { elapsedMs: res.elapsedMs, tokens: res.tokens, finish: res.finish },
  };
}

/**
 * Compile the constant output grammar before the first real request. Without
 * this the user's first message pays a ~10 s compile.
 */
export async function warmUp(engine, { profile = DEFAULTS.profile, constraint = DEFAULTS.constraint } = {}) {
  if (!engine.capabilities.constrained || constraint === "none") return;
  await engine.chat(
    {
      messages: buildMessages([{ role: "user", content: "hi" }], { profile }),
      temperature: 0,
      maxTokens: 1,
      responseFormat: buildResponseFormat(constraint, profile),
    },
    () => {},
  );
}
