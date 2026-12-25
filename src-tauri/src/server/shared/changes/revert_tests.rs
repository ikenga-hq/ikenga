//! Reverting, undoing and putting back a version with git, on every system.

use super::history::Which;
use super::seeing_tests::Fix;
use super::staging_tests::on_trial;
use super::*;
use crate::server::shared::save_text;

const TEN: &str = "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n";

async fn items(f: &Fix) -> Vec<Item> {
    let files = f.view().await.files;
    files
        .into_iter()
        .map(|f| Item {
            path: f.path,
            seen: f.seen,
            parts: None,
        })
        .collect()
}

fn read(f: &Fix, path: &str) -> Option<String> {
    std::fs::read_to_string(f.path(path)).ok()
}

fn done(r: Reply) -> String {
    assert_eq!(r.refused, None);
    r.copy.unwrap_or_default()
}

#[tokio::test]
async fn all_kinds_of_changes_are_reverted_and_come_back() {
    let deep = format!("{0}/{0}/{0}/{0}/last ü.txt", "d".repeat(70));
    let f = on_trial(&[
        ("a.txt", TEN),
        ("gone.txt", "x\n"),
        (&deep, "deep\n"),
        ("same", "s\n"),
    ]);
    let committed = f.git(&["ls-files", "-s"]);
    f.write("a.txt", "1\nTWO\n3\n");
    f.git(&["add", "a.txt"]);
    f.write("a.txt", "1\nTWO\n3\nand more\n");
    f.write("dir/new.txt", "only here\n");
    f.write("empty.txt", "");
    f.write(&deep, "deeper\n");
    std::fs::remove_file(f.path("gone.txt")).unwrap();
    let staged = f.git(&["ls-files", "-s"]);
    let names = [
        "a.txt",
        "gone.txt",
        "dir/new.txt",
        "empty.txt",
        &deep,
        "same",
    ];
    let mine = names.map(|n| read(&f, n));

    let copy = done(revert(&f.place, &items(&f).await).await.unwrap());
    assert_eq!(f.git(&["status", "--porcelain"]), "");
    assert_eq!(f.git(&["ls-files", "-s"]), committed);
    assert_eq!(read(&f, "a.txt").unwrap(), TEN);
    assert_eq!(read(&f, "dir/new.txt"), None);

    done(restore(&f.place, &copy).await.unwrap());
    assert_eq!(names.map(|n| read(&f, n)), mine);
    assert_eq!(
        f.git(&["ls-files", "-s"]),
        staged,
        "what was staged as well"
    );
    // Once is enough.
    let again = restore(&f.place, &copy).await.unwrap();
    assert_eq!(again.refused.unwrap().code, "gone");
    let left = copies::list(&f.place).await.unwrap();
    assert_eq!(left.len(), 1, "no copy of what undo replaced: {left:?}");
    assert!(f.view().await.interrupted.is_none());
}

#[tokio::test]
async fn one_part_is_reverted_with_windows_line_endings() {
    let f = on_trial(&[("a.txt", TEN)]);
    f.git(&["config", "core.autocrlf", "true"]);
    let crlf = |s: &str| s.replace('\n', "\r\n");
    let mine = crlf(&TEN.replace("2\n", "two\n").replace("9\n", "nine\n"));
    f.write("a.txt", &mine);
    let v = f.view().await;
    let mut item = items(&f).await.remove(0);
    item.parts = Some(vec![v.files[0].parts[0].id.clone()]);
    let copy = done(revert(&f.place, &[item]).await.unwrap());
    let want = crlf(&TEN.replace("9\n", "nine\n"));
    assert_eq!(read(&f, "a.txt").unwrap(), want);
    // The rest too, and git finds nothing changed.
    done(revert(&f.place, &items(&f).await).await.unwrap());
    assert_eq!(read(&f, "a.txt").unwrap(), crlf(TEN));
    assert_eq!(f.git(&["status", "--porcelain"]), "");
    // The first can't be undone over that, and says so.
    let r = restore(&f.place, &copy).await.unwrap();
    assert_eq!(r.refused.unwrap().code, "changed");
}

#[tokio::test]
async fn a_version_is_put_back_and_taken_back() {
    let f = on_trial(&[("a.txt", TEN)]);
    let first = f.git(&["rev-parse", "HEAD"]);
    f.write("a.txt", "second\n");
    f.git(&["commit", "-qam", "second"]);
    f.write("a.txt", "mine\n");
    let index = f.git(&["ls-files", "-s"]);
    let which = Which::Commit {
        oid: first,
        was: None,
    };
    let shown = save_text::print(b"mine\n");
    let put = |expect: String| {
        let (place, which) = (f.place.clone(), which.clone());
        async move { put_version::restore(&place, "a.txt", "a.txt", &which, &expect).await }
    };
    let copy = done(put(shown.clone()).await.unwrap());
    assert_eq!(read(&f, "a.txt").unwrap(), TEN);
    assert_eq!(put(shown).await.unwrap().refused.unwrap().code, "changed");
    let now = save_text::print(TEN.as_bytes());
    assert_eq!(put(now).await.unwrap().refused.unwrap().code, "same");
    done(restore(&f.place, &copy).await.unwrap());
    assert_eq!(read(&f, "a.txt").unwrap(), "mine\n");
    assert_eq!(f.git(&["ls-files", "-s"]), index);
    // Beside it, never over it.
    let beside = |name: &'static str| {
        let (place, which) = (f.place.clone(), which.clone());
        async move { put_version::beside(&place, "a.txt", "a.txt", &which, name).await }
    };
    assert_eq!(beside("b.txt").await.unwrap(), "b.txt");
    assert!(beside("a.txt").await.is_err());
    assert_eq!(read(&f, "b.txt").unwrap(), TEN);
}

#[cfg(windows)]
mod windows {
    use std::os::windows::fs::OpenOptionsExt as _;

    use super::*;

    #[tokio::test]
    async fn a_link_is_refused_before_anything_is_touched() {
        let f = on_trial(&[("a.txt", "a\n"), ("link", "a.txt")]);
        let oid = f.git(&["rev-parse", ":link"]);
        f.git(&["update-index", "--cacheinfo", &format!("120000,{oid},link")]);
        f.git(&["commit", "-qm", "a link"]);
        f.git(&["config", "core.symlinks", "false"]);
        f.write("a.txt", "mine\n");
        f.write("link", "elsewhere");
        let r = revert(&f.place, &items(&f).await).await.unwrap();
        assert_eq!(r.refused.unwrap().code, "lockedFile");
        assert_eq!(read(&f, "a.txt").unwrap(), "mine\n");
        assert_eq!(read(&f, "link").unwrap(), "elsewhere");
        assert_eq!(copies::list(&f.place).await.unwrap().len(), 0);
    }

    /// As the person meets it: the file is open in a program that keeps it to itself.
    #[tokio::test]
    async fn one_that_is_open_elsewhere_stops_a_revert_and_an_undo() {
        let f = on_trial(&[("a.txt", "a\n"), ("b.txt", "b\n")]);
        f.write("a.txt", "mine\n");
        f.write("b.txt", "mine too\n");
        let all = items(&f).await;
        let open = || {
            std::fs::OpenOptions::new()
                .read(true)
                .share_mode(1)
                .open(f.path("b.txt"))
                .unwrap()
        };
        let held = open();
        let r = revert(&f.place, &all).await.unwrap().refused.unwrap();
        assert_eq!((r.code, r.path.as_deref()), ("inUse", Some("b.txt")));
        assert_eq!(read(&f, "a.txt").unwrap(), "mine\n");
        drop(held);
        let copy = done(revert(&f.place, &all).await.unwrap());
        let held = open();
        let r = restore(&f.place, &copy).await.unwrap().refused.unwrap();
        assert_eq!(r.code, "inUse");
        assert_eq!(read(&f, "a.txt").unwrap(), "a\n");
        drop(held);
        done(restore(&f.place, &copy).await.unwrap());
        assert_eq!(read(&f, "a.txt").unwrap(), "mine\n");
        assert_eq!(read(&f, "b.txt").unwrap(), "mine too\n");
    }
}
