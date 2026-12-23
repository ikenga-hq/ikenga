//! The rules in [`super`], each against real repositories in a temp folder.

use std::os::unix::fs::{symlink, PermissionsExt as _};
use std::path::{Path, PathBuf};
use std::time::Duration;

use super::commit::{progress, start, start_within, stop, undo, CommitRequest, Progress};
use super::*;

struct Fix {
    _tmp: tempfile::TempDir,
    place: Place,
}

fn git(dir: &Path, args: &[&str]) -> String {
    let out = std::process::Command::new("git")
        .args([
            "-c",
            "init.defaultBranch=main",
            "-c",
            "protocol.file.allow=always",
        ])
        .args(args)
        .current_dir(dir)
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

impl Fix {
    /// A repository with no commits yet.
    fn empty() -> Fix {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().canonicalize().unwrap();
        let root = base.join("project");
        std::fs::create_dir(&root).unwrap();
        git(&root, &["init", "-q"]);
        git(&root, &["config", "user.name", "Test"]);
        git(&root, &["config", "user.email", "test@example.com"]);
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

    fn with(files: &[(&str, &str)]) -> Fix {
        let f = Fix::empty();
        for (p, t) in files {
            f.write(p, t);
        }
        f.git(&["add", "-A"]);
        f.git(&["commit", "-qm", "first"]);
        f
    }

    fn git(&self, args: &[&str]) -> String {
        git(&self.place.root, args)
    }
    fn path(&self, p: &str) -> PathBuf {
        self.place.root.join(p)
    }
    fn write(&self, p: &str, t: &str) {
        let at = self.path(p);
        std::fs::create_dir_all(at.parent().unwrap()).unwrap();
        std::fs::write(at, t).unwrap();
    }
    fn read(&self, p: &str) -> String {
        std::fs::read_to_string(self.path(p)).unwrap()
    }
    fn hook(&self, name: &str, body: &str) {
        let at = self.path(".git/hooks").join(name);
        std::fs::create_dir_all(at.parent().unwrap()).unwrap();
        std::fs::write(&at, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&at, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    async fn view(&self) -> ChangesView {
        view(&self.place).await.unwrap()
    }
    async fn file(&self, p: &str) -> ChangedFile {
        let v = self.view().await;
        let names: Vec<_> = v.files.iter().map(|f| f.path.clone()).collect();
        let f = v.files.into_iter().find(|f| f.path == p);
        f.unwrap_or_else(|| panic!("{p} is not in {names:?}"))
    }
    async fn item(&self, p: &str) -> Item {
        let f = self.file(p).await;
        Item {
            path: f.path,
            seen: f.seen,
            parts: None,
        }
    }
    async fn part(&self, p: &str, i: usize) -> Item {
        let f = self.file(p).await;
        Item {
            parts: Some(vec![f.parts[i].id.clone()]),
            path: f.path,
            seen: f.seen,
        }
    }
    async fn tick(&self, p: &str) -> Reply {
        done(stage(&self.place, &[self.item(p).await], true).await)
    }
    async fn request(&self, message: &str) -> CommitRequest {
        let v = self.view().await;
        CommitRequest {
            message: message.into(),
            head: v.head,
            branch: v.branch,
            staged: v.staged,
            files: v
                .files
                .into_iter()
                .filter(|f| f.tick != "out")
                .map(|f| Item {
                    path: f.path,
                    seen: f.seen,
                    parts: None,
                })
                .collect(),
        }
    }
    async fn finish(&self) -> Progress {
        let id = run_id(&self.place);
        for _ in 0..600 {
            let p = progress(&self.place, &id).unwrap();
            if p.state != "running" {
                return p;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("the commit never ended");
    }
    async fn commit(&self, message: &str) -> Progress {
        done(start(&self.place, &self.request(message).await).await);
        self.finish().await
    }
    /// Files in the newest commit.
    fn committed(&self) -> Vec<String> {
        self.git(&["show", "--format=", "--name-only", "--no-renames", "HEAD"])
            .lines()
            .map(String::from)
            .collect()
    }
    fn copies_on_disk(&self) -> usize {
        std::fs::read_dir(self.place.data.join("change-copies"))
            .map(|d| {
                d.flatten()
                    .flat_map(|p| std::fs::read_dir(p.path()).unwrap())
                    .count()
            })
            .unwrap_or(0)
    }
}

fn run_id(place: &Place) -> String {
    super::commit::last_id(&place.root).expect("a commit was started")
}

fn done(r: Result<Reply, String>) -> Reply {
    let r = r.unwrap();
    assert_eq!(r.refused, None);
    r
}

fn refused(r: Result<Reply, String>) -> &'static str {
    r.unwrap().refused.expect("a refusal").code
}

const TEN: &str = "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n";

// ─── what is shown ───────────────────────────────────────────────────────────

#[tokio::test]
async fn shows_edited_new_and_removed_files_and_their_lines() {
    let f = Fix::with(&[("a.txt", TEN), ("gone.txt", "x\n"), ("same.txt", "s\n")]);
    f.write("a.txt", "1\nTWO\n3\n4\n5\n6\n7\n8\n9\n10\n11\n");
    f.write("dir/new file.txt", "n1\nn2\n");
    std::fs::remove_file(f.path("gone.txt")).unwrap();
    let v = f.view().await;
    assert_eq!(
        (v.state, v.branch.as_deref(), v.blocked),
        ("ready", Some("main"), None)
    );
    let got: Vec<_> = v
        .files
        .iter()
        .map(|f| (f.path.as_str(), f.kind, f.tick, f.added, f.removed))
        .collect();
    assert_eq!(
        got,
        [
            ("a.txt", "edited", "out", Some(2), Some(1)),
            ("dir/new file.txt", "new", "out", Some(2), Some(0)),
            ("gone.txt", "removed", "out", Some(0), Some(1)),
        ]
    );
    let one = file(&f.place, "a.txt").await.unwrap().unwrap();
    let rows: Vec<String> = one.file.parts[0]
        .rows
        .iter()
        .map(|r| format!("{}{} {}", r.mark, r.n, r.text))
        .collect();
    assert_eq!(rows, [" 1 1", "-2 2", "+2 TWO", " 3 3", " 4 4", " 5 5"]);
    let rows: Vec<u32> = one.file.parts[1].rows.iter().map(|r| r.n).collect();
    assert_eq!(rows, [8, 9, 10, 11]);
    assert!(file(&f.place, "same.txt").await.unwrap().is_none());
}

#[tokio::test]
async fn a_folder_without_git_says_so_and_can_be_tracked() {
    let tmp = tempfile::tempdir().unwrap();
    let base = tmp.path().canonicalize().unwrap();
    let f = Fix {
        place: Place {
            root: base.join("p"),
            data: base.join("data"),
            check: Arc::new(|_| Ok(())),
            check_git: Arc::new(|_| Ok(())),
            db: None,
        },
        _tmp: tmp,
    };
    std::fs::create_dir(&f.place.root).unwrap();
    f.write("a.txt", "a\n");
    assert_eq!(f.view().await.state, "untracked");
    let r = done(start_tracking(&f.place).await);
    let v = r.view.unwrap();
    assert_eq!((v.state, v.files.len()), ("ready", 1));
    assert!(!f.path(".git/hooks").exists(), "no template hooks");
    assert_eq!(refused(start_tracking(&f.place).await), "changed");
}

#[tokio::test]
async fn a_folder_of_a_larger_repository_is_not_called_untracked() {
    let f = Fix::with(&[("sub/a.txt", "a\n")]);
    let inner = Place {
        root: f.path("sub"),
        ..f.place.clone()
    };
    assert_eq!(view(&inner).await.unwrap().state, "inside");
}

#[tokio::test]
async fn reading_runs_nothing_the_repository_configures() {
    let f = Fix::with(&[
        ("a.txt", "a\n"),
        (".gitattributes", "*.txt filter=evil diff=evil\n"),
    ]);
    let mark = f.place.root.parent().unwrap().join("ran");
    let run = format!("touch {}", mark.display());
    for k in [
        "filter.evil.clean",
        "filter.evil.smudge",
        "diff.evil.textconv",
        "diff.external",
        "core.fsmonitor",
    ] {
        f.git(&["config", k, &run]);
    }
    f.hook("post-index-change", &run);
    f.hook("reference-transaction", &run);
    f.write("a.txt", "b\n");
    f.write("b.md", "b\n");
    let v = f.view().await;
    assert_eq!(v.files.len(), 2);
    file(&f.place, "a.txt").await.unwrap();
    f.tick("b.md").await;
    done(revert(&f.place, &[f.item("b.md").await]).await);
    assert!(!mark.exists());
}

#[tokio::test]
async fn too_many_files_is_an_error_not_a_shorter_list() {
    let f = Fix::with(&[("a.txt", "a\n")]);
    for i in 0..2001 {
        f.write(&format!("many/{i}"), "x");
    }
    let e = view(&f.place).await.unwrap_err();
    assert!(e.contains("2001 files changed"), "{e}");
}

// ─── staging ─────────────────────────────────────────────────────────────────

#[tokio::test]
async fn ticking_is_staging_and_what_was_staged_elsewhere_shows_as_ticked() {
    let f = Fix::with(&[("a.txt", "a\n"), ("b.txt", "b\n")]);
    f.write("a.txt", "A\n");
    f.write("b.txt", "B\n");
    f.git(&["add", "b.txt"]);
    assert_eq!(f.file("b.txt").await.tick, "in");
    let r = f.tick("a.txt").await;
    assert!(r.view.unwrap().files.iter().all(|f| f.tick == "in"));
    assert_eq!(f.git(&["diff", "--cached", "--name-only"]), "a.txt\nb.txt");
    assert_eq!(f.git(&["show", ":a.txt"]), "A");
    done(stage(&f.place, &[f.item("a.txt").await], false).await);
    assert_eq!(
        f.git(&["diff", "--cached", "--name-only"]),
        "b.txt",
        "b.txt is not dropped"
    );
    assert_eq!(f.read("a.txt"), "A\n", "the disk is not touched");
}

#[tokio::test]
async fn one_part_can_be_ticked_and_git_agrees() {
    let f = Fix::with(&[("a.txt", TEN)]);
    f.write("a.txt", "one\n2\n3\n4\n5\n6\n7\n8\n9\nten\n");
    let r = done(stage(&f.place, &[f.part("a.txt", 1).await], true).await);
    let a = &r.view.as_ref().unwrap().files[0];
    assert_eq!((a.tick, a.differs), ("part", false));
    assert_eq!(
        a.parts.iter().map(|p| p.ticked).collect::<Vec<_>>(),
        [false, true]
    );
    assert_eq!(f.git(&["show", ":a.txt"]), "1\n2\n3\n4\n5\n6\n7\n8\n9\nten");
    // The same as `git add -p` would have made it.
    done(stage(&f.place, &[f.part("a.txt", 0).await], true).await);
    assert_eq!(f.git(&["status", "--porcelain"]), "M  a.txt");
    done(stage(&f.place, &[f.part("a.txt", 1).await], false).await);
    assert_eq!(
        f.git(&["show", ":a.txt"]),
        "one\n2\n3\n4\n5\n6\n7\n8\n9\n10"
    );
}

#[tokio::test]
async fn nothing_is_staged_when_the_file_is_not_what_was_shown() {
    let f = Fix::with(&[("a.txt", "a\n")]);
    f.write("a.txt", "A\n");
    let old = f.item("a.txt").await;
    f.write("a.txt", "B\n");
    assert_eq!(
        refused(stage(&f.place, &[old.clone()], true).await),
        "changed"
    );
    assert_eq!(refused(revert(&f.place, &[old]).await), "changed");
    assert_eq!(f.git(&["diff", "--cached", "--name-only"]), "");
    assert_eq!(f.read("a.txt"), "B\n");
}

#[tokio::test]
async fn a_staged_version_that_exists_nowhere_else_is_shown_and_saved_before_it_goes() {
    let f = Fix::with(&[("a.txt", "a\n")]);
    f.write("a.txt", "staged elsewhere\n");
    f.git(&["add", "a.txt"]);
    f.write("a.txt", "on disk\n");
    let a = f.file("a.txt").await;
    assert_eq!((a.tick, a.differs, a.by_part), ("part", true, false));
    let r = f.tick("a.txt").await;
    assert_eq!(f.git(&["show", ":a.txt"]), "on disk");
    let id = r.copy.expect("a copy of the staged version");
    assert_eq!(copies::list(&f.place).await.unwrap()[0].why, "staged");
    done(restore(&f.place, &id).await);
    assert_eq!(f.git(&["show", ":a.txt"]), "staged elsewhere");
    assert_eq!(f.read("a.txt"), "on disk\n");
}

#[tokio::test]
async fn somebody_elses_index_lock_is_respected_and_left_alone() {
    let f = Fix::with(&[("a.txt", "a\n")]);
    f.write("a.txt", "A\n");
    let lock = f.path(".git/index.lock");
    std::fs::write(&lock, "theirs").unwrap();
    assert!(f.view().await.locked);
    let it = f.item("a.txt").await;
    let index = std::fs::read(f.path(".git/index")).unwrap();
    assert_eq!(
        refused(stage(&f.place, &[it.clone()], true).await),
        "locked"
    );
    assert_eq!(refused(revert(&f.place, &[it]).await), "locked");
    assert_eq!(
        refused(start(&f.place, &f.request("m").await).await),
        "locked"
    );
    assert_eq!(std::fs::read_to_string(&lock).unwrap(), "theirs");
    assert_eq!(std::fs::read(f.path(".git/index")).unwrap(), index);
    assert_eq!(f.read("a.txt"), "A\n");
    std::fs::remove_file(&lock).unwrap();
    f.tick("a.txt").await;
    assert!(!lock.exists(), "our own lock is gone");
}

#[tokio::test]
async fn new_removed_link_and_mode_changes_stage_as_git_would() {
    let f = Fix::with(&[("gone.txt", "x\n"), ("run.sh", "echo\n"), ("was", "w\n")]);
    std::fs::remove_file(f.path("gone.txt")).unwrap();
    std::fs::set_permissions(f.path("run.sh"), std::fs::Permissions::from_mode(0o755)).unwrap();
    f.write("odd \"name\"\t[x].txt", "n\n");
    symlink("/etc/hostname", f.path("link")).unwrap();
    std::fs::remove_file(f.path("was")).unwrap();
    symlink("run.sh", f.path("was")).unwrap();
    let sh = f.file("run.sh").await;
    assert_eq!((sh.parts.len(), sh.parts[0].kind), (1, "mode"));
    let mut items = Vec::new();
    for p in ["gone.txt", "run.sh", "odd \"name\"\t[x].txt", "link", "was"] {
        items.push(f.item(p).await);
    }
    let r = done(stage(&f.place, &items, true).await);
    assert!(
        r.view
            .as_ref()
            .unwrap()
            .files
            .iter()
            .all(|f| f.tick == "in"),
        "{:?}",
        r.view.as_ref().unwrap().files
    );
    let ours = f.git(&["ls-files", "-s"]);
    f.git(&["add", "-A"]);
    assert_eq!(
        ours,
        f.git(&["ls-files", "-s"]),
        "exactly what `git add` stages"
    );
    assert_eq!(
        f.git(&["show", ":link"]),
        "/etc/hostname",
        "the link, not its target"
    );
}

#[tokio::test]
async fn line_endings_follow_the_projects_rules() {
    let f = Fix::with(&[
        (".gitattributes", "*.txt text eol=crlf\n"),
        ("a.txt", "a\nb\nc\nd\ne\n"),
    ]);
    f.write("a.txt", "A\r\nb\r\nc\r\nd\r\nE\r\n");
    let a = f.file("a.txt").await;
    assert_eq!((a.added, a.parts.len()), (Some(2), 2), "only real changes");
    done(stage(&f.place, &[f.part("a.txt", 0).await], true).await);
    assert_eq!(f.git(&["show", ":a.txt"]), "A\nb\nc\nd\ne");
    done(revert(&f.place, &[f.part("a.txt", 1).await]).await);
    assert_eq!(f.read("a.txt"), "A\r\nb\r\nc\r\nd\r\ne\r\n");
    done(revert(&f.place, &[f.item("a.txt").await]).await);
    assert_eq!(f.read("a.txt"), "a\r\nb\r\nc\r\nd\r\ne\r\n");
    assert_eq!(f.git(&["status", "--porcelain"]), "");
}

#[tokio::test]
async fn binary_and_large_files_are_whole_files_only() {
    let f = Fix::with(&[("b.bin", "x\0y")]);
    std::fs::write(f.path("b.bin"), b"x\0z").unwrap();
    std::fs::write(f.path("big.txt"), "line\n".repeat(1_200_000)).unwrap();
    let (b, big) = (f.file("b.bin").await, f.file("big.txt").await);
    assert_eq!(
        (b.opaque, b.by_part, b.added),
        (Some("binary"), false, None)
    );
    assert_eq!((big.opaque, big.by_part), (Some("large"), false));
    f.tick("b.bin").await;
    f.tick("big.txt").await;
    assert_eq!(f.git(&["status", "--porcelain"]), "M  b.bin\nA  big.txt");
    let r = done(revert(&f.place, &[f.item("big.txt").await, f.item("b.bin").await]).await);
    assert!(!f.path("big.txt").exists());
    assert_eq!(std::fs::read(f.path("b.bin")).unwrap(), b"x\0y");
    done(restore(&f.place, &r.copy.unwrap()).await);
    assert_eq!(
        std::fs::metadata(f.path("big.txt")).unwrap().len(),
        6_000_000
    );
    assert_eq!(f.git(&["status", "--porcelain"]), "M  b.bin\nA  big.txt");
}

#[tokio::test]
async fn filtered_files_submodules_and_nested_repositories_are_left_alone() {
    let f = Fix::with(&[
        ("a.txt", "a\n"),
        (".gitattributes", "*.psd filter=lfs\n"),
        ("x.psd", "p\n"),
    ]);
    f.write("x.psd", "q\n");
    let sub = Fix::with(&[("s.txt", "s\n")]);
    f.git(&[
        "submodule",
        "add",
        "-q",
        sub.place.root.to_str().unwrap(),
        "sub",
    ]);
    f.write("nested/n.txt", "n\n");
    git(&f.path("nested"), &["init", "-q"]);
    git(&f.path("nested"), &["add", "-A"]);
    git(
        &f.path("nested"),
        &[
            "-c",
            "user.name=n",
            "-c",
            "user.email=n@n",
            "commit",
            "-qm",
            "n",
        ],
    );
    let v = f.view().await;
    let lock = |p: &str| v.files.iter().find(|f| f.path == p).unwrap().lock;
    assert_eq!(lock("x.psd"), Some("filter"));
    assert_eq!(lock("nested/"), Some("repository"));
    // Staged by `submodule add`: it is in the next commit, so it is shown.
    let s = v.files.iter().find(|f| f.path == "sub").unwrap();
    assert_eq!((s.kind, s.tick), ("submodule", "in"));
    for p in ["x.psd", "nested/", "sub"] {
        assert_eq!(
            refused(revert(&f.place, &[f.item(p).await]).await),
            "lockedFile",
            "{p}"
        );
    }
    assert_eq!(
        refused(stage(&f.place, &[f.item("x.psd").await], true).await),
        "lockedFile"
    );
    done(stage(&f.place, &[f.item("sub").await], false).await);
    assert!(!f.git(&["ls-files", "-s"]).contains("160000"));
}

#[tokio::test]
async fn a_file_in_a_folders_place_needs_both_ticked() {
    let f = Fix::with(&[("a/b.txt", "b\n")]);
    std::fs::remove_dir_all(f.path("a")).unwrap();
    f.write("a", "now a file\n");
    let new = f.item("a").await;
    assert_eq!(
        refused(stage(&f.place, &[new.clone()], true).await),
        "inWay"
    );
    assert_eq!(
        f.git(&["ls-files"]),
        "a/b.txt",
        "nothing was dropped quietly"
    );
    done(stage(&f.place, &[new, f.item("a/b.txt").await], true).await);
    assert_eq!(f.git(&["ls-files"]), "a");
}

// ─── staying inside the project ──────────────────────────────────────────────

#[tokio::test]
async fn no_path_leaves_the_project_or_reaches_into_git() {
    let f = Fix::with(&[("a.txt", "a\n")]);
    for p in [
        "../x",
        "/etc/passwd",
        "",
        "a/../../x",
        ".git/config",
        "sub/.GIT/hooks/x",
        "a/",
        "x\0y",
    ] {
        assert!(super::disk::inside(&f.place.root, p).is_err(), "{p:?}");
    }
    let outside = f.place.root.parent().unwrap().join("outside");
    std::fs::create_dir(&outside).unwrap();
    std::fs::write(outside.join("secret"), "s").unwrap();
    symlink(&outside, f.path("way")).unwrap();
    assert!(super::disk::inside(&f.place.root, "way/secret").is_err());
    let item = Item {
        path: "way/secret".into(),
        seen: "x".into(),
        parts: None,
    };
    assert_eq!(refused(revert(&f.place, &[item]).await), "changed");
    // The link itself is a new file; reverting removes the link only.
    done(revert(&f.place, &[f.item("way").await]).await);
    assert!(!f.path("way").is_symlink());
    assert_eq!(
        std::fs::read_to_string(outside.join("secret")).unwrap(),
        "s"
    );
}

#[tokio::test]
async fn a_folder_swapped_for_a_link_is_not_followed() {
    let f = Fix::with(&[("d/a.txt", "a\n")]);
    let outside = f.place.root.parent().unwrap().join("outside");
    std::fs::create_dir(&outside).unwrap();
    std::fs::write(outside.join("a.txt"), "theirs\n").unwrap();
    std::fs::remove_dir_all(f.path("d")).unwrap();
    symlink(&outside, f.path("d")).unwrap();
    let it = f.item("d/a.txt").await;
    assert_eq!(refused(revert(&f.place, &[it]).await), "inWay");
    assert_eq!(
        std::fs::read_to_string(outside.join("a.txt")).unwrap(),
        "theirs\n"
    );
}

#[tokio::test]
async fn a_path_the_caller_may_not_touch_is_refused() {
    let mut f = Fix::with(&[("a.txt", "a\n")]);
    f.write("a.txt", "A\n");
    let no = f.path("a.txt");
    f.place.check = Arc::new(move |p| {
        if p == no {
            Err("not allowed".into())
        } else {
            Ok(())
        }
    });
    let e = revert(&f.place, &[f.item("a.txt").await])
        .await
        .unwrap_err();
    assert!(e.contains("not allowed"));
    assert_eq!(f.read("a.txt"), "A\n");
}

// ─── reverting ───────────────────────────────────────────────────────────────

#[tokio::test]
async fn a_revert_saves_a_full_copy_first_and_undo_brings_everything_back() {
    let f = Fix::with(&[("a.txt", "a\n"), ("gone.txt", "g\n")]);
    f.write("a.txt", "A\n");
    std::fs::set_permissions(f.path("a.txt"), std::fs::Permissions::from_mode(0o755)).unwrap();
    f.write("deep/new.txt", "n\n");
    std::fs::remove_file(f.path("gone.txt")).unwrap();
    symlink("nowhere", f.path("link")).unwrap();
    f.git(&["add", "a.txt", "deep/new.txt"]);
    let before = (
        f.git(&["status", "--porcelain"]),
        f.git(&["ls-files", "-s"]),
    );
    let mut items = Vec::new();
    for p in ["a.txt", "deep/new.txt", "gone.txt", "link"] {
        items.push(f.item(p).await);
    }
    let r = done(revert(&f.place, &items).await);
    assert_eq!(f.git(&["status", "--porcelain"]), "");
    assert_eq!(
        (f.read("a.txt"), f.read("gone.txt")),
        ("a\n".into(), "g\n".into())
    );
    assert!(!f.path("deep/new.txt").exists() && !f.path("link").is_symlink());

    // The copy: outside the project, private, whole.
    let id = r.copy.unwrap();
    let (copy, dir) = copies::load(&f.place, &id).map_err(|_| ()).unwrap();
    assert!(!dir.starts_with(&f.place.root));
    assert_eq!(
        std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777,
        0o700
    );
    assert_eq!(copy.files.len(), 4);
    assert_eq!(std::fs::read_to_string(dir.join("0")).unwrap(), "A\n");

    // Even after git threw the staged blobs away.
    f.git(&["reflog", "expire", "--expire=now", "--all"]);
    f.git(&["gc", "-q", "--prune=now"]);
    done(restore(&f.place, &id).await);
    assert_eq!(
        (
            f.git(&["status", "--porcelain"]),
            f.git(&["ls-files", "-s"])
        ),
        before
    );
    assert_eq!(f.read("a.txt"), "A\n");
    assert_eq!(
        std::fs::metadata(f.path("a.txt"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o755
    );
    assert_eq!(
        std::fs::read_link(f.path("link")).unwrap(),
        Path::new("nowhere")
    );
    assert_eq!(refused(restore(&f.place, &id).await), "gone", "once only");
}

#[tokio::test]
async fn no_copy_no_revert() {
    let mut f = Fix::with(&[("a.txt", "a\n")]);
    f.write("a.txt", "A\n");
    // A file where the copies' folder should be.
    let blocked = f.place.root.parent().unwrap().join("not-a-folder");
    std::fs::write(&blocked, "").unwrap();
    f.place.data = blocked;
    assert_eq!(
        refused(revert(&f.place, &[f.item("a.txt").await]).await),
        "copyFailed"
    );
    assert_eq!(f.read("a.txt"), "A\n");
    // Nor into the project itself, where git would see the copies.
    f.place.data = f.path("data");
    assert_eq!(
        refused(revert(&f.place, &[f.item("a.txt").await]).await),
        "copyFailed"
    );
    assert_eq!(f.read("a.txt"), "A\n");
}

#[tokio::test]
async fn undo_refuses_rather_than_overwrite_a_newer_change() {
    let f = Fix::with(&[("a.txt", "a\n"), ("b.txt", "b\n")]);
    f.write("a.txt", "A\n");
    f.write("b.txt", "B\n");
    let r = done(revert(&f.place, &[f.item("a.txt").await, f.item("b.txt").await]).await);
    f.write("b.txt", "newer\n");
    let id = r.copy.unwrap();
    assert_eq!(refused(restore(&f.place, &id).await), "changed");
    assert_eq!(
        (f.read("a.txt"), f.read("b.txt")),
        ("a\n".into(), "newer\n".into()),
        "none of it"
    );
    // Still there once the newer change is out of the way.
    f.write("b.txt", "b\n");
    done(restore(&f.place, &id).await);
    assert_eq!(
        (f.read("a.txt"), f.read("b.txt")),
        ("A\n".into(), "B\n".into())
    );
}

#[tokio::test]
async fn one_part_can_be_reverted_and_the_rest_stays() {
    let f = Fix::with(&[("a.txt", TEN)]);
    let all = "one\n2\n3\n4\n5\n6\n7\n8\n9\nten\n";
    f.write("a.txt", all);
    f.tick("a.txt").await;
    let r = done(revert(&f.place, &[f.part("a.txt", 0).await]).await);
    assert_eq!(f.read("a.txt"), "1\n2\n3\n4\n5\n6\n7\n8\n9\nten\n");
    assert_eq!(
        f.git(&["status", "--porcelain"]),
        "M  a.txt",
        "the other part is still ticked"
    );
    done(restore(&f.place, &r.copy.unwrap()).await);
    assert_eq!(f.read("a.txt"), all);
    assert_eq!(f.git(&["status", "--porcelain"]), "M  a.txt");
}

#[test]
fn a_write_between_the_check_and_the_swap_survives() {
    use super::disk::{read, swap, New, SwapErr};
    let tmp = tempfile::tempdir().unwrap();
    let p = tmp.path().join("a.txt");
    std::fs::write(&p, "shown").unwrap();
    let (shown, _) = read(&p, 0).unwrap();
    std::fs::write(&p, "newer").unwrap();
    let new = New::Bytes {
        bytes: b"old".to_vec(),
        exec: false,
    };
    assert!(matches!(
        swap(&p, &shown, None, &new),
        Err(SwapErr::Changed)
    ));
    assert_eq!(std::fs::read_to_string(&p).unwrap(), "newer");
    assert!(matches!(
        swap(&p, &shown, None, &New::Nothing),
        Err(SwapErr::Changed)
    ));
    assert_eq!(std::fs::read_to_string(&p).unwrap(), "newer");
    // Something appeared where nothing was.
    assert!(matches!(
        swap(&p, &super::disk::Node::Missing, None, &new),
        Err(SwapErr::Changed)
    ));
    assert_eq!(std::fs::read_to_string(&p).unwrap(), "newer");
    assert_eq!(
        std::fs::read_dir(tmp.path()).unwrap().count(),
        1,
        "nothing left behind"
    );
}

/// Someone writes the file anew in the instant it is out of the way. Theirs
/// stays, the version it replaced goes to Saved copies, and nothing of ours is
/// left in the project.
#[tokio::test]
async fn a_version_overtaken_by_a_newer_one_goes_to_saved_copies() {
    let f = Fix::with(&[("a.txt", "a\n")]);
    f.write("a.txt", "shown\n");
    super::disk::AFTER_ASIDE.with(|h| {
        *h.borrow_mut() = Some(Box::new(|p| std::fs::write(p, "newer\n").unwrap()));
    });
    assert!(super::write::tests_support::swap_now(&f.place, "a.txt", "a\n").is_err());
    assert_eq!(f.read("a.txt"), "newer\n");
    let names = std::fs::read_dir(&f.place.root).unwrap().flatten();
    let names: Vec<_> = names
        .map(|e| e.file_name().into_string().unwrap())
        .collect();
    assert!(!names.iter().any(|n| n.starts_with(".ikenga")), "{names:?}");
    let copy = &copies::list(&f.place).await.unwrap()[0];
    assert_eq!(
        (copy.why.as_str(), copy.files[0].as_str()),
        ("overtaken", "a.txt")
    );
    done(restore(&f.place, &copy.id).await);
    assert_eq!(f.read("a.txt"), "shown\n");
}

#[tokio::test]
async fn a_revert_that_fails_half_way_puts_the_first_half_back() {
    let f = Fix::with(&[("a.txt", "a\n"), ("ro/b.txt", "b\n")]);
    if unsafe { libc::geteuid() } == 0 {
        // Root ignores folder permissions; make the second step fail another
        // way: its folder can't be written because it is immutable to no one.
        // Covered below by the lock being unusable instead.
        return half_way_as_root(f).await;
    }
    f.write("a.txt", "A\n");
    f.write("ro/b.txt", "B\n");
    let items = [f.item("a.txt").await, f.item("ro/b.txt").await];
    std::fs::set_permissions(f.path("ro"), std::fs::Permissions::from_mode(0o555)).unwrap();
    let r = revert(&f.place, &items).await;
    std::fs::set_permissions(f.path("ro"), std::fs::Permissions::from_mode(0o755)).unwrap();
    assert!(r.is_err());
    assert_eq!(
        (f.read("a.txt"), f.read("ro/b.txt")),
        ("A\n".into(), "B\n".into())
    );
    assert_eq!(f.copies_on_disk(), 0);
}

/// The index can't be replaced (a folder is in its place), after the files were.
async fn half_way_as_root(f: Fix) {
    f.write("a.txt", "A\n");
    f.write("ro/b.txt", "B\n");
    let mut done = Vec::new();
    for p in ["a.txt", "ro/b.txt"] {
        let at = f.path(p);
        done.push((at.clone(), super::disk::read(&at, 0).unwrap().0));
    }
    super::write::tests_support::fail_after_files(&f.place, &done).await;
    assert_eq!(
        (f.read("a.txt"), f.read("ro/b.txt")),
        ("A\n".into(), "B\n".into())
    );
}

// ─── committing ──────────────────────────────────────────────────────────────

#[tokio::test]
async fn a_commit_holds_exactly_what_is_ticked() {
    let f = Fix::with(&[("a.txt", TEN), ("b.txt", "b\n"), ("c.txt", "c\n")]);
    f.write("a.txt", "one\n2\n3\n4\n5\n6\n7\n8\n9\nten\n");
    f.write("b.txt", "B\n");
    f.write("c.txt", "C\n");
    f.git(&["add", "c.txt"]);
    done(stage(&f.place, &[f.part("a.txt", 0).await], true).await);
    let p = f.commit("Subject\n\n# not a comment\nbody").await;
    assert_eq!((p.state, p.files), ("committed", 2), "{}", p.output);
    assert_eq!(
        p.oid.as_deref(),
        Some(f.git(&["rev-parse", "HEAD"]).as_str())
    );
    assert_eq!(f.committed(), ["a.txt", "c.txt"]);
    assert_eq!(
        f.git(&["show", "HEAD:a.txt"]),
        "one\n2\n3\n4\n5\n6\n7\n8\n9\n10"
    );
    assert_eq!(
        f.git(&["log", "-1", "--format=%B"]),
        "Subject\n\n# not a comment\nbody\n".trim_end()
    );
    let left: Vec<_> = f
        .view()
        .await
        .files
        .iter()
        .map(|f| (f.path.clone(), f.tick))
        .collect();
    assert_eq!(
        left,
        [("a.txt".to_string(), "out"), ("b.txt".to_string(), "out")]
    );
}

#[tokio::test]
async fn nothing_is_committed_when_things_moved_since_they_were_shown() {
    let f = Fix::with(&[("a.txt", "a\n"), ("b.txt", "b\n")]);
    f.write("a.txt", "A\n");
    f.write("b.txt", "B\n");
    f.tick("a.txt").await;
    let head = f.git(&["rev-parse", "HEAD"]);
    // Someone stages another file.
    let req = f.request("m").await;
    f.git(&["add", "b.txt"]);
    assert_eq!(refused(start(&f.place, &req).await), "changed");
    f.git(&["reset", "-q", "b.txt"]);
    // A ticked file changes on disk.
    let req = f.request("m").await;
    f.write("a.txt", "AA\n");
    assert_eq!(refused(start(&f.place, &req).await), "changed");
    f.write("a.txt", "A\n");
    // Someone commits.
    let req = f.request("m").await;
    let tree = f.git(&["rev-parse", "HEAD^{tree}"]);
    let agent = f.git(&["commit-tree", &tree, "-p", &head, "-m", "agent"]);
    f.git(&["update-ref", "HEAD", &agent]);
    assert_eq!(refused(start(&f.place, &req).await), "moved");
    // Someone switches branch.
    let req = f.request("m").await;
    f.git(&["checkout", "-q", "-b", "other"]);
    assert_eq!(refused(start(&f.place, &req).await), "moved");
    assert_eq!(f.git(&["rev-parse", "HEAD~1"]), head);
    assert_eq!(f.git(&["diff", "--cached", "--name-only"]), "a.txt");
}

#[tokio::test]
async fn what_an_agent_stages_while_a_hook_runs_stays_out_and_stays_staged() {
    let f = Fix::with(&[("a.txt", "a\n"), ("agent.txt", "x\n")]);
    f.write("a.txt", "A\n");
    f.write("agent.txt", "agent\n");
    f.tick("a.txt").await;
    let go = f.place.root.parent().unwrap().join("go");
    f.hook(
        "pre-commit",
        &format!("while [ ! -e {} ]; do sleep 0.05; done", go.display()),
    );
    done(start(&f.place, &f.request("m").await).await);
    assert!(f.view().await.committing.is_some());
    f.git(&["add", "agent.txt"]);
    assert_eq!(
        refused(stage(&f.place, &[f.item("a.txt").await], false).await),
        "busy"
    );
    std::fs::write(&go, "").unwrap();
    let p = f.finish().await;
    assert_eq!(p.state, "committed", "{}", p.output);
    assert_eq!(f.committed(), ["a.txt"]);
    assert_eq!(f.git(&["diff", "--cached", "--name-only"]), "agent.txt");
}

#[tokio::test]
async fn an_agent_that_commits_while_a_hook_runs_wins_and_loses_nothing() {
    let f = Fix::with(&[("a.txt", "a\n"), ("agent.txt", "x\n")]);
    f.write("a.txt", "A\n");
    f.tick("a.txt").await;
    let go = f.place.root.parent().unwrap().join("go");
    f.hook(
        "pre-commit",
        &format!(
            "[ -n \"$AGENT\" ] && exit 0; while [ ! -e {} ]; do sleep 0.05; done",
            go.display()
        ),
    );
    done(start(&f.place, &f.request("m").await).await);
    f.write("agent.txt", "agent\n");
    std::process::Command::new("git")
        .args(["commit", "-qm", "agent", "--only", "agent.txt"])
        .env("AGENT", "1")
        .current_dir(&f.place.root)
        .status()
        .unwrap();
    std::fs::write(&go, "").unwrap();
    let p = f.finish().await;
    assert_eq!(
        (p.state, p.reason),
        ("failed", Some("moved")),
        "{}",
        p.output
    );
    assert_eq!(f.git(&["log", "-1", "--format=%s"]), "agent");
    assert_eq!(f.git(&["show", "HEAD:agent.txt"]), "agent");
    assert_eq!(
        f.git(&["diff", "--cached", "--name-only"]),
        "a.txt",
        "still ticked"
    );
}

#[tokio::test]
async fn a_commit_that_landed_on_the_wrong_parent_is_taken_back() {
    let f = Fix::with(&[("a.txt", "a\n")]);
    let expected = f.git(&["rev-parse", "HEAD"]);
    f.write("a.txt", "A\n");
    f.tick("a.txt").await;
    // The instant before git reads HEAD: an agent's commit slips in.
    let place = f.place.clone();
    super::commit::before_git(&f.place.root, move || {
        std::fs::write(place.root.join("agent.txt"), "agent\n").unwrap();
        let tree = |s: &str| git(&place.root, &["rev-parse", s]);
        let blob = git(&place.root, &["hash-object", "-w", "agent.txt"]);
        let idx = place.root.parent().unwrap().join("agent-index");
        let with = |args: &[&str]| {
            let o = std::process::Command::new("git")
                .args(args)
                .current_dir(&place.root)
                .env("GIT_INDEX_FILE", &idx)
                .output()
                .unwrap();
            assert!(o.status.success());
            String::from_utf8_lossy(&o.stdout).trim().to_string()
        };
        with(&["read-tree", "HEAD"]);
        with(&[
            "update-index",
            "--add",
            "--cacheinfo",
            &format!("100644,{blob},agent.txt"),
        ]);
        let t = with(&["write-tree"]);
        let c = git(
            &place.root,
            &["commit-tree", &t, "-p", &tree("HEAD"), "-m", "agent"],
        );
        git(&place.root, &["update-ref", "HEAD", &c]);
    });
    let p = f.commit("mine").await;
    assert_eq!(
        (p.state, p.reason),
        ("failed", Some("moved")),
        "{}",
        p.output
    );
    assert_eq!(f.git(&["log", "--format=%s"]), "agent\nfirst");
    assert_eq!(f.git(&["rev-parse", "HEAD~1"]), expected);
    assert_eq!(f.git(&["show", "HEAD:agent.txt"]), "agent");
}

#[tokio::test]
async fn a_failed_check_commits_nothing_and_shows_what_it_said() {
    let f = Fix::with(&[("a.txt", "a\n")]);
    f.write("a.txt", "A\n");
    f.tick("a.txt").await;
    f.hook(
        "pre-commit",
        "echo 'round.ts:19 order is not defined'; echo more >&2; exit 1",
    );
    let head = f.git(&["rev-parse", "HEAD"]);
    let p = f.commit("m").await;
    assert_eq!((p.state, p.reason), ("failed", Some("check")));
    assert!(
        p.output.contains("round.ts:19") && p.output.contains("more"),
        "{}",
        p.output
    );
    assert_eq!(f.git(&["rev-parse", "HEAD"]), head);
    assert_eq!(f.file("a.txt").await.tick, "in", "ticks are kept");
}

#[tokio::test]
async fn a_commit_can_be_stopped_and_has_a_time_limit() {
    let f = Fix::with(&[("a.txt", "a\n")]);
    f.write("a.txt", "A\n");
    f.tick("a.txt").await;
    let mark = f.place.root.parent().unwrap().join("survived");
    f.hook(
        "pre-commit",
        &format!("echo started; sleep 3; touch {}", mark.display()),
    );
    let head = f.git(&["rev-parse", "HEAD"]);
    done(start(&f.place, &f.request("m").await).await);
    let id = run_id(&f.place);
    while !progress(&f.place, &id).unwrap().output.contains("started") {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(stop(&f.place, &id));
    assert_eq!(f.finish().await.state, "stopped");
    assert!(!stop(&f.place, &id));

    done(start_within(&f.place, &f.request("m").await, Duration::from_millis(300)).await);
    assert_eq!(f.finish().await.state, "timedOut");
    tokio::time::sleep(Duration::from_millis(3200)).await;
    assert!(!mark.exists(), "the hook ended with it");
    assert_eq!(f.git(&["rev-parse", "HEAD"]), head);
    assert_eq!(f.git(&["diff", "--cached", "--name-only"]), "a.txt");
}

#[tokio::test]
async fn a_hook_that_formats_and_stages_is_committed_and_leaves_no_ghost() {
    let f = Fix::with(&[("a.txt", "a\n")]);
    f.write("a.txt", "ugly\n");
    f.tick("a.txt").await;
    f.hook("pre-commit", "echo pretty > a.txt; git add a.txt");
    let p = f.commit("m").await;
    assert_eq!(p.state, "committed", "{}", p.output);
    assert_eq!(p.changed_by_hook, ["a.txt"]);
    assert_eq!(f.git(&["show", "HEAD:a.txt"]), "pretty");
    assert_eq!(f.git(&["status", "--porcelain"]), "");
}

#[tokio::test]
async fn a_message_is_never_read_as_an_option_or_by_a_shell() {
    let f = Fix::with(&[("a.txt", "a\n")]);
    f.write("$(touch pwned).txt", "x\n");
    f.write("--amend", "x\n");
    f.tick("$(touch pwned).txt").await;
    f.tick("--amend").await;
    let p = f.commit("--amend `touch pwned` $(touch pwned)").await;
    assert_eq!(p.state, "committed", "{}", p.output);
    assert_eq!(
        f.git(&["log", "-1", "--format=%s"]),
        "--amend `touch pwned` $(touch pwned)"
    );
    assert_eq!(f.git(&["rev-list", "--count", "HEAD"]), "2");
    assert!(!f.path("pwned").exists());
}

#[tokio::test]
async fn refuses_without_a_message_a_tick_a_branch_or_a_name() {
    let f = Fix::with(&[("a.txt", "a\n")]);
    f.write("a.txt", "A\n");
    assert_eq!(
        refused(start(&f.place, &f.request("m").await).await),
        "nothing"
    );
    f.tick("a.txt").await;
    assert_eq!(
        refused(start(&f.place, &f.request("  \n").await).await),
        "message"
    );
    // Whether git knows a name depends on this computer's own config, so the
    // two halves are checked apart.
    let mut repo = super::read::Repo::need(&f.place)
        .await
        .map_err(|_| ())
        .unwrap();
    let mut snap = repo.snapshot(&f.place).await.unwrap();
    snap.identity = false;
    let Err(Fail::Refused(r)) = super::commit::check(&snap, &f.request("m").await) else {
        panic!("committed as nobody");
    };
    assert_eq!(r.code, "identity");
    use super::read::knows_who;
    assert!(knows_who("user.name\nuser.email") && !knows_who("user.name") && !knows_who(""));
    assert!(knows_who("user.name\nauthor.email\ncommitter.email"));
    assert!(!knows_who("user.name\nauthor.email"));
    f.git(&["checkout", "-q", "--detach"]);
    let v = f.view().await;
    assert!(v.detached && v.branch.is_none());
    assert_eq!(
        refused(start(&f.place, &f.request("m").await).await),
        "detached"
    );
    // Staging and reverting still work there.
    done(revert(&f.place, &[f.item("a.txt").await]).await);
}

#[tokio::test]
async fn merges_rebases_and_conflicts_are_view_only() {
    let f = Fix::with(&[("a.txt", "a\n"), ("b.txt", "b\n")]);
    f.git(&["checkout", "-q", "-b", "side"]);
    f.write("a.txt", "side\n");
    f.git(&["commit", "-qam", "side"]);
    f.git(&["checkout", "-q", "main"]);
    f.write("a.txt", "main\n");
    f.git(&["commit", "-qam", "main"]);
    for (cmd, abort, what) in [
        ("merge", "merge", "merge"),
        ("rebase", "rebase", "rebase"),
        ("cherry-pick", "cherry-pick", "cherry-pick"),
    ] {
        let _ = std::process::Command::new("git")
            .args([cmd, "side"])
            .current_dir(&f.place.root)
            .output();
        f.write("b.txt", "B\n");
        let v = f.view().await;
        assert_eq!(v.blocked, Some(what));
        assert!(v.files.iter().any(|f| f.kind == "conflict"));
        let b = f.item("b.txt").await;
        assert_eq!(
            refused(stage(&f.place, &[b.clone()], true).await),
            "blocked"
        );
        assert_eq!(refused(revert(&f.place, &[b]).await), "blocked");
        assert_eq!(
            refused(start(&f.place, &f.request("m").await).await),
            "blocked"
        );
        let head = f.git(&["rev-parse", "HEAD"]);
        assert_eq!(refused(undo(&f.place, &head).await), "blocked");
        f.write("b.txt", "b\n");
        f.git(&[abort, "--abort"]);
    }
}

#[tokio::test]
async fn reading_while_someone_commits_never_fails() {
    use std::sync::atomic::{AtomicU32, Ordering};
    let f = Fix::with(&[("a.txt", "a\n")]);
    f.write("mine.txt", "m\n");
    let root = f.place.root.clone();
    // Commits go on until enough reads have finished among them, however busy
    // the machine is.
    const READS: u32 = 10;
    let reads = Arc::new(AtomicU32::new(0));
    let done = reads.clone();
    let agent = std::thread::spawn(move || {
        let mut commits = 0;
        while commits < 60 || done.load(Ordering::SeqCst) < READS {
            std::fs::write(root.join("a.txt"), format!("{commits}\n")).unwrap();
            let message = format!("{commits}");
            git(&root, &["commit", "-qm", &message, "--only", "a.txt"]);
            commits += 1;
            assert!(commits < 20_000, "reading never gets done");
        }
    });
    while !agent.is_finished() {
        let v = view(&f.place).await.unwrap();
        assert!(v.files.iter().any(|f| f.path == "mine.txt"));
        reads.fetch_add(1, Ordering::SeqCst);
    }
    agent.join().unwrap();
    assert!(reads.load(Ordering::SeqCst) >= READS);
}

/// Git killed once in the middle of a read (SIGBUS is what a file cut short
/// under its map does) is read again, whoever asked.
#[tokio::test]
async fn a_git_that_dies_reading_is_asked_again() {
    use crate::server::shared::git::{killed, read_git_status};
    let f = Fix::with(&[("a.txt", TEN), ("b.txt", "b\n")]);
    let root = &f.place.root;
    f.write("a.txt", &TEN.replace('3', "three"));
    f.write("b.txt", "B\n");
    let head = f.git(&["rev-parse", "HEAD"]);
    for (sub, times) in [("status", 1), ("diff", 1), ("diff", 3), ("check-attr", 1)] {
        killed::next(root, sub, libc::SIGBUS, times);
        assert_eq!(f.view().await.files.len(), 2, "{sub}");
        assert_eq!(killed::left(root), 0, "{sub}");
    }
    killed::next(root, "diff", libc::SIGBUS, 1);
    let one = file(&f.place, "a.txt").await.unwrap().unwrap();
    assert_eq!(one.file.parts.len(), 1);
    killed::next(root, "status", libc::SIGBUS, 1);
    let st = read_git_status(root, |_| true).await.unwrap().unwrap();
    assert_eq!(st.unstaged.len(), 2);
    killed::next(root, "log", libc::SIGBUS, 1);
    assert!(show(&f.place, &head).await.unwrap().is_some());
    // A killed "is it an ancestor?" is not a no.
    killed::next(root, "merge-base", libc::SIGBUS, 1);
    assert!(commits_since(&f.place, &head).await.unwrap().is_some());

    // Writes read first, under the lock.
    let (a, b) = (f.item("a.txt").await, f.item("b.txt").await);
    killed::next(root, "diff", libc::SIGBUS, 1);
    done(stage(&f.place, &[a], true).await);
    assert_eq!(f.git(&["diff", "--cached", "--name-only"]), "a.txt");
    killed::next(root, "status", libc::SIGBUS, 1);
    done(revert(&f.place, &[b]).await);
    assert_eq!(f.read("b.txt"), "b\n");
}

/// One that never comes back is a reason in words, and nothing was done.
#[tokio::test]
async fn nothing_is_written_on_a_state_that_could_not_be_read() {
    use crate::server::shared::git::{killed, read_git_status};
    let f = Fix::with(&[("a.txt", "a\n")]);
    f.write("a.txt", "A\n");
    let root = &f.place.root;
    let item = f.item("a.txt").await;
    let request = f.request("m").await;
    let index = std::fs::read(f.path(".git/index")).unwrap();
    for sub in ["status", "diff"] {
        killed::next(root, sub, libc::SIGBUS, 1000);
        let said = [
            view(&f.place).await.unwrap_err(),
            file(&f.place, "a.txt").await.unwrap_err(),
            stage(&f.place, &[item.clone()], true).await.unwrap_err(),
            revert(&f.place, &[item.clone()]).await.unwrap_err(),
            start(&f.place, &request).await.unwrap_err(),
        ];
        for e in said {
            assert!(e.contains("keep changing"), "{sub}: {e:?}");
        }
    }
    killed::next(root, "status", libc::SIGBUS, 1000);
    let e = read_git_status(root, |_| true).await.unwrap_err();
    assert!(e.contains("keep changing"), "{e:?}");
    // Another signal isn't blamed on the files, but it is named.
    killed::next(root, "status", libc::SIGSEGV, 1000);
    let e = view(&f.place).await.unwrap_err();
    assert!(e.contains("signal 11"), "{e:?}");
    killed::next(root, "status", 0, 0);
    assert_eq!(f.read("a.txt"), "A\n");
    assert_eq!(std::fs::read(f.path(".git/index")).unwrap(), index);
    assert!(!f.path(".git/index.lock").exists());
    assert_eq!(f.copies_on_disk(), 0);
}

/// Saved by emptying and filling it, a file is empty before and after git reads
/// it, and full in between: its lines must not go with the empty file.
#[tokio::test]
async fn lines_git_read_between_two_saves_are_not_taken_for_what_is_there() {
    use crate::server::shared::git::killed;
    let f = Fix::with(&[("a.txt", "a\n"), ("gone.txt", "g\n")]);
    f.write("a.txt", "");
    std::fs::remove_file(f.path("gone.txt")).unwrap();
    let saves = r#"case "$*" in *--cached*) exec "$@";; esac
        echo filled > a.txt; echo there > gone.txt
        "$@"; r=$?
        : > a.txt; rm gone.txt; exit $r"#;
    let shown = |f: &ChangedFile| {
        let rows = f.parts.iter().flat_map(|p| &p.rows);
        let rows = rows.map(|r| format!("{}{}", r.mark, r.text));
        (f.lock, rows.collect::<Vec<_>>())
    };
    for (path, was) in [("a.txt", "-a"), ("gone.txt", "-g")] {
        // The index and the disk are compared by two runs.
        killed::around(&f.place.root, "diff", saves, 2);
        let one = file(&f.place, path).await.unwrap().unwrap().file;
        assert_eq!(killed::left(&f.place.root), 0);
        assert_eq!(shown(&one), (None, vec![was.to_string()]));
        // While it goes on, it is being written.
        killed::around(&f.place.root, "diff", saves, 1000);
        let one = file(&f.place, path).await.unwrap().unwrap().file;
        assert_eq!(shown(&one), (Some("changing"), Vec::new()));
    }
    killed::next(&f.place.root, "", 0, 0);
}

/// A file changed while git listed it and showed its lines: the two don't
/// match, though git says all went well.
#[tokio::test]
async fn a_diff_that_does_not_hang_together_is_read_again() {
    use crate::server::shared::git::killed;
    let f = Fix::with(&[("a.txt", "a\n")]);
    f.write("a.txt", "A\n");
    // The list of files, without the lines that belong to it.
    let half = r#"case "$*" in *--cached*) exec "$@";; esac
        printf ':100644 100644 %040d %040d M\0a.txt\0diff --git' 1 0"#;
    killed::around(&f.place.root, "diff", half, 2);
    let v = view(&f.place).await.unwrap();
    assert_eq!(killed::left(&f.place.root), 0);
    assert_eq!((v.files[0].added, v.files[0].lock), (Some(1), None));
    killed::next(&f.place.root, "", 0, 0);
}

/// Where a file system keeps whole seconds, two saves in one second look the
/// same: a file is "being written" for two seconds after a change, without the
/// list waiting for it.
#[tokio::test]
async fn times_in_whole_seconds_are_not_trusted_for_two() {
    let f = Fix::with(&[("a.txt", "a\n"), ("b.txt", "b\n")]);
    f.write("a.txt", "A\n");
    super::read::COARSE
        .lock()
        .unwrap()
        .insert(f.place.root.clone());
    let began = std::time::Instant::now();
    let a = f.file("a.txt").await;
    let took = began.elapsed();
    assert_eq!(a.lock, Some("changing"));
    assert!(took < Duration::from_millis(1500), "{took:?}");
    let item = Item {
        path: a.path,
        seen: a.seen,
        parts: None,
    };
    assert_eq!(refused(revert(&f.place, &[item]).await), "lockedFile");
    assert_eq!(f.read("a.txt"), "A\n");
    tokio::time::sleep(Duration::from_millis(2100)).await;
    // One written just now doesn't hold up one that has been still.
    f.write("b.txt", "B\n");
    assert_eq!(f.file("a.txt").await.lock, None);
    assert_eq!(f.file("b.txt").await.lock, Some("changing"));
    super::read::COARSE.lock().unwrap().remove(&f.place.root);
}

/// What was done is said, with its way back, even when the list can't be read
/// right after.
#[tokio::test]
async fn a_write_whose_list_cannot_be_read_still_says_what_it_did() {
    use crate::server::shared::git::killed;
    let f = Fix::with(&[("a.txt", "a\n")]);
    f.write("a.txt", "A\n");
    killed::next(&f.place.root, "status", libc::SIGBUS, 1000);
    let did = Reply {
        copy: Some("c1".into()),
        ..Default::default()
    };
    let r = settle(&f.place, Ok(did)).await.unwrap();
    assert_eq!((r.copy.as_deref(), r.view.is_none()), (Some("c1"), true));
    let no = refuse("changed", "It changed.");
    assert_eq!(refused(settle(&f.place, Err(no)).await), "changed");
    killed::next(&f.place.root, "", 0, 0);
}

/// Git committed, and then what it did couldn't be read: that is said, not
/// "nothing was committed".
#[tokio::test]
async fn a_commit_that_cannot_be_found_is_not_called_undone() {
    use crate::server::shared::git::killed;
    let f = Fix::with(&[("a.txt", "a\n")]);
    f.write("a.txt", "A\n");
    f.tick("a.txt").await;
    let request = f.request("m").await;
    killed::next(&f.place.root, "rev-parse", libc::SIGBUS, 1000);
    done(start(&f.place, &request).await);
    let p = f.finish().await;
    killed::next(&f.place.root, "", 0, 0);
    assert_eq!(
        (p.state, p.reason),
        ("failed", Some("unsure")),
        "{}",
        p.output
    );
    assert_eq!(f.git(&["rev-list", "--count", "HEAD"]), "2");
    // Once is not enough to be unsure.
    f.write("a.txt", "AA\n");
    f.tick("a.txt").await;
    let request = f.request("m2").await;
    killed::next(&f.place.root, "rev-parse", libc::SIGBUS, 1);
    done(start(&f.place, &request).await);
    assert_eq!(f.finish().await.state, "committed");
}

/// An agent rewriting a file in place, again and again: the list keeps
/// coming, and whatever is ticked or taken out is what was shown, whole.
#[tokio::test]
async fn only_what_was_shown_is_acted_on_while_a_file_is_being_rewritten() {
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    let body = |i: usize| format!("{i} is what this rather long line of text says\n").repeat(2200);
    let f = Fix::with(&[("a.txt", &body(0)), ("calm.txt", "c\n")]);
    f.write("calm.txt", "C\n");
    let over = Arc::new(AtomicBool::new(false));
    // How long one look and act takes here, so a break can fit about one.
    let turn = Arc::new(AtomicU64::new(200));
    let writer = {
        let (at, over, turn) = (f.path("a.txt"), over.clone(), turn.clone());
        std::thread::spawn(move || {
            let mut i = 0;
            while !over.load(Ordering::SeqCst) {
                i += 1;
                // Cut short, then filled: what `fs::write` does.
                std::fs::write(&at, body(i)).unwrap();
                // Mostly without a break, now and then with one.
                let ms = if i % 40 == 0 {
                    turn.load(Ordering::SeqCst) * 2
                } else {
                    0
                };
                std::thread::sleep(Duration::from_millis(ms));
            }
        })
    };
    let (mut views, mut held, mut acted, mut refusals) = (0, 0, 0, 0);
    // 20 seconds, or longer where the machine is too busy to get anywhere.
    let began = std::time::Instant::now();
    let mut last = began;
    while began.elapsed().as_secs() < 20 || (acted < 2 && began.elapsed().as_secs() < 120) {
        turn.store(last.elapsed().as_millis() as u64, Ordering::SeqCst);
        last = std::time::Instant::now();
        let one = match file(&f.place, "a.txt").await {
            Ok(Some(v)) => v.file,
            Ok(None) => continue,
            Err(e) => {
                assert!(e.contains("keep changing"), "{e:?}");
                continue;
            }
        };
        views += 1;
        if one.lock.is_some() {
            assert_eq!((one.lock, one.parts.len()), (Some("changing"), 0));
            held += 1;
            continue;
        }
        let rows = one.parts.iter().flat_map(|p| &p.rows);
        let shown: String = rows
            .filter(|r| r.mark == "+")
            .map(|r| format!("{}\n", r.text))
            .collect();
        // Cut in the middle of a line: compare without the last ending.
        let same = |got: &str| {
            let (got, shown) = (got.trim_end(), shown.trim_end());
            let about = |s: &str| format!("{} bytes from {:?}", s.len(), s.lines().next());
            assert!(got == shown, "{}, shown {}", about(got), about(shown));
        };
        let item = Item {
            path: one.path,
            seen: one.seen,
            parts: None,
        };
        let r = if acted % 2 == 0 {
            stage(&f.place, &[item], true).await
        } else {
            revert(&f.place, &[item]).await
        };
        match r {
            Err(e) => assert!(e.contains("keep changing"), "{e:?}"),
            Ok(r) if r.refused.is_some() => refusals += 1,
            Ok(r) => {
                acted += 1;
                match r.copy {
                    // Reverted. (Ticking over an older tick saves one as well.)
                    Some(id) if acted % 2 == 0 => {
                        let (_, dir) = copies::load(&f.place, &id).map_err(|_| ()).unwrap();
                        same(&std::fs::read_to_string(dir.join("0")).unwrap());
                    }
                    _ => same(&f.git(&["show", ":a.txt"])),
                }
            }
        }
    }
    over.store(true, Ordering::SeqCst);
    writer.join().unwrap();
    println!("views {views}, held {held}, acted {acted}, refused {refusals}");
    assert!(views > 5 && acted > 1, "views {views}, acted {acted}");
    // Nothing of ours is left in the project.
    f.write("a.txt", &body(1_000_000));
    let left = f.git(&["status", "--porcelain", "--untracked-files=all"]);
    assert!(!left.contains(".ikenga"), "{left}");
    assert_eq!(f.file("calm.txt").await.tick, "out");
    assert_eq!(f.file("a.txt").await.lock, None);
}

// ─── before the first commit ─────────────────────────────────────────────────

#[tokio::test]
async fn the_first_commit_can_be_made_and_undone() {
    let f = Fix::empty();
    f.write("a.txt", "a\n");
    let v = f.view().await;
    assert_eq!(
        (v.head, v.branch.as_deref(), v.files[0].kind),
        (None, Some("main"), "new")
    );
    f.tick("a.txt").await;
    let p = f.commit("first").await;
    assert_eq!(p.state, "committed", "{}", p.output);
    let oid = p.oid.unwrap();
    let shown = show(&f.place, &oid).await.unwrap().unwrap();
    assert_eq!(
        (shown.message.as_str(), shown.files[0].added),
        ("first", Some(1))
    );
    let r = done(undo(&f.place, &oid).await);
    assert_eq!(r.message.as_deref(), Some("first"));
    let v = r.view.unwrap();
    assert_eq!((v.head, v.files[0].tick), (None, "in"));
    assert_eq!(f.read("a.txt"), "a\n");
}

// ─── undoing a commit ────────────────────────────────────────────────────────

#[tokio::test]
async fn undoing_a_commit_ticks_it_all_again_and_touches_no_file() {
    let f = Fix::with(&[("a.txt", "a\n"), ("b.txt", "b\n")]);
    f.git(&["branch", "other"]);
    f.write("a.txt", "A\n");
    f.write("b.txt", "B\n");
    f.tick("a.txt").await;
    let before = f.git(&["rev-parse", "HEAD"]);
    let oid = f.commit("Subject\n\nbody").await.oid.unwrap();
    f.git(&["branch", "keeps", &oid]);
    let r = done(undo(&f.place, &oid).await);
    assert_eq!(r.message.as_deref(), Some("Subject\n\nbody"));
    assert_eq!(f.git(&["rev-parse", "HEAD"]), before);
    assert_eq!(f.git(&["symbolic-ref", "HEAD"]), "refs/heads/main");
    assert_eq!(f.git(&["status", "--porcelain"]), "M  a.txt\n M b.txt");
    assert_eq!(
        (f.read("a.txt"), f.read("b.txt")),
        ("A\n".into(), "B\n".into())
    );
    assert_eq!(f.git(&["rev-parse", "other"]), before);
    assert_eq!(
        f.git(&["rev-parse", "keeps"]),
        oid,
        "another branch is not moved"
    );
}

#[tokio::test]
async fn a_commit_that_was_pushed_built_on_or_staged_over_is_not_undone() {
    let f = Fix::with(&[("a.txt", "a\n"), ("b.txt", "b\n")]);
    f.write("a.txt", "A\n");
    f.tick("a.txt").await;
    let oid = f.commit("m").await.oid.unwrap();
    f.write("b.txt", "B\n");
    f.git(&["add", "b.txt"]);
    assert_eq!(refused(undo(&f.place, &oid).await), "stagedSince");
    f.git(&["reset", "-q", "b.txt"]);
    f.git(&["update-ref", "refs/remotes/origin/main", &oid]);
    assert_eq!(refused(undo(&f.place, &oid).await), "pushed");
    f.git(&["update-ref", "-d", "refs/remotes/origin/main"]);
    f.git(&["commit", "-q", "--allow-empty", "-m", "on top"]);
    assert_eq!(refused(undo(&f.place, &oid).await), "notTip");
    assert_eq!(f.git(&["rev-parse", "HEAD~1"]), oid);
}

// ─── noticing someone else's commit ──────────────────────────────────────────

#[tokio::test]
async fn new_commits_are_named_and_a_branch_switch_is_not_one() {
    let f = Fix::with(&[("a.txt", "a\n"), ("b c.txt", "b\n")]);
    let was = f.git(&["rev-parse", "HEAD"]);
    f.write("a.txt", "A\n");
    f.write("b c.txt", "B\n");
    f.git(&["commit", "-qam", "agent did it"]);
    let new = commits_since(&f.place, &was).await.unwrap().unwrap();
    assert_eq!(new.len(), 1);
    assert_eq!(
        (new[0].subject.as_str(), new[0].author.as_str()),
        ("agent did it", "Test")
    );
    assert_eq!(new[0].files, ["a.txt", "b c.txt"]);
    let tip = f.git(&["rev-parse", "HEAD"]);
    f.git(&["checkout", "-q", "--detach", &was]);
    assert!(commits_since(&f.place, &tip).await.unwrap().is_none());
    assert!(commits_since(&f.place, "--output=x").await.is_err());
}

// ─── who ─────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn hooks_name_the_session_and_a_revert_takes_only_its_part() {
    let mut f = Fix::with(&[("a.txt", TEN)]);
    let db = crate::db::PaDb::new(f.place.root.parent().unwrap().join("ikenga.db"));
    let pool = db.ensure_pool().await.unwrap();
    f.place.db = Some(pool.clone());
    let path = f.path("a.txt");
    let input = serde_json::json!({
        "file_path": path, "old_string": "2\n", "new_string": "two\n",
    });
    let report = |event| authors::Report {
        terminal: "t1",
        event,
        tool: "Edit",
        input: &input,
        cwd: None,
    };
    authors::note(&pool, report("PreToolUse")).await;
    f.write("a.txt", &TEN.replace("2\n", "two\n"));
    authors::note(&pool, report("PostToolUse")).await;
    // And a person's own change below it.
    f.write(
        "a.txt",
        &TEN.replace("2\n", "two\n").replace("9\n", "nine\n"),
    );
    let a = f.file("a.txt").await;
    let who: Vec<Vec<&str>> = a
        .parts
        .iter()
        .map(|p| p.who.iter().map(|w| w.id.as_str()).collect())
        .collect();
    assert_eq!(who, [vec!["t1"], vec![]]);
    done(revert(&f.place, &[f.part("a.txt", 0).await]).await);
    assert_eq!(f.read("a.txt"), TEN.replace("9\n", "nine\n"));
    let copy = &copies::list(&f.place).await.unwrap()[0];
    assert_eq!(copy.who[0].id, "t1");
}

#[tokio::test]
async fn says_who_last_changed_a_file_only_while_it_is_as_they_left_it() {
    let mut f = Fix::with(&[("a.txt", "a\n")]);
    let db = crate::db::PaDb::new(f.place.root.parent().unwrap().join("ikenga.db"));
    assert_eq!(
        last_by(&f.place, "a.txt").await.unwrap(),
        None,
        "no database"
    );
    f.place.db = Some(db.ensure_pool().await.unwrap());
    let input = serde_json::json!({
        "file_path": f.path("a.txt"), "old_string": "a", "new_string": "A",
    });
    authors::hear(&db, "t1", "PreToolUse", "Edit", &input, None).await;
    assert_eq!(last_by(&f.place, "a.txt").await.unwrap(), None);
    f.write("a.txt", "A\n");
    authors::hear(&db, "t1", "PostToolUse", "Edit", &input, None).await;
    let last = last_by(&f.place, "a.txt").await.unwrap().unwrap();
    assert_eq!(last.who.id, "t1");
    assert!(now_ms() - last.at < 60_000);
    // Someone else, in any way: not recorded, and it stays so.
    f.write("a.txt", "A\nmine\n");
    assert_eq!(last_by(&f.place, "a.txt").await.unwrap(), None);
    authors::hear(&db, "t2", "PreToolUse", "Edit", &input, None).await;
    assert_eq!(last_by(&f.place, "a.txt").await.unwrap(), None);
    assert!(last_by(&f.place, "../a.txt").await.is_err());
}

#[tokio::test]
async fn saved_copies_say_their_size_and_go_only_when_asked() {
    let f = Fix::with(&[("a.txt", "a\n"), ("b.txt", "b\n")]);
    f.write("a.txt", &"x".repeat(5000));
    f.write("b.txt", "B\n");
    let a = done(revert(&f.place, &[f.item("a.txt").await]).await)
        .copy
        .unwrap();
    let b = done(revert(&f.place, &[f.item("b.txt").await]).await)
        .copy
        .unwrap();
    let all = copies::list(&f.place).await.unwrap();
    assert_eq!(all.iter().map(|c| &c.id).collect::<Vec<_>>(), [&b, &a]);
    assert!(all[1].bytes > 5000 && all[0].bytes < 5000);
    let bad = ["../..", "", &"0".repeat(32)].map(String::from);
    assert_eq!(copies::delete(&f.place, &bad).await.unwrap().len(), 2);
    let left = copies::delete(&f.place, &[a.clone()]).await.unwrap();
    assert_eq!(left.len(), 1);
    assert_eq!(refused(restore(&f.place, &a).await), "gone");
    done(restore(&f.place, &b).await);
    assert_eq!(f.read("b.txt"), "B\n");
}

#[tokio::test]
async fn deleting_waits_for_a_revert_or_an_undo_that_is_under_way() {
    let f = Fix::with(&[("a.txt", "a\n")]);
    f.write("a.txt", "A\n");
    let id = done(revert(&f.place, &[f.item("a.txt").await]).await)
        .copy
        .unwrap();
    let busy = super::hold(&f.place.root).await;
    let (place, ids) = (f.place.clone(), vec![id.clone()]);
    let gone = tokio::spawn(async move { copies::delete(&place, &ids).await });
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(!gone.is_finished());
    assert!(copies::load(&f.place, &id).is_ok(), "still whole");
    drop(busy);
    assert_eq!(gone.await.unwrap().unwrap().len(), 0);
}

#[tokio::test]
async fn copies_of_a_folder_that_is_gone_are_counted_and_can_be_deleted() {
    let f = Fix::with(&[("a.txt", "a\n")]);
    f.write("a.txt", "A\n");
    done(revert(&f.place, &[f.item("a.txt").await]).await);
    let root = f.place.root.to_string_lossy().into_owned();
    let data = f.place.data.clone();
    let all = copies::everywhere(&data).await.unwrap();
    assert_eq!((all.len(), all[0].copies, all[0].gone), (1, 1, false));
    assert!(all[0].bytes > 0 && all[0].root == root);
    assert!(
        copies::delete_left(&data, &root).await.is_err(),
        "it is there"
    );
    assert!(copies::delete_left(&data, "/nowhere").await.is_err());
    std::fs::rename(&f.place.root, f.place.root.with_extension("moved")).unwrap();
    assert!(copies::everywhere(&data).await.unwrap()[0].gone);
    assert_eq!(copies::delete_left(&data, &root).await.unwrap().len(), 0);
    assert_eq!(f.copies_on_disk(), 0);
}

// ─── who may ask ─────────────────────────────────────────────────────────────

/// Agents drive the iyke bridge. It may read changes and nothing more, and a
/// commit is started by the Commit button's two commands only.
#[test]
fn nothing_but_the_two_commands_can_write() {
    fn all(dir: &Path, out: &mut Vec<PathBuf>) {
        for e in std::fs::read_dir(dir).unwrap().flatten() {
            if e.path().is_dir() {
                all(&e.path(), out);
            } else if e.path().extension().is_some_and(|x| x == "rs") {
                out.push(e.path());
            }
        }
    }
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut files = Vec::new();
    all(&src, &mut files);
    let writes = [
        "commit::start",
        "commit::undo",
        "changes::stage",
        "changes::revert",
        "changes::restore",
        "changes::start_tracking",
        "copies::delete",
        "copies::delete_left",
    ];
    let mut callers = Vec::new();
    for f in files {
        let rel = f.strip_prefix(&src).unwrap().to_string_lossy().into_owned();
        let text = std::fs::read_to_string(&f).unwrap();
        let text = text.replace("rpc_changes::", "");
        let code = text.lines().filter(|l| !l.trim_start().starts_with("//"));
        if !rel.contains("shared/changes/")
            && code
                .clone()
                .any(|l| writes.iter().any(|w| l.contains(&format!("{w}("))))
        {
            callers.push(rel.clone());
        }
        if rel.starts_with("iyke/") {
            assert!(
                !code.clone().any(|l| l.contains("changes_commit")
                    || l.contains("changes_stage")
                    || l.contains("changes_revert")),
                "{rel}"
            );
        }
    }
    callers.sort();
    assert_eq!(callers, ["commands/changes.rs", "server/rpc_changes.rs"]);
}

// ─── one file's history ─────────────────────────────────────────────────────

use super::history::{self, Contents, Which};

fn text(t: &str) -> Contents {
    Contents::Text { text: t.into() }
}

async fn versions(f: &Fix, p: &str) -> Vec<history::FileVersion> {
    history::of(&f.place, p, 0).await.unwrap().versions
}

async fn look_at(f: &Fix, v: &history::FileVersion) -> history::VersionView {
    let which = Which::Commit {
        oid: v.oid.clone(),
        was: v.was.clone(),
    };
    history::version(&f.place, &v.path, &which).await.unwrap()
}

#[tokio::test]
async fn a_files_history_goes_past_a_rename_and_says_what_each_version_was() {
    let long = "one\ntwo\nthree\nfour\nfive\n";
    let f = Fix::with(&[("old name.ts", long), ("other.ts", "x\n")]);
    f.git(&["mv", "old name.ts", "new.ts"]);
    f.git(&["commit", "-qm", "rename it"]);
    f.write("new.ts", &format!("{long}six\n"));
    f.write("other.ts", "y\n");
    f.git(&["commit", "-qam", "add six"]);

    let h = history::of(&f.place, "new.ts", 0).await.unwrap();
    assert_eq!((h.repo, h.more, h.uncommitted), ("yes", false, false));
    let told: Vec<_> = h
        .versions
        .iter()
        .map(|v| {
            (
                v.subject.as_str(),
                v.kind,
                v.path.as_str(),
                v.was.as_deref(),
            )
        })
        .collect();
    assert_eq!(
        told,
        [
            ("add six", "edited", "new.ts", None),
            ("rename it", "renamed", "new.ts", Some("old name.ts")),
            ("first", "new", "old name.ts", None),
        ]
    );
    assert_eq!(h.versions[0].author, "Test");

    let v = look_at(&f, &h.versions[0]).await;
    assert_eq!(v.after, text(&format!("{long}six\n")));
    assert_eq!(v.before, Some(text(long)));
    let v = look_at(&f, &h.versions[1]).await;
    assert_eq!((v.after, v.before), (text(long), Some(text(long))));
    let v = look_at(&f, &h.versions[2]).await;
    assert_eq!((v.after, v.before), (text(long), Some(Contents::Nothing)));

    f.write("new.ts", "unsaved in git\n");
    assert!(
        history::of(&f.place, "new.ts", 0)
            .await
            .unwrap()
            .uncommitted
    );
}

#[tokio::test]
async fn a_long_history_comes_in_pages() {
    let f = Fix::with(&[("a.md", "0\n")]);
    for n in 1..=history::PAGE + 4 {
        f.write("a.md", &format!("{n}\n"));
        f.git(&["commit", "-qam", &n.to_string()]);
    }
    let first = history::of(&f.place, "a.md", 0).await.unwrap();
    assert_eq!((first.versions.len(), first.more), (history::PAGE, true));
    let rest = history::of(&f.place, "a.md", history::PAGE).await.unwrap();
    assert_eq!((rest.versions.len(), rest.more), (5, false));
    assert_eq!(rest.versions[4].subject, "first");
}

#[tokio::test]
async fn what_has_no_history_says_why() {
    // No repository; nothing committed; not tracked; a folder of a larger one.
    let f = Fix::empty();
    f.write("sub/a.md", "a\n");
    let h = history::of(&f.place, "sub/a.md", 0).await.unwrap();
    assert_eq!((h.repo, h.versions.len(), h.uncommitted), ("yes", 0, true));
    let sub = Place {
        root: f.path("sub"),
        ..f.place.clone()
    };
    assert_eq!(history::of(&sub, "a.md", 0).await.unwrap().repo, "inside");
    std::fs::remove_dir_all(f.path(".git")).unwrap();
    assert_eq!(
        history::of(&f.place, "sub/a.md", 0).await.unwrap().repo,
        "none"
    );
}

#[tokio::test]
async fn versions_that_are_not_text_are_named_and_deleted_ones_are_nothing() {
    let f = Fix::with(&[("a", "text\n")]);
    std::fs::write(f.path("a"), [0u8, 1, 2]).unwrap();
    f.git(&["commit", "-qam", "binary"]);
    std::fs::write(f.path("a"), vec![b'x'; history::SHOW_MAX as usize + 1]).unwrap();
    f.git(&["commit", "-qam", "large"]);
    std::fs::remove_file(f.path("a")).unwrap();
    symlink("b", f.path("a")).unwrap();
    f.git(&["commit", "-qam", "link"]);
    f.git(&["rm", "-q", "a"]);
    f.git(&["commit", "-qm", "gone"]);
    let all = versions(&f, "a").await;
    let mut then = Vec::new();
    for v in &all {
        then.push(look_at(&f, v).await.after);
    }
    assert_eq!(
        then,
        [
            Contents::Nothing,
            Contents::Other,
            Contents::Large {
                size: history::SHOW_MAX + 1
            },
            Contents::Binary { size: 3 },
            text("text\n"),
        ]
    );
    assert_eq!(all[0].kind, "removed");
}

#[tokio::test]
async fn a_reverted_change_is_in_the_history_as_a_saved_copy() {
    let f = Fix::with(&[("a.md", "base\n"), ("b.md", "base\n")]);
    f.write("a.md", "work\n");
    done(revert(&f.place, &[f.item("a.md").await]).await);
    let h = history::of(&f.place, "a.md", 0).await.unwrap();
    assert_eq!((h.copies.len(), h.copies[0].why.as_str()), (1, "revert"));
    let which = Which::Copy {
        id: h.copies[0].id.clone(),
    };
    let v = history::version(&f.place, "a.md", &which).await.unwrap();
    assert_eq!((v.after, v.before), (text("work\n"), None));
    // Not another file's, and nothing outside the copy.
    assert!(history::of(&f.place, "b.md", 0)
        .await
        .unwrap()
        .copies
        .is_empty());
    assert!(history::version(&f.place, "b.md", &which).await.is_err());
    let odd = Which::Copy { id: "../x".into() };
    assert!(history::version(&f.place, "a.md", &odd).await.is_err());
}

#[tokio::test]
async fn history_reads_nothing_it_may_not_and_changes_nothing() {
    let f = Fix::with(&[("secret/a.md", "one\ntwo\nthree\n")]);
    f.git(&["mv", "secret/a.md", "a.md"]);
    f.git(&["commit", "-qm", "move out"]);
    f.write("a.md", "one\ntwo\nthree\nfour\n");
    let index = std::fs::read(f.path(".git/index")).unwrap();
    let guarded = Place {
        check: Arc::new(|p| match p.to_string_lossy().contains("/secret") {
            true => Err("forbidden".into()),
            false => Ok(()),
        }),
        ..f.place.clone()
    };
    let h = history::of(&guarded, "a.md", 0).await.unwrap();
    assert_eq!(h.versions.len(), 1, "not the ones from before the move");
    let v = &h.versions[0];
    let which = Which::Commit {
        oid: v.oid.clone(),
        was: v.was.clone(),
    };
    assert!(history::version(&guarded, "a.md", &which).await.is_err());
    for bad in ["../x", "/etc/passwd", ".git/config", "", "-p"] {
        let r = history::of(&f.place, bad, 0).await;
        assert!(r.is_err() || r.unwrap().versions.is_empty(), "{bad}");
    }
    let oid = Which::Commit {
        oid: "--output=x".into(),
        was: None,
    };
    assert!(history::version(&f.place, "a.md", &oid).await.is_err());
    // A name with git's own signs in it is a name.
    assert!(versions(&f, ":(glob)**").await.is_empty());
    assert_eq!(std::fs::read(f.path(".git/index")).unwrap(), index);
}

// ─── an earlier version, put back ───────────────────────────────────────────

use super::put_version;
use crate::server::shared::save_text;

fn now_print(f: &Fix, p: &str) -> String {
    save_text::print(&std::fs::read(f.path(p)).unwrap())
}

fn commit_of(v: &history::FileVersion) -> Which {
    Which::Commit {
        oid: v.oid.clone(),
        was: v.was.clone(),
    }
}

/// `old.ts` renamed to `a.ts`, then edited, and edited again on disk.
async fn with_history() -> (Fix, Vec<history::FileVersion>) {
    let f = Fix::with(&[("old.ts", "one\ntwo\nthree\nfour\n"), ("b.ts", "b\n")]);
    f.git(&["mv", "old.ts", "a.ts"]);
    f.git(&["commit", "-qm", "rename"]);
    f.write("a.ts", "one\nTWO\nthree\nfour\n");
    f.git(&["commit", "-qam", "edit"]);
    f.write("a.ts", "not in git\n");
    let v = versions(&f, "a.ts").await;
    (f, v)
}

#[tokio::test]
async fn a_version_is_put_back_and_undone_and_what_is_ticked_stays() {
    let (f, v) = with_history().await;
    f.write("a.ts", "ticked\n");
    f.git(&["add", "a.ts"]);
    f.write("a.ts", "not in git\n");
    let staged = f.git(&["ls-files", "-s"]);
    // Under the name it had.
    let first = &v[2];
    assert_eq!(first.path, "old.ts");
    let r = put_version::restore(
        &f.place,
        "a.ts",
        &first.path,
        &commit_of(first),
        &now_print(&f, "a.ts"),
    )
    .await;
    let copy = r.unwrap().copy.expect("a copy that undoes it");
    assert_eq!(f.read("a.ts"), "one\ntwo\nthree\nfour\n");
    assert_eq!(f.git(&["ls-files", "-s"]), staged);

    // The copy is in the history, and is the way back.
    let h = history::of(&f.place, "a.ts", 0).await.unwrap();
    assert_eq!((h.copies.len(), h.copies[0].why.as_str()), (1, "restored"));
    done(restore(&f.place, &copy).await);
    assert_eq!(f.read("a.ts"), "not in git\n");
    assert_eq!(f.git(&["ls-files", "-s"]), staged);
    assert_eq!(refused(restore(&f.place, &copy).await), "gone");
}

#[tokio::test]
async fn nothing_is_put_over_a_file_that_changed_since() {
    let (f, v) = with_history().await;
    let shown = now_print(&f, "a.ts");
    f.write("a.ts", "an agent's\n");
    let which = commit_of(&v[0]);
    let r = put_version::restore(&f.place, "a.ts", "a.ts", &which, &shown).await;
    assert_eq!(refused(r), "changed");
    assert_eq!(f.read("a.ts"), "an agent's\n");
    assert!(copies::list(&f.place).await.unwrap().is_empty());

    // Nor does the undo.
    let shown = now_print(&f, "a.ts");
    let r = put_version::restore(&f.place, "a.ts", "a.ts", &which, &shown).await;
    let copy = r.unwrap().copy.unwrap();
    f.write("a.ts", "newer\n");
    assert_eq!(refused(restore(&f.place, &copy).await), "changed");
    assert_eq!(f.read("a.ts"), "newer\n");
    let c = Which::Copy { id: copy };
    let v = history::version(&f.place, "a.ts", &c).await.unwrap();
    assert_eq!(v.after, text("an agent's\n"));
}

#[tokio::test]
async fn without_a_copy_nothing_is_written() {
    let (f, v) = with_history().await;
    std::fs::write(&f.place.data, "in the way").unwrap();
    let (which, shown) = (commit_of(&v[0]), now_print(&f, "a.ts"));
    let r = put_version::restore(&f.place, "a.ts", "a.ts", &which, &shown).await;
    assert!(r.unwrap_err().contains("could not be saved"));
    assert_eq!(f.read("a.ts"), "not in git\n");
}

#[tokio::test]
async fn a_saved_copy_is_put_back_without_git_and_never_when_damaged() {
    let (f, v) = with_history().await;
    let (which, shown) = (commit_of(&v[0]), now_print(&f, "a.ts"));
    let r = put_version::restore(&f.place, "a.ts", "a.ts", &which, &shown).await;
    let id = r.unwrap().copy.unwrap();
    f.write("a.ts", "newer\n");
    std::fs::remove_dir_all(f.path(".git")).unwrap();
    let which = Which::Copy { id: id.clone() };
    let shown = now_print(&f, "a.ts");
    let r = put_version::restore(&f.place, "a.ts", "a.ts", &which, &shown).await;
    let undo = r.unwrap().copy.unwrap();
    assert_eq!(f.read("a.ts"), "not in git\n");
    done(restore(&f.place, &undo).await);
    assert_eq!(f.read("a.ts"), "newer\n");

    let blob = copies::load(&f.place, &id)
        .map_err(|_| ())
        .unwrap()
        .1
        .join("0");
    std::fs::write(blob, "tampered").unwrap();
    let shown = now_print(&f, "a.ts");
    let r = put_version::restore(&f.place, "a.ts", "a.ts", &which, &shown).await;
    assert!(r.unwrap_err().contains("damaged"));
    assert_eq!(f.read("a.ts"), "newer\n");
}

#[tokio::test]
async fn a_deleted_file_comes_back_with_its_folder() {
    let f = Fix::with(&[("dir/a.ts", "a\n")]);
    f.git(&["rm", "-q", "dir/a.ts"]);
    f.git(&["commit", "-qm", "gone"]);
    let _ = std::fs::remove_dir(f.path("dir"));
    let v = versions(&f, "dir/a.ts").await;
    let put = |which: Which, expect: &'static str| {
        let p = f.place.clone();
        async move { put_version::restore(&p, "dir/a.ts", "dir/a.ts", &which, expect).await }
    };
    // Text that is sent along is put back like any other.
    let sent = Which::Text {
        text: "sent\n".into(),
    };
    let r = put_version::beside(&f.place, "dir/a.ts", "dir/a.ts", &sent, "b.ts").await;
    assert_eq!(r.unwrap(), "dir/b.ts");
    assert_eq!(f.read("dir/b.ts"), "sent\n");
    std::fs::remove_dir_all(f.path("dir")).unwrap();
    // The one that deleted it has nothing to bring back.
    assert_eq!(refused(put(commit_of(&v[0]), "-").await), "gone");
    let r = put(commit_of(&v[1]), "-").await.unwrap();
    assert!(r.refused.is_none() && r.copy.is_none());
    assert_eq!(f.read("dir/a.ts"), "a\n");
    assert_eq!(refused(put(commit_of(&v[1]), "-").await), "changed");
}

#[tokio::test]
async fn a_version_is_copied_beside_the_file_and_never_over_one() {
    let (f, v) = with_history().await;
    let which = commit_of(&v[2]);
    let to = |name: &'static str| put_version::beside(&f.place, "a.ts", "old.ts", &which, name);
    assert_eq!(to("a.old.ts").await.unwrap(), "a.old.ts");
    assert_eq!(f.read("a.old.ts"), "one\ntwo\nthree\nfour\n");
    assert!(to("b.ts").await.unwrap_err().contains("already exists"));
    assert_eq!(f.read("b.ts"), "b\n");
    for bad in ["", "..", "../x", "x/y", ".git", "a\\b"] {
        assert!(to(bad).await.is_err(), "{bad:?}");
    }
    assert_eq!(f.read("a.ts"), "not in git\n");
}

#[tokio::test]
async fn links_filters_and_forbidden_places_are_left_alone() {
    let (f, v) = with_history().await;
    let which = commit_of(&v[0]);
    let shown = now_print(&f, "a.ts");
    let guarded = Place {
        check: Arc::new(|_| Err("forbidden".into())),
        ..f.place.clone()
    };
    let r = put_version::restore(&guarded, "a.ts", "a.ts", &which, &shown).await;
    assert_eq!(r.unwrap_err(), "forbidden");

    f.write(".gitattributes", "*.ts filter=lfs\n");
    let r = put_version::restore(&f.place, "a.ts", "a.ts", &which, &shown).await;
    assert_eq!(refused(r), "filter");
    std::fs::remove_file(f.path(".gitattributes")).unwrap();

    std::fs::remove_file(f.path("a.ts")).unwrap();
    symlink("b.ts", f.path("a.ts")).unwrap();
    let shown = now_print(&f, "b.ts");
    let r = put_version::restore(&f.place, "a.ts", "a.ts", &which, &shown).await;
    assert_eq!(refused(r), "link");
    assert_eq!(f.read("b.ts"), "b\n");
}

// ─── old copies ─────────────────────────────────────────────────────────────

const DAY: i64 = 24 * 3600 * 1000;

#[tokio::test]
async fn a_copy_is_deleted_after_sixty_days_and_not_before() {
    let f = Fix::with(&[("a.md", "base\n")]);
    f.write("a.md", "work\n");
    done(revert(&f.place, &[f.item("a.md").await]).await);
    let row = copies::list(&f.place).await.unwrap().remove(0);
    assert!((row.until - row.at - 60 * DAY).abs() < DAY);
    // What isn't a copy, or can't be read, stays.
    let home = f.place.data.join("change-copies");
    let of = std::fs::read_dir(&home).unwrap().next().unwrap().unwrap().path();
    std::fs::create_dir(of.join("odd")).unwrap();
    std::fs::write(of.join("odd/copy.json"), "{").unwrap();

    let sweep = |now: i64| copies::sweep(&f.place.data, now);
    // Every few days, as an app that is in use does.
    assert_eq!(sweep(row.until - 2 * DAY).await, 0);
    assert_eq!(sweep(row.until - 1).await, 0);
    assert_eq!(copies::list(&f.place).await.unwrap().len(), 1);
    assert_eq!(sweep(row.until).await, 1);
    assert!(copies::list(&f.place).await.unwrap().is_empty());
    assert!(of.join("odd").exists());
    assert_eq!(f.read("a.md"), "base\n");
    assert_eq!(copies::sweep(&f.place.data.join("none"), row.until).await, 0);
}

#[tokio::test]
async fn one_wrong_clock_deletes_nothing() {
    let f = Fix::with(&[("a.md", "base\n")]);
    f.write("a.md", "work\n");
    done(revert(&f.place, &[f.item("a.md").await]).await);
    let row = copies::list(&f.place).await.unwrap().remove(0);
    let sweep = |now: i64| copies::sweep(&f.place.data, now);

    // The time it says it was made is wrong: its folder's isn't.
    let (mut copy, _) = copies::load(&f.place, &row.id).map_err(|_| ()).unwrap();
    copy.at = 0;
    copies::seal(&f.place, &copy).unwrap();
    assert_eq!(sweep(row.at).await, 0);
    assert_eq!(sweep(row.at + DAY).await, 0);

    // The computer's own clock jumps, or nobody was here for months: another day.
    let late = row.at + 400 * DAY;
    assert_eq!(sweep(late).await, 0);
    assert_eq!(copies::list(&f.place).await.unwrap().len(), 1);
    // And back again: it is as new as it was.
    assert_eq!(sweep(row.at + 2 * DAY).await, 0);
    assert_eq!(sweep(row.at + 3 * DAY).await, 0);
    assert_eq!(sweep(late).await, 0);
    assert_eq!(sweep(late + DAY).await, 1);
}

// ─── a commit by someone the project is shared with ─────────────────────────

use super::commit::{stop_for, undo_for};
use super::member_commit::{self, Author};

fn ada() -> Author {
    Author {
        name: " Ada Obi ".into(),
        email: "".into(),
    }
}

async fn member_commits(f: &Fix, author: &Author) -> Result<Reply, String> {
    let req = f.request("theirs\n\nwith a body").await;
    member_commit::commit(&f.place, &req, author, "ada").await
}

#[tokio::test]
async fn a_members_commit_starts_no_program_whatever_is_set_up() {
    let f = Fix::with(&[("a.txt", "a\n"), ("b.txt", "b\n")]);
    let ran = f.place.data.parent().unwrap().join("ran");
    let script = f.place.data.parent().unwrap().join("program");
    std::fs::write(
        &script,
        format!("#!/bin/sh\necho \"$0 $*\" >> '{}'\ncat\n", ran.display()),
    )
    .unwrap();
    use std::os::unix::fs::PermissionsExt as _;
    let run = || std::fs::Permissions::from_mode(0o755);
    std::fs::set_permissions(&script, run()).unwrap();
    let program = script.to_string_lossy().into_owned();
    let hooks = [
        "pre-commit",
        "prepare-commit-msg",
        "commit-msg",
        "post-commit",
        "post-index-change",
        "reference-transaction",
        "post-rewrite",
    ];
    for dir in [".git/hooks", "own-hooks"] {
        std::fs::create_dir_all(f.path(dir)).unwrap();
        for h in hooks {
            std::fs::copy(&script, f.path(&format!("{dir}/{h}"))).unwrap();
        }
    }
    f.git(&["add", "own-hooks"]);
    f.git(&["commit", "-qm", "hooks", "--no-verify"]);
    let own = f.path("own-hooks").to_string_lossy().into_owned();
    for (k, v) in [
        ("core.fsmonitor", program.as_str()),
        ("core.editor", &program),
        ("core.pager", &program),
        ("core.sshCommand", &program),
        ("core.askPass", &program),
        ("credential.helper", &program),
        ("diff.external", &program),
        ("diff.x.textconv", &program),
        ("diff.x.command", &program),
        ("commit.gpgSign", "true"),
        ("gpg.program", &program),
        ("gpg.ssh.program", &program),
        ("filter.x.clean", &program),
        ("filter.x.smudge", &program),
        ("filter.x.process", &program),
        ("trailer.x.command", &program),
        ("alias.commit-tree", &format!("!{program}")),
        ("core.hooksPath", &own),
    ] {
        f.git(&["config", k, v]);
    }
    f.write("a.txt", "changed\n");
    f.tick("a.txt").await;
    let _ = std::fs::remove_file(&ran);
    let r = done(member_commits(&f, &ada()).await);
    assert!(!ran.exists(), "{:?}", std::fs::read_to_string(&ran));
    let made = r.committed.unwrap();
    assert_eq!((made.state, made.files), ("committed", 1));
    done(undo_for(&f.place, &made.oid.unwrap(), "ada").await);
    assert!(!ran.exists(), "{:?}", std::fs::read_to_string(&ran));

    // The traps do work: the owner's own commit sets them off.
    let _ = f.commit("the owner's").await;
    assert!(ran.exists());

    // A file that goes through a filter isn't committed at all.
    f.write(".gitattributes", "b.txt filter=x diff=x\n");
    f.git(&["-c", "filter.x.clean=cat", "-c", "filter.x.process=", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "reset", "-q"]);
    f.write("b.txt", "changed\n");
    f.git(&["-c", "filter.x.clean=cat", "-c", "filter.x.process=", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "add", "b.txt"]);
    let _ = std::fs::remove_file(&ran);
    assert_eq!(refused(member_commits(&f, &ada()).await), "filter");
    assert!(!ran.exists(), "{:?}", std::fs::read_to_string(&ran));
}

#[tokio::test]
async fn a_members_commit_says_who_and_holds_exactly_what_is_ticked() {
    let f = Fix::with(&[("a.txt", "a\n"), ("b.txt", "b\n")]);
    let first = f.git(&["rev-parse", "HEAD"]).trim().to_string();
    f.write("a.txt", "changed\n");
    f.write("b.txt", "not ticked\n");
    f.tick("a.txt").await;
    let r = done(member_commits(&f, &ada()).await);
    let oid = r.committed.unwrap().oid.unwrap();
    let said = f.git(&["log", "-1", "--format=%H|%an|%ae|%cn|%ce|%P|%G?|%B"]);
    assert_eq!(
        said.trim(),
        format!("{oid}|Ada Obi||Ada Obi||{first}|N|theirs\n\nwith a body")
    );
    assert_eq!(f.committed(), ["a.txt"]);
    assert_eq!(f.git(&["status", "--porcelain"]).trim(), "M b.txt");
    f.git(&["fsck", "--strict"]);
    assert!(f.git(&["reflog", "-1"]).contains("commit: theirs"));

    let with = Author {
        name: "Ada".into(),
        email: "ada@example.org".into(),
    };
    f.tick("b.txt").await;
    done(member_commits(&f, &with).await);
    assert_eq!(f.git(&["log", "-1", "--format=%an <%ae>"]).trim(), "Ada <ada@example.org>");
}

#[tokio::test]
async fn a_member_never_commits_as_the_owner_or_as_nobody() {
    let f = Fix::with(&[("a.txt", "a\n")]);
    let first = f.git(&["rev-parse", "HEAD"]);
    f.write("a.txt", "changed\n");
    f.tick("a.txt").await;
    // The fixture's owner is Test <test@example.com>.
    for (name, email) in [
        ("Test", ""),
        (" t E s T ", ""),
        ("Ada", "TEST@example.com"),
        ("", ""),
        ("...", ""),
        ("Ada\nCommitter: x", ""),
        ("Ada <x@y.z>", ""),
        ("Ada", "not an address"),
        ("Ada", "a@b@c"),
    ] {
        let a = Author {
            name: name.into(),
            email: email.into(),
        };
        assert_eq!(refused(member_commits(&f, &a).await), "author", "{name:?} {email:?}");
    }
    assert_eq!(f.git(&["rev-parse", "HEAD"]), first);
}

#[tokio::test]
async fn a_member_commits_only_on_top_of_what_they_saw() {
    let f = Fix::empty();
    f.write("a.txt", "a\n");
    f.tick("a.txt").await;
    // The first commit of all.
    done(member_commits(&f, &ada()).await);
    f.write("a.txt", "b\n");
    f.tick("a.txt").await;
    let req = f.request("m").await;
    f.git(&["commit", "-q", "--allow-empty", "-m", "someone's"]);
    let head = f.git(&["rev-parse", "HEAD"]);
    let r = member_commit::commit(&f.place, &req, &ada(), "ada").await;
    assert_eq!(refused(r), "moved");
    assert_eq!(f.git(&["rev-parse", "HEAD"]), head);
    std::fs::write(f.path(".git/index.lock"), "").unwrap();
    let r = member_commits(&f, &ada()).await;
    assert!(r.unwrap().refused.is_some());
}

#[tokio::test]
async fn a_member_undoes_and_stops_only_their_own() {
    let f = Fix::with(&[("a.txt", "a\n")]);
    let first = f.git(&["rev-parse", "HEAD"]).trim().to_string();
    f.write("a.txt", "b\n");
    f.tick("a.txt").await;
    let oid = done(member_commits(&f, &ada()).await).committed.unwrap().oid.unwrap();
    assert_eq!(refused(undo_for(&f.place, &oid, "grace").await), "notYours");
    let back = done(undo_for(&f.place, &oid, "ada").await);
    assert_eq!(back.message.as_deref(), Some("theirs\n\nwith a body"));
    assert_eq!(f.git(&["rev-parse", "HEAD"]).trim(), first);
    assert_eq!(refused(undo_for(&f.place, &first, "ada").await), "notYours");

    // The owner's, while its hook runs and afterwards.
    f.hook("pre-commit", "sleep 1");
    done(start(&f.place, &f.request("the owner's").await).await);
    let id = run_id(&f.place);
    assert!(!stop_for(&f.place, &id, "ada"));
    assert_eq!(refused(member_commits(&f, &ada()).await), "busy");
    let end = f.finish().await;
    assert_eq!(end.state, "committed");
    assert_eq!(refused(undo_for(&f.place, &end.oid.unwrap(), "ada").await), "notYours");
}
