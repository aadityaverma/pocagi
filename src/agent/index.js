// Agent loop entry point. agentBackend: "pocagi" (default, our own loop) | "kiss" (optional,
// lazily loaded wasm kernel; needs kiss.url or kiss.loader). Both take the same options and
// return { backend, tools, limits, run(messages, {signal}) }. See docs/agent-loop.md.
import { createAgentLoop } from "./loop.js";
import { AgentError } from "./core.js";

export { createAgentLoop } from "./loop.js";
export { AgentError, AGENT_ERROR_CODES, DEFAULT_LIMITS, validateArgs, trimHistory } from "./core.js";
export { createPocagiTools } from "./tools.js";

export const AGENT_BACKENDS = ["pocagi", "kiss"];

export async function createLoop({ agentBackend = "pocagi", ...opts } = {}) {
  if (agentBackend === "pocagi" || agentBackend === undefined || agentBackend === "") return createAgentLoop(opts);
  if (agentBackend === "kiss") {
    const { createKissAgentLoop } = await import("./kiss_backend.js");
    return createKissAgentLoop(opts);
  }
  throw new AgentError("invalid_config", `Unknown agentBackend "${String(agentBackend).slice(0, 40)}": use "pocagi" or "kiss".`);
}
