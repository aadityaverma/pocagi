// The LFM3 voice's state for the app: what the "Use LFM3 voice" control and the chat's status line show.
//   off          not opted in on this page (cached files may still be used by speak())
//   waiting      opted in; the download starts once the LFM3 model is loaded (its worker fetches the files)
//   downloading  {loaded, total} bytes of the speech files (~515 MB, once; then the Cache API keeps them)
//   ready        the files are here; the first spoken reply loads them into the GPU
//   error        the download or the voice failed: {error} says why; speak() falls back to the browser's voice
// Pure: the page bridge (bridge.js) feeds it, the app polls snapshot() (JSON) every frame while it matters.

/** Errors that are not the voice failing: a stop, a busy worker, no opt-in yet. */
export function isBenign(e) {
  const m = String(e?.message ?? e ?? "");
  return e?.code === "voice-off" || /aborted|already generating|nothing to say|no model loaded|model unloaded/i.test(m);
}

export function createVoiceStatus() {
  let s = { state: "off", loaded: 0, total: 0, error: "" };
  const set = (patch) => {
    s = { ...s, ...patch };
  };
  return {
    /** The person pressed "Use LFM3 voice" (again, after an error: a retry). */
    optIn() {
      if (s.state === "off" || s.state === "error") set({ state: "waiting", error: "" });
    },
    /** The worker started fetching (or reading from cache). */
    started() {
      if (s.state !== "ready") set({ state: "downloading", error: "" });
    },
    /** A speech-progress message: {loaded, total}. */
    progress(m) {
      const total = Number(m?.total) || 0;
      const loaded = Math.min(Number(m?.loaded) || 0, total || Infinity);
      if (s.state === "ready") return;
      set({ state: "downloading", loaded, total, error: "" });
    },
    /** All files are cached (or the voice already spoke). */
    done() {
      set({ state: "ready", loaded: s.total || s.loaded, error: "" });
    },
    /** A real failure (benign ones are ignored). */
    fail(e) {
      if (isBenign(e)) return;
      set({ state: "error", error: String(e?.message ?? e ?? "The LFM3 voice failed.").slice(0, 200) });
    },
    /** The person turned the voice off. */
    off() {
      s = { state: "off", loaded: 0, total: 0, error: "" };
    },
    /** The model left the GPU: an unfinished download is dropped (it resumes on the next opt-in or load). */
    unloaded() {
      if (s.state === "downloading") set({ state: "waiting" });
    },
    failed: () => s.state === "error",
    snapshot: () => ({ ...s }),
  };
}
