// Builds the release fixtures for test/e2e/release.spec.cjs: small `web_demo` variants (or the real one when
// POCAGI_ROOT is set), each hashed, signed and pinned with scripts/release_manifest.mjs. Node only, no browser.
//
// Keys are TEST ONLY and made fresh for every run (random seeds, never written to disk, handed to the signing CLI on
// stdin with --seed-stdin --no-keychain so the macOS Keychain, where the real release key lives, is never asked).
// They are deliberately NOT the labelled fixture keys of test/fixtures/release_build: the build CLI refuses those ids.
// A real key is never used here, and none of these keys could sign anything a real client pins.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");

const ROOT = path.resolve(__dirname, "..", "..", "..");
const CLI = path.join(ROOT, "scripts", "release_manifest.mjs");
const esm = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);

/** 14-digit UTC stamp for `now + offsetMs`. Builds are dated relative to the run so the 24 h future bound and the floor never bite. */
function stampAt(offsetMs, now = Date.now()) {
  return new Date(now + offsetMs).toISOString().replace(/[-:T]/g, "").slice(0, 14);
}
const DAY = 24 * 3600 * 1000;

function cli(args, input) {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, input, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`release_manifest ${args[0]} failed (${r.status}): ${r.stderr || r.stdout}`);
  return r.stdout;
}

async function newKey(role) {
  const { publicKeyHex, peerId } = await esm("src/share/sign.js");
  const seed = crypto.randomBytes(32).toString("hex");
  const pk = await publicKeyHex(seed);
  return { seed, pk, keyId: await peerId(pk), role };
}

/** Deterministic pseudo-random bytes (so two variants differ in every chunk, and one variant is reproducible). */
function noise(label, n) {
  const out = Buffer.alloc(n);
  let off = 0;
  for (let i = 0; off < n; i++) {
    const h = crypto.createHash("sha256").update(`${label}/${i}`).digest();
    h.copy(out, off, 0, Math.min(32, n - off));
    off += 32;
  }
  return out;
}

const write = (file, data) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data); };

// ---- content of one build -------------------------------------------------------------------------------------
function genContent(dir, { stamp, variant }) {
  write(path.join(dir, "index.html"),
    `<!doctype html><meta charset="utf-8"><title>pocagi release e2e ${stamp}</title>\n` +
    `<p id="build">${stamp}</p><p id="variant">${variant}</p>\n` +
    `<script src="./pwa.js?v=${stamp}"></script>\n<script src="./app.js?v=${stamp}"></script>\n`);
  write(path.join(dir, "app.js"), `window.__E2E_BUILD = ${JSON.stringify(stamp)};\n`);
  fs.copyFileSync(path.join(ROOT, "src", "pwa", "pwa.js"), path.join(dir, "pwa.js"));
  write(path.join(dir, "manifest.webmanifest"), JSON.stringify({ name: "pocagi e2e", start_url: "./" }));
  // payload.json: 400 kB, two chunks (one full, one short) that differ per variant; shared.json (and pwa.js, the
  // webmanifest) are identical in every variant, i.e. the same chunk hashes across builds (spec 5).
  write(path.join(dir, "payload.json"), JSON.stringify({ stamp, variant, pad: noise(`${stamp}/${variant}`, 300_000).toString("base64") }));
  write(path.join(dir, "shared.json"), JSON.stringify({ shared: noise("shared", 30_000).toString("base64") }));
}

/** POCAGI_ROOT mode: the real web_demo minus sw.js and release/, re-stamped, plus one variant file so builds differ. */
function copyReal(rootDir, dir, { stamp, variant }) {
  fs.cpSync(rootDir, dir, { recursive: true, filter: (src) => { const r = path.relative(rootDir, src); return r !== "sw.js" && r !== "release" && !r.startsWith("release" + path.sep); } });
  const idx = path.join(dir, "index.html");
  let html = fs.readFileSync(idx, "utf8");
  const old = /v=(\d{14})/.exec(html);
  if (!old) throw new Error(`${idx}: no v=<14 digits> stamp to re-stamp (is POCAGI_ROOT a built web_demo?)`);
  html = html.split(old[1]).join(stamp);
  fs.writeFileSync(idx, html);
  write(path.join(dir, "e2e-variant.json"), JSON.stringify({ stamp, variant, pad: noise(`${stamp}/${variant}`, 300_000).toString("base64") }));
}

let swTemplate = null;
function swSource() {
  if (swTemplate) return swTemplate;
  const esbuild = path.join(ROOT, "node_modules", ".bin", "esbuild");
  const r = spawnSync(esbuild, ["src/pwa/sw.js", "--bundle", "--format=iife", "--log-level=error"], { cwd: ROOT, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`esbuild failed (npm install first?): ${r.stderr}`);
  if (!r.stdout.includes("__BUILD__")) throw new Error("bundled sw.js has no __BUILD__ placeholder");
  return (swTemplate = r.stdout);
}

/**
 * One signed build.
 *   stamp, prev, variant  identify it; the same stamp with another variant is an equivocation
 *   keys                  the key set (a keys.json path plus the release seed) that builds, signs and is pinned
 *   site                  false: only the manifest and content (a build that is never served by an origin)
 *   extra                 (contentDir, {stamp, variant, keys}) adds files to a generated build before it is hashed
 * Result: { stamp, variant, contentDir, siteDir, manifest, hash, manifestFile }.
 */
async function makeBuild(work, { stamp, prev = null, variant = "a", keys, site = true, realRoot = null, extra = null }) {
  const { manifestHash } = await import(pathToFileURL(CLI).href);
  const dir = path.join(work, `${stamp}-${variant}`);
  const content = path.join(dir, "site");
  fs.mkdirSync(content, { recursive: true });
  if (realRoot) copyReal(realRoot, content, { stamp, variant });
  else genContent(content, { stamp, variant });
  if (extra) extra(content, { stamp, variant, keys });

  const unsigned = path.join(dir, "manifest.unsigned.json");
  const signedFile = path.join(dir, `manifest-${stamp}.json`);
  cli(["build", content, "--keys", keys.file, "--build", stamp, ...(prev ? ["--prev", prev] : []), "--out", unsigned]);
  cli(["sign", unsigned, "--dir", content, "--keys", keys.file, "--seed-stdin", "--no-keychain", "--out", signedFile], keys.release.seed + "\n");
  const manifest = JSON.parse(fs.readFileSync(signedFile, "utf8"));
  const b = { stamp, variant, contentDir: content, siteDir: null, manifest, hash: manifestHash(manifest), manifestFile: signedFile };
  if (!site) return b;

  // What an origin serves: the content, the manifest under /release/, and a pinned, stamped sw.js (never in the manifest, 10.9).
  const siteDir = path.join(dir, "origin");
  fs.cpSync(content, siteDir, { recursive: true });
  fs.mkdirSync(path.join(siteDir, "release"), { recursive: true });
  fs.copyFileSync(signedFile, path.join(siteDir, "release", `manifest-${stamp}.json`));
  const swFile = path.join(siteDir, "sw.js");
  write(swFile, swSource().split("__BUILD__").join(stamp));
  cli(["pins", "--file", swFile, "--keys", keys.file]);
  const sw = fs.readFileSync(swFile, "utf8");
  if (/__PINNED_KEYS__|__MIN_BUILD__|__BUILD__/.test(sw.replace(/typeof __PINNED_KEYS__/g, ""))) throw new Error("sw.js still has a placeholder after pinning");
  b.siteDir = siteDir;
  return b;
}

/** keys.json (public data only) for a key set; returns { file, release, rotation }. */
function writeKeys(work, name, release, rotation, minBuild) {
  const file = path.join(work, `keys-${name}.json`);
  write(file, JSON.stringify({ keys: [release, rotation].map(({ keyId, pk, role }) => ({ keyId, pk, role })), minBuild }, null, 2));
  return { file, release, rotation };
}

/**
 * Everything the spec needs, built once per run:
 *   n0 < n1 < n2   three honest builds signed by the pinned key (n1 and n2 are the "N" and "N+1" of the plan; n0 is the
 *                  older signed build used for the no-rollback case)
 *   n2x            same stamp as n2, other content, signed by the same key: an equivocation
 *   n2bad          n2's stamp, signed by a key that no client pins
 *   keys.good      the pinned set, keys.attacker the unpinned one, both with their seeds (in memory only)
 */
async function makeFixtures({ realRoot = process.env.POCAGI_ROOT || null, now = Date.now(), extra = null } = {}) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "pocagi-release-e2e-"));
  const minBuild = stampAt(-30 * DAY, now);
  const good = writeKeys(work, "good", await newKey("release"), await newKey("rotation"), minBuild);
  const attacker = writeKeys(work, "attacker", await newKey("release"), await newKey("rotation"), minBuild);
  const s0 = stampAt(-4 * DAY, now), s1 = stampAt(-3 * DAY, now), s2 = stampAt(-2 * DAY, now);
  const n0 = await makeBuild(work, { stamp: s0, prev: null, keys: good, realRoot, extra });
  const n1 = await makeBuild(work, { stamp: s1, prev: s0, keys: good, realRoot, extra });
  const n2 = await makeBuild(work, { stamp: s2, prev: s1, keys: good, realRoot, extra });
  const n2x = await makeBuild(work, { stamp: s2, prev: s1, variant: "equivocation", keys: good, site: false, realRoot, extra });
  const n2bad = await makeBuild(work, { stamp: s2, prev: s1, variant: "wrongkey", keys: attacker, site: false, realRoot, extra });
  if (n2x.hash === n2.hash) throw new Error("fixture bug: the equivocating manifest has the same hash");
  return { work, keys: { good, attacker }, n0, n1, n2, n2x, n2bad, minBuild, cleanup: () => fs.rmSync(work, { recursive: true, force: true }) };
}

/** A revoke record (spec 7.2) signed by the rotation key. */
async function makeRevoke(fx, { builds = [], keys = [], seq = 1, fallback = null, reason = "e2e" }) {
  const { signRecord } = await esm("src/release/manifest.js");
  const rec = {
    schema: "pocagi.revoke/v1", seq, createdAt: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    builds, keys, ...(fallback ? { fallback } : {}), reason, keyId: fx.keys.good.rotation.keyId,
  };
  return signRecord("revoke", rec, fx.keys.good.rotation.seed);
}

module.exports = { ROOT, makeFixtures, makeRevoke, stampAt, DAY };
