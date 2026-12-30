use super::*;

const SHELLS: &str = "engines.customShellProfiles";

fn doc(json: Value) -> SettingsDocument {
    SettingsDocument::parse(json.to_string().as_bytes()).unwrap()
}

fn shell(id: &str, program: &str, distro: Option<&str>) -> Value {
    json!({ "id": id, "label": format!("My {id}"), "icon": "x", "cmd": [program], "isDefault": false,
            "kind": if distro.is_some() { "wsl" } else { "bash" }, "distro": distro })
}

/// A computer with `bash`, the distribution Ubuntu, a program `fish` and the folder `/pics`.
fn here() -> Here {
    let found =
        |id: &str, distro: Option<&str>| serde_json::from_value(shell(id, "x", distro)).unwrap();
    Here {
        shells: vec![found("bash", None), found("wsl:Ubuntu", Some("Ubuntu"))],
        runs: |p| p == "fish",
        folder: |p| p.starts_with("/pics") || p.starts_with(r"\\"),
    }
}

fn restore(backup: Value, present: Value) -> Planned {
    settle(
        Source::File,
        doc(backup),
        &doc(present),
        Path::new("/home/ada"),
        &here(),
    )
    .unwrap()
}

fn kept(p: &Planned) -> Vec<(&str, &str)> {
    p.preview
        .kept
        .iter()
        .map(|k| (k.field.as_str(), k.what.as_str()))
        .collect()
}

fn changed(p: &Planned) -> Vec<&str> {
    p.preview.changes.iter().map(|c| c.field.as_str()).collect()
}

#[test]
fn a_restore_brings_the_settings_back_and_says_what_changes() {
    let p = restore(
        json!({ "appearance": { "mode": "light" }, "workspace": { "userName": "Ada", "conversations": true } }),
        json!({ "appearance": { "density": "compact" }, "workspace": { "userName": "Ada" } }),
    );
    // What the backup doesn't say was the default then, and is again.
    assert_eq!(
        p.preview.changes,
        [
            Change {
                field: "appearance.mode".into(),
                from: json!("dark"),
                to: json!("light")
            },
            Change {
                field: "appearance.density".into(),
                from: json!("compact"),
                to: json!("comfortable")
            },
            Change {
                field: "workspace.conversations".into(),
                from: json!(false),
                to: json!(true)
            },
        ]
    );
    assert_eq!(p.document.get_field("appearance.density"), None);
}

/// A list a person has to agree to is complete, whatever makes Ikenga less careful above all.
#[test]
fn nothing_less_careful_comes_back_unsaid() {
    let p = restore(
        json!({ "engines": { "claudeTerminalsAsk": false, "resumeTerminals": true,
                             "claudeConversationMode": "bypassPermissions",
                             "claudeTerminalMode": "auto" },
                "workspace": { "notifications": { "mutedKinds": ["permission"] } },
                "about": { "updates": { "autoInstallApp": true } } }),
        json!({ "engines": { "claudeTerminalsAsk": true, "resumeTerminals": false } }),
    );
    for field in [
        "engines.claudeTerminalsAsk",
        "engines.claudeConversationMode",
        "engines.claudeTerminalMode",
        "engines.resumeTerminals",
        "workspace.notifications.mutedKinds",
        "about.updates.autoInstallApp",
    ] {
        assert!(changed(&p).contains(&field), "{field}");
    }
}

/// Every setting there is, so that a new one can't come back without being named.
#[test]
fn every_personal_setting_is_named_or_has_a_rule() {
    for field in schema::PERSONAL_ONLY_FIELDS {
        let parent = matches!(*field, "workspace.notifications" | "about.updates");
        assert!(
            parent || *field == "workspace.onboarding" || fields().any(|f| f == *field),
            "{field}"
        );
    }
}

#[test]
fn a_shell_comes_back_only_where_it_runs() {
    let p = restore(
        json!({ "engines": { "defaultShellId": "nu", "customShellProfiles": [
            shell("fish", "fish", None), shell("nu", "/opt/nu", None),
            shell("deb", "wsl.exe", Some("Debian")), shell("ubu", "wsl.exe", Some("Ubuntu")),
            shell("far", r"\\srv\share\fish.exe", None),
        ] } }),
        json!({ "engines": { "defaultShellId": "bash", "customShellProfiles": [shell("mine", "/bin/mine", None)] } }),
    );
    let ids: Vec<_> = p
        .document
        .get_field(SHELLS)
        .unwrap()
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["fish", "ubu", "mine"]);
    assert_eq!(
        p.document.get_field("engines.defaultShellId"),
        Some(&json!("bash"))
    );
    assert_eq!(
        kept(&p),
        [
            (SHELLS, "My nu"),
            (SHELLS, "My deb"),
            (SHELLS, "My far"),
            ("engines.defaultShellId", "nu")
        ]
    );
    // One that was here anyway needs no asking, and one that came with it can be the default.
    let same = json!({ "engines": { "defaultShellId": "nu", "customShellProfiles": [shell("nu", "/opt/nu", None)] } });
    let p = restore(same.clone(), same);
    assert!(p.preview.kept.is_empty() && p.preview.changes.is_empty());
    let p = restore(
        json!({ "engines": { "defaultShellId": "fish", "customShellProfiles": [shell("fish", "fish", None)] } }),
        json!({}),
    );
    assert!(p.preview.kept.is_empty());
    assert_eq!(
        p.document.get_field("engines.defaultShellId"),
        Some(&json!("fish"))
    );
}

#[test]
fn where_agents_run_is_one_answer() {
    let wsl =
        |name: Value| json!({ "engines": { "agentEnvironment": "wsl", "agentWslDistro": name } });
    let place = |p: &Planned| p.document.get_field("engines.agentEnvironment").cloned();
    let p = restore(wsl(json!("Ubuntu")), json!({}));
    assert_eq!((place(&p), kept(&p).len()), (Some(json!("wsl")), 0));
    let p = restore(wsl(json!("Debian")), json!({}));
    assert_eq!(
        (place(&p), kept(&p)),
        (None, vec![("engines.agentEnvironment", "Debian")])
    );
    assert_eq!(p.document.get_field("engines.agentWslDistro"), None);
    // Without WSL there is none to choose from.
    let nowhere = Here {
        shells: Vec::new(),
        ..here()
    };
    let p = settle(
        Source::File,
        doc(wsl(Value::Null)),
        &doc(json!({})),
        Path::new("/h"),
        &nowhere,
    )
    .unwrap();
    assert_eq!(kept(&p), [("engines.agentEnvironment", "WSL")]);
}

/// The folder of someone else's share would be asked for as soon as it is looked at.
#[test]
fn a_folder_comes_back_only_if_it_is_here() {
    let folder = |f: &str| json!({ "storage": { "screenshotDirectory": f } });
    for (there, is_there) in [
        ("/pics/shots", true),
        ("/elsewhere", false),
        (r"\\srv\share", false),
        (r"\\?\UNC\srv\share", false),
        ("//srv/share", false),
    ] {
        let p = restore(folder(there), folder("/pics/now"));
        assert_eq!(kept(&p).is_empty(), is_there, "{there}");
        let now = if is_there { there } else { "/pics/now" };
        assert_eq!(
            p.document.get_field("storage.screenshotDirectory"),
            Some(&json!(now))
        );
    }
}

#[test]
fn first_run_ends_but_never_begins_again() {
    let run = |at: Value, path: &str| {
        json!({ "workspace": { "onboarding": { "version": 4, "startedAt": 1, "completedAt": at, "mode": "first_run",
            "steps": { "engine": { "status": "completed", "payload": { "agentId": "codex", "executablePath": path, "authed": true } } },
            "selectedAgentId": "codex", "loreGlossSeen": [] } } })
    };
    let at = |p: &Planned, pointer: &str| {
        p.document
            .get_field("workspace.onboarding")
            .unwrap()
            .pointer(pointer)
            .cloned()
    };
    const PAYLOAD: &str = "/steps/engine/payload";
    let p = restore(run(json!(5), "/theirs"), json!({}));
    assert_eq!(at(&p, "/completedAt"), Some(json!(5)));
    assert_eq!(at(&p, PAYLOAD), Some(json!({ "agentId": "codex" })));
    let p = restore(run(json!(5), "/theirs"), run(Value::Null, "/ours"));
    assert_eq!(
        at(&p, "/steps/engine/payload/executablePath"),
        Some(json!("/ours"))
    );
    let p = restore(run(Value::Null, "/theirs"), run(json!(9), "/ours"));
    assert_eq!(at(&p, "/completedAt"), Some(json!(9)));
}

struct Home(tempfile::TempDir);

impl Home {
    fn new(settings: Option<&str>) -> Self {
        let tmp = tempfile::tempdir().unwrap();
        if let Some(text) = settings {
            let path = personal_path(tmp.path());
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }
        Home(tmp)
    }

    fn files(&self) -> Vec<String> {
        let mut all: Vec<_> = std::fs::read_dir(personal_path(self.0.path()).parent().unwrap())
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        all.sort();
        all
    }

    async fn db(&self, rows: &[(&str, &str)]) -> PathBuf {
        let path = self.0.path().join("backup.db");
        let pool = sqlx::SqlitePool::connect_with(db_at(&path, false))
            .await
            .unwrap();
        sqlx::query(
            "CREATE TABLE settings_kv (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER)",
        )
        .execute(&pool)
        .await
        .unwrap();
        for (k, v) in rows {
            sqlx::query("INSERT INTO settings_kv VALUES (?, ?, 0)")
                .bind(k)
                .bind(v)
                .execute(&pool)
                .await
                .unwrap();
        }
        pool.close().await;
        path
    }
}

#[tokio::test]
async fn paths_in_the_settings_move_with_the_home_folder() {
    let home = Home::new(None);
    let db = home.db(&[]).await;
    let settings = json!({ "workspace": { "artifact": {
        "folderOverrides": { "/home/ada/pages": { "stackMode": "expanded" }, "/srv/x": { "stackMode": "expanded" } },
        "artifactSinkOverrides": { "/home/ada/pages/a.html": "clipboard" } } } });
    let plan = plan(
        Some(settings.to_string().as_bytes()),
        &db,
        Some(Move::new(Some("/home/ada"), r"C:\Users\Bo")),
        home.0.path(),
        &here(),
    )
    .await
    .unwrap()
    .unwrap();
    let artifact = plan.document.get_field("workspace.artifact").unwrap();
    assert!(
        artifact["folderOverrides"][r"C:\Users\Bo\pages"].is_object(),
        "{artifact}"
    );
    assert!(artifact["folderOverrides"]["/srv/x"].is_object());
    assert_eq!(
        artifact["artifactSinkOverrides"][r"C:\Users\Bo\pages\a.html"],
        "clipboard"
    );
}

#[tokio::test]
async fn an_older_backup_offers_what_was_chosen_and_leaves_the_rest() {
    let home = Home::new(Some(
        r#"{ "appearance": { "density": "compact" }, "workspace": { "dailyAddress": false } }"#,
    ));
    let db = home
        .db(&[
            ("appearance.mode", r#""light""#),
            ("appearance.density", r#""comfortable""#),
            ("user.name", "not json"),
            ("artifact-wizard.lastAgent.shop", "codex"),
            ("shell.activeProjectId", "shop"),
        ])
        .await;
    let found = plan(None, &db, None, home.0.path(), &here())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(found.preview.source, Source::Older);
    assert_eq!(changed(&found), ["appearance.mode"]);
    assert_eq!(
        found.document.get_field("appearance.density"),
        Some(&json!("compact"))
    );
    assert_eq!(
        found.document.get_field("workspace.dailyAddress"),
        Some(&json!(false))
    );

    let other = Home::new(None);
    let db = other.db(&[("appearance.mode", r#""dark""#)]).await;
    assert!(plan(None, &db, None, other.0.path(), &here())
        .await
        .unwrap()
        .is_none());
}

#[tokio::test]
async fn settings_that_cant_be_read_change_nothing() {
    let home = Home::new(Some(r#"{ "appearance": { "mode": "light" } }"#));
    let db = home.db(&[]).await;
    for bad in [
        "{",
        r#"{ "version": 99 }"#,
        r#"{ "appearance": { "mode": "pink" } }"#,
    ] {
        let found = plan(Some(bad.as_bytes()), &db, None, home.0.path(), &here())
            .await
            .unwrap()
            .unwrap();
        assert!(found.preview.problem.is_some(), "{bad}");
        assert!(found.preview.changes.is_empty());
    }
}

/// As a restore does it.
fn put(document: &SettingsDocument, home: &Path) -> Option<std::path::PathBuf> {
    let file = File::new(Kind::Settings, document.to_bytes().unwrap(), home);
    let aside = file.aside.clone();
    let plan = super::super::backup_files::Plan::new(home, vec![file]).unwrap();
    plan.apply().unwrap();
    aside
}

#[test]
fn todays_settings_are_kept_beside_the_restored_ones() {
    let home = Home::new(Some("today's, even if they can't be read"));
    let document = doc(json!({ "appearance": { "mode": "light" } }));
    let aside = put(&document, home.0.path()).unwrap();
    assert_eq!(
        std::fs::read_to_string(&aside).unwrap(),
        "today's, even if they can't be read"
    );
    let now = read_document(&personal_path(home.0.path()))
        .unwrap()
        .unwrap();
    assert_eq!(now.get_field("appearance.mode"), Some(&json!("light")));
    assert_eq!(home.files().len(), 2, "{:?}", home.files());

    // Nothing there yet, nothing to keep.
    let new = Home::new(None);
    std::fs::create_dir_all(new.0.path().join(".ikenga")).unwrap();
    assert_eq!(put(&document, new.0.path()), None);
    assert_eq!(new.files(), ["settings.json"]);
}

/// The document and its copy are for one person's eyes.
#[cfg(unix)]
#[test]
fn both_stay_private() {
    use std::os::unix::fs::PermissionsExt;
    let home = Home::new(Some("{}"));
    let path = personal_path(home.0.path());
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
    let document = doc(json!({ "appearance": { "mode": "light" } }));
    let aside = put(&document, home.0.path()).unwrap();
    for p in [path, aside] {
        assert_eq!(
            std::fs::metadata(p).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
}
