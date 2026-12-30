//! The files somebody left on the server when their access ended
//! (`access::kept_files`): how much there is, and taking it away once the
//! owner of the server says so.
//!
//! What is there is only counted. No name outside a project is ever read
//! further than the walk needs, and none is said.
//!
//! Taking it away starts with a rename of the two folders to one that only
//! root can open, so that everything goes at once and a new, empty pair
//! stands in its place. Emptying it can take long, and be cut short: what is
//! in there was given up already, so the next try goes on with it.
//!
//! As everywhere under [`super::leaving`], every step is made from a held
//! folder and one name in it, and no link is followed.

use std::collections::HashMap;
use std::ffi::OsStr;
use std::io;
use std::path::{Path, PathBuf};

use super::accounts::Account;
use super::handover::{empty, DEPTH_MAX};
use super::leaving::{refuse, Owners, Places};
use super::safe_fs::{Dir, Kind};

/// Under `operator/`: what is being taken away, a folder for each person.
const REMOVING: &str = "removing";
const PARTS: [&str; 2] = ["home", "data"];

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Size {
    pub files: u64,
    pub bytes: u64,
}

/// What is there, by where it is.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Kept {
    /// In the order they were asked for. `None`: the folder isn't in their
    /// home folder.
    pub projects: Vec<Option<Size>>,
    /// In their home folder, and in no project.
    pub outside: Size,
    /// What Ikenga itself keeps for them: conversations, settings.
    pub records: Size,
    /// Why none of it can be taken away from here.
    pub trouble: Option<&'static str>,
}

impl Kept {
    pub fn all(&self) -> Size {
        let mut all = self.outside;
        for s in self.projects.iter().flatten().chain([&self.records]) {
            all.files += s.files;
            all.bytes += s.bytes;
        }
        all
    }
}

struct Walk<'a> {
    places: &'a Places,
    account: &'a Account,
    dev: u64,
    /// Each project's folder from the home folder, and its number.
    roots: HashMap<PathBuf, usize>,
    projects: Vec<Option<Size>>,
    trouble: Option<&'static str>,
}

impl Walk<'_> {
    fn stuck(&mut self, why: &'static str) {
        self.trouble.get_or_insert(why);
    }

    /// Adds what is in `dir` to `into`, or to the project it is in.
    fn count(&mut self, dir: &Dir, rel: &Path, depth: usize, into: &mut Size) -> io::Result<()> {
        if depth > DEPTH_MAX {
            self.stuck("some of their folders go too deep");
            return Ok(());
        }
        for name in dir.entries()? {
            // Their part of the server may still run, to read: its own passing
            // files can go while this looks.
            let Some(stat) = dir.try_stat_at(&name)? else {
                continue;
            };
            if stat.dev != self.dev {
                self.stuck("some of it is on another disk");
                continue;
            }
            // Root's own is in the way of nobody.
            if stat.uid != 0 && !self.places.owned(&stat, self.account) {
                self.stuck("some of it belongs to somebody else");
            }
            if stat.kind != Kind::Dir {
                into.files += 1;
                into.bytes += if stat.kind == Kind::File {
                    stat.size
                } else {
                    0
                };
                continue;
            }
            let (sub, path) = (dir.open_dir(&name)?, rel.join(&name));
            match self.roots.get(&path).copied() {
                Some(n) => {
                    let mut own = Size::default();
                    self.count(&sub, &path, depth + 1, &mut own)?;
                    self.projects[n] = Some(own);
                }
                None => self.count(&sub, &path, depth + 1, into)?,
            }
        }
        Ok(())
    }
}

impl Places {
    /// Whether their home folder is one Ikenga made. An account from before
    /// the server had accounts keeps the one it had.
    fn made_home(&self, account: &Account) -> bool {
        account.home == self.root.principal_home(account.principal_id)
    }

    /// How much of theirs is on the server. `projects`: their folders.
    /// Blocking, and as long as it takes to walk through all of it.
    pub fn kept(&self, account: &Account, projects: &[PathBuf]) -> io::Result<Kept> {
        let mut kept = Kept {
            projects: vec![None; projects.len()],
            ..Kept::default()
        };
        if !self.made_home(account) {
            kept.trouble = Some("their home folder is from before Ikenga");
        }
        if let Some(home) = self.home(account)? {
            let whole = std::fs::canonicalize(&account.home)?;
            let (mut roots, mut all_of_it) = (HashMap::new(), None);
            for (n, root) in projects.iter().enumerate() {
                let Ok(rel) = root.strip_prefix(&whole) else {
                    continue;
                };
                kept.projects[n] = Some(Size::default());
                match rel.as_os_str().is_empty() {
                    true => all_of_it = Some(n),
                    false => drop(roots.insert(rel.to_path_buf(), n)),
                }
            }
            let mut walk = Walk {
                places: self,
                account,
                dev: home.stat()?.dev,
                roots,
                projects: std::mem::take(&mut kept.projects),
                trouble: kept.trouble,
            };
            walk.count(&home, Path::new(""), 0, &mut kept.outside)?;
            (kept.projects, kept.trouble) = (walk.projects, walk.trouble);
            if let Some(n) = all_of_it {
                kept.projects[n] = Some(std::mem::take(&mut kept.outside));
            }
        }
        if let Some(data) = self.own_folder(account, &["data"])? {
            let mut walk = Walk {
                places: self,
                account,
                dev: data.stat()?.dev,
                roots: HashMap::new(),
                projects: Vec::new(),
                trouble: kept.trouble,
            };
            walk.count(&data, Path::new(""), 0, &mut kept.records)?;
            kept.trouble = walk.trouble;
        }
        Ok(kept)
    }

    /// `operator/removing`, `None` when nothing was ever taken away.
    fn removing(&self, make: bool) -> io::Result<Option<Dir>> {
        let operator = std::fs::canonicalize(self.root.operator_dir())?;
        let operator = Dir::open_no_symlinks(&operator)?;
        open_or_make(&operator, OsStr::new(REMOVING), make)
    }

    /// Give up their home folder and what Ikenga keeps for them, for a new and
    /// empty one of each. Nothing may be running as them. Can run again.
    /// Blocking, and quick.
    pub fn set_aside(&self, account: &Account) -> io::Result<()> {
        if !self.made_home(account) {
            return Err(refuse("their home folder is from before Ikenga"));
        }
        let own = self
            .own_folder(account, &[])?
            .ok_or_else(|| refuse("their folder isn't there"))?;
        let id = account.principal_id.to_string();
        let there = || refuse("there is no place to move it to");
        let removing = self.removing(true)?.ok_or_else(there)?;
        let slot = open_or_make(&removing, OsStr::new(&id), true)?.ok_or_else(there)?;
        let dev = slot.stat()?.dev;
        for part in PARTS {
            if let Some(stat) = own.try_stat_at(OsStr::new(part))? {
                if stat.dev != dev {
                    return Err(refuse("it is on another disk than the rest of the server"));
                }
            }
        }
        for part in PARTS {
            let name = OsStr::new(part);
            if own.try_stat_at(name)?.is_some() {
                let mut n = 1;
                while slot
                    .try_stat_at(OsStr::new(&format!("{part}-{n}")))?
                    .is_some()
                {
                    n += 1;
                }
                own.rename(name, &slot, OsStr::new(&format!("{part}-{n}")))?;
            }
            let new = own.mkdir(name, 0o700)?;
            if part == "data" {
                self.give(&new.mkdir(OsStr::new("tmp"), 0o700)?, account)?;
            }
            self.give(&new, account)?;
        }
        Ok(())
    }

    fn give(&self, dir: &Dir, account: &Account) -> io::Result<()> {
        match self.owners {
            Owners::Checked => dir.chown(account.unix_uid, account.unix_gid),
            #[cfg(test)]
            Owners::Any => Ok(()),
        }
    }

    /// Delete what was set aside for `account`. Blocking, and as long as it
    /// takes.
    pub fn empty_aside(&self, account: &Account) -> io::Result<()> {
        let id = account.principal_id.to_string();
        let id = OsStr::new(&id);
        let Some(removing) = self.removing(false)? else {
            return Ok(());
        };
        let Some(slot) = open_or_make(&removing, id, false)? else {
            return Ok(());
        };
        empty(&slot, slot.stat()?.dev, 0)?;
        removing.rmdir(id)
    }
}

/// The folder `name`, for root alone.
fn open_or_make(dir: &Dir, name: &OsStr, make: bool) -> io::Result<Option<Dir>> {
    match dir.try_stat_at(name)?.map(|s| s.kind) {
        Some(Kind::Dir) => dir.open_dir(name).map(Some),
        Some(_) => Err(refuse("something else is in its place")),
        None if make => dir.mkdir(name, 0o700).map(Some),
        None => Ok(None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::{symlink, PermissionsExt};

    use crate::executor::PrincipalId;
    use crate::server::operator::test_support::temp_root;

    struct Left {
        tmp: tempfile::TempDir,
        places: Places,
        account: Account,
        home: PathBuf,
        data: PathBuf,
    }

    impl Left {
        fn new() -> Self {
            let (tmp, root) = temp_root();
            let id = PrincipalId::new_v7();
            let (home, data) = (root.principal_home(id), root.principal_data(id));
            fs::create_dir_all(data.join("tmp")).unwrap();
            fs::create_dir_all(&home).unwrap();
            let account = Account {
                principal_id: id,
                username: "tobi".into(),
                password_phc: None,
                unix_name: "ik-tobi".into(),
                unix_uid: 3_900_000_001,
                unix_gid: 3_900_000_001,
                home: home.clone(),
                shell: "/bin/sh".into(),
                is_admin: false,
                session_epoch: 1,
                adopted: false,
                disabled_at: Some(1),
                created_at: 1,
                updated_at: 1,
                password_changed_at: None,
            };
            let places = Places {
                root,
                given_keys: tmp.path().join("given"),
                owners: Owners::Any,
            };
            Self {
                tmp,
                places,
                account,
                home,
                data,
            }
        }

        fn put(&self, path: PathBuf, text: &str) {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text).unwrap();
        }

        fn kept(&self, projects: &[PathBuf]) -> Kept {
            self.places.kept(&self.account, projects).unwrap()
        }

        fn aside(&self) -> PathBuf {
            let id = self.account.principal_id.to_string();
            self.places.root.operator_dir().join(REMOVING).join(id)
        }
    }

    fn names(dir: &Path) -> Vec<String> {
        let all = fs::read_dir(dir).unwrap();
        let mut all: Vec<_> = all
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        all.sort();
        all
    }

    const fn size(files: u64, bytes: u64) -> Size {
        Size { files, bytes }
    }

    #[test]
    fn a_file_counts_once_and_where_it_is() {
        let l = Left::new();
        l.put(l.home.join("notes.md"), "12345");
        l.put(l.home.join("work/site/index.html"), "123");
        // A project in a project.
        l.put(l.home.join("work/site/shop/a.txt"), "12");
        l.put(l.home.join("work/loose.txt"), "1");
        l.put(l.data.join("ikenga.db"), "1234567");
        let far = l.tmp.path().join("far");
        l.put(far.join("big.txt"), "123456789");
        // Not followed: it is one small thing of theirs.
        symlink(&far, l.home.join("link")).unwrap();
        let roots = [
            l.home.join("work/site"),
            l.home.join("work/site/shop"),
            far,
            l.home.join("gone"),
        ]
        .map(|p| p.canonicalize().unwrap_or(p));
        let kept = l.kept(&roots);
        let projects = vec![Some(size(1, 3)), Some(size(1, 2)), None, Some(size(0, 0))];
        assert_eq!(kept.projects, projects);
        assert_eq!(kept.outside, size(3, 6));
        assert_eq!(kept.records, size(1, 7));
        assert_eq!(kept.trouble, None);
        assert_eq!(kept.all(), size(6, 18));

        // Their whole home folder as a project.
        let kept = l.kept(&[l.home.canonicalize().unwrap()]);
        assert_eq!(kept.projects, [Some(size(5, 11))]);
        assert_eq!(kept.outside, size(0, 0));
    }

    #[test]
    fn both_folders_go_at_once_and_leave_an_empty_pair() {
        let l = Left::new();
        l.put(l.home.join("site/.env"), "KEY=made-up");
        l.put(l.data.join("ikenga.db"), "x");
        let far = l.tmp.path().join("far");
        l.put(far.join("stays.txt"), "x");
        symlink(&far, l.home.join("link")).unwrap();

        l.places.set_aside(&l.account).unwrap();
        assert!(names(&l.home).is_empty());
        assert_eq!(names(&l.data), ["tmp"]);
        assert!(names(&l.data.join("tmp")).is_empty());
        for dir in [&l.home, &l.data, &l.data.join("tmp"), &l.aside()] {
            let mode = fs::metadata(dir).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o700, "{}", dir.display());
        }
        assert_eq!(names(&l.aside()), ["data-1", "home-1"]);
        assert!(l.aside().join("home-1/site/.env").exists());

        // Cut short and run again: nothing is in the way of anything.
        fs::remove_dir(&l.home).unwrap();
        l.places.set_aside(&l.account).unwrap();
        assert!(names(&l.home).is_empty());
        assert_eq!(names(&l.aside()), ["data-1", "data-2", "home-1"]);

        l.places.empty_aside(&l.account).unwrap();
        assert!(!l.aside().exists());
        assert!(far.join("stays.txt").exists());
        // Nothing left to do is no trouble.
        l.places.empty_aside(&l.account).unwrap();
    }

    #[test]
    fn a_home_from_before_ikenga_is_never_taken_away() {
        let mut l = Left::new();
        let old = l.tmp.path().join("old");
        l.put(old.join("a.txt"), "1");
        l.account.home = old.canonicalize().unwrap();
        l.account.adopted = true;
        assert!(l.kept(&[]).trouble.is_some());
        assert!(l.places.set_aside(&l.account).is_err());
        assert!(old.join("a.txt").exists());
        assert!(!l.aside().exists());
    }
}
