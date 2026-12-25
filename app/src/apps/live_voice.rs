//! LFM3 voice in the chat, live: every new reply spoken aloud with LFM3-Omni's own voice
//! once the person turned the voice on ("Use LFM3 voice" in the model picker), and the
//! voice download's progress.
//!
//! - Only replies generated in this session are spoken: the chat calls
//!   [`LiveVoice::reply_finished`] from its `Finished` event, which saved or imported
//!   replies never raise. Tool-step rows are not in the reply text; code, JSON and markup
//!   are dropped by [`super::helper_ui::speakable`] (so a Generative UI reply says nothing).
//! - A reply is spoken when it finishes, not sentence by sentence while it streams: the chat
//!   and the voice share LFM3's one worker, which runs one job at a time. The audio itself
//!   streams as it is synthesised, so it starts after the first frames.
//! - Stop silences it (the reply in flight and any speech this module started), a new
//!   message stops speech this module started, and the 🔇 toggle mutes it.
//! - Talk turns are left to the helper, which speaks their replies itself.
//! - Output only: no microphone; the spoken text goes to the page's `pocagiHelper.speak`
//!   (LFM3 on this GPU, or the browser's voice as a fallback) and is never logged or sent.

use serde::Deserialize;
use std::cell::RefCell;

/// The page's voice state (`pocagiLfm3.voiceStatus()`, src/lfm3/voice_status.js).
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct VoiceStatus {
    /// `off` | `waiting` | `downloading` | `ready` | `error`.
    pub state: String,
    pub loaded: f64,
    pub total: f64,
    pub error: String,
}

impl VoiceStatus {
    pub fn from_json(json: &str) -> Self {
        serde_json::from_str(json).unwrap_or_default()
    }

    pub fn downloading(&self) -> bool {
        self.state == "downloading"
    }

    pub fn failed(&self) -> bool {
        self.state == "error"
    }

    /// 0..=1 while downloading.
    pub fn fraction(&self) -> f32 {
        if self.total > 0.0 {
            (self.loaded / self.total).clamp(0.0, 1.0) as f32
        } else {
            0.0
        }
    }

    /// "Downloading LFM3 voice · 120 / 515 MB", or the state in words; "" when off.
    pub fn line(&self) -> String {
        let mb = |b: f64| (b / 1e6).round() as u64;
        match self.state.as_str() {
            "downloading" if self.total > 0.0 => format!(
                "Downloading LFM3 voice · {} / {} MB",
                mb(self.loaded),
                mb(self.total)
            ),
            "downloading" => "Downloading LFM3 voice…".to_owned(),
            "waiting" => "LFM3 voice on: the download starts when the model has loaded.".to_owned(),
            "ready" => "LFM3 voice on: new replies are spoken.".to_owned(),
            "error" => format!(
                "LFM3 voice failed ({}). Replies use the browser's voice; press \"Use LFM3 voice\" to try again.",
                if self.error.is_empty() {
                    "unknown error"
                } else {
                    &self.error
                }
            ),
            _ => String::new(),
        }
    }
}

/// The auto-speak decisions. Pure, so the rules are tested on the host.
#[derive(Debug, Default)]
pub struct LiveVoice {
    /// The 🔇 toggle.
    pub muted: bool,
    /// This module started speech that may still be playing.
    spoke: bool,
}

impl LiveVoice {
    /// A reply finished generating. `voice_on`: LFM3 is the loaded model and the voice is
    /// opted in. `talk_turn`: the helper speaks this one itself. `stopped`: the person
    /// pressed Stop on it. Returns what to say, if anything.
    pub fn reply_finished(
        &mut self,
        voice_on: bool,
        talk_turn: bool,
        stopped: bool,
        failed: bool,
        raw: &str,
    ) -> Option<String> {
        if !voice_on || self.muted || talk_turn || stopped || failed {
            return None;
        }
        let text = super::helper_ui::speakable(raw)?;
        self.spoke = true;
        Some(text)
    }

    /// Stop, a new message, or mute: true when speech this module started should be stopped.
    pub fn silence(&mut self) -> bool {
        std::mem::take(&mut self.spoke)
    }

    /// Speech this module started may still be playing (cleared by `silence`).
    pub fn spoke(&self) -> bool {
        self.spoke
    }

    /// The 🔇 toggle; true when it should stop speech now.
    pub fn toggle_mute(&mut self) -> bool {
        self.muted = !self.muted;
        self.muted && self.silence()
    }
}

/// Stop is pressable while a reply generates, and while a reply this module started is still
/// being spoken (so Stop can silence it, as its hover text promises).
pub fn stop_enabled(generating: bool, voice_spoke: bool, page_speaking: bool) -> bool {
    generating || (voice_spoke && page_speaking)
}

thread_local! {
    /// The chat's one auto-speak state (the app has one chat; kept here so `ChatApp` needs no field).
    static LIVE: RefCell<LiveVoice> = RefCell::new(LiveVoice::default());
}

/// Run `f` on the chat's auto-speak state.
pub fn with<R>(f: impl FnOnce(&mut LiveVoice) -> R) -> R {
    LIVE.with(|l| f(&mut l.borrow_mut()))
}

/// The compact row next to the chat status: a progress bar while the voice downloads, a
/// failure note, and the 🔇 toggle once the voice is on. Nothing while it is off.
pub fn status_row(ui: &mut egui::Ui, status: &VoiceStatus, voice_on: bool) {
    if status.downloading() {
        ui.add(
            egui::ProgressBar::new(status.fraction())
                .text(status.line())
                .desired_width(320.0),
        );
        ui.ctx()
            .request_repaint_after(std::time::Duration::from_millis(250));
    } else if status.failed() {
        ui.colored_label(ui.visuals().warn_fg_color, status.line());
    }
    if voice_on {
        let muted = with(|l| l.muted);
        let text = if muted {
            "🔇 Replies not spoken"
        } else {
            "🔊 Speaking replies"
        };
        if ui
            .add(egui::Button::selectable(!muted, text))
            .on_hover_text("New replies are read aloud with the LFM3 voice. Click to mute or unmute. Stop also silences the current reply.")
            .clicked()
            && with(LiveVoice::toggle_mute)
        {
            stop_speech();
        }
    }
}

/// Say `text` through the page's helper (LFM3 voice, else the browser's).
#[cfg(target_arch = "wasm32")]
pub fn speak(text: &str) {
    call_helper("speak", Some(text));
}

/// Stop the helper speaking.
#[cfg(target_arch = "wasm32")]
pub fn stop_speech() {
    call_helper("stop", None);
}

/// Resume the page's audio output; call it from a click (autoplay rules).
#[cfg(target_arch = "wasm32")]
pub fn unlock_audio() {
    call_helper("unlockAudio", None);
}

#[cfg(target_arch = "wasm32")]
fn call_helper(name: &str, arg: Option<&str>) {
    use wasm_bindgen::{JsCast as _, JsValue};
    let Ok(h) = js_sys::Reflect::get(&js_sys::global(), &JsValue::from_str("pocagiHelper")) else {
        return;
    };
    let Some(f) = js_sys::Reflect::get(&h, &JsValue::from_str(name))
        .ok()
        .and_then(|f| f.dyn_into::<js_sys::Function>().ok())
    else {
        return;
    };
    let _ = match arg {
        Some(a) => f.call1(&h, &JsValue::from_str(a)),
        None => f.call0(&h),
    };
}

#[cfg(not(target_arch = "wasm32"))]
pub fn speak(_: &str) {}

#[cfg(not(target_arch = "wasm32"))]
pub fn stop_speech() {}

#[cfg(not(target_arch = "wasm32"))]
pub fn unlock_audio() {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stop_can_silence_a_reply_being_spoken() {
        assert!(stop_enabled(true, false, false), "while generating");
        assert!(stop_enabled(false, true, true), "while our reply is spoken");
        assert!(!stop_enabled(false, true, false), "speech already ended");
        assert!(
            !stop_enabled(false, false, true),
            "the helper's own speech: Talk/🔇 handle it"
        );
        let mut l = LiveVoice::default();
        assert!(!l.spoke());
        assert!(
            l.reply_finished(true, false, false, false, "Hello there.")
                .is_some()
        );
        assert!(l.spoke());
        assert!(l.silence());
        assert!(!l.spoke(), "Stop clears it, so the button disables again");
    }

    #[test]
    fn a_new_reply_is_spoken_only_with_the_voice_on_and_unmuted() {
        let mut l = LiveVoice::default();
        assert_eq!(
            l.reply_finished(false, false, false, false, "Hello there."),
            None
        );
        assert_eq!(
            l.reply_finished(true, false, false, false, "Hello there."),
            Some("Hello there.".to_owned())
        );
        l.toggle_mute();
        assert_eq!(l.reply_finished(true, false, false, false, "Again."), None);
        l.toggle_mute();
        assert!(
            l.reply_finished(true, false, false, false, "Again.")
                .is_some()
        );
    }

    #[test]
    fn talk_turns_stopped_and_failed_replies_and_widgets_are_not_spoken() {
        let mut l = LiveVoice::default();
        assert_eq!(
            l.reply_finished(true, true, false, false, "Hi."),
            None,
            "the helper speaks Talk turns"
        );
        assert_eq!(
            l.reply_finished(true, false, true, false, "Hi."),
            None,
            "Stop silences it"
        );
        assert_eq!(l.reply_finished(true, false, false, true, "Hi."), None);
        assert_eq!(
            l.reply_finished(true, false, false, false, r#"[{"type":"text","md":"x"}]"#),
            None,
            "a Generative UI reply has nothing to say"
        );
        assert!(!l.silence(), "nothing was spoken, so nothing to stop");
    }

    #[test]
    fn stop_and_mute_stop_only_speech_this_module_started() {
        let mut l = LiveVoice::default();
        l.reply_finished(true, false, false, false, "One.");
        assert!(l.silence(), "the reply being spoken is stopped");
        assert!(!l.silence(), "once");
        l.reply_finished(true, false, false, false, "Two.");
        assert!(l.toggle_mute(), "muting stops it too");
        assert!(!l.toggle_mute(), "unmuting stops nothing");
    }

    #[test]
    fn status_lines() {
        let s = VoiceStatus::from_json(
            r#"{"state":"downloading","loaded":120000000,"total":515000000,"error":""}"#,
        );
        assert_eq!(s.line(), "Downloading LFM3 voice · 120 / 515 MB");
        assert!((s.fraction() - 0.233).abs() < 0.01);
        let e = VoiceStatus::from_json(r#"{"state":"error","error":"HTTP 503"}"#);
        assert!(e.failed());
        assert!(e.line().contains("HTTP 503") && e.line().contains("browser's voice"));
        assert_eq!(VoiceStatus::from_json("").line(), "", "an older page: off");
        assert_eq!(VoiceStatus::from_json(r#"{"state":"off"}"#).line(), "");
    }

    #[test]
    fn the_row_shows_progress_then_the_mute_toggle() {
        use egui_kittest::kittest::Queryable as _;
        let downloading = VoiceStatus::from_json(
            r#"{"state":"downloading","loaded":100000000,"total":515000000}"#,
        );
        let mut h = egui_kittest::Harness::builder().allow_missing_glyphs()
            .with_size(egui::vec2(700.0, 120.0))
            .build_ui(move |ui| status_row(ui, &downloading, false));
        h.run_steps(2);
        assert!(
            h.query_by_label_contains("Downloading LFM3 voice · 100 / 515 MB")
                .is_some()
        );
        assert!(h.query_by_label_contains("Speaking replies").is_none());

        with(|l| l.muted = false);
        let ready = VoiceStatus::from_json(r#"{"state":"ready"}"#);
        let mut h = egui_kittest::Harness::builder().allow_missing_glyphs()
            .with_size(egui::vec2(700.0, 120.0))
            .build_ui(move |ui| status_row(ui, &ready, true));
        h.run_steps(2);
        h.get_by_label_contains("Speaking replies").click();
        h.run_steps(2);
        assert!(with(|l| l.muted), "the toggle mutes");
        with(|l| l.muted = false);
    }
}
