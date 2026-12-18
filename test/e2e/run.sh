#!/bin/bash
# Runs the Playwright swarm e2e. Uses @playwright/test from node_modules if
# resolvable, else from $PW_PREFIX (default ../.pw next to the worktree, i.e.
# `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install --prefix <dir> @playwright/test@1.49.1`).
set -e
cd "$(dirname "$0")/../.."
if [ -d node_modules/@playwright/test ]; then
  PW_NM="$PWD/node_modules"
else
  PW_PREFIX="${PW_PREFIX:-$PWD/../.pw}"
  PW_NM="$PW_PREFIX/node_modules"
  [ -d "$PW_NM/@playwright/test" ] || { echo "@playwright/test not found; see header of $0" >&2; exit 1; }
fi
export NODE_PATH="$PW_NM${NODE_PATH:+:$NODE_PATH}"
exec node "$PW_NM/@playwright/test/cli.js" test -c playwright.config.cjs "$@"
