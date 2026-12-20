// In-browser Helia (IPFS) node: serves WebLLM shards by CID between browsers and
// carries the fifth signalling backup (gossipsub topic `pocagi/signal/<room>`).
//
// Bundled on its own (web_demo/helia_node.js, `build:helia`) and only loaded on
// demand: `share_model=1` or a `signal=` list containing `helia`. One node per page.
//
// Config: Helia's browser defaults (circuit-relay v2 client, WebRTC, WebRTC-direct,
// secure WebSockets, Noise, yamux/mplex, kad-DHT client, delegated HTTP routing,
// public libp2p bootstrap list) + WebTransport + gossipsub. `?helia_boot=<multiaddr>[,...]`
// adds peers to dial (e.g. a relay/forwarder we run); `?helia_only=1` replaces the
// defaults with a minimal set that never touches the public network (e2e).
import { createHelia } from "helia";
import { unixfs } from "@helia/unixfs";
import { gossipsub } from "@libp2p/gossipsub";
import { webTransport } from "@libp2p/webtransport";
import { webSockets } from "@libp2p/websockets";
import { webRTC } from "@libp2p/webrtc";
import { circuitRelayTransport } from "@libp2p/circuit-relay-v2";
import { identify } from "@libp2p/identify";
import { ping } from "@libp2p/ping";
import { noise } from "@libp2p/noise";
import { yamux } from "@libp2p/yamux";
import { multiaddr } from "@multiformats/multiaddr";
import { peerIdFromString } from "@libp2p/peer-id";
import { CID } from "multiformats/cid";
import { HeliaShards } from "./helia_shards.js";
import { params } from "./helia_params.js";

const enc = new TextEncoder();
const dec = new TextDecoder();


async function build({ boot, only }) {
  const pubsub = gossipsub({ allowPublishToZeroTopicPeers: true, emitSelf: false, fallbackToFloodsub: true, floodPublish: true });
  if (only) {
    return createHelia({
      libp2p: {
        config: "replace",
        addresses: { listen: ["/p2p-circuit", "/webrtc"] },
        transports: [circuitRelayTransport(), webRTC(), webSockets()],
        peerDiscovery: [], // no bootstrap list: the public network is not touched
        connectionEncrypters: [noise()],
        streamMuxers: [yamux()],
        connectionGater: { denyDialMultiaddr: () => false },
        // ping: js-libp2p's connection monitor pings every peer and aborts the link when
        // that fails. rust-libp2p's ping stops answering on a connection whose remote
        // refused ping, so without this the relay link dropped ~20 s after joining.
        services: { identify: identify(), ping: ping(), pubsub },
      },
    });
  }
  return createHelia({
    libp2p: {
      config: "merge",
      transports: [webTransport()],
      services: { pubsub },
    },
  });
}

let single = null;

/** The page's one Helia node (started on first call). */
export function getHelia() {
  single ??= start().catch((e) => {
    single = null;
    throw e;
  });
  return single;
}

async function start() {
  const p = params();
  const helia = await build(p);
  await helia.start(); // Helia 7: createHelia() returns a node that is not started yet
  const fs = unixfs(helia);
  const libp2p = helia.libp2p;
  const ps = libp2p.services.pubsub;
  const handlers = new Map(); // topic -> Set(fn)
  ps.addEventListener("message", (ev) => {
    const d = ev.detail;
    const set = handlers.get(d.topic);
    if (!set) return;
    let text;
    try {
      text = dec.decode(d.data);
    } catch {
      return;
    }
    for (const fn of set) {
      try {
        fn(text, d.from?.toString?.());
      } catch {
        /* handler bug must not break the pubsub loop */
      }
    }
  });
  for (const addr of p.boot) libp2p.dial(multiaddr(addr)).catch((e) => console.warn("helia: boot dial failed", addr, String(e?.message ?? e)));

  const node = {
    helia,
    libp2p,
    selfId: () => libp2p.peerId.toString(),
    selfAddrs: () => libp2p.getMultiaddrs().map(String),
    async add(bytes) {
      const cid = await fs.addBytes(bytes);
      return cid.toString();
    },
    cat: (cid, opts) => fs.cat(CID.parse(cid), opts),
    async provide(cid) {
      await helia.routing.provide(CID.parse(cid));
    },
    async publish(topic, text) {
      await ps.publish(topic, enc.encode(text));
    },
    subscribe(topic, fn) {
      let set = handlers.get(topic);
      if (!set) {
        set = new Set();
        handlers.set(topic, set);
        ps.subscribe(topic);
      }
      set.add(fn);
      return () => set.delete(fn);
    },
    async dial(addrs, peer) {
      const signal = AbortSignal.timeout(15_000);
      // A relayed (circuit) connection is "limited" and bitswap will not use it; a /webrtc
      // address upgrades to a direct connection, so try those first.
      const ordered = [...(addrs ?? [])].sort((x, y) => Number(y.includes("/webrtc")) - Number(x.includes("/webrtc")));
      for (const a of ordered) {
        try {
          await libp2p.dial(multiaddr(a), { signal });
          return;
        } catch {
          /* next address */
        }
      }
      if (peer) await libp2p.dial(peerIdFromString(peer), { signal });
    },
    async stop() {
      shards.stop();
      await helia.stop();
    },
  };
  const shards = new HeliaShards({ node, storage: globalThis.localStorage ?? null });
  const api = {
    node,
    shards,
    /** gossipsub carrier for the `helia` signalling backend. */
    signal(room) {
      const topic = `pocagi/signal/${room}`;
      return {
        topic,
        send: (text) => node.publish(topic, text),
        subscribe: (fn) => node.subscribe(topic, (text) => fn(text)),
      };
    },
    // Used by model_source.js
    fetch: (sha256, size) => shards.fetch(sha256, size),
    provide: (sha256, bytes) => shards.provide(sha256, bytes),
    status: () => ({ peerId: node.selfId(), connections: libp2p.getConnections().length, shards: shards.own.size, stats: shards.stats }),
  };
  globalThis.addEventListener?.("pagehide", () => {
    api.node.stop().catch(() => {});
    single = null;
  });
  return api;
}
