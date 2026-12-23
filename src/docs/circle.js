// Benchmarking circles (spec S1, recommended v1). Pure protocol: no DOM, no network, no swarm. The page bridge
// (src/circles_bridge.js) wires `send` to the swarm mesh and `localValue` to the docs worker.
//
// WHAT IT DOES
// An owner creates an invite-only circle: a signed member list (Ed25519 keys, one per organisation, epoch number)
// plus a fixed catalogue of questions (column, statistic count|sum|mean, declared value range, rounding step).
// Members run a round: each contributes ONE masked number, sent to EVERY member; each member adds the vectors itself and
// publishes (to itself) the rounded count/sum/mean. Nobody sees an individual value.
//
// CONSTRUCTIONS (nothing home-made: Ed25519, X25519, HKDF-SHA256, AES-256-GCM, SHA-256)
//   identity   per device: an Ed25519 signing key and a separate X25519 key (never the same key for both jobs).
//              The owner vouches for both public keys by signing them into the member list.
//   lists      owner signs canonical JSON `pocagi.circle.list.v1\0 || canon(list)`; circle id =
//              SHA-256("pocagi.circle.v1|" || ownerKey || "|" || nonce)[..16 bytes]; members pin (id, owner key) from the
//              invite and refuse a list from any other signer, or with an epoch not above the one they hold.
//   messages   every message is signed by its sender (Ed25519, domain-separated, covers circle, epoch, round) and then
//              SEALED to each recipient: ephemeral X25519 -> HKDF-SHA256(shared, salt = ephemeral pub, info = seal label)
//              -> AES-256-GCM, plaintext padded to a size class (1k, 2k, 4k, ...). The relay and the mesh see only
//              envelopes {tag, ephemeral key, iv, ciphertext}.
//   masks      per round every member makes a fresh X25519 key and announces it signed (`join`). For each pair (i, j) the
//              mask is HKDF-SHA256(X25519(sk_i, pk_j), salt = round id, info = labels|circle|epoch|round|keys sorted)
//              expanded to two 64-bit words. The member with the smaller key adds it, the other subtracts it, so the
//              masks cancel in the sum mod 2^64. A single contribution is a uniformly random pair of words.
//              Values are fixed point (x100) so the sum is exact.
//
// NO COMBINER (W4 finding M3). An earlier design had one member add the vectors and announce the result, chosen by the round
// id; the opener picks the round id, so it could always pick itself and then publish any in-range number. Now every member
// sends its masked vector to every other member and computes the sum from the signed vectors it saw. The vectors are
// uniform random without the pair masks, so spreading them reveals nothing a combiner would not already see. Members then
// exchange a hash of the vectors they summed (`result`); a different hash means someone sent different vectors to different
// members (equivocation) and the round is flagged `disputed` instead of silently trusted.
//
// LIMITS THAT CANNOT BE FIXED HERE (the UI says so): if everyone else in the circle pools what they know, they can
// subtract their own values and recover yours. A lying member can skew a mean inside the declared range. A member can
// stop a round by not answering (availability is not protected). Only the owner's invitations keep strangers out.
//
// HISTORY (W4 H1, M4). The churn and cooldown rules are keyed by WHAT is measured (normalised column + filter, the stat is
// ignored because sum, mean and count of one column difference the same way), never by question id, and `verifyList`
// refuses two catalogue questions that measure the same thing, so an owner cannot reset the rules with an alias. A history
// entry is written when my masked vector leaves (a value may have leaked from then on) as `pending`, becomes `ok` when the
// round publishes and `aborted` when it does not. An aborted round keeps the churn rule (the set might have leaked) but
// only blocks the identical set for ABORT_BACKOFF_MS, and aborted entries are de-duplicated and do not count towards
// HISTORY_MAX, so one member cannot burn everyone's cooldown or fill the history by aborting. Nothing is written before
// the joins are validated (low-order X25519 points are refused).
//
// FRESHNESS AND METADATA (W4 M5). `open` carries signed `ts` and `exp`; it is refused outside that window (plus skew), and
// round ids are remembered for twice the history retention, so a recorded `open` cannot be replayed later. Envelope tags are
// derived per circle and per day from the recipient key (no stable per-device tag across circles); every message is padded
// to at least 4 KiB. What a hub observer still learns: that some circle traffic happens, its timing and burst size, the
// per-circle per-day tag of each recipient (so who is in a circle within one day, and anyone holding the invite can compute
// the owner's tag), and that very large `list` messages are bigger than the rest. Content stays sealed.
//
// ROUND RULES: at least MIN_MEMBERS (5) in the epoch and at least MIN_ANSWERED (5) answers; every epoch member must
// join and contribute before the deadline or the round aborts and nothing is published; one round at a time per circle;
// a round whose participant set differs by 1 or 2 members from an earlier round of the same question (30 days) is
// refused, an identical set is refused inside the question's cooldown, and a full history refuses everything.
import { x25519 } from "@noble/curves/ed25519.js";
import { toHex, fromHex, newSeedHex, publicKeyHex, signBytes, verifyBytes } from "../share/sign.js";

export const MIN_MEMBERS = 5;
export const MAX_MEMBERS = 50;
export const MIN_ANSWERED = 5;
export const MAX_QUESTIONS = 20;
export const MAX_PENDING = 100;
export const CHURN_MIN_DIFF = 3;
export const RETENTION_MS = 30 * 86_400_000;
export const HISTORY_MAX = 200;
export const ROUND_TTL_MS = 60_000;
export const OPEN_PER_MINUTE = 6;
export const OPEN_GLOBAL_PER_MINUTE = 30;
export const ABORT_BACKOFF_MS = 5 * 60_000; // an identical set may retry this long after an aborted round
export const OPEN_SKEW_MS = 5 * 60_000; // clock skew tolerated on `open` ts/exp
export const PENDING_TTL_MS = 7 * 86_400_000;
export const REQ_PER_MINUTE = 30;
export const RESEND_MIN_MS = 10_000;
export const MIN_FRAME = 4096;
export const ABORTED_MAX = 100;
export const SCALE = 100; // fixed point: two decimals
export const STATS = ["count", "sum", "mean"];
export const SIZE_CLASSES = [4096, 8192, 16384, 32768];
/** Question templates the owner can pick from when creating a circle (each still goes through validateQuestion). */
export const PRESETS = [
  { id: "gross_margin_pct", label: "Gross margin (%)", column: "Gross margin", stat: "mean", lo: 0, hi: 100, step: 0.1 },
  { id: "net_margin_pct", label: "Net margin (%)", column: "Net margin", stat: "mean", lo: -100, hi: 100, step: 0.1 },
  { id: "revenue_growth_pct", label: "Revenue growth (%)", column: "Revenue growth", stat: "mean", lo: -100, hi: 1000, step: 0.5 },
  { id: "avg_salary", label: "Average salary", column: "Salary", stat: "mean", lo: 0, hi: 10_000_000, step: 1000 },
  { id: "payroll_total", label: "Payroll total", column: "Payroll", stat: "sum", lo: 0, hi: 1_000_000_000, step: 10_000 },
  { id: "employee_count", label: "Number of employees (rows)", column: "Employee", stat: "count", lo: 0, hi: 100_000, step: 10 },
];
export const WARNING = "If everyone else in this circle compares notes, they can work out your number. Only invite organisations you trust.";
export const GENERIC_NO = "That question is not allowed in a circle.";
const DAY = 86_400_000;
const M64 = 1n << 64n;
const ABORTS = new Set(["timeout", "declined", "bad_contribution", "below_minimum", "stale_epoch", "duplicate", "bad_join"]);

const enc = new TextEncoder();
const dec = new TextDecoder();
const subtle = () => globalThis.crypto.subtle;
const rand = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n));
const isHex = (s, n) => typeof s === "string" && s.length === n && /^[0-9a-f]+$/.test(s);
const b64 = (u8) => { let s = ""; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** Canonical JSON: sorted keys, no whitespace. Only plain data (no undefined, no BigInt). */
export function canon(v) {
  if (v === null || typeof v !== "object") {
    if (typeof v === "number" && !Number.isFinite(v)) throw new Error("non-finite number");
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
  return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(",")}}`;
}

export async function sha256Hex(data) {
  return toHex(new Uint8Array(await subtle().digest("SHA-256", typeof data === "string" ? enc.encode(data) : data)));
}

async function hkdf(ikm, salt, info, bytes) {
  const k = await subtle().importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await subtle().deriveBits({ name: "HKDF", hash: "SHA-256", salt, info: enc.encode(info) }, k, bytes * 8));
}

// ---------------------------------------------------------------------------------------------- questions

/** Check one catalogue entry. {ok:true, q} (normalised) or {ok:false, error}. Anything but count|sum|mean is refused. */
export function validateQuestion(q) {
  const bad = () => ({ ok: false, error: GENERIC_NO });
  if (!q || typeof q !== "object") return bad();
  if (!STATS.includes(q.stat)) return bad();
  if (typeof q.id !== "string" || !/^[a-z0-9_]{1,40}$/.test(q.id)) return bad();
  if (typeof q.label !== "string" || !q.label.trim() || q.label.length > 80) return bad();
  if (typeof q.column !== "string" || !q.column.trim() || q.column.length > 80) return bad();
  const { lo, hi } = q;
  if (typeof lo !== "number" || typeof hi !== "number" || !Number.isFinite(lo) || !Number.isFinite(hi) || lo >= hi) return bad();
  if (Math.max(Math.abs(lo), Math.abs(hi)) > 1e9) return bad();
  const step = q.step === undefined ? 0.1 : q.step;
  if (typeof step !== "number" || !Number.isFinite(step) || step <= 0 || step > hi - lo) return bad();
  const cd = q.cooldown_days === undefined ? 30 : q.cooldown_days;
  if (!Number.isInteger(cd) || cd < 1 || cd > 30) return bad();
  let filter;
  if (q.filter !== undefined && q.filter !== null) {
    const f = q.filter;
    if (typeof f !== "object" || typeof f.col !== "string" || !f.col.trim() || f.col.length > 80 || f.op !== "=" || !(typeof f.value === "string" || typeof f.value === "number") || String(f.value).length > 80) return bad();
    filter = { col: f.col, op: "=", value: f.value };
  }
  const out = { id: q.id, label: q.label.trim(), column: q.column.trim(), stat: q.stat, lo, hi, step, cooldown_days: cd };
  if (filter) out.filter = filter;
  return { ok: true, q: out };
}

const stepDigits = (step) => Math.min(9, Math.max(0, Math.ceil(-Math.log10(step) - 1e-9)));
/** Round a published number to the question's step (0.1 point, nearest 1000, ...). */
export function roundTo(v, step) {
  const r = Math.round(v / step) * step;
  return Number(r.toFixed(stepDigits(step)));
}

// ---------------------------------------------------------------------------------------------- fixed point and masks

export const toFixedPoint = (x) => BigInt.asUintN(64, BigInt(Math.round(x * SCALE)));
export const fromFixedPoint = (v) => Number(BigInt.asIntN(64, v)) / SCALE;
export const countToWord = (n) => BigInt.asUintN(64, BigInt(n));

const word = (u8, off) => { let v = 0n; for (let i = 0; i < 8; i++) v = (v << 8n) | BigInt(u8[off + i]); return v; };
const hex64 = (v) => v.toString(16).padStart(16, "0");

/** The pair mask (two 64-bit words) both ends of the pair derive from their X25519 shared secret. */
export async function pairMask({ shared, circle, epoch, round, keyA, keyB }) {
  const [lo, hi] = keyA < keyB ? [keyA, keyB] : [keyB, keyA];
  const info = `pocagi.circle.mask.v1|${circle}|${epoch}|${round}|${lo}|${hi}`;
  const out = await hkdf(shared, enc.encode(round), info, 16);
  return [word(out, 0), word(out, 8)];
}

/**
 * The masked vector member `me` sends: [x + masks, n + masks] mod 2^64. `peers` maps every OTHER member's signing key to
 * its round public key (X25519 hex); `esk` is my round secret key (hex). x is a plain number (answered) or 0 with n = 0.
 */
export async function maskVector({ circle, epoch, round, me, esk, peers, x, n }) {
  let a = toFixedPoint(x), b = countToWord(n);
  for (const [key, epk] of Object.entries(peers)) {
    if (key === me) continue;
    const shared = x25519.getSharedSecret(fromHex(esk), fromHex(epk));
    const [m1, m2] = await pairMask({ shared, circle, epoch, round, keyA: me, keyB: key });
    if (me < key) { a += m1; b += m2; } else { a -= m1; b -= m2; }
  }
  return [hex64(BigInt.asUintN(64, a)), hex64(BigInt.asUintN(64, b))];
}

/** Add masked vectors; the masks cancel. Returns {sum (number), count (number)} or null for a malformed vector. */
export function addVectors(vectors) {
  let a = 0n, b = 0n;
  for (const v of vectors) {
    if (!Array.isArray(v) || v.length !== 2 || !isHex(v[0], 16) || !isHex(v[1], 16)) return null;
    a = (a + BigInt("0x" + v[0])) % M64;
    b = (b + BigInt("0x" + v[1])) % M64;
  }
  return { sum: fromFixedPoint(a), count: Number(BigInt.asIntN(64, b)) };
}

// ---------------------------------------------------------------------------------------------- sealing

const padTo = (n) => SIZE_CLASSES.find((c) => c >= n) ?? Math.ceil(n / 32768) * 32768;
const bucketOf = (t) => Math.floor(t / 86_400_000);
/** Routing tag: per circle and per day, so it neither links a device across circles nor stays the same for long. */
const tagOf = async (dhPub, circle, bucket) => (await sha256Hex(`pocagi.circle.tag.v2|${circle}|${bucket}|${dhPub}`)).slice(0, 8);

/** Seal a signed message to a recipient's X25519 public key (hex). `t` is the sender's clock (ms) for the day bucket of the tag. */
export async function seal(msg, toDh, t = Date.now()) {
  const eph = x25519.keygen();
  const shared = x25519.getSharedSecret(eph.secretKey, fromHex(toDh));
  const keyBytes = await hkdf(shared, eph.publicKey, "pocagi.circle.seal.v1", 32);
  const key = await subtle().importKey("raw", keyBytes, "AES-GCM", false, ["encrypt"]);
  const body = enc.encode(canon(msg));
  const framed = new Uint8Array(padTo(Math.max(body.length + 4, MIN_FRAME)));
  new DataView(framed.buffer).setUint32(0, body.length);
  framed.set(body, 4);
  const iv = rand(12);
  const ct = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv, additionalData: enc.encode("pocagi.circle.seal.v1") }, key, framed));
  return { c: "cx1", r: await tagOf(toDh, String(msg.circle), bucketOf(t)), e: toHex(eph.publicKey), i: toHex(iv), d: b64(ct) };
}

/**
 * Open an envelope addressed to my X25519 key; null when it is not for me or does not authenticate. With `opts.circles`
 * (my circle ids) and `opts.t` (my clock) the routing tag is checked first (cheap filter, yesterday/today/tomorrow);
 * without them every envelope is trial-decrypted (tests, tools).
 */
export async function openEnvelope(env, myDhSecret, myDhPub, opts = {}) {
  try {
    if (!env || env.c !== "cx1" || !isHex(env.r, 8)) return null;
    if (opts.circles) {
      const b = bucketOf(opts.t ?? Date.now());
      let hit = false;
      for (const c of opts.circles) for (const k of [b, b - 1, b + 1]) if (!hit && env.r === (await tagOf(myDhPub, c, k))) hit = true;
      if (!hit) return null;
    }
    if (!isHex(env.e, 64) || !isHex(env.i, 24) || typeof env.d !== "string" || env.d.length > 90_000) return null;
    const shared = x25519.getSharedSecret(fromHex(myDhSecret), fromHex(env.e));
    const keyBytes = await hkdf(shared, fromHex(env.e), "pocagi.circle.seal.v1", 32);
    const key = await subtle().importKey("raw", keyBytes, "AES-GCM", false, ["decrypt"]);
    const framed = new Uint8Array(await subtle().decrypt({ name: "AES-GCM", iv: fromHex(env.i), additionalData: enc.encode("pocagi.circle.seal.v1") }, key, unb64(env.d)));
    const len = new DataView(framed.buffer).getUint32(0);
    if (len > framed.length - 4) return null;
    return JSON.parse(dec.decode(framed.subarray(4, 4 + len)));
  } catch { return null; }
}

// ---------------------------------------------------------------------------------------------- signing, lists

const msgBytes = (m) => { const { sig: _s, ...r } = m; return enc.encode("pocagi.circle.msg.v1\0" + canon(r)); };
const listBytes = (l) => { const { sig: _s, ...r } = l; return enc.encode("pocagi.circle.list.v1\0" + canon(r)); };

export async function signMessage(body, seed, key, ts) {
  const m = { ...body, from: key, ts };
  m.sig = await signBytes(msgBytes(m), seed);
  return m;
}
export const verifyMessage = async (m) => !!m && isHex(m.from, 64) && typeof m.sig === "string" && verifyBytes(msgBytes(m), m.from, m.sig);

export const circleIdFor = async (ownerKey, nonce) => (await sha256Hex(`pocagi.circle.v1|${ownerKey}|${nonce}`)).slice(0, 32);
export const listHash = (list) => sha256Hex(canon(list));
const labelKey = (s) => String(s ?? "").normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

/**
 * What a question measures: the normalised column and filter (same normalisation as circle_local). The stat, id, label and
 * range are left out on purpose: two questions with the same fingerprint difference the same data, whatever they are called.
 */
export function questionFingerprint(q) {
  return canon({ c: labelKey(q.column), f: q.filter ? { c: labelKey(q.filter.col), v: labelKey(q.filter.value) } : null });
}

/** Is `hex` a usable X25519 public key (32 bytes, not a low-order point)? */
export function validX25519(hex) {
  try { if (!isHex(hex, 64)) return false; x25519.getSharedSecret(x25519.utils.randomSecretKey(), fromHex(hex)); return true; } catch { return false; }
}

/** Owner side: sign a member list. */
export async function signList({ seed, ownerKey, nonce, name, epoch, members, questions, ts }) {
  const list = { v: 1, circle: await circleIdFor(ownerKey, nonce), nonce, owner: ownerKey, name, epoch, min: MIN_MEMBERS, max: MAX_MEMBERS, members, questions, ts };
  list.sig = await signBytes(listBytes(list), seed);
  return list;
}

/** Anyone: is this a well-formed list signed by `owner` (the key pinned from the invite) for circle `circle`? */
export async function verifyList(list, { owner, circle } = {}) {
  const no = (error) => ({ ok: false, error });
  try {
    if (!list || list.v !== 1 || !isHex(list.owner, 64) || !isHex(list.nonce, 32) || typeof list.sig !== "string") return no("malformed list");
    if (owner && list.owner !== owner) return no("not signed by the circle owner");
    if (list.circle !== (await circleIdFor(list.owner, list.nonce))) return no("circle id does not match the owner key");
    if (circle && list.circle !== circle) return no("other circle");
    if (!Number.isInteger(list.epoch) || list.epoch < 1 || typeof list.name !== "string" || list.name.length > 60) return no("malformed list");
    if (!Array.isArray(list.members) || list.members.length < 1 || list.members.length > MAX_MEMBERS) return no("bad member count");
    const keys = new Set(), labels = new Set();
    for (const m of list.members) {
      if (!m || !isHex(m.key, 64) || !validX25519(m.dh) || typeof m.label !== "string" || !m.label.trim() || m.label.length > 40) return no("bad member");
      if (keys.has(m.key) || labels.has(labelKey(m.label))) return no("duplicate member");
      keys.add(m.key);
      labels.add(labelKey(m.label));
    }
    if (!keys.has(list.owner)) return no("owner is not a member");
    if (!Array.isArray(list.questions) || !list.questions.length || list.questions.length > MAX_QUESTIONS) return no("bad catalogue");
    const ids = new Set(), fps = new Set();
    for (const q of list.questions) {
      const v = validateQuestion(q);
      if (!v.ok || canon(v.q) !== canon(q) || ids.has(q.id)) return no("bad catalogue");
      const fp = questionFingerprint(q);
      if (fps.has(fp)) return no("duplicate question: two questions measure the same column");
      ids.add(q.id);
      fps.add(fp);
    }
    if (!(await verifyBytes(listBytes(list), list.owner, list.sig))) return no("bad signature");
    return { ok: true };
  } catch { return no("malformed list"); }
}

// ---------------------------------------------------------------------------------------------- history rule

const symDiff = (a, b) => { const A = new Set(a), B = new Set(b); let d = 0; for (const x of A) if (!B.has(x)) d++; for (const x of B) if (!A.has(x)) d++; return d; };

/**
 * May a round of `question` with participant set `set` (member keys) run now? `history` is [{q, fp, set, t, st}] (st: "ok",
 * "pending" or "aborted"; entries without `fp` are legacy and match by question id). Matching is by what the question
 * measures, not by id (H1). Refuses: a set differing by 1 or 2 from an earlier one (30 days), an identical set inside the
 * question's cooldown (inside ABORT_BACKOFF_MS after an aborted round), and everything while the history is full (fail
 * closed; aborted entries do not count, M4). Returns null when allowed, else a code.
 */
export function historyRefusal(history, question, set, t) {
  const live = history.filter((e) => t - e.t < RETENTION_MS);
  if (live.filter((e) => e.st !== "aborted").length >= HISTORY_MAX) return "history_full";
  const mine = [...set].sort();
  const fp = questionFingerprint(question);
  for (const e of live) {
    if (e.fp ? e.fp !== fp : e.q !== question.id) continue;
    const d = symDiff(mine, e.set);
    if (d === 0) { if (t - e.t < (e.st === "aborted" ? ABORT_BACKOFF_MS : (question.cooldown_days || 30) * DAY)) return "cooldown"; }
    else if (d < CHURN_MIN_DIFF) return "churn";
  }
  return null;
}

const REASONS = {
  too_few: `A circle needs at least ${MIN_MEMBERS} members.`,
  too_many: `A circle has at most ${MAX_MEMBERS} members.`,
  cooldown: "This question was asked recently. Try again later.",
  churn: "The circle's members changed too little since the last time this was asked, so the answer could reveal one organisation's number.",
  history_full: "Could not start a round right now. Try again later.",
  busy: "A round is already running in this circle.",
  no_question: GENERIC_NO,
  not_member: "You are not a member of this circle.",
};

// ---------------------------------------------------------------------------------------------- the engine

/**
 * store: {get(key), put(key, value)} async. send(toKeyHex, envelope): deliver a sealed envelope (the bridge maps keys to
 * peers; tests loop back). localValue(question) -> {answered, value}: the member's own number from its own workbook (the docs
 * worker applies the local policy). now(): ms. onChange(): the UI refreshes.
 */
export function createCircles({ store, send, localValue, now = Date.now, onChange = () => {}, ttlMs = ROUND_TTL_MS, rng = rand }) {
  let S = null;
  let chain = Promise.resolve();
  const rounds = new Map(); // round id -> round (memory only; a reload aborts it)
  const opens = { global: [], keys: new Map() };
  const events = [];
  const early = new Map(); // round id -> verified messages that arrived before the round's `open`
  const EARLY = new Set(["join", "contrib", "result", "abort"]);
  function stash(msg) {
    const t = now();
    for (const [k, v] of early) if (t - v.t > ttlMs) early.delete(k);
    let e = early.get(msg.round);
    if (!e) { if (early.size >= 64) return; e = { t, msgs: [] }; early.set(msg.round, e); }
    if (e.msgs.length < 120) e.msgs.push(msg);
  }
  const reqs = { global: [], resent: new Map() }; // flood guards for `req` (memory only)
  const log = (kind, detail) => { events.push({ t: now(), kind, detail }); if (events.length > 200) events.shift(); };

  const serial = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };
  const save = () => store.put("circles.v1", S);
  const changed = () => { try { onChange(); } catch { /* the UI must not break the protocol */ } };

  let loading = null;
  const load = () => (loading ||= (async () => {
    const st = (await store.get("circles.v1")) || { identity: null, circles: {} };
    // rounds live in memory only: a round that was running when the page closed is an aborted round
    for (const rec of Object.values(st.circles)) for (const e of rec.history || []) if (e.st === "pending") e.st = "aborted";
    if (!st.identity) {
      const seed = newSeedHex();
      const dh = toHex(x25519.keygen().secretKey);
      st.identity = { seed, dh, key: await publicKeyHex(seed), dhPub: toHex(x25519.getPublicKey(fromHex(dh))) };
    }
    S = st;
    await save();
    return S;
  })());
  const me = () => S.identity;
  const signed = (body) => signMessage(body, me().seed, me().key, now());

  // ---- history (see the header): pending when my vector leaves, ok when published, aborted otherwise
  function settle(r, st) {
    const rec = S.circles[r.circle];
    const e = rec?.history.find((x) => x.round === r.id);
    if (!e || e.st === "ok" || (e.st === "aborted" && st === "aborted")) return;
    e.st = st;
    if (st === "aborted") {
      rec.history = rec.history.filter((x) => x === e || !(x.st === "aborted" && x.fp === e.fp && canon(x.set) === canon(e.set)));
      const ab = rec.history.filter((x) => x.st === "aborted");
      if (ab.length > ABORTED_MAX) { const drop = new Set(ab.slice(0, ab.length - ABORTED_MAX)); rec.history = rec.history.filter((x) => !drop.has(x)); }
    }
    save().catch(() => {});
  }
  const memberOf = (rec, key) => rec.list?.members.find((m) => m.key === key) || null;
  const keysOf = (rec) => rec.list.members.map((m) => m.key).sort();

  async function sendTo(rec, key, msg) {
    const m = rec.list ? memberOf(rec, key) : null;
    const dh = m?.dh || (key === rec.owner.key ? rec.owner.dh : null);
    if (!dh) return;
    try { await send(key, await seal(msg, dh, now())); } catch (e) { log("send_failed", String(e?.message || e)); }
  }
  async function fanOut(rec, msg, { self = true } = {}) {
    for (const m of rec.list.members) if (m.key !== me().key) await sendTo(rec, m.key, msg);
    if (self) await dispatch(msg);
  }

  // ---- owner: the signed list
  async function publishList(rec, members, questions = rec.list.questions) {
    const list = await signList({ seed: me().seed, ownerKey: me().key, nonce: rec.nonce, name: rec.name, epoch: (rec.list?.epoch || 0) + 1, members, questions, ts: now() });
    const v = await verifyList(list, { owner: me().key, circle: rec.id });
    if (!v.ok) throw new Error(v.error);
    abortRounds(rec.id, "stale_epoch");
    const targets = new Set([...(rec.list?.members || []).map((m) => m.key), ...members.map((m) => m.key)]);
    const dhs = new Map([...(rec.list?.members || []), ...members].map((m) => [m.key, m.dh]));
    rec.list = list;
    await save();
    const msg = await signed({ type: "list", circle: rec.id, epoch: list.epoch, list });
    for (const key of targets) if (key !== me().key && dhs.has(key)) { try { await send(key, await seal(msg, dhs.get(key), now())); } catch { /* retried by the member's request loop or the next list */ } }
    changed();
    return list;
  }

  function abortRounds(circleId, reason) {
    for (const r of rounds.values()) if (r.circle === circleId && (r.status === "joining" || r.status === "contributed")) { r.status = "aborted"; r.reason = reason; settle(r, "aborted"); }
  }

  // ---- dispatch of verified inner messages
  async function dispatch(msg) {
    const rec = S.circles[msg.circle];
    if (!rec || rec.status === "left") return;
    const h = handlers[msg.type];
    if (h) await h(rec, msg);
    changed();
  }

  const handlers = {
    async req(rec, msg) { // a would-be member asks the owner
      if (rec.role !== "owner" || !rec.list) return;
      if (!validX25519(msg.dh) || typeof msg.label !== "string" || !msg.label.trim() || msg.label.length > 40) return;
      const t = now();
      reqs.global = reqs.global.filter((x) => t - x < 60_000);
      if (reqs.global.length >= REQ_PER_MINUTE) return;
      reqs.global.push(t);
      if (memberOf(rec, msg.from)) { // my list got lost: send it again, at most once per RESEND_MIN_MS per member
        if (t - (reqs.resent.get(msg.from) || 0) < RESEND_MIN_MS) return;
        reqs.resent.set(msg.from, t);
        if (reqs.resent.size > 200) reqs.resent.delete(reqs.resent.keys().next().value);
        await sendTo(rec, msg.from, await signed({ type: "list", circle: rec.id, epoch: rec.list.epoch, list: rec.list }));
        return;
      }
      rec.pending = rec.pending.filter((p) => t - p.t < PENDING_TTL_MS); // stale requests expire; one pending entry per key
      if (rec.pending.some((p) => p.key === msg.from)) return;
      if (rec.pending.length >= MAX_PENDING) return;
      rec.pending.push({ key: msg.from, dh: msg.dh, label: msg.label.trim(), t: now() });
      await save();
      log("request", msg.label);
    },

    async list(rec, msg) {
      if (msg.from !== rec.owner.key) return;
      const v = await verifyList(msg.list, { owner: rec.owner.key, circle: rec.id });
      if (!v.ok) { log("list_rejected", v.error); return; }
      if (rec.list && msg.list.epoch <= rec.list.epoch) { log("list_rejected", "stale epoch"); return; }
      const inIt = msg.list.members.some((m) => m.key === me().key);
      if (!inIt && !rec.list) return; // not about me
      abortRounds(rec.id, "stale_epoch");
      rec.list = msg.list;
      rec.name = msg.list.name;
      rec.status = inIt ? "active" : "removed";
      await save();
    },

    async leave(rec, msg) {
      if (rec.role !== "owner" || !rec.list || msg.epoch !== rec.list.epoch || !memberOf(rec, msg.from) || msg.from === me().key) return;
      await publishList(rec, rec.list.members.filter((m) => m.key !== msg.from));
    },

    async open(rec, msg) {
      if (rec.status !== "active" || !rec.list) return;
      const t = now();
      if (!memberOf(rec, msg.from) || msg.epoch !== rec.list.epoch) return;
      if (!isHex(msg.round, 32) || msg.lh !== (await listHash(rec.list))) return;
      // freshness: signed ts/exp bound the open to a short window, so a recorded open cannot start a round later (M5)
      if (!Number.isInteger(msg.ts) || !Number.isInteger(msg.exp) || msg.exp < msg.ts || msg.exp - msg.ts > 2 * ROUND_TTL_MS + OPEN_SKEW_MS || t > msg.exp + OPEN_SKEW_MS || msg.ts > t + OPEN_SKEW_MS) { log("open_stale", msg.round); return; }
      const q = rec.list.questions.find((x) => x.id === msg.q);
      if (!q) return;
      if (rec.seen[msg.round]) return; // replayed round id
      // flood guard BEFORE any local work (the local query below can touch the user's files)
      const mine = (opens.keys.get(msg.from) || []).filter((x) => t - x < 60_000);
      opens.global = opens.global.filter((x) => t - x < 60_000);
      if (mine.length >= OPEN_PER_MINUTE || opens.global.length >= OPEN_GLOBAL_PER_MINUTE) return;
      mine.push(t); opens.global.push(t); opens.keys.set(msg.from, mine);
      rec.seen[msg.round] = t;
      for (const [k, v] of Object.entries(rec.seen)) if (t - v > 2 * RETENTION_MS) delete rec.seen[k];
      const keys = keysOf(rec);
      const decline = async () => { await fanOut(rec, await signed({ type: "abort", circle: rec.id, epoch: rec.list.epoch, round: msg.round, reason: "declined" }), { self: false }); };
      const active = [...rounds.values()].find((r) => r.circle === rec.id && (r.status === "joining" || r.status === "contributed") && r.deadline > t);
      if (active || keys.length < MIN_MEMBERS || keys.length > MAX_MEMBERS || historyRefusal(rec.history, q, keys, t)) { await save(); return decline(); }
      await save();
      const eph = x25519.keygen();
      const r = {
        id: msg.round, circle: rec.id, epoch: rec.list.epoch, q, members: keys, status: "joining", reason: null,
        deadline: t + Math.min(Math.max(Number(msg.ttl) || ttlMs, 1000), ttlMs),
        esk: toHex(eph.secretKey), epk: toHex(eph.publicKey), joins: {}, contribs: {}, peerHashes: {}, result: null, opener: msg.from,
      };
      rounds.set(r.id, r);
      for (const old of [...rounds.keys()]) if (rounds.size > 20) rounds.delete(old); else break;
      await fanOut(rec, await signed({ type: "join", circle: rec.id, epoch: r.epoch, round: r.id, epk: r.epk }));
      const waiting = early.get(r.id);
      early.delete(r.id);
      for (const m of waiting?.msgs || []) await dispatch(m);
    },

    async join(rec, msg) {
      const r = roundFor(rec, msg);
      if (!r || r.status !== "joining") return;
      // validated BEFORE anything is recorded: a bad or low-order key aborts the round without touching the history (M4)
      if (!validX25519(msg.epk)) return abort(rec, r, "bad_join", true);
      if (r.joins[msg.from] && r.joins[msg.from] !== msg.epk) return abort(rec, r, "duplicate", true);
      r.joins[msg.from] = msg.epk;
      if (Object.keys(r.joins).length === r.members.length && r.joins[me().key]) await contribute(rec, r);
    },

    async contrib(rec, msg) { // every member receives every masked vector and adds them itself (no combiner)
      const r = roundFor(rec, msg);
      if (!r || r.status === "done" || r.status === "aborted") return;
      if (now() > r.deadline) return; // late: the round times out
      const v = msg.v;
      if (!Array.isArray(v) || v.length !== 2 || !isHex(v[0], 16) || !isHex(v[1], 16)) return abort(rec, r, "bad_contribution", true);
      const old = r.contribs[msg.from];
      if (old) { if (canon(old) !== canon(v)) return abort(rec, r, "duplicate", true); return; }
      r.contribs[msg.from] = v;
      if (r.status === "contributed" && Object.keys(r.contribs).length === r.members.length) await finish(rec, r);
    },

    /** A peer's hash of the vectors it summed. A different hash means somebody sent different vectors to different members. */
    async result(rec, msg) {
      const r = roundFor(rec, msg);
      if (!r || r.status === "aborted" || typeof msg.hash !== "string") return;
      if (!r.result) { r.peerHashes[msg.from] = msg.hash; return; }
      if (msg.hash !== r.result.hash) flagDisputed(rec, r, msg.from);
    },

    async abort(rec, msg) {
      const r = roundFor(rec, msg);
      if (!r || r.status === "done" || r.status === "aborted" || !ABORTS.has(msg.reason)) return;
      r.status = "aborted";
      r.reason = msg.reason;
      settle(r, "aborted");
    },
  };

  function flagDisputed(rec, r, who) {
    if (r.result) r.result.disputed = true;
    const e = rec.results.find((x) => x.round === r.id);
    if (e) e.disputed = true;
    log("disputed", who);
    save().catch(() => {});
  }

  /** The live round a member message belongs to, or null (wrong epoch, unknown round, non-participant). */
  function roundFor(rec, msg) {
    const r = rounds.get(msg.round);
    if (!r || r.circle !== rec.id || msg.epoch !== r.epoch || rec.list.epoch !== r.epoch) return null;
    if (!r.members.includes(msg.from)) return null;
    return r;
  }

  async function abort(rec, r, reason, tell = false) {
    if (r.status === "done" || r.status === "aborted") return;
    r.status = "aborted";
    r.reason = reason;
    settle(r, "aborted");
    if (tell) await fanOut(rec, await signed({ type: "abort", circle: rec.id, epoch: r.epoch, round: r.id, reason }), { self: false });
  }

  async function contribute(rec, r) {
    const t = now();
    // my masked vector is about to leave: from here a value may leak, so the round is on the history as pending (the joins
    // were validated one by one before this point)
    rec.history = rec.history.filter((e) => t - e.t < RETENTION_MS);
    rec.history.push({ q: r.q.id, fp: questionFingerprint(r.q), set: r.members, t, st: "pending", round: r.id });
    await save();
    let x = 0, n = 0;
    try {
      const lv = await localValue(r.q, { circle: rec.id });
      // out of range (or not a number) is rejected here, and sent as an absent answer: masked zero, count 0
      if (lv && lv.answered && typeof lv.value === "number" && Number.isFinite(lv.value) && lv.value >= r.q.lo && lv.value <= r.q.hi) { x = lv.value; n = 1; }
    } catch { x = 0; n = 0; }
    const peers = Object.fromEntries(Object.entries(r.joins));
    const v = await maskVector({ circle: rec.id, epoch: r.epoch, round: r.id, me: me().key, esk: r.esk, peers, x, n });
    r.status = "contributed";
    const msg = await signed({ type: "contrib", circle: rec.id, epoch: r.epoch, round: r.id, v });
    // privacy meter: a contribution is derived from the member's files (one per round, however many members receive it)
    try { globalThis.pocagiMeter?.mark?.("files", enc.encode(canon(msg)).length); } catch { /* the meter must not break the protocol */ }
    await fanOut(rec, msg); // to every member and to myself
  }

  async function finish(rec, r) {
    if (r.finished) return;
    const vectors = r.members.map((k) => r.contribs[k]);
    const tot = addVectors(vectors);
    const n = tot?.count;
    const { lo, hi, stat } = r.q;
    if (!tot || !Number.isInteger(n) || n < 0 || n > r.members.length) return abort(rec, r, "bad_contribution", true);
    if (n < MIN_ANSWERED) return abort(rec, r, "below_minimum", true);
    // a total no honest set of values inside [lo, hi] can make means somebody lied (or a mask failed): publish nothing
    if (tot.sum < Math.min(0, lo * n) - 1e-6 || tot.sum > Math.max(0, hi * n) + 1e-6) return abort(rec, r, "bad_contribution", true);
    const raw = stat === "mean" ? tot.sum / n : tot.sum;
    const value = roundTo(raw, r.q.step);
    const hash = await sha256Hex(canon(vectors));
    if (r.finished) return;
    r.finished = true;
    r.status = "done";
    r.result = { value, answered: n, participants: r.members.length, hash };
    settle(r, "ok");
    rec.results.unshift({ q: r.q.id, round: r.id, label: r.q.label, stat: r.q.stat, value, answered: n, participants: r.members.length, epoch: r.epoch, t: now() });
    rec.results.length = Math.min(rec.results.length, 30);
    await save();
    if (Object.values(r.peerHashes).some((h) => h !== hash)) flagDisputed(rec, r, "peer");
    await fanOut(rec, await signed({ type: "result", circle: rec.id, epoch: r.epoch, round: r.id, hash }), { self: false });
  }

  // ---- public API
  const api = {
    async init() { await load(); return { key: me().key, dh: me().dhPub }; },

    /** Receive a sealed envelope (an object, or its JSON text). Never throws. */
    receive(env) {
      return serial(async () => {
        try {
          await load();
          if (typeof env === "string") env = JSON.parse(env);
          const msg = await openEnvelope(env, me().dh, me().dhPub, { circles: Object.keys(S.circles), t: now() });
          if (!msg || typeof msg !== "object" || typeof msg.type !== "string" || typeof msg.circle !== "string") return false;
          if (!(await verifyMessage(msg))) { log("bad_signature", msg.type); return false; }
          const rec = S.circles[msg.circle];
          if (!rec) return false;
          if (msg.type !== "req" && msg.type !== "list") {
            if (!rec.list || !memberOf(rec, msg.from)) { log("not_member", msg.type); return false; }
            if (msg.epoch !== rec.list.epoch) { log("stale_epoch", msg.type); return false; }
            // a join/contrib/result/abort can overtake the `open` that creates its round on another link: keep it briefly
            if (EARLY.has(msg.type) && isHex(msg.round, 32) && !rounds.has(msg.round)) { stash(msg); return true; }
          }
          await dispatch(msg);
          return true;
        } catch (e) { log("error", String(e?.message || e)); return false; }
      });
    },

    createCircle({ name, label, questions }) {
      return serial(async () => {
        await load();
        name = String(name || "").trim();
        label = String(label || "").trim();
        if (!name || name.length > 60) throw new Error("Give the circle a name (up to 60 characters).");
        if (!label || label.length > 40) throw new Error("Give your organisation a name (up to 40 characters).");
        if (!Array.isArray(questions) || !questions.length || questions.length > MAX_QUESTIONS) throw new Error("Pick between 1 and 20 questions.");
        const qs = [], ids = new Set(), fps = new Set();
        for (const q of questions) {
          const v = validateQuestion(q);
          if (!v.ok || ids.has(v.q.id)) throw new Error(GENERIC_NO);
          if (fps.has(questionFingerprint(v.q))) throw new Error("Two questions measure the same column. Keep one.");
          fps.add(questionFingerprint(v.q));
          ids.add(v.q.id);
          qs.push(v.q);
        }
        const nonce = toHex(rng(16));
        const id = await circleIdFor(me().key, nonce);
        const rec = { id, role: "owner", status: "active", owner: { key: me().key, dh: me().dhPub }, nonce, name, label, list: null, pending: [], history: [], results: [], seen: {} };
        S.circles[id] = rec;
        await publishList(rec, [{ key: me().key, dh: me().dhPub, label }], qs);
        return id;
      });
    },

    /** The invite string for a circle I own: `pc1.<circle id>.<owner key>.<owner X25519 key>`. */
    async invite(circleId) {
      await load();
      const rec = S.circles[circleId];
      if (!rec || rec.role !== "owner") throw new Error("Only the owner can invite.");
      return `pc1.${rec.id}.${rec.owner.key}.${rec.owner.dh}`;
    },

    /** Accept an invite: remember the pinned circle and owner, and ask the owner to add me. */
    joinCircle(invite, label) {
      return serial(async () => {
        await load();
        const m = /^pc1\.([0-9a-f]{32})\.([0-9a-f]{64})\.([0-9a-f]{64})$/.exec(String(invite || "").trim());
        if (!m) throw new Error("That invite does not look right.");
        label = String(label || "").trim();
        if (!label || label.length > 40) throw new Error("Give your organisation a name (up to 40 characters).");
        const [, id, key, dh] = m;
        if (key === me().key) throw new Error("You own this circle.");
        const old = S.circles[id];
        if (old && (old.status === "left" || old.status === "removed")) delete S.circles[id];
        if (!S.circles[id]) S.circles[id] = { id, role: "member", status: "invited", owner: { key, dh }, nonce: null, name: "Circle", label, list: null, pending: [], history: [], results: [], seen: {}, asked: 0 };
        await save();
        await requestMembership(S.circles[id]);
        changed();
        return id;
      });
    },

    approve(circleId, key) {
      return serial(async () => {
        await load();
        const rec = S.circles[circleId];
        if (!rec || rec.role !== "owner") throw new Error("Only the owner can add members.");
        const p = rec.pending.find((x) => x.key === key);
        if (!p) throw new Error("No such request.");
        if (rec.list.members.length >= MAX_MEMBERS) throw new Error(`A circle has at most ${MAX_MEMBERS} members.`);
        if (rec.list.members.some((m) => labelKey(m.label) === labelKey(p.label))) throw new Error("Another member already has that organisation name. One key per organisation.");
        rec.pending = rec.pending.filter((x) => x.key !== key);
        await publishList(rec, [...rec.list.members, { key: p.key, dh: p.dh, label: p.label }]);
      });
    },

    reject(circleId, key) {
      return serial(async () => {
        await load();
        const rec = S.circles[circleId];
        if (!rec || rec.role !== "owner") return;
        rec.pending = rec.pending.filter((x) => x.key !== key);
        await save();
        changed();
      });
    },

    removeMember(circleId, key) {
      return serial(async () => {
        await load();
        const rec = S.circles[circleId];
        if (!rec || rec.role !== "owner" || key === me().key || !memberOf(rec, key)) throw new Error("Cannot remove that member.");
        await publishList(rec, rec.list.members.filter((m) => m.key !== key));
      });
    },

    /** Leave a circle I am a member of (the owner cannot leave its own circle). */
    leave(circleId) {
      return serial(async () => {
        await load();
        const rec = S.circles[circleId];
        if (!rec || rec.role !== "member") throw new Error("Cannot leave that circle.");
        if (rec.list && rec.status === "active") await sendTo(rec, rec.owner.key, await signed({ type: "leave", circle: rec.id, epoch: rec.list.epoch }));
        rec.status = "left";
        abortRounds(rec.id, "stale_epoch");
        await save();
        changed();
      });
    },

    /** Start a round of catalogue question `qid`. {ok, round} or {ok:false, reason}. */
    startRound(circleId, qid) {
      return serial(async () => {
        await load();
        const rec = S.circles[circleId];
        const no = (code) => ({ ok: false, code, reason: REASONS[code] });
        if (!rec || rec.status !== "active" || !rec.list || !memberOf(rec, me().key)) return no("not_member");
        const q = rec.list.questions.find((x) => x.id === qid);
        if (!q) return no("no_question");
        const keys = keysOf(rec);
        if (keys.length < MIN_MEMBERS) return no("too_few");
        if (keys.length > MAX_MEMBERS) return no("too_many");
        const t = now();
        if ([...rounds.values()].some((r) => r.circle === rec.id && (r.status === "joining" || r.status === "contributed") && r.deadline > t)) return no("busy");
        const h = historyRefusal(rec.history, q, keys, t);
        if (h) return no(h);
        const round = toHex(rng(16));
        await fanOut(rec, await signed({ type: "open", circle: rec.id, epoch: rec.list.epoch, round, q: q.id, lh: await listHash(rec.list), ttl: ttlMs, exp: t + ttlMs }));
        return { ok: true, round };
      });
    },

    /** Time passes: time out rounds, retry membership requests. */
    tick() {
      return serial(async () => {
        await load();
        const t = now();
        for (const r of rounds.values()) {
          if ((r.status === "joining" || r.status === "contributed") && t > r.deadline) { r.status = "aborted"; r.reason = "timeout"; settle(r, "aborted"); }
        }
        for (const rec of Object.values(S.circles)) if (rec.status === "invited" && t - (rec.askedAt || 0) > 4000 && (rec.asked || 0) < 30) await requestMembership(rec);
        changed();
      });
    },

    /** Everything the UI shows. Plain data. */
    async snapshot() {
      await load();
      const t = now();
      const circles = Object.values(S.circles).map((rec) => {
        const round = [...rounds.values()].filter((r) => r.circle === rec.id).pop();
        return {
          id: rec.id, name: rec.name, role: rec.role, status: rec.status, label: rec.label, epoch: rec.list?.epoch ?? 0,
          members: (rec.list?.members || []).map((m) => ({ key: m.key, label: m.label, me: m.key === me().key })),
          questions: rec.list?.questions || [], pending: rec.pending.map((p) => ({ key: p.key, label: p.label, fp: p.key.slice(0, 8) })),
          results: rec.results.slice(0, 10),
          round: round ? { id: round.id, q: round.q.id, status: round.status, reason: round.reason, joined: Object.keys(round.joins).length, of: round.members.length, secondsLeft: Math.max(0, Math.round((round.deadline - t) / 1000)), result: round.result } : null,
          warning: WARNING,
        };
      });
      return { key: me().key, circles };
    },

    events: () => events.slice(),
    /** Test hook: this device's keys (the tests forge other members' messages with them). */
    async _identity() { await load(); return { ...me() }; },
    /** Test hook: the stored history of a circle. */
    async _history(circleId) { await load(); return S.circles[circleId]?.history || []; },
  };

  async function requestMembership(rec) {
    rec.asked = (rec.asked || 0) + 1;
    rec.askedAt = now();
    await send(rec.owner.key, await seal(await signed({ type: "req", circle: rec.id, dh: me().dhPub, label: rec.label }), rec.owner.dh, now()));
  }

  return api;
}
