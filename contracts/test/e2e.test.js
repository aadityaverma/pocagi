// The whole money path on a real (local) chain: deposit in one browser, answers paid by signature, two providers
// locking and claiming in theirs. The wallet is Anvil's own test accounts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { startChain } from "./chain.mjs";
import { createRail } from "../../src/chain_rail.js";
import { createPay } from "../../src/chain_pay.js";

test("one buyer, two providers, real contract", async (t) => {
  const c = await startChain();
  t.after(() => c.stop());
  const token = await c.deploy("TestCredit"), contract = await c.deploy("PocagiTabs", token);
  const config = { chainId: 31337, contract, token, rpcUrl: c.url };
  let skew = 0;
  const nowMs = () => Date.now() + skew;
  const peer = async (account) => {
    const m = new Map(), store = { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v) };
    const rail = createRail({ config, store, nowMs });
    const wallet = { request: ({ method, params }) => (method === "eth_requestAccounts" || method === "eth_accounts" ? [account] : c.rpc(method, params)) };
    const pay = createPay({ rail, wallet, nowMs, waitMs: 10 });
    await pay.connect();
    return { rail, pay, wallet };
  };
  const [, A, P, Q] = c.accounts;
  const [a, p, q] = [await peer(A), await peer(P), await peer(Q)];
  const bal = async (x) => Number((await c.read(token, "balanceOf(address)", x))[0]);

  await a.pay.mint(100_000);
  await a.pay.deposit(60_000);
  assert.equal(a.rail.state().free, 60_000);
  assert.ok(a.rail.balance() > 0);

  let n = 0;
  const answer = (s, mc, cap = mc) => {
    const channel = "ch" + ++n;
    const data = a.rail.voucher({ channel, payee: s.rail.account(), mc: cap, until: nowMs() + 60_000 });
    if (!data || !s.rail.admit({ channel, data, mc: cap })) { a.rail.settle(channel); return false; }
    for (const x of [Math.floor(mc / 2), mc]) assert.equal(s.rail.check({ channel, mc: x, sig: a.rail.sign({ channel, mc: x }) }), true);
    assert.equal(a.rail.settle(channel).debitedMc, s.rail.earn(channel).creditedMc);
    return true;
  };
  const only = (s) => Object.keys(s.rail.state().sell)[0];

  assert.equal(answer(p, 200), true);
  assert.equal(answer(p, 4000), false, "too much to risk before the tab is locked");
  await p.pay.secure(only(p)); await a.rail.refresh();
  assert.equal(answer(p, 4000), true);
  assert.equal(answer(q, 300), true);
  await q.pay.secure(only(q));
  await p.pay.claim(only(p)); await q.pay.claim(only(q));
  assert.equal(await bal(P), 4200);
  assert.equal(await bal(Q), 300);
  assert.throws(() => p.pay.claim(only(p)), /nothing to claim/);

  // The same tab keeps going after a claim.
  await a.rail.refresh();
  assert.equal(answer(p, 100), true);
  await p.pay.claim(only(p));
  assert.equal(await bal(P), 4300);

  // Revoked: no new tabs, but the money already earned still arrived. Then everything unspent comes home.
  await a.pay.revoke();
  assert.equal(a.rail.balance(), 0);
  assert.equal(answer(q, 10), false);
  skew = 11 * 86400_000; await c.jump(11 * 86400);
  for (const id of Object.keys(a.rail.state().buy)) await a.pay.reclaim(id);
  await a.pay.withdraw(a.rail.state().free);
  assert.equal(await bal(A), 100_000 - 4300 - 300);
  assert.equal(await bal(contract), 0, "the contract is empty: nothing lost, nothing stuck");
});
