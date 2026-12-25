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

/// `folder` by the address this same computer has in the network, which is another computer as
/// far as Windows is concerned. It is there, so asking for it would show.
#[cfg(windows)]
pub(crate) fn on_another_computer(folder: &Path) -> PathBuf {
    let plain = typed(&folder.canonicalize().unwrap());
    let (drive, rest) = plain.split_at(1);
    let there = PathBuf::from(format!(r"\\127.0.0.1\{drive}${}", &rest[1..]));
    assert!(there.exists(), "nothing would show that it was asked for");
    there
}

/// A link to `folder` there. Making one needs an administrator, as the runner for the tests is.
#[cfg(windows)]
pub(crate) fn link_to_another_computer(folder: &Path, link: &Path) {
    std::os::windows::fs::symlink_dir(on_another_computer(folder), link).unwrap();
}
