use super::*;
use std::panic::{catch_unwind, AssertUnwindSafe};

struct World {
    tmp: tempfile::TempDir,
}

const DB: [&str; 2] = ["today", "restored"];

/// Today's settings and shortcuts, no actions; and a database that waits.
fn world() -> (World, Vec<File>) {
    let w = World {
        tmp: tempfile::tempdir().unwrap(),
    };
    std::fs::create_dir_all(w.home().join(".ikenga")).unwrap();
    std::fs::create_dir_all(w.data()).unwrap();
    // One that nobody can read is kept as well.
    std::fs::write(Kind::Settings.path(&w.home()), b"\xff today's").unwrap();
    std::fs::write(Kind::Keybindings.path(&w.home()), "today's keys").unwrap();
    std::fs::write(w.data().join(backup_swap::LIVE), DB[0]).unwrap();
    std::fs::write(w.new(), DB[1]).unwrap();
    let file = |kind, text: &str| File::new(kind, text.into(), &w.home());
    let files = vec![
        file(Kind::Settings, r#"{"new":1}"#),
        file(Kind::Actions, r#"{"version":1}"#),
        file(Kind::Keybindings, r#"{"version":1,"bindings":[]}"#),
    ];
    (w, files)
}

impl World {
    fn home(&self) -> PathBuf {
        self.tmp.path().join("home")
    }

    fn data(&self) -> PathBuf {
        self.tmp.path().join("data")
    }

    fn new(&self) -> PathBuf {
        self.tmp.path().join("new.db")
    }

    fn all(&self) -> Vec<Option<Vec<u8>>> {
        let files =
            [Kind::Settings, Kind::Actions, Kind::Keybindings].map(|k| k.path(&self.home()));
        let all = files
            .into_iter()
            .chain([self.data().join(backup_swap::LIVE)]);
        all.map(|p| std::fs::read(p).ok()).collect()
    }

    /// As the desktop and a server do it.
    fn restore(&self, files: Vec<File>) -> Result<(), String> {
        let dir = self.data();
        backup_swap::ready(&dir).unwrap();
        let plan = Plan::new(&self.home(), files)?;
        if let Err(e) = plan.write(&dir) {
            forget(&dir);
            return Err(e);
        }
        steps::step("exchange")?;
        backup_swap::exchange(&dir, &self.new()).unwrap();
        if let Err(why) = plan.apply() {
            let off = call_off(&dir, &self.new(), why).unwrap();
            assert!(!off.database_stays);
            return Err(off.why);
        }
        forget(&dir);
        steps::step("finish")?;
        backup_swap::finish(&dir);
        Ok(())
    }

    /// What the next start does first.
    fn start(&self) -> Option<CalledOff> {
        let off = go_on(&self.data());
        backup_swap::settle(&self.data()).unwrap();
        off
    }

    fn left_over(&self) -> Vec<String> {
        let names = |dir: PathBuf| {
            std::fs::read_dir(dir)
                .unwrap()
                .map(|e| e.unwrap().file_name())
        };
        let all = names(self.data()).chain(names(self.home().join(".ikenga")));
        all.map(|n| n.to_string_lossy().into_owned())
            .filter(|n| {
                n.contains("part") || n.contains(".tmp") || n == PLAN || n.contains("called")
            })
            .collect()
    }
}

fn asides(files: &[File]) -> Vec<Option<Vec<u8>>> {
    let all = files.iter();
    all.map(|f| f.aside.as_ref().and_then(|a| std::fs::read(a).ok()))
        .collect()
}

#[test]
fn all_go_in_and_all_of_today_is_kept() {
    let (w, files) = world();
    w.restore(files.clone()).unwrap();
    let new = w.all();
    assert_eq!(new[0].as_deref(), Some(&br#"{"new":1}"#[..]));
    assert_eq!(new[3].as_deref(), Some(&b"restored"[..]));
    let kept = asides(&files);
    assert_eq!(kept[0].as_deref(), Some(&b"\xff today's"[..]));
    assert_eq!(kept[1], None, "there were none");
    assert_eq!(kept[2].as_deref(), Some(&b"today's keys"[..]));
    assert_eq!(w.left_over(), Vec::<String>::new());
    assert_eq!(w.start(), None);
    assert_eq!(w.all(), new);
}

/// Each step fails once, and the process ends at each step once. Then it is all as before, or
/// all restored: never some of each. And what was there is never lost.
#[test]
fn it_is_all_or_nothing_wherever_it_stops() {
    let (w, files) = world();
    stop_at(None);
    w.restore(files).unwrap();
    let steps = stop_at(None);
    let restored = w.all();
    assert!(steps.len() >= 9, "{steps:?}");
    let mut seen = [0, 0];
    for how in [How::Fails, How::Cut] {
        for n in 0..steps.len() {
            let when = format!(
                "{} {n} {}",
                if how == How::Cut { "cut" } else { "fails" },
                steps[n]
            );
            let (w, files) = world();
            let before = w.all();
            stop_at(Some((n, how)));
            let done = catch_unwind(AssertUnwindSafe(|| w.restore(files.clone())));
            stop_at(None);
            assert!(!matches!(done, Ok(Ok(()))), "{when}");
            if how == How::Fails && steps[n] != "finish" {
                assert_eq!(w.all(), before, "{when}: at once");
            }
            assert_eq!(w.start(), None, "{when}");
            let now = w.all();
            assert!(now == before || now == restored, "{when}: {now:?}");
            seen[usize::from(now == restored)] += 1;
            if now == restored {
                assert_eq!(
                    asides(&files)[0].as_deref(),
                    Some(&b"\xff today's"[..]),
                    "{when}"
                );
            }
            assert_eq!(w.left_over(), Vec::<String>::new(), "{when}");
            assert_eq!(w.start(), None);
            assert_eq!(w.all(), now, "{when}: a second start");
        }
    }
    assert!(seen[0] > 3 && seen[1] > 3, "{seen:?}");
}

/// Cut short, and at the next start the rest can't be done: it is taken back whole, and said.
#[test]
fn what_can_not_be_finished_is_taken_back() {
    let (w, files) = world();
    let before = w.all();
    stop_at(None);
    let (other, others) = world();
    other.restore(others).unwrap();
    let steps = stop_at(None);
    let last_put = steps.iter().rposition(|s| s == "put").unwrap();
    stop_at(Some((last_put, How::Cut)));
    let _ = catch_unwind(AssertUnwindSafe(|| w.restore(files)));
    assert_ne!(w.all(), before);
    let first_put = 3;
    stop_at(Some((first_put, How::Fails)));
    let off = w.start().expect("it is said");
    stop_at(None);
    assert!(off.why.contains("trouble at put") && !off.database_stays);
    assert_eq!(w.all(), before);
    assert_eq!(w.left_over(), Vec::<String>::new());
}

/// A plan counts only while both databases are there. One of a restore that never came to it
/// does nothing.
#[test]
fn a_plan_without_an_exchange_is_nothing() {
    let (w, files) = world();
    let before = w.all();
    Plan::new(&w.home(), files)
        .unwrap()
        .write(&w.data())
        .unwrap();
    assert_eq!(w.start(), None);
    assert_eq!(w.all(), before);
    assert_eq!(w.left_over(), Vec::<String>::new());
}

#[cfg(unix)]
#[test]
fn a_link_is_found_before_anything_is_begun() {
    let (w, _) = world();
    let keys = Kind::Keybindings.path(&w.home());
    std::fs::remove_file(&keys).unwrap();
    std::os::unix::fs::symlink(w.tmp.path().join("x"), &keys).unwrap();
    assert!(can_replace(&w.home(), [Kind::Settings].into_iter()).is_ok());
    let e = can_replace(&w.home(), [Kind::Keybindings].into_iter()).unwrap_err();
    assert!(e.starts_with("Nothing was changed"), "{e}");
}

/// One that can't be taken back is said, and the others are taken back all the same.
#[test]
fn each_is_taken_back_whatever_becomes_of_another() {
    let (w, mut files) = world();
    let keys = Kind::Keybindings.path(&w.home());
    files.push(File::new(
        Kind::Keybindings,
        b"{\"version\":1}".to_vec(),
        &w.home(),
    ));
    let mut plan = Plan::new(&w.home(), files).unwrap();
    // Nothing can be written where a folder is, neither the new one nor the old.
    std::fs::remove_file(&keys).unwrap();
    std::fs::create_dir_all(keys.join("x")).unwrap();
    plan.files.swap(1, 3);
    let not = plan.apply().unwrap_err();
    assert_eq!(not.stay.len(), 1, "{not:?}");
    assert!(not.stay[0].contains("keybindings"), "{not:?}");
    assert_eq!(w.all()[0].as_deref(), Some(&b"\xff today's"[..]));
    assert_eq!(w.all()[1], None);
}
