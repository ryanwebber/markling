//! Reading a single markdown document.
//!
//! Rust returns *text*, not HTML — parsing lives in JS (`marked` + DOMPurify) so
//! renderer features can be added without a Rust rebuild.

use serde::Serialize;
use std::path::Path;

use crate::error::{Error, Result};
use crate::paths;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Document {
    /// Normalized identity. JS keys its document cache by this.
    pub path: String,
    pub name: String,
    pub text: String,
    /// Bytes on disk. The frontend shows this in the error state for files it
    /// refuses to render, which is more useful than "too large".
    pub size: u64,
}

/// Refuse absurd files rather than hanging the webview on a 500 MB single-line
/// blob. Generous enough that no real document trips it.
const MAX_BYTES: u64 = 32 * 1024 * 1024;

#[tauri::command]
pub fn read_document(path: String) -> Result<Document> {
    read(&paths::from_wire(&path))
}

pub fn read(path: &Path) -> Result<Document> {
    let meta = std::fs::metadata(path).map_err(|e| Error::from_io(e, path))?;

    if meta.is_dir() {
        return Err(Error::NotAFile(path.display().to_string()));
    }

    let size = meta.len();
    if size > MAX_BYTES {
        return Err(Error::Io(format!(
            "{} is {} MB; refusing to load files over {} MB",
            path.display(),
            size / 1_048_576,
            MAX_BYTES / 1_048_576
        )));
    }

    // `read_to_string` fails with InvalidData on non-UTF-8, which `from_io`
    // maps to NotUtf8 — a case the UI reports rather than silently mangling.
    let text = std::fs::read_to_string(path).map_err(|e| Error::from_io(e, path))?;

    Ok(Document {
        path: paths::wire(path),
        name: paths::display_name(path),
        text,
        size,
    })
}

/// Read the first `max_bytes` of a document, for hover previews.
///
/// Separate from `read` because previews fire on pointer movement: reading a whole
/// file to show four lines would hammer the disk as the cursor crosses a sidebar.
///
/// Truncates on a character boundary — slicing raw bytes mid-sequence would
/// produce invalid UTF-8 and fail the read for any document containing non-ASCII.
#[tauri::command]
pub fn read_head(path: String, max_bytes: usize) -> Result<Document> {
    let path = paths::from_wire(&path);
    let meta = std::fs::metadata(&path).map_err(|e| Error::from_io(e, &path))?;

    if meta.is_dir() {
        return Err(Error::NotAFile(path.display().to_string()));
    }

    let mut file = std::fs::File::open(&path).map_err(|e| Error::from_io(e, &path))?;
    let mut buffer = vec![0u8; max_bytes.min(meta.len() as usize)];
    let read = std::io::Read::read(&mut file, &mut buffer)
        .map_err(|e| Error::from_io(e, &path))?;
    buffer.truncate(read);

    // Drop a trailing partial code point rather than lossily replacing it, which
    // would show a replacement character in the preview.
    let text = match std::str::from_utf8(&buffer) {
        Ok(text) => text.to_owned(),
        Err(err) => String::from_utf8_lossy(&buffer[..err.valid_up_to()]).into_owned(),
    };

    Ok(Document {
        path: paths::wire(&path),
        name: paths::display_name(&path),
        text,
        size: meta.len(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;

    #[test]
    fn reads_text_and_metadata() {
        let dir = TempDir::new("read");
        let file = dir.write("notes.md", "# Notes\n");

        let doc = read(&file).expect("read failed");

        assert_eq!(doc.text, "# Notes\n");
        assert_eq!(doc.name, "notes.md");
        assert_eq!(doc.size, 8);
        assert!(doc.path.ends_with("/notes.md"), "got {}", doc.path);
    }

    #[test]
    fn reads_an_empty_file() {
        let dir = TempDir::new("empty");
        let file = dir.write("empty.md", "");

        let doc = read(&file).expect("read failed");

        assert_eq!(doc.text, "");
        assert_eq!(doc.size, 0);
    }

    #[test]
    fn preserves_utf8_content() {
        let dir = TempDir::new("utf8");
        let file = dir.write("unicode.md", "# 日本語 — émoji 🎉\n");

        let doc = read(&file).expect("read failed");

        assert!(doc.text.contains("日本語"));
        assert!(doc.text.contains("🎉"));
    }

    #[test]
    fn a_missing_file_is_not_found() {
        let dir = TempDir::new("missing-doc");

        let result = read(&dir.path().join("ghost.md"));

        assert!(matches!(result, Err(Error::NotFound(_))));
    }

    #[test]
    fn a_directory_is_not_a_file() {
        let dir = TempDir::new("dir-doc");
        let sub = dir.mkdir("sub");

        let result = read(&sub);

        assert!(matches!(result, Err(Error::NotAFile(_))));
    }

    #[test]
    fn invalid_utf8_is_reported_rather_than_mangled() {
        // Silently replacing bytes with U+FFFD would render a corrupt document as
        // if it were fine; the UI needs to be able to say what happened.
        let dir = TempDir::new("bad-utf8");
        let file = dir.path().join("binary.md");
        std::fs::write(&file, [0xff, 0xfe, 0x00, 0x80]).expect("write failed");

        let result = read(&file);

        assert!(matches!(result, Err(Error::NotUtf8(_))), "got {result:?}");
    }

    #[test]
    fn reads_a_file_without_a_trailing_newline() {
        let dir = TempDir::new("no-newline");
        let file = dir.write("a.md", "no trailing newline");

        assert_eq!(read(&file).expect("read failed").text, "no trailing newline");
    }

    #[test]
    fn read_head_truncates_to_the_byte_limit() {
        let dir = TempDir::new("head");
        let file = dir.write("a.md", "0123456789abcdef");

        let doc = read_head(file.to_string_lossy().into_owned(), 10).expect("read failed");

        assert_eq!(doc.text, "0123456789");
    }

    #[test]
    fn read_head_reports_the_full_size_not_the_slice() {
        // The preview shows a fragment but "this file is 40KB" is about the file.
        let dir = TempDir::new("head-size");
        let file = dir.write("a.md", "0123456789abcdef");

        let doc = read_head(file.to_string_lossy().into_owned(), 4).expect("read failed");

        assert_eq!(doc.text.len(), 4);
        assert_eq!(doc.size, 16);
    }

    #[test]
    fn read_head_returns_a_whole_short_file() {
        let dir = TempDir::new("head-short");
        let file = dir.write("a.md", "# Short");

        let doc = read_head(file.to_string_lossy().into_owned(), 4096).expect("read failed");

        assert_eq!(doc.text, "# Short");
    }

    #[test]
    fn read_head_does_not_split_a_multibyte_character() {
        // A limit landing mid-sequence must drop the partial character, not emit
        // invalid UTF-8 or a replacement glyph. "日" is three bytes, so a limit of
        // 2 must yield an empty string rather than garbage.
        let dir = TempDir::new("head-utf8");
        let file = dir.write("a.md", "日本語");

        let doc = read_head(file.to_string_lossy().into_owned(), 2).expect("read failed");

        assert_eq!(doc.text, "");
    }

    #[test]
    fn read_head_keeps_whole_characters_up_to_the_limit() {
        let dir = TempDir::new("head-utf8-partial");
        let file = dir.write("a.md", "日本語");

        let doc = read_head(file.to_string_lossy().into_owned(), 4).expect("read failed");

        assert_eq!(doc.text, "日");
    }

    #[test]
    fn read_head_on_an_empty_file_is_empty() {
        let dir = TempDir::new("head-empty");
        let file = dir.write("a.md", "");

        let doc = read_head(file.to_string_lossy().into_owned(), 4096).expect("read failed");

        assert_eq!(doc.text, "");
    }

    #[test]
    fn read_head_reports_a_missing_file() {
        let dir = TempDir::new("head-missing");
        let path = dir.path().join("ghost.md").to_string_lossy().into_owned();

        assert!(matches!(read_head(path, 4096), Err(Error::NotFound(_))));
    }

    #[test]
    fn read_head_rejects_a_directory() {
        let dir = TempDir::new("head-dir");
        let sub = dir.mkdir("sub");

        assert!(matches!(
            read_head(sub.to_string_lossy().into_owned(), 4096),
            Err(Error::NotAFile(_))
        ));
    }
}
