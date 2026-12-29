use std::path::PathBuf;

use serde_json::json;

use super::*;

#[test]
fn a_path_under_home_is_found_as_each_system_writes_it() {
    for (value, home, rest) in [
        ("/home/ada/p/x", "/home/ada", Some("/p/x")),
        ("/home/ada", "/home/ada/", Some("")),
        ("/home/ada2/x", "/home/ada", None),
        (r"/home/ada\x", "/home/ada", None),
        ("/Home/ada/x", "/home/ada", None),
        (r"C:\Users\Ada\p\x", r"C:\Users\Ada", Some("/p/x")),
        (r"c:\users\ada\p/x", r"C:\Users\Ada\", Some("/p/x")),
        ("C:/Users/Ada/p", r"C:\Users\Ada", Some("/p")),
        (r"C:\Users\ÜNAL\p", r"C:\Users\Ünal", Some("/p")),
        (r"C:\Users\Ada2\x", r"C:\Users\Ada", None),
        (r"D:\Work\x", r"C:\Users\Ada", None),
        ("C:/ü", r"C:\Users\Ada", None),
        // The long form, on either side.
        (r"\\?\C:\Users\Ada\p\x", r"C:\Users\Ada", Some("/p/x")),
        (r"\\?\C:\Users\Ada", r"C:\Users\Ada", Some("")),
        ("//?/C:/Users/Ada/p", r"C:\Users\Ada", Some("/p")),
        (r"C:\Users\Ada\p", r"\\?\C:\Users\Ada", Some("/p")),
        (r"\\?\C:\Users\Ada2", r"C:\Users\Ada", None),
        (r"\\srv\home\ada\x", r"\\srv\home\ada", Some("/x")),
        (r"\\?\UNC\srv\home\ada\x", r"\\srv\home\ada", Some("/x")),
        (r"\\?\Volume{1}\x", r"C:\Users\Ada", None),
    ] {
        assert_eq!(
            under_home(value, home).as_deref(),
            rest,
            "{value} under {home}"
        );
    }
}

const HOMES: [&str; 5] = [
    r"C:\Users\Ada",
    r"D:\People\Bo",
    r"\\srv\home\ada",
    "/home/ada",
    "/Users/bo",
];

fn sign(home: &str) -> &'static str {
    if on_windows(home) {
        "\\"
    } else {
        "/"
    }
}

/// `pkgs/a b` in `home`, and the ways that system spells it.
fn spelled(home: &str) -> (String, Vec<String>) {
    let path = [home, "pkgs", "a b"].join(sign(home));
    let mut all = vec![path.clone()];
    if let Some(share) = path.strip_prefix(r"\\") {
        all.push(format!(r"\\?\UNC\{share}"));
    } else if on_windows(home) {
        all.push(format!(r"\\?\{path}"));
        all.push(path.replace('\\', "/"));
    }
    (path, all)
}

fn encoded(path: &str) -> String {
    percent_encoding::utf8_percent_encode(path, QUERY).to_string()
}

struct Db {
    _tmp: tempfile::TempDir,
    path: PathBuf,
}

impl Db {
    /// The tables as they really are, in a folder whose name means something in an address.
    async fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp
            .path()
            .join("50% of #1?".replace('?', if cfg!(windows) { "" } else { "?" }));
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("ikenga.db");
        let db = crate::db::PaDb::new(path.clone());
        db.ensure_pool().await.unwrap();
        db.close().await;
        Db { _tmp: tmp, path }
    }

    async fn run(&self, sql: &str, values: &[&str]) {
        let pool = sqlx::SqlitePool::connect_with(db_at(&self.path, false))
            .await
            .unwrap();
        let mut q = sqlx::query(sql);
        for v in values {
            q = q.bind(*v);
        }
        q.execute(&pool).await.unwrap();
        pool.close().await;
    }

    async fn all(&self, sql: &str) -> Vec<String> {
        let pool = sqlx::SqlitePool::connect_with(db_at(&self.path, true))
            .await
            .unwrap();
        let got = sqlx::query_scalar(sql).fetch_all(&pool).await.unwrap();
        pool.close().await;
        got
    }

    async fn project(&self, id: &str, root: &str) {
        self.run(
            "INSERT INTO projects (id, display_name, root_path, created_at) VALUES (?, 'P', ?, 0)",
            &[id, root],
        )
        .await;
    }

    async fn recent(&self, path: &str) {
        self.run(
            "INSERT INTO viewer_recents (path, mime, last_opened) VALUES (?, 'text/plain', 1)",
            &[path],
        )
        .await;
    }

    async fn setting(&self, table: &str, key: &str, value: &str) {
        self.run(
            &format!("INSERT INTO {table} (key, value, updated_at) VALUES (?, ?, 0)"),
            &[key, value],
        )
        .await;
    }
}

/// From every computer to every other one, in every way a path is spelled.
#[tokio::test]
async fn a_backup_finds_its_folders_on_another_computer() {
    let empty = Db::new().await;
    for from in HOMES {
        for to in HOMES {
            let db = Db::new_from(&empty);
            let (want, _) = spelled(to);
            let (_, all) = spelled(from);
            for (i, path) in all.iter().enumerate() {
                db.project(&format!("p{i}"), path).await;
                db.run(
                    "INSERT INTO pkg_installed (id, version, ikenga_api, manifest_json, install_path, installed_at, enabled, source_json) \
                     VALUES (?, '1', '1', '{}', ?, 0, 1, ?)",
                    &[&format!("x{i}"), path, &json!({ "kind": "local", "path": path }).to_string()],
                )
                .await;
                let tree = json!({ "root": { "tabs": [
                    { "kind": "artifact", "path": path, "line": 47 },
                    { "kind": "route", "path": format!("/viewer?path={}&line=3", encoded(path)) },
                    { "kind": "route", "path": "/settings?tab=backup" },
                ] } });
                db.setting("layout_state", &format!("t{i}"), &tree.to_string())
                    .await;
            }
            db.setting(
                "settings_kv",
                &format!("artifact-grid.folder.{}.stack-mode", all[0]),
                "\"expanded\"",
            )
            .await;

            assert!(mark_home(&db.path, from).await.unwrap().is_empty());
            // An older Ikenga knows the mark in this column and in no other.
            assert_eq!(
                db.all("SELECT DISTINCT install_path FROM pkg_installed")
                    .await,
                ["${IKENGA_HOME}/pkgs/a b"]
            );
            assert!(!db.all("SELECT root_path FROM projects WHERE is_default = 0").await[0].contains('$'));

            move_home(&db.path, Some(from), to).await.unwrap();
            let what = format!("{from} to {to}");
            for sql in [
                "SELECT DISTINCT root_path FROM projects WHERE is_default = 0",
                "SELECT DISTINCT install_path FROM pkg_installed",
                "SELECT DISTINCT json_extract(source_json, '$.path') FROM pkg_installed",
                "SELECT DISTINCT json_extract(value, '$.root.tabs[0].path') FROM layout_state",
            ] {
                assert_eq!(db.all(sql).await, [want.as_str()], "{what}: {sql}");
            }
            assert_eq!(
                db.all(
                    "SELECT DISTINCT json_extract(value, '$.root.tabs[1].path') FROM layout_state"
                )
                .await,
                [format!("/viewer?path={}&line=3", encoded(&want))],
                "{what}"
            );
            assert_eq!(
                db.all("SELECT key FROM settings_kv WHERE key LIKE 'artifact-grid.folder.%'")
                    .await,
                [format!("artifact-grid.folder.{want}.stack-mode")],
                "{what}"
            );
        }
    }
}

impl Db {
    fn new_from(other: &Db) -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("ikenga.db");
        std::fs::copy(&other.path, &path).unwrap();
        Db { _tmp: tmp, path }
    }
}

/// Made by a version that marked nothing on Windows and forgot the projects.
#[tokio::test]
async fn an_old_backup_without_marks_is_put_right_too() {
    let db = Db::new().await;
    db.project("shop", r"C:\Users\Ada\shop").await;
    db.recent(r"\\?\C:\Users\Ada\notes.md").await;
    move_home(&db.path, Some(r"C:\Users\Ada"), r"C:\Users\Bo")
        .await
        .unwrap();
    assert_eq!(
        db.all("SELECT root_path FROM projects WHERE is_default = 0").await,
        [r"C:\Users\Bo\shop"]
    );
    assert_eq!(
        db.all("SELECT path FROM viewer_recents").await,
        [r"C:\Users\Bo\notes.md"]
    );
}

#[tokio::test]
async fn what_is_outside_stays_and_is_told_once() {
    let db = Db::new().await;
    db.project("a", r"D:\Work").await;
    db.project("b", r"D:\Work").await;
    db.project("c", r"C:\Users\Ada\in").await;
    db.run(
        "INSERT INTO tasks (id, title, project_path) VALUES ('t', 'T', 'docs/plan.md')",
        &[],
    )
    .await;
    let told = mark_home(&db.path, r"C:\Users\Ada").await.unwrap();
    let told: Vec<_> = told
        .iter()
        .map(|w| (w.table.as_str(), w.value.as_str()))
        .collect();
    assert_eq!(told, [("projects", r"D:\Work")]);
    move_home(&db.path, Some(r"C:\Users\Ada"), "/home/bo")
        .await
        .unwrap();
    assert_eq!(
        db.all("SELECT root_path FROM projects WHERE is_default = 0 ORDER BY id").await,
        [r"D:\Work", r"D:\Work", "/home/bo/in"]
    );
}

/// Two spellings of one file, and two projects that end up in one folder.
#[tokio::test]
async fn two_that_become_one_stop_nothing() {
    let db = Db::new().await;
    db.recent(r"C:\Users\Ada\a.md").await;
    db.recent(r"\\?\C:\Users\Ada\a.md").await;
    db.recent(r"C:\Users\Ada\b.md").await;
    db.project("mine", r"C:\Users\Ada\shop").await;
    db.project("theirs", r"C:\Users\Bo\shop").await;
    assert_eq!(mark_home(&db.path, r"C:\Users\Ada").await.unwrap().len(), 1);
    move_home(&db.path, Some(r"C:\Users\Ada"), r"C:\Users\Bo")
        .await
        .unwrap();
    assert_eq!(
        db.all("SELECT path FROM viewer_recents ORDER BY path")
            .await,
        [
            r"C:\Users\Bo\a.md",
            r"C:\Users\Bo\b.md",
            r"\\?\C:\Users\Ada\a.md"
        ]
    );
    assert_eq!(
        db.all("SELECT id || root_path FROM projects WHERE is_default = 0 ORDER BY id")
            .await,
        [r"mineC:\Users\Bo\shop", r"theirsC:\Users\Bo\shop"]
    );
}

#[tokio::test]
async fn it_moves_everything_or_nothing() {
    let db = Db::new().await;
    db.recent("/home/ada/a.md").await;
    db.project("p", "/home/ada/shop").await;
    db.run(
        "CREATE TRIGGER no BEFORE UPDATE ON projects BEGIN SELECT RAISE(ABORT, 'no'); END",
        &[],
    )
    .await;
    assert!(move_home(&db.path, Some("/home/ada"), "/home/bo")
        .await
        .is_err());
    assert_eq!(
        db.all("SELECT path FROM viewer_recents").await,
        ["/home/ada/a.md"]
    );
}

/// A home of `/` would hold every path there is, and every page's address.
#[tokio::test]
async fn a_home_of_root_moves_only_what_is_marked() {
    let db = Db::new().await;
    db.recent("${IKENGA_HOME}/a.md").await;
    db.project("p", "/srv/shop").await;
    db.setting("layout_state", "t", r#"{"path":"/viewer"}"#)
        .await;
    move_home(&db.path, Some("/"), "/home/bo").await.unwrap();
    assert_eq!(
        db.all("SELECT path FROM viewer_recents").await,
        ["/home/bo/a.md"]
    );
    assert_eq!(
        db.all("SELECT root_path FROM projects WHERE is_default = 0").await,
        ["/srv/shop"]
    );
    assert_eq!(
        db.all("SELECT value FROM layout_state WHERE key = 't'")
            .await,
        [r#"{"path":"/viewer"}"#]
    );
}

/// A new column for a path belongs in [`COLUMNS`], or here with a reason.
#[tokio::test]
async fn every_column_that_sounds_like_a_path_is_decided() {
    const NOT: &[(&str, &str)] = &[
        // Folders of a mail account.
        ("email_actions", "src_folder"),
        ("email_actions", "dest_folder"),
        ("email_index", "folder"),
        ("email_ingest_cursor", "folder"),
        ("email_triage_cursor", "folder"),
        // Never in a backup (`backups::NOT_IN_BACKUPS`).
        ("past_sessions", "path"),
        ("past_sessions", "folder"),
    ];
    let schema = crate::db::reference_schema().await.unwrap();
    for c in COLUMNS {
        if !matches!(c.table, "render_jobs" | "storyboards") {
            assert!(
                schema[c.table].contains(c.column),
                "{}.{} is gone",
                c.table,
                c.column
            );
        }
    }
    for (table, columns) in &schema {
        for column in columns {
            let path = ["path", "cwd", "dir", "directory", "folder", "file", "files"]
                .iter()
                .any(|w| column.split('_').any(|part| part == *w));
            let known = COLUMNS
                .iter()
                .any(|c| c.table == table && c.column == column)
                || NOT.contains(&(table.as_str(), column.as_str()));
            assert!(
                !path || known,
                "{table}.{column}: moves with a backup or not?"
            );
        }
    }
}
