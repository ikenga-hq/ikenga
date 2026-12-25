//! On Windows, whether a path leads to another computer. Asking for a file there, even whether
//! there is one, is already a call to it; so a path a project's own files name is looked at
//! here first.

use std::path::{Component, Path, PathBuf};

fn is_drive(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':'
}

/// Which computer the letters of `path` name: `\\srv\share`, WSL's, a pipe. `None`: this one.
fn computer(path: &str) -> Option<String> {
    let mut path = path.replace('/', r"\").to_lowercase();
    // Windows' own spelling inside, which it takes from us as well. Added to a folder it is
    // still in there.
    if let Some(at) = path.find(r"\??\") {
        path.replace_range(..at + 2, r"\\");
    }
    let far = match path.strip_prefix(r"\\?\") {
        Some(long) if is_drive(long) => return None,
        Some(long) => long.strip_prefix(r"unc\").unwrap_or(long),
        None => path.strip_prefix(r"\\")?,
    };
    Some(far.split('\\').next().unwrap_or("").to_string())
}

/// Whether opening `path` would call another computer than the one `home` is on. Links on the
/// way are read, never followed.
pub fn leads_away(path: &Path, home: &Path) -> bool {
    cfg!(windows) && away(path, computer(&home.to_string_lossy()).as_deref(), 0)
}

fn away(path: &Path, home: Option<&str>, links: u8) -> bool {
    let far = computer(&path.to_string_lossy());
    if far.is_some() && far.as_deref() != home || links > 40 {
        return true;
    }
    let steps: Vec<Component> = path.components().collect();
    let mut at = PathBuf::new();
    for (i, step) in steps.iter().enumerate() {
        match step {
            Component::ParentDir => {
                at.pop();
                continue;
            }
            Component::CurDir => continue,
            _ => at.push(step),
        }
        let linked = matches!(step, Component::Normal(_))
            && std::fs::symlink_metadata(&at).is_ok_and(|m| m.file_type().is_symlink());
        if linked {
            let Ok(to) = std::fs::read_link(&at) else {
                // A link of WSL's own, in a project that is there.
                return home.is_none();
            };
            at.pop();
            let mut next = at.join(to);
            next.extend(&steps[i + 1..]);
            return away(&next, home, links + 1);
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn another_computer_is_known_however_it_is_written() {
        for far in [
            r"\\srv\share",
            "//srv/share",
            r"\/SRV\share",
            r"\\?\UNC\srv\share",
            "//?/unc/srv/share",
            r"\??\UNC\srv\share",
            r"C:\a\??\UNC\srv\share",
        ] {
            assert_eq!(computer(far).as_deref(), Some("srv"), "{far}");
        }
        assert!(computer(r"\\.\pipe\x").is_some());
        assert!(computer(r"\\wsl.localhost\Ubuntu\home").is_some());
        for here in [
            r"C:\a",
            "C:/a",
            r"\\?\C:\a",
            r"\??\C:\a",
            "../x",
            r"\x",
            "/c/x",
            "x//y",
            "",
        ] {
            assert_eq!(computer(here), None, "{here}");
        }
    }

    #[test]
    fn a_project_may_stay_on_the_computer_it_is_on() {
        let home = Some("srv");
        assert!(!away(Path::new(r"\\srv\other"), home, 0));
        assert!(away(Path::new(r"\\elsewhere\x"), home, 0) || cfg!(not(windows)));
        assert!(away(Path::new("//elsewhere/x"), home, 0));
        assert!(!away(Path::new("here/x"), None, 0));
    }

    /// Links are read one by one, on each system.
    #[cfg(unix)]
    #[test]
    fn a_link_on_the_way_is_read_and_not_followed() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let at = |n: &str| tmp.path().join(n);
        std::fs::create_dir(at("real")).unwrap();
        symlink("//srv/share", at("far")).unwrap();
        symlink("far", at("to-far")).unwrap();
        symlink("real", at("near")).unwrap();
        symlink("loop", at("loop")).unwrap();
        for no in [
            "far",
            "far/x",
            "to-far/x/y",
            "real/../far",
            "near/../far",
            "loop",
        ] {
            assert!(away(&at(no), None, 0), "{no}");
        }
        for ok in ["real", "near/x", "missing/x", "real/../near"] {
            assert!(!away(&at(ok), None, 0), "{ok}");
        }
    }
}
