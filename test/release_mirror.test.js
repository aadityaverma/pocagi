// S4 mirror: CAR/CID determinism, manifest inclusion, unpack == build dir, URL rewriting under /ipfs/<cid>/.
// Fixture keys only (fresh per run); Node only, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { fresh, keysJson } from "./fixtures/release_build/keys.mjs";
import * as R from "../scripts/release_manifest.mjs";
import * as C from "../scripts/release_car.mjs";
import * as M from "../src/release/mirror.js";
import { relPath, decide } from "../src/pwa/routes.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BUILD = "20261223120000";
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "pocagi-mirror-"));
const INDEX = `<!doctype html><link rel="manifest" href="./manifest.webmanifest"><script src="./pwa.js?v=${BUILD}"></script><script src="./egui_demo_app.js?v=${BUILD}"></script>`;

function fakeApp(order = 0) {
  const dir = tmp();
  const files = {
    "index.html": INDEX,
    "pwa.js": "register('./sw.js')",
    "sw.js": "// sw " + BUILD,
    "manifest.webmanifest": "{}",
    "egui_demo_app_bg.wasm": Buffer.alloc(R.CHUNK_SIZE * 2 + 5, 7),
    "ocr/eng.traineddata.gz": Buffer.alloc(300000, 9),
    "ocr/worker.js": "w",
    "empty.json": "",
  };
  const names = Object.keys(files);
  if (order) names.reverse();
  for (const n of names) {
    fs.mkdirSync(path.dirname(path.join(dir, n)), { recursive: true });
    fs.writeFileSync(path.join(dir, n), files[n]);
    fs.utimesSync(path.join(dir, n), order ? 1e9 : 2e9, order ? 1e9 : 2e9);
  }
  return dir;
}

async function signedBuild(order = 0, k = null) {
  k = k ?? await fresh();
  const dir = fakeApp(order);
  const keysFile = path.join(tmp(), "keys.json");
  fs.writeFileSync(keysFile, keysJson(k.release, k.rotation));
  const m = await R.buildManifest(dir, { keysFile, build: BUILD });
  const signed = await R.signManifest(m, k.release.seed, await R.loadKeys(keysFile));
  const out = tmp();
  const manifestFile = path.join(out, `manifest-${BUILD}.json`);
  fs.writeFileSync(manifestFile, R.manifestText(signed));
  return { k, dir, keysFile, signed, out, manifestFile };
}

test("same build, same CID and same CAR bytes, whatever the file order or mtimes", async () => {
  const k = await fresh();
  const a = await signedBuild(0, k), b = await signedBuild(1, k);
  const ra = await C.packBuild(a.dir, { manifestFile: a.manifestFile, outDir: a.out });
  const rb = await C.packBuild(b.dir, { manifestFile: b.manifestFile, outDir: b.out });
  assert.match(ra.meta.rootCid, /^bafy[a-z2-7]+$/);
  assert.equal(ra.meta.rootCid, rb.meta.rootCid);
  assert.equal(ra.meta.carSha256, rb.meta.carSha256);
  assert.equal(ra.meta.dnslink, `/ipfs/${ra.meta.rootCid}`);
  // a second pack of the same dir
  const again = await C.packBuild(a.dir, { manifestFile: a.manifestFile, outDir: tmp() });
  assert.equal(again.meta.rootCid, ra.meta.rootCid);
  // one changed byte changes the CID
  fs.appendFileSync(path.join(a.dir, "pwa.js"), "x");
  const changed = await C.packBuild(a.dir, { manifestFile: a.manifestFile, outDir: tmp() });
  assert.notEqual(changed.meta.rootCid, ra.meta.rootCid);
});

test("the signed manifest is in the CAR, byte for byte, and verifies after an unpack; its bytes are not touched", async () => {
  const s = await signedBuild();
  const before = fs.readFileSync(s.manifestFile);
  const r = await C.packBuild(s.dir, { manifestFile: s.manifestFile, outDir: s.out });
  assert.ok(fs.readFileSync(s.manifestFile).equals(before));
  assert.ok(!before.toString().includes(r.meta.rootCid), "the CID must not be inside the signed manifest");
  const { files } = await M.unpackCar(fs.readFileSync(r.carFile));
  assert.ok(Buffer.from(files.get(`release/manifest-${BUILD}.json`)).equals(before));
  const v = await C.verifyCar(fs.readFileSync(r.carFile), s.keysFile);
  assert.deepEqual(v.errs, []);
  assert.equal(v.rootCid, r.meta.rootCid);
  assert.equal(r.meta.manifestHash, R.manifestHash(s.signed));
  // pinned to a different key: the same CAR fails
  const other = await fresh();
  const otherKeys = path.join(tmp(), "k.json");
  fs.writeFileSync(otherKeys, keysJson(other.release, other.rotation));
  const bad = await C.verifyCar(fs.readFileSync(r.carFile), otherKeys);
  assert.ok(bad.errs.some((e) => /not a pinned release key|signature/.test(e)));
});

test("an unpacked CAR byte-matches the build dir (sw.js and empty files included)", async () => {
  const s = await signedBuild();
  const r = await C.packBuild(s.dir, { manifestFile: s.manifestFile, outDir: s.out });
  const { files } = await M.unpackCar(fs.readFileSync(r.carFile));
  const want = new Set([...R.listFiles(s.dir), "sw.js"]);
  assert.deepEqual([...files.keys()].filter((p) => !p.startsWith("release/")).sort(), [...want].sort());
  for (const p of want) assert.ok(Buffer.from(files.get(p)).equals(fs.readFileSync(path.join(s.dir, p))), p);
  // via the CLI too
  const outDir = path.join(tmp(), "un");
  assert.equal(await C.main(["unpack", r.carFile, outDir], { out() {}, err() {} }), 0);
  for (const p of want) assert.ok(fs.readFileSync(path.join(outDir, p)).equals(fs.readFileSync(path.join(s.dir, p))), p);
  assert.ok(fs.existsSync(path.join(outDir, "release", `manifest-${BUILD}.json`)));
});

test("a corrupted CAR block is refused", async () => {
  const s = await signedBuild();
  const r = await C.packBuild(s.dir, { manifestFile: s.manifestFile, outDir: s.out });
  const car = Buffer.from(fs.readFileSync(r.carFile));
  car[car.length - 3] ^= 0xff;
  await assert.rejects(M.readCar(car), /does not match its CID/);
  await assert.rejects(M.readCar(car.subarray(0, car.length - 10)), /truncated|does not match/);
});

test("an unsigned manifest is refused (a mirror of it could not boot)", async () => {
  const s = await signedBuild();
  const { sig: _s, ...unsigned } = s.signed;
  const f = path.join(tmp(), `manifest-${BUILD}.json`);
  fs.writeFileSync(f, JSON.stringify(unsigned));
  await assert.rejects(C.packBuild(s.dir, { manifestFile: f, outDir: tmp() }), /not signed/);
});

test("CAR size of the fixture build is reported", async () => {
  const s = await signedBuild();
  const r = await C.packBuild(s.dir, { manifestFile: s.manifestFile, outDir: s.out });
  const raw = [...M.collectMirrorEntries(s.dir, { manifestFile: s.manifestFile })].reduce((n, e) => n + e.bytes.length, 0);
  console.log(`# fixture CAR: ${r.meta.carBytes} bytes for ${raw} bytes of files, ${r.meta.blocks} blocks, ${r.meta.files} files`);
  assert.ok(r.meta.carBytes < raw * 1.2);
});

// ---- URL rewriting under /ipfs/<cid>/ ----------------------------------------------------------------------------
const CID = "bafybeicqud4f2othgybfhlu4zmofpxegqhj7c7g3cv4dpezkrhuw3bp4e4";
const bases = [
  ["path gateway", M.pathGatewayBase("https://ipfs.io/", CID), `/ipfs/${CID}/`],
  ["subdomain gateway", M.subdomainGatewayBase("dweb.link", CID), "/"],
  ["dnslink gateway", "https://pocagi.com.ipns.dweb.link/", "/"],
];
for (const [name, base, basePath] of bases) {
  test(`index.html's URLs and the worker scope stay inside the base (${name})`, () => {
    const u = new URL(base);
    const urls = [...INDEX.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
    assert.ok(urls.length >= 3);
    for (const rel of urls) {
      assert.match(rel, /^\.\//, `${rel} must be relative`);
      const abs = new URL(rel, base);
      assert.equal(abs.origin, u.origin);
      assert.ok(abs.pathname.startsWith(basePath), `${abs.pathname} escapes ${basePath}`);
    }
    // pwa.js registers ./sw.js with scope ./ ; relative to the page that is the base itself
    assert.equal(new URL("./sw.js?v=" + BUILD, base).pathname, basePath + "sw.js");
    const scope = new URL("./", base).href;
    assert.equal(new URL(scope).pathname, basePath);
    const ctx = { origin: u.origin, build: BUILD, scope, manifestHas: (p) => p === "egui_demo_app_bg.wasm" };
    assert.equal(relPath(new URL(`${base}egui_demo_app_bg.wasm`), ctx), "egui_demo_app_bg.wasm");
    assert.equal(relPath(new URL(base), ctx), "");
    // a request outside the scope (another site on a path gateway) is never ours
    assert.equal(relPath(new URL(`${u.origin}/ipfs/${CID.slice(0, -1) + "5"}/x.js`), ctx) === null, basePath !== "/");
    assert.equal(decide({ url: base, mode: "navigate" }, ctx), "network-first");
    assert.equal(decide({ url: `${base}egui_demo_app_bg.wasm`, mode: "no-cors" }, ctx), "network-first");
    assert.equal(decide({ url: `${base}egui_demo_app.js?v=${BUILD}`, mode: "no-cors" }, ctx), "cache-first");
    assert.equal(decide({ url: `${base}sw.js`, mode: "same-origin" }, ctx), "bypass");
  });
}

test("worker-side sources have no root-absolute same-origin URLs (they would escape /ipfs/<cid>/)", () => {
  const files = ["src/pwa/pwa.js", "src/pwa/sw.js", "src/pwa/staging.js", "src/pwa/routes.js", "src/release/update.js"];
  for (const f of files) {
    const src = fs.readFileSync(path.join(ROOT, f), "utf8").replace(/\/\/.*$/gm, "");
    const hits = src.match(/(?:fetch|register|new URL|new Worker)\(\s*[`"']\/[A-Za-z_]/g);
    assert.equal(hits, null, `${f}: ${hits}`);
  }
});

test("the real egui index.html (when the sibling checkout exists) uses only relative URLs", { skip: !fs.existsSync(path.resolve(ROOT, "../../../../egui/web_demo/index.html")) && !process.env.EGUI_DIR }, () => {
  const f = process.env.EGUI_DIR ? path.join(process.env.EGUI_DIR, "web_demo/index.html") : path.resolve(ROOT, "../../../../egui/web_demo/index.html");
  const html = fs.readFileSync(f, "utf8");
  const refs = [...html.matchAll(/\b(?:src|href)="([^"#]+)"/g)].map((m) => m[1]).filter((u) => !/^(data:|https?:)/.test(u));
  assert.ok(refs.length > 5);
  for (const u of refs) assert.match(u, /^\.\//, `index.html: ${u}`);
});

// ---- CLI and hook ---------------------------------------------------------------------------------------------------
test("release_car CLI pack then verify; hook runs it only with POCAGI_MIRROR=1", async () => {
  const k = await fresh();
  const dir = fakeApp(), keys = path.join(tmp(), "keys.json");
  fs.writeFileSync(keys, keysJson(k.release, k.rotation));
  const clean = { ...process.env };
  for (const key of Object.keys(clean)) if (key.startsWith("POCAGI_")) delete clean[key];
  const run = (env) => spawnSync("bash", [path.join(ROOT, "scripts/release_hook.sh"), dir, BUILD], { encoding: "utf8", env: { ...clean, ...env } });
  const out1 = path.join(tmp(), "o1"), out2 = path.join(tmp(), "o2");
  const base = { POCAGI_RELEASE: "1", POCAGI_RELEASE_KEYS: keys, POCAGI_RELEASE_SEED_ENV: "MY_SEED", MY_SEED: k.release.seed };
  const off = run({ ...base, POCAGI_RELEASE_OUT: out1 });
  assert.equal(off.status, 0, off.stderr);
  assert.ok(!fs.existsSync(path.join(out1, `mirror-${BUILD}.car`)));
  const on = run({ ...base, POCAGI_RELEASE_OUT: out2, POCAGI_MIRROR: "1" });
  assert.equal(on.status, 0, on.stderr + on.stdout);
  const meta = JSON.parse(fs.readFileSync(path.join(out2, `mirror-${BUILD}.json`), "utf8"));
  assert.equal(meta.schema, "pocagi.mirror/v1");
  assert.match(on.stdout, new RegExp(meta.rootCid));
  assert.ok(!(on.stdout + on.stderr).includes(k.release.seed));
  // latest.json (the announcement) rides along under release/
  const { files } = await M.unpackCar(fs.readFileSync(path.join(out2, meta.car)));
  assert.ok(files.has("release/latest.json"));
  const v = spawnSync(process.execPath, [path.join(ROOT, "scripts/release_car.mjs"), "verify", path.join(out2, meta.car), "--keys", keys], { encoding: "utf8" });
  assert.equal(v.status, 0, v.stderr);
});
