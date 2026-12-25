//! In-browser LFM3-Omni in the LLM Chat (lane L3-lfm3-in-chat).
//!
//! The page's `webllm` bridge offers LFM3-Omni as catalogue rows with engine `"lfm3"`
//! (pocagi `src/lfm3/chat_route.js`) and hands that engine's load, generate and stop to
//! `globalThis.pocagiLfm3`. So the chat loads, streams and stops it through the paths it
//! already has; this module only gives the picker a section of its own for it and the
//! texts that name it. It reports `tools: true` when loaded, which turns on the Agent
//! switch (`pocagiAgent.available()`).
//!
//! Two sizes: q4f16s (our shrunken decoder, 1.1 GB, fits 8 GB machines) is the default;
//! q4f16 (the official weights, 1.4 GB) is for machines with more memory.
//!
//! Voice (lane L4): the speech files (~515 MB) download only after the person presses
//! "Use LFM3 voice" here ([`voice_control`]). The press calls `pocagiLfm3.prepareVoice()`,
//! which starts the download at once (or right after the model loads) with a progress bar
//! here and next to the chat status, and resumes the page's audio output so later replies
//! may play without another click. From then on new replies are spoken (`live_voice`).
//! Never automatic.

use super::live_voice::VoiceStatus;
use super::model_picker::{Catalog, CatalogModel, Selection, disabled_reason, format_size};

/// The catalogue engine of the in-browser LFM3-Omni rows.
pub const ENGINE: &str = "lfm3";
/// The default size: q4f16s.
pub const DEFAULT_ID: &str = "lfm3-omni-2b-q4f16s";
/// The official q4f16 weights, for machines with more memory.
pub const LARGE_ID: &str = "lfm3-omni-2b-q4f16";

/// Is this a catalogue row (or a loaded engine) of the in-browser LFM3-Omni?
pub fn is_lfm3(engine: &str) -> bool {
    engine == ENGINE
}

/// The LFM3 rows of the catalogue, default size first. Empty on a bridge without them.
pub fn rows(catalog: &Catalog) -> Vec<&CatalogModel> {
    let mut out: Vec<&CatalogModel> = catalog
        .models
        .iter()
        .filter(|m| is_lfm3(&m.engine))
        .collect();
    out.sort_by_key(|m| (m.id != DEFAULT_ID, m.id != LARGE_ID));
    out
}

/// The status-line name of the engine.
pub const ENGINE_LABEL: &str = "WebGPU (LFM3-Omni, in browser)";

/// Hover text on the Agent switch when it is off because the model can't call tools.
pub const AGENT_NEEDS: &str = "Needs a model that can call tools: LFM3-Omni (in browser, WebGPU) or a server model, and a local turn.";

/// The picker section: "In-browser LFM3-Omni" with one row per size. Returns true when the
/// selection changed. Nothing is drawn when the bridge offers no LFM3 rows.
pub fn section(
    ui: &mut egui::Ui,
    catalog: &Catalog,
    selection: &mut Option<Selection>,
    ui_mode: bool,
) -> bool {
    let rows = rows(catalog);
    if rows.is_empty() {
        return false;
    }
    let mut changed = false;
    let lfm3_chosen = selection.as_ref().is_some_and(|s| is_lfm3(&s.engine));
    ui.add_space(4.0);
    ui.strong("LFM3-Omni in this browser");
    ui.weak("Runs on your GPU (WebGPU); nothing leaves the browser. Can call tools, so the 🛠 Agent switch works.");
    for m in rows {
        let reason = disabled_reason(m, ui_mode);
        let is_selected = selection.as_ref().is_some_and(|s| s.id == m.id);
        ui.horizontal(|ui| {
            let resp = ui.add_enabled(
                reason.is_none(),
                egui::Button::selectable(
                    is_selected,
                    format!("{} · {}", m.label, format_size(m.size_mb)),
                ),
            );
            let resp = match &reason {
                Some(why) => resp.on_disabled_hover_text(why),
                None => resp.on_hover_text(&m.id),
            };
            if resp.clicked() && !is_selected {
                *selection = Some(Selection::of(m));
                changed = true;
            }
            match &reason {
                Some(why) => ui.weak(why),
                None => ui.weak(&m.why),
            };
        });
    }
    if lfm3_chosen && voice_available() {
        match voice_control(ui, &voice_status()) {
            VoiceAction::TurnOn => prepare_voice(),
            VoiceAction::TurnOff => disable_voice(),
            VoiceAction::None => {}
        }
    }
    changed
}

/// What the person did with the voice control.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VoiceAction {
    None,
    /// "Use LFM3 voice": opt in (remembered on this device) and start the download.
    TurnOn,
    /// "Turn LFM3 voice off": forget the opt-in; replies are no longer spoken.
    TurnOff,
}

/// The voice opt-in, under the LFM3 rows when an LFM3 size is chosen: the button while off
/// (or after a failure, to retry), a progress bar while the files download, a note and a way
/// to turn it off once on.
pub fn voice_control(ui: &mut egui::Ui, status: &VoiceStatus) -> VoiceAction {
    let off_button = |ui: &mut egui::Ui| {
        if ui
            .small_button(VOICE_OFF_BUTTON)
            .on_hover_text("Stop speaking replies and forget the choice on this device. Downloaded files stay in the browser's cache until it clears them.")
            .clicked()
        {
            VoiceAction::TurnOff
        } else {
            VoiceAction::None
        }
    };
    match status.state.as_str() {
        "waiting" | "ready" => {
            ui.weak(status.line());
            off_button(ui)
        }
        "downloading" => {
            ui.add(egui::ProgressBar::new(status.fraction()).text(status.line()));
            ui.ctx()
                .request_repaint_after(std::time::Duration::from_millis(250));
            off_button(ui)
        }
        _ => {
            if status.failed() {
                ui.colored_label(ui.visuals().warn_fg_color, status.line());
            }
            if ui
                .button(VOICE_BUTTON)
                .on_hover_text(
                    "Downloads LFM3-Omni's voice once (then it stays cached) and reads new replies aloud \
                     with it, on your GPU. Output only: no microphone. The choice is remembered on this \
                     device until you turn it off. Mute it next to the chat status. Without this, the \
                     helper uses your browser's voice.",
                )
                .clicked()
            {
                VoiceAction::TurnOn
            } else {
                VoiceAction::None
            }
        }
    }
}

/// The button that forgets the opt-in.
pub const VOICE_OFF_BUTTON: &str = "Turn LFM3 voice off";

/// The opt-in button's text.
pub const VOICE_BUTTON: &str = "🔊 Use LFM3 voice (downloads ~515 MB)";

/// `pocagiLfm3.voiceStatus()`; off on a page without it.
pub fn voice_status() -> VoiceStatus {
    #[cfg(target_arch = "wasm32")]
    {
        VoiceStatus::from_json(
            &call_bridge("voiceStatus")
                .and_then(|v| v.as_string())
                .unwrap_or_default(),
        )
    }
    #[cfg(not(target_arch = "wasm32"))]
    VoiceStatus::default()
}

/// "Turn LFM3 voice off": `pocagiLfm3.disableVoice()`, and stop what is being said.
pub fn disable_voice() {
    super::live_voice::stop_speech();
    #[cfg(target_arch = "wasm32")]
    let _ = call_bridge("disableVoice");
}

/// The press: resume the audio output inside the click, then opt in and start the download
/// (`prepareVoice`; an older bridge only has `enableVoice`).
pub fn prepare_voice() {
    super::live_voice::unlock_audio();
    #[cfg(target_arch = "wasm32")]
    if call_bridge("prepareVoice").is_none() {
        let _ = call_bridge("enableVoice");
    }
}

/// The page's `pocagiLfm3`, if it is an object.
#[cfg(target_arch = "wasm32")]
fn lfm3_bridge() -> Option<wasm_bindgen::JsValue> {
    use wasm_bindgen::JsValue;
    js_sys::Reflect::get(&js_sys::global(), &JsValue::from_str("pocagiLfm3"))
        .ok()
        .filter(|b| b.is_object())
}

/// Call `pocagiLfm3.<name>()` if it is a function; its result.
#[cfg(target_arch = "wasm32")]
fn call_bridge(name: &str) -> Option<wasm_bindgen::JsValue> {
    use wasm_bindgen::{JsCast as _, JsValue};
    let b = lfm3_bridge()?;
    let f = js_sys::Reflect::get(&b, &JsValue::from_str(name))
        .ok()?
        .dyn_into::<js_sys::Function>()
        .ok()?;
    f.call0(&b).ok()
}

/// True when the page's LFM3 bridge has voice (`enableVoice` exists).
#[cfg(target_arch = "wasm32")]
pub fn voice_available() -> bool {
    use wasm_bindgen::JsValue;
    lfm3_bridge()
        .and_then(|b| js_sys::Reflect::get(&b, &JsValue::from_str("enableVoice")).ok())
        .is_some_and(|f| f.is_function())
}

/// `pocagiLfm3.voiceEnabled()`: the person opted in (now, or on an earlier visit: remembered).
#[cfg(target_arch = "wasm32")]
pub fn voice_enabled() -> bool {
    call_bridge("voiceEnabled").is_some_and(|v| v.as_bool() == Some(true))
}

/// No page, no voice.
#[cfg(not(target_arch = "wasm32"))]
pub fn voice_available() -> bool {
    false
}

#[cfg(not(target_arch = "wasm32"))]
pub fn voice_enabled() -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn catalog() -> Catalog {
        Catalog::from_json(
            r#"{"device":{"webgpu":true,"f16":true},"models":[
              {"id":"A-MLC","engine":"webllm","family":"A","label":"A","sizeMB":376,"compatible":true,"uiCapable":true},
              {"id":"lfm3-omni-2b-q4f16","engine":"lfm3","family":"LFM3-Omni","label":"LFM3-Omni (in browser, WebGPU, more memory)","sizeMB":1432,"compatible":true,"uiCapable":true},
              {"id":"lfm3-omni-2b-q4f16s","engine":"lfm3","family":"LFM3-Omni","label":"LFM3-Omni (in browser, WebGPU)","sizeMB":1134,"compatible":true,"uiCapable":true,"lowResource":true}
            ]}"#,
        )
        .unwrap()
    }

    #[test]
    fn rows_put_the_default_size_first() {
        let c = catalog();
        let r = rows(&c);
        assert_eq!(r.len(), 2);
        assert_eq!(r[0].id, DEFAULT_ID);
        assert_eq!(r[0].label, "LFM3-Omni (in browser, WebGPU)");
        assert_eq!(r[1].id, LARGE_ID);
    }

    #[test]
    fn no_rows_on_an_older_bridge() {
        let c = Catalog::from_json(r#"{"models":[{"id":"A-MLC","engine":"webllm"}]}"#).unwrap();
        assert!(rows(&c).is_empty());
    }

    #[test]
    fn clicking_a_row_selects_that_size() {
        use egui_kittest::kittest::Queryable as _;
        let c = catalog();
        let picked = std::rc::Rc::new(std::cell::RefCell::new(None::<Selection>));
        let out = picked.clone();
        let mut harness = egui_kittest::Harness::builder().allow_missing_glyphs()
            .with_size(egui::vec2(700.0, 400.0))
            .build_ui(move |ui| {
                let mut sel = out.borrow().clone();
                if section(ui, &c, &mut sel, false) {
                    *out.borrow_mut() = sel;
                }
            });
        harness.run();
        harness
            .get_by_label_contains("LFM3-Omni (in browser, WebGPU) ·")
            .click();
        harness.run();
        let sel = picked.borrow().clone().expect("a size was chosen");
        assert_eq!(sel.id, DEFAULT_ID);
        assert_eq!(sel.engine, ENGINE);
    }

    #[test]
    fn the_picker_lists_lfm3_only_in_its_section_and_offers_no_upgrade_from_it() {
        use super::super::model_picker::{PickerState, engine_label, grouped, upgrade_target};
        let mut c = catalog();
        c.tiers = serde_json::from_str(
            r#"{"instant":{"id":"A-MLC","engine":"webllm","sizeMB":376},
                "smart":{"id":"B-MLC","engine":"webllm","sizeMB":2264}}"#,
        )
        .unwrap();
        let groups = grouped(&c, &PickerState::default());
        assert!(groups.iter().all(|(f, _)| f != "LFM3-Omni"));
        assert!(upgrade_target(&c, DEFAULT_ID).is_none());
        assert_eq!(engine_label(ENGINE), ENGINE_LABEL);
    }

    #[test]
    fn voice_is_off_without_a_page() {
        assert!(!voice_available());
        assert!(!voice_enabled());
    }

    #[test]
    fn voice_control_asks_first_shows_the_download_then_says_it_is_on() {
        use egui_kittest::kittest::Queryable as _;
        for json in [
            r#"{"state":"off"}"#,
            r#"{"state":"error","error":"HTTP 503"}"#,
            r#"{"state":"downloading","loaded":200000000,"total":515000000}"#,
            r#"{"state":"ready"}"#,
        ] {
            let status = VoiceStatus::from_json(json);
            let pressed = std::rc::Rc::new(std::cell::Cell::new(0u8));
            let out = pressed.clone();
            let shown = status.clone();
            let mut harness = egui_kittest::Harness::builder().allow_missing_glyphs()
                .with_size(egui::vec2(700.0, 200.0))
                .build_ui(move |ui| match voice_control(ui, &shown) {
                    VoiceAction::TurnOn => out.set(1),
                    VoiceAction::TurnOff => out.set(2),
                    VoiceAction::None => {}
                });
            harness.run_steps(2);
            let button = harness
                .query_by_label_contains("(downloads ~515 MB)")
                .is_some();
            match status.state.as_str() {
                "off" | "error" => {
                    assert!(button, "{json}: the opt-in (or retry) button");
                    if status.failed() {
                        assert!(harness.query_by_label_contains("HTTP 503").is_some());
                    }
                    harness.get_by_label_contains("(downloads ~515 MB)").click();
                    harness.run_steps(2);
                    assert_eq!(pressed.get(), 1, "pressing the button is the opt-in");
                }
                "downloading" => {
                    assert!(!button);
                    assert!(
                        harness
                            .query_by_label_contains("Downloading LFM3 voice · 200 / 515 MB")
                            .is_some()
                    );
                }
                _ => {
                    assert!(!button);
                    assert!(
                        harness
                            .query_by_label_contains("new replies are spoken")
                            .is_some()
                    );
                    harness.get_by_label(VOICE_OFF_BUTTON).click();
                    harness.run_steps(2);
                    assert_eq!(pressed.get(), 2, "the opt-in can be taken back");
                }
            }
        }
    }
}
