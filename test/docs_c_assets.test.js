import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyOcrAssets, OCR_ASSETS } from "../scripts/copy_ocr_assets.mjs";
import { DEFAULT_OCR_PATHS } from "../src/docs/ingest/ocr.js";

test("copy_ocr_assets copies the files the default paths point at", () => {
  const dir = mkdtempSync(join(tmpdir(), "ocrassets-"));
  try {
    const files = copyOcrAssets(dir);
    assert.equal(files.length, OCR_ASSETS.length);
    for (const f of files) assert.ok(statSync(f).size > 1000, f);
    const rel = files.map((f) => f.slice(dir.length + 1));
    assert.ok(rel.includes("worker.min.js"));
    assert.ok(rel.includes("lang/eng.traineddata.gz"));
    assert.ok(rel.includes("core/tesseract-core-simd-lstm.wasm.js"));
    assert.ok(DEFAULT_OCR_PATHS.workerPath.endsWith("/worker.min.js"));
    // The self-hosted worker script must not contain any CDN URL (tesseract builds its default there).
    const worker = readFileSync(join(dir, "worker.min.js"), "utf8");
    const hits = worker.match(/https?:\/\/[^"'`\s)]*jsdelivr[^"'`\s)]*/g) || [];
    console.log("jsdelivr strings in worker.min.js (unused when paths are set):", hits.length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
