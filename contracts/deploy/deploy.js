// Deploy TestCredit, then PocagiTabs with its address, signed only by the user's own wallet (EIP-1193).
// No private key is read, asked for or stored: this file can only ask the wallet, and only on a test network.
import { TEST_CHAINS } from "../../src/chain_rail.js";
import { callData, isAddress, keccak, readWords, word, wordToAddress } from "../../src/chain_abi.js";

const hex = (n) => "0x" + n.toString(16);
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));

/** The code a contract must have on the chain: the compiled runtime with its immutable slots filled in. */
export function expectedCode({ runtime, immutables }, value) {
  let code = runtime.slice(2);
  for (const at of immutables) code = code.slice(0, at * 2) + word(value) + code.slice(at * 2 + 64);
  return "0x" + code;
}

export function createDeploy({ wallet, built, chainId, store, waitMs = 1500, tries = 200 }) {
  if (!Object.hasOwn(TEST_CHAINS, String(chainId))) throw new Error("only test networks are allowed");
  const ask = (method, params = []) => wallet.request({ method, params });
  const build = keccak(built.TestCredit.bytecode + built.PocagiTabs.bytecode.slice(2)).slice(2, 18);
  let from = null;

  // Transactions already sent, so a rejected or interrupted run never deploys the first contract twice.
  const slot = () => `pocagi.deploy.v1.${chainId}.${from}.${build}`;
  const sent = () => { try { return JSON.parse(store.getItem(slot()) || "{}"); } catch (_) { return {}; } };
  const remember = (name, hash) => store.setItem(slot(), JSON.stringify({ ...sent(), [name]: hash }));

  const onChain = async () => Number(BigInt(await ask("eth_chainId"))) === chainId;
  async function sameAccount() {
    const [a] = await ask("eth_accounts");
    if (!a || a.toLowerCase() !== from) throw new Error("the wallet is on another account; connect it again");
  }

  async function connect() {
    const [a] = await ask("eth_requestAccounts");
    if (!isAddress(a)) throw new Error("the wallet gave no address");
    if (!(await onChain())) {
      try { await ask("wallet_switchEthereumChain", [{ chainId: hex(chainId) }]); } catch (e) {
        throw new Error(e?.code === 4902 ? `add ${TEST_CHAINS[chainId]} to your wallet first` : `the wallet did not switch to ${TEST_CHAINS[chainId]}`);
      }
      if (!(await onChain())) throw new Error(`switch the wallet to ${TEST_CHAINS[chainId]} first`);
    }
    from = a.toLowerCase();
    return from;
  }

  async function send(name, data) {
    await sameAccount();
    // Last thing before the signature. `chainId` in the transaction makes the wallet refuse if it changes after this.
    if (!(await onChain())) throw new Error(`the wallet left ${TEST_CHAINS[chainId]}; nothing more was sent`);
    const hash = await ask("eth_sendTransaction", [{ from, data, value: "0x0", chainId: hex(chainId) }]);
    if (!/^0x[0-9a-f]{64}$/i.test(hash)) throw new Error("the wallet gave no transaction id");
    remember(name, hash);
    return hash;
  }

  async function mined(name, hash) {
    for (let i = 0; i < tries; i++) {
      if (!(await onChain())) throw new Error(`switch the wallet back to ${TEST_CHAINS[chainId]}, then press Deploy again`);
      const r = await ask("eth_getTransactionReceipt", [hash]);
      if (r) {
        if (BigInt(r.status) !== 1n) { remember(name, undefined); throw new Error(`deploying ${name} failed on the chain`); }
        if (!isAddress(r.contractAddress)) throw new Error(`the ${name} transaction made no contract`);
        return r.contractAddress.toLowerCase();
      }
      await pause(waitMs);
    }
    throw new Error(`${name} is not confirmed yet (${hash}). Press Deploy again to keep waiting, or Start over if your wallet dropped it`);
  }

  async function checkCode(name, address, value) {
    // A public node can lag behind the receipt it just gave.
    let code = "0x";
    for (let i = 0; i < 20 && code === "0x"; i++) {
      if (i) await pause(waitMs);
      code = await ask("eth_getCode", [address, "latest"]);
    }
    if (code.toLowerCase() !== expectedCode(built[name], value)) throw new Error(`the code at ${address} is not this build of ${name}; do not use it`);
  }

  /** Both contracts, checked against the chain. `onStep(text)` says what is being waited for. */
  async function deploy(onStep = () => {}) {
    if (!from) throw new Error("connect a wallet first");
    const tx = {};
    const one = async (name, data, value) => {
      let hash = sent()[name];
      if (!hash) { onStep(`Approve ${name} in your wallet`); hash = await send(name, data); }
      tx[name] = hash;
      onStep(`Waiting for ${name} to be confirmed`);
      const address = await mined(name, hash);
      await checkCode(name, address, value);
      return address;
    };
    const token = await one("TestCredit", built.TestCredit.bytecode);
    const contract = await one("PocagiTabs", built.PocagiTabs.bytecode + word(token), token);
    const [t] = readWords(await ask("eth_call", [{ to: contract, data: callData("token()") }, "latest"]));
    if (t === undefined || wordToAddress(t) !== token) throw new Error("PocagiTabs does not use the new TestCredit; do not use it");
    return { chainId, contract, token, tx };
  }

  return { connect, deploy, pending: () => !!from && Object.keys(sent()).length > 0, reset: () => store.removeItem(slot()) };
}
