// Pure verifier for `pocagi.artifacts/v1` (specs/C6-distribution.md 2.1): the signed list of one product's companion or
// extension files. Same canonical bytes and release key as manifest.js, under its own domain prefix. No I/O.
// Like manifest.js it never throws on hostile input and returns { ok:false, reason, detail }.
import { DOMAINS, LIMITS, signedBytes, stampMs, sha256Hex, keyRefused } from "./manifest.js";
import { canon } from "../share/canon.js";
import { verifyBytes } from "../share/sign.js";

export const ARTIFACTS_SCHEMA = "pocagi.artifacts/v1";
export const PRODUCTS = Object.freeze(["agent", "extension", "android", "ios"]);
export const MAX_ARTIFACTS = 64;
export const ARTIFACTS_DOMAIN = DOMAINS.artifacts;

const HEX64 = /^[0-9a-f]{64}$/, HEX128 = /^[0-9a-f]{128}$/, KEYID = /^[0-9a-f]{16}$/;
const RFC3339 = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/;
export const SEMVER = /^\d+\.\d+\.\d+([-+][0-9A-Za-z.+-]+)?$/;
// A file name only: no separators, no leading dot, nothing a shell or a checksum file would misread.
export const NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9._+-]{0,199}$/;
export const PLATFORM_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const fail = (reason, detail) => ({ ok: false, reason, detail });

/** Shape and limits only; no signature. */
export function checkArtifactShape(m, { requireSig = true } = {}) {
  const bad = (d) => fail("bad-shape", d);
  if (!isObj(m) || typeof m.schema !== "string") return bad("not a record");
  if (m.schema !== ARTIFACTS_SCHEMA) {
    const v = /^pocagi\.artifacts\/v(\d+)$/.exec(m.schema);
    return fail(v && Number(v[1]) > 1 ? "schema-newer" : "bad-schema", m.schema);
  }
  if (!PRODUCTS.includes(m.product)) return bad("product");
  if (typeof m.version !== "string" || !SEMVER.test(m.version)) return bad("version");
  if (stampMs(m.build) === null) return bad("build");
  if (m.prev !== null && (stampMs(m.prev) === null || m.prev >= m.build)) return bad("prev");
  if (typeof m.createdAt !== "string" || !RFC3339.test(m.createdAt)) return bad("createdAt");
  if (typeof m.keyId !== "string" || !KEYID.test(m.keyId)) return bad("keyId");
  if (!Array.isArray(m.artifacts) || !m.artifacts.length || m.artifacts.length > MAX_ARTIFACTS) return bad("artifacts");
  let last = null;
  for (const [i, a] of m.artifacts.entries()) {
    const w = `artifacts[${i}]`;
    if (!isObj(a)) return bad(`${w} not an object`);
    if (typeof a.name !== "string" || !NAME_RE.test(a.name)) return bad(`${w}.name`);
    if (last !== null && !(last < a.name)) return bad(`${w}.name: ${last === a.name ? "duplicate" : "not sorted"}`);
    last = a.name;
    if (typeof a.platform !== "string" || !PLATFORM_RE.test(a.platform)) return bad(`${w}.platform`);
    if (typeof a.version !== "string" || !SEMVER.test(a.version)) return bad(`${w}.version`);
    if (!Number.isSafeInteger(a.size) || a.size <= 0) return bad(`${w}.size`);
    if (typeof a.sha256 !== "string" || !HEX64.test(a.sha256)) return bad(`${w}.sha256`);
  }
  if (m.sig === undefined) { if (requireSig) return bad("sig missing"); }
  else if (typeof m.sig !== "string" || !HEX128.test(m.sig)) return bad("sig");
  try { if (new TextEncoder().encode(canon(m)).length > LIMITS.manifestBytes) return bad("over 1 MiB"); } catch (e) { return bad(e.message); }
  return { ok: true };
}

/**
 * `active`: activeKeys(state); `revoked`: {keys:[{keyId, validUntilBuild?}]}. `installed`: {build, hash} of the same
 * product, for no-rollback; `minBuild`: that product's floor. A revoke record's `builds` are web builds and are not
 * applied here (C6 2.4). Returns { ok:true, hash, same? } or { ok:false, reason, detail }.
 */
export async function verifyArtifactManifest(m, { active, revoked, installed = null, minBuild, product, now = Date.now() } = {}) {
  const shape = checkArtifactShape(m);
  if (!shape.ok) return shape;
  if (product && m.product !== product) return fail("wrong-product", m.product);
  const key = (Array.isArray(active) ? active : []).find((k) => k && k.keyId === m.keyId && k.role === "release");
  if (keyRefused(revoked, m.keyId, m.build)) return fail("revoked", "key");
  if (!key) return fail("unknown-key", m.keyId);
  const bytes = signedBytes("artifacts", m);
  if (!(await verifyBytes(bytes, key.pk, m.sig))) return fail("bad-sig");
  if (key.validUntilBuild && m.build > key.validUntilBuild) return fail("key-retired", key.validUntilBuild);
  if (minBuild && m.build < minBuild) return fail("min-build", minBuild);
  if (stampMs(m.build) > (now instanceof Date ? now.getTime() : now) + LIMITS.futureMs) return fail("future");
  const hash = await sha256Hex(bytes);
  if (installed?.build) {
    if (m.build < installed.build) return fail("rollback", installed.build);
    if (m.build === installed.build) return hash === installed.hash ? { ok: true, hash, same: true } : fail("equivocation", installed.build);
  }
  return { ok: true, hash };
}
