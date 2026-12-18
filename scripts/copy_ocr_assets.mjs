// Copies the self-hosted OCR files from node_modules into web_demo/ocr/.
// Run after npm install (the orchestrator wires this into build.sh).
//   web_demo/ocr/worker.min.js
//   web_demo/ocr/core/tesseract-core{,-simd,-relaxedsimd}-lstm.wasm.js   (wasm is embedded in these)
//   web_demo/ocr/lang/eng.traineddata.gz
import { mkdirSync, copyFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const req = createRequire(join(root, "package.json"));

export const OCR_ASSETS = [
  ["tesseract.js/dist/worker.min.js", "worker.min.js"],
  ["tesseract.js-core/tesseract-core-lstm.wasm.js", "core/tesseract-core-lstm.wasm.js"],
  ["tesseract.js-core/tesseract-core-simd-lstm.wasm.js", "core/tesseract-core-simd-lstm.wasm.js"],
  ["tesseract.js-core/tesseract-core-relaxedsimd-lstm.wasm.js", "core/tesseract-core-relaxedsimd-lstm.wasm.js"],
  ["@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz", "lang/eng.traineddata.gz"],
];

export function copyOcrAssets(dest = join(root, "web_demo", "ocr")) {
  for (const [from, to] of OCR_ASSETS) {
    const dst = join(dest, to);
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(req.resolve(from), dst);
  }
  return OCR_ASSETS.map(([, to]) => join(dest, to));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dest = process.argv[2] || join(root, "web_demo", "ocr");
  for (const f of copyOcrAssets(dest)) if (!existsSync(f)) throw new Error(`missing ${f}`);
  console.log(`OCR assets copied to ${dest}`);
}
