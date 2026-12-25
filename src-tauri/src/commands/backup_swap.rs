//! Putting a restored database in the place of the one that is there, so that whatever fails
//! or whenever it is cut short, the one that was there is still somewhere, whole.
//!
//! A database is up to four files: itself and its logs, without which its last changes are
//! lost. They go aside under a name of their own first, and only once the new one is in place
//! do they become "before the restore", in place of an older one.
//!
//! The database itself goes first and comes back last. So if there is one at its place, its
//! logs are there too, and what lies aside says how far it got:
//!
//! | at its place | aside | what happened | [`settle`] |
//! |---|---|---|---|
//! | no | yes | cut short before the new one came | brings it back |
//! | yes | yes | the new one is there | finishes: aside becomes "before" |
//!
//! Until [`settle`] has said yes nothing may open the database: it would make an empty one.

use std::io;
use std::path::{Path, PathBuf};

const LIVE: &str = "ikenga.db";
const ASIDE: &str = "ikenga.db.replacing";
/// The database that the last restore replaced.
pub const BEFORE: &str = "ikenga.db.before-restore";
const LOGS: [&str; 3] = ["-wal", "-shm", "-journal"];

#[derive(Debug, PartialEq)]
pub enum Failed {
    /// All is as it was.
    Undone(String),
    /// There is no database at its place. It lies aside, whole.
    Stuck(String),
}

type Rename<'a> = &'a dyn Fn(&Path, &Path) -> io::Result<()>;

/// A virus scanner, or an Ikenga that is just ending, holds a file for a moment on Windows.
fn patient(from: &Path, to: &Path) -> io::Result<()> {
    let mut tries = 0;
    loop {
        match std::fs::rename(from, to) {
            Err(e) if e.kind() != io::ErrorKind::NotFound && tries < 20 => {
                tries += 1;
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            done => return done,
        }
    }
}

struct Swap<'a> {
    dir: &'a Path,
    rename: Rename<'a>,
}

impl Swap<'_> {
    fn at(&self, name: &str, log: &str) -> PathBuf {
        self.dir.join(format!("{name}{log}"))
    }

    /// Move one file, if it is there.
    fn go(&self, from: &str, to: &str, log: &str) -> io::Result<()> {
        let from = self.at(from, log);
        match from.symlink_metadata() {
            Ok(_) => (self.rename)(&from, &self.at(to, log)),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e),
        }
    }

    fn aside(&self) -> io::Result<()> {
        self.go(LIVE, ASIDE, "")?;
        LOGS.iter().try_for_each(|log| self.go(LIVE, ASIDE, log))
    }

    fn back(&self) -> io::Result<()> {
        LOGS.iter().try_for_each(|log| self.go(ASIDE, LIVE, log))?;
        self.go(ASIDE, LIVE, "")
    }

    fn undo(&self, why: String) -> Failed {
        match self.back() {
            Ok(()) => Failed::Undone(why),
            Err(e) => Failed::Stuck(format!("{why}; and it couldn't be put back: {e}")),
        }
    }

    /// What lies aside becomes "before the restore". The older one goes only while a newer one
    /// is there to take its place; done again, it goes on where it was.
    fn keep(&self) -> io::Result<()> {
        if self.at(ASIDE, "").exists() {
            for log in LOGS.iter().chain(&[""]) {
                match std::fs::remove_file(self.at(BEFORE, log)) {
                    Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
                    _ => {}
                }
            }
            self.go(ASIDE, BEFORE, "")?;
        }
        LOGS.iter().try_for_each(|log| self.go(ASIDE, BEFORE, log))
    }

    fn settle(&self) -> Result<(), Failed> {
        if self.at(LIVE, "").exists() {
            // Not finished is no harm: the next start goes on, and the next restore waits for it.
            if let Err(e) = self.keep() {
                log::warn!("[backup] the replaced database stays at {ASIDE} for now: {e}");
            }
            return Ok(());
        }
        self.back()
            .map_err(|e| Failed::Stuck(format!("the database couldn't be put back: {e}")))
    }

    fn put_in(&self, new: &Path) -> Result<(), Failed> {
        self.settle()?;
        let held = std::iter::once(&"")
            .chain(&LOGS)
            .any(|log| self.at(ASIDE, log).exists());
        if held {
            return Err(Failed::Undone(format!(
                "what the last restore replaced couldn't be put away from {ASIDE}"
            )));
        }
        self.aside()
            .map_err(|e| self.undo(format!("the present database couldn't be put aside: {e}")))?;
        (self.rename)(new, &self.at(LIVE, "")).map_err(|e| {
            self.undo(format!(
                "the restored database couldn't be put in place: {e}"
            ))
        })?;
        if let Err(e) = self.keep() {
            log::warn!("[backup] the replaced database stays at {ASIDE} for now: {e}");
        }
        Ok(())
    }
}

/// Finish or undo what a restore that was cut short left. Before anything opens the database.
pub fn settle(dir: &Path) -> Result<(), Failed> {
    Swap {
        dir,
        rename: &patient,
    }
    .settle()
}

/// Put `new` in the place of the database in `dir`, which is kept as [`BEFORE`].
pub fn put_in(dir: &Path, new: &Path) -> Result<(), Failed> {
    Swap {
        dir,
        rename: &patient,
    }
    .put_in(new)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::fs;

    const ALL: [&str; 4] = ["", "-wal", "-shm", "-journal"];

    struct Dir(tempfile::TempDir);

    impl Dir {
        /// Today's database with all its logs, an older one from before, and a new one.
        fn new() -> Self {
            let d = Dir(tempfile::tempdir().unwrap());
            for log in ALL {
                d.write(&format!("{LIVE}{log}"), &format!("today{log}"));
                d.write(&format!("{BEFORE}{log}"), &format!("older{log}"));
            }
            d.write("new", "restored");
            d
        }

        fn write(&self, name: &str, text: &str) {
            fs::write(self.0.path().join(name), text).unwrap();
        }

        fn set(&self, name: &str) -> Vec<Option<String>> {
            let read = |log| fs::read_to_string(self.0.path().join(format!("{name}{log}"))).ok();
            ALL.into_iter().map(read).collect()
        }

        fn swap<'a>(&'a self, rename: Rename<'a>) -> Swap<'a> {
            Swap {
                dir: self.0.path(),
                rename,
            }
        }

        fn new_one(&self) -> PathBuf {
            self.0.path().join("new")
        }

        /// Whatever happened, today's database is somewhere with all that belongs to it.
        fn nothing_is_lost(&self, when: &str) {
            for (i, log) in ALL.iter().enumerate() {
                let there = [LIVE, ASIDE, BEFORE]
                    .iter()
                    .any(|n| self.set(n)[i] == Some(format!("today{log}")));
                assert!(there, "{when}: today{log} is gone");
            }
            // And never at its place without its logs.
            if self.set(LIVE)[0].as_deref() == Some("today") {
                assert_eq!(self.set(LIVE), whole("today"), "{when}");
            }
        }

        fn restored(&self, when: &str) {
            let only_new = vec![Some("restored".to_string()), None, None, None];
            assert_eq!(self.set(LIVE), only_new, "{when}");
            assert_eq!(self.set(BEFORE), whole("today"), "{when}");
            assert_eq!(self.set(ASIDE), vec![None; 4], "{when}");
        }
    }

    fn whole(what: &str) -> Vec<Option<String>> {
        ALL.iter().map(|log| Some(format!("{what}{log}"))).collect()
    }

    fn no() -> io::Error {
        io::ErrorKind::PermissionDenied.into()
    }

    #[test]
    fn the_new_one_goes_in_and_todays_is_kept() {
        let d = Dir::new();
        put_in(d.0.path(), &d.new_one()).unwrap();
        d.restored("");
        assert_eq!(settle(d.0.path()), Ok(()));
        d.restored("a start later");
    }

    /// The four files and the new one: each fails once, all goes back, and the next try works.
    #[test]
    fn one_that_fails_leaves_all_as_it_was() {
        for bad in 0..5 {
            let d = Dir::new();
            let n = Cell::new(0);
            let once = |a: &Path, b: &Path| {
                n.set(n.get() + 1);
                if n.get() == bad + 1 {
                    return Err(no());
                }
                fs::rename(a, b)
            };
            let when = format!("move {bad} fails");
            assert!(
                matches!(d.swap(&once).put_in(&d.new_one()), Err(Failed::Undone(_))),
                "{when}"
            );
            assert_eq!(d.set(LIVE), whole("today"), "{when}");
            assert_eq!(
                d.set(BEFORE),
                whole("older"),
                "{when}: nothing took its place"
            );
            assert_eq!(d.set(ASIDE), vec![None; 4], "{when}");

            assert_eq!(settle(d.0.path()), Ok(()));
            assert_eq!(d.set(LIVE), whole("today"), "{when}, a start later");
            put_in(d.0.path(), &d.new_one()).unwrap();
            d.restored(&when);
        }
    }

    /// From some move on nothing works any more, putting back included: or the power goes. At
    /// every single step there is.
    #[test]
    fn cut_short_anywhere_the_next_start_puts_it_right() {
        let mut stuck = 0;
        for works in 0..12 {
            let d = Dir::new();
            let left = Cell::new(works);
            let until = |a: &Path, b: &Path| {
                if left.get() == 0 {
                    return Err(no());
                }
                left.set(left.get() - 1);
                fs::rename(a, b)
            };
            let when = format!("after {works} moves");
            let ended = d.swap(&until).put_in(&d.new_one());
            d.nothing_is_lost(&when);
            if matches!(ended, Err(Failed::Stuck(_))) {
                stuck += 1;
                assert_eq!(d.set(LIVE)[0], None, "{when}: said to be stuck and isn't");
                // Still held at the next start: it says so again, and touches nothing.
                assert!(
                    matches!(d.swap(&until).settle(), Err(Failed::Stuck(_))),
                    "{when}"
                );
                d.nothing_is_lost(&when);
            }

            assert_eq!(settle(d.0.path()), Ok(()), "{when}");
            d.nothing_is_lost(&when);
            if d.new_one().exists() {
                assert_eq!(d.set(LIVE), whole("today"), "{when}");
                assert_eq!(d.set(BEFORE), whole("older"), "{when}");
                put_in(d.0.path(), &d.new_one()).unwrap();
            }
            d.restored(&when);
        }
        assert_eq!(stuck, 4, "one for each file that was already aside");
    }

    /// The last restore's couldn't be put away: the next one must not take its place.
    #[test]
    fn a_second_restore_waits_for_the_first_ones_to_be_put_away() {
        let d = Dir::new();
        let held = |a: &Path, b: &Path| match b.to_string_lossy().contains("before-restore") {
            true => Err(no()),
            false => fs::rename(a, b),
        };
        d.swap(&held).put_in(&d.new_one()).unwrap();
        assert_eq!(d.set(ASIDE), whole("today"));
        d.nothing_is_lost("held");
        d.write("new", "a second");
        assert!(matches!(
            d.swap(&held).put_in(&d.new_one()),
            Err(Failed::Undone(_))
        ));
        d.nothing_is_lost("held again");
        assert_eq!(d.set(LIVE)[0].as_deref(), Some("restored"));
        // Free again.
        put_in(d.0.path(), &d.new_one()).unwrap();
        assert_eq!(d.set(LIVE)[0].as_deref(), Some("a second"));
        assert_eq!(d.set(BEFORE)[0].as_deref(), Some("restored"));
    }

    #[test]
    fn a_new_ikenga_has_nothing_to_put_aside() {
        let d = Dir(tempfile::tempdir().unwrap());
        assert_eq!(settle(d.0.path()), Ok(()));
        d.write("new", "restored");
        put_in(d.0.path(), &d.new_one()).unwrap();
        assert_eq!(d.set(LIVE)[0].as_deref(), Some("restored"));
        assert_eq!(d.set(BEFORE), vec![None; 4]);
    }
}
