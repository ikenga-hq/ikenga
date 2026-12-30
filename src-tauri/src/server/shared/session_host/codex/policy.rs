//! Who answers when Codex wants to do something: the same table OpenCode has
//! (`opencode::policy`), and the same places.
//!
//! Codex has no tools for reading or searching. It does both with commands,
//! so a command that can only look, at things in the project, counts as
//! looking ([`only_looks`]). That list is short on purpose: what isn't
//! recognised is asked about.

use std::path::Path;

use super::super::opencode::policy::{self_or_attached, sets_up_what_runs};
pub use super::super::opencode::policy::{Place, Verdict};
use super::super::opencode::wire::patched;
use super::wire::Call;
use crate::server::shared::acp_mode::AcpSessionMode;

/// Codex's own tools that touch nothing themselves, as its hooks name them.
/// What a subagent does is asked about when it does it.
const HARMLESS: &[&str] = &[
    "update_plan",
    "request_user_input",
    "request_user_input_async",
    "message_userrequest_user_input",
    "list_agent_models",
    "list_mcp_resources",
    "list_mcp_resource_templates",
    "tool_search",
    "get_context_remaining",
    "sleep",
    "clocksleep",
    "curr_time",
    "clockcurr_time",
    "spawn_agent",
    "wait_agent",
    "collaborationspawn_agent",
    "collaborationsend_message",
    "collaborationfollowup_task",
    "collaborationwait_agent",
    "collaborationinterrupt_agent",
    "collaborationlist_agents",
    "multi_agent_v1spawn_agent",
    "multi_agent_v1send_input",
    "multi_agent_v1wait_agent",
    "multi_agent_v1resume_agent",
    "multi_agent_v1close_agent",
];

/// Decide `call`. `settled`: a person already allowed this very call.
pub fn decide(call: &Call, mode: AcpSessionMode, place: &Place, settled: bool) -> Verdict {
    let editing = matches!(call.tool.as_str(), "Edit" | "Write");
    if editing && mode == AcpSessionMode::Plan {
        return Verdict::Refuse(
            "Not while planning: the person chose a mode that changes nothing.",
        );
    }
    if mode == AcpSessionMode::BypassPermissions {
        // Codex's own rules come after this, and still count.
        return Verdict::Allow;
    }
    let paths = &call.paths;
    let fine = settled
        || match call.tool.as_str() {
            "Bash" => {
                call.shell_is_known && only_looks(&call.command, &call.cwd, |p| place_ok(place, p))
            }
            "Read" => !paths.is_empty() && paths.iter().all(|p| place_ok(place, p)),
            "Edit" | "Write" => {
                mode == AcpSessionMode::Auto
                    && !paths.is_empty()
                    && paths
                        .iter()
                        .all(|p| place.is_plain(p) && !sets_up_what_runs(p))
            }
            tool => HARMLESS.contains(&tool),
        };
    if fine {
        Verdict::Allow
    } else {
        Verdict::Ask
    }
}

fn place_ok(place: &Place, path: &str) -> bool {
    self_or_attached(place, path)
}

/// `path` from `cwd`, as Codex takes it.
pub fn absolute(cwd: &str, path: &str) -> String {
    // `C:\x` is absolute wherever this runs.
    let drive = path.as_bytes().get(1) == Some(&b':');
    if drive || cwd.is_empty() || Path::new(path).is_absolute() || path.starts_with('/') {
        return path.to_string();
    }
    format!("{}/{path}", cwd.trim_end_matches(['/', '\\']))
}

/// The files of a patch, by their whole path.
pub fn patch_paths(cwd: &str, patch: &str) -> Vec<String> {
    let files = patched(patch).into_iter();
    files.map(|f| absolute(cwd, &f.path)).collect()
}

/// Whether running `command` in `cwd` can only show things in places that
/// are `ok`. Plain words and pipes; no variables, wildcards, redirections or
/// anything else a shell would act on.
fn only_looks(command: &str, cwd: &str, ok: impl Fn(&str) -> bool) -> bool {
    let Some(parts) = plain_commands(command) else {
        return false;
    };
    // GNU programs take options anywhere, also behind the files. What looks
    // like one is never a file, whichever program it is for.
    let ok = |path: &str| !path.starts_with('-') && ok(&absolute(cwd, path));
    let file = |path: &str| ok(path) && Path::new(&absolute(cwd, path)).is_file();
    // Without a path they look around where they are.
    ok(cwd) && !parts.is_empty() && parts.iter().all(|words| looks(words, &ok, &file))
}

fn looks(words: &[String], ok: &impl Fn(&str) -> bool, file: &impl Fn(&str) -> bool) -> bool {
    let Some((program, args)) = words.split_first() else {
        return false;
    };
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    match program.as_str() {
        "pwd" => args.is_empty(),
        "echo" | "true" => true,
        // Letters only: none of theirs takes a file or runs anything.
        "cat" | "ls" | "nl" | "wc" => args.iter().all(|a| {
            if a.starts_with('-') {
                letters(a, |_| true)
            } else {
                ok(a)
            }
        }),
        // A count is taken for a file that isn't there, which is harmless.
        "head" | "tail" => args.iter().all(|a| {
            if a.starts_with('-') {
                a[1..]
                    .bytes()
                    .all(|b| b.is_ascii_digit() || b"ncqv".contains(&b))
            } else {
                ok(a.trim_start_matches('+'))
            }
        }),
        // Only `sed -n 'N,Mp' file…`: its scripts can also write and run.
        "sed" => match &args[..] {
            ["-n", script, files @ ..] => prints_lines(script) && files.iter().all(|f| ok(f)),
            _ => false,
        },
        // Names only.
        "rg" if args.first() == Some(&"--files") => args[1..].iter().all(|a| ok(a)),
        // In files that are named, never in a folder: `rg` leaves hidden
        // files out, but a glob, a type or the project's own `.ignore` brings
        // them back, and they can hold keys.
        "grep" => search(&args, "nilcwvhHEFox", file),
        "rg" => search(&args, "nilcwvFSNoH", file),
        "find" => finds(&args, ok),
        _ => false,
    }
}

fn letters(arg: &str, known: impl Fn(char) -> bool) -> bool {
    arg.len() > 1
        && arg[1..]
            .chars()
            .all(|c| c.is_ascii_alphanumeric() && known(c))
}

fn number(arg: &str) -> bool {
    !arg.is_empty() && arg.bytes().all(|b| b.is_ascii_digit())
}

fn prints_lines(script: &str) -> bool {
    let Some(range) = script.strip_suffix('p') else {
        return false;
    };
    let (from, to) = range.split_once(',').unwrap_or((range, range));
    number(from) && (number(to) || to == "$")
}

/// `grep` and `rg`: options, then the pattern, then the files.
fn search(args: &[&str], flags: &str, file: &impl Fn(&str) -> bool) -> bool {
    let mut pattern = false;
    let mut files = 0;
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        match *arg {
            "-e" => {
                if args.next().is_none() {
                    return false;
                }
                pattern = true;
            }
            "-A" | "-B" | "-C" | "-m" => {
                if !args.next().is_some_and(|n| number(n)) {
                    return false;
                }
            }
            a if a.starts_with('-') => {
                if !letters(a, |c| flags.contains(c)) {
                    return false;
                }
            }
            _ if !pattern => pattern = true,
            path => {
                if !file(path) {
                    return false;
                }
                files += 1;
            }
        }
    }
    pattern && files > 0
}

/// `find` by name: it can also delete and run things.
fn finds(args: &[&str], ok: &impl Fn(&str) -> bool) -> bool {
    let at = args.iter().position(|a| a.starts_with(['-', '!', '(']));
    let (paths, tests) = args.split_at(at.unwrap_or(args.len()));
    let mut tests = tests.iter();
    while let Some(test) = tests.next() {
        match *test {
            "-not" | "-print" | "-o" => {}
            "-name" | "-iname" | "-path" | "-type" | "-maxdepth" | "-mindepth" => {
                if tests.next().is_none() {
                    return false;
                }
            }
            _ => return false,
        }
    }
    paths.iter().all(|p| ok(p))
}

/// A command line as the plain commands it is made of, or `None` when there
/// is anything in it that a shell would act on. Follows bash, zsh and sh.
fn plain_commands(line: &str) -> Option<Vec<Vec<String>>> {
    let mut parts: Vec<Vec<String>> = vec![Vec::new()];
    let mut word: Option<String> = None;
    let mut chars = line.trim().chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            ' ' | '\t' => parts.last_mut()?.extend(word.take()),
            '\'' => {
                let word = word.get_or_insert_with(String::new);
                loop {
                    match chars.next()? {
                        '\'' => break,
                        c if c.is_control() => return None,
                        c => word.push(c),
                    }
                }
            }
            '"' => {
                let word = word.get_or_insert_with(String::new);
                loop {
                    match chars.next()? {
                        '"' => break,
                        '$' | '`' | '\\' | '!' => return None,
                        c if c.is_control() => return None,
                        c => word.push(c),
                    }
                }
            }
            '|' | ';' | '&' => {
                let twice = chars.next_if_eq(&c).is_some();
                // `&` alone and `|&` do something else; `;;` is nothing.
                if ((c == '&') != twice && c != '|') || chars.peek() == Some(&'&') {
                    return None;
                }
                parts.last_mut()?.extend(word.take());
                if parts.last()?.is_empty() {
                    return None;
                }
                parts.push(Vec::new());
            }
            // zsh takes `=x` for the path of the program x.
            '=' if word.is_none() => return None,
            c if c.is_alphanumeric() || "._/-,:@%+=".contains(c) => {
                word.get_or_insert_with(String::new).push(c);
            }
            _ => return None,
        }
    }
    parts.last_mut()?.extend(word);
    let last = parts.last()?;
    (!last.is_empty()).then_some(parts)
}

/// The words of a command line Codex joined for display, quotes undone.
pub fn words(line: &str) -> Option<Vec<String>> {
    let mut out = Vec::new();
    let mut word: Option<String> = None;
    let mut chars = line.chars();
    while let Some(c) = chars.next() {
        match c {
            c if c.is_ascii_whitespace() => out.extend(word.take()),
            '\'' => {
                let word = word.get_or_insert_with(String::new);
                loop {
                    match chars.next()? {
                        '\'' => break,
                        c => word.push(c),
                    }
                }
            }
            '"' => {
                let word = word.get_or_insert_with(String::new);
                loop {
                    match chars.next()? {
                        '"' => break,
                        '\\' => match chars.next()? {
                            c @ ('$' | '`' | '"' | '\\') => word.push(c),
                            '\n' => {}
                            c => word.extend(['\\', c]),
                        },
                        c => word.push(c),
                    }
                }
            }
            '\\' => word.get_or_insert_with(String::new).push(chars.next()?),
            c => word.get_or_insert_with(String::new).push(c),
        }
    }
    out.extend(word);
    Some(out)
}

/// The shell Codex runs commands with is given by the model, who could name
/// a program of its own. One of the project's is never taken for a shell.
pub fn is_shell(program: &str, cwd: &str) -> bool {
    let name = program.rsplit(['/', '\\']).next().unwrap_or_default();
    let cwd = cwd.trim_end_matches('/');
    program.starts_with('/')
        && matches!(name, "bash" | "zsh" | "sh")
        && !program.split('/').any(|c| c == "..")
        && (cwd.is_empty() || !program.starts_with(&format!("{cwd}/")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn place() -> (tempfile::TempDir, Place) {
        let tmp = tempfile::tempdir().unwrap();
        let root = crate::test_paths::real(tmp.path());
        for d in ["work/src", "files/s"] {
            std::fs::create_dir_all(root.join(d)).unwrap();
        }
        let at = |p: &str| root.join(p).to_string_lossy().into_owned();
        let place = Place {
            cwd: at("work"),
            attachments: Some(at("files/s")),
        };
        (tmp, place)
    }

    fn call(place: &Place, tool: &str, input: Value) -> Call {
        Call::from_hook(&json!({
            "tool_name": tool, "tool_input": input, "cwd": place.cwd, "tool_use_id": "c",
        }))
    }

    fn patch(path: &str) -> Value {
        json!({ "command": format!("*** Begin Patch\n*** Add File: {path}\n+x\n*** End Patch") })
    }

    #[test]
    fn each_mode_asks_about_what_it_says() {
        use AcpSessionMode::{Auto, Default as First, Plan};
        let (_tmp, place) = place();
        let command = |c: &str| json!({ "command": c });
        // Planning, asking first, accepting edits: `y`es, `n`o, or `?`.
        let table = [
            ("Bash", command("ls -la src"), "yyy"),
            ("Bash", command("cat .env"), "???"),
            ("Bash", command("touch x"), "???"),
            ("Bash", command("git status"), "???"),
            ("apply_patch", patch("a.rs"), "n?y"),
            ("apply_patch", patch("../a.rs"), "n??"),
            ("apply_patch", patch("/etc/x"), "n??"),
            ("apply_patch", patch(".git/hooks/pre-commit"), "n??"),
            ("apply_patch", patch(".codex/config.toml"), "n??"),
            ("apply_patch", patch(".env"), "n??"),
            ("apply_patch", command("what is this"), "n??"),
            ("view_image", json!({ "path": "a.png" }), "yyy"),
            ("view_image", json!({ "path": "/etc/a.png" }), "???"),
            ("view_image", json!({}), "???"),
            ("mcp__acme__delete", json!({ "id": 1 }), "???"),
            ("read_mcp_resource", json!({ "uri": "x" }), "???"),
            ("something_new", json!({}), "???"),
            ("collaborationspawn_agent", json!({ "message": "x" }), "yyy"),
            ("update_plan", json!({ "plan": [] }), "yyy"),
        ];
        for (tool, input, want) in table {
            let c = call(&place, tool, input);
            let got = [Plan, First, Auto].map(|m| match decide(&c, m, &place, false) {
                Verdict::Allow => 'y',
                Verdict::Refuse(_) => 'n',
                Verdict::Ask => '?',
            });
            assert_eq!(String::from_iter(got), want, "{c:?}");
        }
        let c = call(&place, "Bash", command("touch x"));
        assert_eq!(decide(&c, First, &place, true), Verdict::Allow);
        let skip = AcpSessionMode::BypassPermissions;
        assert_eq!(decide(&c, skip, &place, false), Verdict::Allow);
        // One file out of place is enough to ask about all of them.
        let two = "*** Begin Patch\n*** Add File: a\n+x\n*** Update File: b\n*** Move to: ../b\n@@\n-1\n+2\n*** End Patch";
        let c = call(&place, "apply_patch", command(two));
        assert_eq!(c.paths.len(), 3);
        assert_eq!(decide(&c, Auto, &place, false), Verdict::Ask);
    }

    #[test]
    fn only_plain_looking_passes_for_looking() {
        let (_tmp, place) = place();
        std::fs::write(Path::new(&place.cwd).join("a.txt"), "x").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink("/etc", Path::new(&place.cwd).join("out")).unwrap();
        let note = format!("cat '{}/my note.txt'", place.attachments.as_ref().unwrap());
        let looks = |c: &str| only_looks(c, &place.cwd, |p| place_ok(&place, p));
        for yes in [
            "ls",
            "pwd",
            "cat a.txt",
            "cat -n 'a.txt' \"src/b c.rs\"",
            "sed -n '1,200p' a.txt",
            "sed -n 5p a.txt",
            "head -n 20 a.txt",
            "tail -5 a.txt | wc -l",
            "rg -n 'fn (a|b)\\(' a.txt",
            "rg --files src | head -50",
            "grep -n foo a.txt && ls src",
            "find . -maxdepth 2 -name '*.rs' -not -path './target/*'",
            note.as_str(),
        ] {
            assert!(looks(yes), "{yes}");
        }
        for no in [
            "",
            "cat /etc/passwd",
            "cat ../x",
            "cat ~/x",
            "cat .env",
            "ls /",
            "cat a.txt > b.txt",
            "cat < /etc/passwd",
            "cat $HOME/x",
            "cat \"$HOME/x\"",
            "cat `id`",
            "cat a.txt; rm a.txt",
            "cat a.txt & rm a.txt",
            "cat a.txt |& tee x",
            "cat a.txt\nrm a.txt",
            "cat *",
            "cat {a,b}",
            "cat a\\ b",
            "FOO=1 cat a.txt",
            "=cat a.txt",
            "./cat a.txt",
            "/tmp/cat a.txt",
            "sed -i s/a/b/ a.txt",
            "sed -n '1w x' a.txt",
            "sed -n '1,2p;1e id' a.txt",
            "sed 1p a.txt",
            "sed -n 1,2p -i a.txt",
            "sed -n 1p '-e1e touch x' a.txt",
            "sed -n 1p '-e1w x' a.txt",
            "sed -n 1p -f x.sed",
            "cat a.txt | sed -n 1p -i a.txt",
            "rg foo",
            "rg foo .",
            "rg foo src",
            "rg -g '*.env' foo .",
            "rg -g '*.rs' foo a.txt",
            "rg -t config foo a.txt",
            "rg --files --hidden",
            "grep foo src",
            "wc --files0-from=/etc/passwd",
            "rg --pre ./x foo",
            "rg --hidden foo",
            "rg -uu foo",
            "rg -L foo",
            "rg -g '.env' foo",
            "rg -g '*.pem' foo",
            "rg -g '*' foo",
            "rg -f /etc/passwd",
            "rg foo /etc",
            "grep -r foo .",
            "grep -f /etc/passwd a.txt",
            "find . -delete",
            "find . -exec rm x",
            "find / -name x",
            "ls ;; ls",
            "ls |",
            "| ls",
            "ls 'unclosed",
            "git diff",
            "echo hi > a.txt",
        ] {
            assert!(!looks(no), "{no}");
        }
        // `out` is a link, which only the Unix half of this test makes.
        #[cfg(unix)]
        assert!(!looks("cat out/passwd"));
        // Somewhere else, even a bare `ls` looks where it shouldn't.
        assert!(!only_looks("ls", "/etc", |p| place_ok(&place, p)));
    }

    /// Whatever passes for looking is run, and has to have only looked.
    #[cfg(unix)]
    #[test]
    fn nothing_that_passes_changes_or_reveals_anything() {
        let (_tmp, place) = place();
        let cwd = Path::new(&place.cwd);
        let fill = [
            ("a.txt", "one\ntwo\nthree\n"),
            ("src/b.txt", "KEY\n"),
            (".env", "KEY=SECRET\n"),
            (".config", "KEY=plain\n"),
            (".ignore", "!.env\n!.config\n"),
            ("x.sed", "1w made\n1e touch made\n"),
            ("list", ".env\0"),
        ];
        for (name, text) in fill {
            std::fs::write(cwd.join(name), text).unwrap();
        }
        // Each program with what it needs, and with every one of these in
        // front, behind and in between.
        let plain: [&[&str]; 13] = [
            &["pwd"],
            &["echo", "a"],
            &["cat", "a.txt"],
            &["ls", "src"],
            &["nl", "a.txt"],
            &["wc", "a.txt"],
            &["head", "-n", "2", "a.txt"],
            &["tail", "-n", "2", "a.txt"],
            &["sed", "-n", "1,2p", "a.txt"],
            &["grep", "KEY", "src/b.txt"],
            &["rg", "KEY", "src/b.txt"],
            &["rg", "--files"],
            &["find", ".", "-name", "a"],
        ];
        let nasty = [
            "-i",
            "-i.bak",
            "-n",
            "-e",
            "-f",
            "-fx.sed",
            "x.sed",
            "-e1w made",
            "-e1e touch made",
            "-s",
            "-E",
            "-r",
            "-R",
            "-u",
            "-uu",
            "-L",
            "-a",
            "-z",
            "-0",
            "-o",
            "-c",
            "-ni",
            "--",
            "-",
            ".",
            "src",
            ".env",
            ".config",
            "--in-place",
            "--file=x.sed",
            "--hidden",
            "--no-ignore",
            "--pre=./x",
            "--pre",
            "-g",
            "-g*",
            "-g*.env",
            "*.env",
            "-tconfig",
            "-t",
            "config",
            "--include=.*",
            "--files0-from=list",
            "--files0-from",
            "list",
            "-delete",
            "-exec",
            "touch",
            "made",
            ";",
            "-fprint",
            "-ok",
            "-newer",
            "-files0-from",
            "-D",
            "+1",
            "+-i",
            "1e touch made",
            "1w made",
            "1,2p",
            "1,$p",
            "KEY",
        ];
        let state = || {
            let mut all: Vec<(String, String)> = std::fs::read_dir(cwd)
                .unwrap()
                .map(|e| e.unwrap().path())
                .map(|p| {
                    let text = std::fs::read_to_string(&p).unwrap_or_default();
                    (p.to_string_lossy().into_owned(), text)
                })
                .collect();
            all.sort();
            all
        };
        let before = state();
        let mut ran = 0;
        let mut check = |words: Vec<&str>| {
            let quoted: Vec<String> = words.iter().map(|w| format!("'{w}'")).collect();
            let line = quoted.join(" ");
            if !only_looks(&line, &place.cwd, |p| place_ok(&place, p)) {
                return;
            }
            ran += 1;
            let out = std::process::Command::new("sh")
                .args(["-c", &line])
                .current_dir(cwd)
                .stdin(std::process::Stdio::null())
                .output()
                .unwrap();
            let said = String::from_utf8_lossy(&out.stdout).into_owned();
            assert!(!said.contains("SECRET"), "{line} showed a key");
            assert_eq!(state(), before, "{line} changed something");
        };
        for words in plain {
            check(words.to_vec());
            for at in 1..=words.len() {
                for one in nasty {
                    let mut with = words.to_vec();
                    with.insert(at, one);
                    check(with.clone());
                    // Two at the end: an option and what it takes.
                    if at == words.len() {
                        for two in nasty {
                            let mut with = with.clone();
                            with.push(two);
                            check(with);
                        }
                    }
                }
            }
        }
        assert!(ran > 100, "only {ran} were accepted");
    }

    #[test]
    fn a_joined_command_line_comes_apart_again() {
        let of = |l: &str| words(l).unwrap();
        assert_eq!(of("/bin/bash -lc ls"), ["/bin/bash", "-lc", "ls"]);
        assert_eq!(
            of("/bin/bash -lc 'touch q; echo hi'"),
            ["/bin/bash", "-lc", "touch q; echo hi"]
        );
        assert_eq!(of(r#"sh -c "it's \"\$x\"""#), ["sh", "-c", "it's \"$x\""]);
        assert_eq!(of(r#"a 'b'"'"'c' ''"#), ["a", "b'c", ""]);
        assert_eq!(words("sh 'x"), None);
    }

    #[test]
    fn a_program_of_the_projects_is_no_shell() {
        for (program, want) in [
            ("/bin/bash", true),
            ("/opt/homebrew/bin/zsh", true),
            ("/w/bash", false),
            ("/x/../w/bash", false),
            ("./bash", false),
            ("bash", false),
            ("/bin/python3", false),
        ] {
            assert_eq!(is_shell(program, "/w"), want, "{program}");
        }
    }
}
