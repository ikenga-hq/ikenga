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
//! [`crate::db::PaDb`] asks it before the first time it opens one.
//!
//! The desktop swaps before anything is open ([`put_in`]). A server does it while it runs, and
//! opens the new one before it lets go of the old ([`exchange`], then [`finish`] or
//! [`call_off`]).

use std::io;
use std::path::{Path, PathBuf};

pub const LIVE: &str = "ikenga.db";
pub const ASIDE: &str = "ikenga.db.replacing";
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
            self.finish();
            return Ok(());
        }
        self.back()
            .map_err(|e| Failed::Stuck(format!("the database couldn't be put back: {e}")))
    }

    fn finish(&self) {
        // Not finished is no harm: the next start goes on, and the next restore waits for it.
        if let Err(e) = self.keep() {
            log::warn!("[backup] the replaced database stays at {ASIDE} for now: {e}");
        }
    }

    fn put_in(&self, new: &Path) -> Result<(), Failed> {
        self.exchange(new)?;
        self.finish();
        Ok(())
    }

    /// Whether the present one could be put aside: what the last restore replaced isn't there.
    fn ready(&self) -> Result<(), Failed> {
        self.settle()?;
        let held = std::iter::once(&"")
            .chain(&LOGS)
            .any(|log| self.at(ASIDE, log).exists());
        if held {
            return Err(Failed::Undone(format!(
                "what the last restore replaced couldn't be put away from {ASIDE}"
            )));
        }
        Ok(())
    }

    fn exchange(&self, new: &Path) -> Result<(), Failed> {
        self.ready()?;
        self.aside()
            .map_err(|e| self.undo(format!("the present database couldn't be put aside: {e}")))?;
        (self.rename)(new, &self.at(LIVE, "")).map_err(|e| {
            self.undo(format!(
                "the restored database couldn't be put in place: {e}"
            ))
        })
    }

    /// The new one goes back to `new`, and the one that was there comes back. The new one's
    /// logs go before it does: beside another database they would be taken for its own.
    fn call_off(&self, new: &Path) -> Off {
        let out = |log: &str| {
            let mut to = new.as_os_str().to_owned();
            to.push(log);
            match (self.rename)(&self.at(LIVE, log), Path::new(&to)) {
                Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
                r => r,
            }
        };
        if let Err(e) = LOGS.iter().chain(&[""]).try_for_each(|log| out(log)) {
            self.finish();
            return Off::NewStays(e.to_string());
        }
        match self.back() {
            Ok(()) => Off::AsBefore,
            Err(e) => Off::Stuck(e.to_string()),
        }
    }
}

/// How things stand after [`call_off`].
#[derive(Debug, PartialEq)]
pub enum Off {
    AsBefore,
    /// The new one couldn't be taken away. What was there is kept, whole.
    NewStays(String),
    /// There is no database at its place. It lies aside, whole.
    Stuck(String),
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

/// Before anything is written down that counts while there is one aside. [`exchange`] asks this
/// as well.
pub fn ready(dir: &Path) -> Result<(), Failed> {
    Swap {
        dir,
        rename: &patient,
    }
    .ready()
}

/// [`put_in`], but what was there stays aside, until [`finish`] or [`call_off`].
pub fn exchange(dir: &Path, new: &Path) -> Result<(), Failed> {
    Swap {
        dir,
        rename: &patient,
    }
    .exchange(new)
}

/// The new one is good: what was there is kept as [`BEFORE`].
pub fn finish(dir: &Path) {
    Swap {
        dir,
        rename: &patient,
    }
    .finish()
}

/// The new one is no good, and closed again: back to what was there. `new` is where it came from.
pub fn call_off(dir: &Path, new: &Path) -> Off {
    Swap {
        dir,
        rename: &patient,
    }
    .call_off(new)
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

    /// The new one opened and is no good. Taking it away again is cut short at every step.
    #[test]
    fn calling_it_off_can_be_cut_short_anywhere() {
        let mut ends = Vec::new();
        for works in 0..9 {
            let d = Dir::new();
            exchange(d.0.path(), &d.new_one()).unwrap();
            d.write(&format!("{LIVE}-wal"), "restored-wal");
            let left = Cell::new(works);
            let until = |a: &Path, b: &Path| {
                if !a.exists() {
                    return Err(io::ErrorKind::NotFound.into());
                }
                if left.get() == 0 {
                    return Err(no());
                }
                left.set(left.get() - 1);
                fs::rename(a, b)
            };
            let when = format!("after {works} moves");
            let off = d.swap(&until).call_off(&d.new_one());
            d.nothing_is_lost(&when);
            assert_eq!(settle(d.0.path()), Ok(()), "{when}");
            d.nothing_is_lost(&when);
            match off {
                Off::NewStays(_) => {
                    assert_eq!(d.set(LIVE)[0].as_deref(), Some("restored"), "{when}");
                    assert_eq!(d.set(BEFORE), whole("today"), "{when}");
                }
                _ => {
                    assert_eq!(d.set(LIVE), whole("today"), "{when}");
                    assert_eq!(d.set(BEFORE), whole("older"), "{when}");
                    assert_eq!(d.set(ASIDE), vec![None; 4], "{when}");
                }
            }
            ends.push(match off {
                Off::NewStays(_) => 'n',
                Off::Stuck(_) => 's',
                Off::AsBefore => 'b',
            });
        }
        assert_eq!(ends.iter().collect::<String>(), "nnssssbbb");
    }

    /// Whoever opens it first puts right what was cut short, and never makes an empty one.
    #[tokio::test]
    async fn opening_it_brings_back_what_lies_aside() {
        let d = Dir(tempfile::tempdir().unwrap());
        let at = d.0.path().join(LIVE);
        let db = crate::db::PaDb::new(at.clone());
        let pool = db.ensure_pool().await.unwrap();
        sqlx::raw_sql("CREATE TABLE mine (x)")
            .execute(&pool)
            .await
            .unwrap();
        db.close().await;
        fs::rename(&at, d.0.path().join(ASIDE)).unwrap();
        // Something is in the way that can't be moved over.
        d.write(&format!("{ASIDE}-wal"), "");
        let way = d.0.path().join(format!("{LIVE}-wal"));
        fs::create_dir_all(way.join("x")).unwrap();
        let e = db.ensure_pool().await.unwrap_err();
        assert!(e.contains(ASIDE), "{e}");
        assert!(db.ensure_reader_pool().await.is_err());
        assert!(!at.exists(), "an empty one was made");

        fs::remove_dir_all(&way).unwrap();
        let pool = db.ensure_pool().await.unwrap();
        sqlx::query("SELECT x FROM mine")
            .fetch_all(&pool)
            .await
            .unwrap();
        db.close().await;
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
