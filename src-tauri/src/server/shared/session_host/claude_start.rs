//! What the person set for how Claude Code starts (`engines.claude*`), as far as it is this
//! side's to follow: the model of a conversation that names none, and the effort. The mode is
//! not: whoever starts a conversation names it, and one started by a program asks first
//! (docs/chat/spec.md §5.5).

use std::path::Path;

use serde_json::Value;

use crate::server::shared::chi_exec::ChiEnv;
use crate::server::shared::model_catalog;
use crate::server::shared::settings::{schema, scope};

/// Read each time, so a change counts from the next start. A file that can't be read is as if
/// nothing was set, and one written by hand gets no odd word onto a command line.
fn setting(home: Option<&Path>, field: &str) -> Option<String> {
    let document = match scope::read_document(&scope::personal_path(home?)) {
        Ok(document) => document?,
        Err(e) => {
            tracing::warn!("claude: {field} not read: {e}");
            return None;
        }
    };
    match document.get_field(field)? {
        Value::String(value) => Some(value.clone()),
        _ => None,
    }
}

/// The model for a conversation that names none, or `None` for Ikenga's own pick. An alias
/// becomes the model it stands for today, which the conversation then keeps.
pub(super) fn model(env: &ChiEnv) -> Option<String> {
    let set = setting(env.default_cwd.as_deref(), "engines.claudeModel")?;
    let known = model_catalog::find_model(&set).map(|m| m.id.clone());
    known.or_else(|| schema::is_model_name(&set).then_some(set))
}

/// `--effort <level>`, or nothing for the model's own.
pub(super) fn effort_args(env: &ChiEnv) -> Vec<String> {
    match setting(env.default_cwd.as_deref(), "engines.claudeEffort") {
        Some(e) if schema::CLAUDE_EFFORTS.contains(&e.as_str()) => vec!["--effort".into(), e],
        _ => Vec::new(),
    }
}

/// Claude's own setting "Enabled by default" for Claude in Chrome. It follows
/// that by itself only in a terminal; every other app has to ask for it.
pub(super) fn chrome(env: &ChiEnv) -> bool {
    let Some(home) = env.default_cwd.as_deref() else {
        return false;
    };
    std::fs::read(home.join(".claude.json"))
        .ok()
        .and_then(|raw| serde_json::from_slice::<Value>(&raw).ok())
        .is_some_and(|all| all["claudeInChromeDefaultEnabled"] == true)
}
