//! Unsaved text of a page, shown as the saved page would be: the same mount and
//! the same headers, with this text in place of the one file. Shared by the
//! daemon (`server::viewer`) and the desktop (`viewer_server`).
//!
//! The text is a person's own and was never saved, so:
//! - it is only ever in memory, and never in a log or an error;
//! - only who made a draft can change or stop it;
//! - it ends [`LEASE`] after the last time its maker asked for it to stay, and
//!   asking passes every check of making one. So it outlives a closed tab, a
//!   revoked device or an ended share by no more than that. Being looked at
//!   doesn't extend it.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use axum::body::Bytes;

use crate::viewer_guard::MountScope;

/// The page asks every 30 s; a hidden tab may only get to it once a minute.
pub const LEASE: Duration = Duration::from_secs(90);
/// As the studio's own limit (`MAX_BYTES` in `density/loupe.tsx`).
pub const MAX_BYTES: usize = 10 * 1024 * 1024;
const MAX_EACH: usize = 4;
const MAX_ALL: usize = 32;

pub const ENDED: &str = "That preview has ended.";
pub const TOO_LARGE: &str = "This page is over 10 MB, so it can't be previewed before it is saved.";
pub const TOO_MANY: &str = "Too many previews of unsaved pages are open. Close one first.";
pub const NOT_A_PAGE: &str = "Only an HTML page can be previewed before it is saved.";

/// What a draft's address serves.
#[derive(Clone)]
pub struct Draft {
    pub root: PathBuf,
    pub scope: MountScope,
    /// Canonical. Everything else under `root` comes from disk.
    pub file: PathBuf,
    pub text: Bytes,
}

struct Entry {
    draft: Draft,
    maker: String,
    until: Instant,
}

#[derive(Clone)]
pub struct Drafts {
    open: Arc<Mutex<HashMap<String, Entry>>>,
    lease: Duration,
}

impl Default for Drafts {
    fn default() -> Self {
        Self::with_lease(LEASE)
    }
}

fn check(text: &str) -> Result<(), String> {
    if text.len() > MAX_BYTES {
        return Err(TOO_LARGE.to_string());
    }
    Ok(())
}

pub fn is_page(file: &Path) -> bool {
    mime_guess::from_path(file)
        .first()
        .is_some_and(|m| m.essence_str() == "text/html")
}

impl Drafts {
    pub fn with_lease(lease: Duration) -> Self {
        Self {
            open: Default::default(),
            lease,
        }
    }

    /// The open drafts, without those whose time is up.
    fn open(&self) -> MutexGuard<'_, HashMap<String, Entry>> {
        let mut open = self.open.lock().unwrap_or_else(|p| p.into_inner());
        let now = Instant::now();
        open.retain(|_, e| e.until > now);
        open
    }

    /// Let go of the text when its time is up, also if nobody asks again.
    fn end_later(&self) {
        let me = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(me.lease + Duration::from_millis(50)).await;
            drop(me.open());
        });
    }

    /// `root`, `scope` and `file` have passed the checks of a saved page.
    pub fn make(
        &self,
        maker: &str,
        token: String,
        root: PathBuf,
        scope: MountScope,
        file: PathBuf,
        text: String,
    ) -> Result<(), String> {
        check(&text)?;
        if !is_page(&file) {
            return Err(NOT_A_PAGE.to_string());
        }
        let mut open = self.open();
        if open.len() >= MAX_ALL || open.values().filter(|e| e.maker == maker).count() >= MAX_EACH {
            return Err(TOO_MANY.to_string());
        }
        let draft = Draft {
            root,
            scope,
            file,
            text: text.into(),
        };
        open.insert(
            token,
            Entry {
                draft,
                maker: maker.to_string(),
                until: Instant::now() + self.lease,
            },
        );
        drop(open);
        self.end_later();
        Ok(())
    }

    /// Keep a draft of `file` open, with new text if there is any. Somebody
    /// else's is answered as one that has ended.
    pub fn keep(
        &self,
        maker: &str,
        token: &str,
        file: &Path,
        text: Option<String>,
    ) -> Result<(), String> {
        if let Some(text) = &text {
            check(text)?;
        }
        let mut open = self.open();
        let entry = open
            .get_mut(token)
            .filter(|e| e.maker == maker && e.draft.file == file)
            .ok_or(ENDED)?;
        entry.until = Instant::now() + self.lease;
        if let Some(text) = text {
            entry.draft.text = text.into();
        }
        drop(open);
        self.end_later();
        Ok(())
    }

    /// `None`: no draft has this token.
    pub fn stop(&self, maker: &str, token: &str) -> Option<Result<(), String>> {
        let mut open = self.open();
        if open.get(token)?.maker != maker {
            return Some(Err(ENDED.to_string()));
        }
        open.remove(token);
        Some(Ok(()))
    }

    pub fn get(&self, token: &str) -> Option<Draft> {
        self.open().get(token).map(|e| e.draft.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make(d: &Drafts, maker: &str, token: &str, text: &str) -> Result<(), String> {
        d.make(
            maker,
            token.into(),
            "/p".into(),
            MountScope::Tree,
            "/p/a.html".into(),
            text.into(),
        )
    }

    #[tokio::test]
    async fn only_its_maker_changes_or_stops_it() {
        let d = Drafts::default();
        let file = Path::new("/p/a.html");
        make(&d, "ada", "t", "one").unwrap();
        for r in [
            d.keep("bo", "t", file, Some("two".into())),
            d.keep("bo", "t", file, None),
            d.keep("ada", "t", Path::new("/p/b.html"), None),
            d.keep("ada", "nope", file, None),
            d.stop("bo", "t").unwrap(),
        ] {
            assert_eq!(r.unwrap_err(), ENDED);
        }
        assert_eq!(d.get("t").unwrap().text, "one");
        d.keep("ada", "t", file, Some("two".into())).unwrap();
        assert_eq!(d.get("t").unwrap().text, "two");
        d.stop("ada", "t").unwrap().unwrap();
        assert!(d.get("t").is_none() && d.stop("ada", "t").is_none());
    }

    #[tokio::test]
    async fn too_large_too_many_and_not_a_page() {
        let d = Drafts::default();
        let big = "x".repeat(MAX_BYTES + 1);
        assert_eq!(make(&d, "ada", "t", &big).unwrap_err(), TOO_LARGE);
        for i in 0..MAX_EACH {
            make(&d, "ada", &format!("t{i}"), "x").unwrap();
        }
        assert_eq!(make(&d, "ada", "more", "x").unwrap_err(), TOO_MANY);
        make(&d, "bo", "b", "x").unwrap();
        let r = d.keep("ada", "t0", Path::new("/p/a.html"), Some(big));
        assert_eq!(r.unwrap_err(), TOO_LARGE);
        d.stop("ada", "t0");
        make(&d, "ada", "more", "x").unwrap();
        let r = d.make(
            "c",
            "c".into(),
            "/p".into(),
            MountScope::Tree,
            "/p/a.js".into(),
            "x".into(),
        );
        assert_eq!(r.unwrap_err(), NOT_A_PAGE);
    }

    #[tokio::test]
    async fn it_ends_unless_asked_to_stay_and_lets_go_of_the_text() {
        let d = Drafts::with_lease(Duration::from_millis(400));
        make(&d, "ada", "t", "x").unwrap();
        for _ in 0..4 {
            tokio::time::sleep(Duration::from_millis(150)).await;
            d.keep("ada", "t", Path::new("/p/a.html"), None).unwrap();
        }
        // Looking at it doesn't keep it.
        for _ in 0..4 {
            tokio::time::sleep(Duration::from_millis(150)).await;
            d.get("t");
        }
        let r = d.keep("ada", "t", Path::new("/p/a.html"), None);
        assert_eq!(r.unwrap_err(), ENDED);

        make(&d, "ada", "u", "x").unwrap();
        tokio::time::sleep(Duration::from_millis(700)).await;
        assert!(d.open.lock().unwrap().is_empty(), "nobody asked again");
    }
}
