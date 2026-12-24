//! Demo app for egui

/// "(source code)" link to this file in the pocagi repo. The app now lives in pocagi (`app/`),
/// so `egui_demo_lib::egui_github_link_file!` (which points at emilk/egui) gives a dead link.
macro_rules! pocagi_source_link {
    () => {
        egui::github_link_file!(
            "https://github.com/aadityaverma/pocagi/blob/main/",
            egui::RichText::new("(source code)").small()
        )
    };
}

/// Raw URL of the calling file in the pocagi repo (the native HTTP demo fetches it).
#[cfg_attr(target_arch = "wasm32", expect(unused_macros))]
macro_rules! pocagi_raw_source_url {
    () => {
        concat!("https://raw.githubusercontent.com/aadityaverma/pocagi/main/", file!())
    };
}

mod apps;
mod backend_panel;
mod frame_history;
#[cfg(feature = "test-hooks")]
pub mod test_controls;
mod wrap_app;

pub use wrap_app::{Anchor, WrapApp};

/// Time of day as seconds since midnight. Used for clock in demo app.
pub(crate) fn seconds_since_midnight() -> f64 {
    jiff::ZonedDateTime::now()
        .time()
        .duration_since(jiff::civil::Time::midnight())
        .as_secs_f64()
}

/// Trait that wraps different parts of the demo app.
pub trait DemoApp {
    fn demo_ui(&mut self, ui: &mut egui::Ui, frame: &mut eframe::Frame);

    /// Run background logic, called every frame even when the app is hidden.
    ///
    /// See [`eframe::App::logic`].
    fn logic(&mut self, _ctx: &egui::Context) {}

    #[cfg(feature = "glow")]
    fn on_exit(&mut self, _gl: Option<&eframe::glow::Context>) {}
}

// ----------------------------------------------------------------------------
#[cfg(feature = "accessibility_inspector")]
pub mod accessibility_inspector;
#[cfg(target_arch = "wasm32")]
mod web;

#[cfg(target_arch = "wasm32")]
pub use web::*;

#[cfg(test)]
mod source_link_tests {
    #[test]
    fn source_links_point_at_this_file_in_pocagi() {
        // cargo passes workspace-relative paths, so file!() is "app/src/lib.rs" from the repo root.
        let url = pocagi_raw_source_url!();
        assert!(url.starts_with("https://raw.githubusercontent.com/aadityaverma/pocagi/main/"), "{url}");
        assert!(url.ends_with("app/src/lib.rs"), "{url}");
    }
}
