//! A stand-in for Claude Code's screen, drawn as the real one was seen to draw
//! it (see the module doc), and at the end the real one.

use std::sync::Mutex;

use super::*;

const LINE: &str = "address pin #7 (artifact: /p/a.html · selector: h1)";

#[derive(Clone, Copy, PartialEq, Debug)]
enum Open {
    Nothing,
    /// A permission request that hides the input box (2.1.292 and before):
    /// typing is ignored, Enter is Yes.
    Request,
    /// One above the input box, which still takes text (2.1.355).
    RequestAndBox,
    /// A question whose last choice takes the text, and Enter gives the answer.
    Question,
}

struct Claude {
    input: String,
    open: Open,
    /// Opens once text has been typed.
    then: Option<Open>,
    /// Whether the hook for what is open has been heard.
    heard: Asking,
    sent: Vec<String>,
    answered: Vec<String>,
    typed: usize,
    ignores_enter: bool,
}

struct Fake(Mutex<Claude>);

impl Fake {
    fn new(edit: impl FnOnce(&mut Claude)) -> Self {
        let mut c = Claude {
            input: String::new(),
            open: Open::Nothing,
            then: None,
            heard: Asking::No,
            sent: vec![],
            answered: vec![],
            typed: 0,
            ignores_enter: false,
        };
        edit(&mut c);
        Self(Mutex::new(c))
    }
    fn end(self) -> Claude {
        self.0.into_inner().unwrap()
    }
}

impl Terminal for Fake {
    fn write(&self, bytes: &[u8]) -> Result<(), Why> {
        let mut c = self.0.lock().unwrap();
        c.typed += 1;
        let takes_text = c.open != Open::Request;
        if bytes == b"\r" {
            match c.open {
                _ if c.ignores_enter => {}
                Open::Request => c.answered.push("yes".into()),
                Open::Question => {
                    let answer = std::mem::take(&mut c.input);
                    c.answered.push(answer);
                }
                _ => {
                    let sent = std::mem::take(&mut c.input);
                    c.sent.push(sent);
                }
            }
        } else if bytes[0] == 0x7f {
            for _ in bytes.iter().filter(|_| takes_text) {
                c.input.pop();
            }
        } else {
            let text = std::str::from_utf8(bytes).unwrap();
            let text = text.strip_prefix(PASTE).unwrap();
            if takes_text {
                c.input.push_str(text.strip_suffix(PASTE_END).unwrap());
            }
            if let Some(open) = c.then.take() {
                c.open = open;
                if c.heard == Asking::No {
                    c.heard = Asking::Yes;
                }
            }
        }
        Ok(())
    }

    fn screen(&self) -> Result<String, Why> {
        let c = self.0.lock().unwrap();
        let said: String = c.sent.iter().map(|s| format!("❯ {s}\n● Sure.\n")).collect();
        // It wraps at the terminal's width.
        let (a, b) = c
            .input
            .split_at(c.input.char_indices().nth(30).map_or(0, |(i, _)| i));
        let rule = "─".repeat(40);
        let input = format!("{rule}\n❯\u{a0}{a}\n  {b}\n{rule}\n  ? for shortcuts");
        Ok(match c.open {
            Open::Nothing => format!("{said}{input}"),
            Open::Request => format!("{said}Do you want to proceed?\n❯ 1. Yes\n  2. No"),
            Open::RequestAndBox => format!("Do you want to proceed?\n  1. Yes\n  2. No\n{input}"),
            Open::Question => format!("Which?\n  1. Red\n❯ 2. {}", c.input),
        })
    }

    fn asking(&self) -> Asking {
        self.0.lock().unwrap().heard
    }
}

#[tokio::test]
async fn a_free_session_gets_it_once() {
    let t = Fake::new(|c| c.sent.push(LINE.into()));
    assert_eq!(type_line(&t, LINE).await, Ok(()));
    let c = t.end();
    // The same words higher up are an earlier message, not the box.
    assert_eq!(c.sent, [LINE, LINE]);
    assert_eq!(c.input, "");
}

#[tokio::test]
async fn nothing_is_typed_while_it_asks_or_when_that_is_unknown() {
    for (heard, why) in [(Asking::Yes, Why::Asking), (Asking::Unknown, Why::Unknown)] {
        let t = Fake::new(|c| c.heard = heard);
        assert_eq!(type_line(&t, LINE).await, Err(why.into()));
        assert_eq!(t.end().typed, 0);
    }
}

/// The request opens right after the text: whatever it looks like, Enter is
/// never pressed, and the caller hears whether text was left.
#[tokio::test]
async fn a_request_that_opens_meanwhile_is_never_answered() {
    for (open, left) in [
        (Open::Request, true),
        (Open::RequestAndBox, false),
        (Open::Question, true),
    ] {
        let t = Fake::new(|c| c.then = Some(open));
        let why = Why::Asking;
        assert_eq!(
            type_line(&t, LINE).await,
            Err(NotSent { why, left }),
            "{open:?}"
        );
        let c = t.end();
        assert_eq!((c.answered.len(), c.sent.len()), (0, 0), "{open:?}");
        assert_eq!(c.input.is_empty(), !left, "{open:?}");
    }
}

/// What no hook tells of (a menu, a prompt while starting) is seen on the screen.
#[tokio::test]
async fn something_open_that_no_hook_told_of_is_never_answered() {
    for (open, why, left) in [
        (Open::Request, Why::Asking, false),
        (Open::RequestAndBox, Why::Asking, false),
        (Open::Question, Why::Asking, false),
    ] {
        let t = Fake::new(|c| c.open = open);
        let not = type_line(&t, LINE).await.unwrap_err();
        assert_eq!(not, NotSent { why, left }, "{open:?}");
        assert!(t.end().answered.is_empty(), "{open:?}");
    }
}

#[tokio::test]
async fn what_the_person_was_typing_is_neither_sent_nor_lost() {
    let t = Fake::new(|c| c.input = "my draft ".into());
    assert_eq!(type_line(&t, LINE).await, Err(Why::NotReady.into()));
    let c = t.end();
    assert_eq!(c.input, "my draft ");
    assert!(c.sent.is_empty());
}

#[tokio::test]
async fn typed_but_not_taken_is_said() {
    let t = Fake::new(|c| c.ignores_enter = true);
    assert_eq!(type_line(&t, LINE).await, Err(Why::Stuck.into()));
}

#[test]
fn plain_text_cannot_act_on_a_terminal() {
    assert_eq!(plain("a\x1b[201~\r\n b\u{9b}c\t"), "a [201~ b c");
}

/// Another agent, by its screen alone: what it shows with `text` in its box, and
/// what each key did.
struct Drawn {
    agent: Agent,
    asks: bool,
    text: Mutex<String>,
    keys: Mutex<Vec<Vec<u8>>>,
    /// What it shows while it works; nothing when it is free.
    works: &'static str,
    /// It is free until something is pasted.
    starts_after_paste: bool,
    pastes: Mutex<usize>,
}

impl Terminal for Drawn {
    fn write(&self, bytes: &[u8]) -> Result<(), Why> {
        let mut text = self.text.lock().unwrap();
        if bytes.starts_with(PASTE.as_bytes()) {
            *self.pastes.lock().unwrap() += 1;
        }
        match std::str::from_utf8(bytes).unwrap() {
            t if t.starts_with(PASTE) && self.asks => {}
            t if t.starts_with(PASTE) => {
                let t = &t[PASTE.len()..t.len() - PASTE_END.len()];
                if t.len() > 1000 || t.contains('\n') {
                    text.push_str("[Pasted text #1 +3 lines]");
                } else {
                    text.push_str(t);
                }
            }
            t if t.starts_with('\x7f') => {
                let keep = match text.ends_with("lines]") {
                    true => 0,
                    false => text.chars().count() - t.len(),
                };
                *text = text.chars().take(keep).collect();
            }
            _ => {
                self.keys.lock().unwrap().push(bytes.to_vec());
                if self.agent != Agent::Gemini || bytes == b"\r" || !self.works.is_empty() {
                    text.clear();
                }
            }
        }
        Ok(())
    }

    fn screen(&self) -> Result<String, Why> {
        let text = self.text.lock().unwrap();
        let free = self.starts_after_paste && *self.pastes.lock().unwrap() == 0;
        let works = if free { "" } else { self.works };
        Ok(match (self.agent, self.asks) {
            (Agent::Codex, false) => {
                format!("› {LINE}\n\n• Sure.\n\n› {text}\n\n  {works}")
            }
            (Agent::Codex, true) => {
                format!("› {LINE}\n  $ touch a\n› 1. Yes, proceed (y)\n  2. No")
            }
            (Agent::Gemini, false) => {
                format!(" > {LINE}\n✦ Sure.\n▄▄▄\n > {text}\n▀▀▀\n workspace {works}")
            }
            (Agent::Gemini, true) => {
                format!(" > {LINE}\n│ ● not a choice │\n│ Allow execution? │\n│ ● 1. Allow once │")
            }
            (Agent::OpenCode, false) => {
                format!(
                    "  ┃\n  ┃  {LINE}\n  ┃\n\n  Sure.\n\n  ┃\n  ┃  {text}\n  ┃\n  ┃  Build\n  ╹▀▀▀\n {works}"
                )
            }
            (Agent::OpenCode, true) => {
                format!("  ┃  {LINE}\n\n  ┃  △ Permission required\n  ┃   Allow once   Reject")
            }
            (Agent::Claude, _) => format!("❯ {LINE}\n● Sure.\n───\n❯\u{a0}{text}\n───"),
        })
    }

    fn asking(&self) -> Asking {
        Asking::Unknown
    }
}

fn drawn(agent: Agent, asks: bool, text: &str) -> Drawn {
    Drawn {
        agent,
        asks,
        text: Mutex::new(text.into()),
        keys: Mutex::default(),
        works: "",
        starts_after_paste: false,
        pastes: Mutex::default(),
    }
}

const ALL: [Agent; 4] = [Agent::Claude, Agent::Codex, Agent::Gemini, Agent::OpenCode];

#[tokio::test]
async fn each_agent_gets_a_line_and_a_block_with_its_own_key() {
    let long = "and this ".repeat(200);
    for agent in ALL {
        // The first is on the screen already, as an earlier message.
        for text in [LINE, "one\ntwo\nthree\nfour", &long] {
            let t = drawn(agent, false, "");
            assert_eq!(say(&t, agent, text).await, Ok(Sent::Now), "{agent:?}");
            let keys: &[&[u8]] = match agent {
                Agent::Codex => &[b"\t"],
                Agent::Gemini => &[b"\t", b"\r"],
                _ => &[b"\r"],
            };
            assert_eq!(*t.keys.lock().unwrap(), keys, "{agent:?}");
        }
    }
}

/// At work, a request can open at any moment: these two get no Enter then.
#[tokio::test]
async fn codex_and_gemini_queue_it_while_they_work_without_enter() {
    for (agent, says) in [
        (Agent::Codex, "esc to interrupt"),
        (Agent::Gemini, "(esc to cancel, 4s)"),
    ] {
        let mut t = drawn(agent, false, "");
        t.works = says;
        assert_eq!(say(&t, agent, LINE).await, Ok(Sent::Queued), "{agent:?}");
        assert_eq!(*t.keys.lock().unwrap(), [b"\t"], "{agent:?}");
    }
}

/// OpenCode gets no key while it works, also when it starts between the paste and
/// the key; what was pasted is taken out again.
#[tokio::test]
async fn opencode_gets_nothing_while_it_works() {
    let mut t = drawn(Agent::OpenCode, false, "");
    t.works = "■■⬝⬝  esc interrupt";
    let not = say(&t, Agent::OpenCode, LINE).await.unwrap_err();
    assert_eq!(not, Why::Working.into());
    assert_eq!(
        not.to_string(),
        "OpenCode is working. Send it when it has finished."
    );
    assert_eq!(*t.pastes.lock().unwrap(), 0);

    t.starts_after_paste = true;
    let not = say(&t, Agent::OpenCode, LINE).await;
    assert_eq!(not, Err(Why::Working.into()));
    assert_eq!(*t.pastes.lock().unwrap(), 1);
    assert_eq!(*t.text.lock().unwrap(), "");
    assert!(t.keys.lock().unwrap().is_empty());
}

/// The earlier message with the same words isn't taken for the one in the box.
#[tokio::test]
async fn no_agent_gets_a_key_while_it_asks_or_with_other_text_in_its_box() {
    for agent in ALL {
        if agent != Agent::Claude {
            let t = drawn(agent, true, "");
            assert_eq!(
                say(&t, agent, LINE).await,
                Err(Why::Asking.into()),
                "{agent:?}"
            );
            assert!(t.keys.lock().unwrap().is_empty(), "{agent:?}");
        }
        for own in ["my own ", "[Pasted text #1 +3 lines]"] {
            let t = drawn(agent, false, own);
            let not = say(&t, agent, "please look").await;
            assert_eq!(not, Err(Why::NotReady.into()), "{agent:?} {own}");
            assert_eq!(*t.text.lock().unwrap(), own, "{agent:?}");
            assert!(t.keys.lock().unwrap().is_empty(), "{agent:?}");
        }
    }
}

#[test]
fn words_that_look_like_a_choice_are_not_one() {
    for (agent, screen) in [
        (
            Agent::Codex,
            "› 1. fix a\n  2. fix b\n\n• Sure.\n\n› Ask Codex",
        ),
        (Agent::Claude, "❯ 1. fix a\n● 1. Done\n───\n❯\u{a0}\n───"),
        (
            Agent::Gemini,
            " > 1. fix a\n✦ 1. Done\n > Type your message",
        ),
        (Agent::OpenCode, "  ┃  enter confirm\n\n  ┃\n  ┃  Build"),
    ] {
        assert!(!asks_on_screen(agent, screen), "{agent:?}");
    }
}

#[test]
fn a_block_keeps_its_lines_and_nothing_that_acts() {
    assert_eq!(
        plain_lines("a\x1b[201~\r\n\tb\u{9b}c\n"),
        "a[201~\n b c".replace(" c", "c")
    );
}

/// The real Claude Code, against the engine probe's scripted model. Not run by
/// default: `IKENGA_REAL_CLAUDE` is a script that starts it in a fresh home, with
/// every hook appending its JSON as a line to the file in `$HOOKS`.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a claude binary and a scripted model"]
async fn real_claude() {
    use crate::pty::{PtyManager, SpawnOpts};
    use std::sync::Arc;

    let start = std::env::var("IKENGA_REAL_CLAUDE").expect("IKENGA_REAL_CLAUDE");
    let pty = Arc::new(PtyManager::new());
    let open = |name: &'static str| {
        let (pty, start) = (pty.clone(), start.clone());
        async move {
            let dir = tempfile::tempdir().unwrap();
            let hooks = dir.path().join("hooks");
            std::fs::write(&hooks, "").unwrap();
            let env = [("HOOKS", &hooks), ("BOX", &dir.path().to_path_buf())]
                .map(|(k, v)| (k.to_string(), v.to_string_lossy().into_owned()));
            let id = pty
                .spawn_headless(SpawnOpts {
                    terminal_id: Some(name.into()),
                    title: None,
                    cwd: dir.path().to_string_lossy().into_owned(),
                    cmd: vec!["/bin/sh".into(), start],
                    env: env.into_iter().collect(),
                    rows: 40,
                    cols: 110,
                    gateway: None,
                    github: None,
                })
                .await
                .unwrap();
            tokio::spawn(async move {
                let mut seen = 0;
                while let Ok(text) = std::fs::read_to_string(&hooks) {
                    for line in text.lines().skip(seen) {
                        seen += 1;
                        let h: serde_json::Value = serde_json::from_str(line).unwrap();
                        super::super::terminal_asks::heard(
                            Some(name),
                            h["hook_event_name"].as_str().unwrap(),
                            h["tool_name"].as_str(),
                            h.get("tool_input"),
                        );
                    }
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            });
            (id, dir)
        }
    };
    let see = |id: String, what: &'static str| {
        let pty = pty.clone();
        async move {
            for _ in 0..200 {
                if pty.screen_text(&id).unwrap().contains(what) {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            panic!("never saw {what:?} in:\n{}", pty.screen_text(&id).unwrap());
        }
    };
    let to = |id: &str, name: &'static str| (id.to_string(), name);
    let send = |(id, name): (String, &'static str), line: &'static str| {
        let pty = pty.clone();
        async move {
            let t = Pty {
                pty: &pty,
                pty_id: &id,
                terminal_id: name,
            };
            type_line(&t, line).await
        }
    };

    // Free: it goes, and is answered.
    let (id, _a) = open("real-free").await;
    see(id.clone(), BOX).await;
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(
        send(to(&id, "real-free"), "PROBE:text please").await,
        Ok(())
    );
    see(id.clone(), "Hello from the scripted model").await;
    // Working: it is queued.
    assert_eq!(
        send(to(&id, "real-free"), "PROBE:slow please").await,
        Ok(())
    );
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(send(to(&id, "real-free"), LINE).await, Ok(()));

    // Asking: nothing is typed, and the command doesn't run.
    let (id, dir) = open("real-asks").await;
    see(id.clone(), BOX).await;
    tokio::time::sleep(Duration::from_secs(1)).await;
    let ask = "PROBE:shell:touch asked.txt";
    assert_eq!(send(to(&id, "real-asks"), ask).await, Ok(()));
    see(id.clone(), "Do you want").await;
    let before = pty.screen_text(&id).unwrap();
    assert_eq!(
        send(to(&id, "real-asks"), LINE).await,
        Err(Why::Asking.into())
    );
    assert_eq!(pty.screen_text(&id).unwrap(), before);

    // Sent at every moment around the request's appearance: it never runs.
    for wait in (0..=300).step_by(25) {
        let name: &'static str = Box::leak(format!("real-race-{wait}").into_boxed_str());
        let (id, dir) = open(name).await;
        see(id.clone(), BOX).await;
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert_eq!(send(to(&id, name), ask).await, Ok(()));
        tokio::time::sleep(Duration::from_millis(wait)).await;
        let got = send(to(&id, name), LINE).await;
        see(id.clone(), "Do you want").await;
        tokio::time::sleep(Duration::from_millis(500)).await;
        eprintln!("{wait} ms: {got:?}");
        assert!(!dir.path().join("asked.txt").exists(), "{wait} ms: {got:?}");
        let _ = pty.kill(&id);
    }
    assert!(!dir.path().join("asked.txt").exists());
}
