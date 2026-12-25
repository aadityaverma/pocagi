//! The composer with IME and on-screen keyboard input (egui 0.36+ text agent, #8045/#8550).
//!
//! eframe web turns `compositionstart/update/end` and `beforeinput` into `Event::Ime`. These tests
//! feed those events straight into the composer (docked at the bottom in the phone layout),
//! which is as far as logic can go: the browser side
//! (keyboard placement, autocorrect, iOS Safari) needs a real phone.
//! eframe web also drops any keydown sent while `isComposing` (and keyCode 229/0), so an Enter that
//! confirms a composition never reaches the composer's Enter-to-send.

use super::ChatApp;
use egui::{Event, ImeEvent};
use egui_kittest::Harness;

fn composer_harness(app: ChatApp) -> Harness<'static, ChatApp> {
    let mut h = Harness::builder().allow_missing_glyphs()
        .with_size(egui::vec2(390.0, 844.0)) // a phone in portrait
        .build_ui_state(|ui, app: &mut ChatApp| app.ui_inner(ui), app);
    h.run();
    assert!(h.state().layout.narrow, "the phone layout, with L6's docked composer");
    h.ctx.memory_mut(|m| m.request_focus(egui::Id::unique("chat_composer")));
    h.run();
    h
}

fn ime(h: &mut Harness<'_, ChatApp>, e: ImeEvent) {
    h.event(Event::Ime(e));
    h.run();
}

#[test]
fn a_composition_lands_in_the_composer_once_and_sends_nothing() {
    let mut h = composer_harness(ChatApp::default());
    ime(&mut h, ImeEvent::Preedit { text: "に".into(), active_range_chars: None });
    assert_eq!(h.state().prompt, "に", "the preedit shows while composing");
    ime(&mut h, ImeEvent::Preedit { text: "にほん".into(), active_range_chars: None });
    ime(&mut h, ImeEvent::Commit("日本".into()));
    assert_eq!(h.state().prompt, "日本", "the commit replaces the preedit");
    assert!(h.state().transcript.is_empty(), "committing does not send");
}

#[test]
fn autocorrect_replaces_the_word_before_the_cursor() {
    let mut h = composer_harness(ChatApp::default());
    ime(&mut h, ImeEvent::Commit("teh".into()));
    // A mobile keyboard's autocorrect: delete the word, then commit the fix.
    ime(&mut h, ImeEvent::DeleteSurrounding { before_chars: 3, after_chars: 0 });
    ime(&mut h, ImeEvent::Commit("the".into()));
    assert_eq!(h.state().prompt, "the");
}

#[test]
fn enter_after_a_commit_is_still_taken_by_the_composer() {
    let mut h = composer_harness(ChatApp::default());
    ime(&mut h, ImeEvent::Commit("hi".into()));
    h.key_press(egui::Key::Enter);
    h.run();
    // Not ready to send (no model), and Enter is consumed: no newline either.
    assert_eq!(h.state().prompt, "hi");
    assert!(h.state().transcript.is_empty());
}
