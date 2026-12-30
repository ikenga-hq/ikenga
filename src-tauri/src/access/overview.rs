//! What the Access page shows: which keys are saved, and which packages and
//! agents can use which. Names only. Built from an installed package's
//! manifest and the names of the saved secrets, so it also works while the
//! secrets are locked. The desktop command (`commands::access_overview`)
//! collects the facts; nothing here reads a value.
//!
//! The ways and the order of places below are the ones the readers use:
//! `commands::pkg_content` (page), `commands::pkg_fetch` (call),
//! `commands::secrets::resolve_settings_secret_env` (start) and
//! `engines::openrouter_http` (conversation).

use serde::{Deserialize, Serialize};

use super::audit::keys::place;
use crate::pkg::manifest::Manifest;
use crate::secrets::scope::{glob_match, vault_key, Scope};

/// The package whose conversations Ikenga runs itself, with a saved key.
pub const OPENROUTER_PKG_ID: &str = "com.ikenga.engine-openrouter";
/// The key it uses when its manifest doesn't name one.
pub const OPENROUTER_KEY: &str = "OPENROUTER_API_KEY";

/// A saved key: its name and where it is kept.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedKey {
    pub name: String,
    /// `workspace`, `project`, `package`, or `none` for a name saved before
    /// keys had a place. On a server also `account`: set for one person.
    pub scope: &'static str,
    pub scope_id: Option<String>,
}

impl SavedKey {
    pub fn of(vault_name: &str) -> Self {
        let (name, scope, scope_id) = place(vault_name);
        Self {
            name,
            scope,
            scope_id,
        }
    }
}

/// How a package gets a key. The same words as `detail.how` in the log.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Way {
    /// Ikenga adds it to the package's web requests; the package never has it.
    Call,
    /// Its page gets it when it opens.
    Page,
    /// Its program gets it when it starts.
    Start,
    /// Ikenga uses it for conversations.
    Conversation,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum AskState {
    /// The key is saved where Ikenga looks for it.
    Can,
    /// It asks for the key, and none is saved.
    Missing,
    /// Ikenga doesn't give it keys this way: it isn't built in or signed.
    Untrusted,
    /// It asks for a key that its own permissions leave out.
    Undeclared,
    /// On a server: it has no program of its own there, and Ikenga hands keys
    /// to nothing else of a package.
    NotHere,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Ask {
    pub key: String,
    pub way: Way,
    pub state: AskState,
    /// Where the key it gets is kept.
    pub from: Option<SavedKey>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageAccess {
    pub id: String,
    pub name: String,
    pub project_id: Option<String>,
    pub asks: Vec<Ask>,
    /// Key names (or patterns) it lists as its own, with no way for Ikenga to
    /// hand them over.
    pub mentions: Vec<String>,
}

/// An agent with a name, and how many projects it has a place in.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentAccess {
    pub name: String,
    pub projects: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Overview {
    pub keys: Vec<SavedKey>,
    /// Secrets have a passphrase and are locked: nothing can use a key now.
    pub locked: bool,
    pub packages: Vec<PackageAccess>,
    /// Installed packages that couldn't be read, by id.
    pub unread: Vec<String>,
    pub agents: Vec<AgentAccess>,
}

/// Every saved name as a key, sorted by name and then by place.
pub fn saved_keys<S: AsRef<str>>(names: &[S]) -> Vec<SavedKey> {
    let mut keys: Vec<SavedKey> = names.iter().map(|n| SavedKey::of(n.as_ref())).collect();
    keys.sort_by(|a, b| (&a.name, a.scope, &a.scope_id).cmp(&(&b.name, b.scope, &b.scope_id)));
    keys
}

/// Agents by name, from one `(name, project)` for each place they have.
pub fn agents(seats: &[(String, String)]) -> Vec<AgentAccess> {
    let mut by: std::collections::BTreeMap<&str, std::collections::BTreeSet<&str>> =
        Default::default();
    for (name, project) in seats {
        by.entry(name).or_default().insert(project);
    }
    by.into_iter()
        .map(|(name, projects)| AgentAccess {
            name: name.to_string(),
            projects: projects.len(),
        })
        .collect()
}

/// The first of `places` where `key` is saved.
fn find<S: AsRef<str>>(names: &[S], key: &str, places: &[Scope]) -> Option<SavedKey> {
    places
        .iter()
        .flat_map(|scope| [vault_key(scope, key), key.to_string()])
        .find(|full| names.iter().any(|n| n.as_ref() == full))
        .map(|full| SavedKey::of(&full))
}

/// Which keys a package asks for, how each would reach it, and whether it can
/// have it. `trusted`: it is built in or signed, so it may get named secrets
/// and keys on its web requests.
pub fn package_access<S: AsRef<str>>(
    m: &Manifest,
    project_id: Option<String>,
    trusted: bool,
    names: &[S],
) -> PackageAccess {
    let own = Scope::pkg(&m.id);
    let shared_first = [Scope::Workspace, own.clone()];
    let globs = m.permissions.vault_keys.as_slice();
    let mut asks: Vec<Ask> = Vec::new();
    let mut ask = |key: &str, way: Way, places: &[Scope], held: Option<AskState>| {
        if key.is_empty() || asks.iter().any(|a| a.key == key && a.way == way) {
            return;
        }
        let from = held.is_none().then(|| find(names, key, places)).flatten();
        let state = held.unwrap_or(if from.is_some() {
            AskState::Can
        } else {
            AskState::Missing
        });
        asks.push(Ask {
            key: key.to_string(),
            way,
            state,
            from,
        });
    };
    let trust = (!trusted).then_some(AskState::Untrusted);

    let caps = m.capabilities.as_ref();
    if caps.is_some_and(|c| c.supabase.is_some()) {
        for key in ["VITE_SUPABASE_URL", "VITE_SUPABASE_ANON_KEY"] {
            ask(key, Way::Page, &[Scope::Workspace], None);
        }
    }
    let declared = caps
        .and_then(|c| c.secrets.as_ref())
        .map_or(&[][..], |s| &s.declarations[..]);
    for d in declared {
        let listed = globs.iter().any(|g| glob_match(g, &d.vault_key));
        let held = trust.or((!listed).then_some(AskState::Undeclared));
        ask(&d.vault_key, Way::Page, &[Scope::Workspace], held);
    }
    let http = caps.and_then(|c| c.http.as_ref());
    if let Some(name) = http.and_then(|h| h.auth_secret.as_deref()) {
        let key = declared
            .iter()
            .find(|d| d.name == name)
            .map_or(name, |d| d.vault_key.as_str());
        ask(key, Way::Call, &shared_first, trust);
    }
    for f in m.settings.iter().flat_map(|s| &s.schema) {
        if let ("secret", Some(env)) = (f.field_type.as_str(), f.env.as_deref()) {
            ask(env, Way::Start, std::slice::from_ref(&own), None);
        }
    }
    if m.id == OPENROUTER_PKG_ID {
        let key = m
            .engine
            .as_ref()
            .and_then(|e| e.onboarding.required_vault_keys.first())
            .map_or(OPENROUTER_KEY, String::as_str);
        ask(key, Way::Conversation, &shared_first, None);
    }

    let mentions = globs
        .iter()
        .map(|g| g.rsplit_once(':').map_or(g.as_str(), |(_, bare)| bare))
        .filter(|g| !asks.iter().any(|a| glob_match(g, &a.key)))
        .map(str::to_string)
        .collect();
    PackageAccess {
        id: m.id.clone(),
        name: m.name.clone(),
        project_id,
        asks,
        mentions,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn manifest(extra: serde_json::Value) -> Manifest {
        let mut m = json!({
            "id": "com.example.mail", "name": "Mail", "version": "1.0.0", "ikenga_api": "2"
        });
        m.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        serde_json::from_value(m).unwrap()
    }

    fn row(m: &Manifest, trusted: bool, names: &[&str]) -> Vec<(String, Way, AskState, String)> {
        package_access(m, None, trusted, names)
            .asks
            .into_iter()
            .map(|a| {
                let from = a.from.map(|f| f.scope.to_string()).unwrap_or_default();
                (a.key, a.way, a.state, from)
            })
            .collect()
    }

    fn is(key: &str, way: Way, state: AskState, from: &str) -> (String, Way, AskState, String) {
        (key.into(), way, state, from.into())
    }

    #[test]
    fn a_key_on_web_requests_is_looked_for_in_the_workspace_and_then_the_package() {
        let m = manifest(json!({
            "permissions": { "vault.keys": ["RESEND_*", "OTHER_KEY"] },
            "capabilities": {
                "http": { "auth_secret": "resend" },
                "secrets": { "declarations": [{ "name": "resend", "vault_key": "RESEND_API_KEY" }] }
            }
        }));
        use AskState::*;
        let shared = &[
            "workspace::RESEND_API_KEY",
            "pkg::com.example.mail::RESEND_API_KEY",
        ];
        assert_eq!(
            row(&m, true, shared),
            [
                is("RESEND_API_KEY", Way::Page, Can, "workspace"),
                is("RESEND_API_KEY", Way::Call, Can, "workspace"),
            ]
        );
        // Kept for the package alone: its web requests get it, its page doesn't.
        assert_eq!(
            row(&m, true, &shared[1..]),
            [
                is("RESEND_API_KEY", Way::Page, Missing, ""),
                is("RESEND_API_KEY", Way::Call, Can, "package"),
            ]
        );
        assert_eq!(
            row(&m, true, &["RESEND_API_KEY"])[1],
            is("RESEND_API_KEY", Way::Call, Can, "none")
        );
        // Another package's key, or a project's, never counts.
        let others = &[
            "pkg::com.other::RESEND_API_KEY",
            "project::p1::RESEND_API_KEY",
        ];
        assert!(row(&m, true, others).iter().all(|a| a.2 == Missing));
        // Not built in or signed: held back, saved or not.
        assert!(row(&m, false, shared)
            .iter()
            .all(|a| a.2 == Untrusted && a.3.is_empty()));
        assert_eq!(
            package_access(&m, None, true, shared).mentions,
            ["OTHER_KEY"]
        );
    }

    #[test]
    fn a_key_its_permissions_leave_out_is_not_given_to_its_page() {
        let m = manifest(json!({
            "capabilities": {
                "secrets": { "declarations": [{ "name": "k", "vault_key": "STRIPE_SECRET_KEY" }] }
            }
        }));
        assert_eq!(
            row(&m, true, &["workspace::STRIPE_SECRET_KEY"]),
            [is("STRIPE_SECRET_KEY", Way::Page, AskState::Undeclared, "")]
        );
    }

    #[test]
    fn a_setting_kept_as_a_secret_reaches_the_program_from_the_packages_own_place() {
        let m = manifest(json!({
            "settings": { "schema": [
                { "key": "fal", "type": "secret", "label": "Key", "env": "FAL_KEY" },
                { "key": "tone", "type": "string", "label": "Tone", "env": "TONE" }
            ] }
        }));
        use AskState::*;
        assert_eq!(
            row(&m, false, &["workspace::FAL_KEY"]),
            [is("FAL_KEY", Way::Start, Missing, "")]
        );
        assert_eq!(
            row(&m, false, &["pkg::com.example.mail::FAL_KEY"]),
            [is("FAL_KEY", Way::Start, Can, "package")]
        );
    }

    #[test]
    fn supabase_needs_no_trust_and_a_package_with_no_asks_has_none() {
        let m = manifest(json!({ "capabilities": { "supabase": { "required": true } } }));
        let asks = row(&m, false, &["VITE_SUPABASE_URL"]);
        assert_eq!(asks[0].2, AskState::Can);
        assert_eq!(asks[1].2, AskState::Missing);
        let none = package_access::<&str>(&manifest(json!({})), None, true, &[]);
        assert!(none.asks.is_empty() && none.mentions.is_empty());
    }

    #[test]
    fn names_become_keys_and_seats_become_agents() {
        let keys = saved_keys(&["workspace::B", "A", "pkg::com.x::A"]);
        let view: Vec<_> = keys.iter().map(|k| (k.name.as_str(), k.scope)).collect();
        assert_eq!(view, [("A", "none"), ("A", "package"), ("B", "workspace")]);
        let seat = |n: &str, p: &str| (n.to_string(), p.to_string());
        assert_eq!(
            agents(&[
                seat("Coordinator", "p2"),
                seat("Builder", "p1"),
                seat("Coordinator", "p1")
            ]),
            [
                AgentAccess {
                    name: "Builder".into(),
                    projects: 1
                },
                AgentAccess {
                    name: "Coordinator".into(),
                    projects: 2
                },
            ]
        );
    }
}
