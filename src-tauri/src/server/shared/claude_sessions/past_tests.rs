use super::*;
use serde_json::{json, Value};

pub(super) const ONE: &str = "11111111-2222-4333-8444-555555555555";
pub(super) const TWO: &str = "22222222-2222-4333-8444-555555555555";
const TRUE_ONE: &str = include_str!("../testdata/claude-record.jsonl");

pub(super) fn lines(all: &[Value]) -> String {
    all.iter().map(|v| format!("{v}\n")).collect()
}

pub(super) fn wrote(text: &str, at: &str) -> Value {
    json!({ "type": "user", "timestamp": at, "cwd": "/home/ada/site", "message": { "content": text } })
}

struct Home {
    tmp: tempfile::TempDir,
    db: PaDb,
}

impl Home {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let db = PaDb::new(tmp.path().join("ikenga.db"));
        let h = Home { tmp, db };
        std::fs::create_dir_all(h.root()).unwrap();
        h
    }

    fn root(&self) -> PathBuf {
        self.tmp.path().join(".claude/projects")
    }

    /// `age`: how many minutes ago it was last written to.
    fn record(&self, dir: &str, session: &str, text: &str, age: u64) -> PathBuf {
        let path = self.root().join(dir).join(format!("{session}.jsonl"));
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, text).unwrap();
        let at = std::time::SystemTime::now() - std::time::Duration::from_secs(age * 60);
        let file = std::fs::File::options().write(true).open(&path).unwrap();
        file.set_modified(at).unwrap();
        path
    }

    async fn all(&self) -> Page {
        page(&self.db, &self.root(), Some(self.tmp.path()), None, 0)
            .await
            .unwrap()
    }

    async fn names(&self) -> Vec<String> {
        let page = self.all().await;
        page.rows
            .into_iter()
            .map(|r| r.name.unwrap_or_default())
            .collect()
    }

    async fn sql(&self, sql: &str) {
        let pool = self.db.ensure_pool().await.unwrap();
        sqlx::query(sql).execute(&pool).await.unwrap();
    }
}

#[test]
fn the_edges_say_what_it_was() {
    let of = |all: &[Value]| {
        let text = lines(all);
        edges(text.as_bytes(), text.as_bytes(), "-home-ada-site")
    };
    let (first, last) = ("2026-12-29T10:00:00.000Z", "2026-12-29T11:30:00.000Z");
    let begun = [
        json!({ "type": "file-history-snapshot" }),
        json!({ "type": "user", "isMeta": true, "timestamp": first, "cwd": "/home/ada",
            "message": { "content": "Caveat: not what the person wrote" } }),
        json!({ "type": "user", "cwd": "/home/ada/site", "timestamp": first, "message":
            { "content": "<command-name>/model</command-name><command-args>opus</command-args>" } }),
        json!({ "type": "user", "isSidechain": true, "message": { "content": "of an agent" } }),
        wrote("\n  Tighten the copy\nand keep both sections", first),
        json!({ "type": "assistant", "timestamp": last, "cwd": "/home/ada/site/apps",
            "message": { "model": "claude-one", "content": [{ "type": "text", "text": "Done" }] } }),
        json!({ "type": "cost-state", "totalCostUSD": 1.12 }),
    ];
    assert_eq!(
        of(&begun),
        Edges {
            name: Some("Tighten the copy".into()),
            // Where it was started, not where it was before or went to.
            folder: Some("/home/ada/site".into()),
            model: Some("claude-one".into()),
            cost: Some(1.12),
            began: Some(first.into()),
            ended: Some(last.into()),
        }
    );
    let named = |more: Value| of(&[&begun[..], &[more]].concat()).name.unwrap();
    assert_eq!(
        named(json!({ "type": "ai-title", "aiTitle": "Landing page" })),
        "Landing page"
    );
    let both = json!({ "type": "custom-title", "customTitle": "Mine", "aiTitle": "Its" });
    assert_eq!(named(both), "Mine");
    assert_eq!(of(&begun[..3]).name.as_deref(), Some("/model opus"));
    let prompt = json!({ "type": "last-prompt", "lastPrompt": "the end" });
    assert_eq!(of(&[prompt]).name.as_deref(), Some("the end"));
    assert_eq!(
        of(&[json!(1), json!("x"), json!({ "cwd": 1 })]),
        Edges::default()
    );
    // Half a line, and what isn't text.
    let half = b"\xff\xfe{\n{\"cwd\": \"/ho";
    assert_eq!(edges(half, half, "x"), Edges::default());
    let long = named(json!({ "customTitle": "ü".repeat(5_000) }));
    assert_eq!(long.chars().count(), NAME);
}

#[tokio::test]
async fn newest_first_with_what_isnt_a_session_left_out() {
    let h = Home::new();
    let at = "2026-12-29T10:00:00.000Z";
    h.record("-home-ada-site", ONE, TRUE_ONE, 5);
    h.record("-home-ada-shop", TWO, &lines(&[wrote("Newer", at)]), 1);
    let nothing = lines(&[json!({ "type": "mode" })]);
    h.record(
        "-home-ada-shop",
        "33333333-2222-4333-8444-555555555555",
        &nothing,
        1,
    );
    h.record(
        "-home-ada-shop",
        "agent-a1b2",
        &lines(&[wrote("Of an agent", at)]),
        1,
    );
    let own = format!("{ONE}/subagents");
    h.record(
        &format!("-home-ada-site/{own}"),
        "agent-a1",
        &lines(&[wrote("Too", at)]),
        1,
    );
    std::fs::write(h.root().join("-home-ada-shop/notes.txt"), "x").unwrap();
    let page = h.all().await;
    let told: Vec<_> = page
        .rows
        .iter()
        .map(|r| (r.name.as_deref(), &*r.session))
        .collect();
    assert_eq!(told, [(Some("Newer"), TWO), (Some("Make a page"), ONE)]);
    assert_eq!(
        (page.next, page.total, page.kept_days, page.restarted),
        (3, 3, 30, false)
    );
    let one = &page.rows[1];
    assert_eq!(one.folder.as_deref(), Some("/home/ada/site"));
    assert_eq!((one.there, one.away, &one.wsl), (Some(false), false, &None));
    assert!(one.began < one.ended);
}

/// What was read is kept, until the record is another. And the row goes with it.
#[tokio::test]
async fn a_record_is_read_once() {
    let h = Home::new();
    let at = "2026-12-29T10:00:00.000Z";
    let path = h.record("-home-ada-site", ONE, &lines(&[wrote("First", at)]), 9);
    assert_eq!(h.names().await, ["First"]);
    h.sql("UPDATE past_sessions SET name = 'As kept'").await;
    assert_eq!(h.names().await, ["As kept"]);
    let more = lines(&[wrote("First", at), json!({ "customTitle": "Named" })]);
    h.record("-home-ada-site", ONE, &more, 9);
    assert_eq!(h.names().await, ["Named"]);
    // Read by a version that read it otherwise.
    h.sql("UPDATE past_sessions SET name = 'Old', version = 0")
        .await;
    assert_eq!(h.names().await, ["Named"]);
    std::fs::remove_file(path).unwrap();
    assert!(h.names().await.is_empty());
    assert!(kept(&h.db.ensure_pool().await.unwrap())
        .await
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn it_comes_in_pieces_of_one_list() {
    let h = Home::new();
    let of = |i: usize| format!("{i:08}-2222-4333-8444-555555555555");
    for i in 0..450 {
        h.record(
            "-home-ada-site",
            &of(i),
            &lines(&[wrote(&format!("n {i}"), "x")]),
            i as u64 + 1,
        );
    }
    let first = h.all().await;
    assert_eq!((first.rows.len(), first.next, first.total), (200, 200, 450));
    // One that comes meanwhile isn't in this list, so nothing is there twice or missing.
    h.record("-home-ada-site", ONE, &lines(&[wrote("new", "x")]), 0);
    let root = h.root();
    let next = |list, from| page(&h.db, &root, None, Some(list), from);
    let second = next(first.list, first.next).await.unwrap();
    let third = next(first.list, second.next).await.unwrap();
    let all: Vec<_> = [first, second, third]
        .into_iter()
        .flat_map(|p| p.rows)
        .collect();
    let names: Vec<_> = all.iter().map(|r| r.name.clone().unwrap()).collect();
    assert_eq!(
        names,
        (0..450).map(|i| format!("n {i}")).collect::<Vec<_>>()
    );
    let anew = next(u64::MAX, 200).await.unwrap();
    assert_eq!((anew.restarted, anew.total), (true, 451));
    assert_eq!(anew.rows[0].name.as_deref(), Some("new"));
    assert!(next(anew.list, usize::MAX).await.unwrap().rows.is_empty());
}

/// Ikenga's own conversation is in the list as that, and one that was deleted stays so.
#[tokio::test]
async fn a_conversations_record_is_no_row_of_its_own() {
    let h = Home::new();
    let text = lines(&[wrote("x", "2026-12-29T10:00:00.000Z")]);
    h.record("-home-ada-site", ONE, &text, 60);
    h.record("-home-ada-site", TWO, &text, 60);
    assert_eq!(h.names().await.len(), 2);
    h.sql(&format!(
        "INSERT INTO chi_cache (run_id, engine_id, external_id, owner, session_mode) \
         VALUES ('r', 'claude-code', '{ONE}', 'user', 'live')"
    ))
    .await;
    let left = h.all().await.rows;
    assert_eq!(left.iter().map(|r| &*r.session).collect::<Vec<_>>(), [TWO]);
    let deleted = h.tmp.path().join("deleted-claude-sessions");
    std::fs::write(&deleted, format!("{TWO} {}\n", now_ms())).unwrap();
    assert!(h.all().await.rows.is_empty());
    // Somebody went on with it since.
    std::fs::write(
        &deleted,
        format!("{TWO} {}\n", now_ms() - 3 * 60 * 60 * 1000),
    )
    .unwrap();
    assert_eq!(h.all().await.rows.len(), 1);
}

#[tokio::test]
async fn the_higher_cost_counts() {
    let h = Home::new();
    let cost = json!({ "type": "cost-state", "totalCostUSD": 0.5 });
    h.record("-home-ada-site", ONE, &lines(&[wrote("x", "y"), cost]), 1);
    assert_eq!(h.all().await.rows[0].cost, Some(0.5));
    h.sql(&format!(
        "INSERT INTO session_costs VALUES ('{ONE}', 1.12, {})",
        now_ms()
    ))
    .await;
    assert_eq!(h.all().await.rows[0].cost, Some(1.12));
}

#[tokio::test]
async fn a_hook_in_wsl_puts_a_session_in_the_list() {
    let h = Home::new();
    let record = format!("/home/ada/.claude/projects/-home-ada-site/{ONE}.jsonl");
    let at = |distro: Option<&str>, record: &str| InWsl {
        distro: distro.map(Into::into),
        record: record.into(),
    };
    let ubuntu = at(Some("Ubuntu"), &record);
    for (at, session) in [
        (at(Some("Ubuntu"), "/etc/passwd"), ONE),
        (at(Some("-x"), &record), ONE),
        (ubuntu.clone(), TWO),
        (ubuntu.clone(), "../x"),
    ] {
        hear(&h.db, at, session, None, "SessionStart").await;
    }
    assert!(h.all().await.rows.is_empty());
    hear(
        &h.db,
        ubuntu.clone(),
        ONE,
        Some("/home/ada/site"),
        "SessionStart",
    )
    .await;
    let began = h.all().await.rows.remove(0);
    assert_eq!(began.wsl, Some(ubuntu.clone()));
    assert_eq!((began.there, began.away, began.name), (None, false, None));
    assert_eq!(began.folder.as_deref(), Some("/home/ada/site"));
    assert!(began.began.is_some());
    hear(
        &h.db,
        ubuntu.clone(),
        ONE,
        Some("/home/ada/site/apps"),
        "SessionEnd",
    )
    .await;
    let ended = h.all().await.rows.remove(0);
    assert_eq!((&ended.began, &ended.folder), (&began.began, &began.folder));
    assert!(ended.ended >= began.ended);
    // Claude has dropped the record by then, and nobody looks.
    h.sql(&format!(
        "UPDATE past_sessions SET until = {}",
        now_ms() - 1
    ))
    .await;
    assert!(h.all().await.rows.is_empty());
}

#[cfg(unix)]
#[tokio::test]
async fn no_link_is_followed() {
    use std::os::unix::fs::symlink;
    let h = Home::new();
    let away = tempfile::tempdir().unwrap();
    let text = lines(&[wrote("elsewhere", "x")]);
    let file = format!("{ONE}.jsonl");
    std::fs::write(away.path().join(&file), &text).unwrap();
    std::fs::create_dir(h.root().join("-a")).unwrap();
    symlink(away.path().join(&file), h.root().join("-a").join(&file)).unwrap();
    symlink(away.path(), h.root().join("-b")).unwrap();
    assert!(h.all().await.rows.is_empty());
    assert!(std::process::Command::new("mkfifo")
        .arg(h.root().join("-a").join(format!("{TWO}.jsonl")))
        .status()
        .unwrap()
        .success());
    assert!(h.all().await.rows.is_empty());
}

#[tokio::test]
async fn when_a_record_was_last_written_to() {
    let h = Home::new();
    h.record("-home-ada-site", ONE, &lines(&[wrote("x", "y")]), 5);
    let listed = h.all().await.rows[0].touched.unwrap();
    let age = now_ms() - listed;
    assert!((4 * 60_000..7 * 60_000).contains(&age), "{age}");
    // Somebody writes to it after it was listed.
    h.record(
        "-home-ada-site",
        ONE,
        &lines(&[wrote("x", "y"), wrote("z", "y")]),
        0,
    );
    let now = touched(&h.db, &h.root(), ONE, None).await.unwrap().unwrap();
    assert!(now > listed && now_ms() - now < 60_000);
    assert_eq!(touched(&h.db, &h.root(), TWO, None).await, Ok(None));
    assert!(touched(&h.db, &h.root(), "../x", None).await.is_err());
    let at = InWsl {
        distro: Some("Ubuntu".into()),
        record: format!("/home/ada/.claude/projects/-home-ada-site/{ONE}.jsonl"),
    };
    assert_eq!(
        touched(&h.db, &h.root(), ONE, Some(at.clone())).await,
        Ok(None)
    );
    hear(&h.db, at.clone(), ONE, None, "SessionStart").await;
    let heard = touched(&h.db, &h.root(), ONE, Some(at))
        .await
        .unwrap()
        .unwrap();
    assert!(now_ms() - heard < 60_000);
}

/// `cargo test --release past::tests::measured -- --ignored --nocapture`
#[tokio::test]
#[ignore = "measures"]
async fn measured() {
    let h = Home::new();
    let filler = json!({ "type": "attachment", "x": "y".repeat(2_000) }).to_string() + "\n";
    let text = lines(&[wrote("A first message", "2026-12-29T10:00:00.000Z")]) + &filler.repeat(400);
    for i in 0..5_000 {
        let id = format!("{i:08}-2222-4333-8444-555555555555");
        h.record(&format!("-home-ada-{}", i % 60), &id, &text, i as u64);
    }
    for round in ["first time", "again"] {
        let began = std::time::Instant::now();
        let mut p = h.all().await;
        let first = began.elapsed();
        while p.next < p.total {
            p = page(&h.db, &h.root(), None, Some(p.list), p.next)
                .await
                .unwrap();
        }
        println!("{round}: first piece {first:?}, all {:?}", began.elapsed());
    }
}
