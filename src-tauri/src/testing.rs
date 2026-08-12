//! Test-only helpers.
//!
//! A self-contained temp directory rather than the `tempfile` crate: the need is
//! small enough that a dependency isn't warranted, and this keeps the test build
//! free of one.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};

/// A directory removed on drop, so a failing test doesn't leak fixtures.
pub struct TempDir {
    path: PathBuf,
}

static COUNTER: AtomicU32 = AtomicU32::new(0);

impl TempDir {
    pub fn new(label: &str) -> Self {
        // pid + counter, not a random: unique across concurrent test binaries and
        // across the threads within one, without pulling in an RNG.
        let unique = COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "markling-test-{}-{}-{}",
            label,
            std::process::id(),
            unique
        ));

        // Clear any leftovers from a previously killed run.
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).expect("could not create temp dir");

        Self { path }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Create a file, including any parent directories, and write `contents`.
    pub fn write(&self, relative: &str, contents: &str) -> PathBuf {
        let target = self.path.join(relative);
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).expect("could not create parent dir");
        }
        std::fs::write(&target, contents).expect("could not write file");
        target
    }

    /// Create an empty directory, including parents.
    pub fn mkdir(&self, relative: &str) -> PathBuf {
        let target = self.path.join(relative);
        std::fs::create_dir_all(&target).expect("could not create dir");
        target
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}
