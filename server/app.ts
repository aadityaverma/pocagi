import { serve } from "bun";
import { stat as fileStat } from "node:fs/promises";
import { marketServer } from "./market.js";
import { join, normalize } from "path";
import { handleShare } from "./share_api.ts";
import { proxyDecision } from "../src/proxy_policy.js";

const POCAGI_ROOT = process.env.POCAGI_ROOT ?? "/home/ubuntu/egui_demo/web_demo";

// Large immutable-ish runtime blobs. Filenames are not content-hashed, so we
// cannot cache them blindly -- instead we revalidate cheaply and answer 304,
// which turns a 21 MB refetch into an empty response.
// sw.js is left out: it gets no-store like index.html, so Cloudflare cannot stretch it to a 4 h browser TTL.
const REVALIDATE = /(?<!(^|\/)sw)\.(wasm|mjs|js|ico)$/;

// Hosts that serve the pocagi app. The tailnet name is listed so the chat can
// be demoed over Tailscale without going through Cloudflare -- note that
// SharedArrayBuffer needs a secure context, so the tailnet demo must be
// https:// via `tailscale serve`, not plain http://100.x.
// "pocagi.com" also covers pocagi.com.localhost, used for local testing.
// "adityav.dev" (and www.) serves the same egui app; the CV widget is meant to be
// its landing view. Cloudflare terminates TLS (.dev is HSTS-preloaded), the
// origin stays plain HTTP on :80 like pocagi.com.
const POCAGI_HOSTS = [
  "pocagi.com",
  "adityav.dev",
  "<vps>.<tailnet>.ts.net",
];

// Local smoke tests run the hub on 127.0.0.1 with an ordinary page origin; the
// allowlist would otherwise reject the socket. Opt-in, never on by default.
const ALLOW_LOCAL = process.env.POCAGI_ALLOW_LOCALHOST === "1";

function isPocagiHost(host: string): boolean {
  if (ALLOW_LOCAL && /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) {
    return true;
  }
  return POCAGI_HOSTS.some((candidate) => host.includes(candidate));
}

function contentType(path: string): string | null {
  if (path.endsWith(".wasm")) return "application/wasm";
  if (path.endsWith(".mjs") || path.endsWith(".js")) return "application/javascript";
  if (path.endsWith(".html")) return "text/html;charset=utf-8";
  if (path.endsWith(".ico")) return "image/x-icon";
  if (path.endsWith(".json")) return "application/json";
  return null;
}

function securityHeaders(h: Headers) {
  // Required for SharedArrayBuffer, which the threaded ONNX runtime needs.
  h.set("Cross-Origin-Opener-Policy", "same-origin");
  h.set("Cross-Origin-Embedder-Policy", "require-corp");
  h.set("X-Content-Type-Options", "nosniff");
}

async function serveFile(req: Request, root: string, path: string): Promise<Response | null> {
  // Keep traversal inside the web root.
  const safe = normalize(path).replace(/^(\.\.[/\\])+/, "");
  const full = join(root, safe);
  if (!full.startsWith(root)) return new Response("Forbidden", { status: 403 });

  const file = Bun.file(full);
  if (!(await file.exists())) return null;

  const stat = await fileStat(full);
  const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  const lastModified = new Date(stat.mtimeMs).toUTCString();

  const revalidate = REVALIDATE.test(safe);

  // Conditional request: nothing changed, so skip the body.
  const inm = req.headers.get("if-none-match");
  if (revalidate && inm && inm.split(",").some((t) => t.trim() === etag)) {
    const h = new Headers();
    securityHeaders(h);
    h.set("ETag", etag);
    h.set("Cache-Control", "no-cache, no-transform");
    return new Response(null, { status: 304, headers: h });
  }

  // no-transform: these files are signed (release manifest); an edge proxy that rewrites them
  // (e.g. Cloudflare beacon injection) makes the service worker refuse them.
  const res = new Response(file);
  securityHeaders(res.headers);
  const ct = contentType(safe);
  if (ct) res.headers.set("Content-Type", ct);

  if (revalidate) {
    // Must revalidate, but a 304 costs nothing -- big win over no-store.
    res.headers.set("Cache-Control", "no-cache, no-transform");
    res.headers.set("ETag", etag);
    res.headers.set("Last-Modified", lastModified);
  } else {
    // index.html and anything else: always fresh, so deploys land immediately.
    res.headers.set("Cache-Control", "no-store, must-revalidate, no-transform");
  }
  return res;
}

// Swarm gossip hub. The server is a dumb rebroadcaster: it never parses or
// interprets an envelope, it only fans it out to the other members. That keeps
// the protocol entirely client-side, so swapping this transport for libp2p or
// WebRTC later changes no protocol code.
const SWARM_TOPIC = "swarm";

/// Relay limits. A flow node should not be able to hold a connection open or
/// pull an unbounded body through this server.
const RELAY_TIMEOUT_MS = 10_000;
const RELAY_MAX_BYTES = 256 * 1024;

// One envelope carries at most a context chunk; anything larger is a bug or an
// abuse, and an unbounded relay is a trivial memory amplifier.
const MAX_ENVELOPE_BYTES = 256 * 1024;

let swarmMembers = 0;

if (process.env.POCAGI_MARKET === "live") throw new Error("Use the isolated marketplace service");
const market = process.env.POCAGI_MARKET ? marketServer() : null;
const server = serve({
  ...(market ? { hostname: "127.0.0.1", maxRequestBodySize: 65536 } : {}),
  port: Number(process.env.PORT ?? 80),
  async fetch(req, server) {
    const url = new URL(req.url);
    const host = req.headers.get("host") || "";
    if (market) {
      if (!["127.0.0.1:" + server.port, "localhost:" + server.port].includes(host)) return new Response(null, { status: 403 });
      const response = await market(req, url);
      if (response) return response;
    }

    if (isPocagiHost(host) && url.pathname === "/swarm") {
      // Must be same-origin as the page: the page is HTTPS, so this rides the
      // same TLS and a plain ws:// endpoint would be blocked as mixed content.
      if (server.upgrade(req)) {
        return undefined;
      }
      return new Response("expected a websocket upgrade", { status: 400 });
    }

    console.log(`[${new Date().toISOString()}] ${host} ${url.pathname}`);

    // Action-node relay. A browser page cannot issue cross-origin HTTP, so a
    // flow's action nodes come through here. Deny by default via an allowlist:
    // an open relay would reach the private network and launder traffic.
    if (isPocagiHost(host) && url.pathname === "/relay") {
      if (req.method !== "POST") {
        return new Response("POST only", { status: 405 });
      }
      let target: string;
      try {
        target = ((await req.json()) as { url?: string }).url ?? "";
      } catch {
        return new Response("bad json", { status: 400 });
      }

      const decision = proxyDecision(target);
      if (!decision.allow) {
        console.log(`[relay] refused ${target}: ${decision.reason}`);
        return Response.json({ error: decision.reason }, { status: 403 });
      }

      try {
        const upstream = await fetch(decision.url, {
          redirect: "manual", // a redirect could hop off the allowlist
          signal: AbortSignal.timeout(RELAY_TIMEOUT_MS),
        });
        const body = await upstream.text();
        if (body.length > RELAY_MAX_BYTES) {
          return Response.json({ error: "response too large" }, { status: 502 });
        }
        return Response.json({ status: upstream.status, body });
      } catch (err) {
        return Response.json({ error: String(err) }, { status: 502 });
      }
    }

    if (isPocagiHost(host)) {
      // Encrypted share blobs (share_api.ts); before static files so /api/share never falls back to index.html.
      const ip = req.headers.get("cf-connecting-ip") ?? server.requestIP(req)?.address ?? "unknown";
      const shared = await handleShare(req, url, ip);
      if (shared) return shared;
      const path = url.pathname === "/" ? "/index.html" : url.pathname;
      const hit = await serveFile(req, POCAGI_ROOT, path);
      if (hit) return hit;

      // SPA-ish fallback to the app shell.
      const fallback = await serveFile(req, POCAGI_ROOT, "/index.html");
      if (fallback) return fallback;

      return new Response("POCAGI App Not Found", { status: 404 });
    }

    if (host.includes("bhole.dev")) {
      return new Response("bhole.dev", { headers: { "Content-Type": "text/html" } });
    } else if (host.includes("madedesi")) {
      return new Response("madedesi.com", { headers: { "Content-Type": "text/html" } });
    } else if (host.includes("vipashaverma.com")) {
      return new Response("vipashaverma.com", { headers: { "Content-Type": "text/html" } });
    } else if (host.includes("nyaypalika.com")) {
      return new Response("nyaypalika.com", { headers: { "Content-Type": "text/html" } });
    } else if (host.includes("mynyay.com")) {
      return new Response("mynyay.com", { headers: { "Content-Type": "text/html" } });
    }

    return new Response("Oracle Mumbai Server Active", { headers: { "Content-Type": "text/html" } });
  },

  websocket: {
    open(ws) {
      ws.subscribe(SWARM_TOPIC);
      swarmMembers += 1;
      // Peers need to know whether anyone is out there before their first
      // Hello round-trips, otherwise a lone browser looks identical to a
      // broken transport.
      ws.send(JSON.stringify({ hub: "welcome", members: swarmMembers }));
      console.log(`[swarm] join -> ${swarmMembers} member(s)`);
    },

    message(ws, message) {
      const size = typeof message === "string" ? message.length : message.byteLength;
      if (size > MAX_ENVELOPE_BYTES) {
        ws.send(JSON.stringify({ hub: "error", reason: "envelope too large", size }));
        return;
      }
      // publish() on the socket excludes the sender, which is what gossip
      // wants: a peer must not receive an echo of its own envelope.
      ws.publish(SWARM_TOPIC, message);
    },

    close(ws) {
      ws.unsubscribe(SWARM_TOPIC);
      swarmMembers = Math.max(0, swarmMembers - 1);
      console.log(`[swarm] leave -> ${swarmMembers} member(s)`);
    },
  },
});

console.log(`Bun server running at http://localhost:${server.port}`);
