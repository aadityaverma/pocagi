// pay.html: set up and use the test payment rail. Text only through textContent: tab data comes from other peers.
import { CLAIM_WINDOW_S, CONFIG_KEY, TEST_CHAINS, checkConfig, createRail } from "./chain_rail.js";
import { createPay } from "./chain_pay.js";

const $ = (id) => document.getElementById(id);
const store = globalThis.localStorage;
const credits = (mc) => (mc / 1000).toLocaleString("en", { maximumFractionDigits: 3 });
const toMc = (v) => Math.round(Number(v) * 1000);
const say = (text, bad) => { $("msg").textContent = text; $("msg").className = bad ? "bad" : ""; };
let rail = null, pay = null;

const el = (tag, text, cls) => { const e = document.createElement(tag); e.textContent = text; if (cls) e.className = cls; return e; };

async function run(what, fn) {
  document.body.classList.add("busy");
  for (const b of document.querySelectorAll("button")) b.disabled = true;
  say(`${what}… approve it in your wallet if asked.`);
  try { await fn(); say(`${what}: done.`); } catch (e) { say(`${what}: ${e?.message || e}`, true); }
  document.body.classList.remove("busy");
  draw();
}

function rows(side, s) {
  const list = $(side), now = Date.now() / 1000, tabs = Object.entries(s[side]).filter(([, t]) => !t.closed);
  list.replaceChildren();
  if (!tabs.length) list.append(el("li", side === "sell" ? "No tabs yet. They appear when a buyer asks this browser." : "No tabs yet. One opens with your first Priority answer.", "dim"));
  for (const [id, t] of tabs) {
    const li = el("li", "");
    const who = side === "sell" ? t.buyer : t.provider;
    const status = t.bad ? "cannot be collected: the buyer has no deposit for it" : t.open ? "locked on-chain" : "not locked yet";
    li.append(el("span", `${who.slice(0, 8)}…${who.slice(-4)}`, "mono"), el("span", `${credits(t.total)} of ${credits(t.max)} used · ${credits(t.paid)} paid · ${status} · until ${new Date(t.expiry * 1000).toLocaleDateString()}`));
    const act = (label, what, fn) => { const b = el("button", label); b.onclick = () => run(what, fn); li.append(b); };
    if (side === "sell" && !t.open && !t.bad && t.expiry > now) act("Lock on-chain", "Locking the tab", () => pay.secure(id));
    if (side === "sell" && t.open && t.total > t.paid) act(`Claim ${credits(t.total - t.paid)}`, "Claiming", () => pay.claim(id));
    if (side === "buy" && t.open && now > t.expiry + CLAIM_WINDOW_S) act(`Take back ${credits(t.max - t.paid)}`, "Taking back", () => pay.reclaim(id));
    list.append(li);
  }
}

function draw() {
  $("setup").hidden = !!rail;
  $("main").hidden = !rail;
  for (const b of document.querySelectorAll("button")) b.disabled = false;
  if (!rail) return;
  const s = rail.state();
  $("net").textContent = TEST_CHAINS[rail.config.chainId];
  $("who").textContent = s.account || "no wallet connected";
  $("wallet").hidden = !s.account;
  $("free").textContent = credits(s.free);
  $("spendable").textContent = credits(rail.balance());
  $("key").textContent = s.sessionOk ? `This browser may spend your deposit until ${new Date(s.session.expiry * 1000).toLocaleDateString()}.` : "This browser may not spend anything. Deposit to allow it.";
  $("revoke").hidden = !s.session || /^0x0+$/.test(s.session.key);
  rows("buy", s); rows("sell", s);
}

function start() {
  const raw = store.getItem(CONFIG_KEY);
  rail = pay = null;
  if (raw) {
    try {
      rail = createRail({ config: JSON.parse(raw), store });
      if (globalThis.ethereum) pay = createPay({ rail, wallet: globalThis.ethereum });
      else say("No wallet found in this browser. Install one that supports test networks, such as MetaMask.", true);
      if (rail.account()) rail.refresh().then(draw, (e) => say(`Cannot read the chain: ${e.message}`, true));
    } catch (e) { say(e.message, true); }
  }
  draw();
}

for (const [id, name] of Object.entries(TEST_CHAINS)) $("chain").append(new Option(name, id));
$("setup").onsubmit = (e) => {
  e.preventDefault();
  try {
    store.setItem(CONFIG_KEY, JSON.stringify(checkConfig({ chainId: Number($("chain").value), rpcUrl: $("rpc").value.trim(), contract: $("contract").value.trim(), token: $("token").value.trim() })));
    say("Saved. Connect your wallet, then reload any open Pocagi tab.");
    start();
  } catch (err) { say(err.message, true); }
};
const need = () => { if (!pay) throw new Error("no wallet found in this browser"); return pay; };
const amount = () => toMc($("amount").value);
$("connect").onclick = () => run("Connecting", () => need().connect());
$("mint").onclick = () => run("Getting test credits", () => need().mint(amount()));
$("deposit").onclick = () => run("Depositing (two approvals)", () => need().deposit(amount()));
$("withdraw").onclick = () => run("Withdrawing", () => need().withdraw(amount()));
$("revoke").onclick = () => run("Blocking this browser", () => need().revoke());
$("refresh").onclick = () => run("Refreshing", () => rail.refresh());
$("off").onclick = () => { store.removeItem(CONFIG_KEY); start(); say("Turned off. Your tabs are kept here and come back if you set the same contract again. Reload any open Pocagi tab."); };
start();
