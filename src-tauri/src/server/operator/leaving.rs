//! What goes from the server when somebody's access has ended
//! (`access::people`): the keys and AI sign-ins that are theirs alone, so
//! that nobody inherits them, and the "on" of their scheduled agents.
//!
//! Root does this inside folders that person could write to until a moment
//! ago, so every step is made from a held folder and one name in it
//! ([`super::safe_fs`]). A link in the way, or a second name for the same
//! file, is never followed: that part isn't done, and says so. Only the names
//! listed here are ever touched.
//!
//! It runs once their processes were seen to stop, and can run again.

use std::ffi::OsStr;
use std::io::{self, Read, Write};
use std::os::fd::AsRawFd;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use zeroize::Zeroizing;

use super::accounts::Account;
use super::safe_fs::{chmod_fd, chown_fd, Dir, Kind};
use super::OperatorRoot;
use crate::executor::t1_account_env as given;
use crate::secrets::principal_store::{ENVELOPE_FILENAME, SECRETS_DIR, VALUES_FILENAME};

/// Where an AI engine keeps a sign-in, from the home folder. The paths are
/// `server::shared::known`'s; what is only settings there isn't here.
const SIGN_INS: &[(&str, &str)] = &[
    ("Claude", ".claude/.credentials.json"),
    ("Codex", ".codex/auth.json"),
    ("Gemini", ".gemini/oauth_creds.json"),
    ("Gemini", ".config/gemini/credentials.json"),
    ("OpenCode", ".local/share/opencode/auth.json"),
    ("OpenCode", ".opencode/auth.json"),
];

/// Their scheduled agents (`server::shared::agent_ops`), from the home folder.
const AGENTS: &str = ".atelier/skill-agent-ops/jobs.json";
/// What the app shows beside one that was switched off here.
const WHY_OFF: &str = "Switched off when access to this server ended";
/// Larger files are left alone, and reported.
const MAX_BYTES: u64 = 16 * 1024 * 1024;

/// Who has to own the folders this works in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Owners {
    /// Root the folder with the given keys, the person their home.
    Checked,
    /// Tests have neither.
    #[cfg(test)]
    Any,
}

/// Where a person's things are on this server.
#[derive(Debug, Clone)]
pub struct Places {
    pub root: OperatorRoot,
    /// The keys whoever runs the server gave each account
    /// (`executor::t1_account_env`).
    pub given_keys: PathBuf,
    pub owners: Owners,
}

/// What was removed: how many, and of which engines. Never a value.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Removed {
    pub saved_keys: u64,
    pub given_keys: u64,
    pub sign_ins: Vec<String>,
}

impl Removed {
    pub fn is_empty(&self) -> bool {
        *self == Self::default()
    }

    /// With what an earlier try removed.
    pub fn and(mut self, more: Removed) -> Self {
        self.saved_keys += more.saved_keys;
        self.given_keys += more.given_keys;
        for s in more.sign_ins {
            if !self.sign_ins.contains(&s) {
                self.sign_ins.push(s);
            }
        }
        self
    }
}

/// What one try came to.
#[derive(Debug)]
pub struct Cleared {
    /// Also when not everything could be.
    pub removed: Removed,
    /// Empty: none of their keys or sign-ins is left.
    pub keys_left: Vec<String>,
    /// How many scheduled agents were switched off by this.
    pub agents: io::Result<u64>,
}

pub(super) fn refuse(why: &str) -> io::Error {
    io::Error::other(why.to_string())
}

/// The folder `path` under `from`; `None` when there is none.
fn folder(from: &Dir, path: &[&str]) -> io::Result<Option<Dir>> {
    let mut at: Option<Dir> = None;
    for name in path {
        let dir = at.as_ref().unwrap_or(from);
        let name = OsStr::new(name);
        match dir.try_stat_at(name)?.map(|s| s.kind) {
            None | Some(Kind::File | Kind::Other) => return Ok(None),
            Some(Kind::Symlink) => return Err(refuse("a folder on the way is a link")),
            Some(Kind::Dir) => at = Some(dir.open_dir(name)?),
        }
    }
    Ok(at)
}

/// `path` as its folders and its name.
fn split(path: &str) -> (Vec<&str>, &OsStr) {
    let mut parts: Vec<&str> = path.split('/').collect();
    let name = parts.pop().unwrap_or_default();
    (parts, OsStr::new(name))
}

/// An ordinary file with this one name; `false` when there is nothing.
fn is_plain(dir: &Dir, name: &OsStr) -> io::Result<bool> {
    match dir.try_stat_at(name)? {
        None => Ok(false),
        Some(s) if s.kind == Kind::File && s.nlink == 1 => Ok(true),
        Some(s) if s.kind == Kind::File => Err(refuse("the file has another name as well")),
        Some(_) => Err(refuse("it isn't an ordinary file")),
    }
}

/// Remove one file. `false`: there was none.
fn remove(dir: &Dir, name: &OsStr) -> io::Result<bool> {
    let there = is_plain(dir, name)?;
    if there {
        dir.unlink(name)?;
    }
    Ok(there)
}

fn read(dir: &Dir, name: &OsStr) -> io::Result<Zeroizing<Vec<u8>>> {
    let (file, stat) = dir.open_file(name)?;
    if stat.kind != Kind::File {
        return Err(refuse("it isn't an ordinary file"));
    }
    let mut bytes = Zeroizing::new(Vec::new());
    file.take(MAX_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err(refuse("it is too large"));
    }
    Ok(bytes)
}

impl Places {
    /// Take away what is theirs alone, and switch their agents off. Blocking.
    pub fn clear(&self, account: &Account) -> Cleared {
        let mut removed = Removed::default();
        let mut keys_left = Vec::new();
        match self.saved_keys(account) {
            Ok(n) => removed.saved_keys = n,
            Err(e) => keys_left.push(format!("saved keys: {e}")),
        }
        match self.given_keys(account) {
            Ok(n) => removed.given_keys = n,
            Err(e) => keys_left.push(format!("keys given to the account: {e}")),
        }
        let home = match self.home(account) {
            Ok(Some(home)) => home,
            Ok(None) => {
                return Cleared {
                    removed,
                    keys_left,
                    agents: Ok(0),
                }
            }
            Err(e) => {
                keys_left.push(format!("home folder: {e}"));
                return Cleared {
                    removed,
                    keys_left,
                    agents: Err(e),
                };
            }
        };
        for (engine, path) in SIGN_INS {
            let (folders, name) = split(path);
            let gone = folder(&home, &folders).and_then(|dir| match dir {
                Some(dir) => remove(&dir, name),
                None => Ok(false),
            });
            match gone {
                Ok(true) if !removed.sign_ins.iter().any(|s| s == engine) => {
                    removed.sign_ins.push(engine.to_string())
                }
                Ok(_) => {}
                Err(e) => keys_left.push(format!("~/{path}: {e}")),
            }
        }
        Cleared {
            removed,
            keys_left,
            agents: switch_off(&home),
        }
    }

    pub(super) fn own_folder(&self, account: &Account, path: &[&str]) -> io::Result<Option<Dir>> {
        let principals = std::fs::canonicalize(self.root.principals_dir())?;
        let id = account.principal_id.to_string();
        let path: Vec<&str> = std::iter::once(id.as_str())
            .chain(path.iter().copied())
            .collect();
        folder(&Dir::open_no_symlinks(&principals)?, &path)
    }

    pub(super) fn home(&self, account: &Account) -> io::Result<Option<Dir>> {
        let home = if account.home == self.root.principal_home(account.principal_id) {
            self.own_folder(account, &["home"])?
        } else {
            // An account from before the server had accounts keeps its home.
            match Dir::open_no_symlinks(&account.home) {
                Ok(dir) => Some(dir),
                Err(e) if e.kind() == io::ErrorKind::NotFound => None,
                Err(e) => return Err(e),
            }
        };
        if let (Some(dir), Owners::Checked) = (&home, self.owners) {
            if dir.stat()?.uid != account.unix_uid {
                return Err(refuse("it belongs to somebody else"));
            }
        }
        Ok(home)
    }

    /// What they saved in Ikenga: the sealed values, then the key to them.
    /// That order leaves something the next try can finish.
    fn saved_keys(&self, account: &Account) -> io::Result<u64> {
        let Some(dir) = self.own_folder(account, &["data", SECRETS_DIR])? else {
            return Ok(0);
        };
        let values = OsStr::new(VALUES_FILENAME);
        let count = if is_plain(&dir, values)? {
            read(&dir, values)
                .ok()
                .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
                .and_then(|v| v["entries"].as_object().map(|e| e.len() as u64))
                .unwrap_or(0)
        } else {
            0
        };
        for name in [VALUES_FILENAME, ENVELOPE_FILENAME] {
            // `secrets::index::write_atomic`'s, if it was cut short.
            remove(&dir, OsStr::new(&format!("{name}.tmp")))?;
            remove(&dir, OsStr::new(name))?;
        }
        Ok(count)
    }

    /// The names in `/etc/ikenga/secrets/<account>.env`, never a value.
    /// Blocking.
    pub fn given_names(&self, account: &Account) -> io::Result<Vec<String>> {
        let Some((dir, file)) = self.given_file(account)? else {
            return Ok(Vec::new());
        };
        given::parse(&read(&dir, OsStr::new(&file))?)
            .map(|p| p.names())
            .map_err(|_| refuse("the file can't be read as a list of keys"))
    }

    fn given_keys(&self, account: &Account) -> io::Result<u64> {
        let Some((dir, file)) = self.given_file(account)? else {
            return Ok(0);
        };
        let file = OsStr::new(&file);
        let count = read(&dir, file)
            .ok()
            .and_then(|b| given::parse(&b).ok())
            .map_or(0, |p| p.vars.len() as u64);
        remove(&dir, file)?;
        Ok(count)
    }

    /// `/etc/ikenga/secrets/<account>.env`: its folder and its name.
    fn given_file(&self, account: &Account) -> io::Result<Option<(Dir, String)>> {
        if !given::is_plain_component(&account.unix_name) {
            return Err(refuse("the account's name can't be a file name"));
        }
        let (Some(parent), Some(name)) = (self.given_keys.parent(), self.given_keys.file_name())
        else {
            return Err(refuse("there is no folder for them"));
        };
        let parent = match std::fs::canonicalize(parent) {
            Ok(p) => p,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e),
        };
        let parent = Dir::open_no_symlinks(&parent)?;
        if parent.try_stat_at(name)?.is_none() {
            return Ok(None);
        }
        let dir = parent.open_dir(name)?;
        let stat = dir.stat()?;
        if self.owners == Owners::Checked && (stat.uid != 0 || stat.mode & 0o022 != 0) {
            return Err(refuse("the folder isn't root's alone"));
        }
        let file = format!("{}.env", account.unix_name);
        if !is_plain(&dir, OsStr::new(&file))? {
            return Ok(None);
        }
        Ok(Some((dir, file)))
    }
}

/// Every scheduled agent that is on is switched off, and stays in the list.
fn switch_off(home: &Dir) -> io::Result<u64> {
    let (folders, name) = split(AGENTS);
    let Some(dir) = folder(home, &folders)? else {
        return Ok(0);
    };
    if !is_plain(&dir, name)? {
        return Ok(0);
    }
    let stat = dir.stat_at(name)?;
    let mut root: Value = serde_json::from_slice(&read(&dir, name)?)
        .map_err(|_| refuse("the list of scheduled agents can't be read"))?;
    let jobs = match &mut root {
        Value::Array(jobs) => jobs,
        Value::Object(o) => o
            .get_mut("jobs")
            .and_then(Value::as_array_mut)
            .ok_or_else(|| refuse("the list of scheduled agents can't be read"))?,
        _ => return Err(refuse("the list of scheduled agents can't be read")),
    };
    let mut count = 0;
    for job in jobs.iter_mut().filter_map(Value::as_object_mut) {
        // Without a plain `false` it runs.
        if job.get("enabled") != Some(&Value::Bool(false)) {
            job.insert("enabled".into(), false.into());
            job.insert("_disabledReason".into(), WHY_OFF.into());
            count += 1;
        }
    }
    if count == 0 {
        return Ok(0);
    }
    let mut text = serde_json::to_vec_pretty(&root)?;
    text.push(b'\n');
    let new = OsStr::new(".jobs.json.ended");
    remove(&dir, new)?;
    let mut file = dir.create_file(new, 0o600)?;
    let done = file
        .write_all(&text)
        .and_then(|()| chmod_fd(file.as_raw_fd(), stat.mode & 0o777))
        .and_then(|()| chown_fd(file.as_raw_fd(), stat.uid, stat.gid))
        .and_then(|()| file.sync_all())
        .and_then(|()| dir.rename(new, &dir, name));
    if let Err(e) = done {
        let _ = dir.unlink(new);
        return Err(e);
    }
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::{symlink, MetadataExt, PermissionsExt};
    use std::path::Path;

    use crate::executor::PrincipalId;
    use crate::server::operator::test_support::temp_root;
    use crate::server::shared::known::{AuthCheck, KNOWN_AGENTS};

    struct Desk {
        tmp: tempfile::TempDir,
        places: Places,
        account: Account,
        home: PathBuf,
        secrets: PathBuf,
    }

    impl Desk {
        fn new() -> Self {
            let (tmp, root) = temp_root();
            let id = PrincipalId::new_v7();
            let home = root.principal_home(id);
            let secrets = root.principal_data(id).join(SECRETS_DIR);
            let given_keys = tmp.path().join("given");
            for dir in [&home, &secrets, &given_keys] {
                fs::create_dir_all(dir).unwrap();
            }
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
                given_keys,
                owners: Owners::Any,
            };
            Self {
                tmp,
                places,
                account,
                home,
                secrets,
            }
        }

        fn put(&self, path: impl AsRef<Path>, text: &str) -> PathBuf {
            let path = self.home.join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, text).unwrap();
            path
        }

        fn clear(&self) -> Cleared {
            self.places.clear(&self.account)
        }

        fn jobs(&self) -> Value {
            serde_json::from_slice(&fs::read(self.home.join(AGENTS)).unwrap()).unwrap()
        }
    }

    /// Every file under `dir`, with what is in it.
    fn everything(dir: &Path) -> Vec<(PathBuf, Vec<u8>)> {
        let mut out = Vec::new();
        for e in fs::read_dir(dir).unwrap().flatten() {
            if e.file_type().unwrap().is_dir() {
                out.extend(everything(&e.path()));
            } else {
                out.push((e.path(), fs::read(e.path()).unwrap_or_default()));
            }
        }
        out.sort();
        out
    }

    #[test]
    fn the_sign_ins_are_paths_the_app_knows() {
        fn paths(check: &AuthCheck, out: &mut Vec<&'static str>) {
            match check {
                AuthCheck::FilePresent { paths } => out.extend(paths.iter()),
                AuthCheck::Any { checks } | AuthCheck::FirstConclusive { checks } => {
                    checks.iter().for_each(|c| paths(c, out))
                }
                _ => {}
            }
        }
        let mut known = Vec::new();
        for agent in KNOWN_AGENTS {
            if let Some(check) = &agent.auth_check {
                paths(check, &mut known);
            }
        }
        for (engine, path) in SIGN_INS {
            assert!(known.contains(&format!("~/{path}").as_str()), "{engine}");
        }
        // The rest are settings.
        let settings = known
            .iter()
            .filter(|k| !SIGN_INS.iter().any(|(_, p)| k[2..] == **p));
        for path in settings {
            assert!(
                path.contains("config") || path.contains("opencode.json"),
                "{path}"
            );
        }
    }

    #[test]
    fn their_keys_and_sign_ins_go_and_nothing_else_does() {
        let d = Desk::new();
        for (_, path) in SIGN_INS {
            d.put(path, "made-up");
        }
        let kept = [
            d.put(".claude/settings.json", "{}"),
            d.put(".claude/projects/site/talk.jsonl", "hello"),
            d.put(".codex/config.toml", "x = 1"),
            d.put(".config/opencode/opencode.json", "{}"),
            d.put("site/auth.json", "a file of the project"),
            d.put("site/.env", "THEIRS=1"),
        ];
        fs::write(
            d.secrets.join(VALUES_FILENAME),
            r#"{"version":1,"principal":"p","entries":{"A":"x","B":"y"}}"#,
        )
        .unwrap();
        fs::write(d.secrets.join(ENVELOPE_FILENAME), "{}").unwrap();
        fs::write(d.secrets.join("notes"), "not a key").unwrap();
        let given = &d.places.given_keys;
        fs::write(given.join("ik-tobi.env"), "ONE=1\nTWO=2\nTHREE=3\n").unwrap();
        fs::write(given.join("ik-tobias.env"), "ONE=1\n").unwrap();

        let names = d.places.given_names(&d.account).unwrap();
        assert_eq!(names, ["ONE", "TWO", "THREE"]);
        let done = d.clear();
        assert_eq!(d.places.given_names(&d.account).unwrap().len(), 0);
        assert_eq!(done.keys_left, Vec::<String>::new());
        assert_eq!(done.agents.unwrap(), 0);
        let removed = Removed {
            saved_keys: 2,
            given_keys: 3,
            sign_ins: ["Claude", "Codex", "Gemini", "OpenCode"]
                .map(String::from)
                .into(),
        };
        assert_eq!(done.removed, removed);
        for (_, path) in SIGN_INS {
            assert!(!d.home.join(path).exists(), "{path}");
        }
        for path in kept {
            assert!(path.exists(), "{}", path.display());
        }
        assert_eq!(everything(&d.secrets).len(), 1);
        assert!(!given.join("ik-tobi.env").exists());
        assert!(given.join("ik-tobias.env").exists());

        // Again: nothing left to do, and nothing wrong.
        let again = d.clear();
        assert!(again.removed.is_empty() && again.keys_left.is_empty());
        assert_eq!(removed.clone().and(again.removed), removed);
    }

    #[test]
    fn a_link_is_never_followed_and_is_reported() {
        let d = Desk::new();
        let away = d.tmp.path().join("away");
        fs::create_dir(&away).unwrap();
        for name in ["auth.json", ".credentials.json", "jobs.json", "ik-x.env"] {
            fs::write(away.join(name), r#"[{"id":"a"}]"#).unwrap();
        }
        let before = everything(&away);
        symlink(&away, d.home.join(".codex")).unwrap();
        fs::create_dir(d.home.join(".claude")).unwrap();
        symlink(
            away.join(".credentials.json"),
            d.home.join(".claude/.credentials.json"),
        )
        .unwrap();
        fs::create_dir(d.home.join(".atelier")).unwrap();
        symlink(&away, d.home.join(".atelier/skill-agent-ops")).unwrap();
        symlink(
            away.join("ik-x.env"),
            d.places.given_keys.join("ik-tobi.env"),
        )
        .unwrap();
        fs::remove_dir(&d.secrets).unwrap();
        symlink(&away, &d.secrets).unwrap();
        let ours = d.put(".gemini/oauth_creds.json", "made-up");

        let done = d.clear();
        assert_eq!(done.keys_left.len(), 4, "{:?}", done.keys_left);
        assert!(done.agents.is_err());
        // The rest of them went all the same.
        assert_eq!(done.removed.sign_ins, ["Gemini"]);
        assert!(!ours.exists());
        assert_eq!(everything(&away), before);

        // Their whole home as a link.
        fs::rename(&d.home, d.tmp.path().join("moved")).unwrap();
        fs::write(away.join(".credentials.json"), "x").unwrap();
        symlink(&away, &d.home).unwrap();
        let done = d.clear();
        assert!(done.agents.is_err());
        assert!(done.keys_left.iter().any(|w| w.starts_with("home folder")));
        assert!(away.join("auth.json").exists());
    }

    #[test]
    fn a_file_with_a_second_name_is_left_and_reported() {
        let d = Desk::new();
        let file = d.put(".codex/auth.json", "made-up");
        fs::hard_link(&file, d.tmp.path().join("copy")).unwrap();
        let done = d.clear();
        assert_eq!(done.keys_left.len(), 1);
        assert!(done.removed.is_empty() && file.exists());
    }

    #[test]
    fn the_folder_of_given_keys_has_to_be_roots() {
        let mut d = Desk::new();
        let file = d.places.given_keys.join("ik-tobi.env");
        fs::write(&file, "ONE=1\n").unwrap();
        fs::set_permissions(&d.places.given_keys, fs::Permissions::from_mode(0o777)).unwrap();
        d.places.owners = Owners::Checked;
        assert!(d.places.given_keys(&d.account).is_err());
        assert!(file.exists());
        // And the home theirs.
        assert!(d.places.home(&d.account).is_err());
    }

    #[test]
    fn scheduled_agents_are_switched_off_and_kept() {
        let d = Desk::new();
        for (text, wrapped) in [
            (
                r#"[{"id":"a","command":"go"},{"id":"b","enabled":true},{"id":"c","enabled":false}]"#,
                false,
            ),
            (
                r#"{"v":2,"jobs":[{"id":"a","command":"go"},{"id":"b","enabled":"yes"},{"id":"c","enabled":false}]}"#,
                true,
            ),
        ] {
            let path = d.put(AGENTS, text);
            fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
            assert_eq!(d.clear().agents.unwrap(), 2);
            let after = d.jobs();
            let jobs = if wrapped { &after["jobs"] } else { &after };
            for (i, why) in [(0, true), (1, true), (2, false)] {
                assert_eq!(jobs[i]["enabled"], false);
                assert_eq!(jobs[i]["_disabledReason"].is_string(), why);
            }
            assert_eq!(jobs[0]["command"], "go");
            assert_eq!(fs::metadata(&path).unwrap().mode() & 0o777, 0o640);
            assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);
            assert_eq!(d.clear().agents.unwrap(), 0);
        }
        for bad in ["", "{", "{}", "7"] {
            d.put(AGENTS, bad);
            assert!(d.clear().agents.is_err(), "{bad}");
            assert_eq!(fs::read_to_string(d.home.join(AGENTS)).unwrap(), bad);
        }
    }
}
