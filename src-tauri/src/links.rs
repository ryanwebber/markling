//! Resolving relative links.
//!
//! A markdown link like `[other](../notes/other.md)` has to become an absolute
//! path, and we have to know whether that path is inside the folder the user
//! opened — inside navigates in place, outside prompts and opens a new window.
//!
//! Canonicalization before the containment check is the load-bearing part. A
//! naive prefix comparison gets two things wrong:
//!   - `..` segments can escape the root while still *looking* like a child
//!     (`/w/guide/../../etc/passwd.md` starts with `/w/` as a string).
//!   - a symlink inside the root can point anywhere on disk.
//! Both would open a file the user never authorised, in the window they thought
//! was scoped to their folder.

use serde::Serialize;
use std::path::{Path, PathBuf};
use url::Url;

use crate::error::Result;
use crate::paths;

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Resolved {
    /// Exists and lives within the given root: navigate in place.
    Inside { path: String, root: String },
    /// Exists but outside every open root: prompt before opening.
    Outside { path: String },
    /// Nothing on disk at that path.
    Missing { path: String },
    /// Resolved to something we can't render — a directory or non-markdown file.
    Unsupported { path: String },
    /// Not a relative path at all (an absolute URL, say) — the caller handles it.
    External { href: String },
}

/// Split a link target into its path part and optional `#fragment`.
///
/// The fragment is returned so the caller can scroll to a heading after
/// navigating; it must not participate in path resolution.
pub fn split_fragment(href: &str) -> (&str, Option<&str>) {
    match href.split_once('#') {
        Some((path, fragment)) => (path, Some(fragment)),
        None => (href, None),
    }
}

/// True for anything that isn't a relative filesystem path.
///
/// Uses `Url::parse`, which only succeeds for an absolute URL — that's precisely
/// the "not a relative path" test, and it handles the scheme grammar correctly
/// rather than approximating it with string scanning.
fn is_external(href: &str) -> bool {
    // Protocol-relative and bare fragments aren't absolute URLs but still aren't
    // filesystem paths.
    if href.starts_with("//") || href.starts_with('#') {
        return true;
    }

    // A Windows path like `C:\notes\a.md` parses as a URL with scheme "c", so
    // single-letter schemes are treated as drive letters, not protocols.
    match Url::parse(href) {
        Ok(url) => url.scheme().len() > 1,
        Err(_) => false,
    }
}

/// Percent-decode a link target.
///
/// `[my notes](my%20notes.md)` must find `my notes.md`. Uses `percent-encoding`
/// rather than hand-rolled parsing: it handles multi-byte UTF-8 sequences and
/// leaves invalid escapes intact, so a literal `%` in a filename survives.
fn percent_decode(input: &str) -> String {
    percent_encoding::percent_decode_str(input)
        .decode_utf8_lossy()
        .into_owned()
}

/// Collapse `.` and `..` without touching the filesystem.
///
/// Applied before canonicalization so a path that doesn't exist still normalizes
/// sensibly — `canonicalize` fails outright on a missing path, and we need to
/// report *which* missing path was meant.
fn lexical_normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

/// Is `path` within `root`? Compares whole components, never raw strings.
///
/// `/w/notes` must not count as inside `/w/note`, which a `starts_with` on the
/// string form would wrongly accept.
pub fn contains(root: &Path, path: &Path) -> bool {
    path.strip_prefix(root).is_ok()
}

/// Resolve a link target found in `from` against a set of open roots.
#[tauri::command(async)]
pub fn resolve_relative(from: String, href: String, roots: Vec<String>) -> Result<Resolved> {
    let (target, _fragment) = split_fragment(&href);

    if target.is_empty() || is_external(target) {
        return Ok(Resolved::External { href });
    }

    let base = paths::from_wire(&from);
    // Links resolve against the *containing directory*, not the document itself.
    let base_dir = base.parent().unwrap_or(Path::new("/"));

    let decoded = percent_decode(target);
    let joined = base_dir.join(&decoded);
    let lexical = lexical_normalize(&joined);

    if !lexical.exists() {
        return Ok(Resolved::Missing {
            path: paths::wire(&lexical),
        });
    }

    // Only now canonicalize: this resolves symlinks, so the containment check
    // below sees where the file *actually* is.
    let real = paths::canonical(&lexical);

    if real.is_dir() || !paths::is_markdown(&real) {
        return Ok(Resolved::Unsupported {
            path: paths::wire(&real),
        });
    }

    for root in &roots {
        let root_path = paths::canonical(&paths::from_wire(root));
        if contains(&root_path, &real) {
            return Ok(Resolved::Inside {
                path: paths::wire(&real),
                root: paths::wire(&root_path),
            });
        }
    }

    Ok(Resolved::Outside {
        path: paths::wire(&real),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;

    fn resolve(dir: &TempDir, from: &str, href: &str) -> Resolved {
        let from = dir.path().join(from).to_string_lossy().into_owned();
        let root = dir.path().to_string_lossy().into_owned();
        resolve_relative(from, href.to_string(), vec![root]).expect("resolve failed")
    }

    #[test]
    fn splits_a_fragment() {
        assert_eq!(split_fragment("a.md#section"), ("a.md", Some("section")));
        assert_eq!(split_fragment("a.md"), ("a.md", None));
    }

    #[test]
    fn resolves_a_sibling_file() {
        let dir = TempDir::new("sibling");
        dir.write("index.md", "");
        dir.write("other.md", "");

        match resolve(&dir, "index.md", "other.md") {
            Resolved::Inside { path, .. } => assert!(path.ends_with("/other.md")),
            other => panic!("expected inside, got {other:?}"),
        }
    }

    #[test]
    fn resolves_an_explicitly_relative_path() {
        let dir = TempDir::new("dot-slash");
        dir.write("index.md", "");
        dir.write("other.md", "");

        assert!(matches!(
            resolve(&dir, "index.md", "./other.md"),
            Resolved::Inside { .. }
        ));
    }

    #[test]
    fn resolves_against_the_containing_directory() {
        // A link in guide/a.md pointing at "b.md" means guide/b.md, not /b.md.
        let dir = TempDir::new("relative-dir");
        dir.write("guide/a.md", "");
        dir.write("guide/b.md", "");

        match resolve(&dir, "guide/a.md", "b.md") {
            Resolved::Inside { path, .. } => assert!(path.ends_with("/guide/b.md")),
            other => panic!("expected inside, got {other:?}"),
        }
    }

    #[test]
    fn resolves_a_parent_traversal_that_stays_inside() {
        let dir = TempDir::new("parent");
        dir.write("guide/a.md", "");
        dir.write("top.md", "");

        match resolve(&dir, "guide/a.md", "../top.md") {
            Resolved::Inside { path, .. } => assert!(path.ends_with("/top.md")),
            other => panic!("expected inside, got {other:?}"),
        }
    }

    #[test]
    fn resolves_a_nested_descent() {
        let dir = TempDir::new("descend");
        dir.write("index.md", "");
        dir.write("guide/deep/a.md", "");

        assert!(matches!(
            resolve(&dir, "index.md", "guide/deep/a.md"),
            Resolved::Inside { .. }
        ));
    }

    #[test]
    fn a_traversal_escaping_the_root_is_outside() {
        // The security-relevant case: the joined path starts with the root as a
        // *string*, but resolves outside it. A prefix comparison would wrongly
        // report this as inside and open it in the scoped window.
        let outer = TempDir::new("escape-outer");
        outer.write("secret.md", "");
        let root = outer.mkdir("root");
        std::fs::write(root.join("index.md"), "").expect("write failed");

        let from = root.join("index.md").to_string_lossy().into_owned();
        let roots = vec![root.to_string_lossy().into_owned()];

        let resolved =
            resolve_relative(from, "../secret.md".to_string(), roots).expect("resolve failed");

        assert!(matches!(resolved, Resolved::Outside { .. }), "got {resolved:?}");
    }

    #[test]
    fn an_absolute_path_outside_every_root_is_outside() {
        // `Path::join` with an absolute argument discards the base, so an
        // absolute link target resolves to itself — and is then correctly judged
        // against the roots. Worth pinning: it reaches the same verdict as a
        // relative escape but by a different route.
        let a = TempDir::new("root-a");
        let b = TempDir::new("root-b");
        a.write("index.md", "");
        let target = b.write("elsewhere.md", "");

        let from = a.path().join("index.md").to_string_lossy().into_owned();
        let roots = vec![a.path().to_string_lossy().into_owned()];

        let resolved = resolve_relative(from, target.to_string_lossy().into_owned(), roots)
            .expect("resolve failed");

        assert!(matches!(resolved, Resolved::Outside { .. }), "got {resolved:?}");
    }

    #[test]
    fn matches_against_several_roots() {
        let a = TempDir::new("multi-a");
        let b = TempDir::new("multi-b");
        a.write("index.md", "");
        b.write("target.md", "");

        let from = a.path().join("index.md").to_string_lossy().into_owned();
        let roots = vec![
            a.path().to_string_lossy().into_owned(),
            b.path().to_string_lossy().into_owned(),
        ];
        // Reach into b via an explicit relative traversal.
        let href = format!(
            "../{}/target.md",
            b.path().file_name().unwrap().to_string_lossy()
        );

        let resolved = resolve_relative(from, href, roots).expect("resolve failed");

        match resolved {
            Resolved::Inside { root, .. } => {
                assert!(root.ends_with(&*b.path().file_name().unwrap().to_string_lossy()))
            }
            other => panic!("expected inside, got {other:?}"),
        }
    }

    #[test]
    fn a_missing_file_reports_the_path_it_looked_for() {
        // The UI says "guide/ghost.md doesn't exist", so the resolved path
        // matters, not just the failure.
        let dir = TempDir::new("missing-link");
        dir.write("index.md", "");

        match resolve(&dir, "index.md", "ghost.md") {
            Resolved::Missing { path } => assert!(path.ends_with("/ghost.md")),
            other => panic!("expected missing, got {other:?}"),
        }
    }

    #[test]
    fn a_directory_is_unsupported() {
        let dir = TempDir::new("dir-link");
        dir.write("index.md", "");
        dir.mkdir("guide");

        assert!(matches!(
            resolve(&dir, "index.md", "guide"),
            Resolved::Unsupported { .. }
        ));
    }

    #[test]
    fn a_non_markdown_file_is_unsupported() {
        let dir = TempDir::new("png-link");
        dir.write("index.md", "");
        dir.write("logo.png", "");

        assert!(matches!(
            resolve(&dir, "index.md", "logo.png"),
            Resolved::Unsupported { .. }
        ));
    }

    #[test]
    fn percent_escapes_are_decoded() {
        let dir = TempDir::new("percent");
        dir.write("index.md", "");
        dir.write("my notes.md", "");

        match resolve(&dir, "index.md", "my%20notes.md") {
            Resolved::Inside { path, .. } => assert!(path.ends_with("/my notes.md")),
            other => panic!("expected inside, got {other:?}"),
        }
    }

    #[test]
    fn an_invalid_percent_escape_passes_through() {
        // A literal `%` in a filename must not be mangled into nothing.
        assert_eq!(percent_decode("100%.md"), "100%.md");
        assert_eq!(percent_decode("a%zz.md"), "a%zz.md");
    }

    #[test]
    fn decodes_multibyte_percent_escapes() {
        // Hand-rolled byte-at-a-time decoding gets this wrong; percent-encoding
        // reassembles the UTF-8 sequence.
        assert_eq!(percent_decode("%E6%97%A5%E6%9C%AC.md"), "日本.md");
    }

    #[test]
    fn a_windows_drive_letter_is_not_a_url_scheme() {
        // `C:\notes\a.md` parses as a URL with scheme "c". Treating it as
        // external would make absolute Windows paths silently unopenable, so
        // single-letter schemes are drive letters.
        assert!(!is_external(r"C:\notes\a.md"));
        assert!(!is_external("C:/notes/a.md"));
    }

    #[test]
    fn multi_letter_schemes_are_external() {
        assert!(is_external("https://tauri.app"));
        assert!(is_external("mailto:a@b.test"));
        assert!(is_external("file:///etc/hosts"));
    }

    #[test]
    fn plain_relative_paths_are_not_external() {
        for href in ["a.md", "./a.md", "../a.md", "guide/a.md", "my notes.md"] {
            assert!(!is_external(href), "{href} should not be external");
        }
    }

    #[test]
    fn a_fragment_is_ignored_for_resolution() {
        let dir = TempDir::new("fragment");
        dir.write("index.md", "");
        dir.write("other.md", "");

        assert!(matches!(
            resolve(&dir, "index.md", "other.md#section"),
            Resolved::Inside { .. }
        ));
    }

    #[test]
    fn external_schemes_are_passed_back_untouched() {
        let dir = TempDir::new("external");
        dir.write("index.md", "");

        for href in [
            "https://tauri.app",
            "http://example.test",
            "mailto:a@b.test",
            "//cdn.example.test/x",
        ] {
            match resolve(&dir, "index.md", href) {
                Resolved::External { href: got } => assert_eq!(got, href),
                other => panic!("{href} should be external, got {other:?}"),
            }
        }
    }

    #[test]
    fn a_bare_fragment_is_external() {
        // In-document anchors are the owner's business, not a file lookup.
        let dir = TempDir::new("anchor");
        dir.write("index.md", "");

        assert!(matches!(
            resolve(&dir, "index.md", "#section"),
            Resolved::External { .. }
        ));
    }

    #[test]
    fn an_empty_href_is_external() {
        let dir = TempDir::new("empty-href");
        dir.write("index.md", "");

        assert!(matches!(
            resolve(&dir, "index.md", ""),
            Resolved::External { .. }
        ));
    }

    #[test]
    fn contains_respects_component_boundaries() {
        // `/w/notes` is not inside `/w/note`, though the strings prefix-match.
        assert!(!contains(Path::new("/w/note"), Path::new("/w/notes/a.md")));
        assert!(contains(Path::new("/w/note"), Path::new("/w/note/a.md")));
    }

    #[test]
    fn a_root_contains_itself() {
        assert!(contains(Path::new("/w"), Path::new("/w")));
    }

    #[test]
    fn lexical_normalize_collapses_traversals() {
        assert_eq!(
            lexical_normalize(Path::new("/w/guide/../top.md")),
            PathBuf::from("/w/top.md")
        );
        assert_eq!(
            lexical_normalize(Path::new("/w/./a.md")),
            PathBuf::from("/w/a.md")
        );
    }

    #[test]
    fn resolved_serializes_with_a_kind_tag() {
        let json = serde_json::to_string(&Resolved::Outside {
            path: "/w/a.md".into(),
        })
        .expect("serialize failed");

        assert!(json.contains(r#""kind":"outside""#), "got {json}");
    }
}
