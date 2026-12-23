import "fake-indexeddb/auto";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createClient, ACCEPT } from "../src/docs/client.js";
import { createDocsWorker, handle } from "../src/docs/worker.js";
import { openStore } from "../src/docs/store/index.js";

const FX = new URL("./fixtures/docs/", import.meta.url).pathname;

/** A fake Worker: messages go to a real docs core in this process. */
function fakeWorkerFactory(log) {
  let n = 0;
  return () => {
    const dbName = `c${++n}-${Math.random()}`;
    const core = createDocsWorker({ embedder: null, openStore: () => openStore({ dbName }), loadQuery: async () => ({ cardsFor: () => [], resolve: (f, q) => ({ route: "doc", candidates: [], decided: false, q }), run: () => ({}) }) });
    const w = {
      terminated: false,
      postMessage(msg, transfer) {
        if (msg.method === "configure") { log?.push(["configure", msg.args[0]]); queueMicrotask(() => w.onmessage({ data: { id: msg.id, ok: true, result: true } })); return; }
        log?.push([msg.method, transfer?.length || 0]);
        handle(core, msg, (r) => queueMicrotask(() => w.onmessage({ data: r })));
      },
      terminate() { w.terminated = true; },
      core,
    };
    return w;
  };
}

test("the worker starts lazily on first call", async () => {
  let made = 0;
  const f = fakeWorkerFactory();
  const c = createClient({ makeWorker: () => { made++; return f(); }, config: {} });
  assert.equal(made, 0);
  assert.equal(await c.ready(), "true");
  assert.equal(made, 1);
  await c.list();
  assert.equal(made, 1);
});

test("exposes exactly the api.js method list, strings in and out", async () => {
  const c = createClient({ makeWorker: fakeWorkerFactory(), config: {} });
  assert.deepEqual(Object.keys(c).filter((k) => !k.startsWith("_")).sort(), ["add", "answerPeer", "appBuild", "appSuggest", "audit", "cards", "circleValue", "list", "peerLog", "pickFiles", "preview", "ready", "remove", "resolve", "run", "search", "setFlags", "shareBuild", "shareCommit"]);
  const bytes = new TextEncoder().encode("Refunds are paid within 14 days.");
  const id = await c.add("terms.txt", bytes);
  assert.equal(typeof id, "string");
  assert.equal(bytes.byteLength, 32, "caller's bytes are not detached");
  const w = await (async () => { for (let i = 0; i < 50; i++) { const l = JSON.parse(await c.list()); if (l[0].stage === "ready") return l; await new Promise((r) => setTimeout(r, 5)); } })();
  assert.equal(w[0].name, "terms.txt");
  const s = JSON.parse(await c.search(JSON.stringify({ q: "refunds" })));
  assert.equal(s.passages[0].name, "terms.txt");
  assert.deepEqual(JSON.parse(await c.setFlags(id, JSON.stringify({ shareName: true }))), { enabled: true, shareAnswers: false, shareName: true, allowRows: false, allowWhatIf: false, columns: [] });
  const pv = JSON.parse(await c.preview(JSON.stringify({ id })));
  assert.equal(pv.kind, "text");
  assert.deepEqual(JSON.parse(await c.cards("{}")), []);
  assert.equal(JSON.parse(await c.resolve(JSON.stringify({ q: "x" }))).route, "doc");
  assert.equal(await c.remove(id), "");
  assert.deepEqual(JSON.parse(await c.list()), []);
});

test("errors reject with the worker's message; add transfers the copy", async () => {
  const log = [];
  const c = createClient({ makeWorker: fakeWorkerFactory(log), config: { embed: false } });
  await assert.rejects(c.preview(JSON.stringify({ id: "nope" })), /not ready/);
  await c.add("a.txt", new TextEncoder().encode("x"));
  assert.deepEqual(log.find((l) => l[0] === "add"), ["add", 1]);
  assert.deepEqual(log.find((l) => l[0] === "configure")[1], { embed: false });
});

test("pickFiles: hidden multi-file input with the right accept list, adds each pick, returns ids as JSON", async () => {
  const input = { style: {}, listeners: {}, removed: false, addEventListener(t, f) { this.listeners[t] = f; }, click() { queueMicrotask(() => this.listeners.change()); }, remove() { this.removed = true; } };
  const files = ["service_terms.docx", "service_terms.pdf"].map((name) => ({ name, arrayBuffer: async () => { const b = readFileSync(FX + name); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); } }));
  input.files = files;
  const doc = { createElement: (t) => { assert.equal(t, "input"); return input; }, body: { appendChild() {} } };
  const c = createClient({ makeWorker: fakeWorkerFactory(), document: doc, config: {} });
  const ids = JSON.parse(await c.pickFiles());
  assert.equal(ids.length, 2);
  assert.equal(input.type, "file");
  assert.equal(input.multiple, true);
  assert.equal(input.accept, ".xlsx,.xlsm,.xls,.csv,.docx,.pdf,.png,.jpg,.jpeg,.txt");
  assert.equal(ACCEPT, input.accept);
  assert.equal(input.style.display, "none");
  assert.equal(input.removed, true);
  assert.equal(JSON.parse(await c.list()).length, 2);
  // cancel resolves with no ids
  const cancel = { ...input, removed: false, files: [], click() { queueMicrotask(() => this.listeners.cancel()); } };
  const c2 = createClient({ makeWorker: fakeWorkerFactory(), document: { createElement: () => cancel, body: { appendChild() {} } }, config: {} });
  assert.equal(await c2.pickFiles(), "[]");
});

test("a crashed worker rejects pending calls and the next call starts a new one", async () => {
  let made = 0;
  const f = fakeWorkerFactory();
  const c = createClient({ makeWorker: () => { made++; const w = f(); if (made === 1) w.postMessage = (m) => { if (m.method !== "configure") queueMicrotask(() => w.onerror({ message: "boom" })); }; return w; }, config: {} });
  await assert.rejects(c.list(), /documents worker failed: boom/);
  assert.equal(await c.ready(), "true");
  assert.equal(made, 2);
});

test("importing client.js defines globalThis.pocagiDocs without starting anything", () => {
  assert.equal(typeof globalThis.pocagiDocs.list, "function");
});
