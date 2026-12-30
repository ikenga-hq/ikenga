//! Whether git on a real Windows can work from a private folder made of junctions. Everything
//! about Changes there rests on this, so it is tried by itself.

use std::io::Write as _;
use std::time::Instant;

use super::*;

/// The person's git, in `at`.
fn git(at: &Path, args: &[&str]) -> String {
    let out = std::process::Command::new("git")
        .args(["-c", "user.name=a", "-c", "user.email=a@example.com"])
        .args(["-c", "core.autocrlf=false", "-c", "gc.auto=0"])
        .args(["-c", "maintenance.auto=false"])
        .args(args)
        .current_dir(at)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

struct Tried {
    _tmp: tempfile::TempDir,
    root: PathBuf,
    sandbox: GitSandbox,
}

impl Tried {
    /// A repository with a packed and a loose commit, and a sandbox over it.
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let root = crate::test_paths::real(tmp.path()).join("a project ü");
        std::fs::create_dir(&root).unwrap();
        git(&root, &["init", "-q", "-b", "main"]);
        std::fs::write(root.join("a.txt"), "one\n").unwrap();
        git(&root, &["add", "."]);
        git(&root, &["commit", "-qm", "packed"]);
        git(&root, &["gc", "-q"]);
        std::fs::write(root.join("a.txt"), "one\ntwo\n").unwrap();
        git(&root, &["commit", "-qam", "loose"]);
        std::fs::write(root.join("a.txt"), "one\ntwo\nthree\n").unwrap();
        std::fs::write(root.join("new.txt"), "x\n").unwrap();
        let sandbox = Self::sandbox(&root);
        Tried {
            _tmp: tmp,
            root,
            sandbox,
        }
    }

    fn sandbox(root: &Path) -> GitSandbox {
        let paths = resolve_git_paths(&root.join(".git"), &|_| true)
            .unwrap()
            .unwrap();
        let mut sandbox = GitSandbox::create().unwrap();
        populate_sandbox(&mut sandbox, &paths, &sanitize_config(b"").unwrap()).unwrap();
        sandbox
    }

    fn ask(&self, args: &[&str]) -> Result<String, String> {
        let spec = hardened_spec(&self.root, &self.sandbox.dir, args);
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let out = rt.block_on(run_capped(spec, 1024 * 1024))?;
        match out.success {
            true => Ok(String::from_utf8_lossy(&out.stdout).trim_end().to_string()),
            false => Err(out.stderr),
        }
    }
}

#[test]
fn git_reads_a_repository_through_junctions() {
    let t = Tried::new();
    assert_eq!(
        t.ask(&["log", "--format=%s"]).unwrap(),
        "loose\npacked",
        "both kinds of history"
    );
    assert_eq!(
        t.ask(&["status", "--porcelain"]).unwrap(),
        " M a.txt\n?? new.txt"
    );
    assert_eq!(t.ask(&["show", "HEAD~1:a.txt"]).unwrap(), "one");
    assert!(t
        .ask(&["diff", "--no-ext-diff"])
        .unwrap()
        .contains("+three"));
    assert_eq!(t.ask(&["fsck", "--full"]), Ok(String::new()));
}

/// A commit made while we look puts its parts into folders that weren't there before.
#[test]
fn a_junction_to_a_folder_that_comes_later_works_once_it_is_there() {
    let t = Tried::new();
    let before = std::fs::read_dir(t.root.join(".git/objects"))
        .unwrap()
        .count();
    for i in 0..20 {
        std::fs::write(t.root.join("a.txt"), format!("{i}\n")).unwrap();
        git(&t.root, &["commit", "-qam", &format!("later {i}")]);
    }
    let after = std::fs::read_dir(t.root.join(".git/objects"))
        .unwrap()
        .count();
    assert!(after > before, "no new folder came, so this shows nothing");
    let log = t.ask(&["log", "--format=%s"]).unwrap();
    assert_eq!(log.lines().next(), Some("later 19"));
    assert_eq!(log.lines().count(), 22);
}

/// Deleting the private folder must not reach through its links. And it is made for every
/// look, so it has to be quick.
#[test]
fn a_private_folder_is_quick_and_takes_nothing_with_it() {
    let t = Tried::new();
    let count = || -> usize {
        fn all(d: &Path) -> usize {
            std::fs::read_dir(d)
                .unwrap()
                .map(|e| e.unwrap())
                .map(|e| {
                    if e.file_type().unwrap().is_dir() {
                        all(&e.path())
                    } else {
                        1
                    }
                })
                .sum()
        }
        all(&t.root.join(".git"))
    };
    let had = count();
    let (mut made, mut gone) = (Vec::new(), Vec::new());
    for _ in 0..10 {
        let at = Instant::now();
        let sandbox = Tried::sandbox(&t.root);
        made.push(at.elapsed().as_millis());
        let dir = sandbox.dir.clone();
        assert_eq!(std::fs::read_dir(dir.join("objects")).unwrap().count(), 257);
        let at = Instant::now();
        drop(sandbox);
        gone.push(at.elapsed().as_millis());
        assert!(!dir.exists(), "it is still there");
    }
    // Past the test's own capture, so that it can be read in a run that passed.
    let _ = writeln!(
        std::io::stderr(),
        "private folder: made in {made:?} ms, deleted in {gone:?} ms"
    );
    assert_eq!(count(), had);
    assert_eq!(git(&t.root, &["fsck", "--full"]), "");
}

/// What lies in a project is never started, though it has the name of a program git or we use.
/// These are no programs, so starting one of them would be an error.
#[test]
fn nothing_in_a_project_is_taken_for_a_program() {
    let t = Tried::new();
    for name in ["git", "sh", "bash", "less", "cat", "gpg", "ssh", "env"] {
        for ext in ["", ".exe", ".cmd", ".bat", ".com"] {
            std::fs::write(t.root.join(format!("{name}{ext}")), "not a program").unwrap();
        }
    }
    assert!(t
        .ask(&["status", "--porcelain"])
        .unwrap()
        .contains("git.exe"));
    assert!(t
        .ask(&["log", "-p", "--format=%s"])
        .unwrap()
        .contains("loose"));
    // Nor when the project's own hooks run, in a commit.
    let hook = t.root.join(".git/hooks/pre-commit");
    std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
    std::fs::write(&hook, "#!/bin/sh\ncat a.txt > .git/hook-ran\n").unwrap();
    git(&t.root, &["commit", "-qam", "with a hook"]);
    assert!(t.root.join(".git/hook-ran").exists());
}

/// The project's folder reaches us in Windows' long form, which git may not take.
#[test]
fn a_project_in_the_long_form_is_read_all_the_same() {
    let mut t = Tried::new();
    t.root = t.root.canonicalize().unwrap();
    assert!(t.root.to_string_lossy().starts_with(r"\\?\"));
    assert_eq!(
        t.ask(&["status", "--porcelain"]).unwrap(),
        " M a.txt\n?? new.txt"
    );
}

/// The branches are a copy here. Once git has packed them anew, what was read is thrown away.
#[test]
fn branches_that_were_packed_meanwhile_are_noticed() {
    let mut t = Tried::new();
    assert_eq!(t.sandbox.outdated(), Ok(()));
    git(&t.root, &["branch", "other"]);
    assert_eq!(t.sandbox.outdated(), Ok(()));
    git(&t.root, &["pack-refs", "--all"]);
    assert!(moved_under_us(&t.sandbox.outdated().unwrap_err()));
    let paths = || {
        resolve_git_paths(&t.root.join(".git"), &|_| true)
            .unwrap()
            .unwrap()
    };
    refresh_sandbox(&mut t.sandbox, &paths()).unwrap();
    assert_eq!(t.sandbox.outdated(), Ok(()));
    assert_eq!(t.ask(&["branch", "--list"]).unwrap(), "* main\n  other");
    // Once it is about one commit, they don't matter.
    t.sandbox
        .pin(&git(&t.root, &["rev-parse", "HEAD"]))
        .unwrap();
    git(&t.root, &["branch", "third"]);
    git(&t.root, &["pack-refs", "--all"]);
    assert_eq!(t.sandbox.outdated(), Ok(()));
}

/// Which git is started: none of the project's, in whatever letters or by whatever way `PATH`
/// says it.
#[test]
fn no_git_is_taken_from_the_project() {
    let tmp = tempfile::tempdir().unwrap();
    let base = win_path::for_git(&tmp.path().canonicalize().unwrap());
    let put = |dir: &str| {
        let dir = base.join(dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("git.exe"), "").unwrap();
        dir
    };
    let theirs = put("Programs ü/Git/cmd");
    let inside = put("Proj/bin");
    let root = base.join("Proj");
    let link = base.join("a link");
    super::super::junction::create(&inside.canonicalize().unwrap(), &link).unwrap();
    let shouted = PathBuf::from(inside.to_string_lossy().to_uppercase());
    let found = |dirs: &[&Path], home: Option<&Path>| {
        program_in(dirs.iter().map(|d| d.to_path_buf()), Some(&root), home)
    };
    let own = theirs.join("git.exe");
    for bad in [
        &inside,
        &shouted,
        &link,
        &base.join("Programs ü/../Proj/bin"),
        Path::new("bin"),
        Path::new("."),
        Path::new(""),
        Path::new(r"\\127.0.0.1\none\x"),
    ] {
        assert_eq!(found(&[bad], None), None, "{}", bad.display());
        assert_eq!(found(&[bad, &theirs], None), Some(own.clone()));
    }
    // Someone's whole home as a project has their programs in it.
    let home = root.join("me");
    std::fs::create_dir_all(&home).unwrap();
    assert_eq!(found(&[&inside], Some(&home)), Some(inside.join("git.exe")));
    // This computer's own, and it runs.
    let git = program(&root);
    assert!(git.is_absolute() && git.is_file(), "{}", git.display());
}
