// A throwaway Anvil chain for tests, on loopback and a random free port.
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { compile } from "../build.mjs";
import { callData, readWords } from "../../src/chain_abi.js";

const freePort = () => new Promise((ok) => { const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => ok(port)); }); });

export async function startChain() {
  const bin = createRequire(import.meta.url).resolve(`@foundry-rs/anvil-${process.platform}-${process.arch === "x64" ? "amd64" : process.arch}/bin/anvil`);
  const port = await freePort();
  const proc = spawn(bin, ["--host", "127.0.0.1", "--port", String(port), "--hardfork", "paris", "--silent"], { stdio: "ignore" });
  const url = `http://127.0.0.1:${port}`;
  let id = 0;
  const rpc = async (method, params = []) => {
    const r = await (await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) })).json();
    if (r.error) throw Object.assign(new Error(r.error.message), { data: r.error.data });
    return r.result;
  };
  for (let i = 0; ; i++) {
    try { await rpc("eth_chainId"); break; } catch (e) { if (i > 100) { proc.kill(); throw e; } await new Promise((r) => setTimeout(r, 50)); }
  }
  const accounts = await rpc("eth_accounts");
  const send = async (from, to, data) => {
    const hash = await rpc("eth_sendTransaction", [{ from, ...(to ? { to } : {}), data, gas: "0x4c4b40" }]);
    let rec = null;
    for (let i = 0; !rec && i < 400; i++) { rec = await rpc("eth_getTransactionReceipt", [hash]); if (!rec) await new Promise((r) => setTimeout(r, 10)); }
    if (!rec) throw new Error("not mined");
    if (rec.status !== "0x1") {
      // Replay as a call to learn why.
      try { await rpc("eth_call", [{ from, to, data }, "latest"]); } catch (e) { throw e; }
      throw new Error("reverted");
    }
    return rec;
  };
  const tx = (from, to, sig, ...args) => send(from, to, callData(sig, ...args));
  const read = async (to, sig, ...args) => readWords(await rpc("eth_call", [{ to, data: callData(sig, ...args) }, "latest"]));
  const built = compile({ tests: true });
  const deploy = async (name, ...ctor) => (await send(accounts[0], null, built[name].bytecode + callData("x()", ...ctor).slice(10))).contractAddress;
  const now = async () => Number((await rpc("eth_getBlockByNumber", ["latest", false])).timestamp);
  const jump = async (s) => { await rpc("evm_increaseTime", [s]); await rpc("evm_mine"); };
  return { url, rpc, accounts, tx, read, deploy, now, jump, stop: () => proc.kill() };
}
