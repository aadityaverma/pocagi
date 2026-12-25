import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startChain } from "./chain.mjs";
import * as abi from "../../src/chain_abi.js";

let c, token, tabs, domain, buyer, provider, other, n = 1;
const key = abi.newKey(), keyAddr = abi.addressOf(key);
const DAY = 86400;
const sel = (e) => abi.keccak(e + "()").slice(0, 10);
const reverts = (p, err) => assert.rejects(p, (e) => { assert.ok(String(e.data).startsWith(sel(err)), `wanted ${err}, got ${e.data} ${e.message}`); return true; });
const free = async (a) => Number((await c.read(tabs, "free(address)", a))[0]);
const bal = async (a) => Number((await c.read(token, "balanceOf(address)", a))[0]);

before(async () => {
  c = await startChain();
  [, buyer, provider, other] = c.accounts;
  token = await c.deploy("TestCredit");
  tabs = await c.deploy("PocagiTabs", token);
  domain = abi.domainSeparator(31337, tabs);
  await c.tx(buyer, token, "mint(uint256)", 1_000_000);
  await c.tx(buyer, token, "approve(address,uint256)", tabs, 1_000_000);
  await c.tx(buyer, tabs, "deposit(uint256,address,uint64)", 500_000, keyAddr, (await c.now()) + 400 * DAY);
});
after(() => c?.stop());

async function voucher(o = {}) {
  const t = { buyer, provider, tabId: n++, max: 1000, expiry: (await c.now()) + DAY, ...o };
  return { ...t, sig: abi.fromHex(abi.signDigest(o.key || key, abi.voucherDigest(o.domain || domain, t))) };
}
const OPEN = "openTab(address,address,uint256,uint256,uint64,bytes)";
const open = (t, from = provider) => c.tx(from, tabs, OPEN, t.buyer, t.provider, t.tabId, t.max, t.expiry, t.sig);
const total = (t, amount, k = key, d = domain) => abi.fromHex(abi.signDigest(k, abi.totalDigest(d, abi.tabKey(t.buyer, t.provider, t.tabId), amount)));
const claim = (t, amount, { sig = total(t, amount), close = false, from = provider } = {}) => c.tx(from, tabs, "claim(address,uint256,uint256,bytes,bool)", t.buyer, t.tabId, amount, sig, close);

test("the browser code and the contract agree on hashes", async () => {
  assert.equal((await c.read(tabs, "domainSeparator()"))[0], BigInt(domain));
  assert.equal((await c.read(tabs, "tabKey(address,address,uint256)", buyer, provider, 7))[0], BigInt(abi.tabKey(buyer, provider, 7)));
});

test("open locks funds; claims pay only the difference; close refunds the rest", async () => {
  const f0 = await free(buyer), p0 = await bal(provider), t = await voucher();
  await open(t);
  assert.equal(await free(buyer), f0 - 1000);
  await claim(t, 300);
  assert.equal(await bal(provider), p0 + 300);
  await reverts(claim(t, 300), "Amount");
  await reverts(claim(t, 200), "Amount");
  await claim(t, 750, { close: true });
  assert.equal(await bal(provider), p0 + 750);
  assert.equal(await free(buyer), f0 - 750);
  await reverts(claim(t, 800), "NoTab");
  await reverts(open(t), "TabExists");
});

test("a claim cannot exceed the tab, use another key, tab or caller", async () => {
  const t = await voucher(), u = await voucher();
  await open(t); await open(u);
  await reverts(claim(t, 1001), "Amount");
  await reverts(claim(t, 10, { sig: total(t, 10, abi.newKey()) }), "BadSignature");
  await reverts(claim(t, 10, { sig: total(u, 10) }), "BadSignature");
  await reverts(claim(t, 10, { sig: total(t, 9) }), "BadSignature");
  await reverts(claim(t, 10, { from: other }), "NoTab");
  await reverts(claim(t, 10, { from: buyer, close: true }), "NoTab");
  await reverts(claim(t, 10, { sig: total(t, 10, key, abi.domainSeparator(1, tabs)) }), "BadSignature");
});

test("a malleated or short signature is refused", async () => {
  const t = await voucher(); await open(t);
  const sig = total(t, 10), N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  const s = N - BigInt(abi.toHex(sig.slice(32, 64)));
  const high = Uint8Array.from([...sig.slice(0, 32), ...abi.fromHex(abi.word(s)), sig[64] === 27 ? 28 : 27]);
  await reverts(claim(t, 10, { sig: high }), "BadSignature");
  await reverts(claim(t, 10, { sig: sig.slice(0, 64) }), "BadSignature");
  assert.equal(abi.recover(abi.keccak("x"), abi.toHex(high)), null);
});

test("vouchers: wrong key, changed amount, bad expiry, too large, self-dealing", async () => {
  await reverts(open(await voucher({ key: abi.newKey() })), "BadSignature");
  await reverts(open({ ...(await voucher()), max: 1001 }), "BadSignature");
  await reverts(open(await voucher({ expiry: (await c.now()) - 1 })), "BadExpiry");
  await reverts(open(await voucher({ expiry: (await c.now()) + 31 * DAY })), "BadExpiry");
  await reverts(open(await voucher({ max: (await free(buyer)) + 1 })), "Amount");
  await reverts(open(await voucher({ provider: buyer })), "NotAllowed");
  await reverts(open(await voucher({ buyer: other })), "BadSession");
});

test("revoking the browser key stops new tabs but cannot cancel an open one", async () => {
  const t = await voucher(), later = await voucher(), p0 = await bal(provider), exp = (await c.now()) + 400 * DAY;
  await open(t);
  await c.tx(buyer, tabs, "setSession(address,uint64)", "0x" + "0".repeat(40), 0);
  await reverts(open(later), "BadSession");
  await claim(t, 40);
  assert.equal(await bal(provider), p0 + 40);
  await c.tx(buyer, tabs, "setSession(address,uint64)", keyAddr, exp);
});

test("locked funds cannot be withdrawn; free funds can", async () => {
  const t = await voucher({ max: 5000 }); await open(t);
  const f = await free(buyer), b = await bal(buyer);
  await reverts(c.tx(buyer, tabs, "withdraw(uint256)", f + 1), "Amount");
  await c.tx(buyer, tabs, "withdraw(uint256)", 100);
  assert.equal(await bal(buyer), b + 100);
  await reverts(c.tx(other, tabs, "withdraw(uint256)", 1), "Amount");
});

test("reclaim only after the claim window, then claims stop", async () => {
  const t = await voucher(); await open(t); await claim(t, 100);
  const rec = (from = buyer) => c.tx(from, tabs, "reclaim(address,uint256)", provider, t.tabId);
  await c.jump(DAY + 10);
  await claim(t, 150); // expired, but inside the window
  await reverts(rec(), "TooEarly");
  await c.jump(3 * DAY);
  await reverts(claim(t, 200), "TooLate");
  await reverts(rec(other), "NoTab");
  const f = await free(buyer);
  await rec();
  assert.equal(await free(buyer), f + 850);
  await reverts(rec(), "NoTab");
});

test("the contract always holds exactly what it owes", async () => {
  const [locked] = [await bal(tabs)];
  let owed = await free(buyer);
  for (let id = 1; id < n; id++) {
    const [signer, , closed, max, paid] = await c.read(tabs, "tabs(bytes32)", abi.tabKey(buyer, provider, id));
    if (signer && !closed) owed += Number(max - paid);
  }
  assert.equal(locked, owed);
});

test("a fee-taking token is credited for what arrived; re-entry is blocked", async () => {
  const h = await c.deploy("Hostile"), t2 = await c.deploy("PocagiTabs", h);
  await c.tx(buyer, h, "set(bool,address)", true, "0x" + "0".repeat(40));
  await c.tx(buyer, h, "depositHere(address,uint256)", t2, 1000);
  assert.equal(Number((await c.read(t2, "free(address)", h))[0]), 900);
  await c.tx(buyer, h, "set(bool,address)", false, t2);
  await c.tx(buyer, h, "withdrawHere(address,uint256)", t2, 100);
  assert.equal((await c.read(h, "reentered()"))[0], 0n);
  assert.equal(Number((await c.read(t2, "free(address)", h))[0]), 800);
});

test("gas for the calls a user pays for", async (x) => {
  const t = await voucher();
  const a = await open(t), b = await claim(t, 500), d = await claim(t, 600, { close: true });
  const g = (r) => Number(r.gasUsed);
  x.diagnostic(`openTab ${g(a)}, claim ${g(b)}, claim+close ${g(d)}`);
  assert.ok(g(a) < 150_000 && g(b) < 120_000);
});
