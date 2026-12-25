//! What Windows makes of a path, and whether it leads to another computer. Asking for a file
//! there, even whether there is one, is already a call to it; so a path a project's own files
//! name is looked at here first.

use std::path::{Component, Path, PathBuf};

/// Whether Windows makes exactly this name out of `name`. It drops a dot or space at the end,
/// takes what follows a `:` for a part of another file, opens a device for `NUL` or `con.txt`,
/// and has no file with one of `<>"|?*` in its name.
pub fn is_name(name: &str) -> bool {
    let stem = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_ascii_uppercase();
    let numbered = |s: &str| {
        s.strip_prefix("COM")
            .or(s.strip_prefix("LPT"))
            .is_some_and(|n| {
                matches!(
                    n,
                    "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                )
            })
    };
    let device = matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    );
    let odd = |c: char| c < ' ' || r#"<>:"/\|?*"#.contains(c);
    !(name.is_empty() || name.ends_with(['.', ' ']) || name.contains(odd) || device)
        && !numbered(&stem)
}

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

/// `path` without the long form in which Windows answers (`\\?\C:\x`), where the short one
/// says the same.
fn short(path: &str) -> Option<&str> {
    let plain = path.strip_prefix(r"\\?\").filter(|p| is_drive(p))?;
    let mut names = plain[2..].split('\\').filter(|n| !n.is_empty());
    names.all(is_name).then_some(plain)
}

/// `path` as git takes it. It doesn't know the long form.
pub fn for_git(path: &Path) -> PathBuf {
    match path.to_str().and_then(short) {
        Some(plain) if cfg!(windows) => PathBuf::from(plain),
        _ => path.to_path_buf(),
    }
}

/// On Windows, whether `path` is in a network folder or in WSL, by its letters.
pub fn is_elsewhere(path: &Path) -> bool {
    cfg!(windows) && computer(&path.to_string_lossy()).is_some()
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

/// Whether a path in git's own lists leads out of the project on Windows, where `\` divides
/// names as well, a drive begins anew, and dots and spaces at the end of a name are dropped.
pub fn escapes(path: &str) -> bool {
    let up = |n: &str| n.starts_with("..") && n.chars().all(|c| c == '.' || c == ' ');
    path.starts_with(['/', '\\']) || is_drive(path) || path.split(['/', '\\']).any(up)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_is_one_windows_keeps_as_it_is() {
        for ok in [
            "a.txt",
            ".git",
            "con1",
            "com",
            "COM10",
            "a b",
            "nullable.rs",
            "nul-x",
            "~",
            "ü",
        ] {
            assert!(is_name(ok), "{ok}");
        }
        for no in [
            "",
            "a.",
            "a ",
            "a:b",
            "NUL",
            "nul .txt",
            "aux.tar.gz",
            "con.txt",
            "com1.x",
            "LPT¹",
            "a?",
            "a*b",
            "a\\b",
            "<",
            "a\u{1}",
        ] {
            assert!(!is_name(no), "{no:?}");
        }
    }

    #[test]
    fn the_long_form_goes_only_where_the_short_one_says_the_same() {
        assert_eq!(short(r"\\?\C:\a b\ü"), Some(r"C:\a b\ü"));
        assert_eq!(short(r"\\?\C:\"), Some(r"C:\"));
        for keep in [
            r"C:\a",
            r"\\?\C:\a.\b",
            r"\\?\C:\nul",
            r"\\?\UNC\srv\share",
            r"\\?\Volume{1}\x",
            "/home/a",
        ] {
            assert_eq!(short(keep), None, "{keep}");
        }
    }

    #[test]
    fn a_listed_path_stays_in_the_project() {
        for out in [
            "/x",
            r"\x",
            r"\\srv\share\x",
            "C:/x",
            "c:x",
            "a/../b",
            r"a\..\..\b",
            "../x",
            "a/.. /b",
            "a/.../b",
        ] {
            assert!(escapes(out), "{out}");
        }
        for ok in ["a/b", "a..b", "..a", "a/.b", r"a\b", "ab:c"] {
            assert!(!escapes(ok), "{ok}");
        }
    }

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
