use std::fs;
use std::path::PathBuf;

use super::*;

struct Dir(tempfile::TempDir);

impl Dir {
    fn new() -> Self {
        Dir(tempfile::tempdir().unwrap())
    }
    fn file(&self, text: &str) -> PathBuf {
        let p = self.0.path().join("round.ts");
        fs::write(&p, text).unwrap();
        p
    }
    /// Every file's contents: nothing may be left lying about.
    fn all(&self) -> Vec<String> {
        let mut v: Vec<_> = fs::read_dir(self.0.path())
            .unwrap()
            .map(|e| fs::read_to_string(e.unwrap().path()).unwrap_or_default())
            .collect();
        v.sort();
        v
    }
}

/// Both ways of writing: names traded, and into the file.
fn both(test: impl Fn()) {
    test();
    seams::NO_TRADE.with(|n| n.set(true));
    test();
    seams::NO_TRADE.with(|n| n.set(false));
}

fn ok(s: io::Result<Saved>) -> bool {
    matches!(s.unwrap(), Saved::Saved { .. })
}

#[test]
fn saves_over_what_was_shown_and_nothing_else() {
    both(|| {
        let d = Dir::new();
        let p = d.file("a longer text than the next");
        let shown = print(b"a longer text than the next");
        assert_eq!(
            save(&p, b"mine", &shown).unwrap(),
            Saved::Saved {
                print: print(b"mine")
            }
        );
        assert_eq!(d.all(), ["mine"]);
        // The same again: it isn't what was shown any more.
        fs::write(&p, "theirs").unwrap();
        assert_eq!(save(&p, b"more", &print(b"mine")).unwrap(), Saved::Changed);
        assert_eq!(d.all(), ["theirs"]);
        fs::remove_file(&p).unwrap();
        assert_eq!(
            save(&p, b"more", &print(b"theirs")).unwrap(),
            Saved::Missing
        );
        assert!(d.all().is_empty());
    });
}

#[test]
fn a_new_file_never_replaces_one_that_came_meanwhile() {
    let d = Dir::new();
    let p = d.0.path().join("round.ts");
    assert!(ok(save(&p, b"mine", NOTHING)));
    assert_eq!(save(&p, b"again", NOTHING).unwrap(), Saved::Changed);
    assert_eq!(d.all(), ["mine"]);
}

type At = std::thread::LocalKey<std::cell::RefCell<Option<Box<dyn FnOnce(&Path)>>>>;

/// Someone else writes `text` at that point of the next save.
fn others_write(at: &'static At, text: &'static str) {
    at.with(|t| *t.borrow_mut() = Some(Box::new(move |p: &Path| fs::write(p, text).unwrap())));
}

/// The moment this is all about: a write between the comparing and the writing.
#[test]
fn a_write_that_lands_after_the_look_is_not_lost() {
    both(|| {
        let d = Dir::new();
        let p = d.file("shown");
        others_write(&seams::BEFORE_TRADE, "theirs, just now");
        assert_eq!(save(&p, b"mine", &print(b"shown")).unwrap(), Saved::Changed);
        assert_eq!(d.all(), ["theirs, just now"]);
    });
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn a_write_right_after_the_trade_is_the_one_that_stays() {
    // Saved, and then written over: that is a later write, not a conflict.
    let d = Dir::new();
    let p = d.file("shown");
    others_write(&seams::AFTER_TRADE, "later");
    assert!(ok(save(&p, b"mine", &print(b"shown"))));
    assert_eq!(d.all(), ["later"]);
    // Two writes of others around a save that isn't to happen: both are there.
    let d = Dir::new();
    let p = d.file("shown");
    others_write(&seams::BEFORE_TRADE, "first");
    others_write(&seams::AFTER_TRADE, "second");
    let e = save(&p, b"mine", &print(b"shown")).unwrap_err().to_string();
    assert_eq!(fs::read_to_string(&p).unwrap(), "second");
    assert_eq!(d.all(), ["first", "second"]);
    assert!(e.contains(".ikenga-save-"), "says where: {e}");
}

/// Many writers at once: each version that was ever in the file was either
/// seen by the save that replaced it, or is still there.
#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn of_many_saves_at_once_none_is_lost_unseen() {
    let d = Dir::new();
    let p = d.file("0");
    let threads: Vec<_> = (0..4)
        .map(|_| {
            let p = p.clone();
            std::thread::spawn(move || {
                let mut done = 0u32;
                while done < 50 {
                    // Count up: a lost write is a lost number.
                    let was = fs::read(&p).unwrap();
                    let n: u32 = std::str::from_utf8(&was).unwrap().parse().unwrap();
                    match save(&p, (n + 1).to_string().as_bytes(), &print(&was)) {
                        Ok(Saved::Saved { .. }) => done += 1,
                        Ok(_) => {}
                        Err(e) => panic!("{e}"),
                    }
                }
            })
        })
        .collect();
    for t in threads {
        t.join().unwrap();
    }
    assert_eq!(d.all(), ["200"]);
}

#[test]
fn a_write_that_fails_leaves_what_was_there() {
    seams::NO_TRADE.with(|n| n.set(true));
    let d = Dir::new();
    let p = d.file("shown");
    seams::FAIL.with(|f| f.set(true));
    assert!(save(&p, b"mine, and longer", &print(b"shown")).is_err());
    seams::NO_TRADE.with(|n| n.set(false));
    assert_eq!(d.all(), ["shown"]);
}

#[cfg(unix)]
#[test]
fn it_is_still_the_same_kind_of_file() {
    use std::os::unix::fs::{MetadataExt as _, PermissionsExt as _};
    let d = Dir::new();
    let p = d.file("shown");
    fs::set_permissions(&p, fs::Permissions::from_mode(0o754)).unwrap();
    assert!(ok(save(&p, b"mine", &print(b"shown"))));
    assert_eq!(fs::metadata(&p).unwrap().mode() & 0o777, 0o754);
    // With a second name it stays one file: both see the change.
    let other = d.0.path().join("other-name.ts");
    fs::hard_link(&p, &other).unwrap();
    assert!(ok(save(&p, b"for both", &print(b"mine"))));
    assert_eq!(fs::read_to_string(&other).unwrap(), "for both");
}

#[cfg(target_os = "linux")]
#[test]
fn attributes_are_not_lost() {
    let d = Dir::new();
    let p = d.file("shown");
    let c = c_path(&p).unwrap();
    let name = c"user.ikenga";
    let set = unsafe { libc::setxattr(c.as_ptr(), name.as_ptr(), b"x".as_ptr().cast(), 1, 0) };
    if set != 0 {
        return; // A file system without them.
    }
    assert!(ok(save(&p, b"mine", &print(b"shown"))));
    let mut b = [0u8; 4];
    let n = unsafe { libc::getxattr(c.as_ptr(), name.as_ptr(), b.as_mut_ptr().cast(), 4) };
    assert_eq!((n, b[0]), (1, b'x'));
    assert_eq!(d.all(), ["mine"]);
}

/// A new file takes the access list its folder hands out. Someone this file
/// keeps out must not get in by a save.
#[cfg(target_os = "linux")]
#[test]
fn who_may_read_it_stays_as_it_was() {
    use std::ffi::CStr;
    // As the kernel stores one: version 2, then tag, rights and id of each entry.
    let list = |theirs: u16| {
        let mut b = 2u32.to_le_bytes().to_vec();
        let any = u32::MAX;
        for (tag, rights, id) in [
            (0x01u16, 6u16, any),
            (0x02, theirs, 12345),
            (0x04, 0, any),
            (0x10, 4, any),
            (0x20, 0, any),
        ] {
            b.extend(tag.to_le_bytes());
            b.extend(rights.to_le_bytes());
            b.extend(id.to_le_bytes());
        }
        b
    };
    let set = |p: &Path, name: &CStr, v: &[u8]| {
        let p = c_path(p).unwrap();
        (unsafe { libc::setxattr(p.as_ptr(), name.as_ptr(), v.as_ptr().cast(), v.len(), 0) }) == 0
    };
    let d = Dir::new();
    if !set(d.0.path(), c"system.posix_acl_default", &list(4)) {
        return; // A file system without them.
    }
    let p = d.file("shown");
    assert!(set(&p, c"system.posix_acl_access", &list(0)));
    let before = attributes(&p).unwrap();
    assert!(before.contains_key(&b"system.posix_acl_access"[..]));
    assert!(ok(save(&p, b"mine", &print(b"shown"))));
    assert_eq!(attributes(&p).unwrap(), before);
    assert_eq!(d.all(), ["mine"]);
}

/// The other half of "behaves as today": a folder that takes no new files.
#[cfg(unix)]
#[test]
fn a_file_in_a_folder_that_takes_no_others_is_saved() {
    use std::os::unix::fs::PermissionsExt as _;
    let d = Dir::new();
    let p = d.file("shown");
    let mode = |m| fs::set_permissions(d.0.path(), fs::Permissions::from_mode(m)).unwrap();
    mode(0o555);
    let r = save(&p, b"mine", &print(b"shown"));
    mode(0o755);
    assert!(ok(r));
    assert_eq!(d.all(), ["mine"]);
}

#[cfg(windows)]
#[test]
fn a_file_another_program_has_open_is_saved_as_before() {
    let d = Dir::new();
    let p = d.file("shown");
    let _reads = fs::File::open(&p).unwrap();
    assert!(ok(save(&p, b"mine", &print(b"shown"))));
    let _writes = fs::OpenOptions::new().write(true).open(&p).unwrap();
    assert!(ok(save(&p, b"again", &print(b"mine"))));
}
