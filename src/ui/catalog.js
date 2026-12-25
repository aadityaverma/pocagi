// The node catalog: ONE description of what a reply may contain.
//
// Everything that constrains or checks a reply is derived from it -- the JSON
// schema and EBNF grammar handed to the engine, the limits the deterministic
// validator enforces, and the vocabulary the prompt teaches. Adding a node type
// here is the only edit needed for the harness side (the Rust renderer still
// needs a matching variant; see docs/ui-node-contract.md).
//
// Pure data and pure functions: no DOM, no worker, no model. Runs under
// `node --test`.

export const COLORS = ["gray", "red", "orange", "yellow", "green", "blue", "purple"];

export const LIMITS = {
  topLevelNodes: 6,
  textMd: 200,
  headingMd: 60,
  badgeLabel: 24,
  label: 60,
  buttonLabel: 40,
  checklistItems: 8,
  comboOptions: 6,
  sectionChildren: 4,
  url: 200,
  optionLabel: 30,
  unit: 8,
  inputValue: 120,
  inputHint: 60,
  sortableItems: 8,
  sortableItem: 40,
  spinnerLabel: 40,
  calloutMd: 160,
  statLabel: 30,
  statValue: 16,
  statDelta: 12,
  formula: 200,
  kvItems: 8,
  kvKey: 30,
  kvValue: 60,
  tableCols: 4,
  tableRows: 6,
  tableCol: 20,
  tableCell: 40,
  tabs: 4,
  tabTitle: 24,
  tabMd: 160,
  treeItems: 6,
  treeChildren: 6,
  treeText: 40,
  codeLen: 300,
  ratingMax: 5,
  // v3 visualisations
  vizTitle: 40,
  axisLabel: 24,
  chartSeries: 4,
  seriesName: 24,
  chartPoints: 32,
  barItems: 16,
  barLabel: 20,
  boxItems: 8,
  bandPoints: 32,
  heatSize: 12,
  heatLabel: 12,
  timelineRows: 6,
  timelineSegments: 8,
  timelineLabel: 20,
  timelineState: 16,
  graphNodes: 20,
  graphEdges: 40,
  graphId: 12,
  graphLabel: 20,
  graphEdgeLabel: 12,
  cfgBlocks: 8,
  cfgLines: 6,
  cfgLine: 40,
  cfgId: 10,
  cfgEdges: 14,
  bubbleItems: 16,
  bubbleLabel: 16,
  bubbleGroup: 12,
};

export const INPUT_KINDS = ["text", "multiline", "password"];
export const CALLOUT_KINDS = ["info", "success", "warning", "error"];
export const TRENDS = ["up", "down", "flat"];
export const CHART_STYLES = ["line", "step", "area", "scatter"];
export const GRAPH_LAYOUTS = ["force", "tree", "grid", "circle", "random"];
export const CFG_KINDS = ["next", "true", "false"];
export const CODE_LANGS = ["rust", "python", "javascript", "json", "bash", "html", "sql", "text"];

// Field order matters: the grammar emits keys in this order, and the Rust side
// serialises in this order. `type` is always first.
export const NODES = {
  text: { fields: ["md"], leaf: true },
  heading: { fields: ["md"], leaf: true },
  badge: { fields: ["label", "color"], leaf: true },
  checklist: { fields: ["items"], leaf: true },
  checkbox: { fields: ["label", "checked"], leaf: true },
  slider: { fields: ["label", "min", "max", "value"], leaf: true },
  combo: { fields: ["label", "options", "selected"], leaf: true },
  button: { fields: ["label"], leaf: true },
  progress: { fields: ["label", "value"], leaf: true },
  link: { fields: ["label", "url"], leaf: true },
  section: { fields: ["title", "open", "children"], leaf: false },
  // v2 (see docs/egui-element-map.md)
  switch: { fields: ["label", "checked"], leaf: true },
  radio: { fields: ["label", "options", "selected"], leaf: true },
  number: { fields: ["label", "value", "min", "max", "unit"], leaf: true },
  input: { fields: ["label", "value", "hint", "kind"], leaf: true },
  color: { fields: ["label", "value"], leaf: true },
  date: { fields: ["label", "value"], leaf: true },
  rating: { fields: ["label", "value"], leaf: true },
  sortable: { fields: ["label", "items"], leaf: true },
  divider: { fields: [], leaf: true },
  spinner: { fields: ["label"], leaf: true },
  callout: { fields: ["kind", "md"], leaf: true },
  stat: { fields: ["label", "value", "delta", "trend"], leaf: true },
  kv: { fields: ["items"], leaf: true },
  table: { fields: ["columns", "rows"], leaf: true },
  tabs: { fields: ["tabs"], leaf: true },
  tree: { fields: ["title", "items"], leaf: true },
  code: { fields: ["lang", "code"], leaf: true },
  // v3 visualisations (egui_plot, egui_graphs, egui-cfg; see docs/viz-element-map.md)
  chart: { fields: ["title", "x_label", "y_label", "series"], leaf: true },
  bars: { fields: ["title", "y_label", "bars"], leaf: true },
  boxplot: { fields: ["title", "y_label", "boxes"], leaf: true },
  band: { fields: ["title", "x_label", "y_label", "name", "points"], leaf: true },
  heatmap: { fields: ["title", "x_labels", "y_labels", "values"], leaf: true },
  timeline: { fields: ["title", "rows"], leaf: true },
  graph: { fields: ["title", "directed", "layout", "nodes", "edges"], leaf: true },
  cfg: { fields: ["title", "blocks", "edges"], leaf: true },
  bubbles: { fields: ["title", "items"], leaf: true },
};

// Optional fields that are valid on a node but NOT in the constrained-decoding
// grammar (a model is not asked to emit them yet; shares and sheet-to-app do).
// `formula`: a spreadsheet-style expression over slider/number labels, see
// src/docs/formula/expr_syntax.js. Kept out of nodeSchema() so the schema size
// and the grammar compile time are unchanged.
export const OPTIONAL_FIELDS = { stat: ["formula"] };

export const VIZ_TYPES = ["chart", "bars", "boxplot", "band", "heatmap", "timeline", "graph", "cfg", "bubbles"];

export const CORE_TYPES = [
  "text", "heading", "badge", "checklist", "checkbox", "slider", "combo",
  "button", "progress", "link", "section",
];

export const NODE_TYPES = Object.keys(NODES);
export const LEAF_TYPES = NODE_TYPES.filter((t) => NODES[t].leaf);
// What may follow the leading text node when decoding is constrained.
export const BODY_TYPES = NODE_TYPES.filter((t) => t !== "text");

// Types that carry no interaction of their own: decoration and status. They may
// appear after the first widget but must not satisfy "a widget follows the text".
export const PASSIVE_TYPES = ["text", "heading", "divider", "spinner", "badge", "callout"];

/** Node types a profile exposes to the model. `core` keeps the prompt small. */
export const FULL_TYPES = NODE_TYPES.filter((t) => !VIZ_TYPES.includes(t));

export function typesFor(profile = "full") {
  switch (profile) {
    case "core":
      return CORE_TYPES;
    case "viz":
      return [...CORE_TYPES, ...VIZ_TYPES];
    case "all":
      return NODE_TYPES;
    default:
      return FULL_TYPES;
  }
}
// The slot straight after the text must be something the user can act on. With
// `heading` allowed there, 24 of 30 measured replies were text + heading and
// stopped: 30% had no widget at all.
export const WIDGET_TYPES = NODE_TYPES.filter((t) => !PASSIVE_TYPES.includes(t));

// ---------------------------------------------------------------- JSON schema

const str = (max) => ({ type: "string", minLength: 1, maxLength: max });

// A fixed-size numeric tuple, e.g. [x, y].
const pair = (n) => ({ type: "array", minItems: n, maxItems: n, items: { type: "number" } });
const ref = (t) => ({ $ref: `#/$defs/${t}` });

function nodeSchema(type, allowed = NODE_TYPES) {
  const t = { const: type };
  switch (type) {
    case "text":
      return obj({ type: t, md: str(LIMITS.textMd) });
    case "heading":
      return obj({ type: t, md: str(LIMITS.headingMd) });
    case "badge":
      return obj({ type: t, label: str(LIMITS.badgeLabel), color: { enum: COLORS } });
    case "checklist":
      return obj({
        type: t,
        items: {
          type: "array",
          minItems: 1,
          maxItems: LIMITS.checklistItems,
          items: obj({ label: str(LIMITS.label), checked: { type: "boolean" } }),
        },
      });
    case "checkbox":
      return obj({ type: t, label: str(LIMITS.label), checked: { type: "boolean" } });
    case "slider":
      return obj({
        type: t,
        label: str(LIMITS.label),
        min: { type: "number" },
        max: { type: "number" },
        value: { type: "number" },
      });
    case "combo":
      return obj({
        type: t,
        label: str(LIMITS.label),
        options: {
          type: "array",
          minItems: 1,
          maxItems: LIMITS.comboOptions,
          items: str(LIMITS.optionLabel),
        },
        selected: str(LIMITS.optionLabel),
      });
    case "button":
      return obj({ type: t, label: str(LIMITS.buttonLabel) });
    case "progress":
      return obj({ type: t, label: str(LIMITS.label), value: { type: "number" } });
    case "link":
      return obj({ type: t, label: str(LIMITS.label), url: str(LIMITS.url) });
    case "section":
      return obj({
        type: t,
        title: str(LIMITS.label),
        open: { type: "boolean" },
        children: {
          type: "array",
          minItems: 1,
          maxItems: LIMITS.sectionChildren,
          items: { anyOf: LEAF_TYPES.filter((l) => allowed.includes(l)).map(ref) },
        },
      });
    case "switch":
      return obj({ type: t, label: str(LIMITS.label), checked: { type: "boolean" } });
    case "radio":
      return obj({
        type: t,
        label: str(LIMITS.label),
        options: { type: "array", minItems: 2, maxItems: LIMITS.comboOptions, items: str(LIMITS.optionLabel) },
        selected: str(LIMITS.optionLabel),
      });
    case "number":
      return obj({
        type: t,
        label: str(LIMITS.label),
        value: { type: "number" },
        min: { type: "number" },
        max: { type: "number" },
        unit: { type: "string", maxLength: LIMITS.unit },
      });
    case "input":
      return obj({
        type: t,
        label: str(LIMITS.label),
        value: { type: "string", maxLength: LIMITS.inputValue },
        hint: { type: "string", maxLength: LIMITS.inputHint },
        kind: { enum: INPUT_KINDS },
      });
    case "color":
      return obj({ type: t, label: str(LIMITS.label), value: { type: "string", minLength: 7, maxLength: 7 } });
    case "date":
      return obj({
        type: t,
        label: str(LIMITS.label),
        value: { type: "string", minLength: 10, maxLength: 10 },
      });
    case "rating":
      return obj({ type: t, label: str(LIMITS.label), value: { enum: [0, 1, 2, 3, 4, 5] } });
    case "sortable":
      return obj({
        type: t,
        label: str(LIMITS.label),
        items: { type: "array", minItems: 2, maxItems: LIMITS.sortableItems, items: str(LIMITS.sortableItem) },
      });
    case "divider":
      return obj({ type: t });
    case "spinner":
      return obj({ type: t, label: str(LIMITS.spinnerLabel) });
    case "callout":
      return obj({ type: t, kind: { enum: CALLOUT_KINDS }, md: str(LIMITS.calloutMd) });
    case "stat":
      return obj({
        type: t,
        label: str(LIMITS.statLabel),
        value: str(LIMITS.statValue),
        delta: { type: "string", maxLength: LIMITS.statDelta },
        trend: { enum: TRENDS },
      });
    case "kv":
      return obj({
        type: t,
        items: {
          type: "array",
          minItems: 1,
          maxItems: LIMITS.kvItems,
          items: obj({ key: str(LIMITS.kvKey), value: str(LIMITS.kvValue) }),
        },
      });
    case "table":
      return obj({
        type: t,
        columns: { type: "array", minItems: 2, maxItems: LIMITS.tableCols, items: str(LIMITS.tableCol) },
        rows: {
          type: "array",
          minItems: 1,
          maxItems: LIMITS.tableRows,
          items: { type: "array", minItems: 2, maxItems: LIMITS.tableCols, items: { type: "string", maxLength: LIMITS.tableCell } },
        },
      });
    case "tabs":
      return obj({
        type: t,
        tabs: {
          type: "array",
          minItems: 2,
          maxItems: LIMITS.tabs,
          items: obj({ title: str(LIMITS.tabTitle), md: str(LIMITS.tabMd) }),
        },
      });
    case "tree":
      return obj({
        type: t,
        title: str(LIMITS.treeText),
        items: {
          type: "array",
          minItems: 1,
          maxItems: LIMITS.treeItems,
          items: obj({
            label: str(LIMITS.treeText),
            children: { type: "array", maxItems: LIMITS.treeChildren, items: str(LIMITS.treeText) },
          }),
        },
      });
    case "code":
      return obj({ type: t, lang: { enum: CODE_LANGS }, code: str(LIMITS.codeLen) });
    case "chart":
      return obj({
        type: t,
        title: str(LIMITS.vizTitle),
        x_label: { type: "string", maxLength: LIMITS.axisLabel },
        y_label: { type: "string", maxLength: LIMITS.axisLabel },
        series: {
          type: "array",
          minItems: 1,
          maxItems: LIMITS.chartSeries,
          items: obj({
            name: str(LIMITS.seriesName),
            style: { enum: CHART_STYLES },
            points: { type: "array", minItems: 2, maxItems: LIMITS.chartPoints, items: pair(2) },
          }),
        },
      });
    case "bars":
      return obj({
        type: t,
        title: str(LIMITS.vizTitle),
        y_label: { type: "string", maxLength: LIMITS.axisLabel },
        bars: {
          type: "array",
          minItems: 1,
          maxItems: LIMITS.barItems,
          items: obj({ label: str(LIMITS.barLabel), value: { type: "number" } }),
        },
      });
    case "boxplot":
      return obj({
        type: t,
        title: str(LIMITS.vizTitle),
        y_label: { type: "string", maxLength: LIMITS.axisLabel },
        boxes: {
          type: "array",
          minItems: 1,
          maxItems: LIMITS.boxItems,
          items: obj({
            label: str(LIMITS.barLabel),
            min: { type: "number" },
            q1: { type: "number" },
            median: { type: "number" },
            q3: { type: "number" },
            max: { type: "number" },
          }),
        },
      });
    case "band":
      return obj({
        type: t,
        title: str(LIMITS.vizTitle),
        x_label: { type: "string", maxLength: LIMITS.axisLabel },
        y_label: { type: "string", maxLength: LIMITS.axisLabel },
        name: str(LIMITS.seriesName),
        points: { type: "array", minItems: 2, maxItems: LIMITS.bandPoints, items: pair(3) },
      });
    case "heatmap":
      return obj({
        type: t,
        title: str(LIMITS.vizTitle),
        x_labels: { type: "array", maxItems: LIMITS.heatSize, items: { type: "string", maxLength: LIMITS.heatLabel } },
        y_labels: { type: "array", maxItems: LIMITS.heatSize, items: { type: "string", maxLength: LIMITS.heatLabel } },
        values: {
          type: "array",
          minItems: 1,
          maxItems: LIMITS.heatSize,
          items: { type: "array", minItems: 1, maxItems: LIMITS.heatSize, items: { type: "number" } },
        },
      });
    case "timeline":
      return obj({
        type: t,
        title: str(LIMITS.vizTitle),
        rows: {
          type: "array",
          minItems: 1,
          maxItems: LIMITS.timelineRows,
          items: obj({
            label: str(LIMITS.timelineLabel),
            segments: {
              type: "array",
              minItems: 1,
              maxItems: LIMITS.timelineSegments,
              items: obj({ start: { type: "number" }, end: { type: "number" }, state: str(LIMITS.timelineState) }),
            },
          }),
        },
      });
    case "graph":
      return obj({
        type: t,
        title: str(LIMITS.vizTitle),
        directed: { type: "boolean" },
        layout: { enum: GRAPH_LAYOUTS },
        nodes: {
          type: "array",
          minItems: 2,
          maxItems: LIMITS.graphNodes,
          items: obj({ id: str(LIMITS.graphId), label: { type: "string", maxLength: LIMITS.graphLabel } }),
        },
        edges: {
          type: "array",
          maxItems: LIMITS.graphEdges,
          items: obj({
            from: str(LIMITS.graphId),
            to: str(LIMITS.graphId),
            label: { type: "string", maxLength: LIMITS.graphEdgeLabel },
          }),
        },
      });
    case "cfg":
      return obj({
        type: t,
        title: str(LIMITS.vizTitle),
        blocks: {
          type: "array",
          minItems: 2,
          maxItems: LIMITS.cfgBlocks,
          items: obj({
            id: str(LIMITS.cfgId),
            code: { type: "array", minItems: 1, maxItems: LIMITS.cfgLines, items: str(LIMITS.cfgLine) },
          }),
        },
        edges: {
          type: "array",
          maxItems: LIMITS.cfgEdges,
          items: obj({ from: str(LIMITS.cfgId), to: str(LIMITS.cfgId), kind: { enum: CFG_KINDS } }),
        },
      });
    case "bubbles":
      return obj({
        type: t,
        title: str(LIMITS.vizTitle),
        items: {
          type: "array",
          minItems: 2,
          maxItems: LIMITS.bubbleItems,
          items: obj({
            label: str(LIMITS.bubbleLabel),
            value: { type: "number" },
            group: { type: "string", maxLength: LIMITS.bubbleGroup },
          }),
        },
      });
    default:
      throw new Error(`unknown node type ${type}`);
  }
}

function obj(properties) {
  return {
    type: "object",
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  };
}

/**
 * Schema for the whole reply. `text` is required first via prefixItems; the
 * remaining slots take any node. Returned as an object so callers can tweak it
 * (the eval varies it); `JSON.stringify` it for `response_format.schema`.
 */
export function replySchema({ profile = "full", first } = {}) {
  const allowed = typesFor(profile);
  // `first` (from the router) narrows what may follow the text node. Passive
  // types are allowed there when explicitly routed (e.g. spinner for "status").
  const routed = first?.filter((t) => allowed.includes(t));
  const widgets = routed?.length ? routed : WIDGET_TYPES.filter((t) => allowed.includes(t));
  const body = BODY_TYPES.filter((t) => allowed.includes(t));
  // Each node is defined ONCE and referenced. Inlining them (a `section` repeats
  // every leaf schema, and the array allows `section` in two slots) made the
  // 28-type schema ~29 KB with each leaf ~5 times, and the WASM grammar
  // compiler aborted on it.
  const $defs = {};
  for (const t of new Set(["text", ...widgets, ...body])) $defs[t] = nodeSchema(t, allowed);
  return {
    $defs,
    type: "array",
    // Without a floor the model writes a title and stops: the first measured
    // run had 0% of replies containing a widget. Text first, then at least one
    // interactive node (never a heading or other passive node).
    minItems: 2,
    maxItems: LIMITS.topLevelNodes,
    prefixItems: [ref("text"), { anyOf: widgets.map(ref) }],
    items: { anyOf: body.map(ref) },
  };
}

/**
 * The shape of a reply without the fields of each node: text first, then a widget, then any node,
 * each an object whose `type` is a real one. Compiles in 0.3 s where replySchema took 36 s (see
 * grammar_policy.js); parseAndValidate repairs or drops what the fields get wrong.
 */
export function lightReplySchema({ profile = "full" } = {}) {
  const allowed = typesFor(profile);
  const node = (types) => ({ type: "object", properties: { type: { enum: types } }, required: ["type"], additionalProperties: true });
  return {
    type: "array",
    minItems: 2,
    maxItems: LIMITS.topLevelNodes,
    prefixItems: [
      { type: "object", properties: { type: { const: "text" }, md: { type: "string" } }, required: ["type", "md"], additionalProperties: false },
      node(WIDGET_TYPES.filter((t) => allowed.includes(t))),
    ],
    items: node(BODY_TYPES.filter((t) => allowed.includes(t))),
  };
}

/**
 * The same schema wrapped in an object, for engines whose `json_object` mode
 * insists on an object root. The harness unwraps `nodes`.
 */
export function wrappedReplySchema(opts) {
  const { $defs, ...arr } = replySchema(opts);
  return { $defs, ...obj({ nodes: arr }) };
}

// ----------------------------------------------------------------------- EBNF

/**
 * An EBNF grammar (xgrammar dialect: `::=`, `|`, `*`, `?`, `{m,n}`, `#`
 * comments) accepting exactly the compact reply format. Whitespace is fixed to
 * nothing between tokens, which both shortens output and removes the failure
 * where a constrained model emits an unbounded run of spaces.
 */
export function replyEbnf() {
  // Core node set only. Counted repetition made this grammar ~25x slower than
  // the JSON schema at runtime, so it was never extended to the v2 nodes.
  const BODY_TYPES = CORE_TYPES.filter((t) => t !== "text");
  const WIDGET_TYPES = BODY_TYPES.filter((t) => !PASSIVE_TYPES.includes(t));
  const NODE_TYPES = CORE_TYPES;
  const LEAF_TYPES = CORE_TYPES.filter((t) => t !== "section");
  const lit = (s) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  const key = (k) => lit(`"${k}":`);
  const rules = [];
  const add = (name, body) => rules.push(`${name} ::= ${body}`);

  add("root", `"[" text_node "," widget ( "," node ){0,${LIMITS.topLevelNodes - 2}} "]"`);
  add("widget", WIDGET_TYPES.map((t) => `${t}_node`).join(" | "));
  add("node", BODY_TYPES.map((t) => `${t}_node`).join(" | "));

  // Strings: any char but quote, backslash or control, or a simple escape.
  add("char", `[^"\\\\\\x00-\\x1f] | "\\\\" ["\\\\/bfnrt]`);
  const s = (n) => `"\\"" char{1,${n}} "\\""`;
  add("s_md", s(LIMITS.textMd));
  add("s_head", s(LIMITS.headingMd));
  add("s_badge", s(LIMITS.badgeLabel));
  add("s_label", s(LIMITS.label));
  add("s_button", s(LIMITS.buttonLabel));
  add("s_opt", s(LIMITS.optionLabel));
  add("s_url", s(LIMITS.url));
  add("bool", `"true" | "false"`);
  add("num", `"-"? ( "0" | [1-9] [0-9]* ) ( "." [0-9]{1,3} )?`);
  add("color", COLORS.map((c) => lit(`"${c}"`)).join(" | "));

  const open = (t) => `"{" ${key("type")} ${lit(`"${t}"`)}`;
  add("text_node", `${open("text")} "," ${key("md")} s_md "}"`);
  add("heading_node", `${open("heading")} "," ${key("md")} s_head "}"`);
  add("badge_node", `${open("badge")} "," ${key("label")} s_badge "," ${key("color")} color "}"`);
  add("item", `"{" ${key("label")} s_label "," ${key("checked")} bool "}"`);
  add(
    "checklist_node",
    `${open("checklist")} "," ${key("items")} "[" item ( "," item ){0,${LIMITS.checklistItems - 1}} "]" "}"`,
  );
  add("checkbox_node", `${open("checkbox")} "," ${key("label")} s_label "," ${key("checked")} bool "}"`);
  add(
    "slider_node",
    `${open("slider")} "," ${key("label")} s_label "," ${key("min")} num "," ${key("max")} num "," ${key("value")} num "}"`,
  );
  add(
    "combo_node",
    `${open("combo")} "," ${key("label")} s_label "," ${key("options")} "[" s_opt ( "," s_opt ){0,${LIMITS.comboOptions - 1}} "]" "," ${key("selected")} s_opt "}"`,
  );
  add("button_node", `${open("button")} "," ${key("label")} s_button "}"`);
  add("progress_node", `${open("progress")} "," ${key("label")} s_label "," ${key("value")} num "}"`);
  add("link_node", `${open("link")} "," ${key("label")} s_label "," ${key("url")} s_url "}"`);
  add("leaf", LEAF_TYPES.map((t) => `${t}_node`).join(" | "));
  add(
    "section_node",
    `${open("section")} "," ${key("title")} s_label "," ${key("open")} bool "," ${key("children")} "[" leaf ( "," leaf ){0,${LIMITS.sectionChildren - 1}} "]" "}"`,
  );
  return rules.join("\n");
}

// ------------------------------------------------------------------ examples

/**
 * Few-shot replies, all complete and using realistic values. Each one is
 * checked against the validator in the tests (zero issues), so the prompt can
 * never teach a malformed shape. No example uses a value the model could copy
 * verbatim and be wrong about: they cover different domains from the eval set.
 */
export const EXAMPLES = [
  {
    user: "I'm packing for a weekend hike",
    reply: [
      { type: "text", md: "Here's a **packing list** for the trail 🥾 — tick things off as you go." },
      { type: "heading", md: "Essentials" },
      {
        type: "checklist",
        items: [
          { label: "Water bottle (2 L)", checked: true },
          { label: "Rain jacket", checked: false },
          { label: "First-aid kit", checked: false },
          { label: "Trail snacks", checked: false },
        ],
      },
      { type: "progress", label: "Pack weight", value: 0.45 },
    ],
  },
  {
    user: "make a quick settings panel for my music player",
    reply: [
      { type: "text", md: "A compact **player settings** panel 🎧 — `Bass boost` is ==off by default==." },
      { type: "slider", label: "Volume", min: 0, max: 100, value: 65 },
      { type: "checkbox", label: "Bass boost", checked: false },
      { type: "combo", label: "Equalizer", options: ["Flat", "Rock", "Jazz", "Podcast"], selected: "Flat" },
      { type: "button", label: "Reset to defaults" },
    ],
  },
  {
    user: "status report for the website migration",
    reply: [
      { type: "text", md: "**Migration status:** on track ✅ with one ~~blocker~~ resolved." },
      { type: "badge", label: "On track", color: "green" },
      { type: "progress", label: "Pages migrated", value: 0.8 },
      {
        type: "section",
        title: "Remaining work",
        open: false,
        children: [
          { type: "checkbox", label: "Redirect old URLs", checked: false },
          { type: "link", label: "Runbook", url: "https://example.com/runbook" },
        ],
      },
    ],
  },
];

/**
 * Extra few-shot replies for the v2 nodes. Together with EXAMPLES they cover
 * all 28 types (checked in the tests). Topics are deliberately unlike the eval
 * prompts so measured gains are not memorisation.
 */
export const EXAMPLES_V2 = [
  {
    user: "sign-up form for a pottery class",
    reply: [
      { type: "text", md: "A quick **sign-up** form for the pottery class 🏺" },
      { type: "input", label: "Full name", value: "", hint: "As on your ID", kind: "text" },
      { type: "date", label: "Start date", value: "2026-03-14" },
      { type: "color", label: "Apron colour", value: "#c2410c" },
      { type: "rating", label: "Experience level", value: 2 },
      { type: "radio", label: "Session", options: ["Morning", "Evening", "Weekend"], selected: "Evening" },
    ],
  },
  {
    user: "how is the coffee shop doing this month",
    reply: [
      { type: "text", md: "The shop is **up 8%** this month ☕ — here is the snapshot." },
      { type: "stat", label: "Revenue", value: "$12.4k", delta: "+8%", trend: "up" },
      { type: "kv", items: [{ key: "Orders", value: "1,320" }, { key: "Top drink", value: "Flat white" }] },
      { type: "table", columns: ["Drink", "Sold"], rows: [["Flat white", "410"], ["Latte", "355"], ["Mocha", "190"]] },
      { type: "callout", kind: "warning", md: "Oat milk stock is **running low**." },
      { type: "divider" },
    ],
  },
  {
    user: "help me learn the basics of git",
    reply: [
      { type: "text", md: "Here are the **git basics** 🌱 — start with the first tab." },
      {
        type: "tabs",
        tabs: [
          { title: "Save", md: "`git add` then `git commit` records a snapshot." },
          { title: "Share", md: "`git push` sends commits to the remote." },
        ],
      },
      { type: "code", lang: "bash", code: "git init\ngit add .\ngit commit -m \"first commit\"" },
      { type: "tree", title: "Branches", items: [{ label: "main", children: ["fix-login", "add-search"] }, { label: "release", children: [] }] },
      { type: "sortable", label: "Order the steps", items: ["Stage files", "Commit", "Push"] },
      { type: "number", label: "Commits today", value: 3, min: 0, max: 20, unit: "" },
    ],
  },
  {
    user: "is the nightly backup running",
    reply: [
      { type: "text", md: "The backup is **in progress** 💾." },
      { type: "spinner", label: "Backing up photos" },
      { type: "switch", label: "Email me when done", checked: true },
    ],
  },
];

/**
 * Few-shot replies for the v3 visualisation nodes: ONE PER ELEMENT. The harness
 * shows only the examples for the types the request routes to (dynamic few-shot),
 * because a prompt that demonstrated several types made the 360M model pick
 * `chart` for everything (7 of 20 replies had the right visualisation).
 * Together they cover all 9 types (checked in the tests).
 */
export const EXAMPLES_VIZ = [
  {
    user: "how are website visits trending this week",
    reply: [
      { type: "text", md: "Visits are **climbing** 📈 — weekends are the peak." },
      {
        type: "chart",
        title: "Daily visits",
        x_label: "Day",
        y_label: "Visits",
        series: [
          { name: "Visits", style: "line", points: [[1, 120], [2, 150], [3, 170], [4, 160], [5, 210], [6, 260], [7, 240]] },
          { name: "Goal", style: "step", points: [[1, 150], [4, 180], [7, 220]] },
        ],
      },
    ],
  },
  {
    user: "bar chart of pets owned by my neighbours",
    reply: [
      { type: "text", md: "**Dogs** are the most common pet on the street 🐕." },
      { type: "bars", title: "Pets per household", y_label: "Households", bars: [{ label: "Dogs", value: 14 }, { label: "Cats", value: 11 }, { label: "Fish", value: 5 }, { label: "Birds", value: 3 }] },
    ],
  },
  {
    user: "distribution of delivery times by courier",
    reply: [
      { type: "text", md: "Courier B is **faster and steadier** 📦." },
      {
        type: "boxplot",
        title: "Delivery time",
        y_label: "hours",
        boxes: [
          { label: "Courier A", min: 4, q1: 8, median: 12, q3: 20, max: 36 },
          { label: "Courier B", min: 3, q1: 6, median: 9, q3: 13, max: 20 },
        ],
      },
    ],
  },
  {
    user: "greenhouse temperature with the uncertainty range",
    reply: [
      { type: "text", md: "Temperatures stay **steady** 🌡️ with a small spread at noon." },
      {
        type: "band",
        title: "Temperature",
        x_label: "Hour",
        y_label: "°C",
        name: "Mean",
        points: [[6, 18, 1.2], [9, 21, 1.5], [12, 26, 2.1], [15, 25, 1.8], [18, 21, 1.1]],
      },
    ],
  },
  {
    user: "correlation between sleep, mood and coffee",
    reply: [
      { type: "text", md: "More **coffee** goes with less sleep ☕." },
      {
        type: "heatmap",
        title: "Correlation",
        x_labels: ["Sleep", "Mood", "Coffee"],
        y_labels: ["Sleep", "Mood", "Coffee"],
        values: [[1, 0.7, -0.5], [0.7, 1, -0.2], [-0.5, -0.2, 1]],
      },
    ],
  },
  {
    user: "when were the lights on in each room today",
    reply: [
      { type: "text", md: "The **kitchen** was busiest in the evening 💡." },
      {
        type: "timeline",
        title: "Lights on (hour of day)",
        rows: [
          { label: "Kitchen", segments: [{ start: 6, end: 8, state: "on" }, { start: 8, end: 17, state: "off" }, { start: 17, end: 22, state: "on" }] },
          { label: "Study", segments: [{ start: 9, end: 12, state: "on" }, { start: 12, end: 14, state: "off" }, { start: 14, end: 18, state: "on" }] },
        ],
      },
    ],
  },
  {
    user: "how does the checkout service fit together",
    reply: [
      { type: "text", md: "The checkout flow is **three services** 🧩 talking to one database." },
      {
        type: "graph",
        title: "Services",
        directed: true,
        layout: "tree",
        nodes: [{ id: "web", label: "Web" }, { id: "cart", label: "Cart" }, { id: "pay", label: "Payments" }, { id: "db", label: "Database" }],
        edges: [{ from: "web", to: "cart", label: "" }, { from: "web", to: "pay", label: "" }, { from: "cart", to: "db", label: "read" }, { from: "pay", to: "db", label: "write" }],
      },
    ],
  },
  {
    user: "control flow of a function that checks a cart",
    reply: [
      { type: "text", md: "The function **returns early** if the cart is empty 🛒." },
      {
        type: "cfg",
        title: "validate_cart()",
        blocks: [
          { id: "entry", code: ["items = load(cart)", "if not items:"] },
          { id: "empty", code: ["return error"] },
          { id: "total", code: ["total = sum(items)", "return total"] },
        ],
        edges: [{ from: "entry", to: "empty", kind: "true" }, { from: "entry", to: "total", kind: "false" }],
      },
    ],
  },
  {
    user: "which fruit do we eat the most",
    reply: [
      { type: "text", md: "**Apples** take the biggest slice 🍎." },
      {
        type: "bubbles",
        title: "Fruit eaten",
        items: [{ label: "Apples", value: 40, group: "pome" }, { label: "Pears", value: 15, group: "pome" }, { label: "Grapes", value: 25, group: "berry" }, { label: "Mango", value: 20, group: "tropical" }],
      },
    ],
  },
];
