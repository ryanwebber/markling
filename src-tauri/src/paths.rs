//! Path normalization.
//!
//! `path` is the identity in every payload we send to JS: the state store keys
//! documents by it, the watcher keys subscriptions by it, and the sidebar keys
//! tree rows by it. If Rust ever emits two spellings of the same file, JS sees
//! two files. So normalization happens exactly once, here, and every payload
//! path goes through `wire()`.
//!
//! Rules: absolutized and symlink-resolved where possible, then forward-slashed.
//! Forward slashes on Windows keep the JS side free of separator branching; the
//! OS accepts them for all the APIs we use.

use std::path::{Path, PathBuf};

/// Canonical on-disk form. Falls back to the un-canonicalized absolute path when
/// the target doesn't exist yet (`custom.css` before we create it) or when
/// canonicalization is denied.
pub fn canonical(path: &Path) -> PathBuf {
    path.canonicalize().unwrap_or_else(|_| absolute(path))
}

fn absolute(path: &Path) -> PathBuf {
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    }
}

/// Absolutize against an explicitly supplied working directory.
///
/// Needed because the process's own cwd is the wrong answer for CLI arguments. A
/// second `markling notes.md` reaches the running instance over the single-instance
/// socket, and that instance's cwd is wherever *it* was started — usually `/` when
/// launched from Finder or `open`. The calling shell's cwd travels alongside argv
/// (the plugin sends it), so relative arguments must resolve against that instead.
///
/// Falls back to the process cwd when `base` is empty or itself relative, which is
/// what the plugin yields if it couldn't read the caller's directory.
pub fn absolute_within(path: &Path, base: &Path) -> PathBuf {
    if path.is_absolute() {
        return path.to_path_buf();
    }
    if base.is_absolute() {
        return base.join(path);
    }
    absolute(path)
}

/// The string form sent over IPC. Always derive payload paths from this.
pub fn wire(path: &Path) -> String {
    wire_lexical(&canonical(path))
}

/// Wire form for a path that is **already** canonical.
///
/// `wire` canonicalizes, which is a syscall resolving every symlink in every
/// component. That's right for a one-off path arriving from outside, and wrong per
/// node in a tree walk: measured at 336ms of a 442ms scan over 26k nodes, versus
/// 13.5ms for this — a ~25x overhead for a result that was already known.
///
/// Only safe when the caller can guarantee canonicality. The scanner can: it
/// canonicalizes the root once and `walkdir` descends from there, so every entry path
/// is that canonical root plus literal directory entry names.
pub fn wire_lexical(path: &Path) -> String {
    let s = path.to_string_lossy().into_owned();
    strip_unc(s).replace('\\', "/")
}

/// Convert a wire path back into something the OS will accept.
pub fn from_wire(s: &str) -> PathBuf {
    PathBuf::from(s)
}

/// `canonicalize` on Windows returns UNC paths (`\\?\C:\...`) which are ugly in
/// the UI and confuse string comparison against user-supplied paths.
#[cfg(windows)]
fn strip_unc(s: String) -> String {
    s.strip_prefix(r"\\?\").map(str::to_owned).unwrap_or(s)
}

#[cfg(not(windows))]
fn strip_unc(s: String) -> String {
    s
}

/// Is this a markdown file we're willing to render?
///
/// The single source of truth for the extension set — the scanner's filter, the
/// drop handler's filter, and the file-association list in `tauri.conf.json`
/// must all agree, so code paths reference this rather than inlining a match.
pub fn is_markdown(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|e| e.to_str())
            .map(str::to_ascii_lowercase)
            .as_deref(),
        Some("md" | "markdown" | "mdown" | "mkd")
    )
}

/// Display name for a path — the file/dir name, falling back to the whole path
/// for filesystem roots, which have no final component.
pub fn display_name(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string_lossy().into_owned())
}

/// Hidden in the dotfile sense. We skip these when scanning: a `.git` directory
/// full of markdown templates is noise, not content.
pub fn is_hidden(path: &Path) -> bool {
    path.file_name()
        .and_then(|n| n.to_str())
        .map(|n| n.starts_with('.'))
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;

    #[test]
    fn recognizes_markdown_extensions() {
        for name in ["a.md", "a.markdown", "a.mdown", "a.mkd"] {
            assert!(is_markdown(Path::new(name)), "{name} should be markdown");
        }
    }

    #[test]
    fn extension_match_is_case_insensitive() {
        // README.MD is common enough that missing it would be a visible bug.
        assert!(is_markdown(Path::new("README.MD")));
        assert!(is_markdown(Path::new("a.MarkDown")));
    }

    #[test]
    fn rejects_non_markdown_extensions() {
        for name in ["a.txt", "a.png", "a", "a.mdx", "md"] {
            assert!(!is_markdown(Path::new(name)), "{name} should not match");
        }
    }

    #[test]
    fn a_dotfile_named_only_md_is_not_markdown() {
        // `.md` has no stem, so `extension()` returns None — worth pinning since
        // it's an easy off-by-one in extension logic.
        assert!(!is_markdown(Path::new(".md")));
    }

    #[test]
    fn display_name_is_the_final_component() {
        assert_eq!(display_name(Path::new("/w/guide/deep.md")), "deep.md");
        assert_eq!(display_name(Path::new("/w")), "w");
    }

    #[test]
    fn display_name_falls_back_to_the_whole_path_at_the_root() {
        // Filesystem roots have no final component.
        assert_eq!(display_name(Path::new("/")), "/");
    }

    #[test]
    fn detects_hidden_names() {
        assert!(is_hidden(Path::new("/w/.git")));
        assert!(is_hidden(Path::new("/w/.secret.md")));
        assert!(!is_hidden(Path::new("/w/visible.md")));
    }

    #[test]
    fn wire_paths_use_forward_slashes() {
        let dir = TempDir::new("wire");
        let file = dir.write("a/b.md", "");

        let wire = wire(&file);

        assert!(!wire.contains('\\'), "got {wire}");
        assert!(wire.ends_with("/a/b.md"), "got {wire}");
    }

    #[test]
    fn wire_paths_are_absolute() {
        // JS keys its document cache and watch set by this string, so a relative
        // path would produce two identities for one file.
        let wire = wire(Path::new("relative.md"));
        assert!(Path::new(&wire).is_absolute(), "got {wire}");
    }

    #[test]
    fn wire_is_stable_for_equivalent_spellings() {
        // The reason normalization is centralized: two spellings reaching JS would
        // appear as two different files.
        let dir = TempDir::new("stable");
        let file = dir.write("a/b.md", "");
        let indirect = dir.path().join("a").join(".").join("b.md");

        assert_eq!(wire(&file), wire(&indirect));
    }

    #[test]
    fn canonical_tolerates_a_missing_path() {
        // custom.css is normalized before it exists, so this must not panic or
        // return something relative.
        let dir = TempDir::new("missing");
        let ghost = dir.path().join("not-yet.css");

        assert!(canonical(&ghost).is_absolute());
    }

    #[test]
    fn from_wire_round_trips() {
        let dir = TempDir::new("round-trip");
        let file = dir.write("a.md", "x");

        let restored = from_wire(&wire(&file));

        assert!(restored.exists(), "{restored:?} should exist");
    }

    #[test]
    fn absolute_within_resolves_against_the_given_base() {
        // The CLI case: `markling notes.md` run from /w must mean /w/notes.md, even
        // though the receiving process's own cwd is somewhere else entirely.
        assert_eq!(
            absolute_within(Path::new("notes.md"), Path::new("/w")),
            PathBuf::from("/w/notes.md")
        );
    }

    #[test]
    fn absolute_within_leaves_an_absolute_path_alone() {
        assert_eq!(
            absolute_within(Path::new("/elsewhere/a.md"), Path::new("/w")),
            PathBuf::from("/elsewhere/a.md")
        );
    }

    #[test]
    fn absolute_within_handles_dot_segments() {
        // Not normalized here — `wire`/`canonical` collapse these later. Pinned so a
        // future "tidy up" doesn't assume this function does it.
        assert_eq!(
            absolute_within(Path::new("./sub/../a.md"), Path::new("/w")),
            PathBuf::from("/w/./sub/../a.md")
        );
    }

    #[test]
    fn absolute_within_falls_back_when_the_base_is_unusable() {
        // The plugin yields an empty cwd if it couldn't read the caller's directory.
        // Falling back to the process cwd still produces an absolute path, which is
        // what every downstream consumer requires.
        assert!(absolute_within(Path::new("a.md"), Path::new("")).is_absolute());
        assert!(absolute_within(Path::new("a.md"), Path::new("relative/base")).is_absolute());
    }
}
