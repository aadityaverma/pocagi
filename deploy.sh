#!/bin/bash
set -euo pipefail

# Configuration
REMOTE_HOST="oracle-mumbai"
REMOTE_WEB="/home/ubuntu/egui_demo/web_demo/"
REMOTE_APP="/home/ubuntu/app.ts"
LOCAL_DIR="web_demo/"

cd "$(dirname "$0")"

echo "=== Syncing artifacts to $REMOTE_HOST:$REMOTE_WEB ==="
rsync -avz --progress "$LOCAL_DIR" "$REMOTE_HOST:$REMOTE_WEB"

echo "=== Syncing server (server/app.ts -> $REMOTE_APP) ==="
# app.ts is version-controlled here and deployed from here; do not edit it
# in place on the VPS or the next deploy will silently overwrite the change.
rsync -avz server/app.ts "$REMOTE_HOST:$REMOTE_APP"

echo "=== Restarting webserver.service ==="
# The unit owns port 80. Never start a second copy by hand: it wins the bind
# and leaves systemd crash-looping on EADDRINUSE.
ssh "$REMOTE_HOST" 'sudo systemctl restart webserver && sleep 2 && systemctl is-active webserver'

echo "=== Verifying ==="
for i in $(seq 1 10); do
  code=$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: pocagi.com' http://<origin-ip>/ || true)
  if [ "$code" = "200" ]; then
    echo "origin OK ($code)"
    break
  fi
  sleep 1
done
[ "$code" = "200" ] || { echo "ERROR: origin returned $code" >&2; exit 1; }

echo "=== Deployment complete! ==="
