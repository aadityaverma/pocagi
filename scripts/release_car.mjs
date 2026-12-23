#!/usr/bin/env node
// Mirror packer for a signed build (docs/mirror-dnslink.md, src/release/mirror.js).
//
//   pack <dir> --manifest release-out/manifest-<build>.json [--latest release-out/latest.json] [--out-dir release-out]
//       Writes <out-dir>/mirror-<build>.car and <out-dir>/mirror-<build>.json (sidecar: root CID, sizes, the DNSLink
//       value). The manifest's signed bytes are not touched; the CID lives only in the sidecar.
//   unpack <car> <outdir>        Unpack a CAR (every block re-hashed) into an empty directory.
//   verify <car> [--keys release/keys.json]
//       Unpacks in memory and checks the manifest signature (with --keys) and every file against it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { collectMirrorEntries, packDirectoryCar, unpackCar } from "../src/release/mirror.js";
import { verifyDir, loadKeys, manifestHash, UsageError } from "./release_manifest.mjs";

export const MIRROR_SCHEMA = "pocagi.mirror/v1";
const sha256hex = (b) => createHash("sha256").update(b).digest("hex");

function opts(rest, spec) {
  const pos = [], opt = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      if (!(k in spec)) throw new UsageError(`unknown option ${a}`);
      if (i + 1 >= rest.length) throw new UsageError(`${a} needs a value`);
      opt[k] = rest[++i];
    } else pos.push(a);
  }
  return { pos, opt };
}

export async function packBuild(dir, { manifestFile, latestFile, outDir }) {
  const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
  if (!manifest.sig) throw new Error("manifest is not signed: a mirror of an unsigned build cannot boot (sw.js would refuse it)");
  const want = `manifest-${manifest.build}.json`;
  if (path.basename(manifestFile) !== want) throw new Error(`manifest file must be named ${want}`);
  const entries = collectMirrorEntries(dir, { manifestFile, latestFile });
  const { rootCid, car, blockCount } = await packDirectoryCar(entries);
  fs.mkdirSync(outDir, { recursive: true });
  const carFile = path.join(outDir, `mirror-${manifest.build}.car`);
  fs.writeFileSync(carFile, car);
  const meta = {
    schema: MIRROR_SCHEMA, build: manifest.build, manifestHash: manifestHash(manifest), rootCid,
    dnslink: `/ipfs/${rootCid}`, car: path.basename(carFile), carBytes: car.length, carSha256: sha256hex(car),
    blocks: blockCount, files: entries.length,
  };
  const metaFile = path.join(outDir, `mirror-${manifest.build}.json`);
  fs.writeFileSync(metaFile, JSON.stringify(meta, null, 2) + "\n");
  return { meta, carFile, metaFile };
}

export async function verifyCar(carBytes, keysFile) {
  const { rootCid, files } = await unpackCar(carBytes);
  const mf = [...files.keys()].filter((p) => /^release\/manifest-\d{14}\.json$/.test(p));
  if (mf.length !== 1) throw new Error(`CAR must hold exactly one release/manifest-<build>.json, has ${mf.length}`);
  const manifest = JSON.parse(Buffer.from(files.get(mf[0])).toString("utf8"));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pocagi-mirror-"));
  try {
    for (const [p, b] of files) {
      if (p.startsWith("release/")) continue;
      fs.mkdirSync(path.dirname(path.join(tmp, p)), { recursive: true });
      fs.writeFileSync(path.join(tmp, p), b);
    }
    const keys = keysFile ? await loadKeys(keysFile, { allowFixture: true }) : undefined;
    const errs = await verifyDir(tmp, manifest, keys);
    return { rootCid, manifest, errs };
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

export async function main(argv, io = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) }) {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "pack": {
      const { pos, opt } = opts(rest, { manifest: 1, latest: 1, "out-dir": 1 });
      if (pos.length !== 1 || !opt.manifest) throw new UsageError("pack <dir> --manifest FILE [--latest FILE] [--out-dir DIR]");
      const r = await packBuild(pos[0], { manifestFile: opt.manifest, latestFile: opt.latest, outDir: opt["out-dir"] ?? path.dirname(opt.manifest) });
      io.out(`wrote ${r.carFile} (${r.meta.carBytes} bytes, ${r.meta.blocks} blocks, ${r.meta.files} files)\nwrote ${r.metaFile}\nrootCid ${r.meta.rootCid}\ndnslink ${r.meta.dnslink}\n`);
      return 0;
    }
    case "unpack": {
      const { pos } = opts(rest, {});
      if (pos.length !== 2) throw new UsageError("unpack <car> <outdir>");
      if (fs.existsSync(pos[1]) && fs.readdirSync(pos[1]).length) throw new Error(`${pos[1]} is not empty`);
      const { files } = await unpackCar(fs.readFileSync(pos[0]));
      for (const [p, b] of files) {
        const f = path.join(pos[1], p);
        if (!path.resolve(f).startsWith(path.resolve(pos[1]) + path.sep)) throw new Error(`path escapes the target: ${p}`);
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, b);
      }
      io.out(`unpacked ${files.size} files\n`);
      return 0;
    }
    case "verify": {
      const { pos, opt } = opts(rest, { keys: 1 });
      if (pos.length !== 1) throw new UsageError("verify <car> [--keys FILE]");
      const r = await verifyCar(fs.readFileSync(pos[0]), opt.keys);
      if (r.errs.length) { io.err(r.errs.map((e) => `FAIL ${e}\n`).join("")); return 1; }
      io.out(`ok ${r.rootCid} build ${r.manifest.build}\n`);
      return 0;
    }
    default:
      throw new UsageError("usage: release_car.mjs pack|unpack|verify ...");
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main(process.argv.slice(2)).then((c) => process.exit(c), (e) => {
    process.stderr.write(`ERROR: ${e.message}\n`);
    process.exit(e instanceof UsageError ? 2 : 1);
  });
}
