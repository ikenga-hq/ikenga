//! A commit by someone the project is shared with.
//!
//! It is on the owner's computer, under the owner's account, and a member can
//! write files there. So nothing the project or a person has set up may start:
//! no hook, no filter, no signing, no editor, no monitor. The commit is put
//! together from what is ticked with git's own basic commands, none of which
//! runs a program, in the sandbox that reads no configuration; only the branch
//! is moved in the repository itself, with everything of it turned off.
//!
//! It carries the name the member gives it, never the owner's, and an e-mail
//! address only if they give one.

use super::commit::{check, is_live, known, persons_git, real_git, MESSAGE_MAX};
use super::read::{is_oid, Repo};
use super::write::IndexLock;
use super::*;

/// Who a commit says made it.
#[derive(Debug, Clone, Deserialize)]
pub struct Author {
    pub name: String,
    #[serde(default)]
    pub email: String,
}

const NAME_MAX: usize = 200;

/// The name and address as they are written, or why they can't be.
fn plain(author: &Author) -> Result<Author, Fail> {
    let (name, email) = (author.name.trim(), author.email.trim());
    let bad =
        |s: &str| s.len() > NAME_MAX || s.contains(['<', '>']) || s.chars().any(char::is_control);
    if !name.chars().any(char::is_alphanumeric) {
        return Err(refuse("author", "Say what name the commit carries."));
    }
    if bad(name) {
        return Err(refuse("author", "That name can’t be used."));
    }
    let at_one_place = email.split('@').filter(|p| !p.is_empty()).count() == 2;
    if !email.is_empty() && (bad(email) || !at_one_place || email.contains(char::is_whitespace)) {
        return Err(refuse(
            "author",
            "That isn’t an e-mail address. You can leave it empty.",
        ));
    }
    Ok(Author {
        name: name.into(),
        email: email.into(),
    })
}

/// As two names or addresses are compared: letter case and spaces don't count.
fn squashed(s: &str) -> String {
    s.chars()
        .filter(|c| !c.is_whitespace())
        .collect::<String>()
        .to_lowercase()
}

/// Refuse the owner's own name or address, as they are set for git here.
async fn not_the_owner(place: &Place, author: &Author) -> Result<(), Fail> {
    let mut spec = persons_git(&place.root);
    // Reading a setting starts nothing.
    spec.args([
        "config",
        "-z",
        "--get-regexp",
        r"^(user|author|committer)\.(name|email)$",
    ]);
    let out = super::super::git::run_fed(spec, None, 64 * 1024, 15).await?;
    let set = String::from_utf8_lossy(&out.stdout).into_owned();
    let mine = [squashed(&author.name), squashed(&author.email)];
    let theirs = set
        .split('\0')
        .filter_map(|e| e.split_once('\n'))
        .map(|(_, v)| squashed(v))
        .filter(|v| !v.is_empty());
    for v in theirs {
        if mine.contains(&v) {
            return Err(refuse(
                "author",
                "That is the owner’s name or address. Use your own.",
            ));
        }
    }
    Ok(())
}

/// Commit what is ticked, for the member `id`.
pub async fn commit(
    place: &Place,
    req: &commit::CommitRequest,
    author: &Author,
    id: &str,
) -> Result<Reply, String> {
    let r = commit_inner(place, req, author, id).await;
    settle(place, r).await
}

async fn commit_inner(
    place: &Place,
    req: &commit::CommitRequest,
    author: &Author,
    id: &str,
) -> Result<Reply, Fail> {
    let _one = hold(&place.root).await;
    if is_live(&place.root) {
        return Err(refuse("busy", "A commit is already running."));
    }
    let message = req.message.trim();
    if message.is_empty() {
        return Err(refuse("message", "Write a message first."));
    }
    if message.contains('\0') || message.len() > MESSAGE_MAX {
        return Err(refuse("message", "That message can’t be used. Shorten it."));
    }
    let author = plain(author)?;
    not_the_owner(place, &author).await?;

    let git_dir = Repo::need(place).await?.git_dir.clone();
    may_commit(place)?;
    // Held to the end: this takes a moment, and nothing slow runs in it.
    let _lock = IndexLock::take(&git_dir)?;
    let (repo, mut snap) = Repo::look(place).await?;
    // The owner's own git identity isn't used, so it needn't be set.
    snap.identity = true;
    let files = check(&snap, req)?;
    let paths: Vec<Vec<u8>> = req
        .files
        .iter()
        .map(|f| f.path.clone().into_bytes())
        .collect();
    if let Some(p) = repo.filtered(paths.iter()).await?.into_iter().next() {
        let p = String::from_utf8_lossy(&p).into_owned();
        return Err(refuse_path(
            "filter",
            &p,
            format!("Git stores {p} through another program (such as Git LFS). Only the owner can commit it."),
        ));
    }

    let tree = repo.tree_of(&repo.index_path()).await?;
    let mut args = vec!["commit-tree", tree.as_str()];
    if let Some(p) = &snap.head {
        args.extend(["-p", p]);
    }
    let oid = repo
        .commit_tree(&args, format!("{message}\n"), &author)
        .await?;
    if !is_oid(&oid) {
        return Err(Fail::Error("git made no commit".into()));
    }
    let at = format!("refs/heads/{}", snap.branch.as_deref().unwrap_or_default());
    let why = format!("commit: {}", message.lines().next().unwrap_or_default());
    // Only from what the person saw: 40 zeros is "no such branch yet".
    let zeros = "0".repeat(oid.len());
    let from = snap.head.as_deref().unwrap_or(&zeros);
    real_git(
        &place.root,
        &git_dir,
        &["update-ref", "-m", &why, &at, &oid, from],
    )
    .await?
    .ok_or_else(|| {
        refuse(
            "moved",
            "Something changed since you looked. Nothing was committed.",
        )
    })?;

    Ok(Reply {
        committed: Some(known(&place.root, id, message, files, oid)),
        ..Default::default()
    })
}
