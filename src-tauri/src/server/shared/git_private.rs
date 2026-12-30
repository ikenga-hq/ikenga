//! Where git's private folders are on Windows, and how they go.
//!
//! One look at a repository needs links to 257 of its folders, and a link takes longer to make
//! there. Where they lead never changes, so they are made once for each repository ([`Links`])
//! and each look has one link to all of them.
//!
//! All of it is in one folder of this process, with a file in it that nobody else can open while
//! the process is there. An Ikenga that was ended hard leaves its folder; the next one knows it
//! by that file and deletes it, without following a link.

use std::io;
use std::os::windows::fs::OpenOptionsExt as _;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const PREFIX: &str = "ikenga-git-";
const HELD: &str = "in-use";
/// Between making the folder and holding it.
const YOUNG: Duration = Duration::from_secs(60);
/// Repositories whose links are kept.
const KEEP: usize = 16;

struct Home {
    dir: PathBuf,
    _held: std::fs::File,
    links: Vec<Arc<Links>>,
}

static HOME: Mutex<Option<Home>> = Mutex::new(None);

/// Links to one repository's folders of objects.
pub struct Links {
    of: PathBuf,
    pub dir: PathBuf,
}

impl Drop for Links {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn names() -> impl Iterator<Item = String> {
    (0..=255u8)
        .map(|i| format!("{i:02x}"))
        .chain(["pack".to_string()])
}

impl Links {
    fn make(home: &Path, objects: &Path) -> io::Result<Links> {
        let links = Links {
            of: objects.to_path_buf(),
            dir: home.join(format!("links-{}", uuid::Uuid::new_v4().simple())),
        };
        std::fs::create_dir(&links.dir)?;
        for name in names() {
            super::junction::create(&objects.join(&name), &links.dir.join(name))?;
        }
        Ok(links)
    }

    /// Whatever tidies up the folder for temporary files may have been here.
    fn whole(&self) -> bool {
        std::fs::read_dir(&self.dir).is_ok_and(|d| d.count() == names().count())
    }
}

fn open(temp: &Path) -> io::Result<Home> {
    let dir = temp.join(format!("{PREFIX}{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir(&dir)?;
    let held = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .share_mode(0)
        .open(dir.join(HELD))?;
    Ok(Home {
        dir,
        _held: held,
        links: Vec::new(),
    })
}

fn with<T>(f: impl FnOnce(&mut Home) -> io::Result<T>) -> io::Result<T> {
    let mut home = HOME.lock().unwrap_or_else(|e| e.into_inner());
    if !home.as_ref().is_some_and(|h| h.dir.is_dir()) {
        let temp = std::env::temp_dir();
        *home = Some(open(&temp)?);
        std::thread::spawn(move || clear(&temp, YOUNG));
    }
    f(home.as_mut().expect("made above"))
}

/// A new folder for one look.
pub fn look() -> io::Result<PathBuf> {
    with(|h| {
        let dir = h
            .dir
            .join(format!("look-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir(&dir)?;
        Ok(dir)
    })
}

/// The links to `objects`, a repository's folder of objects.
pub fn links(objects: &Path) -> io::Result<Arc<Links>> {
    with(|h| {
        if let Some(at) = h.links.iter().position(|l| l.of == objects) {
            let had = h.links.remove(at);
            if had.whole() {
                h.links.push(had.clone());
                return Ok(had);
            }
        }
        let new = Arc::new(Links::make(&h.dir, objects)?);
        h.links.push(new.clone());
        if h.links.len() > KEEP {
            // It goes when the last look at it is over.
            h.links.remove(0);
        }
        Ok(new)
    })
}

/// Delete what processes that are gone left in `temp`.
fn clear(temp: &Path, young: Duration) {
    let Ok(all) = std::fs::read_dir(temp) else {
        return;
    };
    for e in all.flatten() {
        let ours = e.file_name().to_string_lossy().starts_with(PREFIX);
        // A link of that name isn't one of these.
        if !ours || !e.file_type().is_ok_and(|t| t.is_dir()) {
            continue;
        }
        let gone = match std::fs::remove_file(e.path().join(HELD)) {
            Ok(()) => true,
            Err(why) if why.kind() == io::ErrorKind::NotFound => e
                .metadata()
                .and_then(|m| m.modified())
                .is_ok_and(|m| m.elapsed().is_ok_and(|a| a >= young)),
            // Someone holds it.
            Err(_) => false,
        };
        if gone {
            // `remove_dir_all` takes a link away, never what is behind it.
            if let Err(why) = std::fs::remove_dir_all(e.path()) {
                log::warn!("[git] couldn't delete {}: {why}", e.path().display());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_what_nobody_holds_is_cleared_and_nothing_behind_a_link() {
        let tmp = tempfile::tempdir().unwrap();
        let temp = tmp.path().canonicalize().unwrap();
        let objects = temp.join("objects");
        std::fs::create_dir_all(objects.join("ab")).unwrap();
        std::fs::write(objects.join("ab/precious"), "x").unwrap();

        let alive = open(&temp).unwrap();
        let ended = open(&temp).unwrap();
        for h in [&alive, &ended] {
            std::mem::forget(Links::make(&h.dir, &objects).unwrap());
        }
        let left = ended.dir.clone();
        drop(ended);
        // One that was only just made, and other people's.
        let new = temp.join(format!("{PREFIX}new"));
        let other = temp.join("ikenga-other");
        std::fs::create_dir(&new).unwrap();
        std::fs::create_dir(&other).unwrap();
        let link = temp.join(format!("{PREFIX}link"));
        super::super::junction::create(&objects, &link).unwrap();

        clear(&temp, YOUNG);
        assert!(!left.exists(), "left by one that is gone");
        assert!(alive.dir.join(HELD).exists() && new.exists() && other.exists());
        assert!(std::fs::symlink_metadata(&link).is_ok());
        assert!(objects.join("ab/precious").exists());

        clear(&temp, Duration::ZERO);
        assert!(!new.exists() && alive.dir.exists());
    }

    #[test]
    fn links_are_made_once_and_again_when_some_are_missing() {
        let tmp = tempfile::tempdir().unwrap();
        let objects = tmp.path().canonicalize().unwrap().join("objects");
        std::fs::create_dir_all(objects.join("pack")).unwrap();
        let first = links(&objects).unwrap();
        assert!(first.whole());
        assert_eq!(links(&objects).unwrap().dir, first.dir);
        std::fs::remove_dir(first.dir.join("00")).unwrap();
        let second = links(&objects).unwrap();
        assert!(second.whole() && second.dir != first.dir);
        let dir = first.dir.clone();
        drop(first);
        assert!(!dir.exists() && objects.join("pack").exists());
    }
}
