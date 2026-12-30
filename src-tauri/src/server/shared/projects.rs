//! Project store + project filesystem helpers, shared by the desktop
//! `project_*` `#[tauri::command]`s (`commands::projects`) and the daemon's
//! `/api/rpc` arms (`server::rpc_shell`), WP-19 slice 4.
//!
//! Backed by the `projects` + `project_settings` tables (migration 0015). The
//! `default` project row is bootstrapped by `db::bootstrap_default_project`,
//! on both surfaces, so the active-project id always resolves to something.
//!
//! The active project id lives in `settings_kv` at key
//! `shell.activeProjectId`. The desktop's `project_set_active` additionally
//! emits `projects:active-changed`; the daemon has no event channel (the web
//! transport's `listen()` is a no-op), so its arm does not.
//!
//! Slug validation: `^[a-z0-9][a-z0-9_-]{0,63}$`. The reserved id
//! `default` cannot be archived.
//!
//! Every helper takes an `&sqlx::SqlitePool` (or plain paths), so the iyke
//! bridge, the desktop commands and the daemon reuse the same logic.
//! `commands::projects` re-exports all of it, so `crate::commands::projects::…`
//! paths are unchanged.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sqlx::{Row, SqlitePool};

pub const ACTIVE_PROJECT_KEY: &str = "shell.activeProjectId";
pub const DEFAULT_PROJECT_ID: &str = "default";

/// Emitted whenever a project row is created, updated or archived, so a
/// shell that did not make the change (an agent via the iyke bridge, a
/// browser session) re-reads the list. Payload: [`ListChanged`]. Frozen as
/// gate G-EVENT (plans/2026-10-30-agent-project-create).
///
/// Deliberately not `projects:active-changed`: that handler also invalidates
/// every `project-scoped` query, which a mere create must not do.
pub const LIST_CHANGED_EVENT: &str = "projects:list-changed";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ListChangeKind {
    Created,
    Updated,
    Archived,
}

/// Wire payload of [`LIST_CHANGED_EVENT`]: `{ "id": "...", "kind": "created" }`.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct ListChanged<'a> {
    pub id: &'a str,
    pub kind: ListChangeKind,
}

/// Where a project mutation announces itself: the desktop's `AppHandle`
/// (Tauri event bus) or the daemon's `EventBus`. A trait so the
/// `*_announcing` helpers below are testable without a webview runtime.
///
/// `Send + Sync` because the helpers hold a `&dyn ListChangedSink` across
/// `.await`, and the axum handlers / RPC arms that call them must stay `Send`.
pub trait ListChangedSink: Send + Sync {
    fn list_changed(&self, id: &str, kind: ListChangeKind);
}

/// `create_project`, then announce `created`. Nothing is announced on error.
pub async fn create_project_announcing(
    pool: &SqlitePool,
    args: CreateArgs,
    sink: &dyn ListChangedSink,
) -> Result<Project, String> {
    let project = create_project(pool, args).await?;
    sink.list_changed(&project.id, ListChangeKind::Created);
    Ok(project)
}

/// `update_project`, then announce `updated`. Nothing is announced on error.
pub async fn update_project_announcing(
    pool: &SqlitePool,
    id: &str,
    patch: ProjectPatch,
    sink: &dyn ListChangedSink,
) -> Result<Project, String> {
    let project = update_project(pool, id, patch).await?;
    sink.list_changed(&project.id, ListChangeKind::Updated);
    Ok(project)
}

/// `archive_project`, then announce `archived`. Nothing is announced on error.
pub async fn archive_project_announcing(
    pool: &SqlitePool,
    id: &str,
    sink: &dyn ListChangedSink,
) -> Result<(), String> {
    archive_project(pool, id).await?;
    sink.list_changed(id, ListChangeKind::Archived);
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Project {
    pub id: String,
    pub display_name: String,
    pub root_path: Option<String>,
    pub icon: Option<String>,
    pub color: Option<String>,
    pub description: Option<String>,
    pub position: i64,
    pub is_default: bool,
    pub created_at: i64,
    pub archived_at: Option<i64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(default)]
pub struct ProjectPatch {
    pub display_name: Option<String>,
    pub root_path: Option<Option<String>>,
    pub icon: Option<Option<String>>,
    pub color: Option<Option<String>>,
    pub description: Option<Option<String>>,
    pub position: Option<i64>,
}

impl Default for ProjectPatch {
    fn default() -> Self {
        Self {
            display_name: None,
            root_path: None,
            icon: None,
            color: None,
            description: None,
            position: None,
        }
    }
}

pub(crate) fn now_ms() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub(crate) fn validate_slug(id: &str) -> Result<(), String> {
    if id.is_empty() || id.len() > 64 {
        return Err(format!("invalid project id length: {} (1..=64)", id.len()));
    }
    let mut chars = id.chars();
    let first = chars.next().unwrap();
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return Err(format!(
            "invalid project id {id:?}: must start with [a-z0-9]"
        ));
    }
    for c in chars {
        if !(c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-') {
            return Err(format!(
                "invalid project id {id:?}: only [a-z0-9_-] allowed after first char"
            ));
        }
    }
    Ok(())
}

fn row_to_project(row: &sqlx::sqlite::SqliteRow) -> Project {
    Project {
        id: row.get("id"),
        display_name: row.get("display_name"),
        root_path: row.get("root_path"),
        icon: row.get("icon"),
        color: row.get("color"),
        description: row.get("description"),
        position: row.get("position"),
        is_default: row.get::<i64, _>("is_default") != 0,
        created_at: row.get("created_at"),
        archived_at: row.get("archived_at"),
    }
}

// ── shared helpers (used by Tauri commands + the iyke bridge) ────────────

pub async fn list_projects(
    pool: &SqlitePool,
    include_archived: bool,
) -> Result<Vec<Project>, String> {
    let sql = if include_archived {
        "SELECT id, display_name, root_path, icon, color, description, position, is_default, created_at, archived_at
         FROM projects
         ORDER BY position ASC, created_at ASC"
    } else {
        "SELECT id, display_name, root_path, icon, color, description, position, is_default, created_at, archived_at
         FROM projects
         WHERE archived_at IS NULL
         ORDER BY position ASC, created_at ASC"
    };
    let rows = sqlx::query(sql)
        .fetch_all(pool)
        .await
        .map_err(|e| format!("list projects: {e}"))?;
    Ok(rows.iter().map(row_to_project).collect())
}

pub async fn get_project(pool: &SqlitePool, id: &str) -> Result<Option<Project>, String> {
    let row = sqlx::query(
        "SELECT id, display_name, root_path, icon, color, description, position, is_default, created_at, archived_at
         FROM projects WHERE id = ?",
    )
    .bind(id)
    .fetch_optional(pool)
    .await
    .map_err(|e| format!("get project {id}: {e}"))?;
    Ok(row.as_ref().map(row_to_project))
}

#[derive(Debug, Clone, Deserialize)]
pub struct CreateArgs {
    pub id: String,
    pub display_name: String,
    #[serde(default)]
    pub root_path: Option<String>,
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
}

/// A stored root, compared the way `iyke project switch` compares paths:
/// trimmed, `\` read as `/`, trailing separators dropped (`/` stays `/`).
/// Blank stays blank, which callers treat as "no root".
pub fn normalize_root(p: &str) -> String {
    let s = p.trim().replace('\\', "/");
    let t = s.trim_end_matches('/');
    if t.is_empty() && s.starts_with('/') {
        "/".to_string()
    } else {
        t.to_string()
    }
}

pub async fn create_project(pool: &SqlitePool, args: CreateArgs) -> Result<Project, String> {
    validate_slug(&args.id)?;
    let display = args.display_name.trim();
    if display.is_empty() || display.chars().count() > 120 {
        return Err(format!(
            "invalid display_name length: {} (1..=120)",
            display.chars().count()
        ));
    }

    // One live project per root: `iyke project switch <path>` errors on an
    // ambiguous path, and an agent retrying a create must not mint a twin.
    // Archived rows do not count, so a root can be re-registered.
    if let Some(want) = args.root_path.as_deref().map(normalize_root) {
        if !want.is_empty() {
            let live: Vec<(String, Option<String>)> = sqlx::query_as(
                "SELECT id, root_path FROM projects
                 WHERE archived_at IS NULL AND root_path IS NOT NULL",
            )
            .fetch_all(pool)
            .await
            .map_err(|e| format!("check duplicate root: {e}"))?;
            if let Some((owner, _)) = live
                .iter()
                .find(|(_, r)| r.as_deref().map(normalize_root).as_deref() == Some(want.as_str()))
            {
                return Err(format!(
                    "project root already exists: {want} (project {owner})"
                ));
            }
        }
    }

    let next_position: i64 =
        sqlx::query_scalar("SELECT COALESCE(MAX(position), -1) + 1 FROM projects")
            .fetch_one(pool)
            .await
            .map_err(|e| format!("next position: {e}"))?;

    let now = now_ms();
    sqlx::query(
        "INSERT INTO projects
            (id, display_name, root_path, icon, color, description, position, is_default, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)",
    )
    .bind(&args.id)
    .bind(display)
    .bind(&args.root_path)
    .bind(&args.icon)
    .bind(&args.color)
    .bind(&args.description)
    .bind(next_position)
    .bind(now)
    .execute(pool)
    .await
    .map_err(|e| {
        if e.to_string().contains("UNIQUE") {
            format!("project id already exists: {}", args.id)
        } else {
            format!("create project: {e}")
        }
    })?;

    get_project(pool, &args.id)
        .await?
        .ok_or_else(|| "create_project: row vanished after insert".to_string())
}

pub async fn update_project(
    pool: &SqlitePool,
    id: &str,
    patch: ProjectPatch,
) -> Result<Project, String> {
    let mut sets: Vec<String> = Vec::new();
    let mut display_buf: Option<String> = None;
    let mut root_buf: Option<Option<String>> = None;
    let mut icon_buf: Option<Option<String>> = None;
    let mut color_buf: Option<Option<String>> = None;
    let mut desc_buf: Option<Option<String>> = None;
    let mut pos_buf: Option<i64> = None;

    if let Some(name) = patch.display_name {
        let trimmed = name.trim();
        if trimmed.is_empty() || trimmed.chars().count() > 120 {
            return Err(format!(
                "invalid display_name length: {} (1..=120)",
                trimmed.chars().count()
            ));
        }
        display_buf = Some(trimmed.to_string());
        sets.push("display_name = ?".into());
    }
    if let Some(v) = patch.root_path {
        root_buf = Some(v);
        sets.push("root_path = ?".into());
    }
    if let Some(v) = patch.icon {
        icon_buf = Some(v);
        sets.push("icon = ?".into());
    }
    if let Some(v) = patch.color {
        color_buf = Some(v);
        sets.push("color = ?".into());
    }
    if let Some(v) = patch.description {
        desc_buf = Some(v);
        sets.push("description = ?".into());
    }
    if let Some(v) = patch.position {
        pos_buf = Some(v);
        sets.push("position = ?".into());
    }

    if sets.is_empty() {
        // no-op patch — return current row.
        return get_project(pool, id)
            .await?
            .ok_or_else(|| format!("project not found: {id}"));
    }

    let sql = format!("UPDATE projects SET {} WHERE id = ?", sets.join(", "));
    let mut q = sqlx::query(&sql);
    if let Some(v) = display_buf.as_ref() {
        q = q.bind(v);
    }
    if let Some(v) = root_buf.as_ref() {
        q = q.bind(v);
    }
    if let Some(v) = icon_buf.as_ref() {
        q = q.bind(v);
    }
    if let Some(v) = color_buf.as_ref() {
        q = q.bind(v);
    }
    if let Some(v) = desc_buf.as_ref() {
        q = q.bind(v);
    }
    if let Some(v) = pos_buf {
        q = q.bind(v);
    }
    q = q.bind(id);

    let res = q
        .execute(pool)
        .await
        .map_err(|e| format!("update project {id}: {e}"))?;
    if res.rows_affected() == 0 {
        return Err(format!("project not found: {id}"));
    }
    get_project(pool, id)
        .await?
        .ok_or_else(|| format!("project not found after update: {id}"))
}

pub async fn archive_project(pool: &SqlitePool, id: &str) -> Result<(), String> {
    if id == DEFAULT_PROJECT_ID {
        return Err("cannot archive the Default project".into());
    }
    let res = sqlx::query("UPDATE projects SET archived_at = ? WHERE id = ?")
        .bind(now_ms())
        .bind(id)
        .execute(pool)
        .await
        .map_err(|e| format!("archive project {id}: {e}"))?;
    if res.rows_affected() == 0 {
        return Err(format!("project not found: {id}"));
    }
    Ok(())
}

pub async fn get_active_project_id(pool: &SqlitePool) -> Result<String, String> {
    let row: Option<(String,)> = sqlx::query_as("SELECT value FROM settings_kv WHERE key = ?")
        .bind(ACTIVE_PROJECT_KEY)
        .fetch_optional(pool)
        .await
        .map_err(|e| format!("read active project id: {e}"))?;
    Ok(row
        .map(|(v,)| v)
        .unwrap_or_else(|| DEFAULT_PROJECT_ID.to_string()))
}

/// Phase 5: resolve `(IKENGA_PROJECT_ID, IKENGA_PROJECT_ROOT)` for an MCP
/// child spawn. Workspace-scoped pkgs pass `None` and pick up the current
/// active project; project-scoped pkgs pass their own project id. Either
/// component may be `None` (missing project row, no root_path) — callers
/// skip the env var rather than injecting an empty string.
pub async fn resolve_project_env_ctx(
    pool: &SqlitePool,
    pkg_project_id: Option<&str>,
) -> (Option<String>, Option<String>) {
    let effective_id = match pkg_project_id {
        Some(id) => id.to_string(),
        None => match get_active_project_id(pool).await {
            Ok(id) => id,
            Err(_) => return (None, None),
        },
    };
    let root = match get_project(pool, &effective_id).await {
        Ok(Some(p)) => p.root_path,
        _ => None,
    };
    (Some(effective_id), root)
}

pub async fn set_active_project_id(pool: &SqlitePool, id: &str) -> Result<(), String> {
    // Validate the project exists and isn't archived.
    let p = get_project(pool, id)
        .await?
        .ok_or_else(|| format!("project not found: {id}"))?;
    if p.archived_at.is_some() {
        return Err(format!("project is archived: {id}"));
    }
    sqlx::query(
        "INSERT INTO settings_kv (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    )
    .bind(ACTIVE_PROJECT_KEY)
    .bind(id)
    .bind(now_ms())
    .execute(pool)
    .await
    .map_err(|e| format!("set active project id: {e}"))?;
    Ok(())
}

/// `project_get_active`'s body: the active project, falling back to the
/// Default project when the active id points at an archived / missing row.
pub async fn get_active_project(pool: &SqlitePool) -> Result<Project, String> {
    let id = get_active_project_id(pool).await?;
    if let Some(p) = get_project(pool, &id).await? {
        if p.archived_at.is_none() {
            return Ok(p);
        }
    }
    get_project(pool, DEFAULT_PROJECT_ID)
        .await?
        .ok_or_else(|| "Default project missing — db bootstrap failed".to_string())
}

// ── filesystem reach ─────────────────────────────────────────────────────
//
// The four filesystem helpers below serve the desktop, which follows every
// path it is given (a symlink inside a project is the user's own business),
// and the daemon, where the caller is whoever holds the bearer token and a
// symlink planted inside a project must not become a way out of it. The
// daemon passes `FsReach::Confined`; the desktop passes `FsReach::Follow` and
// behaves exactly as it always did.

/// How far a project filesystem helper may follow the paths it touches.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FsReach {
    /// Paths as given, symlinks followed (the desktop; unchanged behaviour).
    Follow,
    /// Reads: anything that does not canonicalize inside the directory being
    /// scanned is treated as absent. Writes: a symlink where the scaffold
    /// would create or write is refused. The daemon, after it has checked
    /// the root itself against the fs allowlist.
    Confined,
}

/// The read boundary for `dir` under `reach`: `None` when unconfined;
/// `Some(canonical dir)` when confined. A `dir` that does not canonicalize
/// (missing) confines to nothing, so everything under it reads as absent —
/// which is also what the unconfined read of a missing dir finds.
struct Fence {
    dir: PathBuf,
    inside: Option<Option<PathBuf>>,
}

fn boundary(reach: FsReach, dir: &Path) -> Fence {
    Fence {
        dir: dir.to_path_buf(),
        inside: match reach {
            FsReach::Follow => None,
            FsReach::Confined => Some(dir.canonicalize().ok()),
        },
    }
}

/// May `path` be read under `fence`? Always, when unconfined; otherwise
/// only if it exists and canonicalizes inside the boundary. Never on another
/// computer than the folder is on.
fn admits(fence: &Fence, path: &Path) -> bool {
    if super::win_path::leaves(path, &fence.dir) {
        return false;
    }
    match &fence.inside {
        None => true,
        Some(None) => false,
        Some(Some(base)) => path
            .canonicalize()
            .map(|c| c.starts_with(base))
            .unwrap_or(false),
    }
}

/// Under [`FsReach::Confined`], refuse to create or write through a symlink.
fn refuse_symlink(reach: FsReach, path: &Path) -> Result<(), String> {
    if reach == FsReach::Confined {
        if let Ok(meta) = std::fs::symlink_metadata(path) {
            if meta.file_type().is_symlink() {
                return Err(format!(
                    "refusing to follow a symlink out of the project: {}",
                    path.display()
                ));
            }
        }
    }
    Ok(())
}

// ── project_inventory: count skills/commands/mcp servers under a root ───
//
// Used by Settings → Projects (badge "12 skills, 4 commands, 2 MCP servers")
// and by the artifact creation wizard (skill checklist source — D10 in the
// plan). Pure filesystem read, no DB access. Safe to call without a root_path
// — returns zeroed counts.
//
// What counts:
// - skills:   `<root>/.claude/skills/*.md` plus directories containing a
//             `SKILL.md` (Anthropic skill folder format).
// - commands: `<root>/.claude/commands/*.md` (top-level only; nested files
//             aren't first-class slash-commands in claude code).
// - mcp:      `mcpServers` keys in `<root>/.mcp.json` (claude code's
//             project-MCP convention). Falls back to 0 if the file is
//             missing or unparseable.
//
// Empty `root_path` → all zeros. Missing `.claude/` → zeros for skills/cmds
// but `.mcp.json` is still consulted (it lives at project root, not under
// `.claude/`).

#[derive(Debug, Clone, Serialize)]
pub struct ProjectInventory {
    pub root_path: Option<String>,
    pub has_claude_dir: bool,
    pub skills: usize,
    pub commands: usize,
    pub mcp: usize,
}

fn count_skills(claude_dir: &Path, fence: &Fence) -> usize {
    let skills_dir = claude_dir.join("skills");
    if !admits(fence, &skills_dir) {
        return 0;
    }
    let read = match std::fs::read_dir(&skills_dir) {
        Ok(r) => r,
        Err(_) => return 0,
    };
    let mut n = 0usize;
    for entry in read.flatten() {
        let path = entry.path();
        let file_type = match entry.file_type() {
            Ok(t) => t,
            Err(_) => continue,
        };
        if file_type.is_file() {
            if path.extension().and_then(|s| s.to_str()) == Some("md") {
                n += 1;
            }
        } else if file_type.is_dir() {
            // Anthropic skill folder: contains SKILL.md
            let skill_md = path.join("SKILL.md");
            if admits(fence, &skill_md) && skill_md.is_file() {
                n += 1;
            }
        }
    }
    n
}

fn count_commands(claude_dir: &Path, fence: &Fence) -> usize {
    let cmds_dir = claude_dir.join("commands");
    if !admits(fence, &cmds_dir) {
        return 0;
    }
    let read = match std::fs::read_dir(&cmds_dir) {
        Ok(r) => r,
        Err(_) => return 0,
    };
    read.flatten()
        .filter(|e| {
            e.file_type().map(|t| t.is_file()).unwrap_or(false)
                && e.path().extension().and_then(|s| s.to_str()) == Some("md")
        })
        .count()
}

fn count_mcp_servers(root: &Path, fence: &Fence) -> usize {
    let mcp_file = root.join(".mcp.json");
    if !admits(fence, &mcp_file) {
        return 0;
    }
    let raw = match std::fs::read_to_string(&mcp_file) {
        Ok(s) => s,
        Err(_) => return 0,
    };
    let v: serde_json::Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(_) => return 0,
    };
    v.get("mcpServers")
        .and_then(|s| s.as_object())
        .map(|o| o.len())
        .unwrap_or(0)
}

// ── project_scaffold_claude: mkdir <root>/.claude/{skills,commands} + stub
//
// Used by Settings → Projects "Initialise new" (A3). Creates the directories
// claude code expects to find when it walks a project, plus a minimal
// CLAUDE.md stub. Idempotent — leaves existing files alone, only adds what's
// missing. The user can run `claude init` later (or hand-edit) to flesh it
// out; this gets them past the "no project context" gate.

fn write_if_missing(path: &Path, contents: &str) -> Result<(), String> {
    if path.exists() {
        return Ok(());
    }
    std::fs::write(path, contents).map_err(|e| format!("write {}: {e}", path.display()))
}

/// `project_scaffold_claude`'s body. Under [`FsReach::Confined`] a symlink at
/// `.claude`, `.claude/skills`, `.claude/commands` or `CLAUDE.md` is refused
/// before anything is created, so every write lands inside `root_path`.
pub fn scaffold_claude(root_path: &str, reach: FsReach) -> Result<(), String> {
    let root = Path::new(root_path);
    if !root.is_dir() {
        return Err(format!("root_path is not a directory: {root_path}"));
    }
    let claude_dir = root.join(".claude");
    for path in [
        claude_dir.clone(),
        claude_dir.join("skills"),
        claude_dir.join("commands"),
        root.join("CLAUDE.md"),
    ] {
        refuse_symlink(reach, &path)?;
    }
    std::fs::create_dir_all(claude_dir.join("skills"))
        .map_err(|e| format!("mkdir .claude/skills: {e}"))?;
    std::fs::create_dir_all(claude_dir.join("commands"))
        .map_err(|e| format!("mkdir .claude/commands: {e}"))?;

    let claude_md = root.join("CLAUDE.md");
    let project_name = root
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("Project");
    write_if_missing(
        &claude_md,
        &format!(
            "# CLAUDE.md\n\nProject-level guidance for Claude Code in `{project_name}`.\n\n## What this is\n\nDescribe the project here.\n\n## Common commands\n\nList build / test / lint commands.\n\n## Conventions\n\n- (add project-specific rules here)\n"
        ),
    )?;
    Ok(())
}

// ── project_skills_list: enumerate skills (project-scoped + user-global) ─
//
// Used by the artifact creation wizard's step-3 skill checklist (D10 in
// the plan). Walks `<root>/.claude/skills/` and (if `include_user_global`)
// `~/.claude/skills/`, parsing the `name` and `description` frontmatter
// fields from each skill's `SKILL.md` (skill-folder format) or the file
// itself (single-file format).
//
// The `source` tag distinguishes "project" from "user" so the UI can
// disclose which scope a skill comes from — important because a user can
// install the same skill at both scopes and the project version wins.
//
// Frontmatter parser is intentionally tiny: looks for a leading `---`
// block, scans `key: value` lines, stops at the closing `---`. No YAML
// dependency; skill frontmatter in practice is flat scalars.

#[derive(Debug, Clone, Serialize)]
pub struct ProjectSkill {
    pub slug: String,
    pub name: Option<String>,
    pub description: Option<String>,
    /// "project" — under `<root>/.claude/skills/`.
    /// "user"    — under `~/.claude/skills/`.
    pub source: String,
}

fn parse_frontmatter_min(raw: &str) -> (Option<String>, Option<String>) {
    let mut name: Option<String> = None;
    let mut desc: Option<String> = None;
    let trimmed = raw.trim_start();
    if !trimmed.starts_with("---") {
        return (name, desc);
    }
    // Skip the first --- line.
    let after_open = match trimmed.find('\n') {
        Some(i) => &trimmed[i + 1..],
        None => return (name, desc),
    };
    for line in after_open.lines() {
        let line_trimmed = line.trim_end();
        if line_trimmed.starts_with("---") {
            break;
        }
        if let Some((k, v)) = line_trimmed.split_once(':') {
            let key = k.trim();
            let mut val = v.trim().to_string();
            // Strip surrounding quotes if any.
            if (val.starts_with('"') && val.ends_with('"') && val.len() >= 2)
                || (val.starts_with('\'') && val.ends_with('\'') && val.len() >= 2)
            {
                val = val[1..val.len() - 1].to_string();
            }
            match key {
                "name" => {
                    if name.is_none() && !val.is_empty() {
                        name = Some(val);
                    }
                }
                "description" => {
                    if desc.is_none() && !val.is_empty() {
                        desc = Some(val);
                    }
                }
                _ => {}
            }
        }
    }
    (name, desc)
}

/// `fence` is the boundary everything read must stay inside: the project
/// ROOT for project skills (so a `.claude` or `skills` symlink out of the
/// project reads as absent), the skills dir itself for the user-global half.
fn list_skills_in_dir(skills_dir: &Path, source: &str, fence: &Fence) -> Vec<ProjectSkill> {
    let mut out: Vec<ProjectSkill> = Vec::new();
    if !admits(fence, skills_dir) {
        return out;
    }
    let read = match std::fs::read_dir(skills_dir) {
        Ok(r) => r,
        Err(_) => return out,
    };
    for entry in read.flatten() {
        let path = entry.path();
        let file_type = match entry.file_type() {
            Ok(t) => t,
            Err(_) => continue,
        };
        let (slug, body_path): (String, Option<PathBuf>) = if file_type.is_file() {
            if path.extension().and_then(|s| s.to_str()) != Some("md") {
                continue;
            }
            let stem = path
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_string();
            if stem.is_empty() {
                continue;
            }
            (stem, Some(path.clone()))
        } else if file_type.is_dir() {
            let skill_md = path.join("SKILL.md");
            if !(admits(fence, &skill_md) && skill_md.is_file()) {
                continue;
            }
            let dir_name = path
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_string();
            if dir_name.is_empty() {
                continue;
            }
            (dir_name, Some(skill_md))
        } else {
            continue;
        };
        let (name, description) = match body_path.as_ref() {
            Some(p) => match std::fs::read_to_string(p) {
                Ok(raw) => parse_frontmatter_min(&raw),
                Err(_) => (None, None),
            },
            None => (None, None),
        };
        out.push(ProjectSkill {
            slug,
            name,
            description,
            source: source.to_string(),
        });
    }
    out.sort_by(|a, b| a.slug.cmp(&b.slug));
    out
}

/// `project_skills_list`'s body. `home` is whose `~/.claude/skills` the
/// user-global half reads: the desktop's signed-in user; on the daemon, the
/// router's home seam — the daemon PROCESS's home (G-PRINCIPAL / WP-20:
/// under T1 this must be the calling principal's home).
pub fn skills_list(
    root_path: Option<String>,
    include_user_global: bool,
    home: Option<&Path>,
    reach: FsReach,
) -> Result<Vec<ProjectSkill>, String> {
    let mut out: Vec<ProjectSkill> = Vec::new();
    let mut seen_slugs: std::collections::HashSet<String> = std::collections::HashSet::new();
    if let Some(root_str) = root_path.as_ref() {
        let root = Path::new(root_str);
        let skills_dir = root.join(".claude").join("skills");
        let fence = boundary(reach, root);
        for s in list_skills_in_dir(&skills_dir, "project", &fence) {
            seen_slugs.insert(s.slug.clone());
            out.push(s);
        }
    }
    if include_user_global {
        if let Some(home) = home {
            let global_skills = home.join(".claude").join("skills");
            let fence = boundary(reach, &global_skills);
            for s in list_skills_in_dir(&global_skills, "user", &fence) {
                if seen_slugs.contains(&s.slug) {
                    // Project scope already provides this slug — skip the
                    // user-global duplicate so the UI doesn't show two
                    // checkboxes that mean the same thing.
                    continue;
                }
                out.push(s);
            }
        }
    }
    Ok(out)
}

/// `project_inventory`'s body. Under [`FsReach::Confined`], `.claude/`, its
/// `skills/` / `commands/` dirs, each `SKILL.md` and `.mcp.json` count only
/// if they canonicalize inside the root.
pub fn inventory(root_path: Option<String>, reach: FsReach) -> Result<ProjectInventory, String> {
    let Some(root_str) = root_path.as_ref() else {
        return Ok(ProjectInventory {
            root_path: None,
            has_claude_dir: false,
            skills: 0,
            commands: 0,
            mcp: 0,
        });
    };
    let root = Path::new(root_str);
    let fence = boundary(reach, root);
    let claude_dir = root.join(".claude");
    let has_claude_dir = admits(&fence, &claude_dir) && claude_dir.is_dir();
    let (skills, commands) = if has_claude_dir {
        (
            count_skills(&claude_dir, &fence),
            count_commands(&claude_dir, &fence),
        )
    } else {
        (0, 0)
    };
    let mcp = if root.is_dir() {
        count_mcp_servers(root, &fence)
    } else {
        0
    };
    Ok(ProjectInventory {
        root_path: Some(root_str.clone()),
        has_claude_dir,
        skills,
        commands,
        mcp,
    })
}

// ── project_artifacts_walk: enumerate HTML artifacts under a project root ─
//
// Used by the artifact-grid sidebar / Studio home / drafts heuristic. Walks
// `<root>` recursively, opens each `.html`, regex-extracts the
// `<script id="ikenga-manifest">…</script>` body, and surfaces the parsed
// preview as an `ArtifactRow`. Files without a manifest are still returned
// (kind/name unset) so the user sees what's there — the consumer decides
// whether to filter them out.
//
// Bounded to keep the call cheap on big repos:
//   - skips common churn dirs (.git, node_modules, target, dist, build,
//     .cache, .next, .tanstack)
//   - skips dotfile-dirs by default (.claude/ is configuration, not
//     artifacts; .well-known etc. won't have .html artifacts either)
//   - caps walk at MAX_WALK_ENTRIES entries looked at, nearest folders first
//   - caps each parsed file at MAX_PARSE_BYTES (don't slurp giant HTML
//     just to fail to find a manifest)
//
// Pure filesystem read, no DB access. Safe to call without a root_path —
// returns an empty list.

#[derive(Debug, Clone, Serialize)]
pub struct ArtifactRow {
    pub path: String,
    /// Manifest `name` field, or basename-without-extension when the
    /// manifest is missing/unparseable.
    pub name: String,
    /// Archetype slug from `manifest.notes.kind`. None when the file has
    /// no manifest, the manifest has no notes, or the kind is missing.
    pub kind: Option<String>,
    /// Manifest `version` field. Used for the drafts heuristic
    /// (no version or version starting with `0.` → draft).
    pub version: Option<String>,
    pub starred: bool,
    /// Whether the file actually had an `ikenga-manifest` script tag
    /// parseable into JSON. Consumers can hide non-manifest .html if they
    /// want a stricter view.
    pub has_manifest: bool,
    /// File mtime in ms since epoch. Used for recency sort.
    pub modified_at: i64,
    pub size_bytes: u64,
}

const MAX_WALK_ENTRIES: usize = 20_000;
/// Folder names sent back at most; the count covers all of them.
const MAX_NAMED_UNREADABLE: usize = 20;
const MAX_PARSE_BYTES: u64 = 2 * 1024 * 1024;
const SKIP_DIR_NAMES: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    ".cache",
    ".next",
    ".tanstack",
    ".turbo",
    ".svelte-kit",
    ".vercel",
    ".direnv",
    ".venv",
    "venv",
    "__pycache__",
];

/// Whether the project's folder itself could be looked in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactRoot {
    /// The project has no folder.
    None,
    /// It has one, and nothing is there.
    Missing,
    /// It is there and can't be read.
    Unreadable,
    Read,
}

/// The project's artifacts, and what is known to be missing from the list.
#[derive(Debug, Clone, Serialize)]
pub struct ArtifactScan {
    pub root: ArtifactRoot,
    pub rows: Vec<ArtifactRow>,
    /// The project has more files than are looked at; `looked_at` were.
    pub stopped_early: bool,
    pub looked_at: usize,
    /// Folders that couldn't be read, at most [`MAX_NAMED_UNREADABLE`].
    pub unreadable: Vec<String>,
    pub unreadable_count: usize,
}

impl ArtifactScan {
    pub fn nothing(root: ArtifactRoot) -> Self {
        Self {
            root,
            rows: Vec::new(),
            stopped_early: false,
            looked_at: 0,
            unreadable: Vec::new(),
            unreadable_count: 0,
        }
    }

    fn could_not_read(&mut self, dir: &Path) {
        self.unreadable_count += 1;
        if self.unreadable.len() < MAX_NAMED_UNREADABLE {
            self.unreadable.push(dir.to_string_lossy().into_owned());
        }
    }
}

/// `project_artifacts_walk`'s body: the rows of [`artifacts_scan`] alone.
pub fn artifacts_walk(root_path: Option<String>) -> Result<Vec<ArtifactRow>, String> {
    Ok(artifacts_scan(root_path).rows)
}

/// `project_artifacts_scan`'s body. Confined by construction: the walk reads
/// entry types without following symlinks (`DirEntry::file_type`), so a
/// symlinked dir is never descended and a symlinked `.html` never opened —
/// only `root_path` itself is resolved, and the daemon checks that first.
pub fn artifacts_scan(root_path: Option<String>) -> ArtifactScan {
    match root_path {
        Some(root) => scan_dirs(Path::new(&root), MAX_WALK_ENTRIES),
        None => ArtifactScan::nothing(ArtifactRoot::None),
    }
}

/// Nearest folders first, so that what a very large project leaves out is what
/// lies deepest.
fn scan_dirs(root: &Path, most: usize) -> ArtifactScan {
    let mut scan = ArtifactScan::nothing(ArtifactRoot::Read);
    let mut todo = std::collections::VecDeque::from([root.to_path_buf()]);
    while let Some(dir) = todo.pop_front() {
        let read = match std::fs::read_dir(&dir) {
            Ok(read) => read,
            Err(e) if dir == root => {
                let gone = e.kind() == std::io::ErrorKind::NotFound || root.is_file();
                return ArtifactScan::nothing(if gone {
                    ArtifactRoot::Missing
                } else {
                    ArtifactRoot::Unreadable
                });
            }
            // Deleted while the walk was on its way there.
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => {
                scan.could_not_read(&dir);
                continue;
            }
        };
        for entry in read {
            let Ok(entry) = entry else {
                scan.could_not_read(&dir);
                break;
            };
            if scan.looked_at >= most {
                scan.stopped_early = true;
                return scan;
            }
            scan.looked_at += 1;
            let path = entry.path();
            let (Some(name), Ok(file_type)) =
                (path.file_name().and_then(|s| s.to_str()), entry.file_type())
            else {
                continue;
            };
            if file_type.is_dir() {
                // Dot folders hold configuration, never artifacts.
                if !SKIP_DIR_NAMES.contains(&name) && !name.starts_with('.') {
                    todo.push_back(path);
                }
            } else if file_type.is_file() && has_html_extension(name) {
                if let Some(row) = parse_artifact_row(&path) {
                    scan.rows.push(row);
                }
            }
        }
    }
    scan
}

fn has_html_extension(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.ends_with(".html") || lower.ends_with(".htm")
}

fn parse_artifact_row(path: &Path) -> Option<ArtifactRow> {
    let meta = std::fs::metadata(path).ok()?;
    let size_bytes = meta.len();
    let modified_at = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);

    let path_str = path.to_str()?.to_string();
    let basename = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("(untitled)")
        .to_string();

    // Read only up to MAX_PARSE_BYTES — anything bigger almost certainly
    // isn't a hand-authored artifact and we don't want to slurp it.
    let bytes_to_read = std::cmp::min(size_bytes, MAX_PARSE_BYTES) as usize;
    // One that OneDrive or iCloud keeps online is listed by its name: reading it
    // would download it, and opening a project must not.
    let read = if super::fs::is_online_only(&meta) {
        None
    } else {
        read_bounded(path, bytes_to_read).ok()
    };
    let raw = match read {
        Some(s) => s,
        None => {
            return Some(ArtifactRow {
                path: path_str,
                name: basename,
                kind: None,
                version: None,
                starred: false,
                has_manifest: false,
                modified_at,
                size_bytes,
            });
        }
    };

    let manifest = extract_manifest_json(&raw)
        .and_then(|json| serde_json::from_str::<serde_json::Value>(&json).ok());
    let (name, kind, version, starred, has_manifest) = match manifest {
        Some(v) => (
            v.get("name")
                .and_then(|x| x.as_str())
                .map(str::to_string)
                .unwrap_or_else(|| basename.clone()),
            v.get("notes")
                .and_then(|n| n.get("kind"))
                .and_then(|k| k.as_str())
                .map(str::to_string),
            v.get("version")
                .and_then(|x| x.as_str())
                .map(str::to_string),
            v.get("notes")
                .and_then(|n| n.get("starred"))
                .and_then(|s| s.as_bool())
                .unwrap_or(false),
            true,
        ),
        None => (basename, None, None, false, false),
    };

    Some(ArtifactRow {
        path: path_str,
        name,
        kind,
        version,
        starred,
        has_manifest,
        modified_at,
        size_bytes,
    })
}

fn read_bounded(path: &Path, max_bytes: usize) -> std::io::Result<String> {
    use std::io::Read;
    let mut f = std::fs::File::open(path)?;
    let mut buf = Vec::with_capacity(max_bytes.min(64 * 1024));
    f.by_ref().take(max_bytes as u64).read_to_end(&mut buf)?;
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

/// Mirrors `src/lib/artifact/manifest-from-file.ts::extractManifestJson`.
/// Returns the trimmed body of the first `<script id="ikenga-manifest">`
/// tag, or None when missing/empty.
fn extract_manifest_json(html: &str) -> Option<String> {
    use regex::Regex;
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(
            r#"(?is)<script\s+[^>]*?\bid\s*=\s*["']ikenga-manifest["'][^>]*?>(.*?)</script>"#,
        )
        .expect("manifest regex compiles")
    });
    let caps = re.captures(html)?;
    let body = caps.get(1)?.as_str().trim();
    if body.is_empty() {
        None
    } else {
        Some(body.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn a_projects_count_leaves_out_what_is_on_another_computer() {
        let away = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(away.path().join(".claude/skills/s")).unwrap();
        std::fs::write(away.path().join(".claude/skills/s/SKILL.md"), "x").unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let link = crate::test_paths::link_to_another_computer;
        link(&away.path().join(".claude"), &tmp.path().join(".claude"));
        link(away.path(), &tmp.path().join("project"));
        let count = |root: &Path| {
            let root = Some(root.to_str().unwrap().to_string());
            let i = inventory(root, FsReach::Follow).unwrap();
            (i.has_claude_dir, i.skills)
        };
        assert_eq!(count(tmp.path()), (false, 0));
        assert_eq!(count(&tmp.path().join("project")), (true, 1), "their own");
    }
    use sqlx::sqlite::SqlitePoolOptions;

    fn page(root: &Path, path: &str) {
        let file = root.join(path);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, "<html></html>").unwrap();
    }
    fn names(scan: &ArtifactScan) -> Vec<&str> {
        let mut out: Vec<&str> = scan.rows.iter().map(|r| r.name.as_str()).collect();
        out.sort_unstable();
        out
    }

    #[test]
    fn scan_tells_no_folder_gone_and_empty_apart() {
        let dir = tempfile::tempdir().unwrap();
        let at = |p: &Path| artifacts_scan(Some(p.to_string_lossy().into_owned()));
        assert_eq!(artifacts_scan(None).root, ArtifactRoot::None);
        assert_eq!(at(&dir.path().join("gone")).root, ArtifactRoot::Missing);
        page(dir.path(), "a.html");
        assert_eq!(at(&dir.path().join("a.html")).root, ArtifactRoot::Missing);
        std::fs::create_dir(dir.path().join("empty")).unwrap();
        let empty = at(&dir.path().join("empty"));
        assert_eq!((empty.root, empty.rows.len()), (ArtifactRoot::Read, 0));
        assert!(!empty.stopped_early && empty.unreadable.is_empty());
    }

    #[test]
    fn scan_says_when_it_stopped_and_leaves_out_the_deepest() {
        let dir = tempfile::tempdir().unwrap();
        page(dir.path(), "deep/er/far.html");
        page(dir.path(), "near.html");
        page(dir.path(), "node_modules/pkg/doc.html");
        page(dir.path(), ".git/x.html");
        let all = scan_dirs(dir.path(), 100);
        assert_eq!(names(&all), ["far", "near"]);
        assert!(!all.stopped_early);
        // near.html, deep, node_modules, .git, then deep/er: the fifth is the last.
        let some = scan_dirs(dir.path(), 5);
        assert_eq!(names(&some), ["near"]);
        assert!(some.stopped_early);
        assert_eq!(some.looked_at, 5);
    }

    /// Root reads everything, so this asks nothing of a root run.
    #[cfg(unix)]
    #[test]
    fn scan_names_the_folders_it_could_not_read() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        page(dir.path(), "ok.html");
        page(dir.path(), "shut/secret.html");
        let shut = dir.path().join("shut");
        std::fs::set_permissions(&shut, std::fs::Permissions::from_mode(0o000)).unwrap();
        let enforced = std::fs::read_dir(&shut).is_err();
        let scan = scan_dirs(dir.path(), 100);
        let root = scan_dirs(&shut, 100);
        std::fs::set_permissions(&shut, std::fs::Permissions::from_mode(0o700)).unwrap();
        if enforced {
            assert_eq!(names(&scan), ["ok"]);
            assert_eq!(scan.unreadable, [shut.to_string_lossy()]);
            assert_eq!(scan.unreadable_count, 1);
            assert_eq!(root.root, ArtifactRoot::Unreadable);
        }
    }

    #[test]
    fn slug_validation_accepts_valid() {
        for ok in &["default", "music-2026", "a", "x_y_z", "abc123"] {
            validate_slug(ok).expect(ok);
        }
    }

    #[test]
    fn slug_validation_rejects_invalid() {
        for bad in &["", "-bad", "_bad", "Bad", "with space", "with.dot", "with!"] {
            assert!(validate_slug(bad).is_err(), "should reject {bad:?}");
        }
        let long = "a".repeat(65);
        assert!(validate_slug(&long).is_err());
    }

    async fn fresh_pool() -> SqlitePool {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        // Minimal schema needed by these tests.
        sqlx::query(
            "CREATE TABLE settings_kv (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            )",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(include_str!("../../../migrations/0015_projects.sql"))
            .execute(&pool)
            .await
            .ok(); // sqlx::query runs one stmt; the file has many. Apply each.
                   // The file uses ALTER TABLE on tables that don't exist in this minimal
                   // schema — apply only the CREATE statements.
        for stmt in [
            "CREATE TABLE IF NOT EXISTS projects (
                id TEXT PRIMARY KEY,
                display_name TEXT NOT NULL,
                root_path TEXT,
                icon TEXT,
                color TEXT,
                description TEXT,
                position INTEGER NOT NULL DEFAULT 0,
                is_default INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL,
                archived_at INTEGER
            )",
            "CREATE UNIQUE INDEX IF NOT EXISTS projects_default ON projects (is_default) WHERE is_default = 1",
        ] {
            sqlx::query(stmt).execute(&pool).await.unwrap();
        }
        // Seed default.
        sqlx::query(
            "INSERT INTO projects (id, display_name, color, position, is_default, created_at)
             VALUES ('default', 'Default', '#7c7c7c', 0, 1, 0)",
        )
        .execute(&pool)
        .await
        .unwrap();
        pool
    }

    #[tokio::test]
    async fn create_list_archive_round_trip() {
        let pool = fresh_pool().await;

        let created = create_project(
            &pool,
            CreateArgs {
                id: "music-2026".into(),
                display_name: "Music 2026".into(),
                root_path: Some("/tmp/music".into()),
                icon: None,
                color: Some("#4f8cff".into()),
                description: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(created.id, "music-2026");
        assert_eq!(created.display_name, "Music 2026");
        assert!(!created.is_default);

        let listed = list_projects(&pool, false).await.unwrap();
        assert_eq!(listed.len(), 2, "default + music-2026");

        archive_project(&pool, "music-2026").await.unwrap();
        let listed_active = list_projects(&pool, false).await.unwrap();
        assert_eq!(listed_active.len(), 1);
        let listed_all = list_projects(&pool, true).await.unwrap();
        assert_eq!(listed_all.len(), 2);
    }

    fn rooted(id: &str, root: Option<&str>) -> CreateArgs {
        CreateArgs {
            id: id.into(),
            display_name: id.into(),
            root_path: root.map(Into::into),
            ..music_args()
        }
    }

    #[test]
    fn normalize_root_matches_the_cli_switch_rules() {
        assert_eq!(normalize_root("  C:\\Users\\ned\\ikenga\\ "), "C:/Users/ned/ikenga");
        assert_eq!(normalize_root("/home/x/repo///"), "/home/x/repo");
        assert_eq!(normalize_root("/"), "/");
        assert_eq!(normalize_root("   "), "");
    }

    #[tokio::test]
    async fn a_live_root_cannot_be_registered_twice() {
        let pool = fresh_pool().await;
        create_project(&pool, rooted("a", Some("/work/repo"))).await.unwrap();

        // Same root, spelled differently: trailing slash, backslashes, padding.
        for dup in ["/work/repo", "/work/repo/", " /work/repo ", "\\work\\repo"] {
            let e = create_project(&pool, rooted("b", Some(dup))).await.unwrap_err();
            assert!(e.contains("already exists") && e.contains("(project a)"), "{dup:?}: {e}");
        }
        // Nothing was inserted by the refusals.
        assert_eq!(list_projects(&pool, false).await.unwrap().len(), 2);

        // A different root, and any number of root-less projects, are fine.
        create_project(&pool, rooted("c", Some("/work/other"))).await.unwrap();
        create_project(&pool, rooted("d", None)).await.unwrap();
        create_project(&pool, rooted("e", Some("  "))).await.unwrap();
    }

    #[tokio::test]
    async fn an_archived_root_can_be_registered_again() {
        let pool = fresh_pool().await;
        create_project(&pool, rooted("a", Some("/work/repo"))).await.unwrap();
        archive_project(&pool, "a").await.unwrap();
        create_project(&pool, rooted("b", Some("/work/repo/"))).await.unwrap();
    }

    /// Records every announcement, standing in for the `AppHandle` the Tauri
    /// command and the iyke bridge route pass (neither can be built without a
    /// webview runtime) and for the daemon's `EventBus`.
    #[derive(Default)]
    struct Recorder(std::sync::Mutex<Vec<(String, ListChangeKind)>>);

    impl ListChangedSink for Recorder {
        fn list_changed(&self, id: &str, kind: ListChangeKind) {
            self.0.lock().unwrap().push((id.to_string(), kind));
        }
    }

    impl Recorder {
        fn seen(&self) -> Vec<(String, ListChangeKind)> {
            self.0.lock().unwrap().clone()
        }
    }

    fn music_args() -> CreateArgs {
        CreateArgs {
            id: "music".into(),
            display_name: "Music".into(),
            root_path: None,
            icon: None,
            color: None,
            description: None,
        }
    }

    #[tokio::test]
    async fn create_update_archive_each_announce_exactly_once() {
        let pool = fresh_pool().await;
        let rec = Recorder::default();

        create_project_announcing(&pool, music_args(), &rec)
            .await
            .unwrap();
        assert_eq!(rec.seen(), vec![("music".to_string(), ListChangeKind::Created)]);

        let patch = ProjectPatch {
            display_name: Some("Music!".into()),
            ..ProjectPatch::default()
        };
        update_project_announcing(&pool, "music", patch, &rec)
            .await
            .unwrap();
        assert_eq!(rec.seen().len(), 2);
        assert_eq!(rec.seen()[1], ("music".to_string(), ListChangeKind::Updated));

        archive_project_announcing(&pool, "music", &rec)
            .await
            .unwrap();
        assert_eq!(rec.seen().len(), 3);
        assert_eq!(rec.seen()[2], ("music".to_string(), ListChangeKind::Archived));
    }

    #[tokio::test]
    async fn failed_mutations_announce_nothing() {
        let pool = fresh_pool().await;
        let rec = Recorder::default();

        // Duplicate of the seeded Default, invalid slug, unknown id, archive Default.
        let dup = CreateArgs {
            id: "default".into(),
            ..music_args()
        };
        assert!(create_project_announcing(&pool, dup, &rec).await.is_err());
        let bad = CreateArgs {
            id: "Bad Id".into(),
            ..music_args()
        };
        assert!(create_project_announcing(&pool, bad, &rec).await.is_err());
        assert!(
            update_project_announcing(&pool, "nope", ProjectPatch::default(), &rec)
                .await
                .is_err()
        );
        assert!(archive_project_announcing(&pool, "nope", &rec)
            .await
            .is_err());
        assert!(archive_project_announcing(&pool, "default", &rec)
            .await
            .is_err());
        assert!(rec.seen().is_empty(), "an error must not announce");
    }

    #[test]
    fn list_changed_wire_shape_is_the_frozen_g_event_contract() {
        assert_eq!(LIST_CHANGED_EVENT, "projects:list-changed");
        for (kind, word) in [
            (ListChangeKind::Created, "created"),
            (ListChangeKind::Updated, "updated"),
            (ListChangeKind::Archived, "archived"),
        ] {
            assert_eq!(
                serde_json::to_value(ListChanged { id: "p", kind }).unwrap(),
                serde_json::json!({ "id": "p", "kind": word })
            );
        }
    }

    #[tokio::test]
    async fn cannot_archive_default() {
        let pool = fresh_pool().await;
        let err = archive_project(&pool, "default").await.unwrap_err();
        assert!(err.contains("Default"));
    }

    #[tokio::test]
    async fn set_active_round_trip() {
        let pool = fresh_pool().await;
        create_project(
            &pool,
            CreateArgs {
                id: "music".into(),
                display_name: "Music".into(),
                root_path: None,
                icon: None,
                color: None,
                description: None,
            },
        )
        .await
        .unwrap();
        // Initially the default is the active id.
        assert_eq!(get_active_project_id(&pool).await.unwrap(), "default");
        set_active_project_id(&pool, "music").await.unwrap();
        assert_eq!(get_active_project_id(&pool).await.unwrap(), "music");
    }

    #[tokio::test]
    async fn duplicate_id_rejected() {
        let pool = fresh_pool().await;
        let err = create_project(
            &pool,
            CreateArgs {
                id: "default".into(),
                display_name: "Should fail".into(),
                root_path: None,
                icon: None,
                color: None,
                description: None,
            },
        )
        .await
        .unwrap_err();
        assert!(err.contains("already exists"));
    }
}
