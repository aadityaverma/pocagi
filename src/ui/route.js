// Deterministic intent routing: request text -> which element types fit.
//
// A 360M model given 28 node types picks the familiar ones (checkbox, section)
// whatever was asked: on 20 prompts that clearly call for a date, a table, an
// input... it produced almost none. Routing does the choosing in plain code and
// the schema then forces the first widget to be one of the routed types.
// Model-agnostic: it reads the user's words, never the model's output.
//
// Rules are ordered; the first three distinct types win. No match -> null, and
// the harness falls back to "any interactive widget".

const RULES = [
  // ---- visualisations: strong, unambiguous keywords first
  [/\b(flow ?charts?|control[- ]flow|cfg|basic blocks?|branch(es)? (and|or) loops?|if\/else (flow|logic))\b/i, ["cfg"]],
  [/\b(markov|state machines?|transition (graph|diagram)|dependenc(y|ies) (graph|map)|network (graph|diagram)|graph of|node[- ]link|org(anisation|anization)? chart|architecture diagram|how .* (connect|fit together|depend))\b/i, ["graph"]],
  [/\b(heat ?maps?|correlations?|confusion matrix|matrix of)\b/i, ["heatmap"]],
  [/\b(box ?plots?|quartiles?|percentiles?|outliers?|distribution of|spread of)\b/i, ["boxplot"]],
  [/\b(uncertaint(y|ies)|confidence (interval|band)|error bands?|variance|\u00b1|mean (and|with) (spread|deviation))\b/i, ["band"]],
  [/\b(timelines?|gantt|states? over time|on\/off history|phases of|schedule of states)\b/i, ["timeline"]],
  [/\b(market share|share of|proportions?|bubbles?|breakdown of|composition|portions?)\b/i, ["bubbles"]],
  [/\b(bar (charts?|graphs?)|histograms?|by (month|category|region|source|team|product))\b/i, ["bars"]],
  [/\b(trends?|over time|time series|plot|charts?|curves?|line (charts?|graphs?)|sine|cosine|trig|loss|accuracy|growth|history of|scatter)\b/i, ["chart"]],
  [/\b(date|appointment|book(ing)?|schedule[ds]?|remind(er)?s?|birthday|deadline|rsvp|due|calendar|when)\b/i, ["date"]],
  // "rate" alone is ambiguous ("error rate"), so only the verb form counts.
  [/\b(ratings?|reviews?|stars?|how (was|did)|satisfaction|rated|rate (the|my|this|that|it|our|a|an|your))\b/i, ["rating"]],
  [/\b(colou?rs?|theme|palette|brand(ing)?|accent|hue)\b/i, ["color"]],
  [/\b(form|sign.?up|register|contact|feedback|survey|email|address|enroll|apply|application|subscribe|newsletter)\b/i, ["input"]],
  [/\b(compare|comparison|versus|vs\.?|differences?|table|columns?|line items|invoice|per (day|week)|weekly|monday|spec(s|ification)?s?)\b/i, ["table", "tabs"]],
  [/\b(stats?|metrics?|kpis?|revenue|uptime|sales|overview|dashboard|health|analytics|summary|report|status report)\b/i, ["stat", "kv"]],
  [/\b(code|python|javascript|js|rust|bash|shell|sql|snippet|function|loop|regex|command|git|api|curl|script|syntax)\b/i, ["code", "tabs"]],
  [/\b(rank|prioriti[sz]e|reorder|sort|order of|top \d+|ranking|sequence|steps? in order)\b/i, ["sortable"]],
  [/\b(folders?|director(y|ies)|structure|hierarch(y|ical)|tree|categories|outline|taxonomy|file layout)\b/i, ["tree"]],
  [/\b(deploy(ment)?|pipeline|in progress|running|loading|backup|syncing|building|installing|uploading|still)\b/i, ["spinner", "progress"]],
  [/\b(choose|pick|select|which|size|option|plan|tier|flavou?r|toppings?)\b/i, ["radio", "combo"]],
  [/\b(enable|disable|toggle|notifications?|settings?|preferences?|controls?|turn (on|off)|on\/off|switches?)\b/i, ["switch", "slider"]],
  [/\b(how (many|much)|amount|quantity|count|temperature|angle|weight|hours?|minutes?|degrees?|sleep)\b/i, ["number", "slider"]],
  [/\b(to-?do|checklist|tasks?|packing|groceries|shopping|things to)\b/i, ["checklist"]],
];

/**
 * @param {string} text the user's request
 * @param {{types?: string[]}} opts `types`: only hint types the active profile
 *   actually offers (hinting a node the schema forbids would mislead the model).
 * @returns {string[]|null} up to 3 node types that fit `text`, best first.
 */
export function route(text, { types: allowed } = {}) {
  const out = [];
  for (const [re, types] of RULES) {
    if (!re.test(text)) continue;
    for (const t of types) if (!out.includes(t) && (!allowed || allowed.includes(t))) out.push(t);
    if (out.length >= 3) break;
  }
  return out.length ? out.slice(0, 3) : null;
}

/** One line appended to the user turn so the prompt agrees with the schema. */
export function hintLine(types) {
  return types?.length ? `\n(Use ${types.length > 1 ? "these node types" : "this node type"}: ${types.join(", ")}.)` : "";
}
