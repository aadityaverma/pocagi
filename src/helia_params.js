// Helia's URL parameters, kept free of browser-only imports so Node tests can load it.

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\]|.+\.localhost|.+\.test)$/;

// The pocagi relay that also carries Helia's gossipsub topics, at the address
// the libp2p transport dials (fallback.rs `public_relay_addr`). Local hosts get
// none (tests pass `helia_boot`).
export function defaultBoot(hostname) {
  if (!hostname || LOCAL_HOST.test(hostname) || /^[\d.]+$/.test(hostname)) return [];
  // Same rule as fallback.rs `public_relay_addr`: the tailnet serves the relay on
  // :8443; public hosts reach it as relay.<host> on 443 (Cloudflare Tunnel).
  if (hostname.endsWith(".ts.net")) return [`/dns4/${hostname}/tcp/8443/wss`];
  return [`/dns4/relay.${hostname.replace(/^www\./, "")}/tcp/443/wss`];
}

export function params(g = globalThis) {
  const q = new URLSearchParams(g.location?.search ?? "");
  const given = q.get("helia_boot");
  return {
    // `helia_boot=` (empty) turns the default off; a value replaces it.
    boot: given != null
      ? given.split(",").map((s) => s.trim()).filter(Boolean)
      : defaultBoot(g.location?.hostname),
    // Model sharing alone (share_model=1, no `signal=helia`) uses the room-only config too:
    // the full browser defaults dial the public IPFS network (slow, and beyond the room).
    only: q.get("helia_only") === "1" || (q.get("share_model") === "1" && !/(^|[\s,+])helia($|[\s,+])/i.test(q.get("signal") ?? "")),
  };
}
