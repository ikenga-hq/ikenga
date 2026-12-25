//! For tests: a real path in the form people and programs write it.

use std::path::{Path, PathBuf};

/// `path` with its links followed, as a person would write it.
pub(crate) fn real(path: &Path) -> PathBuf {
    PathBuf::from(typed(&path.canonicalize().unwrap()))
}

/// `path` without the long form (`\\?\C:\x`) in which Windows answers. In that form `/` and
/// `..` are names like any other, so a path that is to be climbed out of can't begin with it.
pub(crate) fn typed(path: &Path) -> String {
    let path = path.to_str().unwrap();
    match path.strip_prefix(r"\\?\") {
        Some(plain) if plain.as_bytes().get(1) == Some(&b':') => plain.to_string(),
        _ => path.to_string(),
    }
}
