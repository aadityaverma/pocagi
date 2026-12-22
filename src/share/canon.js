// Canonical JSON for `pocagi.share/v1`, byte-identical to write_canonical in egui swarm/identity.rs:
// object keys sorted by byte order, no whitespace, strings escaped as serde_json does (JSON.stringify produces the
// same escapes: \" \\ \b \f \n \r \t, \u00xx lower-case for other controls, everything else raw UTF-8).
//
// Stricter than Rust, so both sides print the same text (spec 1.4):
//  - keys are ASCII (JS code-unit order == byte order);
//  - strings are NFC-normalised and may not hold lone surrogates;
//  - numbers: integers below 2^53, or decimals with 1e-5 <= |x| < 1e15 (the spec said 1e-6; serde_json/ryu prints
//    1e-6 as "1e-6" but JS prints "0.000001", so the floor is 1e-5, where both print fixed notation);
//  - undefined properties are omitted; null is kept; functions, NaN, Infinity, bigint, symbols are refused.
// Self-contained on purpose: the standalone HTML viewer embeds this function's source (canon.toString()).

export const DOMAIN = "pocagi.share.v1\0";

export function canon(value) {
  const out = [];
  const num = (n) => {
    if (!Number.isFinite(n)) throw new Error("canon: number is not finite");
    if (Number.isInteger(n)) {
      if (Math.abs(n) >= 9007199254740992) throw new Error("canon: integer too large");
      return String(n === 0 ? 0 : n);
    }
    const a = Math.abs(n);
    if (a < 1e-5 || a >= 1e15) throw new Error("canon: decimal out of range");
    return String(n);
  };
  const str = (s) => {
    const t = s.normalize("NFC");
    for (let i = 0; i < t.length; i++) {
      const c = t.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff) {
        const d = t.charCodeAt(i + 1);
        if (!(d >= 0xdc00 && d <= 0xdfff)) throw new Error("canon: lone surrogate");
        i++;
      } else if (c >= 0xdc00 && c <= 0xdfff) throw new Error("canon: lone surrogate");
    }
    return JSON.stringify(t);
  };
  const walk = (v) => {
    if (v === null) out.push("null");
    else if (typeof v === "boolean") out.push(v ? "true" : "false");
    else if (typeof v === "number") out.push(num(v));
    else if (typeof v === "string") out.push(str(v));
    else if (Array.isArray(v)) {
      out.push("[");
      v.forEach((x, i) => { if (i) out.push(","); walk(x === undefined ? null : x); });
      out.push("]");
    } else if (typeof v === "object") {
      const proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) throw new Error("canon: not a plain object");
      const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
      out.push("{");
      keys.forEach((k, i) => {
        if (!/^[\x20-\x7e]*$/.test(k)) throw new Error("canon: key is not ASCII");
        if (i) out.push(",");
        out.push(JSON.stringify(k), ":");
        walk(v[k]);
      });
      out.push("}");
    } else throw new Error("canon: unsupported value");
  };
  walk(value);
  return out.join("");
}

const enc = new TextEncoder();

/** The bytes that are signed: DOMAIN || canon(envelope without pk and sig). */
export function signedBytes(envelope) {
  const { pk: _pk, sig: _sig, ...rest } = envelope;
  return enc.encode(DOMAIN + canon(rest));
}
