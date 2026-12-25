// globalThis.pocagiDevice (M1): the device tier and phone model for the model picker. Nothing
// runs on import; the first call probes (WebGPU adapter, memory, cores, isolation), so desktop
// pages that never ask behave exactly as before.
//   await pocagiDevice.choose()        -> { tier, reason, label, capMB, gpuBudgetMB, threads,
//                                           model: {id, tier, reason, licence, build}, models: [...] }
//   await pocagiDevice.choose("T2")    -> the user's tier override (honoured where possible)
//   pocagiDevice.setModel("qwen3-0.6b") remembers the user's model (null clears it)
//   pocagiDevice.stepDown(tier, error) -> next tier + message after OOM / device lost, or null
//   pocagiDevice.route({localLoaded, swarmOptIn, peers, userPrefersNearby}) -> T3 routing:
//                                        { via: local|swarm|needs_opt_in|wait_for_peer, leavesDevice, reason }
//   pocagiDevice.agentWidgetsSetting     { key, label, default } for the settings screen
//   pocagiDevice.agentWidgets() / setAgentWidgets(bool): "Let the agent draw widgets (may not
//                                        render on small models)", off by default
import { probeDevice, chooseTier, tierLabel, stepDown } from "./device_tier.js";
import { defaultModelFor, modelOptions, modelById, AGENT_WIDGETS_SETTING } from "./mobile_models.js";
import { readAgentWidgetsPref, writeAgentWidgetsPref } from "./mobile/agent_prefs.js";
import { chatRoute } from "./mobile/load_plan.js";

export const MODEL_PREF_KEY = "pocagi.phoneModel";

const defaultStorage = () => {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null; // storage blocked (private mode, sandboxed frame)
  }
};

export function createDeviceBridge({ probe = () => probeDevice(), storage = defaultStorage() } = {}) {
  let facts = null;
  const read = () => {
    try {
      const id = storage?.getItem(MODEL_PREF_KEY) ?? null;
      return id && modelById(id) ? id : null;
    } catch {
      return null;
    }
  };
  const api = {
    last: null,
    async probe() {
      facts ??= await probe();
      return facts;
    },
    /** The remembered model id, or null. */
    model: read,
    /** Remember the user's model (an id from the shortlist), or forget it with null. */
    setModel(id) {
      if (id !== null && !modelById(id)) throw new Error(`Unknown phone model "${id}".`);
      try {
        if (id === null) storage?.removeItem(MODEL_PREF_KEY);
        else storage?.setItem(MODEL_PREF_KEY, id);
      } catch {
        /* not remembered, but still used for this choose() */
      }
      return id;
    },
    async choose(override, { model } = {}) {
      const f = await api.probe();
      const c = chooseTier(f, override && override !== "auto" ? { override } : {});
      const preferred = model ?? read();
      api.last = { ...c, label: tierLabel(c), preferred, model: defaultModelFor(c, { preferred }), models: modelOptions(c) };
      return api.last;
    },
    /** JSON for the Rust side (the picker hook reads a string). */
    async chooseJson(override, opts) {
      return JSON.stringify(await api.choose(override, opts));
    },
    stepDown,
    /** T3 "use a nearby device": where a chat message goes; JSON in/out for the Rust side. */
    route: (state) => chatRoute({ tier: api.last?.tier, ...state }),
    routeJson: (stateJson) => JSON.stringify(chatRoute({ tier: api.last?.tier, ...JSON.parse(stateJson || "{}") })),
    agentWidgetsSetting: AGENT_WIDGETS_SETTING,
    agentWidgets: () => readAgentWidgetsPref(storage),
    setAgentWidgets: (on) => writeAgentWidgetsPref(on === true, storage),
  };
  return api;
}

if (typeof globalThis.window !== "undefined" && !globalThis.pocagiDevice) globalThis.pocagiDevice = createDeviceBridge();
