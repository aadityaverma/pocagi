// The Rust seeder (agent/src/seed) replays test/fixtures/release/vectors.json. If the JS reference changes, this
// fails until the vectors are regenerated, and then `cargo test` shows whether Rust still agrees.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

test("release vectors match what the JS reference produces", () => {
  const file = new URL("./fixtures/release/vectors.json", import.meta.url);
  const before = readFileSync(file, "utf8");
  execFileSync(process.execPath, [new URL("./fixtures/release/gen_vectors.mjs", import.meta.url).pathname]);
  assert.equal(readFileSync(file, "utf8"), before);
});
