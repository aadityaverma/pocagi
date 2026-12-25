//! The chat on a narrow screen (lane L6): phones are ~375–430 px wide.
//!
//! The decision is made from the width egui gives the chat, never from the user agent: a narrow
//! desktop window gets the same layout as a phone, and a tablet held sideways gets the desktop one.
//!
//! On a narrow screen:
//! - the Documents side panel is not docked; the "📄 Documents" toggle shows it full width in
//!   place of the chat, with a "← Chat" button back (its open/closed state is separate from the
//!   desktop panel's, so a phone starts on the chat);
//! - control rows wrap instead of running off the right edge;
//! - the composer is docked at the bottom, so it stays reachable however long the transcript or
//!   the controls above it get; the controls scroll in a capped area of their own;
//! - buttons, checkboxes and other controls are at least [`TOUCH`] points tall.

/// Below this width (in points) the chat uses the narrow layout.
pub const NARROW_BELOW: f32 = 600.0;

/// The smallest touch target on a narrow screen, in points.
pub const TOUCH: f32 = 40.0;

/// Room kept for the transcript on a narrow screen: the controls above it take at most
/// this share of the height left over after the composer.
pub const TOP_SHARE: f32 = 0.35;

/// Per-session layout state (not persisted).
#[derive(Clone, Debug, Default)]
pub struct Layout {
    /// The narrow layout was used last frame.
    pub narrow: bool,
    /// On a narrow screen, the Documents panel is shown instead of the chat.
    pub docs_open: bool,
}

/// True when `width` points is narrow enough for the phone layout.
pub fn is_narrow(width: f32) -> bool {
    width < NARROW_BELOW
}

/// Make every control in `ui` (and the uis made from it) touch-sized.
pub fn touch_spacing(ui: &mut egui::Ui) {
    let s = ui.spacing_mut();
    s.interact_size.y = s.interact_size.y.max(TOUCH);
    s.interact_size.x = s.interact_size.x.max(TOUCH);
    s.button_padding = egui::vec2(s.button_padding.x.max(10.0), s.button_padding.y.max(10.0));
    s.item_spacing = egui::vec2(s.item_spacing.x.max(8.0), s.item_spacing.y.max(6.0));
    s.icon_width = s.icon_width.max(22.0);
    s.icon_width_inner = s.icon_width_inner.max(12.0);
    s.combo_height = s.combo_height.max(240.0);
}

/// A row of controls: one line on a wide screen, wrapping lines on a narrow one.
pub fn row<R>(ui: &mut egui::Ui, narrow: bool, add: impl FnOnce(&mut egui::Ui) -> R) -> R {
    if narrow {
        ui.horizontal_wrapped(add).inner
    } else {
        ui.horizontal(add).inner
    }
}

/// The width left for the composer's text box beside its buttons; on a narrow screen the box
/// takes the whole line and the buttons wrap below it.
pub fn composer_width(available: f32, narrow: bool, buttons: f32) -> f32 {
    if narrow {
        available
    } else {
        (available - buttons).max(120.0)
    }
}

/// The height the controls above the transcript may take on a narrow screen.
pub fn top_max_height(available: f32) -> f32 {
    (available * TOP_SHARE).max(120.0)
}

/// The Documents panel full width, with a way back to the chat.
pub fn docs_full(ui: &mut egui::Ui, open: &mut bool, panel: impl FnOnce(&mut egui::Ui)) {
    egui::CentralPanel::default().show(ui, |ui| {
        if ui
            .button("← Chat")
            .on_hover_text("Back to the conversation")
            .clicked()
        {
            *open = false;
        }
        ui.separator();
        egui::ScrollArea::vertical()
            .id_salt("docs_full_scroll")
            .auto_shrink([false, false])
            .show(ui, panel);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn phones_are_narrow_desktops_are_not() {
        for w in [320.0, 375.0, 390.0, 412.0, 430.0] {
            assert!(is_narrow(w), "{w}");
        }
        for w in [768.0, 900.0, 1200.0] {
            assert!(!is_narrow(w), "{w}");
        }
    }

    #[test]
    fn touch_spacing_makes_controls_tall_enough() {
        let ctx = egui::Context::default();
        ctx.run_ui(egui::RawInput::default(), |ui| {
            touch_spacing(ui);
            assert!(ui.spacing().interact_size.y >= TOUCH);
            let r = ui.button("Send");
            assert!(r.rect.height() >= TOUCH, "{:?}", r.rect);
            let mut on = false;
            let c = ui.checkbox(&mut on, "x");
            assert!(c.rect.height() >= TOUCH, "{:?}", c.rect);
        })
        .textures_delta
        .clear();
    }

    #[test]
    fn composer_takes_the_line_when_narrow() {
        assert_eq!(composer_width(390.0, true, 200.0), 390.0);
        assert_eq!(composer_width(900.0, false, 200.0), 700.0);
        assert_eq!(composer_width(250.0, false, 200.0), 120.0);
        assert_eq!(top_max_height(1000.0), 350.0);
        assert_eq!(top_max_height(100.0), 120.0);
    }
}
