// Multi-turn eval: does the model stay valid when the conversation continues and
// the user's message carries changes they made to its previous UI?
//
// Turn 2's changes are simulated from the nodes the model ACTUALLY produced in
// turn 1, in the same format the app sends (CHANGES_MARKER + "- label (type): a -> b").

import { runUiTurn, CHANGES_MARKER } from "../harness.js";
import { summarize, renderTable } from "./metrics.js";

/** Up to `max` plausible edits a user might make to `nodes`, as app-format lines. */
export function simulateChanges(nodes, max = 2) {
  const lines = [];
  const walk = (list) => {
    for (const n of list) {
      if (lines.length >= max) return;
      switch (n.type) {
        case "checkbox":
        case "switch":
          lines.push(`- ${n.label} (${n.type}): ${n.checked} -> ${!n.checked}`);
          break;
        case "slider":
        case "number": {
          const to = Math.round((n.value + (n.max - n.value) * 0.5) * 100) / 100;
          if (to !== n.value) lines.push(`- ${n.label} (${n.type}): ${n.value} -> ${to}`);
          break;
        }
        case "radio":
        case "combo": {
          const next = n.options[(n.options.indexOf(n.selected) + 1) % n.options.length];
          if (next !== n.selected) lines.push(`- ${n.label} (${n.type}): ${n.selected} -> ${next}`);
          break;
        }
        case "rating":
          lines.push(`- ${n.label} (rating): ${n.value} -> ${Math.min(5, n.value + 1)}`);
          break;
        case "checklist": {
          const it = n.items[0];
          // Same shape as the app (ui_nodes/changes.rs): a checklist has no label of its own.
          if (it) lines.push(`- ${it.label} (checklist item): ${it.checked ? "checked" : "unchecked"} -> ${it.checked ? "unchecked" : "checked"}`);
          break;
        }
        case "section":
          walk(n.children ?? []);
          break;
      }
    }
  };
  walk(nodes);
  return lines;
}

/** The user turn the app sends: typed text, then the changes block if any. */
export function followUpTurn(text, lines) {
  const typed = text.trim() || (lines.length ? "Here are my choices." : "");
  return lines.length ? `${typed}${CHANGES_MARKER}\n${lines.join("\n")}` : typed;
}

// Frozen two-turn scripts: [opening request, typed follow-up ("" = only widget changes)].
export const CONVERSATIONS = [
  { id: "c-jaipur", turns: ["plan a 3 day trip to Jaipur", "make it cheaper"] },
  { id: "c-lights", turns: ["settings for my home lighting", ""] },
  { id: "c-laptop", turns: ["help me pick a laptop", "I mostly travel"] },
  { id: "c-workout", turns: ["a workout plan for this week", "I can't do Wednesday"] },
  { id: "c-expenses", turns: ["track my monthly expenses", "show it as a chart"] },
  { id: "c-onboard", turns: ["onboarding form for new hires", ""] },
  { id: "c-dinner", turns: ["what should I cook tonight", "something vegetarian"] },
  { id: "c-tasks", turns: ["organise my project tasks", "what's next?"] },
];

/**
 * Runs each conversation for every arm. Returns records for both turns
 * (record.turn = 1 | 2) and summaries keyed "<arm> / turn N".
 */
export async function runConversations(engine, scripts, arms, opts = {}) {
  const records = [];
  for (const arm of arms) {
    for (const c of scripts) {
      const o = {
        constraint: arm.constraint,
        profile: arm.profile,
        route: arm.route,
        focus: arm.focus,
        temperature: arm.temperature ?? opts.temperature,
        maxTokens: opts.maxTokens,
        seed: opts.seed,
        sampling: arm.sampling,
      };
      const history = [{ role: "user", content: c.turns[0] }];
      let t1;
      try {
        t1 = await runUiTurn(engine, history, o);
      } catch (e) {
        t1 = { raw: "", nodes: [], issues: ["parse_failed"], stats: {}, error: String(e?.message ?? e) };
      }
      records.push({ promptId: c.id, arm: arm.name, turn: 1, ...t1 });
      opts.onRecord?.(records.at(-1), records.length);

      const changes = simulateChanges(t1.nodes);
      history.push({ role: "assistant", content: JSON.stringify(t1.nodes) });
      history.push({ role: "user", content: followUpTurn(c.turns[1], changes) });
      let t2;
      try {
        t2 = await runUiTurn(engine, history, o);
      } catch (e) {
        t2 = { raw: "", nodes: [], issues: ["parse_failed"], stats: {}, error: String(e?.message ?? e) };
      }
      records.push({ promptId: c.id, arm: arm.name, turn: 2, changesSent: changes.length, ...t2 });
      opts.onRecord?.(records.at(-1), records.length);
    }
  }
  const summaries = {};
  for (const arm of arms) {
    for (const turn of [1, 2]) summaries[`${arm.name} / turn ${turn}`] = summarize(records.filter((r) => r.arm === arm.name && r.turn === turn));
  }
  return { records, summaries, table: renderTable(summaries) };
}
