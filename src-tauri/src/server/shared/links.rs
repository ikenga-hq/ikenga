//! Links in the file system: taken away and replaced as themselves, never followed.
//!
//! On Windows a link to a folder, a junction too, is a kind of folder: `remove_file` is
//! refused ("access denied"), and `remove_dir` takes the link and leaves what it leads to.
//! Rust says `is_symlink` for both, by the mark a link has as standing for another name;
//! a file that OneDrive keeps online hasn't got that mark. (Read in Rust 1.97's
//! `sys/fs/windows.rs`: `FileType::new`, `unlink`, `rmdir`.)

use std::io;
use std::path::Path;

pub(crate) fn is_link(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_symlink())
}

/// Takes away the link at `path`. Anything that is no link is left and is an error.
pub(crate) fn remove_link(path: &Path) -> io::Result<()> {
    let kind = std::fs::symlink_metadata(path)?.file_type();
    if !kind.is_symlink() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "not a link, so it was left",
        ));
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::FileTypeExt;
        if kind.is_symlink_dir() {
            return std::fs::remove_dir(path);
        }
    }
    std::fs::remove_file(path)
}

/// Moves `new` to `at`, where a link may be: that one goes. When the system won't put one
/// over the other, the old link steps aside first, and comes back if that fails as well.
pub(crate) fn put_over_link(new: &Path, at: &Path, aside: &Path) -> io::Result<()> {
    put_over_link_by(new, at, aside, |a, b| std::fs::rename(a, b))
}

fn put_over_link_by(
    new: &Path,
    at: &Path,
    aside: &Path,
    rename: impl Fn(&Path, &Path) -> io::Result<()>,
) -> io::Result<()> {
    let Err(first) = rename(new, at) else {
        return Ok(());
    };
    if !is_link(at) || rename(at, aside).is_err() {
        return Err(first);
    }
    match rename(new, at) {
        Ok(()) => {
            if let Err(e) = remove_link(aside) {
                tracing::warn!("old link left at {}: {e}", aside.display());
            }
            Ok(())
        }
        Err(e) => {
            if let Err(back) = rename(aside, at) {
                tracing::warn!("link left at {}: {back}", aside.display());
            }
            Err(e)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[cfg(unix)]
    use std::os::unix::fs::symlink as link_dir;
    #[cfg(windows)]
    use std::os::windows::fs::symlink_dir as link_dir;

    #[test]
    fn a_link_to_a_folder_goes_and_the_folder_stays() {
        let tmp = tempfile::tempdir().unwrap();
        let at = |n: &str| tmp.path().join(n);
        fs::create_dir(at("folder")).unwrap();
        fs::write(at("folder").join("kept"), "x").unwrap();
        link_dir(at("folder"), at("link")).unwrap();
        link_dir(at("nowhere"), at("dead")).unwrap();
        remove_link(&at("link")).unwrap();
        remove_link(&at("dead")).unwrap();
        assert!(!is_link(&at("link")) && !is_link(&at("dead")));
        assert!(at("folder").join("kept").exists());
    }

    /// What `mklink /J` makes, which needs no special right.
    #[cfg(windows)]
    #[test]
    fn a_junction_goes_and_its_folder_stays() {
        let tmp = tempfile::tempdir().unwrap();
        let (folder, link) = (tmp.path().join("folder"), tmp.path().join("link"));
        fs::create_dir(&folder).unwrap();
        fs::write(folder.join("kept"), "x").unwrap();
        let made = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .args([&link, &folder])
            .status()
            .unwrap();
        assert!(made.success());
        assert!(is_link(&link));
        assert!(fs::remove_file(&link).is_err(), "else this module isn't needed");
        remove_link(&link).unwrap();
        assert!(!is_link(&link) && folder.join("kept").exists());
    }

    #[test]
    fn what_is_no_link_is_left() {
        let tmp = tempfile::tempdir().unwrap();
        let (dir, file) = (tmp.path().join("dir"), tmp.path().join("file"));
        fs::create_dir(&dir).unwrap();
        fs::write(&file, "x").unwrap();
        for p in [&dir, &file] {
            assert_eq!(remove_link(p).unwrap_err().kind(), io::ErrorKind::InvalidInput);
            assert!(p.exists());
        }
        let gone = remove_link(&tmp.path().join("gone")).unwrap_err();
        assert_eq!(gone.kind(), io::ErrorKind::NotFound);
    }

    #[test]
    fn a_link_that_can_t_be_replaced_steps_aside_and_comes_back() {
        let tmp = tempfile::tempdir().unwrap();
        let at = |n: &str| tmp.path().join(n);
        for n in ["old", "new"] {
            fs::create_dir(at(n)).unwrap();
        }
        let again = || {
            let _ = fs::remove_file(at("link"));
            let _ = fs::remove_file(at("tmp"));
            link_dir(at("old"), at("link")).unwrap();
            link_dir(at("new"), at("tmp")).unwrap();
        };
        let leads = || fs::read_link(at("link")).unwrap();
        // As a system that won't put a link over a link to a folder.
        let strict = |a: &Path, b: &Path| {
            if is_link(b) {
                return Err(io::Error::from(io::ErrorKind::PermissionDenied));
            }
            fs::rename(a, b)
        };
        again();
        put_over_link_by(&at("tmp"), &at("link"), &at("aside"), strict).unwrap();
        assert_eq!(leads(), at("new"));
        assert!(!is_link(&at("aside")) && !is_link(&at("tmp")));

        again();
        let never = |a: &Path, b: &Path| {
            if a == at("tmp") {
                return Err(io::Error::from(io::ErrorKind::PermissionDenied));
            }
            fs::rename(a, b)
        };
        put_over_link_by(&at("tmp"), &at("link"), &at("aside"), never).unwrap_err();
        assert_eq!(leads(), at("old"));
        assert!(!is_link(&at("aside")));

        // A real folder in the way is nobody's to move.
        fs::create_dir(at("real")).unwrap();
        fs::write(at("real").join("mine"), "x").unwrap();
        put_over_link(&at("tmp"), &at("real"), &at("aside")).unwrap_err();
        assert!(at("real").join("mine").exists());
    }
}
