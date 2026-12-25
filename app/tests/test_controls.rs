//! The control list the browser tests click by (`test-hooks` builds only).
#![cfg(feature = "test-hooks")]

use egui_demo_app::{WrapApp, test_controls::TestControls};
use egui_kittest::Harness;

fn controls(h: &Harness<'_, WrapApp>) -> Vec<serde_json::Value> {
    let json = h
        .ctx
        .with_plugin(|p: &mut TestControls| p.json().to_owned())
        .expect("the plugin is registered in a test-hooks build");
    serde_json::from_str(&json).expect("valid JSON")
}

/// The one control named `text` (or else containing it), and its centre, as `findControls` in the specs picks it.
fn control(h: &Harness<'_, WrapApp>, role: &str, text: &str) -> (serde_json::Value, egui::Pos2) {
    let all = controls(h);
    let named = |test: &dyn Fn(&str) -> bool| -> Vec<&serde_json::Value> {
        all.iter()
            .filter(|c| c["role"] == role && c["label"].as_str().is_some_and(test))
            .collect()
    };
    let mut hits = named(&|l| l == text);
    if hits.is_empty() {
        hits = named(&|l| l.contains(text));
    }
    assert_eq!(hits.len(), 1, "{role} {text:?} in {all:#?}");
    let r = |i: usize| hits[0]["rect"][i].as_f64().expect("a number") as f32;
    let centre = egui::pos2((r(0) + r(2)) / 2.0, (r(1) + r(3)) / 2.0);
    (hits[0].clone(), centre)
}

fn click(h: &mut Harness<'_, WrapApp>, pos: egui::Pos2) {
    h.hover_at(pos);
    h.run_steps(1);
    h.drag_at(pos);
    h.run_steps(1);
    h.drop_at(pos);
    h.run_steps(4);
}

#[test]
fn a_click_at_the_published_centre_hits_the_named_control() {
    let mut h = Harness::builder()
        .allow_missing_glyphs()
        .with_size(egui::vec2(1200.0, 800.0))
        .build_eframe(|cc| WrapApp::new(cc));
    h.run_steps(3);
    let (_, chat) = control(&h, "button", "LLM Chat");
    click(&mut h, chat);

    let (swarm, pos) = control(&h, "checkbox", "Ask the swarm");
    assert_eq!(swarm["on"], false);
    click(&mut h, pos);
    assert_eq!(control(&h, "checkbox", "Ask the swarm").0["on"], true);

    // The other names in `UI` (test/e2e/helpers.cjs) that need no file or model.
    for (role, text) in [
        ("button", "Add files"),
        ("button", "New chat"),
        ("button", "Load model"),
        ("button", "LLM Chat"),
        ("button", "Swarm"),
        ("checkbox", "use peers' documents"),
    ] {
        control(&h, role, text);
    }

    // A text box goes by its hint, and what is typed stays out of the list.
    let (_, composer) = control(&h, "text", "press Send");
    click(&mut h, composer);
    h.event(egui::Event::Text("private words".to_owned()));
    h.run_steps(3);
    control(&h, "text", "press Send");
    assert!(
        !serde_json::to_string(&controls(&h))
            .unwrap()
            .contains("private words")
    );
}

/// `POLL_SEED` in test/e2e/swarm_extra.spec.cjs: a saved reply with a poll, shared and voted on.
#[test]
fn the_shared_poll_is_clicked_by_name() {
    let mut h = Harness::builder()
        .allow_missing_glyphs()
        .with_size(egui::vec2(1200.0, 800.0))
        .build_eframe(|cc| WrapApp::new(cc));
    h.state_mut().state = serde_json::from_value(serde_json::json!({ "chat": {
        "ui_mode": true,
        "transcript": [{ "typed": "poll", "sent": "poll", "reply": { "ui": true, "done": true, "nodes": [{
            "node": { "type": "radio", "label": "Lunch?", "options": ["pizza", "sushi", "tacos"], "selected": "pizza" },
            "state": "Static", "children": [],
        }] } }],
    } }))
    .expect("a saved chat");
    h.run_steps(3);
    let (_, chat) = control(&h, "button", "LLM Chat");
    click(&mut h, chat);
    let (_, share) = control(&h, "button", "Share poll");
    click(&mut h, share);
    let (sushi, pos) = control(&h, "button", "sushi");
    assert_eq!(sushi["on"], false);
    click(&mut h, pos);
    assert_eq!(control(&h, "button", "sushi").0["on"], true);
    control(&h, "button", "pizza");
}
