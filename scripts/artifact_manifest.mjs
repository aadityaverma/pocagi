#!/usr/bin/env node
// `pocagi.artifacts/v1` tooling (specs/C6-distribution.md 2.1, docs/release-publish.md). Also reachable as
// `release_manifest.mjs artifacts ...`.
//
//   build <dir> --product agent|extension|android|ios --version X.Y.Z [--build STAMP] [--prev STAMP] [--created-at ISO]
//         [--key-id ID] [--keys release/keys.json] [--meta meta.json] [--out artifacts.unsigned.json]
//       Hash every file of <dir> (one product, flat) into an unsigned record. --meta is {"<file name>": {platform,
//       version, os_sig}} for what the name does not say. No key needed.
//   sign <unsigned.json> --dir <dir> [--keys ..] [--out FILE] + the seed options of release_manifest.mjs sign
//       Re-checks <dir> against the record, prints it, signs. The seed comes from the Keychain, stdin or a named env var.
//       Exit 3 = no seed source.
//   verify <signed.json|artifacts.json> (--file FILE | --dir <dir>) [--keys ..] [--records release] [--product P]
//       Checks the signature against the pinned keys, then --file (matched by name) or every listed file in --dir.
//   page <signed.json>... --dir <dir> [--keys ..] [--records release] [--out download]
//       Writes <out>/artifacts.json and <out>/SHA256SUMS for the download page, only if everything verifies.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canon } from "../src/share/canon.js";
import { signBytes, verifyBytes } from "../src/share/sign.js";
import { signedBytes, newTrustState, activeKeys } from "../src/release/manifest.js";
import { ARTIFACTS_SCHEMA, checkArtifactShape, verifyArtifactManifest } from "../src/release/artifacts.js";
import {
  UsageError, EXIT_NO_SEED, loadKeys, loadRevoked, pinnedFor, readSeed, nowStamp, parseArgs, SEED_OPTS, seedOptsOf,
} from "./release_manifest.mjs";

export const DOWNLOAD_SCHEMA = "pocagi.download/v1";
const KEYS_DEFAULT = "release/keys.json";
const fail = (msg) => { throw new Error(msg); };
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { fail(`cannot read ${file}: ${e.message}`); } };
const write = (file, text) => { fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true }); fs.writeFileSync(file, text); };

const TRIPLES = {
  "aarch64-apple-darwin": "macos-arm64", "x86_64-apple-darwin": "macos-x64", "x86_64-pc-windows-msvc": "windows-x64",
  "x86_64-unknown-linux-gnu": "linux-x64", "aarch64-unknown-linux-gnu": "linux-arm64",
};
/** The platform a file name states, or null (then --meta must give it). */
export function platformOf(name) {
  for (const [triple, platform] of Object.entries(TRIPLES)) if (name.includes(triple)) return platform;
  if (/\.apk$/.test(name)) return "android";
  if (/extension/.test(name)) return /[-_](chrome|edge|firefox|safari)[-_.]/.exec(name)?.[1] ?? null;
  return null;
}

async function hashFile(abs) {
  const hash = createHash("sha256");
  let size = 0;
  for await (const piece of fs.createReadStream(abs)) { hash.update(piece); size += piece.length; }
  return { size, sha256: hash.digest("hex") };
}

function listArtifacts(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.name !== ".DS_Store").map((e) => {
    if (!e.isFile()) fail(`${e.name}: an artefact directory holds regular files only`);
    return e.name;
  }).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export async function buildArtifacts(dir, { keysFile = KEYS_DEFAULT, keyId, product, version, build = nowStamp(), prev = null, createdAt, meta = {} } = {}) {
  const keys = await loadKeys(keysFile, { needRotation: false });
  const releases = keys.keys.filter((k) => k.role === "release" && (!keyId || k.keyId === keyId));
  if (releases.length !== 1) fail(keyId ? `key ${keyId} is not a pinned release key` : `${releases.length} release keys are pinned: choose one with --key-id`);
  const names = listArtifacts(dir);
  for (const name of Object.keys(meta)) if (!names.includes(name)) fail(`--meta names ${name}, which is not in ${dir}`);
  const artifacts = [];
  for (const name of names) {
    const platform = meta[name]?.platform ?? platformOf(name);
    if (!platform) fail(`${name}: cannot tell the platform from the name, give it in --meta`);
    artifacts.push({ name, platform, version: meta[name]?.version ?? version, ...(await hashFile(path.join(dir, name))), os_sig: meta[name]?.os_sig ?? { kind: "none" } });
  }
  const b = String(build);
  createdAt = createdAt ?? `${b.slice(0, 4)}-${b.slice(4, 6)}-${b.slice(6, 8)}T${b.slice(8, 10)}:${b.slice(10, 12)}:${b.slice(12, 14)}Z`;
  const m = { schema: ARTIFACTS_SCHEMA, product, version, build, prev, createdAt, keyId: releases[0].keyId, artifacts };
  const shape = checkArtifactShape(m, { requireSig: false });
  if (!shape.ok) fail(`invalid record: ${shape.detail ?? shape.reason}`);
  return m;
}

/** Problems with the files of `m` under `dir`. `exact`: nothing else may be there. */
export async function checkFiles(dir, m, { exact = false } = {}) {
  const errs = [];
  for (const a of m.artifacts) {
    const abs = path.join(dir, a.name);
    if (!fs.existsSync(abs)) errs.push(`${a.name}: missing`);
    else errs.push(...(await checkFile(abs, a)));
  }
  if (exact) for (const name of listArtifacts(dir)) if (!m.artifacts.some((a) => a.name === name)) errs.push(`${name}: in the directory but not in the record`);
  return errs;
}
async function checkFile(abs, a) {
  const h = await hashFile(abs);
  if (h.size !== a.size) return [`${a.name}: size ${h.size}, the record says ${a.size}`];
  return h.sha256 === a.sha256 ? [] : [`${a.name}: sha256 differs`];
}

export async function signArtifacts(unsigned, seed, keys) {
  const shape = checkArtifactShape(unsigned, { requireSig: false });
  if (!shape.ok) fail(`invalid record: ${shape.detail ?? shape.reason}`);
  if ("sig" in unsigned) fail("record is already signed");
  const pinned = await pinnedFor(seed, keys, unsigned.keyId, "the artefact record");
  const bytes = signedBytes("artifacts", unsigned);
  const sig = await signBytes(bytes, seed);
  if (!(await verifyBytes(bytes, pinned.pk, sig))) fail("internal error: own signature does not verify");
  return { ...unsigned, sig };
}

/** What a signature is checked against: the pins, less what the revoke records in `recordsDir` refuse. */
async function trustFrom(keysFile, recordsDir) {
  const keys = await loadKeys(keysFile);
  const revoked = await loadRevoked(recordsDir ?? path.dirname(keysFile), keys);
  return { keys, ctx: { active: activeKeys(newTrustState({ pinned: keys.keys, revoked })), revoked } };
}

async function accept(m, ctx, label) {
  const v = await verifyArtifactManifest(m, ctx);
  if (!v.ok) fail(`${label}: ${v.reason}${v.detail ? ` (${v.detail})` : ""}`);
  return v;
}

/** The signed records in `file`: one record, or every one inside an artifacts.json. */
function recordsIn(file) {
  const j = readJson(file);
  if (j?.schema !== DOWNLOAD_SCHEMA) return [j];
  if (!Array.isArray(j.manifests) || !j.manifests.length) fail(`${file}: no manifests`);
  return j.manifests;
}

export async function main(argv, io = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) }) {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "build": {
      const { pos, opt } = parseArgs(rest, { product: "str", version: "str", build: "str", prev: "str", "created-at": "str", "key-id": "str", keys: "str", meta: "str", out: "str" });
      if (pos.length !== 1 || !opt.product || !opt.version) throw new UsageError("artifacts build <dir> --product P --version X.Y.Z");
      const m = await buildArtifacts(pos[0], {
        keysFile: opt.keys ?? KEYS_DEFAULT, keyId: opt["key-id"], product: opt.product, version: opt.version, build: opt.build,
        prev: opt.prev ?? null, createdAt: opt["created-at"], meta: opt.meta ? readJson(opt.meta) : {},
      });
      const out = opt.out ?? "artifacts.unsigned.json";
      write(out, canon(m) + "\n");
      io.out(`wrote ${out}: ${m.product} ${m.version} build ${m.build}, ${m.artifacts.length} files\n`);
      return 0;
    }
    case "sign": {
      const { pos, opt } = parseArgs(rest, { dir: "str", keys: "str", out: "str", ...SEED_OPTS });
      if (pos.length !== 1 || !opt.dir) throw new UsageError("artifacts sign <unsigned.json> --dir <dir>");
      const keys = await loadKeys(opt.keys ?? KEYS_DEFAULT);
      const unsigned = readJson(pos[0]);
      const shape = checkArtifactShape(unsigned, { requireSig: false });
      if (!shape.ok) fail(`refusing to sign: ${shape.detail ?? shape.reason}`);
      const errs = await checkFiles(opt.dir, unsigned, { exact: true });
      if (errs.length) fail(`refusing to sign: ${errs.join("; ")}`);
      io.out(`${unsigned.product} ${unsigned.version} build ${unsigned.build}\n`);
      for (const a of unsigned.artifacts) io.out(`${a.sha256}  ${a.size}  ${a.platform}  ${a.version}  ${a.name}\n`);
      const seed = readSeed(seedOptsOf(opt));
      if (!seed) { io.err("no signing seed: use the macOS Keychain item, --seed-stdin, or --seed-env NAME\n"); return EXIT_NO_SEED; }
      const signed = await signArtifacts(unsigned, seed, keys);
      const out = opt.out ?? path.join(path.dirname(pos[0]), `artifacts-${signed.product}-${signed.build}.json`);
      write(out, canon(signed) + "\n");
      io.out(`wrote ${out}\n`);
      return 0;
    }
    case "verify": {
      const { pos, opt } = parseArgs(rest, { file: "str", dir: "str", keys: "str", records: "str", product: "str" });
      if (pos.length !== 1 || !opt.file === !opt.dir) throw new UsageError("artifacts verify <record> (--file FILE | --dir <dir>)");
      const { ctx } = await trustFrom(opt.keys ?? KEYS_DEFAULT, opt.records);
      let records = recordsIn(pos[0]);
      for (const m of records) await accept(m, ctx, pos[0]);
      if (opt.product) records = records.filter((m) => m.product === opt.product);
      if (!records.length) fail(`no ${opt.product} record in ${pos[0]}`);
      let errs;
      if (opt.file) {
        const name = path.basename(opt.file);
        const hit = records.flatMap((m) => m.artifacts.filter((a) => a.name === name).map((a) => ({ m, a })));
        if (hit.length !== 1) fail(`${name} is ${hit.length ? "listed more than once: use --product" : "not in the signed record"}`);
        errs = await checkFile(opt.file, hit[0].a);
        if (!errs.length) io.out(`ok ${name}: ${hit[0].m.product} ${hit[0].a.version} ${hit[0].a.platform} build ${hit[0].m.build}\n`);
      } else {
        errs = [];
        for (const m of records) errs.push(...(await checkFiles(opt.dir, m)));
        if (!errs.length) io.out(records.map((m) => `ok ${m.product} ${m.version} build ${m.build}: ${m.artifacts.length} files\n`).join(""));
      }
      if (errs.length) { io.err(errs.map((e) => `FAIL ${e}\n`).join("")); return 1; }
      return 0;
    }
    case "page": {
      const { pos, opt } = parseArgs(rest, { dir: "str", keys: "str", records: "str", out: "str" });
      if (!pos.length || !opt.dir) throw new UsageError("artifacts page <signed.json>... --dir <dir>");
      const { ctx } = await trustFrom(opt.keys ?? KEYS_DEFAULT, opt.records);
      const manifests = [], sums = new Map(), products = new Set();
      for (const file of pos) {
        const m = readJson(file);
        await accept(m, ctx, file);
        if (products.has(m.product)) fail(`two records for ${m.product}`);
        products.add(m.product);
        const errs = await checkFiles(opt.dir, m);
        if (errs.length) fail(`refusing to write the download data: ${errs.join("; ")}`);
        for (const a of m.artifacts) {
          if (sums.has(a.name)) fail(`${a.name} is listed by two products`);
          sums.set(a.name, a.sha256);
        }
        manifests.push(m);
      }
      manifests.sort((a, b) => (a.product < b.product ? -1 : 1));
      const out = opt.out ?? "download";
      write(path.join(out, "artifacts.json"), canon({ schema: DOWNLOAD_SCHEMA, manifests }) + "\n");
      write(path.join(out, "SHA256SUMS"), [...sums.keys()].sort().map((n) => `${sums.get(n)}  ${n}\n`).join(""));
      io.out(`wrote ${out}/artifacts.json and ${out}/SHA256SUMS (${sums.size} files)\n`);
      return 0;
    }
    default:
      throw new UsageError("usage: artifacts build|sign|verify|page ...");
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => {
    process.stderr.write(`ERROR: ${e.message}\n`);
    process.exit(e instanceof UsageError ? 2 : 1);
  });
}
