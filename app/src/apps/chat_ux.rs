//! The chat app's side of lane L6, as a child module of `chat_app` (so it can reach the app's
//! fields while `chat_app.rs` itself changes little): the conversations menu, export/import,
//! and the narrow-screen layout switch. The logic lives in `chat_store`, `chat_export`,
//! `chat_layout` and `tool_steps`.

use super::{ChatApp, NOTICE_SECS};
use crate::apps::chat_export::{self, io};
use crate::apps::chat_layout;
use crate::apps::chat_store::{self, ChatAction};

/// The longest conversation name shown on the menu button.
const BUTTON_TITLE_CHARS: usize = 22;

impl ChatApp {
    /// Decide this frame's layout from the width egui gives the chat; on a narrow screen make the
    /// controls touch-sized. Returns true for the narrow layout.
    pub(super) fn begin_layout(&mut self, ui: &mut egui::Ui) -> bool {
        let narrow = chat_layout::is_narrow(ui.available_width());
        self.layout.narrow = narrow;
        if narrow {
            chat_layout::touch_spacing(ui);
        }
        narrow
    }

    /// The Documents toggle's state: the docked panel on a wide screen, the full-width view on a
    /// narrow one.
    pub(super) fn docs_toggle(&mut self) -> &mut bool {
        if self.layout.narrow {
            &mut self.layout.docs_open
        } else {
            &mut self.docs_open
        }
    }

    /// Narrow screens: Documents, New chat, the conversations menu and Stop, above the controls
    /// that scroll, so they never scroll out of reach.
    pub(super) fn narrow_bar(&mut self, ui: &mut egui::Ui) {
        ui.horizontal_wrapped(|ui| {
            self.conversation_buttons(ui, !self.generating);
            self.chats_menu(ui);
            self.stop_button(ui);
        });
        ui.separator();
    }

    fn say(&mut self, ctx: &egui::Context, text: String) {
        let now = ctx.input(|i| i.time);
        self.notice = Some((text, now + NOTICE_SECS));
    }

    /// The "💬 <name>" menu: switch, new, rename, delete, export, import.
    pub(super) fn chats_menu(&mut self, ui: &mut egui::Ui) {
        let title = self.chats.active_display(&self.transcript);
        let short: String = if self.transcript.is_empty() && self.chats.active_title.is_empty() {
            "Chats".to_owned()
        } else if title.chars().count() > BUTTON_TITLE_CHARS {
            format!(
                "{}…",
                title
                    .chars()
                    .take(BUTTON_TITLE_CHARS - 1)
                    .collect::<String>()
                    .trim_end()
            )
        } else {
            title
        };
        let busy = self.generating;
        let mut action = None;
        // Clicks inside (✏, the rename box, 🗑) must not close it: menu_ui closes it itself after
        // switch, new, export and import.
        egui::containers::menu::MenuButton::new(format!("💬 {short}"))
            .config(
                egui::containers::menu::MenuConfig::new()
                    .close_behavior(egui::PopupCloseBehavior::CloseOnClickOutside),
            )
            .ui(ui, |ui| {
                action = chat_store::menu_ui(ui, &mut self.chats, &self.transcript, busy);
            })
            .0
            .on_hover_text("Your conversations: switch, rename, delete, export or import. Kept on this device only.");
        if let Some(a) = action {
            self.run_chat_action(ui.ctx(), a);
        }
    }

    /// The toolbar's "New chat": the conversation on screen is kept in the conversations menu.
    pub(super) fn new_chat(&mut self, ctx: &egui::Context) {
        self.run_chat_action(ctx, ChatAction::New);
    }

    pub(super) fn run_chat_action(&mut self, ctx: &egui::Context, action: ChatAction) {
        let title = self.chats.active_display(&self.transcript);
        match action {
            ChatAction::ExportMarkdown | ChatAction::ExportJson => {
                if self.transcript.is_empty() {
                    self.say(ctx, "Nothing to export yet.".to_owned());
                    return;
                }
                let (name, mime, text) = if action == ChatAction::ExportJson {
                    (
                        chat_export::file_name(&title, "json"),
                        "application/json",
                        chat_export::to_json(&title, &self.transcript),
                    )
                } else {
                    (
                        chat_export::file_name(&title, "md"),
                        "text/markdown",
                        chat_export::to_markdown(&title, &self.transcript),
                    )
                };
                // A download made in this browser: not uploaded, not counted by the privacy meter.
                let msg = match io::download(&name, mime, &text) {
                    Ok(()) => format!(
                        "Saved {name} to your downloads (made on this device, nothing uploaded)."
                    ),
                    Err(e) => e,
                };
                self.say(ctx, msg);
            }
            ChatAction::Import => {
                if self.generating {
                    return;
                }
                io::pick_json(ctx, self.import_slot.clone());
            }
            ChatAction::Rename(..) => {
                self.chats.run(&action, &mut self.transcript);
            }
            ChatAction::Delete(id) if id != self.chats.active_id => {
                self.chats.run(&action, &mut self.transcript);
            }
            ChatAction::New | ChatAction::Switch(_) | ChatAction::Delete(_) => {
                // The conversation on screen changes: never under a reply that is still arriving.
                if self.generating {
                    return;
                }
                self.leave_conversation();
                let removed = self.chats.run(&action, &mut self.transcript);
                if let Some(n) = chat_store::removed_notice(&removed) {
                    self.say(ctx, n);
                }
            }
        }
    }

    /// What belongs to the conversation on screen and goes when it is put away.
    fn leave_conversation(&mut self) {
        self.cancel_docs();
        self.pending_files.clear();
        self.last_context = None;
    }

    /// A file picked for import has been read: open it as a new conversation.
    pub(super) fn poll_import(&mut self, ctx: &egui::Context) {
        let Some(got) = self.import_slot.borrow_mut().take() else {
            return;
        };
        let msg = match got.and_then(|text| chat_export::from_json(&text)) {
            Ok(_) if self.generating => {
                "Wait for the reply to finish, then import again.".to_owned()
            }
            Ok((title, turns)) => {
                let title = if title.trim().is_empty() {
                    "Imported chat".to_owned()
                } else {
                    title
                };
                let n = turns.len();
                self.leave_conversation();
                let removed = self.chats.add_imported(&title, turns, &mut self.transcript);
                let mut m = format!(
                    "Imported “{}” ({n} message{}). It is kept on this device only.",
                    chat_store::clean_title(&title),
                    if n == 1 { "" } else { "s" }
                );
                if let Some(r) = chat_store::removed_notice(&removed) {
                    m.push(' ');
                    m.push_str(&r);
                }
                m
            }
            Err(e) => e,
        };
        self.say(ctx, msg);
    }
}

#[cfg(test)]
mod tests {
    use super::super::{ChatApp, Turn};
    use crate::apps::chat_store::ChatAction;
    use crate::apps::tool_steps::{StepEvent, apply};
    use egui_kittest::Harness;
    use egui_kittest::kittest::Queryable as _;

    fn turn(text: &str) -> Turn {
        let mut t = Turn {
            typed: text.into(),
            sent: text.into(),
            ..Turn::default()
        };
        t.reply.raw = format!("reply to {text}");
        t.reply.done = true;
        t
    }

    fn app_with(turns: &[&str]) -> ChatApp {
        let mut app = ChatApp::default();
        app.transcript = turns.iter().map(|t| turn(t)).collect();
        app.docs_open = false;
        app
    }

    fn harness(app: ChatApp, w: f32, h: f32) -> Harness<'static, ChatApp> {
        Harness::builder().allow_missing_glyphs()
            .with_size(egui::vec2(w, h))
            .build_ui_state(|ui, app: &mut ChatApp| app.ui_inner(ui), app)
    }

    #[test]
    fn new_chat_keeps_the_old_one_and_the_menu_switches_back() {
        let mut h = harness(app_with(&["plan a trip"]), 1200.0, 800.0);
        h.run();
        h.get_by_label("New chat").click();
        h.run();
        assert!(h.state().transcript.is_empty());
        assert_eq!(h.state().chats.others.len(), 1);
        let id = h.state().chats.others[0].id;
        let ctx = h.ctx.clone();
        h.state_mut().run_chat_action(&ctx, ChatAction::Switch(id));
        h.run();
        assert_eq!(h.state().transcript[0].typed, "plan a trip");
        assert!(
            h.query_by_label_contains("💬 plan a trip").is_some(),
            "the menu button shows the name"
        );
    }

    #[test]
    fn no_switch_while_a_reply_is_arriving() {
        let mut app = app_with(&["a"]);
        app.generating = true;
        let ctx = egui::Context::default();
        app.run_chat_action(&ctx, ChatAction::New);
        assert_eq!(app.transcript.len(), 1);
        assert!(app.chats.others.is_empty());
    }

    #[test]
    fn import_opens_a_new_conversation_and_keeps_the_old() {
        let mut app = app_with(&["old"]);
        let json = crate::apps::chat_export::to_json("From file", &[turn("imported q")]);
        *app.import_slot.borrow_mut() = Some(Ok(json));
        let ctx = egui::Context::default();
        app.poll_import(&ctx);
        assert_eq!(app.transcript[0].typed, "imported q");
        assert_eq!(app.chats.active_display(&app.transcript), "From file");
        assert_eq!(app.chats.others.len(), 1);
        assert!(app.notice.as_ref().unwrap().0.contains("device only"));
        *app.import_slot.borrow_mut() = Some(Ok("{}".into()));
        app.poll_import(&ctx);
        assert!(
            app.notice
                .as_ref()
                .unwrap()
                .0
                .contains("not a pocagi conversation")
        );
    }

    #[test]
    fn export_of_an_empty_chat_says_so() {
        let mut app = app_with(&[]);
        let ctx = egui::Context::default();
        app.run_chat_action(&ctx, ChatAction::ExportJson);
        assert_eq!(app.notice.as_ref().unwrap().0, "Nothing to export yet.");
    }

    #[test]
    fn export_is_not_counted_by_the_privacy_meter() {
        // The export path never calls the meter: off the web the download fails, and the
        // record of bytes sent from this device stays where it was.
        let before = super::super::other_sent_bytes();
        let mut app = app_with(&["q"]);
        let ctx = egui::Context::default();
        app.run_chat_action(&ctx, ChatAction::ExportMarkdown);
        assert_eq!(super::super::other_sent_bytes(), before);
    }

    #[test]
    fn tool_steps_show_with_the_reply() {
        let mut app = app_with(&["where is send?"]);
        let steps = &mut app.transcript[0].reply.steps;
        apply(steps, StepEvent::Start("highlight".into()));
        apply(
            steps,
            StepEvent::Detail {
                name: "highlight".into(),
                detail: "send".into(),
            },
        );
        apply(
            steps,
            StepEvent::End {
                name: "highlight".into(),
                ok: true,
            },
        );
        let mut h = harness(app, 900.0, 800.0);
        h.run();
        let header = h.get_by_label_contains("🛠 1 tool step");
        header.click();
        h.run();
        assert!(h.query_by_label_contains("👉 Pointed at send").is_some());
    }

    #[test]
    fn narrow_screen_docks_the_composer_and_folds_documents() {
        let mut app = app_with(&["first", "second", "third", "fourth", "fifth", "sixth"]);
        // The desktop panel would be open; a phone starts on the chat anyway.
        app.docs_open = true;
        let mut h = harness(app, 390.0, 760.0);
        h.run();
        h.run();
        assert!(h.state().layout.narrow);
        let composer = h
            .get_by_role(egui::accesskit::Role::MultilineTextInput)
            .rect();
        let send = h.get_by_label("Send").rect();
        for (what, r) in [("composer", composer), ("send", send)] {
            assert!(
                r.max.x <= 390.5 && r.min.x >= 0.0,
                "{what} fits the width: {r:?}"
            );
            assert!(
                r.max.y <= 760.5 && r.min.y >= 0.0,
                "{what} is on screen: {r:?}"
            );
        }
        assert!(
            send.height() >= crate::apps::chat_layout::TOUCH - 0.5,
            "send is touch-sized: {send:?}"
        );
        // No docked panel: the Documents toggle opens it full width, and "← Chat" goes back.
        assert!(h.query_by_label("← Chat").is_none());
        h.get_by_label("📄 Documents").click();
        h.run();
        assert!(h.state().layout.docs_open);
        assert!(
            h.query_by_label("Send").is_none(),
            "documents take the screen"
        );
        h.get_by_label("← Chat").click();
        h.run();
        assert!(h.query_by_label("Send").is_some());
        assert!(
            h.state().docs_open,
            "the desktop panel's setting is left alone"
        );
    }

    #[test]
    fn a_phone_keeps_room_for_the_transcript() {
        for (w, hgt) in [(375.0, 812.0), (430.0, 932.0)] {
            let mut h = harness(app_with(&["first", "second", "third"]), w, hgt);
            h.run();
            h.run();
            assert!(h.state().layout.narrow);
            // No blank strip above the chat (the hidden Documents panel took ~200 px).
            let new_chat = h.get_by_label("New chat").rect();
            assert!(
                new_chat.min.y < 80.0,
                "{w}: toolbar at the top: {new_chat:?}"
            );
            // The options are folded away from the docked composer.
            assert!(
                h.query_by_label("🔎 Web search").is_none(),
                "{w}: options folded"
            );
            let composer = h
                .get_by_role(egui::accesskit::Role::MultilineTextInput)
                .rect();
            let last = h.get_by_label("reply to third").rect();
            assert!(
                last.max.y <= composer.min.y + 0.5,
                "{w}: the newest reply is above the composer: {last:?} vs {composer:?}"
            );
            assert!(
                last.max.x <= w + 0.5,
                "{w}: the reply fits the width: {last:?}"
            );
            assert!(
                composer.min.y - new_chat.max.y >= 0.35 * hgt,
                "{w}: the transcript keeps at least a third of the screen"
            );
            // The options are one tap away.
            h.get_by_label_contains("Options: swarm").click();
            for _ in 0..10 {
                h.run();
            }
            assert!(
                h.query_by_label_contains("Web search").is_some(),
                "{w}: options open"
            );
        }
    }

    #[test]
    fn the_transcript_follows_the_window_when_it_narrows() {
        let mut app = app_with(&["Describe the sea in two sentences."]);
        app.transcript[0].reply.raw = "The sea stretches endlessly, its surface shimmering with \
            sunlight and rippling with gentle waves. It stretches from the horizon to the depths, \
            a vast and ever-changing expanse."
            .into();
        let mut h = harness(app, 900.0, 600.0);
        for _ in 0..3 {
            h.run();
        }
        for (w, hgt) in [(375.0, 812.0), (430.0, 932.0)] {
            h.set_size(egui::vec2(w, hgt));
            for _ in 0..5 {
                h.run();
            }
            for label in ["Describe the sea", "The sea stretches"] {
                for n in h.query_all_by_label_contains(label) {
                    let r = n.rect();
                    assert!(r.max.x <= w + 0.5, "{w}: {label:?} fits the width: {r:?}");
                }
            }
        }
    }

    #[test]
    fn the_desktop_toolbar_stays_on_one_line_at_900() {
        let mut h = harness(app_with(&["a"]), 900.0, 600.0);
        h.run();
        h.run();
        let y = |h: &Harness<'static, ChatApp>, label: &str| {
            h.get_by_label_contains(label).rect().center().y
        };
        let row = y(&h, "Generative UI");
        for label in ["📄 Documents", "New chat", "💬 "] {
            assert!(
                (y(&h, label) - row).abs() < 4.0,
                "{label:?} is on the toolbar line"
            );
        }
    }

    #[test]
    fn the_chats_menu_stays_open_to_rename() {
        let mut h = harness(app_with(&["plan a trip"]), 1200.0, 800.0);
        h.run();
        h.get_by_label_contains("💬 plan a trip").click();
        h.run();
        h.get_by_label("✏").click();
        h.run();
        assert!(h.state().chats.renaming.is_some(), "rename started");
        h.run();
        assert!(
            h.query_by_role(egui::accesskit::Role::TextInput).is_some(),
            "the menu is still open, with the name box"
        );
    }

    #[test]
    fn wide_screen_keeps_the_desktop_layout() {
        let mut h = harness(app_with(&["a"]), 1200.0, 800.0);
        h.run();
        assert!(!h.state().layout.narrow);
    }
}
