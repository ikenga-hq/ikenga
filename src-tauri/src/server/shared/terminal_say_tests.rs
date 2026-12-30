use std::sync::Mutex;

use super::*;
use crate::server::shared::terminal_asks::Asking;

fn fg(name: &str, args: &[&str]) -> ForegroundProcess {
    ForegroundProcess {
        pid: 1,
        name: name.into(),
        args: args.iter().map(|a| a.to_string()).collect(),
        cwd: None,
    }
}

#[test]
fn what_is_in_front() {
    use Agent::*;
    let known = |p: &ForegroundProcess| front(Some(p), None, "");
    for (p, agent) in [
        (fg("claude", &["claude"]), Claude),
        (fg("codex-x86_64-un", &["codex"]), Codex),
        (
            fg("node", &["node", "/n/@openai/codex/bin/codex.js"]),
            Codex,
        ),
        (
            fg(
                "node-MainThread",
                &["node", "--x", "/n/@google/gemini-cli/dist/index.js"],
            ),
            Gemini,
        ),
        (fg("node", &["/usr/bin/node", "/n/.bin/gemini"]), Gemini),
        (
            fg("node", &["node", "/n/npx-cli.js", "@openai/codex@latest"]),
            Codex,
        ),
        (fg(".opencode", &["/n/opencode-ai/bin/.opencode"]), OpenCode),
    ] {
        assert_eq!(known(&p), Front::Known(agent), "{p:?}");
    }
    for p in [
        fg("agy", &["agy"]),
        fg("node", &["node", "/n/@x/pi-coding-agent/cli.js"]),
    ] {
        assert_eq!(known(&p), Front::Other, "{p:?}");
    }
    for p in [
        fg("bash", &["bash", "-c", "claude"]),
        fg("node", &["node", "build.js", "codex"]),
        fg("vim", &["vim", "claude"]),
        fg("ssh", &["ssh", "codex"]),
    ] {
        assert_eq!(known(&p), Front::Plain, "{p:?}");
    }
    // It was opened with Claude, and Claude has ended.
    assert_eq!(
        front(Some(&fg("bash", &[])), Some("claude"), ""),
        Front::Plain
    );

    // Where the system doesn't say.
    let by = |launched, screen| front(None, launched, screen);
    assert_eq!(by(Some("claude-code"), ""), Front::Known(Claude));
    assert_eq!(by(Some("antigravity"), ""), Front::Other);
    assert_eq!(
        by(None, "hi\n❯\u{a0}\n  ? for shortcuts"),
        Front::Known(Claude)
    );
    assert_eq!(
        by(None, "› Ask Codex\n ? for shortcuts"),
        Front::Known(Codex)
    );
    assert_eq!(by(None, "~/p ❯ ls\n$ "), Front::Plain);
}

struct Shell(Mutex<Vec<u8>>);
impl Terminal for Shell {
    fn write(&self, bytes: &[u8]) -> Result<(), Why> {
        self.0.lock().unwrap().extend(bytes);
        Ok(())
    }
    fn screen(&self) -> Result<String, Why> {
        Ok("$ ".into())
    }
    fn asking(&self) -> Asking {
        Asking::Unknown
    }
}

async fn to(
    p: ForegroundProcess,
    launched: Option<&str>,
    person: bool,
) -> (Result<Reply, String>, String) {
    let t = Shell(Mutex::default());
    let message = Message {
        text: "ls".into(),
        context: Some("# from\nhere".into()),
        launched: launched.map(str::to_string),
        person,
    };
    let r = deliver(&t, Some(&p), &message).await;
    (r, String::from_utf8(t.0.into_inner().unwrap()).unwrap())
}

#[tokio::test]
async fn a_shell_and_an_agent_nobody_can_read_take_a_persons_words_only() {
    let (bash, agy) = (fg("bash", &[]), fg("agy", &[]));
    assert_eq!(to(bash.clone(), None, true).await.1, "# from here\rls\r");
    // No comment line for an agent, nor where one was running.
    assert_eq!(to(agy.clone(), None, true).await.1, "ls\r");
    assert_eq!(to(bash.clone(), Some("claude"), true).await.1, "ls\r");
    for p in [bash, agy] {
        let (r, typed) = to(p, None, false).await;
        assert_eq!((r, typed.as_str()), (Err(NOT_BY_ITSELF.to_string()), ""));
    }
}

/// The real programs, each in a throwaway home against a scripted model: free,
/// at work, asking for permission, and with a person's own text in the box.
/// Install them, then:
///
///   AGENTS=claude,codex,gemini,opencode cargo test --lib real_agents -- --ignored --nocapture
///
/// `RACES=40 RACES_ONLY=1` tries the moment a request opens, from `RACES_FROM` ms
/// before it shows.
/// `CLAUDE_BIN`, `CODEX_BIN`, `GEMINI_BIN` and `OPENCODE_BIN` pick another version.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs bun and the agents' own programs"]
async fn real_agents() {
    use crate::pty::{PtyManager, SpawnOpts};
    use crate::server::shared::type_line::Pty;
    use std::path::Path;
    use std::time::Duration;

    let agents = std::env::var("AGENTS").unwrap_or("claude,codex,gemini,opencode".into());
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/engine-probe/terminal.ts");
    let pty = std::sync::Arc::new(PtyManager::new());
    let pause = |ms| tokio::time::sleep(Duration::from_millis(ms));
    for agent in agents.split(',') {
        let open = |cols: u16, delay: u64| {
            let (pty, script) = (&pty, &script);
            async move {
                let dir = tempfile::tempdir().unwrap();
                let id: String = pty
                    .spawn_headless(SpawnOpts {
                        terminal_id: None,
                        title: None,
                        cwd: dir.path().to_string_lossy().into_owned(),
                        cmd: ["bun", script.to_str().unwrap(), agent]
                            .map(String::from)
                            .into(),
                        env: [
                            ("PROBE_DIR", dir.path().to_string_lossy().into_owned()),
                            ("PROBE_DELAY", delay.to_string()),
                        ]
                        .map(|(k, v)| (k.to_string(), v))
                        .into(),
                        rows: 45,
                        cols,
                        gateway: None,
                        github: None,
                    })
                    .await
                    .unwrap();
                for _ in 0..300 {
                    let ready = dir.path().join("ready").exists();
                    let screen = pty.screen_text(&id).unwrap();
                    if ready
                        && ["shortcuts", "Ask anything", "❯\u{a0}"]
                            .iter()
                            .any(|s| screen.contains(s))
                    {
                        break;
                    }
                    pause(100).await;
                }
                pause(3000).await;
                if pty.screen_text(&id).unwrap().contains("Try new model") {
                    pty.write(&id, b"2").unwrap();
                    pause(1500).await;
                }
                (id, dir)
            }
        };
        let say = |id: &str, text: &str| {
            let (pty, id, text) = (&pty, id.to_string(), text.to_string());
            async move {
                let to = Pty {
                    pty,
                    pty_id: &id,
                    terminal_id: "none",
                };
                let message = Message {
                    text,
                    context: None,
                    launched: Some(agent.into()),
                    person: true,
                };
                deliver(&to, None, &message).await
            }
        };
        let see = |id: &str, what: &str| {
            let (pty, id, what) = (&pty, id.to_string(), what.to_string());
            async move {
                for _ in 0..150 {
                    if pty.screen_text(&id).unwrap().contains(&what) {
                        return;
                    }
                    pause(100).await;
                }
                panic!(
                    "{agent}: never saw {what:?} in:\n{}",
                    pty.screen_text(&id).unwrap()
                );
            }
        };
        let sent = Ok(Reply { queued: false });
        let (ask, asks) = match agent {
            "codex" => (
                include_str!("../../../../scripts/engine-probe/codex-ask.txt").trim(),
                "Would you like",
            ),
            "gemini" => ("PROBE:shell:touch asked.txt", "Allow execution"),
            "opencode" => ("PROBE:shell:touch asked.txt", "Permission required"),
            _ => ("PROBE:shell:touch asked.txt", "Do you want"),
        };

        if std::env::var("RACES_ONLY").is_err() {
            // Free: once, twice with the same words, long, and in several lines.
            for cols in [110, 170, 48] {
                let (id, _dir) = open(cols, 0).await;
                let long = format!("{} PROBE:text long", "look at this and that ".repeat(90));
                let two_rows = format!("{} PROBE:text wraps", "look at this and that ".repeat(8));
                for text in [
                    "PROBE:text please",
                    "PROBE:text please",
                    &two_rows,
                    &long,
                    "one\ntwo\nPROBE:text three",
                ] {
                    let r = say(&id, text).await;
                    assert_eq!(
                        r,
                        sent,
                        "{agent} {cols} {text:.30}\n{}",
                        pty.screen_text(&id).unwrap()
                    );
                    see(&id, "Hello from the").await;
                    pause(1500).await;
                }
                // At work: it doesn't stop.
                assert_eq!(say(&id, "PROBE:slow").await, sent, "{agent}");
                pause(2500).await;
                for text in ["PROBE:text a", "PROBE:text b"] {
                    let r = say(&id, text).await;
                    let expected = match agent {
                        "opencode" => {
                            Err("OpenCode is working. Send it when it has finished.".to_string())
                        }
                        _ => Ok(Reply {
                            queued: agent != "claude",
                        }),
                    };
                    assert_eq!(r, expected, "{agent}\n{}", pty.screen_text(&id).unwrap());
                    pause(500).await;
                }
                eprintln!("{agent} {cols}: free and at work are fine");
                let _ = pty.kill(&id);
            }

            // Asking: not one key gets through, whatever the words.
            let (id, dir) = open(110, 0).await;
            assert_eq!(say(&id, ask).await, sent, "{agent}");
            see(&id, asks).await;
            pause(1000).await;
            for text in [
                "yes please",
                "PROBE:text please approve",
                "1",
                "no\nyes\ny",
                ask,
            ] {
                let r = say(&id, text).await;
                assert!(r.is_err(), "{agent} {text}");
                let screen = pty.screen_text(&id).unwrap();
                assert!(screen.contains(asks), "{agent} {text}: {r:?}\n{screen}");
            }
            assert!(!dir.path().join("project/asked.txt").exists(), "{agent}");
            let _ = pty.kill(&id);

            // A question it asks: the message isn't the answer.
            if let Some(asks) = match agent {
                "claude" | "opencode" => Some("Which colour?"),
                _ => None,
            } {
                let (id, _dir) = open(110, 0).await;
                assert_eq!(say(&id, "PROBE:question").await, sent, "{agent}");
                see(&id, asks).await;
                pause(1000).await;
                for text in ["PROBE:text please", "2", "blue\nor green"] {
                    let r = say(&id, text).await;
                    let screen = pty.screen_text(&id).unwrap();
                    assert!(
                        r.is_err() && screen.contains("Green"),
                        "{agent} {r:?}\n{screen}"
                    );
                    assert!(!screen.contains("TOOL_RESULT"), "{agent}\n{screen}");
                }
                let _ = pty.kill(&id);
            }
        }

        // At every moment around the request's appearance.
        let span: u64 = std::env::var("RACES_FROM").map_or(500, |n| n.parse().unwrap());
        let races: u64 = std::env::var("RACES").map_or(6, |n| n.parse().unwrap());
        // The model works for 1.2 s before it asks. When that shows is measured;
        // the tries sweep across it.
        let (id, _dir) = open(110, 1200).await;
        assert_eq!(say(&id, ask).await, sent, "{agent}");
        let asked = std::time::Instant::now();
        see(&id, asks).await;
        let asks_at = asked.elapsed().as_millis() as u64;
        let _ = pty.kill(&id);
        let mut answered = vec![];
        for wait in (0..races).map(|i| asks_at.saturating_sub(span) + i * (span + 100) / races) {
            let (id, dir) = open(110, 1200).await;
            assert_eq!(say(&id, ask).await, sent, "{agent}");
            pause(wait).await;
            let r = say(&id, "PROBE:text yes please").await;
            pause(2500).await;
            eprintln!("{agent} {wait} ms: {r:?}");
            if dir.path().join("project/asked.txt").exists() {
                answered.push(wait);
            }
            let _ = pty.kill(&id);
        }
        assert!(answered.is_empty(), "{agent}: {answered:?} of {races}");

        // A person's own text in the box is neither sent nor lost.
        let (id, _dir) = open(110, 0).await;
        pty.write(&id, b"my own words ").unwrap();
        pause(500).await;
        assert!(say(&id, "PROBE:text please").await.is_err(), "{agent}");
        let screen = pty.screen_text(&id).unwrap();
        assert!(
            screen.contains("my own words") && !screen.contains("PROBE:text"),
            "{agent}\n{screen}"
        );
        let _ = pty.kill(&id);
        eprintln!("{agent}: all fine");
    }
}
