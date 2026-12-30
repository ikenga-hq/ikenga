//! Stopping all of an agent's access (`access::agents`).

use super::*;
use crate::server::shared::ai_account::Account;
use crate::server::shared::spending::{Batch, Message, Say};

impl Server {
    async fn agents(&self, who: PrincipalId, cmd: &str, args: Value) -> Result<Value, AccessError> {
        let ctx = self.ctx(who);
        let is_admin = who == self.ada;
        let env = Env {
            tier: self.store.meta().tier,
            store: Some(&self.store),
            pairing: None,
            sockets: &*self.sockets,
            principal: PrincipalInfo {
                username: if is_admin { "ada" } else { "bo" }.into(),
                is_admin,
            },
            public_url: None,
            insecure_cookie: false,
        };
        crate::access::agents::dispatch(&env, &ctx, cmd, &args).await
    }

    async fn stop(&self, who: PrincipalId) -> Result<Value, AccessError> {
        let id = json!({ "id": self.mia_id() });
        self.agents(who, "access_agent_stop", id).await
    }

    /// The owner stops Mia, for a run in another test.
    pub(crate) async fn stop_mia(&self) {
        // An agent is known once it was given something, or has run.
        self.give("mia", "look", Value::Null).await;
        self.stop(self.ada).await.unwrap();
    }

    pub(crate) async fn allow_mia(&self) {
        self.allow(self.ada).await.unwrap();
    }

    async fn allow(&self, who: PrincipalId) -> Result<Value, AccessError> {
        let id = json!({ "id": self.mia_id() });
        self.agents(who, "access_agent_allow", id).await
    }

    /// What Bo's part of the server is told when it asks.
    async fn say(&self, say: Say) -> Answer {
        let batch = Batch {
            from: "p".into(),
            messages: vec![Message { id: 1, say }],
            shown: 0,
        };
        let bo = self.bo.to_string();
        let got = handle(&self.store, &bo, Reader::Server, &batch).await;
        got.unwrap().done.remove(0).1.unwrap()
    }

    async fn stopping(&self) -> Vec<(String, String)> {
        sqlx::query_as(
            "SELECT kind, target FROM audit_events WHERE kind LIKE 'agent.%' ORDER BY seq",
        )
        .fetch_all(self.store.pool())
        .await
        .unwrap()
    }
}

fn mias(what: Value) -> Value {
    what["agents"].as_array().unwrap()[0].clone()
}

#[tokio::test]
async fn a_stopped_agent_can_do_nothing_until_it_is_allowed_again() {
    let s = Server::new().await;
    s.give("bo", "use", Value::Null).await;
    s.give("mia", "use", Value::Null).await;
    let run = s.run(mia()).await;
    is(&run.comment("before").await, 200, "");

    let seen = mias(s.stop(s.ada).await.unwrap());
    assert_eq!(seen["id"], s.mia_id());
    assert_eq!(seen["person"], "bo");
    assert_eq!(seen["mine"], false);
    assert_eq!(seen["stopped"]["by"], "ada");
    assert_eq!(seen["stopped"]["by_me"], true);

    // The pass it had is no good, and a new one opens nothing.
    assert_eq!(run.look().await.status, 401);
    let again = s.run(mia()).await;
    let got = again.comment("after").await;
    is(&got, 403, "refused");
    assert!(got.message().contains("stopped"), "{got:?}");
    // Nor can it ask its way back.
    let asked = again.send("POST", "/ask", json!({ "level": "look" })).await;
    assert!(asked.message().contains("stopped"), "{asked:?}");
    assert!(s.waiting(s.ada).await.is_empty());
    // Its person goes on as before, and so does what isn't this agent.
    is(&s.run(None).await.look().await, 200, "");

    // Nothing of its own starts, whoever pays.
    let mia = mia().unwrap();
    let said = s.say(Say::Stopped { agent: mia.clone() }).await;
    let Answer::Wait { message } = said else {
        panic!("{said:?}");
    };
    assert!(
        message.contains("The owner can allow it again"),
        "{message}"
    );
    for account in [None, Some(Account::Own), Some(Account::Shared)] {
        let said = s
            .say(Say::Account {
                run: "r".into(),
                session: "c".into(),
                agent: Some(mia.clone()),
                provider: Default::default(),
                account,
                need: Need::Answer,
            })
            .await;
        assert!(matches!(said, Answer::NoAccount { .. }), "{said:?}");
    }

    // What it was given was kept, and counts again.
    assert_eq!(mias(s.allow(s.ada).await.unwrap())["stopped"], Value::Null);
    is(&s.run(super::mia()).await.comment("again").await, 200, "");
    let said = s.say(Say::Stopped { agent: mia }).await;
    assert!(matches!(said, Answer::Go { .. }), "{said:?}");
    // Each is written down once, and doing it twice isn't news.
    s.allow(s.ada).await.unwrap();
    let kinds: Vec<String> = s.stopping().await.into_iter().map(|(k, _)| k).collect();
    assert_eq!(kinds, ["agent.stopped", "agent.allowed"]);
}

#[tokio::test]
async fn a_person_stops_their_own_and_what_the_owner_stopped_stays() {
    let s = Server::new().await;
    s.give("bo", "use", Value::Null).await;
    s.give("mia", "look", Value::Null).await;

    let seen = mias(s.stop(s.bo).await.unwrap());
    assert_eq!(seen["stopped"]["can_allow"], true);
    assert_eq!(seen["mine"], true);
    s.allow(s.bo).await.unwrap();

    s.stop(s.bo).await.unwrap();
    // The owner makes it theirs to undo.
    s.stop(s.ada).await.unwrap();
    let seen = mias(s.agents(s.bo, "access_agents", json!({})).await.unwrap());
    assert_eq!(seen["stopped"]["can_allow"], false);
    assert_eq!(s.allow(s.bo).await.unwrap_err().code, Code::Forbidden);
    // Stopping it again doesn't make it Bo's.
    s.stop(s.bo).await.unwrap();
    assert_eq!(s.allow(s.bo).await.unwrap_err().code, Code::Forbidden);
    s.allow(s.ada).await.unwrap();
}

#[tokio::test]
async fn nobody_else_sees_or_stops_somebodys_agent() {
    let s = Server::new().await;
    // Ada's own agent has asked for something.
    let run = s.run_of(s.ada, "r", mia()).await.unwrap();
    run.send("POST", "/ask", json!({ "level": "look" })).await;
    let adas = json!({ "id": format!("{}/seat-1", s.ada) });

    let seen = s.agents(s.bo, "access_agents", json!({})).await.unwrap();
    assert_eq!(seen, json!({ "available": true, "agents": [] }));
    let no = s.agents(s.bo, "access_agent_stop", adas.clone()).await;
    assert_eq!(no.unwrap_err().code, Code::NotFound);
    // One that nobody has heard of isn't there either.
    let none = json!({ "id": format!("{}/seat-9", s.bo) });
    let no = s.agents(s.ada, "access_agent_stop", none).await;
    assert_eq!(no.unwrap_err().code, Code::NotFound);
    for id in [json!({}), json!({ "id": "x" }), json!({ "id": "/x" })] {
        let no = s.agents(s.ada, "access_agent_stop", id).await;
        assert_eq!(no.unwrap_err().code, Code::InvalidRequest);
    }
    assert!(s.stopping().await.is_empty());

    // Not from inside a run, and not at less than full strength.
    let mut weak = s.ctx(s.ada);
    weak.admin_strength = false;
    let mut inside = s.ctx(s.ada);
    inside.via = Via::ChildToken;
    for ctx in [weak, inside] {
        let env = Env {
            tier: s.store.meta().tier,
            store: Some(&s.store),
            pairing: None,
            sockets: &*s.sockets,
            principal: PrincipalInfo {
                username: "ada".into(),
                is_admin: true,
            },
            public_url: None,
            insecure_cookie: false,
        };
        let no = crate::access::agents::dispatch(&env, &ctx, "access_agent_stop", &adas).await;
        assert!(no.is_err());
    }
    assert!(s.stopping().await.is_empty());
}

#[tokio::test]
async fn a_run_of_a_stopped_agent_doesnt_start_with_its_persons_own_sign_in() {
    use crate::server::shared::ai_account::resolve;
    use crate::server::shared::ai_provider::Provider;
    let s = Server::new().await;
    s.give("bo", "use", Value::Null).await;
    s.give("mia", "look", Value::Null).await;
    let part = s.bos_part();
    let own = || {
        resolve(
            Some(&part),
            Provider::Anthropic,
            "c",
            mia(),
            Some(Account::Own),
        )
    };
    assert_eq!(own().await, Ok(Some(Account::Own)));
    s.stop(s.ada).await.unwrap();
    assert!(own().await.unwrap_err().contains("stopped"));
    assert!(part.not_stopped(mia().as_ref()).await.is_err());
    // Its person's own runs are theirs.
    let bos = resolve(
        Some(&part),
        Provider::Anthropic,
        "c",
        None,
        Some(Account::Own),
    )
    .await;
    assert_eq!(bos, Ok(Some(Account::Own)));
    s.allow(s.ada).await.unwrap();
    assert_eq!(own().await, Ok(Some(Account::Own)));
}
