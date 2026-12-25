//! Reverting and taking it back on a real Windows, with the files people have there. On folders
//! made for it; nothing in the app changes a repository on Windows before all of this holds.
//!
//! No git takes part: this is about the files, the copy and the index.

use std::os::windows::fs::{MetadataExt as _, OpenOptionsExt as _};
use std::path::PathBuf;

use super::copies::SavedCopy;
use super::disk::troubles;
use super::write::tests_support::{revert_now, revert_shown, shown, undo_now};
use super::*;

struct Fix {
    _tmp: tempfile::TempDir,
    place: Place,
}

impl Fix {
    fn new() -> Fix {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().canonicalize().unwrap();
        let root = base.join("a project ü");
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::create_dir(base.join("data")).unwrap();
        std::fs::write(root.join(".git/index"), "the index").unwrap();
        std::fs::write(base.join("data/new-index"), "a new index").unwrap();
        Fix {
            place: Place {
                root,
                data: base.join("data"),
                check: Arc::new(|_| Ok(())),
                check_git: Arc::new(|_| Ok(())),
                db: None,
            },
            _tmp: tmp,
        }
    }

    fn at(&self, rel: &str) -> PathBuf {
        disk::inside(&self.place.root, rel).unwrap()
    }

    fn put(&self, rel: &str, bytes: &[u8]) -> PathBuf {
        let at = self.at(rel);
        std::fs::create_dir_all(at.parent().unwrap()).unwrap();
        std::fs::write(&at, bytes).unwrap();
        at
    }

    fn index(&self) -> String {
        std::fs::read_to_string(self.place.root.join(".git/index")).unwrap()
    }

    /// Everything in the project by its path, with what it says and how it is marked.
    fn all(&self) -> Vec<(String, Vec<u8>, u32)> {
        fn walk(root: &Path, dir: &Path, out: &mut Vec<(String, Vec<u8>, u32)>) {
            for e in std::fs::read_dir(dir).unwrap() {
                let p = e.unwrap().path();
                let m = std::fs::symlink_metadata(&p).unwrap();
                if m.is_dir() {
                    walk(root, &p, out);
                } else {
                    let name = p.strip_prefix(root).unwrap().to_string_lossy().into_owned();
                    // Whether it is to be backed up is for backup programs, and changes by itself.
                    let marks = m.file_attributes() & 0x7;
                    out.push((name, std::fs::read(&p).unwrap(), marks));
                }
            }
        }
        let mut out = Vec::new();
        walk(&self.place.root, &self.place.root, &mut out);
        out.sort();
        out
    }
}

fn code(e: Fail) -> String {
    match e {
        Fail::Refused(r) => r.code.to_string(),
        Fail::Error(e) => e,
    }
}

fn mark(at: &Path, attribute: &str) {
    let ok = std::process::Command::new("attrib")
        .arg(attribute)
        .arg(crate::test_paths::typed(at))
        .status()
        .unwrap();
    assert!(ok.success());
}

/// One of each: its name, what is in it, and what is done to it before.
fn each_kind(f: &Fix) -> Vec<(String, Vec<u8>)> {
    // Longer in all than Windows takes by itself.
    let long = format!("{0}/{0}/{0}/{0}/last.txt", "n".repeat(70));
    let kinds: Vec<(String, Vec<u8>)> = vec![
        ("plain.txt".into(), b"what I wrote\n".to_vec()),
        ("ends.txt".into(), b"one\r\ntwo\r\n".to_vec()),
        ("empty.txt".into(), Vec::new()),
        (long, b"far down\n".to_vec()),
        ("read-only.txt".into(), b"don't touch\n".to_vec()),
        ("hidden.txt".into(), b"psst\n".to_vec()),
        ("large.bin".into(), vec![7u8; 5 * 1024 * 1024 + 3]),
        ("ü 名.txt".into(), b"name\n".to_vec()),
    ];
    for (name, bytes) in &kinds {
        f.put(name, bytes);
    }
    mark(&f.at("read-only.txt"), "+r");
    mark(&f.at("hidden.txt"), "+h");
    kinds
}

/// Files in a temporary folder that are read-only can't be tidied up.
fn let_go(f: &Fix) {
    for (name, _, marks) in f.all() {
        if marks & 1 != 0 {
            mark(&f.place.root.join(name), "-r");
        }
    }
}

#[test]
fn each_kind_of_file_is_reverted_and_comes_back_as_it_was() {
    let f = Fix::new();
    let kinds = each_kind(&f);
    let before = f.all();
    // To something shorter, to something longer, to nothing in it, and gone.
    let longer = vec![b'x'; 6 * 1024 * 1024];
    for to in [Some(&b"s"[..]), Some(&longer[..]), Some(&b""[..]), None] {
        let files: Vec<_> = kinds.iter().map(|(n, _)| (n.as_str(), to)).collect();
        let copy = revert_now(&f.place, &files).map_err(code).unwrap();
        assert!(!copy.begun);
        for (name, _) in &kinds {
            match to {
                Some(to) => assert_eq!(std::fs::read(f.at(name)).unwrap(), to, "{name}"),
                None => assert!(!f.at(name).exists(), "{name}"),
            }
        }
        assert_eq!(f.index(), "a new index");
        if to.is_some() {
            let marks = |all: &[(String, Vec<u8>, u32)]| -> Vec<_> {
                all.iter().map(|a| (a.0.clone(), a.2)).collect()
            };
            assert_eq!(marks(&f.all()), marks(&before), "read-only and hidden stay");
        }
        std::fs::write(f.place.root.join(".git/index"), "the index").unwrap();
        undo_now(&f.place, &copy).map_err(code).unwrap();
        assert_eq!(f.all(), before);
    }
    let_go(&f);
}

#[test]
fn a_file_keeps_its_other_names_and_where_it_came_from() {
    let f = Fix::new();
    let at = f.put("a.txt", b"mine\n");
    std::fs::hard_link(&at, f.at("the same.txt")).unwrap();
    let zone = PathBuf::from(format!("{}:Zone.Identifier", at.display()));
    std::fs::write(&zone, "[ZoneTransfer]\r\nZoneId=3\r\n").unwrap();
    let said = || std::fs::read_to_string(&zone).unwrap_or_default();

    let copy = revert_now(&f.place, &[("a.txt", Some(b"theirs\n"))])
        .map_err(code)
        .unwrap();
    // One file with two names is one file, as with git.
    assert_eq!(std::fs::read(f.at("the same.txt")).unwrap(), b"theirs\n");
    assert!(said().contains("ZoneId=3"));
    undo_now(&f.place, &copy).map_err(code).unwrap();
    assert_eq!(std::fs::read(f.at("the same.txt")).unwrap(), b"mine\n");

    // Deleted under one name it stays under the other, and what comes back says it as well.
    let copy = revert_now(&f.place, &[("a.txt", None)])
        .map_err(code)
        .unwrap();
    assert!(!at.exists() && f.at("the same.txt").exists());
    undo_now(&f.place, &copy).map_err(code).unwrap();
    assert_eq!(std::fs::read(&at).unwrap(), b"mine\n");
    assert!(said().contains("ZoneId=3"), "{}", said());
}

/// Who may read a file is something people set, and it is gone with a file that is replaced.
#[test]
fn a_file_keeps_who_may_open_it() {
    let f = Fix::new();
    let at = f.put("a.txt", b"mine\n");
    let icacls = |args: &[&str]| {
        let out = std::process::Command::new("icacls")
            .arg(crate::test_paths::typed(&at))
            .args(args)
            .output()
            .unwrap();
        assert!(out.status.success(), "{out:?}");
        String::from_utf8_lossy(&out.stdout).into_owned()
    };
    let plain = icacls(&[]);
    // Everyone, by number: the name is another in each language.
    icacls(&["/grant", "*S-1-1-0:(R)"]);
    let set = icacls(&[]);
    assert_ne!(set, plain, "nothing was set, so this shows nothing");
    let copy = revert_now(&f.place, &[("a.txt", Some(b"theirs\n"))])
        .map_err(code)
        .unwrap();
    assert_eq!(icacls(&[]), set);
    undo_now(&f.place, &copy).map_err(code).unwrap();
    assert_eq!(icacls(&[]), set);
    // Made anew, it gets back what it had of its own.
    let copy = revert_now(&f.place, &[("a.txt", None)])
        .map_err(code)
        .unwrap();
    undo_now(&f.place, &copy).map_err(code).unwrap();
    assert_eq!(icacls(&[]), set);
}

/// In each way a program can have it open. Nothing is done to any file if one can't be written.
#[test]
fn one_that_is_open_elsewhere_stops_all_of_it() {
    let f = Fix::new();
    f.put("first.txt", b"first\n");
    let at = f.put("open.txt", b"mine\n");
    let before = f.all();
    const READ: u32 = 1;
    const WRITE: u32 = 2;
    const DELETE: u32 = 4;
    let files: [(&str, Option<&[u8]>); 2] = [("first.txt", Some(b"x")), ("open.txt", Some(b"x"))];
    let gone: [(&str, Option<&[u8]>); 2] = [("first.txt", None), ("open.txt", None)];
    // It writes; what it lets others do; whether we can change it all the same. Deleted is only
    // what nobody has open.
    for (writes, lets, can) in [
        (false, 0, false),
        (false, READ, false),
        (true, READ | WRITE, false),
        (true, READ | WRITE | DELETE, false),
        (false, READ | WRITE | DELETE, true),
    ] {
        let when = format!("writes: {writes}, lets: {lets}");
        for what in [&files, &gone] {
            let seen = shown(&f.place, what);
            let open = std::fs::OpenOptions::new()
                .read(true)
                .write(writes)
                .share_mode(lets)
                .open(&at)
                .unwrap();
            let done = revert_shown(&f.place, what, &seen);
            if can && what[1].1.is_some() {
                undo_now(&f.place, &done.map_err(code).unwrap())
                    .map_err(code)
                    .unwrap();
            } else {
                let said = code(done.unwrap_err());
                let want = if lets == 0 { "copyFailed" } else { "inUse" };
                assert_eq!(said, want, "{when}");
                assert_eq!(copies_there(&f), 0, "{when}: a copy of nothing");
            }
            drop(open);
            std::fs::write(f.place.root.join(".git/index"), "the index").unwrap();
            assert_eq!(f.all(), before, "{when}");
            assert!(!f.place.root.join(".git/index.lock").exists());
            // Closed there: now it goes.
            let copy = revert_now(&f.place, what).map_err(code).unwrap();
            undo_now(&f.place, &copy).map_err(code).unwrap();
            std::fs::write(f.place.root.join(".git/index"), "the index").unwrap();
            assert_eq!(f.all(), before, "{when}");
            clear_copies(&f);
        }
    }
}

fn copies_of(f: &Fix) -> PathBuf {
    f.place.data.join("change-copies")
}

fn clear_copies(f: &Fix) {
    let _ = std::fs::remove_dir_all(copies_of(f));
}

fn copies_there(f: &Fix) -> usize {
    let all = std::fs::read_dir(copies_of(f)).into_iter().flatten();
    all.flat_map(|d| std::fs::read_dir(d.unwrap().path()).unwrap())
        .filter(|d| d.as_ref().unwrap().path().is_dir())
        .count()
}

/// The copies as they are on disk, which is all that is left after a crash.
fn saved(f: &Fix) -> Vec<(SavedCopy, PathBuf)> {
    let all = std::fs::read_dir(copies_of(f)).into_iter().flatten();
    all.flat_map(|d| std::fs::read_dir(d.unwrap().path()).unwrap())
        .map(|d| d.unwrap().path())
        .filter(|d| d.is_dir())
        .filter_map(|d| {
            // One that wasn't whole yet when it was cut short has none.
            let text = std::fs::read(d.join("copy.json")).ok()?;
            Some((serde_json::from_slice(&text).unwrap(), d))
        })
        .collect()
}

const WORK: [(&str, &[u8]); 4] = [
    ("longer.txt", b"mine"),
    ("shorter.txt", b"what I wrote, which is longer"),
    ("read-only.txt", b"mine as well"),
    ("deleted.txt", b"only here"),
];

fn work() -> (Fix, Vec<(&'static str, Option<&'static [u8]>)>) {
    let f = Fix::new();
    for (name, bytes) in WORK {
        f.put(name, bytes);
    }
    mark(&f.at("read-only.txt"), "+r");
    let to: Vec<(&str, Option<&[u8]>)> = vec![
        ("longer.txt", Some(b"theirs, which is longer than mine")),
        ("shorter.txt", Some(b"theirs")),
        ("read-only.txt", Some(b"theirs too")),
        ("deleted.txt", None),
        ("again.txt", Some(b"deleted before")),
    ];
    (f, to)
}

/// One step fails, each once. All goes back, nothing is left behind, and the next try works.
#[test]
fn a_failure_at_any_step_leaves_all_as_it_was() {
    let (f, to) = work();
    let before = f.all();
    troubles::plan(None);
    let copy = revert_now(&f.place, &to).map_err(code).unwrap();
    let steps = troubles::plan(None);
    assert!(steps.len() > 20, "{steps:?}");
    undo_now(&f.place, &copy).map_err(code).unwrap();
    std::fs::write(f.place.root.join(".git/index"), "the index").unwrap();
    assert_eq!(f.all(), before);
    clear_copies(&f);

    for (n, step) in steps.iter().enumerate() {
        let when = format!("step {n}, {step}");
        troubles::plan(Some((n, false)));
        let said = code(revert_now(&f.place, &to).expect_err(&when));
        troubles::plan(None);
        assert!(said.contains("trouble at"), "{when}: {said}");
        assert_eq!(f.all(), before, "{when}");
        assert_eq!(copies_there(&f), 0, "{when}: a copy of nothing");

        let copy = revert_now(&f.place, &to).map_err(code).unwrap();
        undo_now(&f.place, &copy).map_err(code).unwrap();
        std::fs::write(f.place.root.join(".git/index"), "the index").unwrap();
        assert_eq!(f.all(), before, "{when}, the second try");
        clear_copies(&f);
    }
}

/// From some step on nothing works any more, taking back included: or the power goes. Each file
/// is what it was, or what it was is in the copy; and the copy knows that it broke off.
#[test]
fn cut_short_at_any_step_nothing_is_lost() {
    let mut half = 0;
    for n in 0.. {
        let (f, to) = work();
        let before = f.all();
        troubles::plan(Some((n, true)));
        let done = revert_now(&f.place, &to);
        troubles::plan(None);
        let ended = done.is_ok();
        if ended {
            assert!(n > 20, "only {n} steps");
        }
        let kept = saved(&f);
        for (name, bytes) in WORK {
            let now = std::fs::read(f.at(name)).ok();
            if now.as_deref() == Some(bytes) {
                continue;
            }
            let (copy, dir) = kept
                .first()
                .unwrap_or_else(|| panic!("{n}: {name} is lost"));
            let i = copy.files.iter().position(|c| c.path == name).unwrap();
            assert_eq!(
                std::fs::read(dir.join(i.to_string())).unwrap(),
                bytes,
                "{n}: {name}"
            );
            // Not empty in between, whatever happens.
            if let Some(now) = &now {
                assert!(!now.is_empty(), "{n}: {name} is empty");
                let new = to.iter().find(|t| t.0 == name).unwrap().1;
                if Some(now.as_slice()) != new {
                    half += 1;
                    assert!(
                        copy.begun,
                        "{n}: {name} is half written, and nothing says so"
                    );
                }
            }
        }
        if f.all() == before {
            assert!(kept.iter().all(|(c, _)| c.files.len() == to.len()), "{n}");
        }
        let_go(&f);
        if ended {
            break;
        }
    }
    assert!(
        half > 0,
        "no file was caught half written, so this shows nothing"
    );
}

/// Undo is a revert as well: one step of it fails, each once, and all is as the revert left it.
#[test]
fn a_failure_at_any_step_of_an_undo_leaves_all_as_it_was() {
    let (f, to) = work();
    let mine = f.all();
    let copy = revert_now(&f.place, &to).map_err(code).unwrap();
    let theirs = f.all();
    troubles::plan(None);
    undo_now(&f.place, &copy).map_err(code).unwrap();
    let steps = troubles::plan(None);
    assert!(steps.len() > 20, "{steps:?}");
    let mut mine_again = mine.clone();
    mine_again[0].1 = b"a new index".to_vec();
    assert_eq!(f.all(), mine_again);
    for (n, step) in steps.iter().enumerate() {
        std::fs::write(f.place.root.join(".git/index"), "the index").unwrap();
        let copy = revert_now(&f.place, &to).map_err(code).unwrap();
        let when = format!("step {n}, {step}");
        troubles::plan(Some((n, false)));
        let said = code(undo_now(&f.place, &copy).expect_err(&when));
        troubles::plan(None);
        assert!(said.contains("trouble at"), "{when}: {said}");
        assert_eq!(f.all(), theirs, "{when}");
        assert!(copies::interrupted(&f.place).is_none(), "{when}");
        undo_now(&f.place, &copy).map_err(code).unwrap();
        assert_eq!(f.all(), mine_again, "{when}, the second try");
    }
}

/// Cut short in the middle of a file: it is said at the next look, and put back or left.
#[tokio::test]
async fn one_that_broke_off_is_found_and_put_back() {
    let mut found = 0;
    for n in 0..60 {
        let (f, to) = work();
        ON_TRIAL.lock().unwrap().insert(f.place.root.clone());
        troubles::plan(Some((n, true)));
        let ended = revert_now(&f.place, &to).is_ok();
        troubles::plan(None);
        let one = copies::interrupted(&f.place);
        let half = saved(&f).iter().any(|(c, _)| c.begun);
        assert_eq!(one.is_some(), half, "{n}");
        if let Some(one) = one {
            found += 1;
            assert_eq!(one.files.len(), to.len());
            let was_there = f.all();
            if n % 2 == 0 {
                let r = restore(&f.place, &one.id).await.unwrap();
                assert_eq!(r.refused, None, "{n}");
                for (name, bytes) in WORK {
                    assert_eq!(std::fs::read(f.at(name)).unwrap(), bytes, "{n}: {name}");
                }
                assert!(!f.at("again.txt").exists(), "{n}");
                // What the break had left is kept: someone may have mended it by hand.
                let left: Vec<_> = saved(&f)
                    .into_iter()
                    .filter(|c| c.0.why == "interrupted")
                    .collect();
                for (c, dir) in left {
                    for (i, file) in c.files.iter().enumerate() {
                        let name = file.path.replace('/', "\\");
                        let was = was_there.iter().find(|w| w.0 == name);
                        let kept = std::fs::read(dir.join(i.to_string())).ok();
                        assert_eq!(kept.as_ref(), was.map(|w| &w.1), "{n}: {name}");
                    }
                }
            } else {
                leave_interrupted(&f.place, &one.id).await.unwrap();
                assert_eq!(f.all(), was_there, "{n}");
            }
            assert!(copies::interrupted(&f.place).is_none(), "{n}: asked again");
        }
        let_go(&f);
        if ended {
            break;
        }
    }
    assert!(found > 8, "only {found}");
}

/// Between the look and the hold a folder on the way has become a link to another one, with the
/// same file in it, to the byte. Nothing there is changed, deleted or made.
#[test]
fn nothing_lands_behind_a_link_that_a_folder_has_become() {
    let f = Fix::new();
    let file = f.put("docs/a.txt", b"mine\n");
    let missing = f.at("docs/new/deeper/b.txt");
    let shown = disk::read(&file, 0).unwrap().0;
    let away = f._tmp.path().canonicalize().unwrap().join("away");
    std::fs::rename(f.at("docs"), &away).unwrap();
    crate::server::shared::junction::create(&away, &f.at("docs")).unwrap();
    assert_eq!(disk::read(&file, 0).unwrap().0, shown, "it leads there");
    let new = |s: &str| disk::New::Bytes {
        bytes: s.into(),
        exec: false,
    };
    for (path, expect, new) in [
        (&file, &shown, new("theirs")),
        (&file, &shown, disk::New::Nothing),
        (&missing, &disk::Node::Missing, new("theirs")),
    ] {
        let Err(disk::SwapErr::Io(e)) = disk::swap(path, expect, None, &new) else {
            panic!("{} was changed", path.display());
        };
        assert!(e.to_string().contains("is a link by now"), "{e}");
    }
    assert_eq!(std::fs::read(away.join("a.txt")).unwrap(), b"mine\n");
    assert_eq!(
        std::fs::read_dir(&away).unwrap().count(),
        1,
        "something was made there"
    );
}

/// Ended after a read-only file was made writable and before anything was written.
#[test]
fn a_read_only_file_is_that_again_at_the_next_look() {
    let (f, to) = work();
    let before = f.all();
    let copy = revert_now(&f.place, &to).map_err(code).unwrap();
    undo_now(&f.place, &copy).map_err(code).unwrap();
    std::fs::write(f.place.root.join(".git/index"), "the index").unwrap();
    // As it would be on disk then.
    let mut copy = copy;
    copies::begin(&f.place, &mut copy).unwrap();
    mark(&f.at("read-only.txt"), "-r");
    assert_ne!(f.all(), before);
    assert!(
        copies::interrupted(&f.place).is_none(),
        "nothing to ask about"
    );
    assert_eq!(f.all(), before);
    let_go(&f);
}

/// Written to after it was shown: it isn't touched, and neither are the others.
#[test]
fn what_isnt_as_it_was_shown_is_left_alone() {
    let f = Fix::new();
    f.put("a.txt", b"mine\n");
    let copy = revert_now(&f.place, &[("a.txt", Some(b"theirs\n"))])
        .map_err(code)
        .unwrap();
    f.put("a.txt", b"newer\n");
    assert_eq!(code(undo_now(&f.place, &copy).unwrap_err()), "changed");
    assert_eq!(std::fs::read(f.at("a.txt")).unwrap(), b"newer\n");
}
