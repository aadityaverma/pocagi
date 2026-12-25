// The deploy page. Everything that signs is in deploy.js; this only shows it.
import { TEST_CHAINS } from "../../src/chain_rail.js";
import { createDeploy } from "./deploy.js";

const $ = (id) => document.getElementById(id);
const say = (text, bad) => { $("msg").textContent = text; $("msg").className = bad ? "bad" : ""; };
let tool = null;

function draw() {
  for (const b of document.querySelectorAll("button")) b.disabled = false;
  $("deploy").disabled = !tool;
  $("reset").hidden = !tool?.pending();
}
async function run(fn) {
  for (const b of document.querySelectorAll("button, select")) b.disabled = true;
  try { await fn(); } catch (e) { say(e?.code === 4001 ? "You declined that one in the wallet, so it was not sent. Press Deploy to continue." : e?.message || String(e), true); }
  $("chain").disabled = false;
  draw();
}
function forget() { tool = null; $("who").textContent = "not connected"; $("done").hidden = true; }

for (const [id, name] of Object.entries(TEST_CHAINS)) $("chain").append(new Option(`${name} (${id})`, id));
$("chain").value = "84532";
$("chain").onchange = () => { forget(); say(""); draw(); };

$("connect").onclick = () => run(async () => {
  forget();
  if (!globalThis.ethereum) throw new Error("No wallet found in this browser. Open this page in the browser that has your wallet.");
  say("Connecting… approve it in your wallet if asked.");
  const built = await (await fetch("./contracts.json")).json();
  const t = createDeploy({ wallet: globalThis.ethereum, built, chainId: Number($("chain").value), store: globalThis.localStorage });
  $("who").textContent = await t.connect();
  tool = t;
  say(t.pending() ? "Connected. An earlier run was not finished; Deploy continues it." : "Connected.");
});
$("deploy").onclick = () => run(async () => {
  $("done").hidden = true;
  const r = await tool.deploy((text) => say(`${text}…`));
  $("net").textContent = TEST_CHAINS[r.chainId];
  for (const k of ["contract", "token"]) $(k).textContent = r[k];
  $("tx1").textContent = r.tx.TestCredit;
  $("tx2").textContent = r.tx.PocagiTabs;
  $("done").hidden = false;
  say("Both contracts are deployed, and their code matches this build.");
});
$("reset").onclick = () => { tool.reset(); $("done").hidden = true; say("Forgotten. Deploy will create two new contracts."); draw(); };
draw();
