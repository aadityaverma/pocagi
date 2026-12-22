import { test } from "node:test";
import assert from "node:assert/strict";
import { createWallet, install, STORAGE_KEY, STARTING_CREDITS, MC_PER_CREDIT } from "../src/billing_bridge.js";

const memStore = () => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => void m.set(k, String(v)), m };
};
const receipt = (mc) => JSON.stringify({ channel_id: "c1", seq: 3, cumulative_tokens: 64, cumulative_amount: mc, buyer_sig: "x" });

test("starts at 1000 credits, in millicredits", () => {
  const w = createWallet(memStore());
  assert.equal(w.balance(), STARTING_CREDITS * MC_PER_CREDIT);
  assert.deepEqual(w.rails(), ["mock"]);
});

test("reserve holds, settle debits the receipt and releases the rest", () => {
  const w = createWallet(memStore());
  const r = w.reserve("c1", 100_000);
  assert.equal(r.holdId, "c1");
  assert.equal(r.balanceMc, 900_000, "the hold is not spendable");
  const s = w.settle("c1", receipt(2_500));
  assert.equal(s.debitedMc, 2_500);
  assert.equal(s.balanceMc, 1_000_000 - 2_500, "the rest of the hold came back");
  assert.equal(w.state().held_mc, 0);
  assert.equal(w.state().spent_mc, 2_500);
});

test("settle never debits more than the hold, and without a receipt it releases everything", () => {
  const w = createWallet(memStore());
  w.reserve("c1", 1_000);
  assert.equal(w.settle("c1", receipt(9_999_999)).debitedMc, 1_000);
  w.reserve("c2", 1_000);
  assert.equal(w.settle("c2", null).debitedMc, 0);
  assert.equal(w.balance(), 1_000_000 - 1_000);
});

test("settle and earn are idempotent per channel", () => {
  const w = createWallet(memStore());
  w.reserve("c1", 5_000);
  assert.equal(w.settle("c1", receipt(40)).debitedMc, 40);
  assert.equal(w.settle("c1", receipt(40)).debitedMc, 0);
  assert.equal(w.earn("e1", 70).creditedMc, 70);
  assert.equal(w.earn("e1", 70).creditedMc, 0);
  assert.equal(w.state().earned_mc, 70);
});

test("reserve refuses what the balance cannot cover, and a second hold on a channel", () => {
  const w = createWallet(memStore());
  assert.equal(w.reserve("c1", 1_000_001).holdId, null);
  assert.equal(w.reserve("c1", 600_000).holdId, "c1");
  assert.equal(w.reserve("c1", 1).holdId, null);
  assert.equal(w.reserve("c2", 400_001).holdId, null, "holds count against the spendable balance");
  assert.equal(w.reserve("c2", 400_000).holdId, "c2");
});

test("release drops a hold", () => {
  const w = createWallet(memStore());
  w.reserve("c1", 500);
  assert.equal(w.release("c1").balanceMc, 1_000_000);
});

test("the balance survives a reload and is shared by tabs through the store", () => {
  const st = memStore();
  const a = createWallet(st);
  a.earn("e1", 123);
  const b = createWallet(st);
  assert.equal(b.balance(), 1_000_000 + 123);
  b.reserve("c1", 1_000);
  assert.equal(a.balance(), 1_000_000 + 123 - 1_000, "tab A sees tab B's hold");
});

test("a corrupt store falls back to a fresh wallet", () => {
  const st = memStore();
  st.setItem(STORAGE_KEY, "{not json");
  assert.equal(createWallet(st).balance(), 1_000_000);
});

test("bad amounts are ignored, never negative or fractional", () => {
  const w = createWallet(memStore());
  assert.equal(w.earn("e1", -5).creditedMc, 0);
  assert.equal(w.earn("e2", 1.9).creditedMc, 1);
  assert.equal(w.reserve("c1", NaN).holdId, "c1");
  assert.equal(w.state().held_mc, 0);
});

test("call() is the wasm shim's one entry point", () => {
  const w = createWallet(memStore());
  const j = (o) => JSON.parse(w.call(JSON.stringify(o)));
  assert.equal(j({ op: "balance" }).balance_mc, 1_000_000);
  assert.equal(j({ op: "reserve", channel_id: "c1", amount_mc: 10_000 }).hold_id, "c1");
  assert.equal(j({ op: "settle", channel_id: "c1", receipt: receipt(300) }).debited_mc, 300);
  assert.equal(j({ op: "earn", channel_id: "e1", amount_mc: 50 }).credited_mc, 50);
  assert.deepEqual(j({ op: "rails" }).rails, ["mock"]);
  assert.ok(j({ op: "nope" }).error);
  assert.ok(JSON.parse(w.call("not json")).error);
});

test("install is idempotent and works without localStorage", () => {
  const scope = {};
  const a = install(scope);
  assert.equal(install(scope), a);
  a.earn("e1", 10);
  assert.equal(a.balance(), 1_000_010);
  const withStore = { localStorage: memStore() };
  assert.equal(install(withStore).balance(), 1_000_000);
});
