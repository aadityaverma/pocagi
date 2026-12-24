import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chooseTier,
  classifyPlatform,
  sizeCapMB,
  wasmThreads,
  probeDevice,
  stepDown,
  classifyLoadError,
  createTierRunner,
  unloadOnPagehide,
  tierLabel,
  SIZE_CAP_MB,
} from "../src/device_tier.js";

const UA = {
  iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1",
  ipad: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
  mac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  android: "Mozilla/5.0 (Linux; Android 14; Pixel 7a) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  linux: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
};
const goodGpu = { available: true, f16: true, limits: { maxStorageBuffersPerShaderStage: 10, maxStorageBufferBindingSize: 128 << 20, maxBufferSize: 256 << 20 } };
const phone = (o = {}) => ({ gpu: goodGpu, deviceMemoryGB: 8, cores: 8, userAgent: UA.android, isolated: true, wasm: true, ...o });

test("platform: iPhone and iPadOS (Mac UA + touch) are iOS; Android; desktop", () => {
  assert.deepEqual(classifyPlatform({ userAgent: UA.iphone }), { os: "ios", mobile: true });
  assert.deepEqual(classifyPlatform({ userAgent: UA.ipad, maxTouchPoints: 5 }), { os: "ios", mobile: true });
  assert.deepEqual(classifyPlatform({ userAgent: UA.mac, maxTouchPoints: 0 }), { os: "desktop", mobile: false });
  assert.deepEqual(classifyPlatform({ userAgent: UA.android }), { os: "android", mobile: true });
  assert.deepEqual(classifyPlatform({ userAgent: UA.linux, uaMobile: true }), { os: "desktop", mobile: true });
});

test("size caps follow the plan: iOS 600 MB, Android <=4 GB 400 MB, desktop none", () => {
  assert.equal(sizeCapMB({ os: "ios", mobile: true }, 8), 600);
  assert.equal(sizeCapMB({ os: "android", mobile: true }, 4), 400);
  assert.equal(sizeCapMB({ os: "android", mobile: true }, 3), 400);
  assert.equal(sizeCapMB({ os: "android", mobile: true }, 8), SIZE_CAP_MB.androidLarge);
  assert.equal(sizeCapMB({ os: "android", mobile: true }, undefined), SIZE_CAP_MB.androidUnknown);
  assert.equal(sizeCapMB({ os: "desktop", mobile: false }, 16), null);
});

test("threads: half the cores, capped at 4 on phones, 1 without cross-origin isolation", () => {
  assert.equal(wasmThreads({ cores: 8, isolated: true, mobile: true }), 4);
  assert.equal(wasmThreads({ cores: 12, isolated: true, mobile: true }), 4);
  assert.equal(wasmThreads({ cores: 4, isolated: true, mobile: true }), 2);
  assert.equal(wasmThreads({ cores: 16, isolated: true, mobile: false }), 8);
  assert.equal(wasmThreads({ cores: 8, isolated: false, mobile: true }), 1);
  assert.equal(wasmThreads({ cores: undefined, isolated: true, mobile: true }), 1);
});

test("a capable Android phone gets T1 with the GPU", () => {
  const c = chooseTier(phone());
  assert.equal(c.tier, "T1");
  assert.equal(c.engine, "webllm");
  assert.equal(c.capMB, SIZE_CAP_MB.androidLarge);
  assert.equal(c.desktop, false);
  assert.equal(c.f16, true);
});

test("no WebGPU on a phone -> T2 with threads when isolated", () => {
  const c = chooseTier(phone({ gpu: { available: false } }));
  assert.equal(c.tier, "T2");
  assert.equal(c.engine, "wllama");
  assert.match(c.reason, /no WebGPU adapter/);
  assert.equal(c.threads, 4);
  assert.equal(c.multiThread, true);
  const st = chooseTier(phone({ gpu: { available: false }, isolated: false }));
  assert.equal(st.threads, 1);
  assert.equal(st.multiThread, false);
});

test("a GPU under WebLLM's limits -> T2, with the limit in the reason", () => {
  const c = chooseTier(phone({ gpu: { available: true, limits: { maxStorageBuffersPerShaderStage: 8 } } }));
  assert.equal(c.tier, "T2");
  assert.match(c.reason, /maxStorageBuffersPerShaderStage=8/);
  const small = chooseTier(phone({ gpu: { available: true, limits: { maxStorageBufferBindingSize: 64 << 20 } } }));
  assert.equal(small.tier, "T2");
  assert.match(small.reason, /storage binding 64 MB/);
});

test("a low-memory Android keeps off the GPU path (T2) and very low memory offloads (T3)", () => {
  const c = chooseTier(phone({ deviceMemoryGB: 3 }));
  assert.equal(c.tier, "T2");
  assert.equal(c.capMB, 400);
  assert.match(c.reason, /3 GB RAM is too little for the GPU path/);
  const t3 = chooseTier(phone({ deviceMemoryGB: 1 }));
  assert.equal(t3.tier, "T3");
  assert.equal(t3.engine, "swarm");
});

test("iPhone: deviceMemory is absent (Safari); WebGPU present -> T1 capped at 600 MB", () => {
  const c = chooseTier({ gpu: goodGpu, cores: 6, userAgent: UA.iphone, isolated: true });
  assert.equal(c.tier, "T1");
  assert.equal(c.capMB, 600);
  assert.match(c.reason, /memory unknown/);
  const old = chooseTier({ gpu: { available: false }, cores: 6, userAgent: UA.iphone, isolated: true });
  assert.equal(old.tier, "T2");
  assert.equal(old.capMB, 600);
});

test("no WebAssembly, or a single core, means T3", () => {
  assert.equal(chooseTier(phone({ wasm: false })).tier, "T3");
  assert.equal(chooseTier(phone({ gpu: { available: false }, cores: 1 })).tier, "T3");
});

test("desktop keeps today's behaviour: WebLLM when the GPU fits, no cap", () => {
  const d = chooseTier({ gpu: goodGpu, deviceMemoryGB: 8, cores: 16, userAgent: UA.linux, isolated: true });
  assert.equal(d.tier, "T1");
  assert.equal(d.desktop, true);
  assert.equal(d.capMB, null);
  const lowMemDesktop = chooseTier({ gpu: goodGpu, deviceMemoryGB: 2, cores: 4, userAgent: UA.mac });
  assert.equal(lowMemDesktop.tier, "T1", "the phone memory rules never apply on a desktop");
  const noGpu = chooseTier({ gpu: { available: false }, cores: 16, userAgent: UA.linux });
  assert.equal(noGpu.tier, "T2");
  assert.match(noGpu.reason, /^desktop/);
});

test("the user can always override; impossible picks fall to the nearest possible tier", () => {
  assert.equal(chooseTier(phone(), { override: "T3" }).tier, "T3");
  assert.equal(chooseTier(phone(), { override: "T2" }).tier, "T2");
  assert.equal(chooseTier(phone(), { override: "T2" }).forced, true);
  const t1NoGpu = chooseTier(phone({ gpu: { available: false } }), { override: "T1" });
  assert.equal(t1NoGpu.tier, "T2");
  assert.match(t1NoGpu.reason, /you chose the GPU tier, but no WebGPU adapter/);
  assert.equal(chooseTier(phone({ wasm: false }), { override: "T2" }).tier, "T3");
  assert.equal(chooseTier(phone(), { override: "auto" }).tier, "T1");
  assert.equal(chooseTier(phone(), { preferOffload: true }).tier, "T3");
});

test("tierLabel says tier, reason, cap and threads", () => {
  assert.equal(
    tierLabel(chooseTier(phone({ gpu: { available: false }, deviceMemoryGB: 4 }))),
    "T2 CPU: no WebGPU adapter; 4 GB RAM, models up to 400 MB, 4 threads",
  );
  assert.match(tierLabel(chooseTier({ gpu: goodGpu, cores: 8, userAgent: UA.linux })), /^T1 GPU: desktop/);
  assert.ok(!/Phone/.test(tierLabel(chooseTier({ gpu: goodGpu, cores: 8, userAgent: UA.linux }))), "no 'Phone' on a desktop");
});

test("probeDevice reads a faked navigator and never throws", async () => {
  const adapter = {
    limits: { maxBufferSize: 1 << 30, maxStorageBufferBindingSize: 1 << 29, maxStorageBuffersPerShaderStage: 10, other: 1 },
    features: new Set(["shader-f16"]),
  };
  const nav = { gpu: { requestAdapter: async () => adapter }, deviceMemory: 4, hardwareConcurrency: 8, userAgent: UA.android, maxTouchPoints: 5 };
  const f = await probeDevice({ nav, global: { crossOriginIsolated: true, SharedArrayBuffer, WebAssembly } });
  assert.deepEqual(f.gpu, { available: true, f16: true, limits: { maxBufferSize: 1 << 30, maxStorageBufferBindingSize: 1 << 29, maxStorageBuffersPerShaderStage: 10 } });
  assert.equal(f.deviceMemoryGB, 4);
  assert.equal(f.isolated, true);
  assert.equal(f.wasm, true);
  assert.equal(chooseTier(f).tier, "T1");

  const broken = await probeDevice({ nav: { gpu: { requestAdapter: async () => { throw new Error("blocked"); } } }, global: {} });
  assert.equal(broken.gpu.available, false);
  assert.equal(broken.isolated, false);
  assert.equal(broken.wasm, false);
  const none = await probeDevice({ nav: undefined, global: {} });
  assert.equal(none.gpu.available, false);
});

test("load errors: OOM and device-lost are recognised, other errors are not", () => {
  assert.equal(classifyLoadError(new RangeError("Array buffer allocation failed")), "oom");
  assert.equal(classifyLoadError(new Error("RangeError: WebAssembly.Memory(): could not allocate memory")), "oom");
  assert.equal(classifyLoadError({ name: "GPUOutOfMemoryError", message: "" }), "oom");
  assert.equal(classifyLoadError(new Error("Aborted(). Build with -sASSERTIONS for more info.")), "oom");
  assert.equal(classifyLoadError(new Error("Device was lost. Reason: unknown")), "device_lost");
  assert.equal(classifyLoadError({ reason: "destroyed", message: "GPUDeviceLostInfo" }), "device_lost");
  assert.equal(classifyLoadError(new Error("NetworkError: failed to fetch params_shard_3.bin")), null);
  assert.equal(classifyLoadError(new Error("Unexpected token < in JSON")), null);
});

test("stepDown goes one tier down and says so; nothing below T3; real bugs are not swallowed", () => {
  const s = stepDown("T1", new Error("Device was lost"));
  assert.deepEqual(s, { tier: "T2", kind: "device_lost", message: "This device lost its GPU on T1; switched to the CPU tier (T2)." });
  assert.equal(stepDown("T2", new RangeError("Array buffer allocation failed")).tier, "T3");
  assert.match(stepDown("T2", new RangeError("Array buffer allocation failed")).message, /ran out of memory on T2; switched to a nearby device \(T3\)/);
  assert.equal(stepDown("T3", new Error("out of memory")), null);
  assert.equal(stepDown("T1", new Error("404 Not Found")), null);
});

test("createTierRunner: T1 OOM -> T2 OOM -> T3, telling the user each time", async () => {
  const tried = [];
  const notes = [];
  const r = createTierRunner({
    load: async (t) => {
      tried.push(t);
      if (t === "T1") throw new Error("Device was lost");
      if (t === "T2") throw new RangeError("Array buffer allocation failed");
      return "swarm-ready";
    },
    notify: (m) => notes.push(m),
  });
  const out = await r.run("T1");
  assert.deepEqual(tried, ["T1", "T2", "T3"]);
  assert.equal(out.tier, "T3");
  assert.equal(out.result, "swarm-ready");
  assert.equal(out.steps.length, 2);
  assert.equal(notes.length, 2);
  assert.match(notes[0], /lost its GPU on T1/);
  assert.deepEqual(r.history.map((h) => h.ok), [false, false, true]);
});

test("createTierRunner rethrows a non-memory error without stepping down, and T3 failing is final", async () => {
  const net = createTierRunner({ load: async () => { throw new Error("NetworkError"); } });
  await assert.rejects(net.run("T1"), /NetworkError/);
  const all = createTierRunner({ load: async () => { throw new Error("out of memory"); } });
  await assert.rejects(all.run("T2"), /out of memory/);
});

test("unloadOnPagehide unloads the current engine once per pagehide and can be removed", async () => {
  const target = new EventTarget();
  let n = 0;
  const off = unloadOnPagehide(() => ({ unload: async () => { n++; } }), target);
  target.dispatchEvent(new Event("pagehide"));
  assert.equal(n, 1);
  off();
  target.dispatchEvent(new Event("pagehide"));
  assert.equal(n, 1);
  // A missing engine or a throwing unload never breaks the page.
  unloadOnPagehide(() => null, target);
  unloadOnPagehide(() => ({ unload: () => { throw new Error("x"); } }), target);
  target.dispatchEvent(new Event("pagehide"));
});

test("pocagiDevice bridge: probes once, lazily; label + default model; override", async () => {
  const { createDeviceBridge } = await import("../src/device_bridge.js");
  let probes = 0;
  const b = createDeviceBridge({ storage: null, probe: async () => { probes++; return phone({ gpu: { available: false }, deviceMemoryGB: 4 }); } });
  assert.equal(probes, 0, "nothing runs on creation");
  const c = await b.choose();
  assert.equal(c.tier, "T2");
  assert.match(c.label, /^T2 CPU/);
  assert.equal(c.model.build.engine, "wllama");
  const o = JSON.parse(await b.chooseJson("T3"));
  assert.equal(o.tier, "T3");
  assert.equal(o.model, null);
  assert.equal(probes, 1);
  assert.equal(b.stepDown("T1", new Error("Device was lost")).tier, "T2");
});
