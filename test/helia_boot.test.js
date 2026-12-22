import test from "node:test";
import assert from "node:assert/strict";
import { defaultBoot, params } from "../src/helia_params.js";

const at = (href) => { const u = new URL(href); return { location: { search: u.search, hostname: u.hostname } }; };

test("Helia boots from the pocagi relay on the public site, and from nothing locally", () => {
  assert.deepEqual(defaultBoot("pocagi.com"), ["/dns4/relay.pocagi.com/tcp/443/wss"]);
  assert.deepEqual(defaultBoot("www.pocagi.com"), ["/dns4/relay.pocagi.com/tcp/443/wss"]);
  assert.deepEqual(defaultBoot("vps.tail0.ts.net"), ["/dns4/vps.tail0.ts.net/tcp/8443/wss"]);
  for (const h of ["localhost", "127.0.0.1", "app.localhost", "x.test", "[::1]", "10.0.0.5", ""]) assert.deepEqual(defaultBoot(h), [], h);
  assert.deepEqual(params(at("https://pocagi.com/#Swarm")).boot, ["/dns4/relay.pocagi.com/tcp/443/wss"]);
  assert.deepEqual(params(at("https://pocagi.com/?helia_boot=/ip4/1.2.3.4/tcp/1/ws")).boot, ["/ip4/1.2.3.4/tcp/1/ws"]);
  assert.deepEqual(params(at("https://pocagi.com/?helia_boot=")).boot, [], "empty turns the default off");
});

test("model sharing alone uses the room-only config; signal=helia keeps the full one", () => {
  assert.equal(params(at("https://pocagi.com/?share_model=1")).only, true);
  assert.equal(params(at("https://pocagi.com/?share_model=1&signal=nostr")).only, true);
  assert.equal(params(at("https://pocagi.com/?share_model=1&signal=helia")).only, false);
  assert.equal(params(at("https://pocagi.com/")).only, false);
  assert.equal(params(at("https://pocagi.com/?helia_only=1")).only, true);
});
