// The on-chain payment rail, in the browser (specs/P1-chain-rail.md). It keeps one running tab per
// (buyer, provider), signs and checks totals synchronously while an answer streams, and reads the chain in the
// background. It never sends a transaction: src/chain_pay.js does that, one click at a time.
//
// Amounts are integer millicredits, which equal the token's base units.
import { addressOf, callData, domainSeparator, isAddress, newKey, readWords, recover, signDigest, tabKey, totalDigest, voucherDigest, wordToAddress } from "./chain_abi.js";

/** Networks this code may talk to. All are test networks; see the spec before adding any other. */
export const TEST_CHAINS = { 31337: "Local test chain", 84532: "Base Sepolia (test)", 80002: "Polygon Amoy (test)" };
/** Most a provider will have outstanding on a tab that is not yet open on-chain. */
export const UNSECURED_MC = 500;
export const TAB_MC = 20_000;
const HOUR = 3600, DAY = 24 * HOUR;
export const TAB_LIFE_S = 7 * DAY;
export const CLAIM_WINDOW_S = 3 * DAY;
const STALE_MS = 15_000;
export const CONFIG_KEY = "pocagi.chain.config";
const MAX_TABS = 200;
const HOLD_GRACE_MS = 60_000;
/** The rail this browser was set up with on pay.html, or null. */
export function railFromStore(store) {
  const raw = store?.getItem(CONFIG_KEY);
  return raw ? createRail({ config: JSON.parse(raw), store }) : null;
}
/** An answer still open after this long was cut off (the page was reloaded). */
const LIVE_MS = 2 * HOUR * 1000;

const okMc = (n) => Number.isSafeInteger(n) && n > 0;
const lower = (a) => String(a).toLowerCase();
const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);

export function checkConfig(c) {
  if (!c) return null;
  if (!Object.hasOwn(TEST_CHAINS, String(c.chainId))) throw new Error("only test networks are allowed");
  if (!isAddress(c.contract) || !isAddress(c.token)) throw new Error("bad contract address");
  const u = new URL(c.rpcUrl);
  const local = ["127.0.0.1", "localhost"].includes(u.hostname);
  if (u.protocol !== "https:" && !(local && c.chainId === 31337)) throw new Error("the RPC address must be https");
  return { chainId: c.chainId, contract: lower(c.contract), token: lower(c.token), rpcUrl: c.rpcUrl };
}

export function rpcClient(url, fetchFn = (...a) => globalThis.fetch(...a)) {
  let id = 0;
  return async (method, params = []) => {
    const res = await fetchFn(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
    const r = await res.json();
    if (r.error) throw new Error(r.error.message);
    return r.result;
  };
}

export function createRail({ config, store, rpc = rpcClient(config.rpcUrl), nowMs = Date.now }) {
  const cfg = checkConfig(config);
  const domain = domainSeparator(cfg.chainId, cfg.contract);
  const railId = `evm-${cfg.chainId}-${cfg.contract.slice(2, 10)}`;
  const STORE = `pocagi.chain.v1.${cfg.chainId}.${cfg.contract}`;
  const nowS = () => Math.floor(nowMs() / 1000);

  // state = { account, key, free, session, at, buy: {tabKey: tab}, sell: {tabKey: tab}, holds: {channel: {...}} }
  const fresh = () => ({ account: null, key: null, free: 0, session: null, at: 0, buy: {}, sell: {}, holds: {}, spent: 0, earned: 0 });
  const loadS = () => { try { return { ...fresh(), ...JSON.parse(store.getItem(STORE) || "{}") }; } catch (_) { return fresh(); } };
  // A failed write must surface: signing a total that was not recorded could under-count the next one.
  const saveS = (s) => store.setItem(STORE, JSON.stringify(s));

  const heldOn = (s, id) => Object.values(s.holds).reduce((n, h) => n + (h.tab === id ? h.mc - h.signed : 0), 0);
  const room = (s, id) => Math.max(0, s.buy[id].max - s.buy[id].total - heldOn(s, id));
  const usable = (t, untilS) => !t.closed && t.expiry > untilS;
  /** Deposit not yet promised to any provider. */
  const unallocated = (s) => Math.max(0, s.free - Object.values(s.buy).reduce((n, t) => n + (!t.open && !t.closed && t.expiry > nowS() ? t.max : 0), 0));
  const sessionOk = (s) => !!(s.key && s.session && s.session.key === addressOf(s.key) && s.session.expiry > nowS() + HOUR);

  /** `read`: the chain was just read, so `open` is current and finished tabs can go. */
  function prune(s, read = false) {
    const old = nowS() - CLAIM_WINDOW_S;
    for (const [ch, h] of Object.entries(s.holds)) if (h.until + HOLD_GRACE_MS < nowMs()) delete s.holds[ch];
    for (const t of Object.values(s.sell)) {
      for (const [ch, l] of Object.entries(t.live)) if (l.at + LIVE_MS < nowMs()) { t.done += l.mc; s.earned += l.mc; delete t.live[ch]; }
    }
    for (const m of [s.buy, s.sell]) {
      // A buyer's open tab stays: the claim window ending is when its money can be taken back.
      if (read) for (const [k, t] of Object.entries(m)) if (t.expiry < old && (m === s.sell || t.closed || !t.open)) delete m[k];
      const keys = Object.keys(m);
      // Never forget a tab that still has money to claim.
      for (const k of keys.slice(0, Math.max(0, keys.length - MAX_TABS))) if (m[k].closed || (m === s.sell && !m[k].total && !m[k].open && !Object.keys(m[k].live).length)) delete m[k];
    }
  }

  // ---------------------------------------------------------------- chain reads
  const read = async (sig, ...args) => readWords(await rpc("eth_call", [{ to: cfg.contract, data: callData(sig, ...args) }, "latest"]));
  let busy = null, next = null;
  async function readAll() {
    if (Number(BigInt(await rpc("eth_chainId"))) !== cfg.chainId) throw new Error("the RPC server is on another network");
    const s0 = loadS();
    const upd = { buy: {}, sell: {}, buyers: {} };
    const who = async (a) => {
      const [f] = await read("free(address)", a);
      const [k, e] = await read("sessions(address)", a);
      return { free: Number(f), session: { key: wordToAddress(k), expiry: Number(e) } };
    };
    const me = s0.account ? await who(s0.account) : null;
    for (const side of ["buy", "sell"]) {
      for (const [id, t] of Object.entries(s0[side])) {
        if (t.closed) continue;
        const [signer, , closed, max, paid] = await read("tabs(bytes32)", id);
        upd[side][id] = { open: signer !== 0n && closed === 0n, closed: closed !== 0n, signer: wordToAddress(signer), max: Number(max), paid: Number(paid) };
        if (side === "sell" && signer === 0n) upd.buyers[t.buyer] ||= await who(t.buyer);
      }
    }
    // Merge into the state as it is now: totals may have moved while we were reading.
    const s = loadS();
    if (s.account !== s0.account) return;
    if (me) { s.free = me.free; s.session = me.session; }
    for (const side of ["buy", "sell"]) {
      for (const [id, u] of Object.entries(upd[side])) {
        const t = s[side][id];
        if (!t) continue;
        Object.assign(t, { open: u.open, closed: u.closed, paid: u.paid });
        if (side === "sell") {
          const b = upd.buyers[t.buyer];
          // Opened by someone with another key or size, or not openable at all: nothing here can be claimed.
          t.bad = u.open ? u.signer !== t.signer || u.max !== t.max : !u.closed && !!b && (b.session.key !== t.signer || b.session.expiry <= nowS() || b.free < t.max);
          t.checked = true;
        }
      }
    }
    s.at = nowMs();
    prune(s, true);
    saveS(s);
  }
  /** Resolves with a read that began after this call, so a caller that just sent a transaction sees its effect. */
  function refresh() {
    if (!busy) { busy = readAll().finally(() => { busy = null; }); return busy; }
    next ||= busy.catch(() => {}).then(() => { next = null; return refresh(); });
    return next;
  }
  let tried = 0;
  const poke = (force) => { if (force || nowMs() - Math.max(tried, loadS().at) > STALE_MS) { tried = nowMs(); void refresh().catch(() => {}); } };

  // ---------------------------------------------------------------- buyer
  function balance() {
    poke();
    const s = loadS();
    if (!sessionOk(s)) return 0;
    // One provider can be paid from one tab, so report the most that a single answer could use.
    return Math.max(unallocated(s), ...Object.keys(s.buy).filter((k) => usable(s.buy[k], nowS() + HOUR)).map((k) => room(s, k)), 0);
  }

  function voucher({ channel, payee, mc, until }) {
    const s = loadS();
    if (!sessionOk(s) || !isAddress(payee) || !okMc(mc) || !channel || channel in s.holds) return null;
    const provider = lower(payee);
    if (provider === s.account) return null;
    prune(s);
    const need = Math.ceil(until / 1000) + HOUR;
    let id = Object.keys(s.buy).find((k) => s.buy[k].provider === provider && usable(s.buy[k], need) && room(s, k) >= mc);
    if (!id) {
      const max = Math.min(unallocated(s), Math.max(TAB_MC, mc));
      const expiry = Math.min(nowS() + TAB_LIFE_S, s.session.expiry);
      if (max < mc || expiry <= need) return null;
      const t = { buyer: s.account, provider, tabId: BigInt(newKey().slice(0, 18)).toString(), max, expiry };
      id = tabKey(t.buyer, t.provider, t.tabId);
      s.buy[id] = { ...t, vsig: signDigest(s.key, voucherDigest(domain, t)), total: 0, open: false, closed: false, paid: 0 };
    }
    s.holds[channel] = { tab: id, mc, signed: 0, until };
    saveS(s);
    const t = s.buy[id];
    return JSON.stringify({ b: t.buyer, i: t.tabId, m: t.max, e: t.expiry, s: t.vsig });
  }

  /** Agree to `mc` in total for `channel`; returns the tab's new running total, signed. */
  function sign({ channel, mc }) {
    const s = loadS();
    const h = s.holds[channel];
    if (!h || !s.key || !Number.isSafeInteger(mc) || mc < h.signed || mc > h.mc) return null;
    const t = s.buy[h.tab];
    if (!t) return null;
    t.total += mc - h.signed;
    s.spent += mc - h.signed;
    h.signed = mc;
    saveS(s);
    return `${t.total}:${signDigest(s.key, totalDigest(domain, h.tab, t.total))}`;
  }

  function settle(channel) {
    const s = loadS();
    const debited = s.holds[channel]?.signed || 0;
    delete s.holds[channel];
    saveS(s);
    return { debitedMc: debited, balanceMc: balance() };
  }

  // ---------------------------------------------------------------- provider
  /** The most this tab can come to with the answers already accepted. */
  const committed = (t) => Math.max(t.total, t.done + Object.values(t.live).reduce((n, l) => n + l.cap, 0));
  function admit({ channel, data, mc }) {
    const s = loadS();
    let d;
    try { d = JSON.parse(data); } catch (_) { return false; }
    if (!s.account || !channel || !okMc(mc) || !d || !isAddress(d.b) || !/^\d{1,78}$/.test(d.i) || !okMc(d.m) || !Number.isSafeInteger(d.e)) return false;
    const t = { buyer: lower(d.b), provider: s.account, tabId: d.i, max: d.m, expiry: d.e };
    if (t.buyer === s.account || t.expiry < nowS() + HOUR / 2 || t.expiry > nowS() + 30 * DAY) return false;
    let signer;
    try { signer = recover(voucherDigest(domain, t), d.s); } catch (_) { return false; }
    if (!signer) return false;
    prune(s);
    const id = tabKey(t.buyer, t.provider, t.tabId);
    const had = s.sell[id];
    if (had && (had.signer !== signer || had.max !== t.max || had.expiry !== t.expiry)) return false;
    const tab = had || { ...t, vsig: d.s, signer, total: 0, tsig: null, open: false, closed: false, paid: 0, done: 0, live: {} };
    if (tab.closed || tab.bad) return false;
    const agreed = committed(tab);
    if (agreed + mc > tab.max) return false;
    if (!tab.open) {
      // Not locked on-chain: limit what this buyer (across all its tabs) can leave unpaid.
      const risk = Object.values(s.sell).filter((x) => x !== tab && x.buyer === t.buyer && !x.open && !x.closed).reduce((n, x) => n + committed(x), 0);
      if (risk + agreed + mc > UNSECURED_MC) {
        // Refuse the answer but remember the tab, so the provider can open it and take the next one.
        s.sell[id] = tab;
        saveS(s);
        poke(!tab.checked);
        return false;
      }
    }
    tab.live[channel] = { cap: mc, mc: 0, at: nowMs() };
    s.sell[id] = tab;
    saveS(s);
    poke(!tab.checked);
    return true;
  }

  function check({ channel, mc, sig }) {
    const s = loadS();
    const id = Object.keys(s.sell).find((k) => channel in s.sell[k].live);
    const m = /^(\d{1,16}):(0x[0-9a-f]{130})$/.exec(sig || "");
    if (!id || !m) return false;
    const t = s.sell[id], l = t.live[channel], total = Number(m[1]);
    if (t.bad || t.closed || !Number.isSafeInteger(mc) || mc < l.mc || mc > l.cap || total > t.max) return false;
    if (recover(totalDigest(domain, id, total), m[2]) !== t.signer) return false;
    const owed = t.done + sum(Object.fromEntries(Object.entries(t.live).map(([c, x]) => [c, c === channel ? mc : x.mc])));
    // Receipts of parallel answers can arrive out of order, so the best total so far may already cover this one.
    if (Math.max(total, t.total) < owed) return false;
    l.mc = mc;
    if (total > t.total) { t.total = total; t.tsig = m[2]; }
    saveS(s);
    return true;
  }

  /** The answer is over: fold it into the tab. */
  function earn(channel) {
    const s = loadS();
    const t = Object.values(s.sell).find((x) => channel in x.live);
    if (!t) return { creditedMc: 0, balanceMc: balance() };
    const got = t.live[channel].mc;
    t.done += got;
    s.earned += got;
    delete t.live[channel];
    saveS(s);
    return { creditedMc: got, balanceMc: balance() };
  }

  // ---------------------------------------------------------------- account
  /** Use this wallet address. A different address starts clean but keeps the browser key. */
  function setAccount(address) {
    if (!isAddress(address)) throw new Error("bad address");
    const s = loadS();
    const a = lower(address);
    if (s.account && s.account !== a) {
      if (Object.values(s.sell).some((t) => !t.closed && t.total > t.paid)) throw new Error("Claim the earnings of the current wallet first");
      Object.assign(s, { free: 0, session: null, at: 0, buy: {}, sell: {}, holds: {}, spent: 0, earned: 0 });
    }
    s.account = a;
    s.key ||= newKey();
    saveS(s);
    return addressOf(s.key);
  }
  const account = () => loadS().account;

  function call(q) {
    switch (q.op) {
      case "balance": return { balance_mc: balance() };
      // `rail_voucher` already took the hold, because the tab must exist before the voucher is signed.
      case "reserve": return { hold_id: q.channel_id in loadS().holds ? q.channel_id : null, balance_mc: balance() };
      case "settle": { const r = settle(q.channel_id); return { debited_mc: r.debitedMc, balance_mc: r.balanceMc }; }
      case "release": return { balance_mc: settle(q.hold_id).balanceMc };
      case "earn": { const r = earn(q.channel_id); return { credited_mc: r.creditedMc, balance_mc: r.balanceMc }; }
      case "rails": return { rails: [railId] };
      case "rail": return { rail: railId, account: account() };
      case "rail_voucher": return { data: voucher({ channel: q.channel_id, payee: q.payee, mc: q.amount_mc, until: q.expires_ms }) };
      case "rail_admit": return { ok: admit({ channel: q.channel_id, data: q.data, mc: q.amount_mc }) };
      case "rail_sign": return { sig: sign({ channel: q.channel_id, mc: q.amount_mc }) };
      case "rail_check": return { ok: check({ channel: q.channel_id, mc: q.amount_mc, sig: q.sig }) };
      default: return null;
    }
  }

  return { config: cfg, railId, call, refresh, balance, voucher, sign, settle, admit, check, earn, setAccount, account, state: () => { const s = loadS(); return { ...s, key: undefined, keyAddress: s.key ? addressOf(s.key) : null, sessionOk: sessionOk(s), unallocated: unallocated(s) }; } };
}
