//! The services a server can share a key for, and the program each key is for.
//!
//! One program per service: a key of OpenAI's is for Codex, one of
//! OpenRouter's for OpenCode. What the program could be told to use besides
//! that stays the person's own.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
pub enum Provider {
    /// Also what is meant where nothing is said: it was the only one once.
    #[default]
    #[serde(rename = "anthropic")]
    Anthropic,
    #[serde(rename = "openai")]
    OpenAi,
    #[serde(rename = "openrouter")]
    OpenRouter,
}

use Provider::{Anthropic, OpenAi, OpenRouter};

impl Provider {
    pub const ALL: [Self; 3] = [Anthropic, OpenAi, OpenRouter];

    pub const fn as_str(self) -> &'static str {
        match self {
            Anthropic => "anthropic",
            OpenAi => "openai",
            OpenRouter => "openrouter",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|p| p.as_str() == s)
    }

    /// The engine that its key is for.
    pub const fn engine(self) -> &'static str {
        match self {
            Anthropic => "claude-code",
            OpenAi => "codex",
            OpenRouter => "opencode",
        }
    }

    pub fn of_engine(id: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|p| p.engine() == id)
    }

    const fn command(self) -> &'static str {
        match self {
            Anthropic => "claude",
            OpenAi => "codex",
            OpenRouter => "opencode",
        }
    }

    /// The one whose key a command could use.
    pub fn of_command(program: &str) -> Option<Self> {
        let name = program.rsplit(['/', '\\']).next().unwrap_or(program);
        Self::ALL.into_iter().find(|p| p.command() == name)
    }

    /// Who the key is from.
    pub const fn name(self) -> &'static str {
        match self {
            Anthropic => "Anthropic",
            OpenAi => "OpenAI",
            OpenRouter => "OpenRouter",
        }
    }

    /// As in "the shared … key".
    pub const fn key(self) -> &'static str {
        match self {
            Anthropic => "Claude",
            OpenAi => "OpenAI",
            OpenRouter => "OpenRouter",
        }
    }

    /// The program's own name.
    pub const fn program(self) -> &'static str {
        match self {
            Anthropic => "Claude",
            OpenAi => "Codex",
            OpenRouter => "OpenCode",
        }
    }

    /// Where its keys are made.
    pub const fn console(self) -> &'static str {
        match self {
            Anthropic => "the Claude Console",
            OpenAi => "OpenAI's platform settings",
            OpenRouter => "OpenRouter's settings",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_has_one_engine_and_one_command() {
        for p in Provider::ALL {
            assert_eq!(Provider::parse(p.as_str()), Some(p));
            assert_eq!(Provider::of_engine(p.engine()), Some(p));
            assert_eq!(serde_json::to_value(p).unwrap(), p.as_str());
        }
        assert_eq!(Provider::of_command("claude"), Some(Anthropic));
        assert_eq!(
            Provider::of_command("/home/a/.local/bin/codex"),
            Some(OpenAi)
        );
        assert_eq!(Provider::of_command("opencode"), Some(OpenRouter));
        for other in ["bash", "claude-code-router", "codex-mini", ""] {
            assert_eq!(Provider::of_command(other), None);
        }
    }
}
