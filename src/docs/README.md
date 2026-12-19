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

## Wave 2 (contract: `api.js` here, `apps/docs_bridge.rs` in egui)

| Owns | Lane | Delivers |
|---|---|---|
| `src/docs/query/` | G | `resolve(parsedFiles, q) → Resolution`, `run(parsedFiles, query) → Result` behind a `QueryBackend` interface (JS runner), schema-card builder `cardsFor(parsed)` |
| `src/docs/search/`, `src/docs/worker.js`, `src/docs/client.js`, `src/docs/store/` (v2 upgrade), `build.sh` + `package.json` scripts | H | the docs worker (parse → store → index → embed), `globalThis.pocagiDocs` client per `api.js`, hybrid search, build wiring (bundles, OCR assets) |
| egui `apps/docs_panel.rs`, drop routing in `wrap_app.rs` | I | Documents panel |
| egui `apps/docs_chat.rs`, hooks in `chat_app.rs`; pocagi `src/ui/prompt.js` docs prompts, query-choice grammar in `src/webllm_worker.js` / `src/webllm_bridge.js` | J | the chat flow |

`webllm_bridge.js` is shared: H adds only one import line for `client.js`; J owns the rest of its changes.

## Wave 3, lane K: peers asking about your files (`peer.js`)

`pocagiDocs.answerPeer({q, from})` runs a peer's question at the owner and returns only an answer and citations. Code decides everything (resolver, then policy), no model. Rules, all in `peer.js`:

| Rule | Where |
|---|---|
| Only files with `shareAnswers` are visible (the worker's `shared()` hands over nothing else); no "has files" signal: nothing shared and nothing relevant give the same reason | `createPeer`, worker `shared` |
| Per-peer rate limit 6/min, 60/day, persisted in the store's kv area; blocked requests are not counted | `admit` |
| Aggregates by default; a result or group on fewer than 3 rows is dropped; a filtered query must leave at least 3 rows out (tracker defence); min/max/median only for allowlisted columns | `answerTable` |
| Rows only with `allowRows`, at most 20 | `answerTable` |
| `columns` allowlist applies to output, filters, sort keys, group keys, aggregates (column ranges refused) | `checkColumns` |
| Cells: one formula cell, or a cell in an allowlisted column; ranges and explain never | `answerCell` |
| What-if only with `allowWhatIf` | `answerWhatIf` |
| Documents: at most 3 passages of at most 500 chars; workbooks add no passages | `answerDocs` |
| File name in citations only with `shareName`, else "a shared file" | `label` |
| Log of every request (`peerLog()`, newest first, last 500) | `record` |

Residual risk: summing the visible groups of a grouped answer against an unfiltered total reveals one suppressed group's total (a group under 3 rows).
