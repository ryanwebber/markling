//! Stylesheets: the user's `custom.css` and an optional theme.
//!
//! Both live in the app config dir. `custom.css` is auto-created so there's
//! always a real file to open in an editor — "edit your CSS" shouldn't require
//! the user to first create a file at a path they have to be told.
//!
//! Cascade order is the point: a theme is applied *before* custom.css, so a
//! user's own tweaks always win over their chosen theme. The frontend enforces
//! the ordering; this module just supplies the contents.

use serde::Serialize;
use std::path::PathBuf;
use tauri::Manager;

use crate::error::{Error, Result};
use crate::paths;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Stylesheet {
    pub path: String,
    pub css: String,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ThemeInfo {
    /// Filename, which is also the identifier stored in settings.
    pub name: String,
    /// Human-readable label, derived from the filename.
    pub label: String,
    pub path: String,
    /// Leading slice of the theme's CSS, for rendering a preview swatch.
    ///
    /// Included in the listing so a picker showing every theme costs one IPC call
    /// rather than one per theme. Truncated because a preview only needs the
    /// `:root` token block, which themes put first by convention — the shipped
    /// example does, and the fallback is simply the current appearance.
    pub preview_css: String,
}

/// How much of a theme to read for its preview.
const PREVIEW_BYTES: usize = 2048;


const TEMPLATE: &str = "\
/* markling — custom styles
 *
 * Rules here apply to rendered markdown. The article is in the light DOM, so
 * plain selectors work, and this stylesheet is applied last, so it wins — over
 * the defaults and over any theme.
 *
 *   h1          { font-family: \"Iowan Old Style\", serif; }
 *   blockquote  { border-left: 2px solid #444; }
 *   pre         { background: #111; }
 *
 * Design tokens are available as CSS custom properties on :root — override
 * --mk-content-width, --mk-font-body, --mk-color-text and friends to restyle
 * broadly. Saved changes reload immediately.
 */
";

const EXAMPLE_THEME: &str = "\
/* markling theme — sepia
 *
 * Themes are plain CSS files in this folder. Pick one from the toolbar; your
 * custom.css is applied afterwards, so it always overrides the theme.
 */

:root {
  --mk-color-bg: #f4ecd8;
  --mk-color-surface: #ebe1c8;
  --mk-color-text: #3b3222;
  --mk-color-muted: #6b5d45;
  --mk-color-faint: #9a8a6c;
  --mk-color-border: #ddd0b0;
  --mk-color-accent: #8a5a2b;
  --mk-color-code-bg: #e8dcc0;
  --mk-font-body: \"Iowan Old Style\", Palatino, Georgia, serif;
}
";

fn config_dir(app: &tauri::AppHandle) -> Result<PathBuf> {
    app.path()
        .app_config_dir()
        .map_err(|_| Error::NoConfigDir)
}

pub fn path(app: &tauri::AppHandle) -> Result<PathBuf> {
    Ok(config_dir(app)?.join("custom.css"))
}

pub fn themes_dir(app: &tauri::AppHandle) -> Result<PathBuf> {
    Ok(config_dir(app)?.join("themes"))
}

/// Read the user stylesheet, creating it from the template if absent.
#[tauri::command(async)]
pub fn user_stylesheet(app: tauri::AppHandle) -> Result<Stylesheet> {
    let file = path(&app)?;

    if !file.exists() {
        if let Some(parent) = file.parent() {
            std::fs::create_dir_all(parent).map_err(|e| Error::from_io(e, parent))?;
        }
        std::fs::write(&file, TEMPLATE).map_err(|e| Error::from_io(e, &file))?;
    }

    let css = std::fs::read_to_string(&file).map_err(|e| Error::from_io(e, &file))?;

    Ok(Stylesheet {
        path: paths::wire(&file),
        css,
    })
}

/// List available themes, seeding the folder with an example on first call.
///
/// Seeding matters: an empty theme picker looks broken, and an example is also
/// the documentation for how to write one.
#[tauri::command(async)]
pub fn list_themes(app: tauri::AppHandle) -> Result<Vec<ThemeInfo>> {
    let dir = themes_dir(&app)?;

    if !dir.exists() {
        std::fs::create_dir_all(&dir).map_err(|e| Error::from_io(e, &dir))?;
        let example = dir.join("sepia.css");
        std::fs::write(&example, EXAMPLE_THEME).map_err(|e| Error::from_io(e, &example))?;
    }

    let mut themes: Vec<ThemeInfo> = std::fs::read_dir(&dir)
        .map_err(|e| Error::from_io(e, &dir))?
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path())
        .filter(|path| {
            path.is_file()
                && path.extension().and_then(|e| e.to_str()) == Some("css")
                && !paths::is_hidden(path)
        })
        .map(|path| ThemeInfo {
            name: paths::display_name(&path),
            label: theme_label(&path),
            path: paths::wire(&path),
            preview_css: read_preview(&path),
        })
        .collect();

    themes.sort_by(|a, b| a.label.to_lowercase().cmp(&b.label.to_lowercase()));
    Ok(themes)
}

/// Read the leading bytes of a theme, truncated on a character boundary.
///
/// An unreadable theme yields an empty string rather than failing the whole
/// listing: one bad file shouldn't empty the picker.
fn read_preview(path: &std::path::Path) -> String {
    let Ok(text) = std::fs::read_to_string(path) else {
        return String::new();
    };

    if text.len() <= PREVIEW_BYTES {
        return text;
    }

    // `floor_char_boundary` is unstable, so walk back to a boundary manually —
    // slicing mid-sequence would panic on a theme with a non-ASCII comment.
    let mut end = PREVIEW_BYTES;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    text[..end].to_owned()
}

/// Read one theme by filename.
///
/// Takes a name rather than a path so a caller can't read arbitrary files through
/// this command — the name is joined onto the themes dir and validated.
#[tauri::command(async)]
pub fn read_theme(app: tauri::AppHandle, name: String) -> Result<Stylesheet> {
    let dir = themes_dir(&app)?;
    let file = dir.join(&name);

    // Reject anything that escapes the themes dir: a name like `../../secrets`
    // would otherwise be readable.
    let canonical = paths::canonical(&file);
    if !canonical.starts_with(paths::canonical(&dir)) {
        return Err(Error::NotFound(name));
    }

    let css = std::fs::read_to_string(&canonical).map_err(|e| Error::from_io(e, &canonical))?;

    Ok(Stylesheet {
        path: paths::wire(&canonical),
        css,
    })
}

/// `nord-dark.css` -> `Nord dark`.
fn theme_label(path: &std::path::Path) -> String {
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("theme")
        .replace(['-', '_'], " ");

    let mut chars = stem.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
        None => stem,
    }
}

/// Hand the stylesheet to the OS default editor. Ensures it exists first, since
/// opening a nonexistent path fails on every platform.
#[tauri::command(async)]
pub fn edit_user_stylesheet(app: tauri::AppHandle) -> Result<()> {
    let sheet = user_stylesheet(app.clone())?;
    tauri_plugin_opener::open_path(sheet.path, None::<&str>)
        .map_err(|e| Error::Io(format!("could not open stylesheet: {}", e)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn derives_a_label_from_a_filename() {
        assert_eq!(theme_label(Path::new("/t/nord.css")), "Nord");
    }

    #[test]
    fn replaces_separators_in_labels() {
        assert_eq!(theme_label(Path::new("/t/nord-dark.css")), "Nord dark");
        assert_eq!(theme_label(Path::new("/t/solarized_light.css")), "Solarized light");
    }

    #[test]
    fn label_handles_a_leading_non_letter() {
        assert_eq!(theme_label(Path::new("/t/1984.css")), "1984");
    }

    #[test]
    fn the_template_documents_the_cascade() {
        // The template is the only place most users learn that custom.css wins,
        // so its saying so is load-bearing.
        assert!(TEMPLATE.contains("applied last"));
    }

    #[test]
    fn the_example_theme_only_overrides_tokens() {
        // Themes that restyle elements directly fight with custom.css; tokens
        // compose. The shipped example should model the good pattern.
        assert!(EXAMPLE_THEME.contains("--mk-color-bg"));
        assert!(EXAMPLE_THEME.contains(":root"));
    }
}
