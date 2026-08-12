//! One error type for every command.
//!
//! Serializes to JS as `{ kind, message }` so the frontend can branch on `kind`
//! without string-matching prose. Every variant maps to a stable machine-readable
//! discriminant; `message` is for humans only and may change freely.

use serde::{Serialize, Serializer};

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("no such file or directory: {0}")]
    NotFound(String),

    #[error("permission denied: {0}")]
    PermissionDenied(String),

    #[error("expected a file but found a directory: {0}")]
    NotAFile(String),

    #[error("expected a directory but found a file: {0}")]
    NotADirectory(String),

    #[error("file is not valid UTF-8: {0}")]
    NotUtf8(String),

    #[error("could not determine the application config directory")]
    NoConfigDir,

    #[error("filesystem watch failed: {0}")]
    Watch(String),

    #[error("{0}")]
    Io(String),
}

impl Error {
    /// Stable discriminant for the frontend. Keep these in sync with
    /// `ErrorKind` in `src/bridge/types.ts`.
    fn kind(&self) -> &'static str {
        match self {
            Error::NotFound(_) => "notFound",
            Error::PermissionDenied(_) => "permissionDenied",
            Error::NotAFile(_) => "notAFile",
            Error::NotADirectory(_) => "notADirectory",
            Error::NotUtf8(_) => "notUtf8",
            Error::NoConfigDir => "noConfigDir",
            Error::Watch(_) => "watch",
            Error::Io(_) => "io",
        }
    }

    /// Classify a `std::io::Error` against the path it was raised for, so the
    /// frontend can distinguish "missing" from "unreadable" — the two cases it
    /// actually renders differently.
    pub fn from_io(err: std::io::Error, path: &std::path::Path) -> Self {
        let display = path.display().to_string();
        match err.kind() {
            std::io::ErrorKind::NotFound => Error::NotFound(display),
            std::io::ErrorKind::PermissionDenied => Error::PermissionDenied(display),
            std::io::ErrorKind::InvalidData => Error::NotUtf8(display),
            _ => Error::Io(format!("{}: {}", display, err)),
        }
    }
}

impl Serialize for Error {
    // Fully-qualified `std::result::Result` because the `Result<T>` alias at the
    // bottom of this module shadows it and takes only one parameter.
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        use serde::ser::SerializeStruct;
        let mut s = serializer.serialize_struct("Error", 2)?;
        s.serialize_field("kind", self.kind())?;
        s.serialize_field("message", &self.to_string())?;
        s.end()
    }
}

pub type Result<T> = std::result::Result<T, Error>;

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    fn kind_of(error: &Error) -> String {
        let json = serde_json::to_value(error).expect("serialize failed");
        json["kind"].as_str().expect("kind missing").to_owned()
    }

    #[test]
    fn serializes_to_kind_and_message() {
        // The frontend branches on `kind` and displays `message`; both must be
        // present or `asIpcError` falls back to a generic io error.
        let json = serde_json::to_value(Error::NotFound("/w/a.md".into()))
            .expect("serialize failed");

        assert_eq!(json["kind"], "notFound");
        assert!(json["message"].as_str().unwrap().contains("/w/a.md"));
    }

    #[test]
    fn every_variant_has_a_distinct_kind() {
        // A duplicated discriminant would make two failures indistinguishable to
        // the UI while still compiling.
        let variants = [
            Error::NotFound("p".into()),
            Error::PermissionDenied("p".into()),
            Error::NotAFile("p".into()),
            Error::NotADirectory("p".into()),
            Error::NotUtf8("p".into()),
            Error::NoConfigDir,
            Error::Watch("w".into()),
            Error::Io("i".into()),
        ];

        let kinds: Vec<String> = variants.iter().map(kind_of).collect();
        let mut unique = kinds.clone();
        unique.sort();
        unique.dedup();

        assert_eq!(kinds.len(), unique.len(), "duplicate kinds in {kinds:?}");
    }

    #[test]
    fn kinds_match_the_typescript_union() {
        // Mirrors `ErrorKind` in src/bridge/types.ts. These are a shared
        // vocabulary the compiler cannot check, so it's asserted here.
        let expected = [
            "notFound",
            "permissionDenied",
            "notAFile",
            "notADirectory",
            "notUtf8",
            "noConfigDir",
            "watch",
            "io",
        ];

        let actual = [
            kind_of(&Error::NotFound("p".into())),
            kind_of(&Error::PermissionDenied("p".into())),
            kind_of(&Error::NotAFile("p".into())),
            kind_of(&Error::NotADirectory("p".into())),
            kind_of(&Error::NotUtf8("p".into())),
            kind_of(&Error::NoConfigDir),
            kind_of(&Error::Watch("w".into())),
            kind_of(&Error::Io("i".into())),
        ];

        assert_eq!(actual.to_vec(), expected.to_vec());
    }

    #[test]
    fn classifies_io_errors_by_kind() {
        let path = Path::new("/w/a.md");

        let not_found =
            Error::from_io(std::io::Error::from(std::io::ErrorKind::NotFound), path);
        assert!(matches!(not_found, Error::NotFound(_)));

        let denied = Error::from_io(
            std::io::Error::from(std::io::ErrorKind::PermissionDenied),
            path,
        );
        assert!(matches!(denied, Error::PermissionDenied(_)));

        let invalid =
            Error::from_io(std::io::Error::from(std::io::ErrorKind::InvalidData), path);
        assert!(matches!(invalid, Error::NotUtf8(_)));
    }

    #[test]
    fn unclassified_io_errors_fall_back_to_io_and_keep_the_path() {
        let error = Error::from_io(
            std::io::Error::from(std::io::ErrorKind::OutOfMemory),
            Path::new("/w/a.md"),
        );

        assert!(matches!(error, Error::Io(_)));
        assert!(error.to_string().contains("/w/a.md"));
    }
}
