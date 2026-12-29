//! Past sessions in WSL, from Windows.
//!
//! `wsl.exe -l --running -q` says which distributions run, without starting one. In each of those
//! one small program is started: `sh` with a fixed script, as in [`super::super::wsl_record`]. It
//! lists the records, and gives out the first and the last piece of those that aren't known yet.
//! One that sleeps is only looked into when a person asks for that: it wakes it.

use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::time::Duration;

use serde::Serialize;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt};

use super::{drop_rows, edges, keep, kept, place_in, session_of, Edges, Found, Kept, EDGE};
use crate::db::PaDb;
use crate::executor::SpawnSpec;
use crate::server::shared::claude_sessions::replay::KEPT_DAYS;
use crate::server::shared::claude_sessions::wsl_record::{Way, OPTS};
use crate::server::shared::wsl::parse_distro_list;
use crate::server::shared::wsl_health::valid_distro_name;

const TO_ANSWER: Duration = Duration::from_secs(20);
/// Kept in one go: what was read isn't lost when it stops halfway.
const AT_ONCE: usize = 200;
/// Somebody's text: no line of the list is longer.
const LINE: u64 = 16 * 1024;

/// First where Claude's records are, and for how many days they are kept if somebody set that; then `<size> <seconds> ./<project>/<session>.jsonl` for each,
/// then `.`. After that, for each such path on its input: `<head> <tail>` and as many bytes. No
/// link is followed, and no other file is given out.
const SCRIPT: &str = r#"
cd "$HOME/.claude/projects" 2>/dev/null || { echo none; exit 0; }
printf '%s\n' "$HOME/.claude/projects"
echo "days $(grep -o '"cleanupPeriodDays"[[:space:]]*:[[:space:]]*[0-9]*' ../settings.json 2>/dev/null | head -n 1 | tr -dc 0-9)"
find . -mindepth 2 -maxdepth 2 -type f -name '*.jsonl' -exec stat -c '%s %Y %n' {} + 2>/dev/null
echo .
while IFS= read -r f; do
  case "$f" in
    */../*|./*/*/*) echo 0 0; continue;;
    ./*/*.jsonl) ;;
    *) echo 0 0; continue;;
  esac
  d="${f%/*}"
  [ -f "$f" ] && [ ! -L "$f" ] && [ ! -L "$d" ] && s=$(stat -c %s "$f") || { echo 0 0; continue; }
  h=$s; t=0
  [ "$s" -gt "$1" ] && { h=$1; t=$1; }
  echo "$h $t"
  head -c "$h" "$f"
  [ "$t" -eq 0 ] || tail -c "+$((s - t + 1))" "$f" | head -c "$t"
done
"#;

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Look {
    /// Something in the list is another now.
    pub changed: bool,
    /// Those that weren't looked into, as they don't run.
    pub asleep: Vec<String>,
    /// Those where it didn't work.
    pub failed: Vec<String>,
}

/// Look into the distributions that run, or into all of them if `wake`.
pub async fn look(db: &PaDb, wake: bool) -> Result<Look, String> {
    let mut out = Look::default();
    let Ok(way) = Way::windows() else {
        return Ok(out);
    };
    let all = names(&way, &["-l", "-q"]).await;
    let running = names(&way, &["-l", "--running", "-q"]).await;
    for distro in all.into_iter().filter(|d| valid_distro_name(d)) {
        if !wake && !running.contains(&distro) {
            out.asleep.push(distro);
            continue;
        }
        match look_in(db, &way, &distro).await {
            Ok(changed) => out.changed |= changed,
            Err(e) => {
                tracing::warn!(target: "ikenga::wsl", "past sessions in {distro}: {e}");
                out.failed.push(distro);
            }
        }
    }
    Ok(out)
}

/// None running is an error to `wsl.exe`, with a sentence for a person. That isn't a name.
async fn names(way: &Way, args: &[&str]) -> Vec<String> {
    let mut spec = SpawnSpec::new(way.program());
    spec.args(args);
    let Ok(child) = crate::executor::current().spawn_piped(spec, OPTS) else {
        return Vec::new();
    };
    match tokio::time::timeout(TO_ANSWER, child.wait_with_output()).await {
        Ok(Ok(out)) if out.status.success() => parse_distro_list(&out.stdout),
        _ => Vec::new(),
    }
}

struct Inside {
    child: tokio::process::Child,
    to: tokio::process::ChildStdin,
    from: tokio::io::BufReader<tokio::process::ChildStdout>,
}

impl Inside {
    fn start(way: &Way, distro: &str) -> Result<Self, String> {
        let mut spec = SpawnSpec::new(way.program());
        for a in way.inside(Some(distro), SCRIPT, [OsString::from(EDGE.to_string())]) {
            spec.arg(a);
        }
        let mut child = crate::executor::current()
            .spawn_piped(spec, OPTS)
            .map_err(|e| e.to_string())?;
        match (child.stdin.take(), child.stdout.take()) {
            (Some(to), Some(from)) => Ok(Inside {
                child,
                to,
                from: tokio::io::BufReader::new(from),
            }),
            _ => Err("it has no input or output".into()),
        }
    }

    /// `None`: it is over.
    async fn line(&mut self, limit: Duration) -> Result<Option<String>, String> {
        let mut bytes = Vec::new();
        let mut from = (&mut self.from).take(LINE);
        let read = from.read_until(b'\n', &mut bytes);
        let n = tokio::time::timeout(limit, read)
            .await
            .map_err(|_| "it didn't answer in time".to_string())?
            .map_err(|e| e.to_string())?;
        // A name that isn't text is nobody's session.
        let line = String::from_utf8_lossy(&bytes);
        Ok((n > 0).then(|| line.trim_end_matches(['\n', '\r']).to_string()))
    }

    async fn edges(&mut self, path: &str, dir: &str) -> Result<Edges, String> {
        let asked = format!("{path}\n");
        self.to
            .write_all(asked.as_bytes())
            .await
            .map_err(|e| e.to_string())?;
        let said = self.line(TO_ANSWER).await?.ok_or("it stopped")?;
        let sizes = said.split_once(' ').map(|(h, t)| (h.parse(), t.parse()));
        let Some((Ok(h), Ok(t))) = sizes else {
            return Err("it answered something else".into());
        };
        let (h, t): (usize, usize) = (h, t);
        if h > EDGE || t > EDGE {
            return Err("it answered something else".into());
        }
        let mut bytes = vec![0; h + t];
        tokio::time::timeout(TO_ANSWER, self.from.read_exact(&mut bytes))
            .await
            .map_err(|_| "it didn't answer in time".to_string())?
            .map_err(|e| e.to_string())?;
        let (head, tail) = bytes.split_at(h);
        Ok(edges(head, if t > 0 { tail } else { head }, dir))
    }
}

/// `12 1767000000 ./-home-ada-site/<session>.jsonl`
fn found_in(place: &str, root: &str, line: &str) -> Option<(Found, String)> {
    let mut parts = line.splitn(3, ' ');
    let size: i64 = parts.next()?.parse().ok()?;
    let seconds: i64 = parts.next()?.parse().ok()?;
    let path = parts.next()?;
    let (dir, file) = path.strip_prefix("./")?.split_once('/')?;
    let session = session_of(file)?;
    if dir.is_empty() || dir == ".." || path.contains(char::is_control) {
        return None;
    }
    let found = Found {
        place: place.into(),
        path: format!("{root}/{dir}/{file}"),
        session: session.into(),
        size: Some(size),
        mtime: Some(seconds.checked_mul(1000)?),
    };
    Some((found, path.into()))
}

/// Whether anything is new or gone.
async fn look_in(db: &PaDb, way: &Way, distro: &str) -> Result<bool, String> {
    let pool = db.ensure_pool().await.map_err(|e| e.to_string())?;
    let place = place_in(Some(distro));
    let mut inside = Inside::start(way, distro)?;
    let root = inside.line(way.to_start()).await?.ok_or("it stopped")?;
    let mut there = Vec::new();
    let mut days = KEPT_DAYS;
    // Without that folder there are none.
    if root != "none" {
        if !root.starts_with('/') || !root.ends_with("/projects") {
            return Err("it answered something else".into());
        }
        loop {
            match inside.line(TO_ANSWER).await? {
                None => return Err("it stopped".into()),
                Some(l) if l == "." => break,
                Some(l) => match l.strip_prefix("days ") {
                    Some(set) => days = set.parse().unwrap_or(days),
                    None => there.extend(found_in(&place, &root, &l)),
                },
            }
        }
    }
    let known = kept(&pool).await?;
    // Where the hook didn't say in which one it is, this is the same.
    let unnamed = place_in(None);
    let sessions: HashSet<&str> = there.iter().map(|(f, _)| f.session.as_str()).collect();
    let paths: HashSet<&str> = there.iter().map(|(f, _)| f.path.as_str()).collect();
    let gone: Vec<Found> = known
        .iter()
        .map(|k| &k.found)
        .filter(|f| match f.place == place {
            true => !paths.contains(f.path.as_str()),
            false => f.place == unnamed && sessions.contains(f.session.as_str()),
        })
        .cloned()
        .collect();
    let mine: HashMap<&str, &Kept> = known
        .iter()
        .filter(|k| k.found.place == place)
        .map(|k| (k.found.path.as_str(), k))
        .collect();
    let new: Vec<&(Found, String)> = there
        .iter()
        .filter(|(f, _)| !mine.get(f.path.as_str()).is_some_and(|k| k.is_of(f)))
        .collect();
    if !gone.is_empty() {
        drop_rows(&pool, &gone).await?;
    }
    for some in new.chunks(AT_ONCE) {
        let mut read = Vec::new();
        for (found, path) in some {
            let dir = path[2..].split('/').next().unwrap_or_default();
            read.push((found.clone(), inside.edges(path, dir).await?));
        }
        keep(&pool, &read, Some(days)).await?;
    }
    let Inside {
        mut child,
        to,
        from,
    } = inside;
    drop((to, from));
    let _ = tokio::time::timeout(Duration::from_secs(3), child.wait()).await;
    Ok(!new.is_empty() || !gone.is_empty())
}

#[cfg(test)]
#[path = "wsl_tests.rs"]
mod tests;
