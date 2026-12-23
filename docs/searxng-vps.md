# SearXNG on the VPS: the deployed shape

Status: the install is being done from the Mac session with Aditya's go; **this lane has no access to the
VPS and ran nothing.** This document describes the intended end state so the pocagi adapter, the abuse
controls and the rollback are written down in one place. Anything this lane could not see is marked
**per the VPS setup** or **verify on the VPS**.

pocagi's adapter (`src/ui/search/sources.js`, source `searxng`) defaults to same-origin: it calls
`<page origin>/search?q=...&format=json&pageno=N&safesearch=1`. A full URL in the search settings overrides it.
Same origin means no CORS change, and COOP/COEP (`same-origin` / `require-corp`) stay intact.

Access is open to every pocagi visitor unless blocklisted, so the abuse controls below are required, not optional.

## 1. Shape

| Piece | Value |
|---|---|
| Host | oracle-mumbai, about 956 MB RAM, no Docker (per the VPS setup) |
| SearXNG | native install: Python venv + systemd unit, **no container** |
| Listen | `127.0.0.1:8888` only (never a public interface) |
| Memory | systemd `MemoryMax=300M` (so a runaway cannot take the pocagi server down) |
| Config | `settings.yml`; its location is per the VPS setup |
| Route | `https://pocagi.com/search` -> `127.0.0.1:8888/search`, in a NEW file `server/search_api.ts` |
| `app.ts` | only a one-line import and call (see 3); never synced or replaced |

## 2. `settings.yml` (the parts that matter)

```yaml
use_default_settings: true
server:
  bind_address: "127.0.0.1"
  port: 8888
  secret_key: "<random: openssl rand -hex 32, generated on the VPS, never committed>"
  limiter: true            # SearXNG's own bot limiter; verify on the VPS what it needs (see below)
  public_instance: false
  image_proxy: false
search:
  safe_search: 1
  formats: [html, json]    # json is required: without it SearXNG answers 403 to ?format=json
outgoing:
  request_timeout: 4.0
  max_request_timeout: 8.0
# engines: keep a small list (fewer upstream requests per search, lower ban risk):
# wikipedia, duckduckgo, brave, bing, and a couple of others, with the rest disabled: true.
# The exact list is per the VPS setup.
```

Notes, verify on the VPS:
- The built-in limiter normally needs a Valkey/Redis server. On a 956 MB box prefer: limiter on only if Valkey is
  already present, and rely on the per-IP limit in `search_api.ts` (section 4) either way.
- When SearXNG sits behind a proxy it must trust the forwarded IP, or the limiter sees every visitor as 127.0.0.1
  (`server.limiter` docs: `trusted_proxies`). `search_api.ts` sets `X-Forwarded-For` to the visitor IP.
- Pin the SearXNG version in the venv (`pip install` of a fixed release or commit); check the current one then.

## 3. Same-origin route: `server/search_api.ts`

Mirrors `share_api.ts` (`handleShare(req, url, ip)` returns a `Response`, or `null` when it is not its route).
Proposed contract:

```ts
// server/search_api.ts
export async function handleSearch(req: Request, url: URL, ip: string): Promise<Response | null>
```

- Returns `null` unless `url.pathname === "/search"` (everything else untouched).
- `GET` only; anything else -> 405. Forces `format=json` (other formats -> 400), so the HTML UI is never public.
- Forwards only `q`, `pageno` (1-3), `safesearch`, `language`, `time_range`; drops every other parameter and all
  client headers/cookies. Fetches `http://127.0.0.1:8888/search` with a 8 s timeout (AbortController).
- Passes through status and `Retry-After`, with `Cache-Control: no-store` and the same COOP/COEP headers as the rest
  of the app (`app.ts` lines 50-51 set them for its own responses: verify on the VPS that the new response gets
  them too; CORP `same-origin` is enough for same-origin use).
- Hooked into `app.ts` as an ADDITION ONLY, next to the share hook (`app.ts:167-169`), before static files so
  `/search` never falls back to `index.html`:
  ```ts
  import { handleSearch } from "./search_api.ts";
  // ...inside fetch(), beside handleShare:
  const searched = await handleSearch(req, url, ip);
  if (searched) return searched;
  ```
  Before touching it: `cp server/app.ts server/app.ts.bak-$(date +%F)` on the VPS. Never overwrite the VPS copy
  from the repo: it is hand-edited. Apply the two additions by hand.

## 4. Abuse controls (all required)

1. **Blocklist, editable without a redeploy.** `search_api.ts` reads a JSON file (path per the VPS setup, for example
   `/opt/searxng/blocklist.json`: `{ "cidrs": ["203.0.113.0/24"], "ips": [], "userAgents": ["BadBot"] }`), re-read when its mtime
   changes (check at most once a second). A match -> 403 with an empty body. Edit the file to ban or unban; no restart.
2. **Per-IP rate limit on `/search`.** In-process token bucket in `search_api.ts`, per IP (suggest 20 searches a minute,
   burst 5; verify on the VPS what traffic looks like). Over the limit -> 429 with `Retry-After`; pocagi maps it to
   `rate_limited` and waits up to 5 s, otherwise shows it. Bound the table (evict idle IPs) so it cannot grow without limit.
3. **Cloudflare rate limiting, if the domain is behind Cloudflare** (verify on the VPS / DNS): a rule on
   `URI Path equals /search` and a per-IP limit a little above the in-process one, action "Block" for a minute. It stops floods
   before they reach the small VPS. Take the visitor IP from `CF-Connecting-IP` only when the request really came from
   Cloudflare (otherwise it is spoofable).
4. **Query-length cap.** `q` over 200 characters or empty -> 400. pocagi's masking runs first, so legitimate queries are short.
5. **No query logging.** `search_api.ts` logs nothing from the query string; SearXNG's own logging at `warning` level
   (`general.debug: false`, no access log); `journalctl` for the unit must not contain `q=`. Check after the first test:
   `journalctl -u searxng --since "10 min ago" | grep -c 'q='` should print `0`.

## 5. Upstream engines blocking the VPS IP

SearXNG forwards each query to upstream engines from the VPS IP. Under load they can answer CAPTCHA/429 or ban the IP,
and pocagi then sees empty results or `transient` errors from the adapter.

- Signs: `journalctl -u searxng | grep -iE 'captcha|too many|suspended'`; results shrinking to one or two engines.
- Prevention: the small engine list, the rate limits above, and `outgoing.request_timeout` at a few seconds.
- Response: disable the offending engine in `settings.yml` (`disabled: true`) and restart the unit; engines suspend themselves
  for a while, so a short pause often clears it. Do not raise the limits.
- Fallback: pocagi also queries keyless sources (Wikipedia and others) directly from the browser, so answers degrade, not fail.
- If the IP itself is banned across engines: wait, or route SearXNG's outgoing requests through a proxy
  (`outgoing.proxies`), which is a new cost and needs a separate decision.

## 6. Verify (read-only, after the install)

```bash
curl -s 'https://pocagi.com/search?q=test&format=json' | head -c 300             # JSON with a "results" array
curl -s -o /dev/null -w '%{http_code}\n' 'https://pocagi.com/search?q=test'       # 400: HTML is not public
curl -s -o /dev/null -w '%{http_code}\n' "https://pocagi.com/search?q=$(printf 'a%.0s' $(seq 300))&format=json"   # 400: length cap
for i in $(seq 40); do curl -s -o /dev/null -w '%{http_code} ' 'https://pocagi.com/search?q=t&format=json'; done   # ends in 429s
systemctl status searxng --no-pager | head -5; systemctl show searxng -p MemoryMax    # active, 300M
curl -sI https://pocagi.com/ | grep -i cross-origin                                # COOP/COEP still present
```
Then open pocagi.com: the page must still load and a model must still start (COOP/COEP intact) after the `app.ts` restart.

## 7. Rollback

1. `sudo systemctl disable --now searxng` (remove the unit file and `/opt/searxng` if abandoning it).
2. Restore `app.ts` from the backup taken in section 3 and restart the pocagi server; delete `server/search_api.ts`.
3. pocagi search then shows `transient` for SearXNG and keeps working through the keyless sources; search is off by default anyway.

## 8. Privacy copy for the settings page

- The browser sends the masked query to pocagi.com, which forwards it to SearXNG, which forwards it to the upstream engines
  from the VPS's IP. The visitor's IP and cookies are not forwarded.
- Queries are not logged on the VPS (section 4.5).
- Search is opt-in, off by default, and its bytes show on the privacy meter under "other".
