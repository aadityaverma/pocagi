// The page-side share bridge (src/share_bridge.js) against the real docs worker core, with fake fetch / Helia / storage.
import "fake-indexeddb/auto";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createDocsWorker } from "../src/docs/worker.js";
import { openStore } from "../src/docs/store/index.js";
import { createShareBridge, SEED_KEY } from "../src/share_bridge.js";
import { parseLink, openBlob, sealShare } from "../src/share/seal.js";
import { b64u } from "../src/share/sign.js";

const XLSX = new URL("./fixtures/docs/pending-excel/sales_ledger.xlsx", import.meta.url).pathname;
let n = 0;

async function setup() {
  const core = createDocsWorker({ openStore: () => openStore({ dbName: `sb${++n}-${Math.random().toString(36).slice(2)}` }) });
  await core.add("sales_ledger.xlsx", new Uint8Array(readFileSync(XLSX)));
  await core.idle();
  const q = (await core.resolve({ q: "revenue by region" })).candidates[0].query;
  const commits = [];
  const docs = { shareBuild: async (j) => JSON.stringify(await core.shareBuild(j)), shareCommit: async (t) => { commits.push(t); return JSON.stringify(await core.shareCommit(t)); } };
  const blobs = new Map();
  const deletes = [];
  let deleteStatus = 0;
  const fetch = async (url, init = {}) => {
    const m = /api\/share(?:\/([^?]+))?/.exec(url);
    if (init.method === "POST") {
      const id = b64u(globalThis.crypto.getRandomValues(new Uint8Array(16)));
      blobs.set(id, new Uint8Array(init.body));
      return { status: 201, json: async () => ({ id, expiresAt: "2027-01-21T00:00:00Z", deleteToken: "tok" }) };
    }
    if (init.method === "DELETE") {
      deletes.push(m[1]);
      if (deleteStatus) return { status: deleteStatus };
      if (!blobs.has(m[1]) || init.headers?.["X-Delete-Token"] !== "tok") return { status: 403 };
      blobs.delete(m[1]);
      return { status: 204 };
    }
    const b = blobs.get(m[1]);
    return b ? { status: 200, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.length) } : { status: 404 };
  };
  const storage = new Map();
  const store = { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) };
  const marks = [];
  const downloads = [];
  const bridge = createShareBridge({ docs, fetch, storage: store, base: "https://t.test/", meter: { mark: (...a) => marks.push(a) }, download: (...a) => downloads.push(a), build: "abc12345" });
  return { core, q, docs, commits, blobs, deletes, fetch, storage, store, marks, downloads, bridge, setDeleteStatus: (n) => { deleteStatus = n; } };
}
const J = async (p) => JSON.parse(await p);

test("preview: a signed, redacted envelope; nothing identifying leaves", async () => {
  const s = await setup();
  const p = await J(s.bridge.preview({ question: "revenue by region", queries: [s.q] }));
  assert.equal(p.ok, true, p.errors?.join());
  assert.equal(p.envelope.schema, "pocagi.share/v1");
  assert.equal(p.envelope.app.build, "abc12345");
  assert.match(p.envelope.pk, /^[0-9a-f]{64}$/);
  assert.match(p.signer.peerId, /^[0-9a-f]{16}$/);
  const raw = JSON.stringify(p.envelope);
  assert.ok(!raw.includes("sales_ledger") && !raw.includes("Sales!"), "no file or sheet name");
  assert.ok(p.preview.sizes.fitsServer && p.preview.raw.length > 0);
  assert.equal(s.commits.length, 0, "preview never writes the overlap history");
});

test("preview refuses: no queries, unknown file", async () => {
  const s = await setup();
  assert.equal((await J(s.bridge.preview({ question: "x", queries: [] }))).ok, false);
  assert.equal((await J(s.bridge.preview({ question: "x", queries: [{ kind: "table", file: "nope" }] }))).ok, false);
  assert.equal((await J(s.bridge.publish({ target: "server" }))).ok, false, "publish needs a preview");
});

test("server publish, then open the link: valid, same content; the history is committed once", async () => {
  const s = await setup();
  await s.bridge.preview({ question: "revenue by region", queries: [s.q] });
  const pub = await J(s.bridge.publish({ target: "server" }));
  assert.equal(pub.ok, true, pub.error);
  assert.match(pub.link, /^https:\/\/t\.test\/#share=s1\./);
  assert.equal(s.commits.length, 1);
  assert.deepEqual(s.marks.at(-1), ["files", pub.bytes]);
  const o = await J(s.bridge.open(pub.link));
  assert.equal(o.state, "valid");
  assert.equal(o.ok, true);
  assert.equal(o.envelope.question, "revenue by region");
  assert.ok(o.envelope.nodes.some((x) => x.type === "table"));
  await s.bridge.exportHtml();
  assert.equal(s.commits.length, 1, "committed once per preview");
});

test("leak scan on the stored blob: no raw cell values, no names", async () => {
  const s = await setup();
  await s.bridge.preview({ question: "revenue by region", queries: [s.q] });
  const pub = await J(s.bridge.publish({ target: "server" }));
  const p = parseLink(pub.link);
  const env = await openBlob(s.blobs.get(p.id), p.key);
  const text = JSON.stringify(env);
  for (const bad of ["sales_ledger", "Sales!", "Widget"]) assert.ok(!text.includes(bad), bad);
  assert.ok(text.includes("West"), "aggregate group labels are shared");
});

test("a changed blob is reported as changed, a wrong key as incomplete, a missing blob as not found", async () => {
  const s = await setup();
  await s.bridge.preview({ question: "revenue by region", queries: [s.q] });
  const pub = await J(s.bridge.publish({ target: "server" }));
  const p = parseLink(pub.link);
  const env = await openBlob(s.blobs.get(p.id), p.key);
  env.summary = env.summary.replace("West", "East");
  const { blob } = await sealShare(env, { key: p.key });
  s.blobs.set(p.id, blob);
  const bad = await J(s.bridge.open(pub.link));
  assert.equal(bad.ok, false);
  assert.equal(bad.state, "bad");
  assert.match(bad.message, /changed or is not signed/);
  assert.equal(bad.nodes, undefined, "nothing is offered to render");

  const wrong = pub.link.replace(/\.[^.]+$/, "." + b64u(new Uint8Array(32).fill(7)));
  assert.equal((await J(s.bridge.open(wrong))).code, "incomplete");
  const gone = pub.link.replace(p.id, b64u(new Uint8Array(16).fill(9)));
  assert.equal((await J(s.bridge.open(gone))).code, "notfound");
  assert.equal((await J(s.bridge.open("https://t.test/#share=s1.nope"))).code, "invalid");
});

test("an unreachable server is reported as unreachable", async () => {
  const s = await setup();
  const b = createShareBridge({ docs: s.docs, storage: s.store, base: "https://t.test/", fetch: async () => { throw new TypeError("Failed to fetch"); } });
  const link = `https://t.test/#share=s1.${b64u(new Uint8Array(16))}.${b64u(new Uint8Array(32))}`;
  assert.equal((await J(b.open(link))).code, "unreachable");
});

test("peer target: Helia add + provide, the link opens through cat", async () => {
  const s = await setup();
  const store = new Map();
  const node = {
    add: async (bytes) => { const cid = "bafy" + b64u(bytes.slice(0, 12)).replace(/[-_]/g, "x").toLowerCase().padEnd(40, "a"); store.set(cid, bytes); return cid; },
    provide: async () => {},
    cat: async function* (cid) { yield store.get(cid).slice(0, 10); yield store.get(cid).slice(10); },
    stop: async () => { node.stopped = true; },
  };
  const b = createShareBridge({ docs: s.docs, storage: s.store, base: "https://t.test/", meter: { mark: (...a) => s.marks.push(a) }, helia: async () => ({ node }) });
  await b.preview({ question: "revenue by region", queries: [s.q] });
  const pub = await J(b.publish({ target: "peer" }));
  assert.equal(pub.ok, true, pub.error);
  assert.match(pub.link, /#share=p1\./);
  assert.deepEqual(s.marks.at(-1), ["files", pub.bytes]);
  // L3: a peer link does not start the Helia node (or fetch anything) until the user asks for it
  let started = 0, fetched = 0;
  const lazy = createShareBridge({ docs: s.docs, storage: s.store, base: "https://t.test/", helia: async () => { started++; return { node: { ...node, cat: async function* (c) { fetched++; yield* node.cat(c); } } }; } });
  const waiting = await J(lazy.open(pub.link));
  assert.equal(waiting.ok, false);
  assert.equal(waiting.state, "needs_peers");
  assert.equal(started + fetched, 0, "no Helia node, no fetch, before the click");
  const clicked = await J(lazy.open(pub.link, { peers: true }));
  assert.equal(clicked.state, "valid");
  assert.equal(started, 1);
  const o = await J(b.open(pub.link, { peers: true }));
  assert.equal(o.state, "valid");
  await b.stopSharing();
  assert.equal(node.stopped, true);
});

test("export HTML hands a file to the download hook; the signer key is stable across bridges", async () => {
  const s = await setup();
  await s.bridge.preview({ question: "revenue by region", queries: [s.q] });
  const r = await J(s.bridge.exportHtml());
  assert.equal(r.ok, true);
  assert.deepEqual(s.marks.at(-1), ["files", r.bytes], "M7: a downloaded HTML file counts on the privacy meter");
  assert.match(r.filename, /^pocagi-share-\d{4}-\d{2}-\d{2}\.html$/);
  const [name, html] = s.downloads[0];
  assert.equal(name, r.filename);
  assert.ok(html.includes("Content-Security-Policy"));
  const k1 = await s.bridge.signerKey();
  const b2 = createShareBridge({ docs: s.docs, storage: s.store });
  assert.equal(await b2.signerKey(), k1);
  assert.match(s.storage.get(SEED_KEY), /^[0-9a-f]{64}$/);
});

test("open strips the #share fragment from the address bar", async () => {
  const s = await setup();
  const calls = [];
  const had = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { hash: "#share=s1.x.y", pathname: "/", search: "?a=1", origin: "null" } });
  globalThis.history = { replaceState: (...a) => calls.push(a) };
  try { await s.bridge.open("#share=s1.x.y"); } finally {
    if (had) Object.defineProperty(globalThis, "location", had); else delete globalThis.location;
    delete globalThis.history;
  }
  assert.deepEqual(calls[0].slice(2), ["/?a=1"]);
});

test("delete: a published link is remembered, deleted with its token, then forgotten", async () => {
  const s = await setup();
  assert.deepEqual(await J(s.bridge.mine()), { ok: true, shares: [] });
  await J(s.bridge.preview({ question: "revenue by region", queries: [s.q] }));
  const pub = await J(s.bridge.publish({ target: "server" }));
  assert.equal(pub.ok, true, pub.error);
  assert.equal(parseLink(pub.link).id, pub.id);
  const mine = await J(s.bridge.mine());
  assert.equal(mine.shares.length, 1);
  assert.equal(mine.shares[0].id, pub.id);
  assert.equal(mine.shares[0].title, "revenue by region");
  assert.ok(!JSON.stringify(mine).includes("tok"), "mine() never returns a delete token");
  assert.ok(s.storage.get("pocagi.share.mine").includes(pub.id));

  const del = await J(s.bridge.remove({ id: pub.id }));
  assert.deepEqual(del, { ok: true, id: pub.id });
  assert.equal(s.blobs.size, 0, "the server copy is gone");
  assert.deepEqual((await J(s.bridge.mine())).shares, []);
  const again = await J(s.bridge.remove({ id: pub.id }));
  assert.equal(again.ok, false, "no key left for it");
  assert.match(again.error, /no delete key/);
});

test("delete: a copy the server no longer has is forgotten; a refused key or a rate limit keeps it", async () => {
  const s = await setup();
  await J(s.bridge.preview({ question: "revenue by region", queries: [s.q] }));
  const a = await J(s.bridge.publish({ target: "server" }));
  const b = await J(s.bridge.publish({ target: "server" }));
  assert.deepEqual((await J(s.bridge.mine())).shares.map((r) => r.id), [b.id, a.id], "newest first");

  s.blobs.delete(a.id); // swept on the server: it answers 403 (no existence oracle), then GET 404
  assert.deepEqual(await J(s.bridge.remove({ id: a.id })), { ok: true, id: a.id, gone: true });

  s.setDeleteStatus(403); // the copy still exists but the key is refused
  const refused = await J(s.bridge.remove({ id: b.id }));
  assert.equal(refused.ok, false);
  assert.match(refused.error, /did not accept/);
  s.setDeleteStatus(429);
  assert.match((await J(s.bridge.remove({ id: b.id }))).error, /Too many requests/);
  assert.deepEqual((await J(s.bridge.mine())).shares.map((r) => r.id), [b.id], "kept: it can be retried");
  s.setDeleteStatus(0);
  assert.equal((await J(s.bridge.remove({ id: b.id }))).ok, true);
  assert.equal(s.blobs.size, 0);
});

test("delete: expired or malformed entries drop out of the list", async () => {
  const s = await setup();
  s.storage.set("pocagi.share.mine", JSON.stringify([
    { id: "A".repeat(22), deleteToken: "t", title: "old", publishedAt: "2020-01-01T00:00:00Z", expiresAt: "2020-01-31T00:00:00Z" },
    { id: "B".repeat(22), deleteToken: "t", title: "live", publishedAt: "2026-12-01T00:00:00Z", expiresAt: "2999-01-01T00:00:00Z" },
    { id: "bad id", deleteToken: "t", expiresAt: "2999-01-01T00:00:00Z" },
    "junk",
  ]));
  assert.deepEqual((await J(s.bridge.mine())).shares.map((r) => r.title), ["live"]);
  s.storage.set("pocagi.share.mine", "{not json");
  assert.deepEqual((await J(s.bridge.mine())).shares, []);
});
