//! `terminal_say`: a message for what runs in a terminal
//! ([`crate::server::shared::terminal_say`]). A terminal is in this process, or in
//! the daemon that keeps it over a restart. The daemon is this app's own version
//! (`pty::daemon_client`), but Claude Code's hooks report here, so the message is
//! typed from here too, with the daemon's screen and keys.

use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::State;

use crate::pty::daemon_client::{DaemonInfo, DaemonState};
use crate::pty::foreground::ForegroundProcess;
use crate::pty::PtyManager;
use crate::server::shared::terminal_asks::{asking, Asking};
use crate::server::shared::terminal_say::{deliver, Message, Reply};
use crate::server::shared::type_line::{Pty, Terminal, Why};

#[tauri::command]
pub async fn terminal_say(
    manager: State<'_, Arc<PtyManager>>,
    daemon: State<'_, Arc<DaemonState>>,
    id: String,
    message: Message,
) -> Result<Reply, String> {
    if let Some(t) = manager
        .list_terminals()
        .into_iter()
        .find(|t| t.pty_id == id)
    {
        let to = Pty {
            pty: &manager,
            pty_id: &id,
            terminal_id: &t.terminal_id,
        };
        return deliver(&to, manager.foreground(&id).as_ref(), &message).await;
    }
    let info = daemon.get_info();
    if !info.available {
        return Err("That terminal has ended.".to_string());
    }
    // The daemon is asked with blocking calls.
    let run = tokio::runtime::Handle::current();
    tokio::task::spawn_blocking(move || {
        let (to, fg) = InDaemon::find(info, id)?;
        run.block_on(deliver(&to, fg.as_ref(), &message))
    })
    .await
    .map_err(|e| format!("sending failed: {e}"))?
}

struct InDaemon {
    info: DaemonInfo,
    pty_id: String,
    terminal_id: String,
}

impl InDaemon {
    fn find(info: DaemonInfo, pty_id: String) -> Result<(Self, Option<ForegroundProcess>), String> {
        let list = call(&info, "pty_list", json!({}))
            .map_err(|_| "Couldn't reach that terminal. It may have ended.".to_string())?;
        let terminal_id = list
            .as_array()
            .into_iter()
            .flatten()
            .find(|t| t["pty_id"] == pty_id.as_str() && t["status"] != "exited")
            .map(|t| t["terminal_id"].as_str().unwrap_or(&pty_id).to_string())
            .ok_or("That terminal has ended.")?;
        let fg = call(&info, "pty_foreground", json!({ "id": pty_id }))
            .ok()
            .and_then(|v| serde_json::from_value(v).ok());
        let it = Self {
            info,
            pty_id,
            terminal_id,
        };
        Ok((it, fg))
    }
}

/// `Err(None)`: no answer, so it may have been done.
fn call(info: &DaemonInfo, cmd: &str, args: Value) -> Result<Value, Option<String>> {
    let reply = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(5))
        .build()
        .post(&format!("{}/api/rpc", info.http_url))
        .set("Authorization", &format!("Bearer {}", info.token))
        .send_json(json!({ "cmd": cmd, "args": args }));
    let reply: Value = match reply {
        Ok(r) => r.into_json().map_err(|_| None)?,
        Err(ureq::Error::Status(code, _)) => return Err(Some(format!("HTTP {code}"))),
        Err(ureq::Error::Transport(_)) => return Err(None),
    };
    if reply["ok"] == true {
        Ok(reply["data"].clone())
    } else {
        Err(Some(
            reply["error"].as_str().unwrap_or_default().to_string(),
        ))
    }
}

fn why(e: Option<String>) -> Why {
    e.map_or(Why::Unconfirmed, |_| Why::Gone)
}

impl Terminal for InDaemon {
    fn write(&self, bytes: &[u8]) -> Result<(), Why> {
        let data = String::from_utf8_lossy(bytes);
        call(
            &self.info,
            "pty_write",
            json!({ "id": self.pty_id, "data": data }),
        )
        .map(drop)
        .map_err(why)
    }
    fn screen(&self) -> Result<String, Why> {
        call(&self.info, "pty_screen", json!({ "id": self.pty_id }))
            .map_err(why)?
            .as_str()
            .map(str::to_string)
            .ok_or(Why::Gone)
    }
    fn asking(&self) -> Asking {
        asking(&self.terminal_id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    /// A daemon that answers each call with the next line, or hangs up.
    fn daemon(answers: Vec<Option<&'static str>>) -> DaemonInfo {
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let http_url = format!("http://{}", server.local_addr().unwrap());
        std::thread::spawn(move || {
            for answer in answers {
                let (mut c, _) = server.accept().unwrap();
                let (mut asked, mut some) = (Vec::new(), [0; 4096]);
                while !asked.ends_with(b"}") {
                    let n = c.read(&mut some).unwrap();
                    asked.extend(&some[..n]);
                }
                if let Some(body) = answer {
                    let _ = write!(
                        c,
                        "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    );
                }
            }
        });
        DaemonInfo {
            available: true,
            http_url,
            ..Default::default()
        }
    }

    fn person(text: &str) -> Message {
        serde_json::from_value(json!({ "text": text, "person": true })).unwrap()
    }

    const LIST: &str =
        r#"{"ok":true,"data":[{"pty_id":"p","terminal_id":"t","status":"running"}]}"#;
    const BASH: &str = r#"{"ok":true,"data":{"pid":1,"name":"bash","args":["bash"],"cwd":null}}"#;
    const SCREEN: &str = r#"{"ok":true,"data":"$ "}"#;

    async fn send(answers: Vec<Option<&'static str>>) -> Result<Reply, String> {
        let info = daemon(answers);
        let run = tokio::runtime::Handle::current();
        tokio::task::spawn_blocking(move || {
            let (to, fg) = InDaemon::find(info, "p".into())?;
            run.block_on(deliver(&to, fg.as_ref(), &person("ls")))
        })
        .await
        .unwrap()
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_background_terminal_that_has_it_and_ones_that_dont() {
        let (list, bash, screen) = (Some(LIST), Some(BASH), Some(SCREEN));
        let took = Some(r#"{"ok":true,"data":true}"#);
        let refused = Some(r#"{"ok":false,"error":"unknown pty id: p"}"#);
        assert!(send(vec![list, bash, screen, took]).await.is_ok());
        for (answers, says) in [
            (vec![list, bash, screen, refused], "has ended"),
            // It may have arrived.
            (vec![list, bash, screen, None], "didn't confirm"),
            // A daemon that has no `pty_screen` gets nothing.
            (vec![list, bash, refused], "has ended"),
            (vec![Some(r#"{"ok":true,"data":[]}"#)], "has ended"),
            (vec![None], "Couldn't reach"),
        ] {
            let e = send(answers).await.unwrap_err();
            assert!(e.contains(says), "{e}");
        }
    }
}
