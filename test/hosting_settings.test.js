import { test } from "node:test";
import assert from "node:assert/strict";
import { createHostingSettings, installHostingSettings, normalize, onMobileData, STORAGE_KEY, CONSENT_TEXT, DEFAULTS } from "../src/release/hosting_settings.js";
import { CATEGORIES, install } from "../src/privacy_meter.js";
import { BundlePeers, DEFAULT_CAPS, MB } from "../src/release/peer.js";

const mem = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), m }; };
const hubOf = (extra = {}) => new BundlePeers({ committed: () => [{ build: "7", manifestHash: "a", chunks: [], manifest: "{}" }], ...extra });

test("default is off, 500 MB, 2 uploads", () => {
  assert.deepEqual(DEFAULTS, { enabled: false, dailyMB: 500, maxUploads: 2, notOnMobileData: true });
  const api = createHostingSettings({ storage: mem() });
  assert.deepEqual(api.get(), DEFAULTS);
  assert.equal(api.status().reason, "off");
  assert.equal(DEFAULT_CAPS.enabled, false);
});

test("consent text names the IP and the traffic", () => {
  assert.match(CONSENT_TEXT, /IP address/);
  assert.match(CONSENT_TEXT, /pocagi traffic/);
  assert.match(CONSENT_TEXT, /off unless/);
});

test("normalize clamps and ignores junk", () => {
  assert.equal(normalize({ maxUploads: 9 }).maxUploads, 2);
  assert.equal(normalize({ maxUploads: 0 }).maxUploads, 1);
  assert.equal(normalize({ dailyMB: 1e9 }).dailyMB, 5000);
  assert.equal(normalize({ dailyMB: "x" }).dailyMB, 500);
  assert.equal(normalize({ enabled: "yes" }).enabled, false);
  assert.equal(normalize(null).enabled, false);
});

test("set persists and a fresh instance reads it; corrupt storage gives defaults", () => {
  const st = mem();
  createHostingSettings({ storage: st }).set({ enabled: true, dailyMB: 120 });
  const b = createHostingSettings({ storage: st });
  assert.equal(b.get().enabled, true);
  assert.equal(b.get().dailyMB, 120);
  st.setItem(STORAGE_KEY, "{nope");
  assert.deepEqual(createHostingSettings({ storage: st }).get(), DEFAULTS);
});

test("set configures the hub: opt-in, daily bytes, max uploads", () => {
  const hub = hubOf();
  const api = createHostingSettings({ storage: mem(), getHub: () => hub });
  api.set({ enabled: true, dailyMB: 50, maxUploads: 1 });
  assert.equal(hub.caps.enabled, true);
  assert.equal(hub.caps.dailyBytes, 50 * MB);
  assert.equal(hub.caps.maxUploads, 1);
  api.set({ enabled: false });
  assert.equal(hub.caps.enabled, false);
});

test("not on mobile data switches the hub off while cellular or save-data", () => {
  const hub = hubOf();
  const nav = { connection: { type: "cellular" } };
  const api = createHostingSettings({ storage: mem(), getHub: () => hub, nav });
  api.set({ enabled: true });
  assert.equal(hub.caps.enabled, false);
  assert.equal(api.status().reason, "mobile-data");
  nav.connection.type = "wifi";
  api.apply();
  assert.equal(hub.caps.enabled, true);
  nav.connection.saveData = true;
  api.apply();
  assert.equal(hub.caps.enabled, false);
  api.set({ notOnMobileData: false });
  assert.equal(hub.caps.enabled, true);
  assert.equal(onMobileData({}), false);
});

test("status counts peers, today's bytes and the build", () => {
  const hub = hubOf();
  const api = createHostingSettings({ storage: mem(), getHub: () => hub });
  api.set({ enabled: true });
  hub.charge("p1", 3 * MB);
  hub.peers.set("p1", { bad: false });
  hub.peers.set("p2", { bad: true });
  const s = api.status();
  assert.equal(s.serving, true);
  assert.equal(s.peers, 1);
  assert.equal(s.build, "7");
  assert.equal(s.servedToday, 3 * MB);
  hub.charge("p1", 500 * MB);
  assert.equal(api.status().reason, "daily-cap");
  assert.equal(api.status().serving, false);
});

test("installHostingSettings configures a hub that appears later; default serves nothing", () => {
  const g = { localStorage: mem(), navigator: {} };
  const api = installHostingSettings(g);
  const hub = hubOf();
  g.pocagiBundle = hub;
  assert.equal(hub.caps.enabled, false);
  api.set({ enabled: true });
  assert.equal(hub.caps.enabled, true);
  assert.equal(installHostingSettings(g), api);
  const g2 = { localStorage: mem() };
  g2.localStorage.setItem(STORAGE_KEY, JSON.stringify({ enabled: true, dailyMB: 20 }));
  installHostingSettings(g2);
  const h2 = hubOf();
  g2.pocagiBundle = h2;
  assert.equal(h2.caps.enabled, true);
  assert.equal(h2.caps.dailyBytes, 20 * MB);
});

test("meter has a hosting category fed by hub.markServed", () => {
  assert.ok(CATEGORIES.includes("hosting"));
  const scope = { location: { href: "https://pocagi.com/" } };
  const meter = install(scope);
  const hub = hubOf({ meter });
  hub.markServed(1234);
  assert.equal(meter.snapshot().hosting.sent, 1234);
  assert.equal(meter.snapshot().hosting.received, 0);
  const api = createHostingSettings({ storage: mem(), getHub: () => hub, meter });
  assert.equal(api.status().servedSession, 1234);
});
