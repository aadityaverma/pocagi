import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import zlib from "node:zlib";
import { buildExtension, manifestFor, TARGETS } from "../extension/build.mjs";
import { pinsIn } from "../scripts/release_manifest.mjs";
import { fixture, fresh, keysJson } from "./fixtures/release_build/keys.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "pocagi-extbuild-"));
function keysFile(k) {
  const f = path.join(tmp(), "keys.json");
  fs.writeFileSync(f, keysJson(k.release, k.rotation));
  return f;
}
function unzip(buf) {
  const out = new Map();
  for (let at = 0; buf.readUInt32LE(at) === 0x04034b50;) {
    const size = buf.readUInt32LE(at + 18), n = buf.readUInt16LE(at + 26);
    const name = buf.subarray(at + 30, at + 30 + n).toString();
    out.set(name, zlib.inflateRawSync(buf.subarray(at + 30 + n, at + 30 + n + size)));
    at += 30 + n + size;
  }
  return out;
}

test("fixture keys are refused and nothing is written", async () => {
  const out = path.join(tmp(), "dist");
  await assert.rejects(buildExtension({ keysFile: keysFile(await fixture()), out }), /TEST ONLY/);
  assert.ok(!fs.existsSync(out));
});

test("each browser zip carries the pins, the floor and every file the manifest names", async () => {
  const keys = await fresh();
  const out = path.join(tmp(), "dist");
  const results = await buildExtension({ keysFile: keysFile(keys), out });
  assert.deepEqual(results.map((r) => r.target), TARGETS);
  for (const r of results) {
    const files = unzip(fs.readFileSync(r.zip));
    const bg = files.get("background.js").toString();
    assert.deepEqual(pinsIn(bg).map((k) => k.keyId).sort(), [keys.release.keyId, keys.rotation.keyId].sort());
    assert.ok(bg.includes("20261223000000"));
    assert.ok(!bg.includes("__PINNED_KEYS__ ===") && !bg.includes('"__MIN_BUILD__"'));
    new vm.Script(bg); // parses as a classic script
    const m = JSON.parse(files.get("manifest.json"));
    for (const f of [m.action.default_popup, ...Object.values(m.icons), "popup.js", "boot.html", "boot.js"]) assert.ok(files.has(f), f);
    assert.deepEqual(files.get("popup.js"), fs.readFileSync(path.join(r.dir, "popup.js")));
  }
  // deterministic
  const again = await buildExtension({ keysFile: keysFile(keys), out: path.join(tmp(), "dist") });
  assert.deepEqual(fs.readFileSync(again[0].zip), fs.readFileSync(results[0].zip));
});

test("permissions stay minimal; only Firefox and Safari get browser_specific_settings", () => {
  for (const t of TARGETS) {
    const m = manifestFor(t);
    assert.equal(m.manifest_version, 3);
    assert.deepEqual(m.permissions, ["storage", "alarms"]);
    assert.deepEqual(m.host_permissions, ["https://pocagi.com/*"]);
    for (const k of ["optional_permissions", "content_scripts", "web_accessible_resources", "externally_connectable"]) assert.equal(m[k], undefined);
    assert.equal(!!m.browser_specific_settings, t === "firefox" || t === "safari");
    assert.equal(!!m.background.service_worker, t !== "firefox");
  }
});

test("Safari: MV3 service worker, Safari 17+, no COEP/COOP keys, and the offline copy is off", async () => {
  const m = manifestFor("safari");
  assert.equal(m.background.service_worker, "background.js");
  assert.equal(m.browser_specific_settings.safari.strict_min_version, "17.0");
  assert.equal(m.cross_origin_embedder_policy, undefined);
  assert.equal(m.cross_origin_opener_policy, undefined);
  const results = await buildExtension({ keysFile: keysFile(await fresh()), out: path.join(tmp(), "dist") });
  const bg = (t) => fs.readFileSync(path.join(results.find((r) => r.target === t).dir, "background.js"), "utf8");
  assert.match(bg("safari"), /offlineSupported: isWorker && (false|!1)/);
  assert.match(bg("chrome"), /offlineSupported: isWorker && (true|!0)/);
});
