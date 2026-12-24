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
//! Voice (lane L4): the helper speaks with LFM3-Omni's own voice when the model is loaded
//! and the speech files (~515 MB) are cached or allowed. They download only after the person
//! presses "Use LFM3 voice" here ([`voice_control`]), which calls `pocagiLfm3.enableVoice()`;
//! the download then starts with the next spoken reply. Never automatic.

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
    if lfm3_chosen && voice_available() && voice_control(ui, voice_enabled()) {
        enable_voice();
    }
    changed
}

/// The voice opt-in, under the LFM3 rows when an LFM3 size is chosen. `enabled` is
/// `pocagiLfm3.voiceEnabled()`. Returns true when the person pressed "Use LFM3 voice".
pub fn voice_control(ui: &mut egui::Ui, enabled: bool) -> bool {
    if enabled {
        ui.weak(VOICE_ON);
        return false;
    }
    ui.button(VOICE_BUTTON)
        .on_hover_text(
            "The helper reads replies aloud with LFM3-Omni's own voice, on your GPU. \
             The speech files download once, with the next spoken reply, then stay cached. \
             Without this, it uses your browser's voice.",
        )
        .clicked()
}

/// The opt-in button's text.
pub const VOICE_BUTTON: &str = "🔊 Use LFM3 voice (downloads ~515 MB)";
/// Shown once the opt-in is given.
pub const VOICE_ON: &str =
    "🔊 LFM3 voice on: the speech files download with the next spoken reply, unless cached.";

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

/// `pocagiLfm3.voiceEnabled()`: the person opted in this page session.
#[cfg(target_arch = "wasm32")]
pub fn voice_enabled() -> bool {
    call_bridge("voiceEnabled").is_some_and(|v| v.as_bool() == Some(true))
}

/// `pocagiLfm3.enableVoice()`: the opt-in. Downloads nothing by itself.
#[cfg(target_arch = "wasm32")]
pub fn enable_voice() {
    let _ = call_bridge("enableVoice");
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

#[cfg(not(target_arch = "wasm32"))]
pub fn enable_voice() {}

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
        let mut harness = egui_kittest::Harness::builder()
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
    fn voice_control_asks_first_then_says_it_is_on() {
        use egui_kittest::kittest::Queryable as _;
        for enabled in [false, true] {
            let pressed = std::rc::Rc::new(std::cell::Cell::new(false));
            let out = pressed.clone();
            let mut harness = egui_kittest::Harness::builder()
                .with_size(egui::vec2(700.0, 200.0))
                .build_ui(move |ui| {
                    if voice_control(ui, enabled) {
                        out.set(true);
                    }
                });
            harness.run();
            if enabled {
                assert!(harness.query_by_label_contains("515 MB)").is_none());
                assert!(harness.query_by_label_contains("LFM3 voice on").is_some());
            } else {
                assert!(harness.query_by_label_contains("LFM3 voice on").is_none());
                harness.get_by_label_contains("Use LFM3 voice").click();
                harness.run();
                assert!(pressed.get(), "pressing the button is the opt-in");
            }
        }
    }
}
