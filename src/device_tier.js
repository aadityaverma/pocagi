// M1: which model tier this device can run (see pocagi-wt/mobile-models-plan.md).
//
//   T1  phone GPU   WebLLM (MLC) on WebGPU, xgrammar-constrained JSON
//   T2  phone CPU   wllama (llama.cpp WASM), GBNF-constrained JSON
//   T3  offload     "Ask the swarm": a peer device answers, nothing runs here
//
// Everything that decides is a pure function of injected facts, so the tests can fake any
// adapter, memory size or browser. `probeDevice()` is the only part that touches the browser,
// and nothing calls it on load: desktop behaviour is unchanged until something asks.
//
// The caps and thresholds below are starting points from the plan, not measurements. The device
// runs (plan: "Device test plan") are meant to replace them.

import { WEBLLM_REQUIRED_LIMITS } from "./ui/engines/select.js";

export const TIERS = ["T1", "T2", "T3"];

export const TIER_ENGINE = { T1: "webllm", T2: "wllama", T3: "swarm" };

/** Largest model (download size, MB) to offer per device class. null = no cap (desktop). */
export const SIZE_CAP_MB = {
  ios: 600, // Safari tabs die near 1.5 GB; weights + KV + wasm heap must fit under that
  androidSmall: 400, // Android with <= 4 GB RAM
  androidLarge: 1000, // Android with > 4 GB RAM (assumed until measured)
  androidUnknown: 400, // deviceMemory missing: assume the small case
  desktop: null,
};

/** Below this much RAM (GB, navigator.deviceMemory) a phone GPU path is not tried. */
export const T1_MIN_MEMORY_GB = 4;
/** Below this, no local model at all: the phone offloads (T3). */
export const T2_MIN_MEMORY_GB = 2;
/** WebGPU's spec minimum for maxStorageBufferBindingSize; WebLLM's small models need it. */
export const T1_MIN_STORAGE_BINDING = 128 * 1024 * 1024;
/**
 * GPU memory (MB) a T1 model may need (WebLLM's vram_required_MB), per device class. Browsers do
 * not report VRAM, so this is a budget, not a reading: phones share RAM with the GPU, and iOS
 * kills a tab near 1.5 GB in total. Starting points, to be replaced by the device runs.
 */
export const GPU_BUDGET_MB = {
  ios: 1000,
  androidUnknown: 1000,
  androidPerGB: 256, // deviceMemory GB x 256: 4 GB -> 1024, 6 GB -> 1536, 8 GB -> 2048
  desktop: null, // no budget: desktop behaviour is unchanged
};

/** The T1 GPU memory budget for this platform and memory; null = no limit. */
export function gpuBudgetMB({ os, mobile }, deviceMemoryGB) {
  if (os === "ios") return GPU_BUDGET_MB.ios;
  if (os === "android" || mobile) {
    return typeof deviceMemoryGB === "number" ? deviceMemoryGB * GPU_BUDGET_MB.androidPerGB : GPU_BUDGET_MB.androidUnknown;
  }
  return GPU_BUDGET_MB.desktop;
}

/** Threads wllama may use on a phone: the big cores, never all of them (heat, UI jank). */
export const PHONE_MAX_THREADS = 4;

/**
 * Classify the platform. The user agent is used for one thing only: the iOS memory cap.
 * iPadOS 13+ reports a desktop Mac UA; touch points tell it apart.
 * @param {{userAgent?: string, maxTouchPoints?: number, uaMobile?: boolean}} n
 * @returns {{os: "ios"|"android"|"desktop", mobile: boolean}}
 */
export function classifyPlatform({ userAgent = "", maxTouchPoints = 0, uaMobile } = {}) {
  const ua = String(userAgent);
  if (/iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && maxTouchPoints > 1)) return { os: "ios", mobile: true };
  if (/Android/.test(ua)) return { os: "android", mobile: true };
  // userAgentData.mobile, where the browser has it, for anything else that says it is a phone.
  return { os: "desktop", mobile: uaMobile === true };
}

/** The model-size cap for this platform and memory. */
export function sizeCapMB({ os, mobile }, deviceMemoryGB) {
  if (os === "ios") return SIZE_CAP_MB.ios;
  if (os === "android" || mobile) {
    if (typeof deviceMemoryGB !== "number") return SIZE_CAP_MB.androidUnknown;
    return deviceMemoryGB <= 4 ? SIZE_CAP_MB.androidSmall : SIZE_CAP_MB.androidLarge;
  }
  return SIZE_CAP_MB.desktop;
}

/** wllama threads: half the cores (big cores), capped on phones; 1 without cross-origin isolation. */
export function wasmThreads({ cores, isolated, mobile }) {
  if (!isolated) return 1;
  const half = Math.max(1, Math.floor((Number(cores) || 1) / 2));
  return mobile ? Math.min(half, PHONE_MAX_THREADS) : half;
}

/**
 * Does the WebGPU adapter meet WebLLM's needs? Missing limits count as "unknown, assume ok",
 * the same as select.js's chooseEngine.
 * @returns {{ok: boolean, why: string}}
 */
export function gpuFits(gpu) {
  if (!gpu?.available) return { ok: false, why: "no WebGPU adapter" };
  const limits = gpu.limits ?? {};
  for (const [name, need] of Object.entries(WEBLLM_REQUIRED_LIMITS)) {
    const have = limits[name];
    if (typeof have === "number" && have < need) return { ok: false, why: `GPU allows ${name}=${have}, WebLLM needs ${need}` };
  }
  const bind = limits.maxStorageBufferBindingSize;
  if (typeof bind === "number" && bind < T1_MIN_STORAGE_BINDING) {
    return { ok: false, why: `GPU storage binding ${mb(bind)} MB is under ${mb(T1_MIN_STORAGE_BINDING)} MB` };
  }
  return { ok: true, why: "GPU meets WebLLM's limits" };
}

const mb = (b) => Math.round(b / (1024 * 1024));

/**
 * Pick the tier. Pure.
 * @param {object} f facts from probeDevice() (or faked):
 *   { gpu: {available, limits?, f16?}, deviceMemoryGB?, cores?, userAgent?, maxTouchPoints?,
 *     uaMobile?, isolated?, wasm? }
 * @param {{override?: "T1"|"T2"|"T3"|"auto", preferOffload?: boolean}} [opts]
 * @returns {{tier, engine, reason, capMB, gpuBudgetMB, platform, threads, multiThread, f16, desktop, forced?}}
 */
export function chooseTier(f = {}, opts = {}) {
  const platform = classifyPlatform(f);
  const dm = typeof f.deviceMemoryGB === "number" ? f.deviceMemoryGB : undefined;
  const capMB = sizeCapMB(platform, dm);
  const isolated = f.isolated === true;
  const threads = wasmThreads({ cores: f.cores, isolated, mobile: platform.mobile });
  const wasmOk = f.wasm !== false;
  const gpu = gpuFits(f.gpu);
  const desktop = !platform.mobile;
  const gpuMB = gpuBudgetMB(platform, dm);
  const base = { capMB, gpuBudgetMB: gpuMB, platform, threads, multiThread: threads > 1, f16: f.gpu?.f16 === true, desktop };
  const out = (tier, reason, extra = {}) => ({ tier, engine: TIER_ENGINE[tier], reason, ...base, ...extra });

  // The user's pick wins, except where the device plainly cannot do it.
  const o = opts.override;
  if (o === "T3") return out("T3", "chosen by you", { forced: true });
  if (o === "T1") {
    if (gpu.ok) return out("T1", "chosen by you", { forced: true });
    if (wasmOk) return out("T2", `you chose the GPU tier, but ${gpu.why}`, { forced: true });
    return out("T3", `you chose the GPU tier, but ${gpu.why} and WebAssembly is off`, { forced: true });
  }
  if (o === "T2") {
    if (wasmOk) return out("T2", "chosen by you", { forced: true });
    return out("T3", "you chose the CPU tier, but WebAssembly is off", { forced: true });
  }
  if (opts.preferOffload) return out("T3", "you prefer a nearby device");

  const mem = dm === undefined ? "memory unknown" : `${dm} GB RAM`;
  if (desktop) {
    // Desktop keeps today's behaviour: WebLLM when the GPU fits, else the CPU path.
    return gpu.ok ? out("T1", `desktop, ${gpu.why}`) : out("T2", `desktop, ${gpu.why}`);
  }
  if (!wasmOk) return out("T3", "WebAssembly is not available");
  if (dm !== undefined && dm < T2_MIN_MEMORY_GB) return out("T3", `${mem} is too little for a local model`);
  if ((Number(f.cores) || 0) > 0 && f.cores < 2) return out("T3", "a single CPU core is too slow for a local model");
  if (!gpu.ok) return out("T2", `${gpu.why}; ${mem}`);
  if (dm !== undefined && dm < T1_MIN_MEMORY_GB) return out("T2", `${mem} is too little for the GPU path`);
  return out("T1", `WebGPU fits; ${mem}`);
}

/** One-line label for the model picker. */
export function tierLabel(choice) {
  // Neutral names: the same tiers apply on a desktop (no WebGPU -> T2), so no "Phone" here.
  const name = { T1: "GPU", T2: "CPU", T3: "Nearby device" }[choice.tier];
  const cap = choice.capMB ? `, models up to ${choice.capMB} MB` : "";
  const thr = choice.tier === "T2" ? `, ${choice.threads} thread${choice.threads === 1 ? "" : "s"}` : "";
  return `${choice.tier} ${name}: ${choice.reason}${cap}${thr}`;
}

/**
 * Read the facts. Browser-only; every failure degrades to "not available".
 * @param {{nav?: any, global?: any}} [env] injectable for tests
 */
export async function probeDevice({ nav = globalThis.navigator, global = globalThis } = {}) {
  const gpu = { available: false };
  try {
    const adapter = nav?.gpu ? await nav.gpu.requestAdapter() : null;
    if (adapter) {
      gpu.available = true;
      const l = adapter.limits ?? {};
      gpu.limits = {
        maxBufferSize: l.maxBufferSize,
        maxStorageBufferBindingSize: l.maxStorageBufferBindingSize,
        maxStorageBuffersPerShaderStage: l.maxStorageBuffersPerShaderStage,
      };
      gpu.f16 = adapter.features?.has?.("shader-f16") === true;
    }
  } catch {
    gpu.available = false;
  }
  return {
    gpu,
    deviceMemoryGB: typeof nav?.deviceMemory === "number" ? nav.deviceMemory : undefined,
    cores: typeof nav?.hardwareConcurrency === "number" ? nav.hardwareConcurrency : undefined,
    userAgent: nav?.userAgent ?? "",
    maxTouchPoints: nav?.maxTouchPoints ?? 0,
    uaMobile: nav?.userAgentData?.mobile,
    isolated: global?.crossOriginIsolated === true && typeof global?.SharedArrayBuffer === "function",
    wasm: typeof global?.WebAssembly === "object",
  };
}

// ------------------------------------------------------------------ step-down

const OOM_RE =
  /out of memory|\bOOM\b|Array buffer allocation failed|could not allocate|failed to allocate|WebAssembly\.Memory|Cannot enlarge memory|memory access out of bounds|Aborted\(\)|allocation (?:of|failed)|ERR_OUT_OF_MEMORY|GPUOutOfMemoryError|QuotaExceededError/i;
const LOST_RE = /device (?:was |is )?lost|GPUDeviceLostInfo|DeviceLost|DXGI_ERROR_DEVICE|context lost|Instance dropped/i;

/** "oom" | "device_lost" | null */
export function classifyLoadError(err) {
  const msg = `${err?.name ?? ""} ${err?.message ?? err ?? ""} ${err?.reason ?? ""}`;
  if (LOST_RE.test(msg)) return "device_lost";
  if (OOM_RE.test(msg)) return "oom";
  return null;
}

/**
 * After a failed load or a lost device: the next tier down, or null when the error is not a
 * memory/device failure (it is a real bug and should surface) or there is nowhere left to go.
 * @returns {{tier, kind, message} | null}
 */
export function stepDown(tier, err) {
  const kind = classifyLoadError(err);
  if (!kind) return null;
  const i = TIERS.indexOf(tier);
  if (i < 0 || i === TIERS.length - 1) return null;
  const next = TIERS[i + 1];
  const what = kind === "oom" ? "ran out of memory" : "lost its GPU";
  const where = next === "T2" ? "the CPU tier (T2)" : "a nearby device (T3)";
  return { tier: next, kind, message: `This device ${what} on ${tier}; switched to ${where}.` };
}

/**
 * Drives loads tier by tier: try, and on OOM / device-lost step down one tier and say so.
 * `load(tier)` does the actual loading and throws on failure. Each tier is tried at most once
 * per run, so a failure can never loop.
 * @param {{load: (tier: string) => Promise<any>, notify?: (msg: string, step: object) => void}} o
 */
export function createTierRunner({ load, notify = () => {} }) {
  const history = [];
  return {
    history,
    /** @returns {Promise<{tier, result, steps}>} */
    async run(startTier) {
      let tier = startTier;
      const tried = new Set();
      const steps = [];
      for (;;) {
        tried.add(tier);
        try {
          const result = await load(tier);
          history.push({ tier, ok: true });
          return { tier, result, steps };
        } catch (err) {
          history.push({ tier, ok: false, error: String(err?.message ?? err) });
          const s = stepDown(tier, err);
          if (!s || tried.has(s.tier)) throw err;
          steps.push(s);
          notify(s.message, s);
          tier = s.tier;
        }
      }
    },
  };
}

/**
 * Unload the model when the page goes away (frees GPU memory on iOS, where a backgrounded tab
 * holding a model is the first one killed). Returns a function that removes the listener.
 */
export function unloadOnPagehide(getEngine, target = globalThis) {
  const h = () => {
    try {
      const p = getEngine()?.unload?.();
      p?.catch?.(() => {});
    } catch {
      /* the page is going away; nothing to report to */
    }
  };
  target?.addEventListener?.("pagehide", h);
  return () => target?.removeEventListener?.("pagehide", h);
}
