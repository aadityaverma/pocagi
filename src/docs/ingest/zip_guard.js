// Zip-bomb guard: reads only the central directory, never decompresses.
import { LIMITS, ParseError } from "../model/types.js";

const u16 = (dv, o) => dv.getUint16(o, true);
const u32 = (dv, o) => dv.getUint32(o, true);

/**
 * Throws ParseError "zip_bomb" when the declared uncompressed size is too big,
 * "unsupported" for a malformed zip. Returns {entries, uncompressed} otherwise.
 * @param {Uint8Array|ArrayBuffer} bytes
 */
export function checkZip(bytes) {
  const u8 = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes;
  const bad = () => new ParseError("The file is not a valid zip container.", "unsupported");
  if (!u8 || u8.length < 22) throw bad();
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);

  let eocd = -1;
  for (let i = u8.length - 22, stop = Math.max(0, u8.length - 22 - 65535); i >= stop; i--) {
    if (u32(dv, i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw bad();

  let count = u16(dv, eocd + 10);
  let cdSize = u32(dv, eocd + 12);
  let cdOffset = u32(dv, eocd + 16);

  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const loc = eocd - 20;
    if (loc < 0 || u32(dv, loc) !== 0x07064b50) throw bad();
    const z = Number(dv.getBigUint64(loc + 8, true));
    if (z < 0 || z + 56 > u8.length || u32(dv, z) !== 0x06064b50) throw bad();
    count = Number(dv.getBigUint64(z + 32, true));
    cdSize = Number(dv.getBigUint64(z + 40, true));
    cdOffset = Number(dv.getBigUint64(z + 48, true));
  }
  if (cdOffset + cdSize > u8.length || count === 0) throw bad();
  if (count > LIMITS.maxZipEntries) {
    throw new ParseError(`This file holds ${count} parts, more than the ${LIMITS.maxZipEntries} allowed, so it was not opened.`, "zip_bomb");
  }

  const limit = Math.min(LIMITS.maxZipBytes, LIMITS.maxZipRatio * u8.length);
  let p = cdOffset, total = 0;
  for (let n = 0; n < count; n++) {
    if (p + 46 > u8.length || u32(dv, p) !== 0x02014b50) throw bad();
    let size = u32(dv, p + 24);
    const nameLen = u16(dv, p + 28), extraLen = u16(dv, p + 30), commentLen = u16(dv, p + 32);
    if (size === 0xffffffff) {
      // zip64 extended info: first 8 bytes is the uncompressed size
      let e = p + 46 + nameLen;
      const end = e + extraLen;
      if (end > u8.length) throw bad();
      let found = false;
      while (e + 4 <= end) {
        const id = u16(dv, e), len = u16(dv, e + 2);
        if (id === 1 && len >= 8) { size = Number(dv.getBigUint64(e + 4, true)); found = true; break; }
        e += 4 + len;
      }
      if (!found) throw bad();
    }
    total += size;
    if (total > limit) {
      throw new ParseError(
        "This file expands to far more data than its size suggests, so it was not opened (possible zip bomb).",
        "zip_bomb",
      );
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  return { entries: count, uncompressed: total };
}
