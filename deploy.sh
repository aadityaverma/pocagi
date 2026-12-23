#!/bin/bash
# Deploy the built web app (web_demo/) to the VPS.
#
#   bash deploy.sh            # web app only (the usual case)
#   bash deploy.sh --server   # also replace the server (server/app.ts)
#
# Web-only deploys need no restart: the server reads each file from disk per
# request. The server is opt-in because the live /home/ubuntu/app.ts is the
# deployable one; server/app.ts in this repo is a public snapshot with
# placeholders (hosts like "<vps>.<tailnet>.ts.net") and an import of
# ../src/proxy_policy.js that does not exist on the VPS. Pushing it as-is
# crash-loops webserver.service, so --server refuses a file with placeholders
# and rolls back automatically if the service does not stay up.
set -euo pipefail

REMOTE_HOST="${REMOTE_HOST:-oracle-mumbai}"
REMOTE_WEB="/home/ubuntu/egui_demo/web_demo"
REMOTE_APP="/home/ubuntu/app.ts"
SITE_HOST="pocagi.com"
LOCAL_DIR="web_demo"

DEPLOY_SERVER=0
for arg in "$@"; do
  case "$arg" in
    --server) DEPLOY_SERVER=1 ;;
    -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done

cd "$(dirname "$0")"

[ -f "$LOCAL_DIR/index.html" ] || { echo "ERROR: $LOCAL_DIR/index.html missing; run build.sh first" >&2; exit 1; }
BUILD=$(grep -o 'egui_demo_app\.js?v=[0-9]*' "$LOCAL_DIR/index.html" | head -1 | cut -d= -f2 || true)
[ -n "$BUILD" ] || { echo "ERROR: no build version in $LOCAL_DIR/index.html" >&2; exit 1; }
# A sw.js with release pins installs only if the origin serves that build's signed manifest (R0 10.6.1).
node scripts/release_manifest.mjs check-publish "$LOCAL_DIR" --build "$BUILD" || {
  echo "ERROR: build $BUILD is not published: run build.sh with POCAGI_RELEASE=1 where the signing key is" >&2
  exit 1
}
echo "=== Deploying build $BUILD to $REMOTE_HOST ==="

if [ "$DEPLOY_SERVER" = 1 ] && grep -qE '"[^"]*<[a-z-]+>[^"]*"' server/app.ts; then
  echo "ERROR: server/app.ts still has placeholder values (for example \"<vps>.<tailnet>.ts.net\")." >&2
  echo "       Fill them in, or merge your change into the live $REMOTE_APP by hand." >&2
  exit 1
fi

TS=$(date +%Y%m%d-%H%M%S)
echo "=== Backing up the live site (suffix .bak.$TS; 5 newest kept) ==="
ssh "$REMOTE_HOST" "set -e
  cp -a '$REMOTE_WEB' '$REMOTE_WEB.bak.$TS'
  cp -a '$REMOTE_APP' '$REMOTE_APP.bak.$TS'
  ls -dt '$REMOTE_WEB'.bak.* | tail -n +6 | xargs -r rm -rf
  ls -t '$REMOTE_APP'.bak.* | tail -n +6 | xargs -r rm -f"

# Release files first, so a new sw.js never asks for a manifest that has not arrived. Chunks are named by their
# sha256, so an equal size means equal content (--size-only skips re-sending them). latest.json goes with the rest.
if [ -d "$LOCAL_DIR/release" ]; then
  echo "=== Syncing release files ==="
  rsync -az --size-only --exclude=latest.json "$LOCAL_DIR/release/" "$REMOTE_HOST:$REMOTE_WEB/release/"
fi

echo "=== Syncing $LOCAL_DIR/ -> $REMOTE_HOST:$REMOTE_WEB/ ==="
rsync -az --stats --exclude=/release/chunk/ "$LOCAL_DIR/" "$REMOTE_HOST:$REMOTE_WEB/" \
  | grep -E 'Number of regular files transferred|Total transferred file size' || true

if [ "$DEPLOY_SERVER" = 1 ]; then
  echo "=== Replacing server ($REMOTE_APP) and restarting webserver.service ==="
  # The unit owns port 80. Never start a second copy by hand: it wins the bind
  # and leaves systemd crash-looping on EADDRINUSE.
  rsync -az server/app.ts "$REMOTE_HOST:$REMOTE_APP"
  # Up means active and not auto-restarted (a crash loop shows as "active" for
  # a moment between restarts, so compare the restart counter too).
  if ! ssh "$REMOTE_HOST" 'before=$(systemctl show -p NRestarts --value webserver)
      sudo systemctl restart webserver; sleep 8
      [ "$(systemctl is-active webserver)" = active ] &&
      [ "$(systemctl show -p NRestarts --value webserver)" = "$before" ]'; then
    echo "ERROR: webserver did not stay up; restoring $REMOTE_APP.bak.$TS" >&2
    ssh "$REMOTE_HOST" "cp -a '$REMOTE_APP.bak.$TS' '$REMOTE_APP' && sudo systemctl restart webserver"
    ssh "$REMOTE_HOST" 'journalctl -u webserver -n 5 --no-pager' >&2 || true
    exit 1
  fi
fi

echo "=== Verifying ==="
served=""
for i in $(seq 1 10); do
  # Ask the origin on the VPS itself, so a CDN or DNS problem can't hide it.
  served=$(ssh "$REMOTE_HOST" "curl -s -H 'Host: $SITE_HOST' http://127.0.0.1/" \
    | grep -o 'egui_demo_app\.js?v=[0-9]*' | head -1 | cut -d= -f2 || true)
  [ "$served" = "$BUILD" ] && break
  sleep 1
done
[ "$served" = "$BUILD" ] || { echo "ERROR: origin serves build '${served:-nothing}', expected '$BUILD'" >&2; exit 1; }
echo "origin serves build $served"

code=$(curl -s -o /dev/null -w '%{http_code}' "https://$SITE_HOST/" || true)
if [ "$code" = 200 ]; then
  echo "https://$SITE_HOST/ OK"
else
  echo "WARNING: https://$SITE_HOST/ returned $code (the origin is fine; check the CDN/DNS)" >&2
fi

echo "=== Deployment complete. Rollback: restore $REMOTE_WEB.bak.$TS ==="
