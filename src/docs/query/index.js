// Query engine (lane G): schema cards, resolver, runner.
export { run } from "./run.js";
export { resolve } from "./resolve.js";
export { cardsFor } from "./cards.js";
export { jsBackend, findColumn } from "./runner.js";
export { getIndex, clearCache, setCacheCap, cacheSize, cacheStats } from "./indexer.js";
