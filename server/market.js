// One loopback process. Live traffic requires a separate authenticated proxy.
import { createHash, createHmac, createPublicKey, randomBytes, timingSafeEqual, verify } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readVerification, receiptOwner } from "./verification.js";
import { googleAccounts } from "./google-account.js";

const nonce = () => randomBytes(32).toString("hex");
const hash = x => createHash("sha256").update(x).digest("hex");
const integer = (x, max = 1e9) => Number.isSafeInteger(x) && x > 0 && x <= max;
const cost = (tokens, price) => Math.ceil(tokens * price / 1000);
// How long the unreceipted rest of a hold waits for the other side's last receipt.
export const SETTLE_GRACE_MS = 120000;
// Identity markers for self-dealing checks (P7 M2). Hashed, so the ledger keeps no raw contact data.
export function normalEmail(email) {
  const [local, domain] = String(email).toLowerCase().trim().split("@");
  if (!local || !domain) return null;
  const base = local.split("+")[0];
  const gmail = domain === "gmail.com" || domain === "googlemail.com";
  return (gmail ? base.replaceAll(".", "") : base) + "@" + (gmail ? "gmail.com" : domain);
}
const mark = (kind, value) => value ? kind + ":" + hash("pocagi:mark:" + kind + ":" + value) : null;
function payerMarks(p) {
  const phone = String(p.contact ?? "").replace(/\D/g, "").slice(-10);
  return [mark("email", p.email && normalEmail(p.email)), mark("phone", phone.length === 10 && phone),
    mark("vpa", p.vpa && String(p.vpa).toLowerCase().trim())].filter(Boolean);
}
function requireThat(ok) {
  if (!ok) throw new Error("Rejected");
}
function authenticate(secret, bytes, signature) {
  requireThat(secret && typeof signature === "string" && /^[a-f0-9]{64}$/.test(signature));
  const expected = createHmac("sha256", secret).update(bytes).digest();
  requireThat(timingSafeEqual(expected, Buffer.from(signature, "hex")));
}
// Compare digests so neither the length nor the content leaks through timing.
function sameSecret(given, secret) {
  return typeof given === "string" && typeof secret === "string" && secret.length > 0 &&
    timingSafeEqual(createHash("sha256").update(given).digest(), createHash("sha256").update(secret).digest());
}
function liveOptions(env) {
  const packs = env.POCAGI_LIVE_PACKS === "1";
  const payouts = env.POCAGI_LIVE_PAYOUTS === "1";
  requireThat(env.POCAGI_PUBLIC_MARKET === "1" && env.POCAGI_PROXY_SECRET?.length >= 32 &&
    env.POCAGI_PAYMENT_WEBHOOK_SECRET?.length >= 16);
  const providers = JSON.parse(env.POCAGI_APPROVED_PROVIDERS || "{}");
  const rate = Number(env.POCAGI_PAISE_PER_CREDIT);
  // Per provider, rolling 24 hours, in paise. Required with payouts: no cap means no payouts.
  const dailyCap = Number(env.POCAGI_MAX_DAILY_PAYOUT_PAISE);
  if (payouts) {
    requireThat(integer(rate,100) && integer(dailyCap) && dailyCap >= 100 && /^rzp_live_[a-zA-Z0-9]+$/.test(env.POCAGI_X_KEY_ID) &&
      env.POCAGI_X_KEY_SECRET && env.POCAGI_X_ACCOUNT && env.POCAGI_X_WEBHOOK_SECRET?.length >= 16 &&
      Object.keys(providers).length > 0);
  }
  // A provider maps to "fa_..." or {"fund":"fa_...","vpa":"name@bank"}. No fund account or
  // payout VPA may serve two wallets.
  const seen = new Set(), vpas = {};
  for (const [user, entry] of Object.entries(providers)) {
    const { fund, vpa } = typeof entry === "string" ? { fund: entry } : entry ?? {};
    requireThat(/^[a-f0-9]{64}$/.test(user) && /^fa_[a-zA-Z0-9]+$/.test(fund) &&
      (vpa === undefined || /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z]{2,64}$/.test(vpa)));
    for (const key of ["fund:" + fund, vpa && "vpa:" + vpa.toLowerCase()].filter(Boolean)) {
      requireThat(!seen.has(key));
      seen.add(key);
    }
    providers[user] = fund;
    if (vpa) vpas[user] = vpa.toLowerCase();
  }
  return { packs, payouts, providers, vpas, rate, dailyCap };
}
function signed(pk, sig, bytes) {
  requireThat(/^[a-f0-9]{64}$/.test(pk) && /^[a-f0-9]{128}$/.test(sig));
  const key = createPublicKey({
    format: "der", type: "spki",
    key: Buffer.from("302a300506032b6570032100" + pk, "hex"),
  });
  requireThat(verify(null, Buffer.from(bytes), key, Buffer.from(sig, "hex")));
  return hash(Buffer.from(pk, "hex")).slice(0, 16);
}
// Both wire objects contain only flat scalar fields (swarm/billing.rs).
function wire(type, obj) {
  return "pocagi.swarm." + type + ".v1\0" + JSON.stringify(obj, Object.keys(obj).sort());
}

export function gateway(env, send = fetch) {
  const mode = env.POCAGI_MARKET;
  if (mode === "simulate") return {
    mode, key: null, create: async () => "sim_" + nonce(),
    confirm: async (o, q) => {
      requireThat(q.simulate === true && o.id.startsWith("sim_"));
      return { id: "local_" + o.id, marks: [] };
    },
  };
  const key = env.POCAGI_RAZORPAY_KEY_ID, secret = env.POCAGI_RAZORPAY_KEY_SECRET;
  const live = mode === "live" ? liveOptions(env) : null;
  requireThat(secret && (live ? /^rzp_live_[a-zA-Z0-9]+$/.test(key) :
    mode === "razorpay-test" && /^rzp_test_[a-zA-Z0-9]+$/.test(key)));
  async function api(path, body, payoutId) {
    const credentials = payoutId ? env.POCAGI_X_KEY_ID + ":" + env.POCAGI_X_KEY_SECRET : key + ":" + secret;
    const response = await send("https://api.razorpay.com/v1/" + path, {
      method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(10000),
      headers: { Authorization: "Basic " + Buffer.from(credentials).toString("base64"), "Content-Type": "application/json",
        ...(payoutId ? { "X-Payout-Idempotency": payoutId } : {}) },
      body: body && JSON.stringify(body),
    });
    requireThat(response.ok);
    return response.json();
  }
  return {
    mode, key, live,
    async create(amount) {
      requireThat(!live || live.packs);
      const o = await api("orders", { amount, currency: "INR", receipt: "pocagi_" + nonce().slice(0, 30) });
      requireThat(/^order_[a-zA-Z0-9]+$/.test(o.id) && o.amount === amount && o.currency === "INR");
      return o.id;
    },
    async confirm(o, q) {
      const payment = q.razorpay_payment_id;
      requireThat(q.razorpay_order_id === o.id && /^pay_[a-zA-Z0-9]+$/.test(payment));
      authenticate(secret, o.id + "|" + payment, q.razorpay_signature);
      return this.captured(o, payment);
    },
    async captured(o, payment) {
      requireThat(/^pay_[a-zA-Z0-9]+$/.test(payment));
      const p = await api("payments/" + payment);
      requireThat(p.id === payment && p.order_id === o.id && p.amount === o.amount &&
        p.currency === "INR" && p.status === "captured" && p.captured === true && p.amount_refunded === 0);
      return { id: payment, marks: payerMarks(p) };
    },
    async payout(w) {
      requireThat(live?.payouts && live.providers[w.owner] === w.fund && w.paise >= 100);
      return api("payouts", {
        account_number: env.POCAGI_X_ACCOUNT, fund_account_id: w.fund, amount: w.paise,
        currency: "INR", mode: "UPI", purpose: "payout", reference_id: w.id,
        queue_if_low_balance: false, narration: "Pocagi earnings",
      }, w.id);
    },
  };
}

export function marketServer(env = process.env, directory = join(homedir(), ".local/share/pocagi-market"), send = fetch, keys) {
  const pay = gateway(env, send);
  const auth = googleAccounts(env.POCAGI_GOOGLE_CLIENT_ID,keys);
  const live = pay.live;
  if (live?.packs) requireThat(env.POCAGI_PACKS);
  const packs = JSON.parse(env.POCAGI_PACKS || '[{"amount":1000,"mc":10000},{"amount":5000,"mc":50000},{"amount":10000,"mc":100000}]');
  requireThat(Array.isArray(packs) && packs.length && packs.every(p => integer(p.amount) && integer(p.mc)));
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (live) requireThat(packs.every(p => p.amount >= 100 && (!live.payouts || p.mc * live.rate <= p.amount * 1000)));
  // The wallet page. The service worker opens a page only if its bytes are the signed release copy and carry
  // its build stamp (v=<14 digits>), so live serves build.sh's stamped market.html, not this unstamped source.
  const marketPage = live ? env.POCAGI_MARKET_HTML : join(import.meta.dir, "market.html");
  if (live) requireThat(typeof marketPage === "string" && existsSync(marketPage) && /v=\d{14}/.test(readFileSync(marketPage, "utf8")));
  const file = join(directory, live ? "live.json" : pay.mode + (pay.key ? "-" + hash(pay.key).slice(0, 16) : "") + ".json");
  let db = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { users: {}, orders: {}, holds: {}, withdrawals: {} };
  let tail = Promise.resolve();
  function transact(fn) {
    const job = tail.then(async () => {
      const draft = structuredClone(db);
      const result = await fn(draft);
      writeFileSync(file + ".tmp", JSON.stringify(draft), { mode: 0o600 });
      renameSync(file + ".tmp", file);
      db = draft;
      return result;
    });
    tail = job.catch(() => {});
    return job;
  }
  const log = (user, event, mc, ref) => user.history.unshift({ event, mc, ref, time: Date.now() });
  function credit(d, o, evidence) {
    const payment = evidence.id;
    if (o.payment) return requireThat(o.payment === payment);
    requireThat(!Object.values(d.orders).some(other => other.payment === payment));
    const u = d.users[o.owner];
    requireThat(Number.isSafeInteger(u.balance_mc + o.mc));
    u.marks = [...new Set([...(u.marks ?? []), ...evidence.marks])];
    o.payment = payment;
    u.balance_mc += o.mc;
    log(u, "Top-up", o.mc, o.id);
  }
  function reconcile(d, p) {
    const w = d.withdrawals[p.reference_id];
    if (!w) return;
    requireThat(/^pout_[a-zA-Z0-9]+$/.test(p.id) && (!w.remote || w.remote === p.id) &&
      p.amount === w.paise && p.currency === "INR" && p.fund_account_id === w.fund);
    w.remote = p.id;
    if (w.status === "failed" || (w.status === "paid" && p.status !== "reversed")) return;
    const u = d.users[w.owner];
    if (p.status === "processed") {
      w.status = "paid";
      log(u, "Payout processed", 0, w.id);
    } else if (["reversed", "failed", "rejected", "cancelled"].includes(p.status)) {
      w.status = "failed";
      requireThat(Number.isSafeInteger(u.earned_mc + w.mc));
      u.earned_mc += w.mc;
      log(u, "Payout returned", w.mc, w.id);
    }
  }
  // Refunds and chargebacks take back the credits a payment bought, in proportion, at most
  // once per refund or dispute id. The balance may go negative; reserve and withdraw refuse
  // while it is. A failed refund or a won dispute gives back exactly what it took.
  function clawback(d, key, paymentId, paise) {
    d.clawbacks ??= {};
    if (d.clawbacks[key]) return;
    const o = Object.values(d.orders).find(x => x.payment && x.payment === paymentId);
    if (!o) return; // not a wallet order (e.g. the verification link): nothing was credited
    requireThat(integer(paise) && paise <= o.amount);
    const mc = Math.min(o.mc - (o.clawed ?? 0), Math.ceil(o.mc * paise / o.amount));
    const u = d.users[o.owner];
    u.balance_mc -= mc;
    o.clawed = (o.clawed ?? 0) + mc;
    d.clawbacks[key] = { order: o.id, mc, time: Date.now() };
    log(u, key.startsWith("refund:") ? "Refund" : "Chargeback", -mc, o.id);
  }
  function giveBack(d, key) {
    d.clawbacks ??= {};
    const c = d.clawbacks[key];
    if (!c) return void (d.clawbacks[key] = { mc: 0, restored: true, time: Date.now() }); // arrived first
    if (c.restored) return;
    c.restored = true;
    if (!c.mc) return;
    const o = d.orders[c.order], u = d.users[o.owner];
    u.balance_mc += c.mc;
    o.clawed -= c.mc;
    log(u, key.startsWith("refund:") ? "Refund failed" : "Chargeback won", c.mc, o.id);
  }
  async function webhook(req, payout) {
    requireThat(req.method === "POST");
    const raw = Buffer.from(await req.arrayBuffer());
    authenticate(payout ? env.POCAGI_X_WEBHOOK_SECRET : env.POCAGI_PAYMENT_WEBHOOK_SECRET,
      raw, req.headers.get("x-razorpay-signature"));
    const { event, payload } = JSON.parse(raw.toString());
    if (payout && event.startsWith("payout.")) {
      await transact(d => reconcile(d, payload.payout.entity));
    } else if (!payout && event === "payment.captured") {
      const p = payload.payment.entity;
      await transact(async d => {
        const o = d.orders[p.order_id];
        if (o && !o.payment) credit(d, o, await pay.captured(o, p.id));
      });
    } else if (!payout && event.startsWith("refund.")) {
      const r = payload.refund.entity;
      requireThat(/^rfnd_[a-zA-Z0-9]+$/.test(r.id) && /^pay_[a-zA-Z0-9]+$/.test(r.payment_id));
      const key = "refund:" + r.id;
      if (event === "refund.failed") await transact(d => giveBack(d, key));
      else if (event === "refund.created" || event === "refund.processed") {
        await transact(d => clawback(d, key, r.payment_id, r.amount));
      }
    } else if (!payout && event.startsWith("payment.dispute.")) {
      const x = payload.dispute.entity, paymentId = x.payment_id ?? payload.payment?.entity?.id;
      requireThat(/^disp_[a-zA-Z0-9]+$/.test(x.id) && /^pay_[a-zA-Z0-9]+$/.test(paymentId));
      const key = "dispute:" + x.id;
      if (event === "payment.dispute.won") await transact(d => giveBack(d, key));
      else if (["payment.dispute.created", "payment.dispute.lost", "payment.dispute.action_required"].includes(event)) {
        await transact(d => clawback(d, key, paymentId, x.amount));
      }
    }
    return new Response(null,{status:204});
  }
  async function handle(d, uid, q) {
    const u = d.users[uid] ??= { balance_mc: 0, earned_mc: 0, history: [], peers: [], provider: false };
    const balance = () => ({ balance_mc: u.balance_mc });
    const add = (user, field, delta) => {
      user[field] += delta;
      requireThat(Number.isSafeInteger(user[field]) && user[field] >= 0);
    };
    // A hold is paid from the best buyer-signed receipt either side reports. The buyer was
    // debited the whole hold at reserve; each better receipt moves the difference to the
    // provider at once. The rest returns to the buyer only when both sides have reported, the
    // receipt covers the whole hold, or the grace window or the hold itself runs out, so a
    // buyer who releases early cannot void tokens it already signed for.
    function payHold(h, receipt) {
      const { buyer_sig, channel_id, seq, cumulative_tokens, cumulative_amount } = JSON.parse(receipt);
      requireThat(channel_id === h.id && integer(seq) && integer(cumulative_tokens, h.max) &&
        cumulative_amount === cost(cumulative_tokens, h.price) && cumulative_amount <= h.amount);
      signed(h.pk, buyer_sig, wire("receipt", { channel_id, seq, cumulative_tokens, cumulative_amount, voucher_hash: h.digest }));
      const delta = cumulative_amount - (h.paid ?? 0);
      if (delta <= 0) return 0;
      add(d.users[h.seller], "earned_mc", delta);
      h.paid = cumulative_amount;
      log(d.users[h.owner], "Inference", -delta, h.id);
      log(d.users[h.seller], "Compute earned", delta, h.id);
      return delta;
    }
    function finish(h) {
      const rest = h.amount - (h.paid ?? 0);
      add(d.users[h.owner], "balance_mc", rest);
      h.debit = h.paid ?? 0;
      if (rest) log(d.users[h.owner], "Hold released", rest, h.id);
    }
    function reported(h, side) {
      h[side] = true;
      h.grace ??= Date.now() + SETTLE_GRACE_MS;
      if ((h.paid ?? 0) === h.amount || (h.buyerDone && h.sellerDone)) finish(h);
    }
    for (const h of Object.values(d.holds)) {
      if (h.debit == null && (h.until < Date.now() || h.grace < Date.now())) finish(h);
    }
    // Everything that ties a wallet to a person: its Google email, the payers that topped it
    // up, and its payout fund account and VPA. Two wallets that share one cannot trade.
    function marksOf(id) {
      const account = Object.values(d.accounts ?? {}).find(a => a.uid === id);
      return new Set([...(d.users[id]?.marks ?? []), mark("email", account?.email && normalEmail(account.email)),
        mark("fund", live?.providers[id]), mark("vpa", live?.vpas[id])].filter(Boolean));
    }
    const related = (x, y) => { const mx = marksOf(x); return [...marksOf(y)].some(m => mx.has(m)); };
    switch (q.op) {
      case "state":
        return { ...balance(), earned_mc: u.earned_mc, provider: u.provider, peers: u.peers,
          receiptOwner: receiptOwner(uid), verification: readVerification(directory,receiptOwner(uid)),
          mode: pay.mode, packs: live && !live.packs ? [] : packs, history: u.history.slice(0, 50),
          approved: !live || !!live.providers[uid], payoutRate: live?.payouts ? live.rate : 0,
          walletId: live ? uid : undefined,
          pending: Object.values(d.withdrawals).filter(w => w.owner === uid && !w.status).map(w => w.id),
          held_mc: Object.values(d.holds).filter(h => h.owner === uid && h.debit == null).reduce((a,h) => a+h.amount,0) };
      case "balance": return balance();
      case "challenge":
        u.challenge = nonce();
        u.until = Date.now() + 60000;
        return u.challenge;
      case "bind": {
        requireThat(u.challenge && u.challenge === q.nonce && Date.now() < u.until);
        const peer = signed(q.pk, q.sig, "pocagi.market.bind.v1\0" + q.nonce);
        requireThat(!Object.values(d.users).some(other => other !== u && other.peers.includes(peer)));
        if (!u.peers.includes(peer)) u.peers.push(peer);
        delete u.challenge;
        return { peer };
      }
      case "onboard":
        requireThat(q.accept === true);
        u.provider = true;
        return { provider: true };
      case "order": {
        requireThat(!live || live.packs);
        requireThat(Number.isInteger(q.pack) && packs[q.pack]);
        const { amount, mc } = packs[q.pack];
        const id = await pay.create(amount);
        requireThat(!d.orders[id]);
        d.orders[id] = { owner: uid, amount, mc, id };
        return { id, amount, key: pay.key };
      }
      case "confirm": {
        const o = d.orders[q.id];
        requireThat(o && o.owner === uid);
        if (!o.payment) {
          const payment = await pay.confirm(o, q);
          credit(d, o, payment);
        }
        return balance();
      }
      case "reserve": {
        const { sig, ...v } = q.voucher;
        const id = v.channel_id, bytes = wire("voucher", v);
        requireThat(v.v === 1 && v.rail === (live ? "pocagi-live" : "pocagi-test") && v.session === false &&
          /^[a-f0-9]{16}$/.test(id) && id === q.channel_id && u.peers.includes(v.buyer) &&
          signed(v.buyer_pk, sig, bytes) === v.buyer && integer(v.max_tokens, 2048) &&
          integer(v.price_per_1k) && Number.isSafeInteger(v.expires_ms) &&
          v.expires_ms > Date.now() && v.expires_ms <= Date.now() + 3600000);
        const seller = Object.keys(d.users).find(k => d.users[k].provider && d.users[k].peers.includes(v.provider));
        const amount = cost(v.max_tokens, v.price_per_1k);
        requireThat(seller && seller !== uid && q.amount_mc === amount && (!live || live.providers[seller]) &&
          !related(uid, seller));
        if (!d.holds[id]) {
          add(u, "balance_mc", -amount);
          d.holds[id] = { owner: uid, seller, amount, id, digest: hash(bytes), pk: v.buyer_pk,
            max: v.max_tokens, price: v.price_per_1k, until: v.expires_ms + 60000 };
        }
        const h = d.holds[id];
        requireThat(h.owner === uid && h.debit == null && h.digest === hash(bytes));
        return { ...balance(), hold_id: id };
      }
      case "release":
      case "settle": {
        const h = d.holds[q.op === "release" ? q.hold_id : q.channel_id];
        requireThat(h && h.owner === uid);
        if (h.debit != null) return { ...balance(), debited_mc: 0 };
        const debit = q.op === "settle" && q.receipt !== null ? payHold(h, q.receipt) : 0;
        reported(h, "buyerDone");
        return { ...balance(), debited_mc: debit };
      }
      // The provider reports the last receipt the buyer signed. Client-declared amounts are ignored.
      case "earn": {
        const h = d.holds[q.channel_id];
        if (!h || h.seller !== uid || h.debit != null || typeof q.receipt !== "string") return { ...balance(), credited_mc: 0 };
        const credited = payHold(h, q.receipt);
        reported(h, "sellerDone");
        return { ...balance(), credited_mc: credited };
      }
      case "withdraw": {
        requireThat(!live || (live.payouts && live.providers[uid]));
        requireThat(u.provider && u.balance_mc >= 0 && integer(q.mc) && /^[a-f0-9-]{36}$/.test(q.id));
        // Markers can appear after a trade (a later top-up), so check again before money leaves.
        requireThat(!Object.values(d.holds).some(h => h.seller === uid && (h.paid ?? 0) > 0 && related(uid, h.owner)));
        const existing = d.withdrawals[q.id];
        if (existing) requireThat(existing.owner === uid && existing.mc === q.mc);
        else {
          add(u, "earned_mc", -q.mc);
          const w = d.withdrawals[q.id] = { owner: uid, id: q.id, mc: q.mc };
          if (live) {
            requireThat(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(q.id));
            w.fund = live.providers[uid];
            w.paise = q.mc * live.rate / 1000;
            requireThat(integer(w.paise) && w.paise >= 100 && q.paise === w.paise);
            w.created = Date.now();
            const recent = Object.values(d.withdrawals).filter(x => x !== w && x.owner === uid &&
              x.status !== "failed" && x.created > w.created - 86400000).reduce((a, x) => a + x.paise, 0);
            requireThat(recent + w.paise <= live.dailyCap);
          }
          log(u, "Withdrawal pending", -q.mc, q.id);
        }
        return { id: q.id };
      }
      case "resolve": {
        requireThat(!live);
        const w = d.withdrawals[q.id];
        requireThat(w && w.owner === uid && ["failed", "paid"].includes(q.status));
        if (!w.status) {
          w.status = q.status;
          if (w.status === "failed") add(u, "earned_mc", w.mc);
          log(u, "Simulated " + w.status, w.status === "failed" ? w.mc : 0, w.id);
        }
        return { status: w.status };
      }
      default: throw new Error("Unknown operation");
    }
  }
  return async (req, url) => {
    const headers = { "Cache-Control": "no-store", "X-Frame-Options": "DENY" };
    if (live) {
      if (!sameSecret(req.headers.get("x-pocagi-proxy"), env.POCAGI_PROXY_SECRET) ||
          req.headers.get("host") !== "pocagi.com") return new Response(null,{status:403});
      if (["/api/market/payments-hook","/api/market/payouts-hook"].includes(url.pathname)) {
        try { return await webhook(req, url.pathname.endsWith("payouts-hook")); }
        catch { return new Response(null,{status:400}); }
      }
    }
    // Old links: once the service worker is installed a bare /market opens the app, so the page is /market.html.
    if (url.pathname === "/market") return new Response(null, { status: 301, headers: { ...headers, Location: "/market.html" + url.search } });
    if (url.pathname === "/market.html" || url.pathname === "/billing_bridge.js") {
      const html = url.pathname === "/market.html";
      if (html) {
        headers["Cross-Origin-Opener-Policy"] = "same-origin-allow-popups";
        headers["Referrer-Policy"] = live ? "strict-origin-when-cross-origin" : "no-referrer-when-downgrade";
      }
      return new Response(Bun.file(html ? marketPage : join(import.meta.dir, "market-bridge.js")),
        { headers: { ...headers, "Content-Type": html ? "text/html; charset=utf-8" : "text/javascript" } });
    }
    const second = url.pathname === "/api/market/provider";
    if (second && pay.mode !== "simulate") return new Response(null, { status: 403 });
    if (!second && url.pathname !== "/api/market") return;
    if (req.method !== "POST" || req.headers.get("origin") !== (live ? "https://pocagi.com" : url.origin) ||
        req.headers.get("content-type") !== "application/json") return new Response(null, { status: 403 });
    const cookie = "pocagi_market_" + url.port + (second ? "_provider" : "");
    const session = req.headers.get("cookie")?.split(/;\s*/).find(s => s.startsWith(cookie + "="))?.split("=")[1];
    const guest = session && /^[0-9a-f]{64}$/.test(session) ? hash(session) : null;
    const sid = guest && db.users[guest] && !db.users[guest].account ? session : nonce();
    const authCookie = live ? "__Host-pocagi-user" : "pocagi_user_" + url.port;
    const token = req.headers.get("cookie")?.split(/;\s*/).find(s => s.startsWith(authCookie+"="))?.split("=")[1] || "";
    try {
      const q = await req.json();
      if (!second && ["identity","googleStart","googleFinish","logout"].includes(q.op)) {
        // Live: the TLS proxy (authenticated above) supplies the client address; it strips any inbound copy.
        const ip = live ? req.headers.get("x-pocagi-client-ip") : null;
        const reply = await transact(d => auth.handle(d,token,q,!live && pay.mode==="simulate" ? guest : null,ip));
        if (q.op==="identity") reply.data.required = !!live;
        if (reply.token !== undefined) {
          headers["Set-Cookie"] = authCookie+"="+reply.token+"; HttpOnly; SameSite=Strict; Max-Age="+reply.age+
            (live ? "; Path=/; Secure" : "; Path=/api/market");
        }
        return Response.json(reply.data,{headers});
      }
      const account = !second && auth.session(db,token);
      // Existing authenticated proxy deployments without GIS retain their identity source.
      const upstream = !env.POCAGI_GOOGLE_CLIENT_ID && live && req.headers.get("x-pocagi-account");
      if (live && !account && env.POCAGI_GOOGLE_CLIENT_ID) return Response.json({error:"Sign in required"},{headers,status:401});
      if (live && !account) requireThat(upstream && /^[A-Za-z0-9_:@.-]{1,160}$/.test(upstream));
      const uid = account ? account.uid : live ? hash("pocagi:" + upstream) : hash(sid);
      const result = await transact(d => {
        if (account) requireThat(auth.session(d,token)?.uid === uid);
        else requireThat(!d.users[uid]?.account);
        return handle(d, uid, q);
      });
      if (live && q.op === "withdraw") {
        // Persist the hold before sending. Retries use the same id and body.
        const w = db.withdrawals[q.id];
        if (!w.remote && !w.status && Date.now() - w.created < 3600000) {
          try {
            const response = await pay.payout(w);
            requireThat(response.reference_id === w.id);
            await transact(d => reconcile(d, response));
          } catch {
            // Ambiguous API failure: never refund or issue a new payout automatically.
            return Response.json({pending:true},{headers});
          }
        }
      }
      if (live || account) return Response.json(result,{headers});
      return Response.json(result, { headers: { ...headers,
        "Set-Cookie": cookie + "=" + sid + "; Path=/api/market; HttpOnly; SameSite=Strict; Max-Age=604800" } });
    } catch {
      return Response.json({ error: "Request declined. Check the wallet and retry." }, { status: 400, headers });
    }
  };
}
