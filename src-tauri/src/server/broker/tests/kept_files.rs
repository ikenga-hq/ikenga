//! What becomes of the files of somebody who left (`access::kept_files`),
//! through the whole broker router, in the town of `handover`: Ned is the
//! owner of the server, and Tobi, whose "site" Nkem reads, has left.

use super::handover::Left;
use super::people::Town;
use super::*;

use crate::access::share::now_ms;

const DAY: i64 = 86_400_000;

impl Left {
    async fn files(&self, what: &str, more: Value) -> Value {
        let mut args = Town::who(self.t.tobi);
        for (k, v) in more.as_object().unwrap() {
            args[k] = v.clone();
        }
        let cmd = format!("access_people_files{what}");
        self.t.call(&self.ned, &cmd, args).await
    }

    async fn seen(&self) -> Value {
        let got = self.files("", json!({})).await;
        assert_eq!(got["ok"], true, "{got}");
        got["data"].clone()
    }

    async fn later(&self, days: i64) {
        let ms = days * DAY;
        self.t
            .sql(&format!(
                "UPDATE ended_access SET ended_at = ended_at - {ms}; \
                 UPDATE kept_files SET ask_at = ask_at - {ms}"
            ))
            .await;
    }

    async fn deleted(&self) -> Value {
        let deadline = std::time::Instant::now() + Duration::from_secs(20);
        loop {
            let seen = self.seen().await;
            if seen["deletedAt"].is_i64() {
                return seen;
            }
            assert!(std::time::Instant::now() < deadline, "{seen}");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    fn asides(&self) -> usize {
        let dir = self.t.root.operator_dir().join("removing");
        std::fs::read_dir(dir).map_or(0, |all| all.count())
    }
}

fn why(got: &Value) -> &str {
    assert_eq!(got["ok"], false, "{got}");
    got["error"].as_str().unwrap()
}

#[tokio::test]
async fn the_files_are_kept_and_the_owner_is_asked_once_after_30_days() {
    let l = Left::new().await;
    l.t.put("diary.txt", "12345");
    let seen = l.seen().await;
    assert_eq!(seen["due"], false);
    let ended = seen["endedAt"].as_i64().unwrap();
    assert_eq!(seen["askAt"], ended + 30 * DAY);
    assert_eq!(seen["deleteFrom"], ended + 30 * DAY);
    assert_eq!(
        seen["there"]["projects"],
        json!({ "files": 2, "bytes": 25 })
    );
    assert_eq!(seen["there"]["outside"], json!({ "files": 1, "bytes": 5 }));
    assert_eq!(seen["there"]["elsewhere"], 0);
    assert!(!seen.to_string().contains("diary"), "{seen}");

    // Nobody is asked before it is time.
    let told = |l: &Left| l.asked(l.t.ned, "notifications_record_access").len();
    l.says("notifications_record_access", json!({}));
    l.t.people.ask_about_files().await.unwrap();
    assert_eq!(told(&l), 0);
    let before = l.t.person(&l.ned, "tobi").await["leaving"].clone();

    l.later(30).await;
    assert_eq!(l.seen().await["due"], true);
    let now = l.t.person(&l.ned, "tobi").await["leaving"].clone();
    for part in ["total", "left"] {
        assert_eq!(
            now[part].as_i64().unwrap(),
            before[part].as_i64().unwrap() + 1
        );
    }
    l.t.people.ask_about_files().await.unwrap();
    l.t.people.ask_about_files().await.unwrap();
    let asked = l.asked(l.t.ned, "notifications_record_access");
    assert_eq!(asked.len(), 1, "{asked:?}");
    assert_eq!(asked[0]["title"], "Decide what happens to tobi’s files");
    // And nothing happens to them without an answer.
    l.later(400).await;
    l.t.people.finish_files().await.unwrap();
    assert!(l.t.root.principal_home(l.t.tobi).join("diary.txt").exists());

    // Kept longer: asked again then, or not at all.
    let kept = l.files("_keep", json!({ "days": 90 })).await;
    let day = |v: &Value| (v["data"]["askAt"].as_i64().unwrap() - 90 * DAY - now_ms()).abs();
    assert!(day(&kept) < 60_000, "{kept}");
    assert_eq!(kept["data"]["due"], false);
    assert_eq!(kept["data"]["keptBy"], "ned");
    assert_eq!(l.t.person(&l.ned, "tobi").await["leaving"], before);
    l.later(91).await;
    l.t.people.ask_about_files().await.unwrap();
    assert_eq!(told(&l), 2);
    let kept = l.files("_keep", json!({ "days": null })).await;
    assert_eq!(kept["data"]["askAt"], Value::Null, "{kept}");
    l.later(400).await;
    assert_eq!(l.seen().await["due"], false);
    for days in [json!({}), json!({ "days": 7 }), json!({ "days": "30" })] {
        assert!(why(&l.files("_keep", days).await).starts_with("invalid_request"));
    }
    let kind = "SELECT COUNT(*) FROM audit_events WHERE kind = 'person.files_kept'";
    assert_eq!(l.t.count(kind).await, 2);
}

#[tokio::test]
async fn in_the_first_30_days_a_choice_counts_from_the_ending() {
    let l = Left::new().await;
    l.later(10).await;
    let ended = l.seen().await["endedAt"].as_i64().unwrap();
    for days in [90, 30] {
        let kept = l.files("_keep", json!({ "days": days })).await;
        assert_eq!(kept["data"]["askAt"], ended + days * DAY, "{kept}");
    }
}

#[tokio::test]
async fn they_are_deleted_on_the_owners_word_alone_and_once_every_project_is_decided_on() {
    let l = Left::new().await;
    let home = l.t.root.principal_home(l.t.tobi);
    let site = format!("{}/site", l.t.tobi);
    l.t.put("diary.txt", "12345");
    l.t.sql(&format!(
        "INSERT INTO file_links (link_id, token_sha256, owner_principal_id, path, name, \
           preview_kind, mime, size_at_create, created_at, created_via, paused_at) VALUES \
           ('{}', randomblob(32), '{}', '/h/r.pdf', 'r.pdf', 'pdf', 'application/pdf', 1, 1, \
            'session', 2)",
        PrincipalId::new_v7(),
        l.t.tobi,
    ))
    .await;
    assert!(why(&l.files("_delete", json!({})).await).contains("30 days"));
    l.later(31).await;
    assert!(why(&l.files("_delete", json!({})).await).contains("each of their projects"));
    let kept = l.ask(&l.ned, "_keep", json!({})).await;
    assert_eq!(kept["ok"], true, "{kept}");
    // One more turned up since.
    let projects = json!([
        { "id": "site", "name": "Client website", "root": home.join("site") },
        { "id": "shop", "name": "Shop", "root": home.join("shop") },
    ]);
    l.says("handover_projects", json!({ "projects": projects }));
    assert!(why(&l.files("_delete", json!({})).await).contains("each of their projects"));
    let one = json!([{ "id": "site", "name": "Client website", "root": home.join("site") }]);
    l.says("handover_projects", json!({ "projects": one }));
    assert!(home.join("diary.txt").exists());
    assert_eq!(l.members(&site).await, 1);

    let gone = l.files("_delete", json!({})).await;
    assert_eq!(gone["ok"], true, "{gone}");
    let gone = l.deleted().await;
    assert_eq!(gone["there"], Value::Null);
    assert!(gone["gone"]["files"].as_i64().unwrap() >= 3, "{gone}");
    assert_eq!(gone["deletedBy"], "ned");
    assert_eq!(gone["problem"], Value::Null);
    assert_eq!(gone["due"], false);
    assert_eq!(std::fs::read_dir(&home).unwrap().count(), 0);
    assert_eq!(l.asides(), 0);

    // Whoever read the project doesn't, and the link is over.
    assert_eq!(l.members(&site).await, 0);
    let ended = "SELECT COUNT(*) FROM file_links WHERE revoked_reason = 'admin'";
    assert_eq!(l.t.count(ended).await, 1);
    let (_, read) = l.t.in_site(&l.nkem, "fs_read", json!({})).await;
    assert_ne!(read["ok"], true, "{read}");
    // The account stays, and so does what was decided.
    assert_eq!(l.t.person(&l.ned, "tobi").await["filesDeleted"], true);
    assert_eq!(l.t.count("SELECT COUNT(*) FROM accounts").await, 3);
    l.t.launcher.seen.lock().unwrap().clear();
    let list = l.ask(&l.ned, "", json!({})).await;
    assert_eq!(list["data"]["projects"][0]["state"], "kept", "{list}");
    assert_eq!(list["data"]["known"], true);
    assert!(l.asked(l.t.tobi, "handover_projects").is_empty());
    // Too late for any of it.
    for got in [
        l.start(l.t.ned).await,
        l.ask(&l.ned, "_keep", json!({ "keep": false })).await,
        l.files("_keep", json!({ "days": 30 })).await,
    ] {
        assert!(why(&got).contains("were deleted"), "{got}");
    }
    for (kind, n) in [
        ("person.files_deleted", 1),
        ("link.revoked", 1),
        ("member.removed", 1),
    ] {
        let sql = format!("SELECT COUNT(*) FROM audit_events WHERE kind = '{kind}'");
        assert_eq!(l.t.count(&sql).await, n, "{kind}");
    }

    let back = l.t.restore(&l.ned, "a made-up new one").await;
    assert_eq!(back["ok"], true, "{back}");
    assert_eq!(l.t.count("SELECT COUNT(*) FROM kept_files").await, 0);
}

#[tokio::test]
async fn what_was_cut_short_goes_on_and_nobody_comes_back_into_it() {
    let l = Left::new().await;
    let home = l.t.root.principal_home(l.t.tobi);
    l.later(31).await;
    l.ask(&l.ned, "_keep", json!({})).await;
    l.t.reaper.fails.store(true, Ordering::SeqCst);
    let stuck = l.files("_delete", json!({})).await;
    assert_eq!(stuck["ok"], true, "{stuck}");
    assert!(stuck["data"]["deletingAt"].is_i64());
    assert_eq!(stuck["data"]["deletedAt"], Value::Null);
    assert!(stuck["data"]["problem"]
        .as_str()
        .unwrap()
        .contains("stopped"));
    assert!(home.join("site/index.html").exists());
    let back = l.t.restore(&l.ned, "a made-up new one").await;
    assert!(why(&back).contains("still being deleted"), "{back}");
    let left = l.t.person(&l.ned, "tobi").await["leaving"]["left"].clone();

    // The next start of the server, or "Try again".
    l.t.reaper.fails.store(false, Ordering::SeqCst);
    l.t.people.finish_files().await.unwrap();
    let seen = l.seen().await;
    assert!(seen["deletedAt"].is_i64(), "{seen}");
    assert_eq!(seen["problem"], Value::Null);
    assert!(!home.join("site").exists());
    assert_eq!(l.asides(), 0);
    let now = l.t.person(&l.ned, "tobi").await["leaving"]["left"].clone();
    assert_eq!(now.as_i64().unwrap() + 1, left.as_i64().unwrap());
    // Asked again, it is one deletion.
    assert_eq!(l.files("_delete", json!({})).await["ok"], true);
    let kind = "SELECT COUNT(*) FROM audit_events WHERE kind = 'person.files_deleted'";
    assert_eq!(l.t.count(kind).await, 1);
}
