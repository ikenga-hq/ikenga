//! What Claude Code writes about its sessions, for counting (WP-02): the line parser and the
//! usage mirror. What a session did, step by step, is `claude_sessions::replay`.

// The line parser moved to the ungated `server::shared::claude_sessions`
// (WP-19 slice 5b) — the daemon's session browser arm summarizes with it.
pub use crate::server::shared::claude_sessions::transcript_parser as parser;
pub mod usage;

pub use parser::{parse_line, TranscriptRecord};
pub use usage::{scan_and_mirror_transcripts, UsageSnapshot};
