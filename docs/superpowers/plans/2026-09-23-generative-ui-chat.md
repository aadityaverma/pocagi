# Generative UI Chat Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn the single-shot prompt box into multi-session chat windows whose replies render as live egui widgets, paired with the source that produced them, with widget values feeding back into the conversation.

**Architecture:** The model emits flat bracket tags inline with prose. A pure parser turns text into `RawTag`s and a pure validator turns those into `WidgetSpec`s or rejections — both free of egui, wasm and LLM dependencies, so the part that absorbs the model's unreliability is unit-tested on the host. The renderer pairs each emitted tag with the live widget it produced, in the two-column grid the widget gallery already uses for code examples.

**Tech Stack:** Rust, egui/eframe, `egui_kittest` for UI tests, the `llm::` foundation from Plan 0 (`ModelConfig`, `GenQueue`, `SessionWindow`).

**Spec:** `docs/superpowers/specs/2026-09-21-generative-ui-chat-design.md`

## Global Constraints

- Model defaults to `HuggingFaceTB/SmolLM2-360M-Instruct` at `q4f16` via `ModelConfig::default()`.
- Greedy decoding, **no repetition penalty**, `max_new_tokens: 110`.
- **The model is never asked for an `id`.** Ids derive from the label slug. All 10 spike outputs emitted `id=NAME` literally.
- **Measured reliability is 50% for the widget DSL, 20% for choice and field links.** The design must stay usable at those rates; see `docs/flows/LINK-RELIABILITY.md`.
- Raw tag text is never displayed. Reveal happens one complete, validated tag at a time.
- Validation failures are never shown. Discard and retry silently, at most 2 retries, then render prose only.
- **Retries must append a corrective line.** Greedy decoding is deterministic, so a bare retry reproduces the identical failure.
- One worker, one generation at a time — go through `GenQueue`.
- Rust lives in `~/wf/egui`; format with `cargo fmt -p egui_demo_app` (edition 2024, bare `rustfmt` fails).
- `lib.rs` declares `mod apps` privately, so all tests are in-crate unit tests, never `tests/`.

---

### Task 1: Tag parser

**Files:**
- Create: `~/wf/egui/crates/egui_demo_app/src/apps/llm/dsl/mod.rs`
- Create: `~/wf/egui/crates/egui_demo_app/src/apps/llm/dsl/parse.rs`
- Modify: `~/wf/egui/crates/egui_demo_app/src/apps/llm/mod.rs`

**Interfaces:**
- Consumes: nothing.
- Produces: `RawTag { kind: String, attrs: Vec<(String, String)>, raw: String, start: usize, end: usize }`, `parse_tags(text: &str) -> Vec<RawTag>`, `RawTag::attr(&self, name: &str) -> Option<&str>`, `RawTag::has_flag(&self, name: &str) -> bool`.

- [ ] **Step 1: Write the failing test**

```rust
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_a_tag_with_quoted_and_bare_attributes() {
        let tags = parse_tags(r#"Here: [slider label="Temp C" min=0 max=1 value=0.5]"#);
        assert_eq!(tags.len(), 1);
        assert_eq!(tags[0].kind, "slider");
        assert_eq!(tags[0].attr("label"), Some("Temp C"));
        assert_eq!(tags[0].attr("min"), Some("0"));
        assert_eq!(tags[0].attr("value"), Some("0.5"));
    }

    #[test]
    fn records_the_span_so_prose_can_be_split_around_tags() {
        let text = "before [button label=\"Go\"] after";
        let t = &parse_tags(text)[0];
        assert_eq!(&text[t.start..t.end], "[button label=\"Go\"]");
    }

    #[test]
    fn detects_a_bare_flag() {
        let t = &parse_tags(r#"[slider label="a" min=0 max=1 value=0 live]"#)[0];
        assert!(t.has_flag("live"));
        assert!(!t.has_flag("pinned"));
    }

    #[test]
    fn an_unclosed_tag_is_not_a_tag() {
        // Mid-stream this is a half-arrived tag; it must never parse.
        assert!(parse_tags(r#"[slider label="Tem"#).is_empty());
    }

    #[test]
    fn finds_several_tags_on_separate_lines() {
        let tags = parse_tags("[checkbox label=\"a\" value=true]\n[button label=\"b\"]");
        assert_eq!(tags.len(), 2);
        assert_eq!(tags[1].kind, "button");
    }

    #[test]
    fn quoted_values_may_contain_spaces_and_commas() {
        let t = &parse_tags(r#"[combo label="Size" options="Small, Medium, Large" value="Small"]"#)[0];
        assert_eq!(t.attr("options"), Some("Small, Medium, Large"));
    }
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ~/wf/egui && cargo test -p egui_demo_app --lib dsl::parse`
Expected: FAIL — `cannot find function parse_tags`.

- [ ] **Step 3: Write minimal implementation**

`parse.rs`:

```rust
/// One bracket tag as it appeared in the model's output, before any validation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RawTag {
    pub kind: String,
    pub attrs: Vec<(String, String)>,
    /// Bare words with no `=`, such as `live`.
    pub flags: Vec<String>,
    pub raw: String,
    pub start: usize,
    pub end: usize,
}

impl RawTag {
    pub fn attr(&self, name: &str) -> Option<&str> {
        self.attrs
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
    }

    pub fn has_flag(&self, name: &str) -> bool {
        self.flags.iter().any(|f| f == name)
    }
}

/// Extract every complete `[kind ...]` tag. An unterminated tag is ignored, so
/// a half-arrived tag mid-stream never parses into something renderable.
pub fn parse_tags(text: &str) -> Vec<RawTag> {
    let bytes = text.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;

    while i < bytes.len() {
        if bytes[i] != b'[' {
            i += 1;
            continue;
        }
        let Some(rel_end) = text[i..].find(']') else {
            break; // unterminated: nothing after this can be a complete tag
        };
        let end = i + rel_end + 1;
        let inner = &text[i + 1..end - 1];
        if let Some(tag) = parse_inner(inner, &text[i..end], i, end) {
            out.push(tag);
        }
        i = end;
    }
    out
}

fn parse_inner(inner: &str, raw: &str, start: usize, end: usize) -> Option<RawTag> {
    let mut it = inner.trim().splitn(2, char::is_whitespace);
    let kind = it.next()?.trim();
    if kind.is_empty() || !kind.chars().all(|c| c.is_ascii_alphabetic()) {
        return None;
    }
    let rest = it.next().unwrap_or("");

    let mut attrs = Vec::new();
    let mut flags = Vec::new();
    let mut chars = rest.char_indices().peekable();

    while let Some((idx, c)) = chars.next() {
        if c.is_whitespace() {
            continue;
        }
        // Read a token up to whitespace, honouring a quoted value after `=`.
        let token_start = idx;
        let mut token_end = rest.len();
        let mut in_quotes = false;
        let mut j = idx;
        for (k, ch) in rest[idx..].char_indices() {
            j = idx + k;
            if ch == '"' {
                in_quotes = !in_quotes;
            } else if ch.is_whitespace() && !in_quotes {
                token_end = j;
                break;
            }
        }
        if j + 1 >= rest.len() {
            token_end = rest.len();
        }
        let token = &rest[token_start..token_end];
        while let Some(&(k, _)) = chars.peek() {
            if k < token_end {
                chars.next();
            } else {
                break;
            }
        }
        if let Some((k, v)) = token.split_once('=') {
            attrs.push((k.trim().to_owned(), v.trim().trim_matches('"').to_owned()));
        } else if !token.is_empty() {
            flags.push(token.to_owned());
        }
    }

    Some(RawTag {
        kind: kind.to_owned(),
        attrs,
        flags,
        raw: raw.to_owned(),
        start,
        end,
    })
}
```

`dsl/mod.rs`:

```rust
pub mod parse;

pub use parse::{RawTag, parse_tags};
```

Add to `llm/mod.rs`:

```rust
pub mod dsl;
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd ~/wf/egui && cargo test -p egui_demo_app --lib dsl::parse`
Expected: PASS, 6 tests.

- [ ] **Step 5: Commit**

```bash
cd ~/wf/egui && cargo fmt -p egui_demo_app
git add crates/egui_demo_app/src/apps/llm/dsl crates/egui_demo_app/src/apps/llm/mod.rs
git commit -m "feat(dsl): parse widget tags from model output

An unterminated tag never parses, so a half-arrived tag mid-stream
cannot render as a broken widget."
```

---

### Task 2: Validator, repair and id derivation

**Files:**
- Create: `~/wf/egui/crates/egui_demo_app/src/apps/llm/dsl/validate.rs`
- Modify: `~/wf/egui/crates/egui_demo_app/src/apps/llm/dsl/mod.rs`

**Interfaces:**
- Consumes: `RawTag`, `parse_tags` (Task 1).
- Produces: `WidgetKind`, `Params`, `WidgetSpec { kind, id, label, params, live }`, `Rejection { raw: String, reason: RejectReason }`, `RejectReason`, `validate(tags: Vec<RawTag>) -> (Vec<WidgetSpec>, Vec<Rejection>)`, `MAX_WIDGETS_PER_MESSAGE`.

Fixtures come from real spike output, so the tests encode failures the model
actually produced rather than ones imagined here.

- [ ] **Step 1: Write the failing test**

```rust
#[cfg(test)]
mod tests {
    use super::*;
    use crate::apps::llm::dsl::parse_tags;

    fn run(text: &str) -> (Vec<WidgetSpec>, Vec<Rejection>) {
        validate(parse_tags(text))
    }

    #[test]
    fn accepts_a_well_formed_slider() {
        let (ok, bad) = run(r#"[slider label="Temperature" min=0 max=1 value=0.7 live]"#);
        assert!(bad.is_empty());
        assert_eq!(ok.len(), 1);
        assert_eq!(ok[0].label, "Temperature");
        assert_eq!(ok[0].id, "temperature", "id derives from the label");
        assert!(ok[0].live, "the live flag is carried through");
        assert!(matches!(ok[0].params, Params::Slider { value, .. } if (value - 0.7).abs() < 1e-6));
    }

    #[test]
    fn rejects_a_tag_kind_that_is_not_in_the_whitelist() {
        // Observed: the model invented [form], [input], [submit].
        let (ok, bad) = run(r#"[input label="Colour" value=""]"#);
        assert!(ok.is_empty());
        assert!(matches!(bad[0].reason, RejectReason::UnknownKind(_)));
    }

    #[test]
    fn rejects_a_schema_placeholder_label() {
        // Observed: every run-3 output copied `id=NAME`, and one copied label="TEXT".
        let (ok, bad) = run(r#"[progress label="TEXT" value=0.4]"#);
        assert!(ok.is_empty());
        assert!(matches!(bad[0].reason, RejectReason::PlaceholderLabel));
    }

    #[test]
    fn repairs_a_checkbox_that_copied_the_schema_literally() {
        // Observed: value=true|false, copied straight from the prompt.
        let (ok, bad) = run(r#"[checkbox label="Dark Mode" value=true|false]"#);
        assert!(bad.is_empty());
        assert!(matches!(ok[0].params, Params::Checkbox { value: false }));
    }

    #[test]
    fn repairs_non_numeric_slider_bounds() {
        // Observed: min=SMALL max=LARGE value=SMALL.
        let (ok, bad) = run(r#"[slider label="Size" min=SMALL max=LARGE value=SMALL]"#);
        assert!(bad.is_empty());
        assert!(matches!(
            ok[0].params,
            Params::Slider { min, max, value } if min == 0.0 && max == 1.0 && (value - 0.5).abs() < 1e-6
        ));
    }

    #[test]
    fn clamps_a_progress_value_outside_the_unit_range() {
        // Observed: value=40 where the schema implies 0..1.
        let (ok, _) = run(r#"[progress label="Download" value=40]"#);
        assert!(matches!(ok[0].params, Params::Progress { value } if value == 1.0));
    }

    #[test]
    fn rejects_a_combo_with_no_options() {
        // Observed: the model chose combo correctly but omitted options.
        let (ok, bad) = run(r#"[combo label="Small" value="Small"]"#);
        assert!(ok.is_empty());
        assert!(matches!(bad[0].reason, RejectReason::MissingOptions));
    }

    #[test]
    fn de_duplicates_ids_derived_from_repeated_labels() {
        let (ok, _) = run("[button label=\"Go\"]\n[button label=\"Go\"]");
        assert_eq!(ok[0].id, "go");
        assert_eq!(ok[1].id, "go-2", "a repeated label must not collide");
    }

    #[test]
    fn caps_the_number_of_widgets_in_one_message() {
        // Observed: degenerate replies emitting one of every widget type.
        let text = "[button label=\"a\"]".repeat(MAX_WIDGETS_PER_MESSAGE + 3);
        let (ok, bad) = validate(parse_tags(&text));
        assert_eq!(ok.len(), MAX_WIDGETS_PER_MESSAGE);
        assert!(bad.iter().any(|r| matches!(r.reason, RejectReason::TooMany)));
    }

    #[test]
    fn a_label_is_required() {
        let (ok, bad) = run(r#"[button]"#);
        assert!(ok.is_empty());
        assert!(matches!(bad[0].reason, RejectReason::MissingLabel));
    }
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ~/wf/egui && cargo test -p egui_demo_app --lib dsl::validate`
Expected: FAIL — `cannot find function validate`.

- [ ] **Step 3: Write minimal implementation**

```rust
use super::RawTag;

/// Degenerate replies emitted one of nearly every widget type; cap the damage.
pub const MAX_WIDGETS_PER_MESSAGE: usize = 8;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Deserialize, serde::Serialize))]
pub enum WidgetKind {
    Slider,
    Checkbox,
    Button,
    Text,
    Color,
    Combo,
    Progress,
}

impl WidgetKind {
    fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "slider" => Self::Slider,
            "checkbox" => Self::Checkbox,
            "button" => Self::Button,
            "text" => Self::Text,
            "color" => Self::Color,
            "combo" => Self::Combo,
            "progress" => Self::Progress,
            _ => return None,
        })
    }
}

#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "serde", derive(serde::Deserialize, serde::Serialize))]
pub enum Params {
    Slider { min: f32, max: f32, value: f32 },
    Checkbox { value: bool },
    Button,
    Text { value: String },
    Color { rgb: [u8; 3] },
    Combo { options: Vec<String>, value: String },
    Progress { value: f32 },
}

#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "serde", derive(serde::Deserialize, serde::Serialize))]
pub struct WidgetSpec {
    pub kind: WidgetKind,
    pub id: String,
    pub label: String,
    pub params: Params,
    pub live: bool,
    /// The tag exactly as emitted, shown beside the rendered widget.
    pub source: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RejectReason {
    UnknownKind(String),
    MissingLabel,
    PlaceholderLabel,
    MissingOptions,
    TooMany,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Rejection {
    pub raw: String,
    pub reason: RejectReason,
}

/// Labels the model copied verbatim out of the prompt's schema.
fn is_placeholder(label: &str) -> bool {
    let u = label.trim().to_ascii_uppercase();
    matches!(u.as_str(), "TEXT" | "NAME" | "LABEL" | "ID")
}

fn slug(label: &str) -> String {
    let s: String = label
        .trim()
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let s = s.trim_matches('-').to_owned();
    let mut out = String::with_capacity(s.len());
    let mut last_dash = false;
    for c in s.chars() {
        if c == '-' {
            if !last_dash {
                out.push(c);
            }
            last_dash = true;
        } else {
            out.push(c);
            last_dash = false;
        }
    }
    if out.is_empty() { "widget".to_owned() } else { out }
}

fn num(v: Option<&str>) -> Option<f32> {
    v.and_then(|s| s.trim().parse::<f32>().ok())
}

fn params_for(kind: WidgetKind, tag: &RawTag) -> Option<Params> {
    Some(match kind {
        // Non-numeric bounds were observed (min=SMALL); repair rather than reject,
        // since the intent is still clear.
        WidgetKind::Slider => {
            let min = num(tag.attr("min")).unwrap_or(0.0);
            let max = num(tag.attr("max")).unwrap_or(1.0);
            let (min, max) = if max > min { (min, max) } else { (0.0, 1.0) };
            let value = num(tag.attr("value")).unwrap_or((min + max) / 2.0).clamp(min, max);
            Params::Slider { min, max, value }
        }
        // `value=true|false` was copied literally from the schema; default to false.
        WidgetKind::Checkbox => Params::Checkbox {
            value: matches!(tag.attr("value").map(str::trim), Some("true")),
        },
        WidgetKind::Button => Params::Button,
        WidgetKind::Text => Params::Text {
            value: tag.attr("value").unwrap_or("").to_owned(),
        },
        WidgetKind::Color => Params::Color {
            rgb: tag.attr("value").and_then(parse_hex).unwrap_or([0x33, 0x66, 0xFF]),
        },
        WidgetKind::Combo => {
            let raw = tag.attr("options")?;
            let options: Vec<String> = raw
                .split(',')
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
                .collect();
            if options.is_empty() {
                return None;
            }
            let value = tag
                .attr("value")
                .filter(|v| options.iter().any(|o| o == v))
                .unwrap_or(&options[0])
                .to_owned();
            Params::Combo { options, value }
        }
        WidgetKind::Progress => Params::Progress {
            value: num(tag.attr("value")).unwrap_or(0.0).clamp(0.0, 1.0),
        },
    })
}

fn parse_hex(s: &str) -> Option<[u8; 3]> {
    let h = s.trim().trim_start_matches('#');
    if h.len() != 6 {
        return None;
    }
    Some([
        u8::from_str_radix(&h[0..2], 16).ok()?,
        u8::from_str_radix(&h[2..4], 16).ok()?,
        u8::from_str_radix(&h[4..6], 16).ok()?,
    ])
}

pub fn validate(tags: Vec<RawTag>) -> (Vec<WidgetSpec>, Vec<Rejection>) {
    let mut ok: Vec<WidgetSpec> = Vec::new();
    let mut bad = Vec::new();
    let mut used_ids: Vec<String> = Vec::new();

    for tag in tags {
        if ok.len() >= MAX_WIDGETS_PER_MESSAGE {
            bad.push(Rejection { raw: tag.raw, reason: RejectReason::TooMany });
            continue;
        }
        let Some(kind) = WidgetKind::parse(&tag.kind) else {
            bad.push(Rejection { raw: tag.raw.clone(), reason: RejectReason::UnknownKind(tag.kind) });
            continue;
        };
        let Some(label) = tag.attr("label").map(str::trim).filter(|l| !l.is_empty()) else {
            bad.push(Rejection { raw: tag.raw, reason: RejectReason::MissingLabel });
            continue;
        };
        if is_placeholder(label) {
            bad.push(Rejection { raw: tag.raw, reason: RejectReason::PlaceholderLabel });
            continue;
        }
        let label = label.to_owned();
        let Some(params) = params_for(kind, &tag) else {
            bad.push(Rejection { raw: tag.raw, reason: RejectReason::MissingOptions });
            continue;
        };

        // The model is never asked for an id, so derive one and keep it unique.
        let base = slug(&label);
        let mut id = base.clone();
        let mut n = 2;
        while used_ids.contains(&id) {
            id = format!("{base}-{n}");
            n += 1;
        }
        used_ids.push(id.clone());

        ok.push(WidgetSpec {
            kind,
            id,
            label,
            params,
            live: tag.has_flag("live"),
            source: tag.raw,
        });
    }
    (ok, bad)
}
```

Extend `dsl/mod.rs`:

```rust
pub mod parse;
pub mod validate;

pub use parse::{RawTag, parse_tags};
pub use validate::{
    MAX_WIDGETS_PER_MESSAGE, Params, RejectReason, Rejection, WidgetKind, WidgetSpec, validate,
};
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd ~/wf/egui && cargo test -p egui_demo_app --lib dsl::`
Expected: PASS, 16 tests (6 parse + 10 validate).

- [ ] **Step 5: Commit**

```bash
cd ~/wf/egui && cargo fmt -p egui_demo_app
git add crates/egui_demo_app/src/apps/llm/dsl
git commit -m "feat(dsl): validate, repair and derive ids for widget tags

Fixtures are real spike failures: invented tag kinds, schema
placeholders copied verbatim, value=true|false, min=SMALL, a combo
with no options, and degenerate replies emitting one of every type."
```

---

### Task 3: Incremental reveal

**Files:**
- Create: `~/wf/egui/crates/egui_demo_app/src/apps/llm/dsl/reveal.rs`
- Modify: `~/wf/egui/crates/egui_demo_app/src/apps/llm/dsl/mod.rs`

**Interfaces:**
- Consumes: `parse_tags`, `validate` (Tasks 1–2).
- Produces: `Reveal { pub prose: String, pub widgets: Vec<WidgetSpec>, pub waiting: bool }`, `reveal(partial: &str) -> Reveal`.

The spec requires prose before the first `[` to stream normally, the tag region to
be withheld behind a waiting indicator, and each tag to appear only once complete
and valid.

- [ ] **Step 1: Write the failing test**

```rust
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prose_before_any_tag_streams_immediately() {
        let r = reveal("Here is a control");
        assert_eq!(r.prose, "Here is a control");
        assert!(r.widgets.is_empty());
        assert!(!r.waiting, "plain prose is always displayable");
    }

    #[test]
    fn a_half_arrived_tag_is_withheld_and_shows_waiting() {
        let r = reveal("Here you go.\n[slider label=\"Tem");
        assert_eq!(r.prose.trim(), "Here you go.");
        assert!(r.widgets.is_empty());
        assert!(r.waiting, "a partial tag must never reach the screen");
        assert!(!r.prose.contains('['), "raw tag text is never displayed");
    }

    #[test]
    fn a_complete_valid_tag_is_revealed() {
        let r = reveal("Here you go.\n[slider label=\"Temp\" min=0 max=1 value=0.5]");
        assert_eq!(r.widgets.len(), 1);
        assert_eq!(r.widgets[0].label, "Temp");
        assert!(!r.waiting);
    }

    #[test]
    fn a_complete_invalid_tag_is_dropped_silently() {
        let r = reveal("Text.\n[bogus label=\"x\"]");
        assert!(r.widgets.is_empty());
        assert!(!r.prose.contains("bogus"), "rejections are never surfaced");
        assert!(!r.waiting, "a finished but invalid tag is not still arriving");
    }

    #[test]
    fn one_complete_tag_shows_while_the_next_is_still_arriving() {
        let r = reveal("[button label=\"Go\"]\n[slider label=\"Te");
        assert_eq!(r.widgets.len(), 1);
        assert!(r.waiting);
    }
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ~/wf/egui && cargo test -p egui_demo_app --lib dsl::reveal`
Expected: FAIL — `cannot find function reveal`.

- [ ] **Step 3: Write minimal implementation**

```rust
use super::{WidgetSpec, parse_tags, validate};

pub struct Reveal {
    /// Everything outside tag regions, safe to display as it streams.
    pub prose: String,
    /// Tags that have fully arrived and validated.
    pub widgets: Vec<WidgetSpec>,
    /// A tag has begun but not finished; show the waiting indicator.
    pub waiting: bool,
}

/// Split a partially streamed reply into displayable prose, finished widgets,
/// and whether something is still arriving.
pub fn reveal(partial: &str) -> Reveal {
    let tags = parse_tags(partial);
    let (widgets, _rejected) = validate(tags.clone());

    // Prose is everything not inside a complete tag, and not inside a trailing
    // unterminated one.
    let mut prose = String::new();
    let mut cursor = 0;
    for t in &tags {
        prose.push_str(&partial[cursor..t.start]);
        cursor = t.end;
    }
    let tail = &partial[cursor..];
    let waiting = match tail.rfind('[') {
        Some(open) => {
            prose.push_str(&tail[..open]);
            true
        }
        None => {
            prose.push_str(tail);
            false
        }
    };

    Reveal { prose: prose.trim_end().to_owned(), widgets, waiting }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd ~/wf/egui && cargo test -p egui_demo_app --lib dsl::reveal`
Expected: PASS, 5 tests.

- [ ] **Step 5: Commit**

```bash
cd ~/wf/egui && cargo fmt -p egui_demo_app
git add crates/egui_demo_app/src/apps/llm/dsl
git commit -m "feat(dsl): reveal one complete validated tag at a time

Prose streams; a partial tag is withheld behind a waiting flag so raw
tag text never reaches the screen and nothing rewrites itself."
```

---

### Task 4: Retry policy

**Files:**
- Create: `~/wf/egui/crates/egui_demo_app/src/apps/llm/retry.rs`
- Modify: `~/wf/egui/crates/egui_demo_app/src/apps/llm/mod.rs`

**Interfaces:**
- Consumes: `Rejection`, `RejectReason` (Task 2).
- Produces: `MAX_RETRIES`, `Attempt { pub n: u8 }`, `next_attempt(attempt: u8, rejections: &[Rejection]) -> Option<String>` returning the corrective line to append, or `None` when retries are exhausted.

Greedy decoding is deterministic, so a bare retry reproduces the same output
byte for byte. The corrective line is the only thing that changes the result.

- [ ] **Step 1: Write the failing test**

```rust
#[cfg(test)]
mod tests {
    use super::*;
    use crate::apps::llm::dsl::{RejectReason, Rejection};

    fn rej(reason: RejectReason) -> Rejection {
        Rejection { raw: "[x]".to_owned(), reason }
    }

    #[test]
    fn a_retry_names_the_specific_failure() {
        let msg = next_attempt(0, &[rej(RejectReason::UnknownKind("form".into()))]).unwrap();
        assert!(msg.contains("form"), "the corrective line must name what went wrong");
        assert!(msg.contains("slider"), "and restate the allowed set");
    }

    #[test]
    fn a_corrective_line_is_always_non_empty() {
        // Greedy decoding is deterministic: an empty correction would reproduce
        // the identical failure and waste a full generation.
        for reason in [
            RejectReason::MissingLabel,
            RejectReason::PlaceholderLabel,
            RejectReason::MissingOptions,
            RejectReason::TooMany,
        ] {
            let msg = next_attempt(0, &[rej(reason)]).unwrap();
            assert!(!msg.trim().is_empty());
        }
    }

    #[test]
    fn retries_are_capped() {
        assert!(next_attempt(MAX_RETRIES, &[rej(RejectReason::MissingLabel)]).is_none());
    }

    #[test]
    fn nothing_to_correct_means_no_retry() {
        assert!(next_attempt(0, &[]).is_none());
    }
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ~/wf/egui && cargo test -p egui_demo_app --lib retry::`
Expected: FAIL — `cannot find function next_attempt`.

- [ ] **Step 3: Write minimal implementation**

```rust
use super::dsl::{RejectReason, Rejection};

/// Each attempt costs a full generation (8-30 s measured), so the ceiling is
/// low on purpose: three attempts is already a 90 s worst case.
pub const MAX_RETRIES: u8 = 2;

const ALLOWED: &str = "slider, checkbox, button, text, color, combo, progress";

/// The corrective line to append for the next attempt, or `None` when retries
/// are exhausted or there is nothing to correct.
///
/// Decoding is greedy and therefore deterministic: retrying the identical
/// prompt reproduces the identical failure, so this line is the only thing
/// that can change the outcome.
pub fn next_attempt(attempt: u8, rejections: &[Rejection]) -> Option<String> {
    if attempt >= MAX_RETRIES || rejections.is_empty() {
        return None;
    }
    let first = &rejections[0].reason;
    Some(match first {
        RejectReason::UnknownKind(k) => format!(
            "Your last reply used the tag name \"{k}\", which does not exist. Use only: {ALLOWED}."
        ),
        RejectReason::MissingLabel => {
            "Your last reply had a tag with no label. Every tag needs label=\"...\".".to_owned()
        }
        RejectReason::PlaceholderLabel => {
            "Your last reply copied a placeholder label. Write a real label, not TEXT or NAME."
                .to_owned()
        }
        RejectReason::MissingOptions => {
            "Your last reply had a combo with no options. Write options=\"A,B,C\".".to_owned()
        }
        RejectReason::TooMany => {
            "Your last reply had too many widgets. Emit only the ones asked for.".to_owned()
        }
    })
}
```

Add to `llm/mod.rs`:

```rust
pub mod retry;

pub use retry::{MAX_RETRIES, next_attempt};
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd ~/wf/egui && cargo test -p egui_demo_app --lib retry::`
Expected: PASS, 4 tests.

- [ ] **Step 5: Commit**

```bash
cd ~/wf/egui && cargo fmt -p egui_demo_app
git add crates/egui_demo_app/src/apps/llm/retry.rs crates/egui_demo_app/src/apps/llm/mod.rs
git commit -m "feat(llm): corrective retry for rejected widget output

Greedy decoding is deterministic, so a bare retry reproduces the same
failure. Each retry appends a line naming the specific rejection."
```

---

### Task 5: Widget state and renderer

**Files:**
- Create: `~/wf/egui/crates/egui_demo_app/src/apps/llm/widgets.rs`
- Modify: `~/wf/egui/crates/egui_demo_app/src/apps/llm/mod.rs`

**Interfaces:**
- Consumes: `WidgetSpec`, `Params`, `WidgetKind` (Task 2).
- Produces: `WidgetInstance { pub spec: WidgetSpec, pub state: WidgetState, pub pinned: bool, pub pressed: bool }`, `WidgetInstance::from_spec(WidgetSpec) -> Self`, `WidgetInstance::value_string(&self) -> String`, `WidgetState`, `render_widgets(ui: &mut egui::Ui, widgets: &mut [WidgetInstance]) -> bool` (returns whether any pinned widget changed).

Rendering uses the two-column grid the widget gallery uses for code examples:
emitted source on the left, live widget on the right.

- [ ] **Step 1: Write the failing test**

```rust
#[cfg(test)]
mod tests {
    use super::*;
    use crate::apps::llm::dsl::{parse_tags, validate};

    fn specs(text: &str) -> Vec<WidgetSpec> {
        validate(parse_tags(text)).0
    }

    #[test]
    fn state_initialises_from_the_spec() {
        let w = WidgetInstance::from_spec(
            specs(r#"[slider label="Temp" min=0 max=10 value=4]"#).remove(0),
        );
        assert_eq!(w.value_string(), "4");
        assert!(!w.pinned, "pinning is the user's choice, never the model's");
    }

    #[test]
    fn checkbox_value_reads_back_as_a_bool() {
        let w = WidgetInstance::from_spec(
            specs(r#"[checkbox label="Dark" value=true]"#).remove(0),
        );
        assert_eq!(w.value_string(), "true");
    }

    #[test]
    fn renders_each_widget_beside_its_source() {
        let mut ws: Vec<WidgetInstance> = specs(
            "[slider label=\"Temp\" min=0 max=1 value=0.5]\n[checkbox label=\"Dark\" value=true]",
        )
        .into_iter()
        .map(WidgetInstance::from_spec)
        .collect();

        let mut harness = egui_kittest::Harness::new_ui(move |ui| {
            render_widgets(ui, &mut ws);
        });
        harness.run();

        use egui_kittest::kittest::Queryable as _;
        harness.get_by_label("Temp");
        harness.get_by_label("Dark");
    }
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ~/wf/egui && cargo test -p egui_demo_app --lib widgets::`
Expected: FAIL — `cannot find type WidgetInstance`.

- [ ] **Step 3: Write minimal implementation**

```rust
use super::dsl::{Params, WidgetSpec};

#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "serde", derive(serde::Deserialize, serde::Serialize))]
pub enum WidgetState {
    Num(f32),
    Bool(bool),
    Text(String),
    Color([u8; 3]),
    Choice(String),
    None,
}

#[derive(Clone, Debug)]
#[cfg_attr(feature = "serde", derive(serde::Deserialize, serde::Serialize))]
pub struct WidgetInstance {
    pub spec: WidgetSpec,
    pub state: WidgetState,
    /// User-controlled. The model never sets this: it could not do so reliably.
    pub pinned: bool,
    /// Set for one frame when a generated button is clicked.
    pub pressed: bool,
}

impl WidgetInstance {
    pub fn from_spec(spec: WidgetSpec) -> Self {
        let state = match &spec.params {
            Params::Slider { value, .. } => WidgetState::Num(*value),
            Params::Checkbox { value } => WidgetState::Bool(*value),
            Params::Button => WidgetState::None,
            Params::Text { value } => WidgetState::Text(value.clone()),
            Params::Color { rgb } => WidgetState::Color(*rgb),
            Params::Combo { value, .. } => WidgetState::Choice(value.clone()),
            Params::Progress { value } => WidgetState::Num(*value),
        };
        Self { spec, state, pinned: false, pressed: false }
    }

    pub fn value_string(&self) -> String {
        match &self.state {
            WidgetState::Num(v) => {
                if (v.fract()).abs() < f32::EPSILON {
                    format!("{}", *v as i64)
                } else {
                    format!("{v}")
                }
            }
            WidgetState::Bool(b) => b.to_string(),
            WidgetState::Text(s) | WidgetState::Choice(s) => s.clone(),
            WidgetState::Color([r, g, b]) => format!("#{r:02X}{g:02X}{b:02X}"),
            WidgetState::None => String::new(),
        }
    }
}

/// Renders the emitted source beside the live widget it produced.
/// Returns true when a pinned widget changed, which the caller treats as a
/// request to re-prompt.
pub fn render_widgets(ui: &mut egui::Ui, widgets: &mut [WidgetInstance]) -> bool {
    let mut pinned_changed = false;

    egui::Grid::new("generated_widgets")
        .striped(true)
        .num_columns(3)
        .show(ui, |ui| {
            for w in widgets.iter_mut() {
                // Left: what the model actually emitted.
                ui.add(
                    egui::Label::new(egui::RichText::new(&w.spec.source).monospace().small())
                        .wrap(),
                );

                // Right: that spec executing.
                let response = match (&w.spec.params, &mut w.state) {
                    (Params::Slider { min, max, .. }, WidgetState::Num(v)) => {
                        Some(ui.add(egui::Slider::new(v, *min..=*max).text(&w.spec.label)))
                    }
                    (Params::Checkbox { .. }, WidgetState::Bool(b)) => {
                        Some(ui.checkbox(b, &w.spec.label))
                    }
                    (Params::Button, _) => {
                        let r = ui.button(&w.spec.label);
                        w.pressed = r.clicked();
                        Some(r)
                    }
                    (Params::Text { .. }, WidgetState::Text(s)) => {
                        Some(ui.add(egui::TextEdit::singleline(s).hint_text(&w.spec.label)))
                    }
                    (Params::Color { .. }, WidgetState::Color(rgb)) => {
                        Some(ui.color_edit_button_srgb(rgb) | ui.label(&w.spec.label))
                    }
                    (Params::Combo { options, .. }, WidgetState::Choice(sel)) => {
                        let mut changed = false;
                        egui::ComboBox::from_label(&w.spec.label)
                            .selected_text(sel.clone())
                            .show_ui(ui, |ui| {
                                for o in options {
                                    changed |= ui
                                        .selectable_value(sel, o.clone(), o)
                                        .changed();
                                }
                            });
                        if changed { pinned_changed |= w.pinned; }
                        None
                    }
                    (Params::Progress { .. }, WidgetState::Num(v)) => {
                        ui.add(egui::ProgressBar::new(*v).show_percentage());
                        None
                    }
                    _ => {
                        ui.label(&w.spec.label);
                        None
                    }
                };

                if let Some(r) = response {
                    if r.changed() && w.pinned {
                        pinned_changed = true;
                    }
                }

                // Pin toggle: liveness is the user's call.
                ui.toggle_value(&mut w.pinned, "📌")
                    .on_hover_text("Re-ask the model when this changes");
                ui.end_row();
            }
        });

    pinned_changed
}
```

Add to `llm/mod.rs`:

```rust
pub mod widgets;

pub use widgets::{WidgetInstance, WidgetState, render_widgets};
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd ~/wf/egui && cargo test -p egui_demo_app --lib widgets::`
Expected: PASS, 3 tests.

- [ ] **Step 5: Commit**

```bash
cd ~/wf/egui && cargo fmt -p egui_demo_app
git add crates/egui_demo_app/src/apps/llm/widgets.rs crates/egui_demo_app/src/apps/llm/mod.rs
git commit -m "feat(llm): render generated widgets beside their source

Two-column grid in the widget gallery's code-example idiom, plus a pin
toggle per widget. Pinning is the user's: the model cannot mark
liveness reliably."
```

---

### Task 6: Feedback encoding

**Files:**
- Create: `~/wf/egui/crates/egui_demo_app/src/apps/llm/feedback.rs`
- Modify: `~/wf/egui/crates/egui_demo_app/src/apps/llm/mod.rs`

**Interfaces:**
- Consumes: `WidgetInstance` (Task 5).
- Produces: `state_block(widgets: &[WidgetInstance]) -> Option<String>`, `press_turn(label: &str) -> String`.

- [ ] **Step 1: Write the failing test**

```rust
#[cfg(test)]
mod tests {
    use super::*;
    use crate::apps::llm::dsl::{parse_tags, validate};
    use crate::apps::llm::widgets::WidgetInstance;

    fn ws(text: &str) -> Vec<WidgetInstance> {
        validate(parse_tags(text)).0.into_iter().map(WidgetInstance::from_spec).collect()
    }

    #[test]
    fn encodes_each_widget_value_with_its_kind() {
        let block = state_block(&ws(
            "[slider label=\"Temperature\" min=0 max=1 value=0.7]\n[checkbox label=\"Dark mode\" value=true]",
        ))
        .unwrap();
        assert!(block.contains("temperature (slider) = 0.7"));
        assert!(block.contains("dark-mode (checkbox) = true"));
    }

    #[test]
    fn buttons_carry_no_value_and_are_omitted() {
        assert!(state_block(&ws(r#"[button label="Go"]"#)).is_none());
    }

    #[test]
    fn no_widgets_means_no_block() {
        assert!(state_block(&[]).is_none());
    }

    #[test]
    fn a_press_reads_as_a_user_turn() {
        assert_eq!(press_turn("Regenerate"), "Pressed \"Regenerate\"");
    }
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ~/wf/egui && cargo test -p egui_demo_app --lib feedback::`
Expected: FAIL — `cannot find function state_block`.

- [ ] **Step 3: Write minimal implementation**

```rust
use super::dsl::Params;
use super::widgets::WidgetInstance;

/// The current widget values, appended to the next user turn so the model can
/// see what the person actually set.
pub fn state_block(widgets: &[WidgetInstance]) -> Option<String> {
    let mut lines = Vec::new();
    for w in widgets {
        // A button holds no value; only its press is meaningful.
        if matches!(w.spec.params, Params::Button) {
            continue;
        }
        let kind = match w.spec.params {
            Params::Slider { .. } => "slider",
            Params::Checkbox { .. } => "checkbox",
            Params::Text { .. } => "text",
            Params::Color { .. } => "color",
            Params::Combo { .. } => "combo",
            Params::Progress { .. } => "progress",
            Params::Button => unreachable!(),
        };
        lines.push(format!("- {} ({}) = {}", w.spec.id, kind, w.value_string()));
    }
    if lines.is_empty() {
        return None;
    }
    Some(format!("Current UI state:\n{}", lines.join("\n")))
}

/// A generated button has no text of its own; name it so the transcript reads.
pub fn press_turn(label: &str) -> String {
    format!("Pressed \"{label}\"")
}
```

Add to `llm/mod.rs`:

```rust
pub mod feedback;

pub use feedback::{press_turn, state_block};
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd ~/wf/egui && cargo test -p egui_demo_app --lib feedback::`
Expected: PASS, 4 tests.

- [ ] **Step 5: Commit**

```bash
cd ~/wf/egui && cargo fmt -p egui_demo_app
git add crates/egui_demo_app/src/apps/llm/feedback.rs crates/egui_demo_app/src/apps/llm/mod.rs
git commit -m "feat(llm): encode widget values back into the conversation"
```

---

### Task 7: The system prompt

**Files:**
- Create: `~/wf/egui/crates/egui_demo_app/src/apps/llm/prompt.rs`
- Modify: `~/wf/egui/crates/egui_demo_app/src/apps/llm/mod.rs`

**Interfaces:**
- Consumes: nothing.
- Produces: `SYSTEM_PROMPT: &str`.

This is the exact run-3 prompt, which measured 5/10 clean against 3/10 for the
first draft. It is kept verbatim and in one place so a change is deliberate and
reviewable, and so the UI can display it.

- [ ] **Step 1: Write the failing test**

```rust
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_every_allowed_tag_and_forbids_inventing_others() {
        for kind in ["slider", "checkbox", "button", "text", "color", "combo", "progress"] {
            assert!(SYSTEM_PROMPT.contains(kind), "{kind} must be listed");
        }
        assert!(SYSTEM_PROMPT.contains("Never invent a tag name"));
    }

    #[test]
    fn forbids_the_drifts_that_were_actually_observed() {
        // Run 2 wrapped output in code fences and drifted into Python and HTML.
        assert!(SYSTEM_PROMPT.contains("Never use code fences"));
        assert!(SYSTEM_PROMPT.contains("Never write HTML or Python"));
        // Run 1 echoed the few-shot examples into the reply.
        assert!(SYSTEM_PROMPT.contains("Never write the word Example"));
    }

    #[test]
    fn never_shows_a_placeholder_the_model_could_copy_verbatim() {
        // All 10 run-3 replies copied `id=NAME`; asking for an id at all was the
        // single largest failure source, so the prompt must not mention one.
        assert!(!SYSTEM_PROMPT.contains("id="), "the model is never asked for an id");
    }
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ~/wf/egui && cargo test -p egui_demo_app --lib prompt::`
Expected: FAIL — `cannot find value SYSTEM_PROMPT`.

- [ ] **Step 3: Write minimal implementation**

```rust
/// The measured prompt. A first draft scored 3/10 clean; this wording scored
/// 5/10 on the same ten prompts with the same decoding. Every line earns its
/// place by suppressing a failure that was actually observed, so edit it only
/// with fresh measurements.
///
/// It deliberately never mentions an id: ids derive from the label, because
/// every reply that was asked for one copied the placeholder verbatim.
pub const SYSTEM_PROMPT: &str = r#"You build UI. Reply with ONE short sentence, then widget lines.

Use ONLY these seven tag names. Never invent a tag name:
slider, checkbox, button, text, color, combo, progress

Formats:
[slider label="TITLE" min=0 max=1 value=0.5]
[checkbox label="TITLE" value=true]
[button label="TITLE"]
[text label="TITLE" value=""]
[color label="TITLE" value=#3366FF]
[combo label="TITLE" options="A,B,C" value="A"]
[progress label="TITLE" value=0.4]

Rules:
- Numbers are plain decimals. progress and slider values are between 0 and 1.
- checkbox value is exactly true or false. Pick one; never write true|false.
- For a choice between named options use combo, never slider.
- Add live before ] only if changing it should make you reply again.
- Never use code fences. Never write HTML or Python. Never write the word Example."#;
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd ~/wf/egui && cargo test -p egui_demo_app --lib prompt::`
Expected: PASS, 3 tests.

Note: the test asserting no `id=` appears will fail if the placeholder style is
reintroduced. That is the point.

- [ ] **Step 5: Commit**

```bash
cd ~/wf/egui && cargo fmt -p egui_demo_app
git add crates/egui_demo_app/src/apps/llm/prompt.rs crates/egui_demo_app/src/apps/llm/mod.rs
git commit -m "feat(llm): pin the measured system prompt

Tests assert it forbids the drifts actually observed (code fences,
HTML/Python, echoed examples) and never shows an id placeholder."
```

---

### Task 8: Sessions app wired into the Demos tab

**Files:**
- Create: `~/wf/egui/crates/egui_demo_app/src/apps/llm/sessions.rs`
- Modify: `~/wf/egui/crates/egui_demo_app/src/apps/llm/mod.rs`
- Modify: `~/wf/egui/crates/egui_demo_app/src/wrap_app.rs`

**Interfaces:**
- Consumes: everything above, plus `SessionWindow`, `GenQueue`, `ModelConfig` from Plan 0.
- Produces: `Sessions` with `Sessions::default()`, `Sessions::ui(&mut self, ui: &mut egui::Ui)`, `Sessions::logic(&mut self, ctx: &egui::Context)`.

- [ ] **Step 1: Write the failing test**

```rust
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn starts_with_one_session() {
        let s = Sessions::default();
        assert_eq!(s.windows.len(), 1);
        assert_eq!(s.windows[0].id, 1);
    }

    #[test]
    fn new_sessions_get_distinct_ids_even_after_closing_one() {
        let mut s = Sessions::default();
        s.new_session();
        s.windows.retain(|w| w.id != 1);
        s.new_session();
        let ids: Vec<_> = s.windows.iter().map(|w| w.id).collect();
        let unique: std::collections::BTreeSet<_> = ids.iter().collect();
        assert_eq!(ids.len(), unique.len(), "ids must never be reused");
    }

    #[test]
    fn renders_a_launcher_and_its_session_windows() {
        let mut s = Sessions::default();
        let mut harness = egui_kittest::Harness::new_ui(move |ui| {
            s.ui(ui);
        });
        harness.run();
        use egui_kittest::kittest::Queryable as _;
        harness.get_by_label("Session 1");
    }
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ~/wf/egui && cargo test -p egui_demo_app --lib sessions::`
Expected: FAIL — `cannot find type Sessions`.

- [ ] **Step 3: Write minimal implementation**

```rust
use super::{SessionWindow, SessionId};

#[derive(Default)]
#[cfg_attr(feature = "serde", derive(serde::Deserialize, serde::Serialize))]
pub struct Session {
    pub draft: String,
}

#[cfg_attr(feature = "serde", derive(serde::Deserialize, serde::Serialize))]
pub struct Sessions {
    pub windows: Vec<SessionWindow>,
    pub sessions: Vec<Session>,
    next_id: SessionId,
}

impl Default for Sessions {
    fn default() -> Self {
        Self {
            windows: vec![SessionWindow::new(1)],
            sessions: vec![Session::default()],
            next_id: 2,
        }
    }
}

impl Sessions {
    pub fn new_session(&mut self) {
        let id = self.next_id;
        self.next_id += 1;
        self.windows.push(SessionWindow::new(id));
        self.sessions.push(Session::default());
    }

    pub fn ui(&mut self, ui: &mut egui::Ui) {
        if ui.button("➕ New session").clicked() {
            self.new_session();
        }
        ui.separator();

        let ctx = ui.ctx().clone();
        for (win, session) in self.windows.iter_mut().zip(self.sessions.iter_mut()) {
            win.show(&ctx, |ui| {
                ui.add(
                    egui::TextEdit::multiline(&mut session.draft)
                        .desired_rows(2)
                        .hint_text("ask for a control"),
                );
            });
        }
        self.windows.retain(|w| w.open);
    }

    /// Runs every frame even when windows are closed, so a generation keeps
    /// streaming into a collapsed session.
    pub fn logic(&mut self, _ctx: &egui::Context) {}
}
```

Wire into `wrap_app.rs`. Add to `State`:

```rust
    sessions: crate::apps::llm::Sessions,
```

and in `show_selected_app`, after the existing loop:

```rust
        // Rendered explicitly rather than registered in `apps_iter_mut`, which
        // also builds the tab bar: a second entry on Anchor::Demo would add a
        // duplicate tab button pointing at the same anchor.
        if selected_anchor == Anchor::Demo {
            self.state.sessions.ui(ui);
        }
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd ~/wf/egui && cargo test -p egui_demo_app --lib sessions::`
Expected: PASS, 3 tests.

- [ ] **Step 5: Verify the whole crate and the wasm target**

```bash
cd ~/wf/egui
cargo test -p egui_demo_app
cargo check -p egui_demo_app --lib --target wasm32-unknown-unknown --no-default-features --features glow
```

The snapshot test will fail on the Demos tab, which now has a session window.
Inspect the diff, confirm the only change is the added window, then:
`UPDATE_SNAPSHOTS=1 cargo test -p egui_demo_app --test test_demo_app`

- [ ] **Step 6: Commit**

```bash
cd ~/wf/egui && cargo fmt -p egui_demo_app
git add crates/egui_demo_app/src/apps/llm/sessions.rs \
        crates/egui_demo_app/src/apps/llm/mod.rs \
        crates/egui_demo_app/src/wrap_app.rs \
        crates/egui_demo_app/tests/snapshots
git commit -m "feat(llm): multi-session chat windows in the Demos tab"
```

---

## Done when

- `cargo test -p egui_demo_app` passes, including parse, validate, reveal, retry, widgets, feedback, prompt and sessions.
- `cargo check` passes for the wasm lib target.
- `./build.sh` succeeds and the Demos tab shows session windows at
  `http://pocagi.com.localhost:8787/`.
- Asking for a control renders a widget beside its source, and no raw tag text
  or rejection notice is ever visible.
