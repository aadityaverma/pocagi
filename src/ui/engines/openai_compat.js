// "Bring your own server" engine: any OpenAI-compatible /v1/chat/completions
// endpoint (llama.cpp llama-server, Ollama, OpenAI, OpenRouter, ...).
//
// Privacy: unlike every other engine, chats leave the browser. The engine
//  - refuses a non-local endpoint unless cfg.allowCloud === true (off by default),
//  - reports every byte sent/received through `onBytes` (the worker forwards it
//    to the privacy meter),
//  - keeps the API key only in this closure: it is never logged, never put in an
//    error message (everything surfaced goes through scrub()), never persisted here.
//
// Settings (cfg): baseUrl, modelId, apiKey, provider ("auto"|"llamacpp"|"ollama"|"openai"),
// contextWindow, allowCloud, autoModel (use the first model the server lists when modelId is empty or unknown),
// preset ("openrouter-free"|"nvidia-free"), maskPII (default true:
// personal data is masked in prompts sent to a non-local host), maskMode ("redact"|"pseudonym").
// An empty or whitespace-only string anywhere in cfg counts as unset.

import { maskMessages } from "../search/mask.js";

const DEFAULT_CTX = 8192;

/** An empty or whitespace-only string is "not set" (settings forms and env files send them). */
export const unsetIfEmpty = (v) => (typeof v === "string" && v.trim() === "" ? undefined : v);
export const dropEmpty = (o) => Object.fromEntries(Object.entries(o ?? {}).filter(([, v]) => unsetIfEmpty(v) !== undefined && v !== null));

/**
 * Free-tier presets. They stay behind the cloud opt-in (allowCloud) like any cloud host.
 * freeOnly: only model slugs ending in ":free" are accepted; a billed slug is refused
 * before anything is sent.
 */
export const PRESETS = {
  "openrouter-free": { label: "OpenRouter (free models)", baseUrl: "https://openrouter.ai/api/v1", freeOnly: true },
  "nvidia-free": { label: "NVIDIA API (free tier)", baseUrl: "https://integrate.api.nvidia.com" },
};

/** Merge a preset's defaults under the user's own (non-empty) settings. */
export function applyPreset(config) {
  const c = dropEmpty(config);
  if (!c.preset) return c;
  const p = PRESETS[c.preset];
  if (!p) throw new Error(`Unknown provider preset "${c.preset}". Choose one of: ${Object.keys(PRESETS).join(", ")}.`);
  const { label, ...rest } = p;
  return { ...rest, ...c, ...(p.freeOnly ? { freeOnly: true } : {}) };
}

export const isFreeSlug = (id) => /:free$/.test(String(id ?? ""));

const FALLBACK_ON = new Set(["rate_limited", "transient"]);

/** Classify an endpoint for the UI label. Local/private still counts as off-device. */
export function describeEndpoint(baseUrl) {
  let u;
  try {
    u = new URL(baseUrl);
  } catch {
    return { kind: "invalid", offDevice: true, label: "Invalid address" };
  }
  const h = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const local = h === "localhost" || h.endsWith(".localhost") || h === "::1" || /^127\./.test(h);
  const priv =
    /^10\./.test(h) || /^192\.168\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h) || /^169\.254\./.test(h) ||
    /^f[cd][0-9a-f]{2}:/.test(h) || /^fe80:/.test(h) || h.endsWith(".local") || h.endsWith(".lan") || h.endsWith(".internal");
  if (local) return { kind: "local", offDevice: true, label: "Sent off this browser to your own machine" };
  if (priv) return { kind: "private", offDevice: true, label: "Sent off this browser to a device on your network" };
  return { kind: "cloud", offDevice: true, label: `Sent off this device to ${u.host}` };
}

/** "llamacpp" | "ollama" | "openai" -- decides how structured output is requested. */
export function detectProvider(baseUrl, explicit) {
  if (explicit && explicit !== "auto") return explicit;
  let u;
  try {
    u = new URL(baseUrl);
  } catch {
    return "openai";
  }
  if (u.port === "11434" || /ollama/i.test(u.hostname)) return "ollama";
  if (describeEndpoint(baseUrl).kind !== "cloud") return "llamacpp";
  return "openai";
}

/** Normalise to a base ending in /v1 (no trailing slash). Throws a readable error. */
export function normalizeBaseUrl(raw) {
  const s = String(raw ?? "").trim();
  if (!s) throw new Error("Enter the server address, e.g. http://127.0.0.1:8080");
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new Error(`"${s}" is not a valid address. Use a full URL such as http://127.0.0.1:8080 or https://api.openai.com/v1`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error(`The address must start with http:// or https:// (got ${u.protocol}//)`);
  u.username = "";
  u.password = "";
  u.hash = "";
  u.search = "";
  let p = u.pathname.replace(/\/+$/, "");
  p = p.replace(/\/chat\/completions$/, "");
  if (!/\/v\d+$/.test(p)) p += "/v1";
  return `${u.origin}${p}`;
}

/** Remove the key (and any bearer token shape) from text that may be shown or logged. */
export function scrubSecrets(text, apiKey) {
  let s = String(text ?? "");
  if (apiKey && apiKey.length >= 4) s = s.split(apiKey).join("[key hidden]");
  return s.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[key hidden]").replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "[key hidden]");
}

const LNA_NOTE =
  " Chrome asks permission before a website talks to a server on your own computer or network (\"Local network access\"). " +
  "If a prompt appeared, choose Allow; if you blocked it, click the lock icon in the address bar, allow Local network access for this site, and reload. " +
  "Also make sure the server is running and allows this site (CORS, e.g. llama-server --cors or OLLAMA_ORIGINS).";

const enc = new TextEncoder();
const bytes = (s) => enc.encode(s).length;

export function createOpenAICompatEngine({ fetchImpl, onBytes, now = () => performance.now() } = {}) {
  const doFetch = (...a) => (fetchImpl ?? globalThis.fetch)(...a);
  let cfg = null;
  let base = "";
  let apiKey = "";
  let provider = "openai";
  let endpoint = null;
  let controller = null;

  const eng = {
    name: "openai",
    // Honest default; load() raises it for providers that really constrain decoding.
    // tools: this engine sends `req.tools` and returns the model's tool calls (see chat()).
    capabilities: { constrained: false, tools: true },
    ctx: DEFAULT_CTX,
    /** The server's host (no path, no key), or "" before load. */
    get host() {
      try { return base ? new URL(base).host : ""; } catch { return ""; }
    },

    async load(config, onProgress) {
      cfg = applyPreset(config);
      apiKey = String(cfg.apiKey ?? "").trim();
      delete cfg.apiKey; // the key lives only in this closure
      base = normalizeBaseUrl(cfg.baseUrl);
      // A preset may leave the name to the server (cfg.autoModel): the first listed model is used.
      if (!cfg.modelId && cfg.autoModel !== true) throw new Error("Enter the model name the server should use (for example gpt-4o-mini or the name `ollama list` shows).");
      if (cfg.freeOnly && cfg.modelId && !isFreeSlug(cfg.modelId)) {
        throw withCode(new Error(`"${cfg.modelId}" is not a free model, and this preset only allows free ones (names ending in ":free"). Pick a ":free" model or turn the preset off.`), "permanent");
      }
      endpoint = describeEndpoint(base);
      if (endpoint.kind === "cloud" && cfg.allowCloud !== true) {
        throw new Error(
          `${new URL(base).host} is a cloud service: your chats and their context would be sent to it. ` +
            "Turn on \"Send my chats to a cloud provider\" to allow that. It is off by default.",
        );
      }
      provider = detectProvider(base, cfg.provider);
      // llama.cpp enforces a JSON schema (and GBNF); Ollama's `format` does too.
      // Plain JSON mode only guarantees valid JSON, so the repair layer must run.
      eng.capabilities.constrained = provider === "llamacpp" || provider === "ollama";
      eng.ctx = Number(cfg.contextWindow) > 0 ? Number(cfg.contextWindow) : DEFAULT_CTX;
      eng.provider = provider;
      eng.endpoint = endpoint;

      onProgress?.({ text: `Connecting to ${new URL(base).host}`, progress: 0.2 });
      // A visible check, not a silent one: failure rejects load with an explanation.
      const res = await send("GET", "/models");
      if (res.ok) {
        const ids = await readModelIds(res);
        if (!cfg.modelId) {
          if (!ids.length) throw new Error("The server did not list any model, so there is no name to use. Enter the model name in the settings.");
          cfg.modelId = ids[0];
        } else if (ids.length && !ids.includes(cfg.modelId) && cfg.autoModel === true) {
          cfg.modelId = ids[0]; // the preset's default name is not what this server calls it
        } else if (ids.length && !ids.includes(cfg.modelId)) {
          const shown = ids.slice(0, 8).join(", ");
          throw new Error(`The server has no model named "${cfg.modelId}". It offers: ${shown}${ids.length > 8 ? ", ..." : ""}.`);
        }
      } else if (res.status !== 404 && res.status !== 405) {
        throw await httpError(res);
      } else if (!cfg.modelId) {
        throw new Error("The server has no model list, so there is no name to use. Enter the model name in the settings.");
      } // 404/405: server has no model list; the first chat will tell.
      // An auto-picked name must still respect a free-only preset.
      if (cfg.freeOnly && !isFreeSlug(cfg.modelId)) {
        throw withCode(new Error(`"${cfg.modelId}" is not a free model, and this preset only allows free ones (names ending in ":free"). Pick a ":free" model or turn the preset off.`), "permanent");
      }
      onProgress?.({ text: "Connected", progress: 1 });
      return `${cfg.modelId} @ ${new URL(base).host}`;
    },

    /**
     * req: { messages, temperature?, maxTokens?, seed?, sampling?, responseFormat?,
     *        tools?: [{name, description, parameters}], toolChoice?, signal? }
     * Returns { text, tokens, finish, elapsedMs, toolCalls? } where toolCalls is
     * [{id, name, arguments: object, argumentsError?}] (see createToolCallAccumulator).
     */
    async chat(req, onToken) {
      if (!cfg) throw new Error("Generator not initialized");
      const startedAt = now();
      if (req.signal?.aborted) return { text: "", tokens: 0, finish: "abort", elapsedMs: 0 };
      const ctl = new AbortController();
      controller = ctl;
      const onAbort = () => ctl.abort();
      req.signal?.addEventListener?.("abort", onAbort, { once: true });
      try {
        return await chatOnce(req, onToken, ctl, startedAt);
      } finally {
        req.signal?.removeEventListener?.("abort", onAbort);
        if (controller === ctl) controller = null;
      }
    },

    interrupt() {
      controller?.abort();
    },

    async unload() {
      controller?.abort();
      cfg = null;
      apiKey = "";
    },
  };

  // ---- internals ----------------------------------------------------------

  async function chatOnce(req, onToken, controller, startedAt) {
    const body = buildBody(req);
    // Personal data (card, Aadhaar, PAN, email, phone) is masked before a prompt goes to a
    // non-local host. On by default; cfg.maskPII === false turns it off.
    eng.lastMasked = {};
    if (endpoint.kind === "cloud" && cfg.maskPII !== false) {
      const m = maskMessages(body.messages, { mode: cfg.maskMode ?? "redact", salt: cfg.maskSalt ?? "" });
      body.messages = m.messages;
      eng.lastMasked = m.found;
    }
    let res;
    try {
      res = await send("POST", "/chat/completions", body, controller.signal);
    } catch (e) {
      if (isAbort(e)) return { text: "", tokens: 0, finish: "abort", elapsedMs: now() - startedAt };
      throw e;
    }
    if (!res.ok) throw await httpError(res);

    let text = "";
    let chunks = 0;
    let usageTokens;
    let finish = null;
    const calls = createToolCallAccumulator();
    const handle = (obj) => {
      if (obj.error) throw new Error(scrub(`The server reported an error: ${obj.error.message ?? JSON.stringify(obj.error)}`));
      const choice = obj.choices?.[0];
      const tc = choice?.delta?.tool_calls ?? choice?.message?.tool_calls;
      if (Array.isArray(tc)) calls.push(tc);
      const fc = choice?.delta?.function_call ?? choice?.message?.function_call; // legacy single-call shape
      if (fc) calls.push([{ index: 0, function: fc }]);
      const delta = choice?.delta?.content ?? choice?.text ?? choice?.message?.content;
      if (delta) {
        text += delta;
        chunks += 1;
        onToken?.(delta);
      }
      if (choice?.finish_reason) finish = choice.finish_reason;
      if (obj.usage && typeof obj.usage.completion_tokens === "number") usageTokens = obj.usage.completion_tokens;
    };
    try {
      const ctype = res.headers?.get?.("content-type") ?? "";
      if (!res.body || /application\/json/i.test(ctype)) {
        // A server that ignored stream:true. Still usable.
        const raw = await res.text();
        onBytes?.({ received: bytes(raw) });
        handle(JSON.parse(raw));
      } else {
        await readSSE(res.body, handle);
      }
    } catch (e) {
      if (isAbort(e) || controller.signal.aborted) finish = "abort";
      else if (e instanceof SyntaxError) throw new Error("The server sent a reply that is not valid OpenAI-style JSON. Check that the address points at an OpenAI-compatible /v1 API.");
      else if (e instanceof TypeError) throw netError(e);
      else throw e;
    }
    const out = { text, tokens: usageTokens ?? chunks, finish, elapsedMs: now() - startedAt };
    // An aborted reply's tool calls are incomplete: never hand them to a loop.
    if (finish !== "abort" && calls.size) out.toolCalls = calls.finish();
    return out;
  }

  function scrub(t) {
    return scrubSecrets(t, apiKey);
  }

  function isAbort(e) {
    return e?.name === "AbortError" || e?.code === 20;
  }

  function netError(e) {
    const host = new URL(base).host;
    if (endpoint.kind === "local" || endpoint.kind === "private") {
      return withCode(new Error(`Could not reach ${host}.${LNA_NOTE}`), "transient");
    }
    return withCode(new Error(`Could not reach ${host}. Check the address and your connection; if it is correct, the server may not allow requests from this site (CORS).`), "transient");
  }

  async function send(method, path, body, signal) {
    const headers = { Accept: method === "GET" ? "application/json" : "text/event-stream" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const payload = body === undefined ? undefined : JSON.stringify(body);
    onBytes?.({ sent: (payload ? bytes(payload) : 0) + bytes(`${method} ${path}`) });
    try {
      return await doFetch(`${base}${path}`, { method, headers, body: payload, signal, credentials: "omit" });
    } catch (e) {
      if (isAbort(e)) throw e;
      throw netError(e);
    }
  }

  async function httpError(res) {
    let detail = "";
    try {
      const raw = await res.text();
      onBytes?.({ received: bytes(raw) });
      try {
        const j = JSON.parse(raw);
        detail = j?.error?.message ?? (typeof j?.error === "string" ? j.error : "") ?? "";
      } catch {
        detail = raw.slice(0, 200);
      }
    } catch {
      /* no body */
    }
    detail = scrub(detail).slice(0, 300);
    const s = res.status;
    const host = new URL(base).host;
    let msg;
    if (/--jinja|jinja/i.test(detail) && /tool/i.test(detail)) {
      // llama-server without --jinja refuses `tools` (HTTP 400/500 "tools param requires --jinja flag").
      return withCode(new Error(`${host} cannot call tools: start llama-server with --jinja (HTTP ${s}).`), "permanent");
    }
    if (s === 401 || s === 403) {
      msg = apiKey
        ? `${host} rejected the API key (HTTP ${s}). Check that the key is correct, still active, and allowed to use this model.`
        : `${host} requires an API key (HTTP ${s}). Enter one in the settings.`;
    } else if (s === 404 || /model.*(not found|does not exist|unknown)|unknown model/i.test(detail)) {
      msg = `${host} does not know the model "${cfg?.modelId}" (HTTP ${s}). Check the model name${s === 404 ? " and that the address ends at the server root or /v1" : ""}.`;
    } else if (s === 429) {
      msg = `${host} is rate-limiting or out of quota (HTTP 429). Wait a moment or check your plan.`;
    } else if (s >= 500) {
      msg = `${host} had an internal error (HTTP ${s}).`;
    } else {
      msg = `${host} refused the request (HTTP ${s}).`;
    }
    const code = s === 401 || s === 403 ? "auth_failed" : s === 429 ? "rate_limited" : s === 408 || s >= 500 ? "transient" : "permanent";
    const err = withCode(new Error(detail && !msg.includes(detail) ? `${msg} Server said: ${detail}` : msg), code);
    if (code === "rate_limited") err.retryAfterMs = retryAfterMs(res.headers?.get?.("retry-after"));
    return err;
  }

  async function readModelIds(res) {
    try {
      const raw = await res.text();
      onBytes?.({ received: bytes(raw) });
      const j = JSON.parse(raw);
      const list = Array.isArray(j?.data) ? j.data : Array.isArray(j?.models) ? j.models : [];
      return list.map((m) => m?.id ?? m?.name ?? m?.model).filter((x) => typeof x === "string");
    } catch {
      return []; // unreadable list: do not block on it
    }
  }

  async function readSSE(stream, handle) {
    const reader = stream.getReader();
    const dec = new TextDecoder();
    let buf = "";
    const flush = (block) => {
      for (const line of block.split(/\r?\n/)) {
        if (!line.startsWith("data:")) continue;
        const d = line.slice(5).trim();
        if (!d || d === "[DONE]") continue;
        handle(JSON.parse(d));
      }
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (value) {
        onBytes?.({ received: value.byteLength ?? 0 });
        buf += dec.decode(value, { stream: true });
        let m;
        while ((m = /\r?\n\r?\n/.exec(buf))) {
          flush(buf.slice(0, m.index));
          buf = buf.slice(m.index + m[0].length);
        }
      }
      if (done) break;
    }
    buf += dec.decode();
    if (buf.trim()) flush(buf);
  }

  function buildBody(req) {
    const body = {
      model: cfg.modelId,
      messages: req.messages,
      stream: true,
      stream_options: { include_usage: true },
      temperature: req.temperature ?? 0.3,
      max_tokens: req.maxTokens ?? 400,
      ...(req.seed !== undefined ? { seed: req.seed } : {}),
      ...(req.sampling ?? {}),
    };
    const tools = toOpenAITools(req.tools);
    if (tools.length) {
      body.tools = tools;
      if (req.toolChoice) body.tool_choice = req.toolChoice;
    }
    const rf = tools.length ? null : req.responseFormat; // llama.cpp rejects a grammar together with tools
    if (rf) {
      if (rf.type === "grammar") {
        if (provider === "llamacpp") body.grammar = toGbnf(rf.grammar);
        // Other providers cannot take a grammar; the prompt carries it.
      } else if (rf.type === "json_object") {
        const schema = typeof rf.schema === "string" ? safeParse(rf.schema) : rf.schema;
        if (provider === "llamacpp" && schema) {
          body.response_format = { type: "json_schema", json_schema: { name: "pocagi_reply", schema } };
        } else if (provider === "ollama" && schema) {
          body.format = schema; // Ollama's native field
          body.response_format = { type: "json_schema", json_schema: { name: "pocagi_reply", schema } }; // its /v1 shim
        } else {
          // OpenAI strict json_schema needs every field required and no extras,
          // which pocagi's widget schema is not: plain JSON mode (which also
          // demands the word "JSON" in the prompt).
          body.response_format = { type: "json_object" };
          if (!body.messages.some((m) => /json/i.test(String(m.content ?? "")))) {
            body.messages = [{ role: "system", content: "Reply with a single JSON object." }, ...body.messages];
          }
        }
      }
    }
    return body;
  }

  return eng;
}

/**
 * pocagi's grammar names rules like `text_node`; llama.cpp's GBNF allows only letters, digits and
 * dashes in a name and rejects the whole grammar otherwise (HTTP 400 "failed to parse grammar").
 * Rewrite names, leaving string literals and [character classes] alone.
 */
export function toGbnf(grammar) {
  return String(grammar).replace(/"(?:\\.|[^"\\])*"|\[(?:\\.|[^\]\\])*\]|[A-Za-z_][A-Za-z0-9_-]*/g, (m) =>
    m[0] === '"' || m[0] === "[" ? m : m.replace(/_/g, "-"),
  );
}

/** Neutral tool definitions ({name, description, parameters}) or OpenAI ones -> OpenAI `tools`. */
export function toOpenAITools(tools) {
  if (!Array.isArray(tools)) return [];
  return tools.map((t) =>
    t?.type === "function" && t.function
      ? t
      : { type: "function", function: { name: t.name, description: t.description ?? "", parameters: t.parameters ?? { type: "object", properties: {} } } },
  );
}

/**
 * Collects streamed tool calls. Provider shapes handled:
 *  - OpenAI / OpenRouter / NVIDIA: first chunk per call has `index`, `id`, `function.name`; later
 *    chunks carry only `index` and an `arguments` piece to append.
 *  - llama.cpp (--jinja): the same OpenAI delta shape.
 *  - Ollama /v1: each call arrives whole in one chunk (index may be absent, `id` present);
 *    `arguments` may be a string or, from some versions, an object.
 *  - Non-streamed replies: `message.tool_calls` with whole calls.
 * finish() parses the arguments; text that is not a JSON object sets `argumentsError`
 * (the loop returns that to the model as a tool error and never runs the tool).
 */
export function createToolCallAccumulator() {
  const slots = [];
  const byIndex = new Map();
  const byId = new Map();
  const slotFor = (item, pos) => {
    if (typeof item.index === "number") {
      if (!byIndex.has(item.index)) {
        const s = { id: "", name: "", args: "", obj: undefined };
        byIndex.set(item.index, s);
        slots.push(s);
      }
      return byIndex.get(item.index);
    }
    if (item.id && byId.has(item.id)) return byId.get(item.id);
    // No index: a new call when it names itself (id or name), else a piece of the last one.
    if (item.id || item.function?.name || !slots.length) {
      const s = { id: "", name: "", args: "", obj: undefined };
      slots.push(s);
      return s;
    }
    return slots[slots.length - 1] ?? slots[pos];
  };
  return {
    get size() { return slots.length; },
    push(list) {
      list.forEach((item, pos) => {
        if (!item || typeof item !== "object") return;
        const s = slotFor(item, pos);
        if (item.id && !s.id) {
          s.id = String(item.id);
          byId.set(s.id, s);
        }
        const f = item.function ?? {};
        if (typeof f.name === "string" && f.name && !s.name) s.name = f.name;
        if (typeof f.arguments === "string") s.args += f.arguments;
        else if (f.arguments && typeof f.arguments === "object") s.obj = f.arguments;
      });
    },
    finish() {
      return slots.map((s, i) => {
        const call = { id: s.id || `call_${i + 1}`, name: s.name, arguments: {} };
        if (s.obj !== undefined) {
          call.arguments = s.obj;
          return call;
        }
        const raw = s.args.trim();
        if (!raw) return call;
        try {
          let v = JSON.parse(raw);
          if (typeof v === "string") v = JSON.parse(v); // a double-encoded argument string
          if (v && typeof v === "object" && !Array.isArray(v)) call.arguments = v;
          else call.argumentsError = "The arguments must be a JSON object.";
        } catch {
          call.argumentsError = "The arguments are not valid JSON (the reply may have been cut off).";
        }
        return call;
      });
    },
  };
}

function withCode(err, code) {
  err.code = code;
  return err;
}

function retryAfterMs(v) {
  if (v == null || v === "") return undefined;
  const n = Number(v);
  if (Number.isFinite(n)) return Math.max(0, Math.round(n * 1000));
  const t = Date.parse(v);
  return Number.isNaN(t) ? undefined : Math.max(0, t - Date.now());
}

/**
 * Ordered fallback chain: providers = [cfg, cfg, ...] (each may use a preset). The first that
 * loads is used; when a request fails with rate_limited or transient BEFORE any text streamed,
 * the next provider takes over. auth_failed and permanent errors stop the chain (a wrong key
 * should be fixed, not skipped). `allowCloud` on the chain applies to every provider.
 */
export function createFallbackChain({ providers, makeEngine = (o) => createOpenAICompatEngine(o), onFallback, ...engineOpts } = {}) {
  const list = (providers ?? []).map((p) => dropEmpty(p));
  if (!list.length) throw new Error("The fallback chain needs at least one provider.");
  let cur = null;
  let at = -1;
  let loadArgs = null;
  const chain = {
    name: "openai",
    get capabilities() { return cur?.capabilities ?? { constrained: false }; },
    get ctx() { return cur?.ctx ?? DEFAULT_CTX; },
    get provider() { return cur?.provider; },
    get host() { return cur?.host ?? ""; },
    get lastMasked() { return cur?.lastMasked ?? {}; },
    get index() { return at; },
    async load(shared = {}, onProgress) {
      // Only non-secret, non-address settings are shared: a key must never reach another provider's host.
      const { allowCloud, maskPII, maskMode, maskSalt, contextWindow } = dropEmpty(shared);
      loadArgs = { shared: dropEmpty({ allowCloud, maskPII, maskMode, maskSalt, contextWindow }), onProgress };
      return loadFrom(0);
    },
    async chat(req, onToken) {
      for (;;) {
        let streamed = false;
        try {
          return await cur.chat(req, (t) => { streamed = true; onToken?.(t); });
        } catch (e) {
          if (streamed || !FALLBACK_ON.has(e?.code) || at + 1 >= list.length) throw e;
          onFallback?.({ from: at, code: e.code });
          await loadFrom(at + 1);
        }
      }
    },
    interrupt() { cur?.interrupt?.(); },
    async unload() { await cur?.unload?.(); cur = null; },
  };
  async function loadFrom(start) {
    let last;
    for (let i = start; i < list.length; i++) {
      await cur?.unload?.();
      cur = makeEngine(engineOpts);
      at = i;
      try {
        return await cur.load({ ...loadArgs.shared, ...list[i] }, loadArgs.onProgress);
      } catch (e) {
        last = e;
        if (!FALLBACK_ON.has(e?.code)) throw e;
      }
    }
    throw last;
  }
  return chain;
}

function safeParse(s) {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

/**
 * The engine the worker loads for a server config: a plain engine, or a fallback chain when
 * cfg.fallback lists more providers (providers = [primary, ...fallback], primary first). Each
 * provider keeps its own key; the shared settings (allowCloud, masking, contextWindow) come from
 * the load() call, so a key never reaches another provider's host.
 */
export function createServerEngine(cfg = {}, engineOpts = {}) {
  const fallback = Array.isArray(cfg.fallback) ? cfg.fallback.filter((f) => f && typeof f === "object") : [];
  if (!fallback.length) return createOpenAICompatEngine(engineOpts);
  const { fallback: _f, allowCloud: _a, maskPII: _m, maskMode: _mm, maskSalt: _ms, contextWindow: _c, ...primary } = cfg;
  return createFallbackChain({ providers: [primary, ...fallback], ...engineOpts });
}
