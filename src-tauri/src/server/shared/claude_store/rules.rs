//! Claude Code's permission rules: what never asks (`permissions.allow`) and
//! what is always refused (`permissions.deny`), read from and changed in the
//! settings files Claude Code itself reads.
//!
//! Three files, each named by who its rules reach:
//!   - `user`   → `~/.claude/settings.json`: every project, only you;
//!   - `shared` → `<root>/.claude/settings.json`: this project, and everyone
//!     who has the repo;
//!   - `local`  → `<root>/.claude/settings.local.json`: this project, only you.
//!
//! **An edit changes the rule and nothing else.** [`super::merge`] rewrites a
//! file from its parsed value, which keeps every key but not their order or
//! layout. These files are read by people and reviewed in diffs, so a rule is
//! spliced into the *text*: every other byte (key order, indentation, line
//! endings, an odd number format) stays. The result is parsed again and
//! compared with the original value plus the one change before anything is
//! written; if they differ, nothing is.
//!
//! **A file that can't be read is reported, never replaced.** Invalid JSON,
//! or a `permissions` that isn't what Claude Code expects, comes back with its
//! line on that file's entry, and every edit to it is refused.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::db::PaDb;

use super::merge::{hook_path_in, write_text, HookFile};
use super::{resolve_scope_root, Vault};

/// Which settings file a rule is in (see the module doc).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RuleFile {
    User,
    Shared,
    Local,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RuleList {
    /// Never asks.
    Allow,
    /// Always refused.
    Deny,
}

impl RuleList {
    fn key(self) -> &'static str {
        match self {
            RuleList::Allow => "allow",
            RuleList::Deny => "deny",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RuleOp {
    Add,
    Remove,
}

/// Why a file's rules can't be read or changed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RuleFileProblem {
    pub message: String,
    /// 1-based, when the problem is at one place.
    pub line: Option<usize>,
    pub column: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RuleFileView {
    pub file: RuleFile,
    pub path: String,
    pub exists: bool,
    /// Set when the file can't be read; `allow` and `deny` are then unknown,
    /// not empty.
    pub problem: Option<RuleFileProblem>,
    pub allow: Vec<String>,
    pub deny: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RulesView {
    /// `user` first, then `shared` and `local` when the project has a folder.
    pub files: Vec<RuleFileView>,
}

// ─── the text ────────────────────────────────────────────────────────────────
//
// A scanner over JSON already known to be valid (serde_json parsed it), so it
// only has to find where values start and end.

fn skip_ws(b: &[u8], mut i: usize) -> usize {
    while i < b.len() && matches!(b[i], b' ' | b'\t' | b'\n' | b'\r') {
        i += 1;
    }
    i
}

/// `b[i]` is `"`. The index after the closing quote.
fn string_end(b: &[u8], i: usize) -> usize {
    let mut j = i + 1;
    while j < b.len() && b[j] != b'"' {
        j += if b[j] == b'\\' { 2 } else { 1 };
    }
    j + 1
}

/// The index after the value starting at `i`.
fn value_end(b: &[u8], i: usize) -> usize {
    match b.get(i) {
        Some(b'"') => string_end(b, i),
        Some(b'{') | Some(b'[') => {
            let mut depth = 0usize;
            let mut j = i;
            while j < b.len() {
                match b[j] {
                    b'"' => {
                        j = string_end(b, j);
                        continue;
                    }
                    b'{' | b'[' => depth += 1,
                    b'}' | b']' => {
                        depth -= 1;
                        if depth == 0 {
                            return j + 1;
                        }
                    }
                    _ => {}
                }
                j += 1;
            }
            b.len()
        }
        _ => {
            let mut j = i;
            while j < b.len() && !matches!(b[j], b',' | b'}' | b']' | b' ' | b'\t' | b'\n' | b'\r')
            {
                j += 1;
            }
            j
        }
    }
}

type Span = (usize, usize);

/// The items of the array or object opening at `open`: each element's span, or
/// each member's (from its key to the end of its value) with its value's span.
fn items(b: &[u8], open: usize) -> Vec<(Span, Span)> {
    let object = b[open] == b'{';
    let mut out = Vec::new();
    let mut i = skip_ws(b, open + 1);
    while i < b.len() && !matches!(b[i], b'}' | b']') {
        let start = i;
        let value = if object {
            let colon = skip_ws(b, string_end(b, i));
            skip_ws(b, colon + 1)
        } else {
            i
        };
        let end = value_end(b, value);
        out.push(((start, end), (value, end)));
        i = skip_ws(b, end);
        if b.get(i) == Some(&b',') {
            i = skip_ws(b, i + 1);
        }
    }
    out
}

/// Where the value of `key` starts in the object opening at `open`. The last
/// one when a key repeats, as JSON readers take it.
fn member(text: &str, open: usize, key: &str) -> Option<usize> {
    let b = text.as_bytes();
    items(b, open)
        .into_iter()
        .rev()
        .find(|((start, _), _)| {
            serde_json::from_str::<String>(&text[*start..string_end(b, *start)])
                .is_ok_and(|k| k == key)
        })
        .map(|(_, (value, _))| value)
}

/// How the file is laid out, so an addition looks like the rest of it.
struct Layout {
    newline: &'static str,
    unit: String,
    /// The whole document is on one line.
    flat: bool,
}

impl Layout {
    fn of(text: &str) -> Self {
        let unit = text
            .lines()
            .skip(1)
            .find_map(|l| {
                let ws: String = l.chars().take_while(|c| matches!(c, ' ' | '\t')).collect();
                (!ws.is_empty() && ws.len() < l.trim_end().len()).then_some(ws)
            })
            .unwrap_or_else(|| "  ".to_string());
        Layout {
            newline: if text.contains("\r\n") { "\r\n" } else { "\n" },
            unit,
            flat: !text.trim().contains('\n'),
        }
    }

    /// The indentation of the line `at` is on.
    fn indent_at(text: &str, at: usize) -> String {
        let line = text[..at].rfind('\n').map_or(0, |i| i + 1);
        text[line..]
            .chars()
            .take_while(|c| matches!(c, ' ' | '\t'))
            .collect()
    }

    /// `value` written at `indent`, in this file's layout.
    fn write(&self, value: &Value, indent: &str) -> String {
        if self.flat {
            return value.to_string();
        }
        let inner = format!("{indent}{}", self.unit);
        let (open, close, parts): (_, _, Vec<String>) = match value {
            Value::Array(a) if !a.is_empty() => {
                ('[', ']', a.iter().map(|v| self.write(v, &inner)).collect())
            }
            Value::Object(o) if !o.is_empty() => (
                '{',
                '}',
                o.iter()
                    .map(|(k, v)| format!("{}: {}", json!(k), self.write(v, &inner)))
                    .collect(),
            ),
            other => return other.to_string(),
        };
        let nl = self.newline;
        let body = parts.join(&format!(",{nl}{inner}"));
        format!("{open}{nl}{inner}{body}{nl}{indent}{close}")
    }

    /// `text` with `item` added at the end of the container opening at `open`.
    /// `item` writes itself at the indentation it is given.
    fn append(&self, text: &str, open: usize, item: &dyn Fn(&str) -> String) -> String {
        let b = text.as_bytes();
        let existing = items(b, open);
        let Some(((last_start, last_end), _)) = existing.last().copied() else {
            // An empty container: open it up.
            let end = value_end(b, open);
            let (l, r) = (&text[..=open], &text[end - 1..]);
            if self.flat {
                return format!("{l}{}{r}", item(""));
            }
            let outer = Self::indent_at(text, open);
            let inner = format!("{outer}{}", self.unit);
            let nl = self.newline;
            return format!("{l}{nl}{inner}{}{nl}{outer}{r}", item(&inner));
        };
        // The gap before the first item is how this container separates them.
        let gap = &text[open + 1..existing[0].0 .0];
        let (gap, indent) = if gap.contains('\n') {
            (gap.to_string(), Self::indent_at(text, last_start))
        } else {
            (" ".to_string(), Self::indent_at(text, open))
        };
        format!("{},{gap}{}{}", &text[..last_end], item(&indent), &text[last_end..])
    }
}

/// `text` without the array items at `gone`. The array opens at `open`.
fn without(text: &str, open: usize, gone: &dyn Fn(&str) -> bool) -> String {
    let b = text.as_bytes();
    let spans: Vec<Span> = items(b, open).into_iter().map(|(s, _)| s).collect();
    let keep: Vec<bool> = spans.iter().map(|(s, e)| !gone(&text[*s..*e])).collect();
    if keep.iter().all(|k| !k) {
        let end = value_end(b, open);
        return format!("{}{}", &text[..=open], &text[end - 1..]);
    }
    let mut out = text.to_string();
    // From the back, so earlier spans stay right.
    for i in (0..spans.len()).rev().filter(|i| !keep[*i]) {
        // Take the comma on the side that has a kept neighbour.
        let (from, to) = if keep[i + 1..].iter().any(|k| *k) {
            (spans[i].0, spans[i + 1].0)
        } else {
            (spans[i - 1].1, spans[i].1)
        };
        out.replace_range(from..to, "");
    }
    out
}

// ─── one file ────────────────────────────────────────────────────────────────

fn problem(message: impl Into<String>) -> RuleFileProblem {
    RuleFileProblem {
        message: message.into(),
        line: None,
        column: None,
    }
}

const BOM: char = '\u{feff}';

/// The document in `text`. Empty is an empty document, as Claude Code reads it.
fn parse(text: &str) -> Result<Map<String, Value>, RuleFileProblem> {
    let text = text.trim_start_matches(BOM);
    if text.trim().is_empty() {
        return Ok(Map::new());
    }
    match serde_json::from_str::<Value>(text) {
        Ok(Value::Object(m)) => Ok(m),
        Ok(_) => Err(problem("The file isn't a settings document: it must be { … }")),
        Err(e) => Err(RuleFileProblem {
            // serde_json ends its message with the place, which `line` carries.
            message: e.to_string().split(" at line ").next().unwrap_or("").to_string(),
            line: Some(e.line()),
            column: Some(e.column()),
        }),
    }
}

/// The rules in one list, or why it isn't one.
fn list(doc: &Map<String, Value>, which: RuleList) -> Result<Vec<String>, RuleFileProblem> {
    let permissions = match doc.get("permissions") {
        None => return Ok(Vec::new()),
        Some(Value::Object(p)) => p,
        Some(_) => return Err(problem("`permissions` isn't a group of settings")),
    };
    let key = which.key();
    match permissions.get(key) {
        None => Ok(Vec::new()),
        Some(Value::Array(rules)) => rules
            .iter()
            .map(|r| {
                r.as_str()
                    .map(str::to_string)
                    .ok_or_else(|| problem(format!("`permissions.{key}` has something that isn't a rule")))
            })
            .collect(),
        Some(_) => Err(problem(format!("`permissions.{key}` isn't a list"))),
    }
}

/// A rule as Claude Code writes one: a tool, or a tool with what it applies to.
pub(super) fn check_rule(rule: &str) -> Result<(), String> {
    let bad = |why: &str| Err(format!("That isn't a rule: {why}"));
    if rule.is_empty() {
        return bad("it's empty");
    }
    if rule.len() > 1000 || rule.chars().any(char::is_control) {
        return bad("it must be one line");
    }
    let (tool, rest) = match rule.find('(') {
        Some(i) => (&rule[..i], Some(&rule[i..])),
        None => (rule, None),
    };
    let tool_ok = tool.starts_with(|c: char| c.is_ascii_alphabetic())
        && tool
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | '*'));
    if !tool_ok {
        return bad("start with a tool, such as Bash or Read");
    }
    match rest {
        Some(r) if !r.ends_with(')') || r.len() < 3 => {
            bad("put what it applies to in brackets, such as Bash(bun test:*)")
        }
        _ => Ok(()),
    }
}

/// `text` with one rule added or removed, or `None` when it already is so.
fn edit_text(
    text: &str,
    which: RuleList,
    op: RuleOp,
    rule: &str,
) -> Result<Option<String>, RuleFileProblem> {
    let doc = parse(text)?;
    let mut rules = list(&doc, which)?;
    let has = rules.iter().any(|r| r == rule);
    match (op, has) {
        (RuleOp::Add, true) | (RuleOp::Remove, false) => return Ok(None),
        (RuleOp::Add, false) => rules.push(rule.to_string()),
        (RuleOp::Remove, true) => rules.retain(|r| r != rule),
    }

    // What the file must mean afterwards.
    let key = which.key();
    let mut want = doc.clone();
    if let Value::Object(p) = want.entry("permissions").or_insert_with(|| json!({})) {
        p.insert(key.to_string(), json!(rules));
    }

    let bom = if text.starts_with(BOM) { BOM.len_utf8() } else { 0 };
    let body = &text[bom..];
    let new = if body.trim().is_empty() {
        format!(
            "{}\n",
            serde_json::to_string_pretty(&want).map_err(|e| problem(e.to_string()))?
        )
    } else {
        let layout = Layout::of(body);
        let root = skip_ws(body.as_bytes(), 0);
        let permissions = member(body, root, "permissions");
        let array = permissions.and_then(|p| member(body, p, key));
        match (op, array, permissions) {
            (RuleOp::Remove, Some(a), _) => without(body, a, &|item| {
                serde_json::from_str::<String>(item).is_ok_and(|r| r == rule)
            }),
            (RuleOp::Add, Some(a), _) => layout.append(body, a, &|_| json!(rule).to_string()),
            (RuleOp::Add, None, Some(p)) => layout.append(body, p, &|indent| {
                format!("{}: {}", json!(key), layout.write(&json!([rule]), indent))
            }),
            (RuleOp::Add, None, None) => layout.append(body, root, &|indent| {
                format!("\"permissions\": {}", layout.write(&json!({ key: [rule] }), indent))
            }),
            (RuleOp::Remove, None, _) => return Ok(None),
        }
    };
    // The guarantee: the one change, and nothing else.
    if parse(&new).ok().as_ref() != Some(&want) {
        return Err(problem(
            "This file is laid out in a way Ikenga can't change safely. Change it by hand",
        ));
    }
    Ok(Some(format!("{}{new}", &text[..bom])))
}

fn view_of(file: RuleFile, path: &Path) -> RuleFileView {
    let mut view = RuleFileView {
        file,
        path: path.to_string_lossy().into_owned(),
        exists: true,
        problem: None,
        allow: Vec::new(),
        deny: Vec::new(),
    };
    let read = std::fs::read_to_string(path);
    let text = match read {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            view.exists = false;
            return view;
        }
        Err(e) => {
            view.problem = Some(problem(e.to_string()));
            return view;
        }
    };
    let rules = parse(&text)
        .and_then(|doc| Ok((list(&doc, RuleList::Allow)?, list(&doc, RuleList::Deny)?)));
    match rules {
        Ok((allow, deny)) => {
            view.allow = allow;
            view.deny = deny;
        }
        Err(p) => view.problem = Some(p),
    }
    view
}

/// Add or remove one rule in the file at `path`.
fn edit_file(path: &Path, which: RuleList, op: RuleOp, rule: &str) -> Result<(), String> {
    let read = || match std::fs::read_to_string(path) {
        Ok(t) => Ok(t),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(e) => Err(format!("Couldn't read {}: {e}", path.display())),
    };
    let before = read()?;
    let after = edit_text(&before, which, op, rule).map_err(|p| {
        let at = p.line.map(|l| format!(" (line {l})")).unwrap_or_default();
        format!("{} wasn't changed. {}{at}.", path.display(), p.message)
    })?;
    let Some(after) = after else { return Ok(()) };
    // Claude Code writes these files too.
    if read()? != before {
        return Err(format!(
            "{} changed while this was being saved. Try again.",
            path.display()
        ));
    }
    write_text(path, &after).map_err(|e| format!("{e:#}"))
}

// ─── the commands' bodies ────────────────────────────────────────────────────

/// The files for `project_id`, in the order they are shown.
async fn paths(
    v: &Vault<'_>,
    db: &PaDb,
    project_id: Option<&str>,
) -> Result<Vec<(RuleFile, PathBuf)>, String> {
    let home = v.home()?;
    let mut out = vec![(RuleFile::User, hook_path_in(&home, HookFile::Shared))];
    let Some(id) = project_id else { return Ok(out) };
    let pool = db.ensure_pool().await?;
    let has_folder = super::get_project(&pool, id)
        .await?
        .ok_or_else(|| format!("no project with id {id:?}"))?
        .root_path
        .is_some();
    if has_folder {
        if let Some(root) = resolve_scope_root(db, &format!("project:{id}")).await? {
            // The home folder as a project: its shared file is the user's own.
            if root != home {
                out.push((RuleFile::Shared, hook_path_in(&root, HookFile::Shared)));
            }
            out.push((RuleFile::Local, hook_path_in(&root, HookFile::Local)));
        }
    }
    Ok(out)
}

/// Every rule that reaches `project_id` (or only your own, without one).
pub(crate) async fn permission_rules_read_in(
    v: &Vault<'_>,
    db: &PaDb,
    project_id: Option<String>,
) -> Result<RulesView, String> {
    let bounds = v.bounds(db).await;
    let files = paths(v, db, project_id.as_deref())
        .await?
        .into_iter()
        .map(|(file, path)| {
            // A file that is a link out of bounds is said, not followed.
            let refused = bounds
                .as_ref()
                .filter(|_| std::fs::symlink_metadata(&path).is_ok())
                .and_then(|b| b.read(&path).err());
            match refused {
                Some(why) => RuleFileView {
                    file,
                    path: path.to_string_lossy().into_owned(),
                    exists: true,
                    problem: Some(problem(why)),
                    allow: Vec::new(),
                    deny: Vec::new(),
                },
                None => view_of(file, &path),
            }
        })
        .collect();
    Ok(RulesView { files })
}

/// Add or remove one rule, then read every file again.
pub(crate) async fn permission_rule_edit_in(
    v: &Vault<'_>,
    db: &PaDb,
    project_id: Option<String>,
    file: RuleFile,
    which: RuleList,
    op: RuleOp,
    rule: String,
) -> Result<RulesView, String> {
    // Removing takes any text: an odd rule someone wrote must be removable.
    let rule = if op == RuleOp::Add {
        let r = rule.trim().to_string();
        check_rule(&r)?;
        r
    } else {
        rule
    };
    let path = paths(v, db, project_id.as_deref())
        .await?
        .into_iter()
        .find(|(f, _)| *f == file)
        .map(|(_, p)| p)
        .ok_or("This project has no folder to keep rules in")?;
    if let Some(b) = v.bounds(db).await {
        b.settings_file(&path)?;
    }
    edit_file(&path, which, op, &rule)?;
    permission_rules_read_in(v, db, project_id).await
}

#[cfg(test)]
#[path = "rules_tests.rs"]
mod tests;
