//! Agent tool steps in the transcript (lane L6): each tool the agent used this turn, as a
//! compact row kept with the assistant's reply ("🔎 Searched the web: …", "👉 Pointed at …").
//!
//! Only a short, redacted summary is shown: the search query (the words the page already sent
//! to the search service) or the app element a pointing tool named. Raw tool arguments never
//! reach this module; anything that looks like a key or token in a detail is masked anyway.

use serde::{Deserialize, Serialize};

/// The longest detail shown on a step row, in characters.
pub const DETAIL_CHARS: usize = 80;

/// The most steps kept per reply (the agent loop caps its own rounds well below this).
pub const MAX_STEPS: usize = 24;

/// Where one tool use stands.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum StepState {
    #[default]
    Running,
    Ok,
    Failed,
}

/// One tool use of an agent turn. Persisted with the reply (and in exports).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct ToolStep {
    /// The tool's name as the loop reports it (`web_search`, `highlight`, `click`, …).
    pub name: String,
    /// A short, redacted summary of what it worked on, when the page told us one.
    pub detail: Option<String>,
    pub state: StepState,
}

/// What the agent loop reports about a tool.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StepEvent {
    Start(String),
    Detail { name: String, detail: String },
    End { name: String, ok: bool },
}

/// Apply one event to a reply's steps.
pub fn apply(steps: &mut Vec<ToolStep>, event: StepEvent) {
    match event {
        StepEvent::Start(name) => {
            if steps.len() < MAX_STEPS {
                steps.push(ToolStep {
                    name,
                    detail: None,
                    state: StepState::Running,
                });
            }
        }
        StepEvent::Detail { name, detail } => {
            if let Some(s) = newest_running(steps, &name) {
                let d = redact(&detail);
                s.detail = (!d.is_empty()).then_some(d);
            }
        }
        StepEvent::End { name, ok } => {
            if let Some(s) = newest_running(steps, &name) {
                s.state = if ok { StepState::Ok } else { StepState::Failed };
            }
        }
    }
}

fn newest_running<'a>(steps: &'a mut [ToolStep], name: &str) -> Option<&'a mut ToolStep> {
    steps
        .iter_mut()
        .rev()
        .find(|s| s.name == name && s.state == StepState::Running)
}

/// A word that looks like a secret: a known key prefix, or a long run of key-like characters.
fn looks_secret(word: &str) -> bool {
    let w = word.trim_matches(|c: char| !c.is_alphanumeric());
    const PREFIXES: [&str; 8] = ["sk-", "sk_", "pk_", "rk_", "ghp_", "gho_", "xox", "nvapi-"];
    if PREFIXES
        .iter()
        .any(|p| w.to_ascii_lowercase().starts_with(p))
        && w.len() >= 8
    {
        return true;
    }
    if w.starts_with("AIza") && w.len() >= 20 {
        return true;
    }
    let keyish = w
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '/' | '+' | '='));
    let has_digit = w.chars().any(|c| c.is_ascii_digit());
    let has_alpha = w.chars().any(|c| c.is_ascii_alphabetic());
    keyish && has_digit && has_alpha && w.len() >= 24
}

/// One line, secrets masked, at most [`DETAIL_CHARS`] characters.
pub fn redact(detail: &str) -> String {
    let words: Vec<String> = detail
        .split_whitespace()
        .map(|w| {
            if looks_secret(w) {
                "•••".to_owned()
            } else {
                w.to_owned()
            }
        })
        .collect();
    let line = words.join(" ");
    if line.chars().count() > DETAIL_CHARS {
        let cut: String = line.chars().take(DETAIL_CHARS - 1).collect();
        format!("{}…", cut.trim_end())
    } else {
        line
    }
}

/// The row text for a step. `ended` is true once the reply is done: a step still running then
/// was cut off (stopped, or the page reloaded).
pub fn label(step: &ToolStep, ended: bool) -> String {
    let running = step.state == StepState::Running && !ended;
    let (icon, doing, done) = match step.name.as_str() {
        "web_search" => ("🔎", "Searching the web", "Searched the web"),
        "highlight" => ("👉", "Pointing at", "Pointed at"),
        "click" if step.state == StepState::Ok => ("🖱", "Asking to click", "Clicked"),
        "click" => ("🖱", "Asking to click", "Asked to click"),
        "render_widget" => ("🧩", "Drawing a widget", "Drew a widget"),
        _ => ("🛠", "Using", "Used"),
    };
    let verb = if running { doing } else { done };
    let mut text = match (step.name.as_str(), &step.detail) {
        ("highlight" | "click", Some(d)) => format!("{icon} {verb} {d}"),
        ("highlight", None) => format!("{icon} {verb} part of the app"),
        ("click", None) => format!("{icon} {verb} part of the app"),
        ("web_search" | "render_widget", Some(d)) => format!("{icon} {verb}: “{d}”"),
        ("web_search" | "render_widget", None) => format!("{icon} {verb}"),
        (other, Some(d)) => format!("{icon} {verb} {other}: {d}"),
        (other, None) => format!("{icon} {verb} {other}"),
    };
    if running {
        text.push('…');
    }
    text
}

/// The trailing status word for a row.
pub fn outcome(step: &ToolStep, ended: bool) -> &'static str {
    match (step.state, ended, step.name.as_str()) {
        (StepState::Ok, _, _) => "ok",
        (StepState::Failed, _, "click") => "not clicked",
        (StepState::Failed, _, _) => "failed",
        (StepState::Running, true, _) => "stopped",
        (StepState::Running, false, _) => "",
    }
}

/// The collapsed header: how many steps, and how many failed.
pub fn summary(steps: &[ToolStep], ended: bool) -> String {
    let n = steps.len();
    let failed = steps
        .iter()
        .filter(|s| s.state == StepState::Failed)
        .count();
    let mut s = format!("🛠 {n} tool step{}", if n == 1 { "" } else { "s" });
    if failed > 0 {
        s.push_str(&format!(" · {failed} failed"));
    }
    if !ended && steps.iter().any(|s| s.state == StepState::Running) {
        s.push_str(" · working…");
    }
    s
}

/// Plain lines for an export (Markdown).
pub fn export_lines(steps: &[ToolStep]) -> Vec<String> {
    steps
        .iter()
        .map(|s| {
            let o = outcome(s, true);
            format!("{} ({o})", label(s, true))
        })
        .collect()
}

/// What to force the row to this frame: open while running, folded on the first frame after the
/// reply ends, and nothing (the user's choice) otherwise.
fn fold_state(ended: bool, was_forced_open: bool) -> Option<bool> {
    match (ended, was_forced_open) {
        (false, _) => Some(true),
        (true, true) => Some(false),
        (true, false) => None,
    }
}

/// The steps as one compact collapsible row above the reply. Open while the turn runs, so the
/// user sees what the agent is doing; folded afterwards unless they open it.
/// Returns the header's id (for tests), or None when there are no steps.
pub fn ui(ui: &mut egui::Ui, steps: &[ToolStep], ended: bool) -> Option<egui::Id> {
    if steps.is_empty() {
        return None;
    }
    let header = egui::RichText::new(summary(steps, ended)).small().weak();
    let mut h = egui::CollapsingHeader::new(header).id_salt("tool_steps");
    // Forcing it open while running makes egui remember it as open, so fold it once when the
    // reply ends; after that the user's own open/close sticks.
    let forced = ui.scope_id().with("tool_steps_forced_open");
    let was_forced = ui.data(|d| d.get_temp::<bool>(forced).unwrap_or(false));
    if let Some(open) = fold_state(ended, was_forced) {
        h = h.open(Some(open));
    }
    ui.data_mut(|d| d.insert_temp(forced, !ended));
    let shown = h.show(ui, |ui| {
        for (i, step) in steps.iter().enumerate() {
            ui.push_id(("step", i), |ui| {
                ui.horizontal_wrapped(|ui| {
                    ui.add(
                        egui::Label::new(egui::RichText::new(label(step, ended)).small()).wrap(),
                    );
                    let o = outcome(step, ended);
                    let color = match step.state {
                        StepState::Failed => ui.visuals().error_fg_color,
                        StepState::Running if ended => ui.visuals().warn_fg_color,
                        _ => ui.visuals().weak_text_color(),
                    };
                    if o.is_empty() {
                        ui.spinner();
                    } else {
                        ui.label(egui::RichText::new(o).small().color(color));
                    }
                });
            });
        }
    });
    Some(shown.header_response.id)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(events: Vec<StepEvent>) -> Vec<ToolStep> {
        let mut s = Vec::new();
        for e in events {
            apply(&mut s, e);
        }
        s
    }

    #[test]
    fn the_row_folds_once_when_the_reply_ends_then_the_user_decides() {
        assert_eq!(fold_state(false, false), Some(true));
        assert_eq!(fold_state(false, true), Some(true));
        assert_eq!(fold_state(true, true), Some(false));
        assert_eq!(fold_state(true, false), None);

        let ctx = egui::Context::default();
        let steps = run(vec![StepEvent::Start("web_search".into())]);
        let frame = |ended: bool| {
            let mut open = None;
            ctx.run_ui(egui::RawInput::default(), |ui| {
                ui.push_id("turn", |ui| {
                    let id = super::ui(ui, &steps, ended).expect("steps shown");
                    open = Some(
                        egui::collapsing_header::CollapsingState::load_with_default_open(
                            ui.ctx(),
                            id,
                            false,
                        )
                        .is_open(),
                    );
                });
            })
            .textures_delta
            .clear();
            open
        };
        frame(false);
        assert_eq!(frame(false), Some(true), "open while running");
        assert_eq!(frame(true), Some(false), "folded when the reply ends");
        assert_eq!(frame(true), Some(false), "stays folded");
    }

    #[test]
    fn start_detail_end_fill_one_step() {
        let s = run(vec![
            StepEvent::Start("web_search".into()),
            StepEvent::Detail {
                name: "web_search".into(),
                detail: "rust egui  layout".into(),
            },
            StepEvent::End {
                name: "web_search".into(),
                ok: true,
            },
        ]);
        assert_eq!(s.len(), 1);
        assert_eq!(s[0].state, StepState::Ok);
        assert_eq!(
            label(&s[0], true),
            "🔎 Searched the web: “rust egui layout”"
        );
        assert_eq!(outcome(&s[0], true), "ok");
    }

    #[test]
    fn events_go_to_the_newest_running_step_of_that_tool() {
        let s = run(vec![
            StepEvent::Start("web_search".into()),
            StepEvent::End {
                name: "web_search".into(),
                ok: false,
            },
            StepEvent::Start("highlight".into()),
            StepEvent::Start("web_search".into()),
            StepEvent::Detail {
                name: "highlight".into(),
                detail: "send".into(),
            },
            StepEvent::End {
                name: "web_search".into(),
                ok: true,
            },
        ]);
        assert_eq!(s[0].state, StepState::Failed);
        assert_eq!(s[1].state, StepState::Running);
        assert_eq!(label(&s[1], false), "👉 Pointing at send…");
        assert_eq!(s[2].state, StepState::Ok);
        // An end for a tool with nothing running changes nothing.
        let t = run(vec![StepEvent::End {
            name: "click".into(),
            ok: true,
        }]);
        assert!(t.is_empty());
    }

    #[test]
    fn steps_are_capped() {
        let s = run((0..40).map(|_| StepEvent::Start("x".into())).collect());
        assert_eq!(s.len(), MAX_STEPS);
    }

    #[test]
    fn secrets_in_details_are_masked() {
        assert_eq!(redact("weather sk-abc123def456ghi"), "weather •••");
        assert_eq!(redact("key=AIzaSyA1234567890abcdefgh"), "•••");
        assert_eq!(redact("token ghp_aaaaBBBB1111"), "token •••");
        assert_eq!(
            redact("a 0f9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c tail"),
            "a ••• tail"
        );
        // Ordinary long words and numbers stay.
        assert_eq!(
            redact("internationalization 2026"),
            "internationalization 2026"
        );
    }

    #[test]
    fn details_are_one_short_line() {
        let long = "word ".repeat(40);
        let r = redact(&long);
        assert!(r.chars().count() <= DETAIL_CHARS);
        assert!(r.ends_with('…'));
        assert_eq!(redact("a\nb\tc"), "a b c");
    }

    #[test]
    fn a_step_cut_off_reads_as_stopped() {
        let s = run(vec![StepEvent::Start("click".into())]);
        assert_eq!(label(&s[0], false), "🖱 Asking to click part of the app…");
        assert_eq!(outcome(&s[0], false), "");
        assert_eq!(outcome(&s[0], true), "stopped");
        assert!(summary(&s, false).contains("working"));
        assert!(!summary(&s, true).contains("working"));
    }

    #[test]
    fn labels_and_summary() {
        let s = run(vec![
            StepEvent::Start("click".into()),
            StepEvent::Detail {
                name: "click".into(),
                detail: "send".into(),
            },
            StepEvent::End {
                name: "click".into(),
                ok: false,
            },
            StepEvent::Start("odd_tool".into()),
            StepEvent::End {
                name: "odd_tool".into(),
                ok: true,
            },
        ]);
        assert_eq!(outcome(&s[0], true), "not clicked");
        assert_eq!(label(&s[1], true), "🛠 Used odd_tool");
        assert_eq!(summary(&s, true), "🛠 2 tool steps · 1 failed");
        assert_eq!(export_lines(&s)[0], "🖱 Asked to click send (not clicked)");
    }

    #[test]
    fn old_saved_steps_load() {
        let s: ToolStep = serde_json::from_str(r#"{"name":"web_search"}"#).unwrap();
        assert_eq!(s.state, StepState::Running);
        assert!(s.detail.is_none());
    }
}
