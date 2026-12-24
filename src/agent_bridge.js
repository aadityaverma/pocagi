// globalThis.pocagiAgent: the B7 agent loop for the egui chat, on the main thread.
//
// The model runs in the webllm worker; the loop runs here, so its tools can reach the page
// (the helper's highlight/click, web search). A small proxy engine sends each model call to
// the worker (generate() with options.tools) and gets back { text, toolCalls, finish }.
//
//   available() -> bool          the loaded engine can call tools (server engines)
//   run(messagesJson, optionsJson, onEvent) -> Promise<string>
//       messages: [{role, content}] (user/assistant), newest last
//       options:  { search: bool (opt-in), searchSettings: {...}, maxTurns, targets: [ids],
//                   widgets: bool (offer render_widget; off by default: the chat shows text),
//                   allowWeakWidgets: bool (M1: re-add render_widget on a small model+tier marked
//                   weak; default: the stored "Let the agent draw widgets" setting, off) }
//       onEvent(json): {t:"text", text} | {t:"tool", name, phase:"start"|"end", ok}
//                      | {t:"tool", name, phase:"detail", detail}  (a short summary for the
//                        transcript: the search query or the app element, never raw arguments)
//                      | {t:"widget", node} | {t:"sources", items}
//       resolves to JSON { text, stopReason, turns, error?: {code, message, retryAfterMs} }
//   stop()                       aborts the running run (model call, tools, approval)
//
// Safety: read-only tools (render_widget, web_search, highlight) run on their own. The only
// other tool offered is `click`, and it never clicks by itself: the helper shows "Click it"
// and only the user's press clicks. Anything else is denied. Search is off unless options.search.
// Nothing here logs prompts, replies, tool arguments or results.
import { createAgentLoop } from "./agent/loop.js";
import { createPocagiTools } from "./agent/tools.js";
import { agentPolicyFor, agentToolAllowed, tierOfEngine } from "./mobile_models.js";
import { readAgentWidgetsPref } from "./mobile/agent_prefs.js";

const MAX_TURNS_CAP = 12;

/**
 * M1: the loaded model's Agent policy on its tier (mobile_models.js), from the worker's ready data
 * { engine, model }. Every tool by default; a weak model+tier drops tools or turns the Agent off.
 */
export function agentPolicy(info) {
  const tier = tierOfEngine(info?.engine);
  return tier ? agentPolicyFor(info?.model, tier) : { off: false, weak: [], why: null };
}

export function systemPrompt(targets, widgets) {
  const lines = [
    "You are the pocagi assistant inside a web app. Answer briefly.",
    "Use web_search only when the question needs current or outside facts; cite sources by number.",
    // Seen on the Macs (2026-12-25): a made-up forecast after a failed search, and a [1] with no
    // search behind it. The same rule is in the phone T1 tool instruction.
    "If a tool fails or returns nothing, say so plainly; never make up a result, and cite only sources a search actually returned.",
  ];
  if (widgets) lines.push("Use render_widget only when a small widget clearly helps.");
  if (targets.length) {
    lines.push(
      `You can point at parts of the app with highlight({selector, note}) and, when the user asks you to do something, click({selector}). selector must be one of: ${targets.join(", ")}. note is a short sentence the helper says aloud.`,
      "A click always waits for the user to press \"Click it\"; say what you are about to click.",
    );
  }
  return lines.join("\n");
}

/** The tool with `selector` limited to the listed targets, so a constrained server can only name one. */
export function withTargets(tool, targets) {
  const params = tool.parameters ?? {};
  const props = params.properties ?? {};
  return {
    ...tool,
    parameters: {
      ...params,
      properties: { ...props, selector: { ...(props.selector ?? { type: "string" }), enum: [...targets] } },
    },
  };
}

/** Failed web searches allowed in one agent turn before the tool stops searching. */
export const SEARCH_FAILURE_CAP = 2;

/**
 * A search that stops after SEARCH_FAILURE_CAP failures (no results, or a throw) in one turn.
 * Later calls fail at once with a message telling the model to answer without search, so a
 * model that retries the same failing search doesn't spend every turn on it.
 */
export function capFailures(search, cap = SEARCH_FAILURE_CAP) {
  if (!search?.search) return search;
  let failures = 0;
  return {
    ...search,
    async search(query) {
      if (failures >= cap) {
        const e = new Error(`Web search failed ${cap} times in this turn. Do not search again: answer without it and say web search was unavailable.`);
        e.code = "not_available";
        throw e;
      }
      try {
        const out = await search.search(query);
        if (!(out?.results?.length) && out?.errors?.length) failures += 1;
        return out;
      } catch (e) {
        failures += 1;
        throw e;
      }
    },
  };
}

/**
 * @param {{ generate: Function, interrupt: Function, loaded: () => any, helper?: () => any,
 *           createSearch?: (o: object) => any }} deps
 */
export function createAgentBridge({ generate, interrupt, loaded, helper = () => globalThis.pocagiHelper, createSearch, widgetsPref = () => readAgentWidgetsPref() } = {}) {
  let current = null; // AbortController of the running run

  const engine = {
    name: "worker",
    get capabilities() {
      return { constrained: false, tools: loaded()?.tools === true };
    },
    ctx: 8192,
    async chat(req, onToken) {
      if (req.signal?.aborted) return { text: "", tokens: 0, finish: "abort", elapsedMs: 0 };
      const opts = { temperature: req.temperature, maxTokens: req.maxTokens };
      if (Array.isArray(req.tools)) opts.tools = req.tools;
      const res = await generate(JSON.stringify(req.messages), onToken, JSON.stringify(opts));
      return {
        text: res?.text ?? "",
        toolCalls: Array.isArray(res?.toolCalls) ? res.toolCalls : [],
        finish: req.signal?.aborted ? "abort" : res?.finish ?? null,
        tokens: res?.tokens ?? 0,
        elapsedMs: res?.elapsedMs ?? 0,
      };
    },
    interrupt() {
      try {
        interrupt();
      } catch {
        /* nothing running */
      }
    },
  };

  const api = {
    available() {
      const info = loaded();
      if (info?.tools !== true) return false;
      return !agentPolicy(info).off;
    },

    stop() {
      current?.abort();
    },

    async run(messagesJson, optionsJson, onEvent) {
      const send = (e) => {
        try {
          onEvent?.(JSON.stringify(e));
        } catch {
          /* the egui side dropped its callback */
        }
      };
      let opts = {};
      try {
        opts = JSON.parse(optionsJson || "{}") || {};
      } catch {
        opts = {};
      }
      if (current) return JSON.stringify({ text: "", stopReason: "error", turns: 0, error: { code: "busy", message: "An agent run is already going." } });
      const policy = agentPolicy(loaded());
      if (loaded()?.tools === true && policy.off) {
        return JSON.stringify({ text: "", stopReason: "error", turns: 0, error: { code: "not_available", message: `The Agent is off for this model on this tier: ${policy.why ?? "it did not pass testing"}. Chat and widgets still work.` } });
      }
      if (!api.available()) return JSON.stringify({ text: "", stopReason: "error", turns: 0, error: { code: "not_available", message: "The loaded model cannot call tools. Load a server model (OpenAI-compatible)." } });

      let messages;
      try {
        messages = JSON.parse(messagesJson);
        if (!Array.isArray(messages)) throw new Error("not an array");
        messages = messages.filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string");
      } catch {
        return JSON.stringify({ text: "", stopReason: "error", turns: 0, error: { code: "invalid_arguments", message: "messages must be a JSON array of {role, content}." } });
      }

      const targets = (Array.isArray(opts.targets) ? opts.targets : []).filter((t) => typeof t === "string" && /^[a-z0-9_.-]{1,64}$/.test(t)).slice(0, 32);
      const h = helper();
      const hooks = targets.length && h?.agentTools ? h.agentTools() : {};
      // The agent tools name the element `selector` (and the spoken line `note`); the helper wants target/say.
      const known = (sel) => targets.includes(String(sel ?? ""));
      const unknown = (verb) => `not ${verb}: unknown element; selector must be one of ${targets.join(", ")}`;
      // What the transcript's step row says the tool works on. Capped; the chat masks anything key-like.
      const detail = (name, text) => send({ t: "tool", name, phase: "detail", detail: String(text ?? "").slice(0, 200) });
      const guide = {
        // A short result that tells a small model it is done, or it keeps pointing.
        onHighlight:
          hooks.onHighlight &&
          (async (a) => {
            if (!known(a?.selector)) return unknown("highlighted");
            detail("highlight", a.selector);
            await hooks.onHighlight({ target: a.selector, say: a.note });
            return `Pointed at ${a.selector} for the user. Now answer in one short sentence; do not point again.`;
          }),
        onClick:
          hooks.onClick &&
          ((a) => {
            if (!known(a?.selector)) return unknown("clicked");
            detail("click", a.selector);
            return hooks.onClick({ target: a.selector });
          }),
      };
      const capped = opts.search === true && createSearch ? capFailures(createSearch({ settings: opts.searchSettings ?? {} })) : undefined;
      const search = capped?.search
        ? {
            ...capped,
            search(query) {
              detail("web_search", typeof query === "string" ? query : query?.query);
              return capped.search(query);
            },
          }
        : capped;
      // M1: a weak model+tier drops tools (Qwen3 on T2: render_widget) unless the user opted in
      // (options.allowWeakWidgets, else the stored AGENT_WIDGETS_SETTING).
      const allowWeakWidgets = typeof opts.allowWeakWidgets === "boolean" ? opts.allowWeakWidgets : widgetsPref() === true;
      const allowed = (name) => agentToolAllowed(policy, name, { allowWeakWidgets });
      const widgets = opts.widgets === true && allowed("render_widget");
      // render_widget only when the caller shows widgets: offered anyway, a small model keeps calling it.
      const tools = createPocagiTools({
        search,
        fetch: { enabled: false },
        onWidget: (node) => send({ t: "widget", node }),
        onSources: (items) => send({ t: "sources", items }),
        onHighlight: guide.onHighlight,
        onClick: guide.onClick,
      })
        .filter((t) => widgets || t.name !== "render_widget")
        .filter((t) => allowed(t.name))
        .map((t) => (t.name === "highlight" || t.name === "click" ? withTargets(t, targets) : t));
      const maxTurns = Math.max(1, Math.min(MAX_TURNS_CAP, Number(opts.maxTurns) || 6));

      const ac = new AbortController();
      current = ac;
      try {
        const loop = createAgentLoop({
          engine,
          tools,
          // The helper's own "Click it" is the approval for click; nothing else may run.
          approve: async ({ tool }) => tool === "click" && !!guide.onClick,
          limits: { maxTurns },
          eventContent: true,
          system: systemPrompt(targets, widgets),
          onEvent: (e) => {
            if (e?.type === "text_delta" && typeof e.text === "string") send({ t: "text", text: e.text });
            else if (e?.type === "tool_start") send({ t: "tool", name: e.name, phase: "start" });
            else if (e?.type === "tool_result") send({ t: "tool", name: e.name, phase: "end", ok: !!e.ok });
          },
        });
        const out = await loop.run(messages, { signal: ac.signal });
        return JSON.stringify({ text: out.text ?? "", stopReason: out.stopReason, turns: out.turns });
      } catch (e) {
        return JSON.stringify({
          text: "",
          stopReason: "error",
          turns: e?.turns ?? 0,
          error: { code: e?.code ?? "transient", message: String(e?.message ?? e).slice(0, 300), retryAfterMs: e?.retryAfterMs },
        });
      } finally {
        if (current === ac) current = null;
      }
    },
  };
  return api;
}
