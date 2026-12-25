//! What is shown, on every system. Windows reads git another way ([`git`]) and can't write yet,
//! so this is what it has to do; the rest of [`super::tests`] is Unix only.
//!
//! [`git`]: super::super::git

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use super::history::{Contents, Which};
use super::*;

/// The person's git, in `at`.
pub(super) fn git(at: &Path, args: &[&str]) -> String {
    let out = std::process::Command::new("git")
        .args(["-c", "init.defaultBranch=main", "-c", "core.longpaths=true"])
        .args(["-c", "user.name=Ada", "-c", "user.email=ada@example.com"])
        // Nothing of git's own accord, in a folder that is compared afterwards.
        .args(["-c", "gc.auto=0", "-c", "maintenance.auto=false"])
        .args(args)
        .current_dir(crate::test_paths::real(at))
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim_end().to_string()
}

pub(super) struct Fix {
    pub tmp: tempfile::TempDir,
    pub place: Place,
}

impl Fix {
    pub fn new(files: &[(&str, &str)]) -> Fix {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().canonicalize().unwrap();
        // As the app hands it over: on Windows in its long form.
        let root = base.join("a project ü");
        std::fs::create_dir(&root).unwrap();
        let f = Fix {
            tmp,
            place: Place {
                root,
                data: base.join("data"),
                check: Arc::new(|_| Ok(())),
                check_git: Arc::new(|_| Ok(())),
                db: None,
            },
        };
        f.git(&["init", "-q"]);
        for (p, t) in files {
            f.write(p, t);
        }
        f.git(&["add", "-A"]);
        f.git(&["commit", "-qm", "first"]);
        f
    }

    pub fn git(&self, args: &[&str]) -> String {
        git(&self.place.root, args)
    }
    pub fn path(&self, p: &str) -> PathBuf {
        self.place.root.join(p)
    }
    pub fn write(&self, p: &str, t: &str) {
        let at = self.path(p);
        std::fs::create_dir_all(at.parent().unwrap()).unwrap();
        std::fs::write(at, t).unwrap();
    }
    pub async fn view(&self) -> ChangesView {
        view(&self.place).await.unwrap()
    }
    /// Each file with what is said of it.
    pub async fn seen(&self) -> Vec<(String, &'static str, Option<u32>, Option<u32>)> {
        let v = self.view().await;
        assert_eq!((v.state, v.branch.as_deref()), ("ready", Some("main")));
        v.files
            .into_iter()
            .map(|f| (f.path, f.kind, f.added, f.removed))
            .collect()
    }
}

const TEN: &str = "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n";

#[tokio::test]
async fn what_changed_is_listed_with_its_lines() {
    // Deeper than the 260 letters Windows stops at by itself.
    let deep = format!("{0}/{0}/{0}/the last ü.txt", "d".repeat(90));
    let f = Fix::new(&[("a.txt", TEN), ("gone.txt", "x\n"), (&deep, "deep\n")]);
    assert_eq!(f.seen().await, []);
    f.write("a.txt", "1\nTWO\n3\n4\n5\n6\n7\n8\n9\n10\n11\n");
    f.write("dir/new file.txt", "n1\nn2\n");
    f.write(&deep, "deep\ndeeper\n");
    std::fs::remove_file(f.path("gone.txt")).unwrap();
    assert_eq!(
        f.seen().await,
        [
            ("a.txt".into(), "edited", Some(2), Some(1)),
            (deep.clone(), "edited", Some(1), Some(0)),
            ("dir/new file.txt".into(), "new", Some(2), Some(0)),
            ("gone.txt".into(), "removed", Some(0), Some(1)),
        ]
    );
    let one = file(&f.place, "a.txt").await.unwrap().unwrap();
    let rows: Vec<String> = one.file.parts[0]
        .rows
        .iter()
        .map(|r| format!("{}{} {}", r.mark, r.n, r.text))
        .collect();
    assert_eq!(rows, [" 1 1", "-2 2", "+2 TWO", " 3 3", " 4 4", " 5 5"]);

    // What was staged elsewhere is told, and no file is called ready to run.
    f.git(&["add", "a.txt"]);
    let v = f.view().await;
    let a = &v.files[0];
    assert_eq!((a.path.as_str(), a.tick), ("a.txt", "in"));
    assert!(a.parts.iter().all(|p| p.kind == "lines"));
    assert_eq!(v.look_only.is_some(), cfg!(windows));
}

#[tokio::test]
async fn only_the_changed_line_shows_where_windows_line_endings_are_used() {
    let f = Fix::new(&[("a.txt", "one\ntwo\nthree\n")]);
    f.git(&["config", "core.autocrlf", "true"]);
    f.write("a.txt", "one\r\n2\r\nthree\r\n");
    f.write("b.txt", "b\r\n");
    assert_eq!(
        f.seen().await,
        [
            ("a.txt".into(), "edited", Some(1), Some(1)),
            ("b.txt".into(), "new", Some(1), Some(0)),
        ]
    );
}

#[tokio::test]
async fn a_second_work_tree_shows_its_own_changes() {
    let f = Fix::new(&[("a.txt", "a\n")]);
    f.git(&["worktree", "add", "-q", "-b", "side", "../side"]);
    let side = f.tmp.path().canonicalize().unwrap().join("side");
    std::fs::write(side.join("a.txt"), "b\n").unwrap();
    let place = Place {
        root: side,
        ..f.place.clone()
    };
    let v = view(&place).await.unwrap();
    assert_eq!((v.state, v.branch.as_deref()), ("ready", Some("side")));
    assert_eq!(v.files.len(), 1);
    assert_eq!(f.seen().await, []);
}

#[tokio::test]
async fn a_folder_without_git_or_inside_a_repository_is_told_apart() {
    let f = Fix::new(&[("sub/a.txt", "a\n")]);
    let at = |root: PathBuf| Place {
        root,
        ..f.place.clone()
    };
    let inside = view(&at(f.path("sub"))).await.unwrap();
    assert_eq!(inside.state, "inside");
    let other = tempfile::tempdir().unwrap();
    let root = other.path().canonicalize().unwrap();
    assert_eq!(view(&at(root)).await.unwrap().state, "untracked");
}

#[tokio::test]
async fn looking_starts_nothing_and_changes_nothing() {
    let f = Fix::new(&[
        ("a.txt", "a\n"),
        (".gitattributes", "*.txt filter=evil diff=evil\n"),
    ]);
    let mark = f.path("ran");
    let run = format!(
        "touch '{}'",
        crate::test_paths::typed(&mark).replace('\\', "/")
    );
    for k in [
        "filter.evil.clean",
        "filter.evil.smudge",
        "diff.evil.textconv",
        "diff.external",
        "core.fsmonitor",
    ] {
        f.git(&["config", k, &run]);
    }
    f.write("a.txt", "b\n");
    let index = std::fs::read(f.path(".git/index")).unwrap();
    let names = f.seen().await;
    assert_eq!(names.len(), 1);
    file(&f.place, "a.txt").await.unwrap();
    history::of(&f.place, "a.txt", 0).await.unwrap();
    assert!(!mark.exists());
    assert_eq!(std::fs::read(f.path(".git/index")).unwrap(), index);
}

/// As long as before and written in the same second as the commit: only the time of the index
/// says that git has to look into the file, and what git is given here is a copy of it.
#[tokio::test]
async fn a_change_in_the_second_of_the_commit_is_seen() {
    for i in 0..8 {
        let f = Fix::new(&[("a.txt", "one\ntwo\n")]);
        f.write("a.txt", "1ne\ntwo\n");
        // Well into the next second, where a copy with a time of its own would mislead.
        tokio::time::sleep(std::time::Duration::from_millis(1100)).await;
        assert_eq!(f.view().await.files.len(), 1, "{i}: not listed");
        let marks = super::super::git::read_git_status(&f.place.root, |_| true).await;
        assert_eq!(marks.unwrap().unwrap().modified, 1, "{i}: no mark");
    }
}

/// The index is replaced again and again: at no look is a file of the project new or deleted.
#[tokio::test(flavor = "multi_thread")]
async fn an_index_that_is_just_being_replaced_is_never_taken_for_none() {
    let f = Fix::new(&[("a.txt", "a\n"), ("b.txt", "b\n")]);
    let (root, stop) = (f.place.root.clone(), Arc::new(AtomicBool::new(false)));
    let over = stop.clone();
    let busy = tokio::task::spawn_blocking(move || {
        let mut n = 0;
        while !over.load(Ordering::SeqCst) {
            n += 1;
            // As quick as git can: it writes the index and does nothing else.
            git(&root, &["update-index", "--force-write-index"]);
        }
        n
    });
    for i in 0..40 {
        let status = super::super::git::read_git_status(&f.place.root, |_| true).await;
        let s = status
            .unwrap()
            .unwrap_or_else(|| panic!("{i}: no repository"));
        assert_eq!(s.modified, 0, "{i}: {s:?}");
    }
    stop.store(true, Ordering::SeqCst);
    assert!(busy.await.unwrap() > 20, "nothing went on meanwhile");
}

/// Commits, and git tidying up after them, while the list is read again and again. It is always
/// a true one: on this branch, with a commit, and nothing changed that wasn't.
#[tokio::test(flavor = "multi_thread")]
async fn reading_while_git_commits_and_packs_is_never_wrong() {
    let f = Fix::new(&[("a.txt", "a\n"), ("mine.txt", "m\n")]);
    f.write("mine.txt", "changed\n");
    let (root, stop) = (f.place.root.clone(), Arc::new(AtomicBool::new(false)));
    let over = stop.clone();
    let busy = tokio::task::spawn_blocking(move || {
        let mut n = 0;
        while !over.load(Ordering::SeqCst) {
            n += 1;
            std::fs::write(root.join("a.txt"), format!("{n}\n")).unwrap();
            git(&root, &["commit", "-qm", "more", "a.txt"]);
            git(&root, &["pack-refs", "--all"]);
            if n % 4 == 0 {
                git(&root, &["repack", "-adq"]);
            }
        }
        n
    });
    for _ in 0..15 {
        let v = f.view().await;
        assert_eq!((v.state, v.branch.as_deref()), ("ready", Some("main")));
        assert!(v.head.is_some(), "a branch without a commit");
        let mine = v.files.iter().find(|f| f.path == "mine.txt").unwrap();
        assert_eq!((mine.kind, mine.added), ("edited", Some(1)));
        assert!(v.files.iter().all(|f| f.kind == "edited"), "{:?}", v.files);
    }
    stop.store(true, Ordering::SeqCst);
    assert!(busy.await.unwrap() > 1, "nothing went on meanwhile");
}

/// As long as before and written in the same second as the commit: only the time of the index
/// says that git has to look into the file, and what git is given here is a copy of it.
#[tokio::test]
async fn a_change_in_the_second_of_the_commit_is_seen() {
    for i in 0..8 {
        let f = Fix::new(&[("a.txt", "one\ntwo\n")]);
        f.write("a.txt", "1ne\ntwo\n");
        // Well into the next second, where a copy with a time of its own would mislead.
        tokio::time::sleep(std::time::Duration::from_millis(1100)).await;
        assert_eq!(f.view().await.files.len(), 1, "{i}: not listed");
        let marks = super::super::git::read_git_status(&f.place.root, |_| true).await;
        assert_eq!(marks.unwrap().unwrap().modified, 1, "{i}: no mark");
    }
}

/// The index is replaced again and again: at no look is a file of the project new or deleted.
#[tokio::test(flavor = "multi_thread")]
async fn an_index_that_is_just_being_replaced_is_never_taken_for_none() {
    let f = Fix::new(&[("a.txt", "a\n"), ("b.txt", "b\n")]);
    let (root, stop) = (f.place.root.clone(), Arc::new(AtomicBool::new(false)));
    let over = stop.clone();
    let busy = tokio::task::spawn_blocking(move || {
        let mut n = 0;
        while !over.load(Ordering::SeqCst) {
            n += 1;
            // As quick as git can: it writes the index and does nothing else.
            git(&root, &["update-index", "--force-write-index"]);
        }
        n
    });
    for i in 0..40 {
        let status = super::super::git::read_git_status(&f.place.root, |_| true).await;
        let s = status
            .unwrap()
            .unwrap_or_else(|| panic!("{i}: no repository"));
        assert_eq!(s.modified, 0, "{i}: {s:?}");
    }
    stop.store(true, Ordering::SeqCst);
    assert!(busy.await.unwrap() > 20, "nothing went on meanwhile");
}

/// Until now each branch was a file of its own. When git packs them for the first time, it does
/// so between finding the repository and reading it.
#[cfg(unix)]
#[tokio::test]
async fn the_first_packing_of_the_branches_loses_no_commit() {
    let f = Fix::new(&[("a.txt", "a\n")]);
    assert!(!f.path(".git/packed-refs").exists());
    let pack = "GIT_DIR=.git GIT_COMMON_DIR=.git GIT_OBJECT_DIRECTORY=.git/objects \
                git pack-refs --all && exec \"$@\"";
    super::super::git::killed::around(&f.place.root, "status", pack, 1);
    let v = f.view().await;
    assert!(f.path(".git/packed-refs").exists() && !f.path(".git/refs/heads/main").exists());
    assert!(v.head.is_some() && v.files.is_empty(), "{v:?}");
}

#[tokio::test]
async fn a_files_history_and_a_commit_can_be_read() {
    let f = Fix::new(&[("old name.txt", TEN)]);
    let first = f.git(&["rev-parse", "HEAD"]);
    f.git(&["mv", "old name.txt", "new.txt"]);
    f.git(&["commit", "-qm", "renamed"]);
    f.write("new.txt", &TEN.replace('5', "five"));
    f.git(&["commit", "-qam", "edited"]);
    let h = history::of(&f.place, "new.txt", 0).await.unwrap();
    let said: Vec<_> = h
        .versions
        .iter()
        .map(|v| (v.subject.as_str(), v.kind))
        .collect();
    assert_eq!(
        said,
        [
            ("edited", "edited"),
            ("renamed", "renamed"),
            ("first", "new")
        ]
    );
    assert!(!h.uncommitted);
    let which = Which::Commit {
        oid: first.clone(),
        was: None,
    };
    // As git would put it on disk here, so that it can be compared with what is there.
    for (windows_endings, text) in [("false", TEN.into()), ("true", TEN.replace('\n', "\r\n"))] {
        f.git(&["config", "core.autocrlf", windows_endings]);
        let v = history::version(&f.place, "old name.txt", &which)
            .await
            .unwrap();
        assert_eq!(v.after, Contents::Text { text });
    }

    let since = commits_since(&f.place, &first).await.unwrap().unwrap();
    assert_eq!(since.len(), 2);
    let shown = show(&f.place, &since[0].oid).await.unwrap().unwrap();
    assert_eq!((shown.message.as_str(), shown.files.len()), ("edited", 1));
}

#[tokio::test]
async fn a_change_is_by_the_session_whose_hook_told_of_it() {
    let mut f = Fix::new(&[("src/a.txt", TEN)]);
    let db = crate::db::PaDb::new(f.tmp.path().join("ikenga.db"));
    let pool = db.ensure_pool().await.unwrap();
    f.place.db = Some(pool.clone());
    // An agent writes the path as people do.
    let named = crate::test_paths::typed(&f.path("src/a.txt"));
    let input = serde_json::json!({
        "file_path": named, "old_string": "2\n", "new_string": "two\n",
    });
    let report = |event| authors::Report {
        terminal: "t1",
        event,
        tool: "Edit",
        input: &input,
        cwd: None,
    };
    authors::note(&pool, report("PreToolUse")).await;
    f.write("src/a.txt", &TEN.replace("2\n", "two\n"));
    authors::note(&pool, report("PostToolUse")).await;
    let v = f.view().await;
    let who: Vec<_> = v.files[0].parts[0]
        .who
        .iter()
        .map(|w| w.id.as_str())
        .collect();
    assert_eq!(who, ["t1"]);
    let last = last_by(&f.place, "src/a.txt").await.unwrap().unwrap();
    assert_eq!(last.who.id, "t1");
    drop(f.place.db.take());
    pool.close().await;
}

#[cfg(windows)]
mod windows {
    use std::io::Write as _;
    use std::os::windows::fs::OpenOptionsExt as _;

    use super::*;

    /// As a database or an office program opens its file.
    fn hold_open(at: &Path) -> std::fs::File {
        std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .share_mode(0)
            .open(at)
            .unwrap()
    }

    #[tokio::test]
    async fn a_file_another_program_keeps_to_itself_is_named() {
        let f = Fix::new(&[("a.txt", "a\n"), ("book.txt", "b\n")]);
        f.write("a.txt", "b\n");
        f.write("new.db", "x\n");
        let held = hold_open(&f.path("new.db"));
        let v = f.view().await;
        let said: Vec<_> = v.files.iter().map(|f| (f.path.as_str(), f.lock)).collect();
        assert_eq!(said, [("a.txt", None), ("new.db", Some("held"))]);
        drop(held);

        f.write("book.txt", "changed\n");
        let held = hold_open(&f.path("book.txt"));
        let e = view(&f.place).await.unwrap_err();
        assert!(e.starts_with("book.txt is open in another program"), "{e}");
        drop(held);
        assert_eq!(f.view().await.files.len(), 3);
    }

    /// Who may run a file is something git remembers and Windows doesn't.
    #[tokio::test]
    async fn a_file_that_may_be_run_doesnt_seem_to_lose_that() {
        let f = Fix::new(&[("run.sh", "a\n")]);
        f.git(&["update-index", "--chmod=+x", "run.sh"]);
        f.git(&["commit", "-qm", "may be run"]);
        assert_eq!(f.seen().await, []);
        f.write("run.sh", "b\n");
        let v = f.view().await;
        assert_eq!(v.files.len(), 1);
        assert!(v.files[0].parts.iter().all(|p| p.kind == "lines"));
    }

    /// It is listed as what it is, and nothing behind it is.
    #[tokio::test]
    async fn what_is_behind_a_link_to_a_folder_is_not_read() {
        let f = Fix::new(&[("a.txt", "a\n"), ("moved/b.txt", "b\n")]);
        let away = f.tmp.path().canonicalize().unwrap().join("away");
        std::fs::create_dir(&away).unwrap();
        std::fs::write(away.join("secret.txt"), "hidden words\n").unwrap();
        let link = |at: &str| super::super::super::junction::create(&away, &f.path(at)).unwrap();
        link("link");
        let v = f.view().await;
        assert_eq!(f.seen().await, [("link".into(), "new", None, None)]);
        assert!(!format!("{v:?}").contains("secret"));
        let one = file(&f.place, "link").await.unwrap();
        assert!(!format!("{one:?}").contains("hidden words"));
        let marks = super::super::super::git::read_git_status(&f.place.root, |_| true).await;
        let marks = marks.unwrap().unwrap().untracked;
        assert_eq!(marks.len(), 1, "{marks:?}");
        assert_eq!(marks[0].path, "link");

        // A folder git has files in is such a link by now: git would compare those behind it.
        std::fs::remove_dir_all(f.path("moved")).unwrap();
        link("moved");
        std::fs::write(away.join("b.txt"), "hidden words\n").unwrap();
        let e = view(&f.place).await.unwrap_err();
        assert!(e.contains("`moved` leads out"), "{e}");
        assert!(away.join("secret.txt").exists());
    }

    /// Git asks for the repository of every folder in here that says it has one.
    #[tokio::test]
    async fn a_repository_inside_that_is_elsewhere_is_not_asked_for() {
        let f = Fix::new(&[("a.txt", "a\n"), ("was-file", "x\n")]);
        f.write("inner/.git", "gitdir: //127.0.0.1/none/x\n");
        f.write("inner/b.txt", "b\n");
        assert_eq!(
            f.seen().await,
            [("inner/".into(), "repository", None, None)]
        );
        std::fs::remove_file(f.path("inner/.git")).unwrap();
        f.write("inner/.git/HEAD", "ref: refs/heads/x\n");
        f.write("inner/.git/commondir", "//127.0.0.1/none/x\n");
        assert_eq!(
            f.seen().await,
            [("inner/".into(), "repository", None, None)]
        );
        std::fs::remove_file(f.path("was-file")).unwrap();
        f.write("was-file/.git", "gitdir: //127.0.0.1/none/x\n");
        let e = view(&f.place).await.unwrap_err();
        assert!(e.contains("`was-file` leads out"), "{e}");
    }

    /// Until undo has been tried here: whatever is asked, nothing is written.
    #[tokio::test]
    async fn nothing_can_be_written_yet() {
        let f = Fix::new(&[("a.txt", "a\n")]);
        let first = f.git(&["rev-parse", "HEAD"]);
        f.write("a.txt", "b\n");
        let v = f.view().await;
        let item = Item {
            path: "a.txt".into(),
            seen: v.files[0].seen.clone(),
            parts: None,
        };
        let request = commit::CommitRequest {
            message: "m".into(),
            head: v.head.clone(),
            branch: v.branch.clone(),
            staged: v.staged.clone(),
            files: vec![],
        };
        let which = Which::Commit {
            oid: first.clone(),
            was: None,
        };
        let index = std::fs::read(f.path(".git/index")).unwrap();
        let said = [
            stage(&f.place, &[item.clone()], true).await,
            revert(&f.place, &[item]).await,
            commit::start(&f.place, &request).await,
            commit::undo(&f.place, &first).await,
            start_tracking(&f.place).await,
            put_version::restore(&f.place, "a.txt", "a.txt", &which, "x").await,
        ];
        for (i, r) in said.into_iter().enumerate() {
            let code = r.unwrap().refused.map(|r| r.code);
            assert!(
                matches!(code, Some("lookOnly" | "nothing")),
                "{i}: {code:?}"
            );
        }
        let beside = put_version::beside(&f.place, "a.txt", "a.txt", &which, "b.txt").await;
        assert!(beside.is_err() && !f.path("b.txt").exists());
        assert_eq!(std::fs::read_to_string(f.path("a.txt")).unwrap(), "b\n");
        assert_eq!(std::fs::read(f.path(".git/index")).unwrap(), index);
        assert_eq!(f.git(&["rev-parse", "HEAD"]), first);
        assert!(!f.path(".git/index.lock").exists());
    }

    #[tokio::test]
    async fn how_long_a_look_takes() {
        let f = Fix::new(&[("a.txt", TEN)]);
        f.write("a.txt", "x\n");
        let mut took = Vec::new();
        for _ in 0..8 {
            let at = std::time::Instant::now();
            f.view().await;
            took.push(at.elapsed().as_millis());
        }
        // Past the test's own capture, so that it can be read in a run that passed.
        let _ = writeln!(std::io::stderr(), "a whole look at Changes: {took:?} ms");
    }

    /// 20,000 files in 400 folders, as many again that are ignored in one, and a few new.
    #[tokio::test]
    async fn how_long_a_look_at_a_large_project_takes() {
        let f = Fix::new(&[(".gitignore", "out/\n")]);
        for i in 0..400 {
            let folder = f.path(&format!("src/{}/{i}", i % 20));
            std::fs::create_dir_all(&folder).unwrap();
            for n in 0..50 {
                std::fs::write(folder.join(format!("{n}.txt")), "x\n").unwrap();
            }
        }
        f.git(&["add", "-A"]);
        f.git(&["commit", "-qm", "large"]);
        std::fs::create_dir(f.path("out")).unwrap();
        for n in 0..20_000 {
            std::fs::write(f.path(&format!("out/{n}")), "").unwrap();
        }
        f.write("src/3/new.txt", "x\n");
        f.write("src/0/0/0.txt", "changed\n");
        let (mut looks, mut marks) = (Vec::new(), Vec::new());
        for _ in 0..4 {
            let at = std::time::Instant::now();
            assert_eq!(f.view().await.files.len(), 2);
            looks.push(at.elapsed().as_millis());
            let at = std::time::Instant::now();
            let m = super::super::super::git::read_git_status(&f.place.root, |_| true).await;
            assert_eq!(m.unwrap().unwrap().modified, 2);
            marks.push(at.elapsed().as_millis());
        }
        let at = std::time::Instant::now();
        f.git(&["status", "--porcelain"]);
        let _ = writeln!(
            std::io::stderr(),
            "20,000 files: a look at Changes {looks:?} ms, the marks {marks:?} ms, git's own status {} ms",
            at.elapsed().as_millis()
        );
    }
}
