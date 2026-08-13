//! The launch race.
//!
//! On macOS, double-clicking a `.md` file delivers `RunEvent::Opened` *before*
//! the webview has registered any listeners. Emitting it there sends it into the
//! void and the file silently never opens. The same applies to `argv` on
//! Windows/Linux, which is read before the frontend exists at all.
//!
//! So: paths arriving before the frontend signals ready are queued; paths
//! arriving after are emitted live. JS drains the queue once on boot, which
//! flips the flag. One code path, no dropped files, no startup `setTimeout`.

use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{Emitter, Manager};

use crate::error::{Error, Result};
use crate::paths;

/// The main window's label. Launch paths always go here: a file opened from
/// Finder belongs in the primary session, not whichever window happens to be
/// focused.
pub const MAIN_WINDOW: &str = "main";

#[derive(Default)]
struct Inner {
    queued: Vec<PathBuf>,
    /// Set by the first `take_launch_paths` call. Before this, emitting is
    /// pointless because nothing is listening.
    frontend_ready: bool,
}

#[derive(Default)]
pub struct LaunchQueue {
    inner: Mutex<Inner>,
}

impl LaunchQueue {
    pub fn new() -> Self {
        Self::default()
    }

    /// Route paths from any native source: argv, `RunEvent::Opened`, or a
    /// second instance. Queues before the frontend is ready, emits after.
    pub fn submit(&self, app: &tauri::AppHandle, incoming: Vec<PathBuf>) {
        if incoming.is_empty() {
            return;
        }

        let mut guard = match self.inner.lock() {
            Ok(g) => g,
            Err(_) => return,
        };

        if guard.frontend_ready {
            drop(guard);
            let payload: Vec<String> = incoming.iter().map(|p| paths::wire(p)).collect();
            // Targeted at the main window, not broadcast: a second window is a
            // single-file view and shouldn't absorb Finder opens.
            let _ = app.emit_to(
                MAIN_WINDOW,
                super::EVENT_OPEN_REQUESTED,
                OpenRequested { paths: payload },
            );
        } else {
            guard.queued.extend(incoming);
        }
    }

    fn drain(&self) -> Result<Vec<String>> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| Error::Io("launch queue poisoned".into()))?;
        guard.frontend_ready = true;
        Ok(guard.queued.drain(..).map(|p| paths::wire(&p)).collect())
    }
}

/// `Clone` is required by `Emitter::emit`, which may fan the payload out to
/// multiple webviews.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenRequested {
    pub paths: Vec<String>,
}

/// Called once during boot, after listeners are registered. Draining marks the
/// frontend ready, so everything subsequent arrives as an event.
///
/// Deliberately **not** `(async)`, unlike the filesystem commands: this only takes a
/// mutex and swaps a `Vec`. Spawning it onto the runtime would add scheduling latency
/// to the one call that gates opening the user's file.
#[tauri::command]
pub fn take_launch_paths(queue: tauri::State<'_, LaunchQueue>) -> Result<Vec<String>> {
    queue.drain()
}

/// Open one document in a new single-file window.
///
/// The path travels as a `?path=` query parameter rather than an event, because
/// the new webview isn't listening yet — the same race `LaunchQueue` exists to
/// solve for the main window. Reading it from the URL means the window can't miss
/// it however slowly it boots.
///
/// Deliberately **not** `(async)`: building a webview must happen on the main thread.
/// Adding the attribute here would move it onto the runtime and it would fail at
/// runtime rather than at compile time, which is why this note exists.
#[tauri::command]
pub fn open_in_new_window(app: tauri::AppHandle, path: String) -> Result<()> {
    let target = paths::from_wire(&path);
    if !target.is_file() {
        return Err(Error::NotFound(path));
    }

    // Labels must be unique and are user-invisible; deriving one from a counter
    // keyed on existing windows avoids needing a timestamp or RNG.
    let label = next_window_label(&app);

    let encoded = percent_encoding::utf8_percent_encode(
        &paths::wire(&target),
        percent_encoding::NON_ALPHANUMERIC,
    )
    .to_string();

    let url = format!("index.html?path={encoded}");

    tauri::WebviewWindowBuilder::new(
        &app,
        &label,
        tauri::WebviewUrl::App(url.into()),
    )
    .title(paths::display_name(&target))
    .inner_size(760.0, 640.0)
    .min_inner_size(480.0, 360.0)
    .title_bar_style(tauri::TitleBarStyle::Overlay)
    .hidden_title(true)
    .build()
    .map_err(|e| Error::Io(format!("could not open window: {e}")))?;

    Ok(())
}

fn next_window_label(app: &tauri::AppHandle) -> String {
    let existing = app.webview_windows();
    (1..)
        .map(|n| format!("doc-{n}"))
        .find(|label| !existing.contains_key(label))
        .unwrap_or_else(|| "doc".into())
}

/// Extract openable paths from a process argv, skipping the binary itself and
/// anything flag-shaped.
pub fn paths_from_argv<I: IntoIterator<Item = String>>(argv: I) -> Vec<PathBuf> {
    argv.into_iter()
        .skip(1)
        .filter(|arg| !arg.starts_with('-'))
        .map(PathBuf::from)
        .filter(|p| p.exists())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;

    #[test]
    fn skips_the_binary_name() {
        let dir = TempDir::new("argv");
        let file = dir.write("a.md", "");

        let paths = paths_from_argv(vec![
            "/usr/local/bin/markling".to_string(),
            file.to_string_lossy().into_owned(),
        ]);

        assert_eq!(paths, vec![file]);
    }

    #[test]
    fn skips_flags() {
        // Without this, `markling --help notes.md` would try to open a file
        // called `--help`.
        let dir = TempDir::new("argv-flags");
        let file = dir.write("a.md", "");

        let paths = paths_from_argv(vec![
            "markling".to_string(),
            "--verbose".to_string(),
            "-v".to_string(),
            file.to_string_lossy().into_owned(),
        ]);

        assert_eq!(paths, vec![file]);
    }

    #[test]
    fn skips_paths_that_do_not_exist() {
        let paths = paths_from_argv(vec![
            "markling".to_string(),
            "/definitely/not/here.md".to_string(),
        ]);

        assert!(paths.is_empty());
    }

    #[test]
    fn an_argv_with_no_arguments_yields_nothing() {
        assert!(paths_from_argv(vec!["markling".to_string()]).is_empty());
    }

    #[test]
    fn an_empty_argv_does_not_panic() {
        // `skip(1)` on an empty iterator is fine, but worth pinning: this runs on
        // every launch.
        assert!(paths_from_argv(Vec::<String>::new()).is_empty());
    }

    #[test]
    fn collects_several_files_in_order() {
        let dir = TempDir::new("argv-many");
        let a = dir.write("a.md", "");
        let b = dir.write("b.md", "");

        let paths = paths_from_argv(vec![
            "markling".to_string(),
            a.to_string_lossy().into_owned(),
            b.to_string_lossy().into_owned(),
        ]);

        assert_eq!(paths, vec![a, b]);
    }

    /// The queue half of the launch race, without needing an AppHandle.
    ///
    /// `submit` requires a real `AppHandle` to emit, so these exercise the
    /// queue-then-drain path directly — which is the half that actually carries
    /// the risk: paths arriving before the webview exists must survive.
    #[test]
    fn queues_paths_until_drained() {
        let queue = LaunchQueue::new();
        queue
            .inner
            .lock()
            .unwrap()
            .queued
            .push(PathBuf::from("/w/a.md"));

        let drained = queue.drain().expect("drain failed");

        assert_eq!(drained.len(), 1);
    }

    #[test]
    fn draining_marks_the_frontend_ready() {
        // After this flips, later paths are emitted rather than queued — that
        // transition is the whole mechanism.
        let queue = LaunchQueue::new();

        queue.drain().expect("drain failed");

        assert!(queue.inner.lock().unwrap().frontend_ready);
    }

    #[test]
    fn draining_twice_yields_nothing_the_second_time() {
        // `take_launch_paths` is called once on boot; a re-entrant call must not
        // reopen the same files.
        let queue = LaunchQueue::new();
        queue
            .inner
            .lock()
            .unwrap()
            .queued
            .push(PathBuf::from("/w/a.md"));

        assert_eq!(queue.drain().expect("drain failed").len(), 1);
        assert!(queue.drain().expect("drain failed").is_empty());
    }

    #[test]
    fn drained_paths_are_wire_normalized() {
        let dir = TempDir::new("drain-wire");
        let file = dir.write("a.md", "");
        let queue = LaunchQueue::new();
        queue.inner.lock().unwrap().queued.push(file);

        let drained = queue.drain().expect("drain failed");

        assert!(!drained[0].contains('\\'), "got {}", drained[0]);
        assert!(drained[0].ends_with("/a.md"), "got {}", drained[0]);
    }
}
