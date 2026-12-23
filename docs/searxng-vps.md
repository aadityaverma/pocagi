# SearXNG on the VPS: proposed steps (NOT yet run)

Status: **proposal for Aditya's approval.** Nothing here has been run, and nothing in the repo touches the
VPS or `server/app.ts`. Every command below changes the VPS, so each needs a go first (the cluster rule
does not apply: this is a single Docker host, but the same "show, then run" discipline holds).

Goal: a SearXNG instance whose JSON API pocagi's search (`src/ui/search/sources.js`, source `searxng`)
can call from the browser. pocagi has no default host: the address is entered in the search settings.

## 0. Before anything: confirm on the VPS (read-only)

```bash
docker --version && docker compose version
ss -ltnp | grep -E ':(8888|80|443)\b'      # 8888 must be free
ls /etc/nginx/sites-enabled /etc/caddy 2>/dev/null   # which reverse proxy serves pocagi.com
```

The route in step 3 is written for nginx, with the Caddy equivalent. Use whichever the VPS already runs.

## 1. Container (loopback only, never published to the internet)

Directory `/opt/searxng/` with two files.

`/opt/searxng/docker-compose.yml`
```yaml
services:
  searxng:
    image: searxng/searxng:2025.12.1   # pin a dated tag; check Docker Hub for the current one before pulling
    container_name: searxng
    restart: unless-stopped
    ports:
      - "127.0.0.1:8888:8080"          # loopback only: the proxy is the only way in
    volumes:
      - ./settings.yml:/etc/searxng/settings.yml:ro
    environment:
      - SEARXNG_BASE_URL=https://pocagi.com/searx/
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    mem_limit: 512m
    logging:
      driver: json-file
      options: { max-size: "5m", max-file: "3" }
```

Start: `cd /opt/searxng && docker compose up -d`. Rollback: `docker compose down`.

## 2. `settings.yml` (JSON enabled)

`/opt/searxng/settings.yml`
```yaml
use_default_settings: true
general:
  instance_name: "pocagi search"
  enable_metrics: false
server:
  secret_key: "REPLACE-with-output-of: openssl rand -hex 32"   # generate on the VPS, never commit
  bind_address: "0.0.0.0"          # inside the container; the host port is loopback-only (step 1)
  port: 8080
  limiter: false                   # rate limiting is done in the proxy (step 4); the built-in limiter needs Valkey
  public_instance: false
  image_proxy: false
search:
  safe_search: 1
  formats:
    - html
    - json                         # required: without it SearXNG answers 403 to ?format=json
  autocomplete: ""
ui:
  static_use_hash: true
outgoing:
  request_timeout: 4.0
  max_request_timeout: 8.0
  useragent_suffix: ""
```

pocagi sends `?q=...&format=json&pageno=N&safesearch=1`. A 403 from pocagi's search means `json` is missing here.

## 3. Reverse-proxy route on pocagi.com

Same-origin path `https://pocagi.com/searx/` so the page needs no CORS at all. pocagi's search setting is then
`https://pocagi.com/searx`. No change to `server/app.ts`: the proxy sits in front of it.

nginx (inside the existing `server { ... }` for pocagi.com):
```nginx
location /searx/ {
    access_log off;                            # do not store queries (step 7)
    limit_req zone=searx burst=5 nodelay;      # zone defined in step 4
    limit_req_status 429;
    proxy_pass http://127.0.0.1:8888/;         # trailing slash strips /searx/
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_read_timeout 10s;
    proxy_hide_header Access-Control-Allow-Origin;
    # JSON only: the HTML UI is not for the public. Everything else under /searx/ is 404.
    location = /searx/search {
        if ($arg_format != "json") { return 404; }
        limit_req zone=searx burst=5 nodelay;
        proxy_pass http://127.0.0.1:8888/search;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_read_timeout 10s;
    }
    location ~ ^/searx/(?!search$) { return 404; }
}
```
Test then reload: `sudo nginx -t && sudo systemctl reload nginx`. Rollback: remove the block, reload.

Caddy equivalent:
```caddyfile
pocagi.com {
    # ...existing config...
    @searx path /searx/search
    handle @searx {
        @json query format=json
        handle @json { reverse_proxy 127.0.0.1:8888 { rewrite /search } }
        respond 404
    }
    respond /searx/* 404
}
```
(Caddy rate limiting needs the `caddy-ratelimit` module; if it is not installed, use nginx or the per-IP
firewall rule in step 4.)

## 4. Rate limiting

In `http { ... }` of nginx (once):
```nginx
limit_req_zone $binary_remote_addr zone=searx:10m rate=30r/m;   # 30 searches a minute per IP
```
pocagi sends 1 to 2 requests per search (SearXNG pagination is capped at 2 pages) and treats a 429 as
`rate_limited`, waiting `Retry-After` when it is at most 5 s. Optional hard stop for abuse:
`sudo ufw limit 443/tcp`.

SearXNG forwards each query to upstream engines (Google, Bing, DuckDuckGo, ...). Those may CAPTCHA or ban the
VPS IP if the volume is high; the proxy limit above keeps it low. If an engine bans the IP, disable it in
`settings.yml` (`engines:` list with `disabled: true`) rather than raising limits.

## 5. CORS (only if the instance is NOT served from the pocagi.com origin)

With the same-origin route in step 3, skip this. If SearXNG is instead put on a subdomain such as
`search.pocagi.com`, add to that server block:
```nginx
add_header Access-Control-Allow-Origin "https://pocagi.com" always;
add_header Access-Control-Allow-Methods "GET, OPTIONS" always;
add_header Vary "Origin" always;
if ($request_method = OPTIONS) { return 204; }
```
Never use `*` here: only the pocagi origin may read results in a browser. pocagi sends a plain GET
with no custom headers and `credentials: "omit"`, so no preflight is expected.

## 6. Verification (after the go, read-only)

```bash
curl -s 'https://pocagi.com/searx/search?q=test&format=json' | head -c 300   # JSON with a "results" array
curl -s -o /dev/null -w '%{http_code}\n' 'https://pocagi.com/searx/search?q=test'   # 404: HTML is not public
for i in $(seq 40); do curl -s -o /dev/null -w '%{http_code} ' 'https://pocagi.com/searx/search?q=t&format=json'; done  # ends in 429s
docker logs --tail 20 searxng
```

## 7. Privacy notes for the settings page copy

- The browser sends the (masked) query to your server, and your server sends it on to the upstream engines.
  SearXNG strips the visitor's IP and cookies from upstream requests, but the VPS's own IP is seen by them.
- Do not enable access logging of query strings on the proxy for `/searx/` (`access_log off;` in that block),
  so queries are not stored on the VPS.
- Searches are opt-in and off by default in pocagi; bytes are counted on the privacy meter under "other".
