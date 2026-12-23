#!/usr/bin/env node
// Release tooling for `pocagi.release/v1` (specs/R0-release-v1.md sections 4-6, 11.2).
//
//   build <dir>  --keys release/keys.json [--build STAMP] [--prev STAMP] [--created-at ISO] [--key-id ID]
//                [--files LIST.txt] [--out manifest.unsigned.json] [--bytes]
//       Hash and chunk <dir> into an unsigned, deterministic manifest. No key needed. Prints the manifestHash-to-be.
//   sign <manifest.unsigned.json> --keys release/keys.json [--out FILE] [--seed-stdin] [--seed-env NAME]
//                [--no-keychain] [--keychain-service NAME]
//       Reads the seed (macOS Keychain, then stdin, then env var; never a file or an argument), signs, checks its own
//       output against the pinned public key, then writes the signed manifest. Exit 3 = no seed source available.
//   verify <dir> <manifest.json> [--keys release/keys.json]
//       Checks the signature (when --keys is given) and every file, size, chunk and type against the manifest.
//   announce <manifest.json> --keys release/keys.json [--ts UNIX] [--out FILE] + the seed options of `sign`
//       Signs a `pocagi.latest/v1` announcement for a signed manifest.
//   pins [--file web_demo/sw.js] [--keys release/keys.json]
//       Replaces __PINNED_KEYS__ (JSON array literal) and __MIN_BUILD__ (14 digits, put it inside quotes) in a bundle.
//       No placeholder present: no-op. Placeholder present and keys missing or invalid: error.
//
// keys.json is PUBLIC: {"keys":[{"keyId","pk","role":"release"|"rotation"}], "minBuild":"<14 digits>"}.
// A private key never lives in this repo. Fixture (TEST ONLY) key ids are refused by build, sign, announce and pins.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canon } from "../src/share/canon.js";
import { publicKeyHex, peerId, signBytes, verifyBytes, fromHex, toHex } from "../src/share/sign.js";

export const SCHEMA = "pocagi.release/v1";
export const CHUNK_SIZE = 262144;
export const MAX_FILES = 512;
export const MAX_TOTAL = 256 * 1024 * 1024;
export const MAX_PATH = 200;
export const DOMAIN_RELEASE = "pocagi.release.v1\0";
export const DOMAIN_LATEST = "pocagi.latest.v1\0";
export const KEYCHAIN_SERVICE = "pocagi-release-ed25519";
export const EXIT_NO_SEED = 3;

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
  if (p.split("/").pop().toLowerCase() === "sw.js") fail(`${p}: the service worker is never a release file (spec 10.9)`);
  if (MODEL_RE.test("/" + p)) fail(`${p}: model and weight paths are never release files (spec D3)`);
  contentTypeFor(p);
}

const IGNORED_NAMES = new Set([".DS_Store"]);

/** Every regular file under dir, relative POSIX paths. Root sw.js is skipped by design (spec 4.3); symlinks fail. */
export function listFiles(dir) {
  const out = [];
  const walk = (abs, rel) => {
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (IGNORED_NAMES.has(ent.name)) continue;
      if (ent.isSymbolicLink()) fail(`symlink in the build tree: ${r}`);
      if (ent.isDirectory()) walk(path.join(abs, ent.name), r);
      else if (ent.isFile()) { if (r !== "sw.js") out.push(r); }
      else fail(`not a regular file: ${r}`);
    }
  };
  walk(dir, "");
  return out;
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
  return { keys: j.keys.map(({ keyId, pk, role }) => ({ keyId, pk, role })), minBuild: j.minBuild };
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
  return { schema: SCHEMA, build, prev, createdAt, chunkSize: CHUNK_SIZE, keyId: key.keyId, files: out };
}

/** Canonical JSON text of a manifest (with sig if present), newline terminated. */
export const manifestText = (m) => canon(m) + "\n";

// ---- seeds ---------------------------------------------------------------------------------------------------
const SEED_RE = /^[0-9a-fA-F]{64}$/;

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
  if (keychain && platform === "darwin") {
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
async function pinnedFor(seed, keys, expectKeyId, what) {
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
/** List of problems; empty means the directory matches the manifest. `keys` (optional) also checks the signature. */
export async function verifyDir(dir, m, keys) {
  const errs = [];
  if (m.schema !== SCHEMA) return [`schema is ${m.schema}`];
  if (m.chunkSize !== CHUNK_SIZE) errs.push(`chunkSize ${m.chunkSize}`);
  if (keys) {
    const k = keys.keys.find((x) => x.keyId === m.keyId && x.role === "release");
    if (!k) errs.push(`keyId ${m.keyId} is not a pinned release key`);
    else if (typeof m.sig !== "string" || !(await verifyBytes(signedBytesOf(m), k.pk, m.sig))) errs.push("signature does not verify");
  }
  const files = Array.isArray(m.files) ? m.files : [];
  const paths = files.map((f) => f.path);
  if (paths.some((p, i) => i && !(paths[i - 1] < p))) errs.push("files are not sorted by path or have a duplicate");
  for (const f of files) {
    try { checkPath(f.path); if (f.type !== contentTypeFor(f.path)) errs.push(`${f.path}: type ${f.type}`); } catch (e) { errs.push(e.message); continue; }
    const abs = path.join(dir, ...f.path.split("/"));
    if (!fs.existsSync(abs)) { errs.push(`${f.path}: missing`); continue; }
    const h = hashFile(abs);
    if (h.size !== f.size) errs.push(`${f.path}: size ${h.size}, manifest says ${f.size}`);
    if (h.sha256 !== f.sha256) errs.push(`${f.path}: sha256 differs`);
    if (!Array.isArray(f.chunks) || f.chunks.length !== h.chunks.length) errs.push(`${f.path}: chunk count`);
    else f.chunks.forEach((c, i) => { if (c !== h.chunks[i]) errs.push(`${f.path}: chunk ${i} differs`); });
  }
  const listed = new Set(paths);
  for (const p of listFiles(dir)) if (!listed.has(p)) errs.push(`${p}: in the directory but not in the manifest`);
  return errs;
}

// ---- pin substitution ----------------------------------------------------------------------------------------
export const PIN_PLACEHOLDER = "__PINNED_KEYS__";
export const MIN_PLACEHOLDER = "__MIN_BUILD__";

/** Returns the text with placeholders replaced; text with no placeholder is returned unchanged. */
export function substitutePins(text, keys, minBuild) {
  if (!text.includes(PIN_PLACEHOLDER) && !text.includes(MIN_PLACEHOLDER)) return text;
  if (!keys) fail("placeholders present but no pinned keys");
  if (text.includes(MIN_PLACEHOLDER) && !/^\d{14}$/.test(minBuild ?? "")) fail("__MIN_BUILD__ present but no minBuild (keys.json or --min-build)");
  const lit = JSON.stringify(keys.keys.map(({ keyId, pk, role }) => ({ keyId, pk, role })));
  const out = text.split(PIN_PLACEHOLDER).join(lit).split(MIN_PLACEHOLDER).join(minBuild ?? "");
  if (out.includes(PIN_PLACEHOLDER) || out.includes(MIN_PLACEHOLDER)) fail("placeholder left after substitution");
  return out;
}

// ---- CLI -----------------------------------------------------------------------------------------------------
function parseArgs(argv, spec) {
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
const SEED_OPTS = { "seed-stdin": "bool", "seed-env": "str", "no-keychain": "bool", "keychain-service": "str" };
const seedOptsOf = (o) => ({ seedStdin: !!o["seed-stdin"], seedEnv: o["seed-env"], keychain: !o["no-keychain"], service: o["keychain-service"] ?? KEYCHAIN_SERVICE });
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
      const { pos, opt } = parseArgs(rest, { keys: "str", out: "str", ...SEED_OPTS });
      if (pos.length !== 1) throw new UsageError("sign <manifest.unsigned.json>");
      const keys = await loadKeys(opt.keys ?? KEYS_DEFAULT);
      const unsigned = JSON.parse(fs.readFileSync(pos[0], "utf8"));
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
      const errs = await verifyDir(pos[0], JSON.parse(fs.readFileSync(pos[1], "utf8")), keys);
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
    case "pins": {
      const { opt } = parseArgs(rest, { file: "str", keys: "str", "min-build": "str" });
      const file = opt.file ?? "web_demo/sw.js";
      const text = fs.readFileSync(file, "utf8");
      if (!text.includes(PIN_PLACEHOLDER) && !text.includes(MIN_PLACEHOLDER)) { io.out(`no pin placeholders in ${file}\n`); return 0; }
      const keys = await loadKeys(opt.keys ?? KEYS_DEFAULT);
      const out = substitutePins(text, keys, opt["min-build"] ?? keys.minBuild);
      fs.writeFileSync(file + ".tmp", out);
      fs.renameSync(file + ".tmp", file);
      io.out(`pinned ${keys.keys.length} keys into ${file}\n`);
      return 0;
    }
    default:
      throw new UsageError("usage: release_manifest.mjs build|sign|verify|announce|pins ...");
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => {
    process.stderr.write(`ERROR: ${e.message}\n`);
    process.exit(e instanceof UsageError ? 2 : 1);
  });
}
