// "Chat with your spreadsheets and documents" in a real browser (lane N).
//
// The chat is an egui canvas, so each test drives it like a user (real file chooser, a synthetic
// drag-and-drop onto the canvas, keyboard input into the composer) and reads results from the
// bridges the app itself uses: `pocagiDocs.list()` for the panel's data, and a wrapper (helpers.cjs)
// that records every resolve / run / search the chat issues together with what came back. The
// rendered transcript is checked through the app's own autosave (localStorage "app", every 30 s).
//
// Document questions run with no model loaded (code answers what it can decide; the rest shows the
// best passage), which is the path a user without WebGPU gets. `E2E_MODEL=1` adds one test with a real
// SmolLM2-360M loaded (WebGPU, ~376 MB download).
//
//   PW_PREFIX=$HOME/pocagi-wt/.pw E2E_CHANNEL=chrome POCAGI_ROOT=$PWD/web_demo \
//     ~/egui-wt/heavy-locked.sh bash test/e2e/run.sh test/e2e/docs.spec.cjs
const { test, expect } = require("@playwright/test");
const fs = require("node:fs");
const { DocsPage, SwarmPeer, fx, sleep, POS } = require("./helpers.cjs");

const QUESTIONS = JSON.parse(fs.readFileSync(fx("docs_questions.json"), "utf8")).questions;
const q = (id) => QUESTIONS.find((x) => x.id === id);
let metrics;
const grade = async (question, rec) => {
  metrics ??= await import("../../src/ui/eval/docs_metrics.js");
  return metrics.scoreAnswer(question, rec);
};

const WORKBOOKS = ["sales_ledger.xlsx", "budget_vs_actuals.xlsx", "inventory.xlsx", "loan_model.xlsx"].map((f) => fx("pending-excel", f));
const CSV = "region,product,units,price\nNorth,Widget,10,5\nSouth,Gadget,4,12\nNorth,Gadget,6,12\nEast,Widget,7,5\n";
const csvFile = () => ({ name: "stock.csv", buffer: Buffer.from(CSV) });
const DOCS = ["service_terms.docx", "service_terms.pdf", "meeting_notes.docx", "ops_report_q3.pdf"].map((f) => fx(f));
const OCR = ["scanned_invoice.pdf", "ops_report_p2.png"].map((f) => fx(f));

// one file of every type: xlsx, csv, docx, text pdf, scanned pdf, png
const EVERY_TYPE = () => [
  fx("pending-excel", "sales_ledger.xlsx"),
  csvFile(),
  fx("meeting_notes.docx"),
  fx("service_terms.pdf"),
  fx("scanned_invoice.pdf"),
  fx("ops_report_p2.png"),
];
const KINDS = { "sales_ledger.xlsx": "xlsx", "stock.csv": "csv", "meeting_notes.docx": "docx", "service_terms.pdf": "pdf", "scanned_invoice.pdf": "pdf", "ops_report_p2.png": "image" };

let pages = [];
test.afterEach(async () => {
  for (const p of pages) await p.close();
  pages = [];
});
async function open(browser, params = {}, opts = {}) {
  const d = await DocsPage.open(browser, { params, ...opts });
  pages.push(d);
  return d;
}
const panelShot = (d) => d.page.screenshot({ clip: { x: 902, y: 28, width: 298, height: 420 } });

async function checkEveryType(d, testInfo, how) {
  const before = await panelShot(d);
  const t0 = Date.now();
  await (how === "picker" ? d.pick(EVERY_TYPE()) : d.drop(EVERY_TYPE()));
  const list = await d.waitReady(6, 150_000);
  console.log(`[docs] ${how}: 6 files ready in ${Date.now() - t0} ms`);
  const by = Object.fromEntries(list.map((f) => [f.name, f]));
  expect(Object.keys(by).sort()).toEqual(Object.keys(KINDS).sort());
  for (const [name, kind] of Object.entries(KINDS)) {
    expect(by[name].kind, name).toBe(kind);
    expect(by[name].stage, name).toBe("ready");
    expect(by[name].issues.error, `${name} parse errors`).toBe(0);
    expect(by[name].flags.enabled, name).toBe(true);
  }
  expect(by["sales_ledger.xlsx"].workbook.formulas).toBeGreaterThan(300);
  expect(by["stock.csv"].workbook.tables).toBe(1);
  expect(by["scanned_invoice.pdf"].document.ocrPages).toBeGreaterThanOrEqual(1);
  expect(by["ops_report_p2.png"].document.ocrPages).toBeGreaterThanOrEqual(1);
  expect(by["service_terms.pdf"].document.pages).toBeGreaterThanOrEqual(1);
  // the panel (canvas) redrew with the files in it
  await sleep(600);
  const after = await panelShot(d);
  expect(Buffer.compare(before, after), "panel changed after the upload").not.toBe(0);
  await testInfo.attach(`panel-${how}`, { body: after, contentType: "image/png" });
  await d.shot(testInfo, `page-${how}`);
  expect(d.errors).toEqual([]);
  return by;
}

test("1 every file type through the real file picker reaches ready, the panel shows it, OCR yields text", async ({ browser }, testInfo) => {
  test.setTimeout(240_000);
  const d = await open(browser, { docs_embed: "0" });
  const by = await checkEveryType(d, testInfo, "picker");
  // OCR text is searchable and cited as OCR (a scanned PDF and a PNG)
  const inv = JSON.parse(await d.page.evaluate(() => pocagiDocs.search(JSON.stringify({ q: "total due on the invoice", files: undefined }))));
  const hit = inv.passages.find((p) => p.name === "scanned_invoice.pdf");
  expect(hit, JSON.stringify(inv.passages.map((p) => [p.name, p.text.slice(0, 50)]))).toBeTruthy();
  expect(hit.prov.source).toBe("ocr");
  expect(hit.text).toMatch(/41[,.]?595/);
  const png = JSON.parse(await d.page.evaluate((id) => pocagiDocs.preview(JSON.stringify({ id })), by["ops_report_p2.png"].id));
  const text = png.blocks.map((b) => b.text).join("\n");
  expect(png.blocks.some((b) => typeof b.confidence === "number"), "OCR blocks carry a confidence").toBe(true);
  expect(text).toMatch(/3\.4/);
});

test("2 every file type dropped on the page reaches ready", async ({ browser }, testInfo) => {
  test.setTimeout(240_000);
  const d = await open(browser, { docs_embed: "0" });
  await checkEveryType(d, testInfo, "drop");
});

// ---- questions typed into the chat -------------------------------------------------------------

async function askAndRecord(d, question) {
  const mark = (await d.log()).length;
  await d.ask(question.question);
  const a = await d.waitAnswer(mark);
  const run = a.run?.res;
  if (run && run.kind !== "search") {
    const rows = (run.rows ?? []).map((r) => r.join(" ")).join("\n");
    return {
      a,
      kind: run.kind,
      error: run.error,
      // numbers are judged on the code-written summary, names also on the rows (as the offline eval does)
      answer: question.gold.kind === "number" ? run.summary ?? "" : `${run.summary ?? ""}\n${rows}`,
      citations: (run.sources ?? []).map((s) => `${s.name} ${s.ref ?? ""}`),
    };
  }
  const passages = (a.run?.res.passages ?? a.search?.res.passages ?? []).slice(0, 3);
  return {
    a,
    kind: "search",
    answer: passages.map((p) => p.text).join("\n"),
    citations: passages.map((p) => `${p.name} ${p.prov?.section ?? ""}`),
  };
}

// data-20 needs the model to choose between near-equal candidates (undecided); doc-03 and the rest
// of the undecided ones are scored in the model-gated test.
const NEEDS_MODEL = new Set(["data-20", "doc-03"]);

test("3 data questions typed in the chat match gold (four workbooks, real embeddings)", async ({ browser }, testInfo) => {
  test.setTimeout(600_000);
  const d = await open(browser);
  await d.pick(WORKBOOKS);
  const list = await d.waitReady(4, 200_000);
  expect(list.every((f) => f.semantic), "embeddings finished").toBe(true);
  const results = [];
  const ids = QUESTIONS.filter((x) => x.category === "data" && !x.gold_pending && !NEEDS_MODEL.has(x.id)).map((x) => x.id);
  for (const id of ids) {
    const r = await askAndRecord(d, q(id));
    expect(r.error, id).toBeFalsy();
    const s = await grade(q(id), { answer: r.answer, citations: r.citations });
    results.push([id, s.correct, s.cited]);
    expect.soft(s.correct, `${id} "${q(id).question}" -> ${r.answer.slice(0, 160)}`).toBe(true);
  }
  await d.shot(testInfo, "after-data-questions");
  console.log(`[docs] data gold: ${results.filter((r) => r[1]).length}/${results.length} correct, ${results.filter((r) => r[2]).length} cited`);
  expect(d.errors).toEqual([]);
});

test("4 cell and what-if questions typed in the chat run the right kind of query (gold is pending Excel: reported, not asserted)", async ({ browser }, testInfo) => {
  test.setTimeout(600_000);
  const d = await open(browser, { docs_embed: "0" });
  await d.pick(WORKBOOKS);
  await d.waitReady(4, 150_000);
  const report = [];
  const ids = QUESTIONS.filter((x) => (x.category === "cell" || x.category === "whatif") && x.id !== "cell-07").map((x) => x.id);
  for (const id of ids) {
    const r = await askAndRecord(d, q(id));
    const want = q(id).category === "whatif" ? ["whatif"] : ["cell", "explain"];
    expect(want, `${id} ran a ${r.kind} query`).toContain(r.kind);
    expect(r.error, id).toBeFalsy();
    expect(r.answer.length, id).toBeGreaterThan(0);
    const s = await grade(q(id), { answer: r.answer, citations: r.citations });
    report.push(`${id}:${s.correct ? "ok" : "differs"}`);
  }
  console.log(`[docs] cell/what-if vs pending gold: ${report.join(" ")}`);
  testInfo.annotations.push({ type: "pending-gold", description: report.join(" ") });
  await d.shot(testInfo, "after-whatif");
  expect(d.errors).toEqual([]);
});

test("5 document questions typed in the chat match gold (docx, pdf, scanned pdf, png; no model)", async ({ browser }, testInfo) => {
  test.setTimeout(600_000);
  const d = await open(browser);
  await d.pick([...DOCS, ...OCR]);
  await d.waitReady(6, 240_000);
  const ids = QUESTIONS.filter((x) => x.category === "document" && x.gold.kind !== "refusal" && !NEEDS_MODEL.has(x.id)).map((x) => x.id);
  const done = [];
  for (const id of ids) {
    const r = await askAndRecord(d, q(id));
    const s = await grade(q(id), { answer: r.answer, citations: r.citations });
    done.push([id, s.correct]);
    expect.soft(s.correct, `${id} "${q(id).question}" -> ${r.answer.slice(0, 200).replace(/\n/g, " ")}`).toBe(true);
  }
  expect(done.length, "document questions ran").toBeGreaterThanOrEqual(9);
  console.log(`[docs] document gold: ${done.filter((x) => x[1]).length}/${done.length}`);
  await d.shot(testInfo, "after-doc-questions");
  expect(d.errors).toEqual([]);
});

test("6 the rendered answer is in the chat transcript with a citation chip (autosave)", async ({ browser }, testInfo) => {
  test.setTimeout(180_000);
  const d = await open(browser, { docs_embed: "0" });
  await d.pick([fx("pending-excel", "sales_ledger.xlsx"), fx("service_terms.docx")]);
  await d.waitReady(2, 120_000);
  const mark = (await d.log()).length;
  await d.ask("what's the West region's revenue");
  await d.waitAnswer(mark);
  await d.shot(testInfo, "answer");
  const st = await d.savedState(/1,119,926/, 45_000);
  expect(st).toContain('name:"sales_ledger.xlsx"');
  expect(st).toContain("Summary!B13");
});

// ---- persistence -------------------------------------------------------------------------------

test("7 a reload keeps the corpus (IndexedDB) and answers still work; Remove deletes it", async ({ browser }, testInfo) => {
  test.setTimeout(300_000);
  const d = await open(browser, { docs_embed: "0" });
  await d.pick([fx("pending-excel", "sales_ledger.xlsx"), fx("service_terms.docx"), csvFile()]);
  const before = await d.waitReady(3, 120_000);
  const ids = before.map((f) => f.id).sort();

  await d.page.reload();
  await d.waitConsole(/App started/, 60_000);
  await d.page.waitForFunction(() => typeof globalThis.pocagiDocs?.list === "function", null, { polling: 250 });
  const after = await d.waitReady(3, 120_000);
  expect(after.map((f) => f.id).sort(), "same files, same ids, after reload").toEqual(ids);
  expect(after.every((f) => f.stage === "ready")).toBe(true);
  await sleep(1500);
  await d.shot(testInfo, "after-reload");

  const mark = (await d.log()).length;
  await d.ask("what's the West region's revenue");
  const a = await d.waitAnswer(mark);
  expect(a.run.res.summary).toMatch(/1,119,926/);
  const m2 = (await d.log()).length;
  await d.ask("how much storage do I get on the Pro plan?");
  const b = await d.waitAnswer(m2);
  expect((b.run?.res ?? b.search.res).passages.slice(0, 3).map((p) => p.text).join(" ")).toMatch(/500/);

  // Remove through the bridge (test 8 clicks the panel button)
  const csv = after.find((f) => f.name === "stock.csv");
  await d.page.evaluate((id) => pocagiDocs.remove(id), csv.id);
  await sleep(500);
  let l = await d.list();
  expect(l.map((f) => f.name).sort()).toEqual(["sales_ledger.xlsx", "service_terms.docx"]);
  await d.page.reload();
  await d.page.waitForFunction(() => typeof globalThis.pocagiDocs?.list === "function", null, { polling: 250 });
  await sleep(2500);
  l = await d.list();
  expect(l.map((f) => f.name).sort(), "a removed file stays removed after a reload").toEqual(["sales_ledger.xlsx", "service_terms.docx"]);
  const gone = JSON.parse(await d.page.evaluate(() => pocagiDocs.search(JSON.stringify({ q: "units for North Gadget" }))));
  expect(gone.passages.some((p) => p.name === "stock.csv")).toBe(false);
});

test("8 a csv alone answers a question; the panel's Remove button (with its confirmation) deletes it", async ({ browser }, testInfo) => {
  test.setTimeout(300_000);
  const d = await open(browser, { docs_embed: "0" });
  await d.pick([csvFile()]);
  await d.waitReady(1, 60_000);
  await sleep(800);
  // gold computed from the csv above: North units = 10 + 6
  const mark = (await d.log()).length;
  await d.ask("total units for North");
  const a = await d.waitAnswer(mark);
  expect(a.run.res.error).toBeFalsy();
  expect(a.run.res.summary ?? JSON.stringify(a.run.res.rows)).toMatch(/\b16\b/);
  await d.click(997, 265); // Remove (the first, only file; ready layout of a csv, with the Audit row) asks "Remove this file?"
  await sleep(500);
  await d.shot(testInfo, "confirm-remove");
  await d.click(1098, 265); // Yes, remove
  const end = Date.now() + 10_000;
  let l = await d.list();
  while (l.length && Date.now() < end) { await sleep(200); l = await d.list(); }
  await d.shot(testInfo, "after-remove");
  expect(l, "the panel's Remove button removed the file").toEqual([]);
  const res = JSON.parse(await d.page.evaluate(() => pocagiDocs.search(JSON.stringify({ q: "Widget units North" }))));
  expect(res.passages).toEqual([]);
  await d.page.reload();
  await d.page.waitForFunction(() => typeof globalThis.pocagiDocs?.list === "function", null, { polling: 250 });
  await sleep(2000);
  expect(await d.list()).toEqual([]);
});

// ---- a real model (opt in) -----------------------------------------------------------------------

test("9 [E2E_MODEL=1] one question with SmolLM2-360M loaded: docs_choice grammar next to the UI grammar", async ({ browser }, testInfo) => {
  test.skip(!process.env.E2E_MODEL, "set E2E_MODEL=1 (needs WebGPU and a ~376 MB model download)");
  test.setTimeout(900_000);
  const d = await open(browser);
  const gpu = await d.page.evaluate(async () => !!(navigator.gpu && (await navigator.gpu.requestAdapter())));
  test.skip(!gpu, "no WebGPU adapter in this browser");
  await d.pick([...WORKBOOKS, fx("service_terms.docx")]);
  await d.waitReady(5, 240_000);
  const memory = async (label) => {
    const m = await d.page.evaluate(async () => {
      const out = { heapUsedMB: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null };
      try { if (performance.measureUserAgentSpecificMemory) out.uaMB = Math.round((await performance.measureUserAgentSpecificMemory()).bytes / 1048576); } catch (e) { out.uaError = String(e.message || e).slice(0, 60); }
      return out;
    });
    // the browser's total resident memory (all processes of this Playwright-launched Chrome, GPU process included)
    try {
      const out = require("node:child_process").execSync("ps -axo rss=,command=", { encoding: "utf8", maxBuffer: 64 << 20 });
      m.browserRssMB = Math.round(out.split("\n").filter((l) => /playwright_chromiumdev_profile/.test(l)).reduce((a, l) => a + (parseInt(l.trim(), 10) || 0), 0) / 1024);
    } catch { /* ps unavailable */ }
    console.log(`[docs] memory ${label}: ${JSON.stringify(m)}`);
    testInfo.annotations.push({ type: "memory", description: `${label} ${JSON.stringify(m)}` });
    return m;
  };
  await memory("docs only");
  await d.click(321, 76); // "Load model"
  const t0 = Date.now();
  const end = Date.now() + 600_000;
  let loaded = false;
  while (Date.now() < end && !loaded) {
    loaded = d.console.some((l) => /Model initialized/.test(l));
    await sleep(2000);
  }
  await d.shot(testInfo, "model-loading");
  console.log(`[docs] model load ${loaded ? "seen" : "NOT seen in console"} after ${Math.round((Date.now() - t0) / 1000)} s`);
  await memory("docs + model");
  // an undecided question: the model chooses among candidates through the docs_choice grammar
  const mark = (await d.log()).length;
  await d.ask(q("data-20").question);
  const a = await d.waitAnswer(mark, 180_000);
  await sleep(5000);
  await d.shot(testInfo, "model-answer");
  const workerErrors = d.console.filter((l) => /abort|grammar|RuntimeError|Uncaught/i.test(l));
  console.log(`[docs] data-20 -> route ${a.resolve?.res.route}, decided ${a.resolve?.res.decided}; worker/grammar errors: ${JSON.stringify(workerErrors)}`);
  await memory("docs + model, after answering");
  expect(workerErrors, "the model worker did not abort").toEqual([]);
  expect(d.errors).toEqual([]);
});

// ---- two tabs over the swarm: waits for lane K (documents over the swarm) to merge ---------------

test("10 two tabs over the swarm: A asks about B's shared workbook and gets a peer-sourced aggregate; rows are declined", async ({ browser }, testInfo) => {
  test.setTimeout(400_000);
  const fs_ = require("node:fs");
  // B (owner): a swarm page (canned test model, so it bids), the workbook added through the bridge, shared for answers.
  const b = await SwarmPeer.open(browser, "p2", { plan_first: "0", docs_embed: "0" });
  pages.push(b);
  const b64 = fs_.readFileSync(fx("pending-excel", "sales_ledger.xlsx")).toString("base64");
  const id = await b.page.evaluate(async (x) => pocagiDocs.add("sales_ledger.xlsx", Uint8Array.from(atob(x), (c) => c.charCodeAt(0))), b64);
  const end = Date.now() + 120_000;
  while (Date.now() < end) {
    const l = JSON.parse(await b.page.evaluate(() => pocagiDocs.list()));
    if (l.length && l.every((f) => f.stage === "ready")) break;
    await sleep(300);
  }
  await b.page.evaluate((i) => pocagiDocs.setFlags(i, JSON.stringify({ shareAnswers: true })), id);
  // A (asker): the chat, "Ask the swarm" + "use peers' documents"; it holds no files itself.
  const a = await open(browser, { docs_embed: "0" }, { host: "p1" });
  await a.click(...POS.askSwarm);
  await b.waitSnap((s) => s.peers.some((p) => p.nickname === "chat"), 60_000, "the chat tab joined");
  await sleep(3000);
  await a.click(...POS.askDocs);
  await a.shot(testInfo, "A-toggles");
  await a.ask("what's the West region's revenue", { fresh: false });
  const st = await a.savedState(/1,119,926/, 90_000);
  console.log(`[peer docs] A transcript: ${(/raw:"((?:[^"\\]|\\.)*)"/.exec(st) || [])[1]}`);
  expect(st).toMatch(/From a peer\\?'s shared files/);
  expect(st).toContain("Summary!B13");
  let log = JSON.parse(await b.page.evaluate(() => pocagiDocs.peerLog()));
  console.log(`[peer docs] B log: ${JSON.stringify(log.map((e) => [e.q, e.outcome]))}`);
  expect(log.some((e) => /West/i.test(e.q) && /answer/i.test(e.outcome)), "B logged the answered request").toBe(true);
  // negative: a row-level question is declined by default (B never set allowRows)
  await a.click(...POS.newChat);
  await a.ask("show me the rows for order 12", { fresh: false });
  const t0 = Date.now();
  while (Date.now() - t0 < 60_000) {
    log = JSON.parse(await b.page.evaluate(() => pocagiDocs.peerLog()));
    if (log.some((e) => /order 12/i.test(e.q))) break;
    await sleep(500);
  }
  const rowEntry = log.find((e) => /order 12/i.test(e.q));
  console.log(`[peer docs] row question: ${JSON.stringify(rowEntry)}`);
  expect(rowEntry, "B saw the row question").toBeTruthy();
  expect(rowEntry.outcome, "and declined it").toMatch(/^refused/);
  await sleep(2000);
  await a.shot(testInfo, "A-row-question");
});
