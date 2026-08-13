//! User plugins: `.js` files the frontend imports to add content renderers.
//!
//! Lives beside `custom.css` and `themes/` in the app config dir, and follows the same
//! shape as `themes/` deliberately — a user who has found one has found the other, and
//! `list_themes` is the working precedent for the seeding and validation here.
//!
//! Explicitly **not** in the `.app` bundle: it's read-only in normal use, writing there
//! breaks the code signature so macOS refuses to launch, and its contents are replaced on
//! every update. Bundle resources are for files we ship; these are files the user owns.
//!
//! This module only ever reads *text*. Evaluating it is the frontend's job, because that's
//! where the plugin interface and the DOM live. Keeping the split means Rust needs no notion
//! of what a plugin is.
//!
//! ## Trust
//!
//! A loaded plugin runs in the webview's realm with access to the IPC bridge, and therefore
//! to every command in this crate. Dropping a file in `plugins/` is equivalent to running an
//! unsandboxed program: an accepted risk, not an oversight. The validation below is about
//! preventing *accidents* — a command that can be tricked into reading `~/.ssh/id_rsa` is a
//! bug regardless of what the plugin system permits on purpose.

use serde::Serialize;
use std::path::PathBuf;
use tauri::Manager;

use crate::error::{Error, Result};
use crate::paths;

/// A plugin file found on disk. Source is *not* included: listing a folder of plugins
/// shouldn't read every one, since a large plugin the user has disabled still costs nothing.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PluginInfo {
    /// Filename, which is the identifier `read_plugin` takes.
    pub name: String,
    pub path: String,
}

/// Filename of the seeded example.
///
/// This one file is ours and is kept in step with what we ship — see `list_plugins`. Every
/// other filename in the folder belongs to the user and is never written to.
const EXAMPLE_NAME: &str = "example.js";

/// The example plugin, seeded into the plugins folder.
///
/// An empty folder teaches nothing and the plugin interface isn't guessable, so the example is
/// the documentation. It demonstrates the whole contract — claim, render, styles, theme use —
/// small enough to read in one sitting and copy into something real.
///
/// Kept as a real `.js` file rather than a string literal, which matters for more than
/// tidiness: as a file the frontend test suite can import and *execute* it, asserting it
/// passes the loader's validation and actually renders. A literal could only be grep-checked,
/// which would let the documentation drift out of step with the interface it documents.
const EXAMPLE_PLUGIN: &str = include_str!("../resources/example-plugin.js");

fn config_dir(app: &tauri::AppHandle) -> Result<PathBuf> {
    app.path().app_config_dir().map_err(|_| Error::NoConfigDir)
}

pub fn plugins_dir(app: &tauri::AppHandle) -> Result<PathBuf> {
    Ok(config_dir(app)?.join("plugins"))
}

/// List available plugins, seeding the folder with an example on first call.
///
/// Mirrors `list_themes`: the seeding is what makes the feature discoverable at all, since
/// nobody guesses a plugin interface from an empty directory.
///
/// ## Why the example is a special case
///
/// Seeding only when the *directory* is absent — which is what `list_themes` does — leaves the
/// example frozen at whatever version first created the folder. That's wrong for a file whose
/// entire job is documenting the current interface: after an upgrade it would demonstrate an
/// older contract, and during development an edit to the shipped file would appear to do
/// nothing. Both are confusing in the same way.
///
/// So `example.js` is refreshed whenever its content differs from what we ship. It's
/// explicitly *ours*: the header tells the user to copy it rather than edit it, and any other
/// filename is never touched. Users who did edit it in place lose those edits, which is why
/// the file says so at the top.
#[tauri::command(async)]
pub fn list_plugins(app: tauri::AppHandle) -> Result<Vec<PluginInfo>> {
    let dir = plugins_dir(&app)?;

    if !dir.exists() {
        std::fs::create_dir_all(&dir).map_err(|e| Error::from_io(e, &dir))?;
    }

    // Rewritten only when it actually differs, so this isn't a disk write on every launch —
    // and so the file's mtime stays meaningful.
    let example = dir.join(EXAMPLE_NAME);
    let current = std::fs::read_to_string(&example).unwrap_or_default();
    if current != EXAMPLE_PLUGIN {
        std::fs::write(&example, EXAMPLE_PLUGIN).map_err(|e| Error::from_io(e, &example))?;
    }

    let mut plugins: Vec<PluginInfo> = std::fs::read_dir(&dir)
        .map_err(|e| Error::from_io(e, &dir))?
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path())
        .filter(|path| {
            path.is_file()
                && path.extension().and_then(|e| e.to_str()) == Some("js")
                // Skips `.DS_Store` and editor backups, same as theme listing.
                && !paths::is_hidden(path)
        })
        .map(|path| PluginInfo {
            name: paths::display_name(&path),
            path: paths::wire(&path),
        })
        .collect();

    // Stable order, so plugin registration order doesn't depend on filesystem iteration —
    // which decides who wins when two plugins claim the same fence.
    plugins.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(plugins)
}

/// Read one plugin's source by filename.
///
/// Takes a name rather than a path, so this can't be used as a general file-read command —
/// the name is joined onto the plugins dir and the result checked for escape. Same reasoning
/// as `read_theme`.
#[tauri::command(async)]
pub fn read_plugin(app: tauri::AppHandle, name: String) -> Result<String> {
    let dir = plugins_dir(&app)?;
    let file = dir.join(&name);

    // Reject anything that leaves the plugins dir: `../../.ssh/id_rsa` would otherwise be
    // readable through a command whose whole purpose is reading small local files.
    let canonical = paths::canonical(&file);
    if !canonical.starts_with(paths::canonical(&dir)) {
        return Err(Error::NotFound(name));
    }

    // Extension checked *after* canonicalizing, so a symlink can't present as `.js` while
    // pointing elsewhere.
    if canonical.extension().and_then(|e| e.to_str()) != Some("js") {
        return Err(Error::NotFound(name));
    }

    std::fs::read_to_string(&canonical).map_err(|e| Error::from_io(e, &canonical))
}

/// Open the plugins folder in the OS file manager.
///
/// The feature is undiscoverable otherwise: a user told "put a .js file in your config dir"
/// still has to find it. Seeds first, so the folder always exists and contains the example.
#[tauri::command(async)]
pub fn reveal_plugins_dir(app: tauri::AppHandle) -> Result<String> {
    // Reuses the seeding path rather than duplicating it.
    list_plugins(app.clone())?;
    let dir = plugins_dir(&app)?;
    Ok(paths::wire(&dir))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn example_plugin_documents_the_restart_requirement() {
        // Plugins load at boot, so an edit appearing to do nothing is the first thing a user
        // will hit. It must be stated in the file they're editing.
        //
        // The example's *behaviour* is covered by the frontend suite, which imports and runs
        // this same file — see plugins/example-plugin.test.ts. Only the prose is checked here.
        assert!(EXAMPLE_PLUGIN.contains("restart"));
    }
}
