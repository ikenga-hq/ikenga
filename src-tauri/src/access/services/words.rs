//! What a request to GitHub does, in words a person can answer to, and
//! whether Ikenga passes it on at all.
//!
//! Only what is listed here goes any further. Left out on purpose: whatever
//! changes a project itself or who can get into it (its settings, deleting or
//! moving it, protected branches, secrets, hooks, deploy keys, people), and
//! anything that isn't about one project.

use serde_json::Value;

/// What a request asks for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Act {
    /// `owner/name` as it was written. `None`: across everything the key can
    /// see.
    pub repo: Option<String>,
    /// `None`: only looking.
    pub change: Option<Change>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Change {
    /// The kind of change, for "Always for this project".
    pub action: &'static str,
    /// What it does, to follow "wants to".
    pub words: String,
    /// Something is gone afterwards and can't be had back.
    pub deletes: bool,
    /// Nobody sees any of it until another change makes use of it.
    pub quiet: bool,
}

/// What "Always for this project" lets go by, to follow "may always".
pub fn of_action(action: &str) -> &'static str {
    ACTIONS
        .iter()
        .find(|(a, _)| *a == action)
        .map_or("make this change", |(_, w)| w)
}

/// One of [`ACTIONS`], as it is saved.
pub fn known_action(action: &str) -> &'static str {
    ACTIONS
        .iter()
        .find(|(a, _)| *a == action)
        .map_or("unknown", |(a, _)| a)
}

const ACTIONS: &[(&str, &str)] = &[
    ("pull.merge", "merge pull requests"),
    ("pull.open", "open pull requests"),
    ("pull.change", "change, close and reopen pull requests"),
    ("pull.review", "review pull requests"),
    ("comment", "comment"),
    ("comment.delete", "delete comments"),
    ("issue.open", "open issues"),
    ("issue.change", "change, close and reopen issues"),
    ("label", "change labels"),
    ("label.delete", "delete labels"),
    ("file.change", "change files"),
    ("branch.make", "make branches and tags"),
    ("branch.move", "move branches and tags"),
    ("branch.delete", "delete branches and tags"),
    ("branch.merge", "merge branches"),
    ("object", "prepare commits"),
    ("release", "publish and change releases"),
    ("release.delete", "delete releases"),
    ("workflow.run", "start and stop workflows"),
    ("workflow.delete", "delete workflow runs"),
    ("milestone", "change milestones"),
    ("milestone.delete", "delete milestones"),
];

/// What can be looked at in a project, by the first part of the address.
const LOOK_AT: &[&str] = &[
    "assignees",
    "branches",
    "check-runs",
    "check-suites",
    "commits",
    "compare",
    "contents",
    "contributors",
    "events",
    "git",
    "issues",
    "labels",
    "languages",
    "license",
    "milestones",
    "pulls",
    "readme",
    "releases",
    "statuses",
    "tags",
    "topics",
];

const NOT_THIS: &str = "Ikenga doesn't pass this on to GitHub. It does for code, branches, commits, pull requests, \
     issues, releases and workflow runs of a project. GET / on this address lists what you may use.";
const IN_THE_BODY: &str = "Say what to change as JSON in the body, and nothing in the address.";
const ODD: &str = "This address isn't understood.";

/// A name GitHub would give out: nothing that could be read as something
/// else, on the way or there.
fn plain_name(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 100
        && s != "."
        && s != ".."
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
}

/// `owner/name`, or `None` for anything else.
pub fn repo_name(s: &str) -> Option<String> {
    let (owner, name) = s.trim().split_once('/')?;
    (plain_name(owner) && plain_name(name)).then(|| format!("{owner}/{name}"))
}

fn number(s: &str) -> bool {
    !s.is_empty() && s.len() <= 20 && s.bytes().all(|b| b.is_ascii_digit())
}

/// The parts of a path, decoded. `None`: one of them could lead elsewhere.
fn parts(path: &str) -> Option<Vec<String>> {
    let path = path.strip_prefix('/')?;
    path.split('/')
        .map(|raw| {
            let part = percent_encoding::percent_decode_str(raw)
                .decode_utf8()
                .ok()?;
            let odd = part.is_empty()
                || part == "."
                || part == ".."
                || part.contains(['\\', '\0', '%', '?', '#'])
                || part.chars().any(char::is_control)
                || part.split('/').any(|p| p == "." || p == "..");
            (!odd).then(|| part.into_owned())
        })
        .collect()
}

fn query_ok(query: Option<&str>) -> bool {
    query.is_none_or(|q| {
        let low = q.to_ascii_lowercase();
        q.len() <= 2048
            && q.bytes().all(|b| b.is_ascii_graphic())
            && !["access_token", "client_id", "client_secret"]
                .iter()
                .any(|w| low.contains(w))
    })
}

/// Text from a request, short and on one line.
fn said(v: &Value, max: usize) -> String {
    let text = v.as_str().unwrap_or_default();
    let one: String = text
        .chars()
        .map(|c| if c.is_control() || is_unseen(c) { ' ' } else { c })
        .collect();
    let one = one.split_whitespace().collect::<Vec<_>>().join(" ");
    if one.chars().count() <= max {
        one
    } else {
        one.chars().take(max).chain(['…']).collect()
    }
}

/// Characters that change how the ones around them look.
pub fn is_unseen(c: char) -> bool {
    matches!(c, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}' | '\u{61c}')
}

fn quoted(v: &Value) -> String {
    let text = said(v, 80);
    if text.is_empty() {
        String::new()
    } else {
        format!(" “{text}”")
    }
}

/// The body of a change: nothing, or JSON.
pub fn body_of(body: &[u8]) -> Option<Value> {
    if body.iter().all(u8::is_ascii_whitespace) {
        return Some(Value::Null);
    }
    serde_json::from_slice(body).ok().filter(|v: &Value| v.is_object() || v.is_array())
}

/// `Err`: why it isn't passed on.
pub fn read(
    method: &str,
    path: &str,
    query: Option<&str>,
    body: &[u8],
) -> Result<Act, &'static str> {
    if !query_ok(query) || path.len() > 2048 {
        return Err(ODD);
    }
    let parts = parts(path).ok_or(ODD)?;
    let p: Vec<&str> = parts.iter().map(String::as_str).collect();
    if method == "GET" && matches!(p[..], ["search", "issues" | "code" | "repositories" | "commits"])
        || method == "GET" && matches!(p[..], ["user", "repos"])
    {
        return Ok(Act {
            repo: None,
            change: None,
        });
    }
    let ["repos", owner, name, rest @ ..] = &p[..] else {
        return Err(NOT_THIS);
    };
    // As it is in the address, so that nothing in it is hidden by `%`.
    let mut raw = path.trim_start_matches('/').split('/').skip(1);
    if raw.next() != Some(*owner) || raw.next() != Some(*name) {
        return Err(ODD);
    }
    if !plain_name(owner) || !plain_name(name) {
        return Err(ODD);
    }
    let repo = Some(format!("{owner}/{name}"));
    if method == "GET" {
        return look(rest).then_some(Act { repo, change: None }).ok_or(NOT_THIS);
    }
    // What a person reads has to be all there is.
    if query.is_some_and(|q| !q.is_empty()) {
        return Err(IN_THE_BODY);
    }
    let json = body_of(body).ok_or(IN_THE_BODY)?;
    let change = change(method, rest, &json).ok_or(NOT_THIS)?;
    Ok(Act {
        repo,
        change: Some(change),
    })
}

fn look(rest: &[&str]) -> bool {
    match rest {
        [] => true,
        // Who may change a protected branch.
        ["branches", .., last] if last.starts_with("protection") => false,
        ["branches", more @ ..] if more.contains(&"protection") => false,
        // Between projects.
        ["compare", more @ ..] => !more.iter().any(|m| m.contains(':')),
        ["actions", "runs" | "jobs" | "workflows", ..] => true,
        [first, ..] => LOOK_AT.contains(first),
    }
}

fn change(method: &str, rest: &[&str], b: &Value) -> Option<Change> {
    let act = |action, words: String| {
        Some(Change {
            action,
            words,
            deletes: false,
            quiet: false,
        })
    };
    let gone = |action, words: String| {
        Some(Change {
            action,
            words,
            deletes: true,
            quiet: false,
        })
    };
    // Every number has to be one.
    let n = |s: &str| number(s);
    match (method, rest) {
        // ── pull requests ──
        ("POST", ["pulls"]) => act(
            "pull.open",
            format!(
                "open a pull request{} from {} into {}",
                quoted(&b["title"]),
                said(&b["head"], 80),
                said(&b["base"], 80)
            ),
        ),
        ("PATCH", ["pulls", i]) if n(i) => act("pull.change", closed("pull request", i, b)),
        ("PUT", ["pulls", i, "merge"]) if n(i) => act(
            "pull.merge",
            match b["merge_method"].as_str() {
                Some("squash") => format!("merge pull request #{i} as one commit"),
                Some("rebase") => format!("merge pull request #{i} by rebasing"),
                _ => format!("merge pull request #{i}"),
            },
        ),
        ("PUT", ["pulls", i, "update-branch"]) if n(i) => {
            act("pull.change", format!("bring pull request #{i} up to date"))
        }
        ("POST", ["pulls", i, "requested_reviewers"]) if n(i) => {
            act("pull.change", format!("ask for a review of pull request #{i}"))
        }
        ("DELETE", ["pulls", i, "requested_reviewers"]) if n(i) => act(
            "pull.change",
            format!("take back a request to review pull request #{i}"),
        ),
        ("POST", ["pulls", i, "reviews"]) if n(i) => review(i, b),
        ("POST", ["pulls", i, "reviews", r, "events"]) if n(i) && n(r) => review(i, b),
        ("PUT", ["pulls", i, "reviews", r]) if n(i) && n(r) => {
            act("pull.review", format!("change a review of pull request #{i}"))
        }
        ("PUT", ["pulls", i, "reviews", r, "dismissals"]) if n(i) && n(r) => act(
            "pull.change",
            format!("dismiss somebody's review of pull request #{i}"),
        ),
        ("POST", ["pulls", i, "comments"]) if n(i) => {
            act("comment", format!("comment on pull request #{i}{}", quoted(&b["body"])))
        }
        ("POST", ["pulls", i, "comments", c, "replies"]) if n(i) && n(c) => act(
            "comment",
            format!("answer a comment on pull request #{i}{}", quoted(&b["body"])),
        ),
        ("PATCH", ["pulls" | "issues", "comments", c]) if n(c) => {
            act("comment", format!("change a comment to{}", quoted(&b["body"])))
        }
        ("DELETE", ["pulls" | "issues", "comments", c]) if n(c) => {
            gone("comment.delete", "delete a comment".into())
        }
        // ── issues ──
        ("POST", ["issues"]) => act("issue.open", format!("open an issue{}", quoted(&b["title"]))),
        ("PATCH", ["issues", i]) if n(i) => act("issue.change", closed("issue", i, b)),
        ("POST", ["issues", i, "comments"]) if n(i) => {
            act("comment", format!("comment on #{i}{}", quoted(&b["body"])))
        }
        ("POST" | "PUT" | "DELETE", ["issues", i, "labels"]) if n(i) => {
            act("label", format!("change the labels of #{i}"))
        }
        ("DELETE", ["issues", i, "labels", l]) if n(i) => {
            act("label", format!("take the label {l} off #{i}"))
        }
        ("POST" | "DELETE", ["issues", i, "assignees"]) if n(i) => {
            act("issue.change", format!("change who works on #{i}"))
        }
        ("PUT", ["issues", i, "lock"]) if n(i) => {
            act("issue.change", format!("close the conversation on #{i} to comments"))
        }
        ("DELETE", ["issues", i, "lock"]) if n(i) => {
            act("issue.change", format!("open the conversation on #{i} to comments"))
        }
        ("POST", ["labels"]) => act("label", format!("make the label{}", quoted(&b["name"]))),
        ("PATCH", ["labels", l]) => act("label", format!("change the label {l}")),
        ("DELETE", ["labels", l]) => gone("label.delete", format!("delete the label {l}")),
        ("POST", ["milestones"]) => {
            act("milestone", format!("make the milestone{}", quoted(&b["title"])))
        }
        ("PATCH", ["milestones", i]) if n(i) => {
            act("milestone", format!("change milestone {i}"))
        }
        ("DELETE", ["milestones", i]) if n(i) => {
            gone("milestone.delete", format!("delete milestone {i}"))
        }
        // ── code ──
        ("PUT", ["contents", path @ ..]) if !path.is_empty() => {
            let does = if b["sha"].is_string() { "change" } else { "add" };
            act("file.change", format!("{does} the file {} {}", path.join("/"), on(b)))
        }
        // It stays in the history.
        ("DELETE", ["contents", path @ ..]) if !path.is_empty() => {
            act("file.change", format!("delete the file {} {}", path.join("/"), on(b)))
        }
        ("POST", ["git", what @ ("blobs" | "trees" | "commits" | "tags")]) => Some(Change {
            action: "object",
            words: format!(
                "prepare {}",
                match *what {
                    "blobs" => "the contents of a file",
                    "trees" => "a list of files",
                    "commits" => "a commit",
                    _ => "a tag",
                }
            ),
            deletes: false,
            quiet: true,
        }),
        ("POST", ["git", "refs"]) => {
            act("branch.make", format!("make {}", branch(&said(&b["ref"], 120))))
        }
        ("PATCH", ["git", "refs", r @ ..]) if !r.is_empty() => {
            let name = branch(&r.join("/"));
            if b["force"] == true {
                // What only it had is lost.
                gone("branch.move", format!("move {name}, also where commits are lost"))
            } else {
                act("branch.move", format!("add commits to {name}"))
            }
        }
        ("DELETE", ["git", "refs", r @ ..]) if !r.is_empty() => {
            gone("branch.delete", format!("delete {}", branch(&r.join("/"))))
        }
        ("POST", ["merges"]) => act(
            "branch.merge",
            format!("merge {} into {}", said(&b["head"], 80), said(&b["base"], 80)),
        ),
        // ── releases and workflows ──
        ("POST", ["releases"]) => {
            let what = if b["draft"] == true { "prepare" } else { "publish" };
            act("release", format!("{what} the release {}", said(&b["tag_name"], 80)))
        }
        ("PATCH", ["releases", i]) if n(i) => act("release", format!("change release {i}")),
        ("DELETE", ["releases", i]) if n(i) => gone("release.delete", format!("delete release {i}")),
        ("DELETE", ["releases", "assets", i]) if n(i) => {
            gone("release.delete", "delete a file of a release".into())
        }
        ("POST", ["actions", "workflows", w, "dispatches"]) => act(
            "workflow.run",
            format!("start the workflow {w} on {}", said(&b["ref"], 80)),
        ),
        ("POST", ["actions", "runs", i, "rerun" | "rerun-failed-jobs"]) if n(i) => {
            act("workflow.run", format!("run workflow run {i} again"))
        }
        ("POST", ["actions", "jobs", i, "rerun"]) if n(i) => {
            act("workflow.run", format!("run workflow job {i} again"))
        }
        ("POST", ["actions", "runs", i, "cancel"]) if n(i) => {
            act("workflow.run", format!("stop workflow run {i}"))
        }
        ("DELETE", ["actions", "runs", i]) if n(i) => {
            gone("workflow.delete", format!("delete workflow run {i} and its log"))
        }
        _ => None,
    }
}

fn closed(what: &str, i: &str, b: &Value) -> String {
    match b["state"].as_str() {
        Some("closed") => format!("close {what} #{i}"),
        Some("open") => format!("open {what} #{i} again"),
        _ => format!("change {what} #{i}{}", quoted(&b["title"])),
    }
}

fn review(i: &str, b: &Value) -> Option<Change> {
    let words = match b["event"].as_str() {
        Some("APPROVE") => format!("approve pull request #{i}"),
        Some("REQUEST_CHANGES") => format!("ask for changes in pull request #{i}"),
        _ => format!("review pull request #{i}"),
    };
    Some(Change {
        action: "pull.review",
        words,
        deletes: false,
        quiet: false,
    })
}

fn on(b: &Value) -> String {
    match said(&b["branch"], 80) {
        b if b.is_empty() => "on the main branch".into(),
        b => format!("on the branch {b}"),
    }
}

fn branch(r: &str) -> String {
    let r = r.strip_prefix("refs/").unwrap_or(r);
    match (r.strip_prefix("heads/"), r.strip_prefix("tags/")) {
        (Some(b), _) => format!("the branch {b}"),
        (_, Some(t)) => format!("the tag {t}"),
        _ => r.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn act(method: &str, path: &str, body: Value) -> Result<Act, &'static str> {
        let body = match body {
            Value::Null => String::new(),
            body => body.to_string(),
        };
        read(method, path, None, body.as_bytes())
    }

    fn words(method: &str, path: &str, body: Value) -> String {
        let change = act(method, &format!("/repos/o/r{path}"), body);
        change.expect(path).change.expect("a change").words
    }

    #[test]
    fn a_change_is_said_in_words() {
        assert_eq!(
            words("PUT", "/pulls/212/merge", json!({"merge_method": "squash"})),
            "merge pull request #212 as one commit"
        );
        assert_eq!(
            words("POST", "/pulls", json!({"title": "Fix\nit", "head": "fix", "base": "main"})),
            "open a pull request “Fix it” from fix into main"
        );
        assert_eq!(
            words("PATCH", "/issues/3", json!({"state": "closed"})),
            "close issue #3"
        );
        assert_eq!(
            words("DELETE", "/git/refs/heads/feat/x", Value::Null),
            "delete the branch feat/x"
        );
        assert_eq!(
            words("PUT", "/contents/src/a.rs", json!({"branch": "dev"})),
            "add the file src/a.rs on the branch dev"
        );
    }

    #[test]
    fn only_what_is_gone_for_good_counts_as_deleting() {
        let deletes = |m: &str, p: &str, b: Value| {
            act(m, &format!("/repos/o/r{p}"), b).unwrap().change.unwrap().deletes
        };
        assert!(deletes("DELETE", "/issues/comments/5", Value::Null));
        assert!(deletes("DELETE", "/git/refs/heads/x", Value::Null));
        assert!(deletes("PATCH", "/git/refs/heads/x", json!({"force": true})));
        assert!(!deletes("PATCH", "/git/refs/heads/x", json!({})));
        assert!(!deletes("DELETE", "/contents/a", Value::Null));
        assert!(!deletes("DELETE", "/issues/5/labels/bug", Value::Null));
    }

    #[test]
    fn what_changes_the_project_itself_is_not_passed_on() {
        for (method, path) in [
            ("DELETE", "/repos/o/r"),
            ("PATCH", "/repos/o/r"),
            ("POST", "/repos/o/r/transfer"),
            ("PUT", "/repos/o/r/collaborators/eve"),
            ("PUT", "/repos/o/r/actions/secrets/X"),
            ("GET", "/repos/o/r/actions/secrets"),
            ("GET", "/repos/o/r/actions/variables"),
            ("POST", "/repos/o/r/actions/runners/registration-token"),
            ("GET", "/repos/o/r/hooks"),
            ("POST", "/repos/o/r/hooks"),
            ("POST", "/repos/o/r/keys"),
            ("GET", "/repos/o/r/keys"),
            ("GET", "/repos/o/r/branches/main/protection"),
            ("PUT", "/repos/o/r/branches/main/protection"),
            ("GET", "/repos/o/r/branches/main/protection/restrictions"),
            ("POST", "/repos/o/r/statuses/abc"),
            ("POST", "/repos/o/r/forks"),
            ("POST", "/graphql"),
            ("GET", "/user"),
            ("GET", "/user/keys"),
            ("POST", "/user/repos"),
            ("GET", "/orgs/o/members"),
            ("GET", "/"),
            ("PUT", "/repos/o/r/pulls/x/merge"),
        ] {
            assert!(act(method, path, Value::Null).is_err(), "{method} {path}");
        }
    }

    #[test]
    fn an_address_that_could_lead_elsewhere_is_refused() {
        for path in [
            "/repos/o/r/../../user",
            "/repos/o/r/contents/../../hooks",
            "/repos/o/r/contents/%2e%2e/%2e%2e/hooks",
            "/repos/o/r/contents/a%2f..%2f..%2fhooks",
            "/repos/o/r/contents//hooks",
            "/repos/o%2fx/r/pulls",
            "/repos/o/r%2e/pulls",
            "/repos/../r/pulls",
            "/repos/o/r/contents/%252e%252e",
            "/repos/o/r/contents/a%00",
            "/repos/o/r/contents/a%5c..",
            "/repos/o/r/compare/main...eve:main",
            "repos/o/r/pulls",
        ] {
            assert!(act("GET", path, Value::Null).is_err(), "{path}");
        }
        assert!(read("GET", "/repos/o/r/pulls", Some("access_token=x"), b"").is_err());
    }

    #[test]
    fn looking_is_no_change() {
        for path in [
            "/repos/o/r",
            "/repos/o/r/contents/a%20b.md",
            "/repos/o/r/branches/feat%2Fx",
            "/repos/o/r/compare/main...feat",
            "/repos/o/r/actions/runs/5/jobs",
            "/repos/o/r/commits/abc/check-runs",
        ] {
            let act = act("GET", path, Value::Null).expect(path);
            assert_eq!(act.repo.as_deref(), Some("o/r"));
            assert_eq!(act.change, None);
        }
        let across = act("GET", "/search/issues", Value::Null).unwrap();
        assert_eq!(across.repo, None);
    }

    #[test]
    fn every_kind_of_change_has_words_for_always() {
        let source = include_str!("words.rs");
        let of = |c: &str| source.split(c).skip(1).collect::<Vec<_>>();
        let named = of("act(\"").into_iter().chain(of("gone(\"")).chain(of("act(\n            \""));
        for part in named {
            let action = part.split('"').next().unwrap();
            if action.starts_with(|c: char| c.is_ascii_uppercase()) {
                continue; // the tests' own `act`
            }
            assert!(ACTIONS.iter().any(|(a, _)| *a == action), "{action}");
        }
    }
}
