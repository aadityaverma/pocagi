// Shared data contract for the documents feature (plan: PLAN-docs-chat, Wave 1).
//
// Every parser produces a `ParsedFile`. The formula engine, search, query
// engine and storage consume it. Keep it plain JSON (no Maps, classes, Dates
// or functions) so it survives postMessage, IndexedDB and the swarm.
//
// Changing this file changes every lane: only the orchestrator edits it.

/** Bump when the shape changes; storage re-parses older entries from the original. */
export const MODEL_VERSION = 1;

/**
 * @typedef {"number"|"string"|"boolean"|"date"|"error"|"empty"} CellType
 *
 * @typedef {Object} Cell
 * @property {string} a        A1 address within its sheet, e.g. "B7".
 * @property {CellType} t
 * @property {number|string|boolean|null} v
 *   The value Excel saved (the cached value for formula cells). Dates are
 *   stored as Excel serial numbers (t "date", v number); errors as their text
 *   ("#DIV/0!", t "error").
 * @property {string} [f]      Formula without the leading "=", e.g. "SUM(B2:B9)". Formula cells always
 *                             carry their cached value, even an empty string (t "string", v "").
 * @property {string} [z]      Number format, e.g. "0.00%", "dd/mm/yyyy".
 * @property {string} [w]      Formatted text as Excel showed it, when known.
 * @property {boolean} [arr]   Part of a legacy array (CSE) formula; the engine treats it as unsupported.
 *
 * @typedef {Object} Column
 * @property {string} name     Header text, trimmed; merged headers joined with " / ".
 * @property {string} col      Column letter(s), e.g. "C".
 * @property {"number"|"currency"|"percent"|"date"|"text"|"boolean"|"mixed"} type
 * @property {string} [unit]   e.g. "INR", "USD", "%", when the format says so.
 * @property {number} nonEmpty Count of non-empty data cells.
 *
 * @typedef {Object} Table
 * @property {string} id       Stable within the file: "<sheet>!<range>", e.g. "Sales!A1:F301".
 * @property {string} sheet
 * @property {string} range    Whole table including the header, e.g. "A1:F301".
 * @property {number} headerRow 1-based row of the header.
 * @property {Column[]} columns
 * @property {number} rows     Data rows (excluding the header).
 *
 * @typedef {Object} Sheet
 * @property {string} name
 * @property {boolean} hidden
 * @property {string|null} range Used range, e.g. "A1:F301", or null if empty.
 * @property {Cell[]} cells    Non-empty cells only, row-major order.
 * @property {string[]} merges Merged ranges, e.g. ["A1:C1"].
 * @property {Table[]} tables  Detected tables (may be empty).
 *
 * @typedef {Object} DefinedName
 * @property {string} name
 * @property {string} ref      e.g. "Inputs!$B$2" or "Sales!$A$2:$A$301".
 * @property {string} [sheet]  Set when the name is sheet-scoped.
 *
 * @typedef {Object} Workbook
 * @property {Sheet[]} sheets  In workbook order.
 * @property {DefinedName[]} names
 *
 * @typedef {Object} Provenance
 * @property {number} [page]       1-based PDF page.
 * @property {string[]} [headings] Heading path, outermost first.
 * @property {string} [table]      Block id of the table this block belongs to.
 * @property {"text"|"ocr"} [source] How the text was obtained.
 * @property {number} [confidence] OCR confidence 0..100, when source is "ocr".
 *
 * @typedef {Object} Block
 * @property {string} id        Stable within the file, e.g. "p3-b12" or "b45".
 * @property {"heading"|"paragraph"|"list_item"|"table"|"caption"} kind
 * @property {string} text      Plain text. For tables: rows joined by "\n", cells by " | ".
 * @property {number} [level]   Heading level 1..6.
 * @property {string[][]} [rows] For tables: cell text, header row first.
 * @property {Provenance} prov
 *
 * @typedef {Object} DocumentBody
 * @property {Block[]} blocks   In reading order.
 * @property {number} [pages]   PDF page count.
 * @property {number[]} [pagesWithoutText] 1-based PDF pages with no usable text layer (OCR candidates).
 *
 * @typedef {"xlsx"|"csv"|"docx"|"pdf"|"image"|"text"} FileKind
 *
 * @typedef {Object} ParseIssue
 * @property {"info"|"warning"|"error"} level
 * @property {string} message   Human-readable, shown in the Documents panel.
 * @property {string} [where]   "Sheet!A1", "page 4", ...
 *
 * @typedef {Object} ParsedFile
 * @property {number} version   MODEL_VERSION at parse time.
 * @property {string} id        Content hash (hex sha-256 of the original bytes).
 * @property {string} name      Original file name.
 * @property {FileKind} kind
 * @property {number} size      Original size in bytes.
 * @property {number} parsedAt  ms since epoch.
 * @property {Workbook} [workbook]  For xlsx/csv.
 * @property {DocumentBody} [doc]   For docx/pdf/image/text.
 * @property {ParseIssue[]} issues
 */

/** Limits shared by all parsers (plan section 3.1). */
export const LIMITS = Object.freeze({
  maxFileBytes: 20 * 1024 * 1024,
  maxCells: 200_000,
  maxPdfPages: 300,
  maxOcrPages: 50,
  /** Zip containers (xlsx, docx): uncompressed size may be at most this many times the file... */
  maxZipRatio: 10,
  /** ...and never more than this in total (security review: 200 MB of XML could cost ~700 MB of cell objects). */
  maxZipBytes: 100 * 1024 * 1024,
  /** Entries in a zip container; real xlsx/docx files have a few dozen. */
  maxZipEntries: 5_000,
  /** Decoded pixels of an image given to OCR (a 600 dpi A4 scan is ~35 million). */
  maxImagePixels: 50_000_000,
  /** Characters of text in one parsed PDF or Word file. */
  maxTextChars: 20_000_000,
  /** One file's parse step (parsers are async; a synchronous loop cannot be interrupted, see the review). */
  parseTimeoutMs: 120_000,
});

/** Thrown by a parser when a file breaks a limit or can't be read; `message` is shown to the user. */
export class ParseError extends Error {
  /** @param {string} message @param {string} [code] e.g. "too_large", "zip_bomb", "encrypted", "unsupported" */
  constructor(message, code = "unsupported") {
    super(message);
    this.name = "ParseError";
    this.code = code;
  }
}

/** Hex sha-256 of bytes, used as `ParsedFile.id`. Works in browsers, workers and Node 20. */
export async function contentId(bytes) {
  const buf = bytes instanceof ArrayBuffer ? bytes : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Column letters -> 1-based index ("A" -> 1, "AA" -> 27). */
export function colIndex(letters) {
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n;
}

/** 1-based index -> column letters (1 -> "A", 27 -> "AA"). */
export function colLetters(index) {
  let s = "";
  for (let n = index; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

/** "B7" -> {col: 2, row: 7}; tolerates "$B$7". Returns null if not an A1 address. */
export function parseA1(a1) {
  const m = /^\$?([A-Za-z]{1,3})\$?(\d+)$/.exec(a1);
  return m ? { col: colIndex(m[1]), row: Number(m[2]) } : null;
}
