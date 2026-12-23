// Encryption, packing, links and the blob client (against a fake fetch that implements the spec 3.1 contract).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sealShare, openBlob, buildLink, parseLink, uploadBlob, fetchBlob, deleteBlob, publishToServer, openLink, deflateRaw, inflateRaw } from "../src/share/seal.js";
import { signShare, verifyShare, newSeedHex, b64u, unb64u } from "../src/share/sign.js";
import { canon } from "../src/share/canon.js";
import { LIMITS } from "../src/share/schema.js";

const golden = JSON.parse(readFileSync(new URL("./fixtures/share_golden_v1.json", import.meta.url), "utf8"));
const signed = () => signShare(structuredClone(golden.envelope), golden.seed_hex);

function fakeServer() {
  const store = new Map(), calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url, ...init });
    const m = /\/api\/share(?:\/([A-Za-z0-9_-]+))?(\?.*)?$/.exec(url);
    const reply = (status, body, json) => ({ status, json: async () => json, arrayBuffer: async () => body });
    if (init.method === "POST") {
      if (init.body.length > LIMITS.serverBlob) return reply(413);
      if (init.body.length < 29) return reply(400);
      const id = b64u(globalThis.crypto.getRandomValues(new Uint8Array(16)));
      store.set(id, { body: init.body, token: "tok" + id });
      return reply(201, null, { id, expiresAt: "2027-01-21T10:00:00Z", deleteToken: "tok" + id });
    }
    if (init.method === "DELETE") {
      const e = store.get(m[1]);
      if (!e || init.headers["X-Delete-Token"] !== e.token) return reply(404);
      store.delete(m[1]);
      return reply(204);
    }
    const e = store.get(m[1]);
    return e ? reply(200, e.body.buffer.slice(e.body.byteOffset, e.body.byteOffset + e.body.length)) : reply(404);
  };
  return { fetch, store, calls };
}

test("seal and open: round trip, fresh key and iv every time, tamper and wrong key fail as 'incomplete'", async () => {
  const s = await signed();
  const a = await sealShare(s), b = await sealShare(s);
  assert.equal(a.blob[0], 1);
  assert.equal(a.key.length, 32);
  assert.notDeepEqual(a.key, b.key);
  assert.notDeepEqual(a.blob.slice(1, 13), b.blob.slice(1, 13));
  assert.deepEqual(await openBlob(a.blob, a.key), s);
  assert.equal(canon(await openBlob(a.blob, a.key)), canon(s));
  assert.equal((await verifyShare(await openBlob(a.blob, a.key))).ok, true);
  await assert.rejects(openBlob(a.blob, b.key), /incomplete/);
  for (const i of [0, 5, 20, a.blob.length - 1]) {
    const t = a.blob.slice();
    t[i] ^= 1;
    await assert.rejects(openBlob(t, a.key), /incomplete/, `byte ${i}`);
  }
  await assert.rejects(openBlob(a.blob.slice(0, 20), a.key), /incomplete/);
  await assert.rejects(openBlob(a.blob, a.key.slice(0, 16)), /incomplete/);
});

test("the plaintext is not visible in the blob, and the AAD is bound", async () => {
  const s = await signed();
  const { blob, key } = await sealShare(s);
  assert.ok(!Buffer.from(blob).includes("revenue"));
  // a blob made with another AAD would not open: emulate by flipping the version byte back is not enough, so
  // check decrypt directly with no AAD.
  const ck = await globalThis.crypto.subtle.importKey("raw", key, "AES-GCM", false, ["decrypt"]);
  await assert.rejects(globalThis.crypto.subtle.decrypt({ name: "AES-GCM", iv: blob.slice(1, 13), tagLength: 128 }, ck, blob.slice(13)));
});

test("size caps: plain 256 KiB, server blob 192 KiB, helia 1 MiB; decompress bomb is stopped", async () => {
  const noise = (n) => { const o = []; let x = 1; while (o.length < n) { x = (x * 1103515245 + 12345) % 2147483648; o.push(x.toString(36)); } return o.join(""); };
  const big = { ...(await signed()), summary: "" };
  big.nodes = [{ type: "text", md: noise(60000).slice(0, 3900) }];
  assert.ok((await sealShare(big)).blob.length < LIMITS.serverBlob);
  const huge = { ...big, junk: "x".repeat(LIMITS.jsonBytes + 1) };
  await assert.rejects(sealShare(huge), /cap is 262144/);
  const alpha = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)).filter((c) => c !== '"' && c !== "\\").join("");
  const rnd = new Uint8Array(250000);
  for (let i = 0; i < rnd.length; i += 65536) globalThis.crypto.getRandomValues(rnd.subarray(i, i + 65536));
  const incompressible = { ...big, junk: Array.from(rnd, (b) => alpha[b % alpha.length]).join("") };
  await assert.rejects(sealShare(incompressible, { target: "server" }), /cap for server/);
  assert.ok((await sealShare(incompressible, { target: "helia" })).blob.length > LIMITS.serverBlob);
  const bomb = await deflateRaw(new Uint8Array(5_000_000));
  assert.ok(bomb.length < 10_000);
  await assert.rejects(inflateRaw(bomb), /over the limit/);
});

test("links: build and parse s1 / p1, and reject malformed ones", () => {
  const key = Uint8Array.from({ length: 32 }, (_, i) => i * 7);
  const id = b64u(Uint8Array.from({ length: 16 }, (_, i) => 200 - i));
  const s = buildLink({ kind: "s1", ref: id, key });
  assert.match(s, /^https:\/\/pocagi\.com\/#share=s1\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(parseLink(s), { kind: "s1", id, key });
  assert.deepEqual(parseLink("#share=" + s.split("#share=")[1]), { kind: "s1", id, key });
  const cid = "bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy";
  const p = buildLink({ kind: "p1", ref: cid, key, base: "https://example.test/" });
  assert.equal(p, `https://example.test/#share=p1.${cid}.${b64u(key)}`);
  assert.deepEqual(parseLink(p), { kind: "p1", cid, key });
  for (const bad of ["", null, "https://pocagi.com/", "#share=s1.x.y", `#share=s2.${id}.${b64u(key)}`, `#share=s1.${id}.${b64u(key).slice(1)}`, `#share=s1.${id}.${b64u(key)}.x`, `#share=s1.${id.slice(1)}.${b64u(key)}`, `#share=p1.bad/cid.${b64u(key)}`, `#share=s1.${id}.${b64u(key)}=`]) {
    assert.equal(parseLink(bad), null, String(bad));
  }
  assert.throws(() => buildLink({ kind: "s1", ref: "short", key }));
  assert.throws(() => buildLink({ kind: "s1", ref: id, key: key.slice(1) }));
});

test("client: publish, open, delete against the fake blob server; the key never leaves", async () => {
  const srv = fakeServer();
  const s = await signed();
  const pub = await publishToServer(s, { fetch: srv.fetch });
  assert.match(pub.link, /#share=s1\./);
  const key = pub.link.split(".").pop();
  for (const c of srv.calls) assert.ok(!JSON.stringify([c.url, c.headers]).includes(key), "key is not sent");
  assert.equal(srv.calls[0].method, "POST");
  assert.equal(srv.calls[0].headers["Content-Type"], "application/octet-stream");
  const env = await openLink(pub.link, { fetch: srv.fetch });
  assert.equal((await verifyShare(env)).ok, true);
  // truncated key: the link is incomplete
  const cut = pub.link.slice(0, -4);
  assert.equal(parseLink(cut), null);
  await assert.rejects(openLink(cut, { fetch: srv.fetch }), /Not a share link/);
  // a different (valid) key fails to decrypt
  const other = buildLink({ kind: "s1", ref: pub.id, key: globalThis.crypto.getRandomValues(new Uint8Array(32)) });
  await assert.rejects(openLink(other, { fetch: srv.fetch }), /incomplete/);
  await assert.rejects(deleteBlob(pub.id, "wrong", { fetch: srv.fetch }), /404/);
  await deleteBlob(pub.id, pub.deleteToken, { fetch: srv.fetch });
  await assert.rejects(openLink(pub.link, { fetch: srv.fetch }), /not found or expired/);
});

test("client: server errors and bad replies are handled", async () => {
  const mk = (status, json) => ({ fetch: async () => ({ status, json: async () => json, arrayBuffer: async () => new ArrayBuffer(0) }) });
  await assert.rejects(uploadBlob(new Uint8Array(40), mk(413)), /too large/);
  await assert.rejects(uploadBlob(new Uint8Array(40), mk(429)), /limit/);
  await assert.rejects(uploadBlob(new Uint8Array(40), mk(500)), /500/);
  await assert.rejects(uploadBlob(new Uint8Array(40), mk(201, { id: "x" })), /unexpected|bad/);
  await assert.rejects(uploadBlob(new Uint8Array(40), {}), /fetch function/);
  await assert.rejects(fetchBlob("not*valid", mk(200)), /base64/);
  const id = b64u(new Uint8Array(16));
  await assert.rejects(fetchBlob(id, { fetch: async () => ({ status: 200, arrayBuffer: async () => new ArrayBuffer(LIMITS.serverBlob + 1) }) }), /size cap/);
  const calls = [];
  await uploadBlob(new Uint8Array(40), { fetch: async (u) => { calls.push(u); return { status: 201, json: async () => ({ id, expiresAt: "x", deleteToken: "t" }) }; }, ttl: "7d" });
  assert.match(calls[0], /\/api\/share\?ttl=7d$/);
});

test("helia link: cat() with a timeout, then decrypt", async () => {
  const s = await signed();
  const { blob, key } = await sealShare(s, { target: "helia" });
  const cid = "bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy";
  const link = buildLink({ kind: "p1", ref: cid, key });
  assert.deepEqual(await openLink(link, { cat: async (c) => { assert.equal(c, cid); return blob; } }), s);
  await assert.rejects(openLink(link, { cat: () => new Promise(() => {}), timeoutMs: 20 }), /timed out/);
  await assert.rejects(openLink(link, {}), /Helia/);
});

test("fetchBlob always asks the network (a deleted copy never opens from the HTTP cache)", async () => {
  const seen = [];
  const id = b64u(new Uint8Array(16));
  await assert.rejects(fetchBlob(id, { fetch: async (u, init) => { seen.push(init); return { status: 404 }; } }), /not found/);
  assert.equal(seen[0]?.cache, "no-store");
});
