// globalThis.pocagiSearch: web search (B3) for the egui chat, on the main thread.
// webSearch(query, optionsJson) -> Promise<string> with JSON
//   { query (as sent, masked), block (prompt "Sources" text, at most maxTokens),
//     items (sourceList rows), errors: [{code, message, retryAfterMs, domain}] }.
// Options: {sources, mask, maskMode, maskSalt, maxTokens}. Only the query leaves the browser;
// bytes go to the privacy meter. Never throws for a failed source: those are in `errors`.
import { createSearch, sourcesBlock, sourceList } from "./ui/search/index.js";

const errorRow = (e) => ({ code: e?.code ?? "transient", message: String(e?.message ?? e), retryAfterMs: e?.retryAfterMs, domain: e?.domain });

export function createWebSearch({ fetchImpl, onBytes } = {}) {
  return async function webSearch(query, optionsJson) {
    let o = {};
    try {
      o = JSON.parse(optionsJson || "{}") || {};
    } catch {
      o = {};
    }
    const { maxTokens = 600, ...settings } = o;
    try {
      const out = await createSearch({ settings, fetchImpl, onBytes }).search(query);
      const block = sourcesBlock(out, { maxTokens });
      return JSON.stringify({ query: out.query, block: block.text, items: sourceList(block.items), errors: out.errors.map(errorRow) });
    } catch (e) {
      return JSON.stringify({ query: "", block: "", items: [], errors: [errorRow(e)] });
    }
  };
}

if (!globalThis.pocagiSearch) {
  globalThis.pocagiSearch = {
    webSearch: createWebSearch({
      onBytes: (b) => {
        try {
          globalThis.pocagiMeter?.record?.("other", b);
        } catch (_) {
          /* never break a search */
        }
      },
    }),
  };
}
