// Compact, prompt-ready schema cards (at most ~600 characters each).
import { getIndex, cellAt } from "./indexer.js";
import { serialToISO } from "./dates.js";
import { fmtNum } from "./format.js";

export const CARD_MAX = 600;
const cut = (s, n) => (s.length > n ? s.slice(0, Math.max(1, n - 1)) + "…" : s);

function sampleVal(cell, col) {
  if (!cell || cell.t === "empty") return "";
  if (cell.t === "error") return "";
  if (col?.type === "date" && typeof cell.v === "number") return serialToISO(cell.v);
  if (typeof cell.v === "number") return col?.type === "percent" ? fmtNum(cell.v * 100) + "%" : fmtNum(cell.v);
  return cut(String(cell.v), 18);
}

function tableCard(idx, t, o) {
  const cols = t.columns.map((c) => {
    let s = `${c.name} (${c.type}${c.unit && c.type !== "percent" ? " " + c.unit : ""}`;
    if (c.distinct && c.distinctCount <= o.maxDistinct && c.distinctCount < Math.max(t.rows, 2)) {
      const shown = c.distinct.slice(0, o.maxDistinct).map((v) => cut(v, 16));
      s += `: ${shown.join("/")}${c.distinct.length > o.maxDistinct ? "/…" : ""}`;
    }
    return s + ")";
  });
  const samples = [];
  for (let i = 0; i < o.samples; i++) {
    const r = t.dataStart + i;
    if (r > t.dataEnd) break;
    samples.push(t.columns.map((c) => sampleVal(cellAt(idx, t.sheet, r, c.idx), c)).join("|"));
  }
  const head = `${t.id}, ${t.rows} rows. Columns: `;
  return head + cols.join("; ") + (samples.length ? `. Sample: ${samples.join(" ; ")}` : "") + ".";
}

function fit(build) {
  // shrink distinct lists and samples until the card fits
  for (const o of [{ maxDistinct: 6, samples: 3 }, { maxDistinct: 4, samples: 3 }, { maxDistinct: 3, samples: 2 }, { maxDistinct: 2, samples: 1 }, { maxDistinct: 0, samples: 1 }, { maxDistinct: 0, samples: 0 }]) {
    const s = build(o);
    if (s.length <= CARD_MAX) return s;
  }
  return cut(build({ maxDistinct: 0, samples: 0 }), CARD_MAX);
}

function labelCard(idx, labels, title) {
  const parts = labels.map((l) => {
    const v = l.cell;
    const val = v.t === "date" ? serialToISO(v.v) : typeof v.v === "number" ? (/%/.test(String(v.z ?? "")) ? fmtNum(v.v * 100) + "%" : fmtNum(v.v)) : String(v.v);
    return `${cut(l.label, 28)} = ${cut(val, 16)}${l.formula ? " (formula)" : ""}`;
  });
  let s = `${title}: `;
  let n = 0;
  for (const p of parts) {
    if (s.length + p.length + 4 > CARD_MAX - 20) break;
    s += (n ? "; " : "") + p;
    n++;
  }
  if (n < parts.length) s += `; …${parts.length - n} more`;
  return s + ".";
}

function docCard(parsed) {
  const blocks = parsed.doc?.blocks ?? [];
  const heads = blocks.filter((b) => b.kind === "heading");
  const pages = parsed.doc?.pages;
  let s = `${parsed.name}: ${parsed.kind.toUpperCase()}${pages ? `, ${pages} pages` : ""}, ${blocks.length} blocks. `;
  if (heads.length) {
    s += "Headings: ";
    let n = 0;
    for (const h of heads) {
      const t = `${h.level > 1 ? "· ".repeat(Math.min(h.level - 1, 2)) : ""}${cut(h.text.trim(), 40)}`;
      if (s.length + t.length + 3 > CARD_MAX - 12) break;
      s += (n ? "; " : "") + t;
      n++;
    }
    if (n < heads.length) s += `; …${heads.length - n} more`;
  } else {
    const first = blocks.find((b) => b.text && b.text.trim());
    if (first) s += `Starts: ${cut(first.text.replace(/\s+/g, " ").trim(), 200)}`;
  }
  return cut(s, CARD_MAX);
}

/**
 * Schema cards for one parsed file: one per table, one per label/value list, one for defined names; documents get an outline card.
 * @param {import("../model/types.js").ParsedFile} parsed
 * @returns {import("../api.js").Card[]}
 */
export function cardsFor(parsed) {
  if (!parsed.workbook) return [{ file: parsed.id, name: parsed.name, text: docCard(parsed) }];
  const idx = getIndex(parsed);
  const cards = [];
  for (const t of idx.tables) {
    if (t.labelTable) {
      const labs = idx.labels.filter((l) => l.table === t.id || (l.sheet === t.sheet && l.table === null && l.row >= t.dataStart - 1 && l.row <= t.dataEnd && l.ref.startsWith(t.sheet)));
      const own = idx.labels.filter((l) => l.table === t.id);
      const use = own.length ? own : labs;
      cards.push({ file: parsed.id, name: parsed.name, table: t.id, text: cut(labelCard(idx, use, `${t.id} label/value list (${t.rows} rows)`), CARD_MAX) });
      continue;
    }
    cards.push({ file: parsed.id, name: parsed.name, table: t.id, text: fit((o) => `${parsed.name} / ${tableCard(idx, t, o)}`) });
  }
  // labelled cells outside tables (a sheet of "label  value" rows the detector did not take as a table)
  const loose = idx.labels.filter((l) => l.table === null && !idx.tables.some((t) => t.labelTable && t.sheet === l.sheet && l.row >= t.dataStart && l.row <= t.dataEnd));
  const bySheet = new Map();
  for (const l of loose) (bySheet.get(l.sheet) ?? bySheet.set(l.sheet, []).get(l.sheet)).push(l);
  for (const [sheet, ls] of bySheet) cards.push({ file: parsed.id, name: parsed.name, text: cut(labelCard(idx, ls, `${parsed.name} / ${sheet} labelled cells`), CARD_MAX) });
  if (idx.names.length) {
    let s = `${parsed.name} / defined names: `;
    let n = 0;
    for (const nm of idx.names) {
      const t = `${nm.name}=${nm.ref}`;
      if (s.length + t.length + 3 > CARD_MAX - 12) break;
      s += (n ? "; " : "") + t;
      n++;
    }
    if (n < idx.names.length) s += `; …${idx.names.length - n} more`;
    cards.push({ file: parsed.id, name: parsed.name, text: s + "." });
  }
  return cards;
}
