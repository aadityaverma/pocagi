# src/docs: chat with spreadsheets and documents

Plan: `~/wf/PLAN-docs-chat-2026-12-18.md`. The data contract is `model/types.js`; only the orchestrator edits it.

| Folder | Lane | Exports (Wave 1) |
|---|---|---|
| `model/` | orchestrator (A may add helpers in `model/tables.js`) | types, `LIMITS`, `ParseError`, `contentId`, A1 helpers |
| `ingest/xlsx.js` | A | `parseWorkbook(bytes, name) → Promise<ParsedFile>` (xlsx, xlsm, xls, csv) |
| `ingest/docx.js`, `ingest/pdf.js`, `ingest/zip_guard.js` | B | `parseDocx(bytes, name)`, `parsePdf(bytes, name)` → `Promise<ParsedFile>`; `checkZip(bytes)` (also used by A) |
| `ingest/ocr.js`, `ocr_worker.js` | C | `ocrPdfPages(bytes, pages, {onProgress, signal})`, `ocrImage(bytes, name, {onProgress, signal})` → OCR `Block`s / `ParsedFile` |
| `formula/` | D | `buildGraph(workbook)`, `recalc(graph)`, `whatIf(graph, {set, watch})`, `matchReport(graph)` |
| `store/` | F | `openStore()`, `put(parsed, originalBytes?)`, `get(id)`, `list()`, `remove(id)`, `estimate()` |
| `test/fixtures/docs/`, `scripts/make_doc_fixtures.mjs`, `src/ui/eval/docs_*.js` | E | fixture files and `docs_questions.json` |

Rules for every lane:
- Plain JSON in and out (see `model/types.js`); no DOM in parsers, so they run in a worker and in Node tests.
- Don't edit `package.json`; every Wave 1 dependency is already installed. Ask the orchestrator if you need another.
- Tests go in `test/docs_<lane>_*.test.js` and run with `npm test` (Node 20, `node --test`).
