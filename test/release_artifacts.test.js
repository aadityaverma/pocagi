// pocagi.artifacts/v1 (C6 2.1): throwaway keys only.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { fixture, fresh } from "./fixtures/release_build/keys.mjs";
import { canon } from "../src/share/canon.js";
import { signRecord, verifyManifest } from "../src/release/manifest.js";
import { verifyArtifactManifest } from "../src/release/artifacts.js";
import { signArtifacts, buildArtifacts, platformOf } from "../scripts/artifact_manifest.mjs";

const TOOL = fileURLToPath(new URL("../scripts/release_manifest.mjs", import.meta.url));
const BUILD = "20261223120000";
const NOW = Date.UTC(2026, 11, 23, 13);
const AGENT = "pocagi-agent-x86_64-unknown-linux-gnu.tar.xz";
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "pocagi-artifacts-"));
const entry = ({ keyId, pk, role }) => ({ keyId, pk, role });
const cli = (args, env = {}) => spawnSync(process.execPath, [TOOL, "artifacts", ...args], { encoding: "utf8", env: { ...process.env, ...env } });

async function project(keys) {
  keys = keys ?? (await fresh());
  const root = tmp(), dir = path.join(root, "files"), keysFile = path.join(root, "keys.json");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, AGENT), "agent bytes");
  fs.writeFileSync(path.join(dir, "pocagi-agent-aarch64-apple-darwin.tar.xz"), "mac bytes");
  fs.writeFileSync(keysFile, JSON.stringify({ keys: [entry(keys.release), entry(keys.rotation)], minBuild: "20261223000000" }));
  return { root, dir, keysFile, keys };
}
const build = (p, over = {}) => buildArtifacts(p.dir, { keysFile: p.keysFile, product: "agent", version: "0.1.0", build: BUILD, ...over });
const signed = async (p, over) => signArtifacts(await build(p, over), p.keys.release.seed, { keys: [entry(p.keys.release)] });
const ctx = (keys, over = {}) => ({ active: [entry(keys.release), entry(keys.rotation)], now: NOW, ...over });

test("platform names", () => {
  assert.equal(platformOf("pocagi-agent-x86_64-pc-windows-msvc.zip"), "windows-x64");
  assert.equal(platformOf("pocagi-extension-firefox-0.1.0.xpi"), "firefox");
  assert.equal(platformOf("pocagi-extension-chrome.zip"), "chrome");
  assert.equal(platformOf("notes.txt"), null);
});

test("CLI round trip: build, sign, page, verify; a tampered file fails", async () => {
  const p = await project();
  const unsigned = path.join(p.root, "u.json"), out = path.join(p.root, "download");
  let r = cli(["build", p.dir, "--product", "agent", "--version", "0.1.0", "--build", BUILD, "--keys", p.keysFile, "--out", unsigned]);
  assert.equal(r.status, 0, r.stderr);
  r = cli(["sign", unsigned, "--dir", p.dir, "--keys", p.keysFile, "--no-keychain"]);
  assert.equal(r.status, 3, "no seed source");
  r = cli(["sign", unsigned, "--dir", p.dir, "--keys", p.keysFile, "--no-keychain", "--seed-env", "S"], { S: p.keys.release.seed });
  assert.equal(r.status, 0, r.stderr);
  const rec = path.join(p.root, `artifacts-agent-${BUILD}.json`);
  r = cli(["page", rec, "--dir", p.dir, "--keys", p.keysFile, "--out", out]);
  assert.equal(r.status, 0, r.stderr);
  const sha = (n) => createHash("sha256").update(fs.readFileSync(path.join(p.dir, n))).digest("hex");
  assert.equal(fs.readFileSync(path.join(out, "SHA256SUMS"), "utf8"),
    ["pocagi-agent-aarch64-apple-darwin.tar.xz", AGENT].map((n) => `${sha(n)}  ${n}\n`).join(""));
  const data = path.join(out, "artifacts.json");
  const j = JSON.parse(fs.readFileSync(data, "utf8"));
  assert.equal(j.schema, "pocagi.download/v1");
  assert.deepEqual(j.manifests[0].artifacts.map((a) => [a.platform, a.version, a.size]), [["macos-arm64", "0.1.0", 9], ["linux-x64", "0.1.0", 11]]);
  for (const source of [rec, data]) {
    r = cli(["verify", source, "--file", path.join(p.dir, AGENT), "--keys", p.keysFile]);
    assert.equal(r.status, 0, r.stderr);
  }
  assert.equal(cli(["verify", data, "--dir", p.dir, "--keys", p.keysFile]).status, 0);
  fs.writeFileSync(path.join(p.dir, AGENT), "agent bytez");
  r = cli(["verify", data, "--file", path.join(p.dir, AGENT), "--keys", p.keysFile]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /sha256 differs/);
  assert.match(cli(["page", rec, "--dir", p.dir, "--keys", p.keysFile, "--out", out]).stderr, /refusing to write/);
});

test("sign refuses a directory that does not match: changed or extra file", async () => {
  const p = await project();
  const unsigned = path.join(p.root, "u.json");
  fs.writeFileSync(unsigned, JSON.stringify(await build(p)));
  const sign = () => cli(["sign", unsigned, "--dir", p.dir, "--keys", p.keysFile, "--no-keychain", "--seed-env", "S"], { S: p.keys.release.seed });
  fs.writeFileSync(path.join(p.dir, "extra.apk"), "x");
  assert.match(sign().stderr, /not in the record/);
  fs.rmSync(path.join(p.dir, "extra.apk"));
  fs.appendFileSync(path.join(p.dir, AGENT), "!");
  assert.match(sign().stderr, /refusing to sign/);
});

test("wrong key, edited record, revoked key, rollback and future build are refused", async () => {
  const p = await project(), other = await fresh();
  const m = await signed(p);
  assert.equal((await verifyArtifactManifest(m, ctx(p.keys))).ok, true);
  assert.equal((await verifyArtifactManifest(m, ctx(other))).reason, "unknown-key");
  const forged = await signRecord("artifacts", { ...m, sig: undefined }, other.release.seed);
  assert.equal((await verifyArtifactManifest(forged, ctx(p.keys))).reason, "bad-sig");
  assert.equal((await verifyArtifactManifest({ ...m, version: "0.2.0" }, ctx(p.keys))).reason, "bad-sig");
  assert.equal((await verifyArtifactManifest(m, ctx(p.keys, { revoked: { keys: [{ keyId: p.keys.release.keyId }] } }))).reason, "revoked");
  assert.equal((await verifyArtifactManifest(m, ctx(p.keys, { installed: { build: "20261224000000", hash: "x" } }))).reason, "rollback");
  assert.equal((await verifyArtifactManifest(m, ctx(p.keys, { now: NOW - 3 * 86400e3 }))).reason, "future");
  assert.equal((await verifyArtifactManifest(m, ctx(p.keys, { product: "extension" }))).reason, "wrong-product");
  await assert.rejects(signArtifacts(await build(p), other.release.seed, { keys: [entry(p.keys.release)] }), /not pinned/);
});

test("CLI verify refuses a key revoked by a record beside the keys file", async () => {
  const p = await project();
  const file = path.join(p.root, "a.json");
  fs.writeFileSync(file, canon(await signed(p)));
  const rev = { schema: "pocagi.revoke/v1", seq: 1, createdAt: "2026-12-23T10:00:00Z", builds: [], keys: [{ keyId: p.keys.release.keyId }], keyId: p.keys.rotation.keyId };
  fs.writeFileSync(path.join(p.root, "revoke-1.json"), JSON.stringify(await signRecord("revoke", rev, p.keys.rotation.seed)));
  const r = cli(["verify", file, "--dir", p.dir, "--keys", p.keysFile]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /revoked/);
});

test("fixture keys are refused by build, sign and verify", async () => {
  const p = await project(await fixture());
  await assert.rejects(build(p), /TEST ONLY fixture key/);
  const file = path.join(p.root, "a.json");
  fs.writeFileSync(file, "{}");
  for (const args of [["sign", file, "--dir", p.dir], ["verify", file, "--dir", p.dir], ["page", file, "--dir", p.dir]]) {
    assert.match(cli([...args, "--keys", p.keysFile]).stderr, /TEST ONLY fixture key/, args[0]);
  }
});

test("domain separation: an artefact signature is never a release signature, and the reverse", async () => {
  const p = await project();
  const { keys } = p;
  const release = { schema: "pocagi.release/v1", build: BUILD, prev: null, createdAt: "2026-12-23T12:00:00Z", chunkSize: 262144, keyId: keys.release.keyId, files: [] };
  // one object that passes both shape checks apart from `schema`, signed under the other record's domain
  const both = { ...release, ...(await build(p)) };
  const asRelease = await signRecord("artifacts", { ...both, schema: "pocagi.release/v1" }, keys.release.seed);
  assert.equal((await verifyManifest(asRelease, ctx(keys))).reason, "bad-sig");
  const asArtifacts = await signRecord("release", both, keys.release.seed);
  assert.equal((await verifyArtifactManifest(asArtifacts, ctx(keys))).reason, "bad-sig");
  // the right domains do verify, so the refusals above are about the domain
  assert.equal((await verifyManifest(await signRecord("release", { ...both, schema: "pocagi.release/v1" }, keys.release.seed), ctx(keys))).ok, true);
  assert.equal((await verifyArtifactManifest(await signRecord("artifacts", both, keys.release.seed), ctx(keys))).ok, true);
  // and a real record of one kind is refused as the other
  assert.equal((await verifyManifest(await signed(p), ctx(keys))).ok, false);
  assert.equal((await verifyArtifactManifest(await signRecord("release", release, keys.release.seed), ctx(keys))).ok, false);
});
