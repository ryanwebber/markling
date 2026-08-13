//! Folder traversal, behind a trait so the strategy can be replaced.
//!
//! v1 is a synchronous `walkdir` pass, fine up to ~10k entries. When that stops
//! being true, register a different `FolderScanner` (a sidecar shelling out to
//! `fd`, say) in `lib.rs` — nothing above this trait changes, because the *wire
//! format* is the real contract and it's specified for the future
//! implementation, not this one. See `working/architecture.md` §11.

use serde::Serialize;
use std::path::Path;
use walkdir::WalkDir;

use crate::error::{Error, Result};
use crate::paths;

/// A node in the pruned tree. Mirrors `TreeNode` in `src/bridge/types.ts`.
#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum TreeNode {
    File {
        path: String,
        name: String,
    },
    Dir {
        path: String,
        name: String,
        children: Vec<TreeNode>,
        /// Whether `children` is complete. Always `true` from `WalkdirScanner`,
        /// which is eager. A lazy provider sends `false` with an empty vec to
        /// mean "not fetched yet" — distinct from "empty", which pruning has
        /// already made impossible here.
        loaded: bool,
    },
}

impl TreeNode {
    /// Sort key: directories before files, then case-insensitive by name.
    ///
    /// Ordering lives here rather than in the walker because a future streaming
    /// scanner receives results in arrival order and must sort by the same rule.
    /// `state/tree.ts` mirrors it for trees assembled on the JS side.
    fn sort_key(&self) -> (u8, String) {
        match self {
            TreeNode::Dir { name, .. } => (0, name.to_lowercase()),
            TreeNode::File { name, .. } => (1, name.to_lowercase()),
        }
    }

    fn sort_recursive(nodes: &mut Vec<TreeNode>) {
        nodes.sort_by_key(|n| n.sort_key());
        for node in nodes.iter_mut() {
            if let TreeNode::Dir { children, .. } = node {
                Self::sort_recursive(children);
            }
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderTree {
    pub path: String,
    pub name: String,
    pub children: Vec<TreeNode>,
    /// A limit was hit, so the tree is incomplete. Lets the UI distinguish
    /// "no markdown here" from "we stopped looking" — which it cannot do from
    /// an empty child list alone.
    pub truncated: bool,
}

#[derive(Debug, Clone)]
pub struct ScanOptions {
    pub max_depth: usize,
    pub max_entries: usize,
    pub follow_symlinks: bool,
    pub ignore_hidden: bool,
}

impl Default for ScanOptions {
    fn default() -> Self {
        Self {
            max_depth: 16,
            max_entries: 20_000,
            follow_symlinks: false,
            ignore_hidden: true,
        }
    }
}

/// The traversal seam. Swap the registered implementation to change strategy.
pub trait FolderScanner: Send + Sync {
    fn scan(&self, root: &Path, opts: &ScanOptions) -> Result<FolderTree>;
}

/// Scan options as they arrive over IPC.
///
/// Separate from `ScanOptions` because every field is optional on the wire: a caller
/// asking only for `maxDepth: 1` (the boot-time entry-point probe) shouldn't have to
/// restate the caps it doesn't care about. Absent fields fall back to the defaults.
#[derive(Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanRequest {
    pub max_depth: Option<usize>,
    pub max_entries: Option<usize>,
    pub follow_symlinks: Option<bool>,
    pub ignore_hidden: Option<bool>,
}

impl From<ScanRequest> for ScanOptions {
    fn from(req: ScanRequest) -> Self {
        let defaults = ScanOptions::default();
        Self {
            max_depth: req.max_depth.unwrap_or(defaults.max_depth),
            max_entries: req.max_entries.unwrap_or(defaults.max_entries),
            follow_symlinks: req.follow_symlinks.unwrap_or(defaults.follow_symlinks),
            ignore_hidden: req.ignore_hidden.unwrap_or(defaults.ignore_hidden),
        }
    }
}

/// v1: synchronous `walkdir`, pruning as it unwinds.
pub struct WalkdirScanner;

impl FolderScanner for WalkdirScanner {
    fn scan(&self, root: &Path, opts: &ScanOptions) -> Result<FolderTree> {
        let meta = std::fs::metadata(root).map_err(|e| Error::from_io(e, root))?;
        if !meta.is_dir() {
            return Err(Error::NotADirectory(root.display().to_string()));
        }

        // Canonicalized **once**, here, and walked from — so every entry path below is
        // already canonical and needs no syscall of its own.
        //
        // This is the whole reason `wire_lexical` exists. `wire()` canonicalizes, and
        // calling it per node cost 336ms of a 442ms scan across 26k nodes; the root is
        // the only path that can't be derived.
        let root = paths::canonical(root);
        let root = root.as_path();

        // Collect first, build second.
        //
        // Pruning requires post-order: you cannot know a directory has no `.md`
        // descendant until you have descended it. `walkdir`'s `contents_first`
        // gives us children before parents, so a single pass can drop childless
        // directories as it unwinds — no second sweep over the tree.
        let mut walker = WalkDir::new(root)
            .max_depth(opts.max_depth)
            .follow_links(opts.follow_symlinks)
            .contents_first(true)
            .into_iter();

        // Directory path -> its surviving children, filled in as we unwind.
        let mut pending: std::collections::HashMap<std::path::PathBuf, Vec<TreeNode>> =
            std::collections::HashMap::new();
        let mut nodes_kept = 0usize;
        let mut truncated = false;

        loop {
            let entry = match walker.next() {
                None => break,
                // An unreadable subdirectory shouldn't fail the whole scan —
                // skip it and keep the rest of the tree.
                Some(Err(_)) => continue,
                Some(Ok(entry)) => entry,
            };

            let path = entry.path();

            if path == root {
                continue;
            }

            if opts.ignore_hidden && paths::is_hidden(path) {
                // `contents_first` means we meet a hidden dir *after* its
                // contents, too late to `skip_current_dir`. Dropping its
                // accumulated children here achieves the same pruning.
                if entry.file_type().is_dir() {
                    pending.remove(path);
                }
                continue;
            }

            let parent = match path.parent() {
                Some(p) => p.to_path_buf(),
                None => continue,
            };

            if entry.file_type().is_dir() {
                // The pruning invariant: a directory survives only if it has a
                // markdown descendant at some depth. Since children are already
                // pruned by the time we get here, "has surviving children" is
                // exactly that test.
                if let Some(children) = pending.remove(path) {
                    if !children.is_empty() {
                        pending.entry(parent).or_default().push(TreeNode::Dir {
                            path: paths::wire_lexical(path),
                            name: paths::display_name(path),
                            children,
                            loaded: true,
                        });
                        nodes_kept += 1;
                    }
                }
            } else if entry.file_type().is_file() && paths::is_markdown(path) {
                pending.entry(parent).or_default().push(TreeNode::File {
                    path: paths::wire_lexical(path),
                    name: paths::display_name(path),
                });
                nodes_kept += 1;
            }

            // Counts nodes we **kept**, not entries we looked at.
            //
            // Counting entries spent the budget on paths that get thrown away: a
            // `node_modules` with 20k non-markdown files could truncate a tree that
            // yielded almost no nodes, and the UI would report a folder as incomplete
            // when it had in fact been scanned exhaustively. The cap now means what
            // `truncated` claims — "there is more markdown than we will show you".
            if nodes_kept >= opts.max_entries {
                truncated = true;
                break;
            }
        }

        let mut children = pending.remove(root).unwrap_or_default();
        TreeNode::sort_recursive(&mut children);

        Ok(FolderTree {
            path: paths::wire_lexical(root),
            name: paths::display_name(root),
            children,
            truncated,
        })
    }
}

/// Scan a folder off the main thread.
///
/// **The `(async)` is the whole reason a large tree doesn't freeze the window.** A
/// plain `#[tauri::command]` on a sync function expands to a blocking call inside the
/// IPC handler, so a deep scan would run on Tauri's main thread; `(async)` makes the
/// macro spawn it on the Tokio runtime. The body is unchanged and needn't be async.
///
/// This is what lets the scan take as long as it takes: nothing the user can see is
/// waiting on it. Removing the attribute is a silent, invisible regression — there is
/// no test that can catch it, because threading isn't observable from a unit test.
#[tauri::command(async)]
pub fn read_folder(
    scanner: tauri::State<'_, Box<dyn FolderScanner>>,
    path: String,
    opts: Option<ScanRequest>,
) -> Result<FolderTree> {
    let options = opts.map(Into::into).unwrap_or_default();
    scanner.scan(&paths::from_wire(&path), &options)
}

/// Classify a dropped or CLI-supplied path so JS knows whether to open a
/// document or scan a folder. Batched because drops and argv arrive in groups,
/// and one IPC round-trip beats N.
#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum PathKind {
    File { path: String, name: String },
    Folder { path: String, name: String },
    /// Exists but isn't markdown or a directory — reported so the UI can say
    /// why nothing happened rather than dropping it silently.
    Unsupported { path: String, name: String },
    Missing { path: String },
}

/// Off the main thread: one `stat` per path, and a drop can carry hundreds.
#[tauri::command(async)]
pub fn classify_paths(paths_in: Vec<String>) -> Vec<PathKind> {
    paths_in
        .iter()
        .map(|p| {
            let path = paths::from_wire(p);
            match std::fs::metadata(&path) {
                Err(_) => PathKind::Missing {
                    path: paths::wire(&path),
                },
                Ok(meta) if meta.is_dir() => PathKind::Folder {
                    path: paths::wire(&path),
                    name: paths::display_name(&path),
                },
                Ok(_) if paths::is_markdown(&path) => PathKind::File {
                    path: paths::wire(&path),
                    name: paths::display_name(&path),
                },
                Ok(_) => PathKind::Unsupported {
                    path: paths::wire(&path),
                    name: paths::display_name(&path),
                },
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;

    /// Node names at one level, in the order the scanner returned them.
    fn names(nodes: &[TreeNode]) -> Vec<&str> {
        nodes
            .iter()
            .map(|n| match n {
                TreeNode::File { name, .. } => name.as_str(),
                TreeNode::Dir { name, .. } => name.as_str(),
            })
            .collect()
    }

    fn children_of<'a>(nodes: &'a [TreeNode], name: &str) -> &'a [TreeNode] {
        nodes
            .iter()
            .find_map(|n| match n {
                TreeNode::Dir {
                    name: n, children, ..
                } if n == name => Some(children.as_slice()),
                _ => None,
            })
            .unwrap_or_else(|| panic!("no directory named {name}"))
    }

    fn scan(dir: &TempDir) -> FolderTree {
        WalkdirScanner
            .scan(dir.path(), &ScanOptions::default())
            .expect("scan failed")
    }

    #[test]
    fn includes_only_markdown_files() {
        let dir = TempDir::new("only-md");
        dir.write("keep.md", "# Keep");
        dir.write("skip.txt", "no");
        dir.write("skip.png", "no");

        assert_eq!(names(&scan(&dir).children), vec!["keep.md"]);
    }

    #[test]
    fn recognizes_all_markdown_extensions() {
        let dir = TempDir::new("extensions");
        dir.write("a.md", "");
        dir.write("b.markdown", "");
        dir.write("c.mdown", "");
        dir.write("d.mkd", "");

        assert_eq!(scan(&dir).children.len(), 4);
    }

    #[test]
    fn extension_match_is_case_insensitive() {
        let dir = TempDir::new("case-ext");
        dir.write("README.MD", "");

        assert_eq!(names(&scan(&dir).children), vec!["README.MD"]);
    }

    #[test]
    fn prunes_directories_with_no_markdown() {
        // The pruning invariant. Without it, a tree is full of empty
        // node_modules-shaped noise.
        let dir = TempDir::new("prune");
        dir.write("keep.md", "");
        dir.write("assets/logo.png", "");
        dir.mkdir("empty");

        let tree = scan(&dir);
        let names = names(&tree.children);
        assert!(!names.contains(&"assets"), "got {names:?}");
        assert!(!names.contains(&"empty"), "got {names:?}");
    }

    #[test]
    fn keeps_directories_with_a_deep_markdown_descendant() {
        // "At any depth" is the part that requires post-order traversal: you
        // cannot know a directory qualifies until you have descended it.
        let dir = TempDir::new("deep");
        dir.write("a/b/c/deep.md", "# Deep");

        let root = scan(&dir);
        let a = children_of(&root.children, "a");
        let b = children_of(a, "b");
        let c = children_of(b, "c");
        assert_eq!(names(c), vec!["deep.md"]);
    }

    #[test]
    fn prunes_a_branch_whose_only_leaf_is_not_markdown() {
        let dir = TempDir::new("deep-prune");
        dir.write("keep.md", "");
        dir.write("a/b/c/image.png", "");

        assert_eq!(names(&scan(&dir).children), vec!["keep.md"]);
    }

    #[test]
    fn orders_directories_before_files_then_case_insensitively() {
        // Mirrors `compareNodes` in src/state/tree.ts. The two must agree: a
        // future streaming scanner sorts with the shared rule, not the walker's.
        let dir = TempDir::new("order");
        dir.write("Beta.md", "");
        dir.write("alpha.md", "");
        dir.write("zeta/inner.md", "");

        assert_eq!(
            names(&scan(&dir).children),
            vec!["zeta", "alpha.md", "Beta.md"]
        );
    }

    #[test]
    fn skips_hidden_directories() {
        let dir = TempDir::new("hidden");
        dir.write("visible.md", "");
        dir.write(".git/template.md", "");

        assert_eq!(names(&scan(&dir).children), vec!["visible.md"]);
    }

    #[test]
    fn skips_hidden_files() {
        let dir = TempDir::new("hidden-file");
        dir.write(".secret.md", "");
        dir.write("visible.md", "");

        assert_eq!(names(&scan(&dir).children), vec!["visible.md"]);
    }

    #[test]
    fn marks_directories_as_loaded() {
        // The eager scanner always returns complete children. A lazy provider
        // uses `loaded: false` to mean "not fetched yet" — a distinction the
        // frontend switches on.
        let dir = TempDir::new("loaded");
        dir.write("a/inner.md", "");

        match &scan(&dir).children[0] {
            TreeNode::Dir { loaded, .. } => assert!(*loaded),
            other => panic!("expected a directory, got {other:?}"),
        }
    }

    #[test]
    fn reports_truncation_when_the_entry_cap_is_hit() {
        // `truncated` is what lets the UI distinguish "no markdown here" from
        // "we stopped looking".
        let dir = TempDir::new("truncate");
        for i in 0..10 {
            dir.write(&format!("file{i}.md"), "");
        }

        let opts = ScanOptions {
            max_entries: 3,
            ..ScanOptions::default()
        };
        let tree = WalkdirScanner.scan(dir.path(), &opts).expect("scan failed");

        assert!(tree.truncated);
    }

    #[test]
    fn the_cap_counts_kept_nodes_not_entries_walked() {
        // The bug this replaces: the cap was spent on entries that pruning then threw
        // away, so a folder full of non-markdown files could report `truncated` after
        // having been scanned exhaustively — the UI would claim a complete tree was
        // incomplete.
        //
        // 40 non-markdown files against a cap of 5, with only two markdown files to
        // keep. Counting entries trips the cap; counting kept nodes does not.
        let dir = TempDir::new("cap-kept");
        for i in 0..40 {
            dir.write(&format!("noise{i}.txt"), "");
        }
        dir.write("a.md", "");
        dir.write("b.md", "");

        let opts = ScanOptions {
            max_entries: 5,
            ..ScanOptions::default()
        };
        let tree = WalkdirScanner.scan(dir.path(), &opts).expect("scan failed");

        assert!(!tree.truncated, "a pruned tree should not report truncation");
        assert_eq!(names(&tree.children), vec!["a.md", "b.md"]);
    }

    #[test]
    fn a_pruned_directory_does_not_consume_the_cap() {
        // Same rule one level down: descending a directory that survives pruning
        // shouldn't charge for the files it discards.
        let dir = TempDir::new("cap-pruned-dir");
        for i in 0..30 {
            dir.write(&format!("assets/img{i}.png"), "");
        }
        dir.write("keep.md", "");

        let opts = ScanOptions {
            max_entries: 4,
            ..ScanOptions::default()
        };
        let tree = WalkdirScanner.scan(dir.path(), &opts).expect("scan failed");

        assert!(!tree.truncated);
        assert_eq!(names(&tree.children), vec!["keep.md"]);
    }

    #[test]
    fn does_not_report_truncation_for_a_complete_scan() {
        let dir = TempDir::new("no-truncate");
        dir.write("a.md", "");

        assert!(!scan(&dir).truncated);
    }

    #[test]
    fn respects_max_depth() {
        let dir = TempDir::new("depth");
        dir.write("top.md", "");
        dir.write("a/b/deep.md", "");

        let opts = ScanOptions {
            max_depth: 1,
            ..ScanOptions::default()
        };
        let tree = WalkdirScanner.scan(dir.path(), &opts).expect("scan failed");

        assert_eq!(names(&tree.children), vec!["top.md"]);
    }

    #[test]
    fn an_empty_directory_scans_to_an_empty_tree() {
        let dir = TempDir::new("empty-root");
        assert!(scan(&dir).children.is_empty());
    }

    #[test]
    fn scanning_a_file_is_an_error() {
        let dir = TempDir::new("not-a-dir");
        let file = dir.write("a.md", "");

        let result = WalkdirScanner.scan(&file, &ScanOptions::default());

        assert!(matches!(result, Err(Error::NotADirectory(_))));
    }

    #[test]
    fn scanning_a_missing_directory_is_not_found() {
        let dir = TempDir::new("missing");
        let result = WalkdirScanner.scan(&dir.path().join("nope"), &ScanOptions::default());

        assert!(matches!(result, Err(Error::NotFound(_))));
    }

    #[test]
    fn emitted_paths_are_forward_slashed_and_absolute() {
        // `path` is the identity JS keys its caches by, so this is a contract.
        let dir = TempDir::new("wire-paths");
        dir.write("a/inner.md", "");

        let tree = scan(&dir);
        let a = children_of(&tree.children, "a");
        match &a[0] {
            TreeNode::File { path, .. } => {
                assert!(!path.contains('\\'), "got {path}");
                assert!(path.ends_with("/a/inner.md"), "got {path}");
            }
            other => panic!("expected a file, got {other:?}"),
        }
    }

    #[test]
    fn child_paths_are_prefixed_by_the_canonical_root() {
        // The invariant that makes `wire_lexical` safe here: the root is canonicalized
        // once and every child path is that root plus literal entry names. If a child
        // path ever stopped being derived from the walked root, it could reach JS
        // un-normalized — two spellings of one file, which reads as two files.
        let dir = TempDir::new("wire-prefix");
        dir.write("a/b/inner.md", "");

        let tree = scan(&dir);
        let a = children_of(&tree.children, "a");
        let b = children_of(a, "b");

        match &b[0] {
            TreeNode::File { path, .. } => {
                assert!(
                    path.starts_with(&tree.path),
                    "{path} is not under root {}",
                    tree.path
                );
            }
            other => panic!("expected a file, got {other:?}"),
        }
    }

    #[test]
    #[cfg(unix)]
    fn a_symlinked_root_is_resolved_to_its_target() {
        // The root *is* canonicalized, so opening a symlink to a folder yields the
        // target's path. That keeps identity stable when the same folder is reached
        // both directly and through a link — otherwise the document cache would hold
        // two entries for one file.
        let dir = TempDir::new("symlink-root");
        let real = dir.mkdir("real");
        std::fs::write(real.join("a.md"), "").expect("write failed");
        let link = dir.path().join("link");
        std::os::unix::fs::symlink(&real, &link).expect("symlink failed");

        let tree = WalkdirScanner
            .scan(&link, &ScanOptions::default())
            .expect("scan failed");

        assert!(tree.path.ends_with("/real"), "got {}", tree.path);
        // And children are derived from the resolved root, not the link.
        match &tree.children[0] {
            TreeNode::File { path, .. } => {
                assert!(path.contains("/real/"), "got {path}");
            }
            other => panic!("expected a file, got {other:?}"),
        }
    }

    #[test]
    fn classify_paths_distinguishes_every_case() {
        let dir = TempDir::new("classify");
        let md = dir.write("note.md", "");
        let png = dir.write("logo.png", "");
        let folder = dir.mkdir("sub");
        let missing = dir.path().join("ghost.md");

        let kinds = classify_paths(vec![
            md.to_string_lossy().into_owned(),
            png.to_string_lossy().into_owned(),
            folder.to_string_lossy().into_owned(),
            missing.to_string_lossy().into_owned(),
        ]);

        assert!(matches!(kinds[0], PathKind::File { .. }));
        assert!(matches!(kinds[1], PathKind::Unsupported { .. }));
        assert!(matches!(kinds[2], PathKind::Folder { .. }));
        assert!(matches!(kinds[3], PathKind::Missing { .. }));
    }

    #[test]
    fn tree_nodes_serialize_with_a_kind_tag() {
        // The frontend's TreeNode is a discriminated union on `kind`; without the
        // tag, every consumer breaks at runtime while Rust still compiles.
        let node = TreeNode::File {
            path: "/w/a.md".into(),
            name: "a.md".into(),
        };

        let json = serde_json::to_string(&node).expect("serialize failed");

        assert!(json.contains(r#""kind":"file""#), "got {json}");
    }
}
