//! The page that was in use, kept before "Use this version" in the studio gives
//! its name to another one. Needs no git.
//!
//! It is one of the [`copies`], with `why: "swapped"`: listed, counted and deleted
//! like them. What differs is the way back. The page's name now belongs to other
//! contents, so it comes back beside it as a new file and never over one;
//! [`super::write::restore`] refuses these.

use super::copies::{Before, Kept, SavedCopy};
use super::*;

pub const WHY: &str = "swapped";

/// Copy the page `path` as it is on disk now. When this fails nothing may be
/// swapped.
pub async fn keep(place: &Place, path: &str) -> Result<String, String> {
    let _one = hold(&place.root).await;
    let at = disk::inside(&place.root, path)?;
    (place.check)(&at)?;
    let (p, path) = (place.clone(), path.to_string());
    blocking(move || {
        let fail = |e: std::io::Error| format!("the copy could not be saved: {e}");
        let (node, _) = disk::read(&at, 0).map_err(fail)?;
        if !matches!(node, disk::Node::File { .. }) {
            return Err(format!(
                "the copy could not be saved: `{path}` is not a file"
            ));
        }
        let before = Before {
            path,
            disk: Some((at, node)),
            index: (0, String::new()),
            staged: None,
        };
        copies::save(&p, WHY, vec![], vec![before]).map(|c| c.id)
    })
    .await?
}

/// Put the copy `id` back as `name`, beside where the page was. Fails with
/// "already exists" when that name is taken. The copy stays.
pub async fn put_back(place: &Place, id: &str, name: &str) -> Result<String, String> {
    if name.is_empty()
        || name.starts_with('.')
        || name.contains(|c: char| matches!(c, '/' | '\\' | ':') || c.is_control())
    {
        return Err("that can't be a file name".into());
    }
    let _one = hold(&place.root).await;
    let (copy, dir) = copies::load(place, id).map_err(|e| match e {
        Fail::Refused(r) => r.message,
        Fail::Error(e) => e,
    })?;
    let (path, blob, sha) = of_a_page(&copy).ok_or("that copy is not of a page")?;
    let rel = match path.rsplit_once('/') {
        Some((folder, _)) => format!("{folder}/{name}"),
        None => name.to_string(),
    };
    let to = disk::inside(&place.root, &rel)?;
    (place.check)(&to)?;
    let from = dir.join(blob);
    blocking(move || {
        let fail = |e: std::io::Error| format!("it could not be put back: {e}");
        // Whole before it has its name.
        let ready = to.with_file_name(format!(".{}.back", uuid::Uuid::new_v4().simple()));
        let done = (|| {
            if disk::copy_out(&from, &ready).map_err(fail)? != sha {
                return Err("the saved copy is damaged".to_string());
            }
            #[cfg(unix)]
            {
                // The copy was private; the page is an ordinary file.
                use std::os::unix::fs::PermissionsExt as _;
                std::fs::set_permissions(&ready, std::fs::Permissions::from_mode(0o644))
                    .map_err(fail)?;
            }
            crate::server::shared::rename_new::rename_new(&ready, &to).map_err(|e| match e.kind() {
                std::io::ErrorKind::AlreadyExists => format!("already exists: {rel}"),
                _ => fail(e),
            })
        })();
        if done.is_err() {
            let _ = std::fs::remove_file(&ready);
        }
        done.map(|()| rel)
    })
    .await?
}

fn of_a_page(copy: &SavedCopy) -> Option<(&str, &str, String)> {
    let [f] = copy.files.as_slice() else {
        return None;
    };
    match &f.disk {
        Some((Kept::File { sha, blob, .. }, _)) if copy.why == WHY => {
            Some((&f.path, blob.as_deref()?, sha.clone()))
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    /// A folder without git.
    fn folder() -> (tempfile::TempDir, Place) {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().canonicalize().unwrap();
        let root = base.join("site");
        std::fs::create_dir_all(root.join("pages")).unwrap();
        std::fs::write(root.join("pages/a.html"), "old").unwrap();
        std::fs::write(root.join("a.html"), "another page").unwrap();
        let place = Place {
            root,
            data: base.join("data"),
            check: Arc::new(|_| Ok(())),
            db: None,
        };
        (tmp, place)
    }
    const PAGE: &str = "pages/a.html";

    #[tokio::test]
    async fn it_holds_the_old_page_whatever_is_written_afterwards() {
        let (_t, p) = folder();
        let id = keep(&p, PAGE).await.unwrap();
        // The swap, then an agent.
        std::fs::write(p.root.join(PAGE), "the agent's").unwrap();
        std::fs::write(p.root.join("pages/a-v2.html"), "taken").unwrap();

        let taken = put_back(&p, &id, "a-v2.html").await.unwrap_err();
        assert!(taken.contains("already exists"), "{taken}");
        assert_eq!(
            put_back(&p, &id, "a-v3.html").await.unwrap(),
            "pages/a-v3.html"
        );
        let read = |f: &str| std::fs::read_to_string(p.root.join("pages").join(f)).unwrap();
        assert_eq!(
            [read("a.html"), read("a-v2.html"), read("a-v3.html")],
            ["the agent's", "taken", "old"]
        );
        // Nothing else is left in the folder, and the copy is still there.
        assert_eq!(std::fs::read_dir(p.root.join("pages")).unwrap().count(), 3);
        let rows = copies::list(&p).await.unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(
            (rows[0].why.as_str(), rows[0].files.clone()),
            (WHY, vec![PAGE.to_string()])
        );
    }

    /// It names one page, not every page with that file name.
    #[tokio::test]
    async fn each_copy_says_which_page_it_is_of() {
        let (_t, p) = folder();
        keep(&p, PAGE).await.unwrap();
        keep(&p, "a.html").await.unwrap();
        let own = Place {
            root: p.root.join("pages"),
            ..p.clone()
        };
        assert!(copies::list(&own).await.unwrap().is_empty());
        let mut of: Vec<_> = copies::list(&p).await.unwrap();
        of.sort_by_key(|r| r.files.clone());
        assert_eq!(of[0].files, ["a.html"]);
        assert_eq!(of[1].files, [PAGE]);
    }

    #[tokio::test]
    async fn a_copy_that_cannot_be_made_or_read_says_so_and_leaves_nothing() {
        let (_t, p) = folder();
        for bad in ["pages", "pages/none.html", "../x", ""] {
            assert!(keep(&p, bad).await.is_err(), "{bad:?}");
        }
        // No room for it: its place is a file.
        std::fs::write(&p.data, "").unwrap();
        let e = keep(&p, PAGE).await.unwrap_err();
        assert!(e.contains("could not be saved"), "{e}");
        std::fs::remove_file(&p.data).unwrap();

        let refuse = Place {
            check: Arc::new(|_| Err("not yours".into())),
            ..p.clone()
        };
        assert_eq!(keep(&refuse, PAGE).await.unwrap_err(), "not yours");
        let id = keep(&p, PAGE).await.unwrap();
        assert_eq!(
            put_back(&refuse, &id, "b.html").await.unwrap_err(),
            "not yours"
        );
        for bad in ["", "../b.html", "x/b.html", ".b.html", "a\\b.html"] {
            assert!(put_back(&p, &id, bad).await.is_err(), "{bad:?}");
        }
        let blob: PathBuf = copies::load(&p, &id).map_err(|_| ()).unwrap().1.join("0");
        std::fs::write(blob, "tampered").unwrap();
        let e = put_back(&p, &id, "b.html").await.unwrap_err();
        assert!(e.contains("damaged"), "{e}");
        assert_eq!(std::fs::read_dir(p.root.join("pages")).unwrap().count(), 1);
    }

    #[tokio::test]
    async fn the_changes_tab_cannot_write_it_over_the_page() {
        let (_t, p) = folder();
        let id = keep(&p, PAGE).await.unwrap();
        std::fs::write(p.root.join(PAGE), "new").unwrap();
        let r = write::restore(&p, &id).await.unwrap();
        assert_eq!(r.refused.unwrap().code, "swapped");
        assert_eq!(std::fs::read_to_string(p.root.join(PAGE)).unwrap(), "new");
    }
}
