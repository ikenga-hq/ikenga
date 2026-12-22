//! Typing one line into a Claude Code session, and pressing Enter only once it is
//! known where that Enter goes.
//!
//! Enter answers whatever is on the screen. With a permission request open, text
//! and then Enter approved it in Claude Code 2.1.0, 2.1.176 and 2.1.292; in
//! 2.1.355 the text became the answer to an open question. So, in this order:
//!
//! 1. nothing is typed while the session asks something, or when that can't be
//!    told ([`super::terminal_asks`]);
//! 2. the line is typed without Enter;
//! 3. Enter is pressed once the line shows in Claude's input box with nothing
//!    before it, and still nothing is being asked;
//! 4. it counts as sent when the box has let go of it.
//!
//! If 3 fails, what can be seen of the line is taken out again, and the caller is
//! told when some may be left. A request can still open between the last look and
//! Enter. That takes microseconds, but nothing here can rule it out.
//!
//! The input box is told from everything else that starts with `❯` (menu choices,
//! earlier messages) by the no-break space after it, as all four versions above
//! draw it. One that draws it differently gets no Enter, and the caller is told.

use std::time::Duration;

use tokio::time::Instant;

use super::terminal_asks::{asking, Asking};
use crate::pty::PtyManager;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Why {
    Asking,
    /// Whether it asks something can't be told.
    Unknown,
    /// The line didn't show in the input box by itself.
    NotReady,
    /// Enter was pressed, and the line is still in the box.
    Stuck,
    Gone,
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
            Why::NotReady => {
                "That session wasn't ready for a message: something else is open or typed in it."
            }
            Why::Stuck => {
                "It was typed in that session but not sent. Press Enter there to send it."
            }
            Why::Gone => "That session has ended.",
        })?;
        if self.left {
            f.write_str(" Part of the message may be left in its input box, not sent.")?;
        }
        Ok(())
    }
}

const LOOK_EVERY: Duration = Duration::from_millis(40);
const SHOWS_WITHIN: Duration = Duration::from_millis(1500);
const GOES_WITHIN: Duration = Duration::from_millis(2000);

const PASTE: &str = "\x1b[200~";
const PASTE_END: &str = "\x1b[201~";
const BOX: &str = "❯\u{a0}";

/// `text` as one line with nothing in it that a terminal acts on. What a page
/// says about itself can end up here, and an escape would end the paste.
pub fn plain(text: &str) -> String {
    let spaced: String = text
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    spaced.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Only what is written: a line wraps, and some versions draw a frame.
fn solid(text: &str) -> String {
    text.chars()
        .filter(|c| !c.is_whitespace() && !matches!(c, '│' | '─'))
        .collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Shows {
    /// In the input box, with nothing before it.
    Alone,
    /// In the box, after something else.
    AfterOther,
    No,
}

fn shows(screen: &str, line: &str) -> Shows {
    let Some(at) = screen.rfind(BOX) else {
        return Shows::No;
    };
    let (in_box, line) = (solid(&screen[at + BOX.len()..]), solid(line));
    if in_box.starts_with(&line) {
        Shows::Alone
    } else if in_box.contains(&line) {
        Shows::AfterOther
    } else {
        Shows::No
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

fn may_type(t: &impl Terminal) -> Result<(), Why> {
    match t.asking() {
        Asking::No => Ok(()),
        Asking::Yes => Err(Why::Asking),
        Asking::Unknown => Err(Why::Unknown),
    }
}

/// Type `line` (made [`plain`] by the caller) into the session and send it.
pub async fn type_line(t: &impl Terminal, line: &str) -> Result<(), NotSent> {
    // Two at once would each find the other's text in the box.
    static ONE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _one = ONE.lock().await;

    may_type(t)?;
    t.write(format!("{PASTE}{line}{PASTE_END}").as_bytes())?;
    if let Err(why) = enter_when_shown(t, line).await {
        let left = why != Why::Gone && !take_out(t, line).await?;
        return Err(NotSent { why, left });
    }

    let give_up = Instant::now() + GOES_WITHIN;
    while shows(&t.screen()?, line) == Shows::Alone {
        if Instant::now() >= give_up {
            return Err(Why::Stuck.into());
        }
        tokio::time::sleep(LOOK_EVERY).await;
    }
    Ok(())
}

async fn enter_when_shown(t: &impl Terminal, line: &str) -> Result<(), Why> {
    let give_up = Instant::now() + SHOWS_WITHIN;
    loop {
        tokio::time::sleep(LOOK_EVERY).await;
        let seen = shows(&t.screen()?, line);
        // Asked last: as close to Enter as it gets.
        may_type(t)?;
        match seen {
            Shows::Alone => return t.write(b"\r"),
            Shows::AfterOther => return Err(Why::NotReady),
            Shows::No if Instant::now() >= give_up => return Err(Why::NotReady),
            Shows::No => {}
        }
    }
}

/// Take the line out of the box again, if it can be seen there: one Backspace
/// for each letter, so that what was typed before it stays. False when some of
/// it may be left.
async fn take_out(t: &impl Terminal, line: &str) -> Result<bool, Why> {
    if shows(&t.screen()?, line) == Shows::No {
        return Ok(false);
    }
    t.write(&vec![0x7f; line.chars().count()])?;
    let give_up = Instant::now() + SHOWS_WITHIN;
    while Instant::now() < give_up {
        tokio::time::sleep(LOOK_EVERY).await;
        if shows(&t.screen()?, line) == Shows::No {
            return Ok(true);
        }
    }
    Ok(false)
}

#[cfg(test)]
#[path = "type_line_tests.rs"]
mod tests;
