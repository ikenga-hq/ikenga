//! "Always for this project" on a permission request: the one rule that covers
//! exactly what was asked, or why there is none.
//!
//! The rule goes into the person's own file for the project the request came
//! from (`.claude/settings.local.json`), never the one shared through the repo,
//! and never covers a whole tool because the request itself couldn't be written
//! down. Rule syntax: <https://code.claude.com/docs/en/permissions>.
//!
//! - **Bash**: a rule without `*` is one exact command. `*` is always a
//!   wildcard and has no escape, so a command with one gets no rule. Claude Code
//!   checks each part of `a && b` by itself and the files a redirect names by
//!   other rules, so neither can be one rule for what was approved.
//! - **Files**: `Read(//abs/path)`, and `Edit(//abs/path)` for every tool that
//!   changes a file (a `Write(path)` rule matches nothing). Paths are gitignore
//!   patterns, so a name with a pattern character gets no rule.
//! - **WebFetch**: the host is as narrow as a rule goes. The answer says so.
//! - **MCP**: the full tool name. A rule can't name its input.
//!
//! Offering also needs the session to *read* that file. Claude Code reads it at
//! the root of the git repository the session is in (the main checkout, for a
//! worktree), or in the folder it started in where there is no repository.

use std::path::{Component, Path, PathBuf};

use serde::Serialize;
use serde_json::Value;

use crate::db::PaDb;
use crate::server::shared::notifications::routing::project_for_path;
use crate::server::shared::win_path::leads_away;

use super::rules::{check_rule, permission_rules_read_in, RuleFile};
use super::{resolve_scope_root, Vault};

/// Whether Git would leave the person's file out of a commit.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum GitState {
    Ignored,
    NotIgnored,
    NoRepository,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AlwaysOffer {
    pub rule: String,
    /// What it covers beyond this one request, when a rule can't be narrower.
    pub covers: Option<String>,
    pub project_id: String,
    pub project: String,
    /// The file it is saved in.
    pub path: String,
    pub git: GitState,
}

/// An offer, or why Always isn't one. Exactly one is set.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AlwaysAnswer {
    pub offer: Option<AlwaysOffer>,
    pub why: Option<String>,
}

type No = &'static str;

const NO_TEXT: No = "The request didn't say exactly what it would do.";
const PATTERN: No = "Its text has a character that a rule would read as a pattern.";

struct Exact {
    rule: String,
    covers: Option<String>,
}

fn text<'a>(input: Option<&'a Value>, key: &str) -> Result<&'a str, No> {
    input
        .and_then(|i| i.get(key))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or(NO_TEXT)
}

/// Whether the shell would read `command` as one plain command.
fn one_command(command: &str) -> Result<(), No> {
    let mut quote: Option<char> = None;
    let mut chars = command.chars().peekable();
    while let Some(c) = chars.next() {
        match (quote, c) {
            (Some('\''), '\'') | (Some('"'), '"') => quote = None,
            (Some('\''), _) => {}
            // Runs another command, in double quotes too.
            (_, '`') => return Err("It runs a command inside another."),
            (_, '$') if chars.peek() == Some(&'(') => {
                return Err("It runs a command inside another.")
            }
            (Some(_), _) => {}
            (None, '\'' | '"') => quote = Some(c),
            (None, '&' | '|' | ';' | '(' | ')') => {
                return Err("It runs several commands, and a rule covers one.")
            }
            (None, '<' | '>') => {
                return Err("It also reads or writes a file through the shell, which a command rule doesn't cover.")
            }
            _ => {}
        }
    }
    if quote.is_some() {
        return Err("Its quotes don't close.");
    }
    Ok(())
}

fn bash(input: Option<&Value>) -> Result<Exact, No> {
    let command = text(input, "command")?;
    if command.chars().any(char::is_control) {
        return Err("It has several lines, and a rule is one.");
    }
    // `*` is a wildcard; how `\` is read in a rule isn't documented.
    if command.contains(['*', '\\']) || command != command.trim() {
        return Err(PATTERN);
    }
    if input.and_then(|i| i.get("dangerouslyDisableSandbox")) == Some(&Value::Bool(true)) {
        return Err("It asked to run outside the sandbox, which a rule can't limit to once.");
    }
    one_command(command)?;
    Ok(Exact {
        rule: format!("Bash({command})"),
        covers: None,
    })
}

/// Folders and files Claude Code asks about whatever the rules say.
const PROTECTED: &[&str] = &[
    ".git", ".vscode", ".idea", ".husky", ".cargo", ".devcontainer", ".yarn", ".mvn", ".claude",
    ".gitconfig", ".gitmodules", ".bashrc", ".bash_profile", ".bash_login", ".bash_aliases",
    ".bash_logout", ".zshrc", ".zprofile", ".zshenv", ".zlogin", ".zlogout", ".profile", ".envrc",
    ".npmrc", ".yarnrc", ".yarnrc.yml", ".pnp.cjs", ".pnp.loader.mjs", ".pnpmfile.cjs",
    "bunfig.toml", ".bunfig.toml", ".bazelrc", ".bazelversion", ".bazeliskrc",
];

/// `path` with its links followed as far as it exists.
fn resolved(path: &Path) -> Option<PathBuf> {
    path.ancestors().find_map(|a| {
        let real = a.canonicalize().ok()?;
        Some(match path.strip_prefix(a) {
            Ok(rest) if !rest.as_os_str().is_empty() => real.join(rest),
            _ => real,
        })
    })
}

/// `//abs/path`, the form a rule takes. `C:\a` is `//c/a`.
fn rule_path(path: &str) -> Option<String> {
    let b = path.as_bytes();
    if b.len() > 2 && b[0].is_ascii_alphabetic() && b[1] == b':' && matches!(b[2], b'\\' | b'/') {
        let drive = (b[0] as char).to_ascii_lowercase();
        return Some(format!("//{drive}/{}", path[3..].replace('\\', "/")));
    }
    (path.starts_with('/') && !path.starts_with("//")).then(|| format!("/{path}"))
}

fn file(tool: &str, key: &str, input: Option<&Value>, edits: bool) -> Result<Exact, No> {
    let raw = text(input, key)?;
    let written = rule_path(raw).ok_or("It didn't give the file's full path.")?;
    let odd = |c: char| matches!(c, '*' | '?' | '[' | ']' | '\\' | '!' | '#') || c.is_control();
    if written.contains(odd) || written != written.trim() || written.ends_with('/') {
        return Err(PATTERN);
    }
    if written[2..].split('/').any(|p| matches!(p, "" | "." | "..")) {
        return Err("It didn't give the file's plain path.");
    }
    if edits && written.split('/').any(|p| PROTECTED.contains(&p)) {
        return Err("Claude Code always asks before changing this file.");
    }
    let path = Path::new(raw);
    if leads_away(path, path) {
        return Err("The path goes through a link to another computer.");
    }
    if path.is_dir() {
        return Err("It is a folder, and a rule would cover everything in it.");
    }
    // An allow rule must match both the path asked for and where it leads.
    if cfg!(not(windows)) && resolved(path).as_deref() != Some(path) {
        return Err("The path goes through a link, which a rule for it wouldn't match.");
    }
    Ok(Exact {
        rule: format!("{tool}({written})"),
        covers: edits.then(|| "Any change to this file, not only this one.".to_string()),
    })
}

fn web(input: Option<&Value>) -> Result<Exact, No> {
    let url = url::Url::parse(text(input, "url")?).map_err(|_| NO_TEXT)?;
    let host = url.host_str().unwrap_or("").trim_end_matches('.');
    let plain = |c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '-');
    if !matches!(url.scheme(), "http" | "https") || host.is_empty() || !host.chars().all(plain) {
        return Err("Its address has no site name a rule could use.");
    }
    Ok(Exact {
        rule: format!("WebFetch(domain:{host})"),
        covers: Some(format!(
            "Every page on {host}: a rule can't be narrower than the site. Commands in Claude Code's sandbox can reach it too."
        )),
    })
}

fn mcp(tool: &str) -> Result<Exact, No> {
    let parts: Vec<&str> = tool.split("__").collect();
    let named = |p: &str| {
        !p.is_empty()
            && p.chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
    };
    // With more than two `__` the server's name can't be told from the tool's.
    if parts.len() != 3 || !named(parts[1]) || !named(parts[2]) || parts[1].ends_with('_')
        || parts[2].starts_with('_')
    {
        return Err("A rule for this tool could also cover others.");
    }
    Ok(Exact {
        rule: tool.to_string(),
        covers: Some("This one tool, whatever it is asked to do.".to_string()),
    })
}

/// The narrowest rule that lets `tool` do what was asked again.
fn exact_rule(tool: &str, input: Option<&Value>) -> Result<Exact, No> {
    let exact = match tool {
        "Bash" => bash(input),
        "Read" => file("Read", "file_path", input, false),
        "Edit" | "Write" | "MultiEdit" => file("Edit", "file_path", input, true),
        "NotebookEdit" => file("Edit", "notebook_path", input, true),
        "WebFetch" => web(input),
        t if t.starts_with("mcp__") => mcp(t),
        _ => Err("Claude Code has no rule for just this request."),
    }?;
    check_rule(&exact.rule).map_err(|_| "It is too long for a rule.")?;
    Ok(exact)
}

/// The root of the repository `dir` is in: a worktree's is its main checkout.
fn repository_root(dir: &Path) -> Option<PathBuf> {
    let root = dir.ancestors().find(|a| a.join(".git").exists())?;
    let dot_git = root.join(".git");
    if dot_git.is_file() {
        let text = std::fs::read_to_string(&dot_git).ok()?;
        let target = root.join(text.trim().strip_prefix("gitdir:")?.trim());
        let mut up = target.ancestors().skip(1);
        if let (Some(worktrees), Some(git)) = (up.next(), up.next()) {
            if worktrees.ends_with("worktrees") && git.ends_with(".git") {
                return git.parent().map(Path::to_path_buf);
            }
        }
    }
    Some(root.to_path_buf())
}

/// Whether a session working in `cwd` reads `root`'s personal file.
fn session_reads(root: &Path, cwd: &Path, home: &Path) -> bool {
    let real = |p: &Path| p.canonicalize().ok();
    let Some(root) = real(root) else { return false };
    if real(cwd).as_ref() == Some(&root) {
        return true;
    }
    // Windows, no repository, or one at the home folder: the folder the
    // session started in, which a session further down may not share.
    cfg!(not(windows))
        && real(home).as_ref() != Some(&root)
        && repository_root(cwd).and_then(|r| real(&r)) == Some(root)
}

fn no(why: impl Into<String>) -> AlwaysAnswer {
    AlwaysAnswer {
        offer: None,
        why: Some(why.into()),
    }
}

/// What "Always for this project" would save for one request. Writes nothing.
pub(crate) async fn permission_always_offer_in(
    v: &Vault<'_>,
    db: &PaDb,
    tool_name: String,
    tool_input: Option<Value>,
    cwd: Option<String>,
) -> Result<AlwaysAnswer, String> {
    let exact = match exact_rule(&tool_name, tool_input.as_ref()) {
        Ok(e) => e,
        Err(why) => return Ok(no(why)),
    };
    let cwd = cwd.unwrap_or_default();
    let here = Path::new(&cwd);
    let plain = here.is_absolute() && !here.components().any(|c| c == Component::ParentDir);
    let pool = db.ensure_pool().await?;
    let project = match plain {
        true => project_for_path(&pool, &cwd).await,
        false => None,
    };
    let Some((project_id, _)) = project else {
        return Ok(no("The request came from outside your projects."));
    };
    let name = super::get_project(&pool, &project_id)
        .await?
        .map(|p| p.display_name)
        .unwrap_or_else(|| project_id.clone());
    let root = resolve_scope_root(db, &format!("project:{project_id}"))
        .await?
        .ok_or("this project has no folder")?;
    if !session_reads(&root, here, &v.home()?) {
        return Ok(no(format!(
            "This session doesn't read the settings in {name}'s folder."
        )));
    }
    let files = permission_rules_read_in(v, db, Some(project_id.clone())).await?.files;
    let Some(local) = files.into_iter().find(|f| f.file == RuleFile::Local) else {
        return Ok(no("This project has no folder to keep rules in."));
    };
    if let Some(p) = local.problem {
        let at = p.line.map(|l| format!(" (line {l})")).unwrap_or_default();
        return Ok(no(format!("{} can't be read: {}{at}.", local.path, p.message)));
    }
    let git = match crate::server::shared::git::ignores(&root, Path::new(&local.path)).await {
        Ok(Some(true)) => GitState::Ignored,
        Ok(Some(false)) => GitState::NotIgnored,
        Ok(None) => GitState::NoRepository,
        Err(_) => GitState::Unknown,
    };
    Ok(AlwaysAnswer {
        offer: Some(AlwaysOffer {
            rule: exact.rule,
            covers: exact.covers,
            project_id,
            project: name,
            path: local.path,
            git,
        }),
        why: None,
    })
}

#[cfg(test)]
#[path = "always_tests.rs"]
mod tests;
