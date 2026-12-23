// Schema and validation for `pocagi.share/v1` (specs/A2-share-format-v1.md sections 1 and 9).
// Validation never mutates and never "repairs": the signature covers the bytes as received. Use filterNodes() to
// decide what a viewer may draw.
import { createFx } from "./fx_subset.js";

export const SCHEMA = "pocagi.share/v1";
export const LIMITS = Object.freeze({
  question: 1000, summary: 4000, notes: 10, note: 300, citations: 12, label: 200, ref: 100,
  nodes: 200, depth: 3, tableRows: 20, tableCols: 12, cell: 200, string: 4000,
  jsonBytes: 256 * 1024, serverBlob: 192 * 1024, heliaBlob: 1024 * 1024, snapshotBytes: 512 * 1024,
  whatifInputs: 20, whatifOutputs: 20, formula: 200,
});
export const ALLOWED_NODES = new Set(["text", "heading", "badge", "callout", "stat", "kv", "table", "chart", "bars", "boxplot", "band",
  "tabs", "tree", "section", "divider", "slider", "number", "combo", "radio", "checkbox", "switch", "date"]);

const RFC3339 = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;
const MD_LINK = /\[[^\]]*\]\([^)]*\)/;
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);

/** "ok" (v1), "newer" (v2 or higher), "invalid". */
export function schemaVersion(env) {
  const m = isObj(env) && typeof env.schema === "string" ? /^pocagi\.share\/v([1-9]\d{0,3})$/.exec(env.schema) : null;
  if (!m) return "invalid";
  return Number(m[1]) === 1 ? "ok" : Number(m[1]) > 1 ? "newer" : "invalid";
}

/** Every string and number anywhere in `v`, as a flat list (used by caps, the leak scan and tests). */
export function leaves(v, out = []) {
  if (typeof v === "string" || typeof v === "number") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => leaves(x, out));
  else if (isObj(v)) Object.values(v).forEach((x) => leaves(x, out));
  return out;
}

/** The nodes a viewer may draw, with how many were dropped (unknown type, disallowed type, over a limit). The
 *  reader shows "N elements not shown". Section / tabs children are leaves: nested containers are dropped. */
export function filterNodes(nodes) {
  let dropped = 0;
  const walk = (list, depth) => {
    const keep = [];
    for (const n of Array.isArray(list) ? list : []) {
      if (!isObj(n) || typeof n.type !== "string" || !ALLOWED_NODES.has(n.type) || (depth >= 1 && n.type === "section")) { dropped++; continue; }
      if (n.type === "section" && Array.isArray(n.children)) keep.push({ ...n, children: walk(n.children, depth + 1) });
      else keep.push(n);
    }
    return keep;
  };
  return { nodes: walk(nodes, 0), dropped };
}

function checkNodes(nodes, err) {
  if (!Array.isArray(nodes)) return err("nodes: must be an array");
  let total = 0;
  const walk = (list, depth, path) => {
    if (depth > LIMITS.depth) return err(`${path}: nesting deeper than ${LIMITS.depth}`);
    list.forEach((n, i) => {
      total++;
      const p = `${path}[${i}]`;
      if (!isObj(n) || typeof n.type !== "string") return err(`${p}: not a node`);
      if (n.type === "table") {
        if (!Array.isArray(n.columns) || !Array.isArray(n.rows)) return err(`${p}: table needs columns and rows`);
        if (n.columns.length > LIMITS.tableCols) err(`${p}: more than ${LIMITS.tableCols} columns`);
        if (n.rows.length > LIMITS.tableRows) err(`${p}: more than ${LIMITS.tableRows} rows`);
        for (const c of [...n.columns, ...n.rows.flat()]) {
          if (typeof c !== "string") err(`${p}: table cells must be strings`);
          else if (c.length > LIMITS.cell) err(`${p}: table cell over ${LIMITS.cell} chars`);
        }
      }
      if (Array.isArray(n.children)) walk(n.children, depth + 1, `${p}.children`);
    });
  };
  walk(nodes, 1, "nodes");
  if (total > LIMITS.nodes) err(`nodes: ${total} elements, at most ${LIMITS.nodes}`);
}

export const APP_EXPORT_LIMITS = Object.freeze({ inputs: 8, outputs: 8, axes: 3, combos: 20_000, cells: 400, formula: 500, key: 100, engine: "fx-subset/1" });
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const CELLKEY = /^[^!]{1,64}![A-Z]{1,3}[0-9]{1,7}$/;
const num = (x) => typeof x === "number" && Number.isFinite(x);

/** The `app_export` block (spec section 7): shape, caps and the formula whitelist. Reports through `err`. */
export function validateAppExport(ae, err) {
  const L = APP_EXPORT_LIMITS;
  if (!isObj(ae)) return err("app_export: null or an object");
  if (ae.mode !== "live" && ae.mode !== "snapshot") return err("app_export.mode: live or snapshot");
  if (!Array.isArray(ae.inputs) || !ae.inputs.length || ae.inputs.length > L.inputs) return err(`app_export.inputs: 1..${L.inputs} entries`);
  if (!Array.isArray(ae.outputs) || !ae.outputs.length || ae.outputs.length > L.outputs) return err(`app_export.outputs: 1..${L.outputs} entries`);
  const names = new Set();
  ae.inputs.forEach((i, n) => {
    const p = `app_export.inputs[${n}]`;
    if (!isObj(i) || typeof i.name !== "string" || !NAME.test(i.name) || names.has(i.name)) return err(`${p}: bad or repeated name`);
    names.add(i.name);
    if (typeof i.cell !== "string" || i.cell.length > L.key) err(`${p}.cell: text`);
    if (typeof i.label !== "string" || i.label.length > LIMITS.label) err(`${p}.label: text up to ${LIMITS.label}`);
    if (![i.min, i.max, i.step, i.default].every(num) || i.step <= 0 || i.max <= i.min || i.default < i.min || i.default > i.max) err(`${p}: min < max, step > 0, default in range`);
  });
  ae.outputs.forEach((o, n) => {
    const p = `app_export.outputs[${n}]`;
    if (!isObj(o) || typeof o.name !== "string" || !NAME.test(o.name) || names.has(o.name)) return err(`${p}: bad or repeated name`);
    names.add(o.name);
    if (typeof o.cell !== "string" || o.cell.length > L.key) err(`${p}.cell: text`);
    if (typeof o.label !== "string" || o.label.length > LIMITS.label) err(`${p}.label: text up to ${LIMITS.label}`);
    if (o.format !== undefined && (typeof o.format !== "string" || !/^[#0,.]+%?$/.test(o.format) || o.format.length > 20)) err(`${p}.format: only # 0 , . and a trailing %`);
  });
  if (ae.mode === "live") {
    if (ae.snapshot !== undefined) err("app_export: a live app carries no snapshot");
    const lv = ae.live;
    if (!isObj(lv) || lv.engine !== L.engine || !isObj(lv.cells)) return err(`app_export.live: engine ${L.engine} and cells`);
    const keys = Object.keys(lv.cells);
    if (keys.length > L.cells) err(`app_export.live.cells: at most ${L.cells}`);
    const fx = createFx();
    const known = new Set(fx.functions);
    if (!Array.isArray(lv.functions) || lv.functions.some((f) => !known.has(f))) err("app_export.live.functions: only the subset's functions");
    for (const k of keys) {
      const v = lv.cells[k];
      if (!CELLKEY.test(k)) { err(`app_export.live.cells: bad cell name ${String(k).slice(0, 40)}`); continue; }
      if (typeof v === "string") {
        if (v[0] !== "=" || v.length > L.formula) { err(`app_export.live.cells[${k}]: a formula up to ${L.formula} chars`); continue; }
        try { fx.functionsIn(v); } catch (e) { err(`app_export.live.cells[${k}]: ${e.message}`); }
      } else if (!num(v) && typeof v !== "boolean") err(`app_export.live.cells[${k}]: number, true/false or a formula`);
    }
    for (const x of [...ae.inputs, ...ae.outputs]) if (!(x.cell in lv.cells)) err(`app_export: ${x.name} is not among the live cells`);
  } else {
    if (ae.live !== undefined) err("app_export: a snapshot app carries no live cells");
    const sn = ae.snapshot;
    if (!isObj(sn) || !Array.isArray(sn.axes) || !Array.isArray(sn.shape) || !Array.isArray(sn.values)) return err("app_export.snapshot: axes, shape and values");
    if (!sn.axes.length || sn.axes.length > L.axes || sn.shape.length !== sn.axes.length) return err(`app_export.snapshot: 1..${L.axes} axes, one shape entry each`);
    let combos = 1;
    sn.axes.forEach((a, i) => {
      if (!isObj(a) || !ae.inputs.some((x) => x.name === a.input) || ![a.from, a.to, a.step].every(num) || a.step <= 0 || a.to < a.from) return err(`app_export.snapshot.axes[${i}]: input, from <= to, step > 0`);
      const n = Math.floor((a.to - a.from) / a.step + 1e-9) + 1;
      if (sn.shape[i] !== n) err(`app_export.snapshot.shape[${i}]: expected ${n}`);
      combos *= n;
    });
    if (combos > L.combos) err(`app_export.snapshot: more than ${L.combos} combinations`);
    if (sn.values.length !== ae.outputs.length) err("app_export.snapshot.values: one array per output");
    else if (sn.values.some((v) => !Array.isArray(v) || v.length !== combos || v.some((x) => x !== null && !num(x)))) err("app_export.snapshot.values: numbers (or null), one per combination");
    if (combos * ae.outputs.length * 8 > LIMITS.snapshotBytes) err(`app_export.snapshot: over ${LIMITS.snapshotBytes / 1024} KiB`);
  }
}

/** Validate a parsed envelope. `requireSig` (default true) demands well-formed pk and sig. Returns
 *  { ok, errors }. Unknown extra keys are allowed (they are still covered by the signature). */
export function validateShare(env, { requireSig = true } = {}) {
  const errors = [];
  const err = (m) => { errors.push(m); };
  if (!isObj(env)) return { ok: false, errors: ["not an object"] };
  if (schemaVersion(env) !== "ok") return { ok: false, errors: [`schema: expected ${SCHEMA}`] };
  const str = (k, min, max, v = env[k]) => {
    if (typeof v !== "string") return err(`${k}: must be a string`);
    if (v.length < min || v.length > max) err(`${k}: length must be ${min}..${max}`);
  };
  if (typeof env.createdAt !== "string" || !RFC3339.test(env.createdAt) || Number.isNaN(Date.parse(env.createdAt))) err("createdAt: RFC 3339 UTC, whole seconds");
  if (!isObj(env.app)) err("app: required");
  else { str("app.build", 0, 64, env.app.build); str("app.web", 0, 64, env.app.web); }
  str("question", 1, LIMITS.question);
  str("summary", 0, LIMITS.summary);
  if (typeof env.summary === "string" && MD_LINK.test(env.summary)) err("summary: markdown links are not allowed");
  checkNodes(env.nodes, err);
  if (!Array.isArray(env.citations)) err("citations: must be an array");
  else {
    if (env.citations.length > LIMITS.citations) err(`citations: at most ${LIMITS.citations}`);
    env.citations.forEach((c, i) => {
      if (!isObj(c)) return err(`citations[${i}]: not an object`);
      str(`citations[${i}].label`, 1, LIMITS.label, c.label);
      if (c.ref !== undefined) str(`citations[${i}].ref`, 0, LIMITS.ref, c.ref);
    });
  }
  if (env.whatif !== undefined && env.whatif !== null) {
    const w = env.whatif;
    if (!isObj(w) || !Array.isArray(w.inputs) || !Array.isArray(w.outputs)) err("whatif: needs inputs and outputs arrays");
    else {
      if (w.inputs.length > LIMITS.whatifInputs || w.outputs.length > LIMITS.whatifOutputs) err("whatif: too many inputs or outputs");
      w.inputs.forEach((x, i) => {
        if (!isObj(x) || typeof x.name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(x.name) || typeof x.value !== "number" || !Number.isFinite(x.value)) err(`whatif.inputs[${i}]: bad input`);
        else if (typeof x.label !== "string" || x.label.length > LIMITS.label) err(`whatif.inputs[${i}]: bad label`);
      });
      w.outputs.forEach((x, i) => {
        if (!isObj(x) || typeof x.label !== "string" || x.label.length > LIMITS.label || typeof x.value !== "string" || x.value.length > LIMITS.cell) err(`whatif.outputs[${i}]: bad output`);
        else if (x.formula !== undefined && (typeof x.formula !== "string" || x.formula.length > LIMITS.formula)) err(`whatif.outputs[${i}]: bad formula`);
      });
    }
  }
  if (env.matchRate !== null && env.matchRate !== undefined && !(typeof env.matchRate === "number" && env.matchRate >= 0 && env.matchRate <= 1)) err("matchRate: number 0..1 or null");
  if (!Array.isArray(env.notes)) err("notes: must be an array");
  else {
    if (env.notes.length > LIMITS.notes) err(`notes: at most ${LIMITS.notes}`);
    env.notes.forEach((n, i) => str(`notes[${i}]`, 0, LIMITS.note, n));
  }
  if (env.app_export !== undefined && env.app_export !== null) validateAppExport(env.app_export, err);
  for (const s of leaves(env)) {
    if (typeof s === "string" && s.length > LIMITS.string && !(isObj(env.app_export))) { err("a string is longer than the cap"); break; }
    if (typeof s === "number" && !Number.isFinite(s)) { err("a number is not finite"); break; }
  }
  if (requireSig) {
    if (typeof env.pk !== "string" || !/^[0-9a-f]{64}$/.test(env.pk)) err("pk: 64 hex chars");
    if (typeof env.sig !== "string" || !/^[0-9a-f]{128}$/.test(env.sig)) err("sig: 128 hex chars");
  }
  return { ok: errors.length === 0, errors };
}
