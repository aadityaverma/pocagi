// What-if candidates: split "…if X were N, what is Y" into the changed input and the output to watch.
import { cellAt } from "./indexer.js";
import { tokenize, canon, STOP, CONTROL, coverage, bestSim, numbersIn, termSim, stem } from "./text.js";
import { monthNumber } from "./dates.js";
import { parseA1, colLetters } from "../model/types.js";

const REL = /\b(doubled?|halved?|tripled?|twice|increase[ds]?|decrease[ds]?|raise[ds]?|reduce[ds]?|cut|drops?|dropped|rises?|rose|goes? up|goes? down|lowered?|higher|lower)\b/i;
const FLUFF = new Set(["and", "but", "so", "then", "also", "now"]);
const r2 = (x) => Math.round(x * 100) / 100;

const condTerms = (text) =>
  tokenize(text).filter((w) => !STOP.has(w) && !/^\d+(\.\d+)?$/.test(w) && !FLUFF.has(w)).map(canon);
const outTerms = (text) => condTerms(text).filter((c, i, a) => a.indexOf(c) === i);

/** @returns {{cond:string, out:string}|null} */
export function splitClauses(text) {
  const re = /\b(what if|suppose|supposing|assuming|assume|let'?s say|say|if|with|at)\b/gi;
  for (const m of text.matchAll(re)) {
    const before = text.slice(0, m.index);
    const after = text.slice(m.index + m[0].length);
    // a clause ends at , ; ? ! or a full stop, but not at a decimal point ("9.5%")
    const punct = /[,;?!]|\.(?!\d)/.exec(after);
    // no comma between the change and the question ("if I choose a 10 year tenure what is the EMI"): the question word starts the output
    const qword = /\s(?=(?:what|what's|whats|how|which|when|will|would)\b)/i.exec(after);
    const cut = punct && (!qword || punct.index <= qword.index) ? { index: punct.index, len: 1 } : qword && qword.index > 0 ? { index: qword.index, len: 0 } : null;
    const cond = (cut ? after.slice(0, cut.index) : after).trim();
    const rest = cut ? after.slice(cut.index + cut.len).trim() : "";
    if (!numbersIn(cond).length && !REL.test(cond)) continue;
    const beforeWords = tokenize(before).filter((w) => !STOP.has(w) && !FLUFF.has(w));
    const out = beforeWords.length >= 1 && !/[.?!]\s*$/.test(before.trim()) ? `${before} ${rest}` : rest;
    return { cond, out: out.trim() || before };
  }
  return null;
}

function pickNumber(cond) {
  const nums = numbersIn(cond);
  if (!nums.length) return null;
  const io = /\b(?:instead of|rather than)\b/.exec(cond.toLowerCase());
  if (io) { const before = nums.filter((n) => n.start < io.index); if (before.length) return before[0]; }
  const to = /\bto\b/.exec(cond.toLowerCase());
  if (to) { const after = nums.filter((n) => n.start > to.index); if (after.length) return after[0]; }
  return nums[0];
}

const isPercentCell = (cell) => !!cell && !!cell.z && /%/.test(String(cell.z).replace(/"[^"]*"/g, ""));

function newValue(cond, num, cell, cur) {
  const low = cond.toLowerCase();
  const rel = /\b(doubled?|twice)\b/.test(low) ? 2 : /\bhalved?\b/.test(low) ? 0.5 : /\btripled?\b/.test(low) ? 3 : null;
  if (rel !== null && typeof cur === "number") return { value: cur * rel, how: `${cur} × ${rel}` };
  const by = /\b(increase[ds]?|raise[ds]?|up|higher|grows?|more)\b.*\bby\b|\bby\b.*\b(increase|raise)/.test(low);
  const down = /\b(decrease[ds]?|reduce[ds]?|cut|drops?|dropped|lower(?:ed)?|down|less)\b.*\bby\b/.test(low);
  if (num && (by || down) && typeof cur === "number") {
    if (num.percent) return { value: cur * (1 + (by ? 1 : -1) * num.value / 100), how: `${by ? "+" : "-"}${num.value}%` };
    return { value: cur + (by ? 1 : -1) * num.value, how: `${by ? "+" : "-"}${num.value}` };
  }
  if (!num) return null;
  let v = num.value;
  if (num.percent) {
    const factorWords = /\b(over|above|extra|cushion|buffer|margin|more|plus|on top|markup)\b/.test(low);
    if (!isPercentCell(cell) && typeof cur === "number" && cur >= 1 && factorWords) v = 1 + v / 100;
    else v = v / 100;
  } else if (isPercentCell(cell) && v > 1 && v <= 100) v = v / 100;
  return { value: v, how: "" };
}

/** Constant numeric input cells: labelled, named, or a table body cell addressed by row key and column. */
function inputCandidates(idx, cond, num) {
  const terms = condTerms(cond);
  const pct = !!num?.percent;
  const unit = num?.unit ?? null;
  const out = [];
  const add = (c) => out.push(c);
  const bonus = (label, cell) => {
    let b = 0;
    const lt = label.terms;
    if (unit && lt.some((t) => t === canon(unit))) b += 0.3;
    if (unit === "year" && !lt.includes("year")) b -= 0.1;
    if ((unit === "year" || unit === "month") && lt.includes("tenure")) b += 0.1;
    // "9.5% interest" does not replace an amount in the thousands: a percentage may only stand in for a rate-like cell,
    // unless the phrase is a relative change ("raise the loan amount by 10%")
    if (pct && !isPercentCell(cell) && typeof cell.v === "number" && Math.abs(cell.v) > 100 && !/\b(by|increase[ds]?|decrease[ds]?|raise[ds]?|reduce[ds]?|cut|drops?|dropped|lower(?:ed)?|higher)\b/i.test(cond)) b -= 0.3;
    if (pct && (isPercentCell(cell) || lt.includes("percent") || lt.some((t) => /rate|factor|commission|markup|fee|contingency|buffer/.test(t)))) b += 0.15;
    return b;
  };
  for (const l of idx.labels) {
    if (!l.constant || l.cell.t !== "number" || !l.terms.length) continue;
    const cov = coverage(l.terms, terms);
    if (cov <= 0) continue;
    add({ ref: l.ref, label: l.label, score: cov + bonus(l, l.cell), cell: l.cell, kind: "label", terms: l.terms });
  }
  for (const n of idx.names) {
    if (!n.constant || !n.cell || n.cell.t !== "number") continue;
    const cov = coverage(n.terms, terms);
    if (cov <= 0) continue;
    if (out.some((o) => o.ref === n.ref)) continue; // the label already covers this cell
    add({ ref: n.ref, label: n.name, score: cov + bonus(n, n.cell), cell: n.cell, kind: "name", terms: n.terms });
  }
  // table body cells: "<row key> <column> ..."
  const stems = tokenize(cond).map(stem);
  for (const info of idx.tables) {
    if (info.labelTable || info.columns[0].type !== "text") continue;
    const key = info.columns[0];
    const rowHits = [];
    for (let r = info.dataStart; r <= info.dataEnd; r++) {
      if (info.totalRows.has(r)) continue;
      const kc = cellAt(idx, info.sheet, r, key.idx);
      if (!kc || kc.t !== "string") continue;
      const kt = tokenize(kc.v).map(stem);
      if (kt.length && kt.every((t) => stems.includes(t))) rowHits.push({ r, key: kc.v });
    }
    if (!rowHits.length) continue;
    const moCol = tokenize(cond).map(monthNumber).find(Boolean);
    let col = moCol ? info.monthCols.find((c) => c.month === moCol) : null;
    if (!col) {
      let best = 0;
      for (const c of info.columns.slice(1)) {
        const cov = coverage(c.terms, terms);
        if (cov > best && cov >= 0.99) { best = cov; col = c; }
      }
    }
    if (!col) continue;
    const sheetCov = coverage(tokenize(info.sheet).map(canon), terms);
    for (const h of rowHits) {
      const cell = cellAt(idx, info.sheet, h.r, col.idx);
      if (!cell || cell.f || cell.t !== "number") continue;
      add({ ref: `${info.sheet}!${cell.a}`, label: `${col.name} (${h.key}) on ${info.sheet}`, score: 0.75 + 0.25 * sheetCov, cell, kind: "table", terms: [] });
    }
  }
  return out.sort((a, b) => b.score - a.score);
}

function outputCandidates(idx, out, exclude) {
  const terms = outTerms(out);
  const res = [];
  const consider = (ref, label, lterms, formula) => {
    if (exclude.has(ref) || !lterms.length) return;
    const cov = coverage(lterms, terms);
    if (cov <= 0) return;
    const hit = terms.filter((t) => bestSim(t, lterms) >= 0.7).length / Math.max(1, terms.filter((t) => !CONTROL.has(t)).length || terms.length);
    res.push({ ref, label, score: cov * 0.75 + 0.2 * Math.min(1, hit) + (formula ? 0.1 : -0.1), formula });
  };
  for (const l of idx.labels) if (!l.keyed) consider(l.ref, l.label, l.terms, !!l.formula);
  for (const n of idx.names) if (n.single && !idx.labels.some((l) => l.ref === n.ref)) consider(n.ref, n.name, n.terms, !!n.cell?.f);
  return res.sort((a, b) => b.score - a.score);
}

export function whatIfCandidates(A, idx) {
  const sp = splitClauses(A.text);
  if (!sp) return [];
  const num = pickNumber(sp.cond);
  if (!num && !REL.test(sp.cond)) return [];
  const inputs = inputCandidates(idx, sp.cond, num).filter((i) => i.score >= 0.45);
  if (!inputs.length) return [];
  const out = [];
  const top = inputs.slice(0, 2);
  // "if commission were 8%, what would it be": the question names nothing to watch, so the input alone has to fit
  const pronounOut = outTerms(sp.out).length === 0;
  for (const inp of top) {
    const cur = idx.graph?.vals.get(inp.ref) ?? inp.cell.v;
    const nv = newValue(sp.cond, num, inp.cell, cur);
    if (!nv || !Number.isFinite(nv.value)) continue;
    const outs = outputCandidates(idx, sp.out, new Set([inp.ref])).slice(0, 2);
    const list = outs.length ? outs : [null];
    for (const o of list) {
      const inScore = Math.min(1, inp.score);
      const outScore = o ? Math.min(1, o.score) : 0;
      const s = 0.1 + 0.45 * inScore + 0.4 * outScore + (num || REL.test(sp.cond) ? 0.05 : 0) + (!o && pronounOut ? 0.12 : 0);
      const val1 = (ref) => idx.graph?.vals.get(ref);
      const sameOut = outs[1] && o === outs[0] && val1(outs[1].ref) === val1(outs[0].ref); // an alias of the same number
      const ambiguous = (inputs[1] && inputs[1].score > inputs[0].score - 0.15 && inp === inputs[0]) || (outs[1] && outs[1].score > outs[0].score - 0.1 && o === outs[0] && !sameOut);
      const val = Math.abs(nv.value) < 1e6 ? r2(nv.value * 1e6) / 1e6 : nv.value;
      out.push({
        query: { kind: "whatif", file: idx.id, set: { [inp.ref]: Math.round(nv.value * 1e9) / 1e9 }, watch: o ? [o.ref] : [] },
        score: r2(Math.min(1, s - (inp === inputs[0] ? 0 : 0.08) - (o === list[0] ? 0 : 0.05))), kind: "whatif",
        why: `set ${inp.label} (${inp.ref}) to ${val}${nv.how ? ` (${nv.how})` : ""}; watch ${o ? `${o.label} (${o.ref})` : "nothing found"}`,
        info: { ambiguous: !!ambiguous, input: inp.score, output: outScore },
      });
    }
  }
  return out.sort((a, b) => b.score - a.score);
}
