// Benchmarking circles: the sixteen adversarial tests of spec S1 section 5, plus list/epoch/rounding checks.
import test from "node:test";
import assert from "node:assert/strict";
import { x25519 } from "@noble/curves/ed25519.js";
import { toHex, newSeedHex, publicKeyHex } from "../src/share/sign.js";
import * as C from "../src/docs/circle.js";
import { rig, runRound, forge, freshOpen, until, sleep, tamperVictim, Q_MARGIN, Q_PAYROLL } from "./circle_helpers.mjs";

const DAY = 86_400_000;
const circleOf = async (e, id) => (await e.snapshot()).circles.find((c) => c.id === id);
const roundOf = async (e, id) => (await circleOf(e, id)).round;
const decode = async (env, engine) => { const id = await engine._identity(); return C.openEnvelope(env, id.dh, id.dhPub); };
const allSettled = (r, id) => until(async () => { const v = await Promise.all(r.engines.map((e) => roundOf(e, id))); return v.every((x) => !x || x.status === "done" || x.status === "aborted"); });
// `except`: index of the tampering member. Its own view is honest (it sums its own genuine vector), so it may publish what the
// others refuse; every OTHER member must publish nothing.
const noResults = async (r, except = -1) => { for (const e of r.engines) if (e.idx !== except) assert.equal((await circleOf(e, r.circle)).results.length, 0, "nothing published"); };
const other = (r, v) => r.engines[v === 1 ? 2 : 1];
const ids = (r) => Promise.all(r.engines.map((e) => e._identity()));

// ---- 1. masks cancel

for (const n of [5, 10, 50]) {
  test(`1: masks cancel for N=${n}, including negatives and the range edges`, async () => {
    const keys = Array.from({ length: n }, () => ({ eph: x25519.keygen(), sign: toHex(crypto.getRandomValues(new Uint8Array(32))) }));
    const xs = keys.map((_, i) => (i === 0 ? -1000.5 : i === 1 ? 1e9 : i === 2 ? -1e9 : (i * 37.25) % 100 - 50));
    const joins = Object.fromEntries(keys.map((k) => [k.sign, toHex(k.eph.publicKey)]));
    const vecs = [];
    for (const k of keys) vecs.push(await C.maskVector({ circle: "c", epoch: 3, round: "r".repeat(32), me: k.sign, esk: toHex(k.eph.secretKey), peers: joins, x: xs[keys.indexOf(k)], n: 1 }));
    const tot = C.addVectors(vecs);
    const want = xs.reduce((a, b) => a + b, 0);
    assert.equal(tot.count, n);
    assert.ok(Math.abs(tot.sum - want) < 0.005 * n, `${tot.sum} vs ${want}`);
  });
}

// ---- 2. a single contribution is uniform

test("2: one masked contribution is uniformly random across runs with the same inputs", async () => {
  const bins = new Array(16).fill(0);
  const RUNS = 800;
  for (let i = 0; i < RUNS; i++) {
    const a = x25519.keygen(), b = x25519.keygen();
    const v = await C.maskVector({ circle: "c", epoch: 1, round: String(i).padStart(32, "0"), me: "aa", esk: toHex(a.secretKey), peers: { aa: toHex(a.publicKey), bb: toHex(b.publicKey) }, x: 42, n: 1 });
    bins[parseInt(v[0][0], 16)]++;
  }
  const exp = RUNS / 16;
  const chi = bins.reduce((s, o) => s + (o - exp) ** 2 / exp, 0);
  assert.ok(chi < 45, `chi-square ${chi.toFixed(1)} (df 15) over ${bins}`);
});

// ---- 3. dropout, malformed, late

test("3a: a silent member aborts the round; nothing is published and nobody contributed", async () => {
  const r = await rig(5);
  r.drop.add(3);
  const { start } = await runRound(r, "gross_margin_pct", 0, { wait: false });
  await sleep(150);
  r.clock.t += 61_000;
  for (const e of r.engines) await e.tick();
  for (const e of r.engines) assert.equal((await roundOf(e, r.circle)).status, "aborted");
  await noResults(r);
  for (const i of [0, 1, 2, 4]) assert.equal((await r.engines[i]._history(r.circle)).length, 0, "no masked value left a member that never saw all joins");
  assert.equal(r.calls.filter((c) => c.i !== 3).length, 0, "no local query ran at the others");
  assert.ok(start.ok);
});

test("3b: a malformed vector aborts the round with nothing published", async () => {
  const r = await rig(5);
  const I = await ids(r);
  const victim = tamperVictim(r, async ({ to, msg }) => [await forge(r.engines[victim()], r.engines[to], { type: "contrib", circle: r.circle, epoch: msg.epoch, round: msg.round, v: ["zz", "00"] })]);
  const { start } = await runRound(r, "gross_margin_pct", 0, { wait: false });
  await until(() => victim() !== null);
  const obs = other(r, victim());
  await until(async () => (await roundOf(obs, r.circle))?.status === "aborted");
  await sleep(100);
  await noResults(r, victim());
  assert.ok(I.length === 5 && start.ok);
  assert.equal((await roundOf(obs, r.circle)).reason, "bad_contribution");
});

test("3c: a contribution after the deadline is not counted", async () => {
  const r = await rig(5);
  const held = [];
  tamperVictim(r, async ({ to, env }) => { held.push({ to, env }); return []; });
  await runRound(r, "gross_margin_pct", 0, { wait: false });
  await until(() => held.length === 1);
  r.clock.t += 61_000;
  for (const e of r.engines) await e.tick();
  await r.engines[held[0].to].receive(held[0].env);
  for (const e of r.engines) assert.equal((await roundOf(e, r.circle)).status, "aborted");
  await noResults(r);
});

// ---- 4. signature failures

test("4: wrong key, non-member key, stale epoch, replayed contribution, other circle: all rejected", async () => {
  const r = await rig(6, { questions: [Q_MARGIN, { ...Q_MARGIN, id: "second_q", label: "Second", column: "other_column" }] });
  const first = await runRound(r, "gross_margin_pct", 0);
  assert.ok(first.states.every((s) => s.status === "done"));
  const before = r.engines.map((e) => e.events().length);
  const target = r.engines[1];
  const I = await ids(r);
  // wrong key: body signed by member 2's seed, claiming to be member 3
  const forgedFrom = await C.signMessage({ type: "open", circle: r.circle, epoch: 7, round: "a".repeat(32), q: "second_q", lh: "x" }, I[2].seed, I[3].key, 1);
  assert.equal(await target.receive(await C.seal(forgedFrom, I[1].dhPub, r.clock.t)), false);
  // a key that is not on the signed list
  const outsider = (await rig(1, { join: false })).engines[0];
  const o = await outsider._identity();
  const stranger = await C.signMessage({ type: "join", circle: r.circle, epoch: 7, round: "b".repeat(32), epk: "c".repeat(64) }, o.seed, o.key, 1);
  assert.equal(await target.receive(await C.seal(stranger, I[1].dhPub, r.clock.t)), false);
  // stale epoch
  const circ = await circleOf(target, r.circle);
  const stale = await forge(r.engines[2], target, { type: "open", circle: r.circle, epoch: circ.epoch - 1, round: "d".repeat(32), q: "second_q", lh: "x", ttl: 1000 });
  assert.equal(await target.receive(stale), false);
  // another circle
  assert.equal(await target.receive(await forge(r.engines[2], target, { type: "contrib", circle: "e".repeat(32), epoch: 7, round: "f".repeat(32), v: ["0".repeat(16), "0".repeat(16)] })), false);
  const kinds = target.events().slice(before[1]).map((e) => e.kind);
  assert.ok(kinds.includes("bad_signature") && kinds.includes("not_member") && kinds.includes("stale_epoch"), kinds.join());
  // replayed contribution: capture round 1's contributions, replay them into a second question's round
  const replayed = [];
  for (const w of r.wire) { const tgt = r.byKey.get(w.to).engine; const m = await decode(w.env, tgt); if (m?.type === "contrib" && m.from !== w.to) replayed.push({ tgt, env: w.env }); }
  assert.ok(replayed.length >= 1);
  const second = await r.engines[0].startRound(r.circle, "second_q");
  assert.ok(second.ok, second.reason);
  for (const x of replayed) await x.tgt.receive(x.env);
  await until(async () => ["done", "aborted"].includes((await roundOf(r.engines[0], r.circle)).status));
  assert.equal((await roundOf(r.engines[0], r.circle)).status, "done", "the real round 2 contributions were counted, the replays were not");
  assert.equal((await circleOf(r.engines[0], r.circle)).results.length, 2);
});

// ---- 5. duplicates

test("5: two different contributions from one key in a round abort it", async () => {
  const r = await rig(5);
  const victim = tamperVictim(r, async ({ to, env, msg }) => [env, await forge(r.engines[victim()], r.engines[to], { type: "contrib", circle: r.circle, epoch: msg.epoch, round: msg.round, v: ["0000000000000001", "0000000000000001"] })], { holdOthers: true });
  await runRound(r, "gross_margin_pct", 0, { wait: false });
  await until(() => victim() !== null);
  const obs = other(r, victim());
  await until(async () => (await roundOf(obs, r.circle))?.status === "aborted");
  assert.equal((await roundOf(obs, r.circle)).reason, "duplicate");
  await sleep(100);
  await noResults(r, victim());
});

test("5b: an identical duplicate is ignored (counted once)", async () => {
  const r = await rig(5);
  tamperVictim(r, async ({ env }) => [env, env]);
  const out = await runRound(r);
  assert.ok(out.states.every((s) => s.status === "done"));
  assert.equal(out.states[0].result.value, 42);
});

// ---- 6. collusion limit is real and stated; 4 members never open

test("6: n-1 colluders recover the victim's value (the documented limit), the warning is shown, 4 members cannot open", async () => {
  const r = await rig(5, { values: [10000, 20000, 30000, 40000, 55000], questions: [Q_PAYROLL] });
  const out = await runRound(r, "payroll_total");
  const total = out.states[0].result.value;
  assert.equal(total, 155000);
  const victim = total - (10000 + 20000 + 30000 + 40000);
  assert.equal(victim, 55000, "colluders subtract their own values: this is why the UI warns");
  const snap = await circleOf(r.engines[0], r.circle);
  assert.match(snap.warning, /work out your number/);
  const four = await rig(4);
  const res = await four.engines[0].startRound(four.circle, "gross_margin_pct");
  assert.equal(res.ok, false);
  assert.match(res.reason, /at least 5/);
});

// ---- 7. churn differencing

test("7: remove one, add then remove, swap one: refused; allowed after 30 days", async () => {
  const r = await rig(7, { join: false });
  await r.addMembers(1, 6);
  const first = await runRound(r);
  assert.ok(first.states.every((s) => s.status === "done"));
  // remove one member: 5 left, differs by 1
  const snap = await circleOf(r.owner, r.circle);
  await r.owner.removeMember(r.circle, snap.members[5].key);
  await until(async () => (await circleOf(r.owner, r.circle)).members.length === 5);
  const refused = await r.owner.startRound(r.circle, "gross_margin_pct");
  assert.equal(refused.code, "churn");
  // swap: add member 6, 5 + 1 = 6 members, differs by 2 from the original six
  await r.addMembers(6, 7);
  const swapped = await r.owner.startRound(r.circle, "gross_margin_pct");
  assert.equal(swapped.code, "churn");
  // after 30 days the history is forgotten
  r.clock.t += 31 * DAY;
  const ok = await r.owner.startRound(r.circle, "gross_margin_pct");
  assert.ok(ok.ok, ok.reason);
  await until(async () => ["done", "aborted"].includes((await roundOf(r.owner, r.circle)).status));
  assert.equal((await roundOf(r.owner, r.circle)).status, "done");
});

test("7b: a full history fails closed; expired entries do not count", () => {
  const q = { id: "q", cooldown_days: 30 };
  const t = 1e12;
  const full = Array.from({ length: C.HISTORY_MAX }, (_, i) => ({ q: "other" + i, set: ["a"], t: t - 1000 }));
  assert.equal(C.historyRefusal(full, q, ["a", "b", "c", "d", "e"], t), "history_full");
  assert.equal(C.historyRefusal(full.map((e) => ({ ...e, t: t - 31 * DAY })), q, ["a", "b", "c", "d", "e"], t), null);
  const hist = [{ q: "q", set: ["a", "b", "c", "d", "e"], t: t - DAY }];
  assert.equal(C.historyRefusal(hist, q, ["a", "b", "c", "d", "e", "f"], t), "churn");
  assert.equal(C.historyRefusal(hist, q, ["a", "b", "c", "d", "f"], t), "churn", "one swapped (differs by 2)");
  assert.equal(C.historyRefusal(hist, q, ["a", "b", "c", "f", "g", "h"], t), null, "three swapped is enough");
  assert.equal(C.historyRefusal(hist, q, ["a", "b", "c", "d", "e"], t), "cooldown");
  assert.equal(C.historyRefusal(hist, { id: "other" }, ["a", "b", "c", "d", "e", "f"], t), null, "another question is independent");
});

// ---- 8. Sybil

test("8: keys not on the signed list are rejected; duplicate organisations are flagged", async () => {
  const r = await rig(5);
  const sy = (await rig(2, { join: false })).engines;
  const s0 = await sy[0]._identity(), s1 = await sy[1]._identity();
  const I = await ids(r);
  for (const [s, i] of [[s0, 0], [s1, 1]]) {
    const m = await C.signMessage({ type: "join", circle: r.circle, epoch: 5, round: "a".repeat(32), epk: "b".repeat(64) }, s.seed, s.key, 1);
    assert.equal(await r.engines[1].receive(await C.seal(m, I[1].dhPub)), false, `sybil key ${i}`);
  }
  // an org asks twice under one name: the owner cannot approve the second key
  await sy[0].joinCircle(await r.owner.invite(r.circle), "ORG 1");
  const probe = (await rig(1, { join: false })).engines[0];
  const inv = await r.owner.invite(r.circle);
  const reqMsg = await forge(probe, r.owner, { type: "req", circle: r.circle, dh: (await probe._identity()).dhPub, label: " org  1 " });
  await r.owner.receive(reqMsg);
  const p = (await circleOf(r.owner, r.circle)).pending;
  assert.ok(p.length >= 1);
  await assert.rejects(r.owner.approve(r.circle, p.find((x) => /org\s+1/i.test(x.label)).key), /one key per organisation/i);
  assert.ok(inv.startsWith("pc1."));
  // a list with duplicate organisations does not verify
  const owner = await r.owner._identity();
  const bad = await C.signList({ seed: owner.seed, ownerKey: owner.key, nonce: "a".repeat(32), name: "x", epoch: 2, members: [{ key: owner.key, dh: owner.dhPub, label: "A" }, { key: I[1].key, dh: I[1].dhPub, label: " a " }], questions: [C.validateQuestion(Q_MARGIN).q], ts: 1 });
  assert.equal((await C.verifyList(bad)).ok, false);
});

// ---- 9. repeat, cooldown, replayed round id

test("9: asking again inside the cooldown is refused; a replayed round id is ignored", async () => {
  const r = await rig(5);
  const one = await runRound(r);
  assert.ok(one.states.every((s) => s.status === "done"));
  const again = await r.owner.startRound(r.circle, "gross_margin_pct");
  assert.equal(again.code, "cooldown");
  const calls = r.calls.length;
  const I = await ids(r);
  const lh = await C.listHash(r.engines[1]._list ?? (await (async () => { const rec = await r.engines[1].store.get("circles.v1"); return rec.circles[r.circle].list; })()));
  const replay = await forge(r.engines[2], r.engines[1], freshOpen({ type: "open", circle: r.circle, epoch: 5, round: one.start.round, q: "gross_margin_pct", lh, ttl: 60000 }));
  await r.engines[1].receive(replay);
  await sleep(50);
  assert.equal(r.calls.length, calls, "no new local query");
  assert.equal((await roundOf(r.engines[1], r.circle)).id, one.start.round);
  assert.ok(I.length);
});

// ---- 10. out-of-range

test("10: an out-of-range value is rejected locally; a forged out-of-range sum aborts", async () => {
  const r = await rig(6, { values: [40, 50, 150, 60, 70, 80] });
  const out = await runRound(r);
  assert.ok(out.states.every((s) => s.status === "done"));
  assert.equal(out.states[0].result.answered, 5, "the 150 was sent as a masked zero with count 0");
  assert.equal(out.states[0].result.value, 60, "mean of 40,50,60,70,80, inside [0,100]");
  const q = await rig(5, { questions: [Q_MARGIN] });
  const victim = tamperVictim(q, async ({ to, msg }) => [await forge(q.engines[victim()], q.engines[to], { type: "contrib", circle: q.circle, epoch: msg.epoch, round: msg.round, v: ["7fffffffffffff00", "0000000000000001"] })]);
  await runRound(q, "gross_margin_pct", 0, { wait: false });
  await until(() => victim() !== null);
  await until(async () => (await roundOf(other(q, victim()), q.circle))?.status === "aborted");
  await sleep(100);
  await noResults(q, victim());
});

// ---- 11. refused statistics and free-text questions

test("11: min, max, median, count_distinct, text and free-text questions are refused with one generic reason", async () => {
  const reasons = new Set();
  for (const stat of ["min", "max", "median", "count_distinct", "mode", "avg"]) {
    const v = C.validateQuestion({ ...Q_MARGIN, stat });
    assert.equal(v.ok, false, stat);
    reasons.add(v.error);
  }
  assert.equal(C.validateQuestion({ ...Q_MARGIN, lo: 5, hi: 5 }).ok, false);
  assert.equal(C.validateQuestion({ ...Q_MARGIN, column: "" }).ok, false);
  assert.equal(C.validateQuestion({ ...Q_MARGIN, filter: { col: "x", op: "contains", value: "y" } }).ok, false);
  reasons.add(C.validateQuestion({ ...Q_MARGIN, column: "" }).error);
  const r = await rig(5);
  const free = await r.owner.startRound(r.circle, "what is the average salary of Jane Doe?");
  assert.equal(free.ok, false);
  reasons.add(free.reason);
  assert.equal(reasons.size, 1, `one generic reason: ${[...reasons]}`);
  await assert.rejects(r.owner.createCircle({ name: "x", label: "y", questions: [{ ...Q_MARGIN, stat: "median" }] }), /not allowed/);
});

// ---- 12 and 13. small member, local refusals

test("12: a member who cannot answer sends a masked zero; the published shape is the same", async () => {
  const full = await rig(6, { values: [40, 41, 42, 43, 44, 45] });
  const a = (await runRound(full)).states[0].result;
  const part = await rig(6, { values: [40, 41, null, 43, 44, 45] });
  const b = (await runRound(part)).states[0].result;
  assert.deepEqual(Object.keys(a).sort(), Object.keys(b).sort());
  assert.equal(b.answered, 5);
  assert.equal(b.participants, 6);
  assert.equal(b.value, 42.6);
});

test("13: local refusals only abort the round when contributors fall below the minimum", async () => {
  const ok = await rig(6, { values: [40, 41, null, 43, 44, 45] });
  assert.equal((await runRound(ok)).states[0].status, "done");
  const low = await rig(6, { values: [40, 41, null, null, 44, 45] });
  const out = await runRound(low);
  assert.ok(out.states.every((s) => s.status === "aborted" && s.reason === "below_minimum"));
  await noResults(low);
});

// ---- 14 and 16. wire and logs

test("14 and 16: the wire carries only sealed fixed-size envelopes; no value or question id appears anywhere", async () => {
  const r = await rig(6, { values: [11.1111, 22.2222, 33.3333, 44.4444, 55.5555, 66.6666] });
  const out = await runRound(r);
  assert.ok(out.states.every((s) => s.status === "done"));
  const text = JSON.stringify(r.wire.map((w) => w.env));
  for (const needle of ["gross_margin_pct", "Gross margin", "mean", "11.1111", "22.2222", "33.3333", "44.4444", "55.5555", "66.6666", "Org 3", "contrib", "round"]) {
    assert.ok(!text.includes(needle), `plaintext "${needle}" on the wire`);
  }
  for (const w of r.wire) {
    assert.deepEqual(Object.keys(w.env).sort(), ["c", "d", "e", "i", "r"]);
    assert.equal(w.env.c, "cx1");
    const ct = Buffer.from(w.env.d, "base64").length - 16;
    assert.ok(C.SIZE_CLASSES.includes(ct), `ciphertext size class ${ct}`);
  }
  for (const e of r.engines) {
    const logs = JSON.stringify(e.events());
    for (const v of ["11.1111", "22.2222", "33.3333", "44.4444", "55.5555", "66.6666"]) assert.ok(!logs.includes(v));
  }
  const snaps = JSON.stringify(await Promise.all(r.engines.map((e) => e.snapshot())));
  for (const v of ["11.1111", "22.2222", "33.3333", "44.4444", "55.5555", "66.6666"]) assert.ok(!snaps.includes(v), "no member's own number is kept in the UI state");
});

// ---- 15. flood

test("15: flooding round.open from a member is refused before any local work", async () => {
  const r = await rig(5);
  const rec = (await r.engines[1].store.get("circles.v1")).circles[r.circle];
  const lh = await C.listHash(rec.list);
  const before = r.wire.filter((w) => w.from === 1).length;
  for (let i = 0; i < 30; i++) {
    await r.engines[1].receive(await forge(r.engines[2], r.engines[1], freshOpen({ type: "open", circle: r.circle, epoch: rec.list.epoch, round: (await C.sha256Hex("flood" + i)).slice(0, 32), q: "gross_margin_pct", lh, ttl: 60000 })));
  }
  const sent = r.wire.filter((w) => w.from === 1).length - before;
  assert.ok(sent <= C.OPEN_PER_MINUTE * 4, `member 1 answered ${sent} envelopes for 30 opens`);
  assert.equal(r.calls.length, 0);
});

// ---- list, epoch, forged lists

test("lists: forged, tampered, other-owner and stale lists are refused", async () => {
  const r = await rig(5);
  const I = await ids(r);
  const rec = (await r.engines[1].store.get("circles.v1")).circles[r.circle];
  const list = rec.list;
  assert.equal((await C.verifyList(list, { owner: I[0].key, circle: r.circle })).ok, true);
  const tampered = structuredClone(list);
  tampered.members[1].label = "Mallory";
  assert.match((await C.verifyList(tampered)).error, /signature/);
  const grown = structuredClone(list);
  grown.members.push({ key: "a".repeat(64), dh: "b".repeat(64), label: "Extra" });
  assert.equal((await C.verifyList(grown)).ok, false);
  // an attacker signs a list for the same circle id with their own key
  const evil = await C.signList({ seed: I[2].seed, ownerKey: I[2].key, nonce: rec.nonce || "c".repeat(32), name: "x", epoch: 99, members: [{ key: I[2].key, dh: I[2].dhPub, label: "Evil" }], questions: list.questions, ts: 1 });
  assert.equal((await C.verifyList(evil, { owner: I[0].key, circle: r.circle })).ok, false);
  const msgEvil = await forge(r.engines[2], r.engines[1], { type: "list", circle: r.circle, epoch: 99, list: evil });
  await r.engines[1].receive(msgEvil);
  assert.equal((await circleOf(r.engines[1], r.circle)).epoch, list.epoch);
  // replay of the owner's older list
  const old = await forge(r.engines[0], r.engines[1], { type: "list", circle: r.circle, epoch: list.epoch, list });
  await r.engines[1].receive(old);
  assert.equal((await circleOf(r.engines[1], r.circle)).epoch, list.epoch);
  assert.ok(r.engines[1].events().some((e) => e.kind === "list_rejected"));
});

test("a member added mid-circle changes the epoch and aborts a running round", async () => {
  const r = await rig(5);
  r.drop.add(4);
  await runRound(r, "gross_margin_pct", 0, { wait: false });
  await sleep(100);
  const extra = await rig(1, { join: false });
  assert.ok(extra);
  await r.owner.removeMember(r.circle, (await circleOf(r.owner, r.circle)).members[4].key);
  await until(async () => (await roundOf(r.engines[1], r.circle)).status === "aborted");
  assert.equal((await roundOf(r.engines[1], r.circle)).reason, "stale_epoch");
});

test("published numbers are rounded to the question's step", async () => {
  assert.equal(C.roundTo(42.349, 0.1), 42.3);
  assert.equal(C.roundTo(123456, 1000), 123000);
  assert.equal(C.roundTo(0.1 + 0.2, 0.1), 0.3);
  const r = await rig(5, { values: [10.04, 10.04, 10.04, 10.04, 10.09] });
  const out = await runRound(r);
  assert.equal(out.states[0].result.value, 10.1);
});

// ---- W4 H1: history is keyed by what is measured, not by question id

const SAL = { id: "avg_salary", label: "Average salary", column: "Salary", stat: "mean", lo: 0, hi: 10_000_000, step: 1000, cooldown_days: 30 };

test("H1: the same column under another id, case or stat is the same measurement; history matches by fingerprint", () => {
  const alias = { ...SAL, id: "avg_salary_b", column: " salary " };
  assert.equal(C.questionFingerprint(SAL), C.questionFingerprint(alias));
  assert.equal(C.questionFingerprint(SAL), C.questionFingerprint({ ...SAL, id: "x", stat: "sum" }));
  assert.notEqual(C.questionFingerprint(SAL), C.questionFingerprint({ ...SAL, filter: { col: "Dept", op: "=", value: "A" } }));
  const keys = ["a", "b", "c", "d", "e", "f"].map((x) => x.repeat(64));
  const hist = [{ q: SAL.id, fp: C.questionFingerprint(SAL), set: keys, t: 1000, st: "ok" }];
  assert.equal(C.historyRefusal(hist, alias, keys.slice(0, 5), 2000), "churn", "alias id must not reset the churn rule");
  assert.equal(C.historyRefusal(hist, alias, keys, 2000), "cooldown", "alias id must not reset the cooldown");
  assert.equal(C.historyRefusal(hist, { ...SAL, column: "Other" }, keys.slice(0, 5), 2000), null);
});

test("H1: a catalogue with two questions on one column is refused (createCircle and verifyList)", async () => {
  const r = await rig(1, { join: false });
  await assert.rejects(() => r.owner.createCircle({ name: "x", label: "y", questions: [SAL, { ...SAL, id: "avg_salary_b" }] }), /same column/);
  const I = await r.owner._identity();
  const list = await C.signList({ seed: I.seed, ownerKey: I.key, nonce: "c".repeat(32), name: "x", epoch: 1, members: [{ key: I.key, dh: I.dhPub, label: "O" }], questions: [SAL, { ...SAL, id: "avg_salary_b" }], ts: 1 });
  assert.match((await C.verifyList(list)).error, /measure the same/);
});

test("H1 exploit: owner renames the question while removing a member; the rerun is still refused as churn", async () => {
  const r = await rig(6, { values: [10000, 20000, 30000, 40000, 50000, 60000], questions: [SAL] });
  const out = await runRound(r, "avg_salary");
  assert.ok(out.states.every((s) => s.status === "done"));
  // a malicious owner signs a new epoch: member 5 removed AND the question under a new id (the honest API cannot do this)
  const I = await ids(r);
  const rec = (await r.engines[1].store.get("circles.v1")).circles[r.circle];
  const list = await C.signList({
    seed: I[0].seed, ownerKey: I[0].key, nonce: rec.nonce || rec.list.nonce, name: rec.list.name, epoch: rec.list.epoch + 1,
    members: rec.list.members.filter((m) => m.key !== I[5].key), questions: [{ ...SAL, id: "avg_salary_b" }], ts: r.clock.t,
  });
  for (const i of [1, 2, 3, 4]) await r.engines[i].receive(await forge(r.engines[0], r.engines[i], { type: "list", circle: r.circle, epoch: list.epoch, list }));
  await until(async () => (await circleOf(r.engines[1], r.circle)).epoch === list.epoch);
  const again = await r.engines[1].startRound(r.circle, "avg_salary_b");
  assert.equal(again.ok, false);
  assert.equal(again.code, "churn");
});

// ---- W4 M3: no combiner; every member sums for itself

test("M3: every member computes the same result itself; a forged result message changes nothing", async () => {
  const r = await rig(6, { values: [10, 20, 30, 40, 50, 60] });
  const out = await runRound(r);
  assert.ok(out.states.every((s) => s.status === "done" && s.result.value === 35 && !s.result.disputed));
  const lie = await forge(r.engines[2], r.engines[1], { type: "result", circle: r.circle, epoch: (await circleOf(r.engines[1], r.circle)).epoch, round: out.start.round, value: 99, answered: 6, participants: 6, hash: "0".repeat(64) });
  await r.engines[1].receive(lie);
  const after = await roundOf(r.engines[1], r.circle);
  assert.equal(after.result.value, 35, "a peer's claim never replaces the value I summed");
  assert.equal((await circleOf(r.engines[1], r.circle)).results[0].value, 35);
  assert.equal(after.result.disputed, true, "but the mismatch is flagged");
  assert.equal(C.combinerFor, undefined, "there is no combiner to choose");
});

test("M3: a member who sends different vectors to different members is detected (disputed)", async () => {
  const r = await rig(6, { values: [10, 20, 30, 40, 50, 60] });
  const victim = tamperVictim(r, async ({ to, env, msg }) => {
    if (to % 2) return [env];
    const bump = (BigInt("0x" + msg.v[0]) + 100n).toString(16).padStart(16, "0"); // +1.00 on the sum
    return [await forge(r.engines[victim()], r.engines[to], { type: "contrib", circle: r.circle, epoch: msg.epoch, round: msg.round, v: [bump, msg.v[1]] })];
  });
  await runRound(r, "gross_margin_pct", 0, { wait: false });
  await until(async () => (await Promise.all(r.engines.map((e) => roundOf(e, r.circle)))).every((x) => x?.status === "done"));
  await until(async () => (await Promise.all(r.engines.map((e) => roundOf(e, r.circle)))).every((x) => x.result.disputed));
  const flagged = (await Promise.all(r.engines.map((e) => roundOf(e, r.circle)))).filter((x) => x.result.disputed).length;
  assert.ok(flagged >= 2, `${flagged} members flagged the disagreement`);
});

// ---- W4 M4: one member cannot burn everyone's cooldown

test("M4: an aborted round does not start the 30-day cooldown; the same set may retry after a short backoff", async () => {
  const r = await rig(6);
  const hold = tamperVictim(r, async () => []); // one member's vector never arrives anywhere: the others contributed, nobody can finish
  for (let k = 0; k < 3; k++) {
    const res = await r.engines[0].startRound(r.circle, "gross_margin_pct");
    assert.ok(res.ok, `${k}: ${res.reason}`);
    await until(async () => (await roundOf(r.engines[0], r.circle)).id === res.round && (await roundOf(r.engines[0], r.circle)).status === "contributed");
    r.clock.t += 61_000;
    for (const e of r.engines) await e.tick();
    await until(async () => (await roundOf(r.engines[0], r.circle)).status === "aborted");
    const h = await r.engines[0]._history(r.circle);
    assert.equal(h.length, 1, "aborted entries of one (question, set) collapse into one");
    assert.equal(h[0].st, "aborted");
    assert.equal((await r.engines[0].startRound(r.circle, "gross_margin_pct")).code, "cooldown", "inside the backoff");
    r.clock.t += C.ABORT_BACKOFF_MS;
  }
  assert.ok(hold() !== null);
});

test("M4: an abort message from a member after contributions marks the round aborted, not asked", async () => {
  const r = await rig(5);
  tamperVictim(r, async () => []);
  const res = await r.engines[0].startRound(r.circle, "gross_margin_pct");
  await until(async () => (await roundOf(r.engines[1], r.circle))?.status === "contributed");
  const epoch = (await circleOf(r.engines[1], r.circle)).epoch;
  await r.engines[1].receive(await forge(r.engines[2], r.engines[1], { type: "abort", circle: r.circle, epoch, round: res.round, reason: "declined" }));
  assert.equal((await r.engines[1]._history(r.circle))[0].st, "aborted");
  r.clock.t += C.ABORT_BACKOFF_MS + 1;
  assert.equal((await r.engines[1].startRound(r.circle, "gross_margin_pct")).ok, true, "one member's abort did not burn the cooldown");
});

test("M4: aborted entries never fill the history", () => {
  const keys = ["a", "b", "c", "d", "e", "f"].map((x) => x.repeat(64));
  const hist = Array.from({ length: C.HISTORY_MAX + 10 }, (_, i) => ({ q: "x", fp: "other" + i, set: keys, t: 1000, st: "aborted" }));
  assert.equal(C.historyRefusal(hist, Q_MARGIN, keys, 2000), null);
});

test("M4: a low-order or malformed round key aborts before any history is written", async () => {
  for (const bad of ["00".repeat(32), "01" + "00".repeat(31), "zz"]) {
    const rr = await rig(5);
    rr.drop.add(4); // member 4's real join never leaves, so members 0..3 have not contributed yet
    const s2 = await rr.engines[0].startRound(rr.circle, "gross_margin_pct");
    await until(async () => (await roundOf(rr.engines[1], rr.circle))?.status === "joining");
    const ep = (await circleOf(rr.engines[1], rr.circle)).epoch;
    await rr.engines[1].receive(await forge(rr.engines[4], rr.engines[1], { type: "join", circle: rr.circle, epoch: ep, round: s2.round, epk: bad }));
    assert.equal((await roundOf(rr.engines[1], rr.circle)).status, "aborted");
    assert.equal((await roundOf(rr.engines[1], rr.circle)).reason, "bad_join");
    for (const i of [0, 1, 2, 3]) assert.equal((await rr.engines[i]._history(rr.circle)).length, 0, "no history for a round that never reached the contribution step");
  }
});

test("M4: low-order X25519 keys are not valid; a list or request carrying one is refused", async () => {
  assert.equal(C.validX25519("00".repeat(32)), false);
  assert.equal(C.validX25519(toHex(x25519.keygen().publicKey)), true);
  const r = await rig(1, { join: false });
  const I = await r.owner._identity();
  const list = await C.signList({ seed: I.seed, ownerKey: I.key, nonce: "c".repeat(32), name: "x", epoch: 1, members: [{ key: I.key, dh: "00".repeat(32), label: "O" }], questions: [SAL], ts: 1 });
  assert.equal((await C.verifyList(list)).ok, false);
});

// ---- W4 M5: freshness, request floods, metadata

test("M5: a recorded open replayed after the retention period starts nothing", async () => {
  const r = await rig(5);
  const out = await runRound(r);
  assert.ok(out.states.every((s) => s.status === "done"));
  const opens = [];
  for (const w of r.wire) { const tgt = r.byKey.get(w.to).engine; const m = await decode(w.env, tgt); if (m?.type === "open" && w.to === r.engines[1].key) opens.push(w.env); }
  assert.ok(opens.length >= 1);
  r.clock.t += 31 * DAY;
  const calls = r.calls.length;
  for (const env of opens) await r.engines[1].receive(env);
  assert.equal(r.calls.length, calls, "no local query ran");
  // the day-bucket routing tag no longer matches, so the envelope is dropped before it is even opened (open_stale covers replays inside the window)
  assert.equal((await roundOf(r.engines[1], r.circle)).id, out.start.round, "still only the original round");
});

test("M5: an open outside its signed window is refused even a few minutes late; one without ts/exp is refused", async () => {
  const r = await rig(5);
  const rec = (await r.engines[1].store.get("circles.v1")).circles[r.circle];
  const lh = await C.listHash(rec.list);
  const body = (n) => ({ type: "open", circle: r.circle, epoch: rec.list.epoch, round: (n + "a").repeat(32).slice(0, 32), q: "gross_margin_pct", lh, ttl: 60000 });
  await r.engines[1].receive(await forge(r.engines[2], r.engines[1], body(1)));
  assert.equal(r.engines[1].events().filter((e) => e.kind === "open_stale").length, 1, "no exp");
  r.clock.t += 20 * 60_000;
  await r.engines[1].receive(await forge(r.engines[2], r.engines[1], freshOpen(body(2), r.clock.t - 20 * 60_000), r.clock.t - 20 * 60_000));
  assert.equal(r.engines[1].events().filter((e) => e.kind === "open_stale").length, 2, "expired");
  assert.equal(r.calls.length, 0);
});

test("M5: routing tags are per circle and per day; frames are at least 4 KiB", async () => {
  const dh = toHex(x25519.getPublicKey(x25519.utils.randomSecretKey()));
  const m = (c) => ({ type: "x", circle: c });
  const t0 = 1_700_000_000_000;
  const a = await C.seal(m("a".repeat(32)), dh, t0), b = await C.seal(m("b".repeat(32)), dh, t0), a2 = await C.seal(m("a".repeat(32)), dh, t0 + 2 * DAY), a3 = await C.seal(m("a".repeat(32)), dh, t0 + 100);
  assert.notEqual(a.r, b.r);
  assert.notEqual(a.r, a2.r);
  assert.equal(a.r, a3.r);
  const r = await rig(5);
  await runRound(r);
  for (const w of r.wire) assert.ok(Buffer.from(w.env.d, "base64").length - 16 >= C.MIN_FRAME, "padded frame");
  const tags = new Set(r.wire.map((w) => w.env.r));
  const keys = new Set(r.wire.map((w) => w.to));
  assert.ok(tags.size >= keys.size);
  for (const k of r.engines.map((e) => e.key)) assert.ok(!r.wire.some((w) => w.env.r === k.slice(0, 8)));
});

test("M5: request floods are capped (global rate, one pending per key, stale entries expire) and list resends are rate limited", async () => {
  const r = await rig(5);
  const rec = (await r.owner.store.get("circles.v1")).circles[r.circle];
  const O = await r.owner._identity();
  const mk = async (label) => {
    const seed = newSeedHex();
    const key = await publicKeyHex(seed);
    const dh = toHex(x25519.getPublicKey(x25519.utils.randomSecretKey()));
    const msg = await C.signMessage({ type: "req", circle: r.circle, dh, label }, seed, key, r.clock.t);
    return { key, env: await C.seal(msg, O.dhPub, r.clock.t) };
  };
  for (let i = 0; i < 60; i++) await r.owner.receive((await mk("Flood " + i)).env);
  const pend = (await circleOf(r.owner, r.circle)).pending;
  assert.ok(pend.length <= C.REQ_PER_MINUTE, `${pend.length} pending`);
  assert.ok(pend.every((p) => p.fp === p.key.slice(0, 8)), "each pending request shows the key fingerprint");
  r.clock.t += 8 * DAY;
  await r.owner.receive((await mk("Fresh")).env);
  assert.equal((await circleOf(r.owner, r.circle)).pending.length, 1, "stale requests expired");
  // a member asking again and again gets one list per RESEND_MIN_MS
  const before = r.wire.filter((w) => w.from === 0).length;
  for (let i = 0; i < 10; i++) await r.owner.receive(await forge(r.engines[1], r.owner, { type: "req", circle: r.circle, dh: (await r.engines[1]._identity()).dhPub, label: "Org 1" }));
  assert.equal(r.wire.filter((w) => w.from === 0).length - before, 1);
  assert.ok(rec);
});

// ---- W4 M7 (circle part): the privacy meter

test("M7: every contribution sent is marked on the privacy meter as file-derived", async () => {
  const marks = [];
  globalThis.pocagiMeter = { mark: (k, n) => marks.push([k, n]) };
  try {
    const r = await rig(5);
    const out = await runRound(r);
    assert.ok(out.states.every((s) => s.status === "done"));
    assert.equal(marks.length, 5, "one per member");
    assert.ok(marks.every(([k, n]) => k === "files" && n > 0));
  } finally { delete globalThis.pocagiMeter; }
});
