//! One file as an earlier version had it: over the file, or beside it.
//!
//! Over it: the file as it is now is copied first, one of the [`copies`] with
//! `why: "restored"`. Nothing is written unless that copy is there and the file
//! still says what the person was shown. Putting that copy back is the undo. None
//! of it touches the index, so what is ticked in Changes stays ticked, and a
//! saved copy can be put back without git.

use super::copies::{Before, FileCopy, Kept};
use super::history::Which;
use super::read::{is_oid, Found, Repo};
use super::*;
use crate::server::shared::save_text::{self, Saved};

pub const WHY: &str = "restored";
/// The largest version that is put back. It is held in memory whole.
const MAX: u64 = 64 * 1024 * 1024;

/// Make `path` say what the version did. `from` is what the file was called
/// then; `expect` is the print of what is on disk ([`save_text::print`]), or
/// [`save_text::NOTHING`].
pub async fn restore(
    place: &Place,
    path: &str,
    from: &str,
    which: &Which,
    expect: &str,
) -> Result<Reply, String> {
    let r = restore_inner(place, path, from, which, expect).await;
    settle(place, r).await
}

async fn restore_inner(
    place: &Place,
    path: &str,
    from: &str,
    which: &Which,
    expect: &str,
) -> Result<Reply, Fail> {
    let at = disk::inside(&place.root, path)?;
    (place.check)(&at)?;
    may_write(place)?;
    let _one = hold(&place.root).await;
    write::not_while_committing(place)?;
    let bytes = bytes_of(place, path, from, which).await?;
    if save_text::print(&bytes) == expect {
        return Err(refuse_path("same", path, "The file already says that."));
    }
    let who = match last_by(place, path).await {
        Ok(Some(l)) => vec![l.who],
        _ => vec![],
    };
    let (p, path, expect) = (place.clone(), path.to_string(), expect.to_string());
    blocking(move || {
        let fail = |e: std::io::Error| Fail::Error(format!("{path}: {e}"));
        let changed = || {
            refuse_path(
                "changed",
                &path,
                format!("{path} changed since. Nothing was written."),
            )
        };
        let (node, _) = disk::read(&at, 0).map_err(fail)?;
        let mut copy = match node {
            disk::Node::Missing => None,
            disk::Node::File { .. } => {
                let before = Before {
                    path: path.clone(),
                    disk: Some((at.clone(), node)),
                    index: (0, String::new()),
                    staged: None,
                };
                Some(
                    copies::save(&p, WHY, who, vec![before]).map_err(|e| match e {
                        e if e == copies::CHANGED => changed(),
                        e => Fail::Error(e),
                    })?,
                )
            }
            _ => {
                return Err(refuse_path(
                    "link",
                    &path,
                    format!("{path} is a link or a folder now, so nothing was written over it."),
                ))
            }
        };
        let done = (|| {
            let kept = match &copy {
                Some(c) => sha_of(&c.files[0]).unwrap_or_default(),
                None => save_text::NOTHING,
            };
            if kept != expect {
                return Err(changed());
            }
            if let Some(c) = &mut copy {
                // What the undo has to find. Said before it is true: a copy that
                // can't be sealed must not be left behind a changed file.
                if let Some((_, Kept::File { sha, size, .. })) = &mut c.files[0].disk {
                    *sha = save_text::print(&bytes);
                    *size = bytes.len() as u64;
                }
                copies::seal(&p, c)?;
            } else if let Some(folder) = at.parent() {
                std::fs::create_dir_all(folder).map_err(fail)?;
            }
            match save_text::save(&at, &bytes, &expect).map_err(fail)? {
                Saved::Saved { .. } => Ok(()),
                Saved::Changed | Saved::Missing => Err(changed()),
            }
        })();
        match done {
            Ok(()) => Ok(Reply {
                copy: copy.map(|c| c.id),
                ..Default::default()
            }),
            Err(e) => {
                // A refusal wrote nothing. After an error that isn't certain, so
                // the copy stays.
                if let (Fail::Refused(_), Some(c)) = (&e, &copy) {
                    copies::discard(&p, &c.id);
                }
                Err(e)
            }
        }
    })
    .await?
}

fn sha_of(f: &FileCopy) -> Option<&str> {
    match &f.disk {
        Some((Kept::File { sha, .. }, _)) => Some(sha),
        _ => None,
    }
}

/// Put back what [`restore`] replaced, if the file is still as that left it.
pub(super) async fn undo(place: &Place, id: &str) -> Result<Reply, Fail> {
    may_write(place)?;
    let _one = hold(&place.root).await;
    write::not_while_committing(place)?;
    let (mut copy, _) = copies::load(place, id)?;
    if copy.restored_at.is_some() {
        return Err(refuse("gone", "That copy was already put back."));
    }
    let [FileCopy {
        path,
        disk: Some((_, Kept::File { sha: left, .. })),
        ..
    }] = copy.files.as_slice()
    else {
        return Err(Fail::Error("the saved copy is damaged".into()));
    };
    let (path, left) = (path.clone(), left.clone());
    let at = disk::inside(&place.root, &path)?;
    (place.check)(&at)?;
    let bytes = copies::contents_of(place, id, &path).await?;
    let saved = blocking(move || save_text::save(&at, &bytes, &left))
        .await?
        .map_err(|e| format!("put {path} back: {e}"))?;
    if !matches!(saved, Saved::Saved { .. }) {
        return Err(refuse_path(
            "changed",
            &copy.files[0].path,
            format!(
                "{} changed since. The copy is still saved.",
                copy.files[0].path
            ),
        ));
    }
    copy.restored_at = Some(now_ms());
    copies::seal(place, &copy)?;
    Ok(Reply::default())
}

/// Write the version as the new file `name`, beside `path`, and answer where it
/// is in the project. "already exists" when that name is taken.
pub async fn beside(
    place: &Place,
    path: &str,
    from: &str,
    which: &Which,
    name: &str,
) -> Result<String, String> {
    let words = |e: Fail| match e {
        Fail::Refused(r) => r.message,
        Fail::Error(e) => e,
    };
    if name.is_empty() || name.contains(|c: char| matches!(c, '/' | '\\' | ':') || c.is_control()) {
        return Err("that can't be a file name".into());
    }
    let rel = match path.rsplit_once('/') {
        Some((folder, _)) => format!("{folder}/{name}"),
        None => name.to_string(),
    };
    let to = disk::inside(&place.root, &rel)?;
    (place.check)(&to)?;
    may_write(place).map_err(words)?;
    let _one = hold(&place.root).await;
    let bytes = bytes_of(place, path, from, which)
        .await
        .map_err(words)?;
    blocking(move || {
        let fail = |e: std::io::Error| format!("{rel}: {e}");
        if let Some(folder) = to.parent() {
            std::fs::create_dir_all(folder).map_err(fail)?;
        }
        match save_text::save(&to, &bytes, save_text::NOTHING).map_err(fail)? {
            Saved::Saved { .. } => Ok(rel),
            _ => Err(format!("already exists: {rel}")),
        }
    })
    .await?
}

async fn bytes_of(place: &Place, path: &str, from: &str, which: &Which) -> Result<Vec<u8>, Fail> {
    let was = disk::inside(&place.root, from)?;
    (place.check)(&was)?;
    let oid = match which {
        Which::Copy { id } => return Ok(copies::contents_of(place, id, from).await?),
        Which::Text { text } => return Ok(text.clone().into_bytes()),
        Which::Commit { oid, .. } if is_oid(oid) => oid,
        Which::Commit { .. } => return Err(Fail::Error("not a commit".into())),
    };
    let Found::Repo(repo) = Repo::open(place).await? else {
        return Err(refuse("gone", "There is no repository here any more."));
    };
    let Some(b) = history::blob_at(&repo, oid, from).await? else {
        return Err(refuse("gone", "There was no such file in that version."));
    };
    if !b.is_file {
        return Err(refuse("link", "It was a link then, not a file."));
    }
    if b.size > MAX {
        return Err(refuse(
            "large",
            "That version is too large to put back here.",
        ));
    }
    // No filter runs here, so it would be the stand-in git keeps, not the file.
    let names = [path.as_bytes().to_vec()];
    if !repo.filtered(names.iter()).await?.is_empty() {
        return Err(refuse(
            "filter",
            "Git stores this file through another program (such as Git LFS), so Ikenga can’t bring that version back.",
        ));
    }
    Ok(repo.checked_out(&b.oid, path).await?)
}
