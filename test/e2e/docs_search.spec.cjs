// Docs worker browser smoke test (lane H): a minimal page that loads only webllm_bridge.js, then drives
// `pocagiDocs` end to end: add a text PDF, a scanned PDF (OCR), and a workbook; wait for ready; search with a
// paraphrase; check statuses. Uses the real bge-small model unless DOCS_E2E_EMBED=0 (BM25 only).
//
// Run (see test/e2e/run.sh for Playwright resolution; the app wasm is NOT needed):
//   npm run build:js && node scripts/copy_ocr_assets.mjs web_demo/ocr   # plus the ort-wasm-simd-threaded.* copy in build.sh
//   E2E_CHANNEL=chrome PW_PREFIX=$HOME/pocagi-wt/.pw POCAGI_ROOT=$PWD/web_demo E2E_PORT=8795 \
//     bash test/e2e/run.sh test/e2e/docs_search.spec.cjs
const { test, expect } = require("@playwright/test");
const fs = require("node:fs");
const path = require("node:path");

const PORT = process.env.E2E_PORT || 8787;
const FX = path.join(__dirname, "..", "fixtures", "docs");
const REAL_EMBED = process.env.DOCS_E2E_EMBED !== "0";
const ORIGIN = `http://docs.pocagi.com.localhost:${PORT}`;
const HARNESS = `<!doctype html><meta charset=utf-8><title>docs harness</title><script src="webllm_bridge.js?v=t1"></script>`;

test("docs worker: add, OCR, index, embed, search", async ({ browser }) => {
  test.setTimeout(REAL_EMBED ? 280_000 : 120_000);
  const context = await browser.newContext();
  await context.route(`${ORIGIN}/docs_harness.html*`, (r) => r.fulfill({ contentType: "text/html", body: HARNESS, headers: { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" } }));
  const page = await context.newPage();
  const logs = [];
  page.on("console", (m) => logs.push(m.text()));
  page.on("pageerror", (e) => logs.push("PAGEERROR " + e.message));
  await page.goto(`${ORIGIN}/docs_harness.html${REAL_EMBED ? "" : "?docs_embed=0"}`);
  expect(await page.evaluate(() => self.crossOriginIsolated)).toBe(true);
  expect(await page.evaluate(() => typeof pocagiDocs.add)).toBe("function");
  // nothing heavy starts until first use
  expect(await page.evaluate(() => performance.getEntriesByType("resource").some((r) => /docs\/worker/.test(r.name)))).toBe(false);

  const files = [
    ["service_terms.pdf", path.join(FX, "service_terms.pdf")],
    ["scanned_invoice.pdf", path.join(FX, "scanned_invoice.pdf")],
    ["sales.xlsx", path.join(FX, "excel-a", "sales.xlsx")],
  ].map(([name, p]) => ({ name, b64: fs.readFileSync(p).toString("base64") }));

  expect(await page.evaluate(() => pocagiDocs.ready())).toBe("true");
  const t0 = Date.now();
  const ids = await page.evaluate(async (fs_) => {
    const out = [];
    for (const f of fs_) out.push(await pocagiDocs.add(f.name, Uint8Array.from(atob(f.b64), (c) => c.charCodeAt(0))));
    return out;
  }, files);
  expect(ids.length).toBe(3);
  // a throughput probe: 160 distinct ~700-character paragraphs, one chunk each
  const benchId = await page.evaluate(async () => {
    const words = "contract invoice payment delivery warranty supplier customer shipment renewal audit schedule penalty notice quarter budget forecast inventory service support security backup uptime credit liability".split(" ");
    let seed = 7;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const paras = Array.from({ length: 160 }, (_, i) => {
      let t = `Section ${i}. `;
      while (t.length < 700) t += words[Math.floor(rnd() * words.length)] + (rnd() < 0.12 ? ". " : " ");
      return t.trim();
    });
    return pocagiDocs.add("bench.txt", new TextEncoder().encode(paras.join("\n\n")));
  });
  void benchId;

  // poll until every file is ready (or errored), recording which stages were seen
  const seen = {};
  let list = [];
  const deadline = Date.now() + (REAL_EMBED ? 240_000 : 90_000);
  while (Date.now() < deadline) {
    list = JSON.parse(await page.evaluate(() => pocagiDocs.list()));
    for (const f of list) (seen[f.name] ||= new Set()).add(f.stage);
    if (list.length === 4 && list.every((f) => f.stage === "ready" || f.stage === "error")) break;
    await page.waitForTimeout(150);
  }
  const elapsed = Date.now() - t0;
  const byName = Object.fromEntries(list.map((f) => [f.name, f]));
  console.log("statuses:", JSON.stringify(list.map((f) => ({ name: f.name, stage: f.stage, semantic: f.semantic, timing: f.timing, issues: f.issueList, doc: f.document, wb: f.workbook, seen: [...seen[f.name]] }))));
  console.log(`all ready in ${elapsed} ms`);
  const bt = byName["bench.txt"].timing;
  if (REAL_EMBED) console.log(`EMBED SPEED: ${bt.embedUnits} chunks, model load ${bt.embedLoadMs} ms, embedding ${bt.embedMs - bt.embedLoadMs} ms => ${(bt.embedUnits / ((bt.embedMs - bt.embedLoadMs) / 1000)).toFixed(1)} chunks/s (threads: ${await page.evaluate(() => navigator.hardwareConcurrency)} cores)`);
  expect(list.length).toBe(4);
  expect(list.map((f) => f.stage)).toEqual(["ready", "ready", "ready", "ready"]);
  expect(byName["scanned_invoice.pdf"].document.ocrPages).toBeGreaterThanOrEqual(1);
  expect([...seen["scanned_invoice.pdf"]]).toContain("ocr");
  expect(byName["sales.xlsx"].workbook.sheets).toBeGreaterThan(0);
  expect(byName["service_terms.pdf"].flags).toEqual({ enabled: true, shareAnswers: false, shareName: false, allowRows: false, allowWhatIf: false, columns: [] });
  for (const f of list) expect(f.semantic).toBe(REAL_EMBED);

  // OCR text is searchable and cited as OCR
  const inv = JSON.parse(await page.evaluate(() => pocagiDocs.search(JSON.stringify({ q: "what is the total due on the invoice" }))));
  const ocrHit = inv.passages.find((p) => p.name === "scanned_invoice.pdf");
  expect(ocrHit, JSON.stringify(inv.passages.map((p) => [p.name, p.text.slice(0, 40)]))).toBeTruthy();
  expect(ocrHit.prov.source).toBe("ocr");

  // a paraphrase with no shared keywords: "walk away" / "warning period" instead of terminate / notice
  const q = "what warning period applies if we want to walk away from the deal early";
  const res = JSON.parse(await page.evaluate((q_) => pocagiDocs.search(JSON.stringify({ q: q_, k: 3 })), q));
  console.log("paraphrase:", res.semantic, JSON.stringify(res.passages.map((p) => [p.name, (p.prov.headings || []).join(">"), p.parts])));
  expect(res.semantic).toBe(REAL_EMBED);
  if (REAL_EMBED) {
    expect(res.passages.some((p) => /Termination/.test((p.prov.headings || []).join(">")) || /terminate/i.test(p.text))).toBe(true);
  }
  const pv = JSON.parse(await page.evaluate((id) => pocagiDocs.preview(JSON.stringify({ id })), ids[2]));
  expect(pv.kind).toBe("grid");
  expect(pv.grid.length).toBeLessThanOrEqual(200);
  const errs = logs.filter((l) => /PAGEERROR|Uncaught/.test(l));
  expect(errs).toEqual([]);
  await context.close();
});
