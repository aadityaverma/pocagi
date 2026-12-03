// Prompt engineering layer. Model-agnostic: it knows the catalog, not the model.
//
// Two earlier findings shape it (docs/superpowers/specs/2026-09-21-...):
//  * a small model copies any placeholder it is shown verbatim (`id=NAME` came
//    back in 10 of 10 replies), so the node shapes are taught ONLY through
//    complete examples with realistic values, never a template with blanks;
//  * it pads when unsure, so the prompt states a node budget.

import {
  CALLOUT_KINDS, CFG_KINDS, CHART_STYLES, CODE_LANGS, COLORS, EXAMPLES, EXAMPLES_V2, EXAMPLES_VIZ, GRAPH_LAYOUTS, INPUT_KINDS,
  LIMITS, TRENDS, typesFor,
} from "./catalog.js";

// One short gloss per node type. The shapes themselves come from the examples.
const GLOSS = {
  text: "text",
  heading: "heading",
  badge: `badge (color is one of ${COLORS.join(", ")})`,
  checklist: "checklist (items with label and checked)",
  checkbox: "checkbox",
  slider: "slider (min, max, value)",
  combo: "combo (dropdown: options and the selected one)",
  button: "button",
  progress: "progress (value from 0 to 1)",
  link: "link (an https url)",
  section: "section (title, open, children; children cannot be sections)",
  switch: "switch (on/off toggle)",
  radio: "radio (2 to 6 options, one selected)",
  number: "number (value, min, max, unit)",
  input: `input (value, hint, kind is one of ${INPUT_KINDS.join(", ")})`,
  color: "color (value like #3366ff)",
  date: "date (value like 2026-03-14)",
  rating: "rating (value 0 to 5)",
  sortable: "sortable (items the user can reorder)",
  divider: "divider",
  spinner: "spinner (something in progress)",
  callout: `callout (kind is one of ${CALLOUT_KINDS.join(", ")})`,
  stat: `stat (value, delta, trend is one of ${TRENDS.join(", ")})`,
  kv: "kv (key/value rows)",
  table: "table (columns and rows)",
  tabs: "tabs (title and md for each tab)",
  tree: "tree (items with children)",
  code: `code (lang is one of ${CODE_LANGS.join(", ")})`,
  chart: `chart (series of [x, y] points, style is one of ${CHART_STYLES.join(", ")})`,
  bars: "bars (bar chart of labelled values)",
  boxplot: "boxplot (min, q1, median, q3, max per box)",
  band: "band (a line with an uncertainty band: [x, mean, spread] points)",
  heatmap: "heatmap (a grid of numbers with row and column labels)",
  timeline: "timeline (rows of start/end segments with a state)",
  graph: `graph (nodes and edges, layout is one of ${GRAPH_LAYOUTS.join(", ")})`,
  cfg: `cfg (control-flow blocks with code lines, edge kind is one of ${CFG_KINDS.join(", ")})`,
  bubbles: "bubbles (sized circles for proportions)",
};

function rules(profile) {
  const types = typesFor(profile).map((t) => GLOSS[t]).join(", ");
  return `You turn a request into a small interactive UI. Reply with ONLY a JSON array, no code fences and no other text.

- The array has 2 to ${LIMITS.topLevelNodes} nodes. The first node is always a text node: one or two friendly sentences.
- The second node is something the user can act on (a checklist, slider, input, button and so on), not a heading.
- Node types: ${types}.
- In text you may use markdown: **bold**, *italic*, ==highlight==, \`code\`, ~~strike~~, and emoji.
- Use specific, realistic values taken from the request. Never write generic words like "string", "label" or "Item 1".
- Prefer the few nodes that fit the request over many.
- If the user's message lists "My changes to your UI", those are their answers to your last reply: respond to them and show the next useful step.`;
}

/** The examples a profile shows the model. */
export function examplesFor(profile = "full") {
  switch (profile) {
    case "core":
      return EXAMPLES;
    case "viz":
      return [...EXAMPLES, ...EXAMPLES_VIZ];
    case "all":
      return [...EXAMPLES, ...EXAMPLES_V2, ...EXAMPLES_VIZ];
    default:
      return [...EXAMPLES, ...EXAMPLES_V2];
  }
}

const typesIn = (reply) => reply.flatMap((n) => [n.type, ...(n.children ?? []).map((c) => c.type)]);

/**
 * Dynamic few-shot: of the profile's examples keep those that demonstrate a
 * routed type (best match last, where the model weights it most). A prompt that
 * showed every type made the model copy the first one it saw. No match -> the
 * profile's normal examples.
 */
export function focusExamples(pool, focus) {
  if (!focus?.length) return pool;
  const scored = pool
    .map((e) => ({ e, rank: Math.min(...focus.map((t) => (typesIn(e.reply).includes(t) ? focus.indexOf(t) : 99))) }))
    .filter((x) => x.rank < 99);
  if (!scored.length) return pool;
  // Worst-ranked first so the best match sits last; at most 2 examples.
  return scored.sort((a, b) => b.rank - a.rank).slice(-2).map((x) => x.e);
}

/** The system prompt text, with the few-shot examples inline. */
export function buildSystemPrompt({ profile = "full", examples, focus } = {}) {
  const shots = (examples ?? focusExamples(examplesFor(profile), focus))
    .map((e) => `Request: ${e.user}\nReply: ${JSON.stringify(e.reply)}`)
    .join("\n\n");
  return `${rules(profile)}\n\nExamples:\n\n${shots}`;
}

/**
 * @param {{role:string, content:string}[]} turns user/assistant turns only
 * @param {{maxTurns?:number, profile?:string, focus?:string[]}} opts
 */
export function buildMessages(turns, { maxTurns = 40, profile = "full", system, focus } = {}) {
  // `pinned` survives so the context trimmer can protect those messages.
  const kept = turns.filter((m) => m.role === "user" || m.role === "assistant").slice(-maxTurns);
  return [{ role: "system", content: system ?? buildSystemPrompt({ profile, focus }) }, ...kept];
}
