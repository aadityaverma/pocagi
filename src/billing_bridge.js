// Mock wallet for the paid Priority lane (Stage 1, mock credits). No money, no network, no
// accounts: a balance in localStorage that starts at STARTING_CREDITS and moves only when the
// swarm settles a channel. Amounts are integer millicredits (1 credit = 1000 mc); the UI shows
// credits, never currency.
//
// The Wallet interface (egui `swarm/paid.rs::WalletCall`, spec B1 section 6). Every function
// is keyed by channel id; a real rail (UPI, USDC, see B0) would implement the same six
// functions and be chosen by the `rail` string in the voucher / Bid / `accepted_rails`:
//
//   balance()                          -> millicredits spendable now (balance minus holds)
//   reserve(channelId, amountMc)       -> { holdId|null, balanceMc }   hold for a new channel
//   settle(channelId, receiptJson)     -> { debitedMc, balanceMc }     buyer: debit the highest receipt,
//                                                                      release the rest of the hold
//   release(holdId)                    -> { balanceMc }                drop a hold unsettled
//   earn(channelId, amountMc, seq, capMc) -> { creditedMc, balanceMc } provider: idempotent per (channel, seq);
//                                                                      credits only the increase over what the channel
//                                                                      already paid, never above capMc (the voucher's
//                                                                      terms, which the buyer's hold covers)
//   rails()                            -> ["mock"]
//
// Receipts are the proof of work; a rail adapter consumes `receiptJson` opaquely. The mock is
// synchronous; a real adapter would be asynchronous and its host shim would deliver results
// later. The Rust agent never reads this file's storage, only the results.
//
// Loaded as a classic script next to the other bridges; installs `globalThis.pocagiBilling`.

export const STORAGE_KEY = "pocagi.billing.v1";
export const STARTING_CREDITS = 1000;
export const MC_PER_CREDIT = 1000;
export const RAILS = ["mock"];
// Channel ids remembered for idempotency (a repeated settle/earn must not move money twice).
const MAX_REMEMBERED = 256;

const fresh = () => ({ balance_mc: STARTING_CREDITS * MC_PER_CREDIT, earned_mc: 0, spent_mc: 0, holds: {}, settled: [], earned: [], earned_by: {} });

const sumHolds = (s) => Object.values(s.holds).reduce((a, b) => a + b, 0);
const spendable = (s) => Math.max(0, s.balance_mc - sumHolds(s));
const remember = (list, id) => { list.push(id); while (list.length > MAX_REMEMBERED) list.shift(); };
const mc = (n) => (Number.isFinite(n) && n > 0 ? Math.floor(n) : 0);

/** A wallet over any `{getItem, setItem}` store (localStorage in the page, a fake in tests). With `rail`
 *  (src/chain_rail.js, off unless set up on pay.html) payments are test tokens on a chain instead. */
export function createWallet(store, rail = null) {
  const load = () => {
    try {
      const raw = store && store.getItem(STORAGE_KEY);
      if (!raw) return fresh();
      const s = JSON.parse(raw);
      return { ...fresh(), ...s, holds: s.holds || {}, settled: s.settled || [], earned: s.earned || [], earned_by: s.earned_by || {} };
    } catch (_) {
      return fresh();
    }
  };
  // Every call re-reads the store: tabs of one origin share a wallet, so a hold taken in
  // another tab is seen here.
  const save = (s) => { try { store && store.setItem(STORAGE_KEY, JSON.stringify(s)); } catch (_) { /* best effort */ } };

  const api = {
    balance() { return spendable(load()); },

    reserve(channelId, amountMc) {
      const s = load();
      const amount = mc(amountMc);
      const ok = !!channelId && !(channelId in s.holds) && amount <= spendable(s);
      if (ok) { s.holds[channelId] = amount; save(s); }
      return { holdId: ok ? channelId : null, balanceMc: spendable(s) };
    },

    settle(channelId, receiptJson) {
      const s = load();
      if (s.settled.includes(channelId)) return { debitedMc: 0, balanceMc: spendable(s) };
      const hold = s.holds[channelId] || 0;
      let owed = 0;
      try { owed = mc(JSON.parse(receiptJson || "null")?.cumulative_amount); } catch (_) { owed = 0; }
      const debited = Math.min(owed, hold, s.balance_mc);
      s.balance_mc -= debited;
      s.spent_mc += debited;
      delete s.holds[channelId];
      remember(s.settled, channelId);
      save(s);
      return { debitedMc: debited, balanceMc: spendable(s) };
    },

    release(holdId) {
      const s = load();
      if (holdId in s.holds) { delete s.holds[holdId]; save(s); }
      return { balanceMc: spendable(s) };
    },

    earn(channelId, amountMc, seq, capMc) {
      const s = load();
      const amount = mc(amountMc);
      const cap = capMc === undefined || capMc === null ? amount : mc(capMc);
      const n = Number.isFinite(seq) && seq > 0 ? Math.floor(seq) : 1;
      const prev = s.earned_by[channelId] || { seq: 0, mc: 0 };
      if (!channelId || n <= prev.seq) return { creditedMc: 0, balanceMc: spendable(s) };
      const target = Math.min(amount, cap);
      const delta = Math.max(0, target - prev.mc);
      s.earned_by[channelId] = { seq: n, mc: Math.max(prev.mc, target) };
      const keys = Object.keys(s.earned_by);
      if (keys.length > MAX_REMEMBERED) for (const k of keys.slice(0, keys.length - MAX_REMEMBERED)) delete s.earned_by[k];
      s.balance_mc += delta;
      s.earned_mc += delta;
      save(s);
      return { creditedMc: delta, balanceMc: spendable(s) };
    },

    /** Privacy meter: bytes of the user's files left the device (no money moves). */
    meterFiles(bytes) {
      const n = mc(bytes);
      try { if (n > 0) globalThis.pocagiMeter?.mark?.("files", n); } catch (_) { /* the meter is best effort */ }
      return { ok: true };
    },

    rails() { return rail ? [rail.railId] : RAILS.slice(); },

    /** Totals for the "Sell idle GPU" panel and the tests. */
    state() {
      if (rail) {
        const r = rail.state(), held = Object.values(r.holds).reduce((n, h) => n + h.mc - h.signed, 0);
        return { rail: rail.railId, balance_mc: rail.balance(), spendable_mc: rail.balance(), held_mc: held, earned_mc: r.earned, spent_mc: r.spent, holds: Object.keys(r.holds).length };
      }
      const s = load();
      return { balance_mc: s.balance_mc, spendable_mc: spendable(s), held_mc: sumHolds(s), earned_mc: s.earned_mc, spent_mc: s.spent_mc, holds: Object.keys(s.holds).length };
    },

    /** Forget everything (test helper; not used by the app). */
    reset() { save(fresh()); },

    /**
     * One entry point for the wasm shim: `{op, channel_id?, amount_mc?, receipt?, hold_id?}` in, a JSON
     * string out (field names match the Rust `WalletResult`).
     */
    call(json) {
      let c;
      try { c = JSON.parse(json); } catch (_) { return JSON.stringify({ error: "bad json" }); }
      if (rail) {
        // Never fall back to mock credits: that would answer a question about the other rail.
        try {
          const r = rail.call(c);
          if (r) return JSON.stringify(r);
        } catch (e) { return JSON.stringify({ error: String(e.message || e) }); }
      }
      switch (c.op) {
        case "balance": return JSON.stringify({ balance_mc: api.balance() });
        case "reserve": {
          const r = api.reserve(c.channel_id, c.amount_mc);
          return JSON.stringify({ hold_id: r.holdId, balance_mc: r.balanceMc });
        }
        case "settle": {
          const r = api.settle(c.channel_id, c.receipt);
          return JSON.stringify({ debited_mc: r.debitedMc, balance_mc: r.balanceMc });
        }
        case "release": return JSON.stringify({ balance_mc: api.release(c.hold_id).balanceMc });
        case "earn": {
          const r = api.earn(c.channel_id, c.amount_mc, c.seq, c.cap_mc);
          return JSON.stringify({ credited_mc: r.creditedMc, balance_mc: r.balanceMc });
        }
        case "meter_files": api.meterFiles(c.bytes); return JSON.stringify({ ok: true });
        case "rails": return JSON.stringify({ rails: api.rails() });
        default: return JSON.stringify({ error: "unknown op" });
      }
    },
  };
  return api;
}

/** Install `scope.pocagiBilling` once. */
export function install(scope) {
  if (scope.pocagiBilling) return scope.pocagiBilling;
  let store = null;
  try { store = scope.localStorage; } catch (_) { store = null; }
  if (!store) {
    // No storage (sandboxed frame): a per-page wallet that still works.
    const mem = new Map();
    store = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => void mem.set(k, String(v)) };
  }
  let rail = null;
  try { rail = scope.pocagiChainRail?.(store) || null; } catch (e) { console.warn("payment rail not used:", e.message); }
  scope.pocagiBilling = createWallet(store, rail);
  return scope.pocagiBilling;
}

if (typeof document !== "undefined" && typeof globalThis.window !== "undefined" && !globalThis.__POCAGI_NO_BILLING) {
  try { install(globalThis); } catch (_) { /* never break the page */ }
}
