import { test } from "node:test";
import assert from "node:assert/strict";
import { createWllamaEngine, constraintFields } from "../src/ui/engines/wllama.js";
import { assertEngine } from "../src/ui/engine.js";
import { buildResponseFormat, prepareUiRequest } from "../src/ui/harness.js";
import { gbnfAccepts } from "../src/ui/engines/gbnf.js";
import { WLLAMA_PINS, WLLAMA_ASSET_PATHS } from "../src/ui/engines/wllama_pins.js";

/** A fake Wllama: records calls and streams scripted chunks. */
function fakeWllama(script = {}) {
  const log = { ctor: [], compat: [], load: [], chat: [], exits: 0 };
  class Wllama {
    constructor(paths, cfg) {
      log.ctor.push({ paths, cfg });
      this.mt = false;
    }
    setCompat(c) {
      log.compat.push(c);
    }
    async loadModelFromUrl(url, params) {
      log.load.push({ url, params });
      if (script.loadError) throw script.loadError;
      params.progressCallback?.({ loaded: 50, total: 100 });
      this.mt = params.n_threads > 1;
    }
    isMultithread() {
      return this.mt;
    }
    async createChatCompletion(opts) {
      log.chat.push(opts);
      const chunks = script.chunks ?? [];
      const signal = opts.abortSignal;
      return (async function* () {
        for (const c of chunks) {
          if (signal?.aborted) {
            const e = new Error("aborted");
            e.name = "AbortError";
            throw e;
          }
          if (c === "ABORT_HERE") {
            script.onAbortPoint?.();
            continue;
          }
          yield c;
        }
      })();
    }
    async exit() {
      log.exits++;
    }
  }
  return { Wllama, log };
}
const delta = (content, extra = {}) => ({ choices: [{ delta: { content }, finish_reason: null, ...extra }] });
const fin = (reason, usage) => ({ choices: [{ delta: {}, finish_reason: reason }], ...(usage ? { usage } : {}) });

test("satisfies the Engine contract and declares constrained + tools", () => {
  const e = assertEngine(createWllamaEngine({ Wllama: fakeWllama().Wllama }));
  assert.equal(e.name, "wllama");
  assert.deepEqual(e.capabilities, { constrained: true, tools: true });
  assert.equal(e.loaded, false);
  assert.equal(e.streaming, false);
});

test("load: our wasm paths, our compat copy (not the CDN), threads when isolated, CPU only", async () => {
  const { Wllama, log } = fakeWllama();
  const e = createWllamaEngine({ Wllama, isolated: () => true, cores: () => 8 });
  const progress = [];
  const name = await e.load({ ggufUrl: "https://hf.co/x/model-Q4_K_M.gguf", threads: 4, contextWindow: 1024 }, (p) => progress.push(p));
  assert.equal(name, "model-Q4_K_M.gguf");
  assert.deepEqual(log.ctor[0].paths, { default: WLLAMA_ASSET_PATHS.default });
  assert.deepEqual(log.compat, [{ wasm: WLLAMA_ASSET_PATHS.compat }]);
  assert.equal(log.load[0].params.n_threads, 4);
  assert.equal(log.load[0].params.n_ctx, 1024);
  assert.equal(log.load[0].params.n_gpu_layers, 0);
  assert.equal(e.threads, 4);
  assert.equal(e.loaded, true);
  assert.ok(progress.some((p) => p.progress === 0.5));
  assert.equal(progress.at(-1).progress, 1);
});

test("load: single thread without cross-origin isolation; default threads = half the cores", async () => {
  const a = fakeWllama();
  const st = createWllamaEngine({ Wllama: a.Wllama, isolated: () => false, cores: () => 8 });
  await st.load({ ggufUrl: "u.gguf", threads: 4 });
  assert.equal(a.log.load[0].params.n_threads, 1);
  assert.equal(st.threads, 1);
  const b = fakeWllama();
  const mt = createWllamaEngine({ Wllama: b.Wllama, isolated: () => true, cores: () => 6 });
  await mt.load({ ggufUrl: "u.gguf" });
  assert.equal(b.log.load[0].params.n_threads, 3);
});

test("load: no URL is a clear error; a load failure propagates (for the tier step-down)", async () => {
  await assert.rejects(createWllamaEngine({ Wllama: fakeWllama().Wllama }).load({}), /GGUF model URL/);
  const oom = new RangeError("Array buffer allocation failed");
  const e = createWllamaEngine({ Wllama: fakeWllama({ loadError: oom }).Wllama });
  await assert.rejects(e.load({ ggufUrl: "u.gguf" }), /allocation failed/);
  assert.equal(e.loaded, false);
});

test("chat streams tokens and reports tokens/finish; sampling names are mapped to llama.cpp's", async () => {
  const { Wllama, log } = fakeWllama({ chunks: [delta("Hel"), delta("lo"), fin("stop", { completion_tokens: 2 })] });
  const e = createWllamaEngine({ Wllama });
  await e.load({ ggufUrl: "u.gguf" });
  const seen = [];
  const r = await e.chat(
    { messages: [{ role: "user", content: "hi" }], temperature: 0.2, maxTokens: 50, seed: 7, sampling: { frequency_penalty: 0.4, presence_penalty: 0.4 } },
    (t) => seen.push(t),
  );
  assert.deepEqual(seen, ["Hel", "lo"]);
  assert.equal(r.text, "Hello");
  assert.equal(r.tokens, 2);
  assert.equal(r.finish, "stop");
  const sent = log.chat[0];
  assert.equal(sent.stream, true);
  assert.equal(sent.temperature, 0.2);
  assert.equal(sent.max_tokens, 50);
  assert.equal(sent.seed, 7);
  assert.equal(sent.penalty_freq, 0.4);
  assert.equal(sent.penalty_present, 0.4);
  assert.equal(sent.cache_prompt, false);
  assert.equal(e.streaming, false);
});

test("a UI turn's JSON schema becomes a GBNF grammar that accepts a valid reply", async () => {
  const { Wllama, log } = fakeWllama({ chunks: [fin("stop")] });
  const e = createWllamaEngine({ Wllama });
  await e.load({ ggufUrl: "u.gguf" });
  const { request, constraint } = prepareUiRequest(e, [{ role: "user", content: "Plan my packing for a hike" }]);
  assert.equal(constraint, "schema");
  await e.chat(request);
  const g = log.chat[0].grammar;
  assert.ok(typeof g === "string" && g.startsWith("root ::= "));
  assert.equal(log.chat[0].response_format, undefined);
  assert.ok(gbnfAccepts(g, JSON.stringify([{ type: "text", md: "Here you go" }, { type: "checklist", items: [{ label: "Water", checked: false }] }])));
});

test("constraintFields: EBNF is renamed for GBNF; an unsupported schema falls back to llama.cpp's json_schema", () => {
  const ebnf = constraintFields(buildResponseFormat("ebnf"));
  assert.ok(ebnf.grammar.includes("text-node ::="));
  assert.ok(!/text_node/.test(ebnf.grammar));
  const pattern = { type: "object", properties: { d: { type: "string", pattern: "^\\d+$" } }, required: ["d"] };
  const fb = constraintFields({ type: "json_object", schema: JSON.stringify(pattern) });
  assert.equal(fb.grammar, undefined);
  assert.deepEqual(fb.response_format, { type: "json_schema", json_schema: { name: "pocagi_reply", schema: pattern } });
  assert.deepEqual(constraintFields({ type: "json_object" }), { response_format: { type: "json_object" } });
  assert.deepEqual(constraintFields(undefined), {});
});

test("tools: sent in OpenAI shape, without a grammar; streamed tool calls come back parsed", async () => {
  const { Wllama, log } = fakeWllama({
    chunks: [
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "calc", arguments: '{"expr":' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"2+2"}' } }] } }] },
      fin("tool_calls"),
    ],
  });
  const e = createWllamaEngine({ Wllama });
  await e.load({ ggufUrl: "u.gguf" });
  const r = await e.chat({
    messages: [{ role: "user", content: "2+2?" }],
    tools: [{ name: "calc", description: "math", parameters: { type: "object", properties: { expr: { type: "string" } } } }],
    responseFormat: buildResponseFormat("schema"),
  });
  assert.equal(log.chat[0].tools[0].type, "function");
  assert.equal(log.chat[0].tools[0].function.name, "calc");
  assert.equal(log.chat[0].grammar, undefined, "tools and a grammar never go together");
  assert.deepEqual(r.toolCalls, [{ id: "c1", name: "calc", arguments: { expr: "2+2" } }]);
  assert.equal(r.finish, "stop");
});

test("interrupt / an aborted signal stop the stream and report finish=abort, without tool calls", async () => {
  let eng;
  const { Wllama } = fakeWllama({
    chunks: [delta("a"), "ABORT_HERE", delta("b"), fin("stop")],
    onAbortPoint: () => eng.interrupt(),
  });
  eng = createWllamaEngine({ Wllama });
  await eng.load({ ggufUrl: "u.gguf" });
  const r = await eng.chat({ messages: [] });
  assert.equal(r.finish, "abort");
  assert.equal(r.text, "a");

  const ac = new AbortController();
  ac.abort();
  const pre = await eng.chat({ messages: [], signal: ac.signal });
  assert.deepEqual([pre.finish, pre.text], ["abort", ""]);
});

test("chat before load fails clearly; unload exits wllama and resets state", async () => {
  const { Wllama, log } = fakeWllama();
  const e = createWllamaEngine({ Wllama });
  await assert.rejects(e.chat({ messages: [] }), /not initialized/);
  await e.load({ ggufUrl: "u.gguf" });
  await e.unload();
  assert.equal(log.exits, 1);
  assert.equal(e.loaded, false);
  await assert.rejects(e.chat({ messages: [] }), /not initialized/);
  // Loading again replaces the previous instance.
  await e.load({ ggufUrl: "a.gguf" });
  await e.load({ ggufUrl: "b.gguf" });
  assert.equal(log.exits, 2);
});

test("the engine imports wllama lazily (nothing loads until load())", async () => {
  let imported = 0;
  const { Wllama } = fakeWllama();
  const e = createWllamaEngine({ importWllama: async () => { imported++; return { Wllama }; } });
  assert.equal(imported, 0);
  await e.load({ ggufUrl: "u.gguf" });
  assert.equal(imported, 1);
});

test("pins: one version, sha512 package integrity, sha256 per served wasm", () => {
  assert.equal(WLLAMA_PINS.version, "4.1.0");
  for (const v of Object.values(WLLAMA_PINS.packages)) assert.match(v, /^sha512-[A-Za-z0-9+/]{86}==$/);
  for (const a of Object.values(WLLAMA_PINS.assets)) {
    assert.match(a.sha256, /^[0-9a-f]{64}$/);
    assert.ok(a.bytes > 1_000_000);
  }
});
