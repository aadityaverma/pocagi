// The member's own number for a circle question (src/docs/circle_local.js, worker method circleValue): policy and plumbing.
import "fake-indexeddb/auto";
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import * as qm from "../src/docs/query/index.js";
import { circleValue } from "../src/docs/circle_local.js";
import { createDocsWorker } from "../src/docs/worker.js";
import { openStore } from "../src/docs/store/index.js";
import { parsedFrom, sheetFrom } from "./docs_g_helpers.js";
import { fakeEmbedder } from "./docs_h_helpers.mjs";

beforeEach(() => qm.clearCache());

const FLAGS = { enabled: true, shareAnswers: true, shareName: false, allowRows: false, allowWhatIf: false, columns: ["margin", "region", "payroll"] };
// Ten rows: margin 30..48 (mean 39), region East x6 / West x4, a private "memo" column, text "notes".
const rows = () => {
  const r = [["Region", "Margin", "Payroll", "Memo"]];
  for (let i = 0; i < 10; i++) r.push([i < 6 ? "East" : "West", 30 + 2 * i, 1000 * (i + 1), `secret-${i}`]);
  return r;
};
const file = (over = {}, data = rows()) => ({ id: "wb1", name: "Plan.xlsx", parsed: parsedFrom("wb1", "Plan.xlsx", [sheetFrom("Data", data)]), flags: { ...FLAGS, ...over } });
const env = (files) => ({ files, qm, graphOf: () => null, hist: {}, t: 1_000_000 });
const ask = (q, over, data) => circleValue({ column: "margin", stat: "mean", ...q }, env([file(over, data)]));

test("mean, sum and count over the member's own rows", async () => {
  assert.equal((await ask({})).value, 39);
  assert.equal((await ask({ column: "payroll", stat: "sum" })).value, 55000);
  assert.equal((await ask({ stat: "count" })).value, 10);
});

test("a filter keeps at least 3 rows in and 3 out", async () => {
  assert.equal((await ask({ filter: { col: "region", op: "=", value: "East" } })).value, 35);
  assert.equal((await ask({ filter: { col: "region", op: "=", value: "Nowhere" } })).answered, false);
});

test("not shared, not on the allowlist, or an empty allowlist: no answer", async () => {
  assert.equal((await ask({}, { shareAnswers: false })).answered, false);
  assert.equal((await ask({}, { columns: ["payroll"] })).answered, false);
  assert.equal((await ask({}, { columns: [] })).answered, false, "an empty allowlist shares nothing with a circle");
  assert.equal((await ask({ column: "memo", stat: "sum" }, { columns: ["margin", "memo"] })).answered, false, "text column");
  assert.equal((await ask({ filter: { col: "region", op: "=", value: "East" } }, { columns: ["margin"] })).answered, false, "filter column not allowed");
});

test("fewer than 3 rows behind the number: no answer", async () => {
  const small = [["Region", "Margin"], ["East", 10], ["East", 20]];
  assert.equal((await ask({}, {}, small)).answered, false);
});

test("min, max and median are not circle statistics", async () => {
  for (const stat of ["min", "max", "median", "count_distinct"]) assert.equal((await ask({ stat })).answered, false);
});

test("worker.circleValue returns the number for a shared CSV and nothing otherwise", async () => {
  const core = createDocsWorker({ openStore: () => openStore({ dbName: "cl-" + Math.random() }), embedder: fakeEmbedder() });
  const csv = "region,margin\n" + Array.from({ length: 8 }, (_, i) => `East,${50 + i}`).join("\n") + "\n";
  const id = await core.add("m.csv", new TextEncoder().encode(csv));
  await core.idle();
  assert.equal((await core.circleValue({ column: "margin", stat: "mean" })).answered, false, "not shared yet");
  await core.setFlags(id, { shareAnswers: true, columns: ["margin"] });
  const a = await core.circleValue({ column: "margin", stat: "mean" });
  assert.deepEqual(a, { answered: true, value: 53.5 });
  const again = await core.circleValue({ column: "margin", stat: "mean" });
  assert.equal(again.value, 53.5, "the same question again is the same set, which the overlap history allows");
  assert.equal((await core.peerLog()).length, 0, "nothing is written to the peer log");
});
