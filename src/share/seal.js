// Packing, encryption and links for shares (spec section 3 and 4).
//   bytes = deflate-raw(utf8(canon(signed envelope)))   (decompress limit 256 KiB)
//   blob  = 0x01 || iv(12) || AES-GCM-256(bytes, aad = "pocagi.share.v1")   (tag 128 bits)
//   link  = <base>#share=s1.<id>.<key>   (server blob)   or   #share=p1.<cid>.<key>   (Helia)
import { canon } from "./canon.js";
import { parseStrictJson } from "./json.js";
import { LIMITS } from "./schema.js";
import { b64u, unb64u } from "./sign.js";

const AAD = new TextEncoder().encode("pocagi.share.v1");
export const BLOB_VERSION = 1;
export const MIN_BLOB = 1 + 12 + 16;
export const DEFAULT_BASE = "https://pocagi.com/";

async function pipe(bytes, stream, limit) {
  const writer = stream.writable.getWriter();
  const done = writer.write(bytes).then(() => writer.close());
  done.catch(() => {});
  const reader = stream.readable.getReader();
  const chunks = [];
  let n = 0;
  for (;;) {
    const { value, done: end } = await reader.read();
    if (end) break;
    n += value.length;
    if (limit && n > limit) { reader.cancel().catch(() => {}); throw new Error("share: decompressed data is over the limit"); }
    chunks.push(value);
  }
  await done.catch(() => {});
  const out = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}
export const deflateRaw = (b) => pipe(b, new CompressionStream("deflate-raw"));
export const inflateRaw = (b, limit = LIMITS.jsonBytes) => pipe(b, new DecompressionStream("deflate-raw"), limit);

/** Encrypt a signed envelope. Returns { blob, key } (key = 32 random bytes, never reused). `target`: "server" or
 *  "helia" picks the size cap. Throws with the reason when a cap is exceeded. */
export async function sealShare(signedEnvelope, { target = "server", key, iv } = {}) {
  const json = new TextEncoder().encode(canon(signedEnvelope));
  if (json.length > LIMITS.jsonBytes) throw new Error(`share is ${json.length} bytes, the cap is ${LIMITS.jsonBytes}`);
  const k = key || globalThis.crypto.getRandomValues(new Uint8Array(32));
  const nonce = iv || globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ck = await globalThis.crypto.subtle.importKey("raw", k, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await globalThis.crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: AAD, tagLength: 128 }, ck, await deflateRaw(json)));
  const blob = new Uint8Array(1 + 12 + ct.length);
  blob[0] = BLOB_VERSION;
  blob.set(nonce, 1);
  blob.set(ct, 13);
  const cap = target === "helia" ? LIMITS.heliaBlob : LIMITS.serverBlob;
  if (blob.length > cap) throw new Error(`encrypted share is ${blob.length} bytes, the cap for ${target} is ${cap}`);
  return { blob, key: k };
}

/** Decrypt a blob into the envelope (strictly parsed, duplicate keys refused). Throws "incomplete" for a wrong key or
 *  a damaged blob (the viewer shows the same message for both). */
export async function openBlob(blob, key) {
  if (!(blob instanceof Uint8Array) || blob.length < MIN_BLOB || blob[0] !== BLOB_VERSION || !(key instanceof Uint8Array) || key.length !== 32) throw new Error("incomplete");
  let plain;
  try {
    const ck = await globalThis.crypto.subtle.importKey("raw", key, "AES-GCM", false, ["decrypt"]);
    plain = new Uint8Array(await globalThis.crypto.subtle.decrypt({ name: "AES-GCM", iv: blob.slice(1, 13), additionalData: AAD, tagLength: 128 }, ck, blob.slice(13)));
  } catch { throw new Error("incomplete"); }
  const json = await inflateRaw(plain);
  return parseStrictJson(new TextDecoder("utf-8", { fatal: true }).decode(json));
}

// ---- links

const CID = /^[A-Za-z0-9]{10,128}$/;

export function buildLink({ kind, ref, key, base = DEFAULT_BASE }) {
  if (kind !== "s1" && kind !== "p1") throw new Error("kind is s1 or p1");
  if (kind === "s1" && unb64u(ref).length !== 16) throw new Error("server id is 16 bytes");
  if (kind === "p1" && !CID.test(ref)) throw new Error("bad cid");
  if (!(key instanceof Uint8Array) || key.length !== 32) throw new Error("key is 32 bytes");
  return `${base}#share=${kind}.${ref}.${b64u(key)}`;
}

/** Parse "#share=…" or a whole URL. Returns { kind, id | cid, key } or null when it is not a share link. */
export function parseLink(text) {
  if (typeof text !== "string") return null;
  const i = text.indexOf("#share=");
  if (i < 0) return null;
  const parts = text.slice(i + 7).split(".");
  if (parts.length !== 3) return null;
  const [kind, ref, k] = parts;
  try {
    const key = unb64u(k);
    if (key.length !== 32 || b64u(key) !== k) return null;
    if (kind === "s1") {
      if (unb64u(ref).length !== 16 || b64u(unb64u(ref)) !== ref) return null;
      return { kind, id: ref, key };
    }
    if (kind === "p1" && CID.test(ref)) return { kind, cid: ref, key };
  } catch { /* fall through */ }
  return null;
}

// ---- blob endpoint client (spec 3.1). `fetch` is injectable; nothing here touches the network by itself.

const need = (f) => { if (typeof f !== "function") throw new Error("a fetch function is required"); return f; };

export async function uploadBlob(blob, { fetch, base = DEFAULT_BASE, ttl } = {}) {
  const r = await need(fetch)(`${base}api/share${ttl ? `?ttl=${ttl}` : ""}`, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: blob });
  if (r.status === 413) throw new Error("too large for the server");
  if (r.status === 429) throw new Error("upload limit reached, try later");
  if (r.status !== 201) throw new Error(`upload failed (${r.status})`);
  const j = await r.json();
  if (typeof j?.id !== "string" || unb64u(j.id).length !== 16 || typeof j.deleteToken !== "string" || typeof j.expiresAt !== "string") throw new Error("unexpected reply from the server");
  return { id: j.id, expiresAt: j.expiresAt, deleteToken: j.deleteToken };
}

export async function fetchBlob(id, { fetch, base = DEFAULT_BASE } = {}) {
  unb64u(id);
  // always the network: a copy deleted a moment ago must not open from this browser's HTTP cache
  const r = await need(fetch)(`${base}api/share/${id}`, { cache: "no-store" });
  if (r.status === 404) throw new Error("not found or expired");
  if (r.status !== 200) throw new Error(`fetch failed (${r.status})`);
  const b = new Uint8Array(await r.arrayBuffer());
  if (b.length > LIMITS.serverBlob) throw new Error("blob is over the size cap");
  return b;
}

export async function deleteBlob(id, deleteToken, { fetch, base = DEFAULT_BASE } = {}) {
  unb64u(id);
  const r = await need(fetch)(`${base}api/share/${id}`, { method: "DELETE", headers: { "X-Delete-Token": deleteToken } });
  if (r.status !== 204) throw new Error(`delete failed (${r.status})`);
}

/** Encrypt, upload and return the link. */
export async function publishToServer(signedEnvelope, opts = {}) {
  const { blob, key } = await sealShare(signedEnvelope, { target: "server" });
  const up = await uploadBlob(blob, opts);
  try { globalThis.pocagiMeter?.mark?.("files", blob.length); } catch {} // privacy meter: a share is file-derived
  return { link: buildLink({ kind: "s1", ref: up.id, key, base: opts.base }), ...up, bytes: blob.length };
}

/** Open a link: fetch (server `fetch`, or Helia `cat(cid)` with a 20 s timeout), decrypt. Returns the envelope; the
 *  caller then runs verifyShare(). */
export async function openLink(link, { fetch, cat, base, timeoutMs = 20_000 } = {}) {
  const p = typeof link === "string" ? parseLink(link) : link;
  if (!p) throw new Error("Not a share link.");
  let blob;
  if (p.kind === "s1") blob = await fetchBlob(p.id, { fetch, base });
  else {
    if (typeof cat !== "function") throw new Error("peer links need a Helia node");
    let timer;
    blob = await Promise.race([cat(p.cid), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("timed out")), timeoutMs); })]).finally(() => clearTimeout(timer));
    if (blob.length > LIMITS.heliaBlob) throw new Error("blob is over the size cap");
  }
  return openBlob(blob, p.key);
}
