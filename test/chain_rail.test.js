import { test } from "node:test";
import assert from "node:assert/strict";
import { createRail, checkConfig, UNSECURED_MC, TAB_MC } from "../src/chain_rail.js";
import * as abi from "../src/chain_abi.js";

const A = (n) => "0x" + String(n).repeat(40);
const config = { chainId: 31337, contract: A(1), token: A(2), rpcUrl: "http://127.0.0.1:1" };
const mem = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), m }; };

/** A pretend chain that answers the rail's reads. */
function world() {
  const w = { t: 1_800_000_000_000, free: {}, sess: {}, tabs: {} };
  const W = (...v) => "0x" + v.map(abi.word).join("");
  const sel = (s) => abi.keccak(s).slice(0, 10);
  w.rpc = async (m, p) => {
    if (m === "eth_chainId") return w.chain || "0x7a69";
    const d = p[0].data, arg = "0x" + d.slice(-40);
    if (d.startsWith(sel("free(address)"))) return W(w.free[arg] || 0);
    if (d.startsWith(sel("sessions(address)"))) return W(w.sess[arg]?.key || 0, w.sess[arg]?.expiry || 0);
    const t = w.tabs["0x" + d.slice(10)] || {};
    return W(t.signer || 0, t.expiry || 0, !!t.closed, t.max || 0, t.paid || 0);
  };
  w.peer = async (addr, free = 0) => {
    const store = mem(), r = createRail({ config, store, rpc: w.rpc, nowMs: () => w.t });
    const key = r.setAccount(addr);
    if (free) { w.free[addr] = free; w.sess[addr] = { key, expiry: w.t / 1000 + 90 * 86400 }; }
    await r.refresh();
    r.store = store;
    r.open = (rr = r) => { for (const [id, t] of Object.entries(rr.state().sell)) if (!t.closed) { w.tabs[id] ||= { signer: t.signer, max: t.max, expiry: t.expiry, paid: 0 }; w.free[t.buyer] -= t.max; } };
    return r;
  };
  return w;
}
let ch = 0;
const begin = (w, buy, sell, mc = 100) => {
  const channel = "c" + ++ch, data = buy.voucher({ channel, payee: sell.account(), mc, until: w.t + 60_000 });
  return { channel, data, ok: data ? sell.admit({ channel, data, mc }) : null };
};
const pay = (buy, sell, channel, mc) => sell.check({ channel, mc, sig: buy.sign({ channel, mc }) });

test("only test networks, https, and real addresses are accepted", () => {
  for (const chainId of [1, 137, 8453, 56, "constructor"]) assert.throws(() => checkConfig({ ...config, chainId }), /test networks/);
  assert.throws(() => checkConfig({ ...config, chainId: 84532, rpcUrl: "http://x.test" }), /https/);
  assert.throws(() => checkConfig({ ...config, contract: "0x0" }), /contract/);
  assert.equal(checkConfig(null), null);
});

test("the rail name fits a voucher and says which chain and contract", async () => {
  const r = await world().peer(A("a"));
  assert.equal(r.railId, "evm-31337-11111111");
  assert.ok(r.railId.length <= 32);
});

test("several answers share one tab, and totals add up on both sides", async () => {
  const w = world(), b = await w.peer(A("b"), 50_000), p = await w.peer(A("a"));
  for (const mc of [40, 60, 25]) {
    const c = begin(w, b, p);
    assert.equal(c.ok, true);
    assert.equal(pay(b, p, c.channel, 10), true);
    assert.equal(pay(b, p, c.channel, mc), true);
    assert.equal(b.settle(c.channel).debitedMc, mc);
    assert.equal(p.earn(c.channel).creditedMc, mc);
    assert.equal(p.earn(c.channel).creditedMc, 0, "no double credit");
  }
  const [bt] = Object.values(b.state().buy), [pt] = Object.values(p.state().sell);
  assert.equal(Object.keys(b.state().buy).length, 1);
  assert.equal(bt.total, 125);
  assert.equal(pt.total, 125);
  assert.equal(b.balance(), Math.max(50_000 - TAB_MC, TAB_MC - 125));
});

test("answers in parallel, with receipts arriving out of order", async () => {
  const w = world(), b = await w.peer(A("b"), 50_000), p = await w.peer(A("a"));
  const x = begin(w, b, p), y = begin(w, b, p);
  const s1 = b.sign({ channel: x.channel, mc: 30 }), s2 = b.sign({ channel: y.channel, mc: 20 });
  assert.equal(p.check({ channel: y.channel, mc: 20, sig: s2 }), true);
  assert.equal(p.check({ channel: x.channel, mc: 30, sig: s1 }), true);
  assert.equal(Object.values(p.state().sell)[0].total, 50);
});

test("a buyer cannot use one total to pay for two answers", async () => {
  const w = world(), b = await w.peer(A("b"), 50_000), p = await w.peer(A("a"));
  const x = begin(w, b, p), y = begin(w, b, p);
  const s1 = b.sign({ channel: x.channel, mc: 30 });
  assert.equal(p.check({ channel: x.channel, mc: 30, sig: s1 }), true);
  assert.equal(p.check({ channel: y.channel, mc: 30, sig: s1 }), false);
  assert.equal(p.check({ channel: x.channel, mc: 31, sig: s1 }), false);
});

test("forged, changed or missing signatures are refused", async () => {
  const w = world(), b = await w.peer(A("b"), 50_000), p = await w.peer(A("a")), evil = await w.peer(A("e"), 50_000);
  const c = begin(w, b, p), sig = b.sign({ channel: c.channel, mc: 30 });
  for (const s of [null, "", "30", sig.replace("30:", "31:"), sig.slice(0, -2) + "00"]) assert.equal(p.check({ channel: c.channel, mc: 30, sig: s }), false);
  const d = JSON.parse(evil.voucher({ channel: "z", payee: p.account(), mc: 10, until: w.t }));
  // Someone else's voucher, relabelled or enlarged. The key it recovers to is not the buyer's, so the chain check fails it.
  p.admit({ channel: "z1", data: JSON.stringify({ ...d, b: b.account() }), mc: 10 });
  await p.refresh();
  assert.equal(p.admit({ channel: "z2", data: JSON.stringify({ ...d, b: b.account() }), mc: 10 }), false);
  for (const bad of ["", "null", "[]", "{}", JSON.stringify({ ...d, i: "-1" }), JSON.stringify({ ...d, m: 1.5 }), JSON.stringify({ ...d, s: "0x" })]) assert.equal(p.admit({ channel: "q", data: bad, mc: 10 }), false);
});

test("before the tab is open the provider's risk is capped, across tabs too; after, it is not", async () => {
  const w = world(), b = await w.peer(A("b"), 100_000), p = await w.peer(A("a"));
  assert.equal(begin(w, b, p, UNSECURED_MC + 1).ok, false);
  const c = begin(w, b, p, 300);
  assert.equal(c.ok, true); pay(b, p, c.channel, 300); b.settle(c.channel); p.earn(c.channel);
  assert.equal(begin(w, b, p, 300).ok, false);
  p.open(); await p.refresh(); await b.refresh();
  assert.equal(begin(w, b, p, 3000).ok, true);
});

test("a buyer with no deposit is found out and refused", async () => {
  const w = world(), b = await w.peer(A("b"), 50_000), p = await w.peer(A("a"));
  w.free[A("b")] = 0; // withdrew after this browser last looked
  const c = begin(w, b, p);
  await p.refresh();
  assert.equal(pay(b, p, c.channel, 10), false, "receipts stop counting, so the stream halts");
  assert.equal(begin(w, b, p).ok, false);
});

test("the buyer cannot overspend: holds, tab size and deposit", async () => {
  const w = world(), b = await w.peer(A("b"), 250), p = await w.peer(A("a")), q = await w.peer(A("c"));
  assert.ok(begin(w, b, p, 200).data);
  assert.equal(begin(w, b, p, 100).data, null);
  assert.equal(begin(w, b, q, 100).data, null, "the deposit is promised to the first provider");
  const h = Object.keys(b.state().holds)[0];
  assert.equal(b.sign({ channel: h, mc: 201 }), null);
  assert.ok(b.sign({ channel: h, mc: 50 }));
  assert.equal(b.sign({ channel: h, mc: 49 }), null, "never backwards");
});

test("no key, an expired session or a wrong network means no spending", async () => {
  const w = world(), b = await w.peer(A("b"), 1000), p = await w.peer(A("a"));
  assert.equal(p.balance(), 0);
  w.sess[A("b")].expiry = w.t / 1000 + 60; await b.refresh();
  assert.equal(b.balance(), 0);
  assert.equal(begin(w, b, p).data, null);
  w.chain = "0x1";
  await assert.rejects(b.refresh(), /another network/);
});

test("abandoned answers release their hold, and a closed tab is replaced", async () => {
  const w = world(), b = await w.peer(A("b"), 50_000), p = await w.peer(A("a"));
  const c = begin(w, b, p); pay(b, p, c.channel, 10);
  w.t += 10 * 60_000; await b.refresh();
  assert.equal(Object.keys(b.state().holds).length, 0);
  const id = Object.keys(b.state().buy)[0];
  w.tabs[id] = { closed: true, signer: A(3), max: 1 }; await b.refresh();
  assert.ok(begin(w, b, p).data);
  assert.equal(Object.keys(b.state().buy).length, 2);
});

test("state survives a reload; the private key is not in state()", async () => {
  const w = world(), b = await w.peer(A("b"), 50_000), p = await w.peer(A("a"));
  const c = begin(w, b, p); pay(b, p, c.channel, 40);
  const again = createRail({ config, store: b.store, rpc: w.rpc, nowMs: () => w.t });
  assert.equal(p.check({ channel: c.channel, mc: 60, sig: again.sign({ channel: c.channel, mc: 60 }) }), true);
  const raw = JSON.parse([...b.store.m.values()][0]).key;
  assert.ok(raw && !JSON.stringify(b.state()).includes(raw.slice(2)));
});

test("switching wallets is refused while earnings are unclaimed", async () => {
  const w = world(), b = await w.peer(A("b"), 50_000), p = await w.peer(A("a"));
  const c = begin(w, b, p); pay(b, p, c.channel, 40);
  assert.throws(() => p.setAccount(A("d")), /Claim/);
  assert.equal(p.account(), A("a"));
});

test("a tab refused only for its size is remembered, so it can be locked and then used", async () => {
  const w = world(), b = await w.peer(A("b"), 50_000), p = await w.peer(A("a"));
  assert.equal(begin(w, b, p, 4096).ok, false);
  assert.equal(Object.keys(p.state().sell).length, 1);
  p.open(); await p.refresh();
  assert.equal(begin(w, b, p, 4096).ok, true);
});

test("a refresh asked for during a read waits for a newer one", async () => {
  const w = world(), b = await w.peer(A("b"), 100);
  const first = b.refresh();
  await new Promise((r) => setImmediate(r));
  const real = w.free[A("b")];
  w.free[A("b")] = 900;
  await b.refresh();
  assert.equal(real, 100);
  assert.equal(b.state().free, 900);
  await first;
});

test("a first receipt that rounds to zero is accepted", async () => {
  const w = world(), b = await w.peer(A("b"), 50_000), p = await w.peer(A("a"));
  const c = begin(w, b, p, 2);
  assert.equal(pay(b, p, c.channel, 0), true);
  assert.equal(pay(b, p, c.channel, 1), true);
  assert.equal(Object.values(p.state().sell)[0].total, 1);
});
