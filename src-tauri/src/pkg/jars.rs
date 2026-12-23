//! Which folder a package's web pages keep their data in (Linux and Windows).
//!
//! `webjars/<name>/<partition>`. The name is made from the package's id, and a file
//! in the folder says which package it is for: that decides, not the name. A
//! package whose folder's name is taken gets one of its own.

use std::collections::BTreeSet;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use anyhow::{anyhow, Context, Result};
use sha2::{Digest, Sha256};

/// Holds the id. Not a partition's name.
const OWNER: &str = ".package";

/// Every package that is installed, disabled ones too. None until it is known.
#[derive(Default)]
pub struct Folders(Mutex<Option<BTreeSet<String>>>);

/// A partition is one folder, right in the package's: it is written to and deleted.
pub fn check(name: &str) -> Result<()> {
    if name == OWNER
        || name.trim_matches(['.', ' ']).is_empty()
        || name.contains(['/', '\\', ':', '\0'])
    {
        return Err(anyhow!("`{name}` can't be used as the name of a partition"));
    }
    Ok(())
}

fn name_of(pkg: &str) -> String {
    pkg.replace('.', "-")
}

/// No other id leads here: the first kind of name has no dot.
fn own_name_of(pkg: &str) -> String {
    let hash = hex::encode(Sha256::digest(pkg.as_bytes()));
    format!("{}.{}", name_of(pkg), &hash[..16])
}

/// Whose it is. `Some("")`: nobody's, for good.
fn owner(folder: &Path) -> Result<Option<String>> {
    if fs::symlink_metadata(folder).is_ok_and(|m| !m.is_dir()) {
        return Err(anyhow!("{} isn't a folder", folder.display()));
    }
    match fs::read_to_string(folder.join(OWNER)) {
        Ok(id) => Ok(Some(id.trim().to_string())),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e).with_context(|| format!("read whose {} is", folder.display())),
    }
}

fn give(folder: &Path, id: &str) -> Result<()> {
    fs::create_dir_all(folder)
        .and_then(|()| fs::write(folder.join(OWNER), id))
        .with_context(|| format!("write whose {} is", folder.display()))
}

impl Folders {
    /// Add installed packages. The first call says all of them are known.
    pub fn know(&self, ids: impl IntoIterator<Item = String>) {
        let mut known = self.0.lock().unwrap_or_else(|e| e.into_inner());
        known.get_or_insert_default().extend(ids);
    }

    /// One that has just been installed. Nothing, before all are known.
    pub fn add(&self, id: &str) {
        let mut known = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(known) = known.as_mut() {
            known.insert(id.to_string());
        }
    }

    /// Say of each folder from before whose it is, before another package comes. One
    /// that none of those installed can have was a removed package's: nobody's.
    pub fn settle(&self, base: &Path) {
        let known = self.0.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let Some(known) = known else { return };
        for id in &known {
            if base.join("webjars").join(name_of(id)).is_dir() {
                if let Err(e) = self.own(base, id, "default") {
                    log::warn!("[jars] `{id}`: {e:#}");
                }
            }
        }
        if let Err(e) = self.disown_the_rest(base, &known) {
            log::warn!("[jars] {e:#}");
        }
    }

    fn disown_the_rest(&self, base: &Path, known: &BTreeSet<String>) -> Result<()> {
        let _one_at_a_time = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let names: BTreeSet<_> = known.iter().map(|id| name_of(id).to_lowercase()).collect();
        let all = match fs::read_dir(base.join("webjars")) {
            Ok(all) => all,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e).context("list the folders of pages"),
        };
        for folder in all.flatten() {
            let name = folder.file_name().to_string_lossy().into_owned();
            // One with a dot is a package's own, and never from before.
            if !folder.file_type().is_ok_and(|t| t.is_dir())
                || name.contains('.')
                || names.contains(&name.to_lowercase())
            {
                continue;
            }
            // One that can't be read is no reason to leave the others.
            let marked = owner(&folder.path()).and_then(|whose| match whose {
                None => give(&folder.path(), ""),
                Some(_) => Ok(()),
            });
            if let Err(e) = marked {
                log::warn!("[jars] {e:#}");
            }
        }
        Ok(())
    }

    /// The folder of one partition. The package's own is made if there is none.
    pub fn own(&self, base: &Path, pkg: &str, partition: &str) -> Result<PathBuf> {
        check(partition)?;
        let name = name_of(pkg);
        check(&name)?;
        let known = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let jars = base.join("webjars");
        let own = jars.join(own_name_of(pkg));
        if own.exists() {
            match owner(&own)? {
                Some(id) if id == pkg => {}
                None => give(&own, pkg)?,
                Some(_) => return Err(anyhow!("{} is another package's", own.display())),
            }
            return Ok(own.join(partition));
        }
        let first = jars.join(&name);
        match owner(&first)? {
            Some(id) if id == pkg => return Ok(first.join(partition)),
            Some(_) => {}
            None if !first.exists() => {
                give(&first, pkg)?;
                return Ok(first.join(partition));
            }
            // From before there were owners.
            None => {
                let Some(known) = known.as_ref() else {
                    return Err(anyhow!("which packages are installed isn't known"));
                };
                // Not every system tells `A` from `a` in a name.
                let same = |id: &String| {
                    id != pkg && name_of(id).to_lowercase() == name.to_lowercase()
                };
                if !known.iter().any(same) {
                    give(&first, pkg)?;
                    return Ok(first.join(partition));
                }
                give(&first, "")?;
            }
        }
        give(&own, pkg)?;
        Ok(own.join(partition))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: &str = "com.x.y";
    const B: &str = "com.x-y";

    fn known(ids: &[&str]) -> Folders {
        let f = Folders::default();
        f.know(ids.iter().map(|s| s.to_string()));
        f
    }
    /// What there was before folders had owners.
    fn before(base: &Path, pkg: &str) {
        let dir = base.join("webjars").join(name_of(pkg)).join("default");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("cookies"), "sid").unwrap();
    }
    fn signed_in(f: &Folders, base: &Path, pkg: &str) -> bool {
        let dir = f.own(base, pkg, "default").unwrap();
        dir.join("cookies").exists()
    }

    #[test]
    fn a_package_keeps_the_folder_it_had() {
        let dir = tempfile::tempdir().unwrap();
        before(dir.path(), A);
        assert!(signed_in(&known(&[A, "com.z"]), dir.path(), A));
        // Also when one with a name like it is installed after that.
        let both = known(&[A, B]);
        assert!(signed_in(&both, dir.path(), A));
        assert!(!signed_in(&both, dir.path(), B));
        assert!(signed_in(&both, dir.path(), A));
    }

    #[test]
    fn one_that_two_could_have_goes_to_neither_for_good() {
        let dir = tempfile::tempdir().unwrap();
        before(dir.path(), A);
        let both = known(&[A, B]);
        assert!(!signed_in(&both, dir.path(), A));
        assert!(!signed_in(&both, dir.path(), B));
        assert_ne!(
            both.own(dir.path(), A, "default").unwrap(),
            both.own(dir.path(), B, "default").unwrap()
        );
        assert!(!signed_in(&known(&[B]), dir.path(), B), "the other has gone");
        assert!(!signed_in(&known(&["com-x-y"]), dir.path(), "com-x-y"));
    }

    #[test]
    fn it_is_settled_as_ikenga_starts_not_when_another_comes() {
        let dir = tempfile::tempdir().unwrap();
        before(dir.path(), A);
        let f = known(&[A]);
        f.settle(dir.path());
        f.add(B);
        assert!(!signed_in(&f, dir.path(), B));
        assert!(signed_in(&f, dir.path(), A));
        // Settling makes no folder for one that had none.
        let f = known(&["com.none"]);
        f.settle(dir.path());
        assert!(!dir.path().join("webjars/com-none").exists());
    }

    #[test]
    fn what_a_removed_package_left_goes_to_no_one() {
        // Another comes, or the same one comes back.
        for next in [B, A] {
            let dir = tempfile::tempdir().unwrap();
            before(dir.path(), A);
            before(dir.path(), "com.z");
            let f = known(&["com.z"]);
            f.settle(dir.path());
            f.add(next);
            assert!(!signed_in(&f, dir.path(), next), "{next}");
            assert!(signed_in(&f, dir.path(), "com.z"));
            // Nor after the next start. What the package has since is its own.
            let own = f.own(dir.path(), next, "default").unwrap();
            fs::create_dir_all(&own).unwrap();
            fs::write(own.join("cookies"), "new").unwrap();
            let f = known(&["com.z", next]);
            f.settle(dir.path());
            assert!(signed_in(&f, dir.path(), next));
        }
    }

    #[test]
    fn one_that_cant_be_read_doesnt_keep_the_others_from_being_marked() {
        let dir = tempfile::tempdir().unwrap();
        let jars = dir.path().join("webjars");
        // Folders come in no order that can be relied on: many, so that some come
        // after one of these wherever they are.
        for n in 0..20 {
            before(dir.path(), &format!("com.gone{n}"));
            fs::create_dir_all(jars.join(format!("com-bad{n}")).join(OWNER)).unwrap();
        }
        known(&["com.z"]).settle(dir.path());
        for n in 0..20 {
            let whose = owner(&jars.join(format!("com-gone{n}"))).unwrap();
            assert_eq!(whose.as_deref(), Some(""), "{n}");
        }
    }

    #[test]
    fn nothing_is_marked_when_the_ids_cant_be_read() {
        let dir = tempfile::tempdir().unwrap();
        before(dir.path(), A);
        Folders::default().settle(dir.path());
        assert_eq!(owner(&dir.path().join("webjars/com-x-y")).unwrap(), None);
        assert!(signed_in(&known(&[A]), dir.path(), A));
    }

    #[test]
    fn the_id_in_the_folder_outlives_the_package() {
        let dir = tempfile::tempdir().unwrap();
        let f = known(&[A]);
        fs::create_dir_all(f.own(dir.path(), A, "default").unwrap()).unwrap();
        before(dir.path(), A);
        // A is gone, B comes, A comes back.
        assert!(!signed_in(&known(&[B]), dir.path(), B));
        assert!(signed_in(&known(&[A, B]), dir.path(), A));
    }

    #[test]
    fn nothing_is_given_away_before_it_is_known_who_is_there() {
        let dir = tempfile::tempdir().unwrap();
        before(dir.path(), A);
        let f = Folders::default();
        f.add(A);
        assert!(f.own(dir.path(), A, "default").is_err());
        // A new one needs no knowing.
        assert!(f.own(dir.path(), "com.new", "default").is_ok());
    }

    #[test]
    fn upper_and_lower_case_count_as_the_same_name() {
        let dir = tempfile::tempdir().unwrap();
        before(dir.path(), A);
        assert!(!signed_in(&known(&[A, "com.X.y"]), dir.path(), A));
    }

    #[test]
    fn a_partition_is_a_folder_in_the_packages() {
        let dir = tempfile::tempdir().unwrap();
        let f = known(&[]);
        let of = |pkg: &str, part: &str| f.own(dir.path(), pkg, part);
        assert_eq!(
            of(A, "me@label.com").unwrap(),
            dir.path().join("webjars/com-x-y/me@label.com")
        );
        for bad in ["", ".", "..", ". .", "../other", "/etc", "a/b", "a\\b", "C:", "a\0b", OWNER] {
            assert!(of(A, bad).is_err(), "{bad:?}");
        }
        assert!(of("a/../b", "default").is_err());
    }
}
