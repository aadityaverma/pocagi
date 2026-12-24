// The browser specs click controls by name (test/e2e/helpers.cjs). The picking is plain code, so it is tested here.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const { findControls, locate, UI } = createRequire(import.meta.url)("./e2e/helpers.cjs");

const row = (role, label, y, more = {}) => ({ role, label, rect: [8, y, 108, y + 18], ...more });
/** A page whose published list is each of `lists` in turn, then the last one. */
const page = (...lists) => {
  let i = 0;
  return { evaluate: async () => structuredClone(lists[Math.min(i++, lists.length - 1)]) };
};

test("a control is found by name wherever its row is", async () => {
  for (const y of [242, 263, 340]) {
    const got = await locate(page([row("checkbox", "🎤 Voice input", y - 21), row("checkbox", "🐝 Ask the swarm", y)]), UI.askSwarm);
    assert.deepEqual(got.at, [58, y + 9]);
  }
});

test("it waits for a control that is late, moving or disabled", async () => {
  const late = [[], [row("button", "Load model", 60, { disabled: true })], [row("button", "Load model", 60)], [row("button", "Load model", 90)]];
  assert.deepEqual((await locate(page(...late), UI.loadModel)).at, [58, 99]);
});

test("a missing or ambiguous name fails and says what is there", async () => {
  await assert.rejects(locate(page([row("checkbox", "🎤 Voice input", 242)]), UI.askSwarm, 200), /"Ask the swarm" matches 0 controls; on screen: \["🎤 Voice input"\]/);
  await assert.rejects(locate(page([row("button", "New chat", 10), row("button", "New chat", 50)]), UI.newChat, 200), /matches 2 controls/);
  await assert.rejects(locate(page([row("button", "New chat", 10, { disabled: true })]), UI.newChat, 200), /disabled/);
});

test("nth counts from the top of the screen, and controls off screen do not count", async () => {
  const all = [row("radio", "pizza", 319), row("radio", "pizza", 200), row("radio", "pizza", 2000), row("radio", "pizza", -50), row("button", "pizza", 10)];
  assert.deepEqual(findControls(all, { role: "radio", label: "pizza" }).map((c) => c.rect[1]), [200, 319]);
  assert.deepEqual((await locate(page(all), { role: "radio", label: "pizza", nth: -1 })).at, [58, 328]);
});

test("a build that publishes nothing falls back to the fixed position", async () => {
  assert.deepEqual(await locate(page(null), UI.askSwarm), { at: UI.askSwarm.at, fixed: true });
});

test("an exact name wins over one that only contains it", async () => {
  const all = [row("button", "💬 New chat", 10), row("button", "New chat", 50)];
  assert.deepEqual((await locate(page(all), UI.newChat)).at, [58, 59]);
});
