// Word (.docx) -> ParsedFile. mammoth converts to a small, regular subset of
// HTML; we tokenize that (no DOM) and walk it into Blocks in reading order.
import { LIMITS, MODEL_VERSION, ParseError, contentId } from "../model/types.js";
import { checkZip } from "./zip_guard.js";

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "\u2013", mdash: "\u2014" };
const VOID = new Set(["br", "img", "hr"]);

function decode(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") {
      const cp = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(cp); } catch { return ""; }
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** Minimal tokenizer/tree builder for mammoth's output. Unknown or stray tags are tolerated. */
export function parseHtml(html) {
  const root = { tag: "#root", attrs: {}, children: [] };
  const stack = [root];
  const re = /<!--[\s\S]*?-->|<\/([a-zA-Z][a-zA-Z0-9]*)\s*>|<([a-zA-Z][a-zA-Z0-9]*)((?:\s+[^\s=>\/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>|([^<]+)|</g;
  let m;
  while ((m = re.exec(html))) {
    const top = stack[stack.length - 1];
    if (m[5] !== undefined) top.children.push({ text: decode(m[5]) });
    else if (m[0] === "<") top.children.push({ text: "<" });
    else if (m[1]) {
      const tag = m[1].toLowerCase();
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tag === tag) { stack.length = i; break; }
      }
    } else if (m[2]) {
      const tag = m[2].toLowerCase();
      const attrs = {};
      const ar = /([^\s=>\/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
      let a;
      while ((a = ar.exec(m[3] || ""))) attrs[a[1].toLowerCase()] = decode(a[2] ?? a[3] ?? a[4] ?? "");
      const node = { tag, attrs, children: [] };
      top.children.push(node);
      if (!m[4] && !VOID.has(tag)) stack.push(node);
    }
  }
  return root;
}

function textOf(node, skipLists = false) {
  if (node.text !== undefined) return node.text;
  if (node.tag === "br") return " ";
  if (skipLists && (node.tag === "ul" || node.tag === "ol")) return "";
  let s = "";
  for (const c of node.children || []) s += textOf(c, skipLists);
  return s;
}
const clean = (s) => s.replace(/\s+/g, " ").trim();

function tableRows(table) {
  const trs = [];
  const collect = (n) => {
    for (const c of n.children || []) {
      if (c.tag === "tr") trs.push(c);
      else if (c.tag === "thead" || c.tag === "tbody" || c.tag === "tfoot") collect(c);
    }
  };
  collect(table);
  const grid = [];
  const pending = []; // pending[col] = {left, text} for rowspans
  for (const tr of trs) {
    const row = [];
    let col = 0;
    const fillPending = () => {
      while (pending[col] && pending[col].left > 0) {
        row[col] = pending[col].text;
        pending[col].left--;
        col++;
      }
    };
    for (const td of tr.children) {
      if (td.tag !== "td" && td.tag !== "th") continue;
      fillPending();
      const text = clean(textOf(td));
      const cs = Math.max(1, Math.min(200, parseInt(td.attrs.colspan, 10) || 1));
      const rs = Math.max(1, Math.min(1000, parseInt(td.attrs.rowspan, 10) || 1));
      for (let k = 0; k < cs; k++) {
        row[col] = text;
        if (rs > 1) pending[col] = { left: rs - 1, text };
        col++;
      }
    }
    fillPending();
    for (let i = 0; i < row.length; i++) if (row[i] === undefined) row[i] = "";
    grid.push(row);
  }
  const width = Math.max(0, ...grid.map((r) => r.length));
  for (const r of grid) while (r.length < width) r.push("");
  return grid;
}

function htmlToBlocks(html) {
  const root = parseHtml(html);
  const blocks = [];
  const path = []; // [{level, text}]
  const add = (b) => { b.id = "b" + (blocks.length + 1); blocks.push(b); return b; };
  const prov = () => ({ headings: path.map((h) => h.text) });

  const walk = (nodes) => {
    for (const n of nodes) {
      if (n.text !== undefined) {
        const t = clean(n.text);
        if (t) add({ kind: "paragraph", text: t, prov: prov() });
        continue;
      }
      const hm = /^h([1-6])$/.exec(n.tag);
      if (hm) {
        const text = clean(textOf(n));
        if (!text) continue;
        const level = Number(hm[1]);
        while (path.length && path[path.length - 1].level >= level) path.pop();
        path.push({ level, text });
        add({ kind: "heading", level, text, prov: prov() });
      } else if (n.tag === "p") {
        const text = clean(textOf(n));
        if (text) add({ kind: "paragraph", text, prov: prov() });
      } else if (n.tag === "ul" || n.tag === "ol") {
        walkList(n);
      } else if (n.tag === "table") {
        const rows = tableRows(n);
        if (rows.length) {
          add({ kind: "table", text: rows.map((r) => r.join(" | ")).join("\n"), rows, prov: prov() });
        }
      } else if (n.tag === "li") {
        walkList({ children: [n] });
      } else if (n.children) {
        walk(n.children);
      }
    }
  };
  const walkList = (list) => {
    for (const li of list.children) {
      if (li.tag !== "li") continue;
      const text = clean(textOf(li, true));
      if (text) add({ kind: "list_item", text, prov: prov() });
      for (const c of li.children) if (c.tag === "ul" || c.tag === "ol") walkList(c);
    }
  };
  walk(root.children);
  return blocks;
}

let mammothPromise;
function loadMammoth() {
  // The browser build also runs in Node and keeps the bundle story the same.
  return (mammothPromise ||= import("mammoth/mammoth.browser.js").then((m) => m.default && m.convertToHtml === undefined ? m.default : m));
}

/**
 * @param {Uint8Array|ArrayBuffer} bytes
 * @param {string} name
 * @returns {Promise<import("../model/types.js").ParsedFile>}
 */
export async function parseDocx(bytes, name) {
  const u8 = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes;
  if (u8.length > LIMITS.maxFileBytes) throw new ParseError("The file is too large (limit 20 MB).", "too_large");
  checkZip(u8);
  const mammoth = await loadMammoth();
  const arrayBuffer = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
  let images = 0;
  let result;
  try {
    result = await mammoth.convertToHtml(
      { arrayBuffer },
      {
        styleMap: ["p[style-name='Title'] => h1:fresh", "p[style-name='Subtitle'] => h2:fresh"],
        convertImage: mammoth.images.imgElement(async () => { images++; return { src: "" }; }),
      },
    );
  } catch (e) {
    throw new ParseError("This Word file could not be read: " + (e && e.message ? e.message : e), "unsupported");
  }
  const blocks = htmlToBlocks(result.value);
  let chars = 0;
  for (const b of blocks) if ((chars += b.text.length) > LIMITS.maxTextChars) throw new ParseError("This document holds far more text than expected, so it was not read.", "too_large");
  const issues = [];
  if (images) issues.push({ level: "info", message: `${images} image${images === 1 ? "" : "s"} skipped (text in images is not read).` });
  const warned = new Set();
  for (const msg of result.messages || []) {
    if (msg.type === "warning" && !warned.has(msg.message)) {
      warned.add(msg.message);
      issues.push({ level: "info", message: msg.message });
    }
  }
  if (!blocks.length) issues.push({ level: "warning", message: "No text found in this document." });
  return {
    version: MODEL_VERSION,
    id: await contentId(u8),
    name,
    kind: "docx",
    size: u8.length,
    parsedAt: Date.now(),
    doc: { blocks },
    issues,
  };
}
