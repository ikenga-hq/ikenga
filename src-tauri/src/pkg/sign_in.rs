//! Whether a package's web page stays signed in, as the person chose.
//!
//! The choice is theirs, per package and partition. It is kept beside the pages'
//! data, not in the settings: a package or a project's settings file can't set or
//! read it.
//!
//! Signing out is done **before the first page of a run is made**, not only when
//! Ikenga closes. So it holds after a crash too, and nothing has the data open yet:
//! an engine that has goes on using what it holds in memory after its folder is
//! gone. Closing deletes it as well, so it doesn't lie there in between.
//!
//! Not on a Mac: there the data isn't in a folder of ours, and it hasn't been tried
//! there. The page stays signed in and `can_choose` says there is no choice.

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::ErrorKind;
use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};

use super::jars::Folders;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Choice {
    #[default]
    Stay,
    OutOnClose,
    Ask,
}

/// What has to happen before a page is made.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum Wait {
    /// Ask whether to stay signed in.
    Ask,
    /// It should be signed out, and couldn't be.
    NotSignedOut { why: String },
    /// What was chosen can't be read, for this page or any (`start_over`).
    Unreadable { why: String },
}

type Jar = (String, String);

/// Package → partition → choice. Those who stay signed in aren't in it.
type Choices = BTreeMap<String, BTreeMap<String, Choice>>;

#[derive(Default)]
pub struct SignIns {
    pub folders: Folders,
    /// Those a page was made on in this run. What they hold is in use.
    opened: Mutex<HashSet<Jar>>,
}

pub const fn can_choose() -> bool {
    cfg!(not(target_os = "macos"))
}

const FILE: &str = "sign-ins.json";

fn read(base: &Path) -> Result<Choices> {
    match fs::read(base.join("webjars").join(FILE)) {
        Ok(bytes) => serde_json::from_slice(&bytes).context("read what you chose"),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(Choices::default()),
        Err(e) => Err(e).context("read what you chose"),
    }
}

/// Delete what is kept for one. Links in it are removed, not followed.
fn delete(folders: &Folders, base: &Path, (pkg, partition): &Jar) -> Result<()> {
    let dir = folders.own(base, pkg, partition)?;
    for folder in [dir.parent(), Some(dir.as_path())].into_iter().flatten() {
        match fs::symlink_metadata(folder) {
            Ok(m) if m.is_dir() => {}
            Ok(_) => return Err(anyhow!("{} isn't a folder", folder.display())),
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e).with_context(|| format!("look at {}", folder.display())),
        }
    }
    fs::remove_dir_all(&dir).with_context(|| format!("delete {}", dir.display()))
}

/// On Windows the engine of the run before can hold its files for a moment.
fn delete_soon(folders: &Folders, base: &Path, jar: &Jar) -> Result<()> {
    let tries = if cfg!(windows) { 10 } else { 1 };
    let mut last = delete(folders, base, jar);
    for _ in 1..tries {
        if last.is_ok() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(300));
        last = delete(folders, base, jar);
    }
    last
}

fn jar(pkg: &str, partition: &str) -> Jar {
    (pkg.to_string(), partition.to_string())
}

impl SignIns {
    fn opened(&self) -> MutexGuard<'_, HashSet<Jar>> {
        self.opened.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn choice(&self, base: &Path, pkg: &str, partition: &str) -> Result<Choice> {
        Ok(read(base)?
            .get(pkg)
            .and_then(|p| p.get(partition))
            .copied()
            .unwrap_or_default())
    }

    pub fn choose(&self, base: &Path, pkg: &str, partition: &str, choice: Choice) -> Result<()> {
        if !can_choose() {
            return Err(anyhow!("there is no such choice on a Mac yet"));
        }
        super::jars::check(partition)?;
        let _one_at_a_time = self.opened();
        let mut all = read(base)?;
        let of_pkg = all.entry(pkg.to_string()).or_default();
        match choice {
            Choice::Stay => of_pkg.remove(partition),
            _ => of_pkg.insert(partition.to_string(), choice),
        };
        all.retain(|_, p| !p.is_empty());
        let body = serde_json::to_vec_pretty(&all)?;
        crate::secrets::index::write_atomic(&base.join("webjars").join(FILE), &body)
            .map_err(|e| anyhow!(e))
    }

    /// Put choices that can't be read aside, so that they can be made again. The
    /// file is kept; one that can be read is left as it is.
    pub fn start_over(&self, base: &Path) -> Result<()> {
        let _one_at_a_time = self.opened();
        if read(base).is_ok() {
            return Ok(());
        }
        let jars = base.join("webjars");
        let aside = (0..)
            .map(|n| jars.join(format!("sign-ins.unreadable-{n}.json")))
            .find(|p| fs::symlink_metadata(p).is_err())
            .context("a name for the old file")?;
        fs::rename(jars.join(FILE), aside).context("put the old file aside")
    }

    /// Called before each page is made. `Some`: don't make it yet.
    pub fn before_page(&self, base: &Path, pkg: &str, partition: &str) -> Option<Wait> {
        if !can_choose() {
            return None;
        }
        let jar = jar(pkg, partition);
        let mut opened = self.opened();
        if opened.contains(&jar) {
            return None;
        }
        let failed = |e: anyhow::Error| {
            Some(Wait::NotSignedOut {
                why: format!("{e:#}"),
            })
        };
        match self.choice(base, pkg, partition) {
            Ok(Choice::Stay) => {}
            Ok(Choice::OutOnClose) => {
                if let Err(e) = delete_soon(&self.folders, base, &jar) {
                    return failed(e);
                }
            }
            Ok(Choice::Ask) => {
                // Nothing is kept: there is nothing to ask.
                match self.folders.own(base, pkg, partition) {
                    Ok(dir) if dir.exists() => return Some(Wait::Ask),
                    Ok(_) => {}
                    Err(e) => return failed(e),
                }
            }
            Err(e) => {
                return Some(Wait::Unreadable {
                    why: format!("{e:#}"),
                })
            }
        }
        opened.insert(jar);
        None
    }

    /// The person's answer to a `Wait`. After it, a page can be made.
    pub fn answer(&self, base: &Path, pkg: &str, partition: &str, stay: bool) -> Result<()> {
        let jar = jar(pkg, partition);
        let mut opened = self.opened();
        // Answered in another pane: its page is signed in or out already.
        if opened.contains(&jar) {
            return Ok(());
        }
        if !stay {
            delete_soon(&self.folders, base, &jar)?;
        }
        opened.insert(jar);
        Ok(())
    }

    /// Sign out while no page is made yet, the question still open. False if one
    /// was: then the engine has to do it (`clear_session`).
    pub fn sign_out_unopened(&self, base: &Path, pkg: &str, partition: &str) -> Result<bool> {
        if !can_choose() || self.opened().contains(&jar(pkg, partition)) {
            return Ok(false);
        }
        self.answer(base, pkg, partition, false).map(|()| true)
    }

    /// Sign out of those that are to be when Ikenga closes: as it starts (it may not
    /// have closed as it should) and as it closes. What fails here is tried again,
    /// and told, in `before_page`.
    pub fn sign_out_closed(&self, base: &Path, closing: bool) {
        if !can_choose() {
            return;
        }
        let opened = self.opened();
        let all = read(base).unwrap_or_else(|e| {
            log::warn!("[sign_in] {e:#}");
            Choices::default()
        });
        for (pkg, partitions) in &all {
            for (partition, _) in partitions.iter().filter(|(_, c)| **c == Choice::OutOnClose) {
                let jar = jar(pkg, partition);
                if !closing && opened.contains(&jar) {
                    continue;
                }
                if let Err(e) = delete(&self.folders, base, &jar) {
                    log::warn!("[sign_in] sign out of `{pkg}`: {e:#}");
                }
            }
        }
    }
}

#[cfg(all(test, not(target_os = "macos")))]
mod tests {
    use super::*;

    const P: &str = "com.x.portal";
    const D: &str = "default";

    fn ins() -> SignIns {
        let ins = SignIns::default();
        ins.folders.know([P, "com.x.other"].map(String::from));
        ins
    }

    struct Run {
        base: tempfile::TempDir,
        ins: SignIns,
    }
    impl Run {
        fn new() -> Self {
            Run {
                base: tempfile::tempdir().unwrap(),
                ins: ins(),
            }
        }
        fn base(&self) -> &Path {
            self.base.path()
        }
        /// Ikenga is started again, however it ended.
        fn again(self) -> Self {
            Run {
                ins: ins(),
                ..self
            }
        }
        /// A page is made, and signs in.
        fn page(&self, pkg: &str, part: &str) -> Option<Wait> {
            let wait = self.ins.before_page(self.base(), pkg, part);
            if wait.is_none() {
                let dir = self.ins.folders.own(self.base(), pkg, part).unwrap();
                fs::create_dir_all(&dir).unwrap();
                fs::write(dir.join("cookies"), "sid").unwrap();
            }
            wait
        }
        fn signed_in(&self, pkg: &str, part: &str) -> bool {
            let dir = self.ins.folders.own(self.base(), pkg, part).unwrap();
            dir.join("cookies").exists()
        }
        fn choose(&self, c: Choice) {
            self.ins.choose(self.base(), P, D, c).unwrap();
        }
    }

    #[test]
    fn stays_signed_in_unless_told_otherwise() {
        let run = Run::new();
        assert_eq!(run.ins.choice(run.base(), P, D).unwrap(), Choice::Stay);
        run.page(P, D);
        let run = run.again();
        run.ins.sign_out_closed(run.base(), false);
        assert_eq!(run.ins.before_page(run.base(), P, D), None);
        run.ins.sign_out_closed(run.base(), true);
        assert!(run.signed_in(P, D));
    }

    #[test]
    fn signs_out_before_the_first_page_after_a_crash_and_only_then() {
        let run = Run::new();
        run.page(P, D);
        run.choose(Choice::OutOnClose);
        // The page is made again, as on a change of tab.
        assert_eq!(run.ins.before_page(run.base(), P, D), None);
        assert!(run.signed_in(P, D));
        let run = run.again();
        assert_eq!(run.ins.before_page(run.base(), P, D), None);
        assert!(!run.signed_in(P, D));
    }

    #[test]
    fn signs_out_as_it_closes_and_as_it_starts() {
        for closing in [true, false] {
            let run = Run::new();
            run.page(P, D);
            run.page(P, "second");
            run.page("com.x.other", D);
            run.choose(Choice::OutOnClose);
            let run = if closing { run } else { run.again() };
            run.ins.sign_out_closed(run.base(), closing);
            assert!(!run.signed_in(P, D));
            assert!(run.signed_in(P, "second"), "another partition");
            assert!(run.signed_in("com.x.other", D), "another package");
        }
    }

    #[test]
    fn a_page_that_is_open_is_left_alone_as_it_starts() {
        let run = Run::new();
        run.choose(Choice::OutOnClose);
        run.page(P, D);
        run.ins.sign_out_closed(run.base(), false);
        assert!(run.signed_in(P, D));
    }

    #[test]
    fn asks_once_in_a_run_and_does_as_told() {
        let run = Run::new();
        run.choose(Choice::Ask);
        assert_eq!(run.page(P, D), None, "nothing is kept yet");
        for (stay, kept) in [(true, true), (false, false)] {
            let run = Run {
                ins: ins(),
                base: tempfile::tempdir().unwrap(),
            };
            run.choose(Choice::Ask);
            run.page(P, D);
            let run = run.again();
            assert_eq!(run.ins.before_page(run.base(), P, D), Some(Wait::Ask));
            assert_eq!(run.ins.before_page(run.base(), P, D), Some(Wait::Ask));
            run.ins.answer(run.base(), P, D, stay).unwrap();
            assert_eq!(run.signed_in(P, D), kept);
            assert_eq!(run.ins.before_page(run.base(), P, D), None);
        }
    }

    #[test]
    fn signing_out_now_answers_the_question() {
        let run = Run::new();
        run.page(P, D);
        run.choose(Choice::Ask);
        assert!(!run.ins.sign_out_unopened(run.base(), P, D).unwrap());
        assert!(run.signed_in(P, D), "the engine's to do");
        let run = run.again();
        assert!(run.ins.sign_out_unopened(run.base(), P, D).unwrap());
        assert!(!run.signed_in(P, D));
        assert_eq!(run.ins.before_page(run.base(), P, D), None);
    }

    #[test]
    fn a_late_answer_from_another_pane_deletes_nothing_in_use() {
        let run = Run::new();
        run.page(P, D);
        run.ins.answer(run.base(), P, D, false).unwrap();
        assert!(run.signed_in(P, D));
    }

    #[cfg(unix)]
    #[test]
    fn no_link_is_followed_and_what_fails_is_told() {
        let run = Run::new();
        let mine = run.base().join("mine");
        fs::create_dir(&mine).unwrap();
        fs::write(mine.join("cookies"), "x").unwrap();
        // In the folder: the link goes, not what it leads to.
        run.page(P, D);
        run.choose(Choice::OutOnClose);
        let dir = run.ins.folders.own(run.base(), P, D).unwrap();
        std::os::unix::fs::symlink(&mine, dir.join("link")).unwrap();
        let run = run.again();
        assert_eq!(run.ins.before_page(run.base(), P, D), None);
        assert!(!dir.exists() && mine.join("cookies").exists());
        // In place of it, or of the package's.
        for at in [dir.as_path(), dir.parent().unwrap()] {
            let _ = fs::remove_dir_all(dir.parent().unwrap());
            fs::create_dir_all(at.parent().unwrap()).unwrap();
            std::os::unix::fs::symlink(&mine, at).unwrap();
            if at != dir {
                fs::create_dir_all(mine.join(D)).unwrap();
            }
            let ins = ins();
            assert!(matches!(
                ins.before_page(run.base(), P, D),
                Some(Wait::NotSignedOut { .. })
            ));
            assert!(mine.join("cookies").exists());
            fs::remove_file(at).unwrap();
        }
    }

    #[test]
    fn a_choice_that_cant_be_read_isnt_taken_for_staying() {
        let run = Run::new();
        run.choose(Choice::OutOnClose);
        fs::write(run.base().join("webjars").join(FILE), "{").unwrap();
        assert!(matches!(run.page(P, D), Some(Wait::Unreadable { .. })));
        // Nor written over.
        assert!(run.ins.choose(run.base(), P, D, Choice::Ask).is_err());
        // The person may open it all the same.
        run.ins.answer(run.base(), P, D, true).unwrap();
        assert_eq!(run.page(P, D), None);
    }

    #[test]
    fn starting_over_keeps_the_broken_file_and_only_that() {
        let run = Run::new();
        run.choose(Choice::OutOnClose);
        run.ins.start_over(run.base()).unwrap();
        assert_eq!(run.ins.choice(run.base(), P, D).unwrap(), Choice::OutOnClose);
        let jars = run.base().join("webjars");
        for (n, broken) in ["{", "[]"].iter().enumerate() {
            fs::write(jars.join(FILE), broken).unwrap();
            run.ins.start_over(run.base()).unwrap();
            let aside = jars.join(format!("sign-ins.unreadable-{n}.json"));
            assert_eq!(fs::read_to_string(aside).unwrap(), *broken);
        }
        assert_eq!(run.page(P, D), None);
        run.choose(Choice::Ask);
        assert_eq!(run.ins.choice(run.base(), P, D).unwrap(), Choice::Ask);
    }

    #[test]
    fn going_back_to_staying_forgets_the_choice() {
        let run = Run::new();
        run.choose(Choice::Ask);
        assert_eq!(run.ins.choice(run.base(), P, D).unwrap(), Choice::Ask);
        run.choose(Choice::Stay);
        let file = fs::read_to_string(run.base().join("webjars").join(FILE)).unwrap();
        assert_eq!(file.trim(), "{}");
    }
}
