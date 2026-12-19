import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// The bridge sends {type, req, data}; the worker must read `req` from the message, not from `data`.
// Reading `data.req` tagged every token `req: null`, and the bridge drops tokens for any other request,
// so every model reply came back empty (776d640 .. this fix). The queue test's fake worker reads the
// message correctly, which is why it never caught this: check the real worker's source instead.
const src = (p) => readFileSync(new URL(`../src/${p}`, import.meta.url), "utf8");

test("bridge and worker agree that req travels beside data", () => {
  const bridge = src("webllm_bridge.js");
  assert.match(bridge, /type:\s*"generate",\s*req:\s*job\.id,\s*data:/, "the bridge sends req at the top level");
  const worker = src("webllm_worker.js");
  assert.match(worker, /const \{ type, data, req = null \} = event\.data;/, "the worker reads req from the message");
  assert.doesNotMatch(worker, /(?<![.\w])data\??\.req\b/, "never from the payload");
  assert.match(worker, /type: "token", req, data: token/);
  assert.match(worker, /type: "finished",\s*req,/);
});
