// Regenerates vectors.json: what the JS reference produces, replayed by the Rust seeder (agent/src/seed) to prove
// the same canonical bytes, hashes, signatures and channel-2 frames. TEST ONLY keys (keys.json). Deterministic.
// Run: node test/fixtures/release/gen_vectors.mjs
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { signRecord, signedBytes, manifestHash, sha256Hex, parseManifest } from "../../../src/release/manifest.js";
import { BundlePeers } from "../../../src/release/peer.js";

const K = JSON.parse(readFileSync(new URL("./keys.json", import.meta.url))).keys;
const seed = K.release_A.seed;
const keyId = K.release_A.keyId;
const NOW = Date.UTC(2026, 11, 23, 12, 0, 0);
const hex = (b) => Buffer.from(b).toString("hex");
const bytes = (n, k) => Uint8Array.from({ length: n }, (_, i) => (i * k + 7) & 255);

const record = async (kind, text) => {
  const body = JSON.parse(text);
  const signed = await signRecord(kind, body, seed);
  // keep the hand-written spelling (1.0, -0, escapes) in the file text
  return { text: `${text.slice(0, -1)},"sig":"${signed.sig}"}`, signedBytesHex: hex(signedBytes(kind, body)), sig: signed.sig, hash: createHash("sha256").update(signedBytes(kind, body)).digest("hex") };
};

// A small real release: two files, three chunks.
const big = bytes(262144 + 40000, 31);
const page = new TextEncoder().encode("<!doctype html>v=20261223120000");
const parts = [big.subarray(0, 262144), big.subarray(262144), page];
const hashes = await Promise.all(parts.map(sha256Hex));
const release = await record("release", JSON.stringify({
  schema: "pocagi.release/v1", build: "20261223120000", prev: null, createdAt: "2026-12-23T12:00:00Z", chunkSize: 262144, keyId,
  files: [
    { path: "app.wasm", size: big.length, type: "application/wasm", sha256: await sha256Hex(big), chunks: [hashes[0], hashes[1]] },
    { path: "index.html", size: page.length, type: "text/html; charset=utf-8", sha256: await sha256Hex(page), chunks: [hashes[2]] },
  ],
}));

// Unknown fields that stress the canonical form: NFD text, escapes, controls, DEL, U+2028, astral, numbers.
const tricky = await record("release",
  `{"schema":"pocagi.release/v1","build":"20261223120001","prev":"20261223120000","createdAt":"2026-12-23T12:00:01.5Z","chunkSize":262144.0,"keyId":"${keyId}","files":[],` +
  `"x":{"b":[1.0,-0,1.5,0.00001,123456789012345,-7,true,false,null],"A":"e\\u0301 \\u00e9 \\ud83d\\ude00","a b":"q\\"\\\\\\/\\b\\f\\n\\r\\t\\u0001\\u001f\\u007f\\u2028","Z":{},"_":[],"__proto__":1,"dup":1,"dup":2}}`);

const latest = await record("latest", JSON.stringify({
  schema: "pocagi.latest/v1", build: "20261223120000", manifestHash: release.hash, keyId, ts: NOW / 1000,
}));

// A scripted session against the JS channel-2 server.
let now = NOW;
const out = [];
let onMessage;
const transport = {
  send: (d) => out.push(typeof d === "string" ? { text: d } : { head: hex(d.subarray(0, 8)), len: d.length - 8, sha256: createHash("sha256").update(d.subarray(8)).digest("hex") }),
  close: () => out.push({ closed: true }),
  isOpen: () => true,
  drain: async () => {},
  onMessage: (fn) => (onMessage = fn),
  onOpen: () => {},
  onClose: () => {},
};
const store = new Map(hashes.map((h, i) => [h, parts[i]]));
const committed = [{ build: "20261223120000", manifestHash: release.hash, chunks: hashes, manifest: release.text }];
const hub = new BundlePeers({ store: { get: async (h) => store.get(h) ?? null }, committed: () => committed, caps: { enabled: true }, env: { now: () => now } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// The server answers asynchronously: wait for the frame that ends an answer, or for silence when there is none.
const settle = async () => {
  for (let i = 0; i < 1000; i++) {
    await sleep(10);
    const last = out.at(-1)?.text;
    if (last ? /"t":"(end|none|busy|have)"/.test(last) : out.length === 0 && i >= 30) return;
  }
  throw new Error("the JS server did not finish answering");
};
const steps = [];
const step = async (send) => {
  if (send !== null) onMessage(send);
  await settle();
  steps.push({ send, got: out.splice(0) });
  now += 1000;
};
hub.addPeer("p", transport);
await step(null);
const want = (id, k, h) => JSON.stringify({ t: "want", id, k, h });
await step(want(1, "c", hashes[0]));
await step(want(2, "c", hashes[1]));
await step(want(3, "m", release.hash));
await step(want(4, "c", "0".repeat(64)));
await step(want(5, "c", release.hash));
await step(want(6, "m", hashes[0]));
await step(want(7, "x", hashes[0]));
await step(want(8, "c", "../etc/passwd"));
await step(JSON.stringify({ t: "want", id: -1, k: "c", h: hashes[0] }));
await step(JSON.stringify({ t: "sync" }));
await step("not json");
await step(want(4294967295, "c", hashes[2]));

if (!parseManifest(release.text).ok || !parseManifest(tricky.text).ok || (await manifestHash(JSON.parse(tricky.text))) !== tricky.hash) throw new Error("bad vectors");
const vectors = { now: NOW, release, tricky, latest, chunks: hashes, pageHex: hex(page), bigLen: big.length, steps };
writeFileSync(new URL("./vectors.json", import.meta.url), JSON.stringify(vectors, null, 1) + "\n");
