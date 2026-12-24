//! Dropped files, read into bytes for the app's drop handlers.
//!
//! Since egui 0.36 a dropped file is an `Arc<dyn egui::DroppedFile>`: a path and a way to read
//! it. On the web the read is asynchronous (`bytes_async`), so the bytes are not there in the
//! frame the file is dropped. [`take`] hides that: the frame a file is dropped it starts the reads,
//! and the frame a read finishes it hands out the file with its bytes. Every handler that calls
//! [`take`] in that frame sees the same list, so the docs panel can take documents first and the
//! chat can skip them, as it did when `raw.dropped_files` carried the bytes.
//!
//! Native and test builds read synchronously, so there a file comes out the frame it is dropped.

use std::sync::{Arc, Mutex};

/// A dropped file and the result of reading it.
#[derive(Debug)]
pub struct Dropped {
    /// The file name (on the web the browser gives no more than that).
    pub name: String,
    /// The full path, on native builds only.
    pub path: Option<std::path::PathBuf>,
    /// The file's bytes, or why it could not be read.
    pub bytes: Result<Vec<u8>, String>,
}

impl Dropped {
    /// The bytes, if the read worked.
    pub fn bytes(&self) -> Option<&[u8]> {
        self.bytes.as_deref().ok()
    }
}

/// Shared between the frames and the async reads; kept in the context's temp data.
#[derive(Default)]
struct State {
    /// The pass `ready` was filled for.
    pass: Option<u64>,
    /// Files handed out this pass.
    ready: Arc<[Arc<Dropped>]>,
    /// Reads that finished since the last pass, waiting to be handed out.
    inbox: Vec<Arc<Dropped>>,
}

type Shared = Arc<Mutex<State>>;

fn shared(ctx: &egui::Context) -> Shared {
    ctx.data_mut(|d| {
        d.get_temp_mut_or_insert_with(egui::Id::NULL.with("pocagi_dropped_files"), Shared::default)
            .clone()
    })
}

fn name_of(file: &dyn egui::DroppedFile) -> String {
    file.path()
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| "file".to_owned())
}

fn path_of(file: &dyn egui::DroppedFile) -> Option<std::path::PathBuf> {
    if cfg!(target_arch = "wasm32") { None } else { Some(file.path().to_path_buf()) }
}

/// Start reading the files dropped this frame. Finished reads go to `inbox`.
fn start_reads(ctx: &egui::Context, state: &Shared, files: Vec<egui::DroppedFileHandle>) {
    for file in files {
        let (name, path) = (name_of(file.as_ref()), path_of(file.as_ref()));
        #[cfg(target_arch = "wasm32")]
        {
            let (state, ctx) = (state.clone(), ctx.clone());
            wasm_bindgen_futures::spawn_local(async move {
                let bytes = file.bytes_async().await;
                if let Ok(mut st) = state.lock() {
                    st.inbox.push(Arc::new(Dropped { name, path, bytes }));
                }
                ctx.request_repaint();
            });
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            let _ = ctx;
            let bytes = file.bytes();
            if let Ok(mut st) = state.lock() {
                st.inbox.push(Arc::new(Dropped { name, path, bytes }));
            }
        }
    }
}

/// The dropped files whose bytes are ready this frame (usually none).
///
/// Call it every frame from each drop handler; all callers in one frame get the same list.
pub fn take(ctx: &egui::Context) -> Arc<[Arc<Dropped>]> {
    let state = shared(ctx);
    let pass = ctx.cumulative_pass_nr();
    let fresh = state.lock().ok().is_some_and(|st| st.pass != Some(pass));
    if fresh {
        let files = ctx.input(|i| i.raw.dropped_files.clone());
        start_reads(ctx, &state, files);
    }
    let Ok(mut st) = state.lock() else {
        return Arc::new([]);
    };
    if st.pass != Some(pass) {
        st.pass = Some(pass);
        let done = std::mem::take(&mut st.inbox);
        st.ready = done.into();
    }
    st.ready.clone()
}

/// An in-memory dropped file, for tests.
#[cfg(test)]
#[derive(Debug)]
pub struct MemFile {
    pub path: std::path::PathBuf,
    pub bytes: Vec<u8>,
}

#[cfg(test)]
impl MemFile {
    pub fn handle(name: &str, bytes: &[u8]) -> egui::DroppedFileHandle {
        Arc::new(Self { path: name.into(), bytes: bytes.to_vec() })
    }
}

#[cfg(test)]
impl egui::DroppedFile for MemFile {
    fn path(&self) -> &std::path::Path {
        &self.path
    }

    fn bytes(&self) -> Result<Vec<u8>, String> {
        Ok(self.bytes.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_caller_in_the_drop_frame_sees_the_files_once() {
        let ctx = egui::Context::default();
        let mut raw = egui::RawInput::default();
        raw.dropped_files = vec![MemFile::handle("a.txt", b"hi"), MemFile::handle("b.pdf", &[1, 2])];
        let mut seen = Vec::new();
        ctx.run_ui(raw, |ui| {
            let first = take(ui.ctx());
            let second = take(ui.ctx());
            assert_eq!(first.len(), second.len());
            seen.extend(first.iter().map(|f| (f.name.clone(), f.bytes().map(<[u8]>::to_vec))));
        })
        .textures_delta
        .clear();
        assert_eq!(
            seen,
            vec![("a.txt".to_owned(), Some(b"hi".to_vec())), ("b.pdf".to_owned(), Some(vec![1, 2]))]
        );
        // The next frame has nothing new.
        ctx.run_ui(egui::RawInput::default(), |ui| assert!(take(ui.ctx()).is_empty())).textures_delta.clear();
    }
}
