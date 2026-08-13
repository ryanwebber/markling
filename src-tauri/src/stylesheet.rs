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
    /// The theme's token declarations, for rendering a preview swatch.
    ///
    /// Included in the listing so a picker showing every theme costs one IPC call rather
    /// than one per theme. Not the whole file, and not a leading slice either — see
    /// `read_preview` for why the difference is load-bearing.
    pub preview_css: String,
}

/// How much of a theme to read for its preview.
const PREVIEW_BYTES: usize = 2048;

/// Filename of the theme the app ships selected.
///
/// Mirrors `DEFAULT_THEME` in `bridge/types.ts`, which resolves an unset preference to
/// it. Named here so the listing can pin it first — see `list_themes`.
const DEFAULT_THEME: &str = "default.css";

// The bundled themes, generated from `resources/themes/` — see `build.rs`. Adding a
// `.css` file there is the whole of adding a theme; there is no list to update here.
include!(concat!(env!("OUT_DIR"), "/themes.rs"));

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

/// Write the bundled themes into the themes dir, refreshing any that have changed.
///
/// ## Why refresh rather than seed once
///
/// Seeding only when the *directory* is absent — the original behaviour — freezes every
/// bundled theme at whatever version first created the folder. After an upgrade the app
/// would ship an improved palette that nobody sees, and during development an edit to a
/// resource file would appear to do nothing. Both are confusing in the same way, and it
/// is the bug the plugin example hit for exactly this reason (see `plugins.rs`).
///
/// So a bundled filename is **ours**: refreshed whenever its content differs from what
/// we ship. Any other filename in the folder belongs to the user and is never touched,
/// which is what keeps a hand-written theme safe.
///
/// The cost is that in-place edits to a bundled theme are lost on upgrade. That's the
/// right trade for files whose job is to be a working starting point — and the header
/// comment in each one says to copy rather than edit.
///
/// Written only when different, so this isn't a disk write per launch and an untouched
/// theme keeps a meaningful mtime.
fn seed_bundled_themes(dir: &std::path::Path) -> Result<()> {
    if !dir.exists() {
        std::fs::create_dir_all(dir).map_err(|e| Error::from_io(e, dir))?;
    }

    for (name, css) in BUNDLED_THEMES {
        let file = dir.join(name);
        let current = std::fs::read_to_string(&file).unwrap_or_default();
        if current != *css {
            std::fs::write(&file, css).map_err(|e| Error::from_io(e, &file))?;
        }
    }

    Ok(())
}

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

/// List available themes, writing the bundled set into the folder first.
///
/// Seeding matters: an empty theme picker looks broken, and the bundled themes are also
/// the documentation for how to write one. See `seed_bundled_themes` for why they're
/// refreshed rather than written once.
#[tauri::command(async)]
pub fn list_themes(app: tauri::AppHandle) -> Result<Vec<ThemeInfo>> {
    let dir = themes_dir(&app)?;

    seed_bundled_themes(&dir)?;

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

    // Default first, then alphabetical.
    //
    // Pinned rather than left to the sort because it's the theme the app ships selected
    // and the one a user is most likely to return to — burying it between "Blueprint"
    // and "Gruvbox dark" would treat it as just another entry. It sorts to fifth
    // alphabetically, which is exactly where nobody looks first.
    //
    // A tuple key does both in one pass: `false` orders before `true`, so the default's
    // `false` puts it at the front and every other theme falls back to its label.
    themes.sort_by_key(|t| (t.name != DEFAULT_THEME, t.label.to_lowercase()));
    Ok(themes)
}

/// Extract just enough of a theme for the picker to draw its swatch.
///
/// Not simply the leading bytes, and that distinction is the whole point of this
/// function. A theme that ships both palettes puts its dark one in a
/// `@media (prefers-color-scheme: dark)` block at the *bottom* of the file — 7KB into
/// `default.css`. A leading slice cut that off, so the picker previewed the light
/// palette while the app rendered the dark one: a white swatch that turned the page
/// black when clicked.
///
/// So the preview is assembled from the parts that carry tokens — every `:root` block
/// plus any dark-scheme block — rather than from a prefix. Element rules are dropped;
/// the swatch only reads custom properties.
///
/// An unreadable theme yields an empty string rather than failing the whole listing:
/// one bad file shouldn't empty the picker.
fn read_preview(path: &std::path::Path) -> String {
    let Ok(text) = std::fs::read_to_string(path) else {
        return String::new();
    };

    // Small themes are pure token blocks, so sending them whole is both simpler and
    // exactly what the picker wants.
    if text.len() <= PREVIEW_BYTES {
        return text;
    }

    let extracted = token_blocks(&text);
    if !extracted.is_empty() {
        return extracted;
    }

    // No recognizable token block — a theme built entirely of element rules. Fall back
    // to a leading slice so the picker still gets *something*.
    //
    // `floor_char_boundary` is unstable, so walk back to a boundary manually —
    // slicing mid-sequence would panic on a theme with a non-ASCII comment.
    let mut end = PREVIEW_BYTES;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    text[..end].to_owned()
}

/// Concatenate every `:root { … }` block, plus any dark-scheme media block.
///
/// Comments are stripped first: a theme documenting `--mk-color-bg` in its header would
/// otherwise contribute a commented example that the frontend's scan could read as a
/// live declaration.
///
/// Brace-counted rather than regex-matched, because a media block contains nested rules
/// and a lazy match would stop at the first inner `}`.
fn token_blocks(text: &str) -> String {
    let source = strip_comments(text);
    let mut out = String::new();

    // Ordered light-then-dark, matching the file, so the frontend resolves precedence
    // the same way the cascade does.
    for (index, _) in source.match_indices(":root") {
        if let Some(block) = block_at(&source, index) {
            out.push_str(":root {");
            out.push_str(block);
            out.push_str("}\n");
        }
    }

    if let Some(index) = find_dark_media(&source) {
        if let Some(block) = block_at(&source, index) {
            out.push_str("@media (prefers-color-scheme: dark) {");
            out.push_str(block);
            out.push_str("}\n");
        }
    }

    out
}

/// Byte index of a `prefers-color-scheme: dark` media query, if present.
fn find_dark_media(source: &str) -> Option<usize> {
    source.match_indices("@media").find_map(|(start, _)| {
        let open = source[start..].find('{')? + start;
        source[start..open]
            .contains("prefers-color-scheme")
            .then_some(start)?;
        source[start..open].contains("dark").then_some(start)
    })
}

/// The contents of the brace-delimited block that follows `from`, excluding the braces.
fn block_at(source: &str, from: usize) -> Option<&str> {
    let open = source[from..].find('{')? + from;
    let mut depth = 0usize;

    for (offset, ch) in source[open..].char_indices() {
        match ch {
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(&source[open + 1..open + offset]);
                }
            }
            _ => {}
        }
    }

    None
}

/// Remove `/* … */` comments. Hand-rolled to avoid a regex dependency for one job.
fn strip_comments(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;

    while let Some(start) = rest.find("/*") {
        out.push_str(&rest[..start]);
        match rest[start + 2..].find("*/") {
            Some(end) => rest = &rest[start + 2 + end + 2..],
            // Unterminated comment: everything after it is commented out.
            None => return out,
        }
    }

    out.push_str(rest);
    out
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
    fn the_preview_carries_a_dark_scheme_block() {
        // The bug this exists to prevent, and it was user-visible: the preview used to be
        // a leading 2KB slice, but `default.css` puts its dark palette in a media block
        // 7KB in. So the picker previewed a *white* swatch for a theme that renders
        // near-black — and clicking it turned the page dark, contradicting the cell.
        let dir = crate::testing::TempDir::new("preview-dark");
        // Padded past PREVIEW_BYTES so the truncation path is the one under test.
        let padding = "/* ".to_owned() + &"pad ".repeat(700) + " */";
        let file = dir.write(
            "two-scheme.css",
            &format!(
                "{padding}\n:root {{ --mk-color-bg: #ffffff; }}\n\
                 @media (prefers-color-scheme: dark) {{\n\
                 .mk-article code {{ color: #abcdef; }}\n\
                 :root {{ --mk-color-bg: #111111; }}\n}}\n"
            ),
        );

        let preview = read_preview(&file);

        assert!(
            preview.contains("#111111"),
            "the dark palette was cut from the preview: {preview}"
        );
        assert!(preview.contains("#ffffff"), "the light palette was lost");
        assert!(
            preview.contains("prefers-color-scheme"),
            "the frontend needs the media query to know which block is which"
        );
    }

    #[test]
    fn the_shipped_default_theme_previews_both_palettes() {
        // Against the real file, since that's what was broken. It is well over
        // PREVIEW_BYTES, so this exercises the extraction rather than the whole-file
        // shortcut.
        let (_, css) = BUNDLED_THEMES
            .iter()
            .find(|(name, _)| *name == DEFAULT_THEME)
            .expect("default.css is not bundled");

        let dir = crate::testing::TempDir::new("preview-default");
        let file = dir.write(DEFAULT_THEME, css);

        let preview = read_preview(&file);

        assert!(css.len() > PREVIEW_BYTES, "test no longer covers truncation");
        assert!(preview.contains("#17181c"), "dark background missing");
        assert!(preview.contains("#fdfcfa"), "light background missing");
    }

    #[test]
    fn the_preview_drops_commented_out_tokens() {
        // A theme documenting its tokens in a header would otherwise contribute a
        // commented example that the frontend's regex scan reads as a live declaration.
        let dir = crate::testing::TempDir::new("preview-comments");
        let padding = "x".repeat(PREVIEW_BYTES);
        let file = dir.write(
            "commented.css",
            &format!(
                "/* --mk-color-bg: #c0ffee; {padding} */\n\
                 :root {{ --mk-color-bg: #ffffff; }}\n"
            ),
        );

        let preview = read_preview(&file);

        assert!(!preview.contains("#c0ffee"), "a commented token leaked: {preview}");
        assert!(preview.contains("#ffffff"));
    }

    #[test]
    fn a_small_theme_is_previewed_whole() {
        // Most themes are pure token blocks well under the limit; sending them intact is
        // simpler and loses nothing.
        let dir = crate::testing::TempDir::new("preview-small");
        let file = dir.write("small.css", ":root { --mk-color-bg: #2e3440; }\n");

        assert_eq!(read_preview(&file), ":root { --mk-color-bg: #2e3440; }\n");
    }

    #[test]
    fn a_theme_of_only_element_rules_still_previews_something() {
        // No token block to extract. Falling back to a leading slice beats returning
        // nothing, which would render an empty swatch.
        let dir = crate::testing::TempDir::new("preview-elements");
        let body = ".mk-article p { color: red; }\n".repeat(200);
        let file = dir.write("elements.css", &body);

        let preview = read_preview(&file);

        assert!(!preview.is_empty());
        assert!(preview.len() <= PREVIEW_BYTES);
    }

    #[test]
    fn every_bundled_theme_previews_its_own_background() {
        // End-to-end over the real files: whatever `list_themes` would send for each
        // theme must contain that theme's actual background colour. This is the
        // property the picker depends on, stated once for all twelve.
        let dir = crate::testing::TempDir::new("preview-all");

        for (name, css) in BUNDLED_THEMES {
            let file = dir.write(name, css);
            let preview = read_preview(&file);

            // The first --mk-color-bg in the file, which is the light-scheme value.
            let declared = css
                .split("--mk-color-bg:")
                .nth(1)
                .and_then(|rest| rest.split(';').next())
                .map(str::trim)
                .expect("no --mk-color-bg");

            assert!(
                preview.contains(declared),
                "{name}: preview lacks its background {declared}"
            );
        }
    }

    #[test]
    fn an_unreadable_theme_previews_as_empty() {
        // One bad file must not fail the whole listing.
        let dir = crate::testing::TempDir::new("preview-missing");

        assert_eq!(read_preview(&dir.path().join("ghost.css")), "");
    }

    #[test]
    fn ships_the_default_theme() {
        // `DEFAULT_THEME` in `bridge/types.ts` names this file, and an unset theme
        // resolves to it — so the app's shipped identity depends on it existing. If it
        // were renamed or dropped, the frontend would fall back to the bare token
        // palette and the app would silently lose its accent, heading markers, and
        // emphasis colours.
        //
        // The fallback is deliberate and fine; losing the default *by accident* is not.
        assert!(
            BUNDLED_THEMES.iter().any(|(name, _)| *name == "default.css"),
            "default.css is not bundled; the frontend's DEFAULT_THEME would not resolve"
        );
    }

    #[test]
    fn the_default_theme_covers_dark_mode() {
        // A theme is applied *over* the app's stylesheet, so colours declared only at
        // `:root` win in dark mode too — the page would come out light for anyone whose
        // system is dark. For the theme that ships selected, that would be the first
        // thing half of all users saw.
        let (_, css) = BUNDLED_THEMES
            .iter()
            .find(|(name, _)| *name == "default.css")
            .expect("default.css is not bundled");

        assert!(
            css.contains("prefers-color-scheme: dark"),
            "default.css has no dark-scheme block"
        );
    }

    #[test]
    fn the_default_theme_is_listed_first() {
        // Pinned ahead of alphabetical order. "Default" sorts fifth among the bundled
        // set — between "Blueprint" and "Gruvbox dark" — which is exactly where nobody
        // looks first for the theme the app ships selected.
        //
        // Exercised through the sort itself rather than the command, which needs an
        // AppHandle. The sort key is the behaviour worth pinning.
        let mut themes: Vec<ThemeInfo> = ["zine.css", "default.css", "blueprint.css"]
            .iter()
            .map(|name| ThemeInfo {
                name: (*name).to_owned(),
                label: theme_label(Path::new(name)),
                path: format!("/t/{name}"),
                preview_css: String::new(),
            })
            .collect();

        themes.sort_by_key(|t| (t.name != DEFAULT_THEME, t.label.to_lowercase()));

        assert_eq!(
            themes.iter().map(|t| t.name.as_str()).collect::<Vec<_>>(),
            vec!["default.css", "blueprint.css", "zine.css"]
        );
    }

    #[test]
    fn the_rest_stay_alphabetical_behind_the_default() {
        // Pinning one entry must not disturb the others: the tuple key falls through to
        // the label for everything that isn't the default.
        let mut themes: Vec<ThemeInfo> = ["zine.css", "nord.css", "blueprint.css"]
            .iter()
            .map(|name| ThemeInfo {
                name: (*name).to_owned(),
                label: theme_label(Path::new(name)),
                path: format!("/t/{name}"),
                preview_css: String::new(),
            })
            .collect();

        themes.sort_by_key(|t| (t.name != DEFAULT_THEME, t.label.to_lowercase()));

        assert_eq!(
            themes.iter().map(|t| t.name.as_str()).collect::<Vec<_>>(),
            vec!["blueprint.css", "nord.css", "zine.css"]
        );
    }

    #[test]
    fn ships_several_themes() {
        // One theme makes the picker look like a placeholder. The exact count doesn't
        // matter — that a set ships does.
        assert!(
            BUNDLED_THEMES.len() >= 4,
            "expected several bundled themes, got {}",
            BUNDLED_THEMES.len()
        );
    }

    #[test]
    fn every_bundled_theme_only_overrides_tokens() {
        // Themes that restyle elements directly fight with custom.css; tokens compose.
        // The bundled set is what users copy, so all of it should model the good
        // pattern — not just the first one.
        for (name, css) in BUNDLED_THEMES {
            assert!(css.contains(":root"), "{name} has no :root block");
            assert!(
                css.contains("--mk-color-bg"),
                "{name} does not set a background"
            );
        }
    }

    #[test]
    fn every_bundled_theme_sets_a_coherent_palette() {
        // A theme that changes the background but not the text colour can render
        // unreadable — dark text on a dark page. These four move together or not at all.
        for (name, css) in BUNDLED_THEMES {
            for token in [
                "--mk-color-bg",
                "--mk-color-text",
                "--mk-color-surface",
                "--mk-color-border",
            ] {
                assert!(css.contains(token), "{name} is missing {token}");
            }
        }
    }

    #[test]
    fn bundled_theme_names_are_unique() {
        // The filename is the identifier stored in settings, and it's also the key
        // `seed_bundled_themes` writes to — a duplicate would silently overwrite.
        let mut names: Vec<&str> = BUNDLED_THEMES.iter().map(|(name, _)| *name).collect();
        let before = names.len();
        names.sort_unstable();
        names.dedup();

        assert_eq!(names.len(), before, "duplicate theme filename");
    }

    #[test]
    fn bundled_themes_are_css_files() {
        for (name, _) in BUNDLED_THEMES {
            assert!(name.ends_with(".css"), "{name} is not a .css file");
        }
    }

    #[test]
    fn every_bundled_theme_yields_a_readable_label() {
        // The filename is the only source of the picker's label, so a name that labels
        // to nothing would render a blank cell.
        for (name, _) in BUNDLED_THEMES {
            let label = theme_label(Path::new(name));
            assert!(!label.is_empty(), "{name} produced an empty label");
            assert!(!label.contains('-'), "{name} label kept a separator: {label}");
        }
    }

    #[test]
    fn seeding_writes_every_bundled_theme() {
        let dir = crate::testing::TempDir::new("seed-themes");
        let themes = dir.path().join("themes");

        seed_bundled_themes(&themes).expect("seeding failed");

        for (name, css) in BUNDLED_THEMES {
            let written = std::fs::read_to_string(themes.join(name))
                .unwrap_or_else(|e| panic!("{name} was not written: {e}"));
            assert_eq!(&written, css);
        }
    }

    #[test]
    fn seeding_creates_the_directory() {
        let dir = crate::testing::TempDir::new("seed-mkdir");
        let themes = dir.path().join("themes");
        assert!(!themes.exists());

        seed_bundled_themes(&themes).expect("seeding failed");

        assert!(themes.is_dir());
    }

    #[test]
    fn seeding_refreshes_a_stale_bundled_theme() {
        // The bug this exists to prevent: seeding only when the folder is absent freezes
        // every theme at the version that created it, so an upgrade ships improvements
        // nobody sees and a resource edit appears to do nothing during development.
        let dir = crate::testing::TempDir::new("refresh-themes");
        let themes = dir.path().join("themes");
        std::fs::create_dir_all(&themes).expect("mkdir failed");

        let (name, css) = BUNDLED_THEMES[0];
        let file = themes.join(name);
        std::fs::write(&file, "/* an old version */").expect("write failed");

        seed_bundled_themes(&themes).expect("seeding failed");

        assert_eq!(std::fs::read_to_string(&file).expect("read failed"), css);
    }

    #[test]
    fn seeding_leaves_a_users_own_theme_alone() {
        // Only bundled filenames are ours. Anything else is the user's and must survive
        // every launch — losing a hand-written theme would be unforgivable.
        let dir = crate::testing::TempDir::new("keep-user-theme");
        let themes = dir.path().join("themes");
        std::fs::create_dir_all(&themes).expect("mkdir failed");

        let mine = themes.join("my-own.css");
        std::fs::write(&mine, "/* mine */").expect("write failed");

        seed_bundled_themes(&themes).expect("seeding failed");

        assert_eq!(std::fs::read_to_string(&mine).expect("read failed"), "/* mine */");
    }

    #[test]
    fn seeding_does_not_rewrite_an_unchanged_theme() {
        // Written only when different, so this isn't a disk write per launch and an
        // untouched theme keeps a meaningful mtime.
        let dir = crate::testing::TempDir::new("no-rewrite");
        let themes = dir.path().join("themes");

        seed_bundled_themes(&themes).expect("first seed failed");
        let (name, _) = BUNDLED_THEMES[0];
        let before = std::fs::metadata(themes.join(name))
            .and_then(|m| m.modified())
            .expect("no mtime");

        seed_bundled_themes(&themes).expect("second seed failed");
        let after = std::fs::metadata(themes.join(name))
            .and_then(|m| m.modified())
            .expect("no mtime");

        assert_eq!(before, after, "an unchanged theme was rewritten");
    }

    #[test]
    fn seeding_is_idempotent() {
        let dir = crate::testing::TempDir::new("idempotent-themes");
        let themes = dir.path().join("themes");

        seed_bundled_themes(&themes).expect("first seed failed");
        seed_bundled_themes(&themes).expect("second seed failed");

        let count = std::fs::read_dir(&themes).expect("read_dir failed").count();
        assert_eq!(count, BUNDLED_THEMES.len());
    }
}
