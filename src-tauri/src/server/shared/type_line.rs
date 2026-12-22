//! Typing a message into an agent's terminal, and sending it only once it is
//! known where the key that sends it goes.
//!
//! What such a key does depends on what is open on the screen. So, in this order:
//!
//! 1. nothing is typed while the session asks something, as Claude Code's hooks
//!    tell it ([`super::terminal_asks`]) or the screen shows it;
//! 2. the message is pasted, without the key. A request takes typed letters as
//!    choices (Codex), but ignores a paste, unless it is one digit (Gemini): a
//!    single letter gets a space after it;
//! 3. the key is pressed once the message shows in the input box, there once more
//!    than before and with nothing before it, and still nothing is being asked;
//! 4. it counts as sent when the box has let go of it.
//!
//! If 3 fails, what can be seen of the message is taken out again, and the caller
//! is told when some may be left. A request can still open between the last look
//! and the key. That takes microseconds where hooks tell of it, and as long as a
//! program needs to draw where only the screen does; nothing here can rule it out.
//! Only an agent at work opens one. Codex and Gemini get a key then that answers
//! nothing. OpenCode has none, and Enter alone approves there, so it is sent
//! nothing while it works. Claude Code without hooks was tried 156 times around
//! that moment, about 15 to 25 ms apart, and no request was answered.
//!
//! How each draws its input box, and a long paste in it ("[Pasted ..."), was seen
//! in Claude Code 2.1.0, 2.1.176, 2.1.292 and 2.1.355, Codex 0.179.0, Gemini
//! 0.74.1 and OpenCode 1.19.6; `real_agents` in the tests runs them again. One that
//! draws it differently isn't sent to, and the caller is told.

use std::time::Duration;

use tokio::time::Instant;

use super::terminal_asks::{asking, Asking};
use crate::pty::PtyManager;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Agent {
    Claude,
    Codex,
    Gemini,
    OpenCode,
}

impl Agent {
    /// A key that sends the message and answers nothing. Tab queues it in Codex
    /// and Gemini while they work; free, Codex sends it, and Gemini does nothing.
    fn safe_key(self) -> Option<&'static [u8]> {
        matches!(self, Agent::Codex | Agent::Gemini).then_some(b"\t")
    }

    /// Whether it is working on a reply, in which a request can open.
    fn works(self, screen: &str) -> bool {
        match self {
            Agent::Gemini => screen.contains("esc to cancel"),
            // The dots are its moving bar, for a window too narrow for the words.
            Agent::OpenCode => screen.contains("esc interrupt") || screen.contains('⬝'),
            _ => screen.contains("esc to interrupt"),
        }
    }

    /// What is in its input box, and after it on the screen.
    fn input(self, screen: &str) -> Option<String> {
        let marks: &[&str] = match self {
            // Told from menu choices and earlier messages, which start with the
            // same sign, by the no-break space.
            Agent::Claude => {
                let at = screen.rfind(BOX)?;
                return Some(screen[at + BOX.len()..].to_string());
            }
            Agent::Codex => &["›"],
            // `*` when it runs everything without asking.
            Agent::Gemini => &["> ", "* "],
            // The last block with a bar beside it.
            Agent::OpenCode => {
                let lines: Vec<&str> = screen.lines().map(str::trim).collect();
                let end = lines.iter().rposition(|l| l.starts_with('┃'))? + 1;
                let from = lines[..end]
                    .iter()
                    .rposition(|l| !l.starts_with('┃'))
                    .map_or(0, |i| i + 1);
                return Some(lines[from..end].join("\n"));
            }
        };
        let lines: Vec<&str> = screen.lines().map(str::trim_start).collect();
        let at = lines
            .iter()
            .rposition(|l| marks.iter().any(|m| l.starts_with(m)))?;
        let first = marks.iter().find_map(|m| lines[at].strip_prefix(m))?;
        Some([&[first], &lines[at + 1..]].concat().join("\n"))
    }
}

/// How it went, when it went.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sent {
    Now,
    /// Codex is working, and takes it up afterwards.
    Queued,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Why {
    Asking,
    /// Whether it asks something can't be told.
    Unknown,
    /// OpenCode is at work: a request could open just as the key is pressed.
    Working,
    /// The line didn't show in the input box by itself.
    NotReady,
    /// Enter was pressed, and the line is still in the box.
    Stuck,
    Gone,
    /// The terminal didn't answer: what was typed may or may not be there.
    Unconfirmed,
    /// An agent holds this terminal for itself.
    Leased,
}

/// The line wasn't sent. Its words are shown to the person as they are.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NotSent {
    pub why: Why,
    /// Some of it may still be in the session's input box.
    pub left: bool,
}

impl From<Why> for NotSent {
    fn from(why: Why) -> Self {
        Self { why, left: false }
    }
}

impl std::fmt::Display for NotSent {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self.why {
            Why::Asking => "That session may be waiting for your answer. Answer it first.",
            Why::Unknown => "Couldn't tell whether that session is waiting for your answer.",
            Why::Working => "OpenCode is working. Send it when it has finished.",
            Why::NotReady => {
                "That session wasn't ready for a message. It may be asking you something, or something is typed in it."
            }
            Why::Stuck => "It was typed in that session but not sent. Look there.",
            Why::Gone => "That session has ended.",
            Why::Unconfirmed => {
                "That terminal didn't confirm it. Look there before you send it again."
            }
            Why::Leased => "Another agent is using that terminal.",
        })?;
        if self.left {
            f.write_str(" Part of the message may be left in its input box, not sent.")?;
        }
        Ok(())
    }
}

const LOOK_EVERY: Duration = Duration::from_millis(40);
const SHOWS_WITHIN: Duration = Duration::from_millis(1500);
/// Gemini takes a key right after a paste (40 ms) as part of it.
const SHOWS_FOR: Duration = Duration::from_millis(120);
/// How long a key may take to show.
const TAKES: Duration = Duration::from_millis(400);
const GOES_WITHIN: Duration = Duration::from_millis(2000);

const PASTE: &str = "\x1b[200~";
const PASTE_END: &str = "\x1b[201~";
pub(super) const BOX: &str = "❯\u{a0}";
const PASTED: &str = "[Pasted";

/// `text` as one line with nothing in it that a terminal acts on. What a page
/// says about itself can end up here, and an escape would end the paste.
pub fn plain(text: &str) -> String {
    let spaced: String = text
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    spaced.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// `text` with its lines, and nothing else in it that a terminal acts on.
pub fn plain_lines(text: &str) -> String {
    let lines: Vec<String> = text
        .split('\n')
        .map(|l| {
            l.chars()
                .filter(|c| !c.is_control() || *c == '\t')
                .map(|c| if c == '\t' { ' ' } else { c })
                .collect::<String>()
        })
        .collect();
    lines.join("\n").trim().to_string()
}

/// Only what is written: a line wraps, and some versions draw a frame.
fn solid(text: &str) -> String {
    text.chars()
        .filter(|c| !c.is_whitespace() && !matches!(c, '│' | '─' | '┃'))
        .collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Shows {
    /// In the input box, with nothing before it.
    Alone,
    /// The same, but long: the box says that something was pasted.
    Pasted,
    /// In the box, after something else.
    AfterOther,
    No,
}

/// Looks for one message in one agent's box.
struct Look {
    agent: Agent,
    line: String,
    /// How often it was on the screen before it was typed.
    before: usize,
}

impl Look {
    fn new(agent: Agent, line: &str, screen: &str) -> Self {
        let line = solid(line);
        Self {
            before: solid(screen).matches(&line).count(),
            agent,
            line,
        }
    }

    fn at(&self, screen: &str) -> Shows {
        let Some(input) = self.agent.input(screen).map(|b| solid(&b)) else {
            return Shows::No;
        };
        if input.starts_with(PASTED) {
            // Only its place is drawn. The box held none before.
            return Shows::Pasted;
        }
        if solid(screen).matches(&self.line).count() <= self.before {
            return Shows::No;
        }
        if input.starts_with(&self.line) {
            Shows::Alone
        } else if input.contains(&self.line) {
            Shows::AfterOther
        } else {
            Shows::No
        }
    }
}

/// Whether a choice is on the screen, waiting for one.
fn asks_on_screen(agent: Agent, screen: &str) -> bool {
    let choice = |l: &str| {
        let digits = l.chars().take_while(char::is_ascii_digit).count();
        digits > 0 && format!("{} ", &l[digits..]).starts_with(". ")
    };
    let bare = |l: &str| {
        l.trim_matches(|c: char| c == '│' || c.is_whitespace())
            .to_string()
    };
    // Only what is under the input box or the last message: words can look alike.
    let under = || agent.input(screen).unwrap_or_else(|| screen.to_string());
    let marked = |text: &str, mark: char| {
        text.lines().any(|l| {
            bare(l)
                .strip_prefix(mark)
                .is_some_and(|l| choice(l.trim_start()))
        })
    };
    match agent {
        // 2.1.355 draws a request above an input box that still takes text.
        Agent::Claude => marked(&under(), '❯') || screen.lines().any(|l| bare(l) == "1. Yes"),
        Agent::Codex => choice(under().trim_start()),
        Agent::Gemini => marked(&under(), '●'),
        Agent::OpenCode => ["Permission required", "enter confirm", "enter submit"]
            .iter()
            .any(|w| under().contains(w)),
    }
}

/// What typing needs of a terminal; the tests have their own.
pub trait Terminal: Sync {
    fn write(&self, bytes: &[u8]) -> Result<(), Why>;
    fn screen(&self) -> Result<String, Why>;
    fn asking(&self) -> Asking;
}

pub struct Pty<'a> {
    pub pty: &'a PtyManager,
    pub pty_id: &'a str,
    pub terminal_id: &'a str,
}

impl Terminal for Pty<'_> {
    fn write(&self, bytes: &[u8]) -> Result<(), Why> {
        self.pty.write(self.pty_id, bytes).map_err(|_| Why::Gone)
    }
    fn screen(&self) -> Result<String, Why> {
        self.pty.screen_text(self.pty_id).map_err(|_| Why::Gone)
    }
    fn asking(&self) -> Asking {
        asking(self.terminal_id)
    }
}

/// Whether to refuse when Claude Code's hooks haven't been heard.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Hooks {
    Needed,
    /// Go by the screen: another agent, or Claude Code started by hand.
    IfAny,
}

fn may_type(t: &impl Terminal, hooks: Hooks) -> Result<(), Why> {
    match t.asking() {
        Asking::No => Ok(()),
        Asking::Yes => Err(Why::Asking),
        Asking::Unknown if hooks == Hooks::Needed => Err(Why::Unknown),
        Asking::Unknown => Ok(()),
    }
}

/// Type `line` (made [`plain`] by the caller) into a Claude Code session whose
/// hooks are heard, and send it.
pub async fn type_line(t: &impl Terminal, line: &str) -> Result<(), NotSent> {
    send(t, Agent::Claude, line, Hooks::Needed).await.map(drop)
}

/// Type `text` (made [`plain_lines`] by the caller) into `agent`, and send it.
pub async fn say(t: &impl Terminal, agent: Agent, text: &str) -> Result<Sent, NotSent> {
    send(t, agent, text, Hooks::IfAny).await
}

async fn send(t: &impl Terminal, agent: Agent, text: &str, hooks: Hooks) -> Result<Sent, NotSent> {
    // Two at once would each find the other's text in the box.
    static ONE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _one = ONE.lock().await;

    may_type(t, hooks)?;
    let screen = t.screen()?;
    if asks_on_screen(agent, &screen) {
        return Err(Why::Asking.into());
    }
    if agent == Agent::OpenCode && agent.works(&screen) {
        return Err(Why::Working.into());
    }
    // Something long was pasted there already: ours couldn't be told from it.
    if agent
        .input(&screen)
        .is_some_and(|b| solid(&b).contains(PASTED))
    {
        return Err(Why::NotReady.into());
    }
    let look = Look::new(agent, text, &screen);
    let spaced = format!("{text} ");
    let text = if text.chars().count() == 1 {
        &spaced
    } else {
        text
    };
    t.write(format!("{PASTE}{text}{PASTE_END}").as_bytes())?;
    let sent = match press_when_shown(t, &look, hooks).await {
        Ok(sent) => sent,
        Err(why @ (Why::Gone | Why::Unconfirmed)) => return Err(why.into()),
        Err(why) => {
            let left = !take_out(t, &look, text).await?;
            return Err(NotSent { why, left });
        }
    };

    let give_up = Instant::now() + GOES_WITHIN;
    while matches!(look.at(&t.screen()?), Shows::Alone | Shows::Pasted) {
        if Instant::now() >= give_up {
            return Err(Why::Stuck.into());
        }
        tokio::time::sleep(LOOK_EVERY).await;
    }
    Ok(sent)
}

async fn press_when_shown(t: &impl Terminal, look: &Look, hooks: Hooks) -> Result<Sent, Why> {
    let give_up = Instant::now() + SHOWS_WITHIN;
    let mut since = None;
    loop {
        tokio::time::sleep(LOOK_EVERY).await;
        let screen = t.screen()?;
        let seen = look.at(&screen);
        if asks_on_screen(look.agent, &screen) {
            return Err(Why::Asking);
        }
        if look.agent == Agent::OpenCode && look.agent.works(&screen) {
            return Err(Why::Working);
        }
        // Asked last: as close to the key as it gets.
        may_type(t, hooks)?;
        match seen {
            Shows::Alone | Shows::Pasted => {
                if since.get_or_insert_with(Instant::now).elapsed() < SHOWS_FOR {
                    continue;
                }
                let agent = look.agent;
                let Some(key) = agent.safe_key() else {
                    t.write(b"\r")?;
                    return Ok(Sent::Now);
                };
                t.write(key)?;
                if agent == Agent::Gemini && stays(t, look).await? {
                    // It is free: nothing it does can open a request now.
                    may_type(t, hooks)?;
                    if agent.works(&t.screen()?) {
                        return Err(Why::NotReady);
                    }
                    t.write(b"\r")?;
                    return Ok(Sent::Now);
                }
                return Ok(if agent.works(&screen) {
                    Sent::Queued
                } else {
                    Sent::Now
                });
            }
            Shows::AfterOther => return Err(Why::NotReady),
            Shows::No if Instant::now() >= give_up => return Err(Why::NotReady),
            Shows::No => since = None,
        }
    }
}

/// Whether the message is still in the box a moment after a key.
async fn stays(t: &impl Terminal, look: &Look) -> Result<bool, Why> {
    let give_up = Instant::now() + TAKES;
    while Instant::now() < give_up {
        tokio::time::sleep(LOOK_EVERY).await;
        if !matches!(look.at(&t.screen()?), Shows::Alone | Shows::Pasted) {
            return Ok(false);
        }
    }
    Ok(true)
}

/// Take the message out of the box again, if it can be seen there: one Backspace
/// for each letter, so that what was typed before it stays, or for all of a long
/// one. False when some of it may be left.
async fn take_out(t: &impl Terminal, look: &Look, text: &str) -> Result<bool, Why> {
    let letters = match look.at(&t.screen()?) {
        Shows::No => return Ok(false),
        Shows::Pasted => 1,
        Shows::Alone | Shows::AfterOther => text.chars().count(),
    };
    t.write(&vec![0x7f; letters])?;
    let give_up = Instant::now() + SHOWS_WITHIN;
    while Instant::now() < give_up {
        tokio::time::sleep(LOOK_EVERY).await;
        if look.at(&t.screen()?) == Shows::No {
            return Ok(true);
        }
    }
    Ok(false)
}

#[cfg(test)]
#[path = "type_line_tests.rs"]
mod tests;
