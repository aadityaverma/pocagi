// The deterministic layer: raw model text in, validated nodes out.
//
// A small model is unreliable, so every guarantee the UI relies on is enforced
// here in plain code instead of requested from the model. This file and the
// Rust `ui_nodes::validate` implement docs/ui-node-contract.md and are held to
// the same golden fixtures (test/fixtures/ui_nodes_cases.json).
//
// Pure: no DOM, no engine.

import {
  CALLOUT_KINDS, CFG_KINDS, CHART_STYLES, CODE_LANGS, COLORS, GRAPH_LAYOUTS, INPUT_KINDS, LIMITS, NODES, NODE_TYPES,
  LEAF_TYPES, TRENDS,
} from "./catalog.js";
import { checkFormula, inputVars } from "../docs/formula/expr_syntax.js";

// Bare "name", "title" and "value" are NOT here: they are ordinary form labels
// and table headers. A fixture caught the old rule dropping a "Name" column.
const PLACEHOLDERS = new Set([
  "string", "label", "text", "item", "example", "placeholder", "todo", "...",
  "…", "xxx", "tbd", "n/a", "option", "lorem ipsum",
]);
// Numbered template words (Item 1, Option 2, Name 3) are always placeholders.
const VIZ = new Set(["chart", "bars", "boxplot", "band", "heatmap", "timeline", "graph", "cfg", "bubbles"]);
const PLACEHOLDER_RE = /^(item|option|label|text|name|title|value)\s*\d+$/;

// Template syntax and markup a model leaks when it imitates web code. Measured:
// `{{title}}`, `<h3>Study Plan</h3>`, `<b>What<` all appeared in constrained replies.
const LEAK_RE = /\{\{|\}\}|<\/?[a-z][a-z0-9]*(\s[^>]*)?>/i;

export function isPlaceholder(s) {
  const t = String(s).trim().toLowerCase();
  if (PLACEHOLDERS.has(t) || PLACEHOLDER_RE.test(t) || t.includes("lorem ipsum") || LEAK_RE.test(t)) return true;
  const wrapped = (a, b) => t.length >= 2 && t.startsWith(a) && t.endsWith(b);
  return wrapped("<", ">") || wrapped("[", "]") || wrapped("{", "}");
}

// ------------------------------------------------------------------- parsing

function stripFence(text) {
  const m = text.match(/```[a-zA-Z0-9_-]*\s*\n?([\s\S]*?)```/);
  if (m) return m[1];
  // An unterminated fence (generation cut off) still carries the payload.
  const open = text.match(/```[a-zA-Z0-9_-]*\s*\n?([\s\S]*)$/);
  return open ? open[1] : text;
}

/** End index (exclusive) of the balanced `{...}` or `[...]` starting at `i`, or -1. */
function balancedEnd(s, i) {
  const open = s[i];
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inStr = false;
  for (let k = i; k < s.length; k++) {
    const c = s[k];
    if (inStr) {
      if (c === "\\") k++;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") {
      depth--;
      if (depth === 0) return c === close ? k + 1 : -1;
    }
  }
  return -1;
}

/**
 * Returns `{ items, salvaged }` or null when nothing JSON-like is present.
 * `items` is an unvalidated array of whatever the model produced.
 */
export function extractItems(raw) {
  const text = stripFence(String(raw));
  const start = text.search(/[\[{]/);
  if (start < 0) return null;

  const end = balancedEnd(text, start);
  if (end > 0) {
    try {
      let v = JSON.parse(text.slice(start, end));
      if (!Array.isArray(v) && v && typeof v === "object" && !("type" in v) && Array.isArray(v.nodes)) {
        v = v.nodes;
      }
      return { items: Array.isArray(v) ? v : [v], salvaged: false };
    } catch {
      /* fall through to salvage */
    }
  }

  // Salvage: keep every complete leading object of an array that was cut off.
  // A wrapper object `{"nodes":[` is stepped into first.
  let p = start;
  if (text[p] === "{") {
    const m = text.slice(p).match(/^\{\s*"nodes"\s*:\s*\[/);
    if (!m) return null;
    p += m[0].length - 1;
  }
  if (text[p] !== "[") return null;
  const items = [];
  p += 1;
  for (;;) {
    while (p < text.length && /[\s,]/.test(text[p])) p++;
    if (text[p] !== "{") break;
    const e = balancedEnd(text, p);
    if (e < 0) break;
    try {
      items.push(JSON.parse(text.slice(p, e)));
    } catch {
      break;
    }
    p = e;
  }
  return items.length ? { items, salvaged: true } : null;
}

// ---------------------------------------------------------------- validation

const cps = (s) => Array.from(s);

/** Trimmed string within `max` code points, or null when not a string / blank. */
function cleanStr(v, max, issues) {
  if (typeof v !== "string") return null;
  const t = v.trim();
  if (!t) return null;
  const c = cps(t);
  if (c.length > max) {
    issues.add("truncated");
    return c.slice(0, max).join("").trim();
  }
  return t;
}

/** A required text field: null means "drop the node" (reason already recorded). */
function textField(v, max, issues) {
  const s = cleanStr(v, max, issues);
  if (s === null) {
    issues.add("dropped_empty");
    return null;
  }
  if (isPlaceholder(s)) {
    issues.add("placeholder");
    return null;
  }
  return s;
}

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const bool = (v) => v === true;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Optional string field: trimmed, cut silently or with `truncated`; non-string -> "". */
function optStr(v, max, issues, { silent = false, checkPlaceholder = false } = {}) {
  if (typeof v !== "string") return "";
  let t = v.trim();
  const c = cps(t);
  if (c.length > max) {
    if (!silent) issues.add("truncated");
    t = c.slice(0, max).join("").trim();
  }
  if (checkPlaceholder && t && isPlaceholder(t)) {
    issues.add("placeholder");
    return "";
  }
  return t;
}

function validDate(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (y < 1900 || y > 2100 || mo < 1 || mo > 12 || d < 1) return false;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1];
  return d <= days;
}

/** Filter a list of strings through the text-field rules, de-duplicating silently. */
function textList(arr, max, issues) {
  const out = [];
  for (const v of Array.isArray(arr) ? arr : []) {
    const s = textField(v, max, issues);
    if (s !== null && !out.includes(s)) out.push(s);
  }
  return out;
}

function validateChoice(raw, type, issues) {
  const label = textField(raw.label, LIMITS.label, issues);
  if (label === null) return null;
  if (!Array.isArray(raw.options) || raw.options.length === 0) {
    issues.add("dropped_empty");
    return null;
  }
  const options = textList(raw.options, LIMITS.optionLabel, issues);
  if (options.length === 0) return null;
  if (options.length > LIMITS.comboOptions) {
    options.length = LIMITS.comboOptions;
    issues.add("truncated");
  }
  let selected = typeof raw.selected === "string" ? raw.selected.trim() : "";
  if (!options.includes(selected)) {
    selected = options[0];
    issues.add("selected_fixed");
  }
  return { type, label, options, selected };
}

function validateRange(raw, issues) {
  let min = num(raw.min);
  let max = num(raw.max);
  const value = num(raw.value);
  if (min > max) {
    [min, max] = [max, min];
    issues.add("clamped");
  } else if (min === max) {
    max = min + 1;
    issues.add("clamped");
  }
  const v = clamp(value, min, max);
  if (v !== value) issues.add("clamped");
  return { min, max, value: v };
}

const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const obj = (v) => v && typeof v === "object" && !Array.isArray(v);

/** Cap an array, recording `truncated`. */
function cap(arr, max, issues) {
  if (arr.length > max) {
    issues.add("truncated");
    return arr.slice(0, max);
  }
  return arr;
}

/** Required title shared by every visualisation. */
const vizTitle = (v, issues) => textField(v, LIMITS.vizTitle, issues);

function validateViz(raw, issues) {
  switch (raw.type) {
    case "chart": {
      const title = vizTitle(raw.title, issues);
      if (title === null) return null;
      if (!Array.isArray(raw.series)) {
        issues.add("dropped_empty");
        return null;
      }
      let series = [];
      for (const sr of raw.series) {
        if (!obj(sr)) {
          issues.add("dropped_empty");
          continue;
        }
        const name = textField(sr.name, LIMITS.seriesName, issues);
        if (name === null) continue;
        let style = sr.style;
        if (!CHART_STYLES.includes(style)) {
          style = "line";
          issues.add("clamped");
        }
        let points = [];
        for (const pt of Array.isArray(sr.points) ? sr.points : []) {
          if (Array.isArray(pt) && isNum(pt[0]) && isNum(pt[1])) points.push([pt[0], pt[1]]);
          else issues.add("dropped_empty");
        }
        points = cap(points, LIMITS.chartPoints, issues);
        if (points.length < (style === "scatter" ? 1 : 2)) {
          issues.add("dropped_empty");
          continue;
        }
        series.push({ name, style, points });
      }
      series = cap(series, LIMITS.chartSeries, issues);
      if (series.length === 0) {
        issues.add("dropped_empty");
        return null;
      }
      return {
        type: "chart",
        title,
        x_label: optStr(raw.x_label, LIMITS.axisLabel, issues, { silent: true, checkPlaceholder: true }),
        y_label: optStr(raw.y_label, LIMITS.axisLabel, issues, { silent: true, checkPlaceholder: true }),
        series,
      };
    }
    case "bars": {
      const title = vizTitle(raw.title, issues);
      if (title === null) return null;
      let bars = [];
      for (const b of Array.isArray(raw.bars) ? raw.bars : []) {
        const label = obj(b) ? textField(b.label, LIMITS.barLabel, issues) : null;
        if (label === null || !isNum(b.value)) {
          if (label !== null) issues.add("dropped_empty");
          continue;
        }
        bars.push({ label, value: b.value });
      }
      bars = cap(bars, LIMITS.barItems, issues);
      if (bars.length === 0) {
        issues.add("dropped_empty");
        return null;
      }
      return { type: "bars", title, y_label: optStr(raw.y_label, LIMITS.axisLabel, issues, { silent: true, checkPlaceholder: true }), bars };
    }
    case "boxplot": {
      const title = vizTitle(raw.title, issues);
      if (title === null) return null;
      let boxes = [];
      for (const b of Array.isArray(raw.boxes) ? raw.boxes : []) {
        const label = obj(b) ? textField(b.label, LIMITS.barLabel, issues) : null;
        if (label === null) continue;
        const five = [b.min, b.q1, b.median, b.q3, b.max];
        if (!five.every(isNum)) {
          issues.add("dropped_empty");
          continue;
        }
        const sorted = [...five].sort((x, y) => x - y);
        if (sorted.some((v, i) => v !== five[i])) issues.add("clamped");
        boxes.push({ label, min: sorted[0], q1: sorted[1], median: sorted[2], q3: sorted[3], max: sorted[4] });
      }
      boxes = cap(boxes, LIMITS.boxItems, issues);
      if (boxes.length === 0) {
        issues.add("dropped_empty");
        return null;
      }
      return { type: "boxplot", title, y_label: optStr(raw.y_label, LIMITS.axisLabel, issues, { silent: true, checkPlaceholder: true }), boxes };
    }
    case "band": {
      const title = vizTitle(raw.title, issues);
      const name = title === null ? null : textField(raw.name, LIMITS.seriesName, issues);
      if (title === null || name === null) return null;
      let points = [];
      for (const pt of Array.isArray(raw.points) ? raw.points : []) {
        if (Array.isArray(pt) && isNum(pt[0]) && isNum(pt[1]) && isNum(pt[2])) {
          if (pt[2] < 0) issues.add("clamped");
          points.push([pt[0], pt[1], Math.abs(pt[2])]);
        } else issues.add("dropped_empty");
      }
      points = cap(points, LIMITS.bandPoints, issues);
      if (points.length < 2) {
        issues.add("dropped_empty");
        return null;
      }
      return {
        type: "band",
        title,
        x_label: optStr(raw.x_label, LIMITS.axisLabel, issues, { silent: true, checkPlaceholder: true }),
        y_label: optStr(raw.y_label, LIMITS.axisLabel, issues, { silent: true, checkPlaceholder: true }),
        name,
        points,
      };
    }
    case "heatmap": {
      const title = vizTitle(raw.title, issues);
      if (title === null) return null;
      let rows = [];
      for (const r of Array.isArray(raw.values) ? raw.values : []) {
        if (!Array.isArray(r) || r.length === 0) {
          issues.add("dropped_empty");
          continue;
        }
        rows.push(r.map((c) => (isNum(c) ? c : 0)));
      }
      rows = cap(rows, LIMITS.heatSize, issues);
      if (rows.length === 0) {
        issues.add("dropped_empty");
        return null;
      }
      let width = Math.max(...rows.map((r) => r.length));
      if (width > LIMITS.heatSize) {
        width = LIMITS.heatSize;
        issues.add("truncated");
      }
      rows = rows.map((r) => {
        const row = r.slice(0, width);
        while (row.length < width) row.push(0);
        return row;
      });
      const labels = (v, n) => {
        const out = (Array.isArray(v) ? v : []).slice(0, n).map((l) => optStr(l, LIMITS.heatLabel, issues, { silent: true }));
        while (out.length < n) out.push("");
        return out;
      };
      return { type: "heatmap", title, x_labels: labels(raw.x_labels, width), y_labels: labels(raw.y_labels, rows.length), values: rows };
    }
    case "timeline": {
      const title = vizTitle(raw.title, issues);
      if (title === null) return null;
      let rows = [];
      for (const r of Array.isArray(raw.rows) ? raw.rows : []) {
        const label = obj(r) ? textField(r.label, LIMITS.timelineLabel, issues) : null;
        if (label === null) continue;
        let segments = [];
        for (const sg of Array.isArray(r.segments) ? r.segments : []) {
          const state = obj(sg) ? textField(sg.state, LIMITS.timelineState, issues) : null;
          if (state === null || !isNum(sg.start) || !isNum(sg.end)) {
            if (state !== null) issues.add("dropped_empty");
            continue;
          }
          let [start, end] = [sg.start, sg.end];
          if (end < start) {
            [start, end] = [end, start];
            issues.add("clamped");
          }
          if (end === start) {
            issues.add("dropped_empty");
            continue;
          }
          segments.push({ start, end, state });
        }
        segments = cap(segments, LIMITS.timelineSegments, issues);
        if (segments.length === 0) {
          issues.add("dropped_empty");
          continue;
        }
        rows.push({ label, segments });
      }
      rows = cap(rows, LIMITS.timelineRows, issues);
      if (rows.length === 0) {
        issues.add("dropped_empty");
        return null;
      }
      return { type: "timeline", title, rows };
    }
    case "graph": {
      const title = vizTitle(raw.title, issues);
      if (title === null) return null;
      let layout = raw.layout;
      if (!GRAPH_LAYOUTS.includes(layout)) {
        layout = "force";
        issues.add("clamped");
      }
      let nodes = [];
      for (const n of Array.isArray(raw.nodes) ? raw.nodes : []) {
        const id = obj(n) ? textField(n.id, LIMITS.graphId, issues) : null;
        if (id === null || nodes.some((x) => x.id === id)) continue;
        const label = optStr(n.label, LIMITS.graphLabel, issues, { silent: true }) || id;
        nodes.push({ id, label });
      }
      nodes = cap(nodes, LIMITS.graphNodes, issues);
      if (nodes.length < 2) {
        issues.add("dropped_empty");
        return null;
      }
      let edges = [];
      for (const e of Array.isArray(raw.edges) ? raw.edges : []) {
        const from = obj(e) && typeof e.from === "string" ? e.from.trim() : "";
        const to = obj(e) && typeof e.to === "string" ? e.to.trim() : "";
        if (!nodes.some((n) => n.id === from) || !nodes.some((n) => n.id === to)) {
          issues.add("dropped_empty");
          continue;
        }
        if (edges.some((x) => x.from === from && x.to === to)) continue;
        edges.push({ from, to, label: optStr(e.label, LIMITS.graphEdgeLabel, issues, { silent: true }) });
      }
      edges = cap(edges, LIMITS.graphEdges, issues);
      return { type: "graph", title, directed: raw.directed === true, layout, nodes, edges };
    }
    case "cfg": {
      const title = vizTitle(raw.title, issues);
      if (title === null) return null;
      let blocks = [];
      for (const b of Array.isArray(raw.blocks) ? raw.blocks : []) {
        const id = obj(b) ? textField(b.id, LIMITS.cfgId, issues) : null;
        if (id === null || blocks.some((x) => x.id === id)) continue;
        let code = [];
        for (const line of Array.isArray(b.code) ? b.code : []) {
          if (typeof line !== "string" || !line.trim()) continue;
          let l = line.replace(/\s+$/, "");
          const c = cps(l);
          if (c.length > LIMITS.cfgLine) {
            l = c.slice(0, LIMITS.cfgLine).join("");
            issues.add("truncated");
          }
          code.push(l);
        }
        code = cap(code, LIMITS.cfgLines, issues);
        if (code.length === 0) {
          issues.add("dropped_empty");
          continue;
        }
        blocks.push({ id, code });
      }
      blocks = cap(blocks, LIMITS.cfgBlocks, issues);
      if (blocks.length < 2) {
        issues.add("dropped_empty");
        return null;
      }
      let edges = [];
      for (const e of Array.isArray(raw.edges) ? raw.edges : []) {
        const from = obj(e) && typeof e.from === "string" ? e.from.trim() : "";
        const to = obj(e) && typeof e.to === "string" ? e.to.trim() : "";
        if (!blocks.some((x) => x.id === from) || !blocks.some((x) => x.id === to)) {
          issues.add("dropped_empty");
          continue;
        }
        let kind = e.kind;
        if (!CFG_KINDS.includes(kind)) {
          kind = "next";
          issues.add("clamped");
        }
        if (edges.some((x) => x.from === from && x.to === to && x.kind === kind)) continue;
        edges.push({ from, to, kind });
      }
      edges = cap(edges, LIMITS.cfgEdges, issues);
      return { type: "cfg", title, blocks, edges };
    }
    case "bubbles": {
      const title = vizTitle(raw.title, issues);
      if (title === null) return null;
      let items = [];
      for (const it of Array.isArray(raw.items) ? raw.items : []) {
        const label = obj(it) ? textField(it.label, LIMITS.bubbleLabel, issues) : null;
        if (label === null) continue;
        if (!isNum(it.value) || it.value <= 0) {
          issues.add("dropped_empty");
          continue;
        }
        if (items.some((x) => x.label === label)) continue;
        items.push({ label, value: it.value, group: optStr(it.group, LIMITS.bubbleGroup, issues, { silent: true, checkPlaceholder: true }) });
      }
      items = cap(items, LIMITS.bubbleItems, issues);
      if (items.length < 2) {
        issues.add("dropped_empty");
        return null;
      }
      return { type: "bubbles", title, items };
    }
  }
  return null;
}

function validateLeaf(raw, issues) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !LEAF_TYPES.includes(raw.type)) {
    issues.add("unknown_type");
    return null;
  }
  if (VIZ.has(raw.type)) return validateViz(raw, issues);
  switch (raw.type) {
    case "text":
    case "heading": {
      const md = textField(raw.md, raw.type === "text" ? LIMITS.textMd : LIMITS.headingMd, issues);
      return md === null ? null : { type: raw.type, md };
    }
    case "badge": {
      const label = textField(raw.label, LIMITS.badgeLabel, issues);
      if (label === null) return null;
      let color = raw.color;
      if (!COLORS.includes(color)) {
        color = "gray";
        issues.add("clamped");
      }
      return { type: "badge", label, color };
    }
    case "checklist": {
      if (!Array.isArray(raw.items) || raw.items.length === 0) {
        issues.add("dropped_empty");
        return null;
      }
      let items = [];
      for (const it of raw.items) {
        const label = textField(it && typeof it === "object" ? it.label : undefined, LIMITS.label, issues);
        if (label !== null) items.push({ label, checked: bool(it.checked) });
      }
      if (items.length === 0) return null;
      if (items.length > LIMITS.checklistItems) {
        items = items.slice(0, LIMITS.checklistItems);
        issues.add("truncated");
      }
      return { type: "checklist", items };
    }
    case "checkbox": {
      const label = textField(raw.label, LIMITS.label, issues);
      return label === null ? null : { type: "checkbox", label, checked: bool(raw.checked) };
    }
    case "slider": {
      const label = textField(raw.label, LIMITS.label, issues);
      if (label === null) return null;
      let min = num(raw.min);
      let max = num(raw.max);
      let value = num(raw.value);
      if (min > max) {
        [min, max] = [max, min];
        issues.add("clamped");
      } else if (min === max) {
        max = min + 1;
        issues.add("clamped");
      }
      const v = clamp(value, min, max);
      if (v !== value) issues.add("clamped");
      return { type: "slider", label, min, max, value: v };
    }
    case "combo":
      return validateChoice(raw, "combo", issues);
    case "button": {
      const label = textField(raw.label, LIMITS.buttonLabel, issues);
      return label === null ? null : { type: "button", label };
    }
    case "progress": {
      const label = textField(raw.label, LIMITS.label, issues);
      if (label === null) return null;
      const v = num(raw.value);
      const value = clamp(v, 0, 1);
      if (value !== v) issues.add("clamped");
      return { type: "progress", label, value };
    }
    case "link": {
      const label = textField(raw.label, LIMITS.label, issues);
      if (label === null) return null;
      const url = typeof raw.url === "string" ? raw.url.trim() : "";
      if (!/^https?:\/\//i.test(url) || cps(url).length > LIMITS.url) {
        issues.add("bad_url");
        return null;
      }
      return { type: "link", label, url };
    }
    case "switch": {
      const label = textField(raw.label, LIMITS.label, issues);
      return label === null ? null : { type: "switch", label, checked: bool(raw.checked) };
    }
    case "radio":
      return validateChoice(raw, "radio", issues);
    case "number": {
      const label = textField(raw.label, LIMITS.label, issues);
      if (label === null) return null;
      const r = validateRange(raw, issues);
      return { type: "number", label, value: r.value, min: r.min, max: r.max, unit: optStr(raw.unit, LIMITS.unit, issues, { silent: true }) };
    }
    case "input": {
      const label = textField(raw.label, LIMITS.label, issues);
      if (label === null) return null;
      let kind = raw.kind;
      if (!INPUT_KINDS.includes(kind)) {
        kind = "text";
        issues.add("clamped");
      }
      return {
        type: "input",
        label,
        value: optStr(raw.value, LIMITS.inputValue, issues, { checkPlaceholder: true }),
        hint: optStr(raw.hint, LIMITS.inputHint, issues, { checkPlaceholder: true }),
        kind,
      };
    }
    case "color": {
      const label = textField(raw.label, LIMITS.label, issues);
      if (label === null) return null;
      const v = typeof raw.value === "string" ? raw.value.trim() : "";
      if (!/^#[0-9a-fA-F]{6}$/.test(v)) {
        issues.add("bad_value");
        return null;
      }
      return { type: "color", label, value: v.toLowerCase() };
    }
    case "date": {
      const label = textField(raw.label, LIMITS.label, issues);
      if (label === null) return null;
      const v = typeof raw.value === "string" ? raw.value.trim() : "";
      if (!validDate(v)) {
        issues.add("bad_value");
        return null;
      }
      return { type: "date", label, value: v };
    }
    case "rating": {
      const label = textField(raw.label, LIMITS.label, issues);
      if (label === null) return null;
      const n = num(raw.value);
      const rounded = Math.sign(n) * Math.round(Math.abs(n));
      const value = clamp(rounded, 0, LIMITS.ratingMax);
      if (value !== rounded) issues.add("clamped");
      return { type: "rating", label, value };
    }
    case "sortable": {
      const label = textField(raw.label, LIMITS.label, issues);
      if (label === null) return null;
      let items = textList(raw.items, LIMITS.sortableItem, issues);
      if (items.length === 0) {
        if (!Array.isArray(raw.items) || raw.items.length === 0) issues.add("dropped_empty");
        return null;
      }
      if (items.length > LIMITS.sortableItems) {
        items = items.slice(0, LIMITS.sortableItems);
        issues.add("truncated");
      }
      return { type: "sortable", label, items };
    }
    case "divider":
      return { type: "divider" };
    case "spinner": {
      const label = textField(raw.label, LIMITS.spinnerLabel, issues);
      return label === null ? null : { type: "spinner", label };
    }
    case "callout": {
      const md = textField(raw.md, LIMITS.calloutMd, issues);
      if (md === null) return null;
      let kind = raw.kind;
      if (!CALLOUT_KINDS.includes(kind)) {
        kind = "info";
        issues.add("clamped");
      }
      return { type: "callout", kind, md };
    }
    case "stat": {
      const label = textField(raw.label, LIMITS.statLabel, issues);
      const value = label === null ? null : textField(raw.value, LIMITS.statValue, issues);
      if (label === null || value === null) return null;
      let trend = raw.trend;
      if (!TRENDS.includes(trend)) {
        trend = "flat";
        issues.add("clamped");
      }
      const stat = { type: "stat", label, value, delta: optStr(raw.delta, LIMITS.statDelta, issues, { silent: true }), trend };
      // Syntax is checked after the whole tree is known (names come from sliders); see checkFormulas.
      if (typeof raw.formula === "string" && raw.formula.trim()) stat.formula = raw.formula.trim();
      return stat;
    }
    case "kv": {
      if (!Array.isArray(raw.items) || raw.items.length === 0) {
        issues.add("dropped_empty");
        return null;
      }
      let items = [];
      for (const it of raw.items) {
        if (!it || typeof it !== "object" || Array.isArray(it)) {
          issues.add("dropped_empty");
          continue;
        }
        const key = textField(it.key, LIMITS.kvKey, issues);
        const value = key === null ? null : textField(it.value, LIMITS.kvValue, issues);
        if (key !== null && value !== null) items.push({ key, value });
      }
      if (items.length === 0) return null;
      if (items.length > LIMITS.kvItems) {
        items = items.slice(0, LIMITS.kvItems);
        issues.add("truncated");
      }
      return { type: "kv", items };
    }
    case "table": {
      if (!Array.isArray(raw.columns) || !Array.isArray(raw.rows)) {
        issues.add("dropped_empty");
        return null;
      }
      let columns = [];
      for (const c of raw.columns) {
        const s = textField(c, LIMITS.tableCol, issues);
        if (s === null) return null; // a bad header invalidates the whole table
        columns.push(s);
      }
      if (columns.length > LIMITS.tableCols) {
        columns = columns.slice(0, LIMITS.tableCols);
        issues.add("truncated");
      }
      if (columns.length < 2) {
        issues.add("dropped_empty");
        return null;
      }
      let rows = [];
      for (const r of raw.rows) {
        if (!Array.isArray(r)) {
          issues.add("dropped_empty");
          continue;
        }
        let cells = r.map((c) => optStr(c, LIMITS.tableCell, issues, { checkPlaceholder: true }));
        if (cells.length > columns.length) {
          cells = cells.slice(0, columns.length);
          issues.add("truncated");
        }
        while (cells.length < columns.length) cells.push("");
        if (cells.every((c) => c === "")) {
          issues.add("dropped_empty");
          continue;
        }
        rows.push(cells);
      }
      if (rows.length === 0) return null;
      if (rows.length > LIMITS.tableRows) {
        rows = rows.slice(0, LIMITS.tableRows);
        issues.add("truncated");
      }
      return { type: "table", columns, rows };
    }
    case "tabs": {
      if (!Array.isArray(raw.tabs) || raw.tabs.length === 0) {
        issues.add("dropped_empty");
        return null;
      }
      let tabs = [];
      for (const t of raw.tabs) {
        if (!t || typeof t !== "object" || Array.isArray(t)) {
          issues.add("dropped_empty");
          continue;
        }
        const title = textField(t.title, LIMITS.tabTitle, issues);
        const md = title === null ? null : textField(t.md, LIMITS.tabMd, issues);
        if (title !== null && md !== null && !tabs.some((x) => x.title === title)) tabs.push({ title, md });
      }
      if (tabs.length === 0) return null;
      if (tabs.length > LIMITS.tabs) {
        tabs = tabs.slice(0, LIMITS.tabs);
        issues.add("truncated");
      }
      return { type: "tabs", tabs };
    }
    case "tree": {
      const title = textField(raw.title, LIMITS.treeText, issues);
      if (title === null) return null;
      if (!Array.isArray(raw.items) || raw.items.length === 0) {
        issues.add("dropped_empty");
        return null;
      }
      let items = [];
      for (const it of raw.items) {
        if (!it || typeof it !== "object" || Array.isArray(it)) {
          issues.add("dropped_empty");
          continue;
        }
        const label = textField(it.label, LIMITS.treeText, issues);
        if (label === null) continue;
        let children = textList(it.children, LIMITS.treeText, issues);
        if (children.length > LIMITS.treeChildren) {
          children = children.slice(0, LIMITS.treeChildren);
          issues.add("truncated");
        }
        items.push({ label, children });
      }
      if (items.length === 0) return null;
      if (items.length > LIMITS.treeItems) {
        items = items.slice(0, LIMITS.treeItems);
        issues.add("truncated");
      }
      return { type: "tree", title, items };
    }
    case "code": {
      const lang = CODE_LANGS.includes(raw.lang) ? raw.lang : "text";
      if (lang !== raw.lang) issues.add("clamped");
      let code = typeof raw.code === "string" ? raw.code.replace(/\s+$/, "") : "";
      if (!code.trim()) {
        issues.add("dropped_empty");
        return null;
      }
      const c = cps(code);
      if (c.length > LIMITS.codeLen) {
        code = c.slice(0, LIMITS.codeLen).join("");
        issues.add("truncated");
      }
      return { type: "code", lang, code };
    }
  }
  return null;
}

function validateNode(raw, issues) {
  if (raw && typeof raw === "object" && raw.type === "section") {
    const title = textField(raw.title, LIMITS.label, issues);
    if (title === null) return null;
    if (!Array.isArray(raw.children) || raw.children.length === 0) {
      issues.add("dropped_empty");
      return null;
    }
    let children = [];
    for (const c of raw.children) {
      if (c && typeof c === "object" && c.type === "section") {
        issues.add("nested_section");
        continue;
      }
      const v = validateLeaf(c, issues);
      if (v) children.push(v);
    }
    // Contract order: de-duplicate first, then cap, so repeats cannot crowd out real children.
    children = dedupe(children, issues);
    if (children.length === 0) {
      issues.add("dropped_empty");
      return null;
    }
    if (children.length > LIMITS.sectionChildren) {
      children = children.slice(0, LIMITS.sectionChildren);
      issues.add("truncated");
    }
    return { type: "section", title, open: bool(raw.open), children };
  }
  return validateLeaf(raw, issues);
}

/**
 * Formula pass (A6): a stat's `formula` is kept only if it passes checkFormula
 * against the slider / number labels of the same reply; otherwise it is removed
 * (the stored `value` stays) and `bad_formula` is raised. Inputs are never
 * formulas, so a cycle cannot be written; a stat is not an input name.
 */
function checkFormulas(nodes, issues) {
  const names = new Set(inputVars(nodes).keys());
  const visit = (n) => {
    if (n.type === "section") { n.children.forEach(visit); return; }
    if (n.type === "stat" && "formula" in n && !checkFormula(n.formula, names).ok) {
      delete n.formula;
      issues.add("bad_formula");
    }
  };
  nodes.forEach(visit);
}

/** Drop nodes identical to an earlier one: a small model loops on a node it just wrote. */
function dedupe(nodes, issues) {
  const seen = new Set();
  return nodes.filter((n) => {
    const k = JSON.stringify(n);
    if (seen.has(k)) {
      issues.add("duplicate");
      return false;
    }
    seen.add(k);
    return true;
  });
}

/**
 * @param {string} raw the model's reply text
 * @returns {{nodes: object[], issues: string[]}} issues sorted and unique
 */
export function parseAndValidate(raw) {
  const issues = new Set();
  const trimmed = String(raw ?? "").trim();
  const found = extractItems(trimmed);

  let nodes = [];
  if (found) {
    if (found.salvaged) issues.add("salvaged");
    for (const item of found.items) {
      const n = validateNode(item, issues);
      if (n) nodes.push(n);
    }
  }

  if (nodes.length === 0) {
    // Nothing usable: the reply still has to say something. Show it as prose.
    if (trimmed) issues.add("parse_failed");
    return { nodes: trimmed ? [{ type: "text", md: trimmed }] : [], issues: [...issues].sort() };
  }

  nodes = dedupe(nodes, issues);
  if (nodes[0].type !== "text") {
    const i = nodes.findIndex((n) => n.type === "text");
    if (i > 0) {
      nodes.unshift(nodes.splice(i, 1)[0]);
      issues.add("reordered_text");
    }
  }
  if (nodes.length > LIMITS.topLevelNodes) {
    nodes = nodes.slice(0, LIMITS.topLevelNodes);
    issues.add("too_many_nodes");
  }
  checkFormulas(nodes, issues);
  return { nodes, issues: [...issues].sort() };
}

/** Every node type the validator knows; exported for the tests. */
export const KNOWN_TYPES = NODE_TYPES;
export { NODES };
