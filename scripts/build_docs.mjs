// Bundles the documents worker and the OCR worker as ESM workers with code splitting (lane H).
//   web_demo/docs/worker.js, web_demo/docs/ocr_worker.js, web_demo/docs/chunks/*.js, web_demo/docs/pdf.worker.min.mjs
// Parsers, the formula engine, the query engine, tesseract.js and transformers.js are dynamic imports, so each
// lands in its own chunk and loads only when first needed. Prints minified and gzip sizes.
import { build } from "esbuild";
import { mkdirSync, copyFileSync, readdirSync, statSync, readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { createRequire } from "node:module";
import { dirname, join, resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = resolve(root, process.env.OUT_DIR || "web_demo", "docs");
const req = createRequire(join(root, "package.json"));
mkdirSync(out, { recursive: true });

await build({
  entryPoints: { worker: join(root, "src/docs/worker.js"), ocr_worker: join(root, "src/docs/ocr_worker.js") },
  outdir: out,
  chunkNames: "chunks/[name]-[hash]",
  bundle: true,
  splitting: true,
  format: "esm",
  platform: "browser",
  minify: true,
  target: "es2022",
  legalComments: "none",
  logLevel: "warning",
  external: ["node:*"],
});

// The legacy worker, matching the library build the bundles import (see src/docs/ingest/pdf.js).
copyFileSync(req.resolve("pdfjs-dist/legacy/build/pdf.worker.min.mjs"), join(out, "pdf.worker.min.mjs"));

function* walk(d) {
  for (const n of readdirSync(d)) {
    const p = join(d, n);
    if (statSync(p).isDirectory()) yield* walk(p);
    else yield p;
  }
}
const rows = [];
for (const f of walk(out)) {
  const b = readFileSync(f);
  rows.push([relative(out, f), b.length, gzipSync(b).length]);
}
rows.sort((a, b) => b[1] - a[1]);
console.log("docs bundles (minified / gzip):");
for (const [n, m, g] of rows) console.log(`  ${n.padEnd(46)} ${(m / 1024).toFixed(0).padStart(6)} KB  ${(g / 1024).toFixed(0).padStart(6)} KB`);
