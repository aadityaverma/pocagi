//! The chat app's side of the live LFM3 voice, as a child module of `chat_app` (so it can
//! read the app's fields while `chat_app.rs` gets one-line calls). The rules live in
//! `live_voice`; the opt-in and the voice state in `lfm3_choice`.

use super::ChatApp;
use crate::apps::{lfm3_choice, live_voice};

impl ChatApp {
    /// LFM3 is the loaded model and the person turned its voice on.
    fn lfm3_voice_on(&self) -> bool {
        self.ready
            && self
                .loaded
                .as_ref()
                .is_some_and(|l| lfm3_choice::is_lfm3(&l.engine))
            && lfm3_choice::voice_enabled()
    }

    /// The reply in flight just finished: speak it if the live voice is on (new replies only:
    /// saved and imported ones never raise `Finished`).
    pub(super) fn speak_finished_reply(&mut self) {
        let on = self.lfm3_voice_on();
        let talk_turn = self.helper.waiting_reply();
        let stopped = self.stop.get();
        let Some(turn) = self.transcript.last() else {
            return;
        };
        let failed = turn.reply.error.is_some();
        let raw = &turn.reply.raw;
        if let Some(text) =
            live_voice::with(|l| l.reply_finished(on, talk_turn, stopped, failed, raw))
        {
            live_voice::speak(&text);
        }
    }

    /// Stop or a new message: stop speech the live voice started (the helper's own stays).
    pub(super) fn silence_voice(&mut self) {
        if live_voice::with(live_voice::LiveVoice::silence) {
            live_voice::stop_speech();
        }
    }

    /// Next to the chat status: the voice download's progress, a failure, the 🔇 toggle.
    pub(super) fn voice_status_row(&mut self, ui: &mut egui::Ui) {
        let lfm3_loaded = self.ready
            && self
                .loaded
                .as_ref()
                .is_some_and(|l| lfm3_choice::is_lfm3(&l.engine));
        if !lfm3_loaded {
            return;
        }
        let status = lfm3_choice::voice_status();
        let on = lfm3_choice::voice_enabled();
        if status.state.is_empty() && !on {
            return;
        }
        ui.horizontal_wrapped(|ui| live_voice::status_row(ui, &status, on));
    }
}
