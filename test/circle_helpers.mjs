// Shared rig for the circle tests: N engines on a loopback "mesh" with a fake clock. Delivery is queued (never awaited by the
// sender), like a real transport, and every envelope that crosses is recorded in `wire` for the relay-view tests.
import { createCircles, seal, signMessage, canon, listHash } from "../src/docs/circle.js";

export const MEM = () => { const m = new Map(); return { get: async (k) => structuredClone(m.get(k)), put: async (k, v) => void m.set(k, structuredClone(v)), m }; };
export const sleep = (ms = 0) => new Promise((r) => setTimeout(r, ms));
export async function until(pred, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await pred();
    if (v) return v;
    if (Date.now() > end) throw new Error("timeout waiting for condition");
    await sleep(5);
  }
}

export const Q_MARGIN = { id: "gross_margin_pct", label: "Gross margin %", column: "margin", stat: "mean", lo: 0, hi: 100, step: 0.1 };
export const Q_PAYROLL = { id: "payroll_total", label: "Payroll total", column: "payroll", stat: "sum", lo: 0, hi: 1_000_000, step: 1000, cooldown_days: 7 };

/** n engines (index 0 is the owner) already joined in one circle with the given questions. values[i] = member i's number (null: cannot answer). */
export async function rig(n, { values, questions = [Q_MARGIN], clock = { t: 1_700_000_000_000 }, ttl = 60_000, join = true } = {}) {
  const wire = [];
  const byKey = new Map();
  const r = { wire, clock, engines: [], byKey, calls: [], intercept: null, drop: new Set() };
  const vals = values || Array.from({ length: n }, (_, i) => 40 + i);
  for (let i = 0; i < n; i++) {
    const store = MEM();
    let eng;
    const e = (eng = createCircles({
      store, now: () => clock.t, ttlMs: ttl,
      send: async (to, env) => {
        wire.push({ from: i, to, env });
        const target = byKey.get(to);
        if (!target || r.drop.has(i)) return;
        const fn = r.intercept;
        setTimeout(async () => {
          const out = fn ? await fn({ from: i, to: target.idx, env }) : [env];
          for (const x of out || []) target.engine.receive(x);
        }, 0);
      },
      localValue: async (q) => { r.calls.push({ i, q: q.id }); const v = r.values[i]; return v === null || v === undefined ? { answered: false } : { answered: true, value: typeof v === "function" ? v(q) : v }; },
    }));
    const id = await e.init();
    byKey.set(id.key, { engine: e, idx: i });
    r.engines.push(Object.assign(e, { idx: i, key: id.key, store }));
  }
  r.values = vals;
  forgeClock = clock;
  r.addMembers = (a, b) => addMembers(r, a, b);
  r.owner = r.engines[0];
  r.circle = await r.owner.createCircle({ name: "Test circle", label: "Org 0", questions });
  if (join) await r.addMembers(1, n);
  return r;
}

export async function addMembers(r, from, to) {
  const invite = await r.owner.invite(r.circle);
  for (let i = from; i < to; i++) {
    await r.engines[i].joinCircle(invite, `Org ${i}`);
    await until(async () => (await r.owner.snapshot()).circles[0].pending.some((p) => p.label === `Org ${i}`));
    const p = (await r.owner.snapshot()).circles[0].pending.find((x) => x.label === `Org ${i}`);
    await r.owner.approve(r.circle, p.key);
    await until(async () => { const c = (await r.engines[i].snapshot()).circles[0]; return c.status === "active" && c.epoch === (await r.owner.snapshot()).circles[0].epoch; });
  }
  await settle(r);
}
export const settle = async (r) => { await until(async () => { const e = (await r.owner.snapshot()).circles[0].epoch; for (const g of r.engines) { const s = (await g.snapshot()).circles.find((c) => c.id === r.circle); if (s && s.status === "active" && s.epoch !== e) return false; } return true; }); };

/** Run a round from engine `from`; resolves with every member's round view once it is done or aborted. */
export async function runRound(r, qid = "gross_margin_pct", from = 0, { wait = true } = {}) {
  const res = await r.engines[from].startRound(r.circle, qid);
  if (!res.ok || !wait) return { start: res };
  const states = await until(async () => {
    const all = await Promise.all(r.engines.map(async (e) => (await e.snapshot()).circles.find((c) => c.id === r.circle)?.round));
    const live = all.filter(Boolean);
    return live.length && live.every((x) => x.id === res.round && (x.status === "done" || x.status === "aborted")) ? live : null;
  }).catch(() => null);
  return { start: res, states };
}

/** Forge a signed, sealed message as engine `as` to engine `to` (tests only). */
let forgeClock = { t: 1_700_000_000_000 };
export async function forge(as, to, body, ts = forgeClock.t) {
  const id = await as._identity();
  const rcp = await to._identity();
  const msg = await signMessage(body, id.seed, id.key, ts);
  return seal(msg, rcp.dhPub, forgeClock.t);
}
/** An `open` body with a fresh ts/exp window (the engine refuses opens without one). */
export const freshOpen = (body, ts = forgeClock.t) => ({ ...body, exp: ts + 60_000 });
export { canon, listHash };

/**
 * Intercept contributions: the FIRST contribution seen picks the victim (the combiner never sends one, so the victim is never
 * the combiner); `fn({from, to, env, msg})` returns the envelopes to deliver in its place, for the victim's contributions only.
 */
export function tamperVictim(r, fn, { holdOthers = false } = {}) {
  let victim = null;
  // holdOthers: each member gets the victim's (tampered) vectors before any other member's, so no honest member can complete
  // the round, and publish, before it has seen what the victim sent. Without it the victim's real vector may be the last one a
  // member needs, and that member finishes before the extra vector arrives (test 5 was flaky for exactly that reason).
  const released = new Map(); // recipient -> {promise, resolve}
  const gate = (to) => {
    if (!released.has(to)) { let resolve; const promise = new Promise((a) => (resolve = a)); released.set(to, { promise, resolve }); }
    return released.get(to);
  };
  r.intercept = async ({ from, to, env }) => {
    const m = await (async () => { const { openEnvelope } = await import("../src/docs/circle.js"); const id = await r.engines[to]._identity(); return openEnvelope(env, id.dh, id.dhPub); })();
    if (m?.type !== "contrib") return [env];
    if (victim === null) victim = from;
    if (from !== victim) {
      if (holdOthers) await gate(to).promise;
      return [env];
    }
    const out = await fn({ from, to, env, msg: m });
    // release only after these envelopes are handed to the recipient (the sender delivers them right after this returns)
    if (holdOthers) setTimeout(() => gate(to).resolve(), 0);
    return out;
  };
  return () => victim;
}
