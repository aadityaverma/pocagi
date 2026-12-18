// Local libp2p node for the Helia e2e: websocket listener + circuit-relay v2 server +
// gossipsub forwarder. Stands in for "a public peer that relays pubsub", which the
// public IPFS bootstrap nodes are not guaranteed to be.
import { createLibp2p } from "libp2p";
import { webSockets } from "@libp2p/websockets";
import { noise } from "@libp2p/noise";
import { yamux } from "@libp2p/yamux";
import { identify } from "@libp2p/identify";
import { circuitRelayServer } from "@libp2p/circuit-relay-v2";
import { gossipsub } from "@libp2p/gossipsub";

// Node < 22 lacks Promise.withResolvers, which libp2p's queues use.
Promise.withResolvers ??= function () {
  let resolve, reject;
  const promise = new Promise((a, b) => ((resolve = a), (reject = b)));
  return { promise, resolve, reject };
};

export async function startRelay(topics = []) {
  const node = await createLibp2p({
    addresses: { listen: ["/ip4/127.0.0.1/tcp/0/ws"] },
    transports: [webSockets()],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    connectionGater: { denyDialMultiaddr: () => false },
    services: {
      identify: identify(),
      relay: circuitRelayServer({ reservations: { maxReservations: 1000, defaultDurationLimit: 3_600_000, defaultDataLimit: 1n << 40n } }),
      pubsub: gossipsub({ allowPublishToZeroTopicPeers: true, emitSelf: false, fallbackToFloodsub: true, floodPublish: true }),
    },
  });
  for (const t of topics) node.services.pubsub.subscribe(t);
  const addr = node.getMultiaddrs().map(String).find((a) => a.includes("/ws")) ?? String(node.getMultiaddrs()[0]);
  return { addr, stop: () => node.stop() };
}
