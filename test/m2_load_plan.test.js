// M2: the device tier drives the model load (phones only), the 1k phone context, T3 routing,
// and build:wllama in the build.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { planLoad, withDeviceTier, capContext, chatRoute, OffloadNeeded, PHONE_T1_CONTEXT } from "../src/mobile/load_plan.js";
import { chooseTier, tierLabel } from "../src/device_tier.js";
import { createDeviceBridge } from "../src/device_bridge.js";
import { contextPlan } from "../src/ui/context.js";

const UA = {
  iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1",
  android: "Mozilla/5.0 (Linux; Android 14; Pixel 7a) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  mac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
};
const gpu = { available: true, f16: true, limits: { maxStorageBuffersPerShaderStage: 10 } };
const choice = (facts, override, preferred = null) => {
  const c = chooseTier(facts, override ? { override } : {});
  return { ...c, label: tierLabel(c), preferred };
};
const android8 = { gpu, deviceMemoryGB: 8, cores: 8, userAgent: UA.android, isolated: true };
const iphone = { gpu, cores: 6, userAgent: UA.iphone, isolated: true };
const desktop = { gpu, deviceMemoryGB: 16, cores: 12, userAgent: UA.mac, isolated: true };

test("capContext: a phone plan caps the WebLLM window at 1k; no cap = unchanged", () => {
  assert.equal(PHONE_T1_CONTEXT, 1024);
  assert.equal(capContext(4096, { maxContextWindow: 1024 }), 1024);
  assert.equal(capContext(512, { maxContextWindow: 1024 }), 512);
  assert.equal(capContext(4096, {}), 4096);
  assert.equal(capContext(4096, { maxContextWindow: "junk" }), 4096);
  // The worker plans from the capped size, so the prompt budget matches the loaded window.
  const plan = contextPlan({ modelCtx: capContext(4096, { maxContextWindow: 1024 }), engine: "webllm", deviceMemoryGB: 8 });
  assert.equal(plan.loadCtx, 1024);
  assert.ok(plan.budget < 1024);
});

test("the worker uses capContext for WebLLM's model context", () => {
  const src = readFileSync(new URL("../src/webllm_worker.js", import.meta.url), "utf8");
  assert.match(src, /import \{ capContext \} from "\.\/mobile\/load_plan\.js"/);
  assert.match(src, /return capContext\(prebuiltAppConfig\.model_list/);
});

test("planLoad: desktop and explicit server/CPU engines are never rewritten", () => {
  const cfg = { modelId: "Llama-3.2-3B-Instruct-q4f16_1-MLC", profile: "full" };
  assert.deepEqual(planLoad(cfg, choice(desktop)), { action: "unchanged", cfg, reason: "desktop" });
  assert.equal(planLoad({ engine: "openai", baseUrl: "http://localhost:8080" }, choice(android8)).action, "unchanged");
  assert.equal(planLoad({ engine: "transformers" }, choice(android8)).action, "unchanged");
  assert.equal(planLoad(cfg, null).action, "unchanged");
});

test("planLoad on a T1 phone: the phone model's MLC build, 1k window, thinking off for Qwen3, T2 fallback", () => {
  const p = planLoad({ profile: "full" }, choice(android8));
  assert.equal(p.action, "load");
  assert.equal(p.cfg.mlcModelId, "LFM2.5-350M-q4f16_1-MLC");
  assert.equal(p.cfg.maxContextWindow, 1024);
  assert.equal(p.cfg.engine, undefined, "the worker still picks WebLLM by its own GPU check");
  assert.equal(p.cfg.tierFallback.engine, "wllama");
  assert.equal(p.cfg.tierFallback.modelId, "lfm2.5-350m");
  assert.equal(p.cfg.profile, "core", "F2: Full overflows the 1k window");
  assert.match(p.reason, /^T1 GPU: .*LFM2\.5 350M: runs on the GPU/);
  const q = planLoad({ modelId: "Qwen3-0.6B-q4f16_1-MLC" }, choice(android8));
  assert.equal(q.cfg.mlcModelId, "Qwen3-0.6B-q4f16_1-MLC");
  assert.deepEqual(q.cfg.extraBody, { enable_thinking: false });
  assert.deepEqual(q.cfg.tierFallback.chatTemplateKwargs, { enable_thinking: false });
});

test("planLoad on an iPhone: Qwen3 asked for -> T2 wllama build, with the reason", () => {
  const p = planLoad({ modelId: "Qwen3-0.6B-q4f16_1-MLC", mlcModelId: "Qwen3-0.6B-q4f16_1-MLC" }, choice(iphone));
  assert.equal(p.action, "load");
  assert.equal(p.cfg.engine, "wllama");
  assert.equal(p.cfg.modelId, "qwen3-0.6b");
  assert.equal(p.cfg.mlcModelId, undefined);
  assert.equal(p.cfg.ggufUrl, "https://huggingface.co/unsloth/Qwen3-0.6B-GGUF/resolve/main/Qwen3-0.6B-Q4_K_M.gguf");
  assert.equal(p.cfg.contextWindow, 2048);
  assert.equal(p.cfg.threads, 3);
  assert.deepEqual(p.cfg.chatTemplateKwargs, { enable_thinking: false });
  assert.equal(p.cfg.maxContextWindow, undefined);
  assert.match(p.reason, /budget is ~1000 MB/);
});

test("planLoad: a desktop-sized model picked on a phone is swapped for one that fits, and says so", () => {
  const p = planLoad({ modelId: "Llama-3.1-8B-Instruct-q4f16_1-MLC" }, choice(android8));
  assert.equal(p.cfg.mlcModelId, "LFM2.5-350M-q4f16_1-MLC");
  assert.match(p.reason, /Llama-3\.1-8B-Instruct-q4f16_1-MLC is too large for this device, so LFM2\.5 350M is used/);
  // The remembered phone pick wins over the default when nothing phone-sized was asked for.
  const r = planLoad({}, choice(iphone, undefined, "qwen3-0.6b"));
  assert.equal(r.cfg.modelId, "qwen3-0.6b");
});

test("planLoad: T3 (or nothing fits) means offload; a forced tier applies on desktop", () => {
  assert.equal(planLoad({}, choice({ ...android8, deviceMemoryGB: 1 })).action, "offload");
  const forced = planLoad({ modelId: "Llama-3.2-3B-Instruct-q4f16_1-MLC" }, choice(desktop, "T2"));
  assert.equal(forced.action, "load");
  assert.equal(forced.cfg.engine, "wllama");
  assert.equal(planLoad({}, choice(desktop, "T3")).action, "offload");
});

test("withDeviceTier: desktop is not probed and its config passes through byte for byte", async () => {
  let probes = 0;
  const device = { choose: async () => { probes++; return choice(desktop); } };
  const json = '{"modelId":"Llama-3.2-3B-Instruct-q4f16_1-MLC"}';
  assert.equal(await withDeviceTier(json, { device, nav: { userAgent: UA.mac }, search: "" }), json);
  assert.equal(probes, 0);
  assert.equal(await withDeviceTier(json, { device: undefined, nav: { userAgent: UA.android } }), json);
});

test("withDeviceTier: a phone gets the plan and a progress note; T3 throws OffloadNeeded", async () => {
  const notes = [];
  const dev = createDeviceBridge({ storage: null, probe: async () => iphone });
  const out = JSON.parse(await withDeviceTier("{}", { device: dev, nav: { userAgent: UA.iphone }, search: "", onNote: (t) => notes.push(t) }));
  assert.equal(out.phoneTier, "T1");
  assert.equal(out.mlcModelId, "LFM2.5-350M-q4f16_1-MLC");
  assert.equal(notes.length, 1);
  const small = createDeviceBridge({ storage: null, probe: async () => ({ ...android8, deviceMemoryGB: 1 }) });
  await assert.rejects(withDeviceTier("{}", { device: small, nav: { userAgent: UA.android }, search: "" }), (e) => e instanceof OffloadNeeded && e.code === "use_nearby_device" && /Ask the swarm/.test(e.message));
});

test("withDeviceTier: ?tier=T2 forces the CPU tier on a desktop (the Mac stand-in for T2)", async () => {
  const dev = createDeviceBridge({ storage: null, probe: async () => desktop });
  const out = JSON.parse(await withDeviceTier('{"modelId":"x"}', { device: dev, nav: { userAgent: UA.mac }, search: "?tier=T2" }));
  assert.equal(out.engine, "wllama");
  assert.equal(await withDeviceTier('{"a":1}', { device: dev, nav: { userAgent: UA.mac }, search: "?tier=bogus" }), '{"a":1}');
});

test("needsDeviceTier: false on desktop (no await in the bridge), true on a phone or with ?tier=", async () => {
  const { needsDeviceTier } = await import("../src/mobile/load_plan.js");
  const device = { choose: async () => null };
  assert.equal(needsDeviceTier({ device, nav: { userAgent: UA.mac }, search: "" }), false);
  assert.equal(needsDeviceTier({ device, nav: { userAgent: UA.mac, maxTouchPoints: 5 }, search: "" }), true, "iPadOS");
  assert.equal(needsDeviceTier({ device, nav: { userAgent: UA.android }, search: "" }), true);
  assert.equal(needsDeviceTier({ device, nav: { userAgent: UA.mac }, search: "?tier=T2" }), true);
  assert.equal(needsDeviceTier({ device: undefined, nav: { userAgent: UA.android } }), false);
});

test("withDeviceTier: a failed probe or bad JSON never blocks a load", async () => {
  const broken = { choose: async () => { throw new Error("probe failed"); } };
  assert.equal(await withDeviceTier('{"m":1}', { device: broken, nav: { userAgent: UA.android } }), '{"m":1}');
  assert.equal(await withDeviceTier("not json", { device: broken, nav: { userAgent: UA.android } }), "not json");
});

test("chatRoute (T3): offload is opt-in, needs a peer, and says when the message leaves the device", () => {
  assert.deepEqual(chatRoute({ tier: "T1", localLoaded: true }), { via: "local", leavesDevice: false, reason: "the model on this device answers" });
  const noOptIn = chatRoute({ tier: "T3" });
  assert.equal(noOptIn.via, "needs_opt_in");
  assert.match(noOptIn.reason, /turn on "Ask the swarm"/);
  assert.equal(chatRoute({ tier: "T3", swarmOptIn: true, peers: 0 }).via, "wait_for_peer");
  const swarm = chatRoute({ tier: "T3", swarmOptIn: true, peers: 2 });
  assert.equal(swarm.via, "swarm");
  assert.equal(swarm.leavesDevice, true);
  assert.match(swarm.reason, /leaves this device/);
  // The user prefers a nearby device on a capable phone: swarm when allowed, else stays local.
  assert.equal(chatRoute({ tier: "T1", localLoaded: true, userPrefersNearby: true, swarmOptIn: true, peers: 1 }).via, "swarm");
  assert.equal(chatRoute({ tier: "T1", localLoaded: true, userPrefersNearby: true, swarmOptIn: false }).via, "local");
  assert.equal(chatRoute({ tier: "T2", localLoaded: true, userPrefersNearby: true, swarmOptIn: true, peers: 0 }).via, "local");
});

test("pocagiDevice.route / routeJson use the last chosen tier", async () => {
  const dev = createDeviceBridge({ storage: null, probe: async () => ({ ...android8, deviceMemoryGB: 1 }) });
  await dev.choose();
  assert.equal(dev.route({ swarmOptIn: true, peers: 1 }).via, "swarm");
  assert.equal(JSON.parse(dev.routeJson('{"swarmOptIn":false}')).via, "needs_opt_in");
});

test("build: build:wllama is part of build:js, never fetches, and build.sh ships web_demo/wllama", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.match(pkg.scripts["build:js"], /npm run build:wllama/);
  assert.match(pkg.scripts["build:wllama"], /copy_wllama_assets\.mjs web_demo\/wllama --no-fetch$/);
  assert.equal(pkg.dependencies["@wllama/wllama"], "4.1.0");
  assert.equal(pkg.devDependencies["@wllama/wllama-compat"], "4.1.0");
  const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
  assert.equal(lock.packages["node_modules/@wllama/wllama-compat"].integrity, "sha512-GeFY0QcMf96UJowP1vXGGT5Les1ImEKfZLTvu8lqB5BXjckXxW1F4DmuG4iV7tERR+UZ257cHqCjnt13wvGIAw==");
  const sh = readFileSync(new URL("../build.sh", import.meta.url), "utf8");
  assert.match(sh, /cp -R web_demo\/wllama\/\. "\$OUT_DIR\/wllama\/"/);
});

test("the page bridge runs the tier hook on initModel and switchModel, and accepts ?engine=wllama", () => {
  const src = readFileSync(new URL("../src/webllm_bridge.js", import.meta.url), "utf8");
  assert.equal((src.match(/if \(needsDeviceTier\(\)\) configJson = await withDeviceTier\(configJson/g) ?? []).length, 2);
  assert.match(src, /engine === "wllama"\) cfg\.engine = engine/);
});
