//! A project that goes to a new owner, as the two people's own parts of the
//! server see it (`access::handover` is the broker's side and tells the whole
//! story). Internal arms: only the broker calls them.
//!
//! * `handover_projects`: the old owner's projects that have a folder.
//! * `handover_export`: everything Ikenga itself keeps about one of them. It
//!   only reads, so it works in the read-only child of somebody whose access
//!   has ended.
//! * `handover_import`: the new owner's child puts a parcel
//!   (`server::operator::handover`) in its place. It runs as the new owner,
//!   so nothing it reads there can reach further than they can.
//! * `handover_forget`: takes back what an import did.
//!
//! Before the import changes anything it writes down what it will make
//! ([`Placed`], in the parcel), so that it can be taken back, and so that the
//! same import asked for twice is one import.

use std::collections::HashSet;
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::SqlitePool;

use super::share::{now_ms, resolve_root};
use super::{AccessError, Code};
use crate::server::operator::handover::{self as parcel, ATTACHED, CLAUDE, EVENTS, PARCEL};
use crate::server::shared::projects::{self, ListChangeKind, ListChangedSink as _};
use crate::server::shared::session_host::{log, store::DeletedClaude};
use crate::server::AppState;

/// What `handover_export` answers, and the parcel's `rows.json`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Rows {
    pub project: ProjectRow,
    pub root: PathBuf,
    pub data: PathBuf,
    pub conversations: Vec<Conversation>,
    /// Claude's ids of the ones that were deleted here.
    pub deleted: Vec<String>,
    pub comments: Vec<Comment>,
    pub threads: Vec<Thread>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, sqlx::FromRow)]
#[serde(default)]
pub struct ProjectRow {
    pub id: String,
    pub display_name: String,
    pub icon: Option<String>,
    pub color: Option<String>,
    pub description: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, sqlx::FromRow)]
#[serde(default)]
pub struct Conversation {
    pub run_id: String,
    pub engine_id: String,
    pub external_id: Option<String>,
    pub brief: Option<String>,
    pub title: Option<String>,
    pub cwd: Option<String>,
    pub model: Option<String>,
    pub log_epoch: Option<String>,
    pub started_at: Option<String>,
    pub last_seen_at: Option<String>,
    pub archived_at: Option<i64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, sqlx::FromRow)]
#[serde(default)]
pub struct Comment {
    pub artifact_path: String,
    pub selector: String,
    pub text: String,
    pub status: String,
    pub position_x: Option<f64>,
    pub position_y: Option<f64>,
    pub thread_id: Option<String>,
    pub sink: Option<String>,
    pub created_at: i64,
    pub acknowledged_at: Option<i64>,
    pub resolved_at: Option<i64>,
    /// `None`: whoever's workspace it is in.
    pub author_principal_id: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Thread {
    pub id: String,
    pub folder_path: String,
    pub created_at: i64,
    pub last_message_at: i64,
    pub messages: Vec<Message>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, sqlx::FromRow)]
#[serde(default)]
pub struct Message {
    pub role: String,
    pub content_md: String,
    pub scope_chip_json: Option<String>,
    pub created_at: i64,
}

/// What an import made, in `placed.json`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
struct Placed {
    /// All of it is there.
    done: bool,
    project_id: String,
    root: PathBuf,
    conversations: Vec<String>,
    /// Files and folders outside the project: where each was in the parcel,
    /// and where it goes.
    files: Vec<(PathBuf, PathBuf)>,
    threads: Vec<String>,
    /// Conversations that can be gone on with, and that can only be read.
    going_on: usize,
    read_only: usize,
}

fn internal(e: impl std::fmt::Display) -> AccessError {
    AccessError::internal(e)
}

fn text<'a>(args: &'a Value, key: &str) -> Result<&'a str, AccessError> {
    args.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AccessError::new(Code::InvalidRequest, format!("`{key}` is required")))
}

/// The arms above; `None` for any other command.
pub async fn answer(
    state: &AppState,
    cmd: &str,
    args: &Value,
) -> Option<Result<Value, AccessError>> {
    Some(match cmd {
        "handover_projects" => list(state).await,
        "handover_export" => match text(args, "projectId") {
            Ok(id) => export(state, id).await.and_then(|rows| {
                serde_json::to_value(rows).map_err(internal)
            }),
            Err(e) => Err(e),
        },
        "handover_import" => match Import::of(state, args).await {
            Ok(import) => import.run(state).await,
            Err(e) => Err(e),
        },
        "handover_forget" => match Import::of(state, args).await {
            Ok(import) => import.forget(state).await,
            Err(e) => Err(e),
        },
        _ => return None,
    })
}

async fn reader(state: &AppState) -> Result<SqlitePool, AccessError> {
    let db = state.pa_db.as_ref().ok_or_else(|| internal("no project store"))?;
    db.ensure_reader_pool().await.map_err(internal)
}

async fn list(state: &AppState) -> Result<Value, AccessError> {
    let rows: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT id, display_name, root_path FROM projects WHERE archived_at IS NULL \
           AND is_default = 0 AND TRIM(COALESCE(root_path, '')) <> '' ORDER BY position",
    )
    .fetch_all(&reader(state).await?)
    .await
    .map_err(internal)?;
    let rows: Vec<Value> = (rows.into_iter())
        .map(|(id, name, root)| json!({ "id": id, "name": name, "root": canonical(&root) }))
        .collect();
    Ok(json!({ "projects": rows }))
}

/// As the broker finds it. `null` when it isn't there.
fn canonical(root: &str) -> Option<PathBuf> {
    Path::new(root).canonicalize().ok().filter(|p| p.is_dir())
}

/// `path` with `from` before it changed into `to`; `None` when it is
/// somewhere else.
fn moved(path: &str, from: &Path, to: &Path) -> Option<String> {
    let rest = Path::new(path).strip_prefix(from).ok()?;
    let new = match rest.as_os_str().is_empty() {
        true => to.to_path_buf(),
        false => to.join(rest),
    };
    Some(new.to_string_lossy().into_owned())
}

async fn export(state: &AppState, project_id: &str) -> Result<Rows, AccessError> {
    let root = resolve_root(state, project_id).await?.root;
    let pool = reader(state).await?;
    let data = state.config.data_dir.as_deref();
    let data = data.ok_or_else(|| internal("no data folder"))?;
    let data = data.canonicalize().map_err(internal)?;
    let project: (String, String, Option<String>, Option<String>, Option<String>, String) =
        sqlx::query_as(
            "SELECT id, display_name, icon, color, description, root_path FROM projects \
             WHERE id = ? AND archived_at IS NULL AND is_default = 0",
        )
        .bind(project_id)
        .fetch_optional(&pool)
        .await
        .map_err(internal)?
        .ok_or_else(|| AccessError::new(Code::NotFound, "no such project"))?;
    let (id, display_name, icon, color, description, written) = project;
    // As it was written down, and as it is.
    let inside = |path: &str| {
        moved(path, Path::new(&written), &root).or_else(|| moved(path, &root, &root))
    };

    let mut conversations: Vec<Conversation> = Vec::new();
    let rows: Vec<(Option<String>, Conversation)> = sqlx::query_as::<_, Conversation>(
        "SELECT run_id, engine_id, external_id, brief, title, cwd, model, log_epoch, \
           started_at, last_seen_at, archived_at FROM chi_cache WHERE session_mode = 'live' \
         ORDER BY started_at",
    )
    .fetch_all(&pool)
    .await
    .map_err(internal)?
    .into_iter()
    .map(|c| (c.cwd.as_deref().and_then(inside), c))
    .collect();
    let of: std::collections::HashMap<String, Option<String>> = sqlx::query_as(
        "SELECT run_id, project_id FROM chi_cache WHERE session_mode = 'live'",
    )
    .fetch_all(&pool)
    .await
    .map_err(internal)?
    .into_iter()
    .collect();
    for (here, mut c) in rows {
        let its = of.get(&c.run_id).and_then(Option::as_deref);
        let default = its.is_none() || its == Some(projects::DEFAULT_PROJECT_ID);
        if its == Some(project_id) || (default && here.is_some()) {
            c.cwd = here;
            conversations.push(c);
        }
    }

    let deleted = DeletedClaude::read(&data.join("chi-cache"));
    let deleted = deleted.ids().map(str::to_string).collect();

    let comments: Vec<Comment> = sqlx::query_as(
        "SELECT artifact_path, selector, text, status, position_x, position_y, thread_id, sink, \
           created_at, acknowledged_at, resolved_at, author_principal_id \
         FROM artifact_comments ORDER BY id",
    )
    .fetch_all(&pool)
    .await
    .map_err(internal)?;
    let comments = (comments.into_iter())
        .filter_map(|mut c| {
            c.artifact_path = inside(&c.artifact_path)?;
            Some(c)
        })
        .collect();

    let all: Vec<(String, String, i64, i64)> = sqlx::query_as(
        "SELECT id, folder_path, created_at, last_message_at FROM studio_threads",
    )
    .fetch_all(&pool)
    .await
    .map_err(internal)?;
    let mut threads = Vec::new();
    for (id, folder, created_at, last_message_at) in all {
        let Some(folder_path) = inside(&folder) else {
            continue;
        };
        let messages = sqlx::query_as(
            "SELECT role, content_md, scope_chip_json, created_at FROM studio_messages \
             WHERE thread_id = ? ORDER BY id",
        )
        .bind(&id)
        .fetch_all(&pool)
        .await
        .map_err(internal)?;
        threads.push(Thread {
            id,
            folder_path,
            created_at,
            last_message_at,
            messages,
        });
    }
    Ok(Rows {
        project: ProjectRow {
            id,
            display_name,
            icon,
            color,
            description,
        },
        root,
        data,
        conversations,
        deleted,
        comments,
        threads,
    })
}

/// A parcel in this person's home, and where its project goes.
struct Import {
    parcel: PathBuf,
    home: PathBuf,
    data: PathBuf,
    root: PathBuf,
    /// The two people: a comment without an author is its workspace's owner's.
    from: String,
    me: String,
    pool: SqlitePool,
}

impl Import {
    async fn of(state: &AppState, args: &Value) -> Result<Self, AccessError> {
        let bad = |why: &str| AccessError::new(Code::InvalidRequest, why);
        let id = text(args, "id")?;
        if !log::safe_id(id) {
            return Err(bad("not a hand-over's id"));
        }
        let home = state.home.as_deref().ok_or_else(|| internal("no home folder"))?;
        let home = home.canonicalize().map_err(internal)?;
        let root = PathBuf::from(text(args, "root")?);
        if root.parent() != Some(home.as_path()) || root.file_name().is_none() {
            return Err(bad("the project goes into this person's own home folder"));
        }
        let data = state.config.data_dir.as_deref();
        let data = data.ok_or_else(|| internal("no data folder"))?;
        let db = state.pa_db.as_ref().ok_or_else(|| internal("no project store"))?;
        Ok(Self {
            parcel: home.join(format!("{PARCEL}{id}")),
            data: data.canonicalize().map_err(internal)?,
            home,
            root,
            from: text(args, "from")?.to_string(),
            me: text(args, "me")?.to_string(),
            pool: db.ensure_pool().await.map_err(internal)?,
        })
    }

    fn placed(&self) -> Option<Placed> {
        serde_json::from_slice(&std::fs::read(self.parcel.join("placed.json")).ok()?).ok()
    }

    /// Whole or not at all.
    fn note(&self, placed: &Placed) -> io::Result<()> {
        let part = self.parcel.join("placed.part");
        let _ = std::fs::remove_file(&part);
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&part)?;
        f.write_all(json!(placed).to_string().as_bytes())?;
        f.sync_all()?;
        std::fs::rename(part, self.parcel.join("placed.json"))
    }

    async fn run(&self, state: &AppState) -> Result<Value, AccessError> {
        let said = |p: &Placed| {
            json!({ "projectId": p.project_id, "goingOn": p.going_on, "readOnly": p.read_only })
        };
        match self.placed() {
            Some(p) if p.done => return Ok(said(&p)),
            Some(p) => self.undo(&p).await?,
            None => {}
        }
        let mut placed = Placed {
            root: self.root.clone(),
            ..Placed::default()
        };
        match self.place(&mut placed).await {
            Ok(()) => {
                state.events.list_changed(&placed.project_id, ListChangeKind::Created);
                Ok(said(&placed))
            }
            Err(e) => {
                if let Err(more) = self.undo(&placed).await {
                    tracing::warn!("a project that didn't arrive wasn't taken back: {more}");
                }
                Err(e)
            }
        }
    }

    async fn forget(&self, state: &AppState) -> Result<Value, AccessError> {
        if let Some(p) = self.placed() {
            self.undo(&p).await?;
            state.events.list_changed(&p.project_id, ListChangeKind::Archived);
        }
        Ok(json!({}))
    }

    async fn place(&self, placed: &mut Placed) -> Result<(), AccessError> {
        let rows = std::fs::read(self.parcel.join("rows.json")).map_err(internal)?;
        let mut rows: Rows = serde_json::from_slice(&rows).map_err(internal)?;
        placed.project_id = self.free_id(&rows.project).await?;
        let renamed = self.new_ids(&mut rows, placed).await?;

        // First where everything will be, then everything there.
        let mut moves: Vec<(PathBuf, PathBuf)> = Vec::new();
        let claude = self.home.join(".claude/projects");
        let mut talks = HashSet::new();
        for dir in names(&self.parcel.join(CLAUDE))? {
            let into = claude.join(&dir);
            private_dir(&into).map_err(internal)?;
            for name in names(&self.parcel.join(CLAUDE).join(&dir))? {
                let to = into.join(&name);
                // One of the same id there already is an older copy of the
                // same talk, or not Claude's: it stays.
                if to.symlink_metadata().is_ok() {
                    continue;
                }
                if let Some(id) = name.strip_suffix(".jsonl") {
                    talks.insert(id.to_string());
                }
                moves.push((self.parcel.join(CLAUDE).join(&dir).join(&name), to));
            }
        }
        for c in &rows.conversations {
            let old = renamed.get(&c.run_id).unwrap_or(&c.run_id);
            let mut events = log::path_in(&self.parcel.join(EVENTS), old);
            if events.is_file() {
                if old != &c.run_id {
                    let new = self.parcel.join(format!("renamed-{}", c.run_id));
                    rename_in(&events, &new, old, &c.run_id).map_err(internal)?;
                    events = new;
                }
                moves.push((events, log::path_in(&self.data.join("chi-cache"), &c.run_id)));
            }
            let files = self.parcel.join(ATTACHED).join(old);
            if files.is_dir() {
                moves.push((files, self.data.join("session-files").join(&c.run_id)));
            }
        }
        if self.root.symlink_metadata().is_ok() {
            return Err(AccessError::new(
                Code::Conflict,
                "a folder of that name was made meanwhile",
            ));
        }
        placed.files = moves.clone();
        self.note(placed).map_err(internal)?;
        for dir in ["chi-cache", "session-files"] {
            private_dir(&self.data.join(dir)).map_err(internal)?;
        }
        for (from, to) in &moves {
            if to.symlink_metadata().is_ok() {
                return Err(internal("a file is in the way"));
            }
            std::fs::rename(from, to).map_err(internal)?;
        }
        std::fs::rename(self.parcel.join(parcel::PROJECT), &self.root).map_err(internal)?;
        self.write(&rows, placed, &talks).await?;
        placed.done = true;
        self.note(placed).map_err(internal)
    }

    /// The project's own id, or with a number when this person has one.
    async fn free_id(&self, project: &ProjectRow) -> Result<String, AccessError> {
        let id = match projects::validate_slug(&project.id) {
            Ok(()) => project.id.as_str(),
            Err(_) => "project",
        };
        for n in 1..1000 {
            let new = match n {
                1 => id.to_string(),
                n => format!("{}-{n}", &id[..id.len().min(58)]),
            };
            let taken: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM projects WHERE id = ?")
                .bind(&new)
                .fetch_one(&self.pool)
                .await
                .map_err(internal)?;
            if taken == 0 {
                return Ok(new);
            }
        }
        Err(internal("too many projects of that name"))
    }

    /// Somebody who had this project before still has its conversations. The
    /// ones that arrive get an id of their own then. New id → old id.
    async fn new_ids(
        &self,
        rows: &mut Rows,
        placed: &mut Placed,
    ) -> Result<std::collections::HashMap<String, String>, AccessError> {
        let mut renamed = std::collections::HashMap::new();
        rows.conversations.retain(|c| log::safe_id(&c.run_id));
        for c in &mut rows.conversations {
            let there: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM chi_cache WHERE run_id = ?")
                .bind(&c.run_id)
                .fetch_one(&self.pool)
                .await
                .map_err(internal)?;
            let file = log::path_in(&self.data.join("chi-cache"), &c.run_id);
            if there > 0 || file.symlink_metadata().is_ok() {
                let new = uuid::Uuid::new_v4().to_string();
                renamed.insert(new.clone(), std::mem::replace(&mut c.run_id, new));
            }
            placed.conversations.push(c.run_id.clone());
        }
        for t in &mut rows.threads {
            let there: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM studio_threads WHERE id = ?")
                .bind(&t.id)
                .fetch_one(&self.pool)
                .await
                .map_err(internal)?;
            if there > 0 {
                t.id = uuid::Uuid::new_v4().to_string();
            }
            placed.threads.push(t.id.clone());
        }
        Ok(renamed)
    }

    async fn write(
        &self,
        rows: &Rows,
        placed: &mut Placed,
        talks: &HashSet<String>,
    ) -> Result<(), AccessError> {
        let here = |path: &str| moved(path, &rows.root, &self.root);
        let root = self.root.to_string_lossy().into_owned();
        let p = &rows.project;
        let name = p.display_name.trim();
        let name: String = match name.is_empty() {
            true => placed.project_id.clone(),
            false => name.chars().take(120).collect(),
        };
        let mut tx = self.pool.begin().await.map_err(internal)?;
        sqlx::query(
            "INSERT INTO projects (id, display_name, root_path, icon, color, description, \
               position, is_default, created_at) VALUES (?, ?, ?, ?, ?, ?, \
               (SELECT COALESCE(MAX(position), -1) + 1 FROM projects), 0, ?)",
        )
        .bind(&placed.project_id)
        .bind(name)
        .bind(&root)
        .bind(&p.icon)
        .bind(&p.color)
        .bind(&p.description)
        .bind(now_ms())
        .execute(&mut *tx)
        .await
        .map_err(internal)?;
        (placed.going_on, placed.read_only) = (0, 0);
        for c in &rows.conversations {
            // Only Claude's own record came along, so only Claude can go on.
            let engine = c.external_id.as_ref().filter(|id| talks.contains(*id));
            match engine {
                Some(_) => placed.going_on += 1,
                None => placed.read_only += 1,
            }
            let output = self.data.join("chi-cache").join(format!("{}.json", c.run_id));
            // It asks before it acts, whatever it was allowed there.
            sqlx::query(
                "INSERT INTO chi_cache (run_id, engine_id, external_id, brief, title, cwd, \
                   model, mode, status, output_path, output_truncated, owner, started_at, \
                   last_seen_at, session_mode, live_state, project_id, log_epoch, archived_at) \
                 VALUES (?, ?, ?, ?, ?, ?, ?, 'default', 'done', ?, 0, 'conversation', ?, ?, \
                   'live', 'parked', ?, ?, ?)",
            )
            .bind(&c.run_id)
            .bind(&c.engine_id)
            .bind(engine)
            .bind(&c.brief)
            .bind(&c.title)
            .bind(c.cwd.as_deref().and_then(here).unwrap_or_else(|| root.clone()))
            .bind(&c.model)
            .bind(output.to_string_lossy().into_owned())
            .bind(&c.started_at)
            .bind(&c.last_seen_at)
            .bind(&placed.project_id)
            .bind(&c.log_epoch)
            .bind(c.archived_at)
            .execute(&mut *tx)
            .await
            .map_err(internal)?;
        }
        for c in &rows.comments {
            let Some(path) = here(&c.artifact_path) else {
                continue;
            };
            // Without an author it is this workspace's own person's.
            let author = match c.author_principal_id.as_deref() {
                None => Some(self.from.as_str()),
                Some(a) if a == self.me => None,
                a => a,
            };
            sqlx::query(
                "INSERT INTO artifact_comments (artifact_path, selector, text, status, \
                   position_x, position_y, thread_id, sink, created_at, acknowledged_at, \
                   resolved_at, author_principal_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(path)
            .bind(&c.selector)
            .bind(&c.text)
            .bind(&c.status)
            .bind(c.position_x)
            .bind(c.position_y)
            .bind(&c.thread_id)
            .bind(&c.sink)
            .bind(c.created_at)
            .bind(c.acknowledged_at)
            .bind(c.resolved_at)
            .bind(author)
            .execute(&mut *tx)
            .await
            .map_err(internal)?;
        }
        for t in &rows.threads {
            let Some(folder) = here(&t.folder_path) else {
                continue;
            };
            // One that is left from an earlier folder of that name.
            sqlx::query("DELETE FROM studio_threads WHERE folder_path = ?")
                .bind(&folder)
                .execute(&mut *tx)
                .await
                .map_err(internal)?;
            sqlx::query(
                "INSERT INTO studio_threads (id, folder_path, created_at, last_message_at) \
                 VALUES (?, ?, ?, ?)",
            )
            .bind(&t.id)
            .bind(&folder)
            .bind(t.created_at)
            .bind(t.last_message_at)
            .execute(&mut *tx)
            .await
            .map_err(internal)?;
            for m in &t.messages {
                sqlx::query(
                    "INSERT INTO studio_messages (thread_id, role, content_md, scope_chip_json, \
                       created_at) VALUES (?, ?, ?, ?, ?)",
                )
                .bind(&t.id)
                .bind(&m.role)
                .bind(&m.content_md)
                .bind(&m.scope_chip_json)
                .bind(m.created_at)
                .execute(&mut *tx)
                .await
                .map_err(internal)?;
            }
        }
        tx.commit().await.map_err(internal)
    }

    /// Everything `placed` names goes, and the project back into the parcel,
    /// which the broker removes.
    async fn undo(&self, placed: &Placed) -> Result<(), AccessError> {
        let mut tx = self.pool.begin().await.map_err(internal)?;
        let root = placed.root.to_string_lossy().into_owned();
        let gone = sqlx::query("DELETE FROM projects WHERE id = ? AND root_path = ?")
            .bind(&placed.project_id)
            .bind(&root)
            .execute(&mut *tx)
            .await
            .map_err(internal)?
            .rows_affected();
        // Its rows were written in one go, so without it there are none.
        if gone > 0 {
            for id in &placed.conversations {
                sqlx::query("DELETE FROM chi_cache WHERE run_id = ?")
                    .bind(id)
                    .execute(&mut *tx)
                    .await
                    .map_err(internal)?;
            }
            sqlx::query("DELETE FROM artifact_comments WHERE substr(artifact_path, 1, ?) = ?")
                .bind(root.chars().count() as i64 + 1)
                .bind(format!("{root}/"))
                .execute(&mut *tx)
                .await
                .map_err(internal)?;
            for id in &placed.threads {
                for sql in [
                    "DELETE FROM studio_messages WHERE thread_id = ?",
                    "DELETE FROM studio_threads WHERE id = ?",
                ] {
                    sqlx::query(sql)
                        .bind(id)
                        .execute(&mut *tx)
                        .await
                        .map_err(internal)?;
                }
            }
        }
        tx.commit().await.map_err(internal)?;
        let back = self.parcel.join(parcel::PROJECT);
        // Still in the parcel: it was never moved, and what has its name now
        // is this person's own.
        if back.symlink_metadata().is_err() && placed.root == self.root && self.root.is_dir() {
            std::fs::rename(&self.root, &back).map_err(internal)?;
        }
        for (was, path) in &placed.files {
            // Still in the parcel: what has its name is this person's own.
            if was.symlink_metadata().is_ok() {
                continue;
            }
            match std::fs::rename(path, was) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(internal(e)),
                _ => {}
            }
        }
        match std::fs::remove_file(self.parcel.join("placed.json")) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => Err(internal(e)),
            _ => Ok(()),
        }
    }
}

fn names(dir: &Path) -> Result<Vec<String>, AccessError> {
    let mut out = Vec::new();
    match std::fs::read_dir(dir) {
        Ok(all) => {
            for e in all {
                out.extend(e.map_err(internal)?.file_name().into_string());
            }
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(internal(e)),
    }
    out.sort();
    Ok(out)
}

fn private_dir(dir: &Path) -> io::Result<()> {
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)
}

/// A conversation's log says its own id: in the first line, and where its
/// attachments are.
fn rename_in(file: &Path, into: &Path, old: &str, new: &str) -> io::Result<()> {
    let text = std::fs::read_to_string(file)?;
    let (first, rest) = text.split_once('\n').unwrap_or((&text, ""));
    let swap = |s: &str, around: (&str, &str)| {
        s.replace(
            &format!("{}{old}{}", around.0, around.1),
            &format!("{}{new}{}", around.0, around.1),
        )
    };
    let first = swap(first, ("\"", "\""));
    let rest = swap(rest, ("/session-files/", "/"));
    std::fs::write(into, format!("{first}\n{rest}"))
}
