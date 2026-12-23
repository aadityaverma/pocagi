const api = globalThis.browser ?? globalThis.chrome;
const $ = (id) => document.getElementById(id);
const STATES = {
  ok: "pocagi.com's service worker matches the signed release.",
  mismatch: "The service worker pocagi.com serves does NOT match the signed release.",
  refused: "The release data pocagi.com serves was refused.",
  unverified: "Could not verify the service worker.",
  unreachable: "pocagi.com is unreachable.",
  "no-permission": "The extension has no access to pocagi.com.",
};
const mb = (n) => `${(n / 1048576).toFixed(1)} MiB`;
const when = (t) => (t ? new Date(t).toLocaleString() : "never");

function render(s) {
  if (!s) return;
  const { last, warning, offline } = s;
  $("warning").hidden = !warning;
  if (warning) $("warning").textContent = `Warning (${when(warning.at)}): ${STATES[warning.status]} [${warning.reason}] Do not trust this site with private data until a check passes.`;
  $("state").textContent = last ? `${STATES[last.status]}${last.reason ? ` [${last.reason}]` : ""}` : "not checked yet";
  $("pins").textContent = s.pins.map((p) => `${p.keyId} (${p.role})`).join(", ") || "none (development build)";
  $("build").textContent = s.accepted ? `${s.accepted.build}, signed by ${s.accepted.keyId}` : "none";
  $("checked").textContent = when(last?.at);
  $("optin").hidden = $("boot").hidden = !offline.supported;
  $("keep").checked = offline.enabled;
  $("offline").textContent = !offline.supported ? "not available in this browser"
    : `${offline.build ? `build ${offline.build}, ${mb(offline.bytes)}` : "none"} (cap ${mb(offline.capBytes)})${offline.error ? `, last error: ${offline.error}` : ""}`;
  $("grant").hidden = last?.status !== "no-permission";
}
const send = async (msg) => render(await api.runtime.sendMessage(msg));

$("check").onclick = () => send({ t: "check" });
$("keep").onchange = () => send({ t: "offline", enabled: $("keep").checked });
$("boot").onclick = () => api.tabs.create({ url: api.runtime.getURL("boot.html") });
$("grant").onclick = async () => {
  if (await api.permissions.request({ origins: ["https://pocagi.com/*"] })) send({ t: "check" });
};
send({ t: "status" });
