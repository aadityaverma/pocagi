#!/usr/bin/env node
// Release tooling for `pocagi.release/v1` (specs/R0-release-v1.md sections 4-6, 11.2).
//
//   build <dir>  --keys release/keys.json [--build STAMP] [--prev STAMP] [--created-at ISO] [--key-id ID]
//                [--files LIST.txt] [--out manifest.unsigned.json] [--bytes]
//       Hash and chunk <dir> into an unsigned, deterministic manifest. No key needed. Prints the manifestHash-to-be.
//       A root sw.js is not a release file, but its hash is recorded as sw.sha256: run this AFTER `pins`, on the final
//       bytes the origin will serve (a sw.js that still holds a pin placeholder is refused).
//   sign <manifest.unsigned.json> --dir <dir> --keys release/keys.json [--out FILE] [--seed-stdin] [--seed-env NAME]
//                [--no-keychain] [--keychain-service NAME]
//       First re-verifies <dir> against the manifest (every file, path and type, nothing extra), sw.sha256 against
//       <dir>/sw.js and the build stamp, and
//       prints what is about to be signed. Reads the seed (macOS Keychain, then stdin, then env var; never a file or an argument), signs, checks its own
//       output against the pinned public key, then writes the signed manifest. Exit 3 = no seed source available.
//   verify <dir> <manifest.json> [--keys release/keys.json]
//       Checks the signature (when --keys is given) and every file, size, chunk and type against the manifest, and
//       <dir>/sw.js against sw.sha256 when the manifest has it.
//   announce <manifest.json> --keys release/keys.json [--ts UNIX] [--out FILE] + the seed options of `sign`
//       Signs a `pocagi.latest/v1` announcement for a signed manifest.
//   publish <dir> --manifest manifest-<build>.json --latest latest.json [--keys release/keys.json] [--records release]
//       Writes <dir>/release/ (what the origin serves): the signed manifest, latest.json, every chunk under chunk/<sha256>,
//       and the signed revoke-<seq>.json / keyrot-<seq>.json records from --records (default: the keys file's directory).
//   check-publish <dir> --build STAMP
//       The deploy gate: when <dir>/sw.js carries release pins, <dir>/release/ must hold a matching signed manifest,
//       announcement and chunks, and sw.js must hash to the manifest's sw.sha256. An unpinned sw.js needs nothing,
//       unless a manifest for this build records another hash (the kill switch src/pwa/sw_kill.js excepted).
//   pins [--file web_demo/sw.js] [--keys release/keys.json] [--records release]
//       Replaces __PINNED_KEYS__ (JSON array literal), __MIN_BUILD__ (14 digits, put it inside quotes) and __REVOKED__
//       ({builds, keys} from every verified revoke-<seq>.json in --records, $POCAGI_RELEASE_RECORDS or the keys file's
//       directory, and its past/ subdirectory) in a bundle. No placeholder present: no-op. Placeholder present and keys
//       missing or invalid, or a revoke record that does not verify: error.
//   artifacts build|sign|verify|page ...
//       Companion and extension files (pocagi.artifacts/v1): see scripts/artifact_manifest.mjs.
//
// keys.json is PUBLIC: {"keys":[{"keyId","pk","role":"release"|"rotation"}], "minBuild":"<14 digits>",
// "pastRotationKeys":[{"keyId","pk"}]}. pastRotationKeys are replaced rotation keys: they are never pinned, they only
// let `pins` keep verifying the revoke records they signed.
// A private key never lives in this repo. Fixture (TEST ONLY) key ids are refused by build, sign, announce and pins.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canon } from "../src/share/canon.js";
import { publicKeyHex, peerId, signBytes, verifyBytes, fromHex, toHex } from "../src/share/sign.js";
import { applyTrust, newTrustState, verifyRevoke } from "../src/release/manifest.js";

export const SCHEMA = "pocagi.release/v1";
export const CHUNK_SIZE = 262144;
export const MAX_FILES = 512;
export const MAX_TOTAL = 256 * 1024 * 1024;
export const MAX_PATH = 200;
export const DOMAIN_RELEASE = "pocagi.release.v1\0";
export const DOMAIN_LATEST = "pocagi.latest.v1\0";
export const KEYCHAIN_SERVICE = "pocagi-release-ed25519";
export const EXIT_NO_SEED = 3;
// <dir>/release/ is what `publish` adds to a build for the origin to serve. It is never part of the release itself.
export const RELEASE_DIR = "release";
export const RECORD_RE = /^(keyrot|revoke)-(\d{1,15})\.json$/;

// Same expression as MODEL_RE in src/pwa/routes.js (a test keeps them equal). Applied to "/" + path.
export const MODEL_RE = /(\/models?\/|weights|\.(bin|safetensors|gguf|onnx|task|tflite)$)/i;

// Section 11.2. Keys are lower-case extensions.
export const CONTENT_TYPES = Object.freeze({
  ".wasm": "application/wasm",
  ".js": "application/javascript",
  ".mjs": "application/javascript",
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".traineddata": "application/octet-stream",
  ".gz": "application/octet-stream",
  ".bin": "application/octet-stream",
});

// TEST ONLY keys: every key whose seed is in this repo. The first two are derived in test/fixtures/release_build/keys.mjs
// from these labels, the rest are test/fixtures/release/keys.json (a test keeps the list complete). Only public data
// lives here. A release must never pin one of these.
export const FIXTURE_KEYS = Object.freeze([
  { label: "pocagi TEST ONLY release fixture key 1", keyId: "a11411e01f8a59b1" },
  { label: "pocagi TEST ONLY rotation fixture key 1", keyId: "b129c437554b4267" },
  { label: "pocagi TEST ONLY fixture key: release A", keyId: "0714aa379a5c8787" },
  { label: "pocagi TEST ONLY fixture key: release B", keyId: "b0a15b16f3702bf4" },
  { label: "pocagi TEST ONLY fixture key: release C", keyId: "a0ebb88c8bbc9692" },
  { label: "pocagi TEST ONLY fixture key: rotation A", keyId: "40dcdb663ea2c6b2" },
  { label: "pocagi TEST ONLY fixture key: share author", keyId: "f2c544285d2f710d" },
]);
export const fixtureKeyIds = () => new Set(FIXTURE_KEYS.map((k) => k.keyId));

export class UsageError extends Error {}
const fail = (msg) => { throw new Error(msg); };
const enc = new TextEncoder();
const sha256hex = (b) => createHash("sha256").update(b).digest("hex");

// ---- signed bytes (section 4.2) ------------------------------------------------------------------------------
const withoutSig = (m) => { const { sig: _s, ...rest } = m; return rest; };
export const signedBytesOf = (m) => enc.encode(DOMAIN_RELEASE + canon(withoutSig(m)));
export const manifestHash = (m) => sha256hex(signedBytesOf(m));
export const announceBytesOf = (msg) => enc.encode(DOMAIN_LATEST + canon(withoutSig(msg)));

// ---- paths and types -----------------------------------------------------------------------------------------
export function contentTypeFor(p) {
  const ext = path.posix.extname(p).toLowerCase();
  const t = Object.hasOwn(CONTENT_TYPES, ext) ? CONTENT_TYPES[ext] : undefined;
  if (!t) fail(`unknown file extension "${ext}" for ${p}: add it to the content-type table (spec 11.2) or remove the file`);
  return t;
}

export function checkPath(p) {
  if (typeof p !== "string" || !p) fail("empty path");
  if (p.length > MAX_PATH) fail(`path too long (${p.length} > ${MAX_PATH}): ${p}`);
  if (!/^[\x21-\x7e]+$/.test(p)) fail(`path is not printable ASCII without spaces: ${JSON.stringify(p)}`);
  if (p.normalize("NFC") !== p) fail(`path is not NFC: ${p}`);
  if (/[?#\\]/.test(p)) fail(`path has ? # or backslash: ${p}`);
  if (p.startsWith("/")) fail(`path is absolute: ${p}`);
  for (const seg of p.split("/")) {
    if (seg === "" ) fail(`path has an empty segment: ${p}`);
    if (seg === "." || seg === "..") fail(`path has a . or .. segment: ${p}`);
  }
  if (p.split("/")[0] === RELEASE_DIR) fail(`${p}: release/ holds the published manifest and chunks, never release files`);
  if (p.split("/").pop().toLowerCase() === "sw.js") fail(`${p}: the service worker is never a release file (spec 10.9)`);
  if (MODEL_RE.test("/" + p)) fail(`${p}: model and weight paths are never release files (spec D3)`);
  contentTypeFor(p);
}

const IGNORED_NAMES = new Set([".DS_Store"]);

/** Every regular file under dir, relative POSIX paths. Root sw.js (spec 4.3) and release/ are skipped; symlinks fail. */
export function listFiles(dir) {
  const out = [];
  const walk = (abs, rel) => {
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (IGNORED_NAMES.has(ent.name)) continue;
      if (ent.isSymbolicLink()) fail(`symlink in the build tree: ${r}`);
      if (ent.isDirectory()) { if (r !== RELEASE_DIR) walk(path.join(abs, ent.name), r); }
      else if (ent.isFile()) { if (r !== "sw.js") out.push(r); }
      else fail(`not a regular file: ${r}`);
    }
  };
  walk(dir, "");
  return out;
}

// ---- the service worker (spec 4.3) ---------------------------------------------------------------------------
// The kill switch is copied over sw.js on purpose (src/pwa/sw.js): check-publish lets exactly those bytes through.
const KILL_SWITCH = new URL("../src/pwa/sw_kill.js", import.meta.url);

/** <dir>/sw.js as bytes, or null when there is none. */
function workerBytes(dir) {
  const file = path.join(dir, "sw.js");
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st) return null;
  if (!st.isFile()) fail(`${file} is not a regular file`);
  return fs.readFileSync(file);
}

/**
 * Problems between <dir>/sw.js and the manifest's sw.sha256; empty means they agree. `required`: a tree with a sw.js
 * must have the field (new signatures and deploys). Without it a manifest from before the field passes.
 */
export function checkWorkerHash(dir, m, { required = false } = {}) {
  const bytes = workerBytes(dir);
  if (m.sw === undefined) return required && bytes ? ["sw.js: the manifest has no sw.sha256, build it again"] : [];
  if (!bytes) return ["sw.js: missing, the manifest records its hash"];
  const got = sha256hex(bytes);
  return got === m.sw?.sha256 ? [] : [`sw.js: sha256 ${got}, manifest says ${m.sw?.sha256}`];
}

// ---- keys.json -----------------------------------------------------------------------------------------------
export async function loadKeys(file, { allowFixture = false, needRotation = true } = {}) {
  let j;
  try { j = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { fail(`cannot read keys file ${file}: ${e.message}`); }
  if (!j || !Array.isArray(j.keys) || !j.keys.length) fail(`${file}: "keys" must be a non-empty array`);
  const fx = fixtureKeyIds();
  const seen = new Set();
  for (const k of j.keys) {
    if (!k || !/^[0-9a-f]{16}$/.test(k.keyId) || !/^[0-9a-f]{64}$/.test(k.pk)) fail(`${file}: malformed key entry`);
    if (k.role !== "release" && k.role !== "rotation") fail(`${file}: bad role ${k.role}`);
    if (k.keyId !== await peerId(k.pk)) fail(`${file}: keyId ${k.keyId} is not sha256(pk)[..8]`);
    if (seen.has(k.keyId)) fail(`${file}: duplicate keyId ${k.keyId}`);
    seen.add(k.keyId);
    if (!allowFixture && (fx.has(k.keyId) || k.fixture === true)) fail(`${file}: key ${k.keyId} is a TEST ONLY fixture key and must never be pinned for a release`);
  }
  if (!j.keys.some((k) => k.role === "release")) fail(`${file}: no release key`);
  if (needRotation && !j.keys.some((k) => k.role === "rotation")) fail(`${file}: no rotation key`);
  if (j.minBuild !== undefined && !/^\d{14}$/.test(j.minBuild)) fail(`${file}: minBuild must be 14 digits`);
  const past = j.pastRotationKeys ?? [];
  if (!Array.isArray(past)) fail(`${file}: pastRotationKeys must be an array`);
  for (const k of past) {
    if (!k || !/^[0-9a-f]{16}$/.test(k.keyId) || !/^[0-9a-f]{64}$/.test(k.pk) || k.keyId !== await peerId(k.pk)) fail(`${file}: malformed pastRotationKeys entry`);
    if (seen.has(k.keyId)) fail(`${file}: past rotation key ${k.keyId} is still pinned or listed twice`);
    seen.add(k.keyId);
    if (!allowFixture && (fx.has(k.keyId) || k.fixture === true)) fail(`${file}: key ${k.keyId} is a TEST ONLY fixture key and must never be used for a release`);
  }
  return {
    keys: j.keys.map(({ keyId, pk, role }) => ({ keyId, pk, role })),
    minBuild: j.minBuild,
    pastRotationKeys: past.map(({ keyId, pk }) => ({ keyId, pk, role: "rotation" })),
  };
}

function pickReleaseKey(keys, keyId) {
  const rel = keys.keys.filter((k) => k.role === "release");
  if (keyId) {
    const k = rel.find((x) => x.keyId === keyId);
    if (!k) fail(`key ${keyId} is not a pinned release key`);
    return k;
  }
  if (rel.length !== 1) fail(`${rel.length} release keys are pinned: choose one with --key-id`);
  return rel[0];
}

// ---- build ---------------------------------------------------------------------------------------------------
const stampIso = (s) => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(8, 10)}:${s.slice(10, 12)}:${s.slice(12, 14)}Z`;
export const nowStamp = (d = new Date()) => d.toISOString().replace(/[-:T]/g, "").slice(0, 14);

/** size, sha256 and chunk hashes of bytes already in memory (the same answer hashFile gives for a file). */
function hashBytes(b) {
  const chunks = [];
  for (let at = 0; at < b.length; at += CHUNK_SIZE) chunks.push(sha256hex(b.subarray(at, at + CHUNK_SIZE)));
  return { size: b.length, sha256: sha256hex(b), chunks };
}

function hashFile(abs) {
  const fd = fs.openSync(abs, "r");
  try {
    const whole = createHash("sha256");
    const chunks = [];
    const buf = Buffer.allocUnsafe(CHUNK_SIZE);
    let size = 0;
    for (;;) {
      let n = 0;
      while (n < CHUNK_SIZE) {
        const r = fs.readSync(fd, buf, n, CHUNK_SIZE - n, null);
        if (r === 0) break;
        n += r;
      }
      if (n === 0) break;
      const piece = buf.subarray(0, n);
      whole.update(piece);
      chunks.push(sha256hex(piece));
      size += n;
      if (n < CHUNK_SIZE) break;
    }
    return { size, sha256: whole.digest("hex"), chunks };
  } finally { fs.closeSync(fd); }
}

/** Unsigned manifest object. `files` (relative paths) overrides the directory walk (used to test the checks). */
export async function buildManifest(dir, { keysFile, keyId, build, prev = null, createdAt, files, allowFixture = false } = {}) {
  if (!fs.statSync(dir).isDirectory()) fail(`${dir} is not a directory`);
  const keys = await loadKeys(keysFile, { allowFixture, needRotation: false });
  const key = pickReleaseKey(keys, keyId);
  build = build ?? nowStamp();
  if (!/^\d{14}$/.test(build)) fail("build must be 14 digits");
  if (prev !== null && (!/^\d{14}$/.test(prev) || !(Number(prev) < Number(build)))) fail("prev must be 14 digits and less than build");
  createdAt = createdAt ?? stampIso(build);
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(createdAt)) fail("createdAt must be RFC 3339 UTC like 2026-12-23T12:00:00Z");

  const list = [...new Set(files ?? listFiles(dir))];
  if (!list.length) fail("no files to release");
  if (list.length > MAX_FILES) fail(`too many files: ${list.length} > ${MAX_FILES}`);
  for (const p of list) checkPath(p);
  list.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  let total = 0;
  const out = list.map((p) => {
    const h = hashFile(path.join(dir, ...p.split("/")));
    total += h.size;
    return { path: p, size: h.size, type: contentTypeFor(p), sha256: h.sha256, chunks: h.chunks };
  });
  if (total > MAX_TOTAL) fail(`total size ${total} exceeds ${MAX_TOTAL}`);
  const m = { schema: SCHEMA, build, prev, createdAt, chunkSize: CHUNK_SIZE, keyId: key.keyId, files: out };
  const worker = workerBytes(dir);
  if (worker) {
    if (hasPlaceholder(worker.toString("utf8"))) fail("sw.js still holds a pin placeholder: run `pins` first, the manifest records the hash of the final sw.js");
    m.sw = { sha256: sha256hex(worker) };
  }
  return m;
}

/** Canonical JSON text of a manifest (with sig if present), newline terminated. */
export const manifestText = (m) => canon(m) + "\n";

// ---- what `sign` re-checks ------------------------------------------------------------------------------------
const MAX_AHEAD_MS = 48 * 3600 * 1000; // build.sh stamps local time, so a stamp can read some hours ahead of UTC

/**
 * Problems with signing `m` for the tree in `dir`; empty means go. The manifest may come from another (build) machine,
 * so nothing in it is taken on trust: files, paths and types are re-derived and the stamp must be the one the tree has.
 */
export async function checkBeforeSign(dir, m, { now = Date.now() } = {}) {
  const errs = [...(await verifyDir(dir, m)), ...checkWorkerHash(dir, m, { required: true })];
  if (!/^\d{14}$/.test(m.build ?? "")) return [...errs, "build must be 14 digits"];
  const at = Date.parse(stampIso(m.build));
  if (!Number.isFinite(at) || new Date(at).toISOString().replace(/\D/g, "").slice(0, 14) !== m.build) errs.push(`build ${m.build} is not a date`);
  else if (at > now + MAX_AHEAD_MS) errs.push(`build ${m.build} is in the future`);
  if (m.prev !== null && !(/^\d{14}$/.test(m.prev ?? "") && Number(m.prev) < Number(m.build))) errs.push("prev must be null or an older stamp");
  if (!Array.isArray(m.files) || !m.files.length || m.files.length > MAX_FILES) errs.push("file count");
  else if (m.files.reduce((n, f) => n + f.size, 0) > MAX_TOTAL) errs.push("total size");
  const read = (name) => { try { return fs.readFileSync(path.join(dir, name), "utf8"); } catch { return null; } };
  const index = read("index.html");
  if (index === null || !m.files?.some((f) => f.path === "index.html")) errs.push("no index.html");
  else {
    const stamps = new Set([...index.matchAll(/[?&]v=(\d{14})/g)].map((x) => x[1]));
    if (stamps.size !== 1 || !stamps.has(m.build)) errs.push(`index.html is stamped ${[...stamps].join(", ") || "not at all"}, the manifest says ${m.build}`);
  }
  const sw = read("sw.js");
  if (sw !== null && !sw.includes(m.build)) errs.push(`sw.js is not stamped ${m.build}`);
  return errs;
}

// ---- seeds ---------------------------------------------------------------------------------------------------
const SEED_RE = /^[0-9a-fA-F]{64}$/;

/** True inside a test run (node --test, or POCAGI_NO_KEYCHAIN=1), where the Keychain must not be read. */
export const keychainBlocked = (env = process.env) => Boolean(env.NODE_TEST_CONTEXT) || env.POCAGI_NO_KEYCHAIN === "1";

/**
 * Seed hex, or null when no source is available. Order: macOS Keychain, stdin (only with seedStdin), env var named by
 * seedEnv. Seeds are never taken from a file or an argument. `deps` is for tests.
 */
export function readSeed({ seedStdin = false, seedEnv, keychain = true, service = KEYCHAIN_SERVICE } = {}, deps = {}) {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const run = deps.run ?? ((cmd, args) => spawnSync(cmd, args, { encoding: "utf8" }));
  const readStdin = deps.readStdin ?? (() => fs.readFileSync(0, "utf8"));
  const clean = (s, from) => {
    const t = String(s).trim();
    if (!SEED_RE.test(t)) fail(`seed from ${from} is not 64 hex characters`);
    return t.toLowerCase();
  };
  // Never the real release key inside a test run: the Keychain item exists only on the release Mac, and a test that
  // starts this CLI without --no-keychain would otherwise pick it up there. node --test sets NODE_TEST_CONTEXT and
  // passes it to every child; Playwright's config sets POCAGI_NO_KEYCHAIN.
  if (keychain && platform === "darwin" && !keychainBlocked(env)) {
    const r = run("security", ["find-generic-password", "-s", service, "-a", "release", "-w"]);
    if (r && r.status === 0 && r.stdout && r.stdout.trim()) return clean(r.stdout, "the Keychain");
  }
  if (seedStdin) {
    const s = readStdin();
    if (s && s.trim()) return clean(s, "stdin");
  }
  if (seedEnv) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(seedEnv)) fail("--seed-env needs a variable name");
    const v = env[seedEnv];
    if (v && v.trim()) return clean(v, `$${seedEnv}`);
  }
  return null;
}

// ---- sign ----------------------------------------------------------------------------------------------------
export async function pinnedFor(seed, keys, expectKeyId, what) {
  const pk = await publicKeyHex(seed);
  const keyId = await peerId(pk);
  const pinned = keys.keys.find((k) => k.keyId === keyId && k.pk === pk && k.role === "release");
  if (!pinned) fail(`refusing to sign ${what}: the public key ${keyId} is not pinned as a release key in the keys file`);
  if (expectKeyId !== undefined && expectKeyId !== keyId) fail(`refusing to sign ${what}: it names key ${expectKeyId}, the seed is key ${keyId}`);
  return pinned;
}

/** Signed manifest. Verifies its own output against the pinned pk before returning. */
export async function signManifest(unsigned, seed, keys) {
  if (unsigned.schema !== SCHEMA) fail("not a pocagi.release/v1 manifest");
  if ("sig" in unsigned) fail("manifest is already signed");
  const pinned = await pinnedFor(seed, keys, unsigned.keyId, "the manifest");
  const sig = await signBytes(signedBytesOf(unsigned), seed);
  const signed = { ...unsigned, sig };
  if (!(await verifyBytes(signedBytesOf(signed), pinned.pk, sig))) fail("internal error: own signature does not verify");
  return signed;
}

export async function signAnnouncement(signed, seed, keys, ts = Math.floor(Date.now() / 1000)) {
  if (typeof signed.sig !== "string") fail("announce needs a signed manifest");
  const pinned = await pinnedFor(seed, keys, signed.keyId, "the announcement");
  if (!(await verifyBytes(signedBytesOf(signed), pinned.pk, signed.sig))) fail("the manifest's signature does not verify");
  const body = { schema: "pocagi.latest/v1", build: signed.build, manifestHash: manifestHash(signed), keyId: signed.keyId, ts };
  const sig = await signBytes(announceBytesOf(body), seed);
  if (!(await verifyBytes(announceBytesOf({ ...body, sig }), pinned.pk, sig))) fail("internal error: own signature does not verify");
  return { ...body, sig };
}

// ---- verify --------------------------------------------------------------------------------------------------
/** null, or why the manifest's signature is not one by a pinned release key. */
export async function checkSignature(m, keys) {
  const k = keys.keys.find((x) => x.keyId === m.keyId && x.role === "release");
  if (!k) return `keyId ${m.keyId} is not a pinned release key`;
  if (typeof m.sig !== "string" || !(await verifyBytes(signedBytesOf(m), k.pk, m.sig))) return "signature does not verify";
  return null;
}

/** `hashOf(path)` -> {size, sha256, chunks} or null when absent; `present` is every path there is. */
async function verifyTree(m, keys, hashOf, present) {
  const errs = [];
  if (m.schema !== SCHEMA) return [`schema is ${m.schema}`];
  if (m.chunkSize !== CHUNK_SIZE) errs.push(`chunkSize ${m.chunkSize}`);
  if (keys) {
    const bad = await checkSignature(m, keys);
    if (bad) errs.push(bad);
  }
  const files = Array.isArray(m.files) ? m.files : [];
  const paths = files.map((f) => f.path);
  if (paths.some((p, i) => i && !(paths[i - 1] < p))) errs.push("files are not sorted by path or have a duplicate");
  for (const f of files) {
    try { checkPath(f.path); if (f.type !== contentTypeFor(f.path)) errs.push(`${f.path}: type ${f.type}`); } catch (e) { errs.push(e.message); continue; }
    const h = hashOf(f.path); // only ever a path checkPath accepted
    if (!h) { errs.push(`${f.path}: missing`); continue; }
    if (h.size !== f.size) errs.push(`${f.path}: size ${h.size}, manifest says ${f.size}`);
    if (h.sha256 !== f.sha256) errs.push(`${f.path}: sha256 differs`);
    if (!Array.isArray(f.chunks) || f.chunks.length !== h.chunks.length) errs.push(`${f.path}: chunk count`);
    else f.chunks.forEach((c, i) => { if (c !== h.chunks[i]) errs.push(`${f.path}: chunk ${i} differs`); });
  }
  const listed = new Set(paths);
  for (const p of present()) if (!listed.has(p)) errs.push(`${p}: in the directory but not in the manifest`);
  return errs;
}

/** List of problems; empty means the directory matches the manifest. `keys` (optional) also checks the signature. */
export async function verifyDir(dir, m, keys) {
  return verifyTree(m, keys, (p) => {
    const abs = path.join(dir, ...p.split("/"));
    return fs.existsSync(abs) ? hashFile(abs) : null;
  }, () => listFiles(dir));
}

/** verifyDir for a Map<path, bytes>: nothing is written anywhere. */
export async function verifyFiles(files, m, keys) {
  return verifyTree(m, keys, (p) => (files.has(p) ? hashBytes(files.get(p)) : null), () => [...files.keys()]);
}

// ---- publish (R4-06) -----------------------------------------------------------------------------------------
const readJson = (file, what) => {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { fail(`cannot read ${what} ${file}: ${e.message}`); }
};

/** Problem with a `pocagi.latest/v1` announcement for the signed manifest `m`, or null. */
export async function checkAnnouncement(a, m, keys) {
  const k = keys.keys.find((x) => x.keyId === a?.keyId && x.role === "release");
  if (a?.schema !== "pocagi.latest/v1" || !k || typeof a.sig !== "string") return "latest.json is not an announcement by a pinned release key";
  if (!(await verifyBytes(announceBytesOf(a), k.pk, a.sig))) return "latest.json: signature does not verify";
  if (a.build !== m.build || a.manifestHash !== manifestHash(m)) return `latest.json announces build ${a.build}, not this manifest`;
  return null;
}

/** Names of the revoke and rotation records in `dir`, each verified against the pins, in seq order. */
async function checkRecords(dir, keys) {
  if (!dir || !fs.existsSync(dir)) return [];
  const names = fs.readdirSync(dir).filter((n) => RECORD_RE.test(n)).sort((a, b) => Number(RECORD_RE.exec(a)[2]) - Number(RECORD_RE.exec(b)[2]));
  let state = newTrustState({ pinned: keys.keys });
  for (const name of names) {
    const [, kind, seq] = RECORD_RE.exec(name);
    const rec = readJson(path.join(dir, name), "record");
    if (rec.schema !== `pocagi.${kind}/v1` || rec.seq !== Number(seq)) fail(`${name}: schema or seq does not match the file name`);
    const r = await applyTrust(state, rec);
    if (!r.ok) fail(`${name}: ${r.reason}${r.detail ? ` (${r.detail})` : ""}`);
    state = r.state;
  }
  return names;
}

/**
 * {builds, keys} of every revoke record in `dir` and `dir`/past, each verified against a pinned or past rotation key.
 * A record that does not verify is an error: a revoke is never dropped silently. No replay check: this is a union, and
 * seq starts again after a rotation-key change.
 */
export async function loadRevoked(dir, keys) {
  const builds = new Set(), revokedKeys = new Map();
  const state = newTrustState({ pinned: [...keys.keys, ...(keys.pastRotationKeys ?? [])] });
  for (const d of dir ? [dir, path.join(dir, "past")] : []) {
    if (!fs.existsSync(d)) continue;
    for (const name of fs.readdirSync(d).sort()) {
      const m = RECORD_RE.exec(name);
      if (!m || m[1] !== "revoke") continue;
      const file = path.join(d, name);
      const rec = readJson(file, "record");
      if (rec.seq !== Number(m[2])) fail(`${file}: seq does not match the file name`);
      const v = await verifyRevoke(rec, state);
      if (!v.ok) fail(`${file}: ${v.reason}${v.detail ? ` (${v.detail})` : ""}${v.reason === "unknown-key" ? ": if the rotation key was replaced, list the old one in pastRotationKeys" : ""}`);
      for (const b of rec.builds) builds.add(b);
      for (const k of rec.keys) {
        const e = k.validUntilBuild ? { keyId: k.keyId, validUntilBuild: k.validUntilBuild } : { keyId: k.keyId };
        revokedKeys.set(`${e.keyId}/${e.validUntilBuild ?? ""}`, e);
      }
    }
  }
  return { builds: [...builds].sort(), keys: [...revokedKeys.keys()].sort().map((k) => revokedKeys.get(k)) };
}

// The literal the pin step writes for __REVOKED__ (no entry contains "]").
const REVOKED_RE = /\{"builds":\[[^\]]*\],"keys":\[[^\]]*\]\}/;

/** A published revoke record that sw.js was not stamped with means sw.js was pinned before the record existed. */
async function checkStamp(swText, rel, keys) {
  const found = REVOKED_RE.exec(swText);
  if (!found) return;
  const stamped = JSON.parse(found[0]);
  const have = new Set([...stamped.builds, ...stamped.keys.map((k) => canon(k))]);
  const want = await loadRevoked(rel, keys);
  if ([...want.builds, ...want.keys.map((k) => canon(k))].some((x) => !have.has(x))) fail("sw.js REVOKED does not cover the published revoke records: run the pin step again on a fresh sw.js, then build, sign and publish again");
}

/** Writes <dir>/release/ from a signed manifest that matches <dir>. Nothing is written unless everything verifies. */
export async function publishRelease(dir, { manifestFile, latestFile, keys, recordsDir }) {
  const m = readJson(manifestFile, "manifest");
  const errs = [...(await verifyDir(dir, m, keys)), ...checkWorkerHash(dir, m, { required: true })];
  if (errs.length) fail(`refusing to publish: ${errs.join("; ")}`);
  if (!/^\d{14}$/.test(m.build ?? "")) fail("manifest build must be 14 digits");
  if (keys.minBuild && Number(m.build) < Number(keys.minBuild)) fail(`build ${m.build} is below minBuild ${keys.minBuild}`);
  const bad = await checkAnnouncement(readJson(latestFile, "announcement"), m, keys);
  if (bad) fail(`refusing to publish: ${bad}`);
  const records = await checkRecords(recordsDir, keys);

  const out = path.join(dir, RELEASE_DIR);
  fs.rmSync(out, { recursive: true, force: true }); // generated: an older build's files must not ride along
  fs.mkdirSync(path.join(out, "chunk"), { recursive: true });
  const done = new Set();
  for (const f of m.files) {
    const bytes = fs.readFileSync(path.join(dir, ...f.path.split("/")));
    f.chunks.forEach((h, i) => {
      if (done.has(h)) return;
      done.add(h);
      fs.writeFileSync(path.join(out, "chunk", h), bytes.subarray(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE));
    });
  }
  for (const name of records) fs.copyFileSync(path.join(recordsDir, name), path.join(out, name));
  fs.copyFileSync(manifestFile, path.join(out, `manifest-${m.build}.json`));
  fs.copyFileSync(latestFile, path.join(out, "latest.json"));
  return { build: m.build, chunks: done.size, records };
}

/** The key entries the pin step wrote into a bundle, [] for an unpinned one. */
export function pinsIn(text) {
  const out = new Map();
  for (const [, keyId, pk, role] of text.matchAll(/\{"keyId":"([0-9a-f]{16})","pk":"([0-9a-f]{64})","role":"(release|rotation)"\}/g)) out.set(keyId, { keyId, pk, role });
  return [...out.values()];
}

/** Deploy gate. `{pinned:false}` when sw.js carries no pins; throws when a pinned build is not fully published. */
export async function checkPublished(dir, build) {
  if (!/^\d{14}$/.test(build ?? "")) fail("--build must be 14 digits");
  const sw = path.join(dir, "sw.js");
  const pins = fs.existsSync(sw) ? pinsIn(fs.readFileSync(sw, "utf8")) : [];
  const rel = path.join(dir, RELEASE_DIR);
  const manifestFile = path.join(rel, `manifest-${build}.json`);
  if (!pins.length) {
    // Losing the pins must not be a way past the hash: a published manifest that records sw.js still holds it to that.
    const published = fs.existsSync(manifestFile) ? readJson(manifestFile, "manifest") : {};
    if (published.sw !== undefined && !workerBytes(dir)?.equals(fs.readFileSync(KILL_SWITCH))) {
      const errs = checkWorkerHash(dir, published);
      if (errs.length) fail(`${dir} does not match its signed manifest: ${errs.join("; ")}`);
    }
    return { pinned: false };
  }
  const keys = { keys: pins };
  if (!fs.existsSync(manifestFile)) fail(`sw.js is pinned but ${manifestFile} is missing: sign and publish build ${build} first (scripts/release_hook.sh)`);
  const m = readJson(manifestFile, "manifest");
  if (m.build !== build) fail(`${manifestFile} is for build ${m.build}`);
  const errs = [...(await verifyDir(dir, m, keys)), ...checkWorkerHash(dir, m, { required: true })];
  if (errs.length) fail(`${dir} does not match its signed manifest: ${errs.join("; ")}`);
  const bad = await checkAnnouncement(readJson(path.join(rel, "latest.json"), "announcement"), m, keys);
  if (bad) fail(bad);
  for (const h of new Set(m.files.flatMap((f) => f.chunks))) {
    const c = path.join(rel, "chunk", h);
    if (!fs.existsSync(c) || sha256hex(fs.readFileSync(c)) !== h) fail(`chunk ${h} is missing or wrong under ${rel}/chunk`);
  }
  await checkRecords(rel, keys);
  await checkStamp(fs.readFileSync(sw, "utf8"), rel, keys);
  return { pinned: true };
}

// ---- pin substitution ----------------------------------------------------------------------------------------
export const PIN_PLACEHOLDER = "__PINNED_KEYS__";
export const MIN_PLACEHOLDER = "__MIN_BUILD__";
export const REVOKED_PLACEHOLDER = "__REVOKED__";
const PLACEHOLDERS = [PIN_PLACEHOLDER, MIN_PLACEHOLDER, REVOKED_PLACEHOLDER];
const hasPlaceholder = (text) => PLACEHOLDERS.some((p) => text.includes(p));

/** Returns the text with placeholders replaced; text with no placeholder is returned unchanged. */
export function substitutePins(text, keys, minBuild, revoked = { builds: [], keys: [] }) {
  if (!hasPlaceholder(text)) return text;
  if (!keys) fail("placeholders present but no pinned keys");
  if (text.includes(MIN_PLACEHOLDER) && !/^\d{14}$/.test(minBuild ?? "")) fail("__MIN_BUILD__ present but no minBuild (keys.json or --min-build)");
  const lit = JSON.stringify(keys.keys.map(({ keyId, pk, role }) => ({ keyId, pk, role })));
  const out = text.split(PIN_PLACEHOLDER).join(lit).split(MIN_PLACEHOLDER).join(minBuild ?? "")
    .split(REVOKED_PLACEHOLDER).join(JSON.stringify({ builds: revoked.builds, keys: revoked.keys }));
  if (hasPlaceholder(out)) fail("placeholder left after substitution");
  return out;
}

// ---- CLI -----------------------------------------------------------------------------------------------------
export function parseArgs(argv, spec) {
  const pos = [], opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { pos.push(a); continue; }
    const name = a.slice(2);
    if (!(name in spec)) throw new UsageError(`unknown option ${a}`);
    if (spec[name] === "bool") opt[name] = true;
    else { if (i + 1 >= argv.length) throw new UsageError(`${a} needs a value`); opt[name] = argv[++i]; }
  }
  return { pos, opt };
}
export const SEED_OPTS = { "seed-stdin": "bool", "seed-env": "str", "no-keychain": "bool", "keychain-service": "str" };
export const seedOptsOf = (o) => ({ seedStdin: !!o["seed-stdin"], seedEnv: o["seed-env"], keychain: !o["no-keychain"], service: o["keychain-service"] ?? KEYCHAIN_SERVICE });
const KEYS_DEFAULT = "release/keys.json";
const write = (file, text) => { fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true }); fs.writeFileSync(file, text); };

export async function main(argv, io = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) }) {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "build": {
      const { pos, opt } = parseArgs(rest, { keys: "str", build: "str", prev: "str", "created-at": "str", "key-id": "str", files: "str", out: "str", bytes: "bool" });
      if (pos.length !== 1) throw new UsageError("build <dir>");
      const files = opt.files ? fs.readFileSync(opt.files, "utf8").split("\n").map((s) => s.trim()).filter(Boolean) : undefined;
      const m = await buildManifest(pos[0], { keysFile: opt.keys ?? KEYS_DEFAULT, keyId: opt["key-id"], build: opt.build, prev: opt.prev ?? null, createdAt: opt["created-at"], files });
      const outFile = opt.out ?? "manifest.unsigned.json";
      write(outFile, manifestText(m));
      io.out(`wrote ${outFile}: build ${m.build}, ${m.files.length} files, ${m.files.reduce((n, f) => n + f.chunks.length, 0)} chunks\n`);
      io.out(`manifestHash ${manifestHash(m)}\n`);
      if (opt.bytes) io.out(`signedBytes ${toHex(signedBytesOf(m))}\n`);
      return 0;
    }
    case "sign": {
      const { pos, opt } = parseArgs(rest, { keys: "str", out: "str", dir: "str", ...SEED_OPTS });
      if (pos.length !== 1) throw new UsageError("sign <manifest.unsigned.json> --dir <dir>");
      const keys = await loadKeys(opt.keys ?? KEYS_DEFAULT);
      if (!opt.dir) throw new UsageError("sign needs --dir <dir>: the build tree the manifest describes");
      const unsigned = JSON.parse(fs.readFileSync(pos[0], "utf8"));
      const errs = await checkBeforeSign(opt.dir, unsigned);
      if (errs.length) fail(`refusing to sign: ${errs.join("; ")}`);
      // what is about to be signed, for the key holder to read (compare the sw.js hash with a rebuild)
      for (const f of unsigned.files) io.out(`${f.sha256}  ${f.size}  ${f.path}\n`);
      const swFile = path.join(opt.dir, "sw.js");
      if (fs.existsSync(swFile)) io.out(`${sha256hex(fs.readFileSync(swFile))}  ${fs.statSync(swFile).size}  sw.js (recorded as sw.sha256)\n`);
      const seed = readSeed(seedOptsOf(opt));
      if (!seed) { io.err("no signing seed: use the macOS Keychain item, --seed-stdin, or --seed-env NAME\n"); return EXIT_NO_SEED; }
      const signed = await signManifest(unsigned, seed, keys);
      const outFile = opt.out ?? path.join(path.dirname(pos[0]), `manifest-${signed.build}.json`);
      write(outFile, manifestText(signed));
      io.out(`wrote ${outFile}\nmanifestHash ${manifestHash(signed)}\n`);
      return 0;
    }
    case "verify": {
      const { pos, opt } = parseArgs(rest, { keys: "str" });
      if (pos.length !== 2) throw new UsageError("verify <dir> <manifest.json>");
      const keys = opt.keys ? await loadKeys(opt.keys, { allowFixture: true }) : undefined;
      const m = JSON.parse(fs.readFileSync(pos[1], "utf8"));
      const errs = [...(await verifyDir(pos[0], m, keys)), ...checkWorkerHash(pos[0], m)];
      if (errs.length) { io.err(errs.map((e) => `FAIL ${e}\n`).join("")); return 1; }
      io.out("ok\n");
      return 0;
    }
    case "announce": {
      const { pos, opt } = parseArgs(rest, { keys: "str", out: "str", ts: "str", ...SEED_OPTS });
      if (pos.length !== 1) throw new UsageError("announce <manifest.json>");
      const keys = await loadKeys(opt.keys ?? KEYS_DEFAULT);
      const signed = JSON.parse(fs.readFileSync(pos[0], "utf8"));
      const seed = readSeed(seedOptsOf(opt));
      if (!seed) { io.err("no signing seed: use the macOS Keychain item, --seed-stdin, or --seed-env NAME\n"); return EXIT_NO_SEED; }
      const ts = opt.ts !== undefined ? Number(opt.ts) : undefined;
      if (opt.ts !== undefined && !Number.isInteger(ts)) throw new UsageError("--ts must be an integer");
      const text = canon(await signAnnouncement(signed, seed, keys, ts)) + "\n";
      if (opt.out) { write(opt.out, text); io.out(`wrote ${opt.out}\n`); } else io.out(text);
      return 0;
    }
    case "publish": {
      const { pos, opt } = parseArgs(rest, { keys: "str", manifest: "str", latest: "str", records: "str" });
      if (pos.length !== 1 || !opt.manifest || !opt.latest) throw new UsageError("publish <dir> --manifest FILE --latest FILE");
      const keysFile = opt.keys ?? KEYS_DEFAULT;
      const r = await publishRelease(pos[0], { manifestFile: opt.manifest, latestFile: opt.latest, keys: await loadKeys(keysFile), recordsDir: opt.records ?? path.dirname(keysFile) });
      io.out(`published build ${r.build} into ${path.join(pos[0], RELEASE_DIR)}/ (${r.chunks} chunks, ${r.records.length} records)\n`);
      return 0;
    }
    case "check-publish": {
      const { pos, opt } = parseArgs(rest, { build: "str" });
      if (pos.length !== 1 || !opt.build) throw new UsageError("check-publish <dir> --build STAMP");
      const r = await checkPublished(pos[0], opt.build);
      io.out(r.pinned ? `release files for build ${opt.build} are published\n` : `sw.js has no release pins: nothing to publish\n`);
      return 0;
    }
    case "pins": {
      const { opt } = parseArgs(rest, { file: "str", keys: "str", "min-build": "str", records: "str" });
      const file = opt.file ?? "web_demo/sw.js";
      const text = fs.readFileSync(file, "utf8");
      if (!hasPlaceholder(text)) { io.out(`no pin placeholders in ${file}\n`); return 0; }
      const keysFile = opt.keys ?? KEYS_DEFAULT;
      const keys = await loadKeys(keysFile);
      const recordsDir = opt.records ?? (process.env.POCAGI_RELEASE_RECORDS || path.dirname(keysFile));
      const revoked = text.includes(REVOKED_PLACEHOLDER) ? await loadRevoked(recordsDir, keys) : undefined;
      const out = substitutePins(text, keys, opt["min-build"] ?? keys.minBuild, revoked);
      fs.writeFileSync(file + ".tmp", out);
      fs.renameSync(file + ".tmp", file);
      io.out(`pinned ${keys.keys.length} keys into ${file}\n`);
      if (revoked) io.out(`stamped ${revoked.builds.length} revoked builds and ${revoked.keys.length} revoked keys\n`);
      return 0;
    }
    case "artifacts": return (await import("./artifact_manifest.mjs")).main(rest, io);
    default:
      throw new UsageError("usage: release_manifest.mjs build|sign|verify|announce|publish|check-publish|pins|artifacts ...");
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => {
    process.stderr.write(`ERROR: ${e.message}\n`);
    process.exit(e instanceof UsageError ? 2 : 1);
  });
}
