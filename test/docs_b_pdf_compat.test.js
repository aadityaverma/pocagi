// PDF reading on browsers without the newest JavaScript built-ins (Safari 17: "Can't find variable: Iterator").
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);

test("a PDF parses when Iterator and other new built-ins are missing", () => {
  const code = `
    delete globalThis.Iterator; delete Math.sumPrecise; delete Promise.try; delete Promise.withResolvers; delete URL.parse;
    for (const C of [Map, WeakMap]) { delete C.prototype.getOrInsert; delete C.prototype.getOrInsertComputed; }
    for (const k of ["map", "filter", "some", "find", "every", "reduce", "forEach", "toArray"])
      delete Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]()))[k];
    if (typeof Iterator !== "undefined") throw new Error("Iterator still there");
    const { readFileSync } = await import("node:fs");
    const { parsePdf } = await import("./src/docs/ingest/pdf.js");
    const r = await parsePdf(new Uint8Array(readFileSync("test/fixtures/docs/service_terms.pdf")), "service_terms.pdf");
    console.log(JSON.stringify({ pages: r.doc.pages, text: r.doc.blocks.map((b) => b.text || "").join(" ").length }));`;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", code], { cwd: fileURLToPath(root), encoding: "utf8" });
  const r = JSON.parse(out.trim().split("\n").pop());
  assert.ok(r.pages >= 1);
  assert.ok(r.text > 200, `only ${r.text} characters`);
});

test("only the legacy pdf.js build is imported or shipped", () => {
  const files = readdirSync(new URL("src/docs/", root), { recursive: true }).filter((f) => f.endsWith(".js")).map((f) => `src/docs/${f}`);
  files.push("scripts/build_docs.mjs");
  for (const f of files) assert.doesNotMatch(readFileSync(new URL(f, root), "utf8"), /pdfjs-dist\/build\//, f);
});
