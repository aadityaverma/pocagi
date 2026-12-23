// First-load mirror (spec R0 11.3, plan decision D4): pack a signed build into a UnixFS-directory CAR so a gateway or
// an ipfs://-capable browser can boot pocagi. Node-only build tooling; nothing here ships to the browser.
//
// The directory is the tree the origin serves: every file of the build dir (including the root sw.js, which is not a
// release file but a gateway boot needs it) plus release/manifest-<build>.json (and release/latest.json when present).
// The manifest's signed bytes are untouched; the root CID is recorded in a sidecar (mirror-<build>.json), never inside
// the manifest (that would be circular).
//
// TRUST: a CID only locates bytes. The mirror boots a page that registers sw.js from the mirror origin; sw.js verifies
// every file against its compiled-in pinned keys and the signed manifest (D5), exactly as on pocagi.com.
//
// Determinism: fixed 256 KiB chunker, CIDv1, raw leaves, balanced layout, no mode/mtime, entries imported in sorted
// path order, blocks written to the CAR root first then sorted by CID string (the importer's write order is concurrent).
import fs from "node:fs";
import path from "node:path";
import { importer } from "ipfs-unixfs-importer";
import { fixedSize } from "ipfs-unixfs-importer/chunker";
import { exporter, recursive } from "ipfs-unixfs-exporter";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { carHeader, varint, cat } from "./helia.js";
import { listFiles } from "../../scripts/release_manifest.mjs";

export const MIRROR_CHUNK = 262144;
const dec = new TextDecoder();

/** [{path, bytes}] for the tree a mirror serves. `manifestFile`/`latestFile` land under release/. */
export function collectMirrorEntries(dir, { manifestFile, latestFile } = {}) {
  const rels = new Set(listFiles(dir));
  if (fs.existsSync(path.join(dir, "sw.js"))) rels.add("sw.js");
  const out = [...rels].map((p) => ({ path: p, bytes: fs.readFileSync(path.join(dir, p)) }));
  const addRelease = (file, name) => {
    if (!file) return;
    out.push({ path: `release/${name}`, bytes: fs.readFileSync(file) }); // listFiles skips the build dir's release/
  };
  if (manifestFile) addRelease(manifestFile, path.basename(manifestFile));
  if (latestFile) addRelease(latestFile, "latest.json");
  return out;
}

/** Pack entries into a CARv1 whose root is a UnixFS directory. Deterministic. */
export async function packDirectoryCar(entries) {
  const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const seenPaths = new Set();
  for (const e of sorted) {
    if (seenPaths.has(e.path)) throw new Error(`duplicate path ${e.path}`);
    seenPaths.add(e.path);
  }
  const blocks = new Map(); // cid string -> {cid, bytes}
  const blockstore = { put: async (cid, bytes) => { blocks.set(cid.toString(), { cid, bytes }); return cid; } };
  let root = null;
  const source = sorted.map((e) => ({ path: e.path, content: e.bytes }));
  for await (const r of importer(source, blockstore, {
    cidVersion: 1, rawLeaves: true, wrapWithDirectory: true, chunker: fixedSize({ chunkSize: MIRROR_CHUNK }),
    preserveMode: false, preserveMtime: false,
  })) root = r;
  if (!root) throw new Error("nothing to pack");
  const rootKey = root.cid.toString();
  const rest = [...blocks.keys()].filter((k) => k !== rootKey).sort();
  const parts = [carHeader([root.cid.bytes])];
  for (const k of [rootKey, ...rest]) {
    const { cid, bytes } = blocks.get(k);
    parts.push(varint(cid.bytes.length + bytes.length), cid.bytes, bytes);
  }
  return { rootCid: rootKey, car: cat(parts), blockCount: blocks.size };
}

// ---- reading -----------------------------------------------------------------------------------------------------
function readVarint(buf, off) {
  let n = 0, mul = 1, i = off;
  for (;;) {
    if (i >= buf.length) throw new Error("truncated varint");
    const b = buf[i++];
    n += (b & 0x7f) * mul;
    if (!(b & 0x80)) return [n, i];
    mul *= 128;
    if (mul > 2 ** 49) throw new Error("varint too long");
  }
}

/** Parse a CARv1: {roots:[cidString], blocks: Map<cidString, bytes>}. Every block is re-hashed against its CID. */
export async function readCar(car) {
  const [hlen, p0] = readVarint(car, 0);
  const header = car.subarray(p0, p0 + hlen);
  // Our own header layout (a2 65 "roots" 81 d8 2a 58 <n> 00 <cid> 67 "version" 01); anything else is refused.
  if (header[0] !== 0xa2 || dec.decode(header.subarray(2, 7)) !== "roots") throw new Error("unsupported CAR header");
  if (header[7] !== 0x81 || header[8] !== 0xd8 || header[9] !== 0x2a || header[10] !== 0x58) throw new Error("expected exactly one root");
  const cidLen = header[11] - 1;
  const root = CID.decode(header.subarray(13, 13 + cidLen));
  let off = p0 + hlen;
  const blocks = new Map();
  while (off < car.length) {
    const [len, p] = readVarint(car, off);
    if (p + len > car.length) throw new Error("truncated CAR");
    const [cid, rest] = CID.decodeFirst(car.subarray(p, p + len));
    const hash = await sha256.digest(rest);
    if (Buffer.compare(Buffer.from(hash.bytes), Buffer.from(cid.multihash.bytes)) !== 0) throw new Error(`block ${cid} does not match its CID`);
    blocks.set(cid.toString(), rest);
    off = p + len;
  }
  return { roots: [root.toString()], blocks };
}

/** Refuses a CAR entry name that could land outside the directory it is unpacked into. */
function checkEntryPath(rel) {
  if (/[\\\0]/.test(rel) || rel.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) {
    throw new Error(`unsafe path in CAR: ${JSON.stringify(rel)}`); // "..", absolute (empty first segment), backslash
  }
}

/**
 * Unpack a CAR into Map<relPath, Uint8Array> by walking the UnixFS directory from its root. A CAR is untrusted input:
 * every path is contained, and symlinks, other special nodes and duplicate names are refused.
 */
export async function unpackCar(car) {
  const { roots, blocks } = await readCar(car);
  // interface-blockstore v6: get() yields the block as an iterable of byte chunks.
  const bs = { get: (cid) => { const b = blocks.get(cid.toString()); if (!b) throw new Error(`missing block ${cid}`); return [b]; } };
  const out = new Map();
  const rootCid = CID.parse(roots[0]);
  const top = await exporter(rootCid, bs);
  if (top.type !== "directory") throw new Error("CAR root is not a UnixFS directory");
  for await (const ent of recursive(rootCid, bs)) {
    const e = await exporter(ent.cid, bs);
    const [top0, ...segs] = ent.path.split("/");
    if (top0 === ent.path) continue; // the root itself
    const rel = segs.join("/");
    checkEntryPath(rel);
    const kind = e.unixfs?.type;
    if (kind === "symlink") throw new Error(`symlink in CAR: ${rel}`);
    if (e.type === "directory") continue;
    if (!(e.type === "raw" || (e.type === "file" && (kind === "file" || kind === "raw")))) throw new Error(`unsupported entry in CAR: ${rel}`);
    if (out.has(rel)) throw new Error(`duplicate path in CAR: ${rel}`);
    const parts = [];
    for await (const c of e.content()) parts.push(c);
    out.set(rel, cat(parts));
  }
  return { rootCid: roots[0], files: out };
}

// ---- gateway URL helpers -----------------------------------------------------------------------------------------
/** Path gateway base for a root: https://<gw>/ipfs/<cid>/ . */
export const pathGatewayBase = (gw, cid) => `${gw.replace(/\/+$/, "")}/ipfs/${cid}/`;
/** Subdomain gateway base: https://<cid>.ipfs.<gw-host>/ . Needs a base32 CIDv1 (ours is). */
export const subdomainGatewayBase = (gwHost, cid) => `https://${cid}.ipfs.${gwHost}/`;
