// Search sources as data. One entry per source; runner.js executes any of them.
//
// Shape:
//   id, label, baseUrl (null = the user must configure it), endpoint, params ({q} {limit} {page}
//   {offset} {size} {cursor} are filled in), response ("json" | "atom"), resultsPath (dotted path
//   to the list), flatten (key holding nested lists), lead (extra top result from fixed paths),
//   map { title, url | urlTemplate, id, snippet, date }, auth { type: "none"|"header"|"query"|"bearer", name },
//   pagination { type: "none"|"page"|"offset"|"cursor", param, size, cursorPath, max_pages },
//   maxQuery (query length cap), statusErrors { status: {code, message} }, limit (per page),
//   timeoutMs, retries, headers, policy { allow, deny },
//   cors / terms: documentation for the maintainers. "verify on the Mac" = not confirmed offline.
//
// Keyed paid sources (Tavily, Brave, Exa, ...) later need only a new entry with
// auth: { type: "bearer" } or { type: "header", name: "X-Api-Key" }; the key is passed to the runner
// at call time, lives in memory and never appears in an error. None are included now.

const common = { auth: { type: "none" }, timeoutMs: 8000, retries: 1, pagination: { type: "none", max_pages: 1 }, response: "json" };

export const SOURCES = {
  // Primary. Self-hosted. The default "/" is the page's own origin, so the request goes to
  // same-origin /search (the route in docs/searxng-vps.md); a full URL in settings overrides it.
  searxng: {
    ...common,
    id: "searxng",
    label: "SearXNG (self-hosted)",
    baseUrl: "/",
    endpoint: "/search",
    // Live contract (pocagi.com/search): q 1-256 chars; pageno 1-5; language xx|xx-YY;
    // time_range day|week|month|year; categories general|news|science|it|images|videos.
    // Optional params are filled from settings ({language} ...) and omitted when empty.
    params: { q: "{q}", format: "json", pageno: "{page}", language: "{language}", time_range: "{time_range}", categories: "{categories}" },
    maxQuery: 256,
    resultsPath: "results",
    map: { title: "title", url: "url", snippet: "content", date: "publishedDate", engine: "engine" },
    pagination: { type: "page", param: "pageno", max_pages: 2 },
    // The server returns at most 20 results per page; the runner keeps `limit` of them.
    // 403 from this server means the caller's IP is blocklisted, not a bad credential.
    statusErrors: { 403: { code: "blocked", message: "Search is blocked for this network." } },
    cors: "same origin by default (no CORS needed); a different host must send Access-Control-Allow-Origin for the pocagi origin",
    terms: "your own server; it queries upstream engines on your behalf",
  },
  // Search and summary in one request: a generator search with the intro extract of each page.
  wikipedia: {
    ...common,
    id: "wikipedia",
    label: "Wikipedia",
    baseUrl: "https://en.wikipedia.org",
    endpoint: "/w/api.php",
    params: {
      action: "query", generator: "search", gsrsearch: "{q}", gsrlimit: "{limit}", prop: "extracts|info", inprop: "url",
      exintro: "1", explaintext: "1", exsentences: "3", exlimit: "max", format: "json", formatversion: "2", origin: "*",
    },
    resultsPath: "query.pages",
    map: { title: "title", url: "fullurl", snippet: "extract" },
    cors: "yes with origin=* (documented MediaWiki anonymous CORS); verify on the Mac",
    terms: "free, attribution CC BY-SA; Wikimedia asks for light use and a descriptive User-Agent (a browser cannot set one)",
  },
  wikidata: {
    ...common,
    id: "wikidata",
    label: "Wikidata",
    baseUrl: "https://www.wikidata.org",
    endpoint: "/w/api.php",
    params: { action: "wbsearchentities", search: "{q}", language: "en", uselang: "en", limit: "{limit}", format: "json", origin: "*" },
    resultsPath: "search",
    map: { title: "label", id: "id", urlTemplate: "https://www.wikidata.org/wiki/{id}", snippet: "description" },
    cors: "yes with origin=*; verify on the Mac",
    terms: "CC0 data; same Wikimedia API etiquette",
  },
  openalex: {
    ...common,
    id: "openalex",
    label: "OpenAlex",
    baseUrl: "https://api.openalex.org",
    endpoint: "/works",
    params: { search: "{q}", "per-page": "{limit}", select: "id,display_name,publication_date,doi" },
    resultsPath: "results",
    map: { title: "display_name", url: ["doi", "id"], date: "publication_date" },
    cors: "documented as open to browsers; verify on the Mac",
    terms: "CC0 data, free keyless use with a daily limit; a polite-pool email is optional and deliberately not sent",
  },
  arxiv: {
    ...common,
    id: "arxiv",
    label: "arXiv",
    baseUrl: "https://export.arxiv.org",
    endpoint: "/api/query",
    params: { search_query: "all:{q}", start: "{offset}", max_results: "{limit}", sortBy: "relevance" },
    response: "atom",
    map: { title: "title", url: "id", snippet: "summary", date: "published" },
    pagination: { type: "offset", param: "start", max_pages: 2 },
    cors: "UNCONFIRMED: verify on the Mac that export.arxiv.org sends Access-Control-Allow-Origin",
    terms: "free; arXiv asks for no more than one request every 3 seconds and metadata-only use",
  },
  crossref: {
    ...common,
    id: "crossref",
    label: "Crossref",
    baseUrl: "https://api.crossref.org",
    endpoint: "/works",
    params: { query: "{q}", rows: "{limit}", select: "DOI,title,URL,issued,abstract" },
    resultsPath: "message.items",
    map: { title: "title", url: "URL", snippet: "abstract", date: "issued.date-parts.0" },
    cors: "documented as CORS-enabled; verify on the Mac",
    terms: "free, public metadata; polite use (a mailto is optional and not sent)",
  },
  // Instant Answers are not a web search: an abstract and related topics for well-known subjects.
  ddg_instant: {
    ...common,
    id: "ddg_instant",
    label: "DuckDuckGo Instant Answers",
    baseUrl: "https://api.duckduckgo.com",
    endpoint: "/",
    params: { q: "{q}", format: "json", no_html: "1", skip_disambig: "1", t: "pocagi" },
    resultsPath: "RelatedTopics",
    flatten: "Topics",
    lead: { title: "Heading", url: "AbstractURL", snippet: "AbstractText" },
    map: { title: "Text", url: "FirstURL", snippet: "Text" },
    cors: "UNCONFIRMED: verify on the Mac; the API has no published browser guarantee",
    terms: "UNCONFIRMED: no published terms for general use; keep it opt-in and low volume",
  },
};

/** Sources enabled by default once search is on (keyless, no host to configure). */
export const DEFAULT_SOURCE_IDS = ["wikipedia"];

/**
 * Resolve an entry against user settings: settings.baseUrls[id] overrides baseUrl;
 * settings.policy[id] sets a per-source domain policy. Returns null when it cannot run yet.
 */
export function resolveSource(id, settings = {}, registry = SOURCES) {
  // A relative base ("/" or "/prefix") is resolved against settings.origin or the page's own origin.
  const entry = registry[id];
  if (!entry) return null;
  let baseUrl = String(settings.baseUrls?.[id] || entry.baseUrl || "").trim();
  if (baseUrl.startsWith("/")) {
    const origin = settings.origin ?? globalThis.location?.origin;
    if (!origin || origin === "null") return null;
    baseUrl = `${origin}${baseUrl}`;
  }
  if (!baseUrl) return null;
  try {
    const u = new URL(baseUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  } catch {
    return null;
  }
  return { ...entry, baseUrl, policy: settings.policy?.[id] ?? entry.policy };
}
