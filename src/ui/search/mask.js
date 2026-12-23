// Personal-data masking: pure functions that run BEFORE any text leaves the device
// (search queries, prompts sent to a cloud provider).
//
// Patterns run most-specific first, and each pass replaces what it finds, so a later,
// looser pattern never sees (or half-matches) digits an earlier one already claimed:
//   card (13-19 digits, Luhn-checked) -> Aadhaar (12 digits, 4-4-4) -> PAN -> email -> phone.
//
// Modes: "redact" gives `[REDACTED:type]`; "pseudonym" gives `[type:ab12cd34]`, a hash of the
// value plus an optional per-session salt, so the same value maps to the same token within a
// conversation. The hash is NOT cryptographic: a low-entropy value (a phone number) can be
// brute-forced from its token, so pass a random per-session `salt` when that matters.

const digitsOf = (s) => s.replace(/\D/g, "");

function luhn(d) {
  let sum = 0;
  let dbl = false;
  for (let i = d.length - 1; i >= 0; i--) {
    let n = d.charCodeAt(i) - 48;
    if (dbl) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

export const PATTERNS = [
  {
    type: "card",
    re: /(?<![\d])\d(?:[ -]?\d){12,18}(?![\d])/g,
    ok: (m) => {
      const d = digitsOf(m);
      // A typo'd number in the usual 4-4-4-4 grouping is still a card: over-masking is cheaper than leaking.
      return d.length >= 13 && d.length <= 19 && (luhn(d) || /^\d{4}([ -]?)\d{4}\1\d{4}\1\d{4}$/.test(m));
    },
  },
  // Aadhaar: 12 digits, first digit 2-9, optionally grouped 4-4-4.
  { type: "aadhaar", re: /(?<!\d|\d[ -])[2-9]\d{3}([ -]?)\d{4}\1\d{4}(?!\d|[ -]\d)/g, ok: () => true },
  { type: "pan", re: /\b[A-Z]{5}\d{4}[A-Z]\b/gi, ok: () => true },
  { type: "email", re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g, ok: () => true },
  {
    type: "phone",
    re: /(?<![\w+])\+?\(?\d[\d ().-]{8,17}\d(?!\w)/g,
    ok: (m) => {
      const d = digitsOf(m);
      return d.length >= 10 && d.length <= 15 && !/^(\d)\1+$/.test(d);
    },
  },
];

/** Small stable 53-bit string hash (cyrb53), rendered as 8 hex chars. */
export function hashToken(s, salt = "") {
  const str = `${salt}\u0000${s}`;
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, "0").slice(-8);
}

/**
 * @param {string} text
 * @param {{mode?:"redact"|"pseudonym", salt?:string, types?:string[]}} opts
 * @returns {{text:string, found:Record<string,number>}}
 */
export function maskText(text, { mode = "redact", salt = "", types } = {}) {
  let out = String(text ?? "");
  const found = {};
  for (const p of PATTERNS) {
    if (types && !types.includes(p.type)) continue;
    out = out.replace(p.re, (m) => {
      if (!p.ok(m)) return m;
      found[p.type] = (found[p.type] ?? 0) + 1;
      const norm = p.type === "email" ? m.toLowerCase() : p.type === "pan" ? m.toUpperCase() : digitsOf(m);
      return mode === "pseudonym" ? `[${p.type}:${hashToken(norm, salt)}]` : `[REDACTED:${p.type}]`;
    });
  }
  return { text: out, found };
}

/**
 * Mask chat messages; returns new objects (unchanged messages are returned as is). Covers:
 *  - string `content` (any role, including `tool` results),
 *  - `{type:"text", text}` parts of array content (other parts, e.g. images, are left alone),
 *  - `tool_calls[].function.arguments` (a JSON string, or an object from some servers).
 * The replacement tokens contain no quote or backslash, so JSON arguments stay valid JSON.
 */
export function maskMessages(messages, opts) {
  const found = {};
  const mask = (s) => {
    const r = maskText(s, opts);
    for (const [k, v] of Object.entries(r.found)) found[k] = (found[k] ?? 0) + v;
    return r.text;
  };
  const maskDeep = (v) => {
    if (typeof v === "string") return mask(v);
    if (Array.isArray(v)) return v.map(maskDeep);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, maskDeep(x)]));
    return v;
  };
  const out = messages.map((m) => {
    if (!m || typeof m !== "object") return m;
    let next = m;
    if (typeof m.content === "string") {
      const t = mask(m.content);
      if (t !== m.content) next = { ...next, content: t };
    } else if (Array.isArray(m.content)) {
      let changed = false;
      const parts = m.content.map((p) => {
        if (p?.type !== "text" || typeof p.text !== "string") return p;
        const t = mask(p.text);
        if (t === p.text) return p;
        changed = true;
        return { ...p, text: t };
      });
      if (changed) next = { ...next, content: parts };
    }
    if (Array.isArray(m.tool_calls)) {
      let changed = false;
      const calls = m.tool_calls.map((c) => {
        const a = c?.function?.arguments;
        if (a == null) return c;
        const masked = typeof a === "string" ? mask(a) : maskDeep(a);
        if (typeof a === "string" ? masked === a : JSON.stringify(masked) === JSON.stringify(a)) return c;
        changed = true;
        return { ...c, function: { ...c.function, arguments: masked } };
      });
      if (changed) next = { ...next, tool_calls: calls };
    }
    return next;
  });
  return { messages: out, found };
}
