// DEV FALLBACK ONLY. Transport C now signals over public infrastructure (Trystero on
// Nostr / BitTorrent trackers / MQTT, plus our libp2p relay; see src/signal_trystero.js),
// so nothing needs to run on the Mac. This server is used only when the page is given a
// ws(s):// URL: `?signal=ws://127.0.0.1:8788/signal` (or the signal_url setting).
//
// Independent signalling for transport C.
//
// This deliberately does NOT live on the VPS that serves the page. WebRTC needs
// a signalling channel to negotiate, so if signalling rode the same host as the
// hub, transport C could never rescue you from that host dying -- the exact case
// it exists for. Run this somewhere else (the Mac over the tailnet, or the HP
// laptop) and expose it with `tailscale serve`.
//
// It relays opaque JSON and never inspects an offer, answer or candidate.

const PORT = Number(process.env.SIGNAL_PORT ?? 8788);

// SDP offers are large; candidates are tiny. Nothing legitimate is near this.
const MAX_FRAME_BYTES = 128 * 1024;

type Client = { id: string };

const byId = new Map<string, Bun.ServerWebSocket<Client>>();

function send(ws: Bun.ServerWebSocket<Client>, obj: unknown) {
  ws.send(JSON.stringify(obj));
}

const server = Bun.serve<Client>({
  port: PORT,

  fetch(req, server) {
    const url = new URL(req.url);

    if (url.pathname === "/health") {
      return new Response(
        JSON.stringify({ ok: true, peers: byId.size }),
        { headers: { "Content-Type": "application/json" } },
      );
    }

    if (url.pathname !== "/signal") {
      return new Response("pocagi signalling", { status: 404 });
    }

    // The peer id is the swarm PeerId, so signalling addresses match the
    // addresses the protocol already uses. No id means no way to route.
    const id = url.searchParams.get("peer");
    if (!id) {
      return new Response("missing ?peer=", { status: 400 });
    }
    if (server.upgrade(req, { data: { id } })) {
      return undefined;
    }
    return new Response("expected a websocket upgrade", { status: 400 });
  },

  websocket: {
    open(ws) {
      // A reconnecting peer replaces its old socket rather than duplicating.
      byId.get(ws.data.id)?.close();
      byId.set(ws.data.id, ws);

      // Tell the newcomer who is already here, and tell them a newcomer exists.
      const others = [...byId.keys()].filter((p) => p !== ws.data.id);
      send(ws, { kind: "peers", peers: others });
      for (const other of others) {
        const sock = byId.get(other);
        if (sock) send(sock, { kind: "joined", peer: ws.data.id });
      }
      console.log(`[signal] join ${ws.data.id} (${byId.size} present)`);
    },

    message(ws, raw) {
      const size = typeof raw === "string" ? raw.length : raw.byteLength;
      if (size > MAX_FRAME_BYTES) {
        send(ws, { kind: "error", reason: "frame too large", size });
        return;
      }

      let msg: { to?: string } | null = null;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        send(ws, { kind: "error", reason: "not json" });
        return;
      }
      if (!msg || typeof msg !== "object") return;

      // Stamp the sender server-side: a peer must not be able to forge `from`.
      const payload = JSON.stringify({ ...msg, from: ws.data.id });

      console.log(`[signal] ${(msg as any).kind ?? "?"} ${ws.data.id} -> ${msg.to ?? "*"}`);

      if (msg.to) {
        byId.get(msg.to)?.send(payload);
        return;
      }
      for (const [id, sock] of byId) {
        if (id !== ws.data.id) sock.send(payload);
      }
    },

    close(ws) {
      // Only drop the entry if it is still ours; a reconnect may have taken it.
      if (byId.get(ws.data.id) === ws) byId.delete(ws.data.id);
      for (const sock of byId.values()) {
        send(sock, { kind: "left", peer: ws.data.id });
      }
      console.log(`[signal] leave ${ws.data.id} (${byId.size} present)`);
    },
  },
});

console.log(`pocagi signalling on http://localhost:${server.port}/signal`);
