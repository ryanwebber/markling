//! Opening a document in an external editor.
//!
//! Resolution order: `$EDITOR` → the persisted `editorCommand` setting → the OS
//! default handler.
//!
//! A platform caveat worth knowing: **GUI apps launched from Finder or the Dock
//! inherit no shell environment**, so `$EDITOR` is usually absent in practice and
//! this falls through to the OS default. It's only set when the app is launched
//! from a terminal. That's why the persisted setting exists — it's the only
//! reliable way to name a specific editor.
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
fn resolve(env_editor: Option<&str>, configured: Option<&str>) -> Editor {
    for candidate in [env_editor, configured] {
        let Some(value) = candidate else { continue };
        let parts = split_command(value);
        if !parts.is_empty() {
            return Editor::Command(parts);
        }
    }
    Editor::SystemDefault
}

/// Open a document for editing.
#[tauri::command(async)]
pub fn edit_document(app: tauri::AppHandle, path: String) -> Result<()> {
    let target = paths::from_wire(&path);
    if !target.is_file() {
        return Err(Error::NotFound(path));
    }

    let settings = crate::settings::read_settings(app)?;
    let env_editor = std::env::var("EDITOR").ok();

    let editor = resolve(
        env_editor.as_deref().filter(|s| !s.trim().is_empty()),
        settings.editor_command.as_deref().filter(|s| !s.trim().is_empty()),
    );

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
    fn prefers_the_environment_over_the_setting() {
        // $EDITOR is the user's stated intent for the whole machine; a stored
        // setting is a fallback for GUI launches where it isn't visible.
        assert_eq!(
            resolve(Some("vim"), Some("code -w")),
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
    fn a_whitespace_only_setting_falls_through() {
        // Otherwise we'd try to spawn a program with an empty name.
        assert_eq!(resolve(None, Some("   ")), Editor::SystemDefault);
    }

    #[test]
    fn a_whitespace_only_env_falls_through_to_the_setting() {
        assert_eq!(
            resolve(Some("  "), Some("code")),
            Editor::Command(vec!["code".into()])
        );
    }
}
