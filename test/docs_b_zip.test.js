import test from "node:test";
import assert from "node:assert/strict";
import { checkZip } from "../src/docs/ingest/zip_guard.js";
import { LIMITS } from "../src/docs/model/types.js";

/** Build a zip-like buffer: one central directory entry claiming `claimed` bytes, no real data. */
function fakeZip(claimed, { entries = 1, junk = 0 } = {}) {
  const name = Buffer.from("a.txt");
  const cd = [];
  for (let i = 0; i < entries; i++) {
    const h = Buffer.alloc(46 + name.length);
    h.writeUInt32LE(0x02014b50, 0);
    h.writeUInt32LE(claimed, 24);
    h.writeUInt16LE(name.length, 28);
    name.copy(h, 46);
    cd.push(h);
  }
  const cdBuf = Buffer.concat(cd);
  const pre = Buffer.alloc(junk);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries, 8);
  eocd.writeUInt16LE(entries, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(pre.length, 16);
  return new Uint8Array(Buffer.concat([pre, cdBuf, eocd]));
}

test("checkZip accepts a plausible zip", () => {
  const r = checkZip(fakeZip(100, { junk: 50 }));
  assert.equal(r.entries, 1);
  assert.equal(r.uncompressed, 100);
});

test("checkZip rejects a ratio bomb", () => {
  assert.throws(() => checkZip(fakeZip(4_000_000_000 - 1)), (e) => e.name === "ParseError" && e.code === "zip_bomb");
});

test("checkZip rejects when summed sizes exceed the ratio even if each is small", () => {
  const z = fakeZip(1000, { entries: 20 }); // file is ~1.2 KB, claims 20 KB
  assert.ok(20 * 1000 > LIMITS.maxZipRatio * z.length);
  assert.throws(() => checkZip(z), (e) => e.code === "zip_bomb");
});

test("checkZip rejects malformed input as unsupported", () => {
  for (const bad of [new Uint8Array(0), new Uint8Array(10), new Uint8Array(500).fill(7), new TextEncoder().encode("not a zip at all, really not a zip file")]) {
    assert.throws(() => checkZip(bad), (e) => e.name === "ParseError" && e.code === "unsupported");
  }
  const z = fakeZip(10);
  z[0] = 0; // corrupt the central directory signature
  assert.throws(() => checkZip(z), (e) => e.code === "unsupported");
});
