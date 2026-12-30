//! The files a restore puts in place: the settings, the shortcuts and the actions of a person.
//! With the database they go in together or not at all, wherever it is cut short.
//!
//! What is to be done, and what was there, is written down beside the database before that is
//! exchanged ([`Plan::write`]). It counts only while both databases are there, the new one at
//! its place and the old one aside: that is from the exchange until all of it is done.
//!
//! | cut short | at the next start ([`go_on`]) |
//! |---|---|
//! | before the exchange | the plan goes, all is as it was |
//! | after it, whatever of the files is done | the rest is done |
//! | after it, and the rest can't be done | the files and the database of before come back |
//!
//! What was there is also kept beside each file, for the person ([`aside`]).

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::actions::schema::FileKind;
use super::actions::scope::{personal_file, ACTIONS_DOCUMENT};
use super::backup_swap::{self, Failed, Off};
use super::settings::scope::{
    personal_path, read_document_bytes, write_document_bytes_atomic, IkengaDocument,
    SETTINGS_DOCUMENT,
};

const PLAN: &str = "restore-files.json";
/// In the folder of a restore that waits for the next start.
pub const STAGED: &str = "files-pending.json";
/// A new database that had to go again.
const CALLED_OFF: &str = "ikenga.db.called-off";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Settings,
    Keybindings,
    Actions,
}

impl Kind {
    pub fn path(self, home: &Path) -> PathBuf {
        match self {
            Kind::Settings => personal_path(home),
            Kind::Keybindings => personal_file(home, FileKind::Keybindings),
            Kind::Actions => personal_file(home, FileKind::Actions),
        }
    }

    fn document(self) -> IkengaDocument {
        match self {
            Kind::Settings => SETTINGS_DOCUMENT,
            _ => ACTIONS_DOCUMENT,
        }
    }
}

/// As it is on disk, whatever is in it.
mod as_it_is {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine as _;
    use serde::{Deserialize, Deserializer, Serialize, Serializer};

    pub fn serialize<S: Serializer>(v: &Option<Vec<u8>>, s: S) -> Result<S::Ok, S::Error> {
        v.as_ref().map(|b| STANDARD.encode(b)).serialize(s)
    }

    pub fn deserialize<'d, D: Deserializer<'d>>(d: D) -> Result<Option<Vec<u8>>, D::Error> {
        let text = Option::<String>::deserialize(d)?;
        let bytes = text.map(|t| STANDARD.decode(t).map_err(serde::de::Error::custom));
        bytes.transpose()
    }
}

/// One to put in place.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct File {
    pub kind: Kind,
    #[serde(with = "as_it_is")]
    new: Option<Vec<u8>>,
    /// Where the one that is there now goes. `None`: there is none.
    pub aside: Option<PathBuf>,
    #[serde(default, with = "as_it_is")]
    was: Option<Vec<u8>>,
}

impl File {
    pub fn new(kind: Kind, new: Vec<u8>, home: &Path) -> Self {
        let path = kind.path(home);
        let name = path.file_stem().unwrap_or_default().to_string_lossy();
        let stamp = chrono::Local::now().format("%Y-%m-%d-%H%M%S");
        let aside = path.with_file_name(format!("{name}.before-restore-{stamp}.json"));
        File {
            kind,
            new: Some(new),
            aside: path.exists().then_some(aside),
            was: None,
        }
    }

    pub fn placed(kind: Kind, new: Vec<u8>, aside: Option<PathBuf>) -> Self {
        File {
            kind,
            new: Some(new),
            aside,
            was: None,
        }
    }
}

pub fn stage(files: &[File]) -> Result<Vec<u8>, String> {
    serde_json::to_vec(files).map_err(|e| e.to_string())
}

pub fn staged(bytes: &[u8]) -> Result<Vec<File>, String> {
    serde_json::from_slice(bytes).map_err(|e| format!("read the staged files: {e}"))
}

/// Whether the files that are there can be replaced at all, before anything is begun.
pub fn can_replace(home: &Path, kinds: impl Iterator<Item = Kind>) -> Result<(), String> {
    for kind in kinds {
        read_document_bytes(&kind.path(home), kind.document()).map_err(|e| {
            format!("Nothing was changed: one of your files can't be replaced. {e}")
        })?;
    }
    Ok(())
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Plan {
    home: PathBuf,
    files: Vec<File>,
}

impl Plan {
    /// Reads what is there now.
    pub fn new(home: &Path, mut files: Vec<File>) -> Result<Self, String> {
        for f in &mut files {
            f.was = read_document_bytes(&f.kind.path(home), f.kind.document())?;
        }
        Ok(Plan {
            home: home.to_path_buf(),
            files,
        })
    }

    /// Before the database in `dir` is exchanged.
    pub fn write(&self, dir: &Path) -> Result<(), String> {
        steps::step("plan")?;
        let bytes = serde_json::to_vec(self).map_err(|e| e.to_string())?;
        let part = dir.join(format!("{PLAN}.part"));
        put_new(&part, &bytes)
            .and_then(|_| std::fs::rename(&part, dir.join(PLAN)))
            .map_err(|e| format!("write down what to restore: {e}"))
    }

    /// Put all of them in place, or, on an error, what was there. Done again after it was cut
    /// short, it goes on where it was.
    pub fn apply(&self) -> Result<(), NotPut> {
        let mut at = None;
        let kept = self.files.iter().try_for_each(|f| {
            steps::step("keep")?;
            f.keep()
        });
        let done = kept.and_then(|()| {
            self.files.iter().enumerate().try_for_each(|(i, f)| {
                at = Some(i);
                steps::step("put")?;
                f.put(&self.home, f.new.as_deref())
            })
        });
        let Err(why) = done else { return Ok(()) };
        // Each of them, whatever becomes of another. The one that couldn't be put is as it was.
        let mut stay = Vec::new();
        for (i, f) in self.files.iter().enumerate().rev() {
            if let Err(e) = f.put(&self.home, f.was.as_deref()) {
                log::error!("[backup] {:?} not put back: {e}", f.kind);
                if at != Some(i) {
                    let kept = f.aside.as_deref().unwrap_or(Path::new("nothing"));
                    let now = f.kind.path(&self.home);
                    stay.push(format!("{} (before: {})", now.display(), kept.display()));
                }
            }
        }
        Err(NotPut { why, stay })
    }
}

/// The files aren't in place.
#[derive(Debug, PartialEq)]
pub struct NotPut {
    pub why: String,
    /// The ones that couldn't be taken back either, and where what was there is.
    pub stay: Vec<String>,
}

impl NotPut {
    pub fn words(self) -> String {
        match self.stay.is_empty() {
            true => self.why,
            false => format!("{}. Still the backup's: {}", self.why, self.stay.join(", ")),
        }
    }
}

impl File {
    /// What was there, beside it. Never over one that is there: that is from a first try.
    fn keep(&self) -> Result<(), String> {
        let (Some(aside), Some(was)) = (&self.aside, &self.was) else {
            return Ok(());
        };
        if aside.symlink_metadata().is_ok() {
            return Ok(());
        }
        let part = aside.with_extension("part");
        put_new(&part, was)
            .and_then(|_| std::fs::rename(&part, aside))
            .map_err(|e| format!("keep what is there now as {}: {e}", aside.display()))
    }

    fn put(&self, home: &Path, bytes: Option<&[u8]>) -> Result<(), String> {
        let path = self.kind.path(home);
        let there = read_document_bytes(&path, self.kind.document())?;
        match bytes {
            _ if there.as_deref() == bytes => Ok(()),
            Some(bytes) => write_document_bytes_atomic(&path, bytes, self.kind.document()),
            None => std::fs::remove_file(&path).map_err(|e| format!("{}: {e}", path.display())),
        }
    }
}

/// A file only its owner may read, whole on disk. One left from a first try goes.
fn put_new(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write as _;
    match std::fs::remove_file(path) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e),
        _ => {}
    }
    let mut new = std::fs::OpenOptions::new();
    new.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut new, 0o600);
    let mut file = new.open(path)?;
    file.write_all(bytes)?;
    file.sync_all()
}

/// All of it is done, or none of it will be. Before the old database stops being aside.
pub fn forget(dir: &Path) {
    match std::fs::remove_file(dir.join(PLAN)) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
            log::warn!("[backup] {PLAN} stays for now: {e}");
        }
        _ => {}
    }
}

/// A restore that isn't.
#[derive(Debug, PartialEq)]
pub struct CalledOff {
    pub why: String,
    /// All but the database is as it was: the backup's couldn't be taken out again.
    pub database_stays: bool,
    /// As [`NotPut::stay`].
    pub stay: Vec<String>,
}

/// The new database goes back to `new`, after the files couldn't be put in.
pub fn call_off(dir: &Path, new: &Path, not: NotPut) -> Result<CalledOff, Failed> {
    let NotPut { why, stay } = not;
    let off = backup_swap::call_off(dir, new);
    log::error!("[backup] restore called off: {why}; {off:?}");
    forget(dir);
    match off {
        Off::AsBefore => Ok(CalledOff {
            why,
            database_stays: false,
            stay,
        }),
        Off::NewStays(e) => Ok(CalledOff {
            why: format!("{why}; {e}"),
            database_stays: true,
            stay,
        }),
        Off::Stuck(e) => Err(Failed::Stuck(format!("{why}; {e}"))),
    }
}

/// Finish what a restore that was cut short left of the files, or take it back whole. Before
/// [`backup_swap::settle`], and before anything opens the database. `Some`: it was called off.
pub fn go_on(dir: &Path) -> Option<CalledOff> {
    let at = dir.join(PLAN);
    let bytes = match std::fs::read(&at) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return None,
        r => r.map_err(|e| e.to_string()),
    };
    let exchanged = [backup_swap::LIVE, backup_swap::ASIDE]
        .iter()
        .all(|name| dir.join(name).exists());
    if !exchanged {
        forget(dir);
        return None;
    }
    let plan = bytes.and_then(|b| serde_json::from_slice::<Plan>(&b).map_err(|e| e.to_string()));
    let plan = plan.map_err(|why| NotPut {
        why,
        stay: Vec::new(),
    });
    let why = match plan.and_then(|plan| plan.apply()) {
        Ok(()) => {
            forget(dir);
            log::info!("[backup] finished a restore that was cut short");
            return None;
        }
        Err(why) => why,
    };
    let new = dir.join(CALLED_OFF);
    // If it is stuck, `settle` finds that too, and says it.
    let off = call_off(dir, &new, why).ok()?;
    if !off.database_stays {
        for log in ["", "-wal", "-shm", "-journal"] {
            let _ = std::fs::remove_file(dir.join(format!("{CALLED_OFF}{log}")));
        }
    }
    Some(off)
}

/// Where it can stop.
mod steps {
    #[cfg(not(test))]
    pub fn step(_: &str) -> Result<(), String> {
        Ok(())
    }

    #[cfg(test)]
    pub use tests::step;

    #[cfg(test)]
    pub mod tests {
        use std::cell::RefCell;

        #[derive(Clone, Copy, PartialEq)]
        pub enum How {
            Fails,
            /// The process is gone.
            Cut,
        }

        thread_local! {
            static AT: RefCell<(Option<(usize, How)>, Vec<String>)> = const { RefCell::new((None, Vec::new())) };
        }

        /// The steps gone through since the last call. From now on the given one stops it.
        pub fn stop_at(at: Option<(usize, How)>) -> Vec<String> {
            AT.with(|a| std::mem::replace(&mut *a.borrow_mut(), (at, Vec::new())).1)
        }

        pub fn step(name: &str) -> Result<(), String> {
            let stop = AT.with(|a| {
                let mut a = a.borrow_mut();
                a.1.push(name.into());
                a.0.filter(|(n, _)| n + 1 == a.1.len())
            });
            match stop {
                None => Ok(()),
                Some((_, How::Fails)) => Err(format!("trouble at {name}")),
                Some((_, How::Cut)) => std::panic::panic_any("cut short"),
            }
        }
    }
}

#[cfg(test)]
pub use steps::tests::{stop_at, How};

#[cfg(test)]
#[path = "backup_files_tests.rs"]
mod tests;
