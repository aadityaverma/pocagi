// Typed search errors. The UI acts on `code`:
//   rate_limited -> wait `retryAfterMs`, then retry     auth_failed -> ask for the key again
//   timeout / transient -> offer retry                  permanent / schema_invalid -> show why, stop
//   blocked -> the domain is on a deny list (or off the allow list); shown, never dropped silently
// Messages never contain a key, a full URL or a query string.

export const CODES = ["auth_failed", "rate_limited", "timeout", "transient", "permanent", "schema_invalid", "blocked"];
export const RETRYABLE = new Set(["rate_limited", "transient"]);

export class SearchError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = "SearchError";
    this.code = code;
    Object.assign(this, extra); // source, status, retryAfterMs, domain
  }
  toJSON() {
    const { code, message, source, status, retryAfterMs, domain } = this;
    return { code, message, source, status, retryAfterMs, domain };
  }
}

/** Remove known secrets and bearer-shaped tokens from text. */
export function scrub(text, secrets = []) {
  let s = String(text ?? "");
  for (const k of secrets) if (k && String(k).length >= 4) s = s.split(String(k)).join("[key hidden]");
  return s.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[key hidden]");
}

/** Retry-After: seconds or an HTTP date -> milliseconds (undefined if absent/unreadable). */
export function parseRetryAfter(v, now = Date.now()) {
  if (v == null || v === "") return undefined;
  const n = Number(v);
  if (Number.isFinite(n)) return Math.max(0, Math.round(n * 1000));
  const t = Date.parse(v);
  return Number.isNaN(t) ? undefined : Math.max(0, t - now);
}

/** Map an HTTP status to a typed error. `hasAuth`: the source was sent a credential. */
export function errorForStatus(status, { source, host, hasAuth, retryAfter } = {}) {
  const where = host ? ` (${host})` : "";
  if (status === 401 || (status === 403 && hasAuth)) {
    return new SearchError("auth_failed", `${source}${where} rejected the credentials (HTTP ${status}).`, { source, status });
  }
  if (status === 429) {
    return new SearchError("rate_limited", `${source}${where} is rate-limiting requests (HTTP 429).`, { source, status, retryAfterMs: parseRetryAfter(retryAfter) });
  }
  if (status === 408 || status >= 500) {
    return new SearchError("transient", `${source}${where} had a temporary problem (HTTP ${status}).`, { source, status });
  }
  const hint = status === 403 ? " If this is SearXNG, check that the json format is enabled in settings.yml." : "";
  return new SearchError("permanent", `${source}${where} refused the request (HTTP ${status}).${hint}`, { source, status });
}
