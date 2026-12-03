// Context management: how much conversation the model can see on THIS device,
// and which messages to keep when there is too much.
//
// Browsers do not expose VRAM. What they do expose, and what this uses:
//   - the model's own context window (a hard limit for the KV cache),
//   - navigator.deviceMemory (approximate RAM in GB; Chromium only, capped at 8),
//   - the engine (the CPU engine's cost grows with prompt length).
// From these: a context size to load the model with (smaller KV cache on small
// devices) and a token budget for system prompt + history. History is dropped
// oldest-first, except messages the user pinned.

/** Conservative token estimate: ~3.2 chars per token plus per-message overhead. */
export const estimateTokens = (s) => Math.ceil(String(s ?? "").length / 3.2) + 4;

export const REPLY_RESERVE = 400; // max_tokens for a reply
const SAFETY = 64;

/**
 * @param {{modelCtx:number, engine:"webllm"|"transformers", deviceMemoryGB?:number, maxReply?:number}} p
 * @returns {{loadCtx:number, budget:number, why:string}}
 *   loadCtx: context_window_size to load WebLLM with; budget: tokens for system + history.
 */
export function contextPlan({ modelCtx, engine, deviceMemoryGB, maxReply = REPLY_RESERVE }) {
  let loadCtx = modelCtx;
  let why = `model context ${modelCtx}`;
  if (engine === "webllm" && typeof deviceMemoryGB === "number") {
    // The KV cache is allocated for the whole window at load; shrink it on small devices.
    const cap = deviceMemoryGB <= 4 ? 2048 : deviceMemoryGB < 8 ? 4096 : modelCtx;
    if (cap < loadCtx) {
      loadCtx = cap;
      why = `${deviceMemoryGB} GB device memory -> ${cap}-token window`;
    }
  }
  let total = loadCtx;
  if (engine === "transformers") {
    // Prefill on the CPU is slow; keep prompts short enough to answer in seconds.
    const cap = typeof deviceMemoryGB === "number" && deviceMemoryGB <= 4 ? 1536 : 3072;
    if (cap < total) {
      total = cap;
      why = `CPU engine -> ${cap}-token prompt budget`;
    }
  }
  return { loadCtx, budget: Math.max(512, total - maxReply - SAFETY), why };
}

const TRUNC = "\n[…shortened to fit the model's context…]\n";

/**
 * Keep the system message, every pinned message and the newest user turn; drop
 * the oldest other messages until the estimate fits `budget`. If pinned content
 * alone does not fit, the longest pinned message is shortened (middle cut).
 * @param {{role:string, content:string, pinned?:boolean}[]} messages system first, newest user last
 */
export function trimToBudget(messages, budget) {
  const keep = messages.map((m, i) => ({ ...m, _i: i }));
  const last = keep.length - 1;
  const fixed = (m) => m.role === "system" || m.pinned || m._i === last;
  const total = () => keep.reduce((n, m) => n + estimateTokens(m.content), 0);
  let dropped = 0;
  while (total() > budget) {
    const victim = keep.findIndex((m) => !fixed(m));
    if (victim < 0) break;
    keep.splice(victim, 1);
    dropped += 1;
  }
  let shortened = false;
  while (total() > budget) {
    const pinned = keep.filter((m) => m.pinned && m._i !== last && m.role !== "system");
    if (!pinned.length) break;
    const big = pinned.reduce((a, b) => (a.content.length >= b.content.length ? a : b));
    const over = (total() - budget) * 3.2 + TRUNC.length + 16;
    if (big.content.length - over < 200) break; // nothing sensible left to cut
    const keepChars = Math.floor((big.content.length - over) / 2);
    big.content = big.content.slice(0, keepChars) + TRUNC + big.content.slice(-keepChars);
    shortened = true;
  }
  const out = keep.map(({ _i, pinned, ...m }) => m);
  return { messages: out, used: total(), budget, dropped, shortened, overBudget: total() > budget };
}
