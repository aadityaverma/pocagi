# SearXNG on the VPS: as deployed

Status: **deployed and verified** on the VPS and through Cloudflare by the Mac session (2026-12-23). This lane
never had VPS access; this page records what was deployed, the contract pocagi's adapter is written against,
the abuse controls and the rollback. Items this lane could not see are marked **per the VPS setup**.

pocagi's adapter (`src/ui/search/sources.js`, source `searxng`) defaults to same-origin: it calls
`<page origin>/search?q=...&format=json&pageno=N`. A full URL in the search settings overrides it. Same origin means
no CORS change, and COOP/COEP stay intact. Access is open to every pocagi visitor unless blocklisted.

## 1. What is deployed

| Piece | Value |
|---|---|
| Host | oracle-mumbai, about 956 MB RAM, no Docker |
| SearXNG | native install: Python venv + systemd unit, no container |
| Listen | `127.0.0.1:8888` only |
| Memory | systemd `MemoryMax=300M`; observed use about 45-85 MB |
| Route | `https://pocagi.com/search` -> `127.0.0.1:8888`, handled by `~/search_api.ts` |
| `app.ts` | two added lines (import + call) beside the share hook; backup `app.ts.bak.20261223-175522` |
| Blocklist | `~/search-blocklist.txt`, reloaded within 10 s, no restart |
| Logging | no query logging |
| `settings.yml` | json in `search.formats`, random `secret_key`, limiter and engine list: per the VPS setup |

`app.ts` is hand-edited on the VPS and must never be synced or replaced from the repo. A record copy of
`search_api.ts` may be kept under `server/` in this repo for reference only; it is never synced to the VPS.

## 2. The live `/search` contract (what the adapter relies on)

Request: `GET /search?q=` with `q` 1-256 characters (the client truncates at 256). Optional: `pageno` 1-5,
`language` `xx` or `xx-YY`, `time_range` `day|week|month|year`, `categories` `general|news|science|it|images|videos`.
The adapter sends an optional filter only when its value is valid (`searxFilters`), and caps pagination at 5 pages.

Response 200: `{query, results:[{title,url,content,engine,publishedDate?,img_src?}], suggestions, answers, infoboxes}`
with at most 20 results. The adapter reads `results` (title, url, content as snippet, publishedDate, engine) and
ignores the rest.

| HTTP | Meaning | Adapter error |
|---|---|---|
| 400 | empty or too long | `permanent` |
| 403 | the caller's IP is blocklisted | `blocked`, "Search is blocked for this network." |
| 405 | wrong method | `permanent` |
| 429 + `Retry-After` | limit of 20 per minute per IP | `rate_limited` with `retryAfterMs` (retried once if the wait is 5 s or less, otherwise shown) |
| 503 | busy (4 in flight) | `transient` (retried once) |
| 502 / 504 | upstream trouble | `transient` (retried once); a request over the timeout is `timeout` |

Headers: COOP, COEP, CORP `same-origin`, `nosniff`, `no-store`. The adapter also sends `cache: "no-store"`, and the
service worker bypasses `/search` (`routes.js` rule 6), so results are never cached.

## 3. Abuse controls in place

1. IP/CIDR blocklist in `~/search-blocklist.txt`, edited without a redeploy (reloaded within 10 s). A match answers 403.
2. Per-IP rate limit on `/search`: 20 per minute, answered 429 with `Retry-After`; at most 4 requests in flight (503 beyond).
3. Cloudflare in front (rate-limit rule: per the VPS setup).
4. Query length cap: 256 characters (400 beyond).
5. No query logging. Check: `journalctl -u searxng --since "10 min ago" | grep -c 'q='` prints `0`.

## 4. Upstream engines blocking the VPS IP

SearXNG sends each query to upstream engines from the VPS IP; under load they can CAPTCHA, rate-limit or ban it. pocagi then
sees fewer results or `transient` errors, and also queries the keyless sources directly, so answers degrade rather than fail.

- Signs: `journalctl -u searxng | grep -iE 'captcha|too many|suspended'`; results shrinking to one or two engines.
- Response: disable the offending engine in `settings.yml` (`disabled: true`) and restart the unit; engines suspend themselves
  for a while, so a pause often clears it. Do not raise the limits.
- If the IP is banned across engines: wait, or route SearXNG's outgoing requests through a proxy (`outgoing.proxies`), which
  is a new cost and a separate decision.

## 5. Verify

```bash
curl -s 'https://pocagi.com/search?q=test&format=json' | head -c 300      # JSON with a "results" array
curl -s -o /dev/null -w '%{http_code}\n' 'https://pocagi.com/search?q='    # 400
systemctl status searxng --no-pager | head -5; systemctl show searxng -p MemoryMax
curl -sI https://pocagi.com/ | grep -i cross-origin                         # COOP/COEP present
```
After any `app.ts` restart the site must still load and a model must still start.

## 6. Rollback

1. `sudo systemctl disable --now searxng` (remove the unit and the venv if abandoning it).
2. Restore `app.ts` from `app.ts.bak.20261223-175522`, delete `~/search_api.ts`, restart the pocagi server.
3. pocagi then shows `transient` for SearXNG and keeps working through the keyless sources; search is off by default.

## 7. Privacy copy for the settings page

- The browser sends the masked query to pocagi.com, which forwards it to SearXNG, which forwards it to the upstream engines
  from the VPS's IP. The visitor's IP and cookies are not forwarded.
- Queries are not logged on the VPS.
- Search is opt-in, off by default, and its bytes show on the privacy meter under "other".
