use super::*;
use serde_json::json;

// Written by the real host with the real engines (Claude Code 2.1.358, OpenCode 1.19.6, Codex
// 0.179.0) and a scripted model: allowed, refused, failed, files, a question, another agent,
// nothing asked, stopped, a terminal, and a server that was killed.
const CLAUDE: &str = include_str!("../../testdata/conversation-logs/claude-code.ndjson");
const OPENCODE: &str = include_str!("../../testdata/conversation-logs/opencode.ndjson");
const CODEX: &str = include_str!("../../testdata/conversation-logs/codex.ndjson");

/// Made up, in the same form: one to look at.
const STORY: &str = include_str!("../../testdata/conversation-logs/story.ndjson");

struct Of(tempfile::TempDir);

impl Of {
    fn new(log: &str) -> Self {
        let of = Of(tempfile::tempdir().unwrap());
        std::fs::write(of.path(), log).unwrap();
        of
    }

    fn events(all: &[Value]) -> Self {
        let mut log = format!(
            "{}\n",
            json!({ "session": "s", "epoch": "e", "version": 1 })
        );
        for (i, e) in all.iter().enumerate() {
            let line = json!({ "seq": i + 1, "time": 1_798_506_300_000i64 + i as i64, "event": e });
            log.push_str(&format!("{line}\n"));
        }
        Self::new(&log)
    }

    fn path(&self) -> PathBuf {
        self.0.path().join("s.events.ndjson")
    }

    fn entries(&self) -> Vec<Entry> {
        page(&self.path(), 0).unwrap().entries
    }

    fn off(&self, is: impl Fn(&What) -> bool, nth: usize) -> u64 {
        let all = self.entries();
        let mut found = all.iter().filter(|e| is(&e.what));
        found.nth(nth).unwrap().off
    }

    fn call(&self, about: &str) -> Detail {
        let is = |w: &What| matches!(w, What::Call { target, .. } if target.contains(about));
        detail(&self.path(), self.off(is, 0), None, 0).unwrap()
    }
}

fn told(all: &[Entry]) -> Vec<String> {
    let who = |by: &Option<By>| match by {
        Some(By { name, owner }) => format!("{} {owner:?}", name.as_deref().unwrap_or("?")),
        None => "nobody".into(),
    };
    let mut calls = std::collections::HashMap::new();
    all.iter()
        .filter_map(|e| {
            Some(match &e.what {
                What::Wrote { by, .. } => format!("wrote ({})", who(by)),
                What::Call {
                    id,
                    target,
                    act,
                    added,
                    removed,
                    parent,
                    ..
                } => {
                    calls.insert(id.clone(), target.clone());
                    let by = if parent.is_some() { "agent's " } else { "" };
                    format!("{by}{act:?} {target} +{added} -{removed}")
                }
                What::Result { id, ok, exit, .. } => {
                    format!(
                        "{} {}{}",
                        if *ok { "did" } else { "didn't" },
                        calls[id],
                        exit.map(|e| format!(", exit {e}")).unwrap_or_default()
                    )
                }
                What::Asked { call, .. } => format!("may it: {}", calls[call]),
                What::Question { text, .. } => format!("asks: {text}"),
                What::Answered { outcome, by, .. } => format!("{outcome} by {}", who(by)),
                What::Mode { mode } => format!("mode {mode}"),
                What::Terminal { by } => format!("terminal, {}", who(by)),
                What::Back { reason } => format!("back: {reason}"),
                What::Ended { reason, .. } if reason != "end_turn" => format!("ended: {reason}"),
                What::Notice { code, .. } => format!("notice {code}"),
                What::Other { name } => format!("other {name}"),
                _ => return None,
            })
        })
        .collect()
}

/// The same work, told the same way with each engine, but for what they do differently.
#[test]
fn a_true_log_is_told_step_by_step() {
    for (engine, log) in [("claude", CLAUDE), ("opencode", OPENCODE), ("codex", CODEX)] {
        let of = Of::new(log);
        let p = page(&of.path(), 0).unwrap();
        assert_eq!((p.status, p.next, p.restarted), ("ok", p.size, false));
        assert_eq!(p.size, log.len() as u64);
        let all = told(&p.entries).join("\n");
        for part in [
            "wrote (Desk Some(true))\nRun printf '\\033[31mred\\033[0m\\n'; touch allowed.txt +0 -0\n\
             may it: printf '\\033[31mred\\033[0m\\n'; touch allowed.txt\nallowed by Desk Some(true)\n\
             did printf",
            "may it: touch denied.txt\ndenied by Desk Some(true)\ndidn't touch denied.txt\n",
            "may it: /home/ada/site/index.html\nallowed by Desk Some(true)\n\
             did /home/ada/site/index.html\n",
            "Edit /home/ada/site/index.html +3 -0\n",
            "Edit /home/ada/site/index.html +1 -1\n",
            "asks: Which colour?\nanswered by Desk Some(true)\n",
            "mode bypassPermissions\nwrote (Desk Some(true))\nRun touch skipped.txt +0 -0\n\
             did touch skipped.txt\nmode default\n",
            "may it: touch never.txt\ncancelled by nobody\n",
            "ended: cancelled\n",
            "terminal, Desk Some(true)\nback: ended\n",
            "may it: touch killed.txt\ninterrupted by nobody\nended: interrupted\n",
        ] {
            assert!(all.contains(part), "{engine}: no\n{part}\nin\n{all}");
        }
        assert!(!all.contains("other "), "{engine}: {all}");
        if engine != "codex" {
            assert!(
                all.contains("agent's Run touch by-agent.txt"),
                "{engine}: {all}"
            );
            assert!(
                all.contains("may it: touch by-agent.txt"),
                "{engine}: {all}"
            );
        }
        // Only Claude says it.
        assert_eq!(all.contains(", exit 3"), engine == "claude", "{engine}");
        assert!(p.entries.iter().all(|e| e.at.is_some()));
    }
}

#[test]
fn a_step_is_shown_in_full() {
    for (engine, log) in [("claude", CLAUDE), ("opencode", OPENCODE), ("codex", CODEX)] {
        let of = Of::new(log);
        let run = of.call("allowed.txt");
        assert!(run.text.text.starts_with("printf"), "{engine}");
        // Its terminal codes are for the window to take out.
        assert!(
            run.output.text.contains("\u{1b}[31mred"),
            "{engine}: {run:?}"
        );
        let failed = of.call("exit 3");
        assert!(
            failed.output.text.contains("out\nerr"),
            "{engine}: {failed:?}"
        );
        let new = of.call("index.html");
        assert_eq!(new.files.len(), 1, "{engine}");
        assert_eq!(new.files[0].was, None, "{engine}");
        assert_eq!(
            new.files[0].is.as_deref(),
            Some("one\ntwo\nthree\n"),
            "{engine}"
        );
        let is_edit = |w: &What| matches!(w, What::Call { removed: 1, .. });
        let edit = detail(&of.path(), of.off(is_edit, 0), None, 0).unwrap();
        let (was, is) = (edit.files[0].was.as_deref(), edit.files[0].is.as_deref());
        assert_eq!(changed(was.unwrap(), is.unwrap()), Some((1, 1)), "{engine}");

        let all = of.entries();
        let asked = |w: &What| matches!(w, What::Question { .. });
        let i = all.iter().position(|e| asked(&e.what)).unwrap();
        let answer = all[i + 1].off;
        let q = detail(&of.path(), all[i].off, Some(answer), 0).unwrap();
        assert!(
            q.text.text.starts_with("Which colour?\n  Red"),
            "{engine}: {q:?}"
        );
        assert_eq!(q.output.text, "Green", "{engine}");
        let back = of.off(|w| matches!(w, What::Back { .. }), 0);
        let back = detail(&of.path(), back, None, 0).unwrap();
        assert!(
            back.text.text.starts_with("Back from the terminal."),
            "{engine}"
        );
    }
}

fn piece(text: &str, message: &str) -> Value {
    json!({ "sessionUpdate": "agent_message_chunk", "messageId": message,
        "content": { "type": "text", "text": text } })
}

#[test]
fn a_message_in_pieces_is_one() {
    let theirs = |mut e: Value| {
        e["_meta"] = json!({ "ikenga": { "parentToolUseId": "t0" } });
        e
    };
    let over =
        json!({ "sessionUpdate": "tool_call_update", "toolCallId": "old", "status": "completed" });
    let of = Of::events(&[
        json!({ "type": "turn_started", "turn_id": "t", "mode": "auto" }),
        piece("The new head", "m1"),
        json!({ "sessionUpdate": "usage_update" }),
        theirs(piece("not mine", "x")),
        over,
        piece("line is in.", "m1"),
        piece("Another", "m2"),
        json!({ "sessionUpdate": "tool_call", "toolCallId": "t1", "kind": "read", "title": "Read" }),
        piece(" and after", "m2"),
    ]);
    let all = of.entries();
    assert_eq!(
        all[0].what,
        What::Turn {
            mode: Some("auto".into())
        }
    );
    let first = of.off(|w| matches!(w, What::Piece { .. }), 0);
    let says = |off| detail(&of.path(), off, None, 0).unwrap().text.text;
    assert_eq!(says(first), "The new headline is in.");
    assert_eq!(
        says(of.off(|w| matches!(w, What::Piece { .. }), 3)),
        "Another"
    );
    assert_eq!(
        says(of.off(|w| matches!(w, What::Piece { .. }), 4)),
        "and after"
    );
    // Found where it begins, though no piece has the word.
    let found = search(&of.path(), "HEADLINE", 0).unwrap();
    assert_eq!(found.lines, [first]);
    // An agent's words are its own, and the message around them isn't cut by them.
    let theirs = of.off(|w| matches!(w, What::Piece { parent: Some(_), .. }), 0);
    assert_eq!(says(theirs), "not mine");
    assert_eq!(search(&of.path(), "not mine", 0).unwrap().lines, [theirs]);
}

/// The work must grow with the answer, not with its square: that would be many times the limit.
#[test]
fn an_answer_in_very_many_pieces_is_looked_through_once() {
    let mut all: Vec<Value> = (0..40_000)
        .map(|i| piece(&format!("word{i} "), "m"))
        .collect();
    all.push(json!({ "sessionUpdate": "tool_call", "toolCallId": "t", "kind": "read" }));
    let of = Of::events(&all);
    let first = of.entries()[0].off;
    let began = std::time::Instant::now();
    let found = |text: &str| search(&of.path(), text, 0).unwrap().lines;
    assert_eq!(found("word39998 word39999"), [first]);
    assert_eq!(found("no such word"), [0u64; 0]);
    let all = detail(&of.path(), first, None, 0).unwrap().text.all;
    assert!(all > 300_000);
    let took = began.elapsed();
    assert!(took.as_secs() < 8, "it took {took:?}");
}

#[test]
fn a_call_is_put_together_from_its_events() {
    let update = |more: Value| {
        let mut e = json!({ "sessionUpdate": "tool_call_update", "toolCallId": "c" });
        e.as_object_mut()
            .unwrap()
            .extend(more.as_object().unwrap().clone());
        e
    };
    let text = |t: &str| json!([{ "type": "content", "content": { "type": "text", "text": t } }]);
    let of = Of::events(&[
        json!({ "sessionUpdate": "tool_call", "toolCallId": "c", "kind": "execute", "title": "Shell",
            "status": "pending" }),
        update(json!({ "rawInput": { "command": ["ls", "-l"] } })),
        update(json!({ "status": "in_progress", "content": text("half") })),
        json!({ "sessionUpdate": "tool_call", "toolCallId": "other", "kind": "read" }),
        update(json!({ "status": "completed", "content": text("whole"),
            "_meta": { "ikenga": { "truncated": true, "fullBytes": 9 } } })),
        update(json!({ "status": "completed", "content": text("of another") })),
    ]);
    let all = of.entries();
    assert!(matches!(&all[0].what, What::Call { act: Act::Run, name, .. } if name == "Shell"));
    assert_eq!(
        all[1].what,
        What::Given {
            id: "c".into(),
            target: "ls -l".into()
        }
    );
    let d = detail(&of.path(), all[0].off, None, 0).unwrap();
    assert_eq!(
        (d.text.text.as_str(), d.output.text.as_str(), d.cut),
        ("ls -l", "whole", true)
    );
}

#[test]
fn half_a_line_waits_and_nothing_is_repaired() {
    let of = Of::events(&[piece("one", "m"), piece("two", "m")]);
    let whole = std::fs::read_to_string(of.path()).unwrap();
    for cut in [whole.len() - 1, whole.len() - 20] {
        std::fs::write(of.path(), &whole[..cut]).unwrap();
        let p = page(&of.path(), 0).unwrap();
        assert_eq!(p.entries.len(), 1);
        assert!(p.next < p.size);
        let first = p.entries[0].off;
        assert_eq!(detail(&of.path(), first, None, 0).unwrap().text.text, "one");
        assert_eq!(search(&of.path(), "two", 0).unwrap().lines, [0u64; 0]);
        assert_eq!(
            std::fs::read(of.path()).unwrap().len(),
            cut,
            "it was written to"
        );
        std::fs::write(of.path(), &whole).unwrap();
        let rest = page(&of.path(), p.next).unwrap();
        assert_eq!(
            (rest.entries.len(), rest.next, rest.restarted),
            (1, rest.size, false)
        );
    }
}

#[test]
fn another_log_says_so_and_none_is_none() {
    let of = Of::new(CLAUDE);
    let first = page(&of.path(), 0).unwrap();
    std::fs::write(of.path(), CODEX).unwrap();
    let second = page(&of.path(), 0).unwrap();
    assert!(first.epoch.is_some() && first.epoch != second.epoch);
    assert!(page(&of.path(), 7).unwrap().restarted);
    assert!(page(&of.path(), 1 << 40).unwrap().restarted);
    for not in ["", "\n", "no log\n", "{}\n", "{\"epoch\":\"e\"}"] {
        std::fs::write(of.path(), not).unwrap();
        assert_eq!(page(&of.path(), 0).unwrap().status, "gone", "{not:?}");
        assert!(detail(&of.path(), 0, None, 0).is_err());
        assert!(search(&of.path(), "a", 0).is_err());
    }
    std::fs::remove_file(of.path()).unwrap();
    assert_eq!(page(&of.path(), 0).unwrap().status, "gone");
    assert!(!of.path().exists(), "one was made");
    assert_eq!(page(Path::new(""), 0).unwrap().status, "gone");
}

#[cfg(unix)]
#[test]
fn a_link_is_not_followed() {
    let of = Of::new(CLAUDE);
    let away = of.0.path().join("away");
    std::fs::rename(of.path(), &away).unwrap();
    std::os::unix::fs::symlink(&away, of.path()).unwrap();
    assert_eq!(page(&of.path(), 0).unwrap().status, "gone");
}

#[test]
fn a_long_log_comes_in_pieces() {
    let of = Of::new(OPENCODE);
    let (mut all, mut from, mut calls) = (Vec::new(), 0, 0);
    loop {
        let p = page_of(&of.path(), from, 2_000).unwrap();
        assert!(!p.restarted && p.next > from);
        all.extend(p.entries);
        (from, calls) = (p.next, calls + 1);
        if p.next == p.size {
            break;
        }
    }
    assert!(calls > 5);
    assert_eq!(all, of.entries());
}

#[test]
fn who_answered_is_what_the_log_says() {
    let answered = |by: Value| {
        let e =
            json!({ "type": "ask_resolved", "request_id": "r", "outcome": "allowed", "by": by });
        match Of::events(&[e]).entries().remove(0).what {
            What::Answered { by, .. } => by.map(|b| (b.name, b.owner)),
            other => panic!("{other:?}"),
        }
    };
    let phone = Some("Pixel 8".to_string());
    let who = |via: &str, owner: Value| json!({ "via": via, "name": "Pixel 8", "owner": owner });
    assert_eq!(
        answered(who("device", json!(true))),
        Some((phone.clone(), Some(true)))
    );
    assert_eq!(
        answered(who("device", json!(false))),
        Some((phone.clone(), Some(false)))
    );
    // From before that was noted: it could have been a member of a shared project.
    assert_eq!(
        answered(who("device", Value::Null)),
        Some((phone.clone(), None))
    );
    assert_eq!(
        answered(who("operator", Value::Null)),
        Some((phone, Some(true)))
    );
    assert_eq!(answered(Value::Null), None);
}

#[test]
fn what_is_strange_never_breaks_the_list() {
    let of = Of::events(&[
        json!({ "type": "brand_new", "x": 1 }),
        json!({ "type": "unsupported", "engine_type": "odd" }),
        json!(null),
        json!([1]),
        json!({ "sessionUpdate": "tool_call" }),
        json!({ "sessionUpdate": "tool_call_update", "toolCallId": 5, "status": "completed" }),
        json!({ "type": "user_message", "content": "no list" }),
        json!({ "type": "question_opened", "questions": [1, { "options": "x" }] }),
        json!({ "sessionUpdate": "agent_message_chunk", "content": 3 }),
    ]);
    let mut raw = std::fs::read(of.path()).unwrap();
    raw.extend(b"not json\n\xff\xfe\n");
    std::fs::write(of.path(), raw).unwrap();
    let all = of.entries();
    assert_eq!(all.len(), 11);
    assert_eq!(
        all[0].what,
        What::Other {
            name: "brand_new".into()
        }
    );
    for e in &all {
        let _ = detail(&of.path(), e.off, Some(e.off), 0).unwrap();
    }
    assert!(detail(&of.path(), 0, None, 0).is_err());
    assert!(detail(&of.path(), 3, None, 0).is_err());
    search(&of.path(), "x", 0).unwrap();
}

#[test]
fn the_lines_of_a_change_are_counted_by_the_shortest_way() {
    for (old, new, n) in [
        ("", "", (0, 0)),
        ("a\nb\nc\n", "a\nb\nc\n", (0, 0)),
        ("", "a\nb\n", (2, 0)),
        ("a\nb\n", "", (0, 2)),
        ("a\nb\nc\n", "a\nx\nc\n", (1, 1)),
        ("a\nb\nc\nd\ne\n", "b\nc\nx\ny\ne\n", (2, 2)),
        ("a\nb\na\nb\n", "b\na\nb\na\n", (1, 1)),
    ] {
        assert_eq!(changed(old, new), Some(n), "{old:?} -> {new:?}");
    }
    let many = |c: char| (0..3_000).map(|i| format!("{c}{i}\n")).collect::<String>();
    assert_eq!(changed(&many('a'), &many('b')), None);
}

/// Only a new file is known as a whole. Of others the log has what changed.
#[test]
fn a_file_after_an_edit() {
    for (log, was, is) in [
        (CLAUDE, "two", "2"),
        (OPENCODE, "two", "2"),
        (CODEX, "one\ntwo\nthree\n", "one\n2\nthree\n"),
    ] {
        let of = Of::new(log);
        let edit = |w: &What| matches!(w, What::Call { act: Act::Edit, .. });
        let after = |nth| after(&of.path(), of.off(edit, nth)).unwrap().remove(0);
        assert_eq!(after(0).whole.as_deref(), Some("one\ntwo\nthree\n"));
        let (was, is) = (was.into(), is.into());
        assert_eq!(
            (after(1).whole, after(1).parts),
            (None, vec![Part { was, is }])
        );
    }
    let diff = |was: Option<String>, is: String| json!([{ "type": "diff", "path": "/w/a", "oldText": was, "newText": is }]);
    let of = |content: Value| {
        let of = Of::events(&[
            json!({ "sessionUpdate": "tool_call", "toolCallId": "c", "kind": "edit" }),
            json!({ "sessionUpdate": "tool_call_update", "toolCallId": "d", "content": diff(None, "x".into()) }),
            json!({ "sessionUpdate": "tool_call_update", "toolCallId": "c", "status": "completed", "content": content }),
        ]);
        let all = after(&of.path(), of.entries()[0].off).unwrap();
        assert!(after(&of.path(), 5).is_err());
        all
    };
    let late = of(diff(None, "all".into()));
    assert_eq!(late[0].whole.as_deref(), Some("all"));
    // The host cuts at 64 KB, which isn't all of it.
    let cut = of(diff(None, "é".repeat(32 * 1024)));
    assert_eq!((&cut[0].whole, cut[0].parts.len()), (&None, 0));
    assert_eq!(of(json!([])), []);
}

/// Two agents and the engine speak at once. Each one's message is whole, and says whose it is.
#[test]
fn what_agents_say_is_told_apart() {
    let said = |parent: Option<&str>, message: &str, text: &str| {
        let mut e = piece(text, message);
        if let Some(p) = parent {
            e["_meta"] = json!({ "ikenga": { "parentToolUseId": p } });
        }
        e
    };
    let of = Of::events(&[
        said(Some("a"), "m1", "first "),
        said(Some("b"), "m2", "second "),
        said(None, "m3", "own "),
        said(Some("a"), "m1", "half"),
        json!({ "sessionUpdate": "tool_call", "toolCallId": "c", "kind": "execute",
            "_meta": { "ikenga": { "parentToolUseId": "b" } }, "rawInput": { "command": "ls secret" } }),
        said(None, "m3", "words"),
        said(Some("b"), "m2", "half"),
    ]);
    let all = of.entries();
    let parents: Vec<Option<&str>> = all
        .iter()
        .map(|e| match &e.what {
            What::Piece { parent, .. } | What::Call { parent, .. } => parent.as_deref(),
            other => panic!("{other:?}"),
        })
        .collect();
    let want = [Some("a"), Some("b"), None, Some("a"), Some("b"), None, Some("b")];
    assert_eq!(parents, want);
    let text = |i: usize| detail(&of.path(), all[i].off, None, 0).unwrap().text.text;
    assert_eq!(text(0), "first half");
    // A call of its own ends what it said; one of another doesn't.
    assert_eq!(text(1), "second");
    assert_eq!(text(2), "own words");
    let found = |t: &str| search(&of.path(), t, 0).unwrap().lines;
    assert_eq!(found("first half"), [all[0].off]);
    assert_eq!(found("own words"), [all[2].off]);
    assert!(found("second half").is_empty());
    assert_eq!(found("secret"), [all[4].off]);
}

/// What this answers for the true logs, for the tests of the window (`src/shell/replay`,
/// `e2e/replay-conversation.spec.ts`). Written anew with `IKENGA_UPDATE_GENERATED=1`.
#[test]
fn the_windows_tests_have_what_this_answers() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let dir = dir.join("src/server/shared/testdata/conversation-logs");
    for (name, log) in [
        ("claude-code", CLAUDE),
        ("opencode", OPENCODE),
        ("codex", CODEX),
        ("story", STORY),
    ] {
        let of = Of::new(log);
        let page = page(&of.path(), 0).unwrap();
        let end = |id: &str| {
            let is_end = |e: &&Entry| matches!(&e.what, What::Answered { id: i, .. } if i == id);
            page.entries.iter().find(is_end).map(|e| e.off)
        };
        let steps: serde_json::Map<String, Value> = page
            .entries
            .iter()
            .map(|e| {
                let result = match &e.what {
                    What::Question { id, .. } => end(id),
                    _ => None,
                };
                let d = detail(&of.path(), e.off, result, 0).unwrap();
                (e.off.to_string(), json!(d))
            })
            .collect();
        let now = format!(
            "{}\n",
            serde_json::to_string(&json!({ "page": page, "steps": steps })).unwrap()
        );
        let file = dir.join(format!("{name}.answers.json"));
        if std::env::var_os("IKENGA_UPDATE_GENERATED").is_some() {
            std::fs::write(&file, &now).unwrap();
        }
        let kept = std::fs::read_to_string(&file)
            .unwrap()
            .replace("\r\n", "\n");
        assert!(kept == now, "{name}: write it anew");
    }
}
