# LLM Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the shared layer that both the generative-UI chat and the swarm sit on: a configurable model, a single-worker runtime with a FIFO queue and live metrics, and a reusable chat-session window.

**Architecture:** All model settings move out of hardcoded constants into a `ModelConfig` that crosses into JS as JSON. One `LlmRuntime` owns the single worker and serialises generations through a FIFO queue, exposing the `load` and `tok_per_s` figures the swarm's `Hello` needs. A `SessionWindow` component renders one chat session as a draggable `egui::Window` with a stable id, so the generative-UI tab and the swarm demo screen share one implementation.

**Tech Stack:** Rust, egui/eframe, wasm-bindgen, transformers.js v3, esbuild, Bun. Tests: `cargo test` (host, pure logic), `egui_kittest` (UI), `node --test` (JS).

**Spec:** `docs/superpowers/specs/2026-09-21-generative-ui-chat-design.md` and `docs/superpowers/specs/2026-09-21-swarm-chat-design.md`

## Global Constraints

- Default model `HuggingFaceTB/SmolLM2-360M-Instruct`, dtype `q4f16` (260 MB).
- Generation is greedy: `do_sample: false`, **no `repetition_penalty`**, `max_new_tokens: 110`. Measured: penalties drop clean structured output from 3/10 to 1/10.
- Transformers.js v3 exposes the ONNX env at `env.backends.onnx`, never `env.onnx`.
- COOP/COEP must stay on every response; `SharedArrayBuffer` depends on it.
- Never forward `progress_callback` events one-for-one — coalesce in the worker.
- The bridge must null each callback when its promise settles; Rust drops its `Closure` on settle.
- One worker holds one `generator`: only one generation can run at a time.
- egui repo is edition 2024; format with `cargo fmt -p egui_demo_app`, never bare `rustfmt`.
- Rust lives in `~/wf/egui`; JS, server and docs live in `~/wf/pocagi`.

---

### Task 1: ModelConfig

**Files:**
- Create: `~/wf/egui/crates/egui_demo_app/src/apps/llm/mod.rs`
- Create: `~/wf/egui/crates/egui_demo_app/src/apps/llm/config.rs`
- Modify: `~/wf/egui/crates/egui_demo_app/src/apps/mod.rs`

**Interfaces:**
- Consumes: nothing.
- Produces: `ModelConfig { model_id: String, dtype: String, max_new_tokens: u32, do_sample: bool }`, `ModelConfig::default()`, `ModelConfig::to_json(&self) -> String`.

- [ ] **Step 1: Write the failing test**

In `config.rs`:

```rust
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_is_the_measured_configuration() {
        let c = ModelConfig::default();
        assert_eq!(c.model_id, "HuggingFaceTB/SmolLM2-360M-Instruct");
        assert_eq!(c.dtype, "q4f16");
        assert_eq!(c.max_new_tokens, 110);
        assert!(!c.do_sample, "greedy decoding is required");
    }

    #[test]
    fn to_json_emits_exactly_the_keys_the_worker_reads() {
        let json = ModelConfig::default().to_json();
        let v: serde_json::Value = serde_json::from_str(&json).expect("valid json");
        assert_eq!(v["modelId"], "HuggingFaceTB/SmolLM2-360M-Instruct");
        assert_eq!(v["dtype"], "q4f16");
        assert_eq!(v["maxNewTokens"], 110);
        assert_eq!(v["doSample"], false);
        assert!(
            v.get("repetitionPenalty").is_none(),
            "repetition penalty must never be sent: it drops clean output from 3/10 to 1/10"
        );
    }
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ~/wf/egui && cargo test -p egui_demo_app --lib config::`
Expected: FAIL — `cannot find type ModelConfig`.

- [ ] **Step 3: Write minimal implementation**

`config.rs`:

```rust
use serde::{Deserialize, Serialize};

/// Model and decoding settings, shared by every LLM feature.
///
/// Decoding is greedy on purpose. A spike measured `repetition_penalty` and
/// `no_repeat_ngram_size` dropping clean structured output from 3/10 to 1/10,
/// because a widget spec repeats attribute names by nature.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct ModelConfig {
    pub model_id: String,
    pub dtype: String,
    pub max_new_tokens: u32,
    pub do_sample: bool,
}

impl Default for ModelConfig {
    fn default() -> Self {
        Self {
            model_id: "HuggingFaceTB/SmolLM2-360M-Instruct".to_owned(),
            dtype: "q4f16".to_owned(),
            max_new_tokens: 110,
            do_sample: false,
        }
    }
}

impl ModelConfig {
    /// Serialised for the JS worker. Key names are camelCase to match the
    /// worker's destructuring.
    pub fn to_json(&self) -> String {
        serde_json::json!({
            "modelId": self.model_id,
            "dtype": self.dtype,
            "maxNewTokens": self.max_new_tokens,
            "doSample": self.do_sample,
        })
        .to_string()
    }
}
```

`llm/mod.rs`:

```rust
pub mod config;

pub use config::ModelConfig;
```

Add to `apps/mod.rs`:

```rust
pub mod llm;
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd ~/wf/egui && cargo test -p egui_demo_app --lib config::`
Expected: PASS, 2 tests.

- [ ] **Step 5: Format and commit**

```bash
cd ~/wf/egui
cargo fmt -p egui_demo_app
git add crates/egui_demo_app/src/apps/llm crates/egui_demo_app/src/apps/mod.rs
git commit -m "feat(llm): add ModelConfig with measured greedy defaults"
```

---

### Task 2: Worker accepts the config

**Files:**
- Modify: `~/wf/pocagi/src/webllm_worker.js`
- Create: `~/wf/pocagi/src/pipeline_options.js`
- Create: `~/wf/pocagi/test/pipeline_options.test.js`
- Modify: `~/wf/pocagi/package.json`

**Interfaces:**
- Consumes: the JSON shape from Task 1 (`modelId`, `dtype`, `maxNewTokens`, `doSample`).
- Produces: `buildPipelineOptions(cfg)` and `buildGenerateOptions(cfg)` from `pipeline_options.js`.

The option-building is split into its own module purely so it can be unit tested under `node --test` without a browser, a worker or a 260 MB download.

- [ ] **Step 1: Write the failing test**

`test/pipeline_options.test.js`:

```js
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPipelineOptions, buildGenerateOptions } from "../src/pipeline_options.js";

test("pipeline options carry dtype and always target wasm", () => {
  const o = buildPipelineOptions({ modelId: "m", dtype: "q4f16" });
  assert.equal(o.dtype, "q4f16");
  assert.equal(o.device, "wasm");
});

test("dtype falls back to q4f16 when absent", () => {
  assert.equal(buildPipelineOptions({}).dtype, "q4f16");
});

test("generate options are greedy and carry no repetition penalty", () => {
  const o = buildGenerateOptions({ maxNewTokens: 110, doSample: false });
  assert.equal(o.max_new_tokens, 110);
  assert.equal(o.do_sample, false);
  assert.equal(
    "repetition_penalty" in o,
    false,
    "penalties drop clean structured output from 3/10 to 1/10",
  );
  assert.equal("no_repeat_ngram_size" in o, false);
});

test("max_new_tokens falls back to 110", () => {
  assert.equal(buildGenerateOptions({}).max_new_tokens, 110);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ~/wf/pocagi && node --test test/`
Expected: FAIL — cannot find module `../src/pipeline_options.js`.

- [ ] **Step 3: Write minimal implementation**

`src/pipeline_options.js`:

```js
// Kept separate from the worker so it is unit-testable under `node --test`
// without a browser, a worker, or a 260 MB model download.

export function buildPipelineOptions(cfg) {
  return {
    dtype: cfg.dtype ?? "q4f16",
    device: "wasm",
  };
}

export function buildGenerateOptions(cfg) {
  // Greedy, and deliberately free of repetition_penalty /
  // no_repeat_ngram_size: a widget spec repeats attribute names by nature, and
  // penalising that measurably destroyed structured output.
  return {
    max_new_tokens: cfg.maxNewTokens ?? 110,
    do_sample: cfg.doSample ?? false,
  };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd ~/wf/pocagi && node --test test/`
Expected: PASS, 4 tests.

- [ ] **Step 5: Use it in the worker**

In `src/webllm_worker.js`, add the import at the top:

```js
import { buildPipelineOptions, buildGenerateOptions } from "./pipeline_options.js";
```

Replace the `init` branch's pipeline call:

```js
    if (type === "init") {
      const cfg = typeof data.config === "string" ? JSON.parse(data.config) : data;
      console.log(`Initializing model: ${cfg.modelId}`);

      lastProgressText = null;
      currentConfig = cfg;
      generator = await pipeline("text-generation", cfg.modelId, {
        ...buildPipelineOptions(cfg),
        progress_callback: postProgress,
      });
```

Add `let currentConfig = {};` next to `let generator = null;`, and replace the
generate call's options:

```js
      stoppingCriteria.reset();

      const t0 = performance.now();
      await generator(messages, {
        ...buildGenerateOptions(currentConfig),
        streamer,
        stopping_criteria: stoppingCriteria,
      });
      const elapsedMs = performance.now() - t0;

      self.postMessage({ type: "finished", data: { elapsedMs, tokens: tokenCount } });
```

Add `let tokenCount = 0;` beside `let generator = null;`, then in the `generate`
branch reset and increment it. The streamer callback becomes:

```js
      tokenCount = 0;
      const streamer = new TextStreamer(generator.tokenizer, {
        skip_prompt: true,
        skip_special_tokens: true,
        callback_function: (token) => {
          tokenCount += 1;
          self.postMessage({ type: "token", data: token });
        },
      });
```

`tokenCount` counts streamer callbacks, which is chunks rather than exact model
tokens. That is close enough for the `tok_per_s` figure the swarm gossips, and the
alternative — threading real token ids out of the generator — buys nothing here.

- [ ] **Step 6: Add the test script and verify the bundle still builds**

In `package.json` scripts, add:

```json
    "test": "node --test test/"
```

Run: `cd ~/wf/pocagi && npm test && npm run build:js`
Expected: 4 tests pass; both bundles rebuild with no error.

- [ ] **Step 7: Commit**

```bash
cd ~/wf/pocagi
git add src/pipeline_options.js src/webllm_worker.js test/ package.json
git commit -m "feat(worker): take model and decoding settings from config

Splits option building into a testable module and stops hardcoding
dtype: q4. Generation stays greedy with no repetition penalty, which a
spike measured as the difference between 3/10 and 1/10 clean structured
replies. The worker now also reports elapsed time and token count on
finish so the runtime can derive tokens/second."
```

---

### Task 3: Bridge passes config through

**Files:**
- Modify: `~/wf/pocagi/src/webllm_bridge.js`
- Modify: `~/wf/egui/crates/egui_demo_app/src/apps/browser_llm.rs`

**Interfaces:**
- Consumes: `ModelConfig::to_json()` (Task 1), worker `init` shape (Task 2).
- Produces: JS `initModel(configJson, onProgress)`; Rust `init_model(config_json: &str, on_progress: &Function)`. Rust `generate` gains no parameters. `finished` now carries `{ elapsedMs, tokens }`, surfaced to Rust in Task 4.

- [ ] **Step 1: Change the bridge signature**

In `src/webllm_bridge.js`:

```js
export async function initModel(configJson, onProgress) {
  onProgressCallback = onProgress;
  const w = ensureWorker();
  return new Promise((resolve, reject) => {
    resolveInit = resolve;
    rejectInit = reject;
    w.postMessage({ type: "init", data: { config: configJson } });
  });
}
```

Extend the `finished` case to hand the stats to the resolver:

```js
        case "finished": {
          const r = resolveGenerate;
          resolveGenerate = rejectGenerate = null;
          onTokenCallback = null;
          if (r) r(data ?? {});
          break;
        }
```

- [ ] **Step 2: Change the Rust extern**

In `apps/browser_llm.rs`:

```rust
    #[wasm_bindgen(js_namespace = webllm, catch, js_name = initModel)]
    pub fn init_model(
        config_json: &str,
        on_progress: &Function,
    ) -> Result<js_sys::Promise, JsValue>;
```

- [ ] **Step 3: Update the existing caller so the crate still compiles**

In `apps/chat_app.rs`, replace the `init_model` call:

```rust
            let promise = crate::apps::browser_llm::init_model(
                &crate::apps::llm::ModelConfig::default().to_json(),
                progress.as_ref().unchecked_ref(),
            );
```

Delete the now-unused `MODEL_ID` constant and point `MODEL_LABEL` at the config:

```rust
const MODEL_LABEL: &str = "SmolLM2-360M-Instruct";
```

- [ ] **Step 4: Verify both targets compile**

Run:
```bash
cd ~/wf/egui && cargo check -p egui_demo_app
cargo check -p egui_demo_app --target wasm32-unknown-unknown --no-default-features --features glow
```
Expected: both succeed with no errors.

- [ ] **Step 5: Verify end-to-end in a browser**

```bash
cd ~/wf/pocagi && ./build.sh
POCAGI_ROOT=$PWD/web_demo PORT=8787 bun server/app.ts
```
Open `http://pocagi.com.localhost:8787/#llmchat`, click Initialize Model, then Generate.
Expected: `crossOriginIsolated === true`, the model downloads (~260 MB, first time
only), a reply streams, and the console shows 0 errors.

- [ ] **Step 6: Commit**

```bash
cd ~/wf/egui && cargo fmt -p egui_demo_app
git add crates/egui_demo_app/src/apps/browser_llm.rs crates/egui_demo_app/src/apps/chat_app.rs
git commit -m "feat(llm): pass ModelConfig through the bridge"
cd ~/wf/pocagi
git add src/webllm_bridge.js
git commit -m "feat(bridge): accept a model config and report generation stats"
```

---

### Task 4: Generation queue and metrics

**Files:**
- Create: `~/wf/egui/crates/egui_demo_app/src/apps/llm/queue.rs`
- Modify: `~/wf/egui/crates/egui_demo_app/src/apps/llm/mod.rs`

**Interfaces:**
- Consumes: nothing at runtime — this is pure logic, deliberately free of wasm so it tests on the host.
- Produces: `GenQueue`, `GenQueue::enqueue(SessionId) -> QueuePos`, `GenQueue::start_next() -> Option<SessionId>`, `GenQueue::finish(elapsed_ms: f64, tokens: u32)`, `GenQueue::load() -> f32`, `GenQueue::tok_per_s() -> Option<f32>`, `type SessionId = u64`.

The swarm's `Hello` advertises `load` and `tok_per_s`. Because one worker holds one
`generator`, only one generation runs at a time, so `load` is queue depth against a
cap rather than a count of concurrent jobs.

- [ ] **Step 1: Write the failing test**

In `queue.rs`:

```rust
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serves_sessions_first_in_first_out() {
        let mut q = GenQueue::default();
        q.enqueue(1);
        q.enqueue(2);
        assert_eq!(q.start_next(), Some(1));
        q.finish(1000.0, 10);
        assert_eq!(q.start_next(), Some(2));
    }

    #[test]
    fn refuses_to_start_a_second_generation_while_one_runs() {
        let mut q = GenQueue::default();
        q.enqueue(1);
        q.enqueue(2);
        assert_eq!(q.start_next(), Some(1));
        assert_eq!(q.start_next(), None, "only one worker, so only one generation");
    }

    #[test]
    fn load_is_queue_depth_against_the_cap() {
        let mut q = GenQueue::default();
        assert_eq!(q.load(), 0.0);
        for i in 0..GEN_QUEUE_CAP {
            q.enqueue(i as u64);
        }
        assert_eq!(q.load(), 1.0);
    }

    #[test]
    fn load_is_clamped_when_the_queue_exceeds_the_cap() {
        let mut q = GenQueue::default();
        for i in 0..(GEN_QUEUE_CAP * 3) {
            q.enqueue(i as u64);
        }
        assert_eq!(q.load(), 1.0, "load must never exceed 1.0");
    }

    #[test]
    fn tok_per_s_is_unknown_until_a_generation_completes() {
        let mut q = GenQueue::default();
        assert_eq!(q.tok_per_s(), None);
        q.enqueue(1);
        q.start_next();
        q.finish(2000.0, 40);
        assert_eq!(q.tok_per_s(), Some(20.0));
    }

    #[test]
    fn a_zero_length_generation_does_not_divide_by_zero() {
        let mut q = GenQueue::default();
        q.enqueue(1);
        q.start_next();
        q.finish(0.0, 5);
        assert_eq!(q.tok_per_s(), None, "cannot derive a rate from zero elapsed time");
    }

    #[test]
    fn position_reports_where_a_session_sits() {
        let mut q = GenQueue::default();
        assert_eq!(q.enqueue(1), QueuePos::Next);
        assert_eq!(q.enqueue(2), QueuePos::Behind(1));
    }
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ~/wf/egui && cargo test -p egui_demo_app --lib queue::`
Expected: FAIL — `cannot find type GenQueue`.

- [ ] **Step 3: Write minimal implementation**

```rust
use std::collections::VecDeque;

pub type SessionId = u64;

/// Queue depth treated as full load. Chosen so a handful of waiting sessions
/// reads as busy to the swarm without pinning `load` at 1.0 constantly.
pub const GEN_QUEUE_CAP: usize = 4;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum QueuePos {
    /// Will be served by the next `start_next`.
    Next,
    /// This many sessions are ahead.
    Behind(usize),
}

/// Serialises generations across sessions.
///
/// One worker holds one `generator`, so exactly one generation may run at a
/// time. `load` is therefore queue depth against a cap, not a count of
/// concurrent jobs.
#[derive(Default)]
pub struct GenQueue {
    waiting: VecDeque<SessionId>,
    running: Option<SessionId>,
    last_tok_per_s: Option<f32>,
}

impl GenQueue {
    pub fn enqueue(&mut self, session: SessionId) -> QueuePos {
        self.waiting.push_back(session);
        let ahead = self.waiting.len() - 1 + usize::from(self.running.is_some());
        if ahead == 0 {
            QueuePos::Next
        } else {
            QueuePos::Behind(ahead)
        }
    }

    pub fn start_next(&mut self) -> Option<SessionId> {
        if self.running.is_some() {
            return None;
        }
        self.running = self.waiting.pop_front();
        self.running
    }

    pub fn finish(&mut self, elapsed_ms: f64, tokens: u32) {
        self.running = None;
        if elapsed_ms > 0.0 && tokens > 0 {
            self.last_tok_per_s = Some((f64::from(tokens) / (elapsed_ms / 1000.0)) as f32);
        }
    }

    pub fn running(&self) -> Option<SessionId> {
        self.running
    }

    pub fn load(&self) -> f32 {
        let depth = self.waiting.len() + usize::from(self.running.is_some());
        (depth as f32 / GEN_QUEUE_CAP as f32).min(1.0)
    }

    pub fn tok_per_s(&self) -> Option<f32> {
        self.last_tok_per_s
    }
}
```

Add to `llm/mod.rs`:

```rust
pub mod queue;

pub use queue::{GEN_QUEUE_CAP, GenQueue, QueuePos, SessionId};
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd ~/wf/egui && cargo test -p egui_demo_app --lib queue::`
Expected: PASS, 7 tests.

- [ ] **Step 5: Commit**

```bash
cd ~/wf/egui && cargo fmt -p egui_demo_app
git add crates/egui_demo_app/src/apps/llm/queue.rs crates/egui_demo_app/src/apps/llm/mod.rs
git commit -m "feat(llm): add generation queue with load and tok/s metrics"
```

---

### Task 5: Reusable session window

**Files:**
- Create: `~/wf/egui/crates/egui_demo_app/src/apps/llm/session_window.rs`
- Modify: `~/wf/egui/crates/egui_demo_app/src/apps/llm/mod.rs`

**Interfaces:**
- Consumes: `SessionId` (Task 4).
- Produces: `SessionWindow { id: SessionId, title: String, open: bool }`, `SessionWindow::new(id) -> Self`, `SessionWindow::show(&mut self, ctx: &egui::Context, add_contents: impl FnOnce(&mut egui::Ui))`, `SessionWindow::egui_id(&self) -> egui::Id`.

Both the generative-UI tab and the swarm demo screen render sessions with this, so
neither owns window chrome.

- [ ] **Step 1: Write the failing test**

```rust
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_are_stable_and_distinct_per_session() {
        let a = SessionWindow::new(1);
        let b = SessionWindow::new(2);
        assert_eq!(a.egui_id(), SessionWindow::new(1).egui_id(), "id must be stable across frames");
        assert_ne!(a.egui_id(), b.egui_id(), "two sessions must not share a window id");
    }

    #[test]
    fn sessions_are_titled_and_open_by_default() {
        let w = SessionWindow::new(3);
        assert_eq!(w.title, "Session 3");
        assert!(w.open);
    }
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ~/wf/egui && cargo test -p egui_demo_app --lib session_window::`
Expected: FAIL — `cannot find type SessionWindow`.

- [ ] **Step 3: Write minimal implementation**

```rust
use super::SessionId;

/// One chat session rendered as a floating window.
///
/// Sessions are created at runtime, so they cannot be `Box<dyn Demo>`:
/// `Demo::name()` returns `&'static str` and is used as a `BTreeSet<String>`
/// key. The window id is derived from the session id instead.
#[derive(Clone, Debug)]
#[cfg_attr(feature = "serde", derive(serde::Deserialize, serde::Serialize))]
pub struct SessionWindow {
    pub id: SessionId,
    pub title: String,
    pub open: bool,
}

impl SessionWindow {
    pub fn new(id: SessionId) -> Self {
        Self {
            id,
            title: format!("Session {id}"),
            open: true,
        }
    }

    pub fn egui_id(&self) -> egui::Id {
        egui::Id::new(("pocagi_session", self.id))
    }

    pub fn show(&mut self, ctx: &egui::Context, add_contents: impl FnOnce(&mut egui::Ui)) {
        let mut open = self.open;
        egui::Window::new(&self.title)
            .id(self.egui_id())
            .open(&mut open)
            .resizable(true)
            .collapsible(true)
            .default_width(360.0)
            .show(ctx, |ui| add_contents(ui));
        self.open = open;
    }
}
```

Add to `llm/mod.rs`:

```rust
pub mod session_window;

pub use session_window::SessionWindow;
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd ~/wf/egui && cargo test -p egui_demo_app --lib session_window::`
Expected: PASS, 2 tests.

- [ ] **Step 5: Add a rendering test with kittest**

This goes in `session_window.rs` as a unit test, **not** in `tests/`. `lib.rs` declares
`mod apps;` privately, so an integration test cannot reach `SessionWindow` without
widening upstream visibility. Dev-dependencies are available to in-crate unit tests,
so `egui_kittest` works here.

`Harness` has no context-based constructor — only `new_ui`, `new_ui_state` and
`new_eframe` — and `SessionWindow::show` takes a `&Context`, so the test reaches it
via `ui.ctx()`.

Append to the existing `mod tests` in `session_window.rs`:

```rust
    #[test]
    fn two_session_windows_render_with_their_contents() {
        let mut a = SessionWindow::new(1);
        let mut b = SessionWindow::new(2);

        let mut harness = egui_kittest::Harness::new_ui(move |ui| {
            let ctx = ui.ctx().clone();
            a.show(&ctx, |ui| {
                ui.label("first body");
            });
            b.show(&ctx, |ui| {
                ui.label("second body");
            });
        });

        harness.run();

        use egui_kittest::kittest::Queryable as _;
        harness.get_by_label("Session 1");
        harness.get_by_label("Session 2");
        harness.get_by_label("first body");
        harness.get_by_label("second body");
    }
```

- [ ] **Step 6: Run the rendering test**

Run: `cd ~/wf/egui && cargo test -p egui_demo_app --lib session_window::`
Expected: PASS, 3 tests.

- [ ] **Step 7: Commit**

```bash
cd ~/wf/egui && cargo fmt -p egui_demo_app
git add crates/egui_demo_app/src/apps/llm/session_window.rs \
        crates/egui_demo_app/src/apps/llm/mod.rs
git commit -m "feat(llm): add reusable draggable session window"
```

---

### Task 6: Repair the demo-app snapshot test

**Files:**
- Modify: `~/wf/egui/crates/egui_demo_app/tests/test_demo_app.rs` (only if needed)
- Modify: snapshot images under `~/wf/egui/crates/egui_demo_app/tests/snapshots/` (only if needed)

The default anchor was changed to `Anchor::LlmChat`, so the app no longer opens on
the demo gallery. `tests/test_demo_app.rs` builds `WrapApp` and snapshots it, so it
may now be comparing against stale images. This task confirms whether that is true
and fixes it, rather than leaving a known-suspect test in the tree.

- [ ] **Step 1: Run the existing test to find out**

Run: `cd ~/wf/egui && cargo test -p egui_demo_app --test test_demo_app`
Expected: either PASS (the test iterates anchors explicitly and is unaffected — record
this and skip to Step 4) or FAIL on a snapshot diff.

- [ ] **Step 2: If it failed, inspect the diff before regenerating**

Run: `ls ~/wf/egui/crates/egui_demo_app/tests/snapshots/`

Open the `*.diff.png` that the failure names. Confirm the only change is the
initially selected tab. If anything else moved, stop — that is a real regression
from the default-anchor change, not a stale snapshot.

- [ ] **Step 3: Regenerate only if the diff is exactly the expected change**

Run: `cd ~/wf/egui && UPDATE_SNAPSHOTS=true cargo test -p egui_demo_app --test test_demo_app`

Snapshot PNGs are tracked with Git LFS in this repo; confirm `git lfs install` has
been run before committing images.

- [ ] **Step 4: Run the whole crate's tests**

Run: `cd ~/wf/egui && cargo test -p egui_demo_app`
Expected: all tests pass, including Tasks 1, 4 and 5.

- [ ] **Step 5: Commit**

```bash
cd ~/wf/egui
git add crates/egui_demo_app/tests
git commit -m "test: refresh demo app snapshots for the LlmChat default anchor"
```

---

## Done when

- `cargo test -p egui_demo_app` passes, including the queue, config and window tests.
- `npm test` in `~/wf/pocagi` passes.
- `./build.sh` succeeds and the chat still works at `http://pocagi.com.localhost:8787/#llmchat`
  with 0 console errors, now loading SmolLM2-360M rather than Qwen.
- Nothing is deployed. Deployment happens after Plan 1.
