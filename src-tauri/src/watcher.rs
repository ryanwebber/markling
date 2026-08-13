//! Filesystem watching — the only mutable state in the Rust layer.
//!
//! Two invariants, both load-bearing:
//!
//! **1. Watches are keyed by window label.** Each window owns an independent
//! session, so a global watcher would mean window B's `watch()` call destroying
//! window A's watch set.
//!
//! **2. Events go to the calling window only** (`emit_to`, never `emit`).
//! Broadcasting would make every window reload because one window's file changed.
//!
//! `watch()` **replaces the entire set** for its window. JS derives the set from
//! its state and calls this after any mutation, so the watch set is always a pure
//! function of JS state and there is no incremental diffing to get wrong.
//!
//! Events carry identity, not content: JS decides whether it still cares and
//! re-fetches. A stale event about a closed file is a harmless no-op.

use notify_debouncer_full::notify::RecursiveMode;
use notify_debouncer_full::{new_debouncer, DebounceEventResult, Debouncer, FileIdMap};
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tauri::Emitter;

use crate::error::{Error, Result};
use crate::paths;

/// Editors save via truncate-then-write or atomic-rename, which emits 2-4 raw
/// events per save. Without debouncing the frontend re-reads a half-written file
/// and flashes. 200ms is below perception but above the write burst.
const DEBOUNCE: Duration = Duration::from_millis(200);

type WindowDebouncer =
    Debouncer<notify_debouncer_full::notify::RecommendedWatcher, FileIdMap>;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PathPayload {
    pub path: String,
}

/// What JS asked us to watch. Files are watched non-recursively; folders
/// recursively, so `.md` files created or deleted anywhere inside are noticed.
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchRequest {
    pub files: Vec<String>,
    pub folders: Vec<String>,
}

#[derive(Default)]
pub struct WatchManager {
    /// Window label -> its debouncer. Dropping an entry stops that window's
    /// watches without touching any other window's.
    windows: Mutex<HashMap<String, WindowDebouncer>>,
}

impl WatchManager {
    pub fn new() -> Self {
        Self::default()
    }

    /// Tear down this window's previous debouncer and build one for the new set.
    fn rebuild(
        &self,
        app: &tauri::AppHandle,
        label: &str,
        req: &WatchRequest,
    ) -> Result<()> {
        let mut windows = self
            .windows
            .lock()
            .map_err(|_| Error::Watch("watch state poisoned".into()))?;

        // Drop this window's old debouncer first, releasing its OS handles before
        // we register overlapping paths.
        windows.remove(label);

        if req.files.is_empty() && req.folders.is_empty() {
            return Ok(());
        }

        let watched_folders: Vec<PathBuf> =
            req.folders.iter().map(|f| paths::from_wire(f)).collect();
        let folders_for_handler = watched_folders.clone();
        let stylesheet_path = crate::stylesheet::path(app).ok();
        let handle = app.clone();
        let target = label.to_string();

        let mut debouncer = new_debouncer(DEBOUNCE, None, move |result: DebounceEventResult| {
            let events = match result {
                Ok(events) => events,
                Err(_) => return,
            };

            for event in events {
                for path in &event.paths {
                    dispatch(
                        &handle,
                        &target,
                        path,
                        &folders_for_handler,
                        stylesheet_path.as_deref(),
                    );
                }
            }
        })
        .map_err(|e| Error::Watch(e.to_string()))?;

        for file in &req.files {
            let path = paths::from_wire(file);
            // A missing file isn't fatal — it may reappear (git checkout), and
            // the containing folder watch will catch that.
            let _ = debouncer.watch(&path, RecursiveMode::NonRecursive);
        }

        for folder in &watched_folders {
            let _ = debouncer.watch(folder, RecursiveMode::Recursive);
        }

        windows.insert(label.to_string(), debouncer);
        Ok(())
    }

    /// Stop watching for a window. Called when one closes, so its debouncer and
    /// OS handles don't outlive it.
    pub fn forget(&self, label: &str) {
        if let Ok(mut windows) = self.windows.lock() {
            windows.remove(label);
        }
    }
}

/// Translate a raw changed path into the narrowest event JS can act on.
///
/// `emit_to` rather than `emit`: only the window that asked to watch this path
/// should hear about it.
fn dispatch(
    app: &tauri::AppHandle,
    label: &str,
    path: &Path,
    folders: &[PathBuf],
    stylesheet: Option<&Path>,
) {
    let wire = paths::wire(path);

    if let Some(sheet) = stylesheet {
        if path == sheet {
            let _ = app.emit_to(label, super::EVENT_STYLESHEET_CHANGED, ());
            return;
        }
    }

    // Markdown *and* CSS: a theme file lives in the watch set too, and JS routes
    // it to the theme layer by path.
    let is_css = path.extension().and_then(|e| e.to_str()) == Some("css");
    if paths::is_markdown(path) || is_css {
        let event = if path.exists() {
            super::EVENT_DOCUMENT_CHANGED
        } else {
            super::EVENT_DOCUMENT_REMOVED
        };
        let _ = app.emit_to(label, event, PathPayload { path: wire.clone() });
    }

    // Structural change inside a watched folder — a `.md` file added, removed,
    // or renamed — means the tree JS holds is stale. We report the *root* it
    // belongs to, since that's the unit JS re-scans.
    //
    // Note this fires for non-markdown paths too. A directory created inside a
    // watched root can change the pruned tree (it may contain markdown), and
    // filtering it out here would leave the sidebar stale.
    for folder in folders {
        if path.starts_with(folder) {
            let _ = app.emit_to(
                label,
                super::EVENT_FOLDER_CHANGED,
                PathPayload {
                    path: paths::wire(folder),
                },
            );
            break;
        }
    }
}

/// Replace the calling window's watch set.
///
/// The window is taken from the invoking context rather than a parameter, so a
/// window can't accidentally (or deliberately) clobber another's watches.
///
/// Off the main thread (`(async)`): registering a recursive watch walks the tree at
/// the OS level, so this is proportional to folder size, not to the number of paths
/// we hand it. It also runs after *every* mutation that changes `roots`.
#[tauri::command(async)]
pub fn watch(
    app: tauri::AppHandle,
    window: tauri::Window,
    manager: tauri::State<'_, WatchManager>,
    request: WatchRequest,
) -> Result<()> {
    manager.rebuild(&app, window.label(), &request)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Build a real debouncer watching a temp dir, so scoping can be tested
    /// against actual map entries rather than placeholders.
    fn debouncer_for(dir: &Path) -> WindowDebouncer {
        let mut debouncer =
            new_debouncer(DEBOUNCE, None, |_: DebounceEventResult| {}).expect("debouncer");
        debouncer
            .watch(dir, RecursiveMode::NonRecursive)
            .expect("watch");
        debouncer
    }

    #[test]
    fn forget_removes_only_the_named_window() {
        // The core of window-scoping: closing one window must not stop another's
        // watches. Before this change a single global watcher meant one window's
        // `watch()` destroyed every other window's.
        let dir = crate::testing::TempDir::new("watch-scope");
        let manager = WatchManager::new();

        {
            let mut windows = manager.windows.lock().unwrap();
            windows.insert("main".into(), debouncer_for(dir.path()));
            windows.insert("doc-1".into(), debouncer_for(dir.path()));
        }

        manager.forget("doc-1");

        let windows = manager.windows.lock().unwrap();
        assert!(windows.contains_key("main"), "main should survive");
        assert!(!windows.contains_key("doc-1"), "doc-1 should be gone");
    }

    #[test]
    fn forgetting_an_unknown_window_is_harmless() {
        let manager = WatchManager::new();
        manager.forget("never-existed");
        assert!(manager.windows.lock().unwrap().is_empty());
    }

    #[test]
    fn a_new_manager_watches_nothing() {
        assert!(WatchManager::new().windows.lock().unwrap().is_empty());
    }

    #[test]
    fn watch_requests_deserialize_from_camel_case() {
        let request: WatchRequest =
            serde_json::from_str(r#"{"files":["/a.md"],"folders":["/w"]}"#)
                .expect("deserialize failed");

        assert_eq!(request.files, vec!["/a.md"]);
        assert_eq!(request.folders, vec!["/w"]);
    }

    #[test]
    fn path_payloads_serialize_with_a_path_field() {
        let json = serde_json::to_string(&PathPayload {
            path: "/w/a.md".into(),
        })
        .expect("serialize failed");

        assert_eq!(json, r#"{"path":"/w/a.md"}"#);
    }
}
