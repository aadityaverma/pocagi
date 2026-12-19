// Chunking with provenance (lane H). Turns a ParsedFile into search units:
//   - documents: heading-aware chunks of about CHUNK_CHARS characters; a table is its own unit(s) and a row
//     is never split across units; a chunk never crosses a page boundary or a heading.
//   - workbooks: one unit per table "schema card" (the card text is what gets searched and shown).
//
// Unit = {key, file, name, kind: "chunk"|"card", block, blocks, text, search, prov}
//   key     stable within the file ("c<n>" / "t:<table id>"); vectors are matched to units by key
//   text    what is shown and cited
//   search  what is indexed: the heading path plus the text
//   block   first Block.id (or the Table.id of a card); blocks lists every Block.id in the unit
import { MODEL_VERSION } from "../model/types.js";

export const CHUNK_CHARS = 800;

const SENTENCE = /(?<=[.!?])\s+(?=[A-Z0-9"(])/;

/** Split text that is longer than `max` at sentence ends, then at spaces, then hard. */
export function splitLong(text, max = CHUNK_CHARS) {
  if (text.length <= max) return [text];
  const out = [];
  let cur = "";
  const push = (s) => { if (s) out.push(s); };
  for (const sent of text.split(SENTENCE)) {
    if ((cur ? cur.length + 1 : 0) + sent.length <= max) { cur = cur ? cur + " " + sent : sent; continue; }
    push(cur);
    cur = "";
    if (sent.length <= max) { cur = sent; continue; }
    let rest = sent;
    while (rest.length > max) {
      let cut = rest.lastIndexOf(" ", max);
      if (cut < max * 0.5) cut = max;
      push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    cur = rest;
  }
  push(cur);
  return out;
}

/** A table block becomes one unit, or several if it is big; each part repeats the header row. */
function tableParts(block, max) {
  const rows = (block.rows && block.rows.length ? block.rows : block.text.split("\n").map((r) => r.split(" | ")));
  const line = (r) => r.join(" | ");
  const whole = rows.map(line).join("\n");
  if (whole.length <= max || rows.length < 2) return [whole];
  const header = line(rows[0]);
  const parts = [];
  let cur = [];
  let len = header.length;
  for (const r of rows.slice(1)) {
    const l = line(r);
    // A single row longer than max still stays whole: rows are never split.
    if (cur.length && len + l.length + 1 > max) { parts.push(header + "\n" + cur.join("\n")); cur = []; len = header.length; }
    cur.push(l);
    len += l.length + 1;
  }
  if (cur.length) parts.push(header + "\n" + cur.join("\n"));
  return parts;
}

function mergeProv(blocks, headings) {
  const prov = {};
  const first = blocks[0].prov || {};
  if (first.page != null) prov.page = first.page;
  if (headings.length) prov.headings = headings.slice();
  const sources = new Set(blocks.map((b) => (b.prov || {}).source).filter(Boolean));
  if (sources.size === 1) prov.source = [...sources][0];
  else if (sources.has("ocr")) prov.source = "ocr";
  const conf = blocks.map((b) => (b.prov || {}).confidence).filter((c) => typeof c === "number");
  if (conf.length) prov.confidence = Math.min(...conf);
  if (first.table) prov.table = first.table;
  return prov;
}

/** Document blocks -> units. */
export function chunkDocument(parsed, { max = CHUNK_CHARS } = {}) {
  const blocks = (parsed.doc && parsed.doc.blocks) || [];
  const units = [];
  let n = 0;
  let path = []; // heading path while walking
  let cur = null; // {blocks, texts, len, page, headings}

  const emit = (blks, text, headings, extra = {}) => {
    const search = headings.length ? headings.join(" > ") + "\n" + text : text;
    units.push({
      key: `c${++n}`,
      file: parsed.id,
      name: parsed.name,
      kind: "chunk",
      block: blks[0].id,
      blocks: blks.map((b) => b.id),
      text,
      search,
      prov: { ...mergeProv(blks, headings), ...extra },
    });
  };
  const flush = () => {
    if (cur && cur.texts.length) emit(cur.blocks, cur.texts.join("\n"), cur.headings);
    cur = null;
  };

  for (const b of blocks) {
    if (!b || !b.text || !b.text.trim()) continue;
    const page = (b.prov || {}).page;
    if (b.kind === "heading") {
      flush();
      const lvl = b.level || 1;
      const base = (b.prov && b.prov.headings) || null;
      // Parsers that record a heading path per block win; otherwise keep our own stack.
      if (base) path = [...base];
      else { path = path.slice(0, Math.max(0, lvl - 1)); path[lvl - 1] = b.text.trim(); path = path.filter((x) => x != null); }
      cur = { blocks: [b], texts: [b.text.trim()], len: b.text.length, page, headings: path.slice() };
      continue;
    }
    const headings = (b.prov && b.prov.headings) || path;
    if (b.kind === "table") {
      flush();
      const parts = tableParts(b, max);
      parts.forEach((t) => emit([b], t, headings, { table: b.id }));
      continue;
    }
    const pieces = splitLong(b.text.trim(), max);
    for (const piece of pieces) {
      if (cur && (cur.page !== page || cur.len + piece.length + 1 > max)) {
        // keep a heading together with the text that follows it: a lone heading chunk is merged into the next one
        const loneHeading = cur.blocks.length === 1 && cur.blocks[0].kind === "heading";
        if (!(loneHeading && cur.page === page && cur.len + piece.length + 1 <= max * 1.5)) flush();
      }
      if (!cur) cur = { blocks: [], texts: [], len: 0, page, headings: headings.slice ? headings.slice() : [] };
      if (!cur.blocks.includes(b)) cur.blocks.push(b);
      cur.texts.push(piece);
      cur.len += piece.length + 1;
    }
  }
  flush();
  return units;
}

/** Fallback card text when the query engine's cardsFor is unavailable. */
export function basicCards(parsed) {
  const out = [];
  for (const sh of (parsed.workbook && parsed.workbook.sheets) || []) {
    for (const t of sh.tables || []) {
      const cols = t.columns.map((c) => `${c.name} (${c.type}${c.unit ? ", " + c.unit : ""})`).join("; ");
      out.push({ file: parsed.id, name: parsed.name, table: t.id, text: `Table ${t.id} in ${parsed.name}, sheet ${sh.name}: ${t.rows} rows. Columns: ${cols}` });
    }
  }
  return out;
}

/** Workbook cards -> units. `cards` are Card[] from the query engine (or basicCards). */
export function cardUnits(parsed, cards) {
  return cards.map((c, i) => {
    const sheet = c.table ? String(c.table).split("!")[0] : null;
    return {
      key: `t:${c.table || i}`,
      file: parsed.id,
      name: parsed.name,
      kind: "card",
      block: c.table || `card${i}`,
      blocks: [c.table || `card${i}`],
      text: c.text,
      search: c.text,
      prov: { ...(c.table ? { table: c.table } : {}), ...(sheet ? { headings: [sheet] } : {}) },
    };
  });
}

/** All search units of a file. `cards` only matters for workbooks. */
export function unitsFor(parsed, cards = []) {
  if (parsed.workbook) return cardUnits(parsed, cards.length ? cards : basicCards(parsed));
  return chunkDocument(parsed);
}

/** Cheap signature of a unit list: vectors are reused only when it still matches. */
export function unitsSignature(units) {
  let h = 2166136261 >>> 0;
  const s = `${MODEL_VERSION}|` + units.map((u) => u.key + "\u0001" + u.search).join("\u0002");
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return `${units.length}:${h.toString(16)}`;
}
