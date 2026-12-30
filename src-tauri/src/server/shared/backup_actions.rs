//! A person's own shortcuts and actions in a backup, and what of them comes back.
//!
//! They live in `~/.ikenga/keybindings.json` and `actions.json`. An action of one's own runs
//! without asking, and a shortcut starts it with one press; and a backup may be from someone
//! else. So they come back in two parts, each of which the person agrees to by itself:
//!
//! - **Shortcuts**: keys and menus, and actions that only open something.
//! - **Commands**: every action that runs something and isn't here just as it is, whole; keys
//!   that would start one; and keys of names the backup doesn't explain.
//!
//! What stays out leaves nothing behind that points to it: a key for `deploy` never comes back
//! alone, to start whatever is called `deploy` here now or some day.
//!
//! What is here and unknown to the backup stays. Of the same name the backup's comes, and is
//! told as a change.
//!
//! What was shown is what comes: [`Preview::seen`] stands for all that was read and all that
//! would be written, and a restore has to name it.

use std::collections::BTreeSet;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use super::actions::schema::{
    classify_id, document_bytes, template_variables, validate_bytes, validate_document, FileKind,
    IdClass, ValidateContext, Validation,
};
use super::actions::scope::{personal_file, read_document_bytes_of};
use super::actions::trust::canonical_json;
use super::backup_paths::{is_network, is_other_home, names_home, Move};
use super::settings::SettingsScope;

pub const ACTIONS_ENTRY: &str = "actions.json";
pub const KEYS_ENTRY: &str = "keybindings.json";
pub const MAX_BYTES: u64 = 4 * 1024 * 1024;
/// More than this nobody reads before they agree, so it isn't offered.
const READABLE: usize = 20_000;

/// One press of keys, and where it counts.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Key {
    pub key: String,
    pub when: Option<String>,
    /// `mac` or `other`: only there.
    pub platform: Option<String>,
    /// Also while Ikenga isn't in front.
    pub everywhere: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct KeyChange {
    #[serde(flatten)]
    pub key: Key,
    /// What it does then, by its id; and its name, if it is one of the person's own.
    pub command: String,
    pub name: Option<String>,
    /// The key stops doing that.
    pub removes: bool,
    /// What it does here now.
    pub instead_of: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Before {
    pub name: String,
    pub run: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ActionChange {
    pub id: String,
    pub name: String,
    pub run: Value,
    /// The keys that start it afterwards, if the shortcuts come back too.
    pub keys: Vec<Key>,
    pub menus: Vec<String>,
    /// The one of the same name here, if that is another.
    pub before: Option<Before>,
    /// It is here just so; only a key for it is new.
    pub only_key: bool,
    /// It names a folder of the computer the backup is from, or one on yet another.
    pub elsewhere: bool,
    /// Parts of it that this Ikenga doesn't know, and a later one may.
    pub unknown: Map<String, Value>,
}

/// A key or a menu entry for a name that no action in the backup has: a project's, perhaps.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Loose {
    pub id: String,
    pub keys: Vec<Key>,
    pub menus: Vec<String>,
    /// Something else is called that here, so it stays out in any case.
    pub taken: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Problem {
    /// The file that can't be used is the one here, not the backup's.
    pub here: bool,
    pub file: String,
    pub why: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Preview {
    pub keys: Vec<KeyChange>,
    pub opens: Vec<ActionChange>,
    /// Menus that look different afterwards.
    pub menus: Vec<String>,
    pub commands: Vec<ActionChange>,
    pub loose: Vec<Loose>,
    /// Actions too long to be read before one agrees; they stay out.
    pub too_long: Vec<String>,
    pub problems: Vec<Problem>,
    pub seen: String,
}

/// The two parts, as the person ticked them.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Ticked {
    pub shortcuts: bool,
    pub commands: bool,
}

/// What a file is to be afterwards. `None`: as it is.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Outcome {
    pub actions: Option<Vec<u8>>,
    pub keys: Option<Vec<u8>>,
}

pub struct Planned {
    pub preview: Preview,
    both: Outcome,
    shortcuts: Outcome,
    commands: Outcome,
}

impl Planned {
    pub fn outcome(self, ticked: Ticked) -> Outcome {
        match (ticked.shortcuts, ticked.commands) {
            (true, true) => self.both,
            (true, false) => self.shortcuts,
            (false, true) => self.commands,
            (false, false) => Outcome::default(),
        }
    }
}

fn context(kind: FileKind) -> ValidateContext<'static> {
    ValidateContext {
        kind,
        scope: SettingsScope::Personal,
        user_action_ids: None,
    }
}

fn first_error(v: &Validation) -> Option<String> {
    v.errors
        .first()
        .map(|e| format!("{}: {}", e.path, e.message))
}

/// `None`: nothing of it can be used.
fn parse(kind: FileKind, bytes: Option<&[u8]>, here: bool) -> Result<Value, Problem> {
    let Some(bytes) = bytes else {
        return Ok(json!({ "version": 1 }));
    };
    let (document, v) = validate_bytes(context(kind), bytes);
    match (document, first_error(&v)) {
        (Some(document), None) => Ok(document),
        (_, why) => Err(Problem {
            here,
            file: kind.file_name().into(),
            why: why.unwrap_or_default(),
        }),
    }
}

/// The archive's two entries.
#[derive(Debug, Default)]
pub struct Archived {
    pub actions: Option<Vec<u8>>,
    pub keys: Option<Vec<u8>>,
}

/// What a restore would make of the shortcuts and actions at `home`. `from`: the home folder the
/// backup was made in. `None`: it holds none.
pub fn plan(
    archived: &Archived,
    from: Option<&str>,
    moved: Option<Move<'_>>,
    home: &Path,
) -> Result<Option<Planned>, String> {
    if archived.actions.is_none() && archived.keys.is_none() {
        return Ok(None);
    }
    let mut preview = Preview::default();
    let mut read_here = |kind: FileKind| {
        let read = read_document_bytes_of(&personal_file(home, kind));
        let read = read.map_err(|why| Problem {
            here: true,
            file: kind.file_name().into(),
            why,
        });
        let bytes = read.as_ref().ok().cloned().flatten();
        let parsed = read.and_then(|b| parse(kind, b.as_deref(), true));
        (bytes, parsed)
    };
    let (our_actions_bytes, our_actions) = read_here(FileKind::Actions);
    let (our_keys_bytes, our_keys) = read_here(FileKind::Keybindings);
    let their_actions = parse(FileKind::Actions, archived.actions.as_deref(), false);
    let their_keys = parse(FileKind::Keybindings, archived.keys.as_deref(), false);
    for problem in [&our_actions, &our_keys, &their_actions, &their_keys]
        .into_iter()
        .filter_map(|r| r.as_ref().err())
    {
        preview.problems.push(problem.clone());
    }
    // Into a file that can't be read nothing can be put. And a key can only be judged by the
    // action it starts.
    let (Ok(our_actions), Ok(our_keys), Ok(mut their_actions)) =
        (our_actions, our_keys, their_actions)
    else {
        preview.seen = seen(&preview, archived, &[]);
        return Ok(Some(Planned {
            preview,
            both: Outcome::default(),
            shortcuts: Outcome::default(),
            commands: Outcome::default(),
        }));
    };
    let their_keys = their_keys.unwrap_or_else(|_| json!({ "version": 1 }));
    if let Some(moved) = &moved {
        move_folders(&mut their_actions, moved);
    }
    let sides = Sides::new(&their_actions, &their_keys, &our_actions, &our_keys);
    let made = |shortcuts, commands| -> Result<Outcome, String> {
        let ticked = Ticked {
            shortcuts,
            commands,
        };
        Ok(Outcome {
            actions: changed(FileKind::Actions, &our_actions, sides.actions(ticked))?,
            keys: changed(FileKind::Keybindings, &our_keys, sides.keys(ticked))?,
        })
    };
    let (both, shortcuts, commands) = (made(true, true)?, made(true, false)?, made(false, true)?);

    let other = from.filter(|from| is_other_home(from, &home.to_string_lossy()));
    sides.tell(&mut preview, other);
    let outcomes = [&both, &shortcuts, &commands];
    let read = [&our_actions_bytes, &our_keys_bytes];
    let all: Vec<&Option<Vec<u8>>> = read
        .into_iter()
        .chain(outcomes.iter().flat_map(|o| [&o.actions, &o.keys]))
        .collect();
    preview.seen = seen(&preview, archived, &all);
    Ok(Some(Planned {
        preview,
        both,
        shortcuts,
        commands,
    }))
}

fn seen(preview: &Preview, archived: &Archived, rest: &[&Option<Vec<u8>>]) -> String {
    let mut all = Sha256::new();
    let told = serde_json::to_vec(preview).unwrap_or_default();
    let mut add = |bytes: Option<&[u8]>| {
        // How long it is, so that nothing can move from one to the next.
        all.update(bytes.map_or(u64::MAX, |b| b.len() as u64).to_le_bytes());
        all.update(bytes.unwrap_or_default());
    };
    add(Some(&told));
    add(archived.actions.as_deref());
    add(archived.keys.as_deref());
    for bytes in rest {
        add(bytes.as_deref());
    }
    hex::encode(all.finalize())
}

/// The bytes of `new`, if it is another than `old`.
fn changed(kind: FileKind, old: &Value, new: Value) -> Result<Option<Vec<u8>>, String> {
    if canonical_json(old) == canonical_json(&new) {
        return Ok(None);
    }
    if let Some(why) = first_error(&validate_document(context(kind), &new)) {
        return Err(format!(
            "{} couldn't be put together: {why}",
            kind.file_name()
        ));
    }
    document_bytes(kind, &new).map(Some)
}

/// Only what is a folder or an address as a whole. A command is never written anew: nobody could
/// tell what it would do.
fn move_folders(actions: &mut Value, moved: &Move<'_>) {
    let all = actions["actions"].as_array_mut().into_iter().flatten();
    for run in all.filter_map(|a| a.get_mut("run")) {
        for field in ["cwd", "url"] {
            if let Some(value) = run.get_mut(field) {
                moved.json(value);
            }
        }
    }
}

fn text<'a>(v: &'a Value, field: &str) -> &'a str {
    v[field].as_str().unwrap_or_default()
}

fn list<'a>(v: &'a Value, field: &str) -> &'a [Value] {
    v[field].as_array().map_or(&[], Vec::as_slice)
}

fn find<'a>(actions: &'a Value, id: &str) -> Option<&'a Value> {
    let mut all = list(actions, "actions").iter();
    all.find(|a| text(a, "id") == id)
}

fn same(a: &Value, b: &Value) -> bool {
    canonical_json(a) == canonical_json(b)
}

/// Opens something and does nothing else. An address on the web that takes something along, what
/// is selected or which file is open, sends it there.
fn only_opens(action: &Value) -> bool {
    let run = &action["run"];
    let url = text(run, "url").trim();
    let inside = (url.starts_with('/') && !url.starts_with("//")) || url.starts_with("pkg://");
    text(run, "kind") == "open"
        && unknown(action).is_empty()
        && (inside || template_variables(url).is_empty())
}

fn unknown(action: &Value) -> Map<String, Value> {
    const ACTION: [&str; 7] = [
        "id",
        "name",
        "icon",
        "description",
        "run",
        "placements",
        "scope",
    ];
    let run = &action["run"];
    let known: &[&str] = match text(run, "kind") {
        "chi" => &["kind", "target", "engineId", "seat", "prompt"],
        "shell" => &["kind", "command", "cwd", "confirm"],
        "iyke" => &["kind", "route", "method"],
        "skill" => &["kind", "skill"],
        "workflow" => &["kind", "workflow"],
        _ => &["kind", "url"],
    };
    let rest = |v: &Value, known: &[&str]| -> Vec<(String, Value)> {
        let all = v.as_object().into_iter().flatten();
        all.filter(|(k, _)| !known.contains(&k.as_str()))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect()
    };
    let of_run = rest(run, known);
    let mut all: Map<String, Value> = rest(action, &ACTION).into_iter().collect();
    all.extend(of_run.into_iter().map(|(k, v)| (format!("run.{k}"), v)));
    all
}

/// Every text in `v`, also the names of its parts.
fn texts<'a>(v: &'a Value, into: &mut Vec<&'a str>) {
    match v {
        Value::String(s) => into.push(s),
        Value::Array(all) => all.iter().for_each(|v| texts(v, into)),
        Value::Object(all) => all.iter().for_each(|(k, v)| {
            into.push(k);
            texts(v, into);
        }),
        _ => {}
    }
}

// ─── keys ────────────────────────────────────────────────────────────────────

/// A key as it is pressed here: `mod` is one of the others, and the order of the held ones is no
/// matter.
fn pressed(key: &str) -> String {
    let stroke = |stroke: &str| {
        let mut parts: Vec<&str> = stroke.split('+').collect();
        let last = parts.pop().unwrap_or_default();
        let mut held: BTreeSet<&str> = parts.into_iter().collect();
        if held.remove("mod") {
            held.insert(if cfg!(target_os = "macos") {
                "meta"
            } else {
                "ctrl"
            });
        }
        // Two keys that are written in two ways.
        let last = match last {
            "/" if held.remove("shift") => "?",
            "=" if held.remove("shift") => "plus",
            last => last,
        };
        let held: Vec<&str> = held.into_iter().collect();
        format!("{}+{last}", held.join("+"))
    };
    key.split(' ').map(stroke).collect::<Vec<_>>().join(" ")
}

struct Rule<'a> {
    rule: &'a Value,
    pressed: String,
    id: &'a str,
    removes: bool,
}

impl<'a> Rule<'a> {
    fn all(keys: &'a Value) -> Vec<Rule<'a>> {
        let all = list(keys, "bindings").iter();
        all.map(|rule| {
            let command = text(rule, "command");
            Rule {
                rule,
                pressed: pressed(text(rule, "key")),
                id: command.strip_prefix('-').unwrap_or(command),
                removes: command.starts_with('-'),
            }
        })
        .collect()
    }

    fn when(&self) -> Option<&'a str> {
        let when = self.rule["when"].as_str().map(str::trim);
        when.filter(|w| !w.is_empty() && *w != "always")
    }

    fn platform(&self) -> Option<&'a str> {
        self.rule["platform"].as_str()
    }

    fn everywhere(&self) -> bool {
        self.rule["scope"] == "os"
    }

    fn is(&self, other: &Rule<'_>) -> bool {
        self.id == other.id && self.removes == other.removes && self.where_() == other.where_()
    }

    fn where_(&self) -> (&str, Option<&str>, Option<&str>, bool) {
        (
            &self.pressed,
            self.when(),
            self.platform(),
            self.everywhere(),
        )
    }

    /// Whether `ours` no longer counts once this one does.
    fn takes(&self, ours: &Rule<'_>) -> bool {
        let covers = self.pressed == ours.pressed
            && self.when() == ours.when()
            && self.everywhere() == ours.everywhere()
            && (self.platform().is_none() || self.platform() == ours.platform());
        covers && !ours.removes && (self.id == ours.id) == self.removes
    }

    fn key(&self) -> Key {
        Key {
            key: text(self.rule, "key").into(),
            when: self.when().map(str::to_string),
            platform: self.platform().map(str::to_string),
            everywhere: self.everywhere(),
        }
    }

    /// Without parts that only a later Ikenga knows: those can't be told.
    fn plain(&self) -> Value {
        let known = ["key", "command", "when", "scope", "platform"];
        let all = self.rule.as_object().into_iter().flatten();
        let all = all.filter(|(k, _)| known.contains(&k.as_str()));
        Value::Object(all.map(|(k, v)| (k.clone(), v.clone())).collect())
    }
}

// ─── both sides ──────────────────────────────────────────────────────────────

/// What one of the backup's names stands for.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Means {
    /// Something of Ikenga or a package.
    Other,
    /// An action that only opens something. `here`: it is here just so.
    Opens {
        here: bool,
    },
    Runs {
        here: bool,
    },
    TooLong,
    /// No action of the backup has that name. `taken`: one here has.
    Unknown {
        taken: bool,
    },
}

struct Sides<'a> {
    theirs: &'a Value,
    ours: &'a Value,
    their_rules: Vec<Rule<'a>>,
    our_rules: Vec<Rule<'a>>,
    our_keys: &'a Value,
}

impl<'a> Sides<'a> {
    fn new(theirs: &'a Value, their_keys: &'a Value, ours: &'a Value, our_keys: &'a Value) -> Self {
        Sides {
            theirs,
            ours,
            their_rules: Rule::all(their_keys),
            our_rules: Rule::all(our_keys),
            our_keys,
        }
    }

    fn means(&self, id: &str) -> Means {
        let ours = find(self.ours, id);
        let Some(theirs) = find(self.theirs, id) else {
            return match classify_id(id) {
                IdClass::BareBuiltin | IdClass::DottedBuiltin | IdClass::Package => Means::Other,
                IdClass::User | IdClass::Invalid => Means::Unknown {
                    taken: ours.is_some(),
                },
            };
        };
        let here = ours.is_some_and(|ours| same(ours, theirs));
        let mut all = Vec::new();
        texts(theirs, &mut all);
        if !here && all.iter().map(|t| t.len()).sum::<usize>() > READABLE {
            Means::TooLong
        } else if only_opens(theirs) {
            Means::Opens { here }
        } else {
            Means::Runs { here }
        }
    }

    /// Whether the backup's action of this name comes.
    fn action_comes(&self, id: &str, ticked: Ticked) -> bool {
        match self.means(id) {
            Means::Opens { here } => !here && ticked.shortcuts,
            Means::Runs { here } => !here && ticked.commands,
            _ => false,
        }
    }

    /// Whether something that only names it, a key or an entry in a menu, may come.
    fn name_comes(&self, id: &str, ticked: Ticked) -> bool {
        ticked.shortcuts
            && match self.means(id) {
                Means::Other | Means::Opens { .. } => true,
                Means::Runs { .. } | Means::Unknown { taken: false } => ticked.commands,
                Means::TooLong | Means::Unknown { taken: true } => false,
            }
    }

    fn actions(&self, ticked: Ticked) -> Value {
        let mut made = self.ours.clone();
        let mut all = list(self.ours, "actions").to_vec();
        for theirs in list(self.theirs, "actions") {
            let id = text(theirs, "id");
            if !self.action_comes(id, ticked) {
                continue;
            }
            match all.iter_mut().find(|a| text(a, "id") == id) {
                Some(ours) => *ours = theirs.clone(),
                None => all.push(theirs.clone()),
            }
        }
        if !all.is_empty() || made.get("actions").is_some() {
            made["actions"] = all.into();
        }
        if ticked.shortcuts {
            for (menu, theirs) in self.theirs["menus"].as_object().into_iter().flatten() {
                if let Some(menu_made) = self.menu(menu, theirs, ticked) {
                    made["menus"][menu] = menu_made;
                }
            }
        }
        made
    }

    /// The backup's order and hidden entries of a menu, without names that don't come, and with
    /// those of today that it doesn't know.
    fn menu(&self, menu: &str, theirs: &Value, ticked: Ticked) -> Option<Value> {
        let ours = &self.ours["menus"][menu];
        let mut made = Map::new();
        for field in ["items", "hidden"] {
            let Some(all) = theirs[field].as_array() else {
                continue;
            };
            let id = |v: &Value| v.as_str().unwrap_or_default().to_string();
            let comes = |v: &&Value| id(v) == "---" || self.name_comes(&id(v), ticked);
            let mut comes: Vec<Value> = all.iter().filter(comes).cloned().collect();
            // Nothing of it is left: then it says nothing.
            if comes.iter().all(|v| v == "---") && !all.is_empty() {
                continue;
            }
            for ours in list(ours, field) {
                let id = id(ours);
                let own = classify_id(&id) == IdClass::User && find(self.ours, &id).is_some();
                if own && find(self.theirs, &id).is_none() && !comes.contains(ours) {
                    comes.push(ours.clone());
                }
            }
            made.insert(field.into(), comes.into());
        }
        (!made.is_empty()).then(|| Value::Object(made))
    }

    /// The backup's rules that come and aren't here.
    fn new_rules(&self, ticked: Ticked) -> Vec<&Rule<'a>> {
        let all = self.their_rules.iter();
        all.filter(|r| self.name_comes(r.id, ticked))
            .filter(|r| !self.our_rules.iter().any(|o| o.is(r)))
            .collect()
    }

    fn keys(&self, ticked: Ticked) -> Value {
        let new = self.new_rules(ticked);
        let mut made = self.our_keys.clone();
        if new.is_empty() {
            return made;
        }
        // Later ones win over earlier ones, so today's go first.
        let ours = self.our_rules.iter();
        let ours = ours.filter(|o| !new.iter().any(|n| n.takes(o)));
        let all = ours
            .map(|r| r.rule.clone())
            .chain(new.iter().map(|r| r.plain()));
        made["bindings"] = all.collect();
        made
    }

    // ─── what is told ────────────────────────────────────────────────────────

    fn tell(&self, preview: &mut Preview, from: Option<&str>) {
        let shortcuts = Ticked {
            shortcuts: true,
            commands: false,
        };
        let both = Ticked {
            commands: true,
            ..shortcuts
        };
        for rule in self.new_rules(shortcuts) {
            let instead = self.our_rules.iter().find(|o| rule.takes(o));
            preview.keys.push(KeyChange {
                key: rule.key(),
                command: rule.id.into(),
                name: find(self.theirs, rule.id).map(|a| text(a, "name").into()),
                removes: rule.removes,
                instead_of: instead.filter(|_| !rule.removes).map(|o| self.name(o.id)),
            });
        }
        let new = self.new_rules(both);
        let with = self.actions(both);
        for (menu, _) in with["menus"].as_object().into_iter().flatten() {
            let now = &self.ours["menus"][menu];
            if !same(&self.actions(shortcuts)["menus"][menu], now) {
                preview.menus.push(menu.clone());
            }
        }

        for action in list(self.theirs, "actions") {
            let id = text(action, "id");
            let new_key = new.iter().any(|r| r.id == id && !r.removes);
            let here = match self.means(id) {
                Means::TooLong => {
                    preview.too_long.push(text(action, "name").into());
                    continue;
                }
                Means::Opens { here: true } => continue,
                Means::Runs { here: true } if !new_key => continue,
                Means::Runs { here } | Means::Opens { here } => here,
                _ => continue,
            };
            // The ones of today that stay start it as well.
            let kept = self
                .our_rules
                .iter()
                .filter(|o| !new.iter().any(|n| n.takes(o)));
            let keys = kept.chain(new.iter().copied());
            let keys = keys
                .filter(|r| r.id == id && !r.removes)
                .map(Rule::key)
                .collect();
            let run = &action["run"];
            let mut said = Vec::new();
            texts(run, &mut said);
            let away = from.is_some_and(|from| said.iter().any(|t| names_home(t, from)));
            let change = ActionChange {
                id: id.into(),
                name: text(action, "name").into(),
                run: run.clone(),
                keys,
                menus: self.menus_of(id, action),
                before: find(self.ours, id).filter(|_| !here).map(|o| Before {
                    name: text(o, "name").into(),
                    run: o["run"].clone(),
                }),
                only_key: here,
                elsewhere: away || is_network(text(run, "cwd")),
                unknown: unknown(action),
            };
            if matches!(self.means(id), Means::Opens { .. }) {
                preview.opens.push(change);
            } else {
                preview.commands.push(change);
            }
        }

        let mut names: Vec<&str> = self.their_rules.iter().map(|r| r.id).collect();
        let menus = self.theirs["menus"].as_object();
        let entries = menus.into_iter().flatten().flat_map(|(_, menu)| {
            let all = list(menu, "items").iter().chain(list(menu, "hidden"));
            all.filter_map(Value::as_str)
        });
        names.extend(entries.filter(|id| *id != "---"));
        let mut told = BTreeSet::new();
        for id in names {
            let Means::Unknown { taken } = self.means(id) else {
                continue;
            };
            let keys = self.their_rules.iter().filter(|r| r.id == id && !r.removes);
            let keys: Vec<Key> = keys
                .filter(|r| !self.our_rules.iter().any(|o| o.is(r)))
                .map(Rule::key)
                .collect();
            let menus = self.menus_of(id, &Value::Null);
            if told.insert(id) && !(keys.is_empty() && menus.is_empty()) {
                preview.loose.push(Loose {
                    id: id.into(),
                    keys,
                    menus,
                    taken,
                });
            }
        }
    }

    fn name(&self, id: &str) -> String {
        let own = find(self.ours, id).map(|a| text(a, "name"));
        own.unwrap_or(id).into()
    }

    /// The menus of the backup in which `id` is an entry.
    fn menus_of(&self, id: &str, action: &Value) -> Vec<String> {
        let mut all: Vec<String> = list(action, "placements")
            .iter()
            .map(|p| text(p, "at").to_string())
            .collect();
        for (menu, theirs) in self.theirs["menus"].as_object().into_iter().flatten() {
            if list(theirs, "items").iter().any(|v| v == id) && !all.contains(menu) {
                all.push(menu.clone());
            }
        }
        all
    }
}

// ─── into a backup ───────────────────────────────────────────────────────────

/// The person's own files, as they are, for a backup; and what of them couldn't be taken along,
/// each in a sentence. A file with nothing in it isn't there: an Ikenga before this one refuses a
/// backup that has them.
pub fn read_for_backup(home: &Path) -> (Archived, Vec<String>) {
    let mut left_out = Vec::new();
    let mut read = |kind: FileKind, what: &str| {
        let path = personal_file(home, kind);
        let bytes = match read_document_bytes_of(&path) {
            Ok(bytes) => bytes?,
            // Ikenga itself doesn't use one it can't read, so it isn't worth the whole backup.
            Err(why) => {
                left_out.push(format!("Your {what} aren’t in it: {why}."));
                return None;
            }
        };
        if bytes.len() as u64 > MAX_BYTES {
            left_out.push(format!(
                "Your {what} aren’t in it: {} is too large.",
                path.display()
            ));
            return None;
        }
        (!is_empty(kind, &bytes)).then_some(bytes)
    };
    let archived = Archived {
        actions: read(FileKind::Actions, "actions"),
        keys: read(FileKind::Keybindings, "shortcuts"),
    };
    (archived, left_out)
}

fn is_empty(kind: FileKind, bytes: &[u8]) -> bool {
    let (document, v) = validate_bytes(context(kind), bytes);
    let said = ["$schema", "version"];
    v.is_ok()
        && document.is_some_and(|d| {
            let all = d.as_object().into_iter().flatten();
            all.filter(|(k, _)| !said.contains(&k.as_str()))
                .all(|(_, v)| match v {
                    Value::Array(all) => all.is_empty(),
                    Value::Object(all) => all.is_empty(),
                    _ => false,
                })
        })
}

#[cfg(test)]
#[path = "backup_actions_tests.rs"]
mod tests;
