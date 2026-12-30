//! Giving the project of somebody who left to somebody else
//! (`access::handover`), through the whole broker router. As in `people`:
//! Ned is the owner of the server, Tobi shares "site" with Nkem, and Tobi has
//! left. The files are really copied; what the two people's own parts of the
//! server say is made up. `server/tests/broker_t1.rs` does it with real ones.

use std::path::{Path, PathBuf};

use super::people::Town;
use super::*;

pub(super) struct Left {
    pub(super) t: Town,
    pub(super) ned: String,
    pub(super) nkem: String,
    site: PathBuf,
}

impl Left {
    pub(super) async fn new() -> Self {
        let t = Town::new().await;
        let ned = login_cookie(&t.app, "ned").await;
        let nkem = login_cookie(&t.app, "nkem").await;
        let page = t.put("site/index.html", "<h1>hello</h1>");
        t.put("site/.env", "KEY=made-up");
        let site = page.parent().unwrap().canonicalize().unwrap();
        let me = Self { t, ned, nkem, site };
        let projects =
            json!([{ "id": "site", "name": "Client website", "root": me.site.clone() }]);
        me.says("handover_projects", json!({ "projects": projects }));
        me.says(
            "share_project_info",
            json!({ "name": "Client website", "root": me.site.clone() }),
        );
        let data = me.t.root.principal_data(me.t.tobi);
        std::fs::create_dir_all(&data).unwrap();
        me.says(
            "handover_export",
            json!({
                "project": { "id": "site", "display_name": "Client website" },
                "root": me.site.clone(), "data": data.canonicalize().unwrap(),
                "conversations": [], "deleted": [],
            }),
        );
        me.says(
            "handover_import",
            json!({ "projectId": "site-2", "goingOn": 3, "readOnly": 1 }),
        );
        let done = me.t.end(&me.ned).await;
        assert_eq!(done["ok"], true, "{done}");
        me
    }

    pub(super) fn says(&self, cmd: &str, data: Value) {
        let mut answers = self.t.launcher.answers.lock().unwrap();
        answers.insert(cmd.into(), json!({ "ok": true, "data": data }));
    }

    pub(super) async fn ask(&self, cookie: &str, what: &str, more: Value) -> Value {
        let mut args = json!({ "principalId": self.t.tobi.to_string(), "projectId": "site" });
        for (k, v) in more.as_object().unwrap() {
            args[k] = v.clone();
        }
        let cmd = format!("access_people_handover{what}");
        self.t.call(cookie, &cmd, args).await
    }

    pub(super) async fn start(&self, to: PrincipalId) -> Value {
        self.ask(&self.ned, "_start", json!({ "to": to.to_string() }))
            .await
    }

    /// The project on the list, once nothing is being copied any more.
    async fn settled(&self) -> Value {
        let deadline = std::time::Instant::now() + Duration::from_secs(20);
        loop {
            let seen = self.ask(&self.ned, "", json!({})).await;
            assert_eq!(seen["ok"], true, "{seen}");
            let p = seen["data"]["projects"][0].clone();
            if p["state"] != "copying" {
                return p;
            }
            assert!(std::time::Instant::now() < deadline, "{p}");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    async fn offers(&self, cookie: &str) -> Value {
        let got = self.t.call(cookie, "access_people_offers", json!({})).await;
        assert_eq!(got["ok"], true, "{got}");
        got["data"]["offers"].clone()
    }

    async fn answer(&self, cookie: &str, id: &Value, take: bool) -> Value {
        let args = json!({ "id": id, "take": take });
        self.t.call(cookie, "access_people_offer_answer", args).await
    }

    pub(super) fn asked(&self, who: PrincipalId, cmd: &str) -> Vec<Value> {
        let seen = self.t.launcher.seen.lock().unwrap();
        let of = seen.iter().filter(|s| s.principal == who);
        of.flat_map(|s| s.requests.lock().unwrap().clone())
            .filter_map(|(_, _, body)| serde_json::from_str::<Value>(&body).ok())
            .filter(|v| v["cmd"] == cmd)
            .map(|v| v["args"].clone())
            .collect()
    }

    fn parcels(&self, who: PrincipalId) -> Vec<String> {
        hidden(&self.t.root.principal_home(who))
    }

    /// The project is theirs before the folder it came in is gone.
    async fn unpacked(&self, who: PrincipalId) {
        let deadline = std::time::Instant::now() + Duration::from_secs(20);
        while !self.parcels(who).is_empty() {
            assert!(std::time::Instant::now() < deadline, "{:?}", self.parcels(who));
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    pub(super) async fn members(&self, key: &str) -> i64 {
        let sql = format!(
            "SELECT COUNT(*) FROM project_members WHERE project_key = '{key}' \
               AND removed_at IS NULL"
        );
        self.t.count(&sql).await
    }
}

fn hidden(home: &Path) -> Vec<String> {
    let all = std::fs::read_dir(home).unwrap();
    all.map(|e| e.unwrap().file_name().into_string().unwrap())
        .filter(|n| n.starts_with(".ikenga-handover-"))
        .collect()
}

#[tokio::test]
async fn a_project_goes_to_the_owner_and_everybody_keeps_what_they_had() {
    let l = Left::new().await;
    let (tobi, ned) = (l.t.tobi, l.t.ned);
    let list = l.ask(&l.ned, "", json!({})).await["data"].clone();
    assert_eq!(list["known"], true);
    let p = &list["projects"][0];
    assert_eq!((&p["state"], &p["to"]), (&json!("open"), &Value::Null));
    assert_eq!(p["people"][0]["username"], "nkem");
    let names: Vec<_> = list["candidates"].as_array().unwrap().iter().collect();
    assert!(names.iter().all(|c| c["username"] != "tobi"), "{names:?}");
    assert_eq!(names.len(), 2);
    assert_eq!(l.t.person(&l.ned, "tobi").await["leaving"]["left"], 7);

    let look = l.ask(&l.ned, "_look", json!({})).await["data"].clone();
    assert_eq!((&look["files"], &look["keyFiles"]), (&json!(2), &json!([".env"])));

    let started = l.start(ned).await;
    assert_eq!(started["ok"], true, "{started}");
    let done = l.settled().await;
    assert_eq!(done["state"], "done", "{done}");
    assert_eq!((&done["goingOn"], &done["readOnly"]), (&json!(3), &json!(1)));
    let put = l.asked(ned, "handover_import");
    let home = l.t.root.principal_home(ned).canonicalize().unwrap();
    assert_eq!(put.len(), 1);
    assert_eq!(put[0]["root"], json!(home.join("site")));
    assert_eq!(put[0]["from"], tobi.to_string());
    l.unpacked(ned).await;
    assert!(l.site.join("index.html").exists(), "the original stays");

    // The teammate has it under its new name, with what they could do.
    assert_eq!(l.members(&format!("{tobi}/site")).await, 0);
    assert_eq!(l.members(&format!("{ned}/site-2")).await, 1);
    let shared = format!(
        "SELECT COUNT(*) FROM shared_projects WHERE project_key = '{ned}/site-2' \
           AND owner_principal_id = '{ned}' AND project_id = 'site-2'"
    );
    assert_eq!(l.t.count(&shared).await, 1);
    // A page that is still open says the old one, and can write again.
    let (_, wrote) = l.t.in_site(&l.nkem, "fs_write", json!({ "path": "/x" })).await;
    assert_eq!(wrote["ok"], true, "{wrote}");
    assert_eq!(l.asked(ned, "fs_write").len(), 1);
    assert!(l.asked(tobi, "fs_write").is_empty());

    // The file that may hold a key is on the list of what to replace.
    let left = l.t.call(&l.ned, "access_people_leaving", Town::who(tobi)).await;
    assert!(left.to_string().contains("Client website/.env"), "{left}");
    // It is done: nothing starts it again, and a return doesn't undo it.
    assert_ne!(l.start(ned).await["ok"], true);
    let back = l.t.restore(&l.ned, "a made-up new one").await;
    assert_eq!(back["ok"], true, "{back}");
    let (_, read) = l.t.in_site(&l.nkem, "fs_list", json!({})).await;
    assert_eq!(read["ok"], true, "{read}");
    assert_eq!(l.asked(ned, "fs_list").len(), 1);
}

#[tokio::test]
async fn somebody_else_is_asked_first_and_can_say_no() {
    let l = Left::new().await;
    let nkem = l.t.nkem;
    let offered = l.start(nkem).await["data"]["projects"][0].clone();
    assert_eq!((&offered["state"], &offered["to"]["username"]), (&json!("offered"), &json!("nkem")));
    assert_eq!(l.asked(nkem, "notifications_record_access").len(), 1);
    assert!(l.asked(l.t.tobi, "handover_export").is_empty(), "nothing is copied yet");
    let offers = l.offers(&l.nkem).await;
    assert_eq!(
        (&offers[0]["name"], &offers[0]["from"], &offers[0]["offeredBy"]),
        (&json!("Client website"), &json!("tobi"), &json!("ned"))
    );
    let id = &offers[0]["id"];
    assert_eq!(l.offers(&l.ned).await, json!([]));
    assert_ne!(l.answer(&l.ned, id, true).await["ok"], true, "not theirs to answer");

    assert_eq!(l.answer(&l.nkem, id, false).await["data"]["offers"], json!([]));
    let p = l.settled().await;
    assert_eq!((&p["state"], &p["declinedBy"]), (&json!("open"), &json!("nkem")));
    assert_ne!(l.answer(&l.nkem, id, true).await["ok"], true, "too late");

    // Taken back before an answer.
    l.start(nkem).await;
    let back = l.ask(&l.ned, "_cancel", json!({})).await;
    assert_eq!(back["data"]["projects"][0]["state"], "open", "{back}");
    assert_ne!(l.answer(&l.nkem, id, true).await["ok"], true);

    l.start(nkem).await;
    assert_eq!(l.answer(&l.nkem, id, true).await["ok"], true);
    assert_eq!(l.settled().await["state"], "done");
    let offers = l.offers(&l.nkem).await;
    assert_eq!(
        (&offers[0]["state"], &offers[0]["projectId"]),
        (&json!("done"), &json!("site-2"))
    );
    // Their own project now, so there is no share of it with them.
    assert_eq!(l.members(&format!("{nkem}/site-2")).await, 0);
    let kinds = "SELECT COUNT(*) FROM audit_events WHERE kind LIKE 'ownership.%'";
    assert_eq!(l.t.count(kinds).await, 5);
}

#[tokio::test]
async fn what_goes_wrong_changes_nothing_and_says_why() {
    let l = Left::new().await;
    let (tobi, ned) = (l.t.tobi, l.t.ned);
    l.t.launcher.answers.lock().unwrap().insert(
        "handover_import".into(),
        json!({ "ok": false, "error": "conflict: a folder of that name was made meanwhile" }),
    );
    l.start(ned).await;
    let p = l.settled().await;
    assert_eq!((&p["state"], &p["to"]), (&json!("open"), &Value::Null));
    assert_eq!(p["problem"], "a folder of that name was made meanwhile");
    assert_eq!(l.members(&format!("{tobi}/site")).await, 1);
    assert!(l.parcels(ned).is_empty());
    let (_, read) = l.t.in_site(&l.nkem, "fs_list", json!({})).await;
    assert_eq!(read["ok"], true, "{read}");

    // A folder that isn't in their home is never read.
    l.says(
        "handover_export",
        json!({ "project": { "id": "site" }, "root": "/etc", "data": "/etc" }),
    );
    l.start(ned).await;
    let p = l.settled().await;
    assert_eq!(p["problem"], "its folder isn't in their home folder");

    // Kept where it is: settled, until somebody thinks again.
    let kept = l.ask(&l.ned, "_keep", json!({ "keep": true })).await;
    assert_eq!(kept["data"]["projects"][0]["state"], "kept", "{kept}");
    assert_eq!(l.t.person(&l.ned, "tobi").await["leaving"]["left"], 6);
    let open = l.ask(&l.ned, "_keep", json!({ "keep": false })).await;
    assert_eq!(open["data"]["projects"][0]["state"], "open", "{open}");

    // Only the owner of the server.
    for what in ["", "_look", "_start", "_cancel", "_keep"] {
        let got = l.ask(&l.nkem, what, json!({ "to": ned.to_string() })).await;
        assert!(got["error"].as_str().unwrap().starts_with("forbidden"), "{got}");
    }
}

#[tokio::test]
async fn an_ending_or_a_return_takes_the_offer_away() {
    let l = Left::new().await;
    l.start(l.t.nkem).await;
    let gone = l
        .t
        .call(&l.ned, "access_people_end", Town::who(l.t.nkem))
        .await;
    assert_eq!(gone["ok"], true, "{gone}");
    assert_eq!(l.settled().await["state"], "open");
    assert_ne!(l.start(l.t.nkem).await["ok"], true, "they have left");

    l.t.sql("UPDATE handovers SET state = 'copying', to_principal = from_principal")
        .await;
    let back = l.t.restore(&l.ned, "a made-up new one").await;
    assert!(back["error"].as_str().unwrap().contains("being copied"), "{back}");
    l.t.sql("UPDATE handovers SET state = 'open', to_principal = NULL")
        .await;
    let back = l.t.restore(&l.ned, "a made-up new one").await;
    assert_eq!(back["ok"], true, "{back}");
    assert_eq!(l.t.count("SELECT COUNT(*) FROM handovers").await, 1, "nkem's list is empty, tobi's gone");
}

#[tokio::test]
async fn a_restart_finishes_a_complete_copy_and_forgets_any_other() {
    let l = Left::new().await;
    let ned = l.t.ned;
    let home = l.t.root.principal_home(ned);
    let id: String = sqlx::query_scalar("SELECT id FROM handovers")
        .fetch_one(&l.t.pool)
        .await
        .unwrap();
    let parcel = home.join(format!(".ikenga-handover-{id}"));
    let half = format!("UPDATE handovers SET state = 'copying', to_principal = '{ned}'");

    std::fs::create_dir(&parcel).unwrap();
    std::fs::write(parcel.join("rows.json"), "{").unwrap();
    l.t.sql(&half).await;
    l.t.people.finish_handovers().await.unwrap();
    let p = l.settled().await;
    assert_eq!(p["state"], "open");
    assert!(p["problem"].as_str().unwrap().contains("restarted"), "{p}");
    assert!(!parcel.exists());
    assert!(l.asked(ned, "handover_import").is_empty());

    std::fs::create_dir(&parcel).unwrap();
    l.t.sql(&format!("{half}, to_root = '/made/up'")).await;
    l.t.people.finish_handovers().await.unwrap();
    assert_eq!(l.settled().await["state"], "done");
    assert_eq!(l.asked(ned, "handover_import")[0]["root"], "/made/up");
    assert!(!parcel.exists());
    assert_eq!(l.members(&format!("{ned}/site-2")).await, 1);
}
