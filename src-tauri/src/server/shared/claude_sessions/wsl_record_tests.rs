use super::super::replay::{self, Agent, Place};
use serde_json::json;
use super::*;
use std::path::{Path, PathBuf};

const ID: &str = "11111111-2222-4333-8444-555555555555";
const TRUE_ONE: &str = include_str!("../testdata/claude-record.jsonl");

/// In the place of `wsl.exe`: notes that it was started and with what, and then does what WSL
/// does with `-e`.
const STAND_IN: &str = r#"PATH=/usr/bin:/bin:$PATH
echo "$$ $1 $2 $3 $4 $5" >> "$0"
while [ "$1" != -e ]; do shift; done
shift
exec "$@""#;

thread_local! {
    /// Instead of the way Windows has.
    pub(super) static WAY: std::cell::RefCell<Option<Way>> = const { std::cell::RefCell::new(None) };
}

struct Wsl {
    home: tempfile::TempDir,
    on: tokio::runtime::Runtime,
    sh: PathBuf,
}

/// The shell that Git brings to Windows. `None`: not here, which on the runner is a failure.
pub(in super::super) fn shell() -> Option<PathBuf> {
    if cfg!(unix) {
        return Some("sh".into());
    }
    let git = Path::new(r"C:\Program Files\Git\usr\bin\sh.exe");
    let runner = std::env::var_os("GITHUB_ACTIONS").is_some();
    assert!(git.is_file() || !runner, "no shell, so nothing was tested");
    git.is_file().then(|| git.to_path_buf())
}

impl Wsl {
    fn new(record: &str) -> Option<Self> {
        let sh = shell()?;
        let home = tempfile::tempdir().unwrap();
        let on = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        let w = Wsl { home, on, sh };
        std::fs::create_dir_all(w.file().parent().unwrap()).unwrap();
        std::fs::write(w.file(), record).unwrap();
        Some(w)
    }

    fn root(&self) -> PathBuf {
        self.home.path().join(".claude/projects")
    }

    fn file(&self) -> PathBuf {
        self.root()
            .join(format!("-home-ada-it's $(here)/{ID}.jsonl"))
    }

    /// As it is called inside: `C:\x` is `/c/x` to Git's shell.
    fn inside(&self, path: &Path) -> String {
        let p = path.to_string_lossy().replace('\\', "/");
        match p.split_once(":/") {
            Some((drive, rest)) => format!("/{}/{rest}", drive.to_lowercase()),
            None => p,
        }
    }

    fn at(&self) -> InWsl {
        InWsl {
            distro: Some("Ubuntu".into()),
            record: self.inside(&self.file()),
        }
    }

    fn way(&self, script: &str) -> Way {
        let log = self.inside(&self.home.path().join("started"));
        Way {
            program: self.sh.clone().into(),
            before: vec!["-c".into(), script.into(), log.into()],
            to_start: Duration::from_secs(20),
            unused: Duration::from_secs(20),
        }
    }

    fn find(&self, way: Way) -> Result<(WslRecord, u64), Not> {
        let _on = self.on.enter();
        find_by(way, Asked::of(&self.at(), ID, None).unwrap())
    }

    fn look(&self) -> Result<(WslRecord, u64), Not> {
        self.find(self.way(STAND_IN))
    }

    fn all(&self) -> Vec<u8> {
        let mut all = Vec::new();
        let (record, _) = self.look().unwrap();
        record.opened(0).read_to_end(&mut all).unwrap();
        all
    }

    /// Each line: its process, and the first five arguments.
    fn started(&self) -> Vec<String> {
        let log = std::fs::read_to_string(self.home.path().join("started")).unwrap_or_default();
        log.lines().map(String::from).collect()
    }
}

#[test]
fn a_record_is_read_as_it_is_by_one_program() {
    let long = format!("{TRUE_ONE}{}\n", "ü\0\r".repeat(3_000_000));
    let Some(w) = Wsl::new(&long) else { return };
    let (record, size) = w.look().unwrap();
    assert_eq!(size, long.len() as u64);
    assert!(w.all() == long.as_bytes());
    let mut rest = Vec::new();
    record.opened(size - 5).read_to_end(&mut rest).unwrap();
    assert_eq!(rest, long.as_bytes()[long.len() - 5..]);
    rest.clear();
    record.opened(size + 5).read_to_end(&mut rest).unwrap();
    assert_eq!(rest, b"");

    // It goes on, and nothing new is started for that.
    let mut f = std::fs::OpenOptions::new()
        .append(true)
        .open(w.file())
        .unwrap();
    io::Write::write_all(&mut f, b"more\n").unwrap();
    assert_eq!(w.look().unwrap().1, size + 5);
    let started = w.started();
    assert_eq!(started.len(), 1, "{started:?}");
    assert!(started[0].ends_with(" -d Ubuntu --cd / -e"), "{started:?}");
}

#[test]
fn what_is_told_of_it_is_the_same_as_of_one_here() {
    let Some(w) = Wsl::new(TRUE_ONE) else { return };
    let _on = w.on.enter();
    let here = w.root();
    let there = w.at();
    let way = w.way(STAND_IN);
    WAY.set(Some(way));
    {
        let page = replay::page(Place::Wsl(&there), ID, 0).unwrap();
        assert_eq!(page.status, "ok");
        assert!(page.entries.len() > 20);
        assert_eq!(page, replay::page(&here, ID, 0).unwrap());
        for e in &page.entries {
            let step = |p: Place<'_>| replay::detail(p, ID, e.off, e.part, None, 0);
            assert_eq!(step(Place::Wsl(&there)), step(Place::Here(&here)));
        }
        let found = |p: Place<'_>| replay::search(p, ID, "probe", 0).unwrap();
        assert!(!found(Place::Here(&here)).lines.is_empty());
        assert_eq!(found(Place::Wsl(&there)), found(Place::Here(&here)));
    }
    assert_eq!(w.started().len(), 1);
}

#[test]
fn why_there_is_none() {
    let Some(w) = Wsl::new("x\n") else { return };
    std::fs::remove_file(w.file()).unwrap();
    let not = || w.look().err().unwrap();
    assert_eq!(not(), Not::Gone(None));
    let set = "{\n \"a\": 1, \"cleanupPeriodDays\" : 90,\n \"b\": 2 }";
    std::fs::write(w.home.path().join(".claude/settings.json"), set).unwrap();
    assert_eq!(not(), Not::Gone(Some(90)));
    // One that is only written later is found by the same program.
    std::fs::write(w.file(), "now\n").unwrap();
    assert_eq!(w.look().unwrap().1, 4);
    std::fs::remove_dir_all(w.root()).unwrap();
    assert_eq!(not(), Not::Folder);
    assert_eq!(w.started().len(), 1);
}

#[cfg(unix)]
#[test]
fn a_link_out_of_claudes_folder_is_not_followed() {
    use std::os::unix::fs::symlink;
    let Some(w) = Wsl::new("mine\n") else { return };
    assert_eq!(w.look().unwrap().1, 5);
    // Put there while it is looked at.
    let away = w.home.path().join("away.jsonl");
    std::fs::rename(w.file(), &away).unwrap();
    symlink(&away, w.file()).unwrap();
    assert_eq!(w.look().err().unwrap(), Not::Elsewhere);
    // A folder beside it whose name begins the same.
    let beside = w.home.path().join(".claude/projects-2");
    std::fs::create_dir(&beside).unwrap();
    std::fs::rename(&away, beside.join("a.jsonl")).unwrap();
    std::fs::remove_file(w.file()).unwrap();
    symlink(beside.join("a.jsonl"), w.file()).unwrap();
    assert_eq!(w.look().err().unwrap(), Not::Elsewhere);
    // The whole folder being one is the person's own doing.
    std::fs::remove_file(w.file()).unwrap();
    std::fs::write(w.file(), "mine\n").unwrap();
    let moved = w.home.path().join("dotfiles");
    std::fs::rename(w.home.path().join(".claude"), &moved).unwrap();
    symlink(&moved, w.home.path().join(".claude")).unwrap();
    assert_eq!(w.look().unwrap().1, 5);
    // Not a file: nothing waits for it.
    std::fs::remove_file(w.file()).unwrap();
    assert!(std::process::Command::new("mkfifo")
        .arg(w.file())
        .status()
        .unwrap()
        .success());
    assert_eq!(w.look().err().unwrap(), Not::Gone(None));
}

#[test]
fn only_the_path_of_a_record_is_taken() {
    let of = |distro: Option<&str>, record: &str| {
        let at = InWsl {
            distro: distro.map(Into::into),
            record: record.into(),
        };
        Asked::of(&at, ID, None)
    };
    let good = format!("/home/ada/.claude/projects/-home-ada-site/{ID}.jsonl");
    let asked = of(Some("Ubuntu-24.04"), &good).unwrap();
    assert_eq!(asked.projects, "/home/ada/.claude/projects");
    assert_eq!(asked.project, "-home-ada-site");
    // The one that is the default has no name on the command line.
    assert_eq!(of(None, &good).unwrap().distro, None);
    assert_eq!(of(Some("default"), &good).unwrap().distro, None);
    assert!(of(None, &format!("/work/claude/projects/p/{ID}.jsonl")).is_ok());
    for bad in [
        "".to_string(),
        "/etc/passwd".into(),
        format!("{ID}.jsonl"),
        format!("/projects/{ID}.jsonl"),
        format!("home/.claude/projects/p/{ID}.jsonl"),
        format!("/home/.claude/other/p/{ID}.jsonl"),
        format!("/home/.claude/projects/../{ID}.jsonl"),
        format!("/home/../x/projects/p/{ID}.jsonl"),
        format!("/home//projects/p/{ID}.jsonl"),
        format!("/home/projects/p/q/{ID}.jsonl"),
        format!("/home/projects/p\n/{ID}.jsonl"),
        format!("/home/projects/p/{ID}.json"),
        "/home/projects/p/22222222-2222-4333-8444-555555555555.jsonl".into(),
        format!("\\\\wsl$\\Ubuntu\\projects\\p\\{ID}.jsonl"),
    ] {
        assert!(of(None, &bad).is_err(), "{bad}");
    }
    for bad in ["--exec", "a b", "a;b", "a/b", "ü", r"..\x"] {
        assert!(of(Some(bad), &good).is_err(), "{bad}");
    }
}

#[test]
fn one_that_ended_is_started_again() {
    let Some(w) = Wsl::new("one\ntwo\n") else {
        return;
    };
    let once = format!("{STAND_IN} & read -r x; echo '8 0'; exit").replace("exec \"$@\" &", "");
    let way = w.way(&once);
    assert_eq!(w.find(way.clone()).unwrap().1, 8);
    assert_eq!(w.find(way).unwrap().1, 8);
    assert_eq!(w.started().len(), 2);
}

#[test]
fn wsl_that_doesnt_answer_or_says_no() {
    let Some(w) = Wsl::new("x\n") else { return };
    let began = Instant::now();
    let mut silent = w.way("read -r x; read -r y");
    silent.to_start = Duration::from_millis(300);
    assert_eq!(w.find(silent).err().unwrap(), Not::Slow);
    assert!(began.elapsed() < Duration::from_secs(10));
    // Late, but in time.
    let late = w.way(&format!("sleep 1; {STAND_IN}"));
    assert_eq!(w.find(late).unwrap().1, 2);
    // In UTF-16, as `wsl.exe` writes.
    let no = w.way(r"printf 'N\0o\0 \0W\0S\0L\0\r\0\n\0'; exit 1");
    assert_eq!(w.find(no).err().unwrap(), Not::Failed("No WSL".into()));
    for strange in [
        "echo 5 many",
        "echo; echo",
        "echo -1 -1",
        "echo 3 999999",
        ":",
    ] {
        let said = w.find(w.way(strange)).err().unwrap();
        assert_eq!(said.status(), "wslFailed", "{strange}");
    }
    let mut none = w.way("");
    none.program = "ikenga-there-is-no-such-program".into();
    assert_eq!(w.find(none).err().unwrap(), Not::NoWsl);
}

#[test]
fn it_ends_when_nobody_asks_any_more() {
    let Some(w) = Wsl::new("x\n") else { return };
    let mut way = w.way(&format!(
        "{}; echo over >> \"$0\"",
        STAND_IN.replace("exec ", "")
    ));
    way.unused = Duration::from_millis(400);
    assert_eq!(w.find(way.clone()).unwrap().1, 2);
    let until = Instant::now() + Duration::from_secs(10);
    while w.started().last().map(String::as_str) != Some("over") {
        assert!(Instant::now() < until, "it goes on: {:?}", w.started());
        std::thread::sleep(Duration::from_millis(50));
    }
    // And is started again when somebody does.
    assert_eq!(w.find(way).unwrap().1, 2);
    assert_eq!(w.started().iter().filter(|l| l.contains(" -d ")).count(), 2);
}

/// What an agent did is in a file beside, and the program answers for that one as well: the same
/// as here, and for no other file.
#[test]
fn an_agents_record_is_found_by_its_call() {
    let Some(w) = Wsl::new("{}\n") else { return };
    let _on = w.on.enter();
    let all = w.file().with_extension("").join("subagents");
    std::fs::create_dir_all(&all).unwrap();
    for (id, call) in [("a1", "toolu_1"), ("b2", "toolu_2"), ("c3", "toolu_12"), ("XY", "toolu_3")] {
        let said = json!({ "type": "assistant", "isSidechain": true,
            "message": { "content": [{ "type": "text", "text": id }] } });
        std::fs::write(all.join(format!("agent-{id}.jsonl")), format!("{said}\n")).unwrap();
        let about = json!({ "description": "x", "toolUseId": call }).to_string();
        std::fs::write(all.join(format!("agent-{id}.meta.json")), about).unwrap();
    }
    let (here, there) = (w.root(), w.at());
    WAY.set(Some(w.way(STAND_IN)));
    for (call, id, said) in [
        ("toolu_1", Some("a1"), Some("a1")),
        ("toolu_1", None, Some("a1")),
        ("toolu_2", None, Some("b2")),
        ("toolu_2", Some("d4"), Some("b2")),
        ("toolu_12", None, Some("c3")),
        ("toolu_3", None, None),
        ("toolu_4", None, None),
        ("toolu_4", Some("d4"), None),
        ("oolu_1", None, None),
    ] {
        let agent = Agent {
            call: call.into(),
            id: id.map(Into::into),
        };
        let page = |p: Place<'_>| replay::page(Place::Agent(&p, &agent), ID, 0).unwrap();
        let (a, b) = (page(Place::Wsl(&there)), page(Place::Here(&here)));
        assert_eq!(a, b, "{agent:?}");
        assert_eq!(a.status, if said.is_some() { "ok" } else { "noAgent" }, "{agent:?}");
        assert_eq!(said.is_some(), a.entries.len() == 1);
        assert!(said.is_none_or(|s| format!("{:?}", a.entries).contains(s)));
    }
    let bad = Agent {
        call: "x\"; id".into(),
        id: None,
    };
    assert!(replay::page(Place::Agent(&Place::Wsl(&there), &bad), ID, 0).is_err());
    // The session's own is asked for as before.
    assert_eq!(replay::page(Place::Wsl(&there), ID, 0).unwrap().status, "ok");
}

#[cfg(unix)]
#[test]
fn no_link_to_an_agents_record_is_followed() {
    use std::os::unix::fs::symlink;
    let Some(w) = Wsl::new("{}\n") else { return };
    let _on = w.on.enter();
    WAY.set(Some(w.way(STAND_IN)));
    let there = w.at();
    let agent = Agent {
        call: "toolu_1".into(),
        id: Some("a1".into()),
    };
    let status = || {
        let place = Place::Wsl(&there);
        replay::page(Place::Agent(&place, &agent), ID, 0).unwrap().status
    };
    let session = w.file().with_extension("");
    let all = session.join("subagents");
    let file = all.join("agent-a1.jsonl");
    std::fs::create_dir_all(&all).unwrap();
    std::fs::write(&file, "{}\n").unwrap();
    assert_eq!(status(), "ok");
    let away = w.home.path().join("away");
    for at in [&file, &all, &session] {
        std::fs::rename(at, &away).unwrap();
        symlink(&away, at).unwrap();
        assert_eq!(status(), "noAgent", "{at:?}");
        std::fs::remove_file(at).unwrap();
        std::fs::rename(&away, at).unwrap();
        assert_eq!(status(), "ok");
    }
    // Neither is waited for.
    for name in ["agent-a1.jsonl", "agent-b2.meta.json"] {
        let _ = std::fs::remove_file(all.join(name));
        let made = std::process::Command::new("mkfifo").arg(all.join(name)).status();
        assert!(made.unwrap().success());
    }
    assert_eq!(status(), "noAgent");
}
