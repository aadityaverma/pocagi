// The browser side of `trystero_interop.rs`: the installed Trystero's own topic hashing, SDP encryption, action frames
// and identity handshake, talking JSON lines on stdio. No network and no WebRTC.
import { createInterface } from "node:readline";

const dist = new URL("../../node_modules/@trystero-p2p/core/dist/", import.meta.url);
const { hashTopic, genKey, encrypt, decrypt } = await import(new URL("crypto.mjs", dist));
const { topicPath } = await import(new URL("utils.mjs", dist));
const { createEndpointIdentity, createUserIdentity } = await import(new URL("identity.mjs", dist));
const { createIdentityHandshake } = await import(new URL("handshake.mjs", dist));
const { createActionWireManager } = await import(new URL("action-wire.mjs", dist));

const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const read = async () => JSON.parse((await lines.next()).value);
const write = (o) => process.stdout.write(JSON.stringify(o) + "\n");

const { appId, roomId, agentId, localSdp, remoteSdp } = await read();
let endpoint;
do endpoint = await createEndpointIdentity();
while (endpoint.peerId >= agentId); // the lower id offers
const user = await createUserIdentity();

const plain = topicPath("Trystero", appId, roomId);
const key = genKey("", appId, roomId);
write({
  peerId: endpoint.peerId,
  root: await hashTopic(plain),
  self: await hashTopic(topicPath(plain, endpoint.peerId)),
  agentTopic: await hashTopic(topicPath(plain, agentId)),
  sealedOffer: await encrypt(key, localSdp, `offer|${endpoint.peerId}|oid1`),
});
const { sealedAnswer } = await read();
write({ answer: await decrypt(key, sealedAnswer, `answer|${agentId}|oid1`) });

const transport = {
  isOpen: true,
  bufferedAmount: 0,
  waitForDrain: () => true,
  sendFrame: (bytes) => write({ frame: Buffer.from(bytes).toString("hex") }),
};
const wire = createActionWireManager({
  resolveTransport: () => transport,
  getPeerIds: () => [agentId],
  canReceiveFromPeer: () => true,
  onPeerError: (_, e) => { write({ error: String(e) }); process.exit(1); },
});
const actions = { "@_hsdata": wire.makeWireAction("@_hsdata"), "@_hsready": wire.makeWireAction("@_hsready") };
const inbox = [], waiting = [];
actions["@_hsdata"].onMessage((data) => (waiting.length ? waiting.shift()({ data }) : inbox.push({ data })));
const ready = new Promise((resolve) => actions["@_hsready"].onMessage(resolve));
(async () => {
  for (;;) {
    const { frame } = await read();
    wire.handleData(agentId, new Uint8Array(Buffer.from(frame, "hex")));
  }
})();

const handshake = createIdentityHandshake({
  endpointIdentityP: Promise.resolve(endpoint),
  appId,
  roomId,
  getUserIdentity: () => Promise.resolve(user),
});
const verified = await handshake.run(
  agentId,
  (data) => actions["@_hsdata"].send(data, agentId),
  () => (inbox.length ? Promise.resolve(inbox.shift()) : new Promise((resolve) => waiting.push(resolve))),
  true,
  { connection: { localDescription: { sdp: localSdp }, remoteDescription: { sdp: remoteSdp } } },
);
write({ verified: verified.userId });
write({ ready: await ready });
process.exit(0);
