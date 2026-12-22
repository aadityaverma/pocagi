// Ed25519 signing for shares. Signed bytes are `pocagi.share.v1\0 || canon(envelope - pk - sig)`; pk and sig are hex,
// the key is the same Ed25519 key as swarm/identity.rs (32-byte seed), the peer id is SHA-256(pk)[..8] in hex.
// Uses WebCrypto Ed25519 (Node 20+, current browsers). Where a browser lacks it, @noble/curves (already installed
// as a transitive dependency of libp2p) is loaded lazily as the fallback.
import { signedBytes } from "./canon.js";
import { validateShare, schemaVersion } from "./schema.js";

const subtle = () => globalThis.crypto.subtle;
const PKCS8 = Uint8Array.from([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]);

export const toHex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
export function fromHex(s) {
  if (typeof s !== "string" || s.length % 2 || !/^[0-9a-fA-F]*$/.test(s)) throw new Error("bad hex");
  return Uint8Array.from(s.match(/../g) || [], (h) => parseInt(h, 16));
}
export const b64u = (b) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export function unb64u(s) {
  if (typeof s !== "string" || !/^[A-Za-z0-9_-]*$/.test(s) || s.length % 4 === 1) throw new Error("bad base64url");
  return Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
}

let webcryptoEd = null;
async function hasWebEd() {
  if (webcryptoEd === null) {
    try { await subtle().generateKey({ name: "Ed25519" }, false, ["sign"]); webcryptoEd = true; } catch { webcryptoEd = false; }
  }
  return webcryptoEd;
}
const noble = () => import("@noble/curves/ed25519.js");

/** Fresh 32-byte seed as hex (store it like the Rust side's Identity::to_hex). */
export const newSeedHex = () => toHex(globalThis.crypto.getRandomValues(new Uint8Array(32)));

/** Public key (hex) for a seed (hex). */
export async function publicKeyHex(seedHex) {
  const seed = fromHex(seedHex);
  if (seed.length !== 32) throw new Error("seed must be 32 bytes");
  if (await hasWebEd()) {
    const k = await subtle().importKey("pkcs8", Uint8Array.from([...PKCS8, ...seed]), { name: "Ed25519" }, true, ["sign"]);
    return toHex(unb64u((await subtle().exportKey("jwk", k)).x));
  }
  return toHex((await noble()).ed25519.getPublicKey(seed));
}

/** First 8 bytes of SHA-256(pk), hex: the peer id the viewer shows. */
export async function peerId(pkHex) {
  return toHex(new Uint8Array(await subtle().digest("SHA-256", fromHex(pkHex))).slice(0, 8));
}

/** Detached signature (hex) over the share's signed bytes. */
export async function signBytes(msg, seedHex) {
  const seed = fromHex(seedHex);
  if (await hasWebEd()) {
    const k = await subtle().importKey("pkcs8", Uint8Array.from([...PKCS8, ...seed]), { name: "Ed25519" }, false, ["sign"]);
    return toHex(new Uint8Array(await subtle().sign({ name: "Ed25519" }, k, msg)));
  }
  return toHex((await noble()).ed25519.sign(msg, seed));
}

export async function verifyBytes(msg, pkHex, sigHex) {
  try {
    const pk = fromHex(pkHex), sig = fromHex(sigHex);
    if (pk.length !== 32 || sig.length !== 64) return false;
    if (await hasWebEd()) {
      const k = await subtle().importKey("raw", pk, { name: "Ed25519" }, false, ["verify"]);
      return await subtle().verify({ name: "Ed25519" }, k, sig, msg);
    }
    return (await noble()).ed25519.verify(sig, msg, pk, { zip215: false });
  } catch { return false; }
}

/** Returns a copy of `envelope` with `pk` and `sig` set (any old ones are replaced). Refuses an invalid envelope. */
export async function signShare(envelope, seedHex) {
  const { pk: _a, sig: _b, ...body } = envelope;
  const v = validateShare(body, { requireSig: false });
  if (!v.ok) throw new Error(`share is not valid: ${v.errors[0]}`);
  const pk = await publicKeyHex(seedHex);
  const sig = await signBytes(signedBytes(body), seedHex);
  return { ...body, pk, sig };
}

/** Viewer-side check. `state`: "valid" | "unsigned" | "bad" | "newer" | "invalid". Only "valid" may be rendered. */
export async function verifyShare(envelope) {
  const ver = schemaVersion(envelope);
  if (ver === "invalid") return { state: "invalid", ok: false, reason: "Not a valid share." };
  if (ver === "newer") return { state: "newer", ok: false, reason: "This share needs a newer version of the app." };
  if (typeof envelope.pk !== "string" || typeof envelope.sig !== "string") return { state: "unsigned", ok: false, reason: "not signed" };
  const v = validateShare(envelope);
  if (!v.ok) return { state: "invalid", ok: false, reason: v.errors[0] };
  let msg;
  try { msg = signedBytes(envelope); } catch (e) { return { state: "bad", ok: false, reason: e.message }; }
  if (!(await verifyBytes(msg, envelope.pk, envelope.sig))) return { state: "bad", ok: false, reason: "signature does not verify" };
  return { state: "valid", ok: true, peerId: await peerId(envelope.pk) };
}
