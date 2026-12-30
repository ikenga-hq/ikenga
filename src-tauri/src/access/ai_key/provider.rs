//! What differs between the services a key can be shared for: what a key
//! looks like, how it is tried, what is sent on and what a refusal looks like.
//!
//! **OpenAI, for Codex** (tried with 0.180). It asks again up to thirty times
//! after a 401, 402, 403 or 5xx, and replaces the words of a 429 with its own.
//! Only a 400 is final and shown as it is, when it is plain text. So that is
//! what a refusal is, and "later" is a 503.
//!
//! **OpenRouter, for OpenCode** (tried with 1.19.6). It shows the message of
//! OpenRouter's own kind of error, and asks again only after a 429 or a 5xx.

use std::sync::Arc;

use axum::body::{Body, Bytes};
use axum::http::header::HeaderValue;
use axum::http::{Method, StatusCode};
use axum::response::Response;
use serde_json::{json, Value};
use zeroize::Zeroizing;

use super::super::{AccessError, Code};
use super::Key;
use crate::server::shared::ai_provider::Provider::{self, Anthropic, OpenAi, OpenRouter};

// ─── keys ───────────────────────────────────────────────────────────────────

/// Only a key that can be shared gets further than this: anything else is
/// refused before it is sent or saved.
pub(super) fn read_key(provider: Provider, text: &str) -> Result<Key, AccessError> {
    let text = text.trim();
    let no = |code, message: &str| Err(AccessError::new(code, message));
    match provider {
        Anthropic => {
            if text.starts_with("sk-ant-oat") || text.starts_with("sk-ant-ort") {
                return no(
                    Code::SubscriptionToken,
                    "This is a sign-in to somebody's own Claude plan, which is only for that \
                     person. To share, use an API key from the Claude Console.",
                );
            }
            if text.starts_with("sk-ant-admin") {
                return no(
                    Code::AdminKey,
                    "This is an admin key. It manages a Claude Console organization and can't \
                     run Claude. Use an ordinary API key.",
                );
            }
        }
        OpenAi => {
            // What Codex keeps after a sign-in with ChatGPT.
            if text.starts_with("eyJ") || text.starts_with("rt_") || text.starts_with("rt.") {
                return no(
                    Code::SubscriptionToken,
                    "This is a sign-in to somebody's own ChatGPT plan, which is only for that \
                     person. To share, use an API key from OpenAI's platform settings.",
                );
            }
            if text.starts_with("sk-admin-") {
                return no(
                    Code::AdminKey,
                    "This is an admin key. It manages an OpenAI organization and can't run \
                     Codex. Use a project's API key.",
                );
            }
        }
        OpenRouter => {}
    }
    let plain = |c: char| c.is_ascii_alphanumeric() || c == '-' || c == '_';
    let looks_right = match provider {
        Anthropic => text.starts_with("sk-ant-api"),
        OpenAi => {
            text.starts_with("sk-") && !text.starts_with("sk-ant-") && !text.starts_with("sk-or-")
        }
        OpenRouter => text.starts_with("sk-or-v1-"),
    };
    if !looks_right || !(32..=512).contains(&text.len()) || !text.chars().all(plain) {
        return no(
            Code::NotAKey,
            match provider {
                Anthropic => {
                    "This doesn't look like an API key from the Claude Console. Those start with \
                     sk-ant-api."
                }
                OpenAi => {
                    "This doesn't look like an API key from OpenAI. Those start with sk-proj- or \
                     sk-svcacct-."
                }
                OpenRouter => {
                    "This doesn't look like an API key from OpenRouter. Those start with \
                     sk-or-v1-."
                }
            },
        );
    }
    Ok(Key(Arc::new(Zeroizing::new(text.to_string()))))
}

/// Whether there is a key in it, of any of them.
pub(super) fn has_a_key(text: &str) -> bool {
    text.contains("sk-ant-")
        || text.match_indices("sk-").any(|(at, start)| {
            let rest = text[at + start.len()..].bytes();
            rest.take_while(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
                .count()
                >= 20
        })
}

/// What trying a key showed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Tried {
    Works,
    Refused,
    /// It works, but for managing other keys.
    Manages,
    Unreachable,
}

pub(super) fn not_taken(provider: Provider, tried: Tried) -> Option<AccessError> {
    let (code, message) = match tried {
        Tried::Works => return None,
        Tried::Refused => (
            Code::Refused,
            match provider {
                Anthropic => {
                    "Anthropic doesn't accept this key. It may have been deleted or turned off in \
                     the Claude Console."
                        .to_string()
                }
                OpenAi => "OpenAI doesn't accept this key. It may have been deleted, or it may be \
                     limited to other uses."
                    .to_string(),
                OpenRouter => {
                    "OpenRouter doesn't accept this key. It may have been deleted, turned off or \
                     run out."
                        .to_string()
                }
            },
        ),
        Tried::Manages => (
            Code::AdminKey,
            format!(
                "This key manages other keys and can't run {}. Use an ordinary API key.",
                provider.program()
            ),
        ),
        Tried::Unreachable => (
            Code::Unreachable,
            format!(
                "This server couldn't reach {} to test the key. Try again in a moment.",
                provider.name()
            ),
        ),
    };
    Some(AccessError::new(code, message))
}

// ─── requests ───────────────────────────────────────────────────────────────

/// Something that is sent on, and whether it costs anything.
#[derive(Debug, Clone)]
pub(super) struct Route {
    pub provider: Provider,
    pub method: Method,
    /// As a run asks for it.
    pub here: &'static str,
    /// Where it goes, at the service.
    pub there: &'static str,
    pub costs: bool,
}

const fn route(
    provider: Provider,
    method: Method,
    here: &'static str,
    there: &'static str,
    costs: bool,
) -> Route {
    Route {
        provider,
        method,
        here,
        there,
        costs,
    }
}

/// All that is sent on.
pub(super) const ROUTES: [Route; 5] = [
    route(
        Anthropic,
        Method::POST,
        "/v1/messages",
        "/v1/messages",
        true,
    ),
    route(
        Anthropic,
        Method::POST,
        "/v1/messages/count_tokens",
        "/v1/messages/count_tokens",
        false,
    ),
    route(Anthropic, Method::GET, "/v1/models", "/v1/models", false),
    route(
        OpenAi,
        Method::POST,
        "/openai/v1/responses",
        "/v1/responses",
        true,
    ),
    route(
        OpenRouter,
        Method::POST,
        "/openrouter/api/v1/chat/completions",
        "/api/v1/chat/completions",
        true,
    ),
];

/// Whose way of refusing suits a path, also one that isn't a route.
pub(super) fn of_path(path: &str) -> Provider {
    match path.split('/').nth(1) {
        Some("openai") => OpenAi,
        Some("openrouter") => OpenRouter,
        _ => Anthropic,
    }
}

/// What a run is told to use as the service's address.
pub(super) fn address(provider: Provider, gateway: &str) -> String {
    let path = match provider {
        Anthropic => "",
        OpenAi => "/openai/v1",
        OpenRouter => "/openrouter/api/v1",
    };
    format!("{gateway}{path}")
}

/// The program's headers that the service should see. Never one that says
/// who is asking, or for which organization: that is the key's to say.
pub(super) fn goes_on(provider: Provider, name: &str) -> bool {
    if matches!(name, "content-type" | "accept" | "user-agent") {
        return true;
    }
    match provider {
        Anthropic => {
            name == "x-app"
                || (name.starts_with("anthropic-") && name != "anthropic-workspace-id")
                || name.starts_with("x-claude-code-")
                || name.starts_with("x-stainless-")
        }
        OpenAi => {
            matches!(
                name,
                "openai-beta"
                    | "originator"
                    | "session-id"
                    | "session_id"
                    | "thread-id"
                    | "version"
                    | "x-client-request-id"
            ) || name.starts_with("x-codex-")
                || name.starts_with("x-openai-internal-codex-")
        }
        OpenRouter => matches!(name, "http-referer" | "x-title" | "x-session-id"),
    }
}

/// The service's headers that the program should see.
pub(super) fn comes_back(provider: Provider, name: &str) -> bool {
    if matches!(
        name,
        "content-type"
            | "request-id"
            | "retry-after"
            | "retry-after-ms"
            | "x-should-retry"
            | "cache-control"
    ) {
        return true;
    }
    match provider {
        Anthropic => name.starts_with("anthropic-") && name != "anthropic-organization-id",
        OpenAi => {
            matches!(
                name,
                "x-request-id" | "openai-model" | "x-reasoning-included" | "x-models-etag"
            ) || name.starts_with("x-codex-")
        }
        OpenRouter => name == "x-generation-id",
    }
}

/// Tools that run at OpenAI and cost something that no answer mentions are
/// taken out of a request; the rest are Codex's own, or are counted. `Err`:
/// it asks for something that can't be counted at all.
pub(super) fn only_what_is_counted(
    provider: Provider,
    body: Bytes,
    v: &mut Value,
) -> Result<Bytes, &'static str> {
    if provider != OpenAi {
        return Ok(body);
    }
    let asks = |k: &str| !matches!(v[k], Value::Null | Value::Bool(false));
    if asks("background") || asks("conversation") || asks("prompt") {
        return Err("The shared OpenAI key can't be used for this.");
    }
    let mut changed = false;
    if let Some(tools) = v.get_mut("tools") {
        changed |= keep_counted(tools);
    }
    for item in v["input"].as_array_mut().into_iter().flatten() {
        if let Some(tools) = item.get_mut("tools") {
            changed |= keep_counted(tools);
        }
    }
    if !changed {
        return Ok(body);
    }
    serde_json::to_vec(v)
        .map(Bytes::from)
        .map_err(|_| "This request isn't understood.")
}

fn keep_counted(tools: &mut Value) -> bool {
    let Some(tools) = tools.as_array_mut() else {
        return false;
    };
    let before = tools.len();
    tools.retain(|t| {
        let kind = t["type"].as_str().unwrap_or_default();
        match kind {
            // Each search is in the answer.
            _ if kind.starts_with("web_search") => true,
            // Here, or in a container of OpenAI's.
            "shell" => t["environment"]["type"] == "local",
            _ => matches!(
                kind,
                "function"
                    | "custom"
                    | "namespace"
                    | "local_shell"
                    | "apply_patch"
                    | "tool_search"
                    | "mcp"
            ),
        }
    });
    let mut changed = tools.len() != before;
    for t in tools {
        if let Some(inner) = t.get_mut("tools") {
            changed |= keep_counted(inner);
        }
    }
    changed
}

// ─── refusals ───────────────────────────────────────────────────────────────

pub(super) enum Again {
    No,
    After(u32),
}

/// `kind`: Anthropic's name for it.
pub(super) fn refuse(
    provider: Provider,
    status: StatusCode,
    kind: &str,
    message: &str,
    again: Again,
) -> Response {
    const JSON: HeaderValue = HeaderValue::from_static("application/json");
    let (status, content, body) = match (provider, &again) {
        (Anthropic, _) => (
            status,
            JSON,
            json!({ "type": "error", "error": { "type": kind, "message": message } }).to_string(),
        ),
        (OpenAi, Again::No) => (
            StatusCode::BAD_REQUEST,
            HeaderValue::from_static("text/plain; charset=utf-8"),
            message.to_string(),
        ),
        (OpenAi, Again::After(_)) => (
            StatusCode::SERVICE_UNAVAILABLE,
            JSON,
            json!({ "error": { "type": "server_error", "message": message } }).to_string(),
        ),
        (OpenRouter, again) => {
            // It would ask again after one of these.
            let status = match again {
                Again::No if status.is_server_error() => StatusCode::BAD_REQUEST,
                _ => status,
            };
            let error = json!({ "code": status.as_u16(), "message": message });
            (status, JSON, json!({ "error": error }).to_string())
        }
    };
    let mut r = Response::new(Body::from(body));
    *r.status_mut() = status;
    let h = r.headers_mut();
    h.insert("content-type", content);
    match again {
        Again::No => {
            h.insert("x-should-retry", HeaderValue::from_static("false"));
        }
        Again::After(seconds) => {
            h.insert("x-should-retry", HeaderValue::from_static("true"));
            h.insert("retry-after", HeaderValue::from(seconds));
        }
    }
    r
}

/// The last of a stream that ends before the answer does.
pub(super) fn last_words(provider: Provider, message: &str) -> Bytes {
    let text = match provider {
        Anthropic => {
            let e = json!({ "type": "error", "error": {
                "type": "permission_error", "message": message,
            }});
            format!("event: error\ndata: {e}\n\n")
        }
        OpenAi => {
            // The code is the one after which it doesn't ask again.
            let e = json!({ "type": "response.failed", "response": {
                "id": "resp_ended", "object": "response", "status": "failed", "output": [],
                "error": { "code": "invalid_prompt", "message": message },
            }});
            format!("event: response.failed\ndata: {e}\n\n")
        }
        OpenRouter => {
            let e = json!({
                "id": "ended", "object": "chat.completion.chunk", "created": 0, "model": "",
                "error": { "code": 403, "message": message },
                "choices": [{ "index": 0, "delta": { "content": "" }, "finish_reason": "error" }],
            });
            format!("data: {e}\n\n")
        }
    };
    // Whatever line was being written is over.
    Bytes::from(format!("\n\n{text}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    const LONG: &str = "abcdefghijklmnopqrstuvwxyz0123456789";

    #[test]
    fn a_key_is_taken_only_where_it_belongs() {
        let keys = [
            (Anthropic, format!("sk-ant-api03-{LONG}")),
            (OpenAi, format!("sk-proj-{LONG}")),
            (OpenRouter, format!("sk-or-v1-{LONG}")),
        ];
        for (of, key) in &keys {
            for provider in Provider::ALL {
                let read = read_key(provider, &format!(" {key}\n"));
                match provider == *of {
                    true => assert_eq!(read.unwrap().expose(), key),
                    false => assert_eq!(read.unwrap_err().code, Code::NotAKey, "{key}"),
                }
            }
            assert!(has_a_key(&format!("Our key {key}")));
        }
        for key in [format!("sk-svcacct-{LONG}"), format!("sk-{LONG}")] {
            assert!(read_key(OpenAi, &key).is_ok(), "{key}");
        }
        assert!(!has_a_key("The task-force's desk-lamp key"));
    }

    #[test]
    fn a_sign_in_or_an_admin_key_is_no_key() {
        for (key, code) in [
            (format!("eyJ{LONG}.{LONG}.{LONG}"), Code::SubscriptionToken),
            (format!("rt_{LONG}"), Code::SubscriptionToken),
            (format!("sk-admin-{LONG}"), Code::AdminKey),
            ("sk-proj-short".into(), Code::NotAKey),
            (format!("sk-proj-{LONG} {LONG}"), Code::NotAKey),
        ] {
            let e = read_key(OpenAi, &key).unwrap_err();
            assert_eq!(e.code, code, "{key}");
            assert!(!e.message.contains(LONG));
        }
    }

    #[test]
    fn what_openai_would_charge_unseen_is_taken_out() {
        let sent = json!({
            "model": "gpt-6.2-sol",
            "tools": [
                { "type": "function", "name": "exec" },
                { "type": "image_generation" },
                { "type": "web_search" },
                { "type": "shell", "environment": { "type": "container_auto" } },
                { "type": "shell", "environment": { "type": "local" } },
            ],
            "input": [
                { "type": "additional_tools", "tools": [
                    { "type": "namespace", "name": "a", "tools": [
                        { "type": "function", "name": "b" }, { "type": "code_interpreter" },
                    ]},
                    { "type": "file_search" },
                ]},
                { "type": "message", "content": "image_generation" },
            ],
        });
        let bytes = Bytes::from(sent.to_string());
        let out = only_what_is_counted(OpenAi, bytes.clone(), &mut sent.clone()).unwrap();
        let out: Value = serde_json::from_slice(&out).unwrap();
        assert_eq!(
            out["tools"],
            json!([
                { "type": "function", "name": "exec" },
                { "type": "web_search" },
                { "type": "shell", "environment": { "type": "local" } },
            ])
        );
        assert_eq!(
            out["input"][0]["tools"],
            json!([{ "type": "namespace", "name": "a", "tools": [
                { "type": "function", "name": "b" },
            ]}])
        );
        assert_eq!(out["input"][1], sent["input"][1]);

        // Nothing to take out: the same bytes.
        let plain = Bytes::from_static(br#"{ "model": "m",  "input": "hi", "background": false }"#);
        let mut v = serde_json::from_slice(&plain).unwrap();
        assert_eq!(
            only_what_is_counted(OpenAi, plain.clone(), &mut v).unwrap(),
            plain
        );
        for k in ["background", "conversation", "prompt"] {
            let mut v = json!({ "model": "m", k: true });
            assert!(only_what_is_counted(OpenAi, plain.clone(), &mut v).is_err());
        }
    }

    #[test]
    fn nobody_else_is_named_on_the_way() {
        for name in [
            "authorization",
            "cookie",
            "x-api-key",
            "openai-organization",
            "openai-project",
            "anthropic-workspace-id",
            "host",
            "x-forwarded-for",
        ] {
            for provider in Provider::ALL {
                assert!(!goes_on(provider, name), "{name}");
            }
        }
        for name in ["set-cookie", "openai-organization", "openai-project"] {
            for provider in Provider::ALL {
                assert!(!comes_back(provider, name), "{name}");
            }
        }
    }
}
