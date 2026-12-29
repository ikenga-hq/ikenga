//! What Claude costs, to work out what a request on the shared key did.
//!
//! From Anthropic's own page, <https://platform.claude.com/docs/en/about-claude/pricing>,
//! as it was on [`AS_OF`]. Change both together. A model that isn't here is
//! counted at the highest price that is, so a new one can't go by for less
//! than it costs.

/// The day the table was read.
pub const AS_OF: &str = "2026-12-29";

/// Thousandths of a dollar for a million tokens, which is thousandths of a
/// micro-dollar for one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Rate {
    input: i64,
    write_5m: i64,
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
}

const fn model(ids: &'static [&'static str], rate: Rate) -> Model {
    Model {
        ids,
        rate,
        long: None,
    }
}

const MODELS: &[Model] = &[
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
    },
    model(&["claude-haiku-4-5"], rate(1_000, 1_250, 2_000, 100, 5_000)),
];

/// Fast mode costs twice as much, caching included.
const FAST: i64 = 2;
/// Inference in the US only: a tenth more.
const US: (i64, i64) = (11, 10);
/// $10 for a thousand web searches.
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
    pub us: bool,
}

/// `claude-opus-4-5-20251101` → `claude-opus-4-5`.
fn undated(id: &str) -> &str {
    let id = id.strip_suffix("[1m]").unwrap_or(id);
    match id.rsplit_once('-') {
        Some((name, end))
            if end == "latest" || (end.len() == 8 && end.bytes().all(|b| b.is_ascii_digit())) =>
        {
            name
        }
        _ => id,
    }
}

fn find(id: &str) -> Option<&'static Model> {
    let id = undated(id);
    MODELS.iter().find(|m| m.ids.contains(&id))
}

/// The most anything in the table costs.
fn highest() -> Rate {
    let all = || {
        MODELS
            .iter()
            .flat_map(|m| std::iter::once(m.rate).chain(m.long.map(|(_, r)| r)))
    };
    let most = |f: fn(Rate) -> i64| all().map(f).max().unwrap_or(0);
    rate(
        most(|r| r.input),
        most(|r| r.write_5m),
        most(|r| r.write_1h),
        most(|r| r.read),
        most(|r| r.output),
    )
}

pub fn is_known(model: &str) -> bool {
    find(model).is_some()
}

/// Millionths of a dollar, rounded up.
pub fn cost(model: Option<&str>, t: &Tokens, terms: Terms) -> i64 {
    // No answer has more than this. It keeps the sums within bounds.
    let n = |tokens: u64| tokens.min(1_000_000_000) as i64;
    let went_in = [t.input, t.write_5m, t.write_1h, t.read]
        .iter()
        .fold(0u64, |a, b| a.saturating_add(*b));
    let r = match model.and_then(find) {
        Some(m) => match m.long {
            Some((above, long)) if went_in > above => long,
            _ => m.rate,
        },
        None => highest(),
    };
    let mut sum = n(t.input) * r.input
        + n(t.write_5m) * r.write_5m
        + n(t.write_1h) * r.write_1h
        + n(t.read) * r.read
        + n(t.output) * r.output;
    if terms.fast {
        sum *= FAST;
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

    const M: u64 = 1_000_000;

    fn dollars(model: &str, t: Tokens, terms: Terms) -> f64 {
        cost(Some(model), &t, terms) as f64 / 1e6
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
        assert_eq!(cost(Some("claude-haiku-5-5"), &short, plain), 10_500);
        // What comes from the cache counts towards the length.
        assert_eq!(cost(Some("claude-haiku-5-5"), &long, plain), 52_501);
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
            us: false,
        };
        assert_eq!(dollars("claude-opus-5-5", t, fast), 40.0);
        let us = Terms {
            fast: false,
            us: true,
        };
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
            assert!(!is_known(id));
            assert_eq!(dollars(id, t, Terms::default()), 90.0, "{id}");
        }
        assert_eq!(cost(None, &t, Terms::default()), 90_000_000);
        // Never less than a known one, whatever the mix.
        for m in MODELS {
            let known = cost(Some(m.ids[0]), &t, Terms::default());
            assert!(known <= 90_000_000);
        }
    }

    #[test]
    fn rounding_and_nonsense_stay_on_the_safe_side() {
        let one = Tokens {
            read: 1,
            ..Tokens::default()
        };
        assert_eq!(cost(Some("claude-opus-5-6"), &one, Terms::default()), 1);
        let absurd = Tokens {
            input: u64::MAX,
            write_5m: u64::MAX,
            write_1h: u64::MAX,
            read: u64::MAX,
            output: u64::MAX,
        };
        let all = Terms {
            fast: true,
            us: true,
        };
        assert!(cost(None, &absurd, all) > 0);
    }
}
