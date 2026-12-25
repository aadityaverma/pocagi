// Every transaction of the on-chain rail (specs/P1-chain-rail.md), each started by one click on pay.html and approved
// in the user's own wallet (EIP-1193). This file never sees the wallet's private key.
import { callData, fromHex, isAddress, readWords, wordToAddress } from "./chain_abi.js";
import { CLAIM_WINDOW_S } from "./chain_rail.js";

const KEY_LIFE_S = 30 * 86400;
const ZERO = "0x" + "0".repeat(40);
const MAX_AMOUNT = 1_000_000_000;

export function createPay({ rail, wallet, nowMs = Date.now, waitMs = 1000 }) {
  const { chainId, contract, token } = rail.config;
  const ask = (method, params = []) => wallet.request({ method, params });
  const amount = (n) => { if (!Number.isSafeInteger(n) || n <= 0 || n > MAX_AMOUNT) throw new Error("bad amount"); return n; };

  async function connect() {
    const [a] = await ask("eth_requestAccounts");
    if (!isAddress(a)) throw new Error("the wallet gave no address");
    rail.setAccount(a);
    await rail.refresh();
    return a;
  }

  /** The wallet must be on the test network and on the same account, and the contract must hold the expected token. */
  async function ready() {
    const id = Number(BigInt(await ask("eth_chainId")));
    if (id !== chainId) {
      await ask("wallet_switchEthereumChain", [{ chainId: "0x" + chainId.toString(16) }]);
      if (Number(BigInt(await ask("eth_chainId"))) !== chainId) throw new Error("switch the wallet to the test network first");
    }
    const [a] = await ask("eth_accounts");
    if (!a || a.toLowerCase() !== rail.account()) throw new Error("the wallet is on another account; connect it again");
    const [t] = readWords(await ask("eth_call", [{ to: contract, data: callData("token()") }, "latest"]));
    if (t === undefined || wordToAddress(t) !== token) throw new Error("that contract does not use that token");
    return a;
  }

  async function send(to, data) {
    const from = await ready();
    const hash = await ask("eth_sendTransaction", [{ from, to, data }]);
    for (let i = 0; i < 180; i++) {
      const r = await ask("eth_getTransactionReceipt", [hash]);
      if (r) {
        if (BigInt(r.status) !== 1n) throw new Error("the transaction failed; nothing moved");
        await rail.refresh();
        return hash;
      }
      await new Promise((ok) => setTimeout(ok, waitMs));
    }
    throw new Error("not confirmed yet; look for it in your wallet before trying again");
  }

  const tab = (side, id) => {
    const t = rail.state()[side][id];
    if (!t) throw new Error("no such tab");
    return t;
  };

  return {
    connect,
    mint: (n) => send(token, callData("mint(uint256)", amount(n))),
    /** Deposit exactly `n` and let this browser's key spend from it for 30 days. */
    async deposit(n) {
      amount(n);
      const key = rail.state().keyAddress;
      if (!key) throw new Error("connect a wallet first");
      await send(token, callData("approve(address,uint256)", contract, n));
      return send(contract, callData("deposit(uint256,address,uint64)", n, key, Math.floor(nowMs() / 1000) + KEY_LIFE_S));
    },
    revoke: () => send(contract, callData("setSession(address,uint64)", ZERO, 0)),
    withdraw: (n) => send(contract, callData("withdraw(uint256)", amount(n))),
    /** Provider: lock the buyer's deposit for this tab. */
    secure(id) {
      const t = tab("sell", id);
      return send(contract, callData("openTab(address,address,uint256,uint256,uint64,bytes)", t.buyer, t.provider, BigInt(t.tabId), t.max, t.expiry, fromHex(t.vsig)));
    },
    /** Provider: collect everything signed so far. An expired tab is closed at the same time. */
    claim(id) {
      const t = tab("sell", id);
      if (!t.tsig || t.total <= t.paid) throw new Error("nothing to claim");
      return send(contract, callData("claim(address,uint256,uint256,bytes,bool)", t.buyer, BigInt(t.tabId), t.total, fromHex(t.tsig), t.expiry <= nowMs() / 1000));
    },
    /** Buyer: take back what a provider never claimed. */
    reclaim(id) {
      const t = tab("buy", id);
      if (nowMs() / 1000 <= t.expiry + CLAIM_WINDOW_S) throw new Error("the provider can still claim");
      return send(contract, callData("reclaim(address,uint256)", t.provider, BigInt(t.tabId)));
    },
  };
}
