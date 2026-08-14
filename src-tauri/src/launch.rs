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

use std::path::{Path, PathBuf};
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

/// The flag a launcher uses to state the directory its arguments are relative to.
///
/// Travels in **argv**, which is the only channel that survives every launch route:
///
///   * cold start — `open` gives the new process cwd `/` and no way to set one, so its
///     own `current_dir()` is useless.
///   * warm start — the single-instance plugin sends a cwd over its socket, but it
///     sends the *notifying process's* cwd. Under `open` that process is spawned by
///     LaunchServices, so it is `/` too, not the shell's directory.
///
/// Environment variables can't cover both either: `open --env` is silently ignored for
/// an already-running app. argv is forwarded faithfully in both cases, so the caller's
/// directory rides along with the paths it applies to.
///
/// Only the `--cwd=DIR` form is accepted. A space-separated `--cwd DIR` would require
/// `paths_from_argv` to know to skip the *value* as well as the flag, and a stray
/// directory silently becoming a second root is a worse failure than a rejected flag.
pub const CWD_FLAG: &str = "--cwd=";

/// Extract `--cwd=DIR` from an argv, if present and absolute.
///
/// A relative or empty value is ignored rather than trusted: `paths_from_argv` needs an
/// absolute base, and joining two relative paths yields a nonsense location.
///
/// The last occurrence wins, matching how most CLIs treat a repeated flag.
pub fn cwd_from_argv<'a, I: IntoIterator<Item = &'a String>>(argv: I) -> Option<PathBuf> {
    argv.into_iter()
        .filter_map(|arg| arg.strip_prefix(CWD_FLAG))
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        // `last` rather than `next_back`: a bare IntoIterator isn't necessarily
        // double-ended, and this walks a handful of arguments.
        .last()
}

/// What a second `markling …` invocation should do.
///
/// Returned rather than acted on so the decision is testable: the acting half needs a
/// live `AppHandle` and the main thread, which no unit test can supply.
#[derive(Debug, PartialEq, Eq)]
pub enum SecondLaunch {
    /// Bare `markling` — nothing named. Raise what's already open rather than adding
    /// an empty window.
    FocusExisting,
    /// Paths named. Each opens in its own window, so the invocation can't replace
    /// whatever the user was already reading.
    OpenWindows(Vec<PathBuf>),
}

/// Decide what a second instance's argv means.
///
/// `socket_cwd` is what the single-instance plugin reported. It is only a *fallback*:
/// the plugin sends the notifying process's own directory, which is `/` whenever the
/// launcher went through `open`. A `--cwd=` flag in argv wins over it — see `CWD_FLAG`.
pub fn second_launch(argv: Vec<String>, socket_cwd: &Path) -> SecondLaunch {
    let cwd = cwd_from_argv(argv.iter()).unwrap_or_else(|| socket_cwd.to_path_buf());
    let incoming = paths_from_argv(argv, &cwd);
    if incoming.is_empty() {
        SecondLaunch::FocusExisting
    } else {
        SecondLaunch::OpenWindows(incoming)
    }
}

/// Window dimensions for a launch target.
///
/// A folder gets the main window's size: it carries a sidebar and a tree, and the
/// document width leaves the article cramped once the sidebar takes its 15rem. A
/// single file gets the narrower document window, which is what it is.
///
/// Split out from `spawn_window` so it can be tested — that function needs a live
/// `AppHandle` and a main thread, so nothing inside it is reachable from a unit test.
fn window_size(is_dir: bool) -> (f64, f64) {
    if is_dir {
        (1000.0, 720.0)
    } else {
        (760.0, 640.0)
    }
}

/// Open one path — a document or a folder — in its own window.
///
/// The path travels as a `?path=` query parameter rather than an event, because
/// the new webview isn't listening yet — the same race `LaunchQueue` exists to
/// solve for the main window. Reading it from the URL means the window can't miss
/// it however slowly it boots.
///
/// **Must be called on the main thread.** Building a webview off it fails at
/// runtime rather than compile time, which is why callers from the async runtime
/// (the single-instance handler) go through `AppHandle::run_on_main_thread`.
pub fn spawn_window(app: &tauri::AppHandle, target: &Path) -> Result<()> {
    // Labels must be unique and are user-invisible; deriving one from a counter
    // keyed on existing windows avoids needing a timestamp or RNG.
    let label = next_window_label(app);

    let encoded = percent_encoding::utf8_percent_encode(
        &paths::wire(target),
        percent_encoding::NON_ALPHANUMERIC,
    )
    .to_string();

    let url = format!("index.html?path={encoded}");

    let (width, height) = window_size(target.is_dir());

    let window = tauri::WebviewWindowBuilder::new(app, &label, tauri::WebviewUrl::App(url.into()))
        .title(paths::display_name(target))
        .inner_size(width, height)
        .min_inner_size(480.0, 360.0)
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        // Comes to the front. A CLI launch is an explicit request to look at
        // something, and macOS leaves a new window behind the active app otherwise —
        // which reads as the command having done nothing.
        .focused(true)
        // Drag-and-drop is on by default (the builder only offers
        // `disable_drag_drop_handler`), so a CLI-opened window accepts drops like the
        // main one without anything stated here.
        .build()
        .map_err(|e| Error::Io(format!("could not open window: {e}")))?;

    // Belt and braces with `.focused(true)`: when the app is already running but in the
    // background, the builder hint alone doesn't reliably raise it above the frontmost
    // application. Failure here is cosmetic, so it isn't propagated.
    let _ = window.set_focus();

    Ok(())
}

/// Open one document in a new single-file window, from the frontend.
///
/// Deliberately **not** `(async)`: building a webview must happen on the main thread.
/// Adding the attribute here would move it onto the runtime and it would fail at
/// runtime rather than at compile time, which is why this note exists.
#[tauri::command]
pub fn open_in_new_window(app: tauri::AppHandle, path: String) -> Result<()> {
    let target = paths::from_wire(&path);
    // Folders are reachable this way too (the CLI uses `spawn_window` directly), but
    // this command exists for the "open a link outside the root" flow, which is
    // always a file. Anything else is a bug in the caller.
    if !target.is_file() {
        return Err(Error::NotFound(path));
    }

    spawn_window(&app, &target)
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
///
/// `cwd` is the directory the arguments should be read relative to — the *calling*
/// shell's, not this process's. See `paths::absolute_within` for why they differ.
/// Resolution happens before the existence check, or a relative argument would be
/// tested against the wrong directory and silently dropped.
pub fn paths_from_argv<I: IntoIterator<Item = String>>(argv: I, cwd: &Path) -> Vec<PathBuf> {
    argv.into_iter()
        .skip(1)
        .filter(|arg| !arg.starts_with('-'))
        .map(|arg| paths::absolute_within(Path::new(&arg), cwd))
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

        let paths = paths_from_argv(
            vec![
                "/usr/local/bin/markling".to_string(),
                file.to_string_lossy().into_owned(),
            ],
            dir.path(),
        );

        assert_eq!(paths, vec![file]);
    }

    #[test]
    fn skips_flags() {
        // Without this, `markling --help notes.md` would try to open a file
        // called `--help`.
        let dir = TempDir::new("argv-flags");
        let file = dir.write("a.md", "");

        let paths = paths_from_argv(
            vec![
                "markling".to_string(),
                "--verbose".to_string(),
                "-v".to_string(),
                file.to_string_lossy().into_owned(),
            ],
            dir.path(),
        );

        assert_eq!(paths, vec![file]);
    }

    #[test]
    fn skips_paths_that_do_not_exist() {
        let paths = paths_from_argv(
            vec![
                "markling".to_string(),
                "/definitely/not/here.md".to_string(),
            ],
            Path::new("/"),
        );

        assert!(paths.is_empty());
    }

    #[test]
    fn an_argv_with_no_arguments_yields_nothing() {
        assert!(paths_from_argv(vec!["markling".to_string()], Path::new("/")).is_empty());
    }

    #[test]
    fn an_empty_argv_does_not_panic() {
        // `skip(1)` on an empty iterator is fine, but worth pinning: this runs on
        // every launch.
        assert!(paths_from_argv(Vec::<String>::new(), Path::new("/")).is_empty());
    }

    #[test]
    fn collects_several_files_in_order() {
        let dir = TempDir::new("argv-many");
        let a = dir.write("a.md", "");
        let b = dir.write("b.md", "");

        let paths = paths_from_argv(
            vec![
                "markling".to_string(),
                a.to_string_lossy().into_owned(),
                b.to_string_lossy().into_owned(),
            ],
            dir.path(),
        );

        assert_eq!(paths, vec![a, b]);
    }

    #[test]
    fn resolves_a_relative_argument_against_the_given_cwd() {
        // The whole point of threading cwd through: `markling notes.md` from a shell
        // reaches a running instance whose own cwd is elsewhere (usually `/`). Without
        // this the path fails the exists() filter and the file silently never opens.
        let dir = TempDir::new("argv-relative");
        let file = dir.write("notes.md", "");

        let paths = paths_from_argv(
            vec!["markling".to_string(), "notes.md".to_string()],
            dir.path(),
        );

        assert_eq!(paths, vec![file]);
    }

    #[test]
    fn resolves_a_relative_directory_argument() {
        // `markling docs` — the folder case, which is the primary CLI use.
        let dir = TempDir::new("argv-relative-dir");
        let sub = dir.mkdir("docs");
        dir.write("docs/a.md", "");

        let paths = paths_from_argv(
            vec!["markling".to_string(), "docs".to_string()],
            dir.path(),
        );

        assert_eq!(paths, vec![sub]);
    }

    #[test]
    fn resolves_dot_as_the_cwd_itself() {
        // `markling .` is how you open the directory you're standing in.
        let dir = TempDir::new("argv-dot");
        dir.write("a.md", "");

        let paths = paths_from_argv(vec!["markling".to_string(), ".".to_string()], dir.path());

        assert_eq!(paths.len(), 1);
        assert!(paths[0].is_dir(), "got {:?}", paths[0]);
    }

    #[test]
    fn a_relative_argument_is_not_resolved_against_the_process_cwd() {
        // The regression guard. A file that exists relative to the *test process* but
        // not relative to the supplied cwd must be rejected — otherwise this function
        // would still be silently reading the wrong directory.
        let real = TempDir::new("argv-wrong-base");
        real.write("unique-name-here.md", "");
        let elsewhere = TempDir::new("argv-elsewhere");

        let paths = paths_from_argv(
            vec!["markling".to_string(), "unique-name-here.md".to_string()],
            elsewhere.path(),
        );

        assert!(paths.is_empty(), "got {paths:?}");
    }

    #[test]
    fn an_absolute_argument_ignores_the_cwd() {
        let dir = TempDir::new("argv-absolute");
        let file = dir.write("a.md", "");
        let unrelated = TempDir::new("argv-unrelated");

        let paths = paths_from_argv(
            vec!["markling".to_string(), file.to_string_lossy().into_owned()],
            unrelated.path(),
        );

        assert_eq!(paths, vec![file]);
    }

    #[test]
    fn a_folder_window_is_wider_than_a_document_window() {        // A folder window carries the sidebar, which eats 15rem before the article
        // gets any width — so it opens at the main window's size instead.
        let (folder_w, folder_h) = window_size(true);
        let (file_w, file_h) = window_size(false);

        assert!(folder_w > file_w, "{folder_w} should exceed {file_w}");
        assert!(folder_h > file_h, "{folder_h} should exceed {file_h}");
    }

    #[test]
    fn every_window_size_clears_the_minimum() {
        // Both must exceed the 480x360 min_inner_size passed to the builder, or the
        // window would be born already clamped.
        for is_dir in [true, false] {
            let (w, h) = window_size(is_dir);
            assert!(w >= 480.0 && h >= 360.0, "is_dir={is_dir} gave {w}x{h}");
        }
    }

    #[test]
    fn a_second_launch_with_a_folder_opens_a_window() {
        // The headline behaviour: `markling docs` against a running app must open a
        // window for that folder rather than loading it into the existing one.
        let dir = TempDir::new("second-folder");
        let sub = dir.mkdir("docs");
        dir.write("docs/a.md", "");

        let decision = second_launch(
            vec!["markling".to_string(), "docs".to_string()],
            dir.path(),
        );

        assert_eq!(decision, SecondLaunch::OpenWindows(vec![sub]));
    }

    #[test]
    fn a_second_launch_with_no_arguments_focuses_what_is_open() {
        // A bare `markling` is "show me the app", not "give me an empty window".
        let dir = TempDir::new("second-bare");

        let decision = second_launch(vec!["markling".to_string()], dir.path());

        assert_eq!(decision, SecondLaunch::FocusExisting);
    }

    #[test]
    fn a_second_launch_ignoring_only_flags_focuses_rather_than_opening() {
        // `markling --whatever` names no path, so there is nothing to open. Falling
        // through to OpenWindows with an empty vec would spawn zero windows and look
        // like the command silently failed.
        let dir = TempDir::new("second-flags");

        let decision = second_launch(
            vec!["markling".to_string(), "--verbose".to_string()],
            dir.path(),
        );

        assert_eq!(decision, SecondLaunch::FocusExisting);
    }

    #[test]
    fn a_second_launch_with_a_missing_path_focuses_rather_than_opening() {
        // Nothing resolvable: better to surface the running app than open a window
        // that would show an error for a path the shell probably typo'd.
        let dir = TempDir::new("second-missing");

        let decision = second_launch(
            vec!["markling".to_string(), "ghost.md".to_string()],
            dir.path(),
        );

        assert_eq!(decision, SecondLaunch::FocusExisting);
    }

    #[test]
    fn a_second_launch_opens_a_window_per_path() {
        let dir = TempDir::new("second-many");
        let a = dir.write("a.md", "");
        let b = dir.write("b.md", "");

        let decision = second_launch(
            vec![
                "markling".to_string(),
                "a.md".to_string(),
                "b.md".to_string(),
            ],
            dir.path(),
        );

        assert_eq!(decision, SecondLaunch::OpenWindows(vec![a, b]));
    }

    #[test]
    fn cwd_from_argv_finds_an_absolute_value() {
        let argv = vec![
            "markling".to_string(),
            "--cwd=/w/notes".to_string(),
            ".".to_string(),
        ];

        assert_eq!(cwd_from_argv(argv.iter()), Some(PathBuf::from("/w/notes")));
    }

    #[test]
    fn cwd_from_argv_ignores_a_relative_or_empty_value() {
        // paths_from_argv needs an absolute base; joining two relative paths would
        // produce a location pointing at neither.
        for value in ["--cwd=relative/dir", "--cwd="] {
            let argv = vec!["markling".to_string(), value.to_string()];
            assert_eq!(cwd_from_argv(argv.iter()), None, "{value} should be ignored");
        }
    }

    #[test]
    fn cwd_from_argv_is_absent_when_not_passed() {
        let argv = vec!["markling".to_string(), "a.md".to_string()];

        assert_eq!(cwd_from_argv(argv.iter()), None);
    }

    #[test]
    fn cwd_from_argv_takes_the_last_of_several() {
        let argv = vec![
            "markling".to_string(),
            "--cwd=/first".to_string(),
            "--cwd=/second".to_string(),
        ];

        assert_eq!(cwd_from_argv(argv.iter()), Some(PathBuf::from("/second")));
    }

    #[test]
    fn the_cwd_flag_is_not_treated_as_a_path() {
        // It starts with `-`, so paths_from_argv's flag filter already drops it. Pinned
        // because a `--cwd` that leaked through would become a phantom root.
        let dir = TempDir::new("cwd-not-a-path");
        let file = dir.write("a.md", "");

        let paths = paths_from_argv(
            vec![
                "markling".to_string(),
                format!("--cwd={}", dir.path().display()),
                "a.md".to_string(),
            ],
            dir.path(),
        );

        assert_eq!(paths, vec![file]);
    }

    #[test]
    fn a_second_launch_prefers_the_cwd_flag_over_the_socket_cwd() {
        // The bug this flag exists for: `markling .` through a wrapper that uses `open`
        // makes the notifying process a LaunchServices child, so the socket reports `/`
        // and `.` resolved to the filesystem root — a window with no markdown in it.
        let dir = TempDir::new("second-cwd-flag");
        dir.write("a.md", "");

        let decision = second_launch(
            vec![
                "markling".to_string(),
                format!("--cwd={}", dir.path().display()),
                ".".to_string(),
            ],
            Path::new("/"),
        );

        match decision {
            SecondLaunch::OpenWindows(paths) => {
                assert_eq!(paths.len(), 1, "got {paths:?}");
                assert!(paths[0].is_dir(), "got {:?}", paths[0]);
                // Resolved under the stated directory, not at `/`.
                assert!(
                    paths[0].starts_with(dir.path()),
                    "{:?} should be under {:?}",
                    paths[0],
                    dir.path()
                );
            }
            other => panic!("expected windows, got {other:?}"),
        }
    }

    #[test]
    fn a_second_launch_falls_back_to_the_socket_cwd_without_the_flag()  {
        // Launched by a shell directly (not via `open`), the socket cwd is the real
        // one and must still work.
        let dir = TempDir::new("second-socket-cwd");
        let file = dir.write("a.md", "");

        let decision = second_launch(
            vec!["markling".to_string(), "a.md".to_string()],
            dir.path(),
        );

        assert_eq!(decision, SecondLaunch::OpenWindows(vec![file]));
    }

    #[test]
    fn a_second_launch_with_only_a_cwd_flag_focuses_rather_than_opening() {
        // `markling` through the wrapper always carries --cwd=, so a bare invocation
        // arrives as argv with the flag and no paths. That must still focus rather than
        // opening a window for the cwd itself.
        let dir = TempDir::new("second-cwd-only");

        let decision = second_launch(
            vec![
                "markling".to_string(),
                format!("--cwd={}", dir.path().display()),
            ],
            Path::new("/"),
        );

        assert_eq!(decision, SecondLaunch::FocusExisting);
    }

    #[test]
    fn a_traversal_relative_to_the_cwd_resolves() {
        // `markling ../sibling.md` is ordinary shell usage and must work.
        let dir = TempDir::new("argv-traversal");
        dir.write("top.md", "");
        let deep = dir.mkdir("guide");

        let paths = paths_from_argv(
            vec!["markling".to_string(), "../top.md".to_string()],
            &deep,
        );

        assert_eq!(paths.len(), 1, "got {paths:?}");
        assert!(paths[0].ends_with("top.md"), "got {:?}", paths[0]);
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
