// Optional sidecar. Reverse proxy ONLY /market and /api/market[/...] here.
// The existing public site serves the signed JS/WASM assets unchanged.
import { marketServer } from "./market.js";

if (process.env.POCAGI_PUBLIC_MARKET !== "1" || process.env.POCAGI_MARKET !== "live") {
  throw new Error("Public marketplace disabled");
}
if (!process.env.POCAGI_GOOGLE_CLIENT_ID) throw new Error("Google sign-in is not configured");
const market = marketServer();
Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.POCAGI_MARKET_PORT || 18766),
  maxRequestBodySize: 65536,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/market" || url.pathname === "/market.html" || url.pathname === "/api/market" || url.pathname.startsWith("/api/market/")) {
      const response = await market(req, url);
      if (response) return response;
    }
    return new Response(null, { status: 404 });
  },
});
