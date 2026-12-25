// The documents worker (lane H). Owns the IndexedDB store, the parsers, the formula graph cache and the search
// index. `createDocsWorker(deps)` holds all the logic and is driven directly by the Node tests; the bottom of the
// file wires it to `self.onmessage` when this module runs as a Worker.
//
// Pipeline per file: queued -> parsing -> (ocr) -> indexing -> embedding -> ready, or error.
//   - Files go through parse/OCR/index one at a time; embedding runs on its own queue in the background, so a
//     file is searchable (BM25) from the end of `indexing` and the next file can start parsing meanwhile.
//   - Every parser, the formula engine, the query engine and transformers.js are imported on first use.
//
// Messages (worker side): in {id, method, args:[...]}, out {id, ok:true, result} | {id, ok:false, error}.
// Methods mirror api.js but take and return plain objects; client.js does the JSON.
import { LIMITS, MODEL_VERSION, ParseError, contentId, colLetters, parseA1 } from "./model/types.js";
import { openStore } from "./store/index.js";
import { flagsOf, cleanColumns } from "./store/store.js";
import { createPeer } from "./peer.js";
import { sniff } from "./ingest/sniff.js";
import { unitsFor, unitsSignature } from "./search/chunk.js";
import { SearchIndex } from "./search/hybrid.js";
import { packVectors } from "./search/embed.js";
import { cpuRuntimePaths } from "../pipeline_options.js";

export const PREVIEW_MAX_ROWS = 200;
export const PREVIEW_MAX_COLS = 30;
const DOC_PREVIEW_BLOCKS = 100; // blocks per "page" of a document that has no real pages (docx, text)

const IS_NODE = typeof process !== "undefined" && !!process.versions?.node;
const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
const tick = () => new Promise((r) => setTimeout(r, 0));

const defaultParsers = {
  xlsx: (b, n) => import("./ingest/xlsx.js").then((m) => m.parseWorkbook(b, n)),
  docx: (b, n) => import("./ingest/docx.js").then((m) => m.parseDocx(b, n)),
  pdf: (b, n) => import("./ingest/pdf.js").then((m) => m.parsePdf(b, n)),
  text: (b, n) => import("./ingest/text.js").then((m) => m.parseText(b, n)),
};

/** OCR through the module worker `ocr_worker.js` next to this one; it is started per job and terminated after. */
export function createOcrClient({ makeWorker }) {
  let current = null;
  const run = (msg, onProgress, transfer) => new Promise((resolve, reject) => {
    const w = makeWorker();
    const id = Math.random().toString(36).slice(2);
    current = { w, reject };
    const done = () => { try { w.terminate(); } catch {} if (current && current.w === w) current = null; };
    w.onmessage = (e) => {
      const m = e.data;
      if (m.id !== id) return;
      if (m.type === "progress") onProgress?.(m);
      else if (m.type === "result") { done(); resolve(m); }
      else if (m.type === "error") { done(); reject(Object.assign(new Error(m.message), { cancelled: !!m.cancelled })); }
    };
    w.onerror = (e) => { done(); reject(new Error(e?.message || "OCR worker failed")); };
    w.postMessage({ ...msg, id }, transfer);
  });
  return {
    async pdf(bytes, pages, { onProgress } = {}) {
      const copy = bytes.slice(); // the OCR worker takes its own copy; ours is still needed for the store
      const r = await run({ type: "ocr_pdf", bytes: copy, pages }, onProgress, [copy.buffer]);
      return { blocks: r.blocks, issues: r.issues || [] };
    },
    async image(bytes, name, { onProgress } = {}) {
      const copy = bytes.slice();
      const r = await run({ type: "ocr_image", bytes: copy, name }, onProgress, [copy.buffer]);
      return r.parsed;
    },
    cancel() {
      if (!current) return;
      const { w, reject } = current;
      current = null;
      try { w.terminate(); } catch {}
      reject(Object.assign(new Error("OCR cancelled"), { cancelled: true }));
    },
  };
}

/** Insert OCR blocks into a PDF's blocks in page order; returns a new ParsedFile. */
export function mergeOcr(parsed, ocrBlocks, ocrIssues = []) {
  const blocks = [...parsed.doc.blocks, ...ocrBlocks];
  const order = new Map(blocks.map((b, i) => [b, i]));
  blocks.sort((a, b) => ((a.prov.page ?? 0) - (b.prov.page ?? 0)) || order.get(a) - order.get(b));
  const read = new Set(ocrBlocks.map((b) => b.prov.page));
  const remaining = (parsed.doc.pagesWithoutText || []).filter((p) => !read.has(p));
  const issues = [...parsed.issues, ...ocrIssues];
  if (read.size) issues.push({ level: "info", message: `${read.size} scanned page${read.size === 1 ? "" : "s"} read with OCR.` });
  return { ...parsed, doc: { ...parsed.doc, blocks, pagesWithoutText: remaining }, issues };
}

function countIssues(issues) {
  const c = { info: 0, warning: 0, error: 0 };
  for (const i of issues) if (i.level in c) c[i.level]++;
  return c;
}

function summarize(parsed) {
  const out = {};
  if (parsed.workbook) {
    let tables = 0, formulas = 0;
    const columns = [];
    for (const s of parsed.workbook.sheets) {
      tables += s.tables.length;
      for (const t of s.tables) for (const c of t.columns || []) if (c.name && !columns.includes(c.name) && columns.length < 100) columns.push(c.name);
      for (const c of s.cells) if (c.f) formulas++;
    }
    out.workbook = { sheets: parsed.workbook.sheets.length, tables, formulas, matchRate: null, columns };
  }
  if (parsed.doc) {
    const ocrPages = new Set(parsed.doc.blocks.filter((b) => b.prov.source === "ocr").map((b) => b.prov.page ?? 1));
    out.document = { ...(parsed.doc.pages ? { pages: parsed.doc.pages } : {}), blocks: parsed.doc.blocks.length, ...(ocrPages.size ? { ocrPages: ocrPages.size } : {}) };
  }
  return out;
}

/** Reject with a ParseError when an async step takes longer than `ms` (it cannot stop synchronous code, but it frees the queue). */
export function withTimeout(promise, ms, what = "reading this file") {
  let timer;
  const limit = new Promise((_, rej) => { timer = setTimeout(() => rej(new ParseError(`Gave up ${what} after ${Math.round(ms / 1000)} seconds.`, "timeout")), ms); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

/** A file name safe to show and to put in prompts: no control or bidi characters, at most 120 characters (extension kept). */
export function cleanName(name) {
  let n = String(name ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g, "").replace(/^.*[\\/]/, "").trim();
  if (n.length > 120) {
    const ext = (/(\.[A-Za-z0-9]{1,8})$/.exec(n) || [""])[0];
    n = n.slice(0, 119 - ext.length) + "\u2026" + ext;
  }
  return n || "file";
}

const fileError = (e) => (e instanceof ParseError || e?.name === "StoreError" ? e.message : `This file could not be read: ${e && e.message ? e.message : e}`);

/**
 * @param {object} [deps] all optional; defaults are for the browser worker (Node tests inject fakes)
 * @param {Function} [deps.openStore]    () => Promise<store>
 * @param {object}   [deps.parsers]      {xlsx, docx, pdf, text}: (bytes, name) => Promise<ParsedFile>
 * @param {object}   [deps.ocr]          {pdf(bytes, pages, {onProgress}) -> {blocks, issues}, image(bytes, name, {onProgress}) -> ParsedFile, cancel()}
 * @param {object|null} [deps.embedder]  see search/embed.js; null disables semantic search
 * @param {Function} [deps.loadQuery]    () => Promise<{resolve, run, cardsFor}> (lane G)
 * @param {Function} [deps.loadFormula]  () => Promise<{buildGraph, matchReport}> (lane D)
 */
export function createDocsWorker(deps = {}) {
  const parsers = { ...defaultParsers, ...(deps.parsers || {}) };
  const embedder = deps.embedder ?? null;
  const ocr = deps.ocr || null;
  const loadQuery = deps.loadQuery || (() => import("./query/index.js"));
  const loadFormula = deps.loadFormula || (() => import("./formula/index.js"));
  const index = new SearchIndex({ embedder, queryTimeoutMs: deps.queryTimeoutMs });

  /** id -> {status, bytes, parsed, units, job:{cancelled}, isNew, addedAt} */
  const files = new Map();
  const graphs = new Map();
  let store = null;
  let initP = null;
  let pipeline = Promise.resolve();
  let embedChain = Promise.resolve();
  let queryMod = null;
  let order = 0;
  let commitSeq = 0;
  const shareCommits = new Map(); // token -> overlap-history commits of a built share

  const getQuery = async () => (queryMod ||= await loadQuery());

  const peer = createPeer({
    kv: { get: async (k) => (await ensureStore()).kvGet(k), put: async (k, v) => (await ensureStore()).kvPut(k, v) },
    now: deps.now,
    getQuery,
    graphOf: (id) => graphs.get(id),
    // only files the owner switched "Answer peers" on for; nothing else is visible to peer.js
    shared: () => [...files.values()]
      .filter((e) => e.parsed && e.status.flags.shareAnswers && e.status.stage !== "error")
      .map((e) => ({ id: e.status.id, name: e.status.name, parsed: e.parsed, flags: { ...e.status.flags } })),
    search: (q, ids, k) => index.search(q, { files: ids, k }),
  });
  const ensureStore = async () => { await init(); return store; };

  function newStatus(id, name, kind, size, flags) {
    return {
      id, name, kind, size, stage: "queued", progress: 0,
      issues: { info: 0, warning: 0, error: 0 }, issueList: [],
      flags: { enabled: true, shareAnswers: false, shareName: false, allowRows: false, allowWhatIf: false, columns: [], ...flags },
      semantic: false,
    };
  }
  function setStage(e, stage, progress = 0, detail) {
    const s = e.status;
    s.stage = stage;
    s.progress = progress;
    if (detail === undefined) delete s.detail; else s.detail = detail;
  }
  function setIssues(e, issues) {
    // audit findings survive the re-sets done by the pipeline: they are put in front (the panel shows the first 20)
    e.baseIssues = issues;
    if (e.auditIssues) issues = [...e.auditIssues, ...issues];
    e.status.issues = countIssues(issues);
    e.status.issueList = issues.slice(0, 20);
  }
  const timing = (e) => (e.status.timing ||= {});

  async function init() {
    initP ||= (async () => {
      store = await (deps.openStore ? deps.openStore() : openStore());
      for (const meta of await store.list()) {
        if (files.has(meta.id)) continue;
        const e = { status: newStatus(meta.id, meta.name, meta.kind, meta.size, flagsOf(meta)), parsed: null, bytes: null, job: { cancelled: false }, isNew: false, addedAt: ++order };
        files.set(meta.id, e);
        if (meta.version < MODEL_VERSION && meta.hasOriginal) {
          e.bytes = await store.getOriginal(meta.id);
          if (e.bytes) { enqueue(e); continue; }
        }
        const parsed = await store.get(meta.id);
        if (!parsed) { files.delete(meta.id); continue; }
        await indexFile(e, parsed, { persist: false });
        queueEmbedding(e);
      }
    })();
    return initP;
  }

  const enqueue = (e) => {
    pipeline = pipeline.then(() => runPipeline(e)).catch(() => {});
  };

  async function runPipeline(e) {
    const { status } = e;
    if (e.job.cancelled) return;
    try {
      const name = status.name;
      const bytes = e.bytes;
      const kindInfo = sniff(bytes, name);
      if (!kindInfo.parser) throw new ParseError("This file type is not supported. Add Excel, CSV, Word, PDF, image or text files.", "unsupported");
      let parsed;
      let t0 = now();
      if (kindInfo.parser === "image") {
        if (!ocr) throw new ParseError("Reading images needs OCR, which is not available here.", "unsupported");
        setStage(e, "ocr", 0, "OCR starting");
        parsed = await ocr.image(bytes, name, { onProgress: (p) => setStage(e, "ocr", p.fraction ?? 0, "OCR page 1 of 1") });
        timing(e).ocrMs = Math.round(now() - t0);
      } else {
        setStage(e, "parsing", 0, "Reading file");
        parsed = await withTimeout(parsers[kindInfo.parser](bytes, name), deps.parseTimeoutMs ?? LIMITS.parseTimeoutMs);
        timing(e).parseMs = Math.round(now() - t0);
        status.kind = parsed.kind;
        const pages = parsed.kind === "pdf" ? parsed.doc?.pagesWithoutText || [] : [];
        if (pages.length && ocr) {
          if (e.job.cancelled) return;
          t0 = now();
          setStage(e, "ocr", 0, `OCR page 1 of ${pages.length}`);
          try {
            const r = await ocr.pdf(bytes, pages, {
              onProgress: (p) => {
                const total = p.pages || pages.length;
                setStage(e, "ocr", p.fraction ?? 0, `OCR page ${Math.min(total, Math.floor((p.fraction ?? 0) * total) + 1)} of ${total}`);
              },
            });
            parsed = mergeOcr(parsed, r.blocks, r.issues);
          } catch (err) {
            if (e.job.cancelled || err.cancelled) return;
            parsed = { ...parsed, issues: [...parsed.issues, { level: "warning", message: `${pages.length} scanned page${pages.length === 1 ? "" : "s"} could not be read: ${err.message}` }] };
          }
          timing(e).ocrMs = Math.round(now() - t0);
        } else if (pages.length) {
          parsed = { ...parsed, issues: [...parsed.issues, { level: "warning", message: `${pages.length} page${pages.length === 1 ? "" : "s"} have no text and OCR is not available.` }] };
        }
      }
      if (e.job.cancelled) return;
      parsed = { ...parsed, id: status.id };
      await indexFile(e, parsed, { persist: true });
      if (e.job.cancelled) return;
      queueEmbedding(e);
    } catch (err) {
      if (e.job.cancelled || err.cancelled) return;
      setStage(e, "error", 0, undefined);
      const issue = { level: "error", message: fileError(err) };
      setIssues(e, [issue]);
      e.bytes = null;
    }
  }

  async function indexFile(e, parsed, { persist }) {
    const { status } = e;
    setStage(e, "indexing", 0, "Building search index");
    const t0 = now();
    if (persist) {
      await store.put(parsed, e.bytes);
      await store.setFlags(parsed.id, status.flags);
    }
    let cards = [];
    if (parsed.workbook) {
      try { cards = ((await getQuery()).cardsFor(parsed) || []).map((c) => ({ file: parsed.id, name: parsed.name, ...c })); } catch { cards = []; }
    }
    const units = unitsFor(parsed, cards);
    index.setUnits(parsed.id, units);
    e.parsed = parsed;
    e.units = units;
    e.bytes = null; // the original lives in the store now
    status.kind = parsed.kind;
    Object.assign(status, summarize(parsed));
    setIssues(e, parsed.issues);
    if (status.workbook && status.workbook.formulas > 0) {
      try {
        const f = await loadFormula();
        const g = f.buildGraph(parsed.workbook);
        graphs.set(parsed.id, g);
        // A workbook written by a tool that doesn't calculate (or never opened in
        // Excel) has no saved values: there is nothing to compare, not a 0% match.
        let formulaCells = 0, unsaved = 0;
        for (const sh of parsed.workbook.sheets) for (const c of sh.cells) {
          if (!c.f) continue;
          formulaCells++;
          if (c.v == null || c.v === "" || (c.t === "error" && c.v === "#ERROR!")) unsaved++;
        }
        if (formulaCells && unsaved / formulaCells >= 0.5) {
          status.workbook.matchRate = null;
          setIssues(e, [...parsed.issues, { level: "info", message: `${unsaved} of ${formulaCells} formulas have no saved values (the file wasn't last saved by Excel), so answers use values calculated here.` }]);
        } else {
          const rep = f.matchReport(g);
          if (rep.budgetExceeded) {
            status.workbook.matchRate = null;
            setIssues(e, [...parsed.issues, { level: "warning", message: "This workbook is too large to recalculate fully; some formulas keep the values saved in the file." }]);
          } else status.workbook.matchRate = rep.matchRate;
        }
      } catch (err) {
        setIssues(e, [...parsed.issues, { level: "warning", message: `Formulas could not be recalculated: ${err.message}` }]);
      }
    }
    timing(e).indexMs = Math.round(now() - t0);
    timing(e).units = units.length;
    if (!embedder || !units.length) setStage(e, "ready", 1);
  }

  function queueEmbedding(e) {
    if (!embedder || !e.parsed || !e.units.length || e.job.cancelled) return;
    setStage(e, "embedding", 0, "waiting to build semantic search");
    embedChain = embedChain.then(() => embedFile(e)).catch(() => {});
  }

  async function embedFile(e) {
    const { status } = e;
    if (e.job.cancelled || !files.has(status.id) || files.get(status.id) !== e) return;
    const units = e.units;
    const sig = unitsSignature(units);
    try {
      const prev = await store.getVectors(status.id);
      if (prev && prev.model === embedder.model && prev.sig === sig && index.setVectors(status.id, prev)) {
        status.semantic = true;
        setStage(e, "ready", 1);
        return;
      }
      setStage(e, "embedding", 0, embedder.loaded ? `embedding 0/${units.length}` : "loading the search model");
      const t0 = now();
      const tl = now();
      await embedder.load();
      timing(e).embedLoadMs = Math.round(now() - tl);
      const vecs = [];
      const step = embedder.batch || 16;
      for (let i = 0; i < units.length; i += step) {
        if (e.job.cancelled) return;
        const part = await embedder.embed(units.slice(i, i + step).map((u) => u.search));
        vecs.push(...part);
        setStage(e, "embedding", vecs.length / units.length, `embedding ${vecs.length}/${units.length}`);
        await tick();
      }
      if (e.job.cancelled) return;
      const rec = packVectors(vecs, { model: embedder.model, keys: units.map((u) => u.key), sig });
      await store.putVectors(status.id, rec);
      if (e.job.cancelled) { await store.remove(status.id).catch(() => {}); return; }
      index.setVectors(status.id, rec);
      status.semantic = true;
      timing(e).embedMs = Math.round(now() - t0);
      timing(e).embedUnits = units.length;
      setStage(e, "ready", 1);
    } catch (err) {
      if (e.job.cancelled) return;
      setIssues(e, [...(e.parsed?.issues || []), { level: "info", message: `Semantic search is unavailable for this file (${err.message}); keyword search still works.` }]);
      setStage(e, "ready", 1);
    }
  }

  const eligible = (ids) => {
    const want = ids && ids.length ? new Set(ids) : null;
    return [...files.values()].filter((e) => e.parsed && e.status.flags.enabled && e.status.stage !== "error" && (!want || want.has(e.status.id)));
  };

  // ---- preview -------------------------------------------------------------------------------------------

  const cellMaps = new WeakMap();
  function cellMap(sheet) {
    let m = cellMaps.get(sheet);
    if (!m) cellMaps.set(sheet, (m = new Map(sheet.cells.map((c) => [c.a, c]))));
    return m;
  }

  /** Defined name -> {sheet, range} without "$", or null. Sheet-scoped names match too. */
  function resolveDefinedName(parsed, name) {
    const want = String(name).trim().toLowerCase();
    const nm = (parsed.workbook.names || []).find((n) => n.name.toLowerCase() === want);
    if (!nm) return null;
    const m = /^(?:'((?:[^']|'')+)'|([^!]+))!(.+)$/.exec(nm.ref.replace(/\$/g, ""));
    if (!m) return null;
    return { sheet: (m[1] ?? m[2]).replace(/''/g, "'"), range: m[3] };
  }

  function previewGrid(parsed, { sheet: sheetName, range, name }) {
    let highlight;
    if (name && !range) {
      const hit = resolveDefinedName(parsed, name);
      if (hit) {
        sheetName = hit.sheet;
        highlight = hit.range;
        const [from] = hit.range.split(":");
        const a = parseA1(from) || { col: 1, row: 1 };
        const r0 = Math.max(1, a.row - 3);
        range = `A${r0}:${colLetters(Math.min(30, Math.max(12, a.col + 2)))}${r0 + 99}`;
      }
    }
    const out = previewGridAt(parsed, { sheet: sheetName, range });
    return highlight ? { ...out, highlight } : out;
  }

  function previewGridAt(parsed, { sheet: sheetName, range }) {
    const sheets = parsed.workbook.sheets;
    const sheet = sheets.find((s) => s.name === sheetName) || sheets[0];
    if (!sheet) return { kind: "grid", sheets: [], grid: [] };
    const used = (range || sheet.range || "A1:A1").replace(/\$/g, "");
    const [from, to = from] = used.split(":");
    const a = parseA1(from) || { col: 1, row: 1 };
    const b = parseA1(to) || a;
    const r0 = Math.min(a.row, b.row), c0 = Math.min(a.col, b.col);
    const r1 = Math.min(Math.max(a.row, b.row), r0 + PREVIEW_MAX_ROWS - 1);
    const c1 = Math.min(Math.max(a.col, b.col), c0 + PREVIEW_MAX_COLS - 1);
    const cells = cellMap(sheet);
    const grid = [];
    for (let r = r0; r <= r1; r++) {
      const row = [];
      for (let c = c0; c <= c1; c++) {
        const addr = colLetters(c) + r;
        const cell = cells.get(addr);
        if (!cell) { row.push({ a: addr, v: null, t: "empty" }); continue; }
        const o = { a: addr, v: cell.v, t: cell.t };
        if (cell.w != null) o.w = cell.w;
        if (cell.f) o.f = cell.f;
        row.push(o);
      }
      grid.push(row);
    }
    return { kind: "grid", sheet: sheet.name, range: `${colLetters(c0)}${r0}:${colLetters(c1)}${r1}`, sheets: sheets.map((s) => s.name), grid };
  }

  function previewText(parsed, { page, block }) {
    const blocks = parsed.doc.blocks;
    const real = parsed.doc.pages || (parsed.kind === "image" ? 1 : 0);
    if (!page && block) {
      const i = blocks.findIndex((b) => b.id === block);
      if (i >= 0) page = real ? (blocks[i].prov.page ?? 1) : Math.floor(i / DOC_PREVIEW_BLOCKS) + 1;
    }
    let pick, pages, n;
    if (real) {
      pages = real;
      n = Math.min(Math.max(1, page || 1), pages);
      pick = blocks.filter((b) => (b.prov.page ?? 1) === n);
    } else {
      pages = Math.max(1, Math.ceil(blocks.length / DOC_PREVIEW_BLOCKS));
      n = Math.min(Math.max(1, page || 1), pages);
      pick = blocks.slice((n - 1) * DOC_PREVIEW_BLOCKS, n * DOC_PREVIEW_BLOCKS);
    }
    return {
      kind: "text", page: n, pages,
      blocks: pick.map((b) => ({
        id: b.id, kind: b.kind, text: b.text,
        ...(b.prov.headings && b.prov.headings.length ? { source: b.prov.headings.join(" > ") } : {}),
        ...(typeof b.prov.confidence === "number" ? { confidence: b.prov.confidence } : {}),
      })),
    };
  }

  // ---- API -------------------------------------------------------------------------------------------

  /** A ready spreadsheet's graph, the engine and every cell's current value (formulas recalculated: a file may carry no saved values). */
  async function appSheet(id) {
    const e = files.get(id);
    if (!e || !e.parsed) throw new Error("This file is not ready yet.");
    if (!e.parsed.workbook) throw new Error("Only spreadsheets can become apps.");
    const f = await loadFormula();
    let g = graphs.get(id);
    if (!g) { g = f.buildGraph(e.parsed.workbook); graphs.set(id, g); }
    const r = f.recalc(g);
    // a file may carry no saved values (or saved errors): recalculated values replace them, on a copy of the graph
    const vals = new Map([...g.vals, ...(r._vals || [])]);
    return { e, g: { ...g, vals }, f, vals };
  }

  const api = {
    async ready() {
      await init();
      return true;
    },

    async add(name, bytes) {
      name = cleanName(name);
      await init();
      const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      const id = await contentId(u8);
      const prev = files.get(id);
      if (prev && prev.status.stage !== "error") return id;
      const info = sniff(u8, name);
      const kind = info.kind || (/\.(csv|tsv)$/i.test(name) ? "csv" : "text");
      const e = { status: newStatus(id, String(name), kind, u8.length), parsed: null, units: null, bytes: u8, job: { cancelled: false }, isNew: true, addedAt: ++order };
      if (prev) prev.job.cancelled = true;
      files.set(id, e);
      enqueue(e);
      return id;
    },

    async list() {
      await init();
      return [...files.values()].sort((a, b) => a.addedAt - b.addedAt).map((e) => structuredClone(e.status));
    },

    async remove(id) {
      await init();
      const e = files.get(id);
      if (e) {
        e.job.cancelled = true;
        if (e.status.stage === "ocr") ocr?.cancel();
        files.delete(id);
      }
      index.removeFile(id);
      graphs.delete(id);
      await store.remove(id);
      return "";
    },

    async setFlags(id, flags) {
      await init();
      const e = files.get(id);
      if (!e) throw new Error(`No file with id ${id}`);
      for (const k of ["enabled", "shareAnswers", "shareName", "allowRows", "allowWhatIf"]) if (flags && k in flags) e.status.flags[k] = !!flags[k];
      if (flags && "columns" in flags) e.status.flags.columns = cleanColumns(flags.columns);
      if (e.parsed) return store.setFlags(id, e.status.flags);
      return { ...e.status.flags }; // not stored yet; saved with the file
    },

    async preview({ id, sheet, range, page, name, block } = {}) {
      await init();
      const e = files.get(id);
      if (!e || !e.parsed) throw new Error("This file is not ready yet.");
      return e.parsed.workbook ? previewGrid(e.parsed, { sheet, range, name }) : previewText(e.parsed, { page, block });
    },

    async cards({ files: ids } = {}) {
      await init();
      const out = [];
      const q = await getQuery();
      for (const e of eligible(ids)) {
        if (!e.parsed.workbook) continue;
        try { out.push(...q.cardsFor(e.parsed).map((c) => ({ file: e.status.id, name: e.status.name, ...c }))); } catch {}
      }
      return out;
    },

    async search({ q, files: ids, k } = {}) {
      await init();
      if (typeof q !== "string" || !q.trim()) return { passages: [], cards: [], semantic: false };
      const el = eligible(ids).map((e) => e.status.id);
      if (!el.length) return { passages: [], cards: [], semantic: false };
      return index.search(q, { files: el, k: k ?? 6 });
    },

    async resolve({ q, files: ids } = {}) {
      await init();
      const parsed = eligible(ids).map((e) => e.parsed);
      return (await getQuery()).resolve(parsed, q);
    },

    async run(query) {
      await init();
      if (query.kind === "search") {
        const r = await api.search({ q: query.q, files: query.files });
        const sources = r.passages.map((p) => ({
          file: p.file, name: p.name, block: p.block,
          ...(p.prov.page != null ? { page: p.prov.page } : {}),
          ...(p.prov.headings && p.prov.headings.length ? { section: p.prov.headings.join(" > ") } : {}),
        }));
        const notes = [];
        if (r.passages.some((p) => p.prov.source === "ocr" && (p.prov.confidence ?? 100) < 60)) notes.push("Some text came from scanned pages with low OCR confidence.");
        return { kind: "search", columns: [], rows: [], totalRows: r.passages.length, sources, passages: r.passages, notes };
      }
      const el = eligible(query.file ? [query.file] : null);
      if (query.file && !el.length) {
        return { kind: query.kind, columns: [], rows: [], totalRows: 0, sources: [], notes: [], error: "That file is not ready or is switched off." };
      }
      return (await getQuery()).run(eligible().map((e) => e.parsed), query, { graph: (id) => graphs.get(id) });
    },

    /**
     * A peer's question, answered here under the owner's per-file policy (see peer.js). Input {q, from};
     * returns {answer, citations, refused?, reason?}. Never throws for policy reasons.
     */
    async answerPeer(input) {
      await init();
      return peer.answer(input);
    },

    /**
     * A circle question's number from this member's own workbook (circle_local.js). Input {column, stat, filter?};
     * returns {answered, value?}. The same gate as peers' questions applies; a refusal is {answered:false}.
     */
    async circleValue(input) {
      await init();
      const { circleValue } = await import("./circle_local.js");
      const qm = await getQuery();
      const t = Date.now();
      const shared = [...files.values()]
        .filter((e) => e.parsed && e.status.flags.shareAnswers && e.status.stage !== "error")
        .map((e) => ({ id: e.status.id, name: e.status.name, parsed: e.parsed, flags: { ...e.status.flags } }));
      const r = await circleValue(input, { files: shared, qm, graphOf: (id) => graphs.get(id), hist: await peer.shareHist(), t });
      if (r.commit) await peer.shareCommit([r.commit], t);
      return { answered: r.answered, ...(r.answered ? { value: r.value } : {}) };
    },

    /**
     * Build a redacted share preview (share/redact.js, spec A2 section 2) from queries the user's chat ran.
     * Input {question, queries: Query[], options?: {allowRows, allowWhatIf, shareName}, app?}. Returns
     * {ok, errors, envelope (unsigned), preview, removed, token}; `token` stands for the overlap-history commits
     * and is spent by shareCommit when the user publishes. The gate is the peer one; nothing is written here.
     */
    async shareBuild(input) {
      await init();
      const { buildShare } = await import("../share/redact.js");
      const items = [];
      for (const query of Array.isArray(input?.queries) ? input.queries.slice(0, 12) : []) {
        const e = query && typeof query === "object" ? files.get(query.file) : null;
        if (!e || !e.parsed || e.status.stage === "error") return { ok: false, errors: ["That file is not ready, so it cannot be shared."], removed: [] };
        items.push({ query, file: { id: e.status.id, name: e.status.name, parsed: e.parsed, flags: { ...e.status.flags } } });
      }
      if (!items.length) return { ok: false, errors: ["Only answers computed from a spreadsheet can be shared."], removed: [] };
      const ctx = { qm: await getQuery(), graphOf: (id) => graphs.get(id), hist: await peer.shareHist(), t: Date.now() };
      const built = await buildShare({ question: input.question, items, ctx, options: input.options || {}, app: input.app, matchRate: input.matchRate ?? null });
      const { commits, ...rest } = built;
      if (built.ok) {
        const token = `c${++commitSeq}`;
        shareCommits.set(token, commits || []);
        while (shareCommits.size > 20) shareCommits.delete(shareCommits.keys().next().value);
        rest.token = token;
      }
      return rest;
    },

    /** Spend a shareBuild token: record the row sets the share released (call on Publish / export only). */
    async shareCommit(token) {
      await init();
      const commits = shareCommits.get(token);
      if (!commits) return false;
      shareCommits.delete(token);
      await peer.shareCommit(commits);
      return true;
    },

    /** Sheet -> app (lane A4): what-if candidates of a spreadsheet, `{inputs:[{cell,label,value,uses}], outputs:[{cell,label,value}]}`. */
    async appSuggest(id) {
      await init();
      const { g, f, vals } = await appSheet(id);
      const { suggest } = await import("../share/app_export.js");
      void f;
      return suggest(g, { vals });
    },

    /**
     * Sheet -> app (lane A4, spec A2 section 7). Input {file, inputs:[{cell,label,min,max,step}], outputs:[{cell,label}],
     * mode:"live"|"snapshot", approved:[cell], axes:[{cell,from,to,step}], shareName, title, description, dryRun}.
     * Always answers with the preview (the slice, the size estimates, every constant that Live would embed); the
     * unsigned envelope only when nothing is missing and `dryRun` is off. The share gate (peer.js shareGate) must pass
     * for every chosen output and input first.
     */
    async appBuild(input) {
      await init();
      const id = String(input?.file ?? "");
      const { e, g, f, vals } = await appSheet(id);
      const A = await import("../share/app_export.js");
      const { shareGate } = await import("./peer.js");
      const { createFx } = await import("../share/fx_subset.js");
      const mode = input.mode === "snapshot" ? "snapshot" : "live";
      const shareName = !!input.shareName;
      const slice = A.extractSlice(g, { inputs: (input.inputs || []).map((x) => x.cell), outputs: (input.outputs || []).map((x) => x.cell), vals });
      const view = (extra = {}) => ({
        ok: false, errors: [], warnings: slice.warnings, mode,
        slice: { cells: slice.cells.size, functions: slice.functions, inputs: slice.inputs, outputs: slice.outputs, constants: slice.constants, formulas: slice.formulas },
        ...extra,
      });
      if (!slice.ok) return view({ errors: slice.errors });
      // the gate: the same rules a peer or a share goes through
      const file = { id: e.status.id, name: e.status.name, parsed: e.parsed, flags: { ...e.status.flags } };
      const ctx = { qm: await getQuery(), graphOf: (x) => graphs.get(x), hist: await peer.shareHist(), t: Date.now() };
      const flags = { allowRows: false, allowWhatIf: true, shareName, columns: file.flags?.columns || [] };
      const gateErrors = [];
      // an app output is a what-if result (an input changed, an output watched), so it goes through the what-if gate;
      // the cell rule (only aggregates of >= K_MIN rows) would refuse every computed output, constants have their own approval
      const probe = await shareGate({ kind: "whatif", file: id, set: Object.fromEntries(slice.inputs.map((i) => [i, slice.cells.get(i)?.v])), watch: slice.outputs }, file, flags, ctx);
      if (probe.refused) gateErrors.push(probe.reason);
      if (gateErrors.length) return view({ errors: gateErrors });
      const warnings = [...slice.warnings];
      const excel = A.sliceMatchRate(g, slice);
      const engine = A.sliceMatchRate(g, slice, vals);
      const matchRate = excel ?? engine;
      if (matchRate !== null && matchRate < 0.99) warnings.push(`The app's recalculation matches the ${excel === null ? "workbook engine" : "values saved in the file"} for only ${Math.round(matchRate * 100)}% of the formulas.`);
      const axes = (input.axes || []).map((a) => ({ cell: A.normalKey(g, a.cell), from: Number(a.from), to: Number(a.to), step: Number(a.step) }));
      const estimate = { snapshot: A.estimateSnapshot(axes, (input.outputs || []).length), htmlBytes: 0 };
      const liveBytes = JSON.stringify(Object.fromEntries([...slice.cells].map(([k, c]) => [k, c.kind === "formula" ? "=" + c.f : c.v]))).length;
      const base = 14_000 + (input.mode === "live" ? createFx.toString().length : 0);
      estimate.htmlBytes = mode === "live" ? base + liveBytes + 600 : 14_000 + (estimate.snapshot.ok ? Math.round(estimate.snapshot.bytes * 1.1) : 0) + 600;
      const outCells = slice.outputs;
      const spec = {
        mode, shareName, approved: input.approved || [],
        inputs: (input.inputs || []).map((x) => ({ ...x, cell: A.normalKey(g, x.cell), min: Number(x.min), max: Number(x.max), step: Number(x.step) })),
        outputs: (input.outputs || []).map((x) => ({ ...x, cell: A.normalKey(g, x.cell), format: A.safeFormat(g.raw.get(A.normalKey(g, x.cell))?.z) })),
        axes,
      };
      if (mode === "snapshot") {
        const t0 = Date.now();
        spec.deadline = () => Date.now() - t0 > 25_000;
        spec.evalPoint = (pt) => {
          const set = {};
          axes.forEach((a, i) => { set[a.cell] = pt[i]; });
          const r = f.whatIf(g, { set, watch: outCells, top: 0 });
          return outCells.map((c) => (r.after[c]?.t === "number" ? r.after[c].v : null));
        };
      }
      if (input.dryRun || (mode === "snapshot" && !estimate.snapshot.ok)) {
        const needsApproval = slice.constants.filter((c) => !(input.approved || []).includes(c.cell)).map((c) => c.cell); // Snapshot too: a grid can reveal a constant (=B7*B1)
        return view({ errors: mode === "snapshot" && !estimate.snapshot.ok ? [estimate.snapshot.reason] : [], warnings, needsApproval, estimate, matchRate, dryRun: true });
      }
      const built = A.buildAppExport(slice, spec);
      if (!built.ok) return view({ errors: built.errors, warnings, needsApproval: built.needsApproval, estimate, matchRate });
      const env = A.buildAppEnvelope({
        title: input.title || "Calculator", description: input.description || "", appExport: built.appExport, matchRate,
        notes: warnings, app: input.app || { build: "dev", web: "pocagi" },
      });
      if (!env.ok) return view({ errors: env.errors, warnings, estimate, matchRate });
      const labels = [...spec.inputs, ...spec.outputs].map((x) => x.label);
      const leaks = A.leakScanApp(built.appExport, e.parsed.workbook, slice, { shareName, labels });
      if (leaks.length) return view({ errors: leaks.map((l) => `Blocked: ${l.path} contains a value from the sheet outside the app's cells.`), warnings, estimate, matchRate });
      return view({ ok: true, warnings, estimate, matchRate, envelope: env.envelope, jsonBytes: env.jsonBytes, raw: env.raw });
    },

    /** Requests peers made, newest first: [{at, from, q, files, outcome}], at most 500. */
    async peerLog() {
      await init();
      return peer.log();
    },

    /**
     * Audit a workbook (formula/audit.js). Returns {findings}; the findings also become issues on the file
     * (errors and warnings first), replacing the previous audit's.
     */
    async audit(id) {
      await init();
      const e = files.get(id);
      if (!e || !e.parsed) throw new Error("This file is not ready yet.");
      if (!e.parsed.workbook) throw new Error("Only spreadsheets can be audited.");
      const f = await loadFormula();
      let g = graphs.get(id);
      if (!g) { g = f.buildGraph(e.parsed.workbook); graphs.set(id, g); }
      const { audit, findingsToIssues } = await import("./formula/audit.js");
      const findings = audit(g, e.parsed.workbook);
      e.auditIssues = findingsToIssues(findings);
      setIssues(e, e.baseIssues || e.parsed.issues || []);
      return { findings };
    },

    /** Test and diagnostics helper: resolves when no file is parsing or embedding any more. */
    async idle() {
      await init();
      for (;;) {
        const p = pipeline, c = embedChain;
        await Promise.all([p, c]);
        if (p === pipeline && c === embedChain) return;
      }
    },

    /** Progress of the embedding model download, forwarded by the host (see browser wiring below). */
    modelProgress(r) {
      if (r && r.status === "progress") {
        for (const e of files.values()) {
          if (e.status.stage === "embedding" && !embedder?.loaded) e.status.detail = `downloading the search model (${Math.round(r.progress || 0)}%)`;
        }
      }
    },
  };
  return api;
}

// ---- message handling -----------------------------------------------------------------------------

const METHODS = new Set(["ready", "add", "list", "remove", "setFlags", "preview", "cards", "search", "resolve", "run", "answerPeer", "circleValue", "peerLog", "audit", "shareBuild", "shareCommit", "appSuggest", "appBuild"]);

/** Handle one {id, method, args} message; `post` receives the reply. */
export async function handle(core, msg, post) {
  const { id, method, args = [] } = msg || {};
  try {
    if (!METHODS.has(method)) throw new Error(`Unknown method ${method}`);
    post({ id, ok: true, result: await core[method](...args) });
  } catch (e) {
    post({ id, ok: false, error: e && e.message ? e.message : String(e) });
  }
}

// ---- browser wiring (runs only inside a Worker) ---------------------------------------------------

const IS_WORKER = !IS_NODE && typeof self !== "undefined" && typeof WorkerGlobalScope !== "undefined" && self instanceof WorkerGlobalScope;

if (IS_WORKER) {
  let core = null;
  const here = self.location.href;
  const cfg = {};
  const pdfWorker = new URL("pdf.worker.min.mjs" + self.location.search, here).href;
  let pdfjsP = null;
  const browserPdfjs = () => (pdfjsP ||= import("pdfjs-dist/legacy/build/pdf.mjs").then((lib) => {
    lib.GlobalWorkerOptions.workerSrc = pdfWorker;
    return lib;
  }));
  const makeCore = async (config) => {
    const { createTransformersEmbedder } = await import("./search/embed.js");
    const embedder = config.embed === false ? null : createTransformersEmbedder({
      wasmPaths: cpuRuntimePaths(new URL("../", here).href), // web_demo/: build.sh copies ort-wasm-simd-threaded.* there
      onProgress: (r) => core?.modelProgress(r),
      ...(config.embed || {}),
    });
    return createDocsWorker({
      embedder,
      parsers: {
        pdf: async (b, n) => (await import("./ingest/pdf.js")).parsePdf(b, n, { pdfjs: await browserPdfjs() }),
      },
      ocr: createOcrClient({ makeWorker: () => new Worker(new URL("ocr_worker.js" + self.location.search, here), { type: "module" }) }),
    });
  };
  let starting = null;
  self.onmessage = async (e) => {
    const m = e.data;
    if (m && m.method === "configure") {
      Object.assign(cfg, m.args[0] || {});
      self.postMessage({ id: m.id, ok: true, result: true });
      return;
    }
    starting ||= makeCore(cfg).then((c) => (core = c));
    await starting;
    handle(core, m, (r) => self.postMessage(r));
  };
}
