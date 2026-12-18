// Tiny zip central-directory reader for xlsx/xlsm: reports the declared
// uncompressed size without inflating anything, so a zip bomb is refused
// before SheetJS touches it. Self-contained on purpose (lane B has the
// general zip_guard.js; the orchestrator will unify them).

import { LIMITS, ParseError } from "../model/types.js";

const EOCD_SIG = 0x06054b50;
const EOCD64_LOC_SIG = 0x07064b50;
const EOCD64_SIG = 0x06064b50;
const CEN_SIG = 0x02014b50;

/** True when bytes start with the zip local-file-header magic "PK\x03\x04" (or an empty-zip "PK\x05\x06"). */
export function looksLikeZip(bytes) {
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 3 || bytes[2] === 5);
}

/** True when bytes start with the OLE2/CFB magic (legacy .xls, or a password-protected OOXML file). */
export function looksLikeCfb(bytes) {
  const m = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
  return bytes.length >= 8 && m.every((b, i) => bytes[i] === b);
}

/** True when a CFB container holds an "EncryptedPackage" stream (Excel's password protection). */
export function cfbIsEncryptedPackage(bytes) {
  const needle = "EncryptedPackage";
  const n = needle.length;
  outer: for (let i = 0; i + n * 2 <= bytes.length; i++) {
    if (bytes[i] !== 0x45 || bytes[i + 1] !== 0) continue; // "E\0"
    for (let k = 1; k < n; k++) {
      if (bytes[i + k * 2] !== needle.charCodeAt(k) || bytes[i + k * 2 + 1] !== 0) continue outer;
    }
    return true;
  }
  return false;
}

/**
 * Inspect the central directory.
 * @param {Uint8Array} bytes
 * @returns {{entries: number, uncompressed: number, encrypted: boolean}}
 * @throws {ParseError} "zip_bomb" or "unsupported" (corrupt directory)
 */
export function readZipSummary(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const bad = () => new ParseError("This file is not a valid Excel workbook (damaged zip directory).", "unsupported");
  // Find the end-of-central-directory record, scanning back over a possible comment.
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65535); i--) {
    if (dv.getUint32(i, true) === EOCD_SIG) { eocd = i; break; }
  }
  if (eocd < 0) throw bad();
  let count = dv.getUint16(eocd + 10, true);
  let cdSize = dv.getUint32(eocd + 12, true);
  let cdOffset = dv.getUint32(eocd + 16, true);
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const loc = eocd - 20;
    if (loc < 0 || dv.getUint32(loc, true) !== EOCD64_LOC_SIG) throw bad();
    const off64 = Number(dv.getBigUint64(loc + 8, true));
    if (off64 + 56 > bytes.length || dv.getUint32(off64, true) !== EOCD64_SIG) throw bad();
    count = Number(dv.getBigUint64(off64 + 32, true));
    cdSize = Number(dv.getBigUint64(off64 + 40, true));
    cdOffset = Number(dv.getBigUint64(off64 + 48, true));
  }
  if (cdOffset + cdSize > bytes.length || count > 1_000_000) throw bad();
  let p = cdOffset;
  let total = 0;
  let encrypted = false;
  for (let e = 0; e < count; e++) {
    if (p + 46 > bytes.length || dv.getUint32(p, true) !== CEN_SIG) throw bad();
    if (dv.getUint16(p + 8, true) & 1) encrypted = true;
    const usize = dv.getUint32(p + 24, true);
    // 0xFFFFFFFF means "see the zip64 extra field": 4 GiB or more, over any limit.
    total += usize === 0xffffffff ? 2 ** 32 : usize;
    p += 46 + dv.getUint16(p + 28, true) + dv.getUint16(p + 30, true) + dv.getUint16(p + 32, true);
  }
  return { entries: count, uncompressed: total, encrypted };
}

/**
 * Refuse zip bombs: uncompressed size at most LIMITS.maxZipRatio times the file
 * and LIMITS.maxZipBytes overall. The ratio only applies above 1 MiB, because
 * tiny workbooks legitimately expand a lot (boilerplate XML).
 * @param {Uint8Array} bytes
 */
export function checkXlsxZip(bytes) {
  const s = readZipSummary(bytes);
  if (s.encrypted) throw new ParseError("This workbook is encrypted. Remove the password and add it again.", "encrypted");
  const mb = (n) => Math.round(n / 1048576);
  if (s.uncompressed > LIMITS.maxZipBytes) {
    throw new ParseError(`This file would expand to about ${mb(s.uncompressed)} MB, over the ${mb(LIMITS.maxZipBytes)} MB limit.`, "zip_bomb");
  }
  if (s.uncompressed > 1048576 && s.uncompressed > LIMITS.maxZipRatio * bytes.length) {
    throw new ParseError("This file expands far more than a normal workbook (possible zip bomb), so it was not opened.", "zip_bomb");
  }
  return s;
}
