//! Rule editing over files shaped like the ones people keep: two-space and tab
//! indentation, Windows line endings, one line, laid out by hand. Only
//! temporary copies are touched, never this machine's `~/.claude`.

use super::*;
use std::fs;

macro_rules! sample {
    ($name:literal) => {
        include_str!(concat!("../testdata/claude-settings/", $name))
    };
}

const SHARED: &str = sample!("shared-with-hooks.json");
const TABS: &str = sample!("user-tabs.json");
const WINDOWS: &str = sample!("local-windows.json");
const ONE_LINE: &str = sample!("one-line.json");
const NO_PERMISSIONS: &str = sample!("no-permissions.json");
const BY_HAND: &str = sample!("by-hand.json");
const BROKEN: &str = sample!("broken.json");

fn edit(text: &str, which: RuleList, op: RuleOp, rule: &str) -> String {
    edit_text(text, which, op, rule).unwrap().expect("a change")
}

/// The lines of `new` that aren't in `old`, and the other way round.
fn diff(old: &str, new: &str) -> (Vec<String>, Vec<String>) {
    let lines = |s: &str| s.split('\n').map(str::to_string).collect::<Vec<_>>();
    let (a, b) = (lines(old), lines(new));
    let head = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    let tail = a[head..]
        .iter()
        .rev()
        .zip(b[head..].iter().rev())
        .take_while(|(x, y)| x == y)
        .count();
    (
        a[head..a.len() - tail].to_vec(),
        b[head..b.len() - tail].to_vec(),
    )
}

#[test]
fn removing_a_rule_takes_its_line_and_nothing_else() {
    let new = edit(SHARED, RuleList::Allow, RuleOp::Remove, "Bash(git diff:*)");
    assert_eq!(new, SHARED.replace("      \"Bash(git diff:*)\",\n", ""));

    // The last one: the comma before it goes too.
    let new = edit(
        SHARED,
        RuleList::Allow,
        RuleOp::Remove,
        "WebFetch(domain:docs.stripe.com)",
    );
    assert_eq!(
        new,
        SHARED.replace(
            "\"Edit(src/**)\",\n      \"WebFetch(domain:docs.stripe.com)\"",
            "\"Edit(src/**)\""
        )
    );
}

#[test]
fn adding_a_rule_follows_the_file_s_own_layout() {
    let new = edit(SHARED, RuleList::Deny, RuleOp::Add, "Bash(rm:*)");
    assert_eq!(
        diff(SHARED, &new),
        (
            vec!["      \"Read(./secrets/**)\"".into()],
            vec![
                "      \"Read(./secrets/**)\",".into(),
                "      \"Bash(rm:*)\"".into()
            ]
        )
    );

    // An empty list opens up, in tabs.
    let new = edit(TABS, RuleList::Allow, RuleOp::Add, "Bash(ls:*)");
    assert_eq!(
        new,
        TABS.replace(
            "\"allow\": []",
            "\"allow\": [\n\t\t\t\"Bash(ls:*)\"\n\t\t]"
        )
    );

    // A list that isn't there yet, with Windows line endings.
    let new = edit(WINDOWS, RuleList::Deny, RuleOp::Add, "Read(.env*)");
    assert_eq!(
        new,
        WINDOWS.replace(
            "        ]\r\n",
            "        ],\r\n        \"deny\": [\r\n            \"Read(.env*)\"\r\n        ]\r\n"
        )
    );
    assert!(!new.replace("\r\n", "").contains('\n'));

    // One line stays one line.
    assert_eq!(
        edit(ONE_LINE, RuleList::Deny, RuleOp::Add, "Read(.env*)"),
        ONE_LINE.replace("\"deny\":[]", "\"deny\":[\"Read(.env*)\"]")
    );

    // No permissions at all.
    let new = edit(NO_PERMISSIONS, RuleList::Allow, RuleOp::Add, "Read");
    assert_eq!(
        new,
        NO_PERMISSIONS.replace(
            "  }\n}\n",
            "  },\n  \"permissions\": {\n    \"allow\": [\n      \"Read\"\n    ]\n  }\n}\n"
        )
    );
    assert!(new.contains("na\\u00efve"), "escapes stay as written");
}

#[test]
fn a_repeated_rule_goes_everywhere_it_is() {
    let new = edit(BY_HAND, RuleList::Allow, RuleOp::Remove, "Bash(make:*)");
    assert_eq!(
        new,
        BY_HAND.replace("\"Bash(make:*)\",   \"Bash(make:*)\", ", "")
    );
    // And from the end, with one kept before it.
    let text = r#"{"permissions":{"allow":["Read", "Bash", "Bash"]}}"#;
    assert_eq!(
        edit(text, RuleList::Allow, RuleOp::Remove, "Bash"),
        r#"{"permissions":{"allow":["Read"]}}"#
    );
    let text = r#"{"permissions":{"allow":["Bash", "Read", "Bash"]}}"#;
    assert_eq!(
        edit(text, RuleList::Allow, RuleOp::Remove, "Bash"),
        r#"{"permissions":{"allow":["Read"]}}"#
    );
}

#[test]
fn the_last_rule_leaves_an_empty_list() {
    let new = edit(WINDOWS, RuleList::Allow, RuleOp::Remove, "Bash(npm run lint)");
    assert!(new.contains("\"allow\": []\r\n"), "{new:?}");
}

/// Add then remove, on every sample and both lists: the meaning is back, and
/// where the list was already there so is every byte.
#[test]
fn adding_then_removing_puts_every_sample_back() {
    for (name, text) in [
        ("shared", SHARED),
        ("tabs", TABS),
        ("windows", WINDOWS),
        ("one line", ONE_LINE),
        ("no permissions", NO_PERMISSIONS),
        ("by hand", BY_HAND),
    ] {
        for which in [RuleList::Allow, RuleList::Deny] {
            let rule = "Bash(echo \"a, b\" [c] {d}:*)";
            let added = edit(text, which, RuleOp::Add, rule);
            assert!(list(&parse(&added).unwrap(), which)
                .unwrap()
                .contains(&rule.to_string()));
            let back = edit(&added, which, RuleOp::Remove, rule);
            let had = parse(text)
                .unwrap()
                .get("permissions")
                .and_then(|p| p.get(which.key()))
                .is_some_and(|v| !v.as_array().unwrap().is_empty());
            if had {
                assert_eq!(back, text, "{name}, {which:?}");
            }
            let mut a = parse(&back).unwrap();
            let mut b = parse(text).unwrap();
            for doc in [&mut a, &mut b] {
                if let Some(Value::Object(p)) = doc.get_mut("permissions") {
                    p.retain(|_, v| v != &json!([]));
                }
                doc.retain(|_, v| v != &json!({}));
            }
            assert_eq!(a, b, "{name}, {which:?}");
        }
    }
}

#[test]
fn no_change_writes_nothing() {
    for (op, rule) in [
        (RuleOp::Add, "Edit(src/**)"),
        (RuleOp::Remove, "Bash(nope:*)"),
    ] {
        assert_eq!(edit_text(SHARED, RuleList::Allow, op, rule).unwrap(), None);
    }
}

#[test]
fn a_new_file_is_a_small_tidy_one() {
    assert_eq!(
        edit("", RuleList::Deny, RuleOp::Add, "Read(.env*)"),
        "{\n  \"permissions\": {\n    \"deny\": [\n      \"Read(.env*)\"\n    ]\n  }\n}\n"
    );
}

#[test]
fn a_byte_order_mark_stays() {
    let text = format!("{BOM}{ONE_LINE}");
    let new = edit(&text, RuleList::Allow, RuleOp::Remove, "Bash(ls:*)");
    assert!(new.starts_with(BOM));
    assert_eq!(new, text.replace("\"Bash(ls:*)\",", ""));
}

#[test]
fn the_last_of_a_repeated_key_is_the_one_that_counts() {
    let text = r#"{"permissions":{"allow":["Old"]},"permissions":{"allow":["Bash"]}}"#;
    assert_eq!(
        edit(text, RuleList::Allow, RuleOp::Add, "Read"),
        r#"{"permissions":{"allow":["Old"]},"permissions":{"allow":["Bash", "Read"]}}"#
    );
}

#[test]
fn what_isn_t_a_rule_is_refused() {
    for good in [
        "Bash",
        "Bash(bun test:*)",
        "mcp__github__get_issue",
        "mcp__github__*",
        "Read(~/notes/(old)/**)",
        "WebFetch(domain:docs.stripe.com)",
    ] {
        assert!(check_rule(good).is_ok(), "{good}");
    }
    for bad in ["", "(x)", "Bash(", "Bash()", "Bash(x) y", "ls -la", "Bash(a\nb)", "9x"] {
        assert!(check_rule(bad).is_err(), "{bad}");
    }
}

// ── files that can't be read ─────────────────────────────────────────────────

#[test]
fn invalid_json_is_reported_with_its_line_and_never_overwritten() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("settings.json");
    fs::write(&path, BROKEN).unwrap();

    let view = view_of(RuleFile::Shared, &path);
    let problem = view.problem.expect("a problem");
    assert_eq!(problem.line, Some(5));
    assert!(!problem.message.contains("line"), "{}", problem.message);
    assert!(view.allow.is_empty() && view.deny.is_empty());

    for op in [RuleOp::Add, RuleOp::Remove] {
        let e = edit_file(&path, RuleList::Allow, op, "Edit(src/**)").unwrap_err();
        assert!(e.contains("wasn't changed") && e.contains("line 5"), "{e}");
    }
    assert_eq!(fs::read_to_string(&path).unwrap(), BROKEN);
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1, "no leftovers");
}

#[test]
fn an_unexpected_shape_is_reported_and_kept() {
    let dir = tempfile::tempdir().unwrap();
    for text in [
        "[]",
        r#"{"permissions": "all"}"#,
        r#"{"permissions": {"allow": "Bash"}}"#,
        r#"{"permissions": {"allow": ["Bash", 3]}}"#,
    ] {
        let path = dir.path().join("settings.json");
        fs::write(&path, text).unwrap();
        assert!(view_of(RuleFile::User, &path).problem.is_some(), "{text}");
        assert!(edit_file(&path, RuleList::Allow, RuleOp::Add, "Read").is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), text);
    }
}

#[cfg(unix)]
#[test]
fn a_linked_file_keeps_its_link_and_its_mode() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let real = dir.path().join("dotfiles.json");
    let link = dir.path().join("settings.json");
    fs::write(&real, SHARED).unwrap();
    fs::set_permissions(&real, fs::Permissions::from_mode(0o600)).unwrap();
    std::os::unix::fs::symlink(&real, &link).unwrap();

    edit_file(&link, RuleList::Deny, RuleOp::Add, "Bash(rm:*)").unwrap();
    assert!(fs::symlink_metadata(&link).unwrap().is_symlink());
    assert!(fs::read_to_string(&real).unwrap().contains("Bash(rm:*)"));
    assert_eq!(fs::metadata(&real).unwrap().permissions().mode() & 0o777, 0o600);
}
