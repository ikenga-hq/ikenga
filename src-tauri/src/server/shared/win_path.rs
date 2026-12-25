//! What Windows makes of a path. Told from its letters alone, so all of it is tested everywhere.

use std::path::{Path, PathBuf};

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

/// Whether opening `path` can leave this computer, or isn't about a file: a network folder,
/// WSL's, a pipe.
fn leaves(path: &str) -> bool {
    let path = path.replace('/', r"\");
    path.starts_with(r"\\") && !path.strip_prefix(r"\\?\").is_some_and(is_drive)
}

/// On Windows, whether `path` is in a network folder or in WSL. Asking for a file there is
/// already a call to whoever the path names.
pub fn is_elsewhere(path: &Path) -> bool {
    cfg!(windows) && leaves(&path.to_string_lossy())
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
    fn a_network_folder_is_known_however_it_is_written() {
        for far in [
            r"\\srv\share",
            "//srv/share",
            r"\/srv\share",
            r"\\?\UNC\srv\share",
            r"//?/UNC/srv/share",
            r"\\.\pipe\x",
            r"\\wsl.localhost\Ubuntu\home",
        ] {
            assert!(leaves(far), "{far}");
        }
        for here in [r"C:\a", "C:/a", r"\\?\C:\a", "../x", r"\x", "/c/x"] {
            assert!(!leaves(here), "{here}");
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
}
