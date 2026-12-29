use super::*;
use serde_json::json;

const ID: &str = "11111111-2222-4333-8444-555555555555";
/// Written by Claude Code 2.1.358 with a scripted model, shortened and without what isn't read.
const TRUE_ONE: &str = include_str!("../testdata/claude-record.jsonl");

struct Home(tempfile::TempDir);

impl Home {
    fn new(record: &str) -> Self {
        let h = Home(tempfile::tempdir().unwrap());
        std::fs::create_dir_all(h.file().parent().unwrap()).unwrap();
        std::fs::write(h.file(), record).unwrap();
        h
    }

    fn root(&self) -> PathBuf {
        self.0.path().join(".claude/projects")
    }

    fn file(&self) -> PathBuf {
        self.root().join(format!("-home-ada-site/{ID}.jsonl"))
    }

    fn page(&self, from: u64) -> Page {
        page(&self.root(), ID, from).unwrap()
    }

    fn add(&self, text: &str) {
        use std::io::Write as _;
        let mut f = std::fs::OpenOptions::new()
            .append(true)
            .open(self.file())
            .unwrap();
        f.write_all(text.as_bytes()).unwrap();
    }

    /// A tool's entry and where its result is.
    fn tool(&self, name: &str, nth: usize) -> (Entry, Option<u64>) {
        let all = self.page(0).entries;
        let mut tools = all.iter().filter_map(|e| match &e.what {
            What::Tool { id, name: n, .. } if n == name => Some((e, id)),
            _ => None,
        });
        let (e, id) = tools.nth(nth).unwrap();
        let result = all
            .iter()
            .find(|r| matches!(&r.what, What::Result { id: i, .. } if i == id));
        (e.clone(), result.map(|r| r.off))
    }

    fn detail(&self, name: &str, nth: usize) -> Detail {
        let (e, result) = self.tool(name, nth);
        detail(&self.root(), ID, e.off, e.part, result, 0).unwrap()
    }
}

fn line(v: Value) -> String {
    format!("{v}\n")
}

fn asked(id: &str, name: &str, input: Value) -> String {
    line(
        json!({ "type": "assistant", "timestamp": "2026-12-26T10:00:00.000Z",
        "message": { "content": [{ "type": "tool_use", "id": id, "name": name, "input": input }] } }),
    )
}

fn told_by(id: &str, content: Value, failed: bool, told: Value) -> String {
    line(json!({ "type": "user", "toolUseResult": told,
        "message": { "content": [{ "type": "tool_result", "tool_use_id": id, "content": content, "is_error": failed }] } }))
}

/// As a short word for each, to read what a list has.
fn words(page: &Page) -> Vec<String> {
    let one = |e: &Entry| match &e.what {
        What::You { text, .. } => format!("you: {text}"),
        What::Command { text } => format!("command: {text}"),
        What::Said { text, done } => format!("said{}: {text}", if *done { ", done" } else { "" }),
        What::Tool { name, target, .. } => format!("{name}: {target}"),
        What::Result {
            ok,
            denied,
            exit,
            added,
            removed,
            why,
            ..
        } => format!("  ok={ok} denied={denied} exit={exit:?} +{added} -{removed} {why}"),
        What::Mark { what } => format!("mark: {what}"),
        What::Other { name } => format!("other: {name}"),
        other => panic!("not of a record: {other:?}"),
    };
    page.entries.iter().map(one).collect()
}

#[test]
fn a_true_record_is_told_step_by_step() {
    let h = Home::new(TRUE_ONE);
    let page = h.page(0);
    assert_eq!((page.status, page.kept_days), ("ok", 30));
    assert_eq!(page.next, page.size);
    assert!(page.entries.iter().all(|e| e.at.is_some()));
    let told = words(&page);
    let page_ = "/home/ada/site/index.html";
    let want = [
        "you: Make a page".to_string(),
        format!("Write: {page_}"),
        "  ok=true denied=false exit=None +7 -0 ".into(),
        "said, done: That is done.".into(),
        "you: Read it again".into(),
        format!("Read: {page_}"),
        "  ok=true denied=false exit=None +0 -0 ".into(),
        "said, done: That is done.".into(),
        "you: Change three and four".into(),
        format!("Edit: {page_}"),
        "  ok=true denied=false exit=None +3 -2 ".into(),
        "said, done: That is done.".into(),
        "you: Try the build".into(),
        "Bash: echo out; echo err >&2; sed -i s/one/1/ index.html; exit 3".into(),
        "  ok=false denied=false exit=Some(3) +0 -0 out".into(),
    ];
    assert_eq!(told[..want.len()], want);
    assert!(told.contains(&"mark: compacted".to_string()));
    assert!(told.contains(&"command: /compact".to_string()));
    assert!(told.iter().any(|t| t.starts_with("  ok=false denied=true")));
    // What Claude Code says to the model, or to itself, isn't a step.
    assert!(!told
        .iter()
        .any(|t| t.contains("caveat") || t.contains("being continued")));
}

#[test]
fn a_step_is_shown_in_full() {
    let h = Home::new(TRUE_ONE);
    let made = &h.detail("Write", 0).files[0];
    assert_eq!(made.path, "/home/ada/site/index.html");
    assert_eq!(made.hunks[0].lines[0], "+one");
    let edit = h.detail("Edit", 0);
    let hunk = &edit.files[0].hunks[0];
    assert_eq!(hunk.lines[2..7], ["-three", "-four", "+3", "+4", "+4b"]);
    assert_eq!(edit.output.all, 0, "that it was updated is what is shown");
    let read = h.detail("Read", 0);
    assert!(read.output.text.starts_with("one\ntwo"));
    assert_eq!(read.first_line, Some(1));
    let failed = h.detail("Bash", 0);
    assert!(failed.text.text.starts_with("echo out"));
    assert_eq!(failed.output.text, "Exit code 3\nout\nerr");
    let red = h.detail("Bash", 1);
    assert_eq!(
        red.output.text, "\u{1b}[31mred\u{1b}[0m",
        "as it is: the window makes it safe"
    );
    let agent = h.detail("Agent", 0);
    assert!(agent.input.text.contains("Look at the page"));
}

/// New steps come at the end, and half a line is none yet.
#[test]
fn a_record_that_grows_is_read_on() {
    let h = Home::new(&asked("a", "Bash", json!({ "command": "ls" })));
    let one = h.page(0);
    assert_eq!(one.entries.len(), 1);
    assert_eq!(h.page(one.next).entries, []);
    let whole = told_by("a", json!("x"), false, json!({ "stdout": "x" }));
    let (half, rest) = whole.split_at(40);
    h.add(half);
    let page = h.page(one.next);
    assert_eq!((page.entries.len(), page.next), (0, one.next));
    assert!(page.size > page.next && !page.restarted);
    h.add(rest);
    let page = h.page(one.next);
    assert_eq!(page.entries.len(), 1);
    assert_eq!(page.entries[0].off, one.next);
    // Shorter, or another: it begins anew, instead of in the middle of something.
    std::fs::write(h.file(), asked("b", "Bash", json!({ "command": "pwd" }))).unwrap();
    let anew = h.page(page.next);
    assert!(anew.restarted && anew.entries.len() == 1);
}

/// In pieces, and each entry once.
#[test]
fn a_long_record_comes_in_pieces() {
    let many: String = (0..500)
        .map(|i| {
            asked(
                &format!("t{i}"),
                "Bash",
                json!({ "command": format!("echo {i}") }),
            )
        })
        .collect();
    let h = Home::new(&many);
    let (mut from, mut ids, mut calls) = (0, Vec::new(), 0);
    loop {
        let p = page_of((&h.root()).into(), ID, from, 10_000).unwrap();
        calls += 1;
        ids.extend(p.entries.iter().map(|e| e.off));
        from = p.next;
        if p.next == p.size {
            break;
        }
    }
    assert_eq!(ids.len(), 500);
    assert!(calls > 5 && ids.windows(2).all(|w| w[0] < w[1]));
}

#[test]
fn what_is_strange_never_breaks_the_list() {
    let deep = format!("{}{}", "[".repeat(5000), "]".repeat(5000));
    let lines = [
        "not json\n".to_string(),
        "\n".into(),
        "null\n[]\n\"x\"\n".into(),
        line(json!({ "type": "from-the-future", "message": { "content": "x" } })),
        line(json!({ "type": 7 })),
        line(json!({ "type": "assistant", "message": 5 })),
        line(
            json!({ "type": "assistant", "message": { "content": [5, { "type": "hologram" }, { "text": "x" },
            { "type": "thinking", "thinking": "hm" }] } }),
        ),
        line(json!({ "type": "user", "message": { "content": null } })),
        format!("{{\"type\":\"assistant\",\"message\":{{\"content\":{deep}}}}}\n"),
        asked("a", "Edit", json!("what")),
        told_by(
            "a",
            json!({ "odd": 1 }),
            false,
            json!({ "structuredPatch": "?" }),
        ),
        told_by(
            "b",
            json!([{ "type": "image", "source": {} }]),
            true,
            json!([1]),
        ),
        line(json!({ "type": "user", "message": { "content": "still here" } })),
    ];
    let mut bytes = lines.concat().into_bytes();
    bytes.splice(0..0, *b"\xff\xfe\n");
    let h = Home::new("");
    std::fs::write(h.file(), &bytes).unwrap();
    let page = h.page(0);
    let told = words(&page);
    assert_eq!(told[0], "other: hologram", "{told:?}");
    assert_eq!(told.last().unwrap(), "you: still here");
    assert_eq!(page.next, bytes.len() as u64);
    for e in &page.entries {
        detail(&h.root(), ID, e.off, e.part, Some(e.off), 0).unwrap();
    }
}

#[test]
fn texts_are_clipped_and_the_rest_comes_on_demand() {
    let long = "ä".repeat(LONG + 10);
    let h = Home::new(
        &[
            line(json!({ "type": "user", "message": { "content": long } })),
            asked("a", "Bash", json!({ "command": long })),
            told_by(
                "a",
                json!(long),
                false,
                json!({ "stdout": long, "stderr": "e" }),
            ),
        ]
        .concat(),
    );
    let page = h.page(0);
    assert!(serde_json::to_string(&page).unwrap().len() < 4_000);
    let d = h.detail("Bash", 0);
    assert_eq!(
        (d.output.text.chars().count(), d.output.all),
        (LONG, LONG + 10)
    );
    let (e, result) = h.tool("Bash", 0);
    let rest = detail(&h.root(), ID, e.off, e.part, result, LONG).unwrap();
    assert_eq!(
        (rest.output.text.chars().count(), rest.output.from),
        (10, LONG)
    );
}

#[test]
fn a_change_with_very_many_lines_is_cut_and_says_so() {
    let content = "x\n".repeat(DIFF_LINES + 5);
    let told =
        json!({ "type": "create", "filePath": "/a", "content": content, "structuredPatch": [] });
    let h = Home::new(
        &[
            asked(
                "a",
                "Write",
                json!({ "file_path": "/a", "content": content }),
            ),
            told_by("a", json!("ok"), false, told),
        ]
        .concat(),
    );
    let f = &h.detail("Write", 0).files[0];
    assert!(f.clipped && f.hunks[0].lines.len() == DIFF_LINES);
    let told = words(&h.page(0));
    assert!(told[1].contains("+5005"), "{told:?}");
}

/// The files a command changed, where Claude Code noted them.
#[test]
fn what_a_command_changed_is_shown_if_it_is_known() {
    let told = json!({ "stdout": "", "stderr": "", "bashEditDiff": { "moreFiles": 2, "files": [
        { "filePath": "/a", "hunks": [{ "oldStart": 3, "newStart": 3, "lines": [" x", "-y", "+z", "+w"] }] }] } });
    let h = Home::new(
        &[
            asked("a", "Bash", json!({ "command": "sed" })),
            told_by("a", json!(""), false, told),
        ]
        .concat(),
    );
    let page = h.page(0);
    let What::Result {
        added,
        removed,
        files,
        ..
    } = page.entries[1].what
    else {
        panic!()
    };
    assert_eq!((added, removed, files), (2, 1, 3));
    let d = h.detail("Bash", 0);
    assert_eq!((d.files[0].path.as_str(), d.more_files), ("/a", 2));
}

#[test]
fn the_persons_words_are_told_from_what_stands_beside_them() {
    let said = |v: Value| line(json!({ "type": "user", "message": { "content": v } }));
    let h = Home::new(
        &[
            said(json!(
                "<system-reminder>secret</system-reminder>\nHello <b>you</b>"
            )),
            said(json!("<system-reminder>only that</system-reminder>")),
            said(json!([{ "type": "text", "text": "Look" }, { "type": "image", "source": {} }])),
            said(json!([{ "type": "text", "text": "[Request interrupted by user]" }])),
            said(json!("<task-notification>x</task-notification>")),
            said(json!(
                "<command-name>/clear</command-name><command-args>now</command-args>"
            )),
        ]
        .concat(),
    );
    let page = h.page(0);
    assert_eq!(
        words(&page),
        [
            "you: Hello <b>you</b>",
            "you: Look",
            "mark: interrupted",
            "mark: task",
            "command: /clear now"
        ]
    );
    let two = &page.entries[1];
    let d = detail(&h.root(), ID, two.off, two.part, None, 0).unwrap();
    assert_eq!((d.text.text.as_str(), d.pictures), ("Look", 1));
    let one = &page.entries[0];
    let d = detail(&h.root(), ID, one.off, one.part, None, 0).unwrap();
    assert_eq!(d.text.text, "Hello <b>you</b>");
}

#[test]
fn the_steps_of_another_agent_are_not_taken_for_its_own() {
    let h = Home::new(&line(json!({ "type": "assistant", "isSidechain": true,
        "message": { "content": [{ "type": "text", "text": "x" }] } })));
    assert_eq!(h.page(0).entries, []);
}

#[test]
fn a_record_that_is_gone_says_how_long_they_are_kept() {
    let h = Home::new("");
    std::fs::remove_file(h.file()).unwrap();
    assert_eq!((h.page(0).status, h.page(0).kept_days), ("gone", 30));
    let settings = h.0.path().join(".claude/settings.json");
    std::fs::write(settings, r#"{ "cleanupPeriodDays": 90 }"#).unwrap();
    assert_eq!(h.page(0).kept_days, 90);
    let none = tempfile::tempdir().unwrap();
    assert_eq!(page(none.path(), ID, 0).unwrap().status, "gone");
}

#[test]
fn a_folder_that_was_set_for_claude_is_told_from_the_usual_one() {
    let h = Home::new("");
    let usual = h.root().parent().unwrap().to_path_buf();
    let set = |d: &Path| set_elsewhere(&h.root(), Some(d.as_os_str().to_owned()));
    assert!(set(&h.0.path().join("work")));
    assert!(!set(&usual));
    assert!(!set(&usual.join("")));
    assert!(!set(Path::new("")));
    assert!(!set_elsewhere(&h.root(), None));
}

#[test]
fn only_an_id_is_looked_up() {
    let h = Home::new(TRUE_ONE);
    for bad in ["../x", "", "a/b", r"a\b", "/etc/passwd", "a.jsonl"] {
        assert!(page(&h.root(), bad, 0).is_err(), "{bad}");
        assert!(detail(&h.root(), bad, 0, 0, None, 0).is_err());
        assert!(search(&h.root(), bad, "x", 0).is_err());
    }
}

#[cfg(unix)]
#[test]
fn a_link_out_of_claudes_folder_is_not_followed() {
    let h = Home::new("");
    let away = h.0.path().join("away.jsonl");
    std::fs::rename(h.file(), &away).unwrap();
    std::fs::write(&away, TRUE_ONE).unwrap();
    std::os::unix::fs::symlink(&away, h.file()).unwrap();
    assert_eq!(h.page(0).status, "elsewhere");
    assert_eq!(h.page(0).entries, []);
    assert!(detail(&h.root(), ID, 0, 0, None, 0).is_err());
    assert!(search(&h.root(), ID, "page", 0).is_err());
    // One of the folders is a link: the same.
    std::fs::remove_file(h.file()).unwrap();
    std::fs::remove_dir(h.file().parent().unwrap()).unwrap();
    let other = h.0.path().join("other");
    std::fs::create_dir(&other).unwrap();
    std::fs::rename(&away, other.join(format!("{ID}.jsonl"))).unwrap();
    std::os::unix::fs::symlink(&other, h.root().join("-linked")).unwrap();
    assert_eq!(h.page(0).status, "elsewhere");
    // And with Claude's folder being one as a whole, that is the person's own doing.
    let moved = h.0.path().join("dotfiles");
    std::fs::create_dir_all(moved.join("projects/-a")).unwrap();
    std::fs::write(moved.join(format!("projects/-a/{ID}.jsonl")), TRUE_ONE).unwrap();
    std::fs::remove_dir_all(h.0.path().join(".claude")).unwrap();
    std::os::unix::fs::symlink(&moved, h.0.path().join(".claude")).unwrap();
    assert_eq!(h.page(0).status, "ok");
}

#[cfg(windows)]
#[test]
fn a_folder_on_another_computer_is_not_asked() {
    let h = Home::new("");
    std::fs::remove_file(h.file()).unwrap();
    // Nobody answers there; asking would take seconds.
    let to = Path::new(r"\\192.0.2.1\share\x");
    let link = h.root().join("-far");
    // Only with the right to make links. Wine says it made one, and there is none.
    if std::os::windows::fs::symlink_dir(to, &link).is_err() || link.symlink_metadata().is_err() {
        // Not on the runner, where that right is given: green there means tested.
        let runner = std::env::var_os("GITHUB_ACTIONS").is_some();
        assert!(!runner, "no link could be made, so nothing was tested");
        return;
    }
    let began = std::time::Instant::now();
    assert_eq!(h.page(0).status, "elsewhere");
    assert!(began.elapsed().as_secs() < 2);
}

#[test]
fn a_step_that_is_no_longer_there_is_an_error() {
    let h = Home::new(TRUE_ONE);
    assert!(detail(&h.root(), ID, 3, 0, None, 0).is_err());
    assert!(detail(&h.root(), ID, 1 << 40, 0, None, 0).is_err());
}

#[test]
fn a_record_that_begins_in_the_middle_says_so() {
    let mut first: Value =
        serde_json::from_str(told_by("a", json!("x"), false, json!({ "stdout": "x" })).trim())
            .unwrap();
    first["parentUuid"] = json!("u");
    assert!(Home::new(&line(first)).page(0).begins_later);
    assert!(!Home::new(TRUE_ONE).page(0).begins_later);
}

#[test]
fn a_text_is_found_wherever_it_was_said_and_nowhere_else() {
    let h = Home::new(TRUE_ONE);
    let found = |t: &str| search(&h.root(), ID, t, 0).unwrap().lines;
    let all = h.page(0).entries;
    let you = |t: &str| {
        all.iter()
            .find(|e| matches!(&e.what, What::You { text, .. } if text == t))
            .unwrap()
            .off
    };
    assert_eq!(found("make a PAGE"), [you("Make a page")]);
    // In what a command gave back, and in what it was given.
    let (e, result) = h.tool("Bash", 0);
    assert!(found("echo err").contains(&e.off));
    assert!(found("exit code 3").contains(&result.unwrap()));
    // Not in what a line says about itself.
    assert_eq!(found("parentUuid"), Vec::<u64>::new());
    assert_eq!(found("  "), Vec::<u64>::new());
}

// ─── a file after a step ─────────────────────────────────────────────────────

impl Home {
    fn after(&self, name: &str, nth: usize) -> Vec<After> {
        let (e, result) = self.tool(name, nth);
        after(&self.root(), ID, e.off, e.part, result.unwrap()).unwrap()
    }
}

/// What Claude Code 2.1.358 writes of an edit in a file with tabs. In its patch they are spaces.
#[test]
fn a_file_after_an_edit_is_as_it_was_written() {
    let file = "/home/ada/site/tab.ts";
    let (was, is) = ("\t\ty();", "\t\tz();\n\t\tw();");
    let told = |over: Value| {
        let mut all = json!({ "filePath": file, "oldString": was, "newString": is,
            "originalFile": "a\n\tif (x) {\n\t\ty();\n\t}\nend", "replaceAll": false,
            "structuredPatch": [{ "oldStart": 1, "newStart": 1,
                "lines": [" a", "   if (x) {", "-    y();", "+    z();", "+    w();", "   }"] }] });
        all.as_object_mut()
            .unwrap()
            .extend(over.as_object().unwrap().clone());
        all
    };
    let edit = |over: Value| {
        let h = Home::new(
            &(asked(
                "t",
                "Edit",
                json!({ "file_path": file, "old_string": was, "new_string": is }),
            ) + &told_by("t", json!("done"), false, told(over))),
        );
        h.after("Edit", 0).remove(0)
    };
    let part = Part {
        was: was.into(),
        is: is.into(),
    };
    let one = edit(json!({}));
    assert_eq!(one.path, file);
    assert_eq!(
        one.whole.as_deref(),
        Some("a\n\tif (x) {\n\t\tz();\n\t\tw();\n\t}\nend")
    );
    assert_eq!(one.parts, std::slice::from_ref(&part));
    // Without the file before, or with one that doesn't fit, only the place is known.
    for over in [
        json!({ "originalFile": null }),
        json!({ "originalFile": "something else" }),
    ] {
        let one = edit(over);
        assert_eq!((one.whole, one.parts), (None, vec![part.clone()]));
    }
    let all = edit(
        json!({ "oldString": "a", "newString": "$1", "originalFile": "a a", "replaceAll": true }),
    );
    assert_eq!(all.whole.as_deref(), Some("$1 $1"));
    // One edit can't make gigabytes of a few lines.
    let grows = json!({ "oldString": "a", "newString": "b".repeat(100_000),
        "originalFile": "a".repeat(100_000), "replaceAll": true });
    assert_eq!(edit(grows).whole, None);
}

#[test]
fn a_file_after_other_steps() {
    let file = "/home/ada/site/a.txt";
    let edits = json!([{ "old_string": "one", "new_string": "1" }, { "old_string": "two", "new_string": "2" }]);
    let h = Home::new(
        &(asked(
            "w",
            "Write",
            json!({ "file_path": file, "content": "one two\n" }),
        ) + &told_by(
            "w",
            json!("done"),
            false,
            json!({ "type": "create", "filePath": file,
                "content": "one two\n", "structuredPatch": [], "originalFile": null }),
        ) + &asked(
            "m",
            "MultiEdit",
            json!({ "file_path": file, "edits": edits }),
        ) + &told_by(
            "m",
            json!("done"),
            false,
            json!({ "filePath": file, "originalFile": "one two\n" }),
        ) + &asked("r", "Bash", json!({ "command": "ls" }))
            + &told_by(
                "r",
                json!("a.txt"),
                false,
                json!({ "stdout": "a.txt", "filePath": file, "content": "x" }),
            )),
    );
    assert_eq!(h.after("Write", 0)[0].whole.as_deref(), Some("one two\n"));
    assert_eq!(h.after("MultiEdit", 0)[0].whole.as_deref(), Some("1 2\n"));
    assert_eq!(h.after("Bash", 0), []);
    // Not in the middle of a line, and not of another record.
    let (e, result) = h.tool("Write", 0);
    assert!(after(&h.root(), ID, e.off + 1, 0, result.unwrap()).is_err());
    assert!(after(&h.root(), ID, e.off, 0, 7).is_err());
    let none = "99999999-2222-4333-8444-555555555555";
    assert!(after(&h.root(), none, e.off, 0, result.unwrap()).is_err());
}

#[test]
fn a_page_says_which_model_was_at_work() {
    let said = |model: &str, side: bool| {
        line(json!({ "type": "assistant", "isSidechain": side,
            "message": { "model": model, "content": [{ "type": "text", "text": "x" }] } }))
    };
    let h = Home::new(
        &(said("claude-one", false) + &said("claude-two", true) + &said("<synthetic>", false)),
    );
    assert_eq!(h.page(0).model.as_deref(), Some("claude-one"));
    assert_eq!(Home::new("").page(0).model, None);
}

// ─── what an agent did ───────────────────────────────────────────────────────

const HELPER: &str = "a50e9b6a9ff63af28";
const INNER: &str = "a93515049f31353ff";

fn agent(call: &str, id: Option<&str>) -> Agent {
    Agent {
        call: call.into(),
        id: id.map(Into::into),
    }
}

/// As Claude Code 2.1.358 keeps them: each beside the session, an agent's own agent too, and in
/// another file which call began it.
fn with_agents() -> Home {
    let own = |what: &str, text: &str| {
        line(json!({ "type": what, "isSidechain": true, "message": { "model": "small",
            "content": [{ "type": "text", "text": text }] } }))
    };
    let h = Home::new(
        &(asked("toolu_1", "Agent", json!({ "description": "Look", "prompt": "Look at a.txt" }))
            + &told_by("toolu_1", json!("launched"), false,
                json!({ "status": "async_launched", "agentId": HELPER }))
            + &asked("toolu_9", "Agent", json!({ "description": "Not one that is kept" }))
            + &told_by("toolu_9", json!("done"), false, json!({ "agentId": "../../x" }))),
    );
    let all = h.agents();
    std::fs::create_dir_all(&all).unwrap();
    for (id, call, said) in [(HELPER, "toolu_1", "outer"), (INNER, "toolu_2", "inner")] {
        let text = own("user", &format!("task of {said}")) + &own("assistant", said);
        std::fs::write(all.join(format!("agent-{id}.jsonl")), text).unwrap();
        let about = json!({ "agentType": "general-purpose", "toolUseId": call }).to_string();
        std::fs::write(all.join(format!("agent-{id}.meta.json")), about).unwrap();
    }
    h
}

impl Home {
    fn agents(&self) -> PathBuf {
        self.file().with_extension("").join("subagents")
    }

    fn of(&self, agent: &Agent) -> Page {
        let root = self.root();
        page(Place::Agent(&Place::Here(&root), agent), ID, 0).unwrap()
    }
}

#[test]
fn an_agents_own_steps_are_read_from_its_own_record() {
    let h = with_agents();
    let ids: Vec<Option<String>> = h
        .page(0)
        .entries
        .into_iter()
        .filter_map(|e| match e.what {
            What::Result { agent, .. } => Some(agent),
            _ => None,
        })
        .collect();
    assert_eq!(ids, [Some(HELPER.to_string()), None]);

    let outer = ["you: task of outer", "said: outer"];
    let inner = ["you: task of inner", "said: inner"];
    for (call, id, want) in [
        ("toolu_1", Some(HELPER), outer),
        // While it works, only the call is known.
        ("toolu_1", None, outer),
        ("toolu_2", None, inner),
        ("toolu_2", Some("abc"), inner),
    ] {
        let page = h.of(&agent(call, id));
        assert_eq!((page.status, page.model.as_deref()), ("ok", Some("small")));
        assert_eq!(words(&page), want);
    }
    let root = h.root();
    let (here, one) = (Place::Here(&root), agent("toolu_2", None));
    let place = Place::Agent(&here, &one);
    let second = h.of(&one).entries[1].off;
    assert_eq!(detail(place, ID, second, 0, None, 0).unwrap().text.text, "inner");
    assert_eq!(search(place, ID, "INNER", 0).unwrap().lines, [0, second]);
    // The session's own don't get longer by it.
    assert_eq!(h.page(0).entries.len(), 4);
    assert!(search(&h.root(), ID, "inner", 0).unwrap().lines.is_empty());
}

#[test]
fn an_agent_without_a_record_says_so() {
    let h = with_agents();
    assert_eq!(h.of(&agent("toolu_7", None)).status, "noAgent");
    assert_eq!(h.of(&agent("toolu_7", Some("abc"))).status, "noAgent");
    let root = h.root();
    let here = Place::Here(&root);
    for bad in [
        agent("", None),
        agent("a/b", None),
        agent("a\"b", None),
        agent("toolu_1", Some("")),
        agent("toolu_1", Some("../../x")),
        agent("toolu_1", Some("ABC")),
        agent("toolu_1", Some("a.b")),
    ] {
        assert!(page(Place::Agent(&here, &bad), ID, 0).is_err(), "{bad:?}");
    }
    let one = agent("toolu_1", None);
    let twice = Place::Agent(&here, &one);
    assert!(page(Place::Agent(&twice, &one), ID, 0).is_err());
    std::fs::remove_file(h.file()).unwrap();
    assert_eq!(h.of(&one).status, "gone");
}

#[cfg(unix)]
#[test]
fn no_link_to_an_agents_record_is_followed() {
    use std::os::unix::fs::symlink;
    let one = agent("toolu_1", Some(HELPER));
    let elsewhere = tempfile::tempdir().unwrap();
    let h = with_agents();
    let file = h.agents().join(format!("agent-{HELPER}.jsonl"));
    let moved = elsewhere.path().join("x.jsonl");
    std::fs::rename(&file, &moved).unwrap();
    symlink(&moved, &file).unwrap();
    assert_eq!(h.of(&one).status, "noAgent");
    for whole in [false, true] {
        let h = with_agents();
        let folder = match whole {
            true => h.file().with_extension(""),
            false => h.agents(),
        };
        let moved = elsewhere.path().join(format!("{whole}"));
        std::fs::rename(&folder, &moved).unwrap();
        symlink(&moved, &folder).unwrap();
        assert_eq!(h.of(&one).status, "noAgent");
    }
}

#[test]
fn a_page_says_what_it_had_cost() {
    let cost = |usd: f64| {
        line(json!({ "type": "cost-state", "sessionId": ID, "totalCostUSD": usd,
            "totalAPIDuration": 15, "modelUsage": {}, "hasUnknownModelCost": false }))
    };
    let h = Home::new(&(cost(0.5) + &asked("t", "Bash", json!({ "command": "ls" })) + &cost(1.12)));
    let page = h.page(0);
    assert_eq!((page.cost, page.entries.len()), (Some(1.12), 1));
    assert_eq!(h.page(page.next).cost, None);
}
