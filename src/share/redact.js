// Redaction: turn gated answers into a `pocagi.share/v1` envelope (spec section 2). Every query goes through
// shareGate (peer.js), which applies the peer rules unchanged; nodes are built from the gated OUTPUT only, by a
// fixed mapper; then strip, leak scan, size caps. Signing is separate (signShare).
import { shareGate, K_MIN, ROW_CAP } from "../docs/peer.js";
import { canon } from "./canon.js";
import { SCHEMA, LIMITS, validateShare } from "./schema.js";
import { deflateRaw } from "./seal.js";

export const SIG_OVERHEAD = 230; // ,"pk":"<64>","sig":"<128>"
const cap = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
const plain = (s) => String(s).replace(/\]\(/g, "] (").replace(/\0/g, ""); // no markdown links in plain text
const stripSheet = (ref) => { const i = ref.lastIndexOf("!"); return i < 0 ? ref : ref.slice(i + 1); };

/** Default flags for a share (spec section 2, step 2). */
export const defaultOptions = () => ({ allowRows: false, allowWhatIf: true, shareName: false });

// Strip step (spec 2, step 5), applied to the gated text: sheet names (unless shareName), and for a what-if the
// "before" side (the input's old value, the output's old value and the change) so only the chosen result survives.
const REF = /(?:'(?:[^']|'')+'|[A-Za-z0-9_.]+)!(\$?[A-Z]{1,3}\$?\d+(?::\$?[A-Z]{1,3}\$?\d+)?)/g;
export function stripGated(out, shareName) {
  let a = String(out.answer);
  if (out.kind === "whatif") a = a.replace(/ \(was [^)]*\)/g, "").replace(/ goes from \S+ to (\S+?) \(change [^)]*\)/g, " = $1");
  if (!shareName) a = a.replace(REF, "$1");
  return a;
}

// ---- mapper: gated answer text -> allowed nodes. The text is the only input, so a node can never hold more
// than the gate released.

function mapAnswer(out, query) {
  const lines = String(out.answer).split("\n");
  const nodes = [];
  const stat = (label, value) => ({ type: "stat", label: cap(plain(label), LIMITS.cell), value: cap(plain(value), LIMITS.cell), delta: "", trend: "flat" });
  if (out.kind === "aggregate" && lines.length > 1) {
    const hid = lines.filter((l) => /^\(Some groups were left out/.test(l));
    const body = lines.slice(1).filter((l) => !/^\(Some groups were left out/.test(l)).slice(0, LIMITS.tableRows);
    nodes.push({ type: "heading", md: cap(plain(lines[0].replace(/:$/, "")), LIMITS.cell) });
    nodes.push({ type: "table", columns: ["Group", "Value"], rows: body.map((l) => { const i = l.lastIndexOf(": "); return i < 0 ? [cap(plain(l), LIMITS.cell), ""] : [cap(plain(l.slice(0, i)), LIMITS.cell), cap(plain(l.slice(i + 2)), LIMITS.cell)]; }) });
    if (hid.length) nodes.push({ type: "callout", kind: "info", md: "Some groups were left out because they are too small to share." });
  } else if (out.kind === "aggregate" || out.kind === "cell") {
    for (const part of String(out.answer).replace(/\.$/, "").split("; ").slice(0, 12)) {
      const i = part.lastIndexOf(": ");
      nodes.push(i < 0 ? { type: "text", md: cap(plain(part), LIMITS.cell) } : stat(part.slice(0, i), part.slice(i + 2)));
    }
  } else if (out.kind === "rows") {
    nodes.push({ type: "heading", md: cap(plain(lines[0].replace(/:$/, "")), LIMITS.cell) });
    nodes.push({ type: "table", columns: ["Row"], rows: lines.slice(1, 1 + ROW_CAP).map((l) => [cap(plain(l), LIMITS.cell)]) });
  } else if (out.kind === "whatif") {
    nodes.push({ type: "text", md: cap(plain(out.answer), LIMITS.string) });
  } else {
    nodes.push({ type: "text", md: cap(plain(out.answer), LIMITS.string) });
  }
  return nodes;
}

function whatifOf(query, shareName) {
  if (query.kind !== "whatif" || !query.set || typeof query.set !== "object") return null;
  const inputs = [];
  for (const [ref, value] of Object.entries(query.set).slice(0, LIMITS.whatifInputs)) {
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    const cell = shareName ? ref : stripSheet(ref);
    inputs.push({ name: `in${inputs.length + 1}`, label: cap(plain(cell), LIMITS.label), value });
  }
  return inputs;
}

// ---- leak scan

// words the mapper itself writes, and node fields that only hold fixed vocabulary
const TEMPLATE = new Set(["Group", "Value", "Row", "a shared file", "Some groups were left out because they are too small to share.", "(no question)"]);
const STRUCTURAL = new Set(["type", "kind", "trend"]);

function rawValues(parsed) {
  const strings = new Set(), numbers = new Set(), names = new Set();
  for (const s of parsed?.workbook?.sheets || []) {
    if (s.name && s.name.length > 3) names.add(s.name);
    for (const c of s.cells || []) {
      if (c.t === "string" && typeof c.v === "string" && c.v.length > 3) strings.add(c.v);
      else if (c.t === "number" && typeof c.v === "number" && Math.abs(c.v) >= 1000) numbers.add(c.v);
    }
  }
  return { strings, numbers, names };
}

/** Raw cell values that appear in the artifact without being in the gated output. Returns a list of findings. */
export function leakScan(envelope, files, allowedText, allowedNumbers = [], shareName = false) {
  const findings = [];
  const flat = allowedText.replace(/[,\s]/g, "");
  const body = { ...envelope };
  for (const k of ["schema", "createdAt", "app", "pk", "sig"]) delete body[k];
  const strs = [], nums = [];
  (function walk(v, path) {
    if (typeof v === "string") { if (!TEMPLATE.has(v)) strs.push([path, v]); }
    else if (typeof v === "number") nums.push([path, v]);
    else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) if (!STRUCTURAL.has(k)) walk(x, `${path}.${k}`);
  })(body, "$");
  for (const f of files) {
    const raw = rawValues(f.parsed);
    for (const [path, s] of strs) {
      for (const r of raw.strings) if (s.includes(r) && !allowedText.includes(r)) findings.push({ path, value: r });
      if (!shareName) for (const n of raw.names) if (s.includes(n) && !allowedText.includes(n)) findings.push({ path, value: n });
      if (!shareName && f.name && f.name.length > 3 && s.includes(f.name) && !allowedText.includes(f.name)) findings.push({ path, value: f.name });
    }
    for (const [path, n] of nums) if (raw.numbers.has(n) && !allowedNumbers.includes(n) && !flat.includes(String(n))) findings.push({ path, value: n });
  }
  return findings;
}

// ---- build

/**
 * @param {object} p
 * @param {string} p.question
 * @param {{query:object, file:object}[]} p.items  one per answer; `file` = { id, name, parsed, flags } like peer.js
 * @param {{qm:object, graphOf?:Function, hist?:object, t?:number, histMax?:number}} p.ctx
 * @param {{allowRows?:boolean, allowWhatIf?:boolean, shareName?:boolean}} [p.options]
 * @returns {Promise<{ok:boolean, errors:string[], envelope?:object, preview?:object, commits?:object[]}>}
 */
export async function buildShare({ question, items, ctx, options = {}, app = { build: "dev", web: "pocagi" }, notes = [], matchRate = null, createdAt }) {
  const opt = { ...defaultOptions(), ...options };
  const nodes = [], citations = [], removed = [], commits = [], files = [], allowed = [], allowedNumbers = [];
  let whatifInputs = null, hiddenGroups = false;
  for (const { query, file } of items) {
    const flags = { allowRows: opt.allowRows, allowWhatIf: opt.allowWhatIf, shareName: opt.shareName, columns: file.flags?.columns || [] };
    const out = await shareGate(query, file, flags, ctx);
    if (out.refused) { removed.push({ kind: query.kind, reason: out.reason, outcome: out.outcome }); continue; }
    if (!files.includes(file)) files.push(file);
    out.answer = stripGated(out, opt.shareName);
    allowed.push(out.answer);
    if (out.commit) commits.push(out.commit);
    if (/left out because they are too small/.test(out.answer)) hiddenGroups = true;
    nodes.push(...mapAnswer(out, query));
    for (const c of out.citations || []) {
      const label = cap(plain(c.name || "a shared file"), LIMITS.label);
      const ref = typeof c.ref === "string" ? cap(opt.shareName ? c.ref : stripSheet(c.ref), LIMITS.ref) : undefined;
      if (!citations.some((x) => x.label === label && x.ref === ref)) citations.push({ label, ...(ref ? { ref } : {}) });
    }
    const wi = whatifOf(query, opt.shareName);
    if (wi) { whatifInputs = (whatifInputs || []).concat(wi); for (const x of wi) allowedNumbers.push(x.value); }
  }
  if (!nodes.length) return { ok: false, errors: ["Nothing can be shared: " + (removed[0]?.reason || "no answers")], removed };

  const summary = cap(plain(allowed.join("\n")), LIMITS.summary);
  const envelope = {
    schema: SCHEMA,
    createdAt: createdAt || new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    app,
    question: cap(plain(String(question || "").trim()) || "(no question)", LIMITS.question),
    summary,
    nodes: nodes.slice(0, LIMITS.nodes),
    citations: citations.slice(0, LIMITS.citations),
    whatif: whatifInputs ? { inputs: whatifInputs.slice(0, LIMITS.whatifInputs), outputs: [] } : null,
    matchRate,
    notes: notes.slice(0, LIMITS.notes).map((n) => cap(plain(n), LIMITS.note)),
    app_export: null,
  };
  const errors = [];
  const v = validateShare(envelope, { requireSig: false });
  if (!v.ok) errors.push(...v.errors);
  const leaks = leakScan(envelope, files, allowed.join("\n"), allowedNumbers, opt.shareName);
  for (const l of leaks) errors.push(`Blocked: ${l.path} contains a value from the source file that the gate did not release.`);
  let raw;
  try { raw = canon(envelope); } catch (e) { return { ok: false, errors: [...errors, e.message], removed }; }
  const jsonBytes = new TextEncoder().encode(raw).length + SIG_OVERHEAD;
  if (jsonBytes > LIMITS.jsonBytes) {
    const big = envelope.nodes.map((n, i) => [i, canon(n).length]).sort((a, b) => b[1] - a[1])[0];
    errors.push(`The share is ${jsonBytes} bytes, the cap is ${LIMITS.jsonBytes}. Largest part: element ${big?.[0]} (${envelope.nodes[big?.[0]]?.type}, ${big?.[1]} bytes).`);
  }
  if (errors.length) return { ok: false, errors, removed };
  const packed = (await deflateRaw(new TextEncoder().encode(raw))).length + 1 + 12 + 16;
  return { ok: true, errors: [], envelope, commits, removed, preview: makePreview(envelope, { removed, hiddenGroups, opt, jsonBytes, packed, raw }) };
}

/** What exactly will be shared (spec 2.1). The caller shows `raw` as the "Show raw JSON" view. */
function makePreview(env, { removed, hiddenGroups, opt, jsonBytes, packed, raw }) {
  const n = (t) => env.nodes.filter((x) => x.type === t).length;
  const rows = env.nodes.filter((x) => x.type === "table").reduce((a, t) => a + t.rows.length, 0);
  const counts = { totals: n("stat"), tables: n("table"), charts: n("chart") + n("bars"), rows: opt.allowRows ? rows : 0, citations: env.citations.length };
  const colsHidden = removed.filter((r) => /column not allowed/.test(r.outcome || "")).length;
  return {
    counts,
    summary: `${counts.totals} totals, ${n("table")} tables, ${counts.charts} charts, ${counts.rows} rows, file name ${opt.shareName ? "shown" : "hidden"}`,
    removedSummary: `${hiddenGroups ? "some groups hidden (fewer than " + K_MIN + " rows), " : ""}${colsHidden} not on your column list, ${removed.length} answers refused`,
    removed,
    items: env.nodes.map((x, i) => ({ index: i, type: x.type, text: x.md ?? x.label ?? (x.type === "table" ? `${x.rows.length} rows x ${x.columns.length} columns` : x.type) })),
    options: { ...opt },
    sizes: { json: jsonBytes, encrypted: packed, fitsServer: packed <= LIMITS.serverBlob, fitsHelia: packed <= LIMITS.heliaBlob },
    raw,
  };
}
