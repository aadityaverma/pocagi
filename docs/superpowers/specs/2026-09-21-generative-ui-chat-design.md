# Generative UI chat sessions

**Status:** design, awaiting approval
**Date:** 2026-09-21

Multiple chat sessions, each a floating window in the Pocagi Demos tab, where the
local LLM's replies render as live egui widgets and those widgets feed back into
the conversation.

## Evidence this design is built on

A throwaway spike ran `SmolLM2-360M-Instruct` (q4f16, 260 MB) against ten realistic
UI requests, three times, varying one thing at a time.

| run | config | clean output |
|-----|--------|--------------|
| 1 | greedy decoding, first-draft prompt | 3/10 |
| 2 | + `repetition_penalty: 1.15`, `no_repeat_ngram_size: 8` | 1/10 |
| 3 | greedy decoding, constrained prompt | 5/10 |

"Clean" means: at least one widget tag, every tag valid, no duplicate ids, and no
few-shot example echoed into the reply. A weaker measure — at least one usable
widget — reached 9/10 in run 3.

Median latency 8.2 s, range 4.8–29 s.

Four findings drive the design:

1. **Repetition penalties are harmful here.** A widget spec is inherently repetitive
   (the same attribute names across several tags). Penalising repeated n-grams made
   well-formed multi-widget output nearly impossible and pushed the model into code
   fences, HTML and Python. Generation must run greedy with no repetition penalty.
2. **The model copies schema placeholders verbatim.** All 10 outputs in run 3 emitted
   `id=NAME` literally. Any placeholder shown in the prompt comes back as a literal.
   Therefore the model is never asked for an id.
3. **The model pads when unsure.** Asked for a volume control it emitted a slider plus
   one of nearly every other widget type. The validator must cap and drop extras.
4. **Latency forbids automatic re-prompting.** At a median 8.2 s, a model-marked `live`
   widget would stall 8–30 s on every change, and a larger model makes this worse while
   improving accuracy. Liveness is a user decision, not a model decision.

## Configuration decided

| setting | value | why |
|---------|-------|-----|
| model | `HuggingFaceTB/SmolLM2-360M-Instruct` | 260 MB at q4f16; the smallest size that produced usable tags in the spike |
| dtype | `q4f16` | 260 MB vs 370 MB for q4, no measured quality loss |
| `do_sample` | `false` | greedy; sampling was not tested and penalties actively hurt |
| `repetition_penalty` | none | run 2 showed it destroys repetitive DSL output |
| `max_new_tokens` | 110 | long enough for ~6 widgets, short enough to bound the 29 s tail |

The worker currently hardcodes `dtype: "q4"`, so `dtype` and generation parameters
move into the init/generate messages.

## Scope

In scope: session windows, chat with history and persistence, the DSL and its
parser/validator, the widget renderer, the feedback loop, model loading.

Out of scope: image/plot widgets, nested layouts, multiple concurrent models,
server-side inference.

## Architecture

Six units, each independently testable.

```
PocagiSessions (DemoApp)
├── LlmRuntime        one shared worker + generation queue
├── Vec<ChatSession>  one per window
│   ├── Vec<ChatMessage>     transcript
│   └── Vec<WidgetInstance>  live widget state per assistant message
├── dsl::parse        text -> Vec<RawTag>          (pure)
├── dsl::validate     RawTag -> Accepted | Rejected (pure)
└── widgets::render   WidgetInstance -> egui       (no LLM deps)
```

`dsl` is pure Rust with no egui, wasm or LLM dependencies, so it is unit-testable
under plain `cargo test` on the host. That is where the model's unreliability is
absorbed, and it is the part that most needs tests.

### 1. Session windows

One struct `PocagiSessions` implementing the existing `DemoApp` trait, held in
`WrapApp`'s `State`. `show_selected_app` renders it explicitly when
`selected_anchor == Anchor::Demo`, after the existing app loop.

It is deliberately **not** registered in `apps_iter_mut()`: that loop also builds the
tab bar, so registering there would add a duplicate tab button pointing at the same
anchor. It is deliberately **not** added to `egui_demo_lib` either — `Demo::name()`
returns `&'static str` and is used as a `BTreeSet<String>` key, so runtime-created
sessions cannot be `Box<dyn Demo>` without leaking strings, and the LLM bridge does
not belong in the upstream demo crate.

`PocagiSessions` owns `sessions: Vec<ChatSession>` and `next_id: u64`, drawing:

- a launcher window listing sessions with "New session" / close controls
- one `egui::Window` per open session, `.id(egui::Id::new(("pocagi_session", id)))`

`DemoApp::logic(&mut self, ctx)` runs every frame even when hidden, so the event
queue is pumped there. A generation continues streaming into a collapsed window.

### 2. Chat

```rust
struct ChatMessage {
    role: Role,              // User | Assistant | System
    content: String,         // prose, tags stripped
    widgets: Vec<WidgetInstance>,
    rejected: Vec<RejectedTag>,
}
```

Tokens stream into the last assistant message's `content`, but **raw tag text is
never displayed**. The transcript shows a waiting indicator until the stream produces
something recognisable, and reveals content incrementally as it becomes valid:

- **Prose before the first `[`** renders as it streams — it is ordinary text and
  always displayable.
- **From the first `[`**, the tag region is withheld and a waiting indicator shows.
- A tag is revealed **only when its closing `]` has arrived and it validates**. It
  then appears as a finished widget. A partial tag is never rendered, so nothing
  flickers or rewrites itself.
- An invalid completed tag is dropped silently; the indicator simply continues.

This gives the liveliness of streaming without ever showing the user a half-written
`[slider label="Tem` or a malformed widget. The unit of reveal is one complete,
validated tag.

The last 20 messages are sent to the model, and the same cap applies to what is
persisted, so `localStorage` cannot grow without bound.

### 3. Model loading and the queue

One worker and one model shared by every session — the worker holds a single
`generator`. `LlmRuntime` owns it and serialises access:

- Loading starts on the **first message sent in any session**, not on page open.
  Nobody pays 260 MB for opening a tab.
- Progress renders in the session that triggered it; other sessions show "loading".
- One generation at a time. A send while busy is queued and the session shows
  "queued"; the queue is FIFO.
- Stop cancels the running generation via the existing `InterruptableStoppingCriteria`.

Runtime flags (`ready`, `generating`, progress) are `#[serde(skip)]`. A reload must
never restore a state claiming the model is loaded when the worker is gone.

On reload every session is restored with its transcript and widget values, including
which were pinned, and all windows return closed except the one most recently
focused. A generation interrupted by the reload is simply gone: the transcript keeps
whatever tokens had already arrived, and Send is available again.

### 4. The DSL

Seven tag types, one per line, flat — no nesting:

```
[slider   label="Temperature" min=0 max=1 value=0.5]
[checkbox label="Dark mode" value=true]
[button   label="Regenerate"]
[text     label="Email" value=""]
[color    label="Accent" value=#3366FF]
[combo    label="Size" options="Small,Medium,Large" value="Small"]
[progress label="Download" value=0.4]
```

**No `id` attribute.** Ids are derived from the label slug and de-duplicated with a
numeric suffix. This removes the single largest measured failure source.

Validation, per tag:

| check | action on failure |
|-------|-------------------|
| type in whitelist | reject |
| `label` present, non-placeholder (`TEXT`, `NAME`) | reject |
| slider `min`/`max`/`value` numeric | repair to 0 / 1 / midpoint |
| `progress` value numeric in 0–1 | clamp, else reject |
| `checkbox` value `true`/`false` (not `true\|false`) | repair to `false` |
| `combo` has `options` | reject |
| more than 8 widgets in one message | reject the excess |

Rejection is **never shown to the user**. A reply whose widgets do not validate is
discarded and silently regenerated, while the session continues to show its waiting
indicator — the user sees a slightly longer wait, never a broken or half-formed UI.

Retry policy:

- At most **2 retries** (3 attempts total). Each attempt costs a full generation, so
  the worst case is roughly 24–90 s. This is the price of hiding failure and it must
  be stated plainly rather than discovered.
- Retries re-send the identical prompt. Decoding is greedy and therefore
  deterministic, so a bare retry would reproduce the same output exactly. Each retry
  appends a short corrective line naming what failed — for example
  `Your last reply used a tag name that does not exist. Use only: slider, checkbox,
  button, text, color, combo, progress.` — which is what actually changes the result.
- If all 3 attempts fail, the assistant message renders as **plain prose only**, with
  the tags stripped. No error, no diagnostic: a reply without widgets is a normal
  outcome.
- `RejectedTag { raw, reason }` is still captured, but only into a debug log behind
  the existing backend panel, never the transcript.

The system prompt used is the run-3 prompt: closed tag set, explicit "never invent a
tag name", plain-decimal rule, and explicit bans on code fences, HTML and the word
"Example". Generation parameters are fixed at `do_sample: false`, no repetition
penalty, `max_new_tokens: 110`.

### 5. Widget rendering and state

```rust
struct WidgetInstance {
    id: String,
    spec: WidgetSpec,        // type + label + params
    state: WidgetState,      // Num | Bool | Text | Color | Choice | Pressed
    live: bool,              // user-controlled
}
```

Widgets render **paired with the source that produced them**, in the two-column idiom
the widget gallery already uses for code examples: a striped `egui::Grid` with the
emitted source on the left and the live, interactive widget on the right.

```
┌────────────────────────────────────────────┬──────────────────────────┐
│ [slider label="Temperature" min=0 max=1 …] │  Temperature  ──●────    │
├────────────────────────────────────────────┼──────────────────────────┤
│ [checkbox label="Dark mode" value=true]    │  ☑ Dark mode             │
├────────────────────────────────────────────┼──────────────────────────┤
│ [combo label="Size" options="S,M,L"]       │  Size  [ M  ▾ ]          │
└────────────────────────────────────────────┴──────────────────────────┘
```

The left column is what the model actually emitted; the right column is that spec
executing. Nothing is a screenshot or a mock-up — the widget is live, and its value
feeds back per the loop below. Seeing the generating source beside the result is also
the fastest way to understand why a widget came out wrong, which matters when the
model is only ~60 % reliable.

Structurally this is the existing pattern:

```rust
egui::Grid::new("generated_widgets").striped(true).num_columns(2).show(ui, |ui| {
    for w in &mut message.widgets {
        show_tag_source(ui, &w.source);   // left: the emitted tag
        render_widget(ui, w);             // right: the live control
        ui.end_row();
    }
});
```

Two constraints on `show_tag_source`, both verified rather than assumed:

- `egui_demo_lib`'s `rust_view_ui` is `pub(crate)` (`egui_demo_lib/src/lib.rs:21`) and
  therefore **not reachable from `egui_demo_app`**. The renderer needs its own code
  view built on `egui_extras::syntax_highlighting`, which this crate already depends on.
- The DSL is not Rust, so Rust highlighting would mislabel it. Tags are coloured by
  **widget type**, reusing the flow-graph convention that colour carries the type
  rather than decorating it (see `docs/flows/COLOR-SEMANTICS.md`).

The **system prompt is rendered too**, in the same code view, in a collapsed
`CollapsingHeader` at the top of each session. It is the other half of the pair: the
instructions in, the tags out. Keeping it visible and copyable makes a bad generation
diagnosable instead of mysterious, and it is read-only — editing it is a separate
feature and is out of scope here.

Each widget row also carries a small pin toggle. Pinning is the user's, defaulting to
off; the model never sets it. Widget state is owned by the message, so scrolling back
shows earlier UI with the values you left in it.

### 6. Feedback loop

Widget values reach the model as a state block appended to the next user turn:

```
Current UI state:
- temperature (slider) = 0.72
- dark_mode (checkbox) = true
```

Triggered by: pressing Send, clicking a generated button, or changing a **pinned**
widget (debounced 400 ms, and skipped entirely if a generation is already running, so
a drag cannot queue a pile-up).

A generated button has no text of its own to send. Pressing one appends a synthetic
user turn naming it — `Pressed "Regenerate"` — followed by the state block, so the
transcript stays readable and the model gets an unambiguous signal. Buttons are
implicitly live; pinning does not apply to them.

## Error handling

- Worker failure surfaces as an error bubble in the session; other sessions survive.
- Unparseable output degrades to plain text — a window never breaks.
- A model that emits no tags at all is a normal outcome, not an error.
- Generation errors leave the transcript intact and re-enable Send.

## Testing

**Unit (`cargo test`, host, no wasm):** `dsl::parse` and `dsl::validate` against
fixtures taken from real spike output, including the actual failure cases —
`id=NAME`, `value=true|false`, `min=SMALL max=LARGE`, combo without options, the
padded volume reply, and the degenerate duplicate-slider reply. Plus id derivation
and de-duplication.

**Browser e2e (Playwright, local then production):**
1. Send in a fresh session → model loads → reply streams → widgets render
2. Drag a slider, pin it, confirm a re-prompt fires once and only once
3. Two sessions; send in both; confirm queueing, not corruption
4. Reload → transcripts and widget values restored, model shows unloaded
5. Stop mid-generation
6. A reply with malformed tags retries silently and never shows raw tag text;
   after 3 failed attempts the message renders as prose only
7. A partial tag mid-stream is never rendered — assert the transcript never
   contains an unclosed `[`
8. Each rendered widget sits beside the exact source that produced it, and the
   system prompt renders collapsed and read-only at the top of the session

Local testing uses the vhost trick already documented in `PLAN.md`:
`POCAGI_ROOT=$PWD/web_demo PORT=8787 bun server/app.ts`, then
`http://pocagi.com.localhost:8787/`.

## Files

New, in `egui/crates/egui_demo_app/src/apps/pocagi_sessions/`:
`mod.rs` (PocagiSessions, DemoApp impl), `session.rs` (ChatSession, transcript),
`dsl.rs` (parse + validate, pure, tested), `widgets.rs` (renderer), `runtime.rs`
(worker bridge, queue).

Modified: `apps/mod.rs` (export), `wrap_app.rs` (hold in `State`, render on
`Anchor::Demo`, pump `logic`), `pocagi/src/webllm_worker.js` (accept `dtype` and
generation params in the init/generate messages), `PLAN.md`, `CHANGELOG.md`.

Unchanged: `egui_demo_lib` entirely.

## Risks

- **~60 % clean generation, hidden by retry.** Validation failures are invisible, so
  the cost surfaces as latency instead: up to 3 attempts, roughly 24–90 s worst case.
  A user who sees a long wait has no way to tell a slow model from a retrying one.
  Accepted deliberately in exchange for never showing broken UI.
- **260 MB first load.** Deferred to first message; browser-cached after.
- **8–30 s per reply.** Inherent to wasm inference at 360M. Pinned widgets are
  opt-in precisely because of this.
- **Model swap orphans cached weights.** The previous 794 MB Qwen download stays in
  returning visitors' caches until evicted. Harmless, not reclaimable by us.
