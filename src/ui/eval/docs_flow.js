// JS port of the documents turn of the chat (egui `apps/docs_chat.rs`, the sans-IO `DocsRun` machine), for the
// eval. Same steps in the same order: resolve -> (decided: run) | (cards -> model choice -> run) | search ->
// model answer; data results get a model narrative that is dropped if it carries a number the result lacks.
// The Rust file is the source of truth; keep this in step with it (the differences are listed in the report:
// cap_quotes is not ported, and the table / chart nodes are reduced to plain text).
//
// `io` is {resolve({q,files}), cards({files}), run(query), search({q,files,k}), model(kind, input) -> string}.
// Every io call may throw. The prompts and grammar come from the app's own modules via `io.model`.

export const NARRATE_ROWS = 20;
export const SHOWN_ROWS = 50;
export const MAX_PASSAGES = 3;
export const MAX_CITATIONS = 6;
export const NARRATIVE_CHARS = 400;
export const NOT_IN_DOCUMENTS = "I couldn't find that in your documents. Try different words, or check the file is added and switched on.";
const MODEL_NOT_IN_DOCUMENTS = "not in documents";
export const BUDGET_TOKENS = 1584; // Limits::default()

export const passageChars = (budget = BUDGET_TOKENS) => Math.min(3500, Math.max(600, Math.floor(Math.max(0, budget - 350) * 3.2)));

/** Model options per call (ModelKind::options_json). */
export const MODEL_OPTIONS = {
  choice: { grammar: "docs_choice", temperature: 0, maxTokens: 24 },
  answer: { temperature: 0.2, maxTokens: 180 },
  narrate: { temperature: 0.2, maxTokens: 110 },
};

export function parseChoice(text) {
  const lower = String(text).toLowerCase();
  const at = lower.indexOf("choice");
  if (at < 0) return { t: "invalid" };
  const rest = lower.slice(at + 6);
  try {
    const v = JSON.parse(String(text).trim());
    if (typeof v?.choice === "number" && Number.isInteger(v.choice) && v.choice >= 0) return { t: "index", i: v.choice };
    if (typeof v?.choice === "string" && v.choice.toLowerCase() === "none") return { t: "none" };
  } catch { /* fall through to the lenient scan */ }
  if (rest.includes("none")) return { t: "none" };
  const d = /\d/.exec(rest);
  return d ? { t: "index", i: Number(d[0]) } : { t: "invalid" };
}

export function relevantCards(res, cards) {
  const out = [];
  for (const c of res.candidates.slice(0, 4)) {
    const hit = cards.find((k) => (c.query.table ? k.table === c.query.table : c.query.file ? k.file === c.query.file : false));
    if (hit && !out.includes(hit.text)) out.push(hit.text);
    if (out.length === 2) break;
  }
  return out;
}

export function pickPassages(passages, charBudget) {
  const used = [];
  let left = charBudget;
  for (const p0 of passages) {
    if (used.length === MAX_PASSAGES || left < 150 || !String(p0.text).trim()) continue;
    const max = Math.min(left, 1400);
    const p = { ...p0 };
    const chars = [...p.text];
    if (chars.length > max) p.text = chars.slice(0, max).join("") + "\u2026";
    left = Math.max(0, left - [...p.text].length);
    used.push(p);
  }
  return used;
}

const headingPath = (prov) => {
  const h = (prov?.headings ?? []).filter((x) => typeof x === "string");
  return h.length ? h.join(" > ") : null;
};
export const location = (p) => [p.prov?.page != null ? `p. ${p.prov.page}` : null, headingPath(p.prov)].filter(Boolean).join(" \u00b7 ");
const passageSource = (p) => ({ file: p.file, name: p.name, ref: null, page: p.prov?.page ?? null, section: headingPath(p.prov), block: p.block });

function dedupe(sources, cap) {
  const out = [];
  for (const s of sources) {
    if (!out.some((o) => o.file === s.file && (o.ref ?? null) === (s.ref ?? null) && (o.page ?? null) === (s.page ?? null) && (o.section ?? null) === (s.section ?? null))) out.push(s);
    if (out.length === cap) break;
  }
  return out;
}

export function fmtCell(v) {
  if (v === null || v === undefined) return "";
  if (typeof v === "number") {
    if (Number.isInteger(v) && Math.abs(v) < 1e15) return String(v);
    return v.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
  }
  return String(v);
}

export function limitSentences(text, n) {
  const chars = [...text];
  let seen = 0, end = chars.length;
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    const digitDot = c === "." && i > 0 && /\d/.test(chars[i - 1]) && /\d/.test(chars[i + 1] ?? "");
    if (".!?".includes(c) && !digitDot && (chars[i + 1] === undefined || /\s/.test(chars[i + 1]))) {
      if (++seen === n) { end = i + 1; break; }
    }
  }
  return chars.slice(0, end).join("").split("").slice(0, NARRATIVE_CHARS).join("").trim();
}

export function numbersIn(text) {
  const chars = [...text];
  const out = [];
  let i = 0;
  const digit = (c) => c !== undefined && c >= "0" && c <= "9";
  while (i < chars.length) {
    if (!digit(chars[i])) { i++; continue; }
    const start = i;
    let s = "", decimals = null;
    while (i < chars.length) {
      const c = chars[i];
      if (digit(c)) { s += c; if (decimals !== null) decimals++; }
      else if (c === "," && digit(chars[i + 1]) && decimals === null) { /* separator */ }
      else if (c === "." && decimals === null && digit(chars[i + 1])) { s += "."; decimals = 0; }
      else break;
      i++;
    }
    const glued = start > 0 && /\p{L}/u.test(chars[start - 1]);
    if (!glued) { const v = Number(s); if (Number.isFinite(v)) out.push([v, decimals ?? 0]); }
  }
  return out;
}

export function numbersAreGrounded(narrative, q, r, shown) {
  const allowed = [];
  const take = (s) => numbersIn(s).forEach(([v]) => allowed.push(v));
  take(q); take(r.summary ?? ""); take((r.notes ?? []).join(" "));
  for (const row of shown) for (const cell of row) take(cell);
  allowed.push((r.rows ?? []).length, r.totalRows ?? 0, (r.columns ?? []).length);
  for (const row of (r.rows ?? []).slice(0, SHOWN_ROWS)) for (const v of row) if (typeof v === "number") { allowed.push(v); if (Math.abs(v) <= 1) allowed.push(v * 100); }
  return numbersIn(narrative).every(([n, dec]) => {
    const tol = 0.5 * 10 ** -dec + 1e-9;
    return allowed.some((v) => Math.abs(n - Math.abs(v)) <= tol * (1 + Math.abs(v) * 1e-9));
  });
}

function dataAnswer(q, r, query, narrativeIn) {
  const summary = r.summary && r.summary.trim() ? r.summary : null;
  const shown = (r.rows ?? []).slice(0, SHOWN_ROWS).map((row) => row.map(fmtCell));
  let narrative = narrativeIn == null ? null : limitSentences(String(narrativeIn).trim(), 2);
  if (narrative !== null && !(narrative && numbersAreGrounded(narrative, q, r, shown))) narrative = null;
  let plain;
  if (narrative && summary) plain = `${narrative} (${summary})`;
  else if (narrative) plain = narrative;
  else if (summary) plain = summary;
  else if (!(r.rows ?? []).length) plain = "No rows matched.";
  else plain = `${Math.max(r.totalRows ?? 0, r.rows.length)} rows.`;
  const notes = (r.notes ?? []).length ? `Note: ${r.notes.join("; ")}` : "";
  return { plain, narrative, table: { columns: (r.columns ?? []).map((c) => c.name), rows: shown }, whatif: r.whatif ?? null, notes,
    citations: dedupe(r.sources ?? [], MAX_CITATIONS + 2), outcome: "answered" };
}

function finishDocAnswer(used, textOrErr) {
  const citations = dedupe(used.map(passageSource), MAX_CITATIONS);
  if (textOrErr.ok) {
    const t = textOrErr.text.trim();
    const norm = t.toLowerCase().replaceAll(".", "");
    if (!t || norm.includes(MODEL_NOT_IN_DOCUMENTS)) return { plain: NOT_IN_DOCUMENTS, citations: [], outcome: "not_in_documents" };
    return { plain: t, citations, outcome: "answered" };
  }
  const first = [...used[0].text].slice(0, 280).join("").trim();
  return { plain: `I couldn't write an answer, but this looked relevant:\n\n> ${first}`, citations, outcome: "answered", modelFailed: true };
}

/**
 * One question. Returns {plain, table, citations, outcome, steps:[{step, ms}], route, decided, usedModel, ...}.
 * `limits.budget` is the worker's token budget (1584 default; the loaded model's plan.budget in the browser).
 */
export async function runDocsTurn(question, files, io, { budget = BUDGET_TOKENS, now = () => performance.now() } = {}) {
  const q = question.trim();
  const steps = [];
  const timed = async (step, fn) => {
    const t0 = now();
    try { return await fn(); } finally { steps.push({ step, ms: Math.round(now() - t0) }); }
  };
  const info = { steps, modelCalls: [] };
  const model = async (kind, input) => {
    const t0 = now();
    try {
      const text = await io.model(kind, input);
      info.modelCalls.push({ kind, input, text, ms: Math.round(now() - t0) });
      return { ok: true, text };
    } catch (e) {
      info.modelCalls.push({ kind, input, error: String(e?.message ?? e), ms: Math.round(now() - t0) });
      return { ok: false, error: String(e?.message ?? e) };
    }
  };
  const done = (a) => ({ ...info, ...a });
  const fail = (e) => done({ plain: "", citations: [], outcome: "failed", error: String(e?.message ?? e) });

  const answerFrom = async (passages) => {
    const used = pickPassages(passages, passageChars(budget));
    info.passages = used.map((p) => ({ block: p.block, name: p.name, score: p.score, text: p.text.slice(0, 120) }));
    if (!used.length) return done({ plain: NOT_IN_DOCUMENTS, citations: [], outcome: "not_in_documents", passagesUsed: [] });
    const out = await model("answer", { q, passages: used.map((p) => ({ name: p.name, loc: location(p), text: p.text })) });
    return done({ ...finishDocAnswer(used, out), passagesUsed: used });
  };
  const search = async () => {
    let found;
    try { found = await timed("search", () => io.search({ q, files, k: 6 })); } catch (e) { return fail(e); }
    return answerFrom(found.passages ?? []);
  };
  const runQuery = async (query) => {
    info.query = query;
    let result;
    try { result = await timed("run", () => io.run(query)); } catch (e) { return fail(e); }
    info.result = result;
    if (result.error) return fail(result.error);
    if (result.kind === "search" || (!(result.rows ?? []).length && (result.passages ?? []).length)) return answerFrom(result.passages ?? []);
    if (!(result.rows ?? []).length) return done(dataAnswer(q, result, query, null));
    const rows = result.rows.slice(0, NARRATE_ROWS).map((r) => r.map(fmtCell));
    const out = await model("narrate", {
      q, columns: result.columns.map((c) => c.name), rows, summary: result.summary ?? "",
      total: Math.max(result.totalRows ?? 0, result.rows.length),
    });
    return done(dataAnswer(q, result, query, out.ok ? out.text : null));
  };

  let res;
  try { res = await timed("resolve", () => io.resolve({ q, files })); } catch (e) { return fail(e); }
  info.route = res.route; info.decided = !!res.decided; info.candidates = res.candidates;
  if (!res.candidates.length) {
    if (res.ask) return done({ plain: res.ask, citations: [], outcome: "clarify" });
    return search();
  }
  if (res.decided) return runQuery(res.candidates[0].query);
  const fileIds = [...new Set(res.candidates.map((c) => c.query.file).filter(Boolean))];
  let cards = [];
  try { cards = await timed("cards", () => io.cards({ files: fileIds })); } catch { /* a failure only costs the hint */ }
  const out = await model("choice", {
    q, candidates: res.candidates.slice(0, 4).map((c) => ({ why: c.why })), cards: relevantCards(res, cards),
  });
  const choice = out.ok ? parseChoice(out.text) : { t: "invalid" };
  info.choice = choice;
  if (choice.t === "index" && choice.i < res.candidates.length) return runQuery(res.candidates[choice.i].query);
  if (choice.t === "none") {
    if (res.ask) return done({ plain: res.ask, citations: [], outcome: "clarify" });
    return search();
  }
  return runQuery(res.candidates[0].query);
}
