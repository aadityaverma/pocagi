// Generic runner: executes one source config (see sources.js for the shape) and returns
// normalised results with provenance. Never throws: returns { ok, results, blocked, error }.
//
// Guarantees: every request has a hard timeout covering the body read; pagination is capped
// by `max_pages`; only rate_limited and transient errors are retried, with a cap; no secret
// or query string appears in an error; page content is never fetched or logged (APIs only).

import { SearchError, RETRYABLE, errorForStatus, scrub } from "./errors.js";
import { checkDomain } from "./policy.js";

const enc = new TextEncoder();
const byteLen = (s) => enc.encode(s).length;
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function getPath(obj, path) {
  if (path == null || path === "") return obj;
  let cur = obj;
  for (const k of String(path).split(".")) {
    if (cur == null) return undefined;
    cur = cur[k];
  }
  return cur;
}

const stripHtml = (s) =>
  String(s).replace(/<[^>]*>/g, "").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#0?39;/g, "'").replace(/\s+/g, " ").trim();

const fill = (tpl, vars) => String(tpl).replace(/\{(\w+)\}/g, (_, k) => (vars[k] == null ? "" : String(vars[k])));

/** Minimal Atom reader (arXiv). Returns plain objects, or null when it is not an Atom feed. */
export function parseAtom(xml) {
  const text = (blk, tag) => {
    const m = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`).exec(blk);
    return m ? m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/\s+/g, " ").trim() : undefined;
  };
  if (!/<feed[\s>]/.test(xml)) return null;
  return [...xml.matchAll(/<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/g)].map((m) => ({
    id: text(m[1], "id"), title: text(m[1], "title"), summary: text(m[1], "summary"), published: text(m[1], "published"),
  }));
}

function toDate(v) {
  if (v == null || v === "") return undefined;
  if (Array.isArray(v)) {
    const [y, m = 1, d = 1] = v;
    return Number.isFinite(y) ? new Date(Date.UTC(y, m - 1, d)).toISOString() : undefined;
  }
  // A date-time without a zone (SearXNG) is read as UTC, so results do not depend on the device's zone.
  const str = typeof v === "string" && /^\d{4}-\d\d-\d\d[T ][\d:.]+$/.test(v) ? `${v.replace(" ", "T")}Z` : v;
  const t = typeof str === "number" ? (str < 1e11 ? str * 1000 : str) : Date.parse(str);
  return Number.isNaN(t) ? undefined : new Date(t).toISOString();
}

function mapItem(raw, map) {
  const pick = (spec) => (spec == null ? undefined : getPath(raw, spec));
  let title = pick(map.title);
  if (Array.isArray(title)) title = title[0];
  let url;
  for (const spec of [].concat(map.url ?? [])) {
    const v = pick(spec);
    if (typeof v === "string" && v) { url = v; break; }
  }
  if (map.urlTemplate) {
    const vars = { id: pick(map.id), title: encodeURIComponent(String(title ?? "").replace(/ /g, "_")) };
    url = fill(map.urlTemplate, vars);
  }
  if (typeof url === "string" && url.startsWith("//")) url = `https:${url}`;
  if (typeof title !== "string" || !title || typeof url !== "string" || !/^https?:\/\//i.test(url)) return null;
  const snippet = pick(map.snippet);
  return {
    title: clip(stripHtml(title), 200),
    url,
    snippet: typeof snippet === "string" ? clip(stripHtml(snippet), 400) : "",
    date: toDate(pick(map.date)),
    ...(typeof pick(map.engine) === "string" ? { engine: pick(map.engine) } : {}),
  };
}

/**
 * Run one source. `src` is a resolved config (baseUrl set). Options:
 *   fetchImpl, now, sleep(ms), onBytes({sent,received}), key, policy, limit,
 *   maxRetryWaitMs (a Retry-After longer than this is surfaced, not waited out).
 */
export async function runSource(src, query, opts = {}) {
  const doFetch = opts.fetchImpl ?? globalThis.fetch;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const secrets = [opts.key].filter(Boolean);
  const limit = opts.limit ?? src.limit ?? 5;
  if (src.maxQuery && query.length > src.maxQuery) query = query.slice(0, src.maxQuery);
  const pg = { type: "none", max_pages: 1, ...(src.pagination ?? {}) };
  const maxPages = pg.type === "none" ? 1 : Math.max(1, Math.min(Number(pg.max_pages) || 1, 5));
  const retries = Math.max(0, Math.min(src.retries ?? 1, 3));
  const timeoutMs = src.timeoutMs ?? 8000;
  const maxWait = opts.maxRetryWaitMs ?? 5000;
  const base = new URL(src.baseUrl);
  const host = base.host;
  const out = { source: src.id, ok: false, results: [], blocked: [], pages: 0, status: undefined, fetchedAt: undefined };
  const fail = (e) => {
    const err = e instanceof SearchError ? e : new SearchError("permanent", `${src.id} failed unexpectedly.`);
    err.message = scrub(err.message, secrets);
    err.source = src.id;
    return { ...out, ok: false, error: err };
  };

  const own = checkDomain(src.baseUrl, [opts.policy, src.policy]);
  if (!own.allowed) return fail(new SearchError("blocked", `${src.id} is blocked by the domain list (${own.domain}).`, { domain: own.domain }));
  if (src.auth && src.auth.type !== "none" && !opts.key) return fail(new SearchError("auth_failed", `${src.id} needs a key and none is set.`));

  const headers = { Accept: "application/json, application/atom+xml;q=0.9, */*;q=0.5", ...(src.headers ?? {}) };
  if (src.auth?.type === "header") headers[src.auth.name] = opts.key;
  if (src.auth?.type === "bearer") headers.Authorization = `Bearer ${opts.key}`;
  const authQuery = src.auth?.type === "query" ? { [src.auth.name]: opts.key } : {};

  async function once(url) {
    const ctl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, timeoutMs);
    try {
      opts.onBytes?.({ sent: byteLen(`GET ${url}`) });
      let res;
      try {
        res = await doFetch(url, { method: "GET", headers, signal: ctl.signal, credentials: "omit", cache: "no-store" });
      } catch (e) {
        if (timedOut || e?.name === "AbortError") throw new SearchError("timeout", `${src.id} (${host}) did not answer within ${Math.round(timeoutMs / 1000)} s.`);
        throw new SearchError("transient", `Could not reach ${host}. Check your connection; if it is up, the site may not allow requests from this page (CORS).`);
      }
      out.status = res.status;
      out.fetchedAt = new Date(now()).toISOString();
      let raw;
      try {
        raw = await res.text();
      } catch (e) {
        if (timedOut || e?.name === "AbortError") throw new SearchError("timeout", `${src.id} (${host}) stopped answering.`);
        throw new SearchError("transient", `The connection to ${host} dropped mid-answer.`);
      }
      opts.onBytes?.({ received: byteLen(raw) });
      const mapped = src.statusErrors?.[res.status];
      if (!res.ok && mapped) throw new SearchError(mapped.code, mapped.message, { status: res.status });
      if (!res.ok) throw errorForStatus(res.status, { source: src.id, host, hasAuth: !!opts.key, retryAfter: res.headers?.get?.("retry-after") });
      return raw;
    } finally {
      clearTimeout(timer);
    }
  }

  async function withRetry(url) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await once(url);
      } catch (e) {
        if (!(e instanceof SearchError) || !RETRYABLE.has(e.code) || attempt >= retries) throw e;
        const wait = e.code === "rate_limited" ? e.retryAfterMs ?? 500 * 2 ** attempt : 250 * 2 ** attempt;
        if (wait > maxWait) throw e; // surface a long Retry-After to the UI instead of sitting on it
        await sleep(wait);
      }
    }
  }

  const items = [];
  const seenUrls = new Set(); // a source that ignores the page parameter must not repeat itself
  const push = (it) => {
    if (seenUrls.has(it.url)) return false;
    seenUrls.add(it.url);
    items.push(it);
    return true;
  };
  try {
    let cursor;
    for (let page = 0; page < maxPages; page++) {
      const size = pg.size ?? limit;
      const vars = { ...(opts.vars ?? {}), q: query, limit, page: page + 1, offset: page * size, size, cursor: cursor ?? "" };
      const path = base.pathname.replace(/\/$/, "") + (src.endpoint ?? "");
      const u = new URL(path || "/", base.origin);
      for (const [k, v] of Object.entries({ ...(src.params ?? {}), ...authQuery })) {
        const val = fill(v, vars);
        if (val !== "") u.searchParams.set(k, val);
      }
      if (pg.type === "page" && pg.param) u.searchParams.set(pg.param, String(vars.page));
      if (pg.type === "offset" && pg.param) u.searchParams.set(pg.param, String(vars.offset));
      if (pg.type === "cursor" && pg.param && cursor) u.searchParams.set(pg.param, cursor);

      const raw = await withRetry(u.toString());
      out.pages += 1;
      let list;
      let json;
      if (src.response === "atom") {
        list = parseAtom(raw);
      } else {
        try {
          json = JSON.parse(raw);
        } catch {
          throw new SearchError("schema_invalid", `${src.id} sent a reply that is not JSON.`);
        }
        list = getPath(json, src.resultsPath);
        // MediaWiki generators return an object keyed by page id, with a rank in `index`.
        if (list && typeof list === "object" && !Array.isArray(list)) list = Object.values(list);
        if (Array.isArray(list) && list.some((x) => typeof x?.index === "number")) list = [...list].sort((a, b) => (a?.index ?? 0) - (b?.index ?? 0));
        if (src.flatten && Array.isArray(list)) list = list.flatMap((x) => (Array.isArray(x?.[src.flatten]) ? x[src.flatten] : [x]));
      }
      if (!Array.isArray(list)) throw new SearchError("schema_invalid", `${src.id} sent a reply without the expected results list.`);
      let added = 0;
      if (src.lead && json && page === 0) {
        const lead = {};
        for (const [k, p] of Object.entries(src.lead)) lead[k] = getPath(json, p);
        const it = mapItem(lead, { title: "title", url: "url", snippet: "snippet" });
        if (it && push(it)) added += 1;
      }
      for (const r of list.slice(0, size)) {
        const it = mapItem(r, src.map);
        if (it && push(it)) added += 1;
      }
      if (!added) break;
      if (pg.type === "cursor") {
        cursor = getPath(json, pg.cursorPath);
        if (!cursor) break;
      }
    }
  } catch (e) {
    return fail(e);
  }

  const endpoint = `${base.origin}${base.pathname.replace(/\/$/, "")}${src.endpoint ?? ""}`;
  for (const it of items) {
    const d = checkDomain(it.url, [opts.policy, src.policy]);
    if (!d.allowed) {
      out.blocked.push(new SearchError("blocked", `A result from ${d.domain} was blocked by the domain list.`, { source: src.id, domain: d.domain, url: it.url }));
      continue;
    }
    out.results.push({ ...it, source: src.id, provenance: { via: src.id, endpoint, fetchedAt: out.fetchedAt, status: out.status } });
  }
  out.ok = true;
  return out;
}
