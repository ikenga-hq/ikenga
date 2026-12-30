//! What Claude and OpenAI's models cost, to work out what a request on a
//! shared key did. OpenRouter says it itself with every answer.
//!
//! From Anthropic's own page, <https://platform.claude.com/docs/en/about-claude/pricing>,
//! and OpenAI's, <https://developers.openai.com/api/docs/pricing> with a page
//! for each model below <https://developers.openai.com/api/docs/models>, as
//! they were on [`AS_OF`]. Change both together. A model that isn't here is
//! counted at the highest price of its service that is, so a new one can't go
//! by for less than it costs.

use crate::server::shared::ai_provider::Provider;

/// The day the tables were read.
pub const AS_OF: &str = "2026-12-29";

/// Thousandths of a dollar for a million tokens, which is thousandths of a
/// micro-dollar for one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Rate {
    input: i64,
    /// Kept for five minutes, and at OpenAI for thirty.
    write_5m: i64,
    /// Kept for an hour, and at OpenAI for twelve.
    write_1h: i64,
    read: i64,
    output: i64,
}

const fn rate(input: i64, write_5m: i64, write_1h: i64, read: i64, output: i64) -> Rate {
    Rate {
        input,
        write_5m,
        write_1h,
        read,
        output,
    }
}

struct Model {
    /// Without the date some ids end in.
    ids: &'static [&'static str],
    rate: Rate,
    /// Above so many tokens in, all of the request costs this.
    long: Option<(u64, Rate)>,
    /// Fast mode costs so many times as much, caching included.
    fast: i64,
}

const fn model(ids: &'static [&'static str], rate: Rate) -> Model {
    Model {
        ids,
        rate,
        long: None,
        fast: 2,
    }
}

const CLAUDE: &[Model] = &[
    model(
        &["claude-fable-5-2", "claude-mythos-5-2"],
        rate(8_000, 10_000, 16_000, 200, 40_000),
    ),
    model(
        &["claude-fable-5-1", "claude-mythos-5-1"],
        rate(10_000, 12_500, 20_000, 250, 50_000),
    ),
    model(
        &["claude-fable-5", "claude-mythos-5"],
        rate(10_000, 12_500, 20_000, 1_000, 50_000),
    ),
    model(
        &["claude-opus-5-6", "claude-opus-5-5"],
        rate(4_000, 5_000, 8_000, 200, 20_000),
    ),
    model(
        &[
            "claude-opus-5",
            "claude-opus-4-8",
            "claude-opus-4-7",
            "claude-opus-4-6",
            "claude-opus-4-5",
        ],
        rate(5_000, 6_250, 10_000, 500, 25_000),
    ),
    model(
        &["claude-opus-4-1", "claude-opus-4", "claude-opus-4-0"],
        rate(15_000, 18_750, 30_000, 1_500, 75_000),
    ),
    model(
        &["claude-sonnet-5-6", "claude-sonnet-5-5"],
        rate(2_000, 2_500, 4_000, 100, 10_000),
    ),
    model(&["claude-sonnet-5"], rate(2_000, 2_500, 4_000, 200, 10_000)),
    model(
        &[
            "claude-sonnet-4-6",
            "claude-sonnet-4-5",
            "claude-sonnet-4",
            "claude-sonnet-4-0",
        ],
        rate(3_000, 3_750, 6_000, 300, 15_000),
    ),
    Model {
        ids: &["claude-haiku-5-5"],
        rate: rate(100, 125, 200, 10, 500),
        long: Some((100_000, rate(500, 625, 1_000, 50, 2_500))),
        fast: 2,
    },
    model(&["claude-haiku-4-5"], rate(1_000, 1_250, 2_000, 100, 5_000)),
];

/// Above 272,000 tokens in, a request costs twice as much for all that goes
/// in and half as much again for what comes out.
const fn openai(ids: &'static [&'static str], rate: Rate, fast: i64) -> Model {
    let Rate {
        input,
        write_5m,
        write_1h,
        read,
        output,
    } = rate;
    let long = self::rate(
        input * 2,
        write_5m * 2,
        write_1h * 2,
        read * 2,
        output * 3 / 2,
    );
    Model {
        ids,
        rate,
        long: Some((272_000, long)),
        fast,
    }
}

const OPENAI: &[Model] = &[
    // The page has 6.2 Astra in fast mode only, at three times this.
    openai(
        &[
            "gpt-6.3-astra",
            "gpt-6.2-astra",
            "gpt-6.3-astra-law",
            "gpt-6.3-astra-healthcare",
            "gpt-6.2-astra-healthcare",
        ],
        rate(8_000, 10_000, 20_000, 400, 40_000),
        3,
    ),
    openai(&["gpt-6.2-sol"], rate(2_000, 2_500, 5_000, 100, 10_000), 3),
    openai(&["gpt-6.1-sol"], rate(2_000, 2_500, 5_000, 100, 10_000), 2),
    openai(&["gpt-6.1-terra"], rate(1_000, 1_250, 2_500, 50, 5_000), 3),
    openai(
        &["gpt-6-astra", "gpt-6-rosalind"],
        rate(10_000, 12_500, 25_000, 1_000, 50_000),
        2,
    ),
    openai(&["gpt-6-sol"], rate(2_000, 2_500, 5_000, 200, 10_000), 2),
    openai(&["gpt-6-luna"], rate(100, 125, 250, 10, 500), 3),
    openai(
        &["gpt-6.2-cyber"],
        rate(40_000, 50_000, 100_000, 2_000, 200_000),
        3,
    ),
    openai(
        &["gpt-6-cyber"],
        rate(20_000, 25_000, 50_000, 2_000, 100_000),
        3,
    ),
    openai(
        &["gpt-5.6-sol", "gpt-5.6"],
        rate(5_000, 6_250, 12_500, 500, 30_000),
        2,
    ),
    openai(
        &["gpt-5.6-terra"],
        rate(2_000, 2_500, 5_000, 200, 12_000),
        3,
    ),
    openai(&["gpt-5.6-luna"], rate(200, 250, 500, 20, 1_200), 3),
    // These charge nothing for writing to the cache: it is input.
    openai(&["gpt-5.5"], rate(5_000, 5_000, 5_000, 500, 30_000), 3),
    openai(&["gpt-5.4"], rate(2_500, 2_500, 2_500, 250, 15_000), 3),
];

const fn models(of: Provider) -> &'static [Model] {
    match of {
        Provider::Anthropic => CLAUDE,
        Provider::OpenAi => OPENAI,
        Provider::OpenRouter => &[],
    }
}

/// OpenAI's fastest, or one that isn't known here.
const FASTEST: i64 = 6;
/// Inference in the US only: a tenth more.
const US: (i64, i64) = (11, 10);
/// $10 for a thousand web searches, at both.
const SEARCH: i64 = 10_000;

/// Tokens of one model.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Tokens {
    pub input: u64,
    pub write_5m: u64,
    pub write_1h: u64,
    pub read: u64,
    pub output: u64,
}

/// What a request asked for that changes its price.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Terms {
    pub fast: bool,
    pub fastest: bool,
    pub us: bool,
}

/// `claude-opus-4-5-20251101` → `claude-opus-4-5`, and
/// `gpt-5.5-2026-04-23` → `gpt-5.5`.
fn undated(id: &str) -> &str {
    let id = id.strip_suffix("[1m]").unwrap_or(id);
    let id = id.strip_suffix("-latest").unwrap_or(id);
    let day = |end: &str, shape: &str| {
        end.len() == shape.len()
            && end.bytes().zip(shape.bytes()).all(|(b, s)| match s {
                b'0' => b.is_ascii_digit(),
                s => b == s,
            })
    };
    ["-00000000", "-0000-00-00"]
        .iter()
        .find_map(|shape| {
            let (name, end) = id.split_at_checked(id.len().checked_sub(shape.len())?)?;
            day(end, shape).then_some(name)
        })
        .unwrap_or(id)
}

fn find(of: Provider, id: &str) -> Option<&'static Model> {
    let id = undated(id);
    models(of).iter().find(|m| m.ids.contains(&id))
}

/// The most anything in the table costs, and the most that fast mode does.
fn highest(of: Provider) -> (Rate, i64) {
    let all = || {
        models(of)
            .iter()
            .flat_map(|m| std::iter::once(m.rate).chain(m.long.map(|(_, r)| r)))
    };
    let most = |f: fn(Rate) -> i64| all().map(f).max().unwrap_or(0);
    let rate = rate(
        most(|r| r.input),
        most(|r| r.write_5m),
        most(|r| r.write_1h),
        most(|r| r.read),
        most(|r| r.output),
    );
    (rate, models(of).iter().map(|m| m.fast).max().unwrap_or(1))
}

pub fn is_known(of: Provider, model: &str) -> bool {
    find(of, model).is_some()
}

/// Millionths of a dollar, rounded up.
pub fn cost(of: Provider, model: Option<&str>, t: &Tokens, terms: Terms) -> i64 {
    // No answer has more than this. It keeps the sums within bounds.
    let n = |tokens: u64| tokens.min(1_000_000_000) as i64;
    let went_in = [t.input, t.write_5m, t.write_1h, t.read]
        .iter()
        .fold(0u64, |a, b| a.saturating_add(*b));
    let (r, fast) = match model.and_then(|m| find(of, m)) {
        Some(m) => match m.long {
            Some((above, long)) if went_in > above => (long, m.fast),
            _ => (m.rate, m.fast),
        },
        None => highest(of),
    };
    let mut sum = n(t.input) * r.input
        + n(t.write_5m) * r.write_5m
        + n(t.write_1h) * r.write_1h
        + n(t.read) * r.read
        + n(t.output) * r.output;
    if terms.fastest {
        sum *= FASTEST;
    } else if terms.fast {
        sum *= fast;
    }
    if terms.us {
        sum = up(sum * US.0, US.1);
    }
    up(sum, 1_000)
}

pub fn searches(n: u64) -> i64 {
    n.min(1_000_000) as i64 * SEARCH
}

fn up(a: i64, b: i64) -> i64 {
    (a + b - 1) / b
}

#[cfg(test)]
mod tests {
    use super::*;
    use Provider::{Anthropic, OpenAi};

    const M: u64 = 1_000_000;

    fn dollars(model: &str, t: Tokens, terms: Terms) -> f64 {
        cost(Anthropic, Some(model), &t, terms) as f64 / 1e6
    }

    /// Straight from the page.
    #[test]
    fn a_million_of_each_costs_what_the_page_says() {
        let one = |f: fn(&mut Tokens)| {
            let mut t = Tokens::default();
            f(&mut t);
            t
        };
        let each = [
            one(|t| t.input = M),
            one(|t| t.write_5m = M),
            one(|t| t.write_1h = M),
            one(|t| t.read = M),
            one(|t| t.output = M),
        ];
        for (model, prices) in [
            ("claude-fable-5-2", [8.0, 10.0, 16.0, 0.20, 40.0]),
            ("claude-fable-5-1", [10.0, 12.5, 20.0, 0.25, 50.0]),
            ("claude-fable-5", [10.0, 12.5, 20.0, 1.0, 50.0]),
            ("claude-opus-5-6", [4.0, 5.0, 8.0, 0.20, 20.0]),
            ("claude-opus-5", [5.0, 6.25, 10.0, 0.50, 25.0]),
            ("claude-opus-4-1", [15.0, 18.75, 30.0, 1.50, 75.0]),
            ("claude-sonnet-5-6", [2.0, 2.5, 4.0, 0.10, 10.0]),
            ("claude-sonnet-5", [2.0, 2.5, 4.0, 0.20, 10.0]),
            ("claude-sonnet-4-6", [3.0, 3.75, 6.0, 0.30, 15.0]),
            ("claude-haiku-4-5", [1.0, 1.25, 2.0, 0.10, 5.0]),
        ] {
            for (t, price) in each.iter().zip(prices) {
                assert_eq!(dollars(model, *t, Terms::default()), price, "{model} {t:?}");
            }
        }
    }

    #[test]
    fn a_long_prompt_to_haiku_costs_more_all_of_it() {
        let short = Tokens {
            input: 100_000,
            output: 1_000,
            ..Tokens::default()
        };
        let long = Tokens { read: 1, ..short };
        let plain = Terms::default();
        assert_eq!(
            cost(Anthropic, Some("claude-haiku-5-5"), &short, plain),
            10_500
        );
        // What comes from the cache counts towards the length.
        assert_eq!(
            cost(Anthropic, Some("claude-haiku-5-5"), &long, plain),
            52_501
        );
    }

    #[test]
    fn dates_fast_mode_the_us_and_searches() {
        let t = Tokens {
            output: M,
            ..Tokens::default()
        };
        let plain = Terms::default();
        assert_eq!(dollars("claude-opus-4-5-20251101", t, plain), 25.0);
        let fast = Terms {
            fast: true,
            ..plain
        };
        assert_eq!(dollars("claude-opus-5-5", t, fast), 40.0);
        let us = Terms { us: true, ..plain };
        assert_eq!(dollars("claude-opus-5-5", t, us), 22.0);
        assert_eq!(searches(1_000), 10_000_000);
    }

    #[test]
    fn a_model_nobody_knows_costs_the_most_there_is() {
        let t = Tokens {
            input: M,
            output: M,
            ..Tokens::default()
        };
        for id in ["claude-nova-9", "", "claude-opus-5-60", "gpt"] {
            assert!(!is_known(Anthropic, id));
            assert_eq!(dollars(id, t, Terms::default()), 90.0, "{id}");
        }
        assert_eq!(cost(Anthropic, None, &t, Terms::default()), 90_000_000);
        // Never less than a known one, whatever the mix.
        for m in CLAUDE {
            let known = cost(Anthropic, Some(m.ids[0]), &t, Terms::default());
            assert!(known <= 90_000_000);
        }
    }

    #[test]
    fn rounding_and_nonsense_stay_on_the_safe_side() {
        let one = Tokens {
            read: 1,
            ..Tokens::default()
        };
        assert_eq!(
            cost(Anthropic, Some("claude-opus-5-6"), &one, Terms::default()),
            1
        );
        let absurd = Tokens {
            input: u64::MAX,
            write_5m: u64::MAX,
            write_1h: u64::MAX,
            read: u64::MAX,
            output: u64::MAX,
        };
        let all = Terms {
            fast: true,
            fastest: true,
            us: true,
        };
        assert!(cost(Anthropic, None, &absurd, all) > 0);
    }

    /// Straight from OpenAI's pages.
    #[test]
    fn a_million_of_each_costs_what_openais_page_says() {
        let of = |model: &str, t: Tokens, terms: Terms| {
            assert!(is_known(OpenAi, model), "{model}");
            cost(OpenAi, Some(model), &t, terms) as f64 / 1e6
        };
        let plain = Terms::default();
        // Ten times a tenth: a million at once is a long one.
        let each = |f: fn(&mut Tokens, u64)| {
            let mut t = Tokens::default();
            f(&mut t, M / 10);
            t
        };
        for (model, [input, read, write, output]) in [
            ("gpt-6.3-astra", [8.0, 0.4, 10.0, 40.0]),
            ("gpt-6.2-sol", [2.0, 0.1, 2.5, 10.0]),
            ("gpt-6.1-terra", [1.0, 0.05, 1.25, 5.0]),
            ("gpt-6-astra", [10.0, 1.0, 12.5, 50.0]),
            ("gpt-6-sol", [2.0, 0.2, 2.5, 10.0]),
            ("gpt-6-luna", [0.1, 0.01, 0.125, 0.5]),
            ("gpt-5.6", [5.0, 0.5, 6.25, 30.0]),
            ("gpt-5.6-terra", [2.0, 0.2, 2.5, 12.0]),
            ("gpt-5.5-2026-04-23", [5.0, 0.5, 5.0, 30.0]),
        ] {
            let ten = |t| of(model, t, plain) * 10.0;
            assert_eq!(ten(each(|t, n| t.input = n)), input, "{model}");
            assert_eq!(ten(each(|t, n| t.read = n)), read, "{model}");
            assert_eq!(ten(each(|t, n| t.write_5m = n)), write, "{model}");
            assert_eq!(ten(each(|t, n| t.output = n)), output, "{model}");
        }
        let long = Tokens {
            input: 272_000,
            read: 728_000,
            output: M,
            ..Tokens::default()
        };
        let price = of("gpt-6.2-sol", long, plain);
        assert_eq!(price, 0.272 * 4.0 + 0.728 * 0.2 + 15.0);
        let fast = Terms {
            fast: true,
            ..plain
        };
        let t = Tokens {
            output: M,
            ..Tokens::default()
        };
        assert_eq!(of("gpt-6.2-sol", t, fast), 30.0);
        assert_eq!(of("gpt-6.1-sol", t, fast), 20.0);
        let fastest = Terms {
            fastest: true,
            ..plain
        };
        assert_eq!(of("gpt-6.1-sol", t, fastest), 60.0);
        // Claude's prices are no help with a model of OpenAI's.
        assert!(!is_known(Anthropic, "gpt-6.2-sol") && !is_known(OpenAi, "claude-opus-5-6"));
        assert_eq!(cost(OpenAi, Some("gpt-9"), &t, plain), 300_000_000);
    }
}
