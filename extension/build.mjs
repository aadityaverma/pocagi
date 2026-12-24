#!/usr/bin/env node
// Builds the extension for Chrome, Edge, Firefox and Safari (Safari: the folder the Xcode wrapper in extension/safari/ bundles).
//   node extension/build.mjs [--keys release/keys.json] [--records DIR] [--out extension/dist] [--version X.Y.Z]
// Pins are stamped the way `scripts/release_manifest.mjs pins` stamps sw.js, and loadKeys refuses TEST ONLY fixture
// keys: there is no switch to allow them. Signed revoke/keyrot records next to keys.json are built in too.
// Nothing is uploaded anywhere.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";
import { loadKeys, substitutePins, RECORD_RE } from "../scripts/release_manifest.mjs";
import { applyTrust, newTrustState } from "../src/release/manifest.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
export const TARGETS = ["chrome", "edge", "firefox", "safari"];
// The offline copy (serve.js answering the extension's own app/ pages) is tested in Chrome and Edge only.
const OFFLINE = new Set(["chrome", "edge"]);
const STATIC = ["popup.html", "popup.js", "boot.html", "boot.js"];
const ICONS = ["icon-192.png", "icon-512.png"];

const readJson = (f) => JSON.parse(fs.readFileSync(f, "utf8"));

export function manifestFor(target, version) {
  const m = readJson(path.join(HERE, "manifest.json"));
  if (target === "firefox" || target === "safari") {
    for (const [k, v] of Object.entries(readJson(path.join(HERE, `manifest.${target}.json`)))) {
      if (v === null) delete m[k]; else m[k] = v;
    }
  }
  if (version) m.version = version;
  return m;
}

async function loadRecords(dir, keys) {
  const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => RECORD_RE.test(n)) : [];
  const records = names.map((n) => readJson(path.join(dir, n))).sort((a, b) => a.seq - b.seq);
  let state = newTrustState({ pinned: keys });
  for (const r of records) {
    const applied = await applyTrust(state, r);
    if (!applied.ok) throw new Error(`record seq ${r.seq} refused: ${applied.reason}`);
    state = applied.state;
  }
  return records;
}

export async function bundleBackground({ keys, minBuild, records = [], offline = true }) {
  const r = await esbuild({
    entryPoints: [path.join(HERE, "src/background.js")],
    bundle: true, format: "iife", write: false, absWorkingDir: ROOT, legalComments: "inline",
    define: { __BUILTIN_RECORDS__: JSON.stringify(records), __OFFLINE_COPY__: JSON.stringify(offline) },
  });
  return substitutePins(r.outputFiles[0].text, { keys }, minBuild);
}

// ---- zip (deterministic: fixed timestamp, sorted names) --------------------------------------------------------
const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (b) => {
  let c = 0xffffffff;
  for (const x of b) c = CRC[(c ^ x) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const le = (...fields) => {
  const out = Buffer.alloc(fields.reduce((n, [s]) => n + s, 0));
  let at = 0;
  for (const [size, v] of fields) { out.writeUIntLE(v, at, size); at += size; }
  return out;
};
export function zip(files) {
  const parts = [], central = [];
  let offset = 0;
  for (const name of [...files.keys()].sort()) {
    const data = Buffer.from(files.get(name));
    const packed = zlib.deflateRawSync(data, { level: 9 });
    const n = Buffer.from(name);
    // version 20, flags 0, method 8, time 0, date 1980-01-01, crc, sizes, name length, extra length
    const common = [[2, 20], [2, 0], [2, 8], [2, 0], [2, 33], [4, crc32(data)], [4, packed.length], [4, data.length], [2, n.length], [2, 0]];
    const local = Buffer.concat([le([4, 0x04034b50], ...common), n, packed]);
    central.push(Buffer.concat([le([4, 0x02014b50], [2, 20], ...common, [2, 0], [2, 0], [2, 0], [4, 0], [4, offset]), n]));
    parts.push(local);
    offset += local.length;
  }
  const dir = Buffer.concat(central);
  const end = le([4, 0x06054b50], [2, 0], [2, 0], [2, central.length], [2, central.length], [4, dir.length], [4, offset], [2, 0]);
  return Buffer.concat([...parts, dir, end]);
}

export async function buildExtension({ keysFile = path.join(ROOT, "release/keys.json"), recordsDir, out = path.join(HERE, "dist"), version } = {}) {
  const { keys, minBuild } = await loadKeys(keysFile); // refuses fixture keys, requires a release and a rotation key
  if (!minBuild) throw new Error(`${keysFile}: minBuild is required`);
  const records = await loadRecords(recordsDir ?? path.dirname(keysFile), keys);
  const background = {
    true: await bundleBackground({ keys, minBuild, records, offline: true }),
    false: await bundleBackground({ keys, minBuild, records, offline: false }),
  };
  const results = [];
  for (const target of TARGETS) {
    const files = new Map([["background.js", Buffer.from(background[OFFLINE.has(target)])]]);
    for (const f of STATIC) files.set(f, fs.readFileSync(path.join(HERE, f)));
    for (const f of ICONS) files.set(`icons/${f}`, fs.readFileSync(path.join(ROOT, "src/pwa/icons", f)));
    files.set("manifest.json", Buffer.from(JSON.stringify(manifestFor(target, version), null, 2) + "\n"));
    const dir = path.join(out, target); // unpacked, for "load unpacked" testing
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(path.join(dir, "icons"), { recursive: true });
    for (const [name, data] of files) fs.writeFileSync(path.join(dir, name), data);
    const zipFile = path.join(out, `pocagi-verify-${target}.zip`);
    fs.writeFileSync(zipFile, zip(files));
    results.push({ target, dir, zip: zipFile });
  }
  return results;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const names = { "--keys": "keysFile", "--records": "recordsDir", "--out": "out", "--version": "version" };
  const opts = {};
  const args = process.argv.slice(2);
  try {
    for (let i = 0; i < args.length; i += 2) {
      if (!names[args[i]] || args[i + 1] === undefined) throw new Error(`usage: build.mjs ${Object.keys(names).map((n) => `[${n} V]`).join(" ")}`);
      opts[names[args[i]]] = args[i + 1];
    }
    for (const r of await buildExtension(opts)) process.stdout.write(`${r.target}: ${r.zip}\n`);
  } catch (e) {
    process.stderr.write(`ERROR: ${e.message}\n`);
    process.exit(1);
  }
}
