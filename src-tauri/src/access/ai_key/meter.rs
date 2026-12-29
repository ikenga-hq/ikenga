//! Reads what an answer used while it goes by, streamed or whole, and works
//! out what it cost.
//!
//! Nothing is held back: the meter sees a copy of each piece on its way to
//! Claude Code. An answer that is cut short still costs what was made of it,
//! and then there is no final count. What was seen counts, and for the rest a
//! figure that is rather too high ([`Meter::cut_short`]).

use std::time::Duration;

use serde_json::Value;

use super::prices::{self, Terms, Tokens};

/// No event of a stream is longer. One that is goes by unread.
const MAX_LINE: usize = 16 * 1024 * 1024;
/// More than any model writes in a second.
const TOKENS_A_SECOND: f64 = 120.0;

/// What a request asks for, as far as its price depends on it.
#[derive(Debug, Clone, Default)]
pub struct Asked {
    pub model: String,
    pub max_tokens: u64,
    pub terms: Terms,
    /// Another model may answer instead.
    pub may_change: bool,
    /// At most this many tokens go in.
    pub input: u64,
}

/// The most tokens a request may bring that the meter believes: as many as
/// the longest context there is.
const MOST_INPUT: u64 = 1_000_000;
/// A picture or a page, however large the file is.
const A_FILE: u64 = 5_000;
const MOST_OUTPUT: u64 = 128_000;

impl Asked {
    pub fn read(body: &Value) -> Self {
        let text = |k: &str| body[k].as_str().unwrap_or_default();
        Self {
            model: text("model").to_string(),
            max_tokens: body["max_tokens"]
                .as_u64()
                .unwrap_or(MOST_OUTPUT)
                .min(1_000_000),
            terms: Terms {
                fast: text("speed") == "fast",
                us: text("inference_geo") == "us",
            },
            may_change: !body["fallbacks"].is_null(),
            input: (size(body) / 3).min(MOST_INPUT),
        }
    }

    fn priced_as(&self) -> Option<&str> {
        (!self.may_change).then_some(self.model.as_str())
    }

    /// As much as this can cost, or near it.
    pub fn at_most(&self) -> i64 {
        self.guess(self.max_tokens)
    }

    fn guess(&self, output: u64) -> i64 {
        let tokens = Tokens {
            write_1h: self.input,
            output,
            ..Tokens::default()
        };
        prices::cost(self.priced_as(), &tokens, self.terms)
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
        Value::Object(o) => o.iter().map(|(k, v)| k.len() as u64 + 3 + size(v)).sum(),
        _ => 6,
    }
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
    /// One for each model that worked on it, when it says so.
    parts: Vec<(Option<String>, Tokens)>,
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

pub struct Meter {
    asked: Asked,
    model: Option<String>,
    usage: Usage,
    /// It has said something about what it uses.
    began: bool,
    /// It has said all of it.
    done: bool,
    over: bool,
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
        self.model_is(&v["model"]);
        if v["usage"].is_object() {
            self.usage.take(&v["usage"]);
            self.began = true;
            self.done = true;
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
        let Ok(v) = serde_json::from_slice::<Value>(data) else {
            return;
        };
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
        let terms = Terms {
            fast: u.fast.unwrap_or(self.asked.terms.fast),
            us: u.us.unwrap_or(self.asked.terms.us),
        };
        let main = self.model.as_deref().unwrap_or(&self.asked.model);
        let mut tokens = u.tokens();
        if let Some(output) = output {
            tokens.output = output;
        }
        let named = u
            .parts
            .iter()
            .filter_map(|(m, _)| m.as_deref())
            .chain([main]);
        let no_price_for = named
            .filter(|m| !prices::is_known(m))
            .map(|m| m.chars().filter(|c| !c.is_control()).take(128).collect())
            .next();
        // The parts have what the whole leaves out, such as an adviser's.
        let parts: i64 = u
            .parts
            .iter()
            .map(|(m, t)| prices::cost(Some(m.as_deref().unwrap_or(main)), t, terms))
            .sum();
        let whole = prices::cost(Some(main), &tokens, terms);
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

    /// It was stopped, or the line dropped. Anthropic charges for what was
    /// made up to then, seen here or not.
    pub fn cut_short(self, took: Duration) -> Counted {
        let fast = if self.asked.terms.fast { 3.0 } else { 1.0 };
        let by_time = (took.as_secs_f64() * TOKENS_A_SECOND * fast).ceil() as u64;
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
        let no_price_for = (!prices::is_known(&self.asked.model)).then(|| {
            let shown = self.asked.model.chars().filter(|c| !c.is_control());
            shown.take(128).collect()
        });
        Counted {
            micros: self.asked.guess(output),
            no_price_for,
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
        Asked::read(&json!({
            "model": "claude-opus-5-6", "max_tokens": 1000, "stream": true,
            "messages": [{ "role": "user", "content": "Hello" }],
        }))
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
        let most = Asked::read(&body).at_most();
        assert!((80_000 + 20_000..110_000).contains(&most), "{most}");

        // A picture is no text.
        let picture = json!({
            "model": "claude-opus-5-6", "max_tokens": 0,
            "messages": [{ "role": "user", "content": [{ "type": "image", "source": {
                "type": "base64", "media_type": "image/png", "data": "A".repeat(200_000),
            }}]}],
        });
        assert!(Asked::read(&picture).at_most() < 50_000);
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
}
