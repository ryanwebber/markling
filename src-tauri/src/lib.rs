//! markling — a minimal markdown viewer.
//!
//! Rust is a **stateless service layer**. JS owns all session state: what's
//! open, what's active, what's expanded. The only mutable state here is the
//! watcher handle, and it's a pure function of what JS last asked us to watch.
//!
//! Adding a feature should not require adding state here. If it seems to, the
//! state probably belongs in the frontend store instead.

mod document;
mod editor;
mod error;
mod launch;
mod menu;
mod links;
mod paths;
mod plugins;
mod settings;
mod stylesheet;
mod watcher;
mod workspace;

#[cfg(test)]
mod testing;

use tauri::Manager;

/// Event names. Mirrored in `src/bridge/events.ts` — changes must be made in
/// both places. Prefixed to avoid collision with Tauri's own `tauri://` events.
pub const EVENT_DOCUMENT_CHANGED: &str = "markling://document-changed";
pub const EVENT_DOCUMENT_REMOVED: &str = "markling://document-removed";
pub const EVENT_FOLDER_CHANGED: &str = "markling://folder-changed";
pub const EVENT_STYLESHEET_CHANGED: &str = "markling://stylesheet-changed";
pub const EVENT_OPEN_REQUESTED: &str = "markling://open-requested";

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default();

    // Must be registered before anything else so the second process exits fast,
    // handing its argv to the instance that's already running.
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            let queue = app.state::<launch::LaunchQueue>();
            queue.submit(app, launch::paths_from_argv(argv));

            // A second launch should surface the window that will show the file.
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_focus();
            }
        }));
    }

    builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(watcher::WatchManager::new())
        .manage(menu::MenuItems::new())
        .manage(launch::LaunchQueue::new())
        // The traversal seam. Replacing `WalkdirScanner` with a sidecar-backed
        // scanner is this one line — see `workspace.rs`.
        .manage(Box::new(workspace::WalkdirScanner) as Box<dyn workspace::FolderScanner>)
        .on_menu_event(|app, event| menu::handle_event(app, event.id().as_ref()))
        .setup(|app| {
            // The native menu bar. Installed here rather than in the builder because it
            // needs the AppHandle, and before the launch queue drains so the menu exists
            // from the first painted frame.
            if let Err(err) = menu::install(app.handle()) {
                // A missing menu is a degraded app, not a broken one: every verb is still
                // reachable by shortcut and from the palette.
                eprintln!("[markling] could not install the menu: {err}");
            }

            // Files named on the command line at first launch.
            let argv: Vec<String> = std::env::args().collect();
            let initial = launch::paths_from_argv(argv);
            if !initial.is_empty() {
                app.state::<launch::LaunchQueue>()
                    .submit(app.handle(), initial);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            document::read_document,
            document::read_head,
            workspace::read_folder,
            workspace::classify_paths,
            links::resolve_relative,
            watcher::watch,
            stylesheet::user_stylesheet,
            stylesheet::edit_user_stylesheet,
            stylesheet::list_themes,
            stylesheet::read_theme,
            plugins::list_plugins,
            plugins::read_plugin,
            plugins::reveal_plugins_dir,
            editor::edit_document,
            editor::editor_available,
            settings::read_settings,
            settings::write_settings,
            menu::set_menu_enabled,
            launch::take_launch_paths,
            launch::open_in_new_window,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            match event {
                // macOS "Open With" / dock drops. This can fire before the webview
                // is listening, which is exactly what LaunchQueue exists for.
                tauri::RunEvent::Opened { urls } => {
                    let files: Vec<std::path::PathBuf> = urls
                        .iter()
                        .filter_map(|url| url.to_file_path().ok())
                        .collect();
                    app.state::<launch::LaunchQueue>().submit(app, files);
                }
                // Release a closed window's watches. Without this its debouncer
                // and OS handles would outlive it for the rest of the session.
                tauri::RunEvent::WindowEvent {
                    label,
                    event: tauri::WindowEvent::Destroyed,
                    ..
                } => {
                    app.state::<watcher::WatchManager>().forget(&label);
                }
                _ => {}
            }
        });
}
