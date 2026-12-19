import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import XLSX from "xlsx";
import { parseA1 } from "../src/docs/model/types.js";
import { parseDocx } from "../src/docs/ingest/docx.js";
import { parsePdf } from "../src/docs/ingest/pdf.js";

const DIR = path.resolve("test/fixtures/docs");
const QF = JSON.parse(fs.readFileSync(path.join(DIR, "docs_questions.json"), "utf8"));
const Q = QF.questions;
const MANIFEST = JSON.parse(fs.readFileSync(path.join(DIR, "manifest.json"), "utf8"));
const fileBytes = (name) => {
  const wb = MANIFEST.workbooks[name];
  return fs.readFileSync(path.join(DIR, wb ? wb.path : name));
};
const squash = (s) => s.replace(/\s+/g, " ").toLowerCase();

test("question set has the planned shape", () => {
  assert.equal(Q.length, 60);
  assert.equal(QF.count, 60);
  const by = (c) => Q.filter((q) => q.category === c).length;
  assert.deepEqual([by("data"), by("cell"), by("whatif"), by("document")], [25, 10, 10, 15]);
  assert.equal(new Set(Q.map((q) => q.id)).size, 60, "unique ids");
  assert.equal(new Set(Q.map((q) => q.question)).size, 60, "unique questions");
  assert.equal(Q.filter((q) => q.gold.kind === "refusal").length, 3);
});

test("every entry is well formed", () => {
  for (const q of Q) {
    assert.match(q.id, /^[a-z0-9.\-]+$/, q.id);
    assert.ok(["data", "cell", "whatif", "document"].includes(q.category), q.id);
    assert.ok(Array.isArray(q.files) && q.files.length >= 1, q.id);
    assert.ok(typeof q.question === "string" && q.question.length > 10, q.id);
    const g = q.gold;
    if (g.kind === "number") {
      assert.ok(Number.isFinite(g.value), q.id);
      assert.ok(["currency", "percent", "count", "number"].includes(g.unit), q.id);
      assert.ok(g.rel_tol >= 0 && g.abs_tol >= 0, q.id);
    } else if (g.kind === "text") {
      assert.ok(g.facts.length > 0 && g.facts.every((f) => Array.isArray(f) && f.length > 0 && f.every((s) => s === s.toLowerCase())), q.id);
    } else assert.equal(g.kind, "refusal", q.id);
    assert.ok(q.source && q.files.includes(q.source.file), q.id + " source file is one of files");
    if (q.category === "whatif") assert.ok(q.source.edit?.sheet && q.source.edit?.cell && q.source.edit.value !== undefined, q.id);
    if (q.category === "cell" || q.category === "whatif") assert.equal(q.gold_pending, QF.excel_recalculated ? undefined : "excel", q.id);
    else assert.equal(q.gold_pending, undefined, q.id);
  }
});

test("every referenced fixture exists, and workbooks are marked honestly", () => {
  for (const q of Q) for (const f of q.files) assert.ok(fileBytes(f).length > 0, `${q.id}: ${f}`);
  for (const [name, w] of Object.entries(MANIFEST.workbooks)) {
    assert.equal(w.excel_recalculated, MANIFEST.excel_recalculated, name);
    assert.equal(w.path.startsWith("pending-excel/"), !MANIFEST.excel_recalculated, name);
  }
  assert.equal(QF.excel_recalculated, MANIFEST.excel_recalculated);
});

const inBounds = (ws, a) => {
  const [x, y = x] = a.split(":");
  const p = parseA1(x), q = parseA1(y);
  if (!p || !q) return false;
  const r = XLSX.utils.decode_range(ws["!ref"]);
  return p.col - 1 >= r.s.c && q.col - 1 <= r.e.c && p.row - 1 >= r.s.r && q.row - 1 <= r.e.r;
};

test("spreadsheet source locations (and what-if edit cells) exist", () => {
  const books = {};
  for (const q of Q) {
    const s = q.source;
    if (!s.sheet) continue;
    const wb = (books[s.file] ??= XLSX.read(fileBytes(s.file), { type: "buffer" }));
    const ws = wb.Sheets[s.sheet];
    assert.ok(ws, `${q.id}: sheet ${s.sheet} in ${s.file}`);
    assert.ok(inBounds(ws, s.range), `${q.id}: range ${s.range} on ${s.sheet}`);
    if (s.edit) {
      assert.ok(wb.Sheets[s.edit.sheet], `${q.id}: edit sheet`);
      assert.ok(wb.Sheets[s.edit.sheet][s.edit.cell], `${q.id}: edit cell ${s.edit.cell} exists`);
    }
    if (MANIFEST.excel_recalculated && q.gold.kind === "number" && (q.category === "cell" || q.category === "data") && /^[A-Z]+\d+$/.test(s.range)) {
      const v = ws[s.range]?.v;
      if (typeof v === "number") {
        const tol = Math.max(q.gold.abs_tol, q.gold.rel_tol * Math.abs(q.gold.value));
        const g = q.gold.unit === "percent" && Math.abs(v) < 1.5 ? q.gold.value / 100 : q.gold.value;
        assert.ok(Math.abs(v - g) <= tol + 1e-9 * Math.abs(g) || Math.abs(v - q.gold.value) <= tol, `${q.id}: Excel value ${v} vs gold ${q.gold.value}`);
      }
    }
  }
});

test("document source locations exist in the files", async () => {
  const cache = {};
  const parsed = async (f) => {
    if (cache[f]) return cache[f];
    const bytes = new Uint8Array(fileBytes(f));
    return (cache[f] = f.endsWith(".docx") ? await parseDocx(bytes, f) : await parsePdf(bytes, f));
  };
  for (const q of Q.filter((x) => x.category === "document")) {
    const s = q.source;
    if (/\.(png)$/.test(s.file)) continue; // image: only OCR can read it (checked by hand, see report)
    const p = await parsed(s.file);
    if (s.file === "scanned_invoice.pdf") {
      assert.equal(p.doc.blocks.length, 0, "scanned PDF has no text layer");
      assert.deepEqual(p.doc.pagesWithoutText, [1]);
      continue;
    }
    if (!s.quote) continue; // unanswerable: nothing to find
    const pages = s.page ? p.doc.blocks.filter((b) => b.prov?.page === s.page) : p.doc.blocks;
    const text = squash(pages.map((b) => b.text).join(" "));
    assert.ok(text.includes(squash(s.quote)), `${q.id}: "${s.quote}" in ${s.file}${s.page ? " p." + s.page : ""}`);
    if (s.section && !/^[\d.]+$/.test(s.section) && s.file.endsWith(".docx")) {
      const heads = new Set(p.doc.blocks.flatMap((b) => b.prov?.headings ?? []).map(squash).concat(p.doc.blocks.filter((b) => b.text).map((b) => squash(b.text.slice(0, 40)))));
      assert.ok([...heads].some((h) => h.includes(squash(s.section))), `${q.id}: section "${s.section}" in ${s.file}`);
    }
  }
});

test("the unanswerable questions really are absent from the documents", async () => {
  for (const [file, words] of [["service_terms.docx", ["ceo", "chief executive"]], ["meeting_notes.docx", ["berlin", "office"]], ["ops_report_q3.pdf", ["marketing"]]]) {
    const bytes = new Uint8Array(fileBytes(file));
    const p = file.endsWith(".docx") ? await parseDocx(bytes, file) : await parsePdf(bytes, file);
    const text = squash(p.doc.blocks.map((b) => b.text).join(" "));
    for (const w of words) assert.ok(!text.includes(w), `${file} must not contain "${w}"`);
  }
});
