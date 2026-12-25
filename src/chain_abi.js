// The ABI and EIP-712 encoding the payment rail needs, and nothing more: static words, plus one trailing
// `bytes` signature. Matches contracts/src/PocagiTabs.sol (contracts/test checks it against the real contract).
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { keccak_256 } from "@noble/hashes/sha3.js";

const enc = new TextEncoder();
export const toHex = (b) => "0x" + Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
export function fromHex(h) {
  const s = String(h).replace(/^0x/, "");
  if (s.length % 2 || /[^0-9a-f]/i.test(s)) throw new Error("bad hex");
  return Uint8Array.from(s.match(/../g) || [], (x) => parseInt(x, 16));
}
export const keccak = (x) => toHex(keccak_256(typeof x === "string" && !x.startsWith("0x") ? enc.encode(x) : typeof x === "string" ? fromHex(x) : x));
export const isAddress = (a) => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a) && !/^0x0{40}$/.test(a);

/** One 32-byte word (no 0x) from an unsigned integer, a boolean, an address or a bytes32. */
export function word(v) {
  if (typeof v === "boolean") return word(v ? 1n : 0n);
  if (typeof v === "string" && v.startsWith("0x")) {
    const h = v.slice(2).toLowerCase();
    if (!/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(h)) throw new Error("bad word");
    return h.padStart(64, "0");
  }
  if (typeof v === "number" && !Number.isSafeInteger(v)) throw new Error("bad integer");
  const n = BigInt(v);
  if (n < 0n || n >= 1n << 256n) throw new Error("out of range");
  return n.toString(16).padStart(64, "0");
}
const words = (...v) => "0x" + v.map(word).join("");

/** Call data. A `Uint8Array` argument is encoded as dynamic `bytes`. */
export function callData(signature, ...args) {
  let head = "", tail = "";
  for (const a of args) {
    if (a instanceof Uint8Array) {
      head += word(args.length * 32 + tail.length / 2);
      const h = toHex(a).slice(2);
      tail += word(a.length) + h.padEnd(Math.ceil(h.length / 64) * 64, "0");
    } else head += word(a);
  }
  return keccak(signature).slice(0, 10) + head + tail;
}
/** Split a result into BigInt words. */
export const readWords = (hex) => (hex.slice(2).match(/.{64}/g) || []).map((w) => BigInt("0x" + w));
export const wordToAddress = (w) => "0x" + w.toString(16).padStart(40, "0");

const DOMAIN_TYPE = keccak("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
const VOUCHER_TYPE = keccak("TabVoucher(address buyer,address provider,uint256 tabId,uint256 max,uint256 expiry)");
const TOTAL_TYPE = keccak("TabTotal(bytes32 tab,uint256 total)");

export const domainSeparator = (chainId, contract) => keccak(words(DOMAIN_TYPE, keccak("PocagiTabs"), keccak("1"), chainId, contract));
const digest = (domain, struct) => keccak("0x1901" + domain.slice(2) + struct.slice(2));
export const tabKey = (buyer, provider, tabId) => keccak(words(buyer, provider, BigInt(tabId)));
export const voucherDigest = (domain, t) => digest(domain, keccak(words(VOUCHER_TYPE, t.buyer, t.provider, BigInt(t.tabId), t.max, t.expiry)));
export const totalDigest = (domain, tab, total) => digest(domain, keccak(words(TOTAL_TYPE, tab, total)));

export function addressOf(privateKey) {
  const pub = secp256k1.getPublicKey(fromHex(privateKey), false);
  return "0x" + keccak(pub.slice(1)).slice(26);
}
export const newKey = () => toHex(secp256k1.utils.randomSecretKey());

/** 65-byte r||s||v over a 32-byte digest, low s. */
export function signDigest(privateKey, d) {
  const s = secp256k1.sign(fromHex(d), fromHex(privateKey), { prehash: false, format: "recovered", lowS: true });
  return toHex(Uint8Array.from([...s.slice(1), s[0] + 27]));
}
/** The signer's address, or null for anything malformed or malleable. */
export function recover(d, sig) {
  try {
    const b = fromHex(sig);
    if (b.length !== 65 || (b[64] !== 27 && b[64] !== 28)) return null;
    const s = secp256k1.Signature.fromBytes(Uint8Array.from([b[64] - 27, ...b.slice(0, 64)]), "recovered");
    if (s.hasHighS()) return null;
    return "0x" + keccak(s.recoverPublicKey(fromHex(d)).toBytes(false).slice(1)).slice(26);
  } catch (_) {
    return null;
  }
}
