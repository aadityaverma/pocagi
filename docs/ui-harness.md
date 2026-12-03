# Generative UI harness (37 node types)

A 360M model (SmolLM2-360M-Instruct, q4f16, ~260 MB) running in the browser via
WebLLM returns structured JSON that drives egui widgets. The harness is
model- and engine-agnostic: prompt engineering, constrained decoding and the
deterministic checks are separate layers, each testable without a browser.

```
user text
  -> prompt.js        system prompt + 3 complete few-shot replies          (prompt engineering)
  -> catalog.js       JSON schema -> response_format                       (constrained decoding)
  -> Engine.chat()    webllm (WebGPU, xgrammar)  |  transformers (wasm, no grammar)
  -> raw JSON text    streamed; egui shows the first text node's prose
  -> validate         Rust ui_nodes::validate  (JS twin: deterministic.js) (deterministic layer)
  -> render           ui_nodes::render -> egui widgets
```

| layer | file(s) | model-specific? |
|-------|---------|-----------------|
| node catalog (single source of truth) | `src/ui/catalog.js` | no |
| prompt | `src/ui/prompt.js` | no (examples only) |
| engines | `src/ui/engine.js`, `engines/{webllm,transformers}.js` | the only runtime-specific code |
| model id mapping | `src/ui/models.js` | one line per model |
| intent router | `src/ui/route.js` | no |
| deterministic validator | `src/ui/deterministic.js`, Rust `apps/ui_nodes/validate.rs` | no |
| eval | `src/ui/eval/` | no |

Contract: `docs/ui-node-contract.md`. Both validators pass the same 60 golden
fixtures (`test/fixtures/ui_nodes_cases.json`). Every egui element and what became
of it: `docs/egui-element-map.md`.

An engine is anything with `load / chat / interrupt / unload` and
`capabilities.constrained`. Without constrained decoding the harness simply omits
`response_format`; the prompt and validator carry the load (the eval's "off" arm).

## Running things

```bash
cd pocagi
npm test                                   # 109 JS tests
npm run build:js                           # worker, bridge, eval bundle
python3 -m http.server 8801 &              # then open http://localhost:8801/eval/
#   uiEval.start({arms:[{name:"on",constraint:"schema"},{name:"off",constraint:"none"}]})
#   read uiEval.state.result.table when state.status === "done"
./build.sh                                 # full egui web build -> web_demo/
cd ../egui && cargo test -p egui_demo_app --lib   # 313 Rust tests
```

## Measured result (30 fixed prompts, T=0.3, seed 7, Apple M-series WebGPU)

Raw records: `docs/eval/2026-12-03-final-records.json`.

| metric | grammar on | grammar off | on, no penalties |
|---|---|---|---|
| strict parse rate (raw is valid JSON) | **100%** | 0% | 93% |
| lenient parse rate (after salvage) | 100% | 37% | 90% |
| validation pass rate (no repair needed) | **87%** | 37% | 63% |
| placeholder rate | 13% | 0% | 10% |
| replies with >=1 interactive widget | **100%** | 7% | 90% |
| cut off at max tokens | 0% | 3% | 7% |
| avg nodes / reply | 2.57 | 0.47 | 2.47 |
| avg distinct node types | 2.20 | 0.47 | 2.03 |
| avg latency (s) | 1.9 | 1.9 | 2.5 |

"Grammar off" uses the same prompt, temperature and sampling; only
`response_format` differs. Its 0.47 average nodes mostly reflects the
parse-failure fallback (a single prose node, counted as 0 generated nodes).
The 0% placeholder rate there is not a win: unparseable replies never reach
the placeholder check. Placeholder rate is counted per reply where the
validator dropped a placeholder; the rendered UI never contains one.

### What the measurements changed

1. **Schema floor.** The first run allowed a one-node array: the model wrote a
   title and stopped (0% of replies had a widget). Requiring a second node fixed
   that, but it then filled the slot with a `heading` (24/30), leaving 30% with no
   widget. The second node must now be an interactive widget: 70% -> 100%.
2. **Shorter `md`.** 400 -> 200 chars. Runaway strings (`*****`, `1000000000…`, 🍄🍄🍄)
   filled the old limit and hit the token cap.
3. **Sampling penalties** `frequency 0.4 / presence 0.4` (on this constrained path
   only; the earlier finding that penalties hurt applied to the unconstrained 7-tag
   DSL): validation pass 63% -> 87%, duplicates 6 -> 0, cutoffs 7% -> 0%.
4. **Deterministic rules added from observed output:** drop duplicate nodes, drop
   strings containing `{{template}}` or HTML tags.
5. **Temperature** 0.2 / 0.3 / 0.5 gave the same pass rate (87%); 0.3 kept.
6. **EBNF vs schema.** The EBNF grammar with counted repetition (`char{1,200}`) took
   ~40-60 s per reply against ~2 s for the JSON schema, so the schema is the shipped
   path. `replyEbnf()` and `constraint: "ebnf"` remain for experimentation.

### Known limits

- Prose quality is the weak point. The grammar guarantees shape, not sense: the
  leading text is sometimes gibberish (a 360M model). The validator drops template
  and HTML leaks but cannot judge meaning.
- n = 30 per arm; differences of one or two replies are noise. The large gaps
  (parse, widget rate, pass rate) are not.
- The worker bundle is 8.6 MB because both engines are bundled; splitting the
  transformers engine out would shrink it.
- Latency: ~2 s per reply is the eval figure (main thread). In the app, the first generation took roughly 15 s by eye and was not timed; warm-up vs worker overhead is unresolved.
- Verified in the real app twice ("plan a 4 day trip to Kyoto": prose streamed, then badge + section rendered;
  "settings for a smart thermostat": rendered a badge but weak content, with a stray `**`
  shown literally because the model left a marker unmatched). Screenshots: `docs/eval/app-0*.png`.


## v2: 17 more elements (28 total)

Added after scanning every egui widget, container and demo window
(`docs/egui-element-map.md`): `switch radio number input color date rating sortable
divider spinner callout stat kv table tabs tree code`. The app has a **Node gallery
(no model needed)** header that renders all 28 from `test/fixtures/gallery.json`;
all six pages were checked in the real browser (drag-and-drop reorder on `sortable`
included: Stage files / Commit / Push -> Commit / Push / Stage files).

### Profiles and the trade-off

`core` (original 11 types) or `full` (all 28), chosen per request (the app's
"All elements" toggle; default on). 30 base prompts, T=0.3, seed 7
(`docs/eval/2026-12-03-v2-records.json`):

| metric | core, no hint | full + hint | grammar off |
|---|---|---|---|
| strict parse | 97% | 97% | 3% |
| validation pass (no repair) | **97%** | 87% | 27% |
| >=1 interactive node | **100%** | 90% | 20% |
| avg distinct node types | 2.23 | **2.57** | 0.73 |
| avg latency (s) | **1.6** | 2.7 | 3.8 |

28 types cost about 10 points of validation pass and ~1 s of latency on simple
requests, in exchange for variety. `core` is the safer choice for plain checklist /
settings requests.

### The 360M model under-uses the new elements

On 20 rich prompts (`RICH_PROMPTS`: contact form, book an appointment, compare
laptops, python loop, rank languages, folder structure...), with the full schema and
no help, the model produced almost none of the new nodes: types seen were
`checkbox`, `section`, `checklist`, `code`, `spinner` and one `rating`. It never
produced `input`, `date`, `table`, `sortable` or `tree` for the prompts that asked for
them. So selection is done in code:

- **Router** (`src/ui/route.js`): keyword rules map the request to up to 3 fitting
  types ("book a dentist appointment" -> `date`). The harness appends a one-line hint to
  the model's last user turn (the caller's history is not changed).
- Effect on the 20 rich prompts (records not saved for this run): validation pass
  85% -> 95%, placeholder 10% -> 5%, and **11 of 20 replies used a routed type**
  (`input`, `date`, `tree`, `tabs`, `radio`, `progress`...). The other 9 still fell
  back to familiar nodes. In the app, "book a dentist appointment" returned two
  checkboxes and a combo with no `date`.

### Why routing only hints, and does not narrow the schema

The stronger version also narrowed the schema's first widget slot to the routed
types. It is implemented (`route: "narrow"`) and **not** the default, because:

1. **Every distinct schema costs a ~10-15 s grammar compile** (xgrammar in WASM).
   Per-request narrowing makes nearly every request a new schema.
2. **Several distinct compiles in a row abort the WASM runtime** (`Aborted()` in the
   worker); the engine is dead afterwards and every later request fails in 0 ms.
   Seen in a 20-prompt run: request 1 compiled, request 2 aborted, requests 3-12 failed.

So there is one constant schema per profile, compiled once and **warmed up at model
load** (`warmUp`, a 1-token constrained request), so the user's first message does not
pay the compile.

### Schema size

Inlining each leaf schema (`section` repeats all of them, and `section` is allowed in
two array slots) produced a 28.7 KB schema with every leaf ~5 times, and the compiler
aborted on it. Nodes are now defined once in `$defs` and referenced: 9.9 KB (full) /
3.6 KB (core). `pattern` regexes on date/color were replaced by length/enum checks; this
did not change compile time (~10 s either way), so the validator remains the authority
on date and colour validity.

### A bug the fixtures found

The placeholder rule treated a bare `Name`, `Title` or `Value` as a template leak. They
are ordinary form labels and table headers, and the new `input`, `kv` and `table` nodes
would have lost them constantly. The rule now needs a number (`Name 2`). This was
probably also dropping valid nodes in the v1 eval.

### Not done / known limits

- The router is keywords, not understanding: phrasing it has no rule for gets no hint.
- 9 of 20 rich prompts still ignore the hint. A real fix needs either a smaller grammar
  (compile cost scales with schema size), a larger model, or a re-ask with a narrowed
  schema, none of which is shipped.
- `image` is deliberately not exposed (model-controlled network fetches).
- JavaScript borrows egui's `cpp` highlighting and Bash borrows `python`; JSON, HTML and
  SQL render unhighlighted. Bold uses the theme's strong colour (egui has no bold face).
- Rich-set run records were not saved (only the 30-prompt records are on disk); the rich
  numbers above are as read from the eval page.


## v3: charts, graphs and diagrams (37 node types)

Nine visualisation nodes, built on `egui_plot` 0.36, `egui_graphs` 0.31 and a port of
`egui-cfg`, and chosen from Rerun's `plots` and `graphs` examples. The mapping of every
source visualisation to a node is in `docs/viz-element-map.md`; the contract is in
`docs/ui-node-contract.md`.

| node | renders with | node | renders with |
|---|---|---|---|
| `chart` (line, step, area, scatter) | `egui_plot` Line / FilledArea / Points | `timeline` | `egui_plot` Polygons per segment |
| `bars` | `egui_plot` BarChart | `graph` (force, tree, grid, circle, random) | `egui_graphs` + petgraph |
| `boxplot` | `egui_plot` BoxPlot | `cfg` | `egui-cfg` ported to egui 0.35 (rust-sugiyama) |
| `band` | `egui_plot` FilledArea + Line | `bubbles` | deterministic circle packing |
| `heatmap` | `egui_plot` Heatmap | | |

All nine were checked in the real browser through the gallery (three new pages: Charts,
Distributions and time, Graphs), and a model reply was rendered end to end
("market share of the top browsers" -> `bubbles`).

### Integrating third-party egui crates

- crates.io `egui_plot` / `egui_graphs` depend on the *registry* egui. The workspace has a
  `[patch.crates-io]` pointing every egui crate at this checkout, so the build has one egui
  (`cargo tree -d` shows no duplicates). Releases matching egui 0.35: `egui_plot` 0.36,
  `egui_graphs` 0.31. (Today's `egui_plot` 0.39 needs egui 0.38.)
- `egui-cfg` is published only for egui 0.32, so it was **vendored and ported** (MIT notice kept
  at the top of `cfg_view.rs`).
- `egui_graphs` -> `rand` 0.9 -> `getrandom` 0.3 needs `--cfg getrandom_backend="wasm_js"` on
  wasm; `pocagi/build.sh` now sets it.
- The new dependencies turn on egui's `serde`, after which `egui_extras`' date-picker (state
  stored with `get_persisted`) stopped compiling in the release build. It passed `cargo check`
  and failed only in `build.sh`, because the feature sets differ. Fixed by enabling
  `egui_extras/serde` in the demo app.

### Profiles are four now, and switching needs a fresh worker

`core` (11), `full` (28 non-visualisation), `viz` (core + the 9 = 20), `all` (37); the app has an
**Elements** selector. Several distinct grammar compiles in one WASM instance abort it, so the
bridge **terminates the worker and starts a fresh one** on a profile change (the grammar is
compiled once per worker, at init). This was verified in the app (switching to "Charts and
graphs" and generating).

### Dynamic few-shot, because the model picked `chart` for everything

On 20 visualisation prompts (`VIZ_PROMPTS`; `viz` profile, routing hint on), the model
produced *a* visualisation in 80-95% of replies but the **right** one in only 7 of 20:
boxplot, bubbles, timeline and cfg requests all came back as `chart` or `bars`; the hint barely
changed it. The prompt had shown several visualisations per example, and the model copied the
first. Fix: **one example per element, and only the examples for the routed types** go into the
prompt (`focusExamples`, best match last, at most 2). The schema stays constant, so there is
no extra compile, and the prompt is shorter.

| (20 viz prompts, `viz` profile, routing hint) | focused examples | static examples |
|---|---|---|
| expected visualisation present | **13 / 20** | 8 / 20 |
| strict parse | **100%** | 85% |
| validation pass (no repair) | **80%** | 65% |
| cut off at max tokens | **0%** | 15% |
| avg latency | **4.2 s** | 8.4 s |

Records: `docs/eval/2026-12-04-viz-focus-records.json`. Per element with focusing: chart 4/4,
boxplot 2/2, heatmap 2/2, band 1/1, bubbles 1/1, graph 2/4, cfg 1/2, **bars 0/2, timeline 0/2**
(the model chose a `chart` for both bar-chart prompts; for the timelines it drew a chart).

An earlier 3-arm run (`viz+hint`, `viz` without hint, `all+hint`) found the same
7/20, 6/20 and 7/20 and 100% strict parse for `all`; its records were overwritten by the run above and
are not on disk (numbers are as read from the page).

### Bugs the real browser found (kittest could not)

1. **Graphs scrolled into view were blank.** The fit-to-screen frame counter ticked while the
   graph was clipped out of view. Graphs now skip building and counting while off-screen.
2. **Partially visible graphs were fitted against a clipped area** (a 3-node Markov chain showed
   two nodes). The fit now waits until the graph is mostly visible, and each graph has a
   "Fit view" button.

### Known limits

- The values are the model's: the browser-share bubbles summed to 310 "percent". Shape and
  validity are guaranteed; truthfulness is not.
- Elements the model still rarely picks: `bars` and `timeline` (0/2 each in the focused run).
- Graph node selection, drag and zoom are covered by native kittests only, not driven in the
  browser; the `sortable` drag was (v2).
- rust-sugiyama writes ~45 INFO lines to the browser console per cfg layout (once per data
  change).
- 37 types = 16 KB schema in the `all` profile; its first compile is about 10-15 s.

## Conversations, models and context (2026-12-04)

### Continuous conversation
Every reply stays interactive. Widget changes since the last send are captured
(`ui_nodes/changes.rs`) and appended to the next user turn after the marker
`My changes to your UI:`; routing reads only the typed text. Multi-turn eval
(`src/ui/eval/conversation.js`, 8 two-turn conversations whose follow-ups carry
changes simulated from the model's own first reply): all 8 second turns validated
with zero issues on SmolLM2-360M; the prose sometimes parrots the change lines.

### Model picker
The worker builds a catalogue from WebLLM's prebuilt list (167 chat models) plus five
transformers.js CPU models, and judges each against the probed device (WebGPU,
`shader-f16`, storage-buffer limit, max buffer size, context ≥ 2048 for generative
UI). Records: `docs/eval/2026-12-04-model-compare-records.json`.

| (30 base prompts, full + hint) | SmolLM2-360M | Llama-3.2-1B |
|---|---|---|
| strict parse | 97% | 100% |
| validation pass | 87% | 87% |
| avg nodes / reply | 2.7 | 3.9 |
| avg distinct types / reply | 2.6 | 3.7 |
| replies with an interactive node | 90% | 67% |
| avg latency | 2.7 s | 4.3 s |

The 1B model builds richer UIs (21 element types used) but leans on display nodes
(progress, stat) and still hallucinates content.

### Device-aware context (`src/ui/context.js`)
Browsers expose no VRAM figure. The worker uses the model's context window,
`navigator.deviceMemory` (Chromium only, capped at 8 GB) and the engine:
WebLLM loads with a smaller window on small devices (≤4 GB → 2048, <8 GB → 4096),
the CPU engine caps prompts at 1.5–3k tokens for speed, and the budget reserves
400 tokens for the reply. History is trimmed oldest-first, never dropping the system
prompt, pinned messages or the newest turn; a pinned file larger than the budget is
shortened in the middle. Token counts are estimates (~3.2 chars/token).
