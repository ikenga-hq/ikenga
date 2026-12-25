//! Committing with the person's own git and the project's hooks, on every system.

use std::time::{Duration, Instant};

use super::commit::{progress, start, start_within, stop, CommitRequest, Progress};
use super::seeing_tests::Fix;
use super::*;

fn project(files: &[(&str, &str)]) -> Fix {
    let f = Fix::new(files);
    f.git(&["config", "user.name", "Ada"]);
    f.git(&["config", "user.email", "ada@example.com"]);
    f
}

impl Fix {
    async fn staged_all(&self) -> CommitRequest {
        let items: Vec<Item> = (self.view().await.files.into_iter())
            .map(|f| Item {
                path: f.path,
                seen: f.seen,
                parts: None,
            })
            .collect();
        let r = stage(&self.place, &items, true).await.unwrap();
        assert_eq!(r.refused, None);
        self.request().await
    }

    async fn request(&self) -> CommitRequest {
        let v = self.view().await;
        CommitRequest {
            message: "A message, with “ü”\n\nand more".into(),
            head: v.head,
            branch: v.branch,
            staged: v.staged,
            files: (v.files.into_iter().filter(|f| f.tick != "out"))
                .map(|f| Item {
                    path: f.path,
                    seen: f.seen,
                    parts: None,
                })
                .collect(),
        }
    }

    fn hook(&self, name: &str, script: &str) {
        self.hook_in(&self.path(".git/hooks"), name, script);
    }

    fn hook_in(&self, dir: &Path, name: &str, script: &str) {
        std::fs::create_dir_all(dir).unwrap();
        let at = dir.join(name);
        std::fs::write(&at, format!("#!/bin/sh\n{script}\n")).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            std::fs::set_permissions(&at, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    fn now(&self) -> Progress {
        progress(&self.place, &commit::last_id(&self.place.root).unwrap()).unwrap()
    }

    async fn until(&self, what: impl Fn(&Progress) -> bool) -> Progress {
        let began = Instant::now();
        loop {
            let p = self.now();
            if what(&p) {
                return p;
            }
            assert!(began.elapsed() < Duration::from_secs(60), "{p:?}");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    async fn ended(&self) -> Progress {
        self.until(|p| p.state != "running").await
    }

    async fn commit(&self) -> Progress {
        let request = self.staged_all().await;
        let r = start(&self.place, &request).await.unwrap();
        assert_eq!(r.refused, None);
        self.ended().await
    }

    fn head(&self) -> String {
        self.git(&["rev-parse", "HEAD"])
    }
}

#[tokio::test]
async fn what_is_ticked_is_committed_and_the_hooks_run() {
    let f = project(&[("a.txt", "a\n"), ("b.txt", "b\n")]);
    f.hook("pre-commit", "echo from the hook; echo and an error >&2");
    f.write("a.txt", "A\n");
    let request = f.staged_all().await;
    f.write("b.txt", "not ticked\n");
    assert_eq!(start(&f.place, &request).await.unwrap().refused, None);
    let p = f.ended().await;
    assert_eq!((p.state, p.reason), ("committed", None), "{}", p.output);
    assert!(p.output.contains("from the hook") && p.output.contains("and an error"));
    assert_eq!(p.oid, Some(f.head()));
    let told = f.git(&["log", "-1", "--format=%B", "--name-only", "--no-renames"]);
    assert!(
        told.starts_with("A message, with “ü”\n\nand more"),
        "{told}"
    );
    assert!(told.ends_with("a.txt") && !told.contains("b.txt"), "{told}");
    assert_eq!(f.git(&["status", "--porcelain"]).trim(), "M b.txt");
}

#[tokio::test]
async fn a_hook_can_refuse_and_all_stays_ticked() {
    let f = project(&[("a.txt", "a\n")]);
    f.hook("pre-commit", "echo line 3 is wrong >&2; exit 1");
    f.write("a.txt", "A\n");
    let head = f.head();
    let p = f.commit().await;
    assert_eq!((p.state, p.reason), ("failed", Some("check")));
    assert!(p.output.contains("line 3 is wrong"));
    assert_eq!(f.head(), head);
    assert_eq!(f.git(&["diff", "--cached", "--name-only"]), "a.txt");
}

/// In a folder of their own, as many projects have them.
#[tokio::test]
async fn hooks_kept_elsewhere_are_used_and_what_one_stages_goes_along() {
    let f = project(&[("a.txt", "a\n")]);
    let dir = f.tmp.path().join("my own hüte");
    f.hook_in(&dir, "pre-commit", "echo tidied > a.txt; git add a.txt");
    f.git(&["config", "core.hooksPath", &dir.to_string_lossy()]);
    f.write("a.txt", "A\n");
    let p = f.commit().await;
    assert_eq!(p.state, "committed", "{}", p.output);
    assert_eq!(p.changed_by_hook, ["a.txt"]);
    assert_eq!(f.git(&["show", "HEAD:a.txt"]), "tidied");
    assert_eq!(f.git(&["status", "--porcelain"]), "", "no ghost is left");
    // And where there are none, that is no trouble.
    f.git(&["config", "core.hooksPath", "not/there"]);
    f.write("a.txt", "B\n");
    assert_eq!(f.commit().await.state, "committed");
}

/// A stop, and the end of the time: what the hook started goes with it, also what that started.
#[tokio::test]
async fn all_that_a_commit_started_ends_with_it() {
    let f = project(&[("a.txt", "a\n")]);
    f.hook(
        "pre-commit",
        "(sleep 4; echo late > ../survived) &\necho started\nsh -c 'sleep 4; echo late > ../survived'",
    );
    f.write("a.txt", "A\n");
    let head = f.head();
    let request = f.staged_all().await;
    assert_eq!(start(&f.place, &request).await.unwrap().refused, None);
    let p = f.until(|p| p.output.contains("started")).await;
    let began = Instant::now();
    assert!(stop(&f.place, &p.id));
    assert_eq!(f.ended().await.state, "stopped");
    assert!(began.elapsed() < Duration::from_secs(3), "waited for them");

    let limit = Duration::from_millis(1500);
    let r = start_within(&f.place, &f.request().await, limit).await;
    assert_eq!(r.unwrap().refused, None);
    assert_eq!(f.ended().await.state, "timedOut");
    tokio::time::sleep(Duration::from_millis(4500)).await;
    assert!(!f.tmp.path().join("survived").exists(), "something went on");
    assert_eq!(f.head(), head);
    assert_eq!(f.git(&["diff", "--cached", "--name-only"]), "a.txt");
    // Left alone it does write that, and the next one goes through.
    f.hook("pre-commit", "sh -c 'sleep 1; echo late > ../survived'");
    assert_eq!(f.commit().await.state, "committed");
    assert!(
        f.tmp.path().join("survived").exists(),
        "the test shows nothing"
    );
}

/// Something a hook leaves running on purpose isn't ended with a commit that went well, and
/// isn't waited for.
#[tokio::test]
async fn what_a_hook_leaves_running_goes_on() {
    let f = project(&[("a.txt", "a\n")]);
    f.hook("post-commit", "(sleep 5; echo done > ../left) &");
    f.write("a.txt", "A\n");
    let request = f.staged_all().await;
    let began = Instant::now();
    assert_eq!(start(&f.place, &request).await.unwrap().refused, None);
    assert_eq!(f.ended().await.state, "committed");
    assert!(began.elapsed() < Duration::from_secs(5), "waited for it");
    tokio::time::sleep(Duration::from_secs(6)).await;
    assert!(f.tmp.path().join("left").exists());
}

/// How long nothing was printed is told, so that the window can say that something may be
/// asking.
#[tokio::test]
async fn a_quiet_hook_is_told_apart_from_one_that_speaks() {
    let f = project(&[("a.txt", "a\n")]);
    f.hook("pre-commit", "sleep 3; echo now; sleep 2");
    f.write("a.txt", "A\n");
    let request = f.staged_all().await;
    assert_eq!(start(&f.place, &request).await.unwrap().refused, None);
    f.until(|p| p.quiet >= 2).await;
    let p = f.until(|p| p.output.contains("now")).await;
    assert!(p.quiet < 2, "{p:?}");
    let p = f.ended().await;
    assert_eq!((p.state, p.quiet), ("committed", 0));
}

/// A git that was ended in the instant it moved the branch leaves this. It is named and stays.
#[tokio::test]
async fn a_lock_on_the_branch_is_named_and_left() {
    let f = project(&[("a.txt", "a\n")]);
    f.write("a.txt", "A\n");
    assert_eq!(f.commit().await.state, "committed");
    let made = f.head();
    let branch = f.git(&["branch", "--show-current"]);
    for name in ["HEAD.lock".to_string(), format!("refs/heads/{branch}.lock")] {
        let (lock, name) = (f.path(&format!(".git/{name}")), format!(".git/{name}"));
        std::fs::write(&lock, "").unwrap();
        let old = std::time::SystemTime::now() - Duration::from_secs(300);
        let file = std::fs::File::options().write(true).open(&lock).unwrap();
        file.set_modified(old).unwrap();
        drop(file);

        let r = commit::undo(&f.place, &made).await.unwrap();
        let no = r.refused.unwrap();
        assert_eq!(no.code, "locked", "{name}");
        assert!(no.message.contains(&name), "{}", no.message);

        f.write("a.txt", &format!("for {name}\n"));
        let p = f.commit().await;
        assert_eq!((p.state, p.reason), ("failed", Some("locked")), "{p:?}");
        assert_eq!(p.lock.as_deref(), Some(name.as_str()));
        assert!(lock.exists());
        assert_eq!(f.head(), made);
        std::fs::remove_file(&lock).unwrap();
        f.git(&["restore", "--staged", "a.txt"]);
        f.write("a.txt", "A\n");
    }
    // Then it can be undone, and all of it is ticked again.
    let r = commit::undo(&f.place, &made).await.unwrap();
    assert_eq!(r.refused, None);
    assert_ne!(f.head(), made);
    assert_eq!(f.git(&["diff", "--cached", "--name-only"]), "a.txt");
    assert_eq!(std::fs::read_to_string(f.path("a.txt")).unwrap(), "A\n");
}

/// Said before the button is used, wherever they are kept.
#[tokio::test]
async fn a_project_with_hooks_is_told() {
    let f = project(&[("a.txt", "a\n")]);
    let told = || async { f.view().await.hooks };
    assert!(!told().await, "only examples come with git");
    f.hook("post-commit", "true");
    assert!(told().await);
    let dir = f.tmp.path().join("elsewhere ü");
    f.git(&["config", "core.hooksPath", &dir.to_string_lossy()]);
    assert!(!told().await, "none in the folder that is set");
    f.hook_in(&dir, "commit-msg", "true");
    assert!(told().await);
    f.git(&["config", "core.hooksPath", "in here"]);
    assert!(!told().await);
    f.hook_in(&f.path("in here"), "pre-commit", "true");
    assert!(told().await);
    f.git(&["config", "core.hooksPath", "none"]);
    f.git(&["config", "hook.mine.event", "pre-commit"]);
    assert!(told().await, "one from the settings");
}

/// "Start tracking it": a repository like the person's git makes one, with nothing in it yet.
#[tokio::test]
async fn a_folder_begins_to_be_tracked() {
    let f = Fix::new(&[("a.txt", "a\n")]);
    std::fs::rename(f.path(".git"), f.tmp.path().join("away")).unwrap();
    assert_eq!(f.view().await.state, "untracked");
    let v = start_tracking(&f.place).await.unwrap();
    assert_eq!(v.refused, None);
    let v = f.view().await;
    assert_eq!((v.state, v.head, v.files.len()), ("ready", None, 1));
    assert!(f.git(&["status", "--porcelain"]).contains("?? a.txt"));
    let again = start_tracking(&f.place).await.unwrap();
    assert_eq!(again.refused.unwrap().code, "changed");
    // And the first commit can be made there.
    f.git(&["config", "user.name", "Ada"]);
    f.git(&["config", "user.email", "ada@example.com"]);
    assert_eq!(f.commit().await.state, "committed");
    assert_eq!(
        f.git(&["show", "--name-only", "--format=", "HEAD"]),
        "a.txt"
    );
}

/// With a key that has a passphrase, asked for in a window of its own.
#[cfg(windows)]
mod signing {
    use super::*;

    /// A project whose commits are signed with a new ssh key.
    fn signed(passphrase: &str) -> Fix {
        let f = project(&[("a.txt", "a\n")]);
        let key = f.tmp.path().canonicalize().unwrap().join("key");
        let key = super::super::super::win_path::for_git(&key);
        // The one git itself takes, from its own shell.
        let sh = format!(
            "!ssh-keygen -q -t ed25519 -N '{passphrase}' -f '{}'",
            key.to_string_lossy().replace('\\', "/")
        );
        f.git(&["-c", &format!("alias.make={sh}"), "make"]);
        f.git(&["config", "gpg.format", "ssh"]);
        f.git(&["config", "commit.gpgSign", "true"]);
        f.git(&[
            "config",
            "user.signingKey",
            &format!("{}.pub", key.display()),
        ]);
        f.write("a.txt", "A\n");
        f
    }

    fn answered_by(f: &Fix, script: &str) {
        f.hook_in(f.tmp.path(), "answer", script);
        let at = f.tmp.path().canonicalize().unwrap().join("answer");
        let at = super::super::super::win_path::for_git(&at);
        commit::ASKS
            .lock()
            .unwrap()
            .insert(f.place.root.clone(), at);
    }

    fn is_signed(f: &Fix) -> bool {
        f.git(&["cat-file", "commit", "HEAD"])
            .contains("BEGIN SSH SIGNATURE")
    }

    #[tokio::test]
    async fn a_key_without_a_passphrase() {
        let f = signed("");
        let p = f.commit().await;
        assert_eq!(p.state, "committed", "{}", p.output);
        assert!(is_signed(&f));
    }

    #[tokio::test]
    async fn a_passphrase_is_asked_for() {
        let f = signed("open sesame");
        let asked = f.tmp.path().join("asked");
        let to = asked.to_string_lossy().replace('\\', "/");
        answered_by(&f, &format!("echo \"$1\" > '{to}'; echo open sesame"));
        let p = f.commit().await;
        assert_eq!(p.state, "committed", "{}", p.output);
        let said = std::fs::read_to_string(&asked).unwrap();
        assert!(said.contains("passphrase"), "{said}");
        assert!(is_signed(&f));
    }

    /// Cancelled, or wrong: it ends at once and says that it is about signing.
    #[tokio::test]
    async fn no_answer_is_no_commit() {
        for answer in ["exit 1", "echo something else"] {
            let f = signed("open sesame");
            answered_by(&f, answer);
            let head = f.head();
            let began = Instant::now();
            let p = f.commit().await;
            assert_eq!(
                (p.state, p.reason),
                ("failed", Some("signing")),
                "{answer}: {}",
                p.output
            );
            assert!(began.elapsed() < Duration::from_secs(40));
            assert_eq!(f.head(), head);
            assert_eq!(f.git(&["diff", "--cached", "--name-only"]), "a.txt");
        }
    }

    /// Git for Windows brings one, so there is something to ask with.
    #[tokio::test]
    async fn git_brings_a_window_to_ask_in() {
        let f = Fix::new(&[("a.txt", "a\n")]);
        let ask = commit::gits_own_asking(&f.place.root).await;
        assert!(ask.as_ref().is_some_and(|p| p.is_file()), "{ask:?}");
    }
}

/// What the person has set for it stays.
#[test]
fn a_persons_own_way_to_ask_is_kept() {
    let ours = || Some(PathBuf::from("ours"));
    let set = |has: &[&str], own| {
        let set = commit::asking(|n| has.contains(&n), own);
        let set: Vec<_> = set
            .into_iter()
            .map(|(k, v)| (k, v.display().to_string()))
            .collect();
        set
    };
    let force = ("SSH_ASKPASS_REQUIRE", "force".to_string());
    assert_eq!(
        set(&[], ours()),
        [("SSH_ASKPASS", "ours".to_string()), force.clone()]
    );
    assert_eq!(set(&["SSH_ASKPASS"], ours()), [force]);
    assert_eq!(set(&["SSH_ASKPASS", "SSH_ASKPASS_REQUIRE"], ours()), []);
    assert_eq!(set(&["SSH_ASKPASS", "DISPLAY"], ours()), []);
    assert_eq!(set(&[], None), []);
}

/// A member of a share, under their own name. No hook runs, nothing is signed, and only they can
/// undo it.
#[tokio::test]
async fn a_member_commits_and_undoes_it() {
    let f = project(&[("a.txt", "a\n"), ("b.txt", "b\n")]);
    f.hook("pre-commit", "exit 1");
    let first = f.head();
    f.write("a.txt", "A\r\n");
    let request = f.staged_all().await;
    f.write("b.txt", "not ticked\n");
    let by = |name: &str| member_commit::Author {
        name: name.into(),
        email: "".into(),
    };
    let r = member_commit::commit(&f.place, &request, &by("Ada"), "bo").await;
    assert_eq!(
        r.unwrap().refused.unwrap().code,
        "author",
        "the owner's name"
    );
    let r = member_commit::commit(&f.place, &request, &by("Bo Ü"), "bo").await;
    let r = r.unwrap();
    assert_eq!(r.refused, None);
    let made = r.committed.unwrap().oid.unwrap();
    assert_eq!(made, f.head());
    let told = f.git(&["log", "-1", "--format=%an|%P|%B", "--name-only", "HEAD"]);
    assert!(
        told.starts_with(&format!("Bo Ü|{first}|A message, with “ü”")),
        "{told}"
    );
    assert!(told.ends_with("a.txt") && !told.contains("b.txt"), "{told}");
    assert_eq!(f.git(&["status", "--porcelain"]).trim(), "M b.txt");
    f.git(&["fsck", "--strict"]);

    let r = commit::undo_for(&f.place, &made, "cy").await.unwrap();
    assert_eq!(r.refused.unwrap().code, "notYours");
    let r = commit::undo_for(&f.place, &made, "bo").await.unwrap();
    assert_eq!(r.refused, None);
    assert_eq!(f.head(), first);
    assert_eq!(f.git(&["diff", "--cached", "--name-only"]), "a.txt");
}
