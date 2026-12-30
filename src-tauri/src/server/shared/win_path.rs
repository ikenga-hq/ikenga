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
    let home: Vec<String> = computer(&home.to_string_lossy()).into_iter().collect();
    cfg!(windows) && walk(path, &home, 0).is_some()
}

/// Whether what is at `path`, in the person's own folder `root`, is on another computer than
/// `root` really is: that may be reached through a link of their own. WSL is on this one.
///
/// Between this and the use of `path` a link can be changed. That takes someone who already
/// writes in the project, and they can do more than that.
pub fn leaves(path: &Path, root: &Path) -> bool {
    cfg!(windows)
        && way_out(path, &[]).is_some()
        && way_out(path, &[root.canonicalize().unwrap_or(root.into())]).is_some()
}

/// [`leaves`] for what is in `own`, a project's folder or the person's home. In their home they
/// make the links themselves, to where they keep their settings, so there it is never so. A
/// project that is the home folder is taken for that.
pub fn leaves_project(path: &Path, own: &Path) -> bool {
    leaves_project_of(path, own, crate::platform::home_dir().as_deref())
}

fn leaves_project_of(path: &Path, own: &Path, home: Option<&Path>) -> bool {
    cfg!(windows) && home != Some(own) && leaves(path, own)
}

/// Where a path leaves this computer.
#[derive(Debug, PartialEq)]
pub struct WayOut {
    /// By a link in it, not by its own letters.
    pub by_link: bool,
    pub to: PathBuf,
}

impl WayOut {
    /// As people write it.
    pub fn shown(&self) -> String {
        let to = self.to.to_string_lossy().replace('/', r"\");
        match to.strip_prefix(r"\\?\UNC\") {
            Some(rest) => format!(r"\\{rest}"),
            None => to,
        }
    }
}

/// Where `path` leaves for a computer that none of `folders`, canonical ones of the person's,
/// is on. `None` when it doesn't, and always but on Windows.
pub fn way_out(path: &Path, folders: &[PathBuf]) -> Option<WayOut> {
    if !cfg!(windows) {
        return None;
    }
    let mut homes: Vec<String> = ["wsl$", "wsl.localhost"].map(String::from).into();
    homes.extend(
        folders
            .iter()
            .filter_map(|f| computer(&f.to_string_lossy())),
    );
    // A link in a circle leads nowhere, and whoever opens it is told so.
    walk(path, &homes, 0).filter(|out| computer(&out.to.to_string_lossy()).is_some())
}

fn walk(path: &Path, homes: &[String], links: u8) -> Option<WayOut> {
    let out = || {
        Some(WayOut {
            by_link: links > 0,
            to: path.to_path_buf(),
        })
    };
    let far = computer(&path.to_string_lossy());
    if far.is_some_and(|f| !homes.contains(&f)) || links > 40 {
        return out();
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
                return if homes.is_empty() { out() } else { None };
            };
            at.pop();
            let mut next = at.join(to);
            next.extend(&steps[i + 1..]);
            return walk(&next, homes, links + 1);
        }
    }
    None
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
        let away = |p: &str, homes: &[&str]| {
            let homes: Vec<String> = homes.iter().map(|h| h.to_string()).collect();
            walk(Path::new(p), &homes, 0).is_some()
        };
        assert!(!away(r"\\srv\other", &["srv"]));
        assert!(away(r"\\elsewhere\x", &["srv"]));
        assert!(away("//elsewhere/x", &["srv", "nas"]));
        assert!(!away("//NAS/x", &["srv", "nas"]));
        assert!(!away("here/x", &[]));
    }

    #[test]
    fn where_it_leads_is_said_as_people_write_it() {
        let shown = |to: &str| {
            WayOut {
                by_link: true,
                to: to.into(),
            }
            .shown()
        };
        assert_eq!(shown(r"\\?\UNC\nas\work"), r"\\nas\work");
        assert_eq!(shown("//nas/work"), r"\\nas\work");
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
            let out = walk(&at(no), &[], 0).expect(no);
            assert!(out.by_link, "{no}");
        }
        for ok in ["real", "near/x", "missing/x", "real/../near"] {
            assert_eq!(walk(&at(ok), &[], 0), None, "{ok}");
        }
        let out = walk(&at("to-far/x"), &[], 0).unwrap();
        assert_eq!(out.to, Path::new("//srv/share/x"));
        assert_eq!(walk(&at("to-far/x"), &["srv".into()], 0), None);
    }

    /// The person's own link to a network folder is their project. What is in it stays there.
    #[cfg(windows)]
    #[test]
    fn a_project_behind_a_link_of_the_persons_own_works() {
        let tmp = tempfile::tempdir().unwrap();
        let project = tmp.path().join("work");
        let away = tempfile::tempdir().unwrap();
        std::fs::write(away.path().join("a.txt"), "x").unwrap();
        crate::test_paths::link_to_another_computer(away.path(), &project);
        let file = project.join("a.txt");
        assert!(leaves(&file, tmp.path()));
        assert!(!leaves(&file, &project) && file.exists());
        // Not from a project, but from their home.
        assert!(leaves_project_of(&file, tmp.path(), None));
        assert!(!leaves_project_of(&file, tmp.path(), Some(tmp.path())));
        // To a third one: the same computer by another name.
        let third = crate::test_paths::on_another_computer(&away.path().join("a.txt"));
        let third = PathBuf::from(third.to_str().unwrap().replace("127.0.0.1", "localhost"));
        assert!(third.exists() && leaves(&third, &project));
    }
}
