// Which output grammar should this device compile?
//
// xgrammar compiles the widget grammar on one CPU core before the first reply. The full one took
// 36 s on an M1 MacBook Air (LFM2.5-350M, Full profile), so a tablet sits at "Compiling output
// grammar" (99%) for minutes. Phones and tablets use the light one (catalog.js lightReplySchema,
// 0.3 s there): it fixes the shape of a reply and the node types, and the validator repairs the
// rest. Everything else compiles the full one, for at most GRAMMAR_LIMIT_MS.

/** After this long in the grammar step the bridge reloads the model (from cache) with the light one. */
export const GRAMMAR_LIMIT_MS = 60_000;

/** A phone or tablet, including one whose browser asks for desktop sites (many tablets do). */
export function isHandheld({ nav = globalThis.navigator, matchMedia = globalThis.matchMedia?.bind(globalThis) } = {}) {
  const ua = String(nav?.userAgent ?? "");
  const touch = Number(nav?.maxTouchPoints ?? 0);
  if (nav?.userAgentData?.mobile === true || /Android|iPhone|iPad|iPod|Mobile/i.test(ua)) return true;
  if (/Macintosh/.test(ua) && touch > 1) return true; // iPadOS
  // Android in desktop mode says "X11; Linux"; its main pointer is a finger, a touch laptop's is not.
  if (!/X11; Linux/.test(ua) || touch < 2) return false;
  try {
    return matchMedia?.("(pointer: coarse)")?.matches === true;
  } catch {
    return false;
  }
}

/** `?grammar=light|full` in the page URL decides, for testing; otherwise the device does. */
export function usesLightGrammar({ search = globalThis.location?.search ?? "", ...env } = {}) {
  const asked = new URLSearchParams(search).get("grammar");
  if (asked === "light" || asked === "full") return asked === "light";
  return isHandheld(env);
}
