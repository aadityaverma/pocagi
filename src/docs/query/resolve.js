// The resolver: code builds the candidate queries, the model (if needed) only chooses.
// Rules route the question, match its words to tables, columns, values, labels and names, and score each candidate.
import { getIndex, cellAt } from "./indexer.js";
import { analyze, SUPER_MAX, SUPER_MIN, AT_NUMBER } from "./analyze.js";
import { tokenize, stem, canon, STOP, CONTROL, termSim, bestSim, coverage, wordNumber, parseLooseNumber } from "./text.js";
import { datePhrase, serialToISO, MONTHS, monthNumber } from "./dates.js";
import { whatIfCandidates } from "./whatif.js";
import { run } from "./run.js";

const GENERIC = new Set(["year", "annual", "current", "ye", "data", "record", "entry", "figure", "number", "value", "amount", "thing", "stuff", "use", "make", "made", "come", "came", "go", "went", "take", "takes", "took", "bring", "ship", "shipped"]);
const MAX_CANDIDATES = 4;
const AGG_TERMS = new Set(["average", "avg", "mean", "median", "count", "maximum", "minimum", "max", "min", "highest", "lowest", "number"].map(canon));
const clamp01 = (x) => Math.max(0, Math.min(1, x));
const r2 = (x) => Math.round(x * 100) / 100;

// ---------------------------------------------------------------- table candidates

function dateSpan(idx, info) {
  if (!info.dateCol) return null;
  if (info._span) return info._span;
  let min = Infinity, max = -Infinity;
  for (let r = info.dataStart; r <= info.dataEnd; r++) {
    const c = cellAt(idx, info.sheet, r, info.dateCol.idx);
    if (c && typeof c.v === "number") { if (c.v < min) min = c.v; if (c.v > max) max = c.v; }
  }
  return (info._span = min <= max ? { min, max } : null);
}

/** Question terms (canonical) not yet consumed. */
const avail = (A, used) => A.all.filter((t) => !used.has(t.i));

function matchValues(A, info) {
  const found = [];
  info.columns.forEach((col, ci) => {
    if (!col.distinct) return;
    for (const v of col.distinct) {
      const vt = tokenize(v).map(stem);
      if (!vt.length) continue;
      const hit = [];
      let ok = true;
      for (const t of vt) {
        let at = A.stm.findIndex((s, i) => s === t && !hit.includes(i));
        if (at < 0 && t.length >= 6) at = A.stm.findIndex((s, i) => !hit.includes(i) && termSim(s, t) >= 0.7);
        if (at < 0) { ok = false; break; }
        hit.push(at);
      }
      if (!ok) continue;
      // a value made only of stop words ("to", "of") is noise
      if (vt.every((t) => STOP.has(t))) continue;
      found.push({ ci, col, value: v, idxs: hit, weight: hit.length });
    }
  });
  // one filter per column, longest match wins; a question word feeds one filter only
  found.sort((a, b) => b.weight - a.weight);
  const usedIdx = new Set(), cols = new Set(), out = [];
  for (const f of found) {
    if (cols.has(f.ci) || f.idxs.some((i) => usedIdx.has(i))) continue;
    cols.add(f.ci);
    f.idxs.forEach((i) => usedIdx.add(i));
    out.push(f);
  }
  return out;
}

/** Best column for a set of question terms. */
function bestColumn(info, terms, accept) {
  let best = null, second = null;
  for (const col of info.columns) {
    if (!accept(col)) continue;
    if (!col.terms.length) continue;
    const cov = coverage(col.terms, terms.map((t) => t.c));
    if (cov <= 0) continue;
    const c = { col, score: cov };
    if (!best || c.score > best.score) { second = best; best = c; } else if (!second || c.score > second.score) second = c;
  }
  return best ? { ...best, second } : null;
}

const isNum = (c) => c.type === "number" || c.type === "currency" || c.type === "percent" || c.type === "mixed";

function numericFilters(A, info, measure) {
  const out = [];
  const num = (s) => parseLooseNumber(s) ?? null;
  const pats = [
    [/\b(?:more than|greater than|over|above|exceeding|exceeds?|higher than|bigger than|larger than|at least|>=?)\s*(?:₹|\$|rs\.?\s?)?(\d[\d,]*(?:\.\d+)?)\s*(lakhs?|crores?|k|million)?/, (m) => (/at least|>=/.test(m[0]) ? ">=" : ">")],
    [/\b(?:less than|fewer than|under|below|lower than|smaller than|at most|<=?)\s*(?:₹|\$|rs\.?\s?)?(\d[\d,]*(?:\.\d+)?)\s*(lakhs?|crores?|k|million)?/, (m) => (/at most|<=/.test(m[0]) ? "<=" : "<")],
  ];
  const mult = { lakh: 1e5, lakhs: 1e5, crore: 1e7, crores: 1e7, k: 1e3, million: 1e6 };
  for (const [re, opf] of pats) {
    const m = re.exec(A.low);
    if (!m || !measure) continue;
    let v = num(m[1]);
    if (v === null) continue;
    if (m[2]) v *= mult[m[2]];
    out.push({ col: measure.name, op: opf(m), value: v });
  }
  return out;
}

function tableCandidates(A, idx, info, files) {
  const used = new Set();
  const why = [];
  const filter = [];
  let expl = 0; // explained content terms

  // value filters
  const values = matchValues(A, info);
  for (const f of values) {
    filter.push({ col: f.col.name, op: "=", value: f.value });
    f.idxs.forEach((i) => used.add(i));
    why.push(`${f.value}→${f.col.name}`);
  }

  // date / month phrases
  const span = dateSpan(idx, info);
  const dp = datePhrase(A.text, span);
  let monthSel = null;
  if (dp) {
    const dtoks = tokenize(dp.text).map(stem);
    if (info.dateCol) {
      const covers = span && dp.from <= span.min && dp.to >= span.max;
      if (!covers) {
        filter.push({ col: info.dateCol.name, op: "between", value: [serialToISO(dp.from), serialToISO(dp.to)] });
        why.push(`${dp.text}→${info.dateCol.name}`);
      }
      A.stm.forEach((s, i) => { if (dtoks.includes(s) || /^(19|20)\d{2}$/.test(s)) used.add(i); });
    } else if (info.monthCols.length && dp.months) {
      const names = dp.months.map((m) => info.monthCols.find((c) => c.month === m)).filter(Boolean);
      if (names.length) {
        monthSel = names.length > 1 ? `${names[0].name}:${names[names.length - 1].name}` : names[0].name;
        why.push(`${dp.text}→${monthSel}`);
        A.stm.forEach((s, i) => { if (dtoks.includes(s) || /^(19|20)\d{2}$/.test(s)) used.add(i); });
      }
    }
  }

  // measure column
  const intentCount = A.howMany && !A.distinct;
  const termsLeft = avail(A, used);
  const numericAccept = (c) => isNum(c) && !c.month;
  let measure = null, measureScore = 0, measureAlt = null;
  if (monthSel) {
    const first = info.monthCols.find((c) => monthSel.startsWith(c.name));
    measure = { name: monthSel, type: first.type, unit: first.unit };
    measureScore = 0.9;
  } else {
    let bc = bestColumn(info, termsLeft, (c) => numericAccept(c) || (info.monthCols.length && c.month));
    // generic money: "how much / worth / spend" favours a currency column
    if (A.moneyWord) {
      const cur = info.columns.filter((c) => c.type === "currency" && !c.month);
      if (cur.length && (!bc || bc.score < 0.5)) {
        // prefer a "total/amount/value/revenue" style column over unit prices
        const pick = cur.find((c) => !/unit|price|rate|list/i.test(c.name)) ?? cur[0];
        bc = { col: pick, score: 0.5, second: null, generic: true, sc: 0.7 };
      }
    }
    if (bc && bc.score >= (intentCount ? 0.99 : 0.5)) {
      measure = { name: bc.col.name, type: bc.col.type, unit: bc.col.unit };
      measureScore = bc.sc ?? bc.score;
      measureAlt = bc.second && bc.second.score >= bc.score - 0.01 ? bc.second.col : null;
      // month-matrix table with no month named: "year", "overall" -> the total column
      why.push(`${bc.generic ? "money" : "words"}→${bc.col.name}`);
    }
  }
  // matrix with no explicit measure: use the table's total column or all month columns
  if (!measure && info.monthCols.length) {
    const tot = info.columns.find((c) => /^(fy\s*)?total$|^annual|^year/i.test(c.name.trim()));
    const monthly = /\bmonth(?:ly)?\b|\bper month\b|\beach month\b/.test(A.low);
    const mc = info.monthCols;
    if (monthly || !tot) measure = { name: `${mc[0].name}:${mc[mc.length - 1].name}`, type: mc[0].type, unit: mc[0].unit };
    else measure = { name: tot.name, type: tot.type, unit: tot.unit };
    measureScore = 0.55;
    why.push(`matrix→${measure.name}`);
  }
  if (measure && !monthSel && info.monthCols.length && /\bmonth(?:ly)?\b/.test(A.low) && A.avg) {
    const mc = info.monthCols;
    measure = { name: `${mc[0].name}:${mc[mc.length - 1].name}`, type: mc[0].type, unit: mc[0].unit };
    measureScore = Math.max(measureScore, 0.8);
  }

  // consume the words the measure and the table used
  for (const t of A.all) {
    if (used.has(t.i)) continue;
    if (measure && info.columns.some((c) => c.name === measure.name.split(":")[0] && c.terms.some((x) => termSim(x, t.c) >= 0.7))) used.add(t.i);
  }

  // numeric comparison filters ("over 50000"): the column is the best numeric match, or the measure
  {
    const probe = numericFilters(A, info, { name: "?" });
    if (probe.length) {
      let fc = measure && !measure.name.includes(":") ? { name: measure.name } : null;
      if (!fc) {
        const bc = bestColumn(info, avail(A, used), numericAccept) ?? null;
        let col = bc && bc.score >= 0.5 ? bc.col : null;
        if (!col) { const cur = info.columns.filter((c) => c.type === "currency" && !c.month); if (cur.length === 1) col = cur[0]; }
        if (!col && A.moneyWord) col = info.columns.find((c) => c.type === "currency" && !/unit|price|rate|list/i.test(c.name)) ?? null;
        if (!col && A.moneyWord) col = info.columns.find((c) => c.type === "currency") ?? null;
        if (col) { fc = { name: col.name }; if (!measure && !intentCount) { measure = { name: col.name, type: col.type, unit: col.unit }; measureScore = 0.6; } }
      }
      if (fc) for (const f of numericFilters(A, info, fc)) { filter.push(f); why.push(`${f.col}${f.op}${f.value}`); used.add(-1); }
    }
  }

  // a dimension: "by X", "per X", "each X", "which X"
  let dim = null;
  const dimRe = /\b(?:by|per|for each|each|every|across|grouped by|broken down by|split by)\s+(?:the\s+)?([a-z]+)(?:\s+([a-z]+))?/g;
  const dimWords = [];
  for (const m of A.low.matchAll(dimRe)) dimWords.push([m[1], m[2]].filter(Boolean));
  const whichM = /\b(?:which|what|who)\s+(?:(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+)?([a-z]+)(?:\s+([a-z]+))?/.exec(A.low);
  const topM = /\btop\s+(?:\d+\s+|one\s+|two\s+|three\s+|four\s+|five\s+)?([a-z]+)/.exec(A.low);
  const dimSources = [];
  for (const w of dimWords) dimSources.push({ words: w, via: "by" });
  if (whichM) dimSources.push({ words: [whichM[1], whichM[2]].filter(Boolean), via: "which" });
  if (topM) dimSources.push({ words: [topM[1]], via: "top" });
  for (const src of dimSources) {
    const tryWords = [src.words.map(canon), [canon(src.words[0])]];
    for (const ws of tryWords) {
      const term = ws.map((c) => ({ c }));
      const bc = bestColumn(info, term, (c) => !c.month && (c.type === "text" || c.type === "date" || c.type === "mixed" || c.type === "boolean"));
      if (bc && bc.score >= 0.99) { dim = { col: bc.col, via: src.via }; break; }
      // "by month/quarter/year" on a date column
      if (info.dateCol && ws.length && /^(month|quarter|year)$/.test(ws[0])) { dim = { col: info.dateCol, via: src.via, gran: ws[0] }; break; }
    }
    if (dim) break;
  }
  if (!dim && A.distinct) {
    const bc = bestColumn(info, avail(A, used), (c) => !c.month && c.type === "text");
    if (bc && bc.score >= 0.99) dim = { col: bc.col, via: "distinct" };
  }
  const dimName = dim ? (dim.gran ? `${dim.col.name}:${dim.gran}` : dim.col.name) : null;
  if (dim) why.push(`by ${dimName}`);

  // ---- intent
  const ranking = !!(A.topN || (A.which && (A.max || A.min)) || (dim && dim.via !== "by" && (A.max || A.min)));
  const desc = !A.min || A.max ? true : false;
  const dir = A.min && !A.max ? false : true;
  const agg = A.avg ? "avg" : A.median ? "median" : null;
  const queries = [];
  const mkTable = (extra) => ({ kind: "table", file: info.file, table: info.id, ...(filter.length ? { filter } : {}), ...extra });

  const unexplained = (extraUsed = new Set()) => {
    let n = 0;
    for (const t of A.content) {
      if (used.has(t.i) || extraUsed.has(t.i) || GENERIC.has(t.raw) || GENERIC.has(t.c)) continue;
      if (info.nameTerms.some((x) => termSim(x, t.c) >= 0.7)) continue;
      if (info.columns.some((c) => c.terms.some((x) => termSim(x, t.c) >= 0.7))) continue;
      if (idxNameHit(idx, t)) continue;
      n++;
    }
    return n;
  };

  if (A.distinct && A.howMany && dim) {
    queries.push({ q: mkTable({ agg: [{ fn: "count_distinct", col: dim.col.name }] }), kind: "distinct", conf: 0.95 });
  } else if (ranking && dim) {
    const N = A.topN ?? 1;
    const unique = dim.col.distinctCount !== undefined && dim.col.distinctCount >= info.rows - info.totalRows.size;
    if (measure && !intentCount) {
      const fn = agg ?? "sum";
      if (unique && !dim.gran) queries.push({ q: mkTable({ sort: { by: measure.name.includes(":") ? measure.name : measure.name, desc: dir }, limit: N }), kind: "rank-rows", conf: 1 });
      else queries.push({ q: mkTable({ group_by: [dimName], agg: [{ fn, col: measure.name }], sort: { by: `${fn}(${measure.name})`, desc: dir }, limit: N }), kind: "rank-group", conf: 1 });
    } else {
      queries.push({ q: mkTable({ group_by: [dimName], agg: [{ fn: "count" }], sort: { by: "count", desc: dir }, limit: N }), kind: "rank-count", conf: 0.9 });
    }
  } else if (ranking && !dim && measure && !intentCount) {
    // "which supplier takes the longest": the table's own rows, ordered by the measure
    queries.push({ q: mkTable({ sort: { by: measure.name, desc: dir }, limit: A.topN ?? 1 }), kind: "rank-rows", conf: 0.85 });
  } else if (dim && dim.via === "by") {
    if (measure && !(intentCount && !A.sum)) {
      const fn = agg ?? "sum";
      queries.push({ q: mkTable({ group_by: [dimName], agg: [{ fn, col: measure.name }], ...(dim.gran ? {} : { sort: { by: `${fn}(${measure.name})`, desc: true } }), limit: 20 }), kind: "group", conf: 1 });
    } else queries.push({ q: mkTable({ group_by: [dimName], agg: [{ fn: "count" }], ...(dim.gran ? {} : { sort: { by: "count", desc: true } }), limit: 20 }), kind: "group-count", conf: 0.9 });
  } else if (A.share && !measure) {
    // "what share of sales comes from X": a table that already has a share column
    const sc = info.columns.find((c) => /share|percent|pct|%/i.test(c.name) && c.type === "percent");
    if (sc && filter.length) queries.push({ q: mkTable({}), kind: "share-rows", conf: 0.9 });
  } else if (A.share && measure && filter.length) {
    const sc = info.columns.find((c) => c.type === "percent" && /share|pct|percent/i.test(c.name));
    if (sc) queries.push({ q: mkTable({}), kind: "share-rows", conf: 0.9 });
  }
  if (!queries.length) {
    if (intentCount && (!measure || filter.some((f) => f.col === measure.name))) {
      queries.push({ q: mkTable({ agg: [{ fn: "count" }] }), kind: "count", conf: filter.length ? 1 : 0.5 });
    } else if (intentCount && measure && !A.sum && !filter.some((f) => f.col === measure.name)) {
      queries.push({ q: mkTable({ agg: [{ fn: "sum", col: measure.name }] }), kind: "count-units", conf: 0.9 });
    } else if (measure) {
      let fn = agg;
      let conf = 1;
      if (!fn) {
        if ((A.max || A.min) && (A.single || !A.which)) fn = A.min && !A.max ? "min" : "max";
        else { fn = "sum"; conf = A.sum || A.moneyWord || A.howMany ? 1 : 0.8; }
      }
      queries.push({ q: mkTable({ agg: [{ fn, col: measure.name }] }), kind: "scalar", conf });
      if (!A.avg && !A.median && !(A.max || A.min) && fn === "sum" && info.columns.length && !A.sum) {
        // alternative reading: the average
      }
    } else if (filter.length && (A.whatIs || A.which)) {
      queries.push({ q: mkTable({ limit: 10 }), kind: "rows", conf: 0.5 });
    }
  }

  // scores
  const nameCov = Math.max(
    info.nameTerms.length ? coverage(info.nameTerms, A.all.map((t) => t.c)) : 0,
    coverage(idx.name ? tokenize(idx.name.replace(/\.[a-z]+$/i, "")).filter((w) => !STOP.has(w)).map(canon) : [], A.all.map((t) => t.c)) * 0.5,
  );
  const out = [];
  for (const { q, kind, conf } of queries) {
    const need = kind === "count" || kind === "rank-count" || kind === "group-count" || kind === "share-rows" || kind === "rows";
    let s = 0.12;
    if (!need) s += 0.36 * measureScore;
    else s += 0.2;
    s += Math.min(0.24, 0.08 * filter.length);
    s += 0.16 * Math.min(1, nameCov) - (info.hidden ? 0.06 : 0);
    s += 0.1 * conf;
    if (dim) s += 0.06;
    if (dimWords.length && !dim && !need) s -= 0.2;
    if (ranking && dim) s += 0.04;
    const un = unexplained();
    s -= Math.min(0.25, 0.06 * un);
    if (!filter.length && !need && !dim && !monthSel && info.rows < 3) s -= 0.1;
    if (measureAlt && !need) s -= 0.05;
    if (A.share && kind === "share-rows") s += 0.2;
    if (A.share && kind === "scalar") s -= 0.2;
    if (info.rows >= 50) s += (kind === "scalar" || kind === "rank-rows") && A.single ? 0.07 : 0.03;
    // total rows only: a scalar sum on a single-row-key table with no filters is still plausible
    out.push({
      query: q, score: r2(clamp01(s)), kind, tableId: info.id,
      why: `${q.agg ? q.agg.map((a) => (a.col ? `${a.fn}(${a.col})` : a.fn)).join(",") : q.sort ? `rows sorted by ${q.sort.by}` : "rows"} on ${info.id}${q.filter ? " where " + q.filter.map((f) => `${f.col} ${f.op} ${Array.isArray(f.value) ? f.value.join("..") : f.value}`).join(" and ") : ""}${q.group_by ? " by " + q.group_by.join(",") : ""} [${why.join("; ")}]`,
      info: { measureScore, ambiguousMeasure: !!measureAlt, unexplained: un, filters: filter.length, nameCov },
    });
    if (measureAlt && !need) {
      const alt = JSON.parse(JSON.stringify(q));
      const swap = (x) => (x === measure.name ? measureAlt.name : x);
      if (alt.agg) alt.agg.forEach((a) => { if (a.col) a.col = swap(a.col); });
      if (alt.sort) alt.sort.by = alt.sort.by.replace(measure.name, measureAlt.name);
      out.push({ query: alt, score: r2(clamp01(s - 0.12)), kind, tableId: info.id, why: `alternative measure ${measureAlt.name}`, info: { alt: true } });
    }
  }
  return out;
}

function idxNameHit(idx, t) {
  return idx.names.some((n) => n.terms.some((x) => termSim(x, t.c) >= 0.7));
}

// ---------------------------------------------------------------- label / cell candidates

function sheetMention(A, idx, sheet) {
  const st = tokenize(sheet).filter((w) => !STOP.has(w)).map(canon);
  return st.length > 0 && st.every((t) => A.all.some((x) => termSim(x.c, t) >= 0.99));
}

function labelCandidates(A, idx, mode) {
  const out = [];
  const qterms = A.allX.map((t) => t.c);
  const contentTerms = A.contentX.map((t) => t.c);
  const cands = [];
  for (const l of idx.labels) cands.push({ terms: l.terms, label: l.label, ref: l.ref, sheet: l.sheet, formula: l.formula, name: null, keyed: l.keyed });
  for (const n of idx.names) {
    if (!n.single) continue;
    if (idx.labels.some((l) => l.ref === n.ref)) continue; // the label already covers this cell
    cands.push({ terms: n.terms, label: n.name, ref: n.ref, sheet: n.ref.split("!")[0], formula: n.cell?.f ?? null, name: n.name, penalty: 0.1 });
  }
  for (const c of cands) {
    if (!c.terms.length) continue;
    let cov = coverage(c.terms, qterms);
    if (cov < (mode === "explain" ? 0.34 : 0.5)) continue;
    // how much of the question this label accounts for
    const hit = contentTerms.filter((t) => bestSim(t, c.terms) >= 0.7).length;
    const qcov = contentTerms.length ? hit / contentTerms.length : 0;
    // terms of the label found in the question, weighting distinctive ones (not "total")
    let s = 0.1 + 0.4 * cov + 0.35 * qcov;
    if (sheetMention(A, idx, c.sheet)) s += 0.08;
    if (c.keyed) s -= 0.2;
    const labelAgg = c.terms.filter((t) => AGG_TERMS.has(t));
    const qHasAgg = A.avg || A.median || A.max || A.min;
    if (labelAgg.some((t) => !qterms.includes(t))) s -= qHasAgg ? 0.35 : 0.1;
    else if (qHasAgg && !labelAgg.length) s -= 0.1; // a stored figure rarely answers "average/max/min of ..."
    if (mode === "cell" && (A.topN || (A.which && (A.max || A.min)))) s -= 0.12;
    if (c.penalty) s -= c.penalty;
    if (A.whatIs && !A.sum && !A.avg && !A.which) s += 0.04;
    if (c.terms.length >= 3 && cov >= 0.99) s += 0.04;
    out.push({
      query: { kind: mode === "explain" ? "explain" : "cell", file: idx.id, ref: c.ref },
      score: r2(clamp01(s)), kind: mode, labelCov: cov, qcov,
      why: `${mode === "explain" ? "how " : ""}${c.label} (${c.ref}); label covers ${Math.round(cov * 100)}% of its words, explains ${Math.round(qcov * 100)}% of the question`,
    });
  }
  out.sort((a, b) => b.score - a.score);
  return out.slice(0, 3);
}

/** "how is <column> calculated": a column of formulas in a table. */
function columnExplainCandidates(A, idx) {
  const out = [];
  const qterms = A.all.map((t) => t.c);
  for (const info of idx.tables) {
    if (info.labelTable) continue;
    for (const col of info.columns) {
      if (!col.terms.length) continue;
      const cov = coverage(col.terms, qterms);
      if (cov < 0.99) continue;
      // first formula cell in the column
      let ref = null;
      for (let r = info.dataStart; r <= info.dataEnd && !ref; r++) {
        if (info.totalRows.has(r)) continue;
        const c = cellAt(idx, info.sheet, r, col.idx);
        if (c?.f) ref = `${info.sheet}!${c.a}`;
      }
      if (!ref) continue;
      const hit = A.content.filter((t) => bestSim(t.c, col.terms) >= 0.7).length;
      let s = 0.1 + 0.3 + 0.4 * (hit / Math.max(1, A.content.length)) - (/\bcolumn\b/.test(A.low) ? 0 : 0.05);
      if (sheetMention(A, idx, info.sheet) || info.nameTerms.some((x) => qterms.includes(x))) s += 0.08;
      out.push({ query: { kind: "explain", file: idx.id, ref }, score: r2(clamp01(s)), kind: "explain", why: `column ${col.name} on ${info.id}, first formula ${ref}`, labelCov: cov, qcov: 1 });
    }
  }
  return out;
}

// ---------------------------------------------------------------- resolve

/** Every word that appears in a workbook (cell text, sheet, table and column names, defined names), stemmed. Built once per index. */
function vocabOf(idx) {
  if (idx._vocab) return idx._vocab;
  const v = new Set();
  const add = (text) => { for (const t of tokenize(String(text))) v.add(stem(t)); };
  for (const s of idx.file.workbook?.sheets ?? []) {
    add(s.name);
    for (const c of s.cells) if (c.t === "string" && c.v) add(c.v);
  }
  for (const n of idx.names) add(n.name);
  return (idx._vocab = v);
}

/** Proper nouns in the question that no workbook mentions anywhere ("the Paris region" when there is no Paris). */
function unknownEntities(A, idxs) {
  return A.proper.filter((w) => {
    const t = stem(tokenize(w)[0] ?? "");
    return t && !idxs.some((idx) => vocabOf(idx).has(t));
  });
}

const escRe = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Files whose name (with extension) or stem (4+ letters; "_" and "-" read as spaces) the question mentions, and the question without those mentions. */
export function mentionedFiles(files, q) {
  let question = String(q ?? "");
  const hit = [];
  for (const f of files) {
    const name = String(f.name ?? "");
    const stem = name.replace(/\.[^.]+$/, "");
    if (stem.length < 4) continue;
    const parts = stem.split(/[\s_\-.]+/).filter(Boolean);
    const words = parts.map(escRe).join("[\\s_\\-.]+");
    const ext = escRe(name.slice(stem.length + 1));
    // "stock.csv" or "sales ledger" name a file; a lone word such as "stock" only does next to a word like file, sheet or workbook
    const kind = "(?:file|workbook|spreadsheet|sheet|document|doc|report|csv|xlsx|pdf|docx)";
    const bare = parts.length > 1 ? words : `(?:${kind}\\s+${words}|${words}\\s+${kind})`;
    const re = new RegExp(`(?<![\\w])(?:${words}\\.${ext}|${bare})(?![\\w])`, "i");
    if (re.test(question)) { hit.push(f); question = question.replace(re, " "); }
  }
  return { files: hit, question: question.replace(/\s+/g, " ").trim() };
}

/** Stemmed words of each text block of a document, with its nearest heading, built once per file. */
function blockVocab(file) {
  if (file._blockVocab) return file._blockVocab;
  const out = [];
  let heading = "";
  for (const b of file.doc?.blocks ?? []) {
    if (b.kind === "heading") heading = b.text;
    const set = new Set();
    for (const t of tokenize(`${heading} ${b.text ?? ""}`)) set.add(stem(t));
    out.push(set);
  }
  Object.defineProperty(file, "_blockVocab", { value: out, enumerable: false, configurable: true });
  return out;
}

/** Best share of the question's content words that one passage (block plus its heading) contains. */
function docCoverage(A, docs) {
  const terms = A.content.filter((t) => !GENERIC.has(t.raw) && !GENERIC.has(t.c)).map((t) => stem(t.raw));
  if (terms.length < 2) return 0;
  let best = 0;
  for (const f of docs) for (const set of blockVocab(f)) best = Math.max(best, terms.filter((t) => set.has(t)).length / terms.length);
  return best;
}

/** How much of the question a spreadsheet candidate accounts for (0..1). */
function candidateCoverage(c, A) {
  if (c.qcov != null) return c.qcov;
  if (c.info?.unexplained != null && A.content.length) return Math.max(0, 1 - c.info.unexplained / A.content.length);
  return 1;
}

function schemaHint(idxs) {
  const parts = [];
  for (const idx of idxs) for (const t of idx.tables.slice(0, 6)) parts.push(`${idx.name} / ${t.id} (${t.columns.slice(0, 5).map((c) => c.name).join(", ")})`);
  return parts.slice(0, 8).join("; ");
}

/**
 * @param {import("../model/types.js").ParsedFile[]} files enabled files only
 * @param {string} q the user's question
 * @returns {import("../api.js").Resolution}
 */
export function resolve(files, q) {
  // a file named in the question narrows everything to that file ("total units for North in stock.csv")
  const named = mentionedFiles(files, q);
  if (named.files.length && named.files.length < files.length) {
    const r = resolve(named.files, named.question);
    for (const c of r.candidates) if (c.query.kind === "search") c.query = { kind: "search", q: String(q) };
    return r;
  }
  const A = analyze(q);
  const wbs = files.filter((f) => f.workbook);
  const hasDocs = files.some((f) => !f.workbook);
  const searchCand = (score, why) => ({ query: { kind: "search", q: String(q) }, score, why });
  if (!wbs.length) {
    return { route: "doc", candidates: [searchCand(0.9, "no spreadsheets are enabled; search the documents")], decided: true };
  }
  const idxs = wbs.map((f) => getIndex(f));
  const cands = [];

  // what-if first: it needs a change phrase and a number or relative word
  let wi = [];
  if (A.whatIfMarker && (A.nums.length || A.relative) && !A.explain) {
    for (const idx of idxs) wi.push(...whatIfCandidates(A, idx));
    wi.sort((a, b) => b.score - a.score);
  }
  const wiStrong = wi.length && wi[0].score >= 0.5 && (/\b(what if|suppose|supposing|assuming|assume|let'?s say|say|if|instead)\b|\bwith an?\b|\bwith the\b/.test(A.low) || AT_NUMBER.test(A.low));

  let explainC = [], cellC = [], tableC = [];
  if (!wiStrong) {
    for (const idx of idxs) {
      if (A.explain) { explainC.push(...labelCandidates(A, idx, "explain"), ...columnExplainCandidates(A, idx)); }
      cellC.push(...labelCandidates(A, idx, "cell"));
      for (const info of idx.tables) if (!info.labelTable) tableC.push(...tableCandidates(A, idx, info));
    }
  }

  let route;
  let list;
  if (wiStrong) { route = "whatif"; list = wi; }
  else if (A.explain && explainC.length) { route = "cell"; list = explainC.sort((a, b) => b.score - a.score); }
  else {
    // data vs cell: the best-scoring candidate decides; structure words nudge it
    const structural = !!(A.topN || A.which || /\b(by|per|each|every|top|how many|average|avg|total|sum)\b/.test(A.low));
    for (const c of cellC) if (structural && c.kind === "cell" && !/\btotal\b/.test(c.why)) c.score = r2(c.score - 0.05);
    list = [...tableC, ...cellC].sort((a, b) => b.score - a.score);
    route = list[0]?.query.kind === "table" ? "data" : "cell";
  }

  // a name the question relies on that no spreadsheet contains: say so instead of answering about something else
  const unknown = wiStrong ? [] : unknownEntities(A, idxs);
  if (unknown.length) {
    if (hasDocs) return { route: "doc", candidates: [searchCand(0.7, `"${unknown[0]}" is not in the spreadsheets; search the documents`)], decided: true };
    return {
      route: A.explain ? "cell" : "data",
      candidates: [],
      decided: false,
      ask: `I couldn't find "${unknown[0]}" in your spreadsheets, so I can't answer that. Which sheet, column or label do you mean? Available: ${schemaHint(idxs)}`,
    };
  }

  // documents: a doc-style question that no table or label explains well goes to search
  const best = list[0]?.score ?? 0;
  if (hasDocs && (A.doc || best < 0.45) && !wiStrong && best < (A.doc ? 0.7 : 0.45)) {
    return { route: "doc", candidates: [searchCand(0.7, "question reads like a document question"), ...list.slice(0, 2).map((c) => strip(c))].slice(0, MAX_CANDIDATES), decided: !list.length || best < 0.35 };
  }
  // mixed corpus: a cell or table that explains only part of the question must not win over a passage that matches
  // at least as much of it. A clear gap decides for the document; a tie puts the search first but leaves the choice open.
  if (hasDocs && !wiStrong && list.length && !A.explain) {
    const dc = docCoverage(A, files.filter((f) => !f.workbook));
    const cc = candidateCoverage(list[0], A);
    if (dc >= 0.5 && cc < 0.6 && dc >= cc && best < 0.55) {
      const clear = dc >= 0.6 && dc - cc >= 0.2;
      return { route: "doc", candidates: [searchCand(0.7, "a document passage matches the question at least as well as any table or cell"), ...list.slice(0, 2).map((c) => strip(c))].slice(0, MAX_CANDIDATES), decided: clear };
    }
  }
  if (!list.length || best < 0.3) {
    const hint = schemaHint(idxs);
    return {
      route: A.explain ? "cell" : "data",
      candidates: list.slice(0, MAX_CANDIDATES).map(strip),
      decided: false,
      ask: `I could not match that to a table or cell. Which sheet, column or label do you mean? Available: ${hint}`,
    };
  }

  // dedupe by query text
  const seen = new Set(), uniq = [];
  for (const c of list) {
    const k = JSON.stringify(c.query);
    if (seen.has(k)) continue;
    seen.add(k);
    uniq.push(c);
  }
  const refined = refine(files, uniq.slice(0, 6), route);
  const top = refined.slice(0, MAX_CANDIDATES);
  const decided = isDecided(route, top, A);
  return { route, candidates: top.map(strip), decided };
}

// ---- check candidates by running them: empty results lose, agreeing results confirm each other

function atoms(res) {
  let row = res.rows?.[0];
  if (!row) return null;
  if (res.kind === "whatif") row = row.slice(2); // before/after, not the cell names
  const s = new Set();
  for (const v of row) {
    if (typeof v === "number") s.add("n" + Number(v.toPrecision(6)));
    else if (typeof v === "string" && v.trim()) s.add("s" + v.trim().toLowerCase());
  }
  return s.size ? s : null;
}
const subset = (a, b) => { for (const x of a) if (!b.has(x)) return false; return true; };

function refine(files, list, route) {
  const rows = list.map((c) => {
    if (c.query.kind === "search") return { c, a: null, res: null };
    const res = run(files, c.query);
    const bad = !!res.error || !res.rows.length || res.rows[0].every((v) => v === null || v === "") ||
      (res.rows.length === 1 && res.rows[0].length === 1 && (res.rows[0][0] === null || res.rows[0][0] === ""));
    if (bad) c.score = r2(Math.max(0, c.score - 0.35));
    return { c, a: bad ? null : atoms(res), res };
  });
  // agreement between different candidates
  for (const x of rows) {
    if (!x.a || x.c.score < 0.4) continue;
    x.c.agree = rows.filter((y) => y !== x && y.a && y.c.score >= 0.4 && y.c.query.kind !== x.c.query.kind && (subset(x.a, y.a) || subset(y.a, x.a))).length;
  }
  for (const x of rows) if (x.c.agree) x.c.score = r2(clamp01(x.c.score + 0.1));
  rows.sort((p, q) => q.c.score - p.c.score);
  // candidates that agree with the leader are the same answer, not rivals
  const lead = rows[0];
  for (const x of rows) x.c.sameAsLead = x === lead || (x.a && lead?.a && (subset(x.a, lead.a) || subset(lead.a, x.a)));
  return rows.map((x) => x.c);
}

function strip(c) {
  return { query: c.query, score: c.score, why: c.why };
}

function isDecided(route, list, A) {
  const [a] = list;
  if (!a) return false;
  const rival = list.find((c) => c !== a && !c.sameAsLead);
  const gap = a.score - (rival?.score ?? 0);
  if (route === "whatif") return a.score >= 0.62 && gap >= 0.1 && !a.info?.ambiguous;
  if (a.query.kind === "table") {
    if (a.info?.ambiguousMeasure && !a.agree) return false;
    if (a.info?.unexplained > 1) return false;
    return a.score >= 0.62 && gap >= 0.1;
  }
  return a.score >= (a.agree ? 0.6 : 0.7) && gap >= 0.1;
}
