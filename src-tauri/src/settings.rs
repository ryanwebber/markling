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
    /// Article width in `rem`, or None for the stylesheet default.
    ///
    /// Stored as whole `rem` so the file stays hand-editable, and clamped on read —
    /// see `sanitize`.
    pub content_width: Option<u32>,
    /// Article zoom as a whole percentage, or None for 100%.
    ///
    /// A percentage rather than a factor so this stays an integer: `f64` would cost this
    /// struct its `Eq`, and `1.25` in a hand-edited file is less obvious than `125`.
    pub zoom: Option<u32>,
}

/// Bounds for the article width, mirroring `CONTENT_WIDTH_MIN`/`MAX` in
/// `bridge/types.ts`.
const CONTENT_WIDTH_MIN: u32 = 24;
const CONTENT_WIDTH_MAX: u32 = 90;

/// Bounds for article zoom, mirroring `ZOOM_MIN`/`ZOOM_MAX` in `state/zoom.ts`.
///
/// The ladder of steps in between lives only in TypeScript — Rust never steps, it only
/// keeps a hand-edited file inside the range the UI can get back out of.
const ZOOM_MIN: u32 = 50;
const ZOOM_MAX: u32 = 300;

impl Settings {
    /// Bring hand-edited values back into range.
    ///
    /// The file is meant to be editable, so `"contentWidth": 4000` is a thing a user
    /// can type — and it would render the app unusable in a way that looks like a
    /// crash, with no UI left to fix it from. Clamping rather than rejecting keeps
    /// the rest of the file's settings, which a parse failure would discard.
    fn sanitize(mut self) -> Self {
        self.content_width = self
            .content_width
            .map(|width| width.clamp(CONTENT_WIDTH_MIN, CONTENT_WIDTH_MAX));
        self.zoom = self.zoom.map(|zoom| zoom.clamp(ZOOM_MIN, ZOOM_MAX));
        self
    }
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
/// written by an older version still loads. Values are clamped on the way out, so
/// no consumer has to trust the file.
#[tauri::command(async)]
pub fn read_settings(app: tauri::AppHandle) -> Result<Settings> {
    let file = path(&app)?;

    let Ok(text) = std::fs::read_to_string(&file) else {
        // Absent or unreadable — first launch, most likely.
        return Ok(Settings::default());
    };

    Ok(serde_json::from_str::<Settings>(&text)
        .unwrap_or_default()
        .sanitize())
}

/// Write settings atomically.
///
/// Via a temp file and rename: a crash mid-write would otherwise leave truncated
/// JSON, and the next launch would silently lose every preference.
///
/// Clamped before writing as well as after reading. Writing what we were handed and
/// only fixing it on the way back would persist an out-of-range value that the UI
/// then appears to ignore.
#[tauri::command(async)]
pub fn write_settings(app: tauri::AppHandle, settings: Settings) -> Result<()> {
    let file = path(&app)?;
    let settings = settings.sanitize();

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
    ///
    /// Sanitizes, mirroring `read_settings` — otherwise these tests would exercise a
    /// shape no caller ever receives.
    fn parse(text: &str) -> Settings {
        serde_json::from_str::<Settings>(text)
            .unwrap_or_default()
            .sanitize()
    }

    #[test]
    fn defaults_are_empty() {
        let settings = Settings::default();
        assert_eq!(settings.theme, None);
        assert_eq!(settings.editor_command, None);
        assert_eq!(settings.content_width, None);
        assert_eq!(settings.zoom, None);
    }

    #[test]
    fn round_trips_through_json() {
        let settings = Settings {
            theme: Some("nord.css".into()),
            editor_command: Some("code -w".into()),
            content_width: Some(52),
            zoom: Some(125),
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
            content_width: Some(44),
            zoom: Some(110),
        })
        .expect("serialize failed");

        assert!(json.contains("editorCommand"), "got {json}");
        assert!(json.contains("contentWidth"), "got {json}");
        assert!(json.contains("zoom"), "got {json}");
    }

    #[test]
    fn an_absurd_width_is_clamped_rather_than_discarded() {
        // settings.json is meant to be hand-editable, so this is a value a user can
        // type. Honouring it would leave an unusable window with no UI to fix it
        // from; discarding the whole file would lose their theme too.
        let settings = parse(r#"{"theme": "nord.css", "contentWidth": 4000}"#);

        assert_eq!(settings.content_width, Some(CONTENT_WIDTH_MAX));
        assert_eq!(settings.theme, Some("nord.css".into()));
    }

    #[test]
    fn a_tiny_width_is_clamped_to_the_minimum() {
        assert_eq!(
            parse(r#"{"contentWidth": 1}"#).content_width,
            Some(CONTENT_WIDTH_MIN)
        );
    }

    #[test]
    fn a_width_inside_the_range_is_left_alone() {
        assert_eq!(parse(r#"{"contentWidth": 52}"#).content_width, Some(52));
    }

    #[test]
    fn an_absent_width_stays_absent() {
        // None means "use the stylesheet default", which a theme may have changed —
        // so it must not be materialized into a number here.
        assert_eq!(parse(r#"{"theme": "nord.css"}"#).content_width, None);
    }

    #[test]
    fn an_absurd_zoom_is_clamped() {
        // Same hazard as the width, and worse in one respect: zoom scales only the
        // article, so an absurd value fills the window with a few enormous glyphs while
        // the chrome carries on looking fine.
        assert_eq!(parse(r#"{"zoom": 5000}"#).zoom, Some(ZOOM_MAX));
    }

    #[test]
    fn a_tiny_zoom_is_clamped_to_the_minimum() {
        assert_eq!(parse(r#"{"zoom": 1}"#).zoom, Some(ZOOM_MIN));
    }

    #[test]
    fn a_zoom_inside_the_range_is_left_alone() {
        // Including a value off the TypeScript ladder: Rust clamps the range but has no
        // business snapping to steps, since `zoomIn`/`zoomOut` handle an off-ladder value
        // by stepping past it.
        assert_eq!(parse(r#"{"zoom": 105}"#).zoom, Some(105));
    }

    #[test]
    fn an_absent_zoom_stays_absent() {
        // None means 100% *and* "no override", which is what lets a theme's own
        // `--mk-zoom` apply. Materializing 100 here would silently defeat that.
        assert_eq!(parse(r#"{"contentWidth": 44}"#).zoom, None);
    }

    #[test]
    fn a_negative_width_falls_back_to_defaults() {
        // `u32` can't hold it, so serde fails the whole parse. Acceptable: the
        // recovery path is the same one a typo takes, and the UI rewrites the file
        // on the next change.
        assert_eq!(parse(r#"{"contentWidth": -10}"#), Settings::default());
    }

    #[test]
    fn reads_an_editor_path_with_spaces() {
        // The realistic case on macOS: a program inside an .app bundle. `editor.rs` splits
        // on whitespace outside quotes, so an unquoted path with spaces would be read as a
        // program plus stray arguments — the quotes have to survive the JSON round-trip.
        let settings = parse(
            r#"{"editorCommand": "\"/Applications/Sublime Text.app/Contents/SharedSupport/bin/subl\" -w"}"#,
        );

        assert_eq!(
            settings.editor_command.as_deref(),
            Some(r#""/Applications/Sublime Text.app/Contents/SharedSupport/bin/subl" -w"#)
        );
    }

    #[test]
    fn an_editor_command_defaults_to_none() {
        // Null means "fall through to $EDITOR, then the OS" — see `editor.rs`. A default of
        // `""` would be worse: an empty program name is a spawn failure rather than a
        // fallthrough.
        assert_eq!(Settings::default().editor_command, None);
        assert_eq!(parse("{}").editor_command, None);
        assert_eq!(parse(r#"{"editorCommand": null}"#).editor_command, None);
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
