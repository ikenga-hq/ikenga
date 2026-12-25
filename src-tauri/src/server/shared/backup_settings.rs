//! A person's settings in a backup, and what of them comes back.
//!
//! They live in `~/.ikenga/settings.json`, outside the database, and go into the backup as an
//! entry of their own. A backup from before that holds the database's copy of most of them,
//! mixed with the open project's; from those only what differs from the default is offered.
//!
//! A backup may come from another computer, or from someone else. So what only fits one
//! computer (a shell, a WSL distribution, a folder) is taken over only if it is really there,
//! and the person sees every change before they agree. Nothing here starts a program that a
//! backup names, or asks another computer whether a file is there.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::backup_paths::{is_network, Move};
use super::backups::db_at;
use super::settings::schema::{self, SettingsDocument};
use super::settings::scope::{personal_path, read_document, write_bytes_atomic};
use super::shell_detect::ShellProfile;

/// The entry's name in the archive.
pub const ENTRY: &str = "settings.json";
pub const MAX_BYTES: u64 = 4 * 1024 * 1024;
/// In the folder of a restore that waits for the next start.
pub const STAGED: &str = "settings-pending.json";

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Source {
    /// The settings themselves.
    File,
    /// What an older backup's database says about them.
    Older,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Change {
    pub field: String,
    pub from: Value,
    pub to: Value,
}

/// Something in the backup that isn't on this computer, so today's choice stays.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Kept {
    pub field: String,
    /// What isn't there, as a person would name it.
    pub what: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SettingsPreview {
    pub source: Source,
    pub changes: Vec<Change>,
    pub kept: Vec<Kept>,
    /// They are in the backup and can't be read; then nothing of them comes back.
    pub problem: Option<String>,
}

pub struct Planned {
    pub document: SettingsDocument,
    pub preview: SettingsPreview,
}

/// What is on this computer.
pub struct Here {
    pub shells: Vec<ShellProfile>,
    /// Whether a program can be started.
    pub runs: fn(&str) -> bool,
    /// Whether a folder is there, or the one it would be made in.
    pub folder: fn(&str) -> bool,
}

impl Here {
    /// Asks WSL for its distributions on Windows, so not for an async thread.
    pub fn look() -> Self {
        Here {
            shells: super::shell_detect::detect_shells(),
            runs: |program| {
                let path = Path::new(program);
                if path.components().count() > 1 {
                    return path.is_absolute() && path.is_file();
                }
                which::which_in(program, Some(crate::runtime::augmented_path()), "/").is_ok()
            },
            folder: |folder| {
                let path = Path::new(folder);
                path.is_absolute() && (path.is_dir() || path.parent().is_some_and(Path::is_dir))
            },
        }
    }

    fn distro(&self, name: &str) -> bool {
        self.shells
            .iter()
            .any(|s| s.distro.as_deref() == Some(name))
    }

    /// Whether `profile` (a shell someone added) can be started.
    fn shell(&self, profile: &Value) -> bool {
        if let Some(distro) = profile["distro"].as_str() {
            return self.distro(distro);
        }
        profile["cmd"][0]
            .as_str()
            .is_some_and(|program| !is_network(program) && (self.runs)(program))
    }
}

/// The settings an older backup's database holds: only what differs from the default, since
/// the rest may never have been chosen.
async fn from_database(db: &Path) -> Result<Option<SettingsDocument>, String> {
    let pool = sqlx::SqlitePool::connect_with(db_at(db, true))
        .await
        .map_err(|e| format!("open the backup's database: {e}"))?;
    let rows: Result<Vec<(String, String)>, _> =
        sqlx::query_as("SELECT key, value FROM settings_kv ORDER BY key")
            .fetch_all(&pool)
            .await;
    pool.close().await;
    let mut all = SettingsDocument::default();
    // One without the table has none.
    for (key, raw) in rows.unwrap_or_default() {
        let personal = schema::legacy_binding(&key)
            .is_some_and(|b| b.target == schema::LegacyTarget::Personal);
        if personal && !raw.is_empty() {
            // One that can't be read is one that isn't offered.
            let _ = schema::apply_legacy_value(&mut all, &key, &raw);
        }
    }
    let default = SettingsDocument::default().resolved();
    let mut chosen = SettingsDocument::default();
    for field in fields() {
        let Some(value) = all.get_field(field) else {
            continue;
        };
        if Some(value) != default.get_field(field) && !value.is_null() {
            chosen.set_field(field, value.clone())?;
        }
    }
    Ok(chosen.has_content().then_some(chosen))
}

/// A person's own settings, in the order the page has them. First run has rules of its own.
fn fields() -> impl Iterator<Item = &'static str> {
    schema::RESOLVED_DEFAULT_FIELDS
        .iter()
        .copied()
        .chain(["workspace.explorerSections"])
        .filter(|f| !schema::is_project_only_field(f))
}

/// What a restore would make of the settings at `home`. `archived`: the archive's entry.
/// `db`: the backup's database, its paths already where they belong. `None`: it holds none.
pub async fn plan(
    archived: Option<&[u8]>,
    db: &Path,
    moved: Option<Move<'_>>,
    home: &Path,
    here: &Here,
) -> Result<Option<Planned>, String> {
    // Settings that can't be read count as none: the file itself is kept aside either way.
    let present = read_document(&personal_path(home))
        .ok()
        .flatten()
        .unwrap_or_default();
    let (source, wanted) = match archived {
        Some(bytes) => {
            let read = serde_json::from_slice::<Value>(bytes)
                .map_err(|e| e.to_string())
                .and_then(|mut json| {
                    if let Some(moved) = &moved {
                        moved.json(&mut json);
                    }
                    SettingsDocument::parse(json.to_string().as_bytes())
                });
            match read {
                Ok(document) => (Source::File, document),
                Err(problem) => {
                    return Ok(Some(Planned {
                        document: present,
                        preview: SettingsPreview {
                            source: Source::File,
                            changes: Vec::new(),
                            kept: Vec::new(),
                            problem: Some(problem),
                        },
                    }))
                }
            }
        }
        None => match from_database(db).await? {
            Some(chosen) => (Source::Older, present.merge(&chosen)),
            None => return Ok(None),
        },
    };
    Ok(Some(settle(source, wanted, &present, home, here)?))
}

/// `wanted`, with today's choice wherever its own isn't on this computer.
fn settle(
    source: Source,
    wanted: SettingsDocument,
    present: &SettingsDocument,
    home: &Path,
    here: &Here,
) -> Result<Planned, String> {
    let mut document = wanted.clone();
    let mut kept: Vec<Kept> = Vec::new();
    let mut keep = |document: &mut SettingsDocument, field: &str, what: &str| {
        kept.push(Kept {
            field: field.into(),
            what: what.into(),
        });
        put(document, field, present.get_field(field))
    };
    let text = |d: &SettingsDocument, field: &str| {
        d.get_field(field)
            .and_then(Value::as_str)
            .map(str::to_string)
    };
    let differs = |field: &str| wanted.get_field(field) != present.get_field(field);

    // Shells: the backup's that run here, and today's that it doesn't know.
    const SHELLS: &str = "engines.customShellProfiles";
    let list = |d: &SettingsDocument| {
        d.get_field(SHELLS)
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
    };
    let (theirs, ours) = (list(&wanted), list(present));
    let mut shells = Vec::new();
    for shell in &theirs {
        if ours.contains(shell) || here.shell(shell) {
            shells.push(shell.clone());
        } else {
            let name = [&shell["label"], &shell["id"]]
                .into_iter()
                .find_map(Value::as_str);
            keep(&mut document, SHELLS, name.unwrap_or("?"))?;
        }
    }
    for shell in &ours {
        if !shells.iter().any(|s| s["id"] == shell["id"]) {
            shells.push(shell.clone());
        }
    }
    let found: Vec<String> = shells
        .iter()
        .filter_map(|s| s["id"].as_str().map(str::to_string))
        .chain(here.shells.iter().map(|s| s.id.clone()))
        .collect();
    put(
        &mut document,
        SHELLS,
        (!shells.is_empty())
            .then_some(Value::Array(shells))
            .as_ref(),
    )?;

    const SHELL: &str = "engines.defaultShellId";
    if let Some(id) = text(&wanted, SHELL).filter(|id| differs(SHELL) && !found.contains(id)) {
        keep(&mut document, SHELL, &id)?;
    }

    // Where agents run, and in which distribution: one answer in two fields.
    const PLACE: &str = "engines.agentEnvironment";
    const DISTRO: &str = "engines.agentWslDistro";
    if differs(PLACE) || differs(DISTRO) {
        let distro = text(&wanted, DISTRO);
        let there = match &distro {
            Some(name) => here.distro(name),
            None => {
                text(&wanted, PLACE).as_deref() != Some("wsl")
                    || here.shells.iter().any(|s| s.distro.is_some())
            }
        };
        if !there {
            keep(&mut document, PLACE, distro.as_deref().unwrap_or("WSL"))?;
            put(&mut document, DISTRO, present.get_field(DISTRO))?;
        }
    }

    const PICTURES: &str = "storage.screenshotDirectory";
    if let Some(folder) = text(&wanted, PICTURES).filter(|_| differs(PICTURES)) {
        let ours = Path::new(&folder).starts_with(home);
        if !((ours || !is_network(&folder)) && (here.folder)(&folder)) {
            keep(&mut document, PICTURES, &folder)?;
        }
    }

    // First run: that it is over comes back, never that it isn't. Which agent was found, where,
    // and whether it is signed in is a fact about a computer.
    const FIRST_RUN: &str = "workspace.onboarding";
    let over = |d: &SettingsDocument| {
        d.get_field(FIRST_RUN)
            .is_some_and(|o| o["completedAt"].is_number())
    };
    if !over(&wanted) || over(present) {
        put(&mut document, FIRST_RUN, present.get_field(FIRST_RUN))?;
    } else if let Some(mut first_run) = wanted.get_field(FIRST_RUN).cloned() {
        let found_here = present
            .get_field(FIRST_RUN)
            .and_then(|o| o.pointer("/steps/engine/payload"))
            .cloned();
        if let Some(step) = first_run
            .pointer_mut("/steps/engine")
            .and_then(Value::as_object_mut)
        {
            let agent = step.get("payload").map(|p| p["agentId"].clone());
            match found_here.or(agent.map(|id| json!({ "agentId": id }))) {
                Some(payload) => step.insert("payload".into(), payload),
                None => step.remove("payload"),
            };
        }
        put(&mut document, FIRST_RUN, Some(&first_run))?;
    }

    document.validate()?;
    let (now, then) = (present.resolved(), document.resolved());
    let changes = fields()
        .filter_map(|field| {
            let (from, to) = (now.get_field(field), then.get_field(field));
            (from != to).then(|| Change {
                field: field.into(),
                from: from.cloned().unwrap_or(Value::Null),
                to: to.cloned().unwrap_or(Value::Null),
            })
        })
        .collect();
    Ok(Planned {
        document,
        preview: SettingsPreview {
            source,
            changes,
            kept,
            problem: None,
        },
    })
}

fn put(document: &mut SettingsDocument, field: &str, value: Option<&Value>) -> Result<(), String> {
    match value {
        Some(value) => document.set_field(field, value.clone()),
        None => document.remove_field(field),
    }
}

// ─── the files ───────────────────────────────────────────────────────────────

/// The settings of the person at `home`, as they are on disk, for a backup.
pub fn read_for_backup(home: &Path) -> Result<Option<Vec<u8>>, String> {
    let path = personal_path(home);
    match std::fs::read(&path) {
        Ok(bytes) if bytes.len() as u64 > MAX_BYTES => Err(format!(
            "your settings ({}) are too large to back up",
            path.display()
        )),
        Ok(bytes) => Ok(Some(bytes)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("read your settings ({}): {e}", path.display())),
    }
}

/// Where the settings that are there now go when a restore replaces them; `None` when there
/// are none.
pub fn aside(home: &Path) -> Option<PathBuf> {
    let path = personal_path(home);
    let stamp = chrono::Local::now().format("%Y-%m-%d-%H%M%S");
    path.exists()
        .then(|| path.with_file_name(format!("settings.before-restore-{stamp}.json")))
}

/// Replace the settings at `home`, after putting the ones that are there at `aside`.
pub fn replace(home: &Path, document: &[u8], aside: Option<&Path>) -> Result<(), String> {
    let path = personal_path(home);
    SettingsDocument::parse(document)?;
    if let Some(aside) = aside {
        match std::fs::copy(&path, aside) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                return Err(format!("keep your settings as {}: {e}", aside.display()))
            }
            _ => {}
        }
    }
    write_bytes_atomic(&path, document)
}

/// For the next start: what [`put_staged`] is to do.
pub fn stage(document: &SettingsDocument, aside: Option<&Path>) -> Result<Vec<u8>, String> {
    let settings: Value =
        serde_json::from_slice(&document.to_bytes()?).map_err(|e| e.to_string())?;
    serde_json::to_vec(&json!({ "settings": settings, "aside": aside })).map_err(|e| e.to_string())
}

pub fn put_staged(staged: &[u8], home: &Path) -> Result<(), String> {
    let staged: Value =
        serde_json::from_slice(staged).map_err(|e| format!("read the staged settings: {e}"))?;
    let document = serde_json::to_vec_pretty(&staged["settings"]).map_err(|e| e.to_string())?;
    replace(home, &document, staged["aside"].as_str().map(Path::new))
}

#[cfg(test)]
#[path = "backup_settings_tests.rs"]
mod tests;
