//! Opening a document in an external editor.
//!
//! Resolution order: the persisted `editorCommand` setting → `$EDITOR` → the OS
//! default handler.
//!
//! The setting comes **first** because it's the more specific signal — it was typed into
//! this app's own settings file, whereas `$EDITOR` is a machine-wide default set once for
//! terminal tools. It's also what makes the setting reliable: with `$EDITOR` first, anyone
//! who has one exported would set `editorCommand`, see no change, and have nothing to
//! explain why.
//!
//! A platform caveat worth knowing: **GUI apps launched from Finder or the Dock
//! inherit no shell environment**, so `$EDITOR` is usually absent in practice and
//! this falls through to the OS default. It's only set when the app is launched
//! from a terminal. That's why the persisted setting exists — it's the only
//! reliable way to name a specific editor.
//!
//! The OS fallback is a last resort that often can't work: markling registers
//! itself as a `.md` handler, so handing a markdown file to the system default may
//! just reopen it here. `editor_available` reports whether either of the two
//! *named* legs resolved, and the UI hides its edit affordance when neither did —
//! better than a button that silently does nothing.
//!
//! Uses `std::process::Command` rather than a shell plugin: spawning one process
//! needs no extra dependency, and going through a shell would mean quoting user
//! input into a command line, which is an injection surface we don't need.

use crate::error::{Error, Result};
use crate::paths;

/// How a document should be opened, once resolved.
#[derive(Debug, PartialEq, Eq)]
enum Editor {
    /// A command line: program plus arguments, already split.
    Command(Vec<String>),
    /// Hand it to the OS.
    SystemDefault,
}

/// Split a configured editor command into program and arguments.
///
/// Supports simple double-quoting so a program path containing spaces works
/// (`"/Applications/My Editor.app/.../bin" -w`). Deliberately not a full shell
/// parser: no globbing, no variable expansion, no pipes — this spawns one process
/// directly, so shell metacharacters would be misleading rather than useful.
fn split_command(input: &str) -> Vec<String> {
    let mut parts = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;

    for ch in input.chars() {
        match ch {
            '"' => in_quotes = !in_quotes,
            c if c.is_whitespace() && !in_quotes => {
                if !current.is_empty() {
                    parts.push(std::mem::take(&mut current));
                }
            }
            c => current.push(c),
        }
    }

    if !current.is_empty() {
        parts.push(current);
    }
    parts
}

/// Decide how to open a document, given the environment and settings.
///
/// Pure so the precedence rules are testable without spawning anything.
///
/// **The setting wins over `$EDITOR`.** It's the more specific signal: `$EDITOR` is a
/// machine-wide default a user set once for terminal tools, while `editorCommand` was typed
/// into *this app's* settings file for exactly this purpose. If the two disagree, the one
/// naming markling is the one meant for markling.
///
/// It also makes the setting *useful*. With `$EDITOR` first, a user who has one exported —
/// which every terminal-launched run inherits — could set `editorCommand` and see no effect,
/// with nothing to explain why.
fn resolve(env_editor: Option<&str>, configured: Option<&str>) -> Editor {
    for candidate in [configured, env_editor] {
        let Some(value) = candidate else { continue };
        let parts = split_command(value);
        if !parts.is_empty() {
            return Editor::Command(parts);
        }
    }
    Editor::SystemDefault
}

/// Resolve the editor from the live environment and the persisted settings.
///
/// Shared by `edit_document` and `editor_available` so the button's presence and
/// the action behind it can't disagree — the UI hides the button exactly when this
/// returns `SystemDefault`.
///
/// Settings are re-read per call rather than cached, so hand-editing `editorCommand`
/// takes effect on the next ⌘E without a restart. One caveat: the frontend reads
/// `editor_available` once at boot, so *the button's visibility* still lags a hand-edit
/// until relaunch. `settings.json` isn't watched — worth doing if that becomes annoying,
/// but the action itself is already live.
fn resolve_for(app: tauri::AppHandle) -> Result<Editor> {
    let settings = crate::settings::read_settings(app)?;
    let env_editor = std::env::var("EDITOR").ok();

    Ok(resolve(
        env_editor.as_deref().filter(|s| !s.trim().is_empty()),
        settings.editor_command.as_deref().filter(|s| !s.trim().is_empty()),
    ))
}

/// Whether a named editor is configured.
///
/// False means resolution would fall through to the OS default handler — which,
/// for a `.md` file, is very often *this app*: `tauri.conf.json` registers markling
/// as a handler for markdown, and Launch Services offers no guarantee that the
/// default for a file type is something that can edit it. Handing the document to
/// the OS would then reopen it in the viewer the user is already looking at, so the
/// UI hides the edit affordance rather than offering an action that does nothing.
///
/// Only `editorCommand` and `$EDITOR` name a real editor, so only those count.
#[tauri::command(async)]
pub fn editor_available(app: tauri::AppHandle) -> Result<bool> {
    Ok(matches!(resolve_for(app)?, Editor::Command(_)))
}

/// Open a document for editing.
#[tauri::command(async)]
pub fn edit_document(app: tauri::AppHandle, path: String) -> Result<()> {
    let target = paths::from_wire(&path);
    if !target.is_file() {
        return Err(Error::NotFound(path));
    }

    let editor = resolve_for(app)?;
    let wire = paths::wire(&target);

    match editor {
        Editor::SystemDefault => tauri_plugin_opener::open_path(wire, None::<&str>)
            .map_err(|e| Error::Io(format!("could not open editor: {e}"))),

        Editor::Command(parts) => {
            let (program, args) = parts.split_first().expect("non-empty by construction");

            std::process::Command::new(program)
                .args(args)
                .arg(&wire)
                // Detach: a terminal editor would otherwise hold the app's stdio,
                // and we don't wait for it either way.
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .map(|_| ())
                .map_err(|e| {
                    Error::Io(format!("could not launch editor '{program}': {e}"))
                })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefers_the_setting_over_the_environment() {
        // The setting is the more specific signal: it was typed into *this app's* settings
        // file, while `$EDITOR` is a machine-wide default for terminal tools. It also has to
        // win for the setting to be useful at all — otherwise anyone with `$EDITOR`
        // exported would configure `editorCommand` and see nothing change.
        assert_eq!(
            resolve(Some("vim"), Some("code -w")),
            Editor::Command(vec!["code".into(), "-w".into()])
        );
    }

    #[test]
    fn falls_back_to_the_environment() {
        // With no setting, `$EDITOR` is still honoured — the common case for a run
        // launched from a terminal.
        assert_eq!(
            resolve(Some("vim"), None),
            Editor::Command(vec!["vim".into()])
        );
    }

    #[test]
    fn falls_back_to_the_configured_command() {
        assert_eq!(
            resolve(None, Some("code -w")),
            Editor::Command(vec!["code".into(), "-w".into()])
        );
    }

    #[test]
    fn falls_back_to_the_system_default() {
        // The common case on macOS: a Finder launch has no $EDITOR and the user
        // hasn't configured one.
        assert_eq!(resolve(None, None), Editor::SystemDefault);
    }

    #[test]
    fn splits_arguments() {
        assert_eq!(
            split_command("code -w --new-window"),
            vec!["code", "-w", "--new-window"]
        );
    }

    #[test]
    fn keeps_quoted_paths_together() {
        // An editor installed under a path with spaces is common enough on macOS
        // that splitting on whitespace alone would break it.
        assert_eq!(
            split_command(r#""/Applications/My Editor/bin/edit" -w"#),
            vec!["/Applications/My Editor/bin/edit", "-w"]
        );
    }

    #[test]
    fn collapses_extra_whitespace() {
        assert_eq!(split_command("  code   -w  "), vec!["code", "-w"]);
    }

    #[test]
    fn an_empty_command_is_not_a_command() {
        assert!(split_command("").is_empty());
        assert!(split_command("   ").is_empty());
    }

    #[test]
    fn a_whitespace_only_setting_falls_through_to_the_environment() {
        // Otherwise we'd try to spawn a program with an empty name. A blank setting must
        // behave as *unset* rather than as "no editor", so `$EDITOR` still gets its turn.
        assert_eq!(
            resolve(Some("vim"), Some("   ")),
            Editor::Command(vec!["vim".into()])
        );
    }

    #[test]
    fn a_whitespace_only_setting_with_no_environment_falls_through() {
        assert_eq!(resolve(None, Some("   ")), Editor::SystemDefault);
    }

    #[test]
    fn a_whitespace_only_env_falls_through_to_the_setting() {
        assert_eq!(
            resolve(Some("  "), Some("code")),
            Editor::Command(vec!["code".into()])
        );
    }

    /// `editor_available` is `resolve` plus this predicate; asserted here because it
    /// needs an AppHandle and the precedence rules don't.
    fn available(env_editor: Option<&str>, configured: Option<&str>) -> bool {
        matches!(resolve(env_editor, configured), Editor::Command(_))
    }

    #[test]
    fn the_system_default_does_not_count_as_an_available_editor() {
        // The whole point of the flag: with nothing named, opening the file would ask
        // the OS for the default `.md` handler, which may well be markling itself.
        // The UI hides the button on this, so it must not read as available.
        assert!(!available(None, None));
    }

    #[test]
    fn either_named_leg_counts_as_available() {
        assert!(available(Some("vim"), None));
        assert!(available(None, Some("code -w")));
    }

    #[test]
    fn a_blank_configuration_is_not_available() {
        // Whitespace resolves to SystemDefault, so it must report unavailable too —
        // otherwise the button shows for a setting that names no program.
        assert!(!available(Some("  "), Some("   ")));
    }
}
