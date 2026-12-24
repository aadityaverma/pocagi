import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { parseManifest } from "../src/release/manifest.js";
import { canon } from "../src/share/canon.js";
import { verifyBytes, fromHex } from "../src/share/sign.js";
import * as R from "../scripts/release_manifest.mjs";
import { fixture, fresh, keysJson } from "./fixtures/release_build/keys.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TOOL = path.join(ROOT, "scripts/release_manifest.mjs");
const BUILD = "20261223120000";
const sha = (b) => createHash("sha256").update(b).digest("hex");

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), "pocagi-relbuild-")); }
function put(dir, rel, data) {
  const f = path.join(dir, ...rel.split("/"));
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, data);
}
/** A small fake web_demo tree: one multi-chunk file, one exact-multiple file, an empty file, a nested file, a sw.js. */
function fakeApp() {
  const dir = tmp();
  put(dir, "index.html", `<!doctype html><title>x</title><script src="./pwa.js?v=${BUILD}"></script>`);
  put(dir, "pwa.js", "console.log(1)");
  put(dir, "manifest.webmanifest", "{}");
  put(dir, "egui_demo_app_bg.wasm", Buffer.alloc(R.CHUNK_SIZE * 2 + 5, 7));
  put(dir, "exact.bin.gz", Buffer.alloc(R.CHUNK_SIZE, 9));
  put(dir, "empty.json", "");
  put(dir, "ocr/lang/eng.traineddata.gz", Buffer.from("ocr data"));
  put(dir, "icons/icon-192.png", Buffer.from([0x89, 0x50]));
  put(dir, "sw.js", `// never part of a release, build ${BUILD}`);
  put(dir, ".DS_Store", "junk");
  return dir;
}
function setup(keys) {
  const dir = fakeApp();
  const keysFile = path.join(tmp(), "keys.json");
  fs.writeFileSync(keysFile, keysJson(keys.release, keys.rotation));
  return { dir, keysFile, keys };
}
const cli = (args, opts = {}) => spawnSync(process.execPath, [TOOL, ...args], { encoding: "utf8", ...opts });

test("two runs give identical bytes, files sorted, chunked at 256 KiB", async () => {
  const { dir, keysFile } = setup(await fresh());
  const a = await R.buildManifest(dir, { keysFile, build: BUILD });
  const b = await R.buildManifest(dir, { keysFile, build: BUILD });
  assert.equal(R.manifestText(a), R.manifestText(b));
  assert.equal(R.manifestHash(a), R.manifestHash(b));
  const paths = a.files.map((f) => f.path);
  assert.deepEqual(paths, [...paths].sort());
  assert.ok(!paths.includes("sw.js") && !paths.includes(".DS_Store"));
  assert.equal(a.chunkSize, 262144);
  assert.equal(a.createdAt, "2026-12-23T12:00:00Z");
  assert.equal(a.prev, null);
  const wasm = a.files.find((f) => f.path === "egui_demo_app_bg.wasm");
  assert.equal(wasm.chunks.length, 3);
  assert.equal(wasm.type, "application/wasm");
  assert.equal(wasm.chunks[0], sha(Buffer.alloc(R.CHUNK_SIZE, 7)));
  assert.equal(wasm.chunks[2], sha(Buffer.alloc(5, 7)));
  assert.equal(a.files.find((f) => f.path === "exact.bin.gz").chunks.length, 1);
  const empty = a.files.find((f) => f.path === "empty.json");
  assert.deepEqual([empty.size, empty.chunks, empty.sha256], [0, [], sha("")]);
  assert.equal(wasm.sha256, sha(Buffer.alloc(R.CHUNK_SIZE * 2 + 5, 7)));
});

test("two CLI runs write identical files; a changed byte changes the hash", async () => {
  const { dir, keysFile } = setup(await fresh());
  const out1 = path.join(tmp(), "a.json"), out2 = path.join(tmp(), "b.json");
  for (const out of [out1, out2]) {
    const r = cli(["build", dir, "--keys", keysFile, "--build", BUILD, "--out", out]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /manifestHash [0-9a-f]{64}/);
  }
  assert.deepEqual(fs.readFileSync(out1), fs.readFileSync(out2));
  put(dir, "pwa.js", "console.log(2)");
  const out3 = path.join(tmp(), "c.json");
  assert.equal(cli(["build", dir, "--keys", keysFile, "--build", BUILD, "--out", out3]).status, 0);
  assert.notDeepEqual(fs.readFileSync(out1), fs.readFileSync(out3));
});

test("signed bytes are the pocagi.release.v1 prefix plus canon; a share signature does not validate", async () => {
  const k = await fresh();
  const { dir, keysFile } = setup(k);
  const m = await R.buildManifest(dir, { keysFile, build: BUILD });
  const bytes = R.signedBytesOf({ ...m, sig: "x" });
  assert.equal(new TextDecoder().decode(bytes), "pocagi.release.v1\0" + canon(m));
  assert.equal(R.manifestHash(m), sha(bytes));
  const signed = await R.signManifest(m, k.release.seed, await R.loadKeys(keysFile));
  assert.equal(signed.sig.length, 128);
  assert.ok(await verifyBytes(R.signedBytesOf(signed), k.release.pk, signed.sig));
  const shareBytes = new TextEncoder().encode("pocagi.share.v1\0" + canon(m));
  assert.equal(await verifyBytes(shareBytes, k.release.pk, signed.sig), false);
  assert.equal(R.manifestHash(signed), R.manifestHash(m), "sig does not change the hash");
});

test("sign refuses a key whose public key is not pinned", async () => {
  const pinned = await fresh(), other = await fresh();
  const { dir, keysFile } = setup(pinned);
  const m = await R.buildManifest(dir, { keysFile, build: BUILD });
  const keys = await R.loadKeys(keysFile);
  await assert.rejects(R.signManifest(m, other.release.seed, keys), /not pinned/);
  // a pinned rotation key must not sign manifests either
  await assert.rejects(R.signManifest(m, pinned.rotation.seed, keys), /not pinned as a release key/);
  // the right key works
  assert.ok((await R.signManifest(m, pinned.release.seed, keys)).sig);
  // same through the CLI: seed from stdin, wrong key
  const unsigned = path.join(tmp(), "u.json");
  assert.equal(cli(["build", dir, "--keys", keysFile, "--build", BUILD, "--out", unsigned]).status, 0);
  const bad = cli(["sign", unsigned, "--dir", dir, "--keys", keysFile, "--seed-stdin", "--out", path.join(tmp(), "s.json")], { input: other.release.seed + "\n" });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /not pinned/);
  const outFile = path.join(tmp(), "s.json");
  const good = cli(["sign", unsigned, "--dir", dir, "--keys", keysFile, "--seed-stdin", "--out", outFile], { input: pinned.release.seed + "\n" });
  assert.equal(good.status, 0, good.stderr);
  assert.ok(!good.stdout.includes(pinned.release.seed) && !good.stderr.includes(pinned.release.seed));
  const v = cli(["verify", dir, outFile, "--keys", keysFile]);
  assert.equal(v.status, 0, v.stderr);
});

test("sign: seed sources in order keychain, stdin, env; none gives exit 3; never an argument", async () => {
  const seed = "ab".repeat(32);
  const keychain = { run: () => ({ status: 0, stdout: seed + "\n" }), platform: "darwin" };
  const calls = [];
  assert.equal(R.readSeed({ seedStdin: true, seedEnv: "S" }, { ...keychain, run: (c, a) => { calls.push([c, ...a]); return keychain.run(); }, readStdin: () => "cd".repeat(32), env: { S: "ef".repeat(32) } }), seed);
  assert.deepEqual(calls[0].slice(0, 2), ["security", "find-generic-password"]);
  assert.ok(calls[0].includes("-w") && calls[0].includes(R.KEYCHAIN_SERVICE));
  const miss = { platform: "darwin", run: () => ({ status: 44, stdout: "" }) };
  assert.equal(R.readSeed({ seedStdin: true, seedEnv: "S" }, { ...miss, readStdin: () => "cd".repeat(32) + "\n", env: { S: "ef".repeat(32) } }), "cd".repeat(32));
  assert.equal(R.readSeed({ seedEnv: "S" }, { ...miss, env: { S: "EF".repeat(32) } }), "ef".repeat(32));
  // not darwin: the keychain is never asked
  assert.equal(R.readSeed({ seedEnv: "S" }, { platform: "linux", run: () => assert.fail("no keychain on linux"), env: { S: "ef".repeat(32) } }), "ef".repeat(32));
  assert.equal(R.readSeed({ seedStdin: true }, { platform: "linux", readStdin: () => "", env: {} }), null);
  assert.equal(R.readSeed({}, { platform: "linux", env: { S: "ef".repeat(32) } }), null, "an env var is read only when named");
  assert.throws(() => R.readSeed({ seedEnv: "S" }, { platform: "linux", env: { S: "not hex" } }), /64 hex/);
  // CLI: no source -> exit 3, and the seed cannot be an option
  const { dir, keysFile } = setup(await fresh());
  const unsigned = path.join(tmp(), "u.json");
  assert.equal(cli(["build", dir, "--keys", keysFile, "--build", BUILD, "--out", unsigned]).status, 0);
  const env = { ...process.env }; delete env.SEEDVAR;
  assert.equal(cli(["sign", unsigned, "--dir", dir, "--keys", keysFile, "--seed-env", "SEEDVAR"], { env }).status, R.EXIT_NO_SEED);
  const arg = cli(["sign", unsigned, "--dir", dir, "--keys", keysFile, "--seed", seed]);
  assert.equal(arg.status, 2);
  assert.match(arg.stderr, /unknown option/);
});

test("build fails on an unknown extension", async () => {
  const { dir, keysFile } = setup(await fresh());
  put(dir, "notes.txt", "hello");
  await assert.rejects(R.buildManifest(dir, { keysFile, build: BUILD }), /unknown file extension ".txt"/);
  const r = cli(["build", dir, "--keys", keysFile, "--build", BUILD, "--out", path.join(tmp(), "x.json")]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /notes\.txt/);
  put(dir, "notes.txt", "");
  fs.unlinkSync(path.join(dir, "notes.txt"));
  put(dir, "Makefile", "x");
  await assert.rejects(R.buildManifest(dir, { keysFile, build: BUILD }), /unknown file extension ""/);
});

test("build fails on sw.js in the file list, at any depth or case", async () => {
  const { dir, keysFile } = setup(await fresh());
  for (const p of ["sw.js", "SW.JS", "sub/sw.js"]) {
    put(dir, p, "x");
    await assert.rejects(R.buildManifest(dir, { keysFile, build: BUILD, files: ["index.html", p] }), /service worker is never a release file/, p);
  }
  const list = path.join(tmp(), "list.txt");
  fs.writeFileSync(list, "index.html\nsw.js\n");
  const r = cli(["build", dir, "--keys", keysFile, "--build", BUILD, "--files", list, "--out", path.join(tmp(), "x.json")]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /service worker/);
  // a nested sw.js found by the directory walk fails too (only the root one is skipped by design)
  await assert.rejects(R.buildManifest(dir, { keysFile, build: BUILD }), /service worker/);
});

test("build fails on a model path in the file list", async () => {
  const { dir, keysFile } = setup(await fresh());
  for (const p of ["models/llama/params.json", "model/x.json", "weights.json", "a/b/model.onnx", "x.bin", "net.safetensors"]) {
    put(dir, p, "x");
    await assert.rejects(R.buildManifest(dir, { keysFile, build: BUILD, files: ["index.html", p] }), /model and weight paths|unknown file extension/, p);
  }
  fs.rmSync(path.join(dir, "models"), { recursive: true });
  const r = cli(["build", dir, "--keys", keysFile, "--build", BUILD, "--out", path.join(tmp(), "x.json")]);
  assert.equal(r.status, 1);
});

test("MODEL_RE equals the one in src/pwa/routes.js", () => {
  const src = fs.readFileSync(path.join(ROOT, "src/pwa/routes.js"), "utf8");
  assert.ok(src.includes(`const MODEL_RE = ${R.MODEL_RE.toString()};`));
});

test("build fails on a fixture key id, library and CLI; sign and pins too", async () => {
  const fx = await fixture();
  assert.deepEqual([fx.release.keyId, fx.rotation.keyId], R.FIXTURE_KEYS.slice(0, 2).map((k) => k.keyId), "FIXTURE_KEYS list matches the fixture seeds");
  const { dir, keysFile } = setup(fx);
  await assert.rejects(R.buildManifest(dir, { keysFile, build: BUILD }), /TEST ONLY fixture key/);
  const r = cli(["build", dir, "--keys", keysFile, "--build", BUILD, "--out", path.join(tmp(), "x.json")]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /TEST ONLY fixture key/);
  // an entry flagged fixture in keys.json is refused as well, whatever its id
  const k = await fresh();
  const flagged = path.join(tmp(), "k.json");
  fs.writeFileSync(flagged, JSON.stringify({ keys: [{ ...k.release, fixture: true }, k.rotation].map(({ keyId, pk, role, fixture }) => ({ keyId, pk, role, fixture })) }));
  await assert.rejects(R.loadKeys(flagged), /TEST ONLY/);
  // sign and announce through the CLI refuse a fixture pin too
  const unsigned = path.join(tmp(), "u.json");
  fs.writeFileSync(unsigned, "{}");
  const s = cli(["sign", unsigned, "--keys", keysFile, "--seed-stdin"], { input: fx.release.seed });
  assert.equal(s.status, 1);
  assert.match(s.stderr, /TEST ONLY/);
  const sw = path.join(tmp(), "sw.js");
  fs.writeFileSync(sw, "const K = __PINNED_KEYS__;");
  const p = cli(["pins", "--file", sw, "--keys", keysFile]);
  assert.equal(p.status, 1);
  assert.equal(fs.readFileSync(sw, "utf8"), "const K = __PINNED_KEYS__;", "file untouched on failure");
  // the library hatch exists for tests only: fixture keys sign and verify end to end
  const m = await R.buildManifest(dir, { keysFile, build: BUILD, allowFixture: true });
  const signed = await R.signManifest(m, fx.release.seed, await R.loadKeys(keysFile, { allowFixture: true }));
  assert.ok(await verifyBytes(R.signedBytesOf(signed), fx.release.pk, signed.sig));
});

test("a keys file whose keyId is not sha256(pk)[..8], or with no rotation key, is refused", async () => {
  const k = await fresh();
  const f = path.join(tmp(), "k.json");
  fs.writeFileSync(f, JSON.stringify({ keys: [{ ...k.release, keyId: "0".repeat(16) }, k.rotation].map(({ keyId, pk, role }) => ({ keyId, pk, role })) }));
  await assert.rejects(R.loadKeys(f), /sha256\(pk\)/);
  fs.writeFileSync(f, keysJson(k.release));
  await assert.rejects(R.loadKeys(f), /no rotation key/);
});

test("verify catches a tampered file, a missing file, an extra file and a bad signature", async () => {
  const k = await fresh();
  const { dir, keysFile, } = setup(k);
  const keys = await R.loadKeys(keysFile);
  const signed = await R.signManifest(await R.buildManifest(dir, { keysFile, build: BUILD }), k.release.seed, keys);
  assert.deepEqual(await R.verifyDir(dir, signed, keys), []);
  const wasm = path.join(dir, "egui_demo_app_bg.wasm");
  const orig = fs.readFileSync(wasm);
  const bent = Buffer.from(orig); bent[R.CHUNK_SIZE + 1] ^= 1;
  fs.writeFileSync(wasm, bent);
  const errs = await R.verifyDir(dir, signed, keys);
  assert.ok(errs.some((e) => /chunk 1 differs/.test(e)) && !errs.some((e) => /chunk 0/.test(e)), errs.join("|"));
  fs.writeFileSync(wasm, orig);
  fs.unlinkSync(path.join(dir, "pwa.js"));
  assert.ok((await R.verifyDir(dir, signed, keys)).some((e) => /pwa\.js: missing/.test(e)));
  put(dir, "pwa.js", "console.log(1)");
  put(dir, "extra.js", "x");
  assert.ok((await R.verifyDir(dir, signed, keys)).some((e) => /extra\.js/.test(e)));
  fs.unlinkSync(path.join(dir, "extra.js"));
  assert.deepEqual(await R.verifyDir(dir, signed, keys), []);
  assert.ok((await R.verifyDir(dir, { ...signed, build: "20261223120001" }, keys)).some((e) => /signature/.test(e)));
  assert.ok((await R.verifyDir(dir, { ...signed, sig: "00".repeat(64) }, keys)).some((e) => /signature/.test(e)));
});

test("announce: signed pocagi.latest/v1 over the manifestHash, verifies with the pinned key", async () => {
  const k = await fresh();
  const { dir, keysFile } = setup(k);
  const keys = await R.loadKeys(keysFile);
  const signed = await R.signManifest(await R.buildManifest(dir, { keysFile, build: BUILD }), k.release.seed, keys);
  const a = await R.signAnnouncement(signed, k.release.seed, keys, 1766491200);
  assert.deepEqual(Object.keys(a).sort(), ["build", "keyId", "manifestHash", "schema", "sig", "ts"]);
  assert.equal(a.schema, "pocagi.latest/v1");
  assert.equal(a.manifestHash, R.manifestHash(signed));
  assert.equal(a.ts, 1766491200);
  assert.ok(canon(a).length < 1024);
  const { sig, ...body } = a;
  assert.equal(await verifyBytes(new TextEncoder().encode("pocagi.latest.v1\0" + canon(body)), k.release.pk, sig), true);
  assert.equal(await verifyBytes(new TextEncoder().encode("pocagi.release.v1\0" + canon(body)), k.release.pk, sig), false);
  // an unsigned manifest, or a wrong key, is refused
  await assert.rejects(R.signAnnouncement(withoutSig(signed), k.release.seed, keys), /signed manifest/);
  await assert.rejects(R.signAnnouncement(signed, (await fresh()).release.seed, keys), /not pinned/);
  // CLI, deterministic with --ts
  const mf = path.join(tmp(), "m.json");
  fs.writeFileSync(mf, R.manifestText(signed));
  const run = () => cli(["announce", mf, "--keys", keysFile, "--seed-stdin", "--ts", "1766491200"], { input: k.release.seed });
  const r1 = run(), r2 = run();
  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(r1.stdout, r2.stdout);
  assert.equal(r1.stdout, canon(a) + "\n");
});
function withoutSig(m) { const { sig: _s, ...rest } = m; return rest; }

test("content-type table is section 11.2 and covers every extension of the real build", () => {
  const want = {
    "a.wasm": "application/wasm", "a.js": "application/javascript", "a.mjs": "application/javascript",
    "a.html": "text/html; charset=utf-8", "a.css": "text/css; charset=utf-8", "a.json": "application/json",
    "a.webmanifest": "application/manifest+json", "a.png": "image/png", "a.ico": "image/x-icon",
    "a.woff2": "font/woff2", "a.woff": "font/woff", "a.ttf": "font/ttf", "a.otf": "font/otf",
    "a.xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "a.traineddata": "application/octet-stream", "a.gz": "application/octet-stream", "a.bin": "application/octet-stream",
    "A.WASM": "application/wasm",
  };
  for (const [p, t] of Object.entries(want)) assert.equal(R.contentTypeFor(p), t, p);
  for (const p of ["a.txt", "a.map", "a.svg", "a", "a.jsx", "a.constructor"]) assert.throws(() => R.contentTypeFor(p), /unknown file extension/, p);
});

test("path rules", () => {
  for (const p of ["/a.js", "a//b.js", "../a.js", "a/../b.js", "a?x.js", "a#x.js", "a b.js", "é.js", "a\\b.js", "x".repeat(200) + ".js"]) assert.throws(() => R.checkPath(p), undefined, p);
  R.checkPath("ocr/lang/eng.traineddata.gz");
  R.checkPath("x".repeat(197) + ".js");
});

test("pin substitution: keys and minBuild replace the placeholders, leftovers fail, no placeholder is a no-op", async () => {
  const k = await fresh();
  const { keysFile } = setup(k);
  const keys = await R.loadKeys(keysFile);
  const src = 'const PINNED_KEYS = __PINNED_KEYS__;\nconst MIN_BUILD = "__MIN_BUILD__";\nconst B = "20261223120000";\n';
  const out = R.substitutePins(src, keys, keys.minBuild);
  assert.ok(!out.includes("__"));
  const pinned = JSON.parse(out.match(/PINNED_KEYS = (.*);/)[1]);
  assert.deepEqual(pinned.map((x) => x.role), ["release", "rotation"]);
  assert.equal(pinned[0].keyId, k.release.keyId);
  assert.match(out, /MIN_BUILD = "20261223000000"/);
  assert.equal(R.substitutePins("nothing here", keys, undefined), "nothing here");
  assert.throws(() => R.substitutePins(src, keys, undefined), /minBuild/);
  assert.throws(() => R.substitutePins(src, undefined, "20261223000000"), /no pinned keys/);
  // CLI rewrites the file in place
  const sw = path.join(tmp(), "sw.js");
  fs.writeFileSync(sw, src);
  const r = cli(["pins", "--file", sw, "--keys", keysFile]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(sw, "utf8"), out);
  const plain = path.join(tmp(), "plain.js");
  fs.writeFileSync(plain, "x");
  assert.equal(cli(["pins", "--file", plain, "--keys", "/nonexistent/keys.json"]).status, 0);
  // placeholders but missing keys file: fail closed
  fs.writeFileSync(sw, src);
  assert.equal(cli(["pins", "--file", sw, "--keys", "/nonexistent/keys.json"]).status, 1);
});

test("limits: more than 512 files fails", async () => {
  const { dir, keysFile } = setup(await fresh());
  const files = Array.from({ length: 513 }, (_, i) => `f${i}.json`);
  for (const f of files) put(dir, f, "{}");
  await assert.rejects(R.buildManifest(dir, { keysFile, build: BUILD, files }), /too many files/);
});

// ---- sw.sha256 (spec 4.3) ------------------------------------------------------------------------------------

/** A built site the way build.sh leaves it: sw.js stamped and then pinned by the CLI, then signed and published. */
async function swSite({ strip = false } = {}) {
  const k = await fresh();
  const root = tmp(), dir = path.join(root, "web_demo");
  const keysFile = path.join(root, "keys.json");
  fs.writeFileSync(keysFile, keysJson(k.release, k.rotation));
  put(dir, "index.html", `<script src="./pwa.js?v=${BUILD}"></script>`);
  put(dir, "pwa.js", "1");
  put(dir, "sw.js", `const BUILD = "${BUILD}"; const P = __PINNED_KEYS__; const M = "__MIN_BUILD__"; const V = __REVOKED__;`);
  await assert.rejects(R.buildManifest(dir, { keysFile, build: BUILD }), /pin placeholder/);
  assert.equal(cli(["pins", "--file", path.join(dir, "sw.js"), "--keys", keysFile]).status, 0);
  const keys = await R.loadKeys(keysFile);
  const unsigned = await R.buildManifest(dir, { keysFile, build: BUILD });
  assert.deepEqual(unsigned.sw, { sha256: sha(fs.readFileSync(path.join(dir, "sw.js"))) });
  if (strip) delete unsigned.sw;
  const signed = await R.signManifest(unsigned, k.release.seed, keys);
  const manifestFile = path.join(root, "m.json"), latestFile = path.join(root, "latest.json");
  fs.writeFileSync(manifestFile, R.manifestText(signed));
  fs.writeFileSync(latestFile, canon(await R.signAnnouncement(signed, k.release.seed, keys)));
  const publish = () => R.publishRelease(dir, { manifestFile, latestFile, keys, recordsDir: null });
  return { k, root, dir, keys, keysFile, unsigned, signed, manifestFile, publish };
}

test("sw.sha256 is the hash of the pinned sw.js; sign re-checks it and needs it", async () => {
  const { dir, unsigned, signed } = await swSite();
  assert.deepEqual(parseManifest(R.manifestText(signed)).manifest.sw, unsigned.sw);
  assert.deepEqual(await R.checkBeforeSign(dir, unsigned), []);
  const { sw: _sw, ...without } = unsigned;
  assert.match((await R.checkBeforeSign(dir, without)).join("|"), /no sw\.sha256/);
  assert.match((await R.checkBeforeSign(dir, { ...unsigned, sw: { sha256: "0".repeat(64) } })).join("|"), /sw\.js: sha256/);
  fs.appendFileSync(path.join(dir, "sw.js"), "\n//");
  assert.match((await R.checkBeforeSign(dir, unsigned)).join("|"), /sw\.js: sha256/);
  fs.rmSync(path.join(dir, "sw.js"));
  assert.match((await R.checkBeforeSign(dir, unsigned)).join("|"), /sw\.js: missing/);
});

test("check-publish refuses a tampered or missing sw.js, pinned or not; the kill switch passes", async () => {
  const { dir, publish } = await swSite();
  await publish();
  assert.deepEqual(await R.checkPublished(dir, BUILD), { pinned: true });
  const file = path.join(dir, "sw.js"), good = fs.readFileSync(file);
  fs.appendFileSync(file, "\nsteal();");
  await assert.rejects(R.checkPublished(dir, BUILD), /sw\.js: sha256/);
  const gate = cli(["check-publish", dir, "--build", BUILD]);
  assert.equal(gate.status, 1);
  assert.match(gate.stderr, /sw\.js: sha256/);
  await assert.rejects(publish(), /sw\.js: sha256/);
  fs.writeFileSync(file, `const BUILD = "${BUILD}"; steal();`); // pins stripped as well
  await assert.rejects(R.checkPublished(dir, BUILD), /sw\.js: sha256/);
  fs.rmSync(file);
  await assert.rejects(R.checkPublished(dir, BUILD), /sw\.js: missing/);
  fs.copyFileSync(new URL("../src/pwa/sw_kill.js", import.meta.url), file);
  assert.deepEqual(await R.checkPublished(dir, BUILD), { pinned: false });
  fs.writeFileSync(file, good);
  assert.deepEqual(await R.checkPublished(dir, BUILD), { pinned: true });
});

test("a manifest from before sw.sha256 still verifies, but is not published or deployed with a sw.js", async () => {
  const { dir, keys, keysFile, signed, manifestFile, publish } = await swSite({ strip: true });
  assert.equal(signed.sw, undefined);
  assert.equal(parseManifest(R.manifestText(signed)).ok, true);
  assert.equal(cli(["verify", dir, manifestFile, "--keys", keysFile]).status, 0);
  assert.deepEqual(await R.verifyDir(dir, signed, keys), []);
  await assert.rejects(publish(), /no sw\.sha256/);
});

test("a test run never reads the macOS Keychain, whatever the CLI is told", () => {
  const seen = [];
  const darwin = { platform: "darwin", run: (c, a) => { seen.push(c); return { status: 0, stdout: "ab".repeat(32) }; } };
  // Inside node --test (NODE_TEST_CONTEXT, which children inherit) and with POCAGI_NO_KEYCHAIN=1: no `security` call.
  assert.equal(R.readSeed({ seedEnv: "S" }, { ...darwin, env: { NODE_TEST_CONTEXT: "child-v8", S: "ef".repeat(32) } }), "ef".repeat(32));
  assert.equal(R.readSeed({}, { ...darwin, env: { POCAGI_NO_KEYCHAIN: "1" } }), null);
  assert.deepEqual(seen, []);
  // A real run on the release Mac still uses it.
  assert.equal(R.readSeed({}, { ...darwin, env: {} }), "ab".repeat(32));
  assert.deepEqual(seen, ["security"]);
  assert.equal(R.keychainBlocked({ POCAGI_NO_KEYCHAIN: "0" }), false);
  // This very process is a test run.
  assert.equal(R.keychainBlocked(), true);
});
