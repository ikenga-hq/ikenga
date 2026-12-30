//! OpenAI's key for Codex and OpenRouter's for OpenCode: what differs from
//! Claude's, and that one never does for another.

use super::*;
use Provider::{Anthropic as Claude, OpenAi, OpenRouter};

/// Made up.
const OPENAI: &str = "sk-proj-MADE-UP-for-a-test-000000000000000000-ABCD";
const ROUTER: &str = "sk-or-v1-0000000000made0up0for0a0test0000000000efgh";
/// One that is for making other keys.
const ROUTERS_MANAGER: &str = "sk-or-v1-1111111111made0up0for0a0test0000000000ijkl";

/// $2 and $10 a million: an answer costs 0.2 + 2 cents.
const SOL: &str = "gpt-6.2-sol";
const SOL_ANSWER: f64 = 0.022;
/// Whatever OpenRouter says.
const ROUTED: &str = "maker/model";
const ROUTED_ANSWER: f64 = 0.0123;

const RESPONSES: &str = "/responses";
const CHAT: &str = "/chat/completions";

// ─── the stand-in's other two ───────────────────────────────────────────────

/// `None`: this is for Anthropic.
pub(super) fn answer(
    it: &Arc<Anthropic>,
    parts: &axum::http::request::Parts,
    body: &str,
) -> Option<Response> {
    let sent = parts.headers.get("authorization");
    let sent = sent.map(|v| v.to_str().unwrap().trim_start_matches("Bearer "));
    let path = parts.uri.path();
    if sent.is_none() && !path.starts_with("/api/") {
        return None;
    }
    let say = |status: u16, body: Value| {
        let r = Response::builder()
            .status(status)
            .header("content-type", "application/json")
            .header("openai-organization", "org-secret");
        Some(r.body(Body::from(body.to_string())).unwrap())
    };
    if path == "/api/v1/models" {
        assert!(sent.is_none(), "the list is for anybody");
        return say(
            200,
            json!({ "data": [
                { "id": ROUTED, "pricing": { "prompt": "0.000001", "completion": "0.00001" } },
                { "id": "openrouter/auto", "pricing": { "prompt": "-1", "completion": "-1" } },
            ]}),
        );
    }
    let router = path.starts_with("/api/");
    let good = match sent {
        Some(ROUTER | ROUTERS_MANAGER) => router,
        Some(OPENAI) => !router,
        _ => false,
    };
    if it.turned_off.load(Ordering::SeqCst) || !good {
        let message = format!("Incorrect API key {}", sent.unwrap_or_default());
        return say(401, json!({ "error": { "message": message } }));
    }
    match it.status.load(Ordering::SeqCst) {
        0 => {}
        s => {
            let message = format!("no, {}", sent.unwrap());
            return say(s, json!({ "error": { "message": message } }));
        }
    }
    match path {
        "/v1/models" => return say(200, json!({ "data": [] })),
        "/api/v1/key" => {
            let manages = sent == Some(ROUTERS_MANAGER);
            return say(200, json!({ "data": { "is_management_key": manages } }));
        }
        _ => {}
    }
    let asked: Value = serde_json::from_str(body).unwrap();
    let model = asked["model"].clone();
    // Enough for the real programs too.
    let (first, last) = match router {
        true => {
            let piece = |delta: Value| {
                json!({ "id": "gen-1", "model": model,
                    "choices": [{ "index": 0, "delta": delta }] })
            };
            let mut end = piece(json!({ "content": "" }));
            end["choices"][0]["finish_reason"] = json!("stop");
            end["usage"] = json!({ "completion_tokens": 2000, "cost": ROUTED_ANSWER });
            (
                piece(json!({ "role": "assistant", "content": "Hello" })),
                vec![end.to_string(), "[DONE]".into()],
            )
        }
        false => {
            let end = json!({ "type": "response.completed", "response": {
                "id": "resp_1", "model": model, "service_tier": "default", "output": [],
                "usage": { "input_tokens": 1000, "output_tokens": 2000,
                    "input_tokens_details": { "cached_tokens": 0, "cache_write_tokens": 0 } },
            }});
            (
                json!({ "type": "response.output_text.delta", "delta": "Hello" }),
                vec![
                    json!({ "type": "response.output_item.done", "output_index": 0, "item": {
                        "id": "msg_1", "type": "message", "role": "assistant",
                        "content": [{ "type": "output_text", "text": "Hello" }],
                    }})
                    .to_string(),
                    end.to_string(),
                ],
            )
        }
    };
    let (tx, rx) = tokio::sync::mpsc::channel::<Result<String, std::io::Error>>(1);
    let mut hold = it.hold.subscribe();
    tokio::spawn(async move {
        let _ = tx.send(Ok(format!("data: {first}\n\n"))).await;
        tokio::select! {
            _ = hold.wait_for(|h| !*h) => {}
            _ = tx.closed() => return,
        }
        for e in last {
            let _ = tx.send(Ok(format!("data: {e}\n\n"))).await;
        }
    });
    let body = futures_util::stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|piece| (piece, rx))
    });
    let r = Response::builder().header("content-type", "text/event-stream");
    Some(r.body(Body::from_stream(body)).unwrap())
}

// ─── a server that shares all three ─────────────────────────────────────────

fn everyone() -> Value {
    json!({ "kind": "everyone" })
}

impl Server {
    async fn share_of(&self, of: Provider, wanted: Value) -> Value {
        let key = match of {
            Claude => KEY,
            OpenAi => OPENAI,
            OpenRouter => ROUTER,
        };
        let args = json!({ "provider": of, "name": of.name(), "key": key, "use": wanted });
        self.owner("ai_key_share", args).await
    }

    /// With everyone, once there is a limit.
    pub(crate) async fn share_too(&self, of: Provider) {
        self.share_of(of, everyone()).await;
    }

    async fn all_three() -> Self {
        let s = Self::new().await;
        s.limit("person", 100.0).await;
        for of in Provider::ALL {
            s.share_of(of, everyone()).await;
        }
        s
    }

    fn sent(&self, path: &str) -> usize {
        let of = |s: &&Seen| s.what.ends_with(path);
        self.anthropic.seen().iter().filter(of).count()
    }
}

async fn begin_of(s: &Arc<Spending>, of: Provider, session: &str) -> SharedRun {
    SharedRun::begin(Some(s), of, session, None).await.unwrap()
}

/// As the program does: all it has is the address and its pass.
async fn send(run: &SharedRun, path: &str, body: Value) -> reqwest::Response {
    let g = run.gateway();
    client()
        .post(format!("{}{path}", g.base_url))
        .bearer_auth(g.pass)
        .header("openai-organization", "elsewhere")
        .header("openai-project", "elsewhere")
        .header("cookie", "a=b")
        .header("originator", "codex_exec")
        .header("x-title", "opencode")
        .body(body.to_string())
        .send()
        .await
        .unwrap()
}

fn asks(model: &str) -> Value {
    json!({ "model": model, "stream": true, "max_tokens": 4000,
        "input": [{ "type": "message", "role": "user", "content": "hi" }],
        "messages": [{ "role": "user", "content": "hi" }] })
}

async fn both() -> (Server, [(SharedRun, &'static str, &'static str, f64); 2]) {
    let s = Server::all_three().await;
    let part = s.bos_part();
    let codex = begin_of(&part, OpenAi, "c").await;
    let opencode = begin_of(&part, OpenRouter, "o").await;
    let all = [
        (codex, RESPONSES, SOL, SOL_ANSWER),
        (opencode, CHAT, ROUTED, ROUTED_ANSWER),
    ];
    (s, all)
}

// ─── the keys ───────────────────────────────────────────────────────────────

#[tokio::test]
async fn each_service_has_its_own_key_and_its_own_people() {
    let s = Server::new().await;
    s.limit("person", 100.0).await;
    s.share_of(Claude, everyone()).await;
    s.share_of(OpenAi, s.chosen(&[s.ada], &[])).await;
    let seen = s.owner("ai_accounts", json!({})).await;
    let of = |p: &str| seen["providers"][p]["shared"].clone();
    assert_eq!(
        (&of("anthropic")["last4"], &of("openai")["last4"]),
        (&json!("WXYZ"), &json!("ABCD"))
    );
    assert_eq!(of("openrouter"), Value::Null);

    let bo = s.bo("ai_accounts", json!({})).await.unwrap();
    assert_eq!(bo["providers"]["openai"]["shared"], Value::Null);
    assert_eq!(bo["providers"]["openai"]["me"]["default"], "own");
    assert_eq!(bo["providers"]["anthropic"]["me"]["default"], "shared");
    let args = json!({ "provider": "openai", "account": "shared" });
    let e = s.bo("ai_account_default", args).await.unwrap_err();
    assert_eq!(
        (e.code, e.message.contains("OpenAI")),
        (Code::Forbidden, true)
    );

    // Each is changed and stopped by itself.
    let part = s.bos_part();
    let claude = begin_run(&part, "c", None).await;
    let args = json!({ "provider": "openai", "use": everyone() });
    s.owner("ai_key_change", args).await;
    let args = json!({ "provider": "anthropic", "account": "own" });
    s.bo("ai_account_default", args).await.unwrap();
    let codex = begin_of(&part, OpenAi, "x").await;
    s.owner("ai_key_stop", json!({ "provider": "openai" }))
        .await;
    let kept: Vec<String> = lock(&s.vault.0).values().cloned().collect();
    assert_eq!(kept, [KEY]);
    let r = send(&codex, RESPONSES, asks(SOL)).await;
    assert_eq!(r.status(), 400);
    let r = ask(&claude, "/v1/messages", message(OPUS, false)).await;
    assert_eq!(r.status(), 200, "Claude's goes on");
    let which = |of| resolve(Some(&part), of, "c", None, None);
    assert_eq!(which(OpenAi).await, Ok(Some(Account::Own)));
    let e = begin_of_err(&part, OpenAi).await;
    assert!(
        e.contains("No OpenAI key is shared") && e.contains("Codex"),
        "{e}"
    );
}

async fn begin_of_err(s: &Arc<Spending>, of: Provider) -> String {
    SharedRun::begin(Some(s), of, "c", None).await.unwrap_err()
}

#[tokio::test]
async fn a_key_is_tried_at_its_own_service() {
    let s = Server::new().await;
    let test = |of: &'static str, key: &'static str| {
        let s = &s;
        async move {
            s.owner("ai_key_test", json!({ "provider": of, "key": key }))
                .await
        }
    };
    assert_eq!(
        test("openai", OPENAI).await,
        json!({ "ok": true, "last4": "ABCD" })
    );
    assert_eq!(test("openrouter", ROUTER).await["ok"], true);
    let tried: Vec<_> = s.anthropic.seen().into_iter().map(|r| r.what).collect();
    assert_eq!(tried, ["GET /v1/models", "GET /api/v1/key"]);

    // Another service's key goes nowhere.
    for (of, key) in [
        ("openai", KEY),
        ("openai", ROUTER),
        ("openrouter", OPENAI),
        ("anthropic", OPENAI),
    ] {
        assert_eq!(test(of, key).await["reason"], "not_a_key", "{of}");
    }
    assert_eq!(s.anthropic.seen().len(), 2);
    let manages = test("openrouter", ROUTERS_MANAGER).await;
    assert_eq!(manages["reason"], "admin_key");
    assert!(manages["message"].as_str().unwrap().contains("OpenCode"));
    s.anthropic.turned_off.store(true, Ordering::SeqCst);
    for (of, key, name) in [
        ("openai", OPENAI, "OpenAI"),
        ("openrouter", ROUTER, "OpenRouter"),
    ] {
        let no = test(of, key).await;
        assert_eq!(no["reason"], "refused");
        assert!(no["message"].as_str().unwrap().starts_with(name));
    }
    let args = json!({ "provider": "another", "key": KEY });
    let e = s.call_as(&s.ctx(s.ada), "ai_key_test", args).await;
    assert_eq!(e.unwrap_err().code, Code::InvalidRequest);
}

/// What was shared before there was more than one is still Claude's.
#[tokio::test]
async fn where_nothing_is_said_it_is_claudes() {
    let s = Server::new().await;
    s.share_with_everyone().await;
    let row: (String, i64) = sqlx::query_as("SELECT provider, COUNT(*) FROM ai_key")
        .fetch_one(s.store.pool())
        .await
        .unwrap();
    assert_eq!(row, ("anthropic".into(), 1));
}

// ─── the way there and back ─────────────────────────────────────────────────

#[tokio::test]
async fn a_run_reaches_its_service_with_the_key_and_is_counted() {
    let (s, all) = both().await;
    let mut spent = 0.0;
    for (run, path, model, costs) in &all {
        let r = send(run, path, asks(model)).await;
        assert_eq!(r.status(), 200);
        assert!(!r.headers().contains_key("openai-organization"));
        let text = r.text().await.unwrap();
        assert!(text.contains("Hello"), "{text}");
        spent += costs;
        s.spent_is(spent).await;
        let sent = s.anthropic.seen();
        let sent = sent.iter().rev().find(|r| r.what.ends_with(path)).unwrap();
        let key = if *path == CHAT { ROUTER } else { OPENAI };
        assert_eq!(sent.headers["authorization"], format!("Bearer {key}"));
        for gone in ["cookie", "openai-organization", "openai-project"] {
            assert!(!sent.headers.contains_key(gone), "{gone} was sent on");
        }
        assert_eq!(sent.body, asks(model).to_string());
    }
    let engines: Vec<(String, String, String)> =
        sqlx::query_as("SELECT engine, billing, session_id FROM spending_runs ORDER BY engine")
            .fetch_all(s.store.pool())
            .await
            .unwrap();
    let is = |engine: &str, id: &str| (engine.into(), "key".into(), id.into());
    assert_eq!(engines, [is("codex", "c"), is("opencode", "o")]);
}

/// A pass opens the one service it is for, and there only what a run needs.
#[tokio::test]
async fn a_pass_opens_one_service() {
    let (s, all) = both().await;
    let before = s.anthropic.seen().len();
    let gateway = all[0].0.gateway().base_url;
    let gateway = gateway.trim_end_matches("/openai/v1");
    for (run, _, _, _) in &all {
        for path in [
            "/v1/messages",
            "/openai/v1/responses",
            "/openrouter/api/v1/chat/completions",
            "/openai/v1/images/generations",
            "/openai/v1/files",
            "/openrouter/api/v1/keys",
            "/openrouter/api/v1/credits",
            "/openai/v1/responses/compact",
        ] {
            let mine = run.gateway();
            let url = format!("{gateway}{path}");
            if url.starts_with(&mine.base_url)
                && (path.ends_with(RESPONSES) || path.ends_with(CHAT))
            {
                continue;
            }
            let r = client().post(url).bearer_auth(mine.pass);
            let r = r.body(asks(SOL).to_string()).send().await.unwrap();
            assert!(r.status().is_client_error(), "{path}");
        }
    }
    assert_eq!(s.anthropic.seen().len(), before);
    assert_eq!(s.spent().await, 0.0);
}

/// What can't be counted isn't asked for.
#[tokio::test]
async fn what_an_answer_wouldnt_mention_is_left_out() {
    let (s, all) = both().await;
    let codex = &all[0].0;
    let mut body = asks(SOL);
    body["tools"] = json!([{ "type": "image_generation" }, { "type": "function", "name": "a" }]);
    let r = send(codex, RESPONSES, body).await;
    r.text().await.unwrap();
    let sent = s.anthropic.seen().pop().unwrap();
    let sent: Value = serde_json::from_str(&sent.body).unwrap();
    assert_eq!(sent["tools"], json!([{ "type": "function", "name": "a" }]));
    let before = s.sent(RESPONSES);
    let mut later = asks(SOL);
    later["background"] = json!(true);
    let r = send(codex, RESPONSES, later).await;
    assert_eq!(r.status(), 400);
    assert_eq!(s.sent(RESPONSES), before);
}

// ─── limits and leave ───────────────────────────────────────────────────────

/// One limit for a person, whichever keys they use. And each program is told
/// in the way after which it stops, instead of asking again and again.
#[tokio::test]
async fn at_the_limit_each_is_told_in_its_own_way() {
    let (s, all) = both().await;
    let claude = begin_run(&s.bos_part(), "a", None).await;
    s.limit("person", SOL_ANSWER).await;
    let r = send(&all[0].0, RESPONSES, asks(SOL)).await;
    r.text().await.unwrap();
    s.spent_is(SOL_ANSWER).await;
    let sent = s.anthropic.seen().len();

    let r = send(&all[0].0, RESPONSES, asks(SOL)).await;
    assert_eq!(r.status(), 400);
    let text = r.text().await.unwrap();
    assert!(text.contains("limit") && !text.contains('{'), "{text}");
    let r = send(&all[1].0, CHAT, asks(ROUTED)).await;
    assert_eq!(r.status(), 402);
    let v = json_of(r).await;
    assert_eq!(v["error"]["code"], 402);
    assert!(v["error"]["message"].as_str().unwrap().contains("limit"));
    let r = ask(&claude, "/v1/messages", message(OPUS, false)).await;
    assert_eq!(refusal(r).await.0, 402);
    // The list of prices is free, and nobody's.
    let new = s.anthropic.seen().len() - sent;
    assert!(new <= 1, "nothing more was sent");
}

#[tokio::test]
async fn the_answer_ends_when_the_leave_does() {
    let (s, all) = both().await;
    s.anthropic.hold.send_replace(true);
    for ((run, path, model, _), of) in all.iter().zip([OpenAi, OpenRouter]) {
        let r = send(run, path, asks(model)).await;
        assert_eq!(r.status(), 200);
        let some = json!({ "provider": of, "use": s.chosen(&[s.ada], &[]) });
        s.owner("ai_key_change", some).await;
        let text = tokio::time::timeout(Duration::from_secs(5), r.text()).await;
        let text = text.expect("the answer ends at once").unwrap();
        let says = format!("can't use the shared {} key any more", of.key());
        assert!(text.contains(&says), "{text}");
        let last = text.trim_end().rsplit("data: ").next().unwrap();
        let last: Value = serde_json::from_str(last).unwrap();
        match of {
            OpenAi => assert_eq!(last["type"], "response.failed"),
            _ => assert_eq!(last["choices"][0]["finish_reason"], "error"),
        }
    }
    assert!(s.spent().await > 0.0, "what was made of it counts");
}

#[tokio::test]
async fn a_key_that_stopped_working_shows_at_its_own_service() {
    let (s, all) = both().await;
    s.anthropic.turned_off.store(true, Ordering::SeqCst);
    let r = send(&all[1].0, CHAT, asks(ROUTED)).await;
    assert_eq!(r.status(), 403);
    let v = json_of(r).await;
    let text = v["error"]["message"].as_str().unwrap();
    assert!(text.starts_with("OpenRouter doesn't accept"), "{text}");
    assert!(!text.contains(ROUTER));
    let seen = s.owner("ai_accounts", json!({})).await;
    let state = |p: &str| seen["providers"][p]["shared"]["state"].clone();
    assert_eq!(state("openrouter"), "refused");
    assert_eq!(
        (state("openai"), state("anthropic")),
        (json!("working"), json!("working"))
    );
    assert_eq!(s.spent().await, 0.0);
}

#[tokio::test]
async fn neither_key_is_in_an_answer_or_a_file() {
    let (s, all) = both().await;
    let mut said = String::new();
    for status in [0, 400, 429, 500] {
        s.anthropic.status.store(status, Ordering::SeqCst);
        for (run, path, model, _) in &all {
            let r = send(run, path, asks(model)).await;
            said += &format!("{:?}", r.headers());
            said += &r.text().await.unwrap();
        }
    }
    said += &s.owner("ai_accounts", json!({})).await.to_string();
    let mut files = Vec::new();
    for f in std::fs::read_dir(s.dir.path()).unwrap() {
        files.extend(std::fs::read(f.unwrap().path()).unwrap());
    }
    let files = String::from_utf8_lossy(&files).into_owned();
    for secret in [
        OPENAI,
        ROUTER,
        &all[0].0.gateway().pass,
        &all[1].0.gateway().pass,
    ] {
        assert!(
            !said.contains(secret) && !files.contains(secret),
            "{secret}"
        );
    }
}
