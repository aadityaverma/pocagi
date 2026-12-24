// Copies wllama's wasm builds into web_demo/wllama/, refusing any file whose sha256 is not the
// pinned one (src/ui/engines/wllama_pins.js). Run after npm install.
//   web_demo/wllama/wllama.wasm          main build (from node_modules/@wllama/wllama)
//   web_demo/wllama/compat/wllama.wasm   Safari/iOS build (node_modules/@wllama/wllama-compat if
//                                        installed, else the pinned jsDelivr URL; verified either way)
// Usage: node scripts/copy_wllama_assets.mjs [destDir] [--no-fetch]
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WLLAMA_PINS } from "../src/ui/engines/wllama_pins.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const req = createRequire(join(root, "package.json"));

export const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

/** Throws unless `buf` is exactly the pinned asset. */
export function verifyAsset(name, buf, pins = WLLAMA_PINS) {
  const pin = pins.assets[name];
  if (!pin) throw new Error(`no pin for ${name}`);
  const got = sha256(buf);
  if (got !== pin.sha256 || buf.length !== pin.bytes) {
    throw new Error(`${name}: sha256 ${got} (${buf.length} bytes) does not match the pin ${pin.sha256} (${pin.bytes} bytes); refusing to copy`);
  }
  return true;
}

const cdnUrl = (from, version) => {
  const [scope, pkg, ...rest] = from.split("/");
  return `https://cdn.jsdelivr.net/npm/${scope}/${pkg}@${version}/${rest.join("/")}`;
};

/** The installed copy of a pinned file (throws when the package is not installed). */
export const readInstalled = (from) => readFileSync(req.resolve(from));

async function readAsset(pin, { fetchImpl, allowFetch, readLocal, version }) {
  try {
    return readLocal(pin.from);
  } catch {
    if (!allowFetch) throw new Error(`${pin.from} is not installed and fetching is off`);
    const url = cdnUrl(pin.from, version);
    const res = await fetchImpl(url);
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }
}

export async function copyWllamaAssets(dest = join(root, "web_demo", "wllama"), { fetchImpl = globalThis.fetch, allowFetch = true, readLocal = readInstalled, pins = WLLAMA_PINS } = {}) {
  const written = [];
  for (const [name, pin] of Object.entries(pins.assets)) {
    const buf = await readAsset(pin, { fetchImpl, allowFetch, readLocal, version: pins.version });
    verifyAsset(name, buf, pins);
    const dst = join(dest, name);
    mkdirSync(dirname(dst), { recursive: true });
    writeFileSync(dst, buf);
    written.push(dst);
  }
  return written;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const dest = args.find((a) => !a.startsWith("--")) || join(root, "web_demo", "wllama");
  const files = await copyWllamaAssets(dest, { allowFetch: !args.includes("--no-fetch") });
  for (const f of files) if (!existsSync(f)) throw new Error(`missing ${f}`);
  console.log(`wllama ${WLLAMA_PINS.version} assets verified and copied to ${dest}`);
}
