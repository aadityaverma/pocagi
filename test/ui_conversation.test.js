import { test } from "node:test";
import assert from "node:assert/strict";
import { simulateChanges, followUpTurn, runConversations, CONVERSATIONS } from "../src/ui/eval/conversation.js";
import { typedText, prepareUiRequest, CHANGES_MARKER } from "../src/ui/harness.js";

test("simulated edits use the app's change-line format", () => {
  const lines = simulateChanges([
    { type: "text", md: "x" },
    { type: "checkbox", label: "Dark mode", checked: false },
    { type: "slider", label: "Volume", min: 0, max: 100, value: 40 },
    { type: "radio", label: "Size", options: ["S", "M"], selected: "S" },
  ]);
  assert.deepEqual(lines, ["- Dark mode (checkbox): false -> true", "- Volume (slider): 40 -> 70"]);
  assert.deepEqual(simulateChanges([{ type: "section", title: "s", open: true, children: [{ type: "switch", label: "Wi-Fi", checked: true }] }]), ["- Wi-Fi (switch): true -> false"]);
  assert.deepEqual(simulateChanges([{ type: "text", md: "only prose" }]), []);
  assert.deepEqual(simulateChanges([{ type: "checklist", items: [{ label: "Rain jacket", checked: false }] }]), ["- Rain jacket (checklist item): unchecked -> checked"], "matches ui_nodes/changes.rs");
});

test("follow-up turns: typed text, then the changes block; empty text gets a default", () => {
  assert.equal(followUpTurn("make it cheaper", []), "make it cheaper");
  assert.equal(followUpTurn("", ["- A (checkbox): false -> true"]), `Here are my choices.${CHANGES_MARKER}\n- A (checkbox): false -> true`);
  assert.equal(typedText(followUpTurn("show it as a chart", ["- Budget (slider): 1 -> 2"])), "show it as a chart");
});

test("routing reads only what the user typed, not widget labels in the changes block", () => {
  const eng = { capabilities: { constrained: true } };
  const t = [
    { role: "user", content: "plan a trip" },
    { role: "assistant", content: "[]" },
    { role: "user", content: followUpTurn("hello", ["- Book a dentist appointment (checkbox): false -> true"]) },
  ];
  assert.equal(prepareUiRequest(eng, t, {}).routed, null, "the 'appointment' label must not route to date");
});

test("the system prompt tells the model what the changes block means", async () => {
  const { buildSystemPrompt } = await import("../src/ui/prompt.js");
  assert.ok(buildSystemPrompt({ profile: "core" }).includes('"My changes to your UI"'));
});

test("runConversations sends turn-1 nodes back as history and the changes in turn 2", async () => {
  const seen = [];
  const engine = {
    capabilities: { constrained: true },
    async chat(req) {
      seen.push(req.messages);
      return { text: JSON.stringify([{ type: "text", md: "ok" }, { type: "checkbox", label: "Pack snacks", checked: false }]), tokens: 5, elapsedMs: 1 };
    },
  };
  const out = await runConversations(engine, CONVERSATIONS.slice(0, 1), [{ name: "on", constraint: "schema" }]);
  assert.equal(out.records.length, 2);
  const turn2 = seen[1];
  assert.equal(turn2.at(-2).role, "assistant");
  assert.ok(turn2.at(-1).content.includes("- Pack snacks (checkbox): false -> true"));
  assert.equal(out.records[1].changesSent, 1);
  assert.ok(out.summaries["on / turn 2"]);
});
