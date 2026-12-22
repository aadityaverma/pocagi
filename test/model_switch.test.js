import test from "node:test";
import assert from "node:assert/strict";
import { phaseOf, stageProgress, switchMode } from "../src/ui/model_switch.js";

test("phases come from WebLLM's and the worker's progress text", () => {
  assert.equal(phaseOf("Fetching param cache[3/20]: 120MB fetched. 12% completed"), "download");
  assert.equal(phaseOf("Checking peers for model files"), "download");
  assert.equal(phaseOf("Loading model from cache[4/20]: 100MB loaded. 20% completed"), "load");
  assert.equal(phaseOf("Compiling output grammar"), "compile");
  assert.equal(phaseOf(undefined), "download");
});

test("two-stage text: weights percentage, then the grammar compile", () => {
  assert.equal(stageProgress({ text: "Fetching param cache[1/9]", progress: 0.424 }).text, "Downloading weights (42%)");
  assert.equal(stageProgress({ text: "Compiling output grammar", progress: 0.99 }).text, "Compiling UI grammar (~10 s)");
  assert.equal(stageProgress({ text: "x", progress: 7 }).fraction, 1);
  assert.equal(stageProgress({ text: "x", progress: NaN }).fraction, 0);
});

test("swap mode says what stays usable and when chat pauses", () => {
  const d = stageProgress({ text: "Fetching", progress: 0.5 }, { mode: "swap" });
  assert.match(d.text, /current model stays usable until the download ends/);
  const l = stageProgress({ text: "Loading model from cache[1/2]", progress: 0.5 }, { mode: "swap", oldReleased: true });
  assert.match(l.text, /chat is paused/);
  assert.doesNotMatch(stageProgress({ text: "Loading model from cache", progress: 0.5 }, { mode: "coexist" }).text, /paused/);
});

test("coexist only when both models fit in 40% of known device memory", () => {
  assert.equal(switchMode({ currentMB: 376, nextMB: 1630, deviceMemoryGB: 8 }), "coexist");
  assert.equal(switchMode({ currentMB: 376, nextMB: 2264, deviceMemoryGB: 4 }), "swap");
  assert.equal(switchMode({ currentMB: 376, nextMB: 1630 }), "swap");
});
