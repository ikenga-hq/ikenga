//! `/remote-control` and `/chrome` (docs/chat/spec.md §5.8): letting the
//! person go on from another device through the engine's maker, and letting
//! the engine into their browser. The engine refuses both as a typed message
//! in the way it runs here, so they are carried out as what they mean.

use super::super::driver::{Browser, OwnCommand};
use super::super::log::{CHROME, COMMAND};
use super::super::{ReachStatus, RemoteStatus};
use super::*;

const REMOTE: &str = "remote_control";
/// Where to look for it when the engine doesn't say.
const REMOTE_HOME: &str = "https://claude.ai/code";

#[derive(Default)]
pub(super) struct Reach {
    /// Set while it is wanted. The engine is told again when it starts anew.
    pub remote: Option<Remote>,
    /// What the person said in this conversation. `None`: as they have it
    /// everywhere.
    pub chrome: Option<bool>,
    /// How the last process was started.
    chrome_there: bool,
    /// Somebody just turned it on, so they are told what came of it.
    looking: bool,
}

pub(super) struct Remote {
    name: Option<String>,
    url: Option<String>,
}

impl Reach {
    pub fn status(&self, running: bool) -> ReachStatus {
        ReachStatus {
            remote_control: self.remote.as_ref().map(|r| RemoteStatus {
                state: match r.url {
                    _ if !running => "waiting",
                    Some(_) => "on",
                    None => "connecting",
                },
                url: r.url.clone(),
            }),
            chrome: self.chrome == Some(true),
        }
    }
}

fn linked(code: &str, message: &str, url: Option<&str>) -> Value {
    let mut event = notice(code, message);
    if let Some(url) = url {
        event["url"] = json!(url);
    }
    event
}

impl Session {
    /// For the process that is about to start.
    pub(super) fn with_chrome(&mut self) -> bool {
        let usual = || self.driver.chrome_by_default(&self.shared.env);
        // A shared key has no browser of its own to go to.
        let on = !self.is_shared() && self.reach.chrome.unwrap_or_else(usual);
        self.reach.chrome_there = on;
        on
    }

    /// The running process was started without what the person has said since.
    pub(super) fn chrome_has_changed(&self) -> bool {
        self.reach
            .chrome
            .is_some_and(|on| on != self.reach.chrome_there)
    }

    /// A process has just started: tell it what was turned on before.
    pub(super) fn connect(&mut self) {
        let Some(engine) = &self.engine else { return };
        if let Some(remote) = &mut self.reach.remote {
            remote.url = None;
            let _ = engine.set_remote(true, remote.name.as_deref());
        }
        if self.reach.looking {
            let _ = engine.look_for_browser();
        }
    }

    pub(super) async fn own_command(
        &mut self,
        command: OwnCommand,
        client_id: &str,
        text: &str,
        from: Actor,
    ) -> Result<(), HostError> {
        if self.is_shared() {
            return Err(HostError::new(
                "unsupported",
                "This conversation runs on a shared key. Remote Control and Chrome need your own \
                 Claude sign-in, so start a new conversation with that.",
            ));
        }
        let name = match &command {
            OwnCommand::RemoteControl { name } => name.clone(),
            OwnCommand::Chrome { .. } => None,
        };
        let turns_on = match command {
            OwnCommand::RemoteControl { .. } => self.reach.remote.is_none(),
            OwnCommand::Chrome { on } => on.unwrap_or(self.reach.chrome != Some(true)),
        };
        let remote = matches!(command, OwnCommand::RemoteControl { .. });
        // Before anything is said: if Claude can't start, that is the answer.
        if turns_on && remote {
            self.wake().await?;
        } else if !remote {
            let before = self.reach.chrome.replace(turns_on);
            self.reach.looking = turns_on;
            // In the middle of a turn it waits for the next one.
            if self.turn.is_none() && (turns_on || self.reach.remote.is_some()) {
                if let Err(e) = self.wake().await {
                    self.reach.chrome = before;
                    self.reach.looking = false;
                    return Err(e);
                }
            }
        }
        self.accepted.insert(client_id.to_string());
        let mut said = notice(COMMAND, text);
        said["client_id"] = json!(client_id);
        said["from"] = json!(from);
        self.emit(said);
        if !remote {
            let later = turns_on && self.turn.is_some();
            let mut event = notice(
                CHROME,
                match turns_on {
                    true if later => "Claude can use Chrome from your next message.",
                    true => "Claude may use Chrome in this conversation.",
                    false => "Claude no longer uses Chrome in this conversation.",
                },
            );
            event["on"] = json!(turns_on);
            self.emit(event);
        } else if turns_on {
            let name = name.or_else(|| self.row.title.clone());
            self.reach.remote = Some(Remote { name, url: None });
            self.idle_since = None;
            self.shared.slots.busy(&self.row.id);
            // `wake` has seen to it that there is one.
            if let Some(engine) = &self.engine {
                let remote = self.reach.remote.as_ref();
                let name = remote.and_then(|r| r.name.as_deref());
                let _ = engine.set_remote(true, name);
            }
        } else {
            self.reach.remote = None;
            if let Some(engine) = &self.engine {
                let _ = engine.set_remote(false, None);
            }
            self.rest();
            self.emit(notice(REMOTE, "Remote Control is off."));
        }
        self.changed().await;
        Ok(())
    }

    /// Have the engine running without a turn, the way it is wanted now.
    async fn wake(&mut self) -> Result<(), HostError> {
        self.may_start()?;
        self.settle().await;
        if self.turn.is_some() {
            return Ok(());
        }
        let there = self.engine.is_some();
        if there && !self.chrome_has_changed() && self.shared.slots.busy(&self.row.id) {
            if self.reach.looking {
                if let Some(engine) = &self.engine {
                    let _ = engine.look_for_browser();
                }
            }
            self.rest();
            return Ok(());
        }
        self.stop_engine(false).await;
        self.alone().await?;
        let agent = self.agent().await;
        self.not_stopped(agent.as_ref()).await?;
        let (max, me) = (self.shared.limits.processes, self.me.clone());
        self.shared.slots.acquire(&self.row.id, max, me)?;
        self.renew_github(agent.as_ref()).await;
        if let Err(e) = self.start_engine().await {
            self.stop_engine(true).await;
            self.changed().await;
            return Err(HostError::new("engine_failed", e));
        }
        if self.row.state == LiveState::Parked {
            self.row.state = LiveState::Idle;
        }
        self.rest();
        Ok(())
    }

    /// Idle again, unless a turn runs or nothing does.
    fn rest(&mut self) {
        if self.turn.is_none() && self.engine.is_some() {
            self.is_idle();
        }
    }

    pub(super) async fn remote_is(&mut self, is: Result<Option<String>, String>) {
        let Some(remote) = &mut self.reach.remote else {
            // Turned off meanwhile.
            return;
        };
        match is {
            Ok(url) => {
                let url = url.unwrap_or_else(|| REMOTE_HOME.to_string());
                remote.url = Some(url.clone());
                self.emit(linked(
                    REMOTE,
                    "Remote Control is on. You can go on with this conversation from claude.ai or \
                     the Claude app, and answer Claude's requests there. It stays on while Ikenga \
                     runs, until you type /remote-control again.",
                    Some(&url),
                ));
            }
            Err(why) => {
                self.reach.remote = None;
                self.rest();
                self.emit(notice(
                    "remote_control_failed",
                    &format!("Remote Control isn't on. Claude says: {why}"),
                ));
            }
        }
        self.changed().await;
    }

    /// Somebody wrote on the other device. Claude has it already.
    pub(super) async fn from_remote(&mut self, text: String) {
        if self.turn.is_some() {
            let said = format!("From Remote Control: {text}");
            self.emit(notice("from_remote", &said));
            return;
        }
        self.ensure_turn().await;
        if self.row.title.is_none() {
            self.row.title = title_of(&text);
        }
        let from = Actor {
            via: REMOTE.to_string(),
            name: Some("Remote Control".to_string()),
            ..Actor::default()
        };
        self.emit(json!({
            "type": "user_message",
            "content": [{ "type": "text", "text": text }],
            "from": from,
        }));
        self.changed().await;
    }

    pub(super) async fn browser_is(&mut self, found: Browser) {
        if !std::mem::take(&mut self.reach.looking) {
            return;
        }
        match found {
            Browser::Connected => self.emit(notice("chrome_found", "Chrome is connected.")),
            Browser::Missing { why, link } => {
                self.emit(linked("chrome_missing", &why, link.as_deref()));
            }
            Browser::Unavailable { why } => {
                // As it was: it would only be started again for nothing.
                self.reach.chrome = None;
                let mut event = notice(CHROME, &format!("Chrome isn't on. {why}"));
                event["on"] = Value::Null;
                self.emit(event);
            }
        }
        self.changed().await;
    }
}
