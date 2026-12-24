//! Saved state from before the egui 0.38 bump still loads.
//!
//! The fixtures were written by the app on egui `b865da19` (0.35) through `eframe::set_value`,
//! the same RON eframe keeps in localStorage: `app.ron` is the `app` key (with `State`),
//! `chat.ron` a `ChatApp` with a two-turn transcript and every gallery node (dates, graphs, …),
//! and `memory.ron` the `egui_memory_ron` key (with the swarm's private file library in it).
//! If one stops loading, users lose their chats and settings on the next visit.

use super::{Anchor, State};

struct Store(std::collections::HashMap<String, String>);

impl eframe::Storage for Store {
    fn get_string(&self, key: &str) -> Option<String> {
        self.0.get(key).cloned()
    }
    fn set_string(&mut self, key: &str, value: String) {
        self.0.insert(key.to_owned(), value);
    }
    fn remove_string(&mut self, key: &str) {
        self.0.remove(key);
    }
    fn flush(&mut self) {}
}

fn load<T: serde::de::DeserializeOwned>(ron: &str) -> T {
    let store = Store([("k".to_owned(), ron.to_owned())].into());
    eframe::try_get_value(&store, "k").expect("old RON parses").expect("present")
}

fn ron_of<T: serde::Serialize>(v: &T) -> String {
    let mut store = Store(Default::default());
    eframe::set_value(&mut store, "k", v);
    store.0.remove("k").unwrap()
}

#[test]
fn app_state_saved_on_egui_0_35_loads() {
    let st: State = load(include_str!("../../tests/fixtures/persist-egui-0.35/app.ron"));
    assert_eq!(st.selected_anchor, Anchor::LlmChat);
}

#[test]
fn a_chat_saved_on_egui_0_35_loads_with_its_transcript() {
    let chat: crate::apps::ChatApp =
        load(include_str!("../../tests/fixtures/persist-egui-0.35/chat.ron"));
    let again = ron_of(&chat);
    for want in ["plan a trip", "budget?", "show me everything", "prompt:\"draft\"", "2027-01-31"] {
        assert!(again.contains(want), "{want} survived the load");
    }
}

const MEMORY: &str = include_str!("../../tests/fixtures/persist-egui-0.35/memory.ron");

#[test]
fn egui_memory_saved_on_egui_0_35_loads() {
    let _: egui::Memory = load(MEMORY);
}

/// `get_persisted` misses data from a build on another rustc (its `TypeId`s differ), which is why
/// the swarm file library recovers its entry by id.
#[test]
fn persisted_data_from_an_older_rustc_is_recovered_by_id() {
    let id = egui::Id::unique("swarm_private_files_v1");
    let mut mem: egui::Memory = load(MEMORY);
    assert_eq!(mem.data.get_persisted::<Vec<String>>(id), None, "TypeId changed with rustc");
    let ron = crate::apps::swarm_files::recover_from_memory_ron(MEMORY, id).expect("found by id");
    assert_eq!(ron, r#"["a"]"#);
    assert_eq!(crate::apps::swarm_files::recover_from_memory_ron(MEMORY, egui::Id::unique("nope")), None);
}
