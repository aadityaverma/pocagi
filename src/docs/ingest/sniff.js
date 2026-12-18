// Decide what a file is from its bytes first, its extension second (lane H).

const ext = (name) => (/\.([A-Za-z0-9]+)$/.exec(name || "") || [])[1]?.toLowerCase() || "";

/** File names inside a zip, read from the central directory without unzipping. */
export function zipNames(u8) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const min = Math.max(0, u8.length - 22 - 0xffff);
  let eocd = -1;
  for (let i = u8.length - 22; i >= min; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return [];
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const names = [];
  const td = new TextDecoder();
  for (let n = 0; n < count && p + 46 <= u8.length && dv.getUint32(p, true) === 0x02014b50; n++) {
    const nl = dv.getUint16(p + 28, true);
    const el = dv.getUint16(p + 30, true);
    const cl = dv.getUint16(p + 32, true);
    names.push(td.decode(u8.subarray(p + 46, p + 46 + nl)));
    p += 46 + nl + el + cl;
  }
  return names;
}

/**
 * @returns {{kind: "xlsx"|"csv"|"docx"|"pdf"|"image"|"text"|null, parser: "xlsx"|"docx"|"pdf"|"image"|"text"|null}}
 * `kind` is the best guess for the FileStatus before parsing; `parser` picks the ingest module.
 */
export function sniff(u8, name) {
  const e = ext(name);
  const head = u8.subarray(0, 8);
  const is = (...b) => b.every((x, i) => head[i] === x);
  if (is(0x25, 0x50, 0x44, 0x46)) return { kind: "pdf", parser: "pdf" };
  if (is(0x89, 0x50, 0x4e, 0x47) || is(0xff, 0xd8)) return { kind: "image", parser: "image" };
  if (is(0x50, 0x4b)) {
    const names = zipNames(u8);
    if (names.includes("word/document.xml")) return { kind: "docx", parser: "docx" };
    if (names.some((n) => n === "xl/workbook.xml" || n === "xl/workbook.bin")) return { kind: "xlsx", parser: "xlsx" };
    if (e === "docx") return { kind: "docx", parser: "docx" };
    if (e === "xlsx" || e === "xlsm") return { kind: "xlsx", parser: "xlsx" };
    return { kind: null, parser: null };
  }
  if (is(0xd0, 0xcf, 0x11, 0xe0)) return { kind: "xlsx", parser: "xlsx" }; // legacy .xls (or an encrypted package: the parser says which)
  if (e === "csv" || e === "tsv") return { kind: "csv", parser: "xlsx" };
  if (e === "txt" || e === "text" || e === "md") return { kind: "text", parser: "text" };
  if (["pdf", "docx", "xlsx", "xlsm", "xls", "png", "jpg", "jpeg"].includes(e)) {
    // the extension claims a type the bytes do not have
    return { kind: null, parser: null };
  }
  return { kind: null, parser: null };
}
