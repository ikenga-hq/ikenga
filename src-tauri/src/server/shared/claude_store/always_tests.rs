//! What gets a rule, exactly which, and what never does. Nothing here is
//! allowed to widen a request: every refusal means Allow once and Deny only.

use super::*;
use serde_json::json;
use std::fs;

fn rule(tool: &str, input: Value) -> Result<String, No> {
    exact_rule(tool, Some(&input)).map(|e| e.rule)
}
fn bash_rule(command: &str) -> Result<String, No> {
    rule("Bash", json!({ "command": command }))
}

#[test]
fn a_command_gets_a_rule_for_itself() {
    for command in [
        "bun run db:migrate",
        "git commit -m \"Fix a; b (and c) & d\"",
        "echo 'a | b > c `d` $(e)'",
        "grep -n foo src/a.ts",
    ] {
        assert_eq!(bash_rule(command), Ok(format!("Bash({command})")));
    }
}

#[test]
fn a_command_a_rule_would_widen_or_miss_gets_none() {
    for command in [
        "rm *.log",
        "echo 'a*b'",
        "npm run build:*",
        "bun test\nrm -rf /",
        "bun test\r",
        "echo a\\ b",
        " ls",
        "ls && rm x",
        "a | b",
        "a; b",
        "sleep 1 &",
        "(cd x)",
        "echo $(whoami)",
        "echo \"$(whoami)\"",
        "echo `whoami`",
        "echo \"`whoami`\"",
        "echo hi > /etc/x",
        "cat < secret",
        "echo 'open",
        "",
        "  ",
    ] {
        assert!(bash_rule(command).is_err(), "{command:?}");
    }
    assert!(bash_rule(&"x".repeat(2000)).is_err());
    assert!(exact_rule("Bash", None).is_err());
    assert!(rule("Bash", json!({ "command": 3 })).is_err());
    assert!(rule("Bash", json!({ "command": "ls", "dangerouslyDisableSandbox": true })).is_err());
}

#[test]
fn a_file_gets_a_rule_for_its_whole_path() {
    let dir = tempfile::tempdir().unwrap();
    let dir = crate::test_paths::real(dir.path());
    let at = |name: &str| dir.join(name).to_string_lossy().into_owned();
    fs::write(at("a (1).ts"), "").unwrap();
    let path = at("a (1).ts");
    // `//tmp/x`, and `//c/x` for `C:\x`.
    let in_rule = |p: &str| match p.split_once(':') {
        Some((drive, rest)) => format!("//{}{}", drive.to_lowercase(), rest.replace('\\', "/")),
        None => format!("/{p}"),
    };
    assert_eq!(
        rule("Read", json!({ "file_path": path })),
        Ok(format!("Read({})", in_rule(&path)))
    );
    // Every tool that changes a file answers to `Edit`; `Write(path)` matches nothing.
    let new = at("new/b.ts");
    for tool in ["Edit", "Write", "MultiEdit"] {
        assert_eq!(
            rule(tool, json!({ "file_path": new })),
            Ok(format!("Edit({})", in_rule(&new)))
        );
    }
    let nb = at("n.ipynb");
    assert_eq!(
        rule("NotebookEdit", json!({ "notebook_path": nb })),
        Ok(format!("Edit({})", in_rule(&nb)))
    );

    for bad in [
        "a*.ts", "a?.ts", "[id].tsx", "!x", "#x", "x ", "a/../b", "sub/",
    ] {
        assert!(
            rule("Read", json!({ "file_path": at(bad) })).is_err(),
            "{bad}"
        );
    }
    // A sign like any other in a name here, and what parts two folders on Windows.
    let sign = rule("Read", json!({ "file_path": at("a\\b") }));
    assert_eq!(sign.is_ok(), cfg!(windows), "{sign:?}");
    assert!(rule("Read", json!({ "file_path": "src/a.ts" })).is_err());
    assert!(rule("Read", json!({ "file_path": dir })).is_err(), "a folder");
    // Asked about whatever the rules say, so a rule would be a promise broken.
    assert!(rule("Edit", json!({ "file_path": at(".git/config") })).is_err());
    assert!(rule("Write", json!({ "file_path": at(".claude/settings.json") })).is_err());

    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(at("a (1).ts"), at("link.ts")).unwrap();
        assert!(rule("Read", json!({ "file_path": at("link.ts") })).is_err());
    }
}

#[test]
fn windows_paths_take_the_form_rules_use() {
    assert_eq!(rule_path("C:\\Work\\a.ts").as_deref(), Some("//c/Work/a.ts"));
    assert_eq!(rule_path("/a/b").as_deref(), Some("//a/b"));
    assert_eq!(rule_path("\\\\server\\share\\a"), None);
    assert_eq!(rule_path("//server/a"), None);
}

#[test]
fn a_page_gets_its_site_and_says_so() {
    let e = exact_rule("WebFetch", Some(&json!({ "url": "https://Docs.Stripe.com./api?x=*" }))).ok().unwrap();
    assert_eq!(e.rule, "WebFetch(domain:docs.stripe.com)");
    assert!(e.covers.unwrap().contains("Every page on docs.stripe.com"));
    for url in ["docs.stripe.com", "file:///etc/passwd", "http://[::1]/", "https://*.x.com/"] {
        assert!(rule("WebFetch", json!({ "url": url })).is_err(), "{url}");
    }
}

#[test]
fn a_connected_tool_gets_its_own_name_only() {
    assert_eq!(
        rule("mcp__github__create_issue", json!({})),
        Ok("mcp__github__create_issue".into())
    );
    for tool in ["mcp__github", "mcp__github__", "mcp__a__b__c", "mcp__a___b", "mcp__a__*", "mcp____x"] {
        assert!(rule(tool, json!({})).is_err(), "{tool}");
    }
}

#[test]
fn no_other_tool_ever_gets_a_rule() {
    for tool in ["Agent", "Skill", "WebSearch", "PowerShell", "Glob", "Grep", "KillShell", "", "bash"] {
        let input = json!({ "command": "ls", "file_path": "/a", "path": "/a", "url": "https://a.b" });
        assert!(rule(tool, input).is_err(), "{tool}");
    }
}

#[test]
fn the_session_must_read_the_file() {
    let tmp = tempfile::tempdir().unwrap();
    let t = tmp.path();
    let (repo, home) = (t.join("repo"), t.join("home"));
    for d in ["repo/.git/worktrees/w", "repo/src", "repo/nested/.git", "plain/sub", "w/src", "home/.git", "home/a"] {
        fs::create_dir_all(t.join(d)).unwrap();
    }
    fs::write(t.join("w/.git"), format!("gitdir: {}\n", repo.join(".git/worktrees/w").display())).unwrap();
    let reads = |root: &str, cwd: &str| session_reads(&t.join(root), &t.join(cwd), &home);
    assert!(reads("repo", "repo"));
    assert!(reads("plain", "plain"));
    assert!(!reads("repo", "repo/nested"), "another repository inside it");
    assert!(!reads("plain", "plain/sub"), "nothing says where it started");
    assert!(!reads("home", "home/a"));
    assert!(!reads("gone", "gone"));
    if cfg!(not(windows)) {
        assert!(reads("repo", "repo/src"));
        assert!(reads("repo", "w/src"), "a worktree reads its main checkout");
    }
}

#[tokio::test]
async fn git_says_whether_the_file_would_be_committed() {
    use crate::server::shared::git::ignores;
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join("r");
    fs::create_dir(&dir).unwrap();
    let file = dir.join(".claude/settings.local.json");
    assert_eq!(ignores(&dir, &file).await, Ok(None));
    assert!(std::process::Command::new("git").args(["init", "-q"]).current_dir(&dir).status().unwrap().success());
    // The machine's own ignore file may cover it already, so use a name none does.
    let other = dir.join(".claude/ikenga-test-only.json");
    assert_eq!(ignores(&dir, &other).await, Ok(Some(false)));
    fs::write(dir.join(".gitignore"), ".claude/*.json\n").unwrap();
    assert_eq!(ignores(&dir, &other).await, Ok(Some(true)));
    assert_eq!(ignores(&dir, &file).await, Ok(Some(true)));
}
