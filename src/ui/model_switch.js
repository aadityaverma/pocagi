// Pure helpers for switching models without losing the current one: how a
// worker's raw progress maps to the two stages the UI shows, and whether the
// old and new engines may sit in GPU memory at the same time.

/** "download" (fetch weights), "load" (weights into the GPU) or "compile" (grammar warm-up). */
export function phaseOf(text) {
  const t = String(text ?? "");
  if (/grammar/i.test(t)) return "compile";
  if (/loading model from cache|loading gpu shader|finish loading/i.test(t)) return "load";
  return "download";
}

/**
 * What the picker shows for one raw worker progress event.
 * @param {{text: string, progress: number}} ev
 * @param {{mode?: "coexist"|"swap", oldReleased?: boolean}} [opts]
 * @returns {{phase: string, text: string, fraction: number}}
 */
export function stageProgress(ev, { mode = "coexist", oldReleased = false } = {}) {
  const phase = phaseOf(ev.text);
  const fraction = Math.max(0, Math.min(1, Number(ev.progress) || 0));
  const pct = Math.round(fraction * 100);
  if (phase === "compile") return { phase, text: "Compiling UI grammar (~10 s)", fraction: 1 };
  if (phase === "load") {
    const paused = mode === "swap" && oldReleased ? " - chat is paused until it finishes" : "";
    return { phase, text: `Loading into GPU (${pct}%)${paused}`, fraction };
  }
  const keep = mode === "swap" ? " - the current model stays usable until the download ends" : "";
  return { phase, text: `Downloading weights (${pct}%)${keep}`, fraction };
}

/**
 * Can the current and the next WebLLM model both be resident while the new one
 * loads? Conservative: both must fit in 40% of the device's reported memory
 * (navigator.deviceMemory, capped at 8 GB by Chrome). Unknown memory => swap.
 * In "swap" mode the old model is released when the download ends and the new
 * one starts loading into the GPU.
 */
export function switchMode({ currentMB = 0, nextMB = 0, deviceMemoryGB } = {}) {
  if (typeof deviceMemoryGB !== "number" || deviceMemoryGB <= 0) return "swap";
  return currentMB + nextMB <= deviceMemoryGB * 400 ? "coexist" : "swap";
}
