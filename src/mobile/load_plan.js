// M1/M2: turn the device tier (pocagiDevice.choose()) into the model load, and decide where a
// chat goes on T3. Pure functions plus one injected hook (withDeviceTier) that the page bridge
// calls before every load. Desktop is untouched: it is neither probed nor changed, unless the
// page URL forces a tier (?tier=T2) for testing.

import { classifyPlatform } from "../device_tier.js";
import { defaultModelFor, familyOf, modelById } from "../mobile_models.js";
import { DEFAULT_MLC_MODEL } from "../ui/models.js";
import { DEFAULT_WEBLLM_MODEL, DEFAULT_CPU_MODEL } from "../ui/catalog_models.js";

/** The KV window the phone T1 (WebLLM) builds load with. */
export const PHONE_T1_CONTEXT = 1024;

/**
 * The Generative UI profile on phone T1 (F2, MacBook Air check 2026-12-25): the Full profile's
 * prompt (~1474-1570 tokens) overflows the 1k window; Core fits and answered.
 */
export const PHONE_T1_PROFILE = "core";
/** JSON tool calls (the Agent) on phone T1; off until M3-t1-agent-tools makes them work. */
export const PHONE_T1_TOOLS = false;

/** The app's own default model ids: what the Load button sends when the user picked nothing. */
export const APP_DEFAULT_MODEL_IDS = new Set([DEFAULT_MLC_MODEL, DEFAULT_WEBLLM_MODEL, DEFAULT_CPU_MODEL].map((s) => s.toLowerCase()));

/**
 * Did the user pick this model (F1)? `cfg.explicitPick` from the picker decides when present (the
 * Rust picker should send true when the user chose a model). Until it does, the app's own default
 * id counts as "no pick", so the phone default or the remembered phone model is used.
 */
export function isExplicitPick(cfg = {}) {
  if (typeof cfg.explicitPick === "boolean") return cfg.explicitPick;
  const asked = cfg.phoneModel ?? cfg.mlcModelId ?? cfg.modelId;
  return Boolean(asked) && !APP_DEFAULT_MODEL_IDS.has(String(asked).toLowerCase());
}

/**
 * The profile a request may use under the loaded config: a phone T1 load caps it at
 * cfg.phoneProfileCap ("core"), so a request for "full"/"viz" neither overflows the 1k window
 * nor recycles the worker into a profile it cannot hold.
 */
export function profileFor(requested, cfg = {}) {
  const cap = cfg.phoneProfileCap;
  if (!cap || requested === undefined || requested === cap) return requested;
  return cap;
}

/** The worker's model context, capped by cfg.maxContextWindow when a phone plan set one. */
export function capContext(modelCtx, cfg = {}) {
  const cap = Number(cfg.maxContextWindow);
  return cap > 0 ? Math.min(modelCtx, cap) : modelCtx;
}

export class OffloadNeeded extends Error {
  constructor(reason) {
    super(`This device is too small to run a model here (${reason}). Turn on "Ask the swarm" to have a nearby device answer.`);
    this.name = "OffloadNeeded";
    this.code = "use_nearby_device";
    this.reason = reason;
  }
}

/**
 * The load config for a device choice.
 * @param {object} cfg the config the app asked for (JSON from the Rust side)
 * @param {object} choice pocagiDevice.choose(): chooseTier's result plus { label }
 * @returns {{action: "unchanged"|"load"|"offload", cfg?: object, reason: string, model?: object}}
 */
export function planLoad(cfg = {}, choice) {
  // A server or an explicitly chosen CPU engine is the user's pick: never rewritten.
  if (cfg.engine === "openai" || cfg.engine === "transformers") return { action: "unchanged", cfg, reason: `engine ${cfg.engine} requested` };
  if (!choice) return { action: "unchanged", cfg, reason: "no device probe" };
  if (choice.desktop && !choice.forced) return { action: "unchanged", cfg, reason: "desktop" };
  if (choice.tier === "T3") return { action: "offload", reason: choice.reason };

  // The model the user picked, when it is one of the phone models; else the remembered pick or
  // the default. A desktop-sized model picked on a phone is replaced by one that fits, and the
  // reason says so.
  const explicit = isExplicitPick(cfg);
  const asked = explicit ? cfg.phoneModel ?? cfg.mlcModelId ?? cfg.modelId : null;
  const askedFamily = asked ? familyOf(asked) : null;
  const preferred = askedFamily && modelById(askedFamily) ? askedFamily : choice.preferred ?? null;
  const fit = defaultModelFor(choice, { preferred });
  if (!fit) return { action: "offload", reason: `no phone model fits (${choice.reason})` };
  const swapped = asked && !modelById(askedFamily ?? "") ? `; ${asked} is too large for this device, so ${fit.label} is used` : "";
  const reason = `${choice.label}; ${fit.label}: ${fit.reason}${swapped}`;

  const base = { ...cfg, phoneTier: fit.tier, phoneModel: fit.id };
  delete base.mlcModelId;
  if (fit.tier === "T1") {
    const b = fit.build;
    const out = {
      ...base,
      engine: undefined,
      mlcModelId: b.mlcModelId,
      modelId: b.mlcModelId,
      maxContextWindow: PHONE_T1_CONTEXT,
      // F2: the Full profile's prompt does not fit a 1k window; Core does.
      profile: profileFor(cfg.profile ?? "full", { phoneProfileCap: PHONE_T1_PROFILE }),
      phoneProfileCap: PHONE_T1_PROFILE,
    };
    // F4: tool calls through constrained JSON. Off until it works on a device: the Air's recheck
    // (2026-12-25) had LFM2.5 never call web_search, and Qwen3's calls fail to parse (an empty
    // <think></think> first) and its answers overflow 1k with 5 results. Lane M3-t1-agent-tools.
    if (PHONE_T1_TOOLS) out.webllmTools = true;
    if (b.extraBody) out.extraBody = b.extraBody;
    if (b.tierFallback) out.tierFallback = { ...b.tierFallback, modelId: fit.id };
    delete out.engine;
    return { action: "load", cfg: out, reason, model: fit };
  }
  const b = fit.build;
  const out = { ...base, engine: "wllama", modelId: fit.id, ggufUrl: b.ggufUrl, threads: b.threads, contextWindow: b.contextWindow };
  if (b.chatTemplateKwargs) out.chatTemplateKwargs = b.chatTemplateKwargs;
  delete out.tierFallback;
  delete out.extraBody;
  delete out.maxContextWindow;
  delete out.phoneProfileCap;
  delete out.webllmTools;
  return { action: "load", cfg: out, reason, model: fit };
}

/** Forced tier from the page URL (?tier=T1|T2|T3), else undefined. */
const forcedTier = (search) => {
  const t = new URLSearchParams(search ?? "").get("tier");
  return ["T1", "T2", "T3"].includes(t) ? t : undefined;
};

/**
 * Synchronous: will withDeviceTier do anything here? False on desktop, so the bridge skips the
 * await and a desktop load starts exactly as before (same tick, same worker messages).
 */
export function needsDeviceTier({ device = globalThis.pocagiDevice, nav = globalThis.navigator, search = globalThis.location?.search ?? "" } = {}) {
  if (!device?.choose) return false;
  if (forcedTier(search)) return true;
  return classifyPlatform({ userAgent: nav?.userAgent, maxTouchPoints: nav?.maxTouchPoints, uaMobile: nav?.userAgentData?.mobile }).mobile;
}

/**
 * The bridge's hook before a load. Probes only on a phone (by the user agent, which costs
 * nothing) or when the URL forces a tier, so desktop loads are exactly as before.
 * @returns {Promise<string>} the config JSON to load; throws OffloadNeeded on T3
 */
export async function withDeviceTier(configJson, { device = globalThis.pocagiDevice, nav = globalThis.navigator, search = globalThis.location?.search ?? "", onNote = () => {} } = {}) {
  if (!needsDeviceTier({ device, nav, search })) return configJson;
  const override = forcedTier(search);
  let cfg;
  try {
    cfg = JSON.parse(configJson);
  } catch {
    return configJson;
  }
  let choice;
  try {
    choice = await device.choose(override);
  } catch {
    return configJson; // a failed probe never blocks a load
  }
  const plan = planLoad(cfg, choice);
  if (plan.action === "offload") throw new OffloadNeeded(plan.reason);
  if (plan.action === "load") onNote(plan.reason);
  return JSON.stringify(plan.cfg);
}

/**
 * T3, "use a nearby device": where a chat message goes. Offload is opt-in (privacy: the message
 * leaves this device, and the privacy meter shows it), so without the opt-in the answer is to ask.
 * @param {{tier?: string, localLoaded?: boolean, swarmOptIn?: boolean, peers?: number, userPrefersNearby?: boolean}} s
 * @returns {{via: "local"|"swarm"|"needs_opt_in"|"wait_for_peer", leavesDevice: boolean, reason: string}}
 */
export function chatRoute({ tier, localLoaded = false, swarmOptIn = false, peers = 0, userPrefersNearby = false } = {}) {
  const wantsNearby = tier === "T3" || userPrefersNearby || !localLoaded;
  if (!wantsNearby) return { via: "local", leavesDevice: false, reason: "the model on this device answers" };
  const why = tier === "T3" ? "this device is too small for a local model" : userPrefersNearby ? "you chose a nearby device" : "no model is loaded here";
  if (!swarmOptIn) {
    // Never offload silently, even with a local model missing.
    if (localLoaded) return { via: "local", leavesDevice: false, reason: `${why}, but "Ask the swarm" is off; answering here` };
    return { via: "needs_opt_in", leavesDevice: false, reason: `${why}; turn on "Ask the swarm" to let a nearby device answer` };
  }
  if (peers > 0) return { via: "swarm", leavesDevice: true, reason: `${why}; a nearby device answers (your message leaves this device)` };
  if (localLoaded) return { via: "local", leavesDevice: false, reason: `${why}, but no nearby device is online; answering here` };
  return { via: "wait_for_peer", leavesDevice: false, reason: `${why}; waiting for a nearby device to come online` };
}
