// Pure verifier for `pocagi.release/v1` (specs/R0-release-v1.md sections 4 to 8). No DOM, no network, no storage:
// it runs in Node and in a service worker. Everything async only because WebCrypto hashing/Ed25519 are.
//
// Signed bytes of every record: DOMAIN[kind] || canon(record without sig). `canon`, `verifyBytes` and `signBytes`
// are the share primitives, used unchanged; only the domain prefix differs, so a share signature (domain
// `pocagi.share.v1\0`) can never verify as a release record (spec open question 11).
//
// Verifiers never throw on hostile input and never "repair": they return { ok:false, reason, detail }.
import { canon } from "../share/canon.js";
import { verifyBytes, signBytes, fromHex, toHex } from "../share/sign.js";

export const SCHEMA = "pocagi.release/v1";
export const DOMAINS = Object.freeze({
  release: "pocagi.release.v1\0",
  keyrot: "pocagi.keyrot.v1\0",
  revoke: "pocagi.revoke.v1\0",
  latest: "pocagi.latest.v1\0",
  artifacts: "pocagi.artifacts.v1\0", // companion and extension files, src/release/artifacts.js
});
export const LIMITS = Object.freeze({
  manifestBytes: 1024 * 1024,
  announceBytes: 1024,
  recordBytes: 4096,
  files: 512,
  totalSize: 256 * 1024 * 1024,
  path: 200,
  chunkSize: 262144,
  futureMs: 24 * 3600 * 1000,
  announceMaxAgeS: 30 * 24 * 3600,
});
export const CONTENT_TYPES = Object.freeze([
  "application/wasm", "application/javascript", "text/html; charset=utf-8", "text/css; charset=utf-8",
  "application/json", "application/manifest+json", "image/png", "image/x-icon",
  "font/woff2", "font/woff", "font/ttf", "font/otf",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/octet-stream",
]);
// Copy of MODEL_RE in src/pwa/routes.js (not importable: that file is service-worker code we must not edit here).
const MODEL_RE = /(\/models?\/|weights|\.(bin|safetensors|gguf|onnx|task|tflite)$)/i;

const enc = new TextEncoder();
const HEX64 = /^[0-9a-f]{64}$/, HEX128 = /^[0-9a-f]{128}$/, KEYID = /^[0-9a-f]{16}$/, STAMP = /^\d{14}$/;
const RFC3339 = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/;
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const fail = (reason, detail) => ({ ok: false, reason, detail });
const utf8len = (s) => enc.encode(s).length;

/** Parse "YYYYMMDDHHMMSS" as UTC ms, or null when it is not a real date. */
export function stampMs(s) {
  if (typeof s !== "string" || !STAMP.test(s)) return null;
  const [y, mo, d, h, mi, se] = [s.slice(0, 4), s.slice(4, 6), s.slice(6, 8), s.slice(8, 10), s.slice(10, 12), s.slice(12, 14)].map(Number);
  const t = Date.UTC(y, mo - 1, d, h, mi, se);
  const dt = new Date(t);
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d || dt.getUTCHours() !== h || dt.getUTCMinutes() !== mi || dt.getUTCSeconds() !== se) return null;
  return t;
}
/** Builds compare as integers; 14-digit strings compare the same lexicographically. */
const buildCmp = (a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0);
const nowMs = (now) => (now instanceof Date ? now.getTime() : typeof now === "number" ? now : Date.now());

export async function sha256Hex(bytes) {
  return toHex(new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes)));
}
/** keyId = first 8 bytes of sha256(pk), hex (same as peerId() in share/sign.js). */
export async function keyIdOf(pkHex) {
  return (await sha256Hex(fromHex(pkHex))).slice(0, 16);
}
/** Fail-closed check for a pin list (sw.js start-up): every keyId must match its pk. */
export async function checkPins(pins) {
  if (!Array.isArray(pins) || !pins.length) return fail("bad-pins", "empty");
  for (const p of pins) {
    if (!isObj(p) || !HEX64.test(p.pk ?? "") || !KEYID.test(p.keyId ?? "") || (p.role !== "release" && p.role !== "rotation")) return fail("bad-pins", "shape");
    if ((await keyIdOf(p.pk)) !== p.keyId) return fail("bad-pins", `keyId mismatch ${p.keyId}`);
  }
  return { ok: true };
}

/** DOMAIN[kind] || canon(record without sig). Throws if canon refuses the record. */
export function signedBytes(kind, record) {
  const dom = DOMAINS[kind];
  if (!dom) throw new Error(`unknown kind ${kind}`);
  const { sig: _sig, ...rest } = record;
  return enc.encode(dom + canon(rest));
}
/** Signing helper for tooling and tests: returns a copy with `sig` set. The seed is never stored. */
export async function signRecord(kind, record, seedHex) {
  const { sig: _s, ...body } = record;
  return { ...body, sig: await signBytes(signedBytes(kind, body), seedHex) };
}
/** sha256(signedBytes(m)), 64 hex: names the manifest content regardless of file formatting. */
export async function manifestHash(m) {
  return sha256Hex(signedBytes("release", m));
}

// ---------------------------------------------------------------- manifest shape (4.1)

function checkPath(p) {
  if (typeof p !== "string" || !p) return "empty";
  if (p.length > LIMITS.path) return "too long";
  if (!/^[\x21-\x7e]+$/.test(p)) return "not printable ASCII";
  if (p.normalize("NFC") !== p) return "not NFC";
  if (/[?#\\%]/.test(p)) return "forbidden character";
  if (p.startsWith("/")) return "leading slash";
  for (const seg of p.split("/")) {
    if (seg === "") return "empty segment";
    if (seg === "." || seg === "..") return "dot segment";
  }
  if (p.toLowerCase() === "sw.js") return "sw.js is never a release file";
  if (MODEL_RE.test(p) || MODEL_RE.test("/" + p)) return "model path";
  return null;
}

function checkShape(m, requireSig) {
  const bad = (d) => fail("bad-shape", d);
  if (!isObj(m)) return bad("not an object");
  if (typeof m.schema !== "string") return bad("schema");
  if (m.schema !== SCHEMA) {
    const v = /^pocagi\.release\/v(\d+)$/.exec(m.schema);
    return v && Number(v[1]) > 1 ? fail("schema-newer", m.schema) : fail("bad-schema", m.schema);
  }
  if (stampMs(m.build) === null) return bad("build");
  if (m.prev !== null) {
    if (stampMs(m.prev) === null) return bad("prev");
    if (buildCmp(m.prev, m.build) >= 0) return bad("prev >= build");
  }
  if (typeof m.createdAt !== "string" || !RFC3339.test(m.createdAt) || Number.isNaN(Date.parse(m.createdAt))) return bad("createdAt");
  if (m.chunkSize !== LIMITS.chunkSize) return bad("chunkSize");
  if (typeof m.keyId !== "string" || !KEYID.test(m.keyId)) return bad("keyId");
  // Optional (older manifests lack it): the hash of the final, pinned root sw.js (spec 4.3). The worker itself never
  // reads it; the extension does.
  if (m.sw !== undefined && !(isObj(m.sw) && typeof m.sw.sha256 === "string" && HEX64.test(m.sw.sha256))) return bad("sw.sha256");
  if (!Array.isArray(m.files)) return bad("files");
  if (m.files.length > LIMITS.files) return bad("too many files");
  let total = 0, last = null;
  for (const [i, f] of m.files.entries()) {
    const w = `files[${i}]`;
    if (!isObj(f)) return bad(`${w} not an object`);
    const pe = checkPath(f.path);
    if (pe) return bad(`${w}.path: ${pe}`);
    if (last !== null && !(last < f.path)) return bad(`${w}.path: ${last === f.path ? "duplicate" : "not sorted"}`);
    last = f.path;
    if (!Number.isSafeInteger(f.size) || f.size < 0) return bad(`${w}.size`);
    total += f.size;
    if (total > LIMITS.totalSize) return bad("total size over limit");
    if (!CONTENT_TYPES.includes(f.type)) return bad(`${w}.type`);
    if (typeof f.sha256 !== "string" || !HEX64.test(f.sha256)) return bad(`${w}.sha256`);
    if (!Array.isArray(f.chunks) || f.chunks.length !== Math.ceil(f.size / m.chunkSize)) return bad(`${w}.chunks count`);
    if (!f.chunks.every((c) => typeof c === "string" && HEX64.test(c))) return bad(`${w}.chunks hash`);
  }
  if (m.sig === undefined) { if (requireSig) return bad("sig missing"); }
  else if (typeof m.sig !== "string" || !HEX128.test(m.sig)) return bad("sig");
  try { canon(m); } catch (e) { return bad(e.message); }
  return { ok: true };
}

/** Text (at most 1 MiB) or object -> { ok, manifest } or { ok:false, reason, detail }. Shape and limits only; no signature. */
export function parseManifest(input, { requireSig = true } = {}) {
  let m = input;
  if (typeof input === "string") {
    if (utf8len(input) > LIMITS.manifestBytes) return fail("bad-shape", "manifest over 1 MiB");
    try { m = JSON.parse(input); } catch { return fail("bad-shape", "not JSON"); }
  } else if (input instanceof Uint8Array) {
    if (input.length > LIMITS.manifestBytes) return fail("bad-shape", "manifest over 1 MiB");
    try { m = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(input)); } catch { return fail("bad-shape", "not JSON"); }
  }
  const s = checkShape(m, requireSig);
  return s.ok ? { ok: true, manifest: m } : s;
}

// ---------------------------------------------------------------- keys

const findKey = (active, keyId, role) => (Array.isArray(active) ? active : []).find((k) => k && k.keyId === keyId && k.role === role);

async function checkSig(kind, record, key) {
  let msg;
  try { msg = signedBytes(kind, record); } catch (e) { return fail("bad-shape", e.message); }
  return (await verifyBytes(msg, key.pk, record.sig)) ? { ok: true } : fail("bad-sig");
}

/** Is this key refused for `build`? `revoked.keys` entries: { keyId, validUntilBuild? }. */
export function keyRefused(revoked, keyId, build) {
  for (const k of revoked?.keys ?? []) {
    if (k.keyId !== keyId) continue;
    if (!k.validUntilBuild || buildCmp(build, k.validUntilBuild) > 0) return true;
  }
  return false;
}

/**
 * Full manifest acceptance (7.1). `active`: activeKeys(state); `installed`: { build, hash } | null;
 * `minBuild`: floor from sw.js; `now`: ms or Date; `revoked`: { builds:[], keys:[{keyId, validUntilBuild?}] }.
 * Returns { ok:true, hash, same? } or { ok:false, reason, detail }. Reasons: bad-shape, bad-schema, schema-newer,
 * unknown-key, bad-sig, key-retired, rollback, equivocation, min-build, revoked, future.
 */
export async function verifyManifest(m, { active, installed = null, minBuild, now, revoked } = {}) {
  const shape = checkShape(m, true);
  if (!shape.ok) return shape;
  const key = findKey(active, m.keyId, "release");
  if (!key) return keyRefused(revoked, m.keyId, m.build) ? fail("revoked", "key") : fail("unknown-key", m.keyId);
  const sig = await checkSig("release", m, key);
  if (!sig.ok) return sig;
  if (keyRefused(revoked, m.keyId, m.build)) return fail("revoked", "key");
  if ((revoked?.builds ?? []).includes(m.build)) return fail("revoked", "build");
  if (key.validUntilBuild && buildCmp(m.build, key.validUntilBuild) > 0) return fail("key-retired", key.validUntilBuild);
  if (minBuild && buildCmp(m.build, minBuild) < 0) return fail("min-build", minBuild);
  if (stampMs(m.build) > nowMs(now) + LIMITS.futureMs) return fail("future");
  const hash = await manifestHash(m);
  if (installed && installed.build) {
    const c = buildCmp(m.build, installed.build);
    if (c < 0) return fail("rollback", installed.build);
    if (c === 0) return hash === installed.hash ? { ok: true, hash, same: true } : fail("equivocation", installed.build);
  }
  return { ok: true, hash };
}

// ---------------------------------------------------------------- announcement (8.1, 8.2)

/**
 * `msg` is the JSON text or object. Opts: active, installed {build,hash}, staged (best staged build string),
 * now, revoked. Hint only: the manifest stays the authority. Dedupe on (build, manifestHash) is the caller's.
 */
export async function verifyAnnouncement(msg, { active, installed = null, staged = null, now, revoked } = {}) {
  let a = msg;
  if (typeof msg === "string") {
    if (utf8len(msg) > LIMITS.announceBytes) return fail("too-big");
    try { a = JSON.parse(msg); } catch { return fail("bad-shape", "not JSON"); }
  } else if (isObj(msg) && utf8len(JSON.stringify(msg)) > LIMITS.announceBytes) return fail("too-big");
  if (!isObj(a) || a.schema !== "pocagi.latest/v1") return fail("bad-shape", "schema");
  if (stampMs(a.build) === null) return fail("bad-shape", "build");
  if (typeof a.manifestHash !== "string" || !HEX64.test(a.manifestHash)) return fail("bad-shape", "manifestHash");
  if (typeof a.keyId !== "string" || !KEYID.test(a.keyId)) return fail("bad-shape", "keyId");
  if (!Number.isSafeInteger(a.ts) || a.ts < 0) return fail("bad-shape", "ts");
  if (typeof a.sig !== "string" || !HEX128.test(a.sig)) return fail("bad-shape", "sig");
  const key = findKey(active, a.keyId, "release");
  if (!key) return fail("unknown-key", a.keyId);
  const sig = await checkSig("latest", a, key);
  if (!sig.ok) return sig;
  if (key.validUntilBuild && buildCmp(a.build, key.validUntilBuild) > 0) return fail("key-retired", key.validUntilBuild);
  if (keyRefused(revoked, a.keyId, a.build)) return fail("revoked", "key");
  const nowS = Math.floor(nowMs(now) / 1000);
  if (a.ts > nowS + 24 * 3600) return fail("ts-future");
  if (a.ts < nowS - LIMITS.announceMaxAgeS) return fail("ts-old");
  if (stampMs(a.build) > nowMs(now) + LIMITS.futureMs) return fail("future");
  if ((revoked?.builds ?? []).includes(a.build)) return fail("revoked", "build");
  if (installed?.build && a.build === installed.build && a.manifestHash !== installed.hash) return fail("equivocation", installed.build);
  for (const b of [installed?.build, staged]) if (b && buildCmp(a.build, b) <= 0) return fail("not-newer", b);
  return { ok: true, build: a.build, manifestHash: a.manifestHash };
}

// ---------------------------------------------------------------- trust state, rotation, revoke (6, 7.2)

/** Fresh trust state. `pinned`: [{keyId, pk, role}] from sw.js; `revoked`: the REVOKED list baked into sw.js. */
export function newTrustState({ pinned, revoked, installed } = {}) {
  return {
    pinned: (pinned ?? []).map((k) => ({ keyId: k.keyId, pk: k.pk, role: k.role })),
    added: [],
    retired: [],
    revoked: { builds: [...(revoked?.builds ?? [])], keys: (revoked?.keys ?? []).map((k) => ({ ...k })) },
    maxRotSeq: 0,
    installedBuild: installed?.build ?? null,
    installedHash: installed?.hash ?? null,
    installedKeyId: installed?.keyId ?? null,
  };
}

/**
 * Active set (6.3): pinned + added - retired - revoked. Retired or revoked keys that carry a validUntilBuild stay in
 * the list with that field (they still verify builds up to it); without one they are removed.
 */
export function activeKeys(state) {
  const out = new Map();
  for (const k of [...(state.pinned ?? []), ...(state.added ?? [])]) if (!out.has(k.keyId)) out.set(k.keyId, { keyId: k.keyId, pk: k.pk, role: k.role });
  for (const r of [...(state.retired ?? []), ...(state.revoked?.keys ?? [])]) {
    const k = out.get(r.keyId);
    if (!k) continue;
    if (!r.validUntilBuild) { out.delete(r.keyId); continue; }
    if (!k.validUntilBuild || buildCmp(r.validUntilBuild, k.validUntilBuild) < 0) k.validUntilBuild = r.validUntilBuild;
  }
  return [...out.values()];
}

function recordPrecheck(rec, schema, state) {
  if (!isObj(rec)) return fail("bad-shape", "not an object");
  let size;
  try { size = utf8len(canon(rec)); } catch (e) { return fail("bad-shape", e.message); }
  if (size > LIMITS.recordBytes) return fail("too-big");
  if (rec.schema !== schema) return fail("bad-shape", "schema");
  if (!Number.isSafeInteger(rec.seq) || rec.seq < 1) return fail("bad-shape", "seq");
  if (typeof rec.createdAt !== "string" || !RFC3339.test(rec.createdAt)) return fail("bad-shape", "createdAt");
  if (typeof rec.keyId !== "string" || !KEYID.test(rec.keyId)) return fail("bad-shape", "keyId");
  if (typeof rec.sig !== "string" || !HEX128.test(rec.sig)) return fail("bad-shape", "sig");
  const key = findKey(activeKeys(state), rec.keyId, "rotation");
  if (!key) return fail("unknown-key", rec.keyId);
  if (rec.seq <= (state.maxRotSeq ?? 0)) return fail("replay", `seq ${rec.seq} <= ${state.maxRotSeq ?? 0}`);
  return { ok: true, key };
}
const optBuild = (v) => v === undefined || v === null || stampMs(v) !== null;

/** Rotation record (6.4). Checks signer, signature, seq > maxRotSeq, add = release keys only. Pure: does not apply. */
export async function verifyKeyRot(rec, state) {
  const pre = recordPrecheck(rec, "pocagi.keyrot/v1", state);
  if (!pre.ok) return pre;
  if (!Array.isArray(rec.add) || !Array.isArray(rec.retire)) return fail("bad-shape", "add/retire");
  const seen = new Set(activeKeys(state).map((k) => k.keyId));
  const all = new Set([...(state.pinned ?? []), ...(state.added ?? [])].map((k) => k.keyId));
  for (const a of rec.add) {
    if (!isObj(a) || typeof a.pk !== "string" || !HEX64.test(a.pk) || typeof a.keyId !== "string" || !KEYID.test(a.keyId)) return fail("bad-shape", "add entry");
    if (a.role === "rotation") return fail("rotation-key-add", "a record can never add a rotation key");
    if (a.role !== "release") return fail("bad-shape", "add role");
    if ((await keyIdOf(a.pk)) !== a.keyId) return fail("bad-shape", "add keyId does not match pk");
    if (all.has(a.keyId)) return fail("bad-shape", "add of a known key");
    if (seen.has(a.keyId)) return fail("bad-shape", "duplicate add");
    seen.add(a.keyId);
  }
  const pinnedRole = new Map([...(state.pinned ?? []), ...(state.added ?? [])].map((k) => [k.keyId, k.role]));
  for (const r of rec.retire) {
    const e = typeof r === "string" ? { keyId: r } : r;
    if (!isObj(e) || typeof e.keyId !== "string" || !KEYID.test(e.keyId) || !optBuild(e.validUntilBuild)) return fail("bad-shape", "retire entry");
    if (pinnedRole.get(e.keyId) === "rotation") return fail("rotation-key-retire", "the rotation key changes only by origin deploy");
  }
  const sig = await checkSig("keyrot", rec, pre.key);
  if (!sig.ok) return sig;
  return { ok: true };
}

/** Revoke record (7.2). Signer: a rotation key. `keys[].validUntilBuild` optional; `fallback` advisory. */
export async function verifyRevoke(rec, state) {
  const pre = recordPrecheck(rec, "pocagi.revoke/v1", state);
  if (!pre.ok) return pre;
  if (!Array.isArray(rec.builds) || !Array.isArray(rec.keys)) return fail("bad-shape", "builds/keys");
  if (!rec.builds.every((b) => stampMs(b) !== null)) return fail("bad-shape", "builds entry");
  const roleOf = new Map([...(state.pinned ?? []), ...(state.added ?? [])].map((k) => [k.keyId, k.role]));
  for (const k of rec.keys) {
    if (!isObj(k) || typeof k.keyId !== "string" || !KEYID.test(k.keyId) || !optBuild(k.validUntilBuild)) return fail("bad-shape", "keys entry");
    if (roleOf.get(k.keyId) === "rotation") return fail("rotation-key-revoke", "the rotation key changes only by origin deploy");
  }
  if (rec.fallback !== undefined && rec.fallback !== null && stampMs(rec.fallback) === null) return fail("bad-shape", "fallback");
  if (rec.reason !== undefined && typeof rec.reason !== "string") return fail("bad-shape", "reason");
  const sig = await checkSig("revoke", rec, pre.key);
  if (!sig.ok) return sig;
  return { ok: true };
}

/**
 * Verify and apply a rotation or revoke record. Never mutates `state`. Returns
 * { ok:true, state, effects } or { ok:false, reason, detail }. For a revoke, effects = { evict:[builds],
 * installedRevoked, fallback } (7.2 step 3: the caller picks the newest staged non-revoked build >= minBuild).
 */
export async function applyTrust(state, record) {
  const schema = isObj(record) ? record.schema : null;
  if (schema === "pocagi.keyrot/v1") {
    const v = await verifyKeyRot(record, state);
    if (!v.ok) return v;
    const next = { ...state, added: [...state.added, ...record.add.map((a) => ({ keyId: a.keyId, pk: a.pk, role: "release" }))],
      retired: [...state.retired, ...record.retire.map((r) => (typeof r === "string" ? { keyId: r, validUntilBuild: null } : { keyId: r.keyId, validUntilBuild: r.validUntilBuild ?? null }))],
      maxRotSeq: record.seq };
    return { ok: true, state: next, effects: { kind: "keyrot", added: record.add.map((a) => a.keyId), retired: record.retire.map((r) => (typeof r === "string" ? r : r.keyId)) } };
  }
  if (schema === "pocagi.revoke/v1") {
    const v = await verifyRevoke(record, state);
    if (!v.ok) return v;
    const revoked = { builds: [...new Set([...state.revoked.builds, ...record.builds])],
      keys: [...state.revoked.keys, ...record.keys.map((k) => ({ keyId: k.keyId, validUntilBuild: k.validUntilBuild ?? null }))] };
    const next = { ...state, revoked, maxRotSeq: record.seq };
    const ib = state.installedBuild;
    const installedRevoked = !!ib && (revoked.builds.includes(ib) || (!!state.installedKeyId && keyRefused(revoked, state.installedKeyId, ib)));
    return { ok: true, state: next, effects: { kind: "revoke", evict: record.builds, installedRevoked, fallback: record.fallback ?? null } };
  }
  return fail("bad-shape", "unknown record schema");
}

/** Record that `m` (already accepted by verifyManifest) is now the installed build. Never lowers the build. */
export function markInstalled(state, m, hash) {
  if (state.installedBuild && buildCmp(m.build, state.installedBuild) < 0) return state;
  return { ...state, installedBuild: m.build, installedHash: hash, installedKeyId: m.keyId };
}
