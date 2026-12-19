// Answering a peer's question about the owner's files (Wave 3, lane K). Runs in the docs worker, at the owner:
// the question text comes from another peer, the files never leave. Only an answer and its citations do.
//
// Everything is decided by code, with no local model: the resolver picks the query, then this module applies the
// owner's per-file policy BEFORE anything is returned. Rules (each has a constant or function below):
//   - consent:   only files with flags.shareAnswers are visible here at all (`shared()` supplies just those).
//   - rate:      per asking peer, 6 per minute and 60 per day, persisted (a reload does not reset it).
//   - tables:    aggregates only by default. A group (or the whole result) built on fewer than K_MIN=3 rows is
//                suppressed; a filtered query must also leave at least 3 rows OUT (K_MIN of the rest), which
//                blocks "total minus everything but X" tracker differencing. min/max/median hand out single
//                cell values, so they need the column on the owner's allowlist.
//   - rows:      only with flags.allowRows, at most ROW_CAP=20.
//   - columns:   when flags.columns is non-empty, only those columns may appear in output, filters, sort keys,
//                group keys or aggregates.
//   - cells:     one cell, and only a formula cell or a cell in an allowlisted column. Ranges and explain: never.
//   - what-if:   only with flags.allowWhatIf.
//   - documents: at most 3 passages of at most 500 characters; workbooks never contribute passages (their
//                search units hold sample rows).
//   - overlap:   per file and table, the row sets of every answer given (to any peer) are remembered, persisted and
//                capped; a new answer whose row set (or a shown group's) differs from an earlier one by 1 or 2
//                rows is refused. That stops "West" minus "West except Acme" even when both sides have 3+ rows.
//   - text:      min/max/median and count_distinct on text columns are refused (they return raw values).
//   - global:    all peers together get 30/min and 300/day, and 200k characters/day, so minting peer ids does not
//                help; a peer gets at most 20k characters/day. Every limit is checked BEFORE the query runs.
//   - replay:    a request id seen in the last 10 minutes is refused (not counted).
//   - names:     file names appear in citations only with flags.shareName, else "a shared file".
// Every request, answered or refused, is logged (last 500) and listed by peerLog().
import { fmtValue } from "./query/format.js";

export const K_MIN = 3;
export const ROW_CAP = 20;
export const PASSAGES_MAX = 3;
export const PASSAGE_CHARS = 500;
export const RATE_PER_MINUTE = 6;
export const RATE_PER_DAY = 60;
export const LOG_CAP = 500;
export const SCORE_MIN = 0.6;
export const GLOBAL_PER_MINUTE = 30;
export const GLOBAL_PER_DAY = 300;
export const CHARS_PER_PEER_DAY = 20_000;
export const CHARS_GLOBAL_DAY = 200_000;
export const HISTORY_SETS = 200; // row sets remembered per file table
const HISTORY_TABLES = 50;
const REPLAY_TTL_MS = 600_000;
const MAX_SEEN_IDS = 2000;
const GLOBAL = "\u0000global";
const MAX_Q = 1000;
const MAX_PEERS = 500; // rate-limit entries kept; the least recently active are dropped
const MIN_MS = 60_000, DAY_MS = 86_400_000;
const GENERIC_NO = "Nothing relevant to share.";

const nk = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9%]+/g, "");
const GRAN = /^(.+?):(month|quarter|year)$/i;
const refuse = (reason, outcome) => ({ refused: true, reason, outcome });

export function createPeer({ kv, now = () => Date.now(), getQuery, graphOf = () => null, shared, search }) {
  let chain = Promise.resolve();
  let logCache = null;
  let rateCache = null;
  let histCache = null;

  const loadLog = async () => (logCache ||= (await kv.get("peerLog")) || []);
  const loadRate = async () => (rateCache ||= normRate(await kv.get("peerRate2")));
  const loadHist = async () => (histCache ||= (await kv.get("peerSets")) || {});
  const seen = new Map(); // request id -> time (in memory: a replay after a reload is bounded by envelope expiry)

  const normRate = (r) => ({ peers: r?.peers || {}, global: r?.global || [], chars: r?.chars || {}, gchars: r?.gchars || [] });

  async function record(entry) {
    const log = await loadLog();
    log.push(entry);
    while (log.length > LOG_CAP) log.shift();
    await kv.put("peerLog", log);
  }

  const sumChars = (list, t) => list.filter(([x]) => t - x < DAY_MS).reduce((n, [, c]) => n + c, 0);

  /** null when this peer may ask now (and the request is counted); else the reason it may not. */
  async function admit(from, t) {
    const rate = await loadRate();
    const mine = (rate.peers[from] || []).filter((x) => t - x < DAY_MS);
    const glob = rate.global.filter((x) => t - x < DAY_MS);
    rate.peers[from] = mine;
    rate.global = glob;
    const minute = (l) => l.filter((x) => t - x < MIN_MS).length;
    if (minute(mine) >= RATE_PER_MINUTE || mine.length >= RATE_PER_DAY) return "Too many questions from you. Try again later.";
    if (minute(glob) >= GLOBAL_PER_MINUTE || glob.length >= GLOBAL_PER_DAY) return "This device is answering too many questions right now. Try again later.";
    if (sumChars(rate.chars[from] || [], t) >= CHARS_PER_PEER_DAY || sumChars(rate.gchars, t) >= CHARS_GLOBAL_DAY) return "Daily answer limit reached. Try again tomorrow.";
    mine.push(t);
    glob.push(t);
    delete rate.peers[from]; // re-insert last: object order doubles as recency for the cap below
    rate.peers[from] = mine;
    const keys = Object.keys(rate.peers);
    for (let i = 0; keys.length - i > MAX_PEERS; i++) { delete rate.peers[keys[i]]; delete rate.chars[keys[i]]; }
    await kv.put("peerRate2", rate);
    return null;
  }

  /** Count the characters an answer returned; false (nothing counted) when it would pass a daily budget. */
  async function charge(from, n, t) {
    const rate = await loadRate();
    const mine = (rate.chars[from] || []).filter(([x]) => t - x < DAY_MS);
    rate.gchars = rate.gchars.filter(([x]) => t - x < DAY_MS);
    if (sumChars(mine, t) + n > CHARS_PER_PEER_DAY || sumChars(rate.gchars, t) + n > CHARS_GLOBAL_DAY) return false;
    mine.push([t, n]);
    rate.gchars.push([t, n]);
    rate.chars[from] = mine;
    await kv.put("peerRate2", rate);
    return true;
  }

  function replayed(id, t) {
    if (!id) return false;
    for (const [k, x] of seen) if (t - x >= REPLAY_TTL_MS) seen.delete(k); else break;
    if (seen.has(id)) return true;
    seen.set(id, t);
    while (seen.size > MAX_SEEN_IDS) seen.delete(seen.keys().next().value);
    return false;
  }

  async function handle(input) {
    const t = now();
    const q = typeof input?.q === "string" ? input.q.trim() : "";
    const from = typeof input?.from === "string" ? input.from.trim().slice(0, 200) : "";
    const done = async (r, files = []) => {
      await record({ at: t, from: from || "?", q: q.slice(0, 300), files, outcome: r.outcome });
      const { outcome, ...out } = r;
      return out.refused ? { answer: "", citations: [], ...out } : out;
    };
    if (!from) return done(refuse("A sender is required.", "refused: no sender"));
    if (!q || q.length > MAX_Q) return done(refuse("The question is empty or too long.", "refused: bad question"));
    const id = typeof input?.id === "string" ? input.id.slice(0, 200) : "";
    if (replayed(id, t)) return done(refuse("That request was already handled.", "refused: replay"));
    const limited = await admit(from, t);
    if (limited) return done(refuse(limited, "refused: rate limit"));

    const files = shared();
    if (!files.length) return done(refuse(GENERIC_NO, "refused: nothing shared"));
    let qm;
    try { qm = await getQuery(); } catch { return done(refuse("Could not answer that.", "refused: engine")); }
    const byId = new Map(files.map((f) => [f.id, f]));
    let res;
    try { res = qm.resolve(files.map((f) => f.parsed), q); } catch { return done(refuse(GENERIC_NO, "refused: resolve failed")); }
    const top = res?.candidates?.[0];
    if (!top || res.ask || !(res.decided || top.score >= SCORE_MIN)) return done(refuse(GENERIC_NO, "refused: nothing relevant"));

    try {
      const out = top.query.kind === "search"
        ? await answerDocs(q, files, search)
        : await answerQuery(top.query, byId, qm, graphOf, await loadHist());
      if (out.refused) return done(out, out.files || []);
      if (!(await charge(from, out.answer.length, t))) return done(refuse("Daily answer limit reached. Try again tomorrow.", "refused: character budget"), out.files);
      if (out.commit) await commitSets(out.commit);
      return done({ answer: out.answer, citations: out.citations, outcome: `answered: ${out.kind}` }, out.files);
    } catch {
      return done(refuse("Could not answer that.", "refused: error"));
    }
  }

  async function commitSets({ key, sets }) {
    const hist = await loadHist();
    const list = (hist[key] ||= []);
    for (const s of sets) if (s.length) list.push(rle(s));
    while (list.length > HISTORY_SETS) list.shift();
    delete hist[key]; // keep the most recently used tables last
    hist[key] = list;
    const keys = Object.keys(hist);
    for (let i = 0; keys.length - i > HISTORY_TABLES; i++) delete hist[keys[i]];
    await kv.put("peerSets", hist);
  }

  return {
    /** Serialised so the rate state and log never interleave. */
    answer(input) {
      const p = chain.then(() => handle(input));
      chain = p.catch(() => {});
      return p;
    },
    async log() {
      return (await loadLog()).slice().reverse();
    },
  };
}

// ---- citations

const label = (f) => (f.flags.shareName ? f.name : "a shared file");
function dedupe(list) {
  const seen = new Set();
  return list.filter((c) => { const k = JSON.stringify(c); if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 12);
}

// ---- documents

async function answerDocs(q, files, search) {
  const docs = files.filter((f) => f.parsed.doc && !f.parsed.workbook);
  if (!docs.length) return refuse(GENERIC_NO, "refused: no documents");
  const byId = new Map(docs.map((f) => [f.id, f]));
  const r = await search(q, docs.map((f) => f.id), PASSAGES_MAX * 2);
  const hits = (r?.passages || []).filter((p) => byId.has(p.file) && typeof p.text === "string" && p.text.trim()).slice(0, PASSAGES_MAX);
  if (!hits.length) return refuse(GENERIC_NO, "refused: nothing relevant");
  const lines = [], cites = [];
  for (const p of hits) {
    const f = byId.get(p.file);
    let text = p.text.replace(/\s+/g, " ").trim();
    if (text.length > PASSAGE_CHARS) text = text.slice(0, PASSAGE_CHARS - 1).trimEnd() + "…";
    lines.push(`"${text}"`);
    const section = p.prov?.headings?.length ? p.prov.headings.join(" > ") : null;
    cites.push({ name: label(f), ...(p.prov?.page != null ? { page: p.prov.page } : {}), ...(section ? { section } : {}) });
  }
  return { kind: "documents", answer: lines.join("\n"), citations: dedupe(cites), files: [...new Set(hits.map((p) => byId.get(p.file).name))] };
}

// ---- spreadsheets

async function answerQuery(query, byId, qm, graphOf, hist) {
  const f = byId.get(query.file) || (byId.size === 1 && [...byId.values()][0].parsed.workbook ? [...byId.values()][0] : null);
  if (!f || !f.parsed.workbook) return refuse(GENERIC_NO, "refused: nothing relevant");
  const ctx = { hist, f, qm, parsed: f.parsed, flags: f.flags, allow: new Set((f.flags.columns || []).map(nk)), graphOf };
  const runOne = (q) => qm.run([f.parsed], q, { graph: graphOf });
  ctx.run = runOne;
  switch (query.kind) {
    case "table": return answerTable(ctx, query);
    case "cell": return answerCell(ctx, query);
    case "whatif": return answerWhatIf(ctx, query);
    default: return refuse("That kind of question is not shared.", `refused: ${query.kind}`);
  }
}

function tableInfo(ctx, id) {
  const idx = ctx.qm.getIndex(ctx.parsed, ctx.graphOf(ctx.parsed.id) ?? null);
  const want = String(id).toLowerCase().replace(/\$/g, "");
  return idx.tables.find((t) => t.id.toLowerCase() === want) || null;
}

/** The real column name a spec points at, or null when it names none (ranges, unknown). */
function realCol(ctx, info, spec) {
  if (typeof spec !== "string") return null;
  const g = GRAN.exec(spec);
  const i = ctx.qm.findColumn(info, g ? g[1] : spec);
  return i < 0 ? null : info.columns[i].name;
}

/** With an allowlist, every column a query touches must be on it. Returns a refusal or null. */
function checkColumns(ctx, info, q) {
  if (!ctx.allow.size) return null;
  const bad = (spec) => {
    if (typeof spec !== "string" || /^.+\s*:\s*.+$/.test(spec) && !GRAN.test(spec)) return true; // column ranges
    const n = realCol(ctx, info, spec);
    return n === null || !ctx.allow.has(nk(n));
  };
  const specs = [
    ...(q.filter || []).map((x) => x.col),
    ...(q.group_by || []),
    ...(q.agg || []).filter((a) => a.col).map((a) => a.col),
  ];
  if (q.sort && q.sort.by && !/^\w+\(.*\)$|^count$/.test(q.sort.by)) specs.push(q.sort.by);
  if (specs.some(bad)) return refuse("That uses columns the owner has not shared.", "refused: column not allowed");
  return null;
}

// ---- row sets (sorted sheet row numbers), stored as [start, end] runs

const normKey = (v) => (v === null || v === undefined ? "" : typeof v === "number" ? String(Math.round(v * 1e6) / 1e6) : String(v).toLowerCase().replace(/\s+/g, " ").trim());

function rle(sorted) {
  const out = [];
  for (const x of sorted) {
    const last = out[out.length - 1];
    if (last && x === last[1] + 1) last[1] = x; else out.push([x, x]);
  }
  return out;
}
function unrle(runs) {
  const out = [];
  for (const [a, b] of runs) for (let x = a; x <= b; x++) out.push(x);
  return out;
}
/** Size of the symmetric difference of two sorted arrays, counting no further than K_MIN. */
function symDiff(a, b) {
  let i = 0, j = 0, d = 0;
  while ((i < a.length || j < b.length) && d < K_MIN) {
    if (j >= b.length || (i < a.length && a[i] < b[j])) { d++; i++; }
    else if (i >= a.length || b[j] < a[i]) { d++; j++; }
    else { i++; j++; }
  }
  return d;
}

function describeFilters(filter = []) {
  return filter.map((x) => {
    const v = Array.isArray(x.value) ? x.value.join(x.op === "between" ? " and " : ", ") : x.value;
    return x.op === "=" ? `${x.col} is ${v}` : `${x.col} ${x.op} ${v}`;
  }).join(" and ");
}

const FN = { sum: "Total", avg: "Average", count: "Count", min: "Lowest", max: "Highest", median: "Median", count_distinct: "Distinct count" };

function citationsOf(ctx, r) {
  const n = label(ctx.f);
  return dedupe((r.sources || []).map((s) => ({ name: n, ...(s.ref ? { ref: s.ref } : {}) })));
}

function answerTable(ctx, q) {
  const info = tableInfo(ctx, q.table);
  if (!info) return refuse(GENERIC_NO, "refused: nothing relevant");
  const cr = checkColumns(ctx, info, q);
  if (cr) return cr;
  const aggs = q.agg || [], groupBy = q.group_by || [];
  const out = { files: [ctx.f.name] };

  // ---- plain rows
  if (!aggs.length && !groupBy.length) {
    if (!ctx.flags.allowRows) return refuse("The owner shares totals only, not individual rows.", "refused: rows not allowed");
    const r = ctx.run({ ...q, limit: Math.min(ROW_CAP, Math.max(1, q.limit ?? ROW_CAP)) });
    if (r.error) return refuse(GENERIC_NO, "refused: query failed");
    const keep = r.columns.map((c, i) => i).filter((i) => !ctx.allow.size || ctx.allow.has(nk(r.columns[i].name)));
    if (!keep.length || !r.rows.length) return refuse(GENERIC_NO, "refused: nothing relevant");
    const rows = r.rows.slice(0, ROW_CAP);
    const lines = rows.map((row) => keep.map((i) => `${r.columns[i].name} ${fmtValue(row[i], r.columns[i])}`).join(", "));
    const where = q.filter?.length ? ` where ${describeFilters(q.filter)}` : "";
    return { ...out, kind: "rows", answer: `${rows.length} row${rows.length === 1 ? "" : "s"}${where}:\n${lines.join("\n")}`, citations: citationsOf(ctx, r) };
  }

  // ---- aggregates: min/max/median show single cell values, so the column must be on the owner's list
  for (const a of aggs) {
    const ci = typeof a.col === "string" && !a.col.includes(":") ? ctx.qm.findColumn(info, a.col) : -1;
    if (ci >= 0 && info.columns[ci].type === "text" && ["min", "max", "median", "count_distinct"].includes(a.fn)) {
      return refuse("That statistic would reveal values from a text column.", "refused: text aggregate");
    }
    if (["min", "max", "median"].includes(a.fn)) {
      const n = realCol(ctx, info, a.col);
      if (!n || !ctx.allow.has(nk(n))) return refuse("That statistic would reveal single values.", "refused: single-value aggregate");
    }
  }
  // size controls on the filtered set: at least K_MIN rows in it, and (when filtered) at least K_MIN left out
  const total = ctx.run({ kind: "table", file: q.file, table: q.table, agg: [{ fn: "count" }] });
  const N = total.rows?.[0]?.[0];
  if (total.error || typeof N !== "number") return refuse(GENERIC_NO, "refused: query failed");
  let M = N;
  if (q.filter?.length) {
    const m = ctx.run({ kind: "table", file: q.file, table: q.table, filter: q.filter, agg: [{ fn: "count" }] });
    M = m.rows?.[0]?.[0];
    if (m.error || typeof M !== "number") return refuse(GENERIC_NO, "refused: query failed");
    if (M > N - K_MIN) return refuse("Not enough rows behind that answer to share it.", "refused: too many matched");
  }
  if (M < K_MIN) return refuse("Not enough rows behind that answer to share it.", "refused: fewer than 3 rows");

  const aggCols = [...new Set(aggs.filter((a) => a.col).map((a) => a.col))];
  const extra = [{ fn: "count" }, ...aggCols.map((c) => ({ fn: "count", col: c }))];
  const r = ctx.run({ ...q, agg: [...aggs, ...extra], limit: 200 });
  if (r.error) return refuse(GENERIC_NO, "refused: query failed");
  const G = groupBy.length;
  const shown = aggs.length ? aggs.length : 1; // with group_by only, the row count column is the answer
  const base = G + aggs.length; // first helper column
  const okRows = r.rows.filter((row) => {
    for (let i = base; i < base + extra.length; i++) if (!(typeof row[i] === "number" && row[i] >= K_MIN)) return false;
    return true;
  });
  const suppressed = r.rows.length - okRows.length;
  if (r.totalRows > r.rows.length) return refuse("Too many groups to share.", "refused: too many groups");
  if (!okRows.length) return refuse("Not enough rows behind that answer to share it.", "refused: fewer than 3 rows");
  const cols = r.columns.slice(0, G + shown);
  const limit = Math.min(ROW_CAP, Math.max(1, q.limit ?? ROW_CAP));
  const shownRows = okRows.slice(0, limit);
  const rows = shownRows.map((row) => row.slice(0, G + shown));

  // overlap with what has already been answered: the whole matched set, and each shown group's set
  const idx = ctx.qm.getIndex(ctx.parsed, ctx.graphOf(ctx.parsed.id) ?? null);
  const matched = ctx.qm.matchedRows(ctx.qm.loadTable(idx, info), q);
  const sets = [matched.map((x) => x.r)];
  const keyCols = groupBy.map((g) => (GRAN.test(g) ? -1 : ctx.qm.findColumn(info, g)));
  if (G && keyCols.every((c) => c >= 0 && info.columns[c].type !== "date")) {
    for (const row of shownRows) {
      const want = keyCols.map((_, i) => normKey(row[i]));
      sets.push(matched.filter((m) => keyCols.every((c, i) => normKey(m.v[c]) === want[i])).map((x) => x.r));
    }
  }
  const key = `${ctx.f.id}|${info.id}`;
  const earlier = (ctx.hist[key] || []).map(unrle);
  for (const s of sets) {
    if (!s.length) continue;
    for (const b of earlier) {
      const d = symDiff(s, b);
      if (d > 0 && d < K_MIN) return refuse("That overlaps too closely with an earlier answer.", "refused: overlaps an earlier answer");
    }
  }
  out.commit = { key, sets };
  const where = q.filter?.length ? ` where ${describeFilters(q.filter)}` : "";
  let answer;
  if (!G) {
    answer = cols.map((c, i) => {
      const a = aggs[i];
      const what = !a ? "Number of rows" : a.fn === "count" && !a.col ? "Number of rows" : `${FN[a.fn] || a.fn} ${a.col ?? ""}`.trim();
      return `${what}${where}: ${fmtValue(rows[0][i], c)}`;
    }).join("; ") + ".";
  } else {
    const head = `${cols.slice(G).map((c) => c.name).join(", ")} by ${cols.slice(0, G).map((c) => c.name).join(", ")}${where}`;
    const items = rows.map((row) => `${row.slice(0, G).join(" / ")}: ${cols.slice(G).map((c, i) => fmtValue(row[G + i], c)).join(", ")}`);
    answer = `${head}:\n${items.join("\n")}`;
    if (suppressed) answer += "\n(Some groups were left out because they are too small to share.)";
  }
  return { ...out, kind: "aggregate", answer, citations: citationsOf(ctx, r) };
}

function answerCell(ctx, q) {
  if (typeof q.ref !== "string" || q.ref.includes(":")) return refuse("Only single cells can be shared.", "refused: range");
  const r = ctx.run(q);
  if (r.error || r.rows.length !== 1 || r.rows[0].length !== 1) return refuse(GENERIC_NO, "refused: nothing relevant");
  const ref = r.sources?.[0]?.ref;
  const i = ref ? ref.lastIndexOf("!") : -1;
  const sheetName = i < 0 ? null : ref.slice(0, i);
  const idx = ctx.qm.getIndex(ctx.parsed, ctx.graphOf(ctx.parsed.id) ?? null);
  const a = i < 0 ? null : /^([A-Z]+)(\d+)$/.exec(ref.slice(i + 1));
  const sheet = ctx.parsed.workbook.sheets.find((s) => s.name === sheetName);
  const cell = a && sheet ? sheet.cells.find((c) => c.a === a[0]) : null;
  let ok = !!(cell && cell.f);
  if (!ok && cell && ctx.allow.size) {
    // a typed-in value is shared only when it sits in an allowlisted column
    const row = Number(a[2]);
    const t = idx.tables.find((x) => x.sheet === sheetName && row >= x.dataStart && row <= x.dataEnd);
    if (t) {
      const col = t.columns.find((c) => c.col === a[1]);
      ok = !!col && ctx.allow.has(nk(col.name));
    }
  }
  if (!ok) return refuse("That cell holds typed-in data that is not shared.", "refused: raw cell");
  const c = r.columns[0];
  return { files: [ctx.f.name], kind: "cell", answer: `${c.name}: ${fmtValue(r.rows[0][0], c)}.`, citations: citationsOf(ctx, r) };
}

function answerWhatIf(ctx, q) {
  if (!ctx.flags.allowWhatIf) return refuse("The owner does not share what-if answers.", "refused: what-if not allowed");
  const r = ctx.run(q);
  if (r.error || !r.summary) return refuse(GENERIC_NO, "refused: nothing relevant");
  return { files: [ctx.f.name], kind: "whatif", answer: r.summary, citations: citationsOf(ctx, r) };
}

