// globalThis.pocagiDevice (M1): the device tier for the model picker. Nothing runs on import;
// the first call probes (WebGPU adapter, memory, cores, isolation), so desktop pages that never
// ask behave exactly as before.
//   await pocagiDevice.choose()           -> { tier, engine, reason, capMB, threads, label, model }
//   await pocagiDevice.choose("T2")       -> the user's override (always honoured where possible)
//   pocagiDevice.stepDown(tier, error)    -> next tier + message after OOM / device lost, or null
import { probeDevice, chooseTier, tierLabel, stepDown } from "./device_tier.js";
import { defaultModelFor } from "./mobile_models.js";

export function createDeviceBridge({ probe = () => probeDevice() } = {}) {
  let facts = null;
  const api = {
    last: null,
    async probe() {
      facts ??= await probe();
      return facts;
    },
    async choose(override) {
      const f = await api.probe();
      const c = chooseTier(f, override && override !== "auto" ? { override } : {});
      api.last = { ...c, label: tierLabel(c), model: defaultModelFor(c) };
      return api.last;
    },
    /** JSON for the Rust side (the picker hook reads a string). */
    async chooseJson(override) {
      return JSON.stringify(await api.choose(override));
    },
    stepDown,
  };
  return api;
}

if (typeof globalThis.window !== "undefined" && !globalThis.pocagiDevice) globalThis.pocagiDevice = createDeviceBridge();
