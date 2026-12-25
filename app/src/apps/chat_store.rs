//! Several named conversations, kept on this device only (lane L6).
//!
//! The conversation on screen stays in `ChatApp::transcript`; the others live here and are saved
//! with the rest of the app state (eframe's persistence, i.e. the browser's localStorage). Nothing
//! here is uploaded, and none of it is counted by the privacy meter: it never leaves the device.
//!
//! Each saved conversation keeps its newest [`PERSIST_TURNS`] turns without large attachment
//! content, like the conversation on screen. The whole store is held under [`STORE_BUDGET`] bytes
//! so the app's one storage entry stays well inside localStorage's ~5 MB: past that, or past
//! [`MAX_CHATS`], the least recently used conversation is removed and the caller tells the user.

use serde::{Deserialize, Serialize};

use super::chat_app::{PERSIST_TURNS, Turn};

/// Conversations kept besides the one on screen.
pub const MAX_CHATS: usize = 30;

/// Rough ceiling for the saved conversations, in bytes of JSON.
pub const STORE_BUDGET: usize = 2_500_000;

/// The longest conversation name, in characters.
pub const TITLE_CHARS: usize = 60;

/// Shown for a conversation with no name and no messages yet.
pub const UNTITLED: &str = "New chat";

/// One conversation that is not on screen.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct SavedChat {
    pub id: u64,
    /// The user's name for it; empty means "named after the first message".
    pub title: String,
    #[serde(serialize_with = "persist_turns")]
    pub turns: Vec<Turn>,
    /// Larger is more recently used.
    pub used: u64,
}

/// A line of the conversations list.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Entry {
    pub id: u64,
    pub title: String,
    pub turns: usize,
    pub active: bool,
}

/// What the user asked of the conversations menu this frame.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ChatAction {
    New,
    Switch(u64),
    Rename(u64, String),
    Delete(u64),
    ExportMarkdown,
    ExportJson,
    Import,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct ChatStore {
    /// Every conversation except the one on screen, in no particular order.
    pub others: Vec<SavedChat>,
    /// The id of the conversation on screen.
    pub active_id: u64,
    /// Its name; empty means "named after the first message".
    pub active_title: String,
    next_id: u64,
    clock: u64,
    /// The conversations menu: which entry is being renamed, and the edit text.
    #[serde(skip)]
    pub renaming: Option<(u64, String)>,
}

fn persist_turns<S: serde::Serializer>(turns: &[Turn], s: S) -> Result<S::Ok, S::Error> {
    kept_turns(turns).serialize(s)
}

/// The turns as saved: the newest [`PERSIST_TURNS`], without large file content.
pub fn kept_turns(turns: &[Turn]) -> Vec<Turn> {
    let start = turns.len().saturating_sub(PERSIST_TURNS);
    turns[start..].iter().map(Turn::persisted).collect()
}

/// A name cut to one line of at most [`TITLE_CHARS`] characters.
pub fn clean_title(title: &str) -> String {
    let one: String = title.split_whitespace().collect::<Vec<_>>().join(" ");
    if one.chars().count() > TITLE_CHARS {
        let cut: String = one.chars().take(TITLE_CHARS - 1).collect();
        format!("{}…", cut.trim_end())
    } else {
        one
    }
}

/// The name shown for a conversation.
pub fn display_title(title: &str, turns: &[Turn]) -> String {
    if !title.trim().is_empty() {
        return clean_title(title);
    }
    match turns.iter().map(|t| t.typed.trim()).find(|t| !t.is_empty()) {
        Some(first) => clean_title(first),
        None => UNTITLED.to_owned(),
    }
}

impl ChatStore {
    fn fresh_id(&mut self) -> u64 {
        let max = self
            .others
            .iter()
            .map(|c| c.id)
            .max()
            .unwrap_or(0)
            .max(self.active_id);
        self.next_id = self.next_id.max(max) + 1;
        self.next_id
    }

    fn tick(&mut self) -> u64 {
        self.clock += 1;
        self.clock
    }

    /// The list for the menu: the one on screen first, then the most recently used.
    pub fn entries(&self, transcript: &[Turn]) -> Vec<Entry> {
        let mut others: Vec<&SavedChat> = self.others.iter().collect();
        others.sort_by(|a, b| b.used.cmp(&a.used));
        std::iter::once(Entry {
            id: self.active_id,
            title: display_title(&self.active_title, transcript),
            turns: transcript.len(),
            active: true,
        })
        .chain(others.into_iter().map(|c| Entry {
            id: c.id,
            title: display_title(&c.title, &c.turns),
            turns: c.turns.len(),
            active: false,
        }))
        .collect()
    }

    /// The name of the conversation on screen.
    pub fn active_display(&self, transcript: &[Turn]) -> String {
        display_title(&self.active_title, transcript)
    }

    /// Put the conversation on screen away (an empty, unnamed one is just dropped).
    fn stash(&mut self, transcript: &mut Vec<Turn>) {
        let turns = std::mem::take(transcript);
        let title = std::mem::take(&mut self.active_title);
        if turns.is_empty() && title.is_empty() {
            return;
        }
        let used = self.tick();
        self.others.push(SavedChat {
            id: self.active_id,
            title,
            turns,
            used,
        });
    }

    /// Start a new, empty conversation; the one on screen is kept. Returns the names of
    /// conversations removed to stay inside the limits.
    pub fn new_chat(&mut self, transcript: &mut Vec<Turn>) -> Vec<String> {
        if transcript.is_empty() && self.active_title.is_empty() {
            return Vec::new();
        }
        self.stash(transcript);
        self.active_id = self.fresh_id();
        self.enforce_limits()
    }

    /// Show another conversation; the one on screen is kept.
    pub fn switch(&mut self, id: u64, transcript: &mut Vec<Turn>) -> Vec<String> {
        let Some(i) = self.others.iter().position(|c| c.id == id) else {
            return Vec::new();
        };
        let chat = self.others.swap_remove(i);
        self.stash(transcript);
        *transcript = chat.turns;
        self.active_id = chat.id;
        self.active_title = chat.title;
        self.enforce_limits()
    }

    /// Name a conversation. An empty name goes back to "named after the first message".
    pub fn rename(&mut self, id: u64, title: &str) {
        let title = clean_title(title);
        if id == self.active_id {
            self.active_title = title;
        } else if let Some(c) = self.others.iter_mut().find(|c| c.id == id) {
            c.title = title;
        }
    }

    /// Delete a conversation for good. Deleting the one on screen shows the most recently used
    /// other one, or a new empty conversation.
    pub fn delete(&mut self, id: u64, transcript: &mut Vec<Turn>) {
        if id != self.active_id {
            self.others.retain(|c| c.id != id);
            return;
        }
        transcript.clear();
        self.active_title.clear();
        let newest = self
            .others
            .iter()
            .enumerate()
            .max_by_key(|(_, c)| c.used)
            .map(|(i, _)| i);
        match newest {
            Some(i) => {
                let chat = self.others.swap_remove(i);
                *transcript = chat.turns;
                self.active_id = chat.id;
                self.active_title = chat.title;
            }
            None => self.active_id = self.fresh_id(),
        }
    }

    /// Show an imported conversation as a new one; the one on screen is kept.
    pub fn add_imported(
        &mut self,
        title: &str,
        turns: Vec<Turn>,
        transcript: &mut Vec<Turn>,
    ) -> Vec<String> {
        self.stash(transcript);
        self.active_id = self.fresh_id();
        self.active_title = clean_title(title);
        *transcript = turns;
        self.enforce_limits()
    }

    /// Bytes the saved conversations take as JSON (what the budget counts).
    pub fn saved_bytes(&self) -> usize {
        serde_json::to_string(&self.others).map_or(0, |s| s.len())
    }

    /// Remove the least recently used conversations past [`MAX_CHATS`] or [`STORE_BUDGET`].
    fn enforce_limits(&mut self) -> Vec<String> {
        let mut removed = Vec::new();
        while !self.others.is_empty()
            && (self.others.len() > MAX_CHATS
                || (self.others.len() > 1 && self.saved_bytes() > STORE_BUDGET))
        {
            let oldest = self
                .others
                .iter()
                .enumerate()
                .min_by_key(|(_, c)| c.used)
                .map(|(i, _)| i)
                .unwrap_or(0);
            let c = self.others.swap_remove(oldest);
            removed.push(display_title(&c.title, &c.turns));
        }
        removed
    }

    /// Run a menu action that only touches conversations (export/import are the caller's).
    /// Returns the names of conversations removed to stay inside the limits.
    pub fn run(&mut self, action: &ChatAction, transcript: &mut Vec<Turn>) -> Vec<String> {
        match action {
            ChatAction::New => self.new_chat(transcript),
            ChatAction::Switch(id) => self.switch(*id, transcript),
            ChatAction::Rename(id, title) => {
                self.rename(*id, title);
                Vec::new()
            }
            ChatAction::Delete(id) => {
                self.delete(*id, transcript);
                Vec::new()
            }
            ChatAction::ExportMarkdown | ChatAction::ExportJson | ChatAction::Import => Vec::new(),
        }
    }
}

/// The notice after conversations were removed to stay inside the limits.
pub fn removed_notice(removed: &[String]) -> Option<String> {
    match removed {
        [] => None,
        [one] => Some(format!(
            "Removed the oldest saved chat, “{one}”, to make room."
        )),
        many => Some(format!(
            "Removed the {} oldest saved chats to make room.",
            many.len()
        )),
    }
}

/// The conversations menu: switch, new, rename, delete, export and import. Returns at most one
/// action per frame.
pub fn menu_ui(
    ui: &mut egui::Ui,
    store: &mut ChatStore,
    transcript: &[Turn],
    busy: bool,
) -> Option<ChatAction> {
    let mut action = None;
    let mut cancel = false;
    ui.add_enabled_ui(!busy, |ui| {
        if ui.button("➕ New chat").clicked() {
            action = Some(ChatAction::New);
            ui.close();
        }
    });
    ui.separator();
    ui.label(
        egui::RichText::new("On this device only. Nothing here is uploaded.")
            .small()
            .weak(),
    );
    egui::ScrollArea::vertical()
        .max_height(280.0)
        .show(ui, |ui| {
            for e in store.entries(transcript) {
                ui.push_id(("chat_entry", e.id), |ui| {
                    if let Some((id, text)) = &mut store.renaming
                        && *id == e.id
                    {
                        let id = *id;
                        ui.horizontal(|ui| {
                            let edit = ui.add(
                                egui::TextEdit::singleline(text)
                                    .desired_width(180.0)
                                    .hint_text(&e.title),
                            )
                            .accessible_name("Chat name");
                            let enter =
                                edit.lost_focus() && ui.input(|i| i.key_pressed(egui::Key::Enter));
                            if ui.button("Save").clicked() || enter {
                                action = Some(ChatAction::Rename(id, text.clone()));
                            }
                            if ui.button("Cancel").clicked() {
                                cancel = true;
                            }
                        });
                        return;
                    }
                    ui.horizontal(|ui| {
                        let label = format!("{} · {}", e.title, e.turns);
                        let row = ui
                            .add_enabled(
                                !busy || e.active,
                                egui::Button::selectable(e.active, label),
                            )
                            .on_hover_text(if e.active {
                                "On screen now"
                            } else {
                                "Show this conversation"
                            });
                        if row.clicked() && !e.active {
                            action = Some(ChatAction::Switch(e.id));
                            ui.close();
                        }
                        if ui.small_button("✏").on_hover_text("Rename").clicked() {
                            store.renaming = Some((e.id, String::new()));
                        }
                        if ui
                            .add_enabled(!busy || !e.active, egui::Button::new("🗑").small())
                            .on_hover_text("Delete this conversation from this device")
                            .clicked()
                        {
                            action = Some(ChatAction::Delete(e.id));
                        }
                    });
                });
            }
        });
    ui.separator();
    ui.horizontal_wrapped(|ui| {
        if ui
            .button("⬇ Markdown")
            .on_hover_text("Download the conversation on screen as a Markdown file")
            .clicked()
        {
            action = Some(ChatAction::ExportMarkdown);
            ui.close();
        }
        if ui
            .button("⬇ JSON")
            .on_hover_text("Download the conversation on screen as JSON (can be imported again)")
            .clicked()
        {
            action = Some(ChatAction::ExportJson);
            ui.close();
        }
        ui.add_enabled_ui(!busy, |ui| {
            if ui
                .button("⬆ Import JSON")
                .on_hover_text("Open a conversation exported from pocagi as a new chat")
                .clicked()
            {
                action = Some(ChatAction::Import);
                ui.close();
            }
        });
    });
    if cancel || matches!(action, Some(ChatAction::Rename(..))) {
        store.renaming = None;
    }
    action
}

#[cfg(test)]
mod tests {
    use super::*;

    fn turn(text: &str) -> Turn {
        Turn {
            typed: text.into(),
            sent: text.into(),
            ..Turn::default()
        }
    }

    #[test]
    fn new_keeps_the_old_conversation_and_switch_brings_it_back() {
        let mut s = ChatStore::default();
        let mut t = vec![turn("plan a trip to Goa"), turn("and a budget")];
        let first = s.active_id;
        assert!(s.new_chat(&mut t).is_empty());
        assert!(t.is_empty());
        assert_ne!(s.active_id, first);
        t.push(turn("second chat"));
        let e = s.entries(&t);
        assert_eq!(e.len(), 2);
        assert!(e[0].active);
        assert_eq!(e[0].title, "second chat");
        assert_eq!(e[1].title, "plan a trip to Goa");
        assert_eq!(e[1].turns, 2);
        s.switch(first, &mut t);
        assert_eq!(t.len(), 2);
        assert_eq!(s.active_id, first);
        assert_eq!(s.entries(&t)[1].title, "second chat");
    }

    #[test]
    fn new_on_an_empty_unnamed_chat_does_nothing() {
        let mut s = ChatStore::default();
        let mut t = Vec::new();
        s.new_chat(&mut t);
        s.new_chat(&mut t);
        assert!(s.others.is_empty());
    }

    #[test]
    fn ids_stay_unique() {
        let mut s = ChatStore::default();
        let mut t = vec![turn("a")];
        let mut seen = vec![s.active_id];
        for i in 0..5 {
            s.new_chat(&mut t);
            assert!(!seen.contains(&s.active_id));
            seen.push(s.active_id);
            t.push(turn(&format!("m{i}")));
        }
    }

    #[test]
    fn rename_and_clear_name() {
        let mut s = ChatStore::default();
        let mut t = vec![turn("hello there")];
        s.rename(s.active_id, "  My   trip\nplan ");
        assert_eq!(s.active_display(&t), "My trip plan");
        let id = s.active_id;
        s.new_chat(&mut t);
        s.rename(id, "");
        assert_eq!(s.entries(&t)[1].title, "hello there");
        s.rename(id, &"x".repeat(200));
        assert_eq!(s.entries(&t)[1].title.chars().count(), TITLE_CHARS);
    }

    #[test]
    fn delete_the_one_on_screen_shows_the_newest_other() {
        let mut s = ChatStore::default();
        let mut t = vec![turn("one")];
        s.new_chat(&mut t);
        t.push(turn("two"));
        s.new_chat(&mut t);
        t.push(turn("three"));
        let three = s.active_id;
        s.delete(three, &mut t);
        assert_eq!(t[0].typed, "two");
        assert_eq!(s.others.len(), 1);
        let two = s.active_id;
        let one = s.others[0].id;
        s.delete(one, &mut t);
        assert!(s.others.is_empty());
        s.delete(two, &mut t);
        assert!(t.is_empty());
        assert_ne!(s.active_id, two);
    }

    #[test]
    fn the_oldest_goes_past_the_limit_and_is_named() {
        let mut s = ChatStore::default();
        let mut t = Vec::new();
        let mut removed = Vec::new();
        for i in 0..=MAX_CHATS + 1 {
            t.push(turn(&format!("chat {i}")));
            removed.extend(s.new_chat(&mut t));
        }
        assert_eq!(s.others.len(), MAX_CHATS);
        assert_eq!(removed, vec!["chat 0".to_owned(), "chat 1".to_owned()]);
        assert!(removed_notice(&removed).unwrap().contains("2 oldest"));
        assert!(removed_notice(&removed[..1]).unwrap().contains("chat 0"));
        assert!(removed_notice(&[]).is_none());
    }

    #[test]
    fn the_byte_budget_is_kept() {
        let mut s = ChatStore::default();
        let mut t = Vec::new();
        let big = "y".repeat(STORE_BUDGET / 3);
        let mut removed = Vec::new();
        for _ in 0..5 {
            let mut tt = turn("big");
            tt.reply.raw = big.clone();
            t.push(tt);
            removed.extend(s.new_chat(&mut t));
        }
        assert!(s.saved_bytes() <= STORE_BUDGET);
        assert!(!removed.is_empty());
    }

    #[test]
    fn saved_chats_keep_only_recent_turns_and_round_trip() {
        let mut s = ChatStore::default();
        let mut t: Vec<Turn> = (0..PERSIST_TURNS + 5)
            .map(|i| turn(&format!("m{i}")))
            .collect();
        s.rename(s.active_id, "long one");
        s.new_chat(&mut t);
        let json = serde_json::to_string(&s).unwrap();
        let back: ChatStore = serde_json::from_str(&json).unwrap();
        assert_eq!(back.others[0].turns.len(), PERSIST_TURNS);
        assert_eq!(back.others[0].title, "long one");
        assert_eq!(back.active_id, s.active_id);
        // State saved before the store existed loads as one empty store.
        let old: ChatStore = serde_json::from_str("{}").unwrap();
        assert!(old.others.is_empty());
    }

    #[test]
    fn run_dispatches() {
        let mut s = ChatStore::default();
        let mut t = vec![turn("a")];
        s.run(&ChatAction::New, &mut t);
        let id = s.others[0].id;
        s.run(&ChatAction::Rename(id, "named".into()), &mut t);
        s.run(&ChatAction::Switch(id), &mut t);
        assert_eq!(s.active_display(&t), "named");
        s.run(&ChatAction::Delete(id), &mut t);
        assert!(t.is_empty());
        assert!(s.run(&ChatAction::ExportJson, &mut t).is_empty());
    }
}
