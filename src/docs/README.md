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

## Wave 3, lanes K and M2: peers asking about your files (`peer.js`)

`pocagiDocs.answerPeer({q, from, id})` runs a peer's question at the owner and returns only an answer and citations. Code decides everything (resolver, then policy), no model. Rules, all in `peer.js`; the later hardening (lane K's second pass and lane M2) is marked.

| Rule | Where |
|---|---|
| Only files with `shareAnswers` are visible (the worker's `shared()` hands over nothing else); no "has files" signal: nothing shared and nothing relevant give the same reason | `createPeer`, worker `shared` |
| Per-peer rate limit 6/min, 60/day, persisted in the store's kv area; blocked requests are not counted | `admit` |
| Global limits for all peers together: 30/min, 300/day, 200k characters/day (a peer: 20k/day). Every request that passes the cheap checks (sender, length, replay) is counted before any file is touched, whatever its `id` or `from` look like | `admit`, `charge` |
| Replay: a (sender, request id) seen in the last 10 minutes is refused, not counted. Ids are remembered only for admitted requests (junk cannot flush the cache) and are keyed with the sender (one peer cannot burn another's id) (M2) | `replayed`, `remember` |
| Log of every request (`peerLog()`, newest first, last 500). Junk refusals (no sender, bad question, replay, rate limit) merge into one entry with a count `n`, so they cannot push real entries out (M2) | `record` |
| Aggregates by default; a result or group on fewer than 3 rows is dropped; a filtered query must leave at least 3 rows out (tracker defence); min/max/median only for allowlisted columns; min/max/median/count_distinct never on text columns | `answerTable` |
| A group counts as big enough only when it has 3 rows and 3 values that read as numbers for every aggregated column (text cells do not count) (M2) | `answerTable`, runner `groupMeta` |
| Complementary suppression: when any group is hidden, the next smallest groups are hidden too until the hidden part has 3 rows and 3 values per aggregate, so total minus visible groups is never one small group. The hidden part is remembered as an answered set (M2) | `answerTable` |
| Overlap history: per file table, the row sets of every answer (the matched set, each shown group, the hidden part; date-granularity groups too) are remembered and persisted; a new answer whose set differs from a remembered one by 1 or 2 rows is refused, whichever peer asked | `answerTable`, `commitSets` |
| History bounds, fail closed (M2): 400 sets and 200k runs per table, 500 tables, 30 days retention (re-asking a set renews it). When full, an answer that would add a new set is refused (`refused: history full`) until old sets expire; nothing is evicted early, so cheap queries cannot push a set out | `answerTable`, `commitSets`, `purge` |
| Rows only with `allowRows`, at most 20 (`limit` is clamped: NaN, text, negative, huge) | `answerTable`, `clampLimit` |
| `columns` allowlist applies to output, filters, sort keys, group keys, aggregates (column ranges refused). Names are compared exactly after Unicode NFKC and lower-casing, never through the lossy matcher the runner uses (M2) | `checkColumns`, `an` |
| Cells: one cell, and only a derived formula cell or a cell in an allowlisted column; ranges and explain never. A formula is derived when it is built from aggregate functions (SUM, AVERAGE, COUNT, SUMIF, ...) that each read at least 3 filled cells. `=B5`, `=B5+B6`, `MIN/MAX/INDEX/IF/lookups` and aggregates over fewer than 3 cells are raw (M2) | `answerCell`, `derivedFormula` |
| What-if only with `allowWhatIf` | `answerWhatIf` |
| Documents: at most 3 passages of at most 500 chars; workbooks add no passages; at most 30 distinct passages of a file per 24 h across all peers (repeats are free) (M2) | `answerDocs` |
| Citations of an aggregate name the table, not the rows that matched (M2). File name only with `shareName`, else "a shared file" | `label`, `answerTable` |

Counts of 0 are refused like counts of 1 or 2 (same reason text), so "count where Customer = X" is a membership oracle only at the k=3 threshold.

Residual risks: see "Peer path (lane M2)" in `docs/security-review-docs.md` (patient multi-week differencing past the 30-day window, a history that fills and pauses answers for a table, exact sums with no noise, the document walk at 30 passages per file per day).
