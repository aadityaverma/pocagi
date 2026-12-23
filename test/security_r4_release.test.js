// R4 security review: build, deploy and wiring findings (docs/W4-security-review.md). todo = not fixed yet.
// Several are static checks of the scripts: the gap is a missing step, so there is nothing to execute.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { fresh, keysJson } from "./fixtures/release_build/keys.mjs";
import { createHash } from "node:crypto";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { loadKeys, buildManifest, signManifest, CHUNK_SIZE } from "../scripts/release_manifest.mjs";
import { verifyCar, packBuild, main as carMain } from "../scripts/release_car.mjs";
import { carHeader, varint, cat } from "../src/release/helia.js";
import { K, PINS, NOW, B_OLD, fakeStore, fakeSw } from "./release_update_helpers.mjs";
import { Updater } from "../src/release/update.js";
import { signRecord } from "../src/release/manifest.js";
import { ModelShare, sharedUploadSlots } from "../src/model_share.js";

const TODO = { todo: true };
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("R4-03 a signed revoke record published on the origin reaches the service worker", async () => {
  const revoke = await signRecord("revoke", { schema: "pocagi.revoke/v1", seq: 1, createdAt: "2026-12-23T10:00:00Z", builds: [B_OLD], keys: [], keyId: K.rotation_A.keyId }, K.rotation_A.seed);
  const store = fakeStore();
  const sw = fakeSw({ store });
  const fetch = async (url) => (String(url).endsWith("release/revoke-1.json") ? new Response(JSON.stringify(revoke)) : new Response("", { status: 404 }));
  const u = new Updater({ pinned: PINS, store, sw, fetch, now: () => NOW, origin: "https://pocagi.test/" });
  await u.checkOrigin();
  assert.ok(sw.log.includes("trust-record"));
});

test("R4-05 build.sh pins the release keys into the page bundle too (else bootRelease is inert)", async () => {
  assert.match(read("build.sh"), /pins --file "\$OUT_DIR\/webllm_bridge\.js"/);
  // and on the real bundle the placeholder is there to be replaced, and the pinned keys end up in it
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "r4-"));
  try {
    const out = path.join(dir, "webllm_bridge.js"), keys = path.join(dir, "keys.json");
    const root = fileURLToPath(new URL("..", import.meta.url));
    const b = spawnSync("npx", ["--no-install", "esbuild", "src/webllm_bridge.js", "--bundle", "--format=iife", "--global-name=webllm", `--outfile=${out}`, "--log-level=error"], { cwd: root, encoding: "utf8" });
    assert.equal(b.status, 0, b.stderr);
    assert.ok(fs.readFileSync(out, "utf8").includes("__PINNED_KEYS__"), "the unpinned bundle has the placeholder");
    const k = await fresh();
    fs.writeFileSync(keys, keysJson(k.release, k.rotation));
    const p = spawnSync(process.execPath, [path.join(root, "scripts/release_manifest.mjs"), "pins", "--file", out, "--keys", keys], { encoding: "utf8" });
    assert.equal(p.status, 0, p.stderr);
    const text = fs.readFileSync(out, "utf8");
    assert.ok(!text.includes("__PINNED_KEYS__") && text.includes(k.release.pk) && text.includes(k.rotation.pk));
    assert.equal(spawnSync(process.execPath, ["--check", out]).status, 0, "the pinned bundle still parses");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("R4-05 the hosting settings bridge is part of some page bundle", () => {
  assert.match(read("src/webllm_bridge.js") + read("build.sh") + read("package.json"), /hosting_settings/);
});

test("R4-06 a release build puts the signed manifest where sw.js install fetches it", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "r4-"));
  try {
    const root = fileURLToPath(new URL("..", import.meta.url));
    const site = path.join(dir, "web_demo"), rec = path.join(dir, "rec"), keys = path.join(rec, "keys.json");
    const BUILD = "20261223120000";
    const k = await fresh();
    fs.mkdirSync(site);
    fs.mkdirSync(rec);
    fs.writeFileSync(keys, keysJson(k.release, k.rotation));
    fs.writeFileSync(path.join(site, "index.html"), `<script src="./egui_demo_app.js?v=${BUILD}"></script>`);
    fs.writeFileSync(path.join(site, "big.wasm"), Buffer.alloc(CHUNK_SIZE + 3, 7));
    fs.writeFileSync(path.join(site, "sw.js"), `const BUILD = "${BUILD}"; const P = __PINNED_KEYS__;`);
    fs.writeFileSync(path.join(rec, "revoke-1.json"), JSON.stringify(await signRecord("revoke", { schema: "pocagi.revoke/v1", seq: 1, createdAt: "2026-12-23T10:00:00Z", builds: [B_OLD], keys: [], keyId: k.rotation.keyId }, k.rotation.seed)));
    const node = (...a) => spawnSync(process.execPath, [path.join(root, "scripts/release_manifest.mjs"), ...a], { encoding: "utf8" });
    assert.equal(node("pins", "--file", path.join(site, "sw.js"), "--keys", keys).status, 0);
    const gate = () => node("check-publish", site, "--build", BUILD);
    // pinned but not signed and published: deploy refuses
    assert.match(gate().stderr, /manifest-20261223120000\.json is missing/);
    const env = { ...process.env, POCAGI_RELEASE: "1", POCAGI_RELEASE_OUT: path.join(dir, "out"), POCAGI_RELEASE_KEYS: keys, POCAGI_RELEASE_SEED_ENV: "MY_SEED", MY_SEED: k.release.seed };
    delete env.POCAGI_MIRROR; delete env.POCAGI_RELEASE_PREV; delete env.POCAGI_RELEASE_RECORDS;
    const hook = () => spawnSync("bash", [path.join(root, "scripts/release_hook.sh"), site, BUILD], { encoding: "utf8", env });
    const h = hook();
    assert.equal(h.status, 0, h.stderr + h.stdout);
    // the URLs src/release/update.js and src/pwa/staging.js request, relative to the site root
    const at = (u) => fs.readFileSync(path.join(site, u));
    const m = JSON.parse(at(`release/manifest-${BUILD}.json`));
    assert.equal(JSON.parse(at("release/latest.json")).build, BUILD);
    assert.equal(JSON.parse(at("release/revoke-1.json")).seq, 1);
    for (const c of m.files.flatMap((f) => f.chunks)) assert.equal(createHash("sha256").update(at(`release/chunk/${c}`)).digest("hex"), c);
    assert.ok(!m.files.some((f) => f.path.startsWith("release/")));
    assert.equal(gate().status, 0, gate().stderr);
    // a second run over a dir that already has release/ works and gives the same file list
    assert.equal(hook().status, 0);
    assert.deepEqual(JSON.parse(at(`release/manifest-${BUILD}.json`)).files, m.files);
    // a file changed after signing, a lost chunk, and a forged record are each refused
    fs.appendFileSync(path.join(site, "big.wasm"), "x");
    assert.match(gate().stderr, /does not match its signed manifest/);
    assert.equal(hook().status, 0);
    assert.equal(gate().status, 0, gate().stderr);
    fs.rmSync(path.join(site, "release/chunk", m.files[0].chunks[0]));
    assert.match(gate().stderr, /chunk [0-9a-f]{64} is missing/);
    assert.equal(hook().status, 0);
    fs.writeFileSync(path.join(rec, "revoke-2.json"), JSON.stringify({ schema: "pocagi.revoke/v1", seq: 2, createdAt: "2026-12-23T10:00:00Z", builds: [], keys: [], keyId: k.rotation.keyId, sig: "0".repeat(128) }));
    assert.notEqual(hook().status, 0);
    // deploy.sh runs the gate before it touches the server
    const sh = read("deploy.sh");
    assert.ok(sh.indexOf('check-publish "$LOCAL_DIR"') > 0 && sh.indexOf("check-publish") < sh.indexOf('ssh "$REMOTE_HOST"'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("R4-21 sign re-verifies the build directory, paths, types and stamp first", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "r4-"));
  try {
    const tool = fileURLToPath(new URL("../scripts/release_manifest.mjs", import.meta.url));
    const site = path.join(dir, "site"), keys = path.join(dir, "keys.json"), unsigned = path.join(dir, "u.json"), out = path.join(dir, "s.json");
    const BUILD = "20261223120000";
    const k = await fresh();
    fs.mkdirSync(site);
    fs.writeFileSync(keys, keysJson(k.release, k.rotation));
    const reset = () => {
      fs.writeFileSync(path.join(site, "index.html"), `<script src="./a.js?v=${BUILD}"></script>`);
      fs.writeFileSync(path.join(site, "a.js"), "1");
      fs.writeFileSync(path.join(site, "sw.js"), `const BUILD = "${BUILD}";`);
    };
    reset();
    const good = await buildManifest(site, { keysFile: keys, build: BUILD });
    const sign = (m, ...extra) => {
      fs.writeFileSync(unsigned, JSON.stringify(m));
      fs.rmSync(out, { force: true });
      return spawnSync(process.execPath, [tool, "sign", unsigned, "--keys", keys, "--seed-stdin", "--no-keychain", "--out", out, ...extra], { encoding: "utf8", input: k.release.seed });
    };
    const refused = (m, why) => {
      const r = sign(m, "--dir", site);
      assert.equal(r.status, 1, r.stderr);
      assert.match(r.stderr, why);
      assert.ok(!fs.existsSync(out));
    };
    assert.equal(sign(good).status, 2, "no --dir");
    assert.ok(!fs.existsSync(out));
    const file = good.files[0];
    refused({ ...good, files: [{ ...file, sha256: "0".repeat(64) }, good.files[1]] }, /sha256 differs/);
    refused({ ...good, files: [{ ...file, type: "text/html; charset=utf-8" }, good.files[1]] }, /type/);
    refused({ ...good, files: [{ ...file, path: "../a.js" }, good.files[1]] }, /\. or \.\. segment/);
    refused({ ...good, files: [file] }, /not in the manifest/);
    refused({ ...good, build: "20261223130000" }, /index\.html is stamped/);
    refused({ ...good, build: "29991223120000" }, /in the future/);
    refused({ ...good, prev: good.build }, /prev/);
    fs.writeFileSync(path.join(site, "a.js"), "2");
    refused(good, /sha256 differs/);
    reset();
    fs.writeFileSync(path.join(site, "sw.js"), "stale");
    refused(good, /sw\.js is not stamped/);
    reset();
    const r = sign(good, "--dir", site);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`${file.sha256}  ${file.size}  ${file.path.replace(".", "\\.")}`));
    assert.ok(!(r.stdout + r.stderr).includes(k.release.seed));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// A hand-built CAR: the packer refuses to make one like this, an attacker would not.
const pbBytes = (field, b) => cat([varint(field * 8 + 2), varint(b.length), b]);
const pbInt = (field, n) => cat([varint(field * 8), varint(n)]);
async function evilCar(entries) {
  const blocks = [];
  const add = async (code, bytes) => {
    const cid = CID.createV1(code, await sha256.digest(bytes));
    blocks.push({ cid, bytes });
    return cid;
  };
  const node = (unixfsType, links, data) => add(0x70, cat([
    ...links.map(([name, cid]) => pbBytes(2, cat([pbBytes(1, cid.bytes), pbBytes(2, Buffer.from(name)), pbInt(3, 1)]))),
    pbBytes(1, cat([pbInt(1, unixfsType), ...(data ? [pbBytes(2, data)] : [])])),
  ]));
  const build = async (tree) => {
    const links = [];
    for (const [name, v] of Object.entries(tree).sort()) {
      if (typeof v === "string") links.push([name, await add(0x55, Buffer.from(v))]);
      else if (v.symlink) links.push([name, await node(4, [], Buffer.from(v.symlink))]);
      else links.push([name, await build(v)]);
    }
    return node(1, links);
  };
  const root = await build(entries);
  return cat([carHeader([root.bytes]), ...blocks.flatMap((b) => [varint(b.cid.bytes.length + b.bytes.length), b.cid.bytes, b.bytes])]);
}

test("R4-16 a malicious CAR is refused and writes nothing, and the signature is checked before the files", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "r4-"));
  try {
    const keys = path.join(dir, "keys.json"), out = path.join(dir, "a", "b", "out");
    const k = await fresh();
    fs.writeFileSync(keys, keysJson(k.release, k.rotation));
    const manifest = JSON.stringify({ schema: "pocagi.release/v1", build: "20261223120000", keyId: k.release.keyId, sig: "0".repeat(128), chunkSize: CHUNK_SIZE, files: [] });
    const release = { "manifest-20261223120000.json": manifest };
    const cases = [
      [{ release, "..": { "evil-dotdot": "x" } }, /unsafe path/],
      [{ release, ok: { "..": { "..": { "evil-deep": "x" } } } }, /unsafe path/],
      [{ release, "../../evil-slash": "x" }, /unsafe path/],
      [{ release, [path.join(dir, "evil-abs")]: "x" }, /unsafe path/],
      [{ release, "a\\..\\evil-back": "x" }, /unsafe path/],
      [{ release, link: { symlink: dir } }, /symlink/],
    ];
    const tmpBefore = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("pocagi-mirror-")).length;
    for (const [tree, why] of cases) {
      const car = await evilCar(tree);
      await assert.rejects(verifyCar(car, keys), why);
      const carFile = path.join(dir, "evil.car");
      fs.writeFileSync(carFile, car);
      await assert.rejects(carMain(["unpack", carFile, out], { out() {}, err() {} }), why);
      assert.ok(!fs.existsSync(out));
    }
    assert.deepEqual(fs.readdirSync(dir).sort(), ["evil.car", "keys.json"]);
    // a forged manifest: refused on the signature alone, before any file is looked at or written
    const forged = await verifyCar(await evilCar({ release, "index.html": "x" }), keys);
    assert.deepEqual(forged.errs, ["signature does not verify"]);
    await assert.rejects(verifyCar(await evilCar({ release }), undefined), /keys file/);
    assert.equal(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("pocagi-mirror-")).length, tmpBefore);
    assert.doesNotMatch(read("scripts/release_car.mjs").slice(read("scripts/release_car.mjs").indexOf("function verifyCar"), read("scripts/release_car.mjs").indexOf("function main")), /writeFile|mkdir/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("R4-16 verify compares sw.js, the sidecar and the announcement too", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "r4-"));
  try {
    const BUILD = "20261223120000";
    const site = path.join(dir, "site"), keys = path.join(dir, "keys.json"), out = path.join(dir, "out");
    const k = await fresh();
    fs.mkdirSync(site);
    fs.writeFileSync(keys, keysJson(k.release, k.rotation));
    fs.writeFileSync(path.join(site, "index.html"), "<html></html>");
    fs.writeFileSync(path.join(site, "sw.js"), "sw");
    const signed = await signManifest(await buildManifest(site, { keysFile: keys, build: BUILD }), k.release.seed, await loadKeys(keys));
    const manifestFile = path.join(dir, `manifest-${BUILD}.json`), latestFile = path.join(dir, "latest.json");
    fs.writeFileSync(manifestFile, JSON.stringify(signed));
    fs.writeFileSync(latestFile, JSON.stringify({ schema: "pocagi.latest/v1", build: BUILD, keyId: k.release.keyId, sig: "0".repeat(128) }));
    const bad = await packBuild(site, { manifestFile, latestFile, outDir: out });
    assert.match((await verifyCar(fs.readFileSync(bad.carFile), keys)).errs.join(), /latest\.json/);
    const good = await packBuild(site, { manifestFile, outDir: out });
    const car = fs.readFileSync(good.carFile);
    assert.deepEqual((await verifyCar(car, keys, { dir: site, sidecar: good.meta })).errs, []);
    assert.match((await verifyCar(car, keys, { sidecar: { ...good.meta, rootCid: "bafyother" } })).errs.join(), /sidecar rootCid/);
    fs.writeFileSync(path.join(site, "sw.js"), "other");
    assert.match((await verifyCar(car, keys, { dir: site })).errs.join(), /sw\.js differs/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("R4-20 every committed test key is refused as a release pin", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "r4-"));
  const file = path.join(dir, "keys.json");
  const k = (x, role) => ({ keyId: x.keyId, pk: x.pk, role });
  try {
    for (const x of Object.values(K)) { // every one of these seeds is in the repo
      const role = x.role === "rotation" ? "rotation" : "release";
      fs.writeFileSync(file, JSON.stringify({ keys: [k(x, role)] }));
      await assert.rejects(loadKeys(file, { needRotation: false }), /TEST ONLY/, x.keyId);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("R4-19 model_share counts its uploads against the shared slot counter", async () => {
  const slots = sharedUploadSlots();
  let release;
  const gate = new Promise((r) => (release = r));
  const share = new ModelShare({ listCachedShards: async () => [], readCached: () => gate });
  const sent = [];
  const ch = { readyState: "open", bufferedAmount: 0, send: (d) => sent.push(d) };
  share.addPeer("p", ch);
  const want = (id) => ch.onmessage({ data: JSON.stringify({ t: "want", id, url: "https://x/params_shard_0.bin" }) });
  slots.n += 1; // a channel-2 upload is in flight
  want(1);
  want(2);
  assert.equal(slots.n, 2);
  assert.ok(sent.some((d) => typeof d === "string" && JSON.parse(d).t === "busy" && JSON.parse(d).id === 2));
  release(null);
  await new Promise((r) => setTimeout(r, 5));
  slots.n -= 1;
  assert.equal(slots.n, 0);
});
