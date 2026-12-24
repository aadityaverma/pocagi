use egui::Vec2;
use egui::accesskit::Role;
use egui_demo_app::{Anchor, WrapApp};
use egui_kittest::SnapshotResults;
use egui_kittest::kittest::Queryable as _;

/// Snapshot test of every tab. Needs a GPU (wgpu): run it on the Mac only.
/// The images in `tests/snapshots/` were recorded on egui 0.35 and must be re-recorded after
/// the egui 0.38 bump (`UPDATE_SNAPSHOTS=1 cargo test -p egui_demo_app --test test_demo_app`):
/// buttons, corner radii, grids, TextEdits and inline code all changed upstream.
#[test]
fn test_demo_app() {
    let mut harness = egui_kittest::Harness::builder().allow_missing_glyphs()
        .with_size(Vec2::new(900.0, 600.0))
        .wgpu()
        .build_eframe(|cc| WrapApp::new(cc));

    let app = harness.state_mut();

    // Mock the fractal clock time so snapshots are consistent.
    app.state.clock.mock_time = Some(36383.0);

    let apps = app
        .apps_iter_mut()
        .map(|(name, anchor, _)| (name, anchor))
        .collect::<Vec<_>>();

    #[cfg(feature = "wgpu")]
    assert!(
        apps.iter()
            .any(|(_, anchor)| matches!(anchor, Anchor::Custom3d)),
        "Expected to find the Custom3d app.",
    );

    let mut results = SnapshotResults::new();

    for (name, anchor) in apps {
        // Let the last click land (a skipped tab runs no steps) so no stale menu is queried.
        harness.run_steps(2);
        // Only Home, LLM Chat and Swarm sit in the top bar; every other tab is in the "Demos" menu.
        if harness.query_by_role_and_label(Role::Button, name).is_none() {
            harness.get_by_role_and_label(Role::Button, "Demos").click();
            harness.run_steps(2);
        }
        harness.get_by_role_and_label(Role::Button, name).click();

        match anchor {
            // The widget gallery demo shows the current date, so we can't use it for snapshot testing
            Anchor::Demo => {
                continue;
            }
            // This is already tested extensively elsewhere
            Anchor::Rendering => {
                continue;
            }
            // The CV tab holds personal details and changes with every CV edit: open it (a crash still fails the
            // test) but keep no image of it.
            Anchor::Cv => {
                harness.run_steps(4);
                continue;
            }
            // We don't want to rely on a network connection for tests
            #[cfg(feature = "http")]
            Anchor::Http => {
                continue;
            }
            // Load a local image where we know it exists and loads quickly
            #[cfg(feature = "image_viewer")]
            Anchor::ImageViewer => {
                harness.step();

                harness
                    .get_by_role_and_label(Role::TextInput, "URI:")
                    .focus();
                harness.key_press_modifiers(egui::Modifiers::COMMAND, egui::Key::A);

                harness
                    .get_by_role_and_label(Role::TextInput, "URI:")
                    .type_text("file://../eframe/data/icon.png");

                harness.get_by_role_and_label(Role::Button, "✔").click();

                // Wait for the image to load
                harness.try_run_realtime().ok();
            }
            _ => {}
        }

        // Can't use Harness::run because fractal clock keeps requesting repaints
        harness.run_steps(4);

        results.add(harness.try_snapshot(anchor.to_string()));
    }
}

/// Refuses to render, so a logic-only harness can never start wgpu.
struct NoRender;

impl egui_kittest::TestRenderer for NoRender {
    fn handle_delta(&mut self, delta: &mut egui::TexturesDelta) {
        delta.clear();
    }

    fn render(
        &mut self,
        _ctx: &egui::Context,
        _output: &egui::FullOutput,
    ) -> Result<image::RgbaImage, String> {
        Err("this test does not render".to_owned())
    }
}

/// Every input widget on every tab has an accessible name (egui 0.38's kittest checks that before
/// each snapshot; a name is also what click-by-label needs). Logic only: nothing is rendered.
#[test]
fn every_tab_names_its_input_widgets() {
    let mut harness = egui_kittest::Harness::builder().allow_missing_glyphs()
        .with_size(Vec2::new(900.0, 600.0))
        .renderer(NoRender)
        .with_accessibility_check(false)
        .build_eframe(|cc| WrapApp::new(cc));
    harness.state_mut().state.clock.mock_time = Some(36383.0);
    let apps = harness
        .state_mut()
        .apps_iter_mut()
        .map(|(name, anchor, _)| (name, anchor))
        .collect::<Vec<_>>();

    let mut unnamed = Vec::new();
    for (name, anchor) in apps {
        harness.run_steps(2);
        if harness.query_by_role_and_label(Role::Button, name).is_none() {
            harness.get_by_role_and_label(Role::Button, "Demos").click();
            harness.run_steps(2);
        }
        harness.get_by_role_and_label(Role::Button, name).click();
        harness.run_steps(4);
        for w in harness.unnamed_widgets() {
            unnamed.push(format!("{anchor}: {w}"));
        }
    }
    assert!(unnamed.is_empty(), "unnamed input widgets:\n{}", unnamed.join("\n"));
}
