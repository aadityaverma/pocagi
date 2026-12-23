// Wave 2 contract: the `globalThis.pocagiDocs` bridge the egui app (Rust)
// calls, and the Query / Result / Resolution shapes shared by the query
// engine (lane G), the docs worker (lane H) and the chat flow (lane J).
//
// Every method returns a Promise. Arguments and results cross the Rust/JS
// boundary as JSON strings (Rust uses serde), except `add`, which takes the
// file bytes as a Uint8Array. Errors reject with an Error whose message is
// shown to the user. Only the orchestrator edits this file and its Rust twin
// `crates/egui_demo_app/src/apps/docs_bridge.rs` (egui repo).
//
//   ready()                 -> "true" once the worker is up (starts it lazily)
//   add(name, bytes)        -> id               parse in the worker, store, index
//   pickFiles()             -> JSON string[]    opens the browser file picker, adds each pick, returns ids
//   list()                  -> JSON FileStatus[]
//   remove(id)              -> ""
//   setFlags(id, flagsJson) -> JSON Flags       {enabled?, shareAnswers?, shareName?, allowRows?, allowWhatIf?, columns?}
//                              shareAnswers: "Answer peers from this file" (consent; off by default; nothing is
//                              visible to peer questions without it). shareName: the file name may appear in a
//                              peer's citations (else "a shared file"). allowRows: peers may get raw rows, at most
//                              20 (default: aggregates only). allowWhatIf: peers may ask what-if questions.
//                              columns: string[] allowlist; when non-empty only these columns may appear in a
//                              peer answer, filter, sort key, group key or aggregate (default empty = no limit
//                              beyond the aggregate rules). allowRows/allowWhatIf/columns default off/empty.
//   preview(json)           -> JSON Preview     {id, sheet?, range?, page?, name?, block?}
//                              name: a defined name (grid opens there, `highlight` set);
//                              block: a Block.id (opens the page holding it)
//   cards(json)             -> JSON Card[]      {files?: id[]}; schema cards for prompts
//   search(json)            -> JSON SearchResult {q, files?: id[], k?: number}
//   resolve(json)           -> JSON Resolution  {q, files?: id[]}
//   run(json)               -> JSON Result      a Query
//   answerPeer(json)        -> JSON PeerAnswer  {q, from}: a peer's question, answered HERE under the owner's policy
//                              (see peer.js). Only files with flags.shareAnswers are considered; code only, no model.
//                              Returns {answer, citations:[{name, ref?, page?, section?}], refused?, reason?}.
//                              Never returns an id or a raw row unless allowRows; name is "a shared file" unless
//                              shareName. Rate-limited per `from` (6/min, 60/day, persisted).
//   audit(id)               -> JSON {findings: Finding[]}   spreadsheet audit (formula/audit.js). Finding = {check, severity:
//                              "info"|"warning"|"error", sheet, cells: string[] (A1, at most 50), message, evidence}; check is
//                              circular | external-link | ref-error | hard-coded | pattern-break | total-range | hidden | truncated.
//                              The findings are also added to the file's issues (FileStatus.issueList, issues counts), in front.
//   shareBuild(json)        -> JSON {ok, errors, envelope, preview, removed, token}  {question, queries: Query[], options?} a redacted
//                              pocagi.share/v1 preview (share/redact.js); only src/share_bridge.js calls it. shareCommit(token) -> JSON bool
//                              records the released row sets in the overlap history (on Publish only).
//   circleValue(json)       -> JSON {answered, value?}  {column, stat: count|sum|mean, filter?}: this member's number for a benchmarking
//                              circle question, from files with shareAnswers whose allowlist names the column (circle_local.js).
//   peerLog()               -> JSON PeerLogEntry[]  newest first, last 500: {at, from, q, files, outcome}
//
// Only files with flags.enabled take part in cards/search/resolve (all files
// are enabled by default when added in chat; the swarm switch is separate).

/** Bumped when any shape below changes. */
export const API_VERSION = 1;

/**
 * @typedef {"queued"|"parsing"|"ocr"|"indexing"|"embedding"|"ready"|"error"} Stage
 *
 * @typedef {Object} FileStatus
 * @property {string} id
 * @property {string} name
 * @property {import("./model/types.js").FileKind} kind
 * @property {number} size
 * @property {Stage} stage
 * @property {number} progress        0..1 within the current stage
 * @property {string} [detail]        e.g. "OCR page 3 of 12", "embedding 400/1500"
 * @property {{info:number, warning:number, error:number}} issues
 * @property {import("./model/types.js").ParseIssue[]} [issueList] first 20, for the panel
 * @property {{enabled:boolean, shareAnswers:boolean, shareName:boolean, allowRows:boolean, allowWhatIf:boolean, columns:string[]}} flags
 * @property {{sheets:number, tables:number, formulas:number, matchRate:number|null, columns:string[]}} [workbook]
 *   columns: distinct column names across the tables (at most 100), for the peer column allowlist picker
 *   matchRate: formula engine's agreement with Excel's cached values (0..1), null if no formulas
 * @property {{pages?:number, blocks:number, ocrPages?:number}} [document]
 * @property {boolean} semantic       true once embeddings are ready (search is BM25-only before)
 *
 * @typedef {Object} Preview
 * @property {"grid"|"text"} kind
 * @property {string} [sheet]
 * @property {string} [range]          the range actually returned (capped at 200 rows x 30 cols)
 * @property {{a:string, v:(number|string|boolean|null), w?:string, f?:string, t:string}[][]} [grid]
 * @property {string[]} [sheets]       all sheet names, for the panel's sheet picker
 * @property {string} [highlight]     cells to highlight when the request gave a `name`, e.g. "B2"
 * @property {number} [page]
 * @property {number} [pages]
 * @property {{id:string, kind:string, text:string, source?:string, confidence?:number}[]} [blocks]
 *   source: the block's heading path joined with " > "; confidence (0..100) marks OCR text
 *
 * @typedef {Object} Card                A compact, prompt-ready description of one table or document.
 * @property {string} file              file id
 * @property {string} name              file name
 * @property {string} [table]           Table.id for workbook cards
 * @property {string} text              what goes in the prompt (<= ~600 chars)
 *
 * @typedef {Object} Passage
 * @property {string} file
 * @property {string} name
 * @property {string} block             Block.id, or Table.id for a card hit
 * @property {string} text
 * @property {import("./model/types.js").Provenance} prov
 * @property {number} score             fused score, higher is better
 * @property {{bm25?:number, semantic?:number}} [parts]
 *
 * @typedef {Object} SearchResult
 * @property {Passage[]} passages
 * @property {Card[]} cards             the tables most relevant to q
 * @property {boolean} semantic         whether embeddings took part
 */

/**
 * Queries. `file` is a file id. `ref` is "Sheet!A1", "Sheet!A1:B9" or a defined name.
 *
 * @typedef {"="|"!="|">"|">="|"<"|"<="|"contains"|"in"|"between"} Op
 * @typedef {"sum"|"avg"|"count"|"min"|"max"|"count_distinct"|"median"} AggFn
 *
 * @typedef {Object} TableQuery
 * @property {"table"} kind
 * @property {string} file
 * @property {string} table             Table.id
 * @property {{col:string, op:Op, value:(string|number|boolean|Array)}[]} [filter]
 * @property {string[]} [group_by]
 * @property {{fn:AggFn, col?:string}[]} [agg]   col omitted only for count
 * @property {{by:string, desc?:boolean}} [sort] by: a column name or "<fn>(<col>)"
 * @property {number} [limit]           default 20, max 200
 *
 * @typedef {{kind:"cell", file:string, ref:string}} CellQuery
 * @typedef {{kind:"explain", file:string, ref:string}} ExplainQuery
 * @typedef {{kind:"whatif", file:string, set:Object<string,(number|string|boolean)>, watch:string[]}} WhatIfQuery
 * @typedef {{kind:"search", q:string, files?:string[]}} SearchQuery
 * @typedef {TableQuery|CellQuery|ExplainQuery|WhatIfQuery|SearchQuery} Query
 *
 * @typedef {Object} Source             what a citation chip points at
 * @property {string} file
 * @property {string} name
 * @property {string} [ref]             "Sheet!B2:B40"
 * @property {number} [page]
 * @property {string} [section]         heading path joined with " > "
 * @property {string} [block]
 *
 * @typedef {Object} Result
 * @property {Query["kind"]} kind
 * @property {{name:string, type:string, unit?:string}[]} columns
 * @property {(number|string|boolean|null)[][]} rows   at most 200; the model sees at most 20
 * @property {number} totalRows
 * @property {Source[]} sources
 * @property {string} [summary]         plain-language facts computed by code, e.g.
 *                                      "Summary!C7 = 1,23,456 (=SUM(B2:B9)); 8 precedents"
 * @property {{before:Object, after:Object, changed:Object[], cannotRecalc:Object[]}} [whatif]
 * @property {Object} [explain]         the formula engine's explain() tree
 * @property {Passage[]} [passages]     for kind "search"
 * @property {string[]} notes           caveats to show: unsupported functions, truncation, low OCR confidence
 * @property {string} [error]           set instead of rows when the query can't run
 *
 * @typedef {Object} Candidate
 * @property {Query} query
 * @property {number} score             0..1
 * @property {string} why               short, for debugging and the model's choice prompt
 *
 * @typedef {Object} Resolution
 * @property {"doc"|"data"|"cell"|"whatif"} route   what kind of question rules think this is
 * @property {Candidate[]} candidates   best first, at most 4
 * @property {boolean} decided          true: run candidates[0] without asking the model
 * @property {string} [ask]             when nothing fits: a clarifying question for the user
 */
