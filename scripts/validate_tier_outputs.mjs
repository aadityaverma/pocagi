// Score recorded model outputs per tier/model (M1 device runs). See src/mobile/validate_outputs.js.
// Usage: node scripts/validate_tier_outputs.mjs <file.jsonl|dir>... [--json out.json] [--threshold 0.9]
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseJsonl, summarizeRecords, renderSummary, PASS_THRESHOLD } from "../src/mobile/validate_outputs.js";

const args = process.argv.slice(2);
const opt = (k) => {
  const i = args.indexOf(k);
  return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
const jsonOut = opt("--json");
const threshold = Number(opt("--threshold") ?? PASS_THRESHOLD);
if (!args.length) {
  console.error("usage: validate_tier_outputs.mjs <file.jsonl|dir>... [--json out.json] [--threshold 0.9]");
  process.exit(2);
}
const files = args.flatMap((p) => (statSync(p).isDirectory() ? readdirSync(p).filter((f) => f.endsWith(".jsonl")).map((f) => join(p, f)) : [p]));
const all = [];
let bad = 0;
for (const f of files) {
  const { records, errors } = parseJsonl(readFileSync(f, "utf8"), f);
  all.push(...records);
  for (const e of errors) console.error(e);
  bad += errors.length;
}
const summary = summarizeRecords(all, { threshold });
console.log(renderSummary(summary));
if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ generated: new Date().toISOString(), files, ...summary }, null, 2));
process.exit(bad ? 1 : 0);
