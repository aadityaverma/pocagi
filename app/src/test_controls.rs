//! Names and positions of the controls on screen, for the browser tests (`test-hooks` builds only).
//!
//! The app is one canvas, so a browser test cannot find a button by its text and used to click fixed
//! positions, which broke whenever a row was added. egui already describes every widget for screen
//! readers (`AccessKit`); this plugin turns that on and publishes the list, once per pass, as JSON in
//! `globalThis.__pocagiControls`. `control()` in `test/e2e/helpers.cjs` reads it.

use egui::accesskit::{Role, Toggled, TreeUpdate};

/// Publishes the controls of the last pass.
#[derive(Default)]
pub struct TestControls {
    json: String,
}

impl TestControls {
    /// The controls of the last pass, as published to the page.
    pub fn json(&self) -> &str {
        &self.json
    }
}

impl egui::Plugin for TestControls {
    fn debug_name(&self) -> &'static str {
        "pocagi test controls"
    }

    fn setup(&mut self, ctx: &egui::Context) {
        ctx.enable_accesskit();
    }

    fn output_hook(&mut self, ctx: &egui::Context, output: &mut egui::FullOutput) {
        let Some(update) = &output.platform_output.accesskit_update else {
            return;
        };
        let json = controls_json(update, ctx.zoom_factor());
        if json != self.json {
            self.json = json;
            #[cfg(target_arch = "wasm32")]
            crate::wrap_app::js_set(
                "__pocagiControls",
                wasm_bindgen::JsValue::from_str(&self.json),
            );
        }
    }
}

/// `[{role, label, rect: [x0, y0, x1, y1], disabled?, on?}]`, in CSS pixels of the canvas. Text boxes
/// have no label of their own, so theirs is the placeholder. What the person typed is never included.
fn controls_json(update: &TreeUpdate, zoom: f32) -> String {
    let rows: Vec<serde_json::Value> = update
        .nodes
        .iter()
        .filter_map(|(_, node)| {
            let role = match node.role() {
                Role::Button => "button",
                Role::CheckBox => "checkbox",
                Role::RadioButton => "radio",
                Role::ComboBox => "combo",
                Role::Link => "link",
                Role::TextInput | Role::MultilineTextInput => "text",
                _ => return None,
            };
            let label = node.label().or_else(|| node.placeholder())?;
            let b = node.bounds()?;
            let px = |v: f64| (v * f64::from(zoom)).round();
            let mut row = serde_json::json!({
                "role": role,
                "label": label,
                "rect": [px(b.x0), px(b.y0), px(b.x1), px(b.y1)],
            });
            if node.is_disabled() {
                row["disabled"] = true.into();
            }
            if let Some(toggled) = node.toggled() {
                row["on"] = (toggled == Toggled::True).into();
            }
            Some(row)
        })
        .collect();
    serde_json::Value::Array(rows).to_string()
}
