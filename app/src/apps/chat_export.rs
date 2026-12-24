//! Export a conversation as Markdown or JSON, and import JSON back (lane L6).
//!
//! Export is a browser download made on this device: nothing is uploaded, so the privacy meter
//! does not count it. Import reads a file the user picks; the conversation opens as a new chat.
//! An imported file is data from outside: it is size-capped, every turn is marked finished, and
//! a "Share…" query it carries is dropped (sharing starts only from answers made here).

use serde::{Deserialize, Serialize};

use super::chat_app::Turn;
use super::tool_steps;
use super::ui_nodes;

/// The `format` field of an exported conversation.
pub const FORMAT: &str = "pocagi-chat";
/// The newest export version this build reads and the one it writes.
pub const VERSION: u32 = 1;
/// The largest file import accepts, in bytes.
pub const IMPORT_MAX_BYTES: usize = 8 * 1024 * 1024;
/// The most turns import keeps (the newest).
pub const IMPORT_MAX_TURNS: usize = 1000;

#[derive(Serialize, Deserialize)]
struct Export {
    format: String,
    version: u32,
    #[serde(default)]
    title: String,
    #[serde(default)]
    turns: Vec<Turn>,
}

/// A safe file name from a conversation name: `pocagi-chat-<name>.<ext>`.
pub fn file_name(title: &str, ext: &str) -> String {
    let mut slug = String::new();
    for c in title.chars() {
        if c.is_alphanumeric() {
            slug.extend(c.to_lowercase());
        } else if !slug.ends_with('-') && !slug.is_empty() {
            slug.push('-');
        }
        if slug.chars().count() >= 40 {
            break;
        }
    }
    let slug = slug.trim_matches('-');
    if slug.is_empty() {
        format!("pocagi-chat.{ext}")
    } else {
        format!("pocagi-chat-{slug}.{ext}")
    }
}

/// The conversation as JSON that [`from_json`] reads back.
pub fn to_json(title: &str, turns: &[Turn]) -> String {
    let e = Export {
        format: FORMAT.to_owned(),
        version: VERSION,
        title: title.to_owned(),
        turns: turns.to_vec(),
    };
    serde_json::to_string_pretty(&e).unwrap_or_default()
}

/// Read an exported conversation: its name and turns, ready to show.
pub fn from_json(text: &str) -> Result<(String, Vec<Turn>), String> {
    if text.len() > IMPORT_MAX_BYTES {
        return Err(format!(
            "That file is too large to import (the limit is {} MB).",
            IMPORT_MAX_BYTES / (1024 * 1024)
        ));
    }
    let e: Export = serde_json::from_str(text).map_err(|_| {
        "That file is not a pocagi conversation (JSON exported from the chat).".to_owned()
    })?;
    if e.format != FORMAT {
        return Err(
            "That file is not a pocagi conversation (JSON exported from the chat).".to_owned(),
        );
    }
    if e.version > VERSION {
        return Err(
            "That conversation was exported by a newer pocagi; update this page and try again."
                .to_owned(),
        );
    }
    let start = e.turns.len().saturating_sub(IMPORT_MAX_TURNS);
    let turns = e.turns[start..].iter().cloned().map(settle).collect();
    Ok((e.title, turns))
}

/// An imported turn cannot still be generating, and cannot start a share.
fn settle(mut t: Turn) -> Turn {
    if !t.reply.done {
        t.reply.done = true;
        if t.reply.error.is_none() && t.reply.raw.is_empty() {
            t.reply.error = Some("This reply had not finished when it was exported.".to_owned());
        }
    }
    t.reply.status.clear();
    t.reply.share_query = None;
    t
}

/// The reply's readable text for Markdown.
fn reply_text(t: &Turn) -> String {
    let r = &t.reply;
    if let Some(plain) = &r.plain {
        return plain.clone();
    }
    if r.ui {
        let prose = ui_nodes::stream::partial_first_text(&r.raw);
        let mut s = prose;
        if !r.raw.trim().is_empty() {
            if !s.is_empty() {
                s.push_str("\n\n");
            }
            s.push_str("```json\n");
            s.push_str(r.raw.trim());
            s.push_str("\n```");
        }
        return s;
    }
    r.raw.clone()
}

/// The conversation as Markdown, for reading.
pub fn to_markdown(title: &str, turns: &[Turn]) -> String {
    let mut md = format!(
        "# {title}\n\n_Exported from pocagi. Made on this device; nothing was uploaded._\n"
    );
    for t in turns {
        md.push_str("\n## You\n\n");
        md.push_str(t.typed.trim());
        md.push('\n');
        for a in &t.attachments {
            md.push_str(&format!("\n📎 {} ({} bytes)\n", a.name, a.size));
        }
        if !t.changes.is_empty() {
            md.push_str("\nUI changes sent:\n");
            for c in &t.changes {
                md.push_str(&format!("- {c}\n"));
            }
        }
        md.push_str("\n## Assistant\n\n");
        let steps = tool_steps::export_lines(&t.reply.steps);
        if !steps.is_empty() {
            for s in steps {
                md.push_str(&format!("- {s}\n"));
            }
            md.push('\n');
        }
        let text = reply_text(t);
        if !text.trim().is_empty() {
            md.push_str(text.trim());
            md.push('\n');
        }
        if let Some(e) = &t.reply.error {
            md.push_str(&format!("\n_{}_\n", e.trim()));
        }
        if let Some(src) = &t.reply.source {
            md.push_str(&format!("\n_{src}_\n"));
        }
        if let Some(web) = &t.reply.web
            && !web.items.is_empty()
        {
            md.push_str("\nSources:\n");
            for i in &web.items {
                md.push_str(&format!("{}. [{}]({})\n", i.n, i.title, i.url));
            }
        }
        if !t.reply.citations.is_empty() {
            let names: Vec<&str> = t.reply.citations.iter().map(|c| c.name.as_str()).collect();
            md.push_str(&format!("\nCited: {}\n", names.join(", ")));
        }
    }
    md
}

/// Browser download and file pick for export/import. Off the web these do nothing.
pub mod io {
    use std::{cell::RefCell, rc::Rc};

    /// A picked file's text (or why it could not be read), handed back to the chat.
    pub type Picked = Rc<RefCell<Option<Result<String, String>>>>;

    /// Save `text` as a download named `name`. Made in this browser; nothing is uploaded.
    #[cfg(target_arch = "wasm32")]
    pub fn download(name: &str, mime: &str, text: &str) -> Result<(), String> {
        use wasm_bindgen::JsCast as _;
        let err = |e: wasm_bindgen::JsValue| format!("Could not save the file: {e:?}");
        let window = web_sys::window().ok_or("no window")?;
        let document = window.document().ok_or("no document")?;
        let parts = js_sys::Array::of1(&wasm_bindgen::JsValue::from_str(text));
        let opts = web_sys::BlobPropertyBag::new();
        opts.set_type(mime);
        let blob = web_sys::Blob::new_with_str_sequence_and_options(&parts, &opts).map_err(err)?;
        let url = web_sys::Url::create_object_url_with_blob(&blob).map_err(err)?;
        let a: web_sys::HtmlAnchorElement = document
            .create_element("a")
            .map_err(err)?
            .dyn_into()
            .map_err(|_| "not an anchor".to_owned())?;
        a.set_href(&url);
        a.set_download(name);
        a.style().set_property("display", "none").map_err(err)?;
        let body = document.body().ok_or("no body")?;
        body.append_child(&a).map_err(err)?;
        a.click();
        a.remove();
        // Revoke later: some browsers read the URL after click() returns.
        let revoke = wasm_bindgen::closure::Closure::once_into_js(move || {
            let _ = web_sys::Url::revoke_object_url(&url);
        });
        let _ = window
            .set_timeout_with_callback_and_timeout_and_arguments_0(revoke.unchecked_ref(), 10_000);
        Ok(())
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn download(_name: &str, _mime: &str, _text: &str) -> Result<(), String> {
        Err("Saving files needs the web build.".to_owned())
    }

    /// Ask the user for a JSON file; its text arrives in `out` (and a repaint is requested).
    #[cfg(target_arch = "wasm32")]
    pub fn pick_json(ctx: &egui::Context, out: Picked) {
        use wasm_bindgen::{JsCast as _, closure::Closure};
        let Some(document) = web_sys::window().and_then(|w| w.document()) else {
            return;
        };
        let Ok(input) = document
            .create_element("input")
            .map(|e| e.unchecked_into::<web_sys::HtmlInputElement>())
        else {
            return;
        };
        input.set_type("file");
        input.set_accept(".json,application/json");
        let _ = input.style().set_property("display", "none");
        if let Some(body) = document.body() {
            let _ = body.append_child(&input);
        }
        let ctx = ctx.clone();
        let el = input.clone();
        let on_change = Closure::once_into_js(move || {
            let file = el.files().and_then(|f| f.get(0));
            el.remove();
            let Some(file) = file else {
                return;
            };
            if file.size() > super::IMPORT_MAX_BYTES as f64 {
                *out.borrow_mut() = Some(Err(format!(
                    "That file is too large to import (the limit is {} MB).",
                    super::IMPORT_MAX_BYTES / (1024 * 1024)
                )));
                ctx.request_repaint();
                return;
            }
            let promise = file.text();
            wasm_bindgen_futures::spawn_local(async move {
                let got = wasm_bindgen_futures::JsFuture::from(promise).await;
                *out.borrow_mut() = Some(match got {
                    Ok(v) => v
                        .as_string()
                        .ok_or_else(|| "The file could not be read.".to_owned()),
                    Err(_) => Err("The file could not be read.".to_owned()),
                });
                ctx.request_repaint();
            });
        });
        let _ = input.add_event_listener_with_callback("change", on_change.unchecked_ref());
        let el = input.clone();
        let on_cancel = Closure::once_into_js(move || el.remove());
        let _ = input.add_event_listener_with_callback("cancel", on_cancel.unchecked_ref());
        input.click();
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn pick_json(_ctx: &egui::Context, out: Picked) {
        *out.borrow_mut() = Some(Err("Opening files needs the web build.".to_owned()));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::apps::tool_steps::{StepEvent, apply};
    use crate::apps::ui_nodes::request::Attachment;

    fn sample() -> Vec<Turn> {
        let mut a = Turn {
            typed: "weather in Pune?".into(),
            sent: "weather in Pune?".into(),
            ..Turn::default()
        };
        apply(&mut a.reply.steps, StepEvent::Start("web_search".into()));
        apply(
            &mut a.reply.steps,
            StepEvent::Detail {
                name: "web_search".into(),
                detail: "Pune weather".into(),
            },
        );
        apply(
            &mut a.reply.steps,
            StepEvent::End {
                name: "web_search".into(),
                ok: true,
            },
        );
        a.reply.raw = "Sunny, 31 °C [1].".into();
        a.reply.done = true;
        a.reply.share_query = Some(serde_json::json!({"q": 1}));
        let mut b = Turn {
            typed: "thanks".into(),
            ..Turn::default()
        };
        b.attachments.push(Attachment {
            name: "notes.txt".into(),
            size: 12,
            content: "hello".into(),
            content_dropped: false,
        });
        b.reply.error = Some("Stopped.".into());
        b.reply.done = true;
        vec![a, b]
    }

    #[test]
    fn json_round_trips_and_drops_share_queries() {
        let json = to_json("Pune trip", &sample());
        let (title, turns) = from_json(&json).unwrap();
        assert_eq!(title, "Pune trip");
        assert_eq!(turns.len(), 2);
        assert_eq!(turns[0].reply.raw, "Sunny, 31 °C [1].");
        assert_eq!(turns[0].reply.steps.len(), 1);
        assert!(turns[0].reply.share_query.is_none());
        assert_eq!(turns[1].attachments[0].content, "hello");
    }

    #[test]
    fn import_refuses_other_files() {
        assert!(from_json("not json").is_err());
        assert!(from_json(r#"{"format":"other","version":1}"#).is_err());
        assert!(
            from_json(r#"{"format":"pocagi-chat","version":99}"#)
                .unwrap_err()
                .contains("newer")
        );
        let big = format!(
            "{{\"format\":\"pocagi-chat\",\"version\":1,\"title\":\"{}\"}}",
            "x".repeat(IMPORT_MAX_BYTES)
        );
        assert!(from_json(&big).unwrap_err().contains("too large"));
    }

    #[test]
    fn imported_turns_are_finished() {
        let json = r#"{"format":"pocagi-chat","version":1,"title":"t","turns":[{"typed":"hi","reply":{"done":false,"status":"thinking"}}]}"#;
        let (_, turns) = from_json(json).unwrap();
        assert!(turns[0].reply.done);
        assert!(turns[0].reply.status.is_empty());
        assert!(turns[0].reply.error.is_some());
    }

    #[test]
    fn import_keeps_the_newest_turns() {
        let turns: Vec<Turn> = (0..IMPORT_MAX_TURNS + 3)
            .map(|i| Turn {
                typed: format!("m{i}"),
                ..Turn::default()
            })
            .collect();
        let (_, back) = from_json(&to_json("t", &turns)).unwrap();
        assert_eq!(back.len(), IMPORT_MAX_TURNS);
        assert_eq!(back[0].typed, "m3");
    }

    #[test]
    fn markdown_reads_well() {
        let md = to_markdown("Pune trip", &sample());
        assert!(md.starts_with("# Pune trip\n"));
        assert!(md.contains("## You\n\nweather in Pune?"));
        assert!(md.contains("- 🔎 Searched the web: “Pune weather” (ok)"));
        assert!(md.contains("Sunny, 31 °C [1]."));
        assert!(md.contains("📎 notes.txt (12 bytes)"));
        assert!(
            !md.contains("hello"),
            "attachment content stays out of the readable export"
        );
        assert!(md.contains("_Stopped._"));
    }

    #[test]
    fn ui_replies_keep_their_prose_and_widgets() {
        let mut t = Turn {
            typed: "plan".into(),
            ..Turn::default()
        };
        t.reply.ui = true;
        t.reply.raw = r#"[{"type":"text","md":"Day one"}]"#.into();
        let md = to_markdown("x", &[t]);
        assert!(md.contains("Day one"));
        assert!(md.contains("```json"));
    }

    #[test]
    fn file_names_are_safe() {
        assert_eq!(
            file_name("Pune trip: day 1/2", "md"),
            "pocagi-chat-pune-trip-day-1-2.md"
        );
        assert_eq!(file_name("../../", "json"), "pocagi-chat.json");
        assert_eq!(file_name("", "json"), "pocagi-chat.json");
        assert!(file_name(&"a".repeat(200), "md").len() < 60);
    }
}
