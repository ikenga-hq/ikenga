//! Reads what an answer used while it goes by, streamed or whole, and works
//! out what it cost.
//!
//! Nothing is held back: the meter sees a copy of each piece on its way to
//! the program that asked. An answer that is cut short still costs what was made of it,
//! and then there is no final count. What was seen counts, and for the rest a
//! figure that is rather too high ([`Meter::cut_short`]).

use std::time::Duration;

use serde_json::Value;

use super::prices::{self, Terms, Tokens};
use crate::server::shared::ai_provider::Provider::{self, Anthropic, OpenAi, OpenRouter};

/// No event of a stream is longer. One that is goes by unread.
const MAX_LINE: usize = 16 * 1024 * 1024;
/// More than any model writes in a second.
const TOKENS_A_SECOND: f64 = 120.0;

/// What a request asks for, as far as its price depends on it.
#[derive(Debug, Clone, Default)]
pub struct Asked {
    pub provider: Provider,
    pub model: String,
    pub max_tokens: u64,
    pub terms: Terms,
    /// Another model may answer instead.
    pub may_change: bool,
    /// At most this many tokens go in.
    pub input: u64,
    /// OpenAI: what is kept is kept for twelve hours, not for thirty minutes.
    pub kept_long: bool,
    /// OpenRouter: what its list says of the model.
    pub listed: Option<Listed>,
}

/// Thousandths of a dollar for a million tokens.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Listed {
    pub input: i64,
    pub output: i64,
}

/// For a model of OpenRouter's that isn't on the list: more than nearly all
/// that is.
const NOT_LISTED: Listed = Listed {
    input: 15_000,
    output: 75_000,
};

/// The most tokens a request may bring that the meter believes: as many as
/// the longest context there is.
const MOST_INPUT: u64 = 1_000_000;
/// A picture or a page, however large the file is.
const A_FILE: u64 = 5_000;
const MOST_OUTPUT: u64 = 128_000;
/// Codex never says how much it wants at most. This is more than nearly any
/// answer to it has.
const NEAR_MOST: u64 = 32_000;

/// The terms that a tier of OpenAI's means. One that isn't known here could
/// be a dearer one.
fn tier(name: &str) -> Terms {
    let mut terms = Terms::default();
    match name {
        "auto" | "default" | "standard" | "flex" | "batch" => {}
        "fast" | "priority" => terms.fast = true,
        _ => terms.fastest = true,
    }
    terms
}

impl Asked {
    pub fn read(provider: Provider, body: &Value) -> Self {
        let text = |k: &str| body[k].as_str().unwrap_or_default();
        let limit = match provider {
            Anthropic => &body["max_tokens"],
            OpenAi => &body["max_output_tokens"],
            OpenRouter if body["max_completion_tokens"].is_u64() => &body["max_completion_tokens"],
            OpenRouter => &body["max_tokens"],
        };
        // It brings what isn't in it.
        let goes_on = provider == OpenAi && !body["previous_response_id"].is_null();
        Self {
            provider,
            model: text("model").to_string(),
            max_tokens: limit.as_u64().unwrap_or(MOST_OUTPUT).min(1_000_000),
            terms: match provider {
                Anthropic => Terms {
                    fast: text("speed") == "fast",
                    us: text("inference_geo") == "us",
                    ..Terms::default()
                },
                OpenAi => match body["service_tier"].as_str() {
                    Some(name) => tier(name),
                    None => Terms::default(),
                },
                OpenRouter => Terms::default(),
            },
            may_change: provider == Anthropic && !body["fallbacks"].is_null(),
            input: match goes_on {
                true => MOST_INPUT,
                false => (size(body) / 3).min(MOST_INPUT),
            },
            kept_long: body["prompt_cache_options"]["ttl"]
                .as_str()
                .is_some_and(|ttl| ttl != "30m"),
            listed: None,
        }
    }

    fn priced_as(&self) -> Option<&str> {
        (!self.may_change).then_some(self.model.as_str())
    }

    /// As much as this can cost, or near it.
    pub fn at_most(&self) -> i64 {
        self.guess(match self.provider {
            OpenAi => self.max_tokens.min(NEAR_MOST),
            _ => self.max_tokens,
        })
    }

    /// Nobody can say what it costs. OpenRouter does itself, once it has.
    fn no_price_for(&self, model: &str) -> Option<String> {
        let known = match self.provider {
            OpenRouter => self.listed.is_some(),
            of => prices::is_known(of, model),
        };
        (!known).then(|| {
            let shown = model.chars().filter(|c| !c.is_control());
            shown.take(128).collect()
        })
    }

    fn guess(&self, output: u64) -> i64 {
        if self.provider == OpenRouter {
            let Listed {
                input: i,
                output: o,
            } = self.listed.unwrap_or(NOT_LISTED);
            // Twice as much goes for a cache that is written, or a long one.
            let sum = i64::try_from(self.input)
                .unwrap_or(i64::MAX)
                .saturating_mul(i * 2);
            let out = i64::try_from(output).unwrap_or(i64::MAX).saturating_mul(o);
            return sum.saturating_add(out).saturating_add(999) / 1_000;
        }
        let tokens = Tokens {
            write_1h: self.input,
            output,
            ..Tokens::default()
        };
        prices::cost(self.provider, self.priced_as(), &tokens, self.terms)
    }
}

/// Bytes of text in a request, and each file in it as [`A_FILE`].
fn size(v: &Value) -> u64 {
    match v {
        Value::String(s) => s.len() as u64 + 3,
        Value::Array(all) => all.iter().map(size).sum(),
        Value::Object(o) if o.get("type").and_then(Value::as_str) == Some("base64") => {
            let data = o.get("data").and_then(Value::as_str).unwrap_or_default();
            // A document has many pages.
            (A_FILE * 3).max(data.len() as u64 / 16)
        }
        Value::Object(o) if o.get("image_url").is_some_and(is_a_file) => A_FILE,
        Value::Object(o) if o.get("url").is_some_and(is_a_file) => A_FILE,
        Value::Object(o) if o.get("file_data").is_some_and(is_a_file) => {
            let data = o["file_data"].as_str().unwrap_or_default();
            (A_FILE * 3).max(data.len() as u64 / 16)
        }
        Value::Object(o) => o.iter().map(|(k, v)| k.len() as u64 + 3 + size(v)).sum(),
        _ => 6,
    }
}

/// As OpenAI and OpenRouter take one.
fn is_a_file(v: &Value) -> bool {
    v.as_str().is_some_and(|s| s.starts_with("data:"))
}

#[derive(Debug, Clone, Default)]
struct Usage {
    input: u64,
    write: u64,
    write_5m: u64,
    write_1h: u64,
    read: u64,
    output: u64,
    searches: u64,
    fast: Option<bool>,
    us: Option<bool>,
    /// OpenAI's terms for this answer, once it says.
    tier: Option<Terms>,
    /// One for each model that worked on it, when it says so.
    parts: Vec<(Option<String>, Tokens)>,
    /// What OpenRouter says it cost, in millionths of a dollar.
    cost: Option<i64>,
}

fn split(write: u64, write_5m: u64, write_1h: u64) -> (u64, u64) {
    // Not said for how long it is kept: the dearer.
    let rest = write.saturating_sub(write_5m.saturating_add(write_1h));
    (write_5m, write_1h.saturating_add(rest))
}

impl Usage {
    /// Later counts replace earlier ones: they are of the whole answer.
    fn take(&mut self, v: &Value) {
        let set = |to: &mut u64, v: &Value| {
            if let Some(n) = v.as_u64() {
                *to = n;
            }
        };
        set(&mut self.input, &v["input_tokens"]);
        set(&mut self.write, &v["cache_creation_input_tokens"]);
        set(&mut self.read, &v["cache_read_input_tokens"]);
        set(&mut self.output, &v["output_tokens"]);
        let kept = &v["cache_creation"];
        set(&mut self.write_5m, &kept["ephemeral_5m_input_tokens"]);
        set(&mut self.write_1h, &kept["ephemeral_1h_input_tokens"]);
        set(
            &mut self.searches,
            &v["server_tool_use"]["web_search_requests"],
        );
        if let Some(speed) = v["speed"].as_str() {
            self.fast = Some(speed == "fast");
        }
        if let Some(geo) = v["inference_geo"].as_str() {
            self.us = Some(geo == "us");
        }
        if let Some(parts) = v["iterations"].as_array() {
            self.parts = parts
                .iter()
                .map(|p| {
                    let n = |v: &Value| v.as_u64().unwrap_or(0);
                    let kept = &p["cache_creation"];
                    let (write_5m, write_1h) = split(
                        n(&p["cache_creation_input_tokens"]),
                        n(&kept["ephemeral_5m_input_tokens"]),
                        n(&kept["ephemeral_1h_input_tokens"]),
                    );
                    let tokens = Tokens {
                        input: n(&p["input_tokens"]),
                        write_5m,
                        write_1h,
                        read: n(&p["cache_read_input_tokens"]),
                        output: n(&p["output_tokens"]),
                    };
                    (p["model"].as_str().map(str::to_string), tokens)
                })
                .collect();
        }
    }

    /// All that goes in is one figure, and what of it was kept is part of it.
    fn take_openai(&mut self, v: &Value, kept_long: bool) {
        let n = |v: &Value| v.as_u64().unwrap_or(0);
        let parts = &v["input_tokens_details"];
        let all = n(&v["input_tokens"]);
        self.read = n(&parts["cached_tokens"]).min(all);
        let rest = all - self.read;
        // Not said: the dearer.
        self.write = parts["cache_write_tokens"]
            .as_u64()
            .map_or(rest, |w| w.min(rest));
        (self.write_5m, self.write_1h) = match kept_long {
            true => (0, self.write),
            false => (self.write, 0),
        };
        self.input = rest - self.write;
        self.output = n(&v["output_tokens"]);
    }

    fn take_openrouter(&mut self, v: &Value) {
        self.output = v["completion_tokens"].as_u64().unwrap_or(self.output);
        // To the next millionth. Nonsense is no price.
        let micros = |v: &Value| {
            let dollars = v.as_f64().filter(|d| (0.0..1e6).contains(d))?;
            Some((dollars * 1e6 - 1e-6).ceil().max(0.0) as i64)
        };
        if let Some(cost) = micros(&v["cost"]) {
            // With a key of its owner's own at the model's maker, `cost` is
            // only OpenRouter's part.
            let theirs = match v["is_byok"] == true {
                true => micros(&v["cost_details"]["upstream_inference_cost"]).unwrap_or(0),
                false => 0,
            };
            self.cost = Some(cost + theirs);
        }
    }

    fn tokens(&self) -> Tokens {
        let (write_5m, write_1h) = split(self.write, self.write_5m, self.write_1h);
        Tokens {
            input: self.input,
            write_5m,
            write_1h,
            read: self.read,
            output: self.output,
        }
    }
}

/// What an answer cost, and what there is to say about that figure.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Counted {
    pub micros: i64,
    /// There is no price for it, so it was counted at the highest.
    pub no_price_for: Option<String>,
    /// It never said how much it used in the end.
    pub estimated: bool,
}

fn is_a_search(item: &Value) -> bool {
    item["type"] == "web_search_call"
}

/// Bytes of text in a piece of OpenRouter's.
fn text_in(v: &Value) -> u64 {
    match v {
        Value::String(s) => s.len() as u64,
        Value::Array(all) => all.iter().map(text_in).sum(),
        Value::Object(o) => o.values().map(text_in).sum(),
        _ => 0,
    }
}

pub struct Meter {
    asked: Asked,
    model: Option<String>,
    usage: Usage,
    /// It has said something about what it uses.
    began: bool,
    /// It has said all of it.
    done: bool,
    over: bool,
    /// It said that it made nothing.
    nothing: bool,
    written: u64,
    line: Vec<u8>,
    /// The rest of a line that is too long.
    skip: bool,
}

impl Meter {
    pub fn new(asked: Asked) -> Self {
        Self {
            asked,
            model: None,
            usage: Usage::default(),
            began: false,
            done: false,
            over: false,
            nothing: false,
            written: 0,
            line: Vec::new(),
            skip: false,
        }
    }

    /// An answer that came in one piece.
    pub fn whole(&mut self, body: &[u8]) {
        let Ok(v) = serde_json::from_slice::<Value>(body) else {
            return;
        };
        match self.asked.provider {
            Anthropic => {
                self.model_is(&v["model"]);
                if v["usage"].is_object() {
                    self.usage.take(&v["usage"]);
                    self.began = true;
                    self.done = true;
                }
            }
            OpenAi => self.openai_is(&v),
            OpenRouter => self.openrouter_is(&v),
        }
    }

    /// The whole of an answer of OpenAI's, or the last event's.
    fn openai_is(&mut self, v: &Value) {
        self.model_is(&v["model"]);
        if let Some(name) = v["service_tier"].as_str() {
            self.usage.tier = Some(tier(name));
        }
        let output = v["output"].as_array();
        let searches = output.map_or(0, |o| o.iter().filter(|i| is_a_search(i)).count());
        self.usage.searches = self.usage.searches.max(searches as u64);
        if v["usage"].is_object() {
            self.usage.take_openai(&v["usage"], self.asked.kept_long);
            self.began = true;
            self.done = true;
        }
    }

    /// The whole of an answer of OpenRouter's, or a piece of one.
    fn openrouter_is(&mut self, v: &Value) {
        self.model_is(&v["model"]);
        if v["usage"].is_object() {
            self.usage.take_openrouter(&v["usage"]);
            self.done = self.usage.cost.is_some();
        }
    }

    /// The next piece of a stream, cut anywhere.
    pub fn piece(&mut self, mut bytes: &[u8]) {
        while let Some(end) = bytes.iter().position(|b| *b == b'\n') {
            let (part, rest) = bytes.split_at(end);
            bytes = &rest[1..];
            if self.skip {
                self.skip = false;
            } else if self.line.is_empty() {
                self.line_is(part);
            } else {
                self.line.extend_from_slice(part);
                let line = std::mem::take(&mut self.line);
                self.line_is(&line);
            }
        }
        if self.skip {
            return;
        }
        if self.line.len() + bytes.len() > MAX_LINE {
            self.written += self.line.len() as u64;
            self.line = Vec::new();
            self.skip = true;
        } else {
            self.line.extend_from_slice(bytes);
        }
    }

    fn line_is(&mut self, line: &[u8]) {
        let Some(data) = line.strip_prefix(b"data:") else {
            return;
        };
        if self.asked.provider == OpenRouter && data.trim_ascii() == b"[DONE]" {
            self.over = true;
            return;
        }
        let Ok(v) = serde_json::from_slice::<Value>(data) else {
            return;
        };
        match self.asked.provider {
            Anthropic => self.anthropic_says(&v),
            OpenAi => self.openai_says(&v),
            OpenRouter => {
                self.openrouter_is(&v);
                for choice in v["choices"].as_array().into_iter().flatten() {
                    self.written += text_in(&choice["delta"]);
                }
            }
        }
    }

    fn openai_says(&mut self, v: &Value) {
        let kind = v["type"].as_str().unwrap_or_default();
        match kind {
            "response.completed" | "response.incomplete" | "response.failed" => {
                self.openai_is(&v["response"]);
                self.over = true;
                // It failed before anything was made, as when too much was
                // asked at once.
                if kind == "response.failed" && !self.done && self.written == 0 {
                    self.nothing = true;
                    self.done = true;
                }
            }
            "response.output_item.done" if is_a_search(&v["item"]) => self.usage.searches += 1,
            _ if kind.ends_with(".delta") => {
                self.written += v["delta"].as_str().map_or(0, |s| s.len() as u64);
            }
            _ => {}
        }
    }

    fn anthropic_says(&mut self, v: &Value) {
        match v["type"].as_str() {
            Some("message_start") => {
                self.model_is(&v["message"]["model"]);
                self.usage.take(&v["message"]["usage"]);
                self.began = true;
            }
            Some("message_delta") if v["usage"].is_object() => {
                self.usage.take(&v["usage"]);
                self.began = true;
                self.done = true;
            }
            Some("content_block_delta") => {
                let delta = &v["delta"];
                for k in ["text", "partial_json", "thinking"] {
                    self.written += delta[k].as_str().map_or(0, |s| s.len() as u64);
                }
            }
            Some("message_stop") => self.over = true,
            _ => {}
        }
    }

    /// The stream has said that it is over.
    pub fn is_over(&self) -> bool {
        self.over && self.done
    }

    fn model_is(&mut self, v: &Value) {
        if let Some(m) = v.as_str().filter(|m| !m.is_empty() && m.len() <= 128) {
            self.model = Some(m.to_string());
        }
    }

    fn sum(&self, output: Option<u64>) -> (i64, Option<String>) {
        let u = &self.usage;
        let of = self.asked.provider;
        let main = self.model.as_deref().unwrap_or(&self.asked.model);
        if self.nothing {
            return (0, None);
        }
        if of == OpenRouter {
            return match u.cost {
                Some(cost) => (cost, None),
                None => (
                    self.asked.guess(output.unwrap_or(u.output)),
                    self.asked.no_price_for(main),
                ),
            };
        }
        let terms = u.tier.unwrap_or(Terms {
            fast: u.fast.unwrap_or(self.asked.terms.fast),
            us: u.us.unwrap_or(self.asked.terms.us),
            fastest: self.asked.terms.fastest,
        });
        let mut tokens = u.tokens();
        if let Some(output) = output {
            tokens.output = output;
        }
        let named = u
            .parts
            .iter()
            .filter_map(|(m, _)| m.as_deref())
            .chain([main]);
        let no_price_for = named.filter_map(|m| self.asked.no_price_for(m)).next();
        // The parts have what the whole leaves out, such as an adviser's.
        let parts: i64 = u
            .parts
            .iter()
            .map(|(m, t)| prices::cost(of, Some(m.as_deref().unwrap_or(main)), t, terms))
            .sum();
        let whole = prices::cost(of, Some(main), &tokens, terms);
        (
            parts.max(whole) + prices::searches(u.searches),
            no_price_for,
        )
    }

    /// It ended by itself. `took`: since it was sent.
    pub fn ended(self, took: Duration) -> Counted {
        if !self.done {
            return self.cut_short(took);
        }
        let (micros, no_price_for) = self.sum(None);
        Counted {
            micros,
            no_price_for,
            estimated: false,
        }
    }

    /// It was stopped, or the line dropped. All of them charge for what was
    /// made up to then, seen here or not.
    pub fn cut_short(self, took: Duration) -> Counted {
        let fast = if self.asked.terms.fast { 3.0 } else { 1.0 };
        let by_time = (took.as_secs_f64() * TOKENS_A_SECOND * fast).ceil() as u64;
        if self.usage.cost.is_some() || self.nothing {
            let (micros, no_price_for) = self.sum(None);
            return Counted {
                micros,
                no_price_for,
                estimated: false,
            };
        }
        let output = self
            .usage
            .output
            .max((self.written / 2).max(by_time).min(self.asked.max_tokens));
        if self.began {
            let (micros, no_price_for) = self.sum(Some(output));
            return Counted {
                micros,
                no_price_for,
                estimated: !self.done,
            };
        }
        // What it had already said that it searched for is charged as well.
        Counted {
            micros: self.asked.guess(output) + prices::searches(self.usage.searches),
            no_price_for: self.asked.no_price_for(&self.asked.model),
            estimated: true,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const NOW: Duration = Duration::ZERO;

    fn asked() -> Asked {
        Asked::read(
            Anthropic,
            &json!({
                "model": "claude-opus-5-6", "max_tokens": 1000, "stream": true,
                "messages": [{ "role": "user", "content": "Hello" }],
            }),
        )
    }

    fn event(v: Value) -> String {
        format!("event: {}\ndata: {v}\n\n", v["type"].as_str().unwrap())
    }

    fn start() -> String {
        event(json!({ "type": "message_start", "message": {
            "model": "claude-opus-5-6",
            "usage": {
                "input_tokens": 100, "output_tokens": 1,
                "cache_creation_input_tokens": 3000, "cache_read_input_tokens": 10_000,
                "cache_creation": {
                    "ephemeral_5m_input_tokens": 2000, "ephemeral_1h_input_tokens": 1000,
                },
            },
        }}))
    }

    fn text(s: &str) -> String {
        event(json!({
            "type": "content_block_delta", "index": 0,
            "delta": { "type": "text_delta", "text": s },
        }))
    }

    fn end(output: u64) -> String {
        event(json!({
            "type": "message_delta", "delta": { "stop_reason": "end_turn" },
            "usage": { "output_tokens": output },
        })) + &event(json!({ "type": "message_stop" }))
    }

    /// 100 in, 2000 kept for five minutes, 1000 for an hour, 10,000 read.
    const WENT_IN: i64 = 400 + 10_000 + 8_000 + 2_000;

    #[test]
    fn a_stream_is_counted_however_it_is_cut() {
        let all = format!("{}{}: ping\n\n{}", start(), text("Hi"), end(500));
        for size in [1, 7, 64, all.len()] {
            let mut m = Meter::new(asked());
            for piece in all.as_bytes().chunks(size) {
                m.piece(piece);
            }
            let c = m.ended(NOW);
            assert_eq!(c.micros, WENT_IN + 500 * 20, "in pieces of {size}");
            assert_eq!((c.no_price_for, c.estimated), (None, false));
        }
    }

    #[test]
    fn an_answer_in_one_piece_is_counted() {
        let mut m = Meter::new(asked());
        let body = json!({
            "model": "claude-sonnet-5-6",
            "usage": { "input_tokens": 10, "output_tokens": 20,
                       "server_tool_use": { "web_search_requests": 2 } },
        });
        m.whole(body.to_string().as_bytes());
        // By the model that answered, not the one that was asked.
        assert_eq!(m.ended(NOW).micros, 20 + 200 + 20_000);
    }

    #[test]
    fn a_cache_that_is_not_described_costs_the_dearer_price() {
        let mut m = Meter::new(asked());
        let body = json!({
            "model": "claude-opus-5-6",
            "usage": { "input_tokens": 0, "output_tokens": 0,
                       "cache_creation_input_tokens": 1000 },
        });
        m.whole(body.to_string().as_bytes());
        assert_eq!(m.ended(NOW).micros, 8_000);
    }

    #[test]
    fn every_model_that_worked_on_it_is_counted_at_its_own_price() {
        let mut m = Meter::new(asked());
        m.piece(start().as_bytes());
        m.piece(
            event(json!({ "type": "message_delta", "usage": {
                "input_tokens": 100, "output_tokens": 50,
                "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0,
                "cache_creation": {
                    "ephemeral_5m_input_tokens": 0, "ephemeral_1h_input_tokens": 0 },
                "iterations": [
                    { "type": "message", "input_tokens": 100, "output_tokens": 50 },
                    { "type": "advisor_message", "model": "claude-fable-5-2",
                      "input_tokens": 1000, "output_tokens": 100 },
                ],
            }}))
            .as_bytes(),
        );
        assert_eq!(m.ended(NOW).micros, (400 + 1_000) + (8_000 + 4_000));
    }

    #[test]
    fn a_model_without_a_price_is_said_so() {
        let mut a = asked();
        a.model = "claude-nova-9".into();
        let mut m = Meter::new(a);
        let body = json!({ "model": "claude-nova-9",
                           "usage": { "input_tokens": 1000, "output_tokens": 1000 } });
        m.whole(body.to_string().as_bytes());
        let c = m.ended(NOW);
        assert_eq!(c.no_price_for.as_deref(), Some("claude-nova-9"));
        assert_eq!(c.micros, 15_000 + 75_000);
    }

    #[test]
    fn an_answer_that_is_cut_short_is_not_free() {
        // Nothing came back at all.
        let c = Meter::new(asked()).cut_short(Duration::from_secs(2));
        assert!(c.estimated);
        assert!(c.micros >= 240 * 20, "{}", c.micros);

        // It had begun, and wrote faster than time tells.
        let mut m = Meter::new(asked());
        m.piece(start().as_bytes());
        m.piece(text(&"word ".repeat(200)).as_bytes());
        let c = m.cut_short(NOW);
        assert!(c.estimated);
        assert_eq!(c.micros, WENT_IN + 500 * 20);

        // Never more than it was allowed to write.
        let mut m = Meter::new(asked());
        m.piece(start().as_bytes());
        let c = m.cut_short(Duration::from_secs(3600));
        assert_eq!(c.micros, WENT_IN + 1000 * 20);

        // A stream that just stops, without its last count.
        let mut m = Meter::new(asked());
        m.piece(start().as_bytes());
        assert!(m.ended(Duration::from_secs(1)).estimated);
    }

    #[test]
    fn what_is_set_aside_covers_what_it_can_cost() {
        let body = json!({
            "model": "claude-opus-5-6", "max_tokens": 1000,
            "messages": [{ "role": "user", "content": "x".repeat(30_000) }],
        });
        let most = Asked::read(Anthropic, &body).at_most();
        assert!((80_000 + 20_000..110_000).contains(&most), "{most}");

        // A picture is no text.
        let picture = json!({
            "model": "claude-opus-5-6", "max_tokens": 0,
            "messages": [{ "role": "user", "content": [{ "type": "image", "source": {
                "type": "base64", "media_type": "image/png", "data": "A".repeat(200_000),
            }}]}],
        });
        assert!(Asked::read(Anthropic, &picture).at_most() < 50_000);
    }

    #[test]
    fn a_line_without_an_end_is_not_kept() {
        let mut m = Meter::new(asked());
        m.piece(start().as_bytes());
        for _ in 0..20 {
            m.piece(&vec![b'x'; 1024 * 1024]);
        }
        assert!(m.line.len() <= MAX_LINE);
        m.piece(b"\n");
        m.piece(end(5).as_bytes());
        assert_eq!(m.ended(NOW).micros, WENT_IN + 5 * 20);
    }

    fn codex(more: Value) -> Meter {
        let mut body = json!({
            "model": "gpt-6.2-sol", "stream": true,
            "input": [{ "type": "message", "role": "user", "content": "Hello" }],
        });
        for (k, v) in more.as_object().unwrap() {
            body[k] = v.clone();
        }
        Meter::new(Asked::read(OpenAi, &body))
    }

    fn completed(more: Value) -> String {
        let mut response = json!({
            "status": "completed", "model": "gpt-6.2-sol", "service_tier": "default",
            "usage": {
                "input_tokens": 10_000,
                "input_tokens_details": { "cached_tokens": 6_000, "cache_write_tokens": 3_000 },
                "output_tokens": 500,
            },
        });
        for (k, v) in more.as_object().unwrap() {
            response[k] = v.clone();
        }
        event(json!({ "type": "response.completed", "response": response }))
    }

    /// 1,000 in, 3,000 kept, 6,000 read, 500 out.
    const CODEX: i64 = 2_000 + 7_500 + 600 + 5_000;

    #[test]
    fn an_answer_of_openais_is_counted_from_its_last_event() {
        let all = event(json!({ "type": "response.output_text.delta", "delta": "Hi" }))
            + &completed(json!({}));
        for size in [1, 7, all.len()] {
            let mut m = codex(json!({}));
            for piece in all.as_bytes().chunks(size) {
                m.piece(piece);
            }
            assert!(m.is_over());
            let c = m.ended(NOW);
            assert_eq!(c.micros, CODEX, "in pieces of {size}");
            assert_eq!((c.no_price_for, c.estimated), (None, false));
        }
        // In one piece, and with two searches.
        let mut m = codex(json!({}));
        let whole = json!({
            "model": "gpt-6.2-sol",
            "output": [{ "type": "web_search_call" }, { "type": "message" },
                       { "type": "web_search_call" }],
            "usage": { "input_tokens": 1000, "output_tokens": 0,
                       "input_tokens_details": { "cache_write_tokens": 0 } },
        });
        m.whole(whole.to_string().as_bytes());
        assert_eq!(m.ended(NOW).micros, 2_000 + 20_000);
    }

    #[test]
    fn what_openai_says_of_its_speed_and_cache_counts() {
        let of = |asked: Value, answer: Value| {
            let mut m = codex(asked);
            m.piece(completed(answer).as_bytes());
            m.ended(NOW).micros
        };
        let none = json!({});
        assert_eq!(
            of(none.clone(), json!({ "service_tier": "priority" })),
            CODEX * 3
        );
        assert_eq!(
            of(none.clone(), json!({ "service_tier": "warp" })),
            CODEX * 6
        );
        // It was asked for, and wasn't given.
        let fast = json!({ "service_tier": "fast" });
        assert_eq!(of(fast.clone(), none.clone()), CODEX);
        // It doesn't say.
        assert_eq!(of(fast, json!({ "service_tier": null })), CODEX * 3);
        let long = json!({ "prompt_cache_options": { "ttl": "12h" } });
        assert_eq!(of(long, none.clone()), CODEX + 7_500);
        let not_said = json!({ "usage": { "input_tokens": 1000, "output_tokens": 0 } });
        assert_eq!(of(none, not_said), 2_500);
    }

    #[test]
    fn an_answer_of_openais_that_failed_or_was_cut_short() {
        let failed = event(json!({ "type": "response.failed", "response": {
            "status": "failed", "usage": null, "error": { "code": "rate_limit_exceeded" },
        }}));
        let mut m = codex(json!({}));
        m.piece(failed.as_bytes());
        let c = m.ended(Duration::from_secs(3));
        assert_eq!((c.micros, c.estimated), (0, false));

        let search = event(json!({
            "type": "response.output_item.done", "item": { "type": "web_search_call" },
        }));
        let words = event(json!({
            "type": "response.function_call_arguments.delta", "delta": "word ".repeat(200),
        }));
        for end in ["", failed.as_str()] {
            let mut m = codex(json!({}));
            m.piece(format!("{search}{words}{end}").as_bytes());
            let c = m.ended(NOW);
            assert!(c.estimated);
            assert!((15_000..16_000).contains(&c.micros), "{}", c.micros);
        }
    }

    #[test]
    fn what_is_set_aside_for_codex_is_near_what_it_can_cost() {
        let most = |v: Value| Asked::read(OpenAi, &v).at_most();
        let plain = most(json!({ "model": "gpt-6.2-sol", "input": "Hello" }));
        assert!((320_000..321_000).contains(&plain), "{plain}");
        // All that came before may come again.
        let more = most(json!({
            "model": "gpt-6.2-sol", "input": "Hello", "previous_response_id": "resp_1",
        }));
        assert!(more > 5_000_000, "{more}");
        let picture = most(json!({
            "model": "gpt-6.2-sol", "max_output_tokens": 0,
            "input": [{ "type": "message", "content": [{
                "type": "input_image",
                "image_url": format!("data:image/png;base64,{}", "A".repeat(3_000_000)),
            }]}],
        }));
        assert!(picture < 50_000, "{picture}");
    }

    fn opencode(listed: Option<Listed>) -> Meter {
        let body = json!({
            "model": "maker/model", "max_tokens": 1000, "stream": true,
            "messages": [{ "role": "user", "content": "x".repeat(3_000) }],
        });
        let mut asked = Asked::read(OpenRouter, &body);
        asked.listed = listed;
        Meter::new(asked)
    }

    fn chunk(v: Value) -> String {
        format!("data: {v}\n\n")
    }

    #[test]
    fn openrouter_says_itself_what_it_cost() {
        let text = chunk(json!({ "model": "maker/model",
            "choices": [{ "delta": { "content": "Hi", "reasoning": "Hm" } }] }));
        let of = |usage: Value| {
            let mut m = opencode(None);
            let last = chunk(json!({ "choices": [], "usage": usage }));
            m.piece(format!(": OPENROUTER PROCESSING\n\n{text}{last}").as_bytes());
            assert!(!m.is_over());
            m.piece(b"data: [DONE]\n\n");
            assert!(m.is_over());
            m
        };
        let c = of(json!({ "completion_tokens": 20, "cost": 0.0123 })).ended(NOW);
        assert_eq!(
            (c.micros, c.estimated, c.no_price_for),
            (12_300, false, None)
        );
        let c = of(json!({ "cost": 0.0000001 })).ended(NOW);
        assert_eq!(c.micros, 1);
        // A free one.
        let c = of(json!({ "cost": 0 })).ended(NOW);
        assert_eq!((c.micros, c.estimated), (0, false));
        let own = json!({
            "cost": 0.001, "is_byok": true,
            "cost_details": { "upstream_inference_cost": 0.02 },
        });
        assert_eq!(of(own).ended(NOW).micros, 21_000);
        // It was all there when the run was stopped.
        let c = of(json!({ "cost": 0.0123 })).cut_short(Duration::from_secs(60));
        assert_eq!((c.micros, c.estimated), (12_300, false));

        let mut m = opencode(None);
        m.whole(br#"{ "model": "maker/model", "usage": { "cost": 0.5 } }"#);
        assert_eq!(m.ended(NOW).micros, 500_000);
    }

    #[test]
    fn an_answer_of_openrouters_that_never_says_is_estimated() {
        let words = chunk(json!({ "choices": [{ "delta": { "content": "x".repeat(400) } }] }));
        let listed = Listed {
            input: 1_000,
            output: 5_000,
        };
        let mut m = opencode(Some(listed));
        m.piece(words.as_bytes());
        let c = m.ended(NOW);
        assert!(c.estimated && c.no_price_for.is_none());
        // About a thousand in, twice, and 200 out.
        assert!((3_000..3_300).contains(&c.micros), "{}", c.micros);

        let mut m = opencode(None);
        m.piece(words.as_bytes());
        let c = m.ended(NOW);
        assert_eq!(c.no_price_for.as_deref(), Some("maker/model"));
        assert!(c.micros > 45_000, "{}", c.micros);
    }
}
