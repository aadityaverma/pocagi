import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { fresh, keysJson } from "./fixtures/release_build/keys.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOOK = path.join(ROOT, "scripts/release_hook.sh");
const BUILD = "20261223120000";
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "pocagi-relhook-"));

function tree() {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "index.html"), `<script src="./pwa.js?v=${BUILD}"></script>`);
  fs.writeFileSync(path.join(dir, "pwa.js"), "1");
  fs.writeFileSync(path.join(dir, "sw.js"), `const BUILD = "${BUILD}";`);
  return dir;
}
function hook(dir, env) {
  const clean = { ...process.env };
  for (const k of Object.keys(clean)) if (k.startsWith("POCAGI_")) delete clean[k];
  return spawnSync("bash", [HOOK, dir, BUILD], { encoding: "utf8", env: { ...clean, ...env } });
}

test("hook is a no-op unless POCAGI_RELEASE=1", () => {
  const dir = tree(), out = path.join(tmp(), "out");
  for (const env of [{}, { POCAGI_RELEASE: "0" }, { POCAGI_RELEASE: "" }]) {
    const r = hook(dir, { ...env, POCAGI_RELEASE_OUT: out });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout + r.stderr, "");
  }
  assert.ok(!fs.existsSync(out));
});

test("opt-in without a signing key: unsigned manifest only, exit 0", async () => {
  const k = await fresh();
  const dir = tree(), out = path.join(tmp(), "out"), keys = path.join(tmp(), "keys.json");
  fs.writeFileSync(keys, keysJson(k.release, k.rotation));
  const r = hook(dir, { POCAGI_RELEASE: "1", POCAGI_RELEASE_OUT: out, POCAGI_RELEASE_KEYS: keys, POCAGI_RELEASE_SEED_ENV: "NO_SUCH_SEED_VAR" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /left unsigned/);
  assert.deepEqual(fs.readdirSync(out), ["manifest.unsigned.json"]);
  const m = JSON.parse(fs.readFileSync(path.join(out, "manifest.unsigned.json"), "utf8"));
  assert.equal(m.build, BUILD);
  assert.deepEqual(m.files.map((f) => f.path), ["index.html", "pwa.js"]);
});

test("opt-in with a seed in the named env var: signed manifest, verified, plus announcement", async () => {
  const k = await fresh();
  const dir = tree(), out = path.join(tmp(), "out"), keys = path.join(tmp(), "keys.json");
  fs.writeFileSync(keys, keysJson(k.release, k.rotation));
  const r = hook(dir, { POCAGI_RELEASE: "1", POCAGI_RELEASE_OUT: out, POCAGI_RELEASE_KEYS: keys, POCAGI_RELEASE_SEED_ENV: "MY_SEED", MY_SEED: k.release.seed, POCAGI_RELEASE_PREV: "20261222093000" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readdirSync(out).sort(), ["latest.json", `manifest-${BUILD}.json`, "manifest.unsigned.json"]);
  const m = JSON.parse(fs.readFileSync(path.join(out, `manifest-${BUILD}.json`), "utf8"));
  assert.equal(m.sig.length, 128);
  assert.equal(m.prev, "20261222093000");
  assert.equal(JSON.parse(fs.readFileSync(path.join(out, "latest.json"), "utf8")).build, BUILD);
  assert.ok(!(r.stdout + r.stderr).includes(k.release.seed));
});

test("opt-in with no keys file: note and exit 0 (existing builds keep working)", () => {
  const out = path.join(tmp(), "out");
  const r = hook(tree(), { POCAGI_RELEASE: "1", POCAGI_RELEASE_OUT: out, POCAGI_RELEASE_KEYS: "/nonexistent/keys.json" });
  assert.equal(r.status, 0);
  assert.match(r.stderr, /does not exist/);
  assert.ok(!fs.existsSync(out));
});

test("opt-in with a bad tree fails the build (unknown extension)", async () => {
  const k = await fresh();
  const dir = tree(), keys = path.join(tmp(), "keys.json");
  fs.writeFileSync(keys, keysJson(k.release, k.rotation));
  fs.writeFileSync(path.join(dir, "oops.txt"), "x");
  const r = hook(dir, { POCAGI_RELEASE: "1", POCAGI_RELEASE_OUT: path.join(tmp(), "out"), POCAGI_RELEASE_KEYS: keys });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /unknown file extension/);
});

test("build.sh wires the hook and the pins step", () => {
  const sh = fs.readFileSync(path.join(ROOT, "build.sh"), "utf8");
  assert.match(sh, /node scripts\/release_manifest\.mjs pins --file "\$OUT_DIR\/sw\.js"/);
  assert.match(sh, /bash scripts\/release_hook\.sh "\$OUT_DIR" "\$BUILD_ID"/);
  assert.ok(sh.indexOf("release_hook.sh") > sh.indexOf("Optimizing WASM"), "hook runs after the last file is written");
  assert.equal(spawnSync("bash", ["-n", path.join(ROOT, "build.sh")]).status, 0);
});
