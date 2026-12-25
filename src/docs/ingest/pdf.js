// PDF -> ParsedFile using pdf.js text extraction plus a layout heuristic:
// lines by y, columns by x-gutter, paragraphs by vertical gaps, headings by font size.
import { LIMITS, MODEL_VERSION, ParseError, contentId } from "../model/types.js";

// pdf.js 6 needs Promise.withResolvers (Node 22+, recent browsers); Node 20 lacks it.
if (typeof Promise.withResolvers !== "function") {
  Promise.withResolvers = function () {
    let resolve, reject;
    const promise = new Promise((a, b) => { resolve = a; reject = b; });
    return { promise, resolve, reject };
  };
}

/**
 * getDocument options that make pdf.js inert on hostile files (CVE-2024-4367 class and friends). They are spread
 * LAST, so nothing a caller passes can turn them off. No cMapUrl, standardFontDataUrl or wasmUrl is set: pdf.js
 * then loads nothing from the network, and fonts it cannot embed fall back to its built-in glyph handling.
 */
export const PDFJS_SAFE_OPTIONS = Object.freeze({
  isEvalSupported: false,
  enableXfa: false,
  disableFontFace: true,
  useSystemFonts: false,
  disableRange: true,
  disableStream: true,
  disableAutoFetch: true,
  maxImageSize: LIMITS.maxImagePixels,
  verbosity: 0,
});

// Always the legacy build, in the browser too, for the library and its worker file alike: the default build needs
// Iterator, Math.sumPrecise, Map.getOrInsert and others that Safari 17 lacks; the legacy one carries polyfills.
let pdfjsPromise;
/** Swap the pdf.js module (e.g. the browser build) before first use. */
export function setPdfjs(lib) { pdfjsPromise = Promise.resolve(lib); }
function loadPdfjs() {
  return (pdfjsPromise ||= import("pdfjs-dist/legacy/build/pdf.mjs"));
}

const median = (a) => {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** Cluster raw items into rows by baseline y. Returns rows top to bottom, items left to right. */
function toRows(items) {
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x0 - b.x0);
  const rows = [];
  for (const it of sorted) {
    const row = rows[rows.length - 1];
    if (row && Math.abs(row.y - it.y) <= Math.min(row.size, it.size) * 0.4) {
      row.items.push(it);
      row.size = Math.max(row.size, it.size);
    } else rows.push({ y: it.y, size: it.size, items: [it] });
  }
  for (const r of rows) r.items.sort((a, b) => a.x0 - b.x0);
  return rows;
}

/** Turn a row's items into a Line {text, x0, x1, y, size}. */
function toLine(items, y) {
  let text = "";
  let prev = null;
  const weight = new Map();
  for (const it of items) {
    if (prev) {
      const gap = it.x0 - prev.x1;
      const needsSpace = gap > Math.min(prev.size, it.size) * 0.15 && !/\s$/.test(text) && !/^\s/.test(it.str);
      if (needsSpace) text += gap > Math.min(prev.size, it.size) * 3 ? "  " : " ";
    }
    text += it.str;
    const k = Math.round(it.size * 10) / 10;
    weight.set(k, (weight.get(k) || 0) + it.str.trim().length);
    prev = it;
  }
  let size = 0, best = -1;
  for (const [k, w] of weight) if (w > best) { best = w; size = k; }
  text = text.replace(/[ \t]+/g, " ").trim();
  return { text, x0: items[0].x0, x1: items[items.length - 1].x1, y, size };
}

/** Find a vertical gutter splitting the page into two text columns, or null. */
function findGutter(rows) {
  const lines = rows.filter((r) => r.items.some((i) => i.str.trim()));
  if (lines.length < 6) return null;
  let minX = Infinity, maxX = -Infinity;
  for (const r of lines) for (const i of r.items) { minX = Math.min(minX, i.x0); maxX = Math.max(maxX, i.x1); }
  const width = maxX - minX;
  if (width < 100) return null;
  const bins = Math.ceil(width) + 1;
  const cover = new Array(bins).fill(0);
  for (const r of lines) {
    const seen = new Uint8Array(bins);
    for (const i of r.items) {
      if (!i.str.trim()) continue;
      for (let x = Math.max(0, Math.floor(i.x0 - minX)); x <= Math.min(bins - 1, Math.ceil(i.x1 - minX)); x++) seen[x] = 1;
    }
    for (let x = 0; x < bins; x++) cover[x] += seen[x];
  }
  const allowed = Math.floor(lines.length * 0.2); // rows allowed to cross (full-width headings, footers)
  const lo = Math.floor(width * 0.3), hi = Math.ceil(width * 0.7);
  const size = median(lines.map((r) => r.size));
  let best = null;
  for (let x = lo; x <= hi; ) {
    if (cover[x] > allowed) { x++; continue; }
    let e = x;
    while (e + 1 <= hi && cover[e + 1] <= allowed) e++;
    if (!best || e - x > best.e - best.s) best = { s: x, e };
    x = e + 1;
  }
  if (!best || best.e - best.s < Math.max(10, size * 1.0)) return null;
  const g0 = minX + best.s, g1 = minX + best.e;
  // both sides need real text (crossing rows were already limited by the coverage test)
  let left = 0, right = 0;
  for (const r of lines) {
    const l = r.items.some((i) => i.str.trim() && i.x1 <= g0 + 1);
    const rr = r.items.some((i) => i.str.trim() && i.x0 >= g1 - 1);
    if (l) left++;
    if (rr) right++;
  }
  if (left < 3 || right < 3) return null;
  return { g0, g1 };
}

/** Order a page's rows into an array of line "streams" (each stream reads top to bottom). */
function pageStreams(items) {
  const rows = toRows(items);
  const gutter = findGutter(rows);
  if (!gutter) return { streams: [rows.map((r) => toLine(r.items, r.y)).filter((l) => l.text)], columns: false };
  const mid = (gutter.g0 + gutter.g1) / 2;
  const streams = [];
  let band = [];
  const flush = () => {
    if (!band.length) return;
    for (const side of [0, 1]) {
      const sub = [];
      for (const r of band) {
        const its = r.items.filter((i) => ((i.x0 + i.x1) / 2 < mid ? 0 : 1) === side);
        if (its.length) sub.push({ y: r.y, size: r.size, items: its });
      }
      const lines = sub.map((r) => toLine(r.items, r.y)).filter((l) => l.text);
      if (lines.length) streams.push(lines);
    }
    band = [];
  };
  for (const r of rows) {
    const crosses = r.items.some((i) => i.str.trim() && i.x0 < gutter.g0 + 1 && i.x1 > gutter.g1 - 1);
    if (crosses) {
      flush();
      const l = toLine(r.items, r.y);
      if (l.text) streams.push([l]);
    } else band.push(r);
  }
  flush();
  return { streams, columns: true };
}

function joinLines(lines) {
  let out = lines[0].text;
  for (let i = 1; i < lines.length; i++) {
    const next = lines[i].text;
    if (/[A-Za-z\u00c0-\u024f]-$/.test(out) && /^[a-z\u00df-\u00ff]/.test(next)) out = out.slice(0, -1) + next;
    else if (/\w-$/.test(out) && /^[A-Z0-9]/.test(next)) out += next;
    else out += " " + next;
  }
  return out;
}

const headingLevel = (ratio) => (ratio >= 1.6 ? 1 : ratio >= 1.3 ? 2 : ratio >= 1.12 ? 3 : 0);

/** Lines of one stream -> [{kind, level?, text}] */
function streamToBlocks(lines, bodySize) {
  const gaps = [];
  for (let i = 1; i < lines.length; i++) {
    if (Math.abs(lines[i].size - lines[i - 1].size) < 0.5) gaps.push(lines[i - 1].y - lines[i].y);
  }
  const step = median(gaps) || bodySize * 1.2;
  const out = [];
  let cur = null;
  const close = () => { if (cur) { out.push({ ...cur.meta, text: joinLines(cur.lines) }); cur = null; } };
  let prev = null;
  for (const l of lines) {
    const lvl = bodySize ? headingLevel(l.size / bodySize) : 0;
    const isHeading = lvl > 0 && l.text.length <= 160;
    const meta = isHeading ? { kind: "heading", level: lvl } : { kind: "paragraph" };
    let join = false;
    if (cur && prev) {
      const gap = prev.y - l.y;
      const sameKind = cur.meta.kind === meta.kind && cur.meta.level === meta.level;
      join = sameKind && (isHeading ? gap < l.size * 1.6 : gap <= Math.max(step * 1.35, l.size * 1.5));
    }
    if (join) cur.lines.push(l);
    else { close(); cur = { meta, lines: [l] }; }
    prev = l;
  }
  close();
  return out;
}

/**
 * @param {Uint8Array|ArrayBuffer} bytes
 * @param {string} name
 * @param {{pdfjs?: any, pdfjsOptions?: object}} [opts] inject another pdf.js build (browser) or extra getDocument options
 * @returns {Promise<import("../model/types.js").ParsedFile>}
 */
export async function parsePdf(bytes, name, opts = {}) {
  const u8 = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes;
  if (u8.length > LIMITS.maxFileBytes) throw new ParseError("The file is too large (limit 20 MB).", "too_large");
  const pdfjs = opts.pdfjs || (await loadPdfjs());
  const task = pdfjs.getDocument({
    ...(opts.pdfjsOptions || {}),
    data: new Uint8Array(u8), // pdf.js takes ownership of the buffer it is given
    ...PDFJS_SAFE_OPTIONS,
  });
  let pdf;
  try {
    pdf = await task.promise;
  } catch (e) {
    if (e && (e.name === "PasswordException" || /password/i.test(e.message || ""))) {
      throw new ParseError("This PDF is password-protected. Remove the password and add it again.", "encrypted");
    }
    throw new ParseError("This PDF could not be read: " + (e && e.message ? e.message : e), "unsupported");
  }
  try {
    const pages = pdf.numPages;
    if (pages > LIMITS.maxPdfPages) {
      throw new ParseError(`This PDF has ${pages} pages; the limit is ${LIMITS.maxPdfPages}.`, "too_large");
    }
    const pageResults = [];
    let textChars = 0;
    const sizeWeights = new Map();
    const pagesWithoutText = [];
    const issues = [];
    for (let n = 1; n <= pages; n++) {
      const page = await pdf.getPage(n);
      const tc = await page.getTextContent();
      const items = [];
      let chars = 0;
      for (const it of tc.items) {
        if (typeof it.str !== "string" || !it.str) continue;
        const t = it.transform;
        const size = Math.hypot(t[0], t[1]) || it.height || 0;
        if (Math.abs(t[1]) > Math.abs(t[0]) * 0.2) continue; // rotated text is ignored
        items.push({ str: it.str, x0: t[4], x1: t[4] + (it.width || 0), y: t[5], size });
        const len = it.str.trim().length;
        chars += len;
        if ((textChars += it.str.length) > LIMITS.maxTextChars) {
          throw new ParseError("This PDF holds far more text than expected, so it was not read.", "too_large");
        }
        if (len && size) { const k = Math.round(size * 10) / 10; sizeWeights.set(k, (sizeWeights.get(k) || 0) + len); }
      }
      page.cleanup?.();
      if (chars < 20) pagesWithoutText.push(n);
      const { streams, columns } = items.length ? pageStreams(items) : { streams: [], columns: false };
      if (columns) issues.push({ level: "info", message: "Two-column layout detected; read column by column.", where: `page ${n}` });
      pageResults.push({ n, streams });
    }
    // body size: character-weighted median font size over the whole document
    let body = 0;
    {
      const entries = [...sizeWeights].sort((a, b) => a[0] - b[0]);
      const total = entries.reduce((s, e) => s + e[1], 0);
      let acc = 0;
      for (const [k, w] of entries) { acc += w; if (acc >= total / 2) { body = k; break; } }
    }
    const blocks = [];
    const path = [];
    for (const { n, streams } of pageResults) {
      let i = 0;
      for (const lines of streams) {
        for (const b of streamToBlocks(lines, body)) {
          if (!b.text) continue;
          const block = { id: `p${n}-b${++i}`, kind: b.kind, text: b.text, prov: { page: n, source: "text" } };
          if (b.kind === "heading") {
            block.level = b.level;
            while (path.length && path[path.length - 1].level >= b.level) path.pop();
            path.push({ level: b.level, text: b.text });
          }
          if (path.length) block.prov.headings = path.map((h) => h.text);
          blocks.push(block);
        }
      }
    }
    if (pagesWithoutText.length) {
      issues.push({
        level: "info",
        message: `${pagesWithoutText.length} page${pagesWithoutText.length === 1 ? " has" : "s have"} no text layer (scanned or image-only); OCR can read ${pagesWithoutText.length === 1 ? "it" : "them"}.`,
        where: "page " + pagesWithoutText.join(", "),
      });
    }
    return {
      version: MODEL_VERSION,
      id: await contentId(u8),
      name,
      kind: "pdf",
      size: u8.length,
      parsedAt: Date.now(),
      doc: { blocks, pages, pagesWithoutText },
      issues,
    };
  } finally {
    await pdf.destroy?.();
  }
}
