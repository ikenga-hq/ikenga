//! Key use in the audit log: `key.used`, `key.saved` and `key.removed`.
//!
//! An entry says which saved key (its name), where it is kept, how Ikenga gave
//! it out and to which package or site. It never holds a value, nor any part
//! of one: no field here can carry it, and [`check`] refuses every other field.
//!
//! The desktop app writes these through `access_audit_record_local`. Uses are
//! grouped ([`Seen`] in the app, [`already_said`] in the store): one entry for
//! each key, way, package and site every 10 minutes, and one a day for keys a
//! program gets when it starts.

use std::collections::HashMap;
use std::sync::Mutex;

use serde_json::{json, Map, Value};
use sqlx::{Row, SqliteConnection};

use super::list::{select_rows, where_clause, Bind, Filter, Visibility};
use super::Event;
use crate::secrets::scope::{parse_scoped, Scope};

pub const USED: &str = "key.used";
pub const SAVED: &str = "key.saved";
pub const REMOVED: &str = "key.removed";
/// On a server: a key was added to the ones set for everyone or for one
/// account, or taken off. Written by the broker alone, like [`handed_out`].
pub const LIST_CHANGED: &str = "key.list_changed";
/// All of them as a filter: `filter.kind = "key.*"`.
pub const FAMILY: &str = "key.*";

pub const USE_WINDOW_MS: i64 = 10 * 60 * 1000;
pub const START_WINDOW_MS: i64 = 24 * 60 * 60 * 1000;

const NAME_MAX: usize = 200;
const ID_MAX: usize = 200;

/// Why a saved key is read. Every read takes one, so a new reader that
/// doesn't say why doesn't compile.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Reason {
    /// Added to a web request a package asked Ikenga to make.
    Call { package: String, site: String },
    /// Handed to a package's page when it opened.
    Page { package: String },
    /// Handed to a package's program when it started.
    Start { package: String },
    /// Used by Ikenga for a conversation with a model.
    Conversation { package: String },
    /// A program or an agent on this computer asked for it.
    Program,
    /// Ikenga's own window read it for itself.
    App,
}

impl Reason {
    pub const fn how(&self) -> &'static str {
        match self {
            Reason::Call { .. } => "call",
            Reason::Page { .. } => "page",
            Reason::Start { .. } => "start",
            Reason::Conversation { .. } => "conversation",
            Reason::Program => "program",
            Reason::App => "app",
        }
    }

    pub fn package(&self) -> Option<&str> {
        match self {
            Reason::Call { package, .. }
            | Reason::Page { package }
            | Reason::Start { package }
            | Reason::Conversation { package } => Some(package),
            Reason::Program | Reason::App => None,
        }
    }

    fn site(&self) -> Option<&str> {
        match self {
            Reason::Call { site, .. } => Some(site),
            _ => None,
        }
    }
}

/// Who changed a saved key.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum By {
    /// The person, in Ikenga's own window.
    App,
    /// A program or an agent on this computer.
    Program,
}

impl By {
    pub const fn as_str(self) -> &'static str {
        match self {
            By::App => "app",
            By::Program => "program",
        }
    }
}

const USED_HOW: &[&str] = &[
    "call",
    "page",
    "start",
    "conversation",
    "program",
    "app",
    "backup",
];
const CHANGED_HOW: &[&str] = &["app", "program", "restore"];
/// `settings`: kept beside the settings, not with the saved secrets
/// (Supabase's address and public key).
const PLACES: &[&str] = &["workspace", "project", "package", "none", "settings"];

/// An entry about to be written: the key's name, and `detail`.
#[derive(Debug, Clone, PartialEq)]
pub struct Entry {
    pub kind: &'static str,
    pub target: String,
    pub detail: Value,
}

fn cut(s: &str, max: usize) -> String {
    s.chars().take(max).collect()
}

/// A saved secret's full name as the key's own name and where it is kept.
pub fn place(vault_name: &str) -> (String, &'static str, Option<String>) {
    match parse_scoped(vault_name) {
        Some((Scope::Workspace, key)) => (key, "workspace", None),
        Some((Scope::Project { id }, key)) => (key, "project", Some(id)),
        Some((Scope::Pkg { id }, key)) => (key, "package", Some(id)),
        None => (vault_name.to_string(), "none", None),
    }
}

fn entry(kind: &'static str, vault_name: &str, how: &str) -> (Entry, Map<String, Value>) {
    let (name, scope, id) = place(vault_name);
    let mut detail = Map::new();
    detail.insert("scope".into(), json!(scope));
    if let Some(id) = id {
        detail.insert("scope_id".into(), json!(cut(&id, ID_MAX)));
    }
    detail.insert("how".into(), json!(how));
    let entry = Entry {
        kind,
        target: cut(&name, NAME_MAX),
        detail: Value::Null,
    };
    (entry, detail)
}

pub fn used(vault_name: &str, why: &Reason) -> Entry {
    let (mut e, mut detail) = entry(USED, vault_name, why.how());
    if let Some(p) = why.package() {
        detail.insert("package".into(), json!(cut(p, ID_MAX)));
    }
    if let Some(s) = why.site() {
        detail.insert("site".into(), json!(cut(s, ID_MAX)));
    }
    e.detail = Value::Object(detail);
    e
}

/// Whom a key that an administrator of a server set is for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reach {
    Everyone,
    Account,
}

impl Reach {
    pub const fn as_str(self) -> &'static str {
        match self {
            Reach::Everyone => "everyone",
            Reach::Account => "account",
        }
    }
}

/// A person's own part of the server started with a key that is set for them.
pub fn handed_out(name: &str) -> Entry {
    Entry {
        kind: USED,
        target: cut(name, NAME_MAX),
        detail: json!({ "scope": Reach::Account.as_str(), "how": "start" }),
    }
}

/// A key is new among the ones set for `reach`, or gone from them.
pub fn list_changed(reach: Reach, name: &str, added: bool) -> Entry {
    let how = if added { "added" } else { "removed" };
    Entry {
        kind: LIST_CHANGED,
        target: cut(name, NAME_MAX),
        detail: json!({ "scope": reach.as_str(), "how": how }),
    }
}

/// `kind`: [`SAVED`] or [`REMOVED`].
pub fn changed(kind: &'static str, vault_name: &str, by: By) -> Entry {
    let (mut e, detail) = entry(kind, vault_name, by.as_str());
    e.detail = Value::Object(detail);
    e
}

/// Supabase's address and public key, which are kept beside the settings.
pub fn supabase_changed(kind: &'static str) -> Entry {
    Entry {
        kind,
        target: "SUPABASE_ANON_KEY".into(),
        detail: json!({ "scope": "settings", "how": "app" }),
    }
}

/// Every saved key at once: put in a backup, or brought back from one.
pub fn backup(kind: &'static str, count: usize) -> Entry {
    let how = if kind == USED { "backup" } else { "restore" };
    Entry {
        kind,
        target: "backup".into(),
        detail: json!({ "how": how, "count": count }),
    }
}

/// How long one entry stands for the uses like it; `None`: never grouped.
fn window(kind: &str, detail: &Value) -> Option<i64> {
    if kind != USED {
        return None;
    }
    match detail.get("how").and_then(Value::as_str) {
        Some("backup") => None,
        Some("start") => Some(START_WINDOW_MS),
        _ => Some(USE_WINDOW_MS),
    }
}

impl Entry {
    fn key(&self) -> String {
        format!("{}\u{0}{}\u{0}{}", self.kind, self.target, self.detail)
    }
}

/// The uses this app has already reported, so most reads send nothing.
#[derive(Default)]
pub struct Seen(Mutex<HashMap<String, (i64, i64)>>);

impl Seen {
    /// Whether `e` is to be written now. If so, uses like it are covered.
    pub fn opens(&self, e: &Entry, now: i64) -> bool {
        let Some(window) = window(e.kind, &e.detail) else {
            return true;
        };
        let mut seen = self.0.lock().unwrap_or_else(|p| p.into_inner());
        let open = |(at, w): &(i64, i64)| (0..*w).contains(&(now - *at));
        let key = e.key();
        if seen.get(&key).is_some_and(open) {
            return false;
        }
        if seen.len() >= 1024 {
            seen.retain(|_, v| open(v));
        }
        seen.insert(key, (now, window));
        true
    }

    /// The entry couldn't be written: the next use is reported again.
    pub fn forget(&self, e: &Entry) {
        self.0
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(&e.key());
    }
}

/// Whether `kind` is one of this module's.
pub fn is_key_kind(kind: &str) -> bool {
    matches!(kind, USED | SAVED | REMOVED)
}

/// Whether `detail` holds only what an entry of `kind` may: known fields, each
/// from a fixed list or within a length.
pub fn check(kind: &str, detail: &Map<String, Value>) -> Result<(), String> {
    let hows = if kind == USED { USED_HOW } else { CHANGED_HOW };
    let how = detail
        .get("how")
        .and_then(Value::as_str)
        .filter(|h| hows.contains(h))
        .ok_or_else(|| "`detail.how` is missing or unknown".to_string())?;
    let together = matches!(how, "backup" | "restore");
    for (field, value) in detail {
        let ok = match (field.as_str(), value) {
            ("how", _) => true,
            ("count", v) => together && v.is_u64(),
            ("scope", Value::String(s)) => !together && PLACES.contains(&s.as_str()),
            ("scope_id", Value::String(s)) => {
                let scope = detail.get("scope").and_then(Value::as_str);
                matches!(scope, Some("project" | "package")) && id_like(s)
            }
            ("package", Value::String(s)) => {
                matches!(how, "call" | "page" | "start" | "conversation") && id_like(s)
            }
            ("site", Value::String(s)) => how == "call" && host_like(s),
            _ => false,
        };
        if !ok {
            return Err(format!("`detail.{field}` can't be in this entry"));
        }
    }
    if !together && !detail.contains_key("scope") {
        return Err("`detail.scope` is required".into());
    }
    Ok(())
}

fn id_like(s: &str) -> bool {
    !s.is_empty() && s.chars().count() <= ID_MAX && !s.chars().any(char::is_control)
}

/// A host name or an address, with nothing of the rest of a URL.
fn host_like(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= ID_MAX
        && s.bytes().all(|b| {
            b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_' | b':' | b'[' | b']')
        })
}

/// Whether the log already has `ev` within its window, so a restart of the app
/// doesn't say the same again.
pub(crate) async fn already_said(
    conn: &mut SqliteConnection,
    ev: &Event,
    now: i64,
) -> Result<bool, sqlx::Error> {
    let Some(window) = window(ev.kind, &ev.detail) else {
        return Ok(false);
    };
    let found = sqlx::query_scalar::<_, i64>(
        "SELECT 1 FROM audit_events WHERE kind = ? AND target IS ? AND principal_id IS ? \
         AND subject_principal_id IS ? AND device_id IS ? AND detail = ? AND at_ms > ? AND at_ms <= ? LIMIT 1",
    )
    .bind(ev.kind)
    .bind(&ev.target)
    .bind(&ev.principal_id)
    .bind(&ev.subject_principal_id)
    .bind(&ev.device_id)
    .bind(serde_json::to_string(&ev.detail).unwrap_or_default())
    .bind(now - window)
    .bind(now)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(found.is_some())
}

/// When each key was last given out, for each package that got it, and for
/// each person when an administrator of a server set it for them.
pub(crate) async fn last_used(
    conn: &mut SqliteConnection,
    vis: &Visibility,
    who: Option<String>,
) -> Result<Vec<Value>, sqlx::Error> {
    let filter = Filter {
        who,
        kind: Some(USED.into()),
        ..Filter::default()
    };
    let (w, binds) = where_clause(&filter, vis, None);
    let sql = format!(
        "SELECT target, json_extract(detail, '$.scope'), json_extract(detail, '$.scope_id'), \
         json_extract(detail, '$.package'), \
         CASE json_extract(detail, '$.scope') WHEN 'account' THEN subject_principal_id END, \
         MAX(at_ms) FROM audit_events {w} \
         AND json_extract(detail, '$.scope') IS NOT NULL GROUP BY 1, 2, 3, 4, 5 ORDER BY 6 DESC LIMIT 1000"
    );
    let mut q = sqlx::query(&sql);
    for b in binds {
        q = match b {
            Bind::S(s) => q.bind(s),
            Bind::I(i) => q.bind(i),
        };
    }
    let text = |r: &sqlx::sqlite::SqliteRow, i: usize| r.try_get::<Option<String>, _>(i);
    q.fetch_all(&mut *conn)
        .await?
        .iter()
        .map(|r| {
            Ok(json!({
                "key": text(r, 0)?,
                "scope": text(r, 1)?,
                "scopeId": text(r, 2)?,
                "package": text(r, 3)?,
                "personId": text(r, 4)?,
                "atMs": r.try_get::<i64, _>(5)?,
            }))
        })
        .collect()
}

/// The newest key entries, `before` a `seq` when given.
pub(crate) async fn newest(
    conn: &mut SqliteConnection,
    vis: &Visibility,
    who: Option<String>,
    before: Option<i64>,
    limit: i64,
) -> Result<Vec<super::chain::StoredRow>, sqlx::Error> {
    let filter = Filter {
        who,
        kind: Some(FAMILY.into()),
        ..Filter::default()
    };
    select_rows(conn, &filter, vis, before, true, Some(limit)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIN: i64 = 60 * 1000;

    fn call(site: &str) -> Reason {
        Reason::Call {
            package: "com.example.mail".into(),
            site: site.into(),
        }
    }

    #[test]
    fn an_entry_says_which_key_where_and_to_whom() {
        let e = used("workspace::RESEND_API_KEY", &call("api.example.com"));
        assert_eq!((e.kind, e.target.as_str()), (USED, "RESEND_API_KEY"));
        assert_eq!(
            e.detail,
            json!({ "scope": "workspace", "how": "call",
                    "package": "com.example.mail", "site": "api.example.com" })
        );
        let own = used("pkg::com.example.video::FAL_KEY", &Reason::Program);
        assert_eq!(
            own.detail,
            json!({ "scope": "package", "scope_id": "com.example.video", "how": "program" })
        );
        assert_eq!(used("OLD_KEY", &Reason::App).detail["scope"], "none");
        assert_eq!(
            changed(REMOVED, "project::p1::STRIPE_SECRET_KEY", By::App).detail,
            json!({ "scope": "project", "scope_id": "p1", "how": "app" })
        );
    }

    #[test]
    fn every_entry_this_module_makes_passes_its_own_check() {
        let package = || "com.example.mail".to_string();
        let mut all: Vec<Entry> = [
            call("api.example.com"),
            Reason::Page { package: package() },
            Reason::Start { package: package() },
            Reason::Conversation { package: package() },
            Reason::Program,
            Reason::App,
        ]
        .iter()
        .flat_map(|why| {
            ["workspace::K", "project::p1::K", "pkg::com.x::K", "K"].map(|n| used(n, why))
        })
        .collect();
        for kind in [SAVED, REMOVED] {
            all.push(changed(kind, "workspace::K", By::App));
            all.push(changed(kind, "K", By::Program));
            all.push(supabase_changed(kind));
        }
        all.push(backup(USED, 3));
        all.push(backup(SAVED, 3));
        for e in all {
            assert_eq!(
                super::super::category_of(e.kind).unwrap().as_str(),
                "access"
            );
            check(e.kind, e.detail.as_object().unwrap()).unwrap_or_else(|m| panic!("{e:?}: {m}"));
        }
    }

    #[test]
    fn nothing_but_the_known_fields_gets_in() {
        let refused = |kind: &str, d: Value| check(kind, d.as_object().unwrap()).is_err();
        let ok = json!({ "scope": "workspace", "how": "app" });
        assert!(!refused(USED, ok.clone()));
        for (field, value) in [
            ("value", json!("made-up-value")),
            ("hint", json!("ma…ue")),
            ("package", json!("com.x")),
            ("site", json!("api.example.com")),
            ("scope_id", json!("p1")),
            ("count", json!(2)),
        ] {
            let mut d = ok.clone();
            d[field] = value;
            assert!(refused(USED, d), "{field}");
        }
        assert!(refused(USED, json!({ "how": "app" })), "no scope");
        assert!(refused(
            USED,
            json!({ "scope": "workspace", "how": "restore" })
        ));
        assert!(refused(
            SAVED,
            json!({ "scope": "workspace", "how": "call" })
        ));
        // A site is a host, never an address with a path or a query.
        assert!(refused(
            USED,
            json!({ "scope": "workspace", "how": "call", "package": "com.x",
                    "site": "api.example.com/v1?key=abc" })
        ));
    }

    #[test]
    fn uses_are_one_entry_every_ten_minutes_and_starts_one_a_day() {
        let seen = Seen::default();
        let a = used("workspace::K", &call("a.example.com"));
        assert!(seen.opens(&a, 0));
        assert!(!seen.opens(&a, 9 * MIN));
        assert!(seen.opens(&used("workspace::K", &call("b.example.com")), 9 * MIN));
        assert!(seen.opens(&used("workspace::J", &call("a.example.com")), 9 * MIN));
        assert!(seen.opens(&used("workspace::K", &Reason::Program), 9 * MIN));
        assert!(seen.opens(&a, 10 * MIN));

        let start = used(
            "workspace::K",
            &Reason::Start {
                package: "com.x".into(),
            },
        );
        assert!(seen.opens(&start, 0));
        assert!(!seen.opens(&start, 23 * 60 * MIN));
        assert!(seen.opens(&start, 24 * 60 * MIN));

        // A failed write doesn't silence the next use, and a change is never
        // grouped.
        seen.forget(&a);
        assert!(seen.opens(&a, 10 * MIN + 1));
        let saved = changed(SAVED, "workspace::K", By::App);
        assert!(seen.opens(&saved, 0) && seen.opens(&saved, 1));
    }
}
