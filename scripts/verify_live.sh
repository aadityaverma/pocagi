#!/bin/bash
# Does the public URL serve the signed bytes? An edge proxy can rewrite HTML or JS for some clients only (Cloudflare
# adds its Web Analytics beacon for browser User-Agents, not for curl), and the service worker then refuses the page.
#
#   verify_live.sh <dir> <build> [base-url]           fetch /, /index.html and /sw.js as curl and as Chrome, compare
#   verify_live.sh compare <dir> <build> <fetched>    compare only: <fetched>/{curl,chrome}.{root,index,sw} (no network)
#
# <dir> is the deployed tree; the expected hashes come from <dir>/release/manifest-<build>.json.
# Exit: 0 identical, 1 a body differs, 2 usage, 3 a fetch failed (not verified), 4 no signed manifest.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
CHROME_UA="${VERIFY_CHROME_UA:-Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36}"

sha_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum < "$1" | cut -d' ' -f1
  else shasum -a 256 < "$1" | cut -d' ' -f1; fi
}

# Sets WANT_INDEX and WANT_SW (empty: there is no sw.js to check).
expected() {
  local dir=$1 manifest="$1/release/manifest-$2.json" hashes
  [ -f "$manifest" ] || { echo "ERROR: no signed manifest $manifest: nothing to compare the live site with" >&2; exit 4; }
  hashes=$(node -e '
    const m = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const i = m.files.find((f) => f.path === "index.html");
    if (!i) throw new Error("no index.html in the manifest");
    console.log(i.sha256 + " " + (m.sw ? m.sw.sha256 : ""));' "$manifest") || exit 4
  WANT_INDEX=${hashes%% *}
  WANT_SW=${hashes#* }
  # The kill switch is copied over sw.js on purpose and is not the manifest's sw.js (check-publish allows it too).
  if [ -f "$dir/sw.js" ] && cmp -s "$dir/sw.js" "$ROOT/src/pwa/sw_kill.js"; then WANT_SW=$(sha_of "$dir/sw.js"); fi
}

# compare_body <URL path> <client> <expected sha256> <fetched file>
compare_body() {
  local got
  [ -f "$4" ] || { echo "ERROR: $1 ($2): no fetched body" >&2; return 1; }
  got=$(sha_of "$4")
  [ "$got" = "$3" ] && { echo "ok  $1 ($2) $got"; return 0; }
  echo "MISMATCH: $1 fetched as $2" >&2
  echo "  signed manifest sha256: $3" >&2
  echo "  served          sha256: $got" >&2
  return 1
}

compare_all() {
  local fetched=$1 client bad=0
  for client in curl chrome; do
    compare_body / "$client" "$WANT_INDEX" "$fetched/$client.root" || bad=1
    compare_body /index.html "$client" "$WANT_INDEX" "$fetched/$client.index" || bad=1
    [ -z "$WANT_SW" ] || compare_body /sw.js "$client" "$WANT_SW" "$fetched/$client.sw" || bad=1
  done
  if [ "$bad" = 1 ]; then
    echo "The public URL does not serve the signed bytes. An edge proxy (for example Cloudflare Web Analytics beacon" >&2
    echo "injection, Email Address Obfuscation, Auto Minify or Rocket Loader) rewrote them, or a cache still holds an" >&2
    echo "older copy. The service worker refuses such a file. See docs/release-publish.md, \"Edge proxies\"." >&2
    return 1
  fi
}

# fetch <client> <URL> <out file> <Accept> [extra curl arguments]
# No cache-busting query: the check must ask for the very URL a visitor asks for.
fetch() {
  local client=$1 url=$2 out=$3 accept=$4 code
  shift 4
  local args=(-sS --max-time 30 --retry 2 -o "$out" -w '%{http_code}' -H 'Cache-Control: no-cache' -H 'Pragma: no-cache' -H "Accept: $accept")
  if [ "$client" = chrome ]; then
    args+=(--compressed -A "$CHROME_UA" -H 'Accept-Language: en-US,en;q=0.9' -H 'Sec-Fetch-Site: same-origin' "$@")
  fi
  code=$(curl "${args[@]}" "$url") || code="curl error"
  [ "$code" = 200 ] || { echo "ERROR: $url fetched as $client: $code; the live site is NOT verified" >&2; return 1; }
}

fetch_all() {
  local base=$1 out=$2 client
  local html='text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8'
  for client in curl chrome; do
    local accept=$html js='*/*'
    [ "$client" = curl ] && accept='*/*'
    fetch "$client" "$base/" "$out/$client.root" "$accept" \
      -H 'Sec-Fetch-Mode: navigate' -H 'Sec-Fetch-Dest: document' -H 'Upgrade-Insecure-Requests: 1' || return 3
    fetch "$client" "$base/index.html" "$out/$client.index" "$accept" \
      -H 'Sec-Fetch-Mode: navigate' -H 'Sec-Fetch-Dest: document' -H 'Upgrade-Insecure-Requests: 1' || return 3
    [ -z "$WANT_SW" ] || fetch "$client" "$base/sw.js" "$out/$client.sw" "$js" \
      -H 'Sec-Fetch-Mode: same-origin' -H 'Sec-Fetch-Dest: serviceworker' -H 'Service-Worker: script' || return 3
  done
}

if [ "${1:-}" = compare ]; then
  [ $# = 4 ] || { echo "usage: $0 compare <dir> <build> <fetched-dir>" >&2; exit 2; }
  expected "$2" "$3"
  compare_all "$4"
else
  [ $# -ge 2 ] && [ $# -le 3 ] || { echo "usage: $0 <dir> <build> [base-url]" >&2; exit 2; }
  expected "$1" "$2"
  TMP=$(mktemp -d)
  trap 'rm -rf "$TMP"' EXIT
  fetch_all "${3:-https://pocagi.com}" "$TMP" || exit 3
  compare_all "$TMP"
fi
