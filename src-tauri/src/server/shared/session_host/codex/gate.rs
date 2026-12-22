//! The gate in front of Codex's tools: a hook that hands every call to Ikenga
//! and waits.
//!
//! Codex's own questions aren't enough. With them set to ask about
//! everything, it still runs what a saved rule or an MCP server's settings
//! allow, and opens any picture, without a word. Its `PreToolUse` hook comes
//! before all of that. It is given to this one process on the command line,
//! so the person's files stay as they are, and blocks when it fails.
//!
//! They talk through files in a folder only this person can open: the hook
//! writes `<n>.ask` and waits for `<n>.answer`. That also works from WSL.

use std::path::{Path, PathBuf};

use serde_json::Value;

/// Where the hook finds the folder.
pub const FOLDER: &str = "IKENGA_GATE";
const SCRIPT: &str = include_str!("gate.sh");
/// Run by the person's own login shell, whichever that is: a line that means
/// the same in all of them.
pub const COMMAND: &str = r#"exec /bin/sh "$IKENGA_GATE/gate.sh""#;
const ALLOW: &str = "allow";

/// The hook as Codex's configuration has it, longer-lived than any answer
/// takes. `trusted`: its key and hash, without which Codex skips it.
pub fn config(trusted: Option<&(String, String)>) -> String {
    let command = Value::from(COMMAND);
    let state = trusted.map_or_else(String::new, |(key, hash)| {
        let (key, hash) = (Value::from(key.as_str()), Value::from(hash.as_str()));
        format!(",state={{{key}={{trusted_hash={hash}}}}}")
    });
    format!(
        "hooks={{PreToolUse=[{{hooks=[{{type=\"command\",command={command},\
         timeout=604800,onFailure=\"block\"}}]}}]{state}}}"
    )
}

/// What `hooks/list` says of ours.
#[derive(Debug, PartialEq)]
pub enum Installed {
    Yes,
    /// There, but not trusted yet: with this it will be.
    Needs((String, String)),
    No,
}

pub fn installed(list: &Value) -> Installed {
    let mut hooks = list["data"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|d| d["hooks"].as_array().into_iter().flatten());
    let ours = hooks.find(|h| {
        h["source"] == "sessionFlags" && h["eventName"] == "preToolUse" && h["command"] == COMMAND
    });
    let Some(ours) = ours.filter(|h| h["enabled"] == true) else {
        return Installed::No;
    };
    if ours["trustStatus"] == "trusted" {
        return Installed::Yes;
    }
    match (ours["key"].as_str(), ours["currentHash"].as_str()) {
        (Some(key), Some(hash)) => Installed::Needs((key.into(), hash.into())),
        _ => Installed::No,
    }
}

/// The folder. Gone with this, which turns away whoever still waits.
pub struct Gate {
    dir: PathBuf,
}

/// A call that waits, and where its answer goes.
#[derive(Debug, Clone, PartialEq)]
pub struct Waiting {
    pub ticket: String,
    pub call: Value,
}

impl Gate {
    pub fn new() -> Result<Self, String> {
        let name = format!("ikenga-codex-{}", uuid::Uuid::new_v4().simple());
        let dir = std::env::temp_dir().join(name);
        let mut make = std::fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut make, 0o700);
        make.create(&dir)
            .and_then(|()| std::fs::write(dir.join("gate.sh"), SCRIPT))
            .map_err(|e| format!("Codex's requests can't be received: {e}"))?;
        Ok(Self { dir })
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// Who has come since the last look.
    pub fn arrivals(&self) -> Vec<Waiting> {
        let mut out = Vec::new();
        for entry in std::fs::read_dir(&self.dir).into_iter().flatten().flatten() {
            let path = entry.path();
            let name = entry.file_name();
            let Some(ticket) = name.to_str().and_then(|n| n.strip_suffix(".ask")) else {
                continue;
            };
            // Moved into place whole, so it can be read at once.
            let call = std::fs::read(&path)
                .ok()
                .and_then(|b| serde_json::from_slice(&b).ok());
            let _ = std::fs::remove_file(&path);
            match call {
                Some(call) => out.push(Waiting {
                    ticket: ticket.to_string(),
                    call,
                }),
                None => self.answer(ticket, Err("Ikenga couldn't read this request.")),
            }
        }
        out
    }

    /// `Err` with what to tell the model.
    pub fn answer(&self, ticket: &str, answer: Result<(), &str>) {
        let text = match answer {
            Ok(()) => ALLOW,
            // Never empty, and never the word for yes.
            Err(why) if why.trim().is_empty() || why.trim() == ALLOW => "Refused.",
            Err(why) => why,
        };
        let ready = self.dir.join(format!("{ticket}.ready"));
        let done = std::fs::write(&ready, text)
            .and_then(|()| std::fs::rename(&ready, self.dir.join(format!("{ticket}.answer"))));
        if let Err(e) = done {
            // It goes on waiting, and nothing runs.
            tracing::warn!("codex session: a request could not be answered: {e}");
        }
    }
}

impl Drop for Gate {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_a_hook_that_runs_counts_as_installed() {
        let list = |more: Value| {
            let mut hook = json!({
                "key": "k", "currentHash": "sha256:1", "source": "sessionFlags",
                "eventName": "preToolUse", "command": COMMAND, "enabled": true,
                "trustStatus": "trusted",
            });
            for (k, v) in more.as_object().unwrap() {
                hook[k] = v.clone();
            }
            installed(&json!({ "data": [{ "hooks": [{ "source": "user" }, hook] }] }))
        };
        assert_eq!(list(json!({})), Installed::Yes);
        let hash = ("k".to_string(), "sha256:1".to_string());
        for not_yet in ["untrusted", "modified"] {
            let got = list(json!({ "trustStatus": not_yet }));
            assert_eq!(got, Installed::Needs(hash.clone()), "{not_yet}");
        }
        for other in [
            json!({ "enabled": false }),
            json!({ "source": "user" }),
            json!({ "command": "true" }),
            json!({ "eventName": "postToolUse" }),
        ] {
            assert_eq!(list(other.clone()), Installed::No, "{other}");
        }
        assert_eq!(installed(&json!({})), Installed::No);
    }

    #[test]
    fn the_configuration_is_toml() {
        let trusted = ("/<session-flags>/c.toml:x:0:0".into(), "sha256:ab".into());
        let text = config(Some(&trusted));
        let parsed: toml::Table = text.parse().unwrap();
        let hooks = &parsed["hooks"];
        let hook = &hooks["PreToolUse"][0]["hooks"][0];
        assert_eq!(hook["command"].as_str(), Some(COMMAND));
        assert_eq!(hook["onFailure"].as_str(), Some("block"));
        let hash = &hooks["state"][trusted.0.as_str()]["trusted_hash"];
        assert_eq!(hash.as_str(), Some("sha256:ab"));
        assert!(!config(None).contains("state"));
    }

    #[cfg(unix)]
    mod with_the_script {
        use super::*;
        use std::io::Write;
        use std::process::{Child, Command, Output, Stdio};
        use std::time::{Duration, Instant};

        fn hook(dir: &Path, input: &str) -> Child {
            let mut child = Command::new("sh")
                .args(["-c", COMMAND])
                .env(FOLDER, dir)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap();
            let mut stdin = child.stdin.take().unwrap();
            if let Err(e) = stdin.write_all(input.as_bytes()) {
                // Without its folder it refuses before it reads anything.
                assert_eq!(e.kind(), std::io::ErrorKind::BrokenPipe, "{e}");
            }
            child
        }

        fn wait_for(gate: &Gate) -> Waiting {
            let end = Instant::now() + Duration::from_secs(10);
            while Instant::now() < end {
                if let Some(w) = gate.arrivals().pop() {
                    return w;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            panic!("nobody came");
        }

        fn said(out: &Output) -> (Option<i32>, String) {
            let text = String::from_utf8_lossy(&out.stderr).trim().to_string();
            (out.status.code(), text)
        }

        #[test]
        fn a_yes_lets_it_through_and_a_no_says_why() {
            let gate = Gate::new().unwrap();
            for (answer, want) in [
                (Ok(()), (Some(0), "")),
                (Err("Not that one."), (Some(2), "Not that one.")),
                (Err("allow"), (Some(2), "Refused.")),
                (Err(""), (Some(2), "Refused.")),
            ] {
                let child = hook(gate.dir(), r#"{"tool_name":"Bash"}"#);
                let w = wait_for(&gate);
                assert_eq!(w.call["tool_name"], "Bash");
                assert_eq!(gate.arrivals(), [], "handed over once");
                gate.answer(&w.ticket, answer);
                let (code, text) = said(&child.wait_with_output().unwrap());
                assert_eq!((code, text.as_str()), want);
            }
            let left = std::fs::read_dir(gate.dir()).unwrap().count();
            assert_eq!(left, 1, "only the script is left");
        }

        #[test]
        fn without_ikenga_nothing_passes() {
            let gate = Gate::new().unwrap();
            let waiting = hook(gate.dir(), "{}");
            wait_for(&gate);
            let dir = gate.dir().to_path_buf();
            drop(gate);
            assert_eq!(waiting.wait_with_output().unwrap().status.code(), Some(2));
            let late = hook(&dir, "{}").wait_with_output().unwrap();
            assert!(!late.status.success());
        }

        #[test]
        fn what_cannot_be_read_is_refused() {
            let gate = Gate::new().unwrap();
            let child = hook(gate.dir(), "not json");
            let end = Instant::now() + Duration::from_secs(10);
            let mut child = child;
            while child.try_wait().unwrap().is_none() && Instant::now() < end {
                assert_eq!(gate.arrivals(), []);
                std::thread::sleep(Duration::from_millis(10));
            }
            assert_eq!(child.wait().unwrap().code(), Some(2));
        }

        #[test]
        fn the_folder_is_the_persons_alone() {
            use std::os::unix::fs::PermissionsExt;
            let gate = Gate::new().unwrap();
            let mode = std::fs::metadata(gate.dir()).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o700);
        }
    }
}
