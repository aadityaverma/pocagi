import "fake-indexeddb/auto";
import test from "node:test";
import assert from "node:assert/strict";
import { openDB } from "idb";
import { openStore, StoreError } from "../src/docs/store/index.js";
import { MODEL_VERSION, LIMITS } from "../src/docs/model/types.js";

let n = 0;
const dbn = () => `t${++n}-${Math.random().toString(36).slice(2)}`;

const wb = (id = "a".repeat(64), extra = {}) => ({
  version: MODEL_VERSION, id, name: "s.xlsx", kind: "xlsx", size: 10, parsedAt: 1,
  workbook: { sheets: [{ name: "S", hidden: false, range: "A1:A1", cells: [{ a: "A1", t: "number", v: 1 }], merges: [], tables: [] }], names: [] },
  issues: [{ level: "warning", message: "w" }, { level: "info", message: "i" }], ...extra,
});
const dc = (id = "b".repeat(64)) => ({
  version: MODEL_VERSION, id, name: "d.docx", kind: "docx", size: 5, parsedAt: 2,
  doc: { blocks: [{ id: "b1", kind: "paragraph", text: "héllo", prov: {} }] }, issues: [],
});

test("round trip workbook and document, with original", async () => {
  const s = await openStore({ dbName: dbn() });
  const bytes = new Uint8Array([1, 2, 3]);
  await s.put(wb(), bytes);
  await s.put(dc());
  assert.deepEqual(await s.get("a".repeat(64)), wb());
  assert.deepEqual(await s.get("b".repeat(64)), dc());
  assert.deepEqual([...(await s.getOriginal("a".repeat(64)))], [1, 2, 3]);
  assert.equal(await s.getOriginal("b".repeat(64)), undefined);
  assert.equal(await s.get("nope"), undefined);
});

test("list is metadata only", async () => {
  const s = await openStore({ dbName: dbn() });
  await s.put(wb(), new Uint8Array(100));
  const [m] = await s.list();
  assert.equal(m.name, "s.xlsx");
  assert.deepEqual(m.issues, { info: 1, warning: 1, error: 0 });
  assert.equal(m.hasOriginal, true);
  for (const k of ["workbook", "doc", "bytes", "parsed", "cells"]) assert.ok(!(k in m));
  assert.ok(!JSON.stringify(m).includes("cells"));
});

test("same id updates, not duplicates; flags and original survive", async () => {
  const s = await openStore({ dbName: dbn() });
  await s.put(wb(), new Uint8Array(5));
  await s.setFlags("a".repeat(64), { enabled: true });
  await s.put(wb(undefined, { name: "renamed.xlsx" }));
  const l = await s.list();
  assert.equal(l.length, 1);
  assert.equal(l[0].name, "renamed.xlsx");
  assert.equal(l[0].enabled, true);
  assert.equal(l[0].hasOriginal, true);
  assert.equal((await s.getOriginal("a".repeat(64))).length, 5);
});

test("remove and clear", async () => {
  const s = await openStore({ dbName: dbn() });
  await s.put(wb(), new Uint8Array(3));
  await s.put(dc());
  await s.remove("a".repeat(64));
  assert.equal((await s.list()).length, 1);
  assert.equal(await s.getOriginal("a".repeat(64)), undefined);
  await s.clear();
  assert.equal((await s.list()).length, 0);
});

test("flags default off and persist across reopen", async () => {
  const name = dbn();
  let s = await openStore({ dbName: name });
  await s.put(dc());
  let [m] = await s.list();
  assert.deepEqual([m.enabled, m.shareAnswers, m.shareName], [false, false, false]);
  assert.deepEqual(await s.setFlags(m.id, { shareAnswers: true }), { enabled: false, shareAnswers: true, shareName: false, allowRows: false, allowWhatIf: false, columns: [] });
  s.close();
  s = await openStore({ dbName: name });
  [m] = await s.list();
  assert.equal(m.shareAnswers, true);
  await assert.rejects(s.setFlags("missing", { enabled: true }), (e) => e.code === "not_found");
});

test("quota refusal, and oversize original refusal", async () => {
  const s = await openStore({ dbName: dbn(), quotaBytes: 1000 });
  await assert.rejects(s.put(dc(), new Uint8Array(2000)), (e) => e instanceof StoreError && e.code === "quota");
  assert.equal((await s.list()).length, 0);
  await s.put(dc());
  const big = await openStore({ dbName: dbn() });
  await assert.rejects(big.put(dc(), new Uint8Array(LIMITS.maxFileBytes + 1)), (e) => e.code === "too_large");
});

test("needsReparse lists old versions with an original", async () => {
  const s = await openStore({ dbName: dbn() });
  await s.put(wb("1".repeat(64), { version: 0 }), new Uint8Array(1));
  await s.put(wb("2".repeat(64), { version: 0 }));
  await s.put(wb("3".repeat(64)), new Uint8Array(1));
  assert.deepEqual((await s.needsReparse()).map((m) => m.id), ["1".repeat(64)]);
});

test("versionchange: open connection closes and lets another upgrade, then reopens lazily", async () => {
  const name = dbn();
  const s = await openStore({ dbName: name });
  await s.put(dc());
  let blocked = false;
  const up = await openDB(name, 3, { upgrade() {}, blocked() { blocked = true; } });
  up.close();
  // Our connection was closed by the versionchange; asking for the old version now errors cleanly rather than hanging.
  await assert.rejects(s.list());
  const s2 = await openStore({ dbName: name, dbVersion: 3 });
  assert.equal((await s2.list()).length, 1);
  assert.equal(blocked, false);
});

test("legacy attachments import", async () => {
  const s = await openStore({ dbName: dbn() });
  const r = await s.importLegacyAttachments([
    { name: "a.txt", size: 20, content: "one\n\ntwo\nlines\n\nthree" },
    { name: "gone.txt", size: 9, content: "", content_dropped: true },
  ]);
  assert.equal(r.imported.length, 1);
  assert.deepEqual(r.skipped, ["gone.txt"]);
  const f = await s.get(r.imported[0]);
  assert.equal(f.kind, "text");
  assert.deepEqual(f.doc.blocks.map((b) => b.text), ["one", "two\nlines", "three"]);
  assert.equal((await s.list())[0].name, "a.txt");
});

test("estimate and requestPersistence without navigator.storage", async () => {
  const s = await openStore({ dbName: dbn(), quotaBytes: 5000 });
  await s.put(dc());
  const e = await s.estimate();
  assert.equal(e.files, 1);
  assert.ok(e.usedBytes > 0);
  assert.equal(e.quotaBytes, 5000);
  assert.equal(e.browserQuota, null);
  assert.deepEqual(await s.requestPersistence(), { supported: false, persisted: false });
});

test("estimate and persist wrap navigator.storage when present", async () => {
  const s = await openStore({ dbName: dbn() });
  const desc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { storage: { estimate: async () => ({ usage: 7, quota: 99 }), persist: async () => true, persisted: async () => false } },
  });
  try {
    const e = await s.estimate();
    assert.equal(e.browserUsage, 7);
    assert.equal(e.browserQuota, 99);
    assert.deepEqual(await s.requestPersistence(), { supported: true, persisted: true });
  } finally {
    if (desc) Object.defineProperty(globalThis, "navigator", desc); else delete globalThis.navigator;
  }
});
