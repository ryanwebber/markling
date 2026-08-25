//! Native menu bar: structure, accelerators, and enablement.
//!
//! The menu is a **third surface onto the command registry**, not a parallel
//! implementation. Rust owns the menu tree because that's where the OS API is; JS owns
//! what every item *means*, because that's where the state is. So this module knows the
//! shape of the menu and nothing about what the items do — clicking one emits an event
//! carrying a command id, and the frontend runs it through the same registry the palette
//! and the toolbar use.
//!
//! ## Accelerators, and a trap worth knowing
//!
//! `MenuItem::with_id` takes the accelerator as a string and parses it with
//! `.parse().ok()` — so **a malformed accelerator is silently discarded**. The item still
//! appears, still works when clicked, and simply shows no keybinding. Nothing warns you.
//!
//! Our own bindings are declared in `mod+o` form (see `commands.ts`), and `mod` is *not*
//! valid muda syntax: the accepted modifier tokens are `Cmd`/`Command`/`Super`, `Ctrl`/
//! `Control`, `Alt`/`Option`, `Shift`, and `CmdOrCtrl`. So the strings here are written in
//! muda's syntax directly, and `accelerator_is_valid` gives the test suite a way to prove
//! every one of them parses. Without that test this whole feature degrades invisibly.
//!
//! `CmdOrCtrl` is used throughout rather than `Cmd`: it resolves to ⌘ on macOS and Ctrl
//! elsewhere, so one declaration is correct on both and matches how `mod` already behaves
//! on the JS side.
//!
//! ## Enablement
//!
//! Back, Forward, and the document actions have to grey out when they don't apply — a menu
//! listing actions that do nothing is worse than one that shows them disabled. But the
//! predicates live in JS, so `set_menu_enabled` lets the frontend push the answer over IPC
//! whenever it changes. That keeps the "Rust is a stateless service layer" invariant: this
//! module holds handles to menu items, not knowledge of when they apply.

use std::collections::HashMap;
use std::sync::Mutex;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{Emitter, Manager};

use crate::error::{Error, Result};

/// Event carrying a chosen command id to the focused window.
pub const EVENT_MENU_COMMAND: &str = "markling://menu-command";

/// A menu entry that maps to a frontend command.
///
/// `id` is the command id from `COMMAND_IDS` in `state/app-commands.ts`. The two must
/// agree or the item does nothing when clicked — there's a test asserting every id here
/// exists there.
struct Entry {
    id: &'static str,
    label: &'static str,
    accelerator: Option<&'static str>,
}

const fn item(id: &'static str, label: &'static str, accelerator: &'static str) -> Entry {
    Entry {
        id,
        label,
        accelerator: Some(accelerator),
    }
}

const fn plain(id: &'static str, label: &'static str) -> Entry {
    Entry {
        id,
        label,
        accelerator: None,
    }
}

/// File menu.
///
/// Opening is the app's primary verb, so it leads. The document actions follow after a
/// separator because they act on what's already open rather than opening something.
const FILE_ITEMS: &[Entry] = &[
    item("file.open", "Open File…", "CmdOrCtrl+O"),
    item("file.openFolder", "Open Folder…", "CmdOrCtrl+Shift+O"),
];

const FILE_DOCUMENT_ITEMS: &[Entry] = &[
    item("document.edit", "Open in Editor", "CmdOrCtrl+E"),
    item("path.revealActive", "Reveal in Finder", "CmdOrCtrl+Shift+R"),
];

/// Go menu — everything that moves you somewhere.
///
/// `Cmd+[` / `Cmd+]` for history is the browser convention on macOS, which is what a
/// reader will already have in their fingers.
const GO_ITEMS: &[Entry] = &[
    item("nav.back", "Back", "CmdOrCtrl+["),
    item("nav.forward", "Forward", "CmdOrCtrl+]"),
];

const GO_JUMP_ITEMS: &[Entry] = &[
    item("view.quickOpen", "Jump to File…", "CmdOrCtrl+J"),
    item("view.outline", "Jump to Section…", "CmdOrCtrl+Shift+J"),
];

/// View menu — what's visible, rather than where you are.
const VIEW_ITEMS: &[Entry] = &[
    item("view.toggleSidebar", "Toggle Sidebar", "CmdOrCtrl+\\"),
    item("view.find", "Find in Document…", "CmdOrCtrl+F"),
];

/// Zoom, in the order every other app puts it: in, out, then back to normal.
///
/// The accelerators are `+`/`-`/`0`, and `+` is the one worth explaining. muda parses `+`
/// as a *key* here (it splits on the last `+`, so `CmdOrCtrl++` is unambiguous), and macOS
/// renders it as ⌘+ — which is what users look for. The JS side declares the same command
/// as `mod+=`, because that's the unshifted key an event actually reports; `bindingOfEvent`
/// folds `+` back onto `=` so both keystrokes work. The two spellings are deliberate, and
/// `accelerators_agree_with_bindings` in `app-commands.test.ts` knows about the pair.
const VIEW_ZOOM_ITEMS: &[Entry] = &[
    item("view.zoomIn", "Zoom In", "CmdOrCtrl++"),
    item("view.zoomOut", "Zoom Out", "CmdOrCtrl+-"),
    item("view.zoomReset", "Actual Size", "CmdOrCtrl+0"),
];

const VIEW_THEME_ITEMS: &[Entry] = &[
    plain("theme.editStylesheet", "Edit Custom CSS"),
    plain("plugins.reveal", "Open Plugins Folder"),
];

/// Every entry in the menu.
///
/// Test-only: the tests below use it to assert the ids are unique and namespaced. The
/// menu itself is built by walking the groups directly in `install`.
#[cfg(test)]
fn all_entry_ids() -> Vec<&'static str> {
    [
        FILE_ITEMS,
        FILE_DOCUMENT_ITEMS,
        GO_ITEMS,
        GO_JUMP_ITEMS,
        VIEW_ITEMS,
        VIEW_ZOOM_ITEMS,
        VIEW_THEME_ITEMS,
    ]
    .iter()
    .flat_map(|group| group.iter().map(|entry| entry.id))
    .collect()
}

/// Every accelerator declared above, for the validity test.
#[cfg(test)]
fn all_accelerators() -> Vec<&'static str> {
    [
        FILE_ITEMS,
        FILE_DOCUMENT_ITEMS,
        GO_ITEMS,
        GO_JUMP_ITEMS,
        VIEW_ITEMS,
        VIEW_ZOOM_ITEMS,
        VIEW_THEME_ITEMS,
    ]
    .iter()
    .flat_map(|group| group.iter().filter_map(|entry| entry.accelerator))
    .collect()
}

/// Live handles to the items whose enabled state the frontend controls.
///
/// Held so `set_menu_enabled` can toggle one item without rebuilding the menu —
/// rebuilding flickers on macOS and loses any open submenu.
#[derive(Default)]
pub struct MenuItems {
    items: Mutex<HashMap<String, MenuItem<tauri::Wry>>>,
}

impl MenuItems {
    pub fn new() -> Self {
        Self::default()
    }

    fn insert(&self, id: &str, item: MenuItem<tauri::Wry>) {
        if let Ok(mut items) = self.items.lock() {
            items.insert(id.to_owned(), item);
        }
    }

    fn set_enabled(&self, id: &str, enabled: bool) -> Result<()> {
        let items = self
            .items
            .lock()
            .map_err(|_| Error::Io("menu state poisoned".into()))?;

        let Some(item) = items.get(id) else {
            // An unknown id is a frontend/Rust mismatch rather than a user error. Ignored
            // rather than failed: a command that isn't in the menu still works everywhere
            // else, and failing here would break the whole sync batch for one stale id.
            return Ok(());
        };

        item.set_enabled(enabled)
            .map_err(|e| Error::Io(format!("could not update menu item {id}: {e}")))
    }
}

/// Build and install the menu bar.
///
/// Called once during setup. The predefined items are Tauri's own — worth using rather
/// than hand-rolling, because they carry correct localisation and platform behaviour.
///
/// **The Edit menu is not optional on macOS.** Without a real Edit submenu containing the
/// predefined copy/paste items, ⌘C and ⌘V do nothing at all in a webview — the OS routes
/// those through the menu, so an app without one has no clipboard.
pub fn install(app: &tauri::AppHandle) -> Result<()> {
    let state = app.state::<MenuItems>();

    let menu = Menu::new(app).map_err(menu_error)?;

    // App menu. `Settings…` is a placeholder for a future settings UI; it's absent rather
    // than present-and-dead, since a menu item that does nothing is a bug report.
    let app_menu = Submenu::new(app, "markling", true).map_err(menu_error)?;
    app_menu
        .append_items(&[
            &PredefinedMenuItem::about(app, None, None).map_err(menu_error)?,
            &PredefinedMenuItem::separator(app).map_err(menu_error)?,
            &PredefinedMenuItem::services(app, None).map_err(menu_error)?,
            &PredefinedMenuItem::separator(app).map_err(menu_error)?,
            &PredefinedMenuItem::hide(app, None).map_err(menu_error)?,
            &PredefinedMenuItem::hide_others(app, None).map_err(menu_error)?,
            &PredefinedMenuItem::show_all(app, None).map_err(menu_error)?,
            &PredefinedMenuItem::separator(app).map_err(menu_error)?,
            &PredefinedMenuItem::quit(app, None).map_err(menu_error)?,
        ])
        .map_err(menu_error)?;

    let file = Submenu::new(app, "File", true).map_err(menu_error)?;
    append_entries(app, &file, FILE_ITEMS, &state)?;
    file.append(&PredefinedMenuItem::separator(app).map_err(menu_error)?)
        .map_err(menu_error)?;
    append_entries(app, &file, FILE_DOCUMENT_ITEMS, &state)?;
    file.append(&PredefinedMenuItem::separator(app).map_err(menu_error)?)
        .map_err(menu_error)?;
    file.append(&PredefinedMenuItem::close_window(app, None).map_err(menu_error)?)
        .map_err(menu_error)?;

    // Edit: entirely predefined. See the note on `install` — this is what makes the
    // clipboard work at all.
    let edit = Submenu::new(app, "Edit", true).map_err(menu_error)?;
    edit.append_items(&[
        &PredefinedMenuItem::undo(app, None).map_err(menu_error)?,
        &PredefinedMenuItem::redo(app, None).map_err(menu_error)?,
        &PredefinedMenuItem::separator(app).map_err(menu_error)?,
        &PredefinedMenuItem::cut(app, None).map_err(menu_error)?,
        &PredefinedMenuItem::copy(app, None).map_err(menu_error)?,
        &PredefinedMenuItem::paste(app, None).map_err(menu_error)?,
        &PredefinedMenuItem::select_all(app, None).map_err(menu_error)?,
    ])
    .map_err(menu_error)?;

    let go = Submenu::new(app, "Go", true).map_err(menu_error)?;
    append_entries(app, &go, GO_ITEMS, &state)?;
    go.append(&PredefinedMenuItem::separator(app).map_err(menu_error)?)
        .map_err(menu_error)?;
    append_entries(app, &go, GO_JUMP_ITEMS, &state)?;

    let view = Submenu::new(app, "View", true).map_err(menu_error)?;
    append_entries(app, &view, VIEW_ITEMS, &state)?;
    view.append(&PredefinedMenuItem::separator(app).map_err(menu_error)?)
        .map_err(menu_error)?;
    append_entries(app, &view, VIEW_ZOOM_ITEMS, &state)?;
    view.append(&PredefinedMenuItem::separator(app).map_err(menu_error)?)
        .map_err(menu_error)?;
    append_entries(app, &view, VIEW_THEME_ITEMS, &state)?;

    let window = Submenu::new(app, "Window", true).map_err(menu_error)?;
    window
        .append_items(&[
            &PredefinedMenuItem::minimize(app, None).map_err(menu_error)?,
            &PredefinedMenuItem::maximize(app, None).map_err(menu_error)?,
            &PredefinedMenuItem::separator(app).map_err(menu_error)?,
            &PredefinedMenuItem::fullscreen(app, None).map_err(menu_error)?,
        ])
        .map_err(menu_error)?;

    menu.append_items(&[&app_menu, &file, &edit, &go, &view, &window])
        .map_err(menu_error)?;

    app.set_menu(menu).map_err(menu_error)?;
    Ok(())
}

/// Add a group of command-backed items to a submenu, recording their handles.
fn append_entries(
    app: &tauri::AppHandle,
    submenu: &Submenu<tauri::Wry>,
    entries: &[Entry],
    state: &MenuItems,
) -> Result<()> {
    for entry in entries {
        // Starts enabled. The frontend pushes real enablement immediately after boot, and
        // a briefly-enabled item that does nothing beats a permanently disabled one if
        // that sync were ever to fail.
        let built = MenuItem::with_id(app, entry.id, entry.label, true, entry.accelerator)
            .map_err(menu_error)?;

        submenu.append(&built).map_err(menu_error)?;
        state.insert(entry.id, built);
    }
    Ok(())
}

fn menu_error(err: tauri::Error) -> Error {
    Error::Io(format!("could not build the menu: {err}"))
}

/// Route a menu selection to the focused window.
///
/// Per-window rather than broadcast: a document window opened from an outside-root link
/// has its own session, so a broadcast `Back` would navigate every window at once.
///
/// Falls back to the main window when nothing is focused — which happens when the menu is
/// opened with no window active, and where doing nothing would look broken.
pub fn handle_event(app: &tauri::AppHandle, id: &str) {
    let target = app
        .webview_windows()
        .into_iter()
        .find(|(_, window)| window.is_focused().unwrap_or(false))
        .map(|(_, window)| window)
        .or_else(|| app.get_webview_window("main"));

    if let Some(window) = target {
        let _ = window.emit(EVENT_MENU_COMMAND, id);
    }
}

/// Enable or disable a menu item, from the frontend.
///
/// The frontend owns every `enabled` predicate (see `state/commands.ts`), so this is how
/// that knowledge reaches the menu. Batched as a map so one state change costs one IPC
/// round-trip rather than one per item.
#[tauri::command(async)]
pub fn set_menu_enabled(
    items: tauri::State<'_, MenuItems>,
    enabled: HashMap<String, bool>,
) -> Result<()> {
    for (id, value) in enabled {
        items.set_enabled(&id, value)?;
    }
    Ok(())
}

/// Whether a string parses as a menu accelerator.
///
/// Exists because `MenuItem::with_id` swallows a parse failure: the item appears with no
/// keybinding shown and nothing reports why. This is what lets a test prove every
/// accelerator we declare is real.
///
/// Reimplements muda's grammar rather than calling its parser, because Tauri re-exports
/// only `MenuId` from `muda` — reaching the real `Accelerator` type would mean taking
/// `muda` as a direct dependency, pinned to whatever version Tauri happens to use, for one
/// test helper. The grammar is small and stable: `Modifier+…+Key`, with the modifier set
/// below taken from `muda::accelerator::parse_modifier`.
///
/// The split mirrors `muda::accelerator::split_key_and_modifiers`, which uses `rfind('+')`
/// rather than splitting on every `+`. That matters for exactly one accelerator we declare:
/// `CmdOrCtrl++`, where the key *is* `+`. Splitting naively yields an empty final segment
/// and rejects a perfectly valid string — which would fail this test for the zoom-in item
/// while the item itself worked fine.
///
/// The risk of a reimplementation drifting is real but bounded in the safe direction: if
/// muda ever accepts *more* than this, a valid accelerator is wrongly rejected and the
/// test fails loudly. The failure mode is a false alarm, not a silent pass.
#[cfg(test)]
fn accelerator_is_valid(accelerator: &str) -> bool {
    let accelerator = accelerator.trim();

    // The key is whatever follows the last `+`. When that's empty the key is `+` itself,
    // and the trailing separator belongs to the key rather than the modifier list.
    let Some(position) = accelerator.rfind('+') else {
        // No modifier at all. Legal muda, but not something this app should declare: an
        // unmodified accelerator steals the key from the document.
        return false;
    };

    let (modifiers, key) = if accelerator[position + 1..].trim().is_empty() {
        (accelerator[..position].trim_end_matches('+'), "+")
    } else {
        (&accelerator[..position], &accelerator[position + 1..])
    };

    if key.trim().is_empty() {
        return false;
    }
    if modifiers.is_empty() {
        return false;
    }

    modifiers.split('+').all(is_modifier)
}

/// The modifier tokens muda accepts, case-insensitively.
#[cfg(test)]
fn is_modifier(token: &str) -> bool {
    matches!(
        token.trim().to_uppercase().as_str(),
        "OPTION"
            | "ALT"
            | "CONTROL"
            | "CTRL"
            | "COMMAND"
            | "CMD"
            | "SUPER"
            | "SHIFT"
            | "COMMANDORCONTROL"
            | "COMMANDORCTRL"
            | "CMDORCTRL"
            | "CMDORCONTROL"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_accelerator_parses() {
        // The trap this guards: `MenuItem::with_id` parses with `.parse().ok()`, so a
        // malformed accelerator is *silently discarded*. The item still works when
        // clicked; it just shows no keybinding, which is the whole feature failing
        // invisibly.
        //
        // `mod+o` — our own binding syntax — is exactly such a string: `mod` is not a
        // muda modifier. This test is what stops that form leaking in here.
        for accelerator in all_accelerators() {
            assert!(
                accelerator_is_valid(accelerator),
                "{accelerator:?} does not parse, so its keybinding would not be shown"
            );
        }
    }

    #[test]
    fn our_own_binding_syntax_is_rejected() {
        // Proves the test above can actually fail. If `mod+o` parsed, every accelerator
        // would "pass" regardless of syntax and the guard would be worthless.
        assert!(!accelerator_is_valid("mod+o"));
    }

    #[test]
    fn plus_as_a_key_is_accepted() {
        // `CmdOrCtrl++` is the zoom-in accelerator, and the case that makes the split
        // subtle: muda uses `rfind('+')`, so the last `+` is the key rather than a
        // separator with nothing after it. A naive `split('+')` rejects this.
        assert!(accelerator_is_valid("CmdOrCtrl++"));
    }

    #[test]
    fn a_bare_key_with_no_modifier_is_rejected() {
        // Guards the `+`-as-key branch from over-accepting. `+` alone parses in muda as an
        // unmodified accelerator, which is legal there but not something this app may
        // declare — it would steal the key from the document.
        assert!(!accelerator_is_valid("+"));
        assert!(!accelerator_is_valid("-"));
    }

    #[test]
    fn a_trailing_separator_reads_as_the_plus_key() {
        // Matching muda rather than being stricter than it: `CmdOrCtrl+` splits to an
        // empty key, which muda then reads as `+` itself. Asserted so this helper is
        // known to agree with the parser it stands in for, rather than merely being
        // conservative — a helper that disagreed in *either* direction would make the
        // accelerator test report something untrue.
        assert!(accelerator_is_valid("CmdOrCtrl+"));
    }

    #[test]
    fn accelerators_use_the_cross_platform_modifier() {
        // `Cmd+O` shows correctly on macOS and silently means the Windows key elsewhere.
        // `CmdOrCtrl` resolves per platform, which is what makes one declaration right on
        // both — and matches how `mod` already behaves on the JS side.
        for accelerator in all_accelerators() {
            assert!(
                !accelerator.contains("Cmd+") || accelerator.contains("CmdOrCtrl"),
                "{accelerator:?} hardcodes Cmd; use CmdOrCtrl"
            );
        }
    }

    #[test]
    fn no_accelerator_is_used_twice() {
        // Two items sharing a keybinding is a silent conflict: the OS picks one and the
        // other never fires from the keyboard.
        let mut seen = all_accelerators();
        let before = seen.len();
        seen.sort_unstable();
        seen.dedup();

        assert_eq!(seen.len(), before, "duplicate accelerator");
    }

    #[test]
    fn no_command_id_is_used_twice() {
        // A duplicated id would give two menu items the same handle slot, so enablement
        // would apply to whichever was inserted last.
        let mut ids = all_entry_ids();
        let before = ids.len();
        ids.sort_unstable();
        ids.dedup();

        assert_eq!(ids.len(), before, "duplicate command id in the menu");
    }

    #[test]
    fn every_item_has_a_label_and_an_id() {
        for group in [
            FILE_ITEMS,
            FILE_DOCUMENT_ITEMS,
            GO_ITEMS,
            GO_JUMP_ITEMS,
            VIEW_ITEMS,
            VIEW_ZOOM_ITEMS,
            VIEW_THEME_ITEMS,
        ] {
            for entry in group {
                assert!(!entry.id.is_empty());
                assert!(!entry.label.is_empty());
            }
        }
    }

    #[test]
    fn command_ids_are_namespaced() {
        // They're shared with `COMMAND_IDS` in app-commands.ts, which uses `area.verb`.
        // A bare id here would be a sign the two sides had drifted.
        for id in all_entry_ids() {
            assert!(id.contains('.'), "{id} is not namespaced");
        }
    }
}
