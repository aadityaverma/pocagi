# Agent loop (B7)

pocagi's in-browser tool-calling loop. Our own loop (`src/agent/loop.js`, plain JS, no
dependencies) is the default. The KISS wasm kernel is an optional second backend behind the
same interface (`src/agent/kiss_backend.js`), off by default and never committed here.

## Interface

```js
import { createLoop, createPocagiTools } from "./src/agent/index.js";

const loop = await createLoop({
  agentBackend: "pocagi",          // or "kiss" (needs kiss.url or kiss.loader)
  engine,                          // an Engine (src/ui/engine.js); tools need capabilities.tools === true
  tools: createPocagiTools({ search, fetch: { enabled: false }, onWidget, onSources }),
  approve: async ({ tool, args, cost, id }) => boolean,  // asked for every non-read-only tool
  limits: { maxTurns: 8, maxToolResultBytes: 16384, maxTotalToolBytes: 262144, budget: Infinity,
            maxHistoryMessages: 60, maxHistoryBytes: 262144 },
  onEvent: (e) => {},              // metadata only unless eventContent: true
  eventContent: false,
  system: "optional system prompt",
  maxTokens: 1024, temperature: 0.3,
});
const out = await loop.run(messages, { signal });
// out = { text, stopReason: "stop" | "length" | "aborted", turns, messages, toolRuns, used: { cost, bytes } }
```

`createAgentLoop(opts)` (from `loop.js`) is the same thing without the async backend switch.
`messages` are OpenAI-style: `{role, content}`, assistant `tool_calls`, and `{role:"tool", tool_call_id, content}`.
`out.messages` is the whole history including the new turns, ready for the next `run`. One `run` at a time per loop.

A tool is `{ name, description, parameters (JSON schema, type object), readOnly, cost, execute(args, { signal, id }) }`.
`execute` returns a string, `{ content, isError }`, or any JSON value. Arguments are checked against
`parameters` before `execute` runs (type, required, properties, additionalProperties:false, enum,
const, items, min/max length, items and value).

## Tools (`src/agent/tools.js`)

| tool | read-only | what it does |
|---|---|---|
| `render_widget` | yes | runs `parseAndValidate` (the 37-widget contract). Repairs such as `reordered_text` pass with a note; any other issue goes back to the model, which retries. Valid nodes go to `onWidget`. |
| `web_search` | yes | B3's `createSearch()` (masked query, metered, its own opt-in). Returns `{query, results:[{n,title,url,snippet}], errors?}`; the source list goes to `onSources`. Registered only when a search instance is given. |
| `fetch` | yes | one public page as text. Off unless `fetch.enabled`. http(s) only; no local or private hosts, no credentials in URLs; B3's `checkDomain` allow/deny (also after redirects); timeout, byte cap and character cap; bytes to `onBytes`. |
| `highlight` | yes | stub until B5 (`onHighlight`). |
| `click` | **no** | stub until B5 (`onClick`). Every click is approved. |
| `companion_call` | **no** | stub for the companion's MCP tools (`callCompanion`). Its own approval gate also applies. |

## The approval rule

One rule: read-only tools run on their own; everything else (clicks, companion/MCP calls,
paid APIs) waits for `approve({tool, args, cost, id})`. A tool is read-only only when it says
`readOnly: true`; the default is "needs approval". No `approve` function means "denied". After
the approval resolves, the abort signal is checked again: an Approve pressed after Stop does
nothing. A denial goes back to the model as `Error (denied): ...`.

## Abort

`run(messages, { signal })`. After `signal` aborts:
- no model call starts (an already aborted signal means no call at all), and the running one
  is cancelled (`req.signal` and `engine.interrupt()`);
- no tool starts; a running tool's late result is ignored, and `run` returns at once with
  `stopReason: "aborted"` (a JS promise cannot be cancelled, so tools should honour their `signal`);
- a pending approval is abandoned;
- every tool call in `out.messages` has an answer (`Error (aborted)`), so the history stays valid.

## Limits

Hitting a limit throws an `AgentError` with `code`, `limit`, `turns` and `messages` (the history
so far, every call answered with `Error (not_run)`):

| code | when |
|---|---|
| `max_turns` | the model still asks for tools on turn `maxTurns`. Those calls are not run. |
| `budget_exceeded` | running a tool would push the sum of tool `cost`s past `budget`. That tool is not run. |
| `tool_bytes_exceeded` | tool results in one run pass `maxTotalToolBytes`. |

A single result longer than `maxToolResultBytes` is cut on a character boundary and ends with
`[truncated: the tool result was N bytes, the limit is M]`, so the model knows. Engine errors
(`rate_limited` with `retryAfterMs`, `auth_failed`, `transient`, `permanent`) pass through unchanged.

## Errors that go back to the model

Tool problems are tool results, never exceptions: `Error (<code>): <message>` with codes
`unknown_tool`, `invalid_arguments` (schema problems, or arguments that were not a JSON object),
`invalid_widget`, `denied`, `not_available`, and a thrown error's own `code` (`blocked`,
`timeout`, `rate_limited`, ...). Thrown messages are cut to 500 characters and bearer/`sk-` tokens are scrubbed.

## History trimming

Before each model call the history is cut to `maxHistoryMessages` / `maxHistoryBytes`. Messages
are grouped into units (an assistant tool-call message plus its results is one unit); the oldest
units go first; system messages and the last user message are always kept; a call never loses
its result. Orphan tool results in the input are dropped, and a call without a result gets
`Error (not_run)`.

## Privacy

- Nothing in `src/agent/` writes to the console (the scenario suite captures the console and fails on any output).
- Events are metadata (`run_start`, `model_call`, `text_delta {chars}`, `tool_calls {id,name}`,
  `tool_start`, `approval_request`, `approval_result`, `tool_result {ok,bytes,truncated,ms}`,
  `limit`, `run_end`). Text, arguments and results are added only with `eventContent: true`
  (the UI needs it to stream the answer). A throwing `onEvent` is ignored, silently.
- On a cloud host the engine masks personal data (card, Aadhaar, PAN, email, phone) in prompts,
  in text parts, in tool-call arguments and in tool results (`maskMessages`), unless `maskPII: false`.
- Search and fetch are opt-in, metered, and use B3's domain lists. Page content is never logged.

## Engines and tool calling

`capabilities.tools === true` (the OpenAI-compatible engine and its fallback chain) turns the
loop on. Engines without it (WebLLM SmolLM2, transformers.js) get one plain chat and no tools.

The OpenAI-compatible engine sends `tools` as `{type:"function", function:{name, description, parameters}}`
and returns `toolCalls: [{id, name, arguments, argumentsError?}]`:

| provider | stream shape handled |
|---|---|
| OpenAI, OpenRouter, NVIDIA | `delta.tool_calls[i]` with `index`; `id` and `name` first, `arguments` pieces appended by index |
| llama.cpp (`llama-server --jinja`) | the same OpenAI shape. Without `--jinja` the server refuses `tools`; the engine reports a `permanent` error saying so. No grammar or `response_format` is sent with tools (llama.cpp rejects the pair). |
| Ollama `/v1` | each call whole in one chunk; `index` may be missing (matched by `id`); `arguments` may be an object; `finish_reason` may be `stop` |
| any, not streamed | `message.tool_calls` |

Arguments that are not a JSON object (for example cut off by `max_tokens`) set `argumentsError`;
the loop returns it to the model and never runs that call. An aborted reply returns no tool calls.

## Switching backend

Setting `agentBackend: "pocagi" | "kiss"`. For KISS:

```js
await createLoop({ agentBackend: "kiss", kiss: { url: "/vendor/kiss/kiss_core_wasm.js" /*, wasmUrl */ }, ...opts });
// Node: import { kissLoaderFromDir } from "./src/agent/kiss_node_loader.js";
//       kiss: { loader: kissLoaderFromDir("/path/to/pkg/") }
```

The browser needs CSP `'wasm-unsafe-eval'` for the wasm. Same results, events and errors as our
loop; the shared suite (`test/agent_scenarios.test.js`) runs both. KISS limits: at most 63 turns
here (64 in KISS, one kept for the limit check), 1 MiB per tool result inside KISS. The adapter
works around the problems the spike found: KISS calls the model after an abort (the provider
refuses once stopped), a late approval (the shared gate re-checks), trimming that orphans tool
results (a fresh KISS agent per run; requests are built and trimmed by our core), a silent turn
limit (counted and raised as `max_turns`), console output on error paths (no handler or emit is
given to KISS), and parallel tools (registered as sequential). The last message of the history
must be a user message.

### KISS version pin and build

Pinned: KISS commit `c454bd8` (v0.0.51, MIT), crate `kiss-core-wasm`. Built with Rust 1.100 and
the wasm-bindgen CLI 0.2.127:

```sh
git clone https://github.com/racetozero/kiss && cd kiss && git checkout c454bd8
rustup target add wasm32-unknown-unknown
cargo build -p kiss-core-wasm --target wasm32-unknown-unknown --release
wasm-bindgen --target web --out-dir pkg target/wasm32-unknown-unknown/release/kiss_core_wasm.wasm
```

The CLI version must equal the `wasm-bindgen` crate version that `Cargo.lock` resolves; if they
differ, pin the crate (`cargo update -p wasm-bindgen --precise 0.2.127`) or install the matching
CLI. The output is `pkg/kiss_core_wasm.js` + `pkg/kiss_core_wasm_bg.wasm` (about 680 KB raw, 214 KB gzipped).
Serve those two files yourself; they are not part of this repository. Tests look in
`/home/aditya/wf/b7-kiss/pkg/` (override with `KISS_PKG`) and skip the KISS runs when it is absent.

## Tests

- `test/agent_engine_tools.test.js`: stream fixtures per provider (`test/fixtures/tool_streams.json`), abort, masking, `--jinja` error.
- `test/agent_scenarios.test.js`: the shared scenario suite on both backends, and the single-shot fallback.
- `test/agent_core_tools.test.js`: core helpers and tools.
- `test/agent_llamacpp_live.test.js`: optional; `POCAGI_LIVE_LLAMACPP=1` with B2's llama-server (`--jinja`) on 127.0.0.1:8091. It never starts a server.
