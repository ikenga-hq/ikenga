use super::super::tests::{lines, wrote, ONE, TWO};
use super::super::{hear, page, Page};
use super::*;
use crate::server::shared::claude_sessions::wsl_record::{tests::shell, InWsl};
use serde_json::json;
use std::path::{Path, PathBuf};

/// In the place of `wsl.exe`: in the home folder of the test it does what WSL does with `-e`.
const STAND_IN: &str = r#"PATH=/usr/bin:/bin:$PATH
HOME=$0; export HOME
echo "$1 $2" >> "$HOME/started"
while [ "$1" != -e ]; do shift; done
shift
exec "$@""#;

struct Wsl {
    home: tempfile::TempDir,
    db: PaDb,
    way: Way,
}

impl Wsl {
    fn new() -> Option<Self> {
        let sh = shell()?;
        let home = tempfile::tempdir().unwrap();
        let inside = home.path().to_string_lossy().replace('\\', "/");
        let inside = match inside.split_once(":/") {
            Some((drive, rest)) => format!("/{}/{rest}", drive.to_lowercase()),
            None => inside,
        };
        let before = vec!["-c".into(), STAND_IN.into(), inside.into()];
        let db = PaDb::new(home.path().join("ikenga.db"));
        Some(Wsl {
            way: Way::of(sh.into(), before),
            home,
            db,
        })
    }

    fn record(&self, dir: &str, session: &str, text: &str) -> PathBuf {
        let path = self.home.path().join(".claude/projects").join(dir);
        std::fs::create_dir_all(&path).unwrap();
        let path = path.join(format!("{session}.jsonl"));
        std::fs::write(&path, text).unwrap();
        path
    }

    async fn look(&self) -> bool {
        look_in(&self.db, &self.way, "Ubuntu").await.unwrap()
    }

    /// Only what is in WSL: here there is nothing.
    async fn list(&self) -> Page {
        page(&self.db, Path::new("/nowhere"), None, None, 0)
            .await
            .unwrap()
    }
}

#[tokio::test]
async fn what_is_in_wsl_is_found_and_only_read_once() {
    let Some(w) = Wsl::new() else { return };
    assert!(!w.look().await);
    let long = json!({ "type": "attachment", "x": "ü".repeat(200_000) });
    let end = json!({ "type": "custom-title", "customTitle": "At the end" });
    w.record(
        "-home-ada-site",
        ONE,
        &lines(&[wrote("Short", "2026-12-29T10:00:00.000Z")]),
    );
    w.record(
        "-home-ada-it's $(here)",
        TWO,
        &lines(&[wrote("Long", "x"), long, end]),
    );
    w.record("-home-ada-site", "agent-a1", "{}\n");
    assert!(w.look().await);
    let rows = w.list().await.rows;
    let mut names: Vec<_> = rows.iter().map(|r| r.name.clone().unwrap()).collect();
    names.sort();
    assert_eq!(names, ["At the end", "Short"]);
    let short = rows.iter().find(|r| r.session == ONE).unwrap();
    assert_eq!(
        (short.there, short.folder.as_deref()),
        (None, Some("/home/ada/site"))
    );
    let at = short.wsl.clone().unwrap();
    assert_eq!(at.distro.as_deref(), Some("Ubuntu"));
    // In the form in which Replay asks for it.
    let end = format!("/.claude/projects/-home-ada-site/{ONE}.jsonl");
    assert!(
        at.record.starts_with('/') && at.record.ends_with(&end),
        "{at:?}"
    );

    assert!(!w.look().await);
    let path = w.record("-home-ada-site", ONE, &lines(&[wrote("Another", "x")]));
    assert!(w.look().await);
    let named =
        |rows: &[super::super::Past]| rows.iter().any(|r| r.name.as_deref() == Some("Another"));
    assert!(named(&w.list().await.rows));
    std::fs::remove_file(path).unwrap();
    assert!(w.look().await);
    assert_eq!(w.list().await.rows.len(), 1);
    std::fs::remove_dir_all(w.home.path().join(".claude")).unwrap();
    assert!(w.look().await);
    assert!(w.list().await.rows.is_empty());
}

/// What a hook told of without saying in which distribution is one row with what is found.
#[tokio::test]
async fn one_that_a_hook_told_of_is_there_once() {
    let Some(w) = Wsl::new() else { return };
    w.record("-home-ada-site", ONE, &lines(&[wrote("Found", "x")]));
    let at = InWsl {
        distro: None,
        record: format!("/home/ada/.claude/projects/-home-ada-site/{ONE}.jsonl"),
    };
    hear(&w.db, at, ONE, Some("/home/ada/site"), "SessionStart").await;
    assert_eq!(w.list().await.rows[0].name, None);
    assert!(w.look().await);
    let rows = w.list().await.rows;
    assert_eq!((rows.len(), rows[0].name.as_deref()), (1, Some("Found")));
}

#[tokio::test]
async fn it_stays_as_long_as_it_is_kept_there() {
    let Some(w) = Wsl::new() else { return };
    let path = w.record("-home-ada-site", ONE, &lines(&[wrote("Old", "x")]));
    let old = std::time::SystemTime::now() - Duration::from_secs(60 * 24 * 3600);
    let file = std::fs::File::options().write(true).open(path).unwrap();
    file.set_modified(old).unwrap();
    let set = "{ \"cleanupPeriodDays\": 90 }";
    std::fs::write(w.home.path().join(".claude/settings.json"), set).unwrap();
    assert!(w.look().await);
    assert_eq!(w.list().await.rows.len(), 1);
    assert!(!w.look().await);
}

#[test]
fn only_a_record_is_a_line_of_the_list() {
    let of = |l: &str| found_in("wsl:U", "/h/.claude/projects", l).map(|(f, _)| f.path);
    let ok = format!("12 1767000000 ./-home-ada-site/{ONE}.jsonl");
    assert_eq!(
        of(&ok),
        Some(format!("/h/.claude/projects/-home-ada-site/{ONE}.jsonl"))
    );
    for bad in [
        "",
        "x",
        "12 x ./a/b.jsonl",
        "12 1 /a/b.jsonl",
        "12 1 ./b.jsonl",
        "12 1 ./../b.jsonl",
        "12 1 ./a/b/c.jsonl",
        "12 1 ./a/agent-1.jsonl",
        "12 1 ./a\u{7}/b.jsonl",
        "12 9223372036854775807 ./a/b.jsonl",
    ] {
        assert_eq!(of(bad), None, "{bad}");
    }
}

#[cfg(unix)]
#[tokio::test]
async fn the_program_gives_out_nothing_else() {
    use std::os::unix::fs::symlink;
    let w = Wsl::new().unwrap();
    let root = w.home.path().join(".claude/projects");
    w.record("-a", ONE, "{}\n");
    std::fs::write(w.home.path().join("secret.jsonl"), "secret").unwrap();
    std::fs::create_dir(w.home.path().join("away")).unwrap();
    std::fs::write(w.home.path().join("away/x.jsonl"), "secret").unwrap();
    symlink(w.home.path().join("secret.jsonl"), root.join("-a/l.jsonl")).unwrap();
    symlink(w.home.path().join("away"), root.join("-l")).unwrap();
    let mut inside = Inside::start(&w.way, "Ubuntu").unwrap();
    let limit = Duration::from_secs(20);
    while inside.line(limit).await.unwrap().unwrap() != "." {}
    for path in [
        "./-a/l.jsonl",
        "./-l/x.jsonl",
        "./-a/../../../secret.jsonl",
        "../../secret.jsonl",
        "./../secret.jsonl",
        "/etc/passwd",
        "./-a/none.jsonl",
        "",
    ] {
        inside
            .to
            .write_all(format!("{path}\n").as_bytes())
            .await
            .unwrap();
        assert_eq!(inside.line(limit).await.unwrap().unwrap(), "0 0", "{path}");
    }
    inside
        .to
        .write_all(format!("./-a/{ONE}.jsonl\n").as_bytes())
        .await
        .unwrap();
    assert_eq!(inside.line(limit).await.unwrap().unwrap(), "3 0");
}

#[tokio::test]
#[ignore = "measures"]
async fn measured() {
    let w = Wsl::new().unwrap();
    let filler = json!({ "type": "attachment", "x": "y".repeat(2_000) }).to_string() + "\n";
    let text = lines(&[wrote("A first message", "x")]) + &filler.repeat(400);
    for i in 0..2_000 {
        let id = format!("{i:08}-2222-4333-8444-555555555555");
        w.record(&format!("-home-ada-{}", i % 60), &id, &text);
    }
    for round in ["first time", "again"] {
        let began = std::time::Instant::now();
        w.look().await;
        println!("2,000 in WSL, {round}: {:?}", began.elapsed());
    }
}
