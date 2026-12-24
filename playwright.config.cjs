// Swarm e2e config. Run via `npm run test:e2e` (test/e2e/run.sh resolves Playwright).
const path = require("node:path");
const os = require("node:os");
const { defineConfig } = require("@playwright/test");
require("./test/e2e/helpers.cjs"); // picks this run's signalling room (E2E_ROOM) before workers start

const root =
  process.env.POCAGI_ROOT ||
  path.join(os.homedir(), "pocagi", "web_demo");
// Release-signing CLIs started by specs must never read the real key from the macOS Keychain
// (scripts/release_manifest.mjs, keychainBlocked). Set here so every worker and child inherits it.
process.env.POCAGI_NO_KEYCHAIN = "1";
const port = Number(process.env.E2E_PORT || 8787);

module.exports = defineConfig({
  testDir: "test/e2e",
  testMatch: /.*\.spec\.cjs$/,
  fullyParallel: false,
  workers: 1,
  timeout: 120_000,
  reporter: "list",
  use: {
    // E2E_CHANNEL=chrome uses the installed Google Chrome instead of Playwright's
    // downloaded Chromium (useful when ~/Library/Caches/ms-playwright is empty).
    channel: process.env.E2E_CHANNEL || undefined,
    launchOptions: {
      args: [
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        "--disable-backgrounding-occluded-windows",
      ],
    },
  },
  webServer: {
    command: "bun server/app.ts",
    port,
    reuseExistingServer: !process.env.CI,
    env: {
      POCAGI_ROOT: root,
      PORT: String(port),
      POCAGI_ALLOW_LOCALHOST: "1",
    },
  },
});
