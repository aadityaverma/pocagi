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
//   - M2:        complementary suppression (hidden part >= 3 rows and values), group size counts numeric values, the
//                overlap history includes hidden parts and date groups and fails closed when full (30 day retention),
//                formula cells are "derived" only as aggregates over >= 3 cells, at most 30 distinct passages per file
//                per day, exact allowlist names, replay ids keyed by sender and remembered only when admitted, junk
//                refusals merged in the log. See docs/security-review-docs.md section 8.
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
export const HISTORY_SETS = 400; // row sets remembered per file table; a full table history fails closed
export const HISTORY_WEIGHT = 200_000; // ... and the runs they hold, so a huge table cannot make memory unbounded
export const HISTORY_TTL_MS = 30 * 86_400_000; // a set is forgotten this long after it was last asked
export const PASSAGES_FILE_DAY = 30; // distinct passages of one file handed out per 24 h, to all peers together
const HISTORY_TABLES = 500;
const REPLAY_TTL_MS = 600_000;
const MAX_SEEN_IDS = 2000;
const GLOBAL = "\u0000global";
const MAX_Q = 1000;
const MAX_PEERS = 500; // rate-limit entries kept; the least recently active are dropped
const MIN_MS = 60_000, DAY_MS = 86_400_000;
const GENERIC_NO = "Nothing relevant to share.";

const an = (s) => String(s ?? "").normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim(); // allowlist names: exact, never lossy
const nk = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9%]+/g, "");
const COALESCE = /^refused: (no sender|bad question|replay|rate limit)$/;
const GRAN = /^(.+?):(month|quarter|year)$/i;
const refuse = (reason, outcome) => ({ refused: true, reason, outcome });

export function createPeer({ kv, now = () => Date.now(), getQuery, graphOf = () => null, shared, search, historyMax = HISTORY_SETS }) {
  let chain = Promise.resolve();
  let logCache = null;
  let rateCache = null;
  let histCache = null;
  let passCache = null;

  const loadLog = async () => (logCache ||= (await kv.get("peerLog")) || []);
  const loadRate = async () => (rateCache ||= normRate(await kv.get("peerRate2")));
  const loadHist = async () => (histCache ||= normHist(await kv.get("peerSets2"), await kv.get("peerSets"), now()));
  const loadPass = async () => (passCache ||= (await kv.get("peerPass")) || {});
  const seen = new Map(); // sender+request id -> time (in memory: a replay after a reload is bounded by envelope expiry)

  const normRate = (r) => ({ peers: r?.peers || {}, global: r?.global || [], chars: r?.chars || {}, gchars: r?.gchars || [] });

  async function record(entry) {
    const log = await loadLog();
    const last = log[log.length - 1];
    // junk (no sender, bad question, replays, rate limits) is merged into one entry, so it cannot push real requests out
    if (COALESCE.test(entry.outcome) && last && last.outcome === entry.outcome && entry.at - last.at < MIN_MS) { last.n = (last.n || 1) + 1; last.at = entry.at; }
    else log.push(entry);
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

  /** Is this (sender, id) already handled? Ids are remembered only once a request was admitted (see remember), so
   *  junk that the limits refuse cannot flush the cache, and one sender cannot burn another sender's id. */
  function replayed(key, t) {
    if (!key) return false;
    for (const [k, x] of seen) if (t - x >= REPLAY_TTL_MS) seen.delete(k); else break;
    return seen.has(key);
  }
  function remember(key, t) {
    if (!key) return;
    seen.set(key, t);
    while (seen.size > MAX_SEEN_IDS) seen.delete(seen.keys().next().value);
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
    const rkey = id ? `${from}\u0000${id}` : "";
    if (replayed(rkey, t)) return done(refuse("That request was already handled.", "refused: replay"));
    const limited = await admit(from, t);
    if (limited) return done(refuse(limited, "refused: rate limit"));
    remember(rkey, t);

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
        ? await answerDocs(q, files, search, await loadPass(), t)
        : await answerQuery(top.query, byId, qm, graphOf, await loadHist(), t, historyMax);
      if (out.refused) return done(out, out.files || []);
      if (!(await charge(from, out.answer.length, t))) return done(refuse("Daily answer limit reached. Try again tomorrow.", "refused: character budget"), out.files);
      if (out.commit) await commitSets(out.commit, t);
      if (out.passCommit) await commitPassages(out.passCommit, t);
      return done({ answer: out.answer, citations: out.citations, outcome: `answered: ${out.kind}` }, out.files);
    } catch {
      return done(refuse("Could not answer that.", "refused: error"));
    }
  }

  async function commitSets({ key, sets }, t) {
    const hist = await loadHist();
    purge(hist, t);
    const list = (hist[key] ||= []);
    for (const set of sets) {
      if (!set.length) continue;
      const n = set.length;
      const same = list.find((e) => e.n === n && symDiff(set, unrle(e.s)) === 0);
      if (same) same.t = t; // asked again: it stays remembered
      else list.push({ t, n, s: rle(set) });
    }
    delete hist[key]; // keep the most recently used tables last
    hist[key] = list;
    await kv.put("peerSets2", hist);
  }

  async function commitPassages(items, t) {
    const pass = await loadPass();
    for (const [file, h] of items) {
      const l = (pass[file] ||= []).filter(([x]) => t - x < DAY_MS);
      const e = l.find(([, y]) => y === h);
      if (e) e[0] = t; else l.push([t, h]);
      pass[file] = l;
    }
    await kv.put("peerPass", pass);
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
    /** The row-set history (shared with peer answers) for a share preview. Read only: the gate never writes it. */
    async shareHist() {
      return loadHist();
    },
    /** Record what a published share gave away (`commit` objects from shareGate), serialised with peer answers. */
    shareCommit(commits, t = now()) {
      const p = chain.then(async () => { for (const c of commits || []) if (c && c.key && Array.isArray(c.sets)) await commitSets(c, t); });
      chain = p.catch(() => {});
      return p;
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

const hashText = (str) => { let h = 2166136261; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; };

async function answerDocs(q, files, search, pass, t) {
  const docs = files.filter((f) => f.parsed.doc && !f.parsed.workbook);
  if (!docs.length) return refuse(GENERIC_NO, "refused: no documents");
  const byId = new Map(docs.map((f) => [f.id, f]));
  const r = await search(q, docs.map((f) => f.id), PASSAGES_MAX * 2);
  const found = (r?.passages || []).filter((p) => byId.has(p.file) && typeof p.text === "string" && p.text.trim()).slice(0, PASSAGES_MAX);
  if (!found.length) return refuse(GENERIC_NO, "refused: nothing relevant");
  // walking a document: only so many distinct passages of a file leave per day, whoever asks; a repeat is free
  const room = new Map(), hits = [], passCommit = [];
  for (const p of found) {
    const f = byId.get(p.file);
    let text = p.text.replace(/\s+/g, " ").trim();
    if (text.length > PASSAGE_CHARS) text = text.slice(0, PASSAGE_CHARS - 1).trimEnd() + "…";
    const h = hashText(text);
    const live = (pass[p.file] || []).filter(([x]) => t - x < DAY_MS);
    if (!room.has(p.file)) room.set(p.file, PASSAGES_FILE_DAY - live.length);
    const known = live.some(([, y]) => y === h);
    if (!known) {
      if (room.get(p.file) <= 0) continue;
      room.set(p.file, room.get(p.file) - 1);
    }
    hits.push({ p, text });
    passCommit.push([p.file, h]);
  }
  if (!hits.length) return refuse(GENERIC_NO, "refused: passage budget");
  const lines = [], cites = [];
  for (const { p, text } of hits) {
    const f = byId.get(p.file);
    lines.push(`"${text}"`);
    const section = p.prov?.headings?.length ? p.prov.headings.join(" > ") : null;
    cites.push({ name: label(f), ...(p.prov?.page != null ? { page: p.prov.page } : {}), ...(section ? { section } : {}) });
  }
  return { kind: "documents", answer: lines.join("\n"), citations: dedupe(cites), files: [...new Set(hits.map(({ p }) => byId.get(p.file).name))], passCommit };
}

// ---- spreadsheets

async function answerQuery(query, byId, qm, graphOf, hist, t, histMax) {
  const f = byId.get(query.file) || (byId.size === 1 && [...byId.values()][0].parsed.workbook ? [...byId.values()][0] : null);
  if (!f || !f.parsed.workbook) return refuse(GENERIC_NO, "refused: nothing relevant");
  const ctx = { hist, t, histMax, f, qm, parsed: f.parsed, flags: f.flags, allow: new Set((f.flags.columns || []).map(an)), graphOf };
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
    return n === null || !ctx.allow.has(an(n));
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

function normHist(v2, v1, t) {
  if (v2 && typeof v2 === "object") return v2;
  const out = {};
  for (const [k, list] of Object.entries(v1 || {})) out[k] = list.map((s) => ({ t, n: s.reduce((n, [a, b]) => n + b - a + 1, 0), s }));
  return out;
}
/** Forget sets older than the retention window, and tables that hold none. */
function purge(hist, t) {
  for (const k of Object.keys(hist)) {
    hist[k] = hist[k].filter((e) => t - e.t < HISTORY_TTL_MS);
    if (!hist[k].length) delete hist[k];
  }
}

function describeFilters(filter = []) {
  return filter.map((x) => {
    const v = Array.isArray(x.value) ? x.value.join(x.op === "between" ? " and " : ", ") : x.value;
    return x.op === "=" ? `${x.col} is ${v}` : `${x.col} ${x.op} ${v}`;
  }).join(" and ");
}

const clampLimit = (x) => (typeof x === "number" && Number.isFinite(x) ? Math.min(ROW_CAP, Math.max(1, Math.floor(x))) : ROW_CAP);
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
    const r = ctx.run({ ...q, limit: clampLimit(q.limit) });
    if (r.error) return refuse(GENERIC_NO, "refused: query failed");
    const keep = r.columns.map((c, i) => i).filter((i) => !ctx.allow.size || ctx.allow.has(an(r.columns[i].name)));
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
      if (!n || !ctx.allow.has(an(n))) return refuse("That statistic would reveal single values.", "refused: single-value aggregate");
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

  // run it on the backend directly: its group metadata says which rows and how many values stand behind each group
  const idx = ctx.qm.getIndex(ctx.parsed, ctx.graphOf(ctx.parsed.id) ?? null);
  const tbl = ctx.qm.loadTable(idx, info);
  let r;
  try { r = ctx.qm.jsBackend.run(tbl, { ...q, agg: aggs, limit: 200 }); } catch { return refuse(GENERIC_NO, "refused: query failed"); }
  const G = groupBy.length;
  const shown = aggs.length ? aggs.length : 1; // with group_by only, the row count column is the answer
  if (r.totalRows > r.rows.length) return refuse("Too many groups to share.", "refused: too many groups");
  const metas = r.groupMeta;

  // small groups are suppressed, and so much more that the hidden part always has at least K_MIN rows and K_MIN
  // values per aggregate: "total minus the visible groups" is then never one small group (complementary suppression)
  const score = (m) => Math.min(m.n, ...m.valid);
  const vis = [], hid = [];
  metas.forEach((m, i) => (m.n >= K_MIN && m.valid.every((v) => v >= K_MIN) ? vis : hid).push(i));
  const hiddenOk = () => hid.reduce((n, i) => n + metas[i].n, 0) >= K_MIN && (metas[0]?.valid || []).every((_, c) => hid.reduce((n, i) => n + metas[i].valid[c], 0) >= K_MIN);
  if (hid.length) {
    vis.sort((x, y) => score(metas[x]) - score(metas[y]) || x - y);
    while (!hiddenOk() && vis.length) hid.push(vis.shift());
    vis.sort((x, y) => x - y);
  }
  const suppressed = hid.length;
  if (!vis.length) return refuse(GENERIC_NO, "refused: fewer than 3 rows");
  const cols = r.columns.slice(0, G + shown);
  const limit = clampLimit(q.limit);
  const shownIdx = vis.slice(0, limit);
  const rows = shownIdx.map((i) => r.rows[i].slice(0, G + shown));

  // overlap with what has already been answered: the whole matched set, each shown group, and the hidden part
  // (the total minus the shown groups is the hidden part, so it counts as given away)
  const matched = ctx.qm.matchedRows(tbl, q);
  const sets = [matched.map((x) => x.r)];
  if (G) for (const i of shownIdx) sets.push(metas[i].rows);
  if (suppressed) sets.push(hid.flatMap((i) => metas[i].rows).sort((x, y) => x - y));
  const key = `${ctx.f.id}|${info.id}`;
  const live = (ctx.hist[key] || []).filter((e) => ctx.t - e.t < HISTORY_TTL_MS);
  const fresh = [];
  for (const set of sets) {
    if (!set.length) continue;
    let known = false;
    for (const e of live) {
      if (Math.abs(e.n - set.length) >= K_MIN) continue;
      const d = symDiff(set, unrle(e.s));
      if (d === 0) known = true;
      else if (d < K_MIN) return refuse("That overlaps too closely with an earlier answer.", "refused: overlaps an earlier answer");
    }
    if (!known && !fresh.some((x) => x.length === set.length && symDiff(x, set) === 0)) fresh.push(set);
  }
  // the history is bounded; when it is full, new sets are refused (never silently forgotten) until old ones expire
  const weight = live.reduce((n, e) => n + e.s.length, 0) + fresh.reduce((n, x) => n + rle(x).length, 0);
  const tables = Object.keys(ctx.hist).filter((k) => k !== key && ctx.hist[k].some((e) => ctx.t - e.t < HISTORY_TTL_MS)).length;
  if (live.length + fresh.length > ctx.histMax || weight > HISTORY_WEIGHT || (!live.length && fresh.length && tables >= HISTORY_TABLES)) {
    return refuse("Could not answer that right now. Try again later.", "refused: history full");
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
  return { ...out, kind: "aggregate", answer, citations: [{ name: label(ctx.f), ref: info.id }] };
}

// ---- formula cells: "derived" only when the formula summarises at least K_MIN filled cells

const AGG_FN = new Set(["SUM", "AVERAGE", "AVERAGEA", "COUNT", "COUNTA", "SUMIF", "SUMIFS", "AVERAGEIF", "AVERAGEIFS", "COUNTIF", "COUNTIFS", "SUMPRODUCT",
  "STDEV", "STDEV.S", "STDEV.P", "STDEVP", "VAR", "VAR.S", "VAR.P", "VARP"]);
const WRAP_FN = new Set(["ROUND", "ROUNDUP", "ROUNDDOWN", "ABS", "INT", "SQRT", "POWER", "IFERROR"]); // pass a number on, never pick a cell
const colNum = (l) => [...l].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
const REF = /(?:(?:'((?:[^']|'')+)'|([A-Za-z0-9_.]+))!)?\$?([A-Z]{1,3})\$?(\d+)(?::\$?([A-Z]{1,3})\$?(\d+))?|(?:(?:'((?:[^']|'')+)'|([A-Za-z0-9_.]+))!)?\$?([A-Z]{1,3}):\$?([A-Z]{1,3})(?![A-Za-z0-9(])/g;

function filledIn(wb, home, text, names, into) {
  const sheetOf = (n) => wb.sheets.find((x) => x.name.toLowerCase() === String(n ?? home).replace(/''/g, "'").toLowerCase());
  const add = (sh, c1, r1, c2, r2) => {
    if (!sh) return;
    for (const c of sh.cells) {
      const m = /^([A-Z]+)(\d+)$/.exec(c.a);
      if (!m || c.t === "empty" || c.v === null || c.v === undefined || c.v === "") continue;
      const col = colNum(m[1]), row = +m[2];
      if (col >= c1 && col <= c2 && row >= r1 && row <= r2) into.add(`${sh.name}!${c.a}`);
    }
  };
  for (const m of text.matchAll(REF)) {
    if (m[3]) {
      const c1 = colNum(m[3]), r1 = +m[4];
      add(sheetOf(m[1] ?? m[2]), c1, r1, m[5] ? colNum(m[5]) : c1, m[6] ? +m[6] : r1);
    } else if (m[9]) add(sheetOf(m[7] ?? m[8]), colNum(m[9]), 1, colNum(m[10]), Infinity);
  }
  for (const m of text.matchAll(/(?<![A-Za-z0-9_.!'])([A-Za-z_][A-Za-z0-9_.]*)(?![A-Za-z0-9_.(!])/g)) {
    const ref = names.get(m[1].toLowerCase());
    if (ref && ref !== text) filledIn(wb, home, ref, names, into);
  }
}

/** True when the formula is built on aggregate functions only and each aggregate reads at least K_MIN filled cells. */
function derivedFormula(parsed, sheetName, f) {
  const src = String(f).replace(/"(?:[^"]|"")*"/g, '""');
  const wb = parsed.workbook;
  const names = new Map((wb.names || []).map((n) => [String(n.name).toLowerCase(), String(n.ref || "")]));
  const calls = [];
  const re = /([A-Za-z_][A-Za-z0-9_.]*)\(/g;
  let m;
  while ((m = re.exec(src))) {
    let depth = 1, i = re.lastIndex;
    for (; i < src.length && depth; i++) { if (src[i] === "(") depth++; else if (src[i] === ")") depth--; }
    calls.push({ name: m[1].toUpperCase(), args: src.slice(re.lastIndex, i - 1) });
  }
  if (calls.some((c) => !AGG_FN.has(c.name) && !WRAP_FN.has(c.name))) return false; // MIN, MAX, INDEX, IF, lookups: they pick a cell
  const aggs = calls.filter((c) => AGG_FN.has(c.name));
  if (!aggs.length) return false;
  return aggs.every((c) => {
    const cells = new Set();
    filledIn(wb, sheetName, c.args, names, cells);
    return cells.size >= K_MIN;
  });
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
  let ok = !!(cell && cell.f && derivedFormula(ctx.parsed, sheetName, cell.f));
  if (!ok && cell && ctx.allow.size) {
    // a typed-in value (or a formula that just passes one cell on) is shared only when it sits in an allowlisted column
    const row = Number(a[2]);
    const t = idx.tables.find((x) => x.sheet === sheetName && row >= x.dataStart && row <= x.dataEnd);
    if (t) {
      const col = t.columns.find((c) => c.col === a[1]);
      ok = !!col && ctx.allow.has(an(col.name));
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
  return { files: [ctx.f.name], kind: "whatif", answer: r.summary, ...(ctx.flags.structured ? { structured: { sets: r.whatif?.sets || [], outputs: r.whatif?.outputs || [], changedCount: r.whatif?.changedCount ?? 0 } } : {}), citations: citationsOf(ctx, r) };
}


// ---- sharing an analysis (lane A2): the same rules, applied to one answer the user publishes

/** Gate one query for a share. Calls the private answerQuery unchanged, with `flags` laid over the file's own flags,
 *  so K_MIN, complementary suppression, column allowlists, ROW_CAP, the text-column refusals and the cell rules all
 *  apply exactly as they do for a peer. `ctx` = { qm, graphOf?, hist?, t?, histMax? }. Returns the same value as a
 *  peer answer: { answer, citations, kind, files, commit? } or { refused, reason, outcome }. It never writes the
 *  overlap history; the caller records `commit` only when the user publishes. */
export async function shareGate(query, file, flags, ctx) {
  const f = { ...file, flags: { ...file.flags, ...flags, structured: true } }; // `structured`: a what-if also returns its parts (sets/outputs) so a share never parses text
  return answerQuery(query, new Map([[f.id, f]]), ctx.qm, ctx.graphOf || (() => null), ctx.hist || {}, ctx.t ?? Date.now(), ctx.histMax ?? HISTORY_SETS);
}

/** Record what a published share gave away (`commit` from shareGate, `hist` as kept under "peerSets2"), the same way
 *  an answered peer question is recorded, so later answers and shares see the overlap. Call it on Publish only. */
export function shareHistoryAdd(hist, commit, t) {
  purge(hist, t);
  const list = (hist[commit.key] ||= []);
  for (const set of commit.sets) {
    if (!set.length) continue;
    const n = set.length;
    const same = list.find((e) => e.n === n && symDiff(set, unrle(e.s)) === 0);
    if (same) same.t = t; else list.push({ t, n, s: rle(set) });
  }
  delete hist[commit.key];
  hist[commit.key] = list;
  return hist;
}
