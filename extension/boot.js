const api = globalThis.browser ?? globalThis.chrome;
const $ = (id) => document.getElementById(id);
const open = () => location.replace("app/index.html");

async function reachable() {
  try {
    const r = await fetch("https://pocagi.com/release/latest.json", { cache: "no-store", signal: AbortSignal.timeout(5000) });
    return r.status < 500;
  } catch { return false; }
}

(async () => {
  $("iso").textContent = `cross-origin isolated: ${globalThis.crossOriginIsolated === true}`;
  const s = await api.runtime.sendMessage({ t: "status" });
  if (!s?.offline.supported) return void ($("msg").textContent = "This browser cannot run an offline copy from an extension.");
  if (!s.offline.build) return void ($("msg").textContent = "No offline copy is stored. Turn it on in the extension popup while pocagi.com is reachable.");
  if (!(await reachable())) return open();
  $("msg").textContent = `pocagi.com is reachable. The stored copy is build ${s.offline.build}; it does not see your pocagi.com data.`;
  $("site").hidden = $("open").hidden = false;
  $("open").onclick = open;
})();
