//! Who answers when OpenCode asks.
//!
//! Left alone OpenCode asks about almost nothing, a project's own settings
//! can switch the rest off, and rules set on a session don't reach the
//! subagents it starts. So every process is told to ask about everything
//! ([`general`]), it is checked that nothing gets round that ([`escaping`]),
//! and what needs a person is decided here, by the conversation's mode. A
//! change of mode counts from the next question.

use std::collections::HashMap;

use serde_json::{json, Map, Value};

use super::wire::Permission;
use crate::server::shared::acp_mode::AcpSessionMode;
use crate::server::shared::notifications::routing::{classify, is_secret_path, Sensitivity};

/// Matches every permission, and as a key nobody else has it is merged
/// behind the person's and the project's own. The last match wins.
const EVERYTHING: &str = "?*";

/// `OPENCODE_PERMISSION` for the process: `own` (the person's, if they set
/// one) with ours behind it. Put in as text: the order of the keys counts,
/// and a parsed object doesn't keep it.
pub fn general(own: Option<&str>) -> String {
    let own = own.map(str::trim).filter(|own| {
        let parsed: Option<Map<String, Value>> = serde_json::from_str(own).ok();
        parsed.is_some_and(|map| !map.is_empty())
    });
    match own.and_then(|own| own.strip_suffix('}')) {
        Some(rules) => format!(r#"{rules},"{EVERYTHING}":"ask"}}"#),
        None => format!(r#"{{"{EVERYTHING}":"ask"}}"#),
    }
}

/// `OPENCODE_CONFIG_CONTENT` for `agents`, whose own rules come after the
/// general ones, on top of the person's.
pub fn for_agents(own: Option<&str>, agents: &[String]) -> String {
    let ours: Map<String, Value> = agents
        .iter()
        .map(|name| (name.clone(), json!({ "permission": { EVERYTHING: "ask" } })))
        .collect();
    with(own, json!({ "agent": ours }))
}

/// `ours` on top of the person's own `OPENCODE_CONFIG_CONTENT`.
pub fn with(own: Option<&str>, ours: Value) -> String {
    let mut config = own
        .and_then(|own| serde_json::from_str::<Value>(own).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    merge(&mut config, ours);
    ours_last(&config)
}

/// `v` as JSON, with our rule behind the others of its object.
fn ours_last(v: &Value) -> String {
    let Value::Object(map) = v else {
        return v.to_string();
    };
    let (ours, others): (Vec<_>, Vec<_>) = map.iter().partition(|(k, _)| *k == EVERYTHING);
    let fields: Vec<String> = others
        .into_iter()
        .chain(ours)
        .map(|(k, v)| format!("{}:{}", json!(k), ours_last(v)))
        .collect();
    format!("{{{}}}", fields.join(","))
}

fn merge(into: &mut Value, from: Value) {
    match (into, from) {
        (Value::Object(into), Value::Object(from)) => {
            for (k, v) in from {
                merge(into.entry(k).or_insert(Value::Null), v);
            }
        }
        (into, from) => *into = from,
    }
}

#[derive(Debug, Clone, PartialEq)]
struct Rule {
    permission: String,
    pattern: String,
    action: String,
}

impl Rule {
    fn is_ours(&self) -> bool {
        self.permission == EVERYTHING && self.pattern == "*" && self.action == "ask"
    }

    /// OpenCode lets its agents read back output it had to cut. It adds this
    /// itself, behind everything.
    fn is_own_output(&self) -> bool {
        self.permission == "external_directory"
            && self
                .pattern
                .replace('\\', "/")
                .ends_with("/opencode/tool-output/*")
    }
}

/// Each agent's rules, from `GET /agent`.
#[derive(Debug, Clone, Default)]
pub struct Rules {
    agents: HashMap<String, Vec<Rule>>,
    /// The agent for anything but planning.
    pub main: Option<String>,
    pub plan: Option<String>,
}

impl Rules {
    pub fn new(agents: &Value, default: Option<&str>) -> Self {
        let list = agents.as_array().map(Vec::as_slice).unwrap_or_default();
        let field = |v: &Value, k: &str| v[k].as_str().unwrap_or_default().to_string();
        let leads: Vec<String> = list
            .iter()
            .filter(|a| a["mode"] != "subagent" && a["hidden"] != true)
            .map(|a| field(a, "name"))
            .collect();
        let lead = |name: &str| leads.iter().find(|l| *l == name).cloned();
        Self {
            main: default
                .filter(|d| *d != "plan")
                .and_then(lead)
                .or_else(|| lead("build"))
                .or_else(|| leads.iter().find(|l| *l != "plan").cloned()),
            plan: lead("plan"),
            agents: list
                .iter()
                .map(|a| {
                    let rules = a["permission"].as_array().into_iter().flatten();
                    let rules = rules.map(|r| Rule {
                        permission: field(r, "permission"),
                        pattern: field(r, "pattern"),
                        action: field(r, "action"),
                    });
                    (field(a, "name"), rules.collect())
                })
                .collect(),
        }
    }

    /// Agents that could do something without asking.
    pub fn escaping(&self) -> Vec<String> {
        let mut out: Vec<String> = self
            .agents
            .iter()
            .filter(|(_, rules)| match rules.iter().rposition(Rule::is_ours) {
                Some(at) => rules[at..]
                    .iter()
                    .any(|r| r.action == "allow" && !r.is_own_output()),
                None => true,
            })
            .map(|(name, _)| name.clone())
            .collect();
        out.sort();
        out
    }

    /// Whether the person's own rules forbid it.
    fn forbids(&self, agent: Option<&str>, p: &Permission) -> bool {
        let rules = agent
            .and_then(|a| self.agents.get(a))
            .or_else(|| self.agents.get(self.main.as_deref()?));
        let Some(rules) = rules else { return false };
        p.patterns.iter().any(|pattern| {
            rules
                .iter()
                .rev()
                .filter(|r| !r.is_ours())
                .find(|r| matches(&p.kind, &r.permission) && matches(pattern, &r.pattern))
                .is_some_and(|r| r.action == "deny")
        })
    }
}

/// OpenCode's own pattern match: `*` is anything, `?` one character, and
/// `git *` also means plain `git`.
fn matches(text: &str, pattern: &str) -> bool {
    fn go(t: &[char], p: &[char]) -> bool {
        // The last `*` seen and where it has eaten to.
        let (mut i, mut j, mut star) = (0, 0, None);
        while i < t.len() {
            if j < p.len() && p[j] == '*' {
                star = Some((j, i));
                j += 1;
            } else if j < p.len() && (p[j] == '?' || p[j] == t[i]) {
                i += 1;
                j += 1;
            } else if let Some((sj, si)) = star {
                star = Some((sj, si + 1));
                i = si + 1;
                j = sj + 1;
            } else {
                return false;
            }
        }
        p[j..].iter().all(|c| *c == '*')
    }
    let chars = |s: &str| s.replace('\\', "/").chars().collect::<Vec<char>>();
    let (t, p) = (chars(text), chars(pattern));
    go(&t, &p) || matches!(&p[..], [head @ .., ' ', '*'] if go(&t, head))
}

#[derive(Debug, Clone, PartialEq)]
pub enum Verdict {
    Allow,
    /// With what to tell the model.
    Refuse(&'static str),
    /// The person decides.
    Ask,
}

/// Where the conversation works, as the engine writes paths.
#[derive(Debug, Clone, Default)]
pub struct Place {
    pub cwd: String,
    /// Its attachments: may be read without asking.
    pub attachments: Option<String>,
}

/// Files that decide what runs later. Changing one is never just an edit.
pub fn sets_up_what_runs(path: &str) -> bool {
    const FOLDERS: &[&str] = &[
        ".git",
        ".opencode",
        ".claude",
        ".codex",
        ".husky",
        ".vscode",
        ".idea",
        ".github",
    ];
    const FILES: &[&str] = &["opencode.json", "opencode.jsonc", ".mcp.json", ".envrc"];
    let path = path.replace('\\', "/").to_lowercase();
    let last = path.rsplit('/').next().unwrap_or_default();
    path.split('/').any(|c| FOLDERS.contains(&c)) || FILES.contains(&last)
}

impl Place {
    fn paths(input: &Value) -> Vec<&str> {
        match &input["paths"] {
            Value::Array(many) => many.iter().filter_map(Value::as_str).collect(),
            _ => ["file_path", "path"]
                .iter()
                .filter_map(|k| input[*k].as_str())
                .collect(),
        }
    }

    /// In the project, links followed, and not where keys are kept.
    pub fn is_plain(&self, path: &str) -> bool {
        classify("Read", &json!({ "file_path": path }), Some(&self.cwd)) == Sensitivity::NONE
    }

    fn is_attachment(&self, path: &str) -> bool {
        self.attachments.as_deref().is_some_and(|dir| {
            classify("Read", &json!({ "file_path": path }), Some(dir)) == Sensitivity::NONE
        })
    }
}

/// Decide `p`. `settled`: a person already allowed this very call.
pub fn decide(
    p: &Permission,
    mode: AcpSessionMode,
    place: &Place,
    rules: &Rules,
    settled: bool,
) -> Verdict {
    if rules.forbids(p.agent.as_deref(), p) {
        return Verdict::Refuse("The person's OpenCode settings don't allow this.");
    }
    let paths = Place::paths(&p.input);
    let editing = p.kind == "edit" || p.tool == "Edit" || p.tool == "Write";
    if editing && mode == AcpSessionMode::Plan {
        return Verdict::Refuse(
            "Not while planning: the person chose a mode that changes nothing.",
        );
    }
    if settled || mode == AcpSessionMode::BypassPermissions {
        return Verdict::Allow;
    }
    let looking = matches!(p.tool.as_str(), "Read" | "Glob" | "Grep" | "list");
    let fine = match p.kind.as_str() {
        // Without a path a search covers the project; a read says nothing.
        "read" => !paths.is_empty() && paths.iter().all(|f| self_or_attached(place, f)),
        "glob" | "grep" | "list" => paths.iter().all(|f| self_or_attached(place, f)),
        "external_directory" => {
            looking && !paths.is_empty() && paths.iter().all(|f| place.is_attachment(f))
        }
        "edit" => {
            mode == AcpSessionMode::Auto
                && !paths.is_empty()
                && paths
                    .iter()
                    .all(|f| place.is_plain(f) && !sets_up_what_runs(f))
        }
        // What a subagent does is asked about when it does it.
        "task" | "todowrite" | "todoread" | "skill" | "question" | "lsp" => true,
        _ => false,
    };
    if fine {
        Verdict::Allow
    } else {
        Verdict::Ask
    }
}

pub fn self_or_attached(place: &Place, path: &str) -> bool {
    !is_secret_path(path) && (place.is_plain(path) || place.is_attachment(path))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(permission: &str, pattern: &str, action: &str) -> Value {
        json!({ "permission": permission, "pattern": pattern, "action": action })
    }

    fn agents(list: &[(&str, &str, Vec<Value>)]) -> Value {
        json!(list
            .iter()
            .map(|(name, mode, rules)| json!({ "name": name, "mode": mode, "permission": rules }))
            .collect::<Vec<_>>())
    }

    fn output() -> Value {
        rule(
            "external_directory",
            "/home/me/.local/share/opencode/tool-output/*",
            "allow",
        )
    }

    #[test]
    fn ours_is_put_behind_the_persons_own_rules() {
        assert_eq!(general(None), r#"{"?*":"ask"}"#);
        // Their order is kept: the last match counts.
        assert_eq!(
            general(Some(r#" {"rm *":"deny","bash":"allow"} "#)),
            r#"{"rm *":"deny","bash":"allow","?*":"ask"}"#
        );
        for useless in ["", "{}", "allow", "\"allow\"", "{"] {
            assert_eq!(general(Some(useless)), r#"{"?*":"ask"}"#, "{useless}");
        }
        let own = r#"{"model":"a/b","agent":{"x":{"permission":{"bash":"allow"}}}}"#;
        assert_eq!(
            for_agents(Some(own), &["x".into(), "y".into()]),
            r#"{"agent":{"x":{"permission":{"bash":"allow","?*":"ask"}},"y":{"permission":{"?*":"ask"}}},"model":"a/b"}"#
        );
    }

    #[test]
    fn an_agent_that_could_act_unasked_is_found() {
        let ours = || rule("?*", "*", "ask");
        let r = Rules::new(
            &agents(&[
                (
                    "build",
                    "primary",
                    vec![rule("*", "*", "allow"), ours(), output()],
                ),
                (
                    "strict",
                    "all",
                    vec![ours(), rule("edit", "*", "deny"), output()],
                ),
                (
                    "loose",
                    "subagent",
                    vec![ours(), rule("bash", "*", "allow"), output()],
                ),
                ("none", "subagent", vec![rule("*", "*", "allow")]),
                (
                    "sly",
                    "subagent",
                    vec![ours(), rule("external_directory", "/*", "allow")],
                ),
            ]),
            None,
        );
        assert_eq!(r.escaping(), ["loose", "none", "sly"]);
    }

    #[test]
    fn planning_has_its_own_agent_and_never_the_rest() {
        let list = agents(&[
            ("plan", "primary", vec![]),
            ("build", "primary", vec![]),
            ("mine", "all", vec![]),
            ("general", "subagent", vec![]),
        ]);
        let main = |default| Rules::new(&list, default).main;
        assert_eq!(main(None).as_deref(), Some("build"));
        assert_eq!(main(Some("mine")).as_deref(), Some("mine"));
        for odd in ["plan", "general", "missing"] {
            assert_eq!(main(Some(odd)).as_deref(), Some("build"), "{odd}");
        }
        assert_eq!(Rules::new(&list, None).plan.as_deref(), Some("plan"));
    }

    #[test]
    fn patterns_match_as_opencode_matches_them() {
        for (text, pattern, want) in [
            ("git status", "git *", true),
            ("git", "git *", true),
            ("gitk", "git *", false),
            ("a/b/c.env", "*.env", true),
            ("a.env.example", "*.env", false),
            ("bash", "?*", true),
            ("", "?*", false),
            ("x", "*", true),
            ("aXbXc", "a*b*c", true),
            ("aXbXcd", "a*b*c", false),
            ("C:\\x\\y", "C:/x/*", true),
        ] {
            assert_eq!(matches(text, pattern), want, "{text} {pattern}");
        }
    }

    fn asks(kind: &str, tool: &str, input: Value) -> Permission {
        Permission {
            id: "per".into(),
            kind: kind.into(),
            patterns: vec![input["command"].as_str().unwrap_or("*").into()],
            tool: tool.into(),
            input,
            call: Some("p".into()),
            agent: None,
        }
    }

    #[test]
    fn each_mode_asks_about_what_it_says() {
        use AcpSessionMode::{Auto, Default as First, Plan};
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let work = root.join("work");
        let files = root.join("files/s");
        std::fs::create_dir_all(&work).unwrap();
        std::fs::create_dir_all(&files).unwrap();
        let place = Place {
            cwd: work.to_string_lossy().into_owned(),
            attachments: Some(files.to_string_lossy().into_owned()),
        };
        let at = |p: &str| work.join(p).to_string_lossy().into_owned();
        let file = |p: String| json!({ "file_path": p });
        // Planning, asking first, accepting edits: `y`es, `n`o, or `?`.
        let table = [
            ("read", "Read", file(at("a.rs")), "yyy"),
            ("read", "Read", file("a.rs".into()), "yyy"),
            ("read", "Read", file(at(".env")), "???"),
            ("read", "Read", file("/etc/hosts".into()), "???"),
            ("read", "Read", file(at("../up.txt")), "???"),
            ("read", "Read", json!({}), "???"),
            ("grep", "Grep", json!({ "pattern": "x" }), "yyy"),
            ("grep", "Grep", json!({ "path": "/etc" }), "???"),
            ("edit", "Edit", file(at("a.rs")), "n?y"),
            (
                "edit",
                "Edit",
                json!({ "paths": [at("a.rs"), "/x"] }),
                "n??",
            ),
            ("edit", "Write", file(at("opencode.json")), "n??"),
            ("edit", "Write", file(at(".git/hooks/pre-commit")), "n??"),
            ("edit", "Edit", json!({}), "n??"),
            ("external_directory", "Edit", file("/etc/x".into()), "n??"),
            (
                "external_directory",
                "Bash",
                json!({ "command": "ls /" }),
                "???",
            ),
            ("bash", "Bash", json!({ "command": "ls" }), "???"),
            ("webfetch", "WebFetch", json!({ "url": "http://x" }), "???"),
            ("acme_delete", "acme_delete", json!({ "id": 1 }), "???"),
            ("task", "Task", json!({ "prompt": "x" }), "yyy"),
        ];
        let rules = Rules::default();
        for (kind, tool, input, want) in table {
            let p = asks(kind, tool, input);
            let got = [Plan, First, Auto].map(|m| match decide(&p, m, &place, &rules, false) {
                Verdict::Allow => 'y',
                Verdict::Refuse(_) => 'n',
                Verdict::Ask => '?',
            });
            assert_eq!(String::from_iter(got), want, "{p:?}");
        }

        // An attachment is readable, twice asked about, and nothing beside it.
        let note = files.join("note.txt").to_string_lossy().into_owned();
        let other = root.join("files/other.txt").to_string_lossy().into_owned();
        for kind in ["external_directory", "read"] {
            let of = |path: &String| {
                let p = asks(kind, "Read", file(path.clone()));
                decide(&p, First, &place, &rules, false)
            };
            assert_eq!(of(&note), Verdict::Allow, "{kind}");
            assert_eq!(of(&other), Verdict::Ask, "{kind}");
        }
        let write = asks("external_directory", "Write", file(note));
        assert_eq!(decide(&write, Auto, &place, &rules, false), Verdict::Ask);
        let skip = AcpSessionMode::BypassPermissions;
        assert_eq!(decide(&write, skip, &place, &rules, false), Verdict::Allow);

        // A link that leads out of the project counts as outside.
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink("/etc", work.join("out")).unwrap();
            let p = asks("edit", "Edit", file(at("out/hosts")));
            assert_eq!(decide(&p, Auto, &place, &rules, false), Verdict::Ask);
        }
    }

    #[test]
    fn a_call_someone_allowed_is_not_asked_about_again() {
        let place = Place::default();
        let p = asks("bash", "Bash", json!({ "command": "ls /etc" }));
        let first = AcpSessionMode::Default;
        assert_eq!(
            decide(&p, first, &place, &Rules::default(), true),
            Verdict::Allow
        );
    }

    #[test]
    fn what_the_person_forbids_is_refused_whatever_else_is_said() {
        let r = Rules::new(
            &agents(&[(
                "build",
                "primary",
                vec![
                    rule("*", "*", "allow"),
                    rule("bash", "rm *", "deny"),
                    rule("?*", "*", "ask"),
                ],
            )]),
            None,
        );
        let place = Place::default();
        let of = |command: &str, settled| {
            let mut p = asks("bash", "Bash", json!({ "command": command }));
            p.agent = Some("gone".into());
            decide(&p, AcpSessionMode::Default, &place, &r, settled)
        };
        assert!(matches!(of("rm -r x", false), Verdict::Refuse(_)));
        assert!(matches!(of("rm -r x", true), Verdict::Refuse(_)));
        assert_eq!(of("ls", false), Verdict::Ask);
    }
}
