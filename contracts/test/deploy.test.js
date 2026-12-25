// The deploy tool against a throwaway local chain, with a stand-in wallet that records everything it is asked.
import test from "node:test";
import assert from "node:assert/strict";
import { startChain } from "./chain.mjs";
import { compile } from "../build.mjs";
import { createDeploy } from "../deploy/deploy.js";
import { startServer } from "../deploy/serve.mjs";
import { checkConfig } from "../../src/chain_rail.js";

const built = compile();
let c;
test.before(async () => { c = await startChain(); });
test.after(() => c.stop());

const memory = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k) }; };
/** `on[method](params, next)` overrides one method. */
function rig({ on = {}, store = memory(), chainId = 31337, tries = 50 } = {}) {
  const log = [];
  const next = (m, p) => (m === "eth_requestAccounts" ? [c.accounts[1]] : m === "eth_accounts" ? [c.accounts[1]] : c.rpc(m, p));
  const wallet = { request: async ({ method, params }) => { log.push([method, params]); return on[method] ? on[method](params, () => next(method, params)) : next(method, params); } };
  const sends = () => log.filter(([m]) => m === "eth_sendTransaction");
  return { log, sends, store, tool: createDeploy({ wallet, built, chainId, store, waitMs: 5, tries }) };
}
const rejected = () => { throw Object.assign(new Error("User rejected"), { code: 4001 }); };

test("deploys both contracts, checked against the build, and they work together", async () => {
  const r = rig();
  await r.tool.connect();
  const steps = [], out = await r.tool.deploy((s) => steps.push(s));
  assert.equal(steps.length, 4);
  assert.deepEqual(checkConfig({ ...out, rpcUrl: c.url }), { chainId: 31337, contract: out.contract, token: out.token, rpcUrl: c.url }, "pay.html takes these values");
  assert.equal(r.sends().length, 2);
  for (const [i, [m, p]] of r.log.entries()) if (m === "eth_sendTransaction") {
    assert.equal(r.log[i - 1][0], "eth_chainId", "the network is checked right before each signature");
    assert.equal(p[0].chainId, "0x7a69");
    assert.ok(!("to" in p[0]) && p[0].value === "0x0", "it only creates a contract and sends no money");
  }
  const allowed = ["eth_requestAccounts", "eth_accounts", "eth_chainId", "eth_sendTransaction", "eth_getTransactionReceipt", "eth_getCode", "eth_call"];
  assert.deepEqual([...new Set(r.log.map(([m]) => m))].filter((m) => !allowed.includes(m)), []);
  const me = c.accounts[2];
  await c.tx(me, out.token, "mint(uint256)", 500);
  await c.tx(me, out.token, "approve(address,uint256)", out.contract, 500);
  await c.tx(me, out.contract, "deposit(uint256,address,uint64)", 500, "0x" + "0".repeat(40), 0);
  assert.equal(Number((await c.read(out.token, "balanceOf(address)", out.contract))[0]), 500);
});

test("refuses every network that is not a test network", async () => {
  for (const id of [1, 10, 137, 8453, 42161, "constructor"]) assert.throws(() => rig({ chainId: id }), /only test networks/);
  const r = rig({ on: { eth_chainId: () => "0x2105", wallet_switchEthereumChain: rejected } });
  await assert.rejects(r.tool.connect(), /did not switch/);
  const lying = rig({ on: { eth_chainId: () => "0x2105", wallet_switchEthereumChain: () => null } });
  await assert.rejects(lying.tool.connect(), /switch the wallet/);
  const missing = rig({ on: { eth_chainId: () => "0x2105", wallet_switchEthereumChain: () => { throw Object.assign(new Error("x"), { code: 4902 }); } } });
  await assert.rejects(missing.tool.connect(), /add Local test chain/);
  for (const x of [r, lying, missing]) { await assert.rejects(x.tool.deploy(), /connect a wallet/); assert.equal(x.sends().length, 0); }
});

test("a wallet that changes network or account before a signature is never asked to sign", async () => {
  let chain = "0x7a69";
  const r = rig({ on: { eth_chainId: () => chain } });
  await r.tool.connect();
  chain = "0x1";
  await assert.rejects(r.tool.deploy(), /nothing more was sent/);
  let who = c.accounts[1];
  const s = rig({ on: { eth_accounts: () => [who] } });
  await s.tool.connect();
  who = c.accounts[3];
  await assert.rejects(s.tool.deploy(), /another account/);
  // Between the two signatures.
  let at = "0x7a69";
  const t = rig({ on: { eth_chainId: () => at, eth_getCode: async (_, next) => { const code = await next(); at = "0x1"; return code; } } });
  await t.tool.connect();
  await assert.rejects(t.tool.deploy(), /nothing more was sent/);
  assert.deepEqual([r.sends().length, s.sends().length, t.sends().length], [0, 0, 1]);
});

test("declining the second approval, then trying again, does not deploy the first twice", async () => {
  let n = 0;
  const store = memory();
  const r = rig({ store, on: { eth_sendTransaction: (_, next) => (++n === 2 ? rejected() : next()) } });
  await r.tool.connect();
  await assert.rejects(r.tool.deploy(), { code: 4001 });
  assert.ok(r.tool.pending());
  const again = rig({ store }); // the page was reloaded
  await again.tool.connect();
  const out = await again.tool.deploy();
  assert.equal(again.sends().length, 1);
  assert.equal(Number((await c.read(out.contract, "token()"))[0]), Number(BigInt(out.token)));
  again.tool.reset();
  assert.ok(!again.tool.pending());
});

test("wrong code, a failed transaction and a dropped one are all reported, not accepted", async () => {
  const flip = (code) => code.slice(0, -1) + (code.endsWith("0") ? "1" : "0");
  const a = rig({ on: { eth_getCode: async (_, next) => flip(await next()) } });
  await a.tool.connect();
  await assert.rejects(a.tool.deploy(), /is not this build/);
  assert.equal(a.sends().length, 1, "it stops before the second contract");
  const b = rig({ on: { eth_getTransactionReceipt: async (_, next) => { const x = await next(); return x && { ...x, status: "0x0" }; } } });
  await b.tool.connect();
  await assert.rejects(b.tool.deploy(), /failed on the chain/);
  assert.ok(!b.tool.pending(), "a failed one is not picked up again");
  const d = rig({ tries: 3, on: { eth_getTransactionReceipt: () => null } });
  await d.tool.connect();
  await assert.rejects(d.tool.deploy(), /not confirmed yet/);
  assert.ok(d.tool.pending());
});

test("a node that lags behind its own receipt is waited for", async () => {
  let n = 0;
  const r = rig({ on: { eth_getCode: (_, next) => (n++ < 3 ? "0x" : next()) } });
  await r.tool.connect();
  await r.tool.deploy();
});

test("the server gives out three files, on this computer only, and the page can reach nothing else", async () => {
  const s = await startServer();
  try {
    assert.match(s.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
    const page = await fetch(s.url);
    assert.match(page.headers.get("content-security-policy"), /default-src 'none'.*connect-src 'self'/);
    assert.match(await page.text(), /never needs your private key/);
    assert.deepEqual(await (await fetch(s.url + "contracts.json")).json(), { TestCredit: built.TestCredit, PocagiTabs: built.PocagiTabs });
    assert.equal((await fetch(s.url + "page.js")).status, 200);
    for (const p of ["package.json", "../build.mjs", "constructor", "?x"]) assert.equal((await fetch(s.url + p)).status, 404, p);
    assert.equal((await fetch(s.url, { method: "POST" })).status, 404);
  } finally { s.stop(); }
});
