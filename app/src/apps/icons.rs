//! Icons painted with strokes instead of drawn from a font.
//!
//! egui 0.38 falls back to the platform's fonts for glyphs its bundled fonts lack. On macOS and
//! iOS "✖" (and "✕") then come from the colour emoji font: a dark picture that ignores the theme's
//! text colour and almost disappears in the dark theme. These are always drawn in the theme's colour.

use egui::{Color32, Painter, Rect, Response, Sense, Stroke, Ui, Vec2, WidgetInfo};

/// Paints an "×" filling `rect`.
pub fn paint_cross(painter: &Painter, rect: Rect, stroke: Stroke) {
    painter.line_segment([rect.left_top(), rect.right_bottom()], stroke);
    painter.line_segment([rect.right_top(), rect.left_bottom()], stroke);
}

/// Paints a "✓" filling `rect`.
pub fn paint_check(painter: &Painter, rect: Rect, stroke: Stroke) {
    let p = |x: f32, y: f32| rect.lerp_inside(Vec2::new(x, y));
    painter.line_segment([p(0.0, 0.55), p(0.38, 0.9)], stroke);
    painter.line_segment([p(0.38, 0.9), p(1.0, 0.1)], stroke);
}

/// A small button the size of [`Ui::small_button`] with a painted "×", named `name` for screen
/// readers and tests (e.g. "Remove", "Clear filter").
pub fn cross_button(ui: &mut Ui, name: &str) -> Response {
    let side = ui.text_style_height(&egui::TextStyle::Button);
    let (rect, response) = ui.allocate_exact_size(Vec2::splat(side), Sense::click());
    response.widget_info(|| WidgetInfo::labeled(egui::Role::Button, ui.is_enabled(), name));
    if ui.is_rect_visible(rect) {
        let visuals = ui.style().interact(&response);
        if response.hovered() || response.has_focus() || response.is_pointer_button_down_on() {
            ui.painter().rect_filled(
                rect.expand(visuals.expansion),
                visuals.corner_radius,
                visuals.weak_bg_fill,
            );
        }
        let stroke = Stroke::new(1.5, visuals.fg_stroke.color);
        paint_cross(ui.painter(), rect.shrink(side * 0.28), stroke);
    }
    response
}

/// An "×" in `color`, sized like one line of body text, for use next to a label.
pub fn cross_icon(ui: &mut Ui, color: Color32) -> Response {
    let side = ui.text_style_height(&egui::TextStyle::Body);
    let (rect, response) = ui.allocate_exact_size(Vec2::splat(side), Sense::hover());
    if ui.is_rect_visible(rect) {
        paint_cross(
            ui.painter(),
            rect.shrink(side * 0.25),
            Stroke::new(2.0, color),
        );
    }
    response
}

/// A "✓" in `color`, sized like one line of body text, for use next to a label. ("✔" comes from
/// the colour emoji font on Apple platforms: black, whatever the callout's colour.)
pub fn check_icon(ui: &mut Ui, color: Color32) -> Response {
    let side = ui.text_style_height(&egui::TextStyle::Body);
    let (rect, response) = ui.allocate_exact_size(Vec2::splat(side), Sense::hover());
    if ui.is_rect_visible(rect) {
        paint_check(
            ui.painter(),
            rect.shrink(side * 0.2),
            Stroke::new(2.0, color),
        );
    }
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use egui_kittest::kittest::Queryable as _;

    /// Relative luminance (WCAG) of an sRGB colour.
    fn luminance(c: Color32) -> f32 {
        let ch = |v: u8| {
            let v = f32::from(v) / 255.0;
            if v <= 0.03928 {
                v / 12.92
            } else {
                ((v + 0.055) / 1.055).powf(2.4)
            }
        };
        0.2126 * ch(c.r()) + 0.7152 * ch(c.g()) + 0.0722 * ch(c.b())
    }

    fn contrast(a: Color32, b: Color32) -> f32 {
        let (hi, lo) = {
            let (la, lb) = (luminance(a), luminance(b));
            if la > lb { (la, lb) } else { (lb, la) }
        };
        (hi + 0.05) / (lo + 0.05)
    }

    /// The cross is drawn as two strokes in the theme's text colour, which stands out against the
    /// dark panel; it is never a glyph that a platform font could swap for a colour emoji.
    #[test]
    fn the_remove_cross_is_visible_in_the_dark_theme() {
        let ctx = egui::Context::default();
        ctx.set_visuals(egui::Visuals::dark());
        let mut rect = Rect::NOTHING;
        let out = ctx.run_ui(egui::RawInput::default(), |ui| {
            rect = cross_button(ui, "Remove").rect;
        });
        let panel = ctx.global_style().visuals.panel_fill;
        let lines: Vec<Color32> = out
            .shapes
            .iter()
            .filter_map(|s| match &s.shape {
                egui::Shape::LineSegment { points, stroke } if rect.contains(points[0]) => {
                    Some(stroke.color)
                }
                _ => None,
            })
            .collect();
        let glyphs = out
            .shapes
            .iter()
            .any(|s| matches!(s.shape, egui::Shape::Text(_)));
        let mut out = out;
        out.textures_delta.clear();
        assert_eq!(lines.len(), 2, "two strokes make the cross");
        assert!(
            !glyphs,
            "no text glyph, so no font can turn it into an emoji"
        );
        for c in lines {
            assert!(
                contrast(c, panel) >= 4.5,
                "cross {c:?} on panel {panel:?}: too faint"
            );
        }
    }

    /// The success tick is two strokes in the callout's own colour, never a glyph.
    #[test]
    fn the_success_check_is_painted_in_the_given_colour() {
        let ctx = egui::Context::default();
        let green = Color32::from_rgb(60, 160, 90);
        let mut out = ctx.run_ui(egui::RawInput::default(), |ui| {
            let _ = check_icon(ui, green);
        });
        out.textures_delta.clear();
        let lines: Vec<Color32> = out
            .shapes
            .iter()
            .filter_map(|s| match &s.shape {
                egui::Shape::LineSegment { stroke, .. } => Some(stroke.color),
                _ => None,
            })
            .collect();
        assert_eq!(lines, vec![green, green]);
        assert!(
            !out.shapes
                .iter()
                .any(|s| matches!(s.shape, egui::Shape::Text(_)))
        );
    }

    #[test]
    fn the_button_is_named_for_screen_readers() {
        let mut h = egui_kittest::Harness::builder()
            .allow_missing_glyphs()
            .build_ui(|ui| {
                ui.ctx().set_visuals(egui::Visuals::dark());
                let _ = cross_button(ui, "Remove from the library");
            });
        h.run();
        let _ = h.get_by_label("Remove from the library");
    }
}
