//! Preferences, persisted as `settings.json` in the app config dir.
//!
//! Preferences only — the open-file session is deliberately *not* persisted.
//!
//! Reads are lenient by design: a hand-edited file with a typo, a partial write
//! from a crash, or a field added by a newer version must all degrade to defaults
//! rather than preventing the app from starting. Nothing here is important enough
//! to fail a launch over.

use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tauri::Manager;

use crate::error::{Error, Result};

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    /// Filename of the active theme in the themes dir, or None for no theme.
    pub theme: Option<String>,
    /// Command to open a document for editing. Falls back to `$EDITOR`, then the
    /// OS default handler.
    pub editor_command: Option<String>,
}

pub fn path(app: &tauri::AppHandle) -> Result<PathBuf> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|_| Error::NoConfigDir)?;
    Ok(dir.join("settings.json"))
}

/// Read settings, falling back to defaults for anything unreadable.
///
/// `serde(default)` on the struct means missing fields are filled in, so a file
/// written by an older version still loads.
#[tauri::command]
pub fn read_settings(app: tauri::AppHandle) -> Result<Settings> {
    let file = path(&app)?;

    let Ok(text) = std::fs::read_to_string(&file) else {
        // Absent or unreadable — first launch, most likely.
        return Ok(Settings::default());
    };

    Ok(serde_json::from_str(&text).unwrap_or_default())
}

/// Write settings atomically.
///
/// Via a temp file and rename: a crash mid-write would otherwise leave truncated
/// JSON, and the next launch would silently lose every preference.
#[tauri::command]
pub fn write_settings(app: tauri::AppHandle, settings: Settings) -> Result<()> {
    let file = path(&app)?;

    if let Some(parent) = file.parent() {
        std::fs::create_dir_all(parent).map_err(|e| Error::from_io(e, parent))?;
    }

    let json = serde_json::to_string_pretty(&settings)
        .map_err(|e| Error::Io(format!("could not serialize settings: {e}")))?;

    write_atomically(&file, &json)
}

fn write_atomically(file: &std::path::Path, contents: &str) -> Result<()> {
    let temp = file.with_extension("json.tmp");
    std::fs::write(&temp, contents).map_err(|e| Error::from_io(e, &temp))?;
    std::fs::rename(&temp, file).map_err(|e| Error::from_io(e, file))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The pure read path, exercised without an AppHandle.
    fn parse(text: &str) -> Settings {
        serde_json::from_str(text).unwrap_or_default()
    }

    #[test]
    fn defaults_are_empty() {
        let settings = Settings::default();
        assert_eq!(settings.theme, None);
        assert_eq!(settings.editor_command, None);
    }

    #[test]
    fn round_trips_through_json() {
        let settings = Settings {
            theme: Some("nord.css".into()),
            editor_command: Some("code -w".into()),
        };

        let json = serde_json::to_string(&settings).expect("serialize failed");

        assert_eq!(parse(&json), settings);
    }

    #[test]
    fn uses_camel_case_on_the_wire() {
        // Mirrors the TypeScript field names; snake_case would silently read as
        // absent on the JS side.
        let json = serde_json::to_string(&Settings {
            theme: None,
            editor_command: Some("vim".into()),
        })
        .expect("serialize failed");

        assert!(json.contains("editorCommand"), "got {json}");
    }

    #[test]
    fn malformed_json_falls_back_to_defaults() {
        // A hand-edited file with a typo must not prevent the app from starting.
        assert_eq!(parse("{ not json"), Settings::default());
    }

    #[test]
    fn a_truncated_file_falls_back_to_defaults() {
        // What a crash mid-write leaves behind.
        assert_eq!(parse(r#"{"theme": "nor"#), Settings::default());
    }

    #[test]
    fn missing_fields_are_defaulted() {
        // A file written by an older version still loads.
        let settings = parse(r#"{"theme": "nord.css"}"#);
        assert_eq!(settings.theme, Some("nord.css".into()));
        assert_eq!(settings.editor_command, None);
    }

    #[test]
    fn unknown_fields_are_ignored() {
        // A file written by a *newer* version still loads.
        let settings = parse(r#"{"theme": "nord.css", "futureOption": 42}"#);
        assert_eq!(settings.theme, Some("nord.css".into()));
    }

    #[test]
    fn a_wrongly_typed_field_falls_back_to_defaults() {
        assert_eq!(parse(r#"{"theme": 42}"#), Settings::default());
    }

    #[test]
    fn an_empty_object_is_defaults() {
        assert_eq!(parse("{}"), Settings::default());
    }

    #[test]
    fn writes_atomically_and_leaves_no_temp_file() {
        let dir = crate::testing::TempDir::new("settings-write");
        let file = dir.path().join("settings.json");

        write_atomically(&file, r#"{"theme":"nord.css"}"#).expect("write failed");

        assert_eq!(
            std::fs::read_to_string(&file).expect("read failed"),
            r#"{"theme":"nord.css"}"#
        );
        assert!(
            !file.with_extension("json.tmp").exists(),
            "temp file should have been renamed away"
        );
    }

    #[test]
    fn writing_replaces_previous_contents_entirely() {
        // A shorter write must not leave a tail of the longer previous file.
        let dir = crate::testing::TempDir::new("settings-replace");
        let file = dir.path().join("settings.json");

        write_atomically(&file, r#"{"theme":"a-very-long-theme-name.css"}"#)
            .expect("write failed");
        write_atomically(&file, "{}").expect("write failed");

        assert_eq!(std::fs::read_to_string(&file).expect("read failed"), "{}");
    }
}
