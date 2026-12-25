//! Staging and taking it back, on every system: only the index changes, and it is as the
//! person's own git would have made it.

use super::seeing_tests::Fix;
use super::*;

const TEN: &str = "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n";

pub(super) fn on_trial(files: &[(&str, &str)]) -> Fix {
    let f = Fix::new(files);
    ON_TRIAL.lock().unwrap().insert(f.place.root.clone());
    f
}

impl Fix {
    async fn item(&self, path: &str) -> Item {
        let v = self.view().await;
        let f = v.files.into_iter().find(|f| f.path == path);
        let f = f.unwrap_or_else(|| panic!("{path} isn't listed"));
        Item {
            path: f.path,
            seen: f.seen,
            parts: None,
        }
    }

    async fn tick(&self, paths: &[&str], on: bool) -> Reply {
        let mut items = Vec::new();
        for p in paths {
            items.push(self.item(p).await);
        }
        stage(&self.place, &items, on).await.unwrap()
    }

    /// The index as git tells it: mode, id and path.
    fn staged(&self) -> String {
        self.git(&["ls-files", "-s"])
    }

    /// What the person's own git makes of the same files, and back again.
    fn as_git_does(&self, args: &[&str]) -> String {
        let index = self.path(".git/index");
        let was = std::fs::read(&index).unwrap();
        let time = index.metadata().unwrap().modified().unwrap();
        self.git(args);
        let staged = self.staged();
        std::fs::write(&index, was).unwrap();
        // With its time: by that, git knows of a file changed in the same second as itself.
        let back = std::fs::File::options().write(true).open(&index).unwrap();
        back.set_modified(time).unwrap();
        staged
    }
}

fn ok(r: Reply) {
    assert_eq!(r.refused, None);
}

#[tokio::test]
async fn each_file_is_staged_as_git_would_and_taken_back() {
    let deep = format!("{0}/{0}/{0}/{0}/last ü.txt", "d".repeat(70));
    let f = on_trial(&[("a.txt", TEN), ("gone.txt", "x\n"), (&deep, "deep\n")]);
    let before = f.staged();
    f.write("a.txt", "1\nTWO\n3\n");
    f.write("dir/new file.txt", "n\n");
    f.write("empty.txt", "");
    f.write(&deep, "deeper\n");
    std::fs::remove_file(f.path("gone.txt")).unwrap();
    let on_disk = |f: &Fix| {
        ["a.txt", "dir/new file.txt", "empty.txt", &deep].map(|p| std::fs::read(f.path(p)).unwrap())
    };
    let files = on_disk(&f);
    let all = ["a.txt", "dir/new file.txt", "empty.txt", "gone.txt", &deep];
    let wanted = f.as_git_does(&["add", "-A"]);
    assert_ne!(wanted, before);

    ok(f.tick(&all, true).await);
    assert_eq!(f.staged(), wanted);
    assert!(f.view().await.files.iter().all(|f| f.tick == "in"));
    ok(f.tick(&all, false).await);
    assert_eq!(f.staged(), before);
    assert_eq!(on_disk(&f), files, "no file was touched");
    assert!(!f.path(".git/index.lock").exists());
    f.git(&["fsck", "--strict"]);
}

#[tokio::test]
async fn one_part_of_a_file_can_be_staged() {
    let f = on_trial(&[("a.txt", TEN)]);
    f.write(
        "a.txt",
        &TEN.replace("2\n", "two\n").replace("9\n", "nine\n"),
    );
    let v = f.view().await;
    let part = v.files[0].parts[1].id.clone();
    let mut item = f.item("a.txt").await;
    item.parts = Some(vec![part]);
    ok(stage(&f.place, &[item], true).await.unwrap());
    assert_eq!(
        f.git(&["show", ":a.txt"]),
        TEN.replace("9\n", "nine\n").trim_end()
    );
    let v = f.view().await;
    assert_eq!(v.files[0].tick, "part");
    let ticked: Vec<bool> = v.files[0].parts.iter().map(|p| p.ticked).collect();
    assert_eq!(ticked, [false, true]);
}

/// Git keeps `\n`, whatever is on disk, where the person has it so. Most have, on Windows.
#[tokio::test]
async fn windows_line_endings_are_not_staged() {
    let f = on_trial(&[("a.txt", "one\ntwo\n"), ("keeps.txt", "one\r\n")]);
    f.git(&["config", "core.autocrlf", "true"]);
    f.write(".gitattributes", "keeps.txt -text\n");
    f.write("a.txt", "one\r\n2\r\n");
    f.write("new.txt", "new\r\n");
    f.write("keeps.txt", "one\r\ntwo\r\n");
    let all = [".gitattributes", "a.txt", "keeps.txt", "new.txt"];
    let wanted = f.as_git_does(&["add", "-A"]);
    ok(f.tick(&all, true).await);
    assert_eq!(f.staged(), wanted);
    let size = |p: &str| f.git(&["cat-file", "-s", &format!(":{p}")]);
    assert_eq!((size("a.txt"), size("new.txt")), ("6".into(), "4".into()));
    assert_eq!(size("keeps.txt"), "10");
}

/// What a disk on Windows can't say is kept as git has it: who may run a file, and that one is
/// really a link. Whether the repository says so itself or not.
#[tokio::test]
async fn what_the_disk_cannot_say_stays_as_git_has_it() {
    let f = on_trial(&[("run.sh", "a\n"), ("link", "a.txt")]);
    let oid = f.git(&["rev-parse", ":link"]);
    f.git(&["update-index", "--chmod=+x", "run.sh"]);
    f.git(&["update-index", "--cacheinfo", &format!("120000,{oid},link")]);
    f.git(&["commit", "-qm", "as they are"]);
    f.git(&["config", "core.symlinks", "false"]);
    if cfg!(unix) {
        f.git(&["config", "core.filemode", "false"]);
    }
    f.write("run.sh", "b\n");
    ok(f.tick(&["run.sh"], true).await);
    assert!(f.staged().contains("100755"), "{}", f.staged());
    if cfg!(windows) {
        f.git(&["config", "core.filemode", "true"]);
        f.write("run.sh", "c\n");
        ok(f.tick(&["run.sh"], true).await);
        assert!(f.staged().contains("100755"), "{}", f.staged());
        f.write("link", "b.txt");
        ok(f.tick(&["link"], true).await);
        assert!(f.staged().contains("120000"), "{}", f.staged());
        assert_eq!(f.git(&["show", ":link"]), "b.txt");
    }
}

#[tokio::test]
async fn a_lock_of_gits_is_named_and_left() {
    let f = on_trial(&[("a.txt", "a\n")]);
    f.write("a.txt", "b\n");
    let item = f.item("a.txt").await;
    let before = f.staged();
    let lock = f.path(".git/index.lock");
    std::fs::write(&lock, "").unwrap();
    let said = |r: Reply| r.refused.unwrap();
    let now = said(stage(&f.place, &[item.clone()], true).await.unwrap());
    assert_eq!(now.code, "locked");
    assert!(!now.message.contains("index.lock"), "{}", now.message);
    // One that has been there for long may be left from a git that is gone.
    let old = std::time::SystemTime::now() - std::time::Duration::from_secs(300);
    let file = std::fs::File::options().write(true).open(&lock).unwrap();
    file.set_modified(old).unwrap();
    drop(file);
    let later = said(stage(&f.place, &[item], true).await.unwrap());
    assert!(
        later.message.contains(".git/index.lock"),
        "{}",
        later.message
    );
    assert!(lock.exists());
    std::fs::remove_file(&lock).unwrap();
    assert_eq!(f.staged(), before);
}

#[tokio::test]
async fn nothing_is_staged_that_is_not_what_was_shown() {
    let f = on_trial(&[("a.txt", "a\n")]);
    f.write("a.txt", "b\n");
    let item = f.item("a.txt").await;
    let before = f.staged();
    f.write("a.txt", "newer\n");
    let r = stage(&f.place, &[item], true).await.unwrap();
    assert_eq!(r.refused.unwrap().code, "changed");
    assert_eq!(f.staged(), before);
}

#[cfg(windows)]
mod windows {
    use std::os::windows::fs::OpenOptionsExt as _;

    use super::*;

    /// Its own switch: the rest can go on before this does.
    #[tokio::test]
    async fn what_is_staged_can_not_be_committed_from_here_yet() {
        let f = on_trial(&[("a.txt", "a\n")]);
        f.write("a.txt", "b\n");
        ok(f.tick(&["a.txt"], true).await);
        let v = f.view().await;
        assert_eq!(v.no_commit, Some("windows"));
        let first = v.head.clone().unwrap();
        let request = commit::CommitRequest {
            message: "m".into(),
            head: v.head.clone(),
            branch: v.branch.clone(),
            staged: v.staged.clone(),
            files: vec![f.item("a.txt").await],
        };
        for r in [
            commit::start(&f.place, &request).await,
            commit::undo(&f.place, &first).await,
        ] {
            assert_eq!(r.unwrap().refused.unwrap().code, "noCommit");
        }
        assert_eq!(f.git(&["rev-parse", "HEAD"]), first);
        // As the window says: git takes just what is ticked.
        f.write("other.txt", "not ticked\n");
        f.git(&["commit", "-qm", "from a terminal"]);
        assert_eq!(
            f.git(&["show", "--name-only", "--format=", "HEAD"]),
            "a.txt"
        );
    }

    #[tokio::test]
    async fn one_that_nobody_else_may_read_is_named() {
        let f = on_trial(&[("a.txt", "a\n")]);
        f.write("new.db", "x\n");
        f.write("a.txt", "b\n");
        let shown = f.item("new.db").await;
        let open = |lets| {
            std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .share_mode(lets)
                .open(f.path("new.db"))
                .unwrap()
        };
        let before = f.staged();
        let held = open(0);
        let r = stage(&f.place, &[shown], true)
            .await
            .unwrap()
            .refused
            .unwrap();
        // It looks different now, or it is told as what it is: either way nothing is staged.
        assert!(
            matches!(r.code, "changed" | "lockedFile" | "inUse"),
            "{r:?}"
        );
        let r = f.tick(&["new.db"], true).await.refused.unwrap();
        assert!(r.message.contains("open in another program"), "{r:?}");
        assert_eq!(f.staged(), before);
        drop(held);
        // One that lets others read is no trouble: nothing is written to it.
        let held = open(7);
        ok(f.tick(&["new.db"], true).await);
        drop(held);
        assert!(f.staged().contains("new.db"));
    }

    #[tokio::test]
    async fn a_link_is_not_staged_as_a_place_on_this_computer() {
        let f = on_trial(&[("a.txt", "a\n")]);
        std::fs::create_dir(f.tmp.path().join("away")).unwrap();
        let away = f.tmp.path().canonicalize().unwrap().join("away");
        super::super::super::junction::create(&away, &f.path("link")).unwrap();
        let before = f.staged();
        let r = f.tick(&["link"], true).await.refused.unwrap();
        assert_eq!(r.code, "lockedFile");
        assert_eq!(f.staged(), before);
    }

    /// Another git reads the index for a moment, as the person's prompt does after each command.
    #[tokio::test(flavor = "multi_thread")]
    async fn an_index_that_is_being_read_is_waited_for() {
        let f = on_trial(&[("a.txt", "a\n")]);
        f.write("a.txt", "b\n");
        let item = f.item("a.txt").await;
        let reading = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(3)
            .open(f.path(".git/index"))
            .unwrap();
        let let_go = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(900));
            drop(reading);
        });
        ok(stage(&f.place, &[item], true).await.unwrap());
        let_go.join().unwrap();
        assert_eq!(f.git(&["show", ":a.txt"]), "b");
    }
}
