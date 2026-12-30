//! Tests for the shared Chi write core. Ported from `commands::chi`'s suite
//! (WP-P10) — none of them ever needed an `AppHandle` — plus the daemon-facing
//! additions: a stub engine driven through run → status → resume → cancel,
//! the identity guard, env hygiene and write confinement.
//!
//! `pub(crate)` pieces ([`stub_claude`], [`StubResolver`], [`wait_for`]) are
//! reused by the daemon arm tests in `server::rpc_local`.

use super::*;
use crate::server::shared::chi::{cache_list, parse_output_file};
use crate::server::shared::wsl_health::WslHealthState;

pub(crate) async fn test_db() -> PaDb {
    let file_name = format!("ikenga-chi-test-{}.db", uuid::Uuid::new_v4());
    let db_path = std::env::temp_dir().join(file_name);
    PaDb::new(db_path)
}

/// The old `ChiCache` test shape: a cache dir under `root`.
struct TestCache {
    root: PathBuf,
}

impl TestCache {
    fn new(root: PathBuf) -> Self {
        Self { root }
    }
    fn cache_dir(&self) -> PathBuf {
        self.root.join(super::super::chi::CACHE_DIR)
    }
    fn run_output_path(&self, run_id: &str) -> PathBuf {
        self.cache_dir().join(format!("{run_id}.json"))
    }
    fn ensure_cache_dir(&self) -> Result<(), String> {
        std::fs::create_dir_all(self.cache_dir()).map_err(|e| e.to_string())
    }
}

/// Stands in for the host PATH and WSL. `native` binaries resolve to a
/// bare path of the same name so program assertions stay readable.
struct FakeResolver {
    native: Vec<&'static str>,
    wsl: Vec<&'static str>,
    /// `Some(reason)`: WSL can't be asked.
    wsl_down: Option<&'static str>,
    distro: Option<&'static str>,
    /// The distro each `in_wsl` probe asked.
    probed: std::sync::Mutex<Vec<Option<String>>>,
    /// The WSL network health a pre-run probe reports (D-21); `None` = no
    /// probe, as for a host without WSL.
    health: Option<WslHealthState>,
    /// The distro each pre-run health probe asked.
    health_asked: std::sync::Mutex<Vec<Option<String>>>,
    /// `health` comes from the probe's cache (`fresh == false`).
    cached: bool,
    /// `health` rests on `wsl.exe` timing out ([`WslHealth::inconclusive`]).
    inconclusive: bool,
    /// The health probe never answers.
    hang: bool,
}

impl FakeResolver {
    fn native(bins: &[&'static str]) -> Self {
        Self {
            native: bins.to_vec(),
            wsl: vec![],
            wsl_down: None,
            distro: None,
            probed: Default::default(),
            health: None,
            health_asked: Default::default(),
            cached: false,
            inconclusive: false,
            hang: false,
        }
    }
    fn wsl(bins: &[&'static str]) -> Self {
        Self {
            native: vec![],
            wsl: bins.to_vec(),
            wsl_down: None,
            distro: None,
            probed: Default::default(),
            health: None,
            health_asked: Default::default(),
            cached: false,
            inconclusive: false,
            hang: false,
        }
    }
}

impl EngineResolver for FakeResolver {
    fn native(&self, binary: &str) -> Option<PathBuf> {
        self.native.contains(&binary).then(|| PathBuf::from(binary))
    }
    fn in_wsl<'a>(&'a self, binary: &'a str, distro: Option<&'a str>) -> BoxFuture<'a, WslLookup> {
        self.probed.lock().unwrap().push(distro.map(str::to_string));
        let lookup = match self.wsl_down {
            Some(why) => WslLookup::WslUnavailable(why.to_string()),
            None if self.wsl.contains(&binary) => WslLookup::Found(format!("/usr/bin/{binary}")),
            None => WslLookup::NotFound,
        };
        Box::pin(std::future::ready(lookup))
    }
    fn wsl_distro(&self) -> Option<String> {
        self.distro.map(str::to_string)
    }
    fn wsl_health<'a>(
        &'a self,
        distro: Option<&'a str>,
    ) -> BoxFuture<'a, Option<(WslHealth, bool)>> {
        self.health_asked.lock().unwrap().push(distro.map(str::to_string));
        if self.hang {
            return Box::pin(std::future::pending());
        }
        let health = self.health.map(|state| {
            (
                WslHealth {
                    state,
                    distro: distro.map(str::to_string),
                    detail: format!("probe said {}", state.as_str()),
                    mirrored_failure: None,
                    networking_mode: Some("mirrored".into()),
                    checked_at: 1,
                    inconclusive: self.inconclusive,
                },
                !self.cached,
            )
        });
        Box::pin(std::future::ready(health))
    }
}

fn args_of(cmd: &SpawnSpec) -> Vec<String> {
    cmd.args
        .iter()
        .map(|s| s.to_string_lossy().into_owned())
        .collect()
}

fn model_flags(cmd: &SpawnSpec) -> Vec<String> {
    let args = args_of(cmd);
    args.iter()
        .enumerate()
        .filter(|(_, a)| a.as_str() == "--model")
        .map(|(i, _)| args[i + 1].clone())
        .collect()
}

fn opts(engine_id: &str, prompt: &str, cwd: Option<&str>) -> ChiRunOpts {
    ChiRunOpts {
        engine_id: engine_id.into(),
        prompt: prompt.into(),
        cwd: cwd.map(str::to_string),
        model: None,
        mode: None,
        timeout_seconds: None,
        parent_id: None,
        resume_session_id: None,
        persistent: false,
        tool_policy: None,
    }
}

// ── stub engine ─────────────────────────────────────────────────────────

/// A fake `claude` speaking just enough stream-json: it reads the prompt
/// envelope from stdin, then prints `system:init` (session `sess-stub`), one
/// assistant text carrying its uid, cwd and argv, and a `result`. A prompt
/// containing `sleep` makes it `exec sleep 30` instead — a run to cancel.
///
/// Written once per test process: writing an executable while other test
/// threads fork can make a concurrent exec of it fail with ETXTBSY.
#[cfg(unix)]
pub(crate) fn stub_claude() -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    static STUB: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
    STUB.get_or_init(|| {
        let dir = std::env::temp_dir().join(format!("ikenga-chi-stub-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("claude");
        std::fs::write(
            &path,
            r#"#!/bin/sh
prompt=$(cat)
case "$prompt" in *sleep*) exec sleep 30;; esac
printf '%s\n' '{"type":"system","subtype":"init","session_id":"sess-stub"}'
printf '{"type":"assistant","message":{"content":[{"type":"text","text":"uid=%s cwd=%s args=%s"}]}}\n' "$(id -u)" "$(pwd)" "$*"
printf '%s\n' '{"type":"result","subtype":"success","stop_reason":"end_turn"}'
"#,
        )
        .unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    })
    .clone()
}

/// Resolves `claude` to the stub, nothing else.
pub(crate) struct StubResolver(pub PathBuf);

impl EngineResolver for StubResolver {
    fn native(&self, binary: &str) -> Option<PathBuf> {
        (binary == "claude").then(|| self.0.clone())
    }
    fn in_wsl<'a>(&'a self, _binary: &'a str, _distro: Option<&'a str>) -> BoxFuture<'a, WslLookup> {
        Box::pin(std::future::ready(WslLookup::NotFound))
    }
}

/// Poll `check` every 25 ms for up to 10 s.
pub(crate) async fn wait_for<F, Fut>(mut check: F) -> bool
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    for _ in 0..400 {
        if check().await {
            return true;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    check().await
}

/// A daemon-shaped env (cache-dir confinement, a default cwd) over a fresh
/// db and the stub engine.
#[cfg(unix)]
fn stub_env(root: &Path) -> ChiEnv {
    let db = Arc::new(PaDb::new(root.join("ikenga.db")));
    ChiEnv {
        db,
        cache_dir: root.join("chi-cache"),
        runtime: Arc::new(ChiRuntime::new()),
        default_cwd: Some(root.to_path_buf()),
        files: OutputFiles::InCacheDir,
        resolver: Arc::new(StubResolver(stub_claude())),
        cwd_expansion: CwdExpansion::TildeOnly,
    }
}

async fn row_status(db: &PaDb, run_id: &str) -> String {
    cache_get(db, run_id).await.unwrap().unwrap().status
}

#[tokio::test]
async fn chi_cache_round_trip() {
    let db = test_db().await;
    let cache = TestCache::new(std::env::temp_dir());
    cache.ensure_cache_dir().unwrap();

    let run_id = uuid::Uuid::new_v4().to_string();
    let output_path = cache.run_output_path(&run_id);
    let opts = ChiRunOpts {
        engine_id: "claude-code".into(),
        prompt: "hello".into(),
        cwd: Some("/tmp".into()),
        model: None,
        mode: None,
        timeout_seconds: None,
        parent_id: None,
        resume_session_id: None,
        persistent: false,
        tool_policy: None,
    };

    cache_insert(&db, &run_id, &opts, &output_path, "cli")
        .await
        .unwrap();

    let row = cache_get(&db, &run_id).await.unwrap().unwrap();
    assert_eq!(row.run_id, run_id);
    assert_eq!(row.engine_id, "claude-code");
    assert_eq!(row.status, "queued");
    assert_eq!(row.cwd.as_deref(), Some("/tmp"));

    cache_update_status(&db, &run_id, "running", None)
        .await
        .unwrap();
    let row = cache_get(&db, &run_id).await.unwrap().unwrap();
    assert_eq!(row.status, "running");
    assert!(row.last_seen_at.is_some());

    let rows = cache_list(&db, None, 10).await.unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].run_id, run_id);
}

#[tokio::test]
async fn chi_output_file_round_trip() {
    let cache = TestCache::new(std::env::temp_dir());
    cache.ensure_cache_dir().unwrap();
    let path = cache.run_output_path("test-run");
    write_output_file(&path, "partial output", None)
        .await
        .unwrap();
    let file = read_output_file(&path).await.unwrap();
    assert_eq!(file.output.as_deref(), Some("partial output"));
}

#[tokio::test]
async fn test_build_engine_command_antigravity() {
    let cmd = build_engine_command_with(
        &FakeResolver::native(&["agy"]),
        "antigravity-cli",
        "/tmp",
        Some("gemini-2.0-flash"),
        Some("plan"),
        Some("conv-123"),
    ).await
    .unwrap();

    assert_eq!(cmd.program, "agy");
    let args: Vec<&str> = cmd.args.iter().map(|s| s.to_str().unwrap()).collect();
    assert_eq!(
        args,
        vec![
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--conversation",
            "conv-123",
            "--model",
            "gemini-2.0-flash",
            "--mode",
            "plan"
        ]
    );
}

#[tokio::test]
async fn test_build_engine_command_opencode() {
    let cmd = build_engine_command_with(
        &FakeResolver::native(&["opencode"]),
        "opencode",
        "/tmp",
        Some("claude-3-7-sonnet"),
        None,
        None,
    ).await
    .unwrap();

    assert_eq!(cmd.program, "opencode");
    let args: Vec<&str> = cmd.args.iter().map(|s| s.to_str().unwrap()).collect();
    assert_eq!(
        args,
        vec!["run", "--format", "json", "--model", "claude-3-7-sonnet"]
    );

    let resumed = build_engine_command_with(
        &FakeResolver::native(&["opencode"]),
        "opencode",
        "/tmp",
        None,
        None,
        Some("ses_1"),
    ).await
    .unwrap();
    assert_eq!(
        args_of(&resumed),
        ["run", "--format", "json", "--session", "ses_1"]
    );
}

#[tokio::test]
async fn test_build_engine_command_pi() {
    let cmd = build_engine_command_with(
        &FakeResolver::native(&["pi"]),
        "pi",
        "/tmp",
        Some("claude-3-7-sonnet"),
        None,
        None,
    ).await
    .unwrap();

    assert_eq!(cmd.program, "pi");
    let args: Vec<&str> = cmd.args.iter().map(|s| s.to_str().unwrap()).collect();
    assert_eq!(args, vec!["--mode", "json", "--model", "claude-3-7-sonnet"]);

    let resumed = build_engine_command_with(
        &FakeResolver::native(&["pi"]),
        "pi",
        "/tmp",
        None,
        None,
        Some("0b1c"),
    ).await
    .unwrap();
    assert_eq!(args_of(&resumed), ["--mode", "json", "--session", "0b1c"]);
}

#[tokio::test]
async fn resolve_engine_prefers_host_path_over_wsl() {
    let r = FakeResolver {
        native: vec!["claude"],
        ..FakeResolver::wsl(&["claude"])
    };
    assert_eq!(
        resolve_engine("claude", &r, "/tmp").await.unwrap(),
        EngineLaunch::Native(PathBuf::from("claude"))
    );
}

#[tokio::test]
async fn resolve_engine_falls_back_to_wsl() {
    assert_eq!(
        resolve_engine("claude", &FakeResolver::wsl(&["claude"]), "/tmp").await.unwrap(),
        EngineLaunch::Wsl {
            binary: "claude".into(),
            distro: None,
        }
    );
}

/// A WSL that couldn't be asked is not "not installed": the error names
/// WSL and its reason, and never tells the user to install the CLI.
#[tokio::test]
async fn resolve_engine_reports_wsl_unavailable_instead_of_not_installed() {
    let r = FakeResolver {
        wsl_down: Some("wsl.exe did not answer within 20s"),
        ..FakeResolver::wsl(&["claude"])
    };
    let err = resolve_engine("claude", &r, "/tmp").await.unwrap_err();
    assert!(
        err.contains("WSL unavailable: wsl.exe did not answer within 20s"),
        "{err}"
    );
    assert!(!err.contains("install it"), "{err}");
    let err = build_engine_command_with(&r, "claude-code", "/tmp", None, None, None)
        .await
        .unwrap_err();
    assert!(err.contains("WSL unavailable:"), "{err}");
}

/// Chi launches WSL engines in the configured distro, as the terminal does.
#[tokio::test]
async fn wsl_launch_uses_the_configured_distro() {
    let r = FakeResolver {
        distro: Some("Debian"),
        ..FakeResolver::wsl(&["claude"])
    };
    assert_eq!(
        resolve_engine("claude", &r, "/tmp").await.unwrap(),
        EngineLaunch::Wsl {
            binary: "claude".into(),
            distro: Some("Debian".into()),
        }
    );
    let cmd = build_engine_command_with(&r, "claude-code", r"C:\work", None, None, None)
        .await
        .unwrap();
    assert_eq!(
        &args_of(&cmd)[..6],
        ["-d", "Debian", "--cd", "C:/work", "-e", "bash"]
    );
}

/// Regression: a project that lives only inside the distro
/// (`\\wsl.localhost\Ubuntu\home\me\proj`) failed to start with "The
/// directory name is invalid (os error 267)" — the host-side cwd was set to
/// a path Windows can't enter. Now the cwd goes only to `wsl.exe --cd`, as
/// the Linux path, in the distro the path names.
#[tokio::test]
async fn wsl_share_project_runs_without_a_host_cwd() {
    let share = r"\\wsl.localhost\Ubuntu\home\me\proj";
    let claude = build_engine_command_with(
        &FakeResolver::wsl(&["claude"]),
        "claude-code",
        share,
        None,
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(claude.cwd, None);
    assert_eq!(
        &args_of(&claude)[..4],
        ["-d", "Ubuntu", "--cd", "/home/me/proj"]
    );

    let codex =
        build_engine_command_with(&FakeResolver::wsl(&["codex"]), "codex", share, None, None, None)
            .await
            .unwrap();
    assert_eq!(codex.cwd, None);
    let args = args_of(&codex);
    assert_eq!(&args[2..4], ["--cd", "/home/me/proj"], "{args:?}");
    assert!(args[8].contains("'--cd' '.'"), "{args:?}");
}

/// A project on a distro share (`\\wsl.localhost\Debian\…`) exists only in
/// that distro: the run is looked up and launched there, not in the
/// configured (or default) one, where `--cd` would miss or land in a
/// same-named directory of another tree.
#[tokio::test]
async fn wsl_share_project_runs_in_the_distro_it_lives_in() {
    let r = FakeResolver {
        distro: Some("Ubuntu"),
        ..FakeResolver::wsl(&["claude"])
    };
    let cmd = build_engine_command_with(
        &r,
        "claude-code",
        r"\\wsl.localhost\Debian\home\me\proj",
        None,
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(
        &args_of(&cmd)[..4],
        ["-d", "Debian", "--cd", "/home/me/proj"]
    );
    assert_eq!(*r.probed.lock().unwrap(), [Some("Debian".to_string())]);

    // A drive path keeps the configured distro.
    r.probed.lock().unwrap().clear();
    let cmd = build_engine_command_with(&r, "claude-code", r"C:\work", None, None, None)
        .await
        .unwrap();
    assert_eq!(&args_of(&cmd)[..2], ["-d", "Ubuntu"]);
    assert_eq!(*r.probed.lock().unwrap(), [Some("Ubuntu".to_string())]);
}

#[tokio::test]
async fn resolve_engine_errors_clearly_when_nothing_resolves() {
    let err = resolve_engine("claude", &FakeResolver::native(&[]), "/tmp").await.unwrap_err();
    assert!(err.contains("`claude` not found"), "{err}");
    assert!(err.contains("install it or add it to PATH"), "{err}");
    // …and build_engine_command surfaces it instead of an OS spawn error.
    let err = build_engine_command_with(
        &FakeResolver::native(&[]),
        "claude-code",
        "/tmp",
        None,
        None,
        None,
    ).await
    .unwrap_err();
    assert!(err.contains("`claude` not found"), "{err}");
}

#[tokio::test]
async fn claude_code_in_wsl_launches_like_the_terminal() {
    let cmd = build_engine_command_with(
        &FakeResolver::wsl(&["claude"]),
        "claude-code",
        r"C:\work\proj",
        Some("opus"),
        None,
        Some("sess-1"),
    ).await
    .unwrap();
    assert_eq!(cmd.program, "wsl.exe");
    let args = args_of(&cmd);
    assert_eq!(
        &args[..6],
        ["--cd", "C:/work/proj", "-e", "bash", "-l", "-c"]
    );
    assert_eq!(
        args[6],
        "'claude' '--permission-prompt-tool' 'stdio' '--permission-mode' 'default' \
         '--print' '--input-format' 'stream-json' '--output-format' 'stream-json' \
         '--verbose' '--resume' 'sess-1' '--model' 'opus'"
    );
    assert_eq!(args.len(), 7);
}

#[tokio::test]
async fn claude_code_chi_run_defaults_to_the_chi_role_model() {
    let cmd = build_engine_command_with(
        &FakeResolver::native(&["claude"]),
        "claude-code",
        "/tmp",
        None,
        None,
        None,
    ).await
    .unwrap();
    assert_eq!(model_flags(&cmd), ["claude-sonnet-5-6"]);
}

#[tokio::test]
async fn claude_code_chi_run_explicit_model_wins_once() {
    let cmd = build_engine_command_with(
        &FakeResolver::native(&["claude"]),
        "claude-code",
        "/tmp",
        Some("claude-opus-5-6"),
        None,
        None,
    ).await
    .unwrap();
    assert_eq!(model_flags(&cmd), ["claude-opus-5-6"]);
}

#[test]
fn runner_conf_model_resolves_for_claude_only() {
    assert_eq!(
        runner_model("claude-code", None).as_deref(),
        Some("claude-sonnet-5-6")
    );
    assert_eq!(
        runner_model("claude-code", Some("opus")).as_deref(),
        Some("opus")
    );
    assert_eq!(runner_model("codex", None), None);
    assert_eq!(
        runner_model("codex", Some("gpt-5")).as_deref(),
        Some("gpt-5")
    );
}

#[tokio::test]
async fn non_claude_engines_get_no_role_default() {
    let cmd = build_engine_command_with(
        &FakeResolver::native(&["pi"]),
        "pi",
        "/tmp",
        None,
        None,
        None,
    ).await
    .unwrap();
    assert!(model_flags(&cmd).is_empty());
}

#[tokio::test]
async fn wsl_launch_quotes_args_for_bash() {
    let cmd = build_engine_command_with(
        &FakeResolver::wsl(&["pi"]),
        "pi",
        "/tmp",
        Some("it's $HOME; rm -rf /"),
        None,
        None,
    ).await
    .unwrap();
    assert_eq!(
        args_of(&cmd)[6],
        r"'pi' '--mode' 'json' '--model' 'it'\''s $HOME; rm -rf /'"
    );
}

/// The spec carries the cwd split it always had (cwd unless the engine
/// takes it as a flag — codex `--cd`), and since WP-P10 an explicit env:
/// cleared, the host env minus the host-only secrets, then the augmented
/// `PATH` on a native launch.
#[tokio::test]
async fn engine_spec_keeps_path_and_the_set_cwd_split() {
    let host_only = |spec: &SpawnSpec| {
        spec.env
            .vars
            .iter()
            .any(|(k, _)| crate::pty::is_host_only_env(&k.to_string_lossy()))
    };
    let claude = build_engine_command_with(
        &FakeResolver::native(&["claude"]),
        "claude-code",
        "/tmp",
        None,
        None,
        None,
    ).await
    .unwrap();
    assert_eq!(claude.cwd, Some(PathBuf::from("/tmp")));
    assert!(claude.env.clear);
    assert!(!host_only(&claude));
    assert_eq!(
        claude.env.vars.last(),
        Some(&(
            OsString::from("PATH"),
            crate::runtime::augmented_path().to_os_string()
        ))
    );

    let codex = build_engine_command_with(
        &FakeResolver::native(&["codex"]),
        "codex",
        "/tmp",
        None,
        None,
        None,
    ).await
    .unwrap();
    assert_eq!(codex.cwd, None);
    assert!(codex.env.clear);
    assert_eq!(
        codex.env.vars.last().map(|(k, _)| k.clone()),
        Some("PATH".into())
    );

    // WSL: no host-side cwd — the directory may exist only inside the
    // distro, where Windows can't enter it (os error 267); it reaches the
    // engine through `wsl.exe --cd` alone. wsl.exe gets the scrubbed env but
    // no augmented PATH override.
    let wsl =
        build_engine_command_with(&FakeResolver::wsl(&["pi"]), "pi", "/tmp", None, None, None).await
            .unwrap();
    assert_eq!(wsl.cwd, None);
    assert_eq!(&args_of(&wsl)[..2], ["--cd", "/tmp"]);
    assert!(wsl.env.clear);
    assert!(!host_only(&wsl));

    assert_eq!(
        ENGINE_PIPED_OPTS,
        PipedOpts {
            stdin: StdioMode::Piped,
            stdout: StdioMode::Piped,
            stderr: StdioMode::Piped,
            kill_on_drop: false,
            no_console_window: true,
            detached: false,
            new_process_group: false,
        }
    );
}

/// The executor-routed spawn hands back all three pipes, wired to the
/// child.
#[cfg(unix)]
#[tokio::test]
async fn spawn_engine_child_pipes_all_three_streams() {
    let mut spec = SpawnSpec::new("/bin/sh");
    spec.args(["-c", "cat; echo err >&2"]);
    let (mut child, mut stdin, mut stdout, stderr) = spawn_engine_child(spec).unwrap();
    stdin.write_all(b"ping").await.unwrap();
    drop(stdin);
    let mut out = String::new();
    stdout.read_to_string(&mut out).await.unwrap();
    let mut err = String::new();
    stderr
        .expect("stderr piped")
        .read_to_string(&mut err)
        .await
        .unwrap();
    assert!(child.wait().await.unwrap().success());
    assert_eq!(out, "ping");
    assert_eq!(err.trim(), "err");
}

/// A WSL codex is started in the directory by `wsl.exe --cd`, which maps a
/// drive path through the distro's own automount root; its own `--cd` is
/// `.`, never a guessed `/mnt/<drive>` path.
#[tokio::test]
async fn codex_in_wsl_cds_through_wsl_exe() {
    let cmd = build_engine_command_with(
        &FakeResolver::wsl(&["codex"]),
        "codex",
        r"C:\Users\x\proj",
        None,
        None,
        None,
    ).await
    .unwrap();
    let args = args_of(&cmd);
    assert_eq!(args[1], "C:/Users/x/proj");
    assert!(args[6].contains("'--cd' '.'"), "{}", args[6]);
    assert!(!args[6].contains("/mnt/"), "{}", args[6]);
}

/// A persistent run that fell back to in-process surfaces the fallback in
/// the result — still `running`, so no caller treats it as a failure —
/// while a plain in-process run carries no error at all.
#[test]
fn in_process_start_surfaces_a_persistent_fallback() {
    let warning = chi_runner::persistent_fallback_warning("chi-runner not found");
    let r = in_process_started("r1".into(), Some(warning.clone()));
    assert_eq!(r.status, "running");
    assert_eq!(r.error.as_deref(), Some(warning.as_str()));
    let json = serde_json::to_value(&r).unwrap();
    assert_eq!(json["status"], "running");
    assert_eq!(json["error"], serde_json::Value::String(warning));

    let plain = in_process_started("r2".into(), None);
    assert_eq!(plain.status, "running");
    assert_eq!(plain.error, None);
}

#[tokio::test]
async fn spawn_failure_marks_the_run_failed() {
    let db = test_db().await;
    let cache = TestCache::new(std::env::temp_dir());
    let run_id = uuid::Uuid::new_v4().to_string();
    let opts = ChiRunOpts {
        engine_id: "claude-code".into(),
        prompt: "hello".into(),
        cwd: None,
        model: None,
        mode: None,
        timeout_seconds: None,
        parent_id: None,
        resume_session_id: None,
        persistent: false,
        tool_policy: None,
    };
    cache_insert(&db, &run_id, &opts, &cache.run_output_path(&run_id), "cli")
        .await
        .unwrap();

    // Resolution failure (engine not installed).
    let err = spawn_engine_or_fail(
        &db,
        &run_id,
        Err("engine binary `claude` not found on PATH or inside WSL".into()),
    )
    .await
    .unwrap_err();
    let row = cache_get(&db, &run_id).await.unwrap().unwrap();
    assert_eq!(row.status, "failed");
    assert_eq!(row.error.as_deref(), Some(err.as_str()));
    assert!(row.ended_at.is_some());

    // OS spawn failure (resolved, but the program can't start).
    cache_update_status(&db, &run_id, "running", None)
        .await
        .unwrap();
    let bogus = SpawnSpec::new("ikenga-definitely-not-a-real-binary");
    let err = spawn_engine_or_fail(&db, &run_id, Ok(bogus))
        .await
        .unwrap_err();
    assert!(err.starts_with("spawn engine:"), "{err}");
    let row = cache_get(&db, &run_id).await.unwrap().unwrap();
    assert_eq!(row.status, "failed");
    assert_eq!(row.error.as_deref(), Some(err.as_str()));
}

/// WP-40: a Chi run reaching `failed` / `done` produces a `run_failed` /
/// `run_finished` notification; `cancelled` produces none.
#[tokio::test]
async fn terminal_run_statuses_produce_run_notifications() {
    use crate::server::shared::notifications::{self, ListQuery, NotificationKind};

    let db = test_db().await;
    let cache = TestCache::new(std::env::temp_dir());
    let mk_opts = || ChiRunOpts {
        engine_id: "claude-code".into(),
        prompt: "pulse-refresh".into(),
        cwd: Some("/tmp/royalti-co".into()),
        model: None,
        mode: None,
        timeout_seconds: None,
        parent_id: None,
        resume_session_id: None,
        persistent: false,
        tool_policy: None,
    };
    let failed_id = uuid::Uuid::new_v4().to_string();
    let done_id = uuid::Uuid::new_v4().to_string();
    let cancelled_id = uuid::Uuid::new_v4().to_string();
    for id in [&failed_id, &done_id, &cancelled_id] {
        cache_insert(&db, id, &mk_opts(), &cache.run_output_path(id), "cli")
            .await
            .unwrap();
    }
    cache_update_done(&db, &failed_id, "failed", Some("exit 1"), false, None)
        .await
        .unwrap();
    let produced = serde_json::json!([
        { "path": "/tmp/royalti-co/snap-1.json", "mime": "application/json", "producedBy": "Write" }
    ]);
    cache_update_done(&db, &done_id, "done", None, false, Some(&produced))
        .await
        .unwrap();
    cache_update_done(&db, &cancelled_id, "cancelled", None, false, None)
        .await
        .unwrap();

    let pool = db.ensure_pool().await.unwrap();
    let rows = notifications::list(&pool, &ListQuery::default())
        .await
        .unwrap();
    let for_run = |id: &str| {
        rows.iter()
            .filter(|n| n.action.as_ref().and_then(|a| a["runId"].as_str()) == Some(id))
            .collect::<Vec<_>>()
    };
    let failed = for_run(&failed_id);
    assert_eq!(failed.len(), 1);
    assert_eq!(failed[0].kind, NotificationKind::RunFailed);
    assert_eq!(failed[0].title, "pulse-refresh failed");
    let done = for_run(&done_id);
    assert_eq!(done.len(), 1);
    assert_eq!(done[0].kind, NotificationKind::RunFinished);
    let action = done[0].action.as_ref().unwrap();
    assert_eq!(action["artifactCount"], 1);
    assert_eq!(action["firstArtifactPath"], "/tmp/royalti-co/snap-1.json");
    assert_eq!(failed[0].action.as_ref().unwrap()["artifactCount"], 0);
    assert!(for_run(&cancelled_id).is_empty());
}

// ── WP-18b: detached chi-runner runs ────────────────────────────────

/// chi-runner's status file parses with its `status` / `external_id`; an
/// in-process file still parses; a half-written one is "no info".
#[test]
fn output_file_parse_reads_runner_fields_and_tolerates_partial_writes() {
    let runner = parse_output_file(
        r#"{"output":"hi","error":null,"done_at":"2026-09-27T10:00:00Z","status":"done","external_id":"sess-1"}"#,
    )
    .unwrap();
    assert_eq!(runner.status.as_deref(), Some("done"));
    assert_eq!(runner.external_id.as_deref(), Some("sess-1"));
    assert_eq!(runner.output.as_deref(), Some("hi"));

    let in_process = parse_output_file(r#"{"output":"x","done_at":"t"}"#).unwrap();
    assert_eq!(in_process.status, None);
    assert_eq!(in_process.external_id, None);

    for partial in [
        "",
        "{",
        r#"{"output":"hel"#,
        r#"{"status":"do"#,
        r#"{"status":"done","#,
    ] {
        assert!(
            parse_output_file(partial).is_none(),
            "{partial:?} must be no-info"
        );
    }
}

/// Insert a `running` detached row with `pid`, and (optionally) its
/// status file with `contents`.
async fn detached_row(
    db: &PaDb,
    dir: &Path,
    run_id: &str,
    pid: Option<i64>,
    contents: Option<&str>,
) {
    let output_path = dir.join(format!("{run_id}.json"));
    let opts = ChiRunOpts {
        engine_id: "claude-code".into(),
        prompt: format!("brief {run_id}"),
        cwd: Some("/tmp/work".into()),
        model: None,
        mode: None,
        timeout_seconds: None,
        parent_id: None,
        resume_session_id: None,
        persistent: true,
        tool_policy: None,
    };
    cache_insert(db, run_id, &opts, &output_path, "cli")
        .await
        .unwrap();
    match pid {
        Some(pid) => cache_mark_detached(db, run_id, pid as u32).await.unwrap(),
        None => cache_update_status(db, run_id, "running", None)
            .await
            .unwrap(),
    }
    if let Some(contents) = contents {
        std::fs::write(&output_path, contents).unwrap();
    }
}

/// G-88: every branch of the sweep, and each finished run notified once.
#[tokio::test]
async fn reconcile_detached_runs_finishes_each_run_once_and_notifies_once() {
    use crate::server::shared::notifications::{self, ListQuery, NotificationKind};
    use chi_runner::PidProbe;

    let db = test_db().await;
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();

    detached_row(
        &db,
        dir,
        "done",
        Some(1001),
        Some(r#"{"output":"ok","status":"done","external_id":"sess-done"}"#),
    )
    .await;
    detached_row(
        &db,
        dir,
        "timed-out",
        Some(1002),
        Some(r#"{"status":"timed_out","error":"timed out after 5s"}"#),
    )
    .await;
    detached_row(
        &db,
        dir,
        "crashed",
        Some(1003),
        Some(r#"{"status":"running"}"#),
    )
    .await;
    detached_row(
        &db,
        dir,
        "crashed-partial",
        Some(1004),
        Some(r#"{"status":"do"#),
    )
    .await;
    detached_row(
        &db,
        dir,
        "reused-pid",
        Some(1005),
        Some(r#"{"status":"running"}"#),
    )
    .await;
    detached_row(
        &db,
        dir,
        "alive",
        Some(1006),
        Some(r#"{"status":"running","external_id":"sess-alive"}"#),
    )
    .await;
    detached_row(&db, dir, "alive-no-file", Some(1007), None).await;
    detached_row(&db, dir, "alive-partial", Some(1008), Some(r#"{"outp"#)).await;
    detached_row(&db, dir, "in-process", None, None).await;
    detached_row(&db, dir, "being-cancelled", Some(1009), None).await;

    let probe = |pid: u32| match pid {
        1005 => PidProbe::Foreign,
        1006 | 1007 => PidProbe::Ours,
        1008 => PidProbe::Unverified,
        _ => PidProbe::Dead,
    };
    let guard = CancellingGuard::hold("being-cancelled");

    assert_eq!(
        reconcile_detached_runs_with(&db, dir, &probe)
            .await
            .unwrap(),
        5
    );
    // Idempotent: nothing left to transition, nothing re-notified.
    assert_eq!(
        reconcile_detached_runs_with(&db, dir, &probe)
            .await
            .unwrap(),
        0
    );

    let row = |id: &'static str| {
        let db = &db;
        async move { cache_get(db, id).await.unwrap().unwrap() }
    };
    let done = row("done").await;
    assert_eq!(
        (done.status.as_str(), done.error.as_deref()),
        ("done", None)
    );
    assert_eq!(done.external_id.as_deref(), Some("sess-done"));
    assert!(done.ended_at.is_some());
    let timed_out = row("timed-out").await;
    assert_eq!(timed_out.status, "failed");
    assert_eq!(timed_out.error.as_deref(), Some("timed out after 5s"));
    for id in ["crashed", "crashed-partial", "reused-pid"] {
        let r = row(id).await;
        assert_eq!(r.status, "failed", "{id}");
        assert_eq!(
            r.error.as_deref(),
            Some(crate::server::shared::chi_liveness::RUNNER_EXITED_ERROR),
            "{id}"
        );
    }
    for id in [
        "alive",
        "alive-no-file",
        "alive-partial",
        "in-process",
        "being-cancelled",
    ] {
        assert_eq!(row(id).await.status, "running", "{id}");
    }
    // A live run's engine session id is picked up before it finishes.
    assert_eq!(
        row("alive").await.external_id.as_deref(),
        Some("sess-alive")
    );

    // Released: the next sweep may settle it.
    drop(guard);
    assert_eq!(
        reconcile_detached_runs_with(&db, dir, &probe)
            .await
            .unwrap(),
        1
    );

    let pool = db.ensure_pool().await.unwrap();
    let rows = notifications::list(&pool, &ListQuery::default())
        .await
        .unwrap();
    let for_run = |id: &str| {
        rows.iter()
            .filter(|n| n.action.as_ref().and_then(|a| a["runId"].as_str()) == Some(id))
            .collect::<Vec<_>>()
    };
    let finished = for_run("done");
    assert_eq!(finished.len(), 1);
    assert_eq!(finished[0].kind, NotificationKind::RunFinished);
    assert_eq!(finished[0].count, 1, "notified exactly once");
    for id in [
        "timed-out",
        "crashed",
        "crashed-partial",
        "reused-pid",
        "being-cancelled",
    ] {
        let n = for_run(id);
        assert_eq!(n.len(), 1, "{id}");
        assert_eq!(n[0].kind, NotificationKind::RunFailed, "{id}");
        assert_eq!(n[0].count, 1, "{id} notified exactly once");
    }
    for id in ["alive", "alive-no-file", "alive-partial", "in-process"] {
        assert!(for_run(id).is_empty(), "{id}");
    }
}

/// End-to-end against a real `chi-runner` (built from iyke-cli): spawn
/// detached, record the pid, let the runner fail an unknown engine, and
/// reconcile. Ignored by default — needs the binary on PATH:
/// `PATH=<dir with chi-runner>:$PATH cargo test --lib detached_chi_runner_smoke -- --ignored`
#[tokio::test]
#[ignore]
async fn detached_chi_runner_smoke() {
    let db = Arc::new(test_db().await);
    let env = ChiEnv::new(
        db.clone(),
        std::env::temp_dir().join(format!("chi-smoke-{}", uuid::Uuid::new_v4())),
        Arc::new(ChiRuntime::new()),
    );
    assert!(
        chi_runner::resolve_runner_path().is_some(),
        "chi-runner not on PATH"
    );
    let opts = ChiRunOpts {
        engine_id: "not-a-runner-engine".into(),
        prompt: "hello".into(),
        cwd: Some(std::env::temp_dir().to_string_lossy().into_owned()),
        model: None,
        mode: None,
        timeout_seconds: Some(30),
        parent_id: None,
        resume_session_id: None,
        persistent: true,
        tool_policy: None,
    };
    let res = spawn_run(&env, &NoInProcessEngines, opts, "cli")
        .await
        .unwrap();
    let row = cache_get(&db, &res.run_id).await.unwrap().unwrap();
    assert_eq!(row.status, "running");
    assert!(row.pid.is_some(), "detached run records its pid");

    let mut finished = 0;
    for _ in 0..100 {
        finished += reconcile_detached_runs_with(&db, &env.cache_dir, &chi_runner::probe_runner)
            .await
            .unwrap();
        if finished > 0 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!(finished, 1);
    let row = cache_get(&db, &res.run_id).await.unwrap().unwrap();
    assert_eq!(row.status, "failed");
    assert_eq!(
        row.error.as_deref(),
        Some("engine not supported by chi-runner: not-a-runner-engine")
    );
}

/// The transition guard: a run already finished elsewhere (a cancel, the
/// in-process path) is neither overwritten nor re-notified by the sweep.
#[tokio::test]
async fn guarded_finish_leaves_an_already_finished_run_alone() {
    let db = test_db().await;
    let tmp = tempfile::tempdir().unwrap();
    detached_row(&db, tmp.path(), "cancelled", Some(2001), None).await;
    cache_update_status(&db, "cancelled", "cancelled", None)
        .await
        .unwrap();

    assert!(
        !cache_update_done_if_live(&db, "cancelled", "failed", Some("x"))
            .await
            .unwrap()
    );
    let r = cache_get(&db, "cancelled").await.unwrap().unwrap();
    assert_eq!(r.status, "cancelled");
    assert_eq!(r.error, None);
    assert_eq!(r.pid, Some(2001));
}

// ── run → status → resume → cancel against a stub engine ────────────────

#[cfg(unix)]
#[tokio::test]
async fn stub_run_finishes_resumes_and_cancels() {
    use crate::server::shared::notifications::{self, ListQuery, NotificationKind};

    let tmp = tempfile::tempdir().unwrap();
    let env = stub_env(&tmp.path().canonicalize().unwrap());

    // Run: `running` straight away, `done` once the stub exits.
    let res = spawn_run(
        &env,
        &NoInProcessEngines,
        opts("claude-code", "hello", None),
        "cli",
    )
    .await
    .unwrap();
    assert_eq!(res.status, "running");
    assert_eq!(res.error, None);
    let run_id = res.run_id.clone();
    assert!(wait_for(|| async { row_status(&env.db, &run_id).await == "done" }).await);
    let row = cache_get(&env.db, &run_id).await.unwrap().unwrap();
    assert_eq!(row.external_id.as_deref(), Some("sess-stub"));
    assert_eq!(row.owner, "cli");
    assert!(row.ended_at.is_some());
    let status = super::super::chi::status(
        &env.db,
        &env.cache_dir,
        &run_id,
        &chi_runner::probe_runner,
        OutputFiles::InCacheDir,
    )
    .await
    .unwrap();
    assert_eq!(status.status, "done");
    let out = status.output.unwrap();
    assert!(out.contains("--permission-mode default"), "{out}");
    assert!(
        !out.contains("--resume"),
        "a new run resumes nothing: {out}"
    );
    // The reader released its handle once the run ended.
    assert!(wait_for(|| async { env.runtime.len().await == 0 }).await);

    // Resume: same run id, the engine gets `--resume <its session id>`.
    let resumed = resume_run(&env, &NoInProcessEngines, run_id.clone(), "again".into())
        .await
        .unwrap();
    assert_eq!(resumed.run_id, run_id);
    assert_eq!(resumed.status, "running");
    assert!(
        wait_for(|| async {
            let file = read_output_file(&env.run_output_path(&run_id)).await;
            row_status(&env.db, &run_id).await == "done"
                && file
                    .and_then(|f| f.output)
                    .is_some_and(|o| o.contains("--resume sess-stub"))
        })
        .await,
        "resume must relaunch with --resume sess-stub"
    );

    // Cancel: a run that sleeps is killed and ends `cancelled`, unnotified.
    let sleeper = spawn_run(
        &env,
        &NoInProcessEngines,
        opts("claude-code", "please sleep", None),
        "cli",
    )
    .await
    .unwrap();
    assert!(
        crate::access::keepalive_count() >= 1,
        "a live run holds the daemon awake"
    );
    let cancelled = cancel_run(&env.db, &env.runtime, &env.cache_dir, &sleeper.run_id)
        .await
        .unwrap();
    assert_eq!(cancelled.status, "cancelled");
    assert_eq!(cancelled.run_id, sleeper.run_id);
    assert!(
        wait_for(|| async { env.runtime.len().await == 0 }).await,
        "the killed run's reader finished"
    );
    let row = cache_get(&env.db, &sleeper.run_id).await.unwrap().unwrap();
    assert_eq!(row.status, "cancelled");
    let pool = env.db.ensure_pool().await.unwrap();
    let rows = notifications::list(&pool, &ListQuery::default())
        .await
        .unwrap();
    let for_run = |id: &str| {
        rows.iter()
            .filter(|n| n.action.as_ref().and_then(|a| a["runId"].as_str()) == Some(id))
            .map(|n| n.kind)
            .collect::<Vec<_>>()
    };
    assert!(
        for_run(&sleeper.run_id).is_empty(),
        "cancelled is not notified"
    );
    assert_eq!(for_run(&run_id), vec![NotificationKind::RunFinished]);
}

/// A run naming no cwd starts in the surface default (the daemon's home).
#[cfg(unix)]
#[tokio::test]
async fn a_run_without_cwd_uses_the_surface_default() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let env = stub_env(&root);
    assert_eq!(env.run_cwd(None), root.to_string_lossy());
    assert_eq!(env.run_cwd(Some("/elsewhere")), "/elsewhere");
    let desktop = ChiEnv::new(env.db.clone(), env.cache_dir.clone(), env.runtime.clone());
    assert_eq!(
        desktop.run_cwd(None),
        std::env::current_dir().unwrap().to_string_lossy(),
        "the desktop keeps the process cwd"
    );
}

#[tokio::test]
async fn cancel_and_resume_of_an_unknown_run_say_not_found() {
    let tmp = tempfile::tempdir().unwrap();
    let db = Arc::new(test_db().await);
    let env = ChiEnv::new(
        db.clone(),
        tmp.path().join("chi-cache"),
        Arc::new(ChiRuntime::new()),
    );
    let err = cancel_run(&db, &env.runtime, &env.cache_dir, "nope")
        .await
        .err()
        .unwrap();
    assert_eq!(err, "chi run not found: nope");
    let err = resume_run(&env, &NoInProcessEngines, "nope".into(), "x".into())
        .await
        .err()
        .unwrap();
    assert_eq!(err, "chi run not found: nope");
}

/// The daemon has no in-process engines: openrouter is refused, fail-closed,
/// and the row says why.
#[tokio::test]
async fn the_headless_daemon_refuses_openrouter_runs() {
    let tmp = tempfile::tempdir().unwrap();
    let db = Arc::new(test_db().await);
    let env = ChiEnv::new(
        db.clone(),
        tmp.path().join("chi-cache"),
        Arc::new(ChiRuntime::new()),
    );
    let err = spawn_run(
        &env,
        &NoInProcessEngines,
        opts("openrouter", "hi", Some("/tmp")),
        "cli",
    )
    .await
    .err()
    .unwrap();
    assert_eq!(err, HEADLESS_OPENROUTER);
    let rows = cache_list(&db, Some("openrouter"), 10).await.unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].status, "failed");
    assert_eq!(rows[0].error.as_deref(), Some(HEADLESS_OPENROUTER));

    // A (planted) finished openrouter row cannot be resumed here either.
    let err = resume_run(
        &env,
        &NoInProcessEngines,
        rows[0].run_id.clone(),
        "x".into(),
    )
    .await
    .err()
    .unwrap();
    assert_eq!(err, HEADLESS_OPENROUTER);
}

/// A persistent run with no chi-runner installed falls back in-process and
/// says so in `error` while staying `running`. Skipped where a dev has
/// chi-runner on PATH.
#[cfg(unix)]
#[tokio::test]
async fn a_persistent_run_without_chi_runner_falls_back_loudly() {
    if chi_runner::resolve_runner_path().is_some() {
        eprintln!("chi-runner installed on this host — skipping");
        return;
    }
    let tmp = tempfile::tempdir().unwrap();
    let env = stub_env(&tmp.path().canonicalize().unwrap());
    let mut o = opts("claude-code", "hello", None);
    o.persistent = true;
    let res = spawn_run(&env, &NoInProcessEngines, o, "cli")
        .await
        .unwrap();
    assert_eq!(res.status, "running");
    assert!(
        res.error
            .as_deref()
            .is_some_and(|e| e.contains("persistent run fell back to in-process")),
        "{:?}",
        res.error
    );
    assert!(wait_for(|| async { row_status(&env.db, &res.run_id).await == "done" }).await);
}

/// On the daemon a resume confines the row's output path before it reads or
/// writes anything: a row planted (via `db_exec`) to aim the reader at some
/// other file is refused.
#[tokio::test]
async fn resume_refuses_an_output_path_outside_the_cache_dir() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let db = Arc::new(test_db().await);
    let mut env = ChiEnv::new(
        db.clone(),
        root.join("chi-cache"),
        Arc::new(ChiRuntime::new()),
    );
    env.files = OutputFiles::InCacheDir;
    env.ensure_cache_dir().unwrap();
    let victim = root.join("victim.json");
    let mut o = opts("claude-code", "x", None);
    o.resume_session_id = Some("sess-1".into());
    cache_insert(&db, "planted", &o, &victim, "cli")
        .await
        .unwrap();
    cache_update_status(&db, "planted", "done", None)
        .await
        .unwrap();
    let err = resume_run(&env, &NoInProcessEngines, "planted".into(), "x".into())
        .await
        .err()
        .unwrap();
    assert!(err.contains("outside the chi cache dir"), "{err}");
    assert!(!victim.exists(), "nothing was written");
    assert_eq!(row_status(&db, "planted").await, "done", "row untouched");
}

#[test]
fn confine_for_write_keeps_writes_inside_the_cache_dir() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let cache = root.join("chi-cache");
    std::fs::create_dir_all(&cache).unwrap();
    std::fs::write(cache.join("there.json"), "{}").unwrap();
    std::fs::write(root.join("outside.json"), "{}").unwrap();

    assert!(confine_for_write(&cache, &cache.join("there.json")).is_ok());
    assert!(confine_for_write(&cache, &cache.join("new.json")).is_ok());
    assert!(confine_for_write(&cache, &root.join("outside.json")).is_err());
    assert!(confine_for_write(&cache, &root.join("new-outside.json")).is_err());
    assert!(confine_for_write(&cache, &cache.join("../escape.json")).is_err());
    assert!(confine_for_write(&cache, Path::new("/nonexistent-dir/x.json")).is_err());
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(root.join("outside.json"), cache.join("link.json")).unwrap();
        assert!(confine_for_write(&cache, &cache.join("link.json")).is_err());
        std::os::unix::fs::symlink(root.join("dangling"), cache.join("dangle.json")).unwrap();
        assert!(
            confine_for_write(&cache, &cache.join("dangle.json")).is_err(),
            "a write would follow a dangling link out"
        );
    }
}

// ── identity guard and env hygiene ──────────────────────────────────────

#[test]
fn identity_refusal_blocks_root_above_t0_only() {
    let refused = identity_refusal(ExecutorTier::T1, Some(0)).unwrap();
    assert!(refused.contains("as root"), "{refused}");
    assert!(refused.contains("t1"), "{refused}");
    assert!(identity_refusal(ExecutorTier::T2, Some(0)).is_some());
    // A principal child (T1, non-root) runs; a T0 daemon is single-user.
    assert_eq!(identity_refusal(ExecutorTier::T1, Some(28200)), None);
    assert_eq!(identity_refusal(ExecutorTier::T0, Some(0)), None);
    assert_eq!(identity_refusal(ExecutorTier::T1, None), None);
}

#[test]
fn scrubbed_env_drops_the_host_only_secrets() {
    let vars = [
        ("PATH", "/usr/bin"),
        ("HOME", "/home/ada"),
        ("ANTHROPIC_API_KEY", "user-key"),
        ("IKENGA_AUTH_TOKEN", "bearer"),
        ("IKENGA_VAULT_KEY", "vault"),
        ("IKENGA_SECRET_FAL", "operator-default"),
        ("IKENGA_PRINCIPAL_SECRETS_KEY", "wrap"),
        ("IKENGA_PKG_DB_TOKEN", "pkg"),
    ]
    .map(|(k, v)| (OsString::from(k), OsString::from(v)));
    let kept: Vec<String> = scrubbed_env(vars)
        .into_iter()
        .map(|(k, _)| k.to_string_lossy().into_owned())
        .collect();
    // The user's own engine credentials pass; the daemon's never do.
    assert_eq!(kept, ["PATH", "HOME", "ANTHROPIC_API_KEY"]);
}

// ── the prompt never rides argv (I-7) ───────────────────────────────────

/// Marks prompt text in the tests below; must never appear in an argv.
const SENTINEL: &str = "SENTINEL-PROMPT-7f3a";

/// One stub per engine CLI, written once per test process (see
/// [`stub_claude`] on ETXTBSY). Each records its argv (one per line) to
/// `./argv` and its whole stdin to `./stdin` in the directory it runs in
/// (codex: its `--cd`), then speaks just enough of its engine's stream for
/// the run to end `done` with a session id. Stdin containing `sleep` makes
/// it sleep instead — a run to cancel.
#[cfg(unix)]
fn stub_engines() -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    static DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
    DIR.get_or_init(|| {
        let dir = std::env::temp_dir().join(format!("ikenga-chi-stubs-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let record = r#"args=$(printf '%s\n' "$@")
prev=
for a in "$@"; do [ "$prev" = --cd ] && cd "$a"; prev=$a; done
printf '%s\n' "$args" > argv
cat > stdin
case "$(cat stdin)" in *sleep*) exec sleep 30;; esac
"#;
        let stubs = [
            (
                "claude",
                r#"printf '%s\n' '{"type":"system","subtype":"init","session_id":"sess-claude"}'
printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"text","text":"ok"}]}}'
printf '%s\n' '{"type":"result","subtype":"success","stop_reason":"end_turn"}'"#,
            ),
            (
                "agy",
                r#"printf '%s\n' '{"event":"init","conversation_id":"conv-agy"}'
printf '%s\n' '{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"ok"}}'
printf '%s\n' '{"event":"result","result":{"status":"SUCCESS"}}'"#,
            ),
            (
                "codex",
                r#"printf '%s\n' '{"type":"thread.started","thread_id":"thread-codex"}'
printf '%s\n' '{"type":"turn.completed","usage":{}}'"#,
            ),
            (
                "opencode",
                r#"printf '%s\n' '{"type":"text","sessionID":"ses_opencode","part":{"type":"text","text":"ok"}}'
printf '%s\n' '{"type":"step_finish","sessionID":"ses_opencode","part":{"reason":"stop"}}'"#,
            ),
            (
                "pi",
                r#"printf '%s\n' '{"type":"session","version":3,"id":"pi-session"}'
printf '%s\n' '{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"ok"}}'
printf '%s\n' '{"type":"agent_end","messages":[{"role":"assistant","stopReason":"stop"}]}'"#,
            ),
        ];
        for (bin, speak) in stubs {
            let path = dir.join(bin);
            std::fs::write(&path, format!("#!/bin/sh\n{record}{speak}\n")).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        dir
    })
    .clone()
}

/// Resolves every engine binary to its stub in [`stub_engines`].
#[cfg(unix)]
struct StubDirResolver(PathBuf);

#[cfg(unix)]
impl EngineResolver for StubDirResolver {
    fn native(&self, binary: &str) -> Option<PathBuf> {
        let path = self.0.join(binary);
        path.is_file().then_some(path)
    }
    fn in_wsl<'a>(&'a self, _binary: &'a str, _distro: Option<&'a str>) -> BoxFuture<'a, WslLookup> {
        Box::pin(std::future::ready(WslLookup::NotFound))
    }
}

/// A daemon-shaped env over every stub engine.
#[cfg(unix)]
fn stub_engines_env(root: &Path) -> ChiEnv {
    let mut env = stub_env(root);
    env.resolver = Arc::new(StubDirResolver(stub_engines()));
    env
}

/// Every engine with its stub's session id and the flag its resume passes it
/// with.
const ENGINES: &[(&str, &str, &str)] = &[
    ("claude-code", "sess-claude", "--resume"),
    ("antigravity-cli", "conv-agy", "--conversation"),
    ("codex", "thread-codex", "resume"),
    ("opencode", "ses_opencode", "--session"),
    ("pi", "pi-session", "--session"),
];

/// What `engine` must have read on stdin for `prompt`.
fn assert_stdin_carries(engine: &str, stdin: &str, prompt: &str) {
    match engine {
        "claude-code" => {
            let v: serde_json::Value = serde_json::from_str(stdin.trim()).unwrap();
            assert_eq!(v["type"], "user", "{engine}: {stdin}");
            assert_eq!(v["message"]["content"], prompt, "{engine}");
        }
        "antigravity-cli" => {
            let v: serde_json::Value = serde_json::from_str(stdin.trim()).unwrap();
            assert_eq!(v["event"], "user", "{engine}: {stdin}");
            assert_eq!(v["message"]["content"], prompt, "{engine}");
        }
        _ => assert_eq!(stdin, prompt, "{engine}: the bare prompt"),
    }
}

/// I-7: no engine ever gets the prompt — of a new run or of a resume's
/// follow-up — on its command line, where every uid on the host can read it
/// from `/proc/<pid>/cmdline` unless *its* procfs is `hidepid` (which no check
/// in this process can establish: an SSH session uses the host `/proc`). Each
/// engine runs against a stub that records the argv it was exec'd with and
/// what it read on stdin: the prompt is only ever on stdin. A persistent run
/// of an engine chi-runner would hand the prompt on argv stays in-process.
/// Before the fix, pi / opencode / antigravity-cli ran as `… -p <prompt>`.
#[cfg(unix)]
#[tokio::test]
async fn no_engine_ever_sees_the_prompt_in_argv() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let env = stub_engines_env(&root);

    for &(engine, session, resume_flag) in ENGINES {
        // chi-runner would launch the real engine CLI, not the stub: persistent
        // is only exercised where it stays in-process by design.
        let detachable = RUNNER_STDIN_ENGINES.contains(&engine);
        for persistent in [false, true] {
            if persistent && detachable {
                continue;
            }
            let cwd = root.join(format!("{engine}-{persistent}"));
            std::fs::create_dir_all(&cwd).unwrap();
            let read = |name: &str| std::fs::read_to_string(cwd.join(name)).unwrap_or_default();

            // A new run.
            let prompt = format!("{SENTINEL} new run, it's $HOME; `id` \"q\"");
            let mut o = opts(engine, &prompt, Some(cwd.to_string_lossy().as_ref()));
            o.persistent = persistent;
            let res = spawn_run(&env, &NoInProcessEngines, o, "cli")
                .await
                .unwrap();
            assert_eq!(res.status, "running", "{engine}");
            if persistent {
                assert_eq!(res.error, Some(not_detachable_warning(engine)), "{engine}");
                assert!(!res.error.as_deref().unwrap().contains(SENTINEL));
            } else {
                assert_eq!(res.error, None, "{engine}");
            }
            let run_id = res.run_id.clone();
            assert!(
                wait_for(|| async { row_status(&env.db, &run_id).await == "done" }).await,
                "{engine}: {:?}",
                cache_get(&env.db, &run_id).await.unwrap().unwrap().error
            );
            let argv = read("argv");
            assert!(!argv.is_empty(), "{engine}: the stub ran");
            assert!(!argv.contains(SENTINEL), "{engine} argv: {argv}");
            assert_stdin_carries(engine, &read("stdin"), &prompt);
            let row = cache_get(&env.db, &run_id).await.unwrap().unwrap();
            assert_eq!(row.external_id.as_deref(), Some(session), "{engine}");
            assert_eq!(row.pid, None, "{engine}: ran in-process");

            // A resume: the follow-up goes to stdin too, the session id to argv.
            let follow_up = format!("{SENTINEL} follow-up for {engine}");
            resume_run(&env, &NoInProcessEngines, run_id.clone(), follow_up.clone())
                .await
                .unwrap();
            assert!(
                wait_for(|| async {
                    row_status(&env.db, &run_id).await == "done"
                        && read("stdin").contains("follow-up")
                })
                .await,
                "{engine}: resume finished"
            );
            let argv = read("argv");
            assert!(!argv.contains(SENTINEL), "{engine} resume argv: {argv}");
            let args: Vec<&str> = argv.lines().collect();
            let flag = args.iter().position(|a| *a == resume_flag);
            assert_eq!(
                flag.map(|i| args[i + 1]),
                Some(session),
                "{engine} resumes its session: {argv}"
            );
            assert_stdin_carries(engine, &read("stdin"), &follow_up);
        }
    }
    // No runner conf was ever written: nothing went detached.
    let confs: Vec<_> = std::fs::read_dir(&env.cache_dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().ends_with(".conf.json"))
        .collect();
    assert!(confs.is_empty(), "{confs:?}");
}

/// Cancel of an in-process run of each formerly-argv engine: killed, row
/// `cancelled`, the prompt never on its argv, nothing left behind that holds
/// it but the principal's own row and output file.
#[cfg(unix)]
#[tokio::test]
async fn a_cancelled_run_never_had_the_prompt_in_argv() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let env = stub_engines_env(&root);
    for engine in ["antigravity-cli", "opencode", "pi"] {
        let cwd = root.join(engine);
        std::fs::create_dir_all(&cwd).unwrap();
        let prompt = format!("{SENTINEL} please sleep");
        let res = spawn_run(
            &env,
            &NoInProcessEngines,
            opts(engine, &prompt, Some(cwd.to_string_lossy().as_ref())),
            "cli",
        )
        .await
        .unwrap();
        // The stub has read its stdin (and so recorded its argv) and sleeps.
        assert!(
            wait_for(|| async {
                std::fs::read_to_string(cwd.join("stdin")).is_ok_and(|s| s.contains("sleep"))
            })
            .await,
            "{engine} started"
        );
        let argv = std::fs::read_to_string(cwd.join("argv")).unwrap();
        assert!(!argv.contains(SENTINEL), "{engine} argv: {argv}");
        let cancelled = cancel_run(&env.db, &env.runtime, &env.cache_dir, &res.run_id)
            .await
            .unwrap();
        assert_eq!(cancelled.status, "cancelled");
        assert!(
            wait_for(|| async { env.runtime.len().await == 0 }).await,
            "{engine}: the killed run's reader finished"
        );
        assert_eq!(row_status(&env.db, &res.run_id).await, "cancelled");
    }
    // The cache dir is owner-only and holds no runner conf.
    use std::os::unix::fs::PermissionsExt;
    let mode = std::fs::metadata(&env.cache_dir)
        .unwrap()
        .permissions()
        .mode();
    assert_eq!(mode & 0o777, 0o700);
    assert!(!std::fs::read_dir(&env.cache_dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .any(|e| e.file_name().to_string_lossy().ends_with(".conf.json")));
}

#[test]
fn every_engine_reads_its_prompt_from_stdin() {
    let p = "line one\nit's \"quoted\"";
    let claude: serde_json::Value =
        serde_json::from_str(stdin_payload("claude-code", p).trim_end()).unwrap();
    assert_eq!(
        claude,
        serde_json::json!({"type":"user","message":{"role":"user","content":p}})
    );
    let agy = stdin_payload("antigravity-cli", p);
    assert!(
        agy.ends_with('\n') && agy.matches('\n').count() == 1,
        "one NDJSON line"
    );
    let agy: serde_json::Value = serde_json::from_str(agy.trim_end()).unwrap();
    assert_eq!(
        agy,
        serde_json::json!({"event":"user","message":{"content":p}})
    );
    for engine in ["codex", "opencode", "pi"] {
        assert_eq!(stdin_payload(engine, p), p, "{engine}");
        assert_eq!(prompt_stdin(engine), PromptStdin::Raw);
    }
    // Only stdin-fed engines go to chi-runner (it builds `agy -p <prompt>`).
    assert_eq!(RUNNER_STDIN_ENGINES, ["claude-code", "codex"]);
}

#[test]
fn opencode_json_lines_parse() {
    let line = |s: &str| parse_opencode_line(&serde_json::from_str(s).unwrap());
    assert_eq!(
        line(r#"{"type":"step_start","sessionID":"ses_1","part":{"type":"step-start"}}"#),
        LineEvent {
            session_id: Some("ses_1".into()),
            ..LineEvent::default()
        }
    );
    let text = line(r#"{"type":"text","sessionID":"ses_1","part":{"type":"text","text":"PONG"}}"#);
    assert_eq!(text.text.as_deref(), Some("PONG"));
    assert!(!text.done);
    assert!(line(r#"{"type":"step_finish","sessionID":"s","part":{"reason":"stop"}}"#).done);
    assert!(!line(r#"{"type":"step_finish","sessionID":"s","part":{"reason":"tool-calls"}}"#).done);
    // The shape opencode 1.18 prints for a failed run.
    let err = line(
        r#"{"type":"error","sessionID":"s","error":{"name":"UnknownError","data":{"message":"Unexpected server error."}}}"#,
    );
    assert_eq!(err.error.as_deref(), Some("Unexpected server error."));
    assert_eq!(
        line(r#"{"type":"error","error":{"name":"APIError"}}"#)
            .error
            .as_deref(),
        Some("APIError")
    );
}

#[test]
fn pi_json_lines_parse() {
    let line = |s: &str| parse_pi_line(&serde_json::from_str(s).unwrap());
    assert_eq!(
        line(r#"{"type":"session","version":3,"id":"9f1e","cwd":"/w"}"#)
            .session_id
            .as_deref(),
        Some("9f1e")
    );
    assert_eq!(
        line(r#"{"type":"message_update","message":{},"assistantMessageEvent":{"type":"text_delta","delta":"He"}}"#)
            .text
            .as_deref(),
        Some("He")
    );
    assert_eq!(
        line(
            r#"{"type":"message_update","assistantMessageEvent":{"type":"thinking_delta","delta":"x"}}"#
        ),
        LineEvent::default()
    );
    let ok = line(
        r#"{"type":"agent_end","messages":[{"role":"user"},{"role":"assistant","stopReason":"stop"}]}"#,
    );
    assert!(ok.done && ok.error.is_none());
    let failed = line(
        r#"{"type":"agent_end","messages":[{"role":"assistant","stopReason":"error","errorMessage":"429 rate limited"}]}"#,
    );
    assert!(failed.done);
    assert_eq!(failed.error.as_deref(), Some("429 rate limited"));
    assert_eq!(
        line(r#"{"type":"agent_end","messages":[{"role":"assistant","stopReason":"aborted"}]}"#)
            .error
            .as_deref(),
        Some("request aborted")
    );
}

/// A persistent run's runner conf carries the prompt: it is written
/// owner-only, a planted run id can't aim it (or its removal) outside the
/// cache dir, and it is deleted once the runner is done with it — when the
/// sweep sees the run end, and on cancel — but kept while the runner runs.
#[cfg(unix)]
#[tokio::test]
async fn runner_conf_is_private_and_removed_when_the_run_ends() {
    use chi_runner::{conf_path, remove_conf, write_private, PidProbe};
    use std::os::unix::fs::PermissionsExt;

    let db = test_db().await;
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;

    // Owner-only, even over a world-readable file already there.
    let stale = dir.join("stale.conf.json");
    std::fs::write(&stale, "old").unwrap();
    std::fs::set_permissions(&stale, std::fs::Permissions::from_mode(0o644)).unwrap();
    write_private(&stale, SENTINEL.as_bytes()).unwrap();
    assert_eq!(mode(&stale), 0o600);
    assert_eq!(std::fs::read_to_string(&stale).unwrap(), SENTINEL);

    for bad in ["", "../x", "a/b", "..", "x.conf"] {
        assert_eq!(conf_path(dir, bad), None, "{bad:?}");
    }
    let sub = dir.join("sub");
    std::fs::create_dir_all(&sub).unwrap();
    let outside = dir.join("x.conf.json");
    std::fs::write(&outside, "not ours").unwrap();
    remove_conf(&sub, "../x");
    assert!(outside.exists(), "a planted run id deletes nothing outside");

    let conf = |id: &str| {
        let p = conf_path(dir, id).unwrap();
        write_private(&p, SENTINEL.as_bytes()).unwrap();
        p
    };
    let ended = conf("ended");
    let alive = conf("alive");
    let cancelled = conf("cancelled");
    detached_row(&db, dir, "ended", Some(3001), Some(r#"{"status":"done"}"#)).await;
    detached_row(
        &db,
        dir,
        "alive",
        Some(3002),
        Some(r#"{"status":"running"}"#),
    )
    .await;
    detached_row(&db, dir, "cancelled", Some(999_999_999), None).await;
    let probe = |pid: u32| match pid {
        3002 => PidProbe::Ours,
        _ => PidProbe::Dead,
    };
    assert_eq!(
        reconcile_detached_runs_with(&db, dir, &probe)
            .await
            .unwrap(),
        2,
        "ended + the dead runner of `cancelled`"
    );
    assert!(!ended.exists(), "the sweep dropped a finished run's conf");
    assert!(alive.exists(), "a live runner keeps its conf");

    // Cancel drops it too (the pid is no runner of ours: nothing signalled).
    write_private(&cancelled, SENTINEL.as_bytes()).unwrap();
    let runtime = ChiRuntime::new();
    cancel_run(&db, &runtime, dir, "cancelled").await.unwrap();
    assert!(!cancelled.exists(), "cancel dropped the conf");
    remove_conf(dir, "alive");
    assert!(!alive.exists());
    remove_conf(dir, "alive"); // already gone: fine
}

/// Operator-secret regression: the daemon expands only `~` in a run's cwd.
/// Before the fix `shellexpand::full` resolved `$VAR` against the daemon's
/// own environment — which carries every `IKENGA_SECRET_*` operator default —
/// and the value went into codex's `--cd` argv and the runner's conf file,
/// handing a Dispatch-only caller what needs Secrets. `$HOME` / `$PATH`
/// stand in for the secret (same mechanism, no process-env mutation).
// The daemon runs on Unix (on Windows in WSL), and `$HOME` is its variable.
#[cfg(unix)]
#[tokio::test]
async fn the_daemon_expands_only_tilde_in_a_run_cwd() {
    let home = std::env::var("HOME").expect("HOME is set");
    let path = std::env::var("PATH").expect("PATH is set");
    let mut env = ChiEnv::new(
        Arc::new(PaDb::new(std::env::temp_dir().join("unused.db"))),
        std::env::temp_dir().join("chi-cache"),
        Arc::new(ChiRuntime::new()),
    );
    env.cwd_expansion = CwdExpansion::TildeOnly;

    for (asked, want) in [
        (
            "$IKENGA_SECRET_DEMO_KEY",
            "$IKENGA_SECRET_DEMO_KEY".to_string(),
        ),
        ("$PATH", "$PATH".to_string()),
        ("/w/${PATH}/x", "/w/${PATH}/x".to_string()),
        ("$HOME/proj", "$HOME/proj".to_string()),
        ("~/proj", format!("{home}/proj")),
        ("~", home.clone()),
        ("/abs/dir", "/abs/dir".to_string()),
    ] {
        assert_eq!(env.run_cwd(Some(asked)), want, "{asked}");
    }

    // End to end into the engine argv: codex's `--cd` is the literal cwd.
    let cwd = env.run_cwd(Some("$PATH"));
    let cmd = build_engine_command_with(
        &FakeResolver::native(&["codex"]),
        "codex",
        &cwd,
        None,
        None,
        None,
    ).await
    .unwrap();
    let args = args_of(&cmd);
    let cd = args.iter().position(|a| a == "--cd").unwrap();
    assert_eq!(args[cd + 1], "$PATH");
    assert!(
        !args.iter().any(|a| a.contains(&path)),
        "no environment value reaches the argv: {args:?}"
    );

    // The desktop keeps its historical full expansion.
    let desktop = ChiEnv::new(env.db.clone(), env.cache_dir.clone(), env.runtime.clone());
    assert_eq!(desktop.cwd_expansion, CwdExpansion::Full);
    assert_eq!(desktop.run_cwd(Some("$HOME/proj")), format!("{home}/proj"));
}

fn tail_of(lines: &[&str]) -> StderrTail {
    let lines: Vec<String> = lines.iter().map(|l| l.to_string()).collect();
    StderrTail(Some(tokio::spawn(async move { lines })))
}

/// A failed run names an infrastructure cause found in the engine's stderr,
/// and only the classified cause — never the raw stderr text.
#[tokio::test]
async fn failed_run_error_names_the_stderr_cause() {
    let err = explain_failure(
        Some("engine child exited without a done envelope"),
        tail_of(&["prompt: secret stuff", "OAuth error: getaddrinfo EAI_AGAIN platform.claude.com"]),
    )
    .await
    .unwrap();
    assert_eq!(
        err,
        "engine child exited without a done envelope — network unreachable from the engine (EAI_AGAIN)"
    );
    assert!(!err.contains("secret"));

    // Nothing recognisable: the base error stands alone.
    let err = explain_failure(Some("codex reported turn.failed"), tail_of(&["boom"])).await;
    assert_eq!(err.as_deref(), Some("codex reported turn.failed"));

    // A run that didn't fail gets no error at all.
    assert_eq!(explain_failure(None, tail_of(&["EAI_AGAIN"])).await, None);
    // No stderr pipe: base error.
    assert_eq!(
        explain_failure(Some("x"), StderrTail(None)).await.as_deref(),
        Some("x")
    );
}

// ── WSL pre-run probe (honest-failure-states WP-7, D-21) ─────────────────

fn wsl_with_health(state: WslHealthState) -> FakeResolver {
    FakeResolver {
        distro: Some("Ubuntu"),
        health: Some(state),
        ..FakeResolver::wsl(&["claude", "codex"])
    }
}

/// `no_route`, `dns_only` and `wsl_down` are WSL's own fault: the launch
/// fails with the cause instead of building a command.
#[tokio::test]
async fn a_wsl_launch_with_broken_wsl_networking_fails_before_building() {
    for state in [
        WslHealthState::NoRoute,
        WslHealthState::DnsOnly,
        WslHealthState::WslDown,
    ] {
        let r = wsl_with_health(state);
        let err = build_engine_command_with(&r, "claude-code", "/tmp", None, None, None)
            .await
            .unwrap_err();
        assert_eq!(
            err,
            format!("Can't start the engine in WSL — probe said {}", state.as_str()),
            "{state:?}"
        );
        assert_eq!(*r.health_asked.lock().unwrap(), [Some("Ubuntu".to_string())]);
    }
}

/// `ok`, `host_offline` (not WSL's fault) and `not_installed` (the lookup
/// already answered) launch as before.
#[tokio::test]
async fn a_wsl_launch_proceeds_when_wsl_is_not_at_fault() {
    for state in [
        WslHealthState::Ok,
        WslHealthState::HostOffline,
        WslHealthState::NotInstalled,
    ] {
        let r = wsl_with_health(state);
        let cmd = build_engine_command_with(&r, "codex", "/tmp", None, None, None)
            .await
            .unwrap_or_else(|e| panic!("{state:?}: {e}"));
        assert_eq!(cmd.program, std::ffi::OsString::from("wsl.exe"), "{state:?}");
        assert_eq!(r.health_asked.lock().unwrap().len(), 1, "{state:?}");
    }
    // No probe at all (a host without WSL health): proceeds too.
    let r = FakeResolver::wsl(&["claude"]);
    assert!(build_engine_command_with(&r, "claude-code", "/tmp", None, None, None)
        .await
        .is_ok());
}

/// A native engine is never probed: the check costs non-WSL launches
/// nothing, even while WSL is down.
#[tokio::test]
async fn a_native_launch_never_probes_wsl() {
    let r = FakeResolver {
        native: vec!["claude"],
        ..wsl_with_health(WslHealthState::NoRoute)
    };
    build_engine_command_with(&r, "claude-code", "/tmp", None, None, None)
        .await
        .unwrap();
    assert!(r.health_asked.lock().unwrap().is_empty());
}

/// Through the run path: the run fails at once without spawning, the row
/// carries the cause, and the same `fix.wsl_network` row the desktop's probe
/// raises is recorded (alongside the run's own `run_failed`).
#[tokio::test]
async fn a_run_on_broken_wsl_fails_immediately_and_raises_the_wsl_notification() {
    let tmp = tempfile::tempdir().unwrap();
    let db = Arc::new(test_db().await);
    let env = ChiEnv {
        resolver: Arc::new(wsl_with_health(WslHealthState::NoRoute)),
        ..ChiEnv::new(db.clone(), tmp.path().join("chi-cache"), Arc::new(ChiRuntime::new()))
    };
    let err = spawn_run(
        &env,
        &NoInProcessEngines,
        opts("claude-code", "hi", Some("/tmp")),
        "cli",
    )
    .await
    .err()
    .unwrap();
    assert_eq!(err, "Can't start the engine in WSL — probe said no_route");
    let rows = cache_list(&db, Some("claude-code"), 10).await.unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].status, "failed");
    assert_eq!(rows[0].error.as_deref(), Some(err.as_str()));
    assert!(env.runtime.remove(&rows[0].run_id).await.is_none(), "nothing was spawned");

    let pool = db.ensure_pool().await.unwrap();
    let open = crate::server::shared::notifications::open_rows_with_key_prefix(
        &pool,
        crate::server::shared::notifications::wsl::WSL_NETWORK_KEY_PREFIX,
    )
    .await
    .unwrap();
    assert_eq!(open.len(), 1, "{open:?}");
    assert_eq!(open[0].0, "wsl:network:ubuntu");
}

/// The open `fix.wsl_network` rows' keys.
async fn open_wsl_rows(db: &PaDb) -> Vec<String> {
    let pool = db.ensure_pool().await.unwrap();
    crate::server::shared::notifications::open_rows_with_key_prefix(
        &pool,
        crate::server::shared::notifications::wsl::WSL_NETWORK_KEY_PREFIX,
    )
    .await
    .unwrap()
    .into_iter()
    .map(|(key, _)| key)
    .collect()
}

fn env_with(db: &Arc<PaDb>, root: &Path, resolver: FakeResolver) -> ChiEnv {
    ChiEnv {
        resolver: Arc::new(resolver),
        ..ChiEnv::new(db.clone(), root.join("chi-cache"), Arc::new(ChiRuntime::new()))
    }
}

/// A `wsl_down` that rests only on `wsl.exe` timing out is "couldn't
/// tell": the binary lookup just saw WSL answer, so the launch proceeds.
/// One that rests on an answer still fails.
#[tokio::test]
async fn an_inconclusive_wsl_down_does_not_block_the_launch() {
    let r = FakeResolver {
        inconclusive: true,
        ..wsl_with_health(WslHealthState::WslDown)
    };
    let cmd = build_engine_command_with(&r, "claude-code", "/tmp", None, None, None)
        .await
        .unwrap();
    assert_eq!(cmd.program, std::ffi::OsString::from("wsl.exe"));

    let r = wsl_with_health(WslHealthState::WslDown);
    assert!(build_engine_command_with(&r, "claude-code", "/tmp", None, None, None)
        .await
        .is_err());
}

/// A probe that outruns the pre-run budget doesn't hold the run up: the
/// launch proceeds without it.
#[tokio::test]
async fn a_probe_past_the_preflight_budget_proceeds() {
    let r = FakeResolver {
        hang: true,
        ..wsl_with_health(WslHealthState::NoRoute)
    };
    let started = std::time::Instant::now();
    wsl_preflight_within(&r, Some("Ubuntu"), std::time::Duration::from_millis(50))
        .await
        .unwrap();
    assert!(started.elapsed() < std::time::Duration::from_secs(5));
    assert_eq!(r.health_asked.lock().unwrap().len(), 1);
}

/// A cached verdict still fails the run (it is still evidence), but it was
/// reported when it was measured, so the run raises no second row; and an
/// inconclusive fresh one raises none at all.
#[tokio::test]
async fn only_fresh_conclusive_probes_raise_the_wsl_notification() {
    let tmp = tempfile::tempdir().unwrap();
    let db = Arc::new(test_db().await);

    let cached = env_with(
        &db,
        tmp.path(),
        FakeResolver {
            cached: true,
            ..wsl_with_health(WslHealthState::NoRoute)
        },
    );
    let err = spawn_run(&cached, &NoInProcessEngines, opts("claude-code", "hi", Some("/tmp")), "cli")
        .await
        .err()
        .unwrap();
    assert_eq!(err, "Can't start the engine in WSL — probe said no_route");
    assert!(open_wsl_rows(&db).await.is_empty(), "a cached probe re-reported");

    let inconclusive = env_with(
        &db,
        tmp.path(),
        FakeResolver {
            inconclusive: true,
            ..wsl_with_health(WslHealthState::WslDown)
        },
    );
    let reporting = inconclusive.reporting_resolver();
    wsl_preflight(&reporting, Some("Ubuntu")).await.unwrap();
    assert!(open_wsl_rows(&db).await.is_empty(), "an inconclusive probe raised a row");
}

/// One episode, one row: two failing runs coalesce into a single open
/// `wsl:network:<distro>` row, and the next fresh `ok` probe ends it.
#[tokio::test]
async fn repeated_failing_runs_share_one_row_until_an_ok_probe() {
    let tmp = tempfile::tempdir().unwrap();
    let db = Arc::new(test_db().await);
    let broken = env_with(&db, tmp.path(), wsl_with_health(WslHealthState::NoRoute));
    for _ in 0..2 {
        assert!(spawn_run(&broken, &NoInProcessEngines, opts("claude-code", "hi", Some("/tmp")), "cli")
            .await
            .is_err());
    }
    assert_eq!(open_wsl_rows(&db).await, ["wsl:network:ubuntu"]);

    let healthy = env_with(&db, tmp.path(), wsl_with_health(WslHealthState::Ok));
    let reporting = healthy.reporting_resolver();
    wsl_preflight(&reporting, Some("Ubuntu")).await.unwrap();
    assert!(open_wsl_rows(&db).await.is_empty(), "ok didn't resolve the row");
}

/// `resume_run` goes through the same check: the resumed turn fails with
/// the cause, the row records it, and the notification is raised.
#[tokio::test]
async fn a_resume_on_broken_wsl_fails_with_the_cause() {
    let tmp = tempfile::tempdir().unwrap();
    let db = Arc::new(test_db().await);
    let env = env_with(&db, tmp.path(), wsl_with_health(WslHealthState::DnsOnly));
    env.ensure_cache_dir().unwrap();
    let run_id = "resume-wsl";
    let mut first = opts("claude-code", "hi", Some("/tmp"));
    first.resume_session_id = Some("sess-1".into());
    cache_insert(&db, run_id, &first, &env.run_output_path(run_id), "cli")
        .await
        .unwrap();

    let err = resume_run(&env, &NoInProcessEngines, run_id.into(), "again".into())
        .await
        .err()
        .unwrap();
    assert_eq!(err, "Can't start the engine in WSL — probe said dns_only");
    let row = crate::server::shared::chi::cache_get(&db, run_id).await.unwrap().unwrap();
    assert_eq!(row.status, "failed");
    assert_eq!(row.error.as_deref(), Some(err.as_str()));
    assert_eq!(open_wsl_rows(&db).await, ["wsl:network:ubuntu"]);
}

// ── Persistent runs and WSL-only engines (WP-7, D-21) ────────────────────

/// chi-runner launches engines from the host PATH only, so a persistent run
/// of an engine found only inside WSL stays in-process (which launches it
/// through wsl.exe) and says so; a native engine may go detached; an engine
/// that can't launch at all fails with the same cause the in-process path
/// would give.
#[tokio::test]
async fn detached_launch_check_keeps_wsl_only_engines_in_process() {
    let native = FakeResolver::native(&["claude", "codex"]);
    for engine in ["claude-code", "codex"] {
        assert_eq!(
            detached_launch_check(&native, engine, "/tmp").await,
            Ok(None),
            "{engine}"
        );
    }

    let wsl_only = wsl_with_health(WslHealthState::Ok);
    for engine in ["claude-code", "codex"] {
        let warning = detached_launch_check(&wsl_only, engine, "/tmp")
            .await
            .unwrap()
            .unwrap_or_else(|| panic!("{engine}: went detached"));
        assert_eq!(warning, wsl_only_warning(engine));
        assert!(warning.contains("installed only inside WSL"), "{warning}");
        assert!(warning.contains("NOT survive"), "{warning}");
        assert!(warning.starts_with("persistent run fell back to in-process"), "{warning}");
    }

    let missing = FakeResolver::native(&[]);
    let err = detached_launch_check(&missing, "claude-code", "/tmp")
        .await
        .unwrap_err();
    assert!(err.contains("engine binary `claude` not found"), "{err}");

    let broken = wsl_with_health(WslHealthState::NoRoute);
    assert_eq!(
        detached_launch_check(&broken, "claude-code", "/tmp").await,
        Err("Can't start the engine in WSL — probe said no_route".to_string())
    );
}

/// A persistent run on broken WSL fails at once with the cause — before any
/// chi-runner is tried — and raises the WSL notification, like a one-off.
#[tokio::test]
async fn a_persistent_run_on_broken_wsl_fails_before_chi_runner() {
    let tmp = tempfile::tempdir().unwrap();
    let db = Arc::new(test_db().await);
    let env = env_with(&db, tmp.path(), wsl_with_health(WslHealthState::DnsOnly));
    let mut o = opts("claude-code", "hi", Some("/tmp"));
    o.persistent = true;
    let err = spawn_run(&env, &NoInProcessEngines, o, "cli")
        .await
        .err()
        .unwrap();
    assert_eq!(err, "Can't start the engine in WSL — probe said dns_only");
    let rows = cache_list(&db, Some("claude-code"), 10).await.unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].status, "failed");
    assert_eq!(rows[0].error.as_deref(), Some(err.as_str()));
    assert_eq!(rows[0].pid, None, "no chi-runner was spawned");
    assert_eq!(open_wsl_rows(&db).await, ["wsl:network:ubuntu"]);
}

// ── per-run tool policy (`opts.toolPolicy`) ─────────────────────────────

fn sample_policy() -> ToolPolicy {
    ToolPolicy::from_value(&serde_json::json!({
        "tools": ["Read", "Bash"],
        "allowedTools": ["Read", "Bash(./scripts/submit.sh:*)"],
        "disallowedTools": ["Bash(curl:*)", "Bash(rm *)"],
        "mode": "dontAsk",
        "strictMcp": true,
        "settingSources": [],
    }))
    .unwrap()
}

/// Everything a policy adds to a Claude Code run, in order, for
/// [`sample_policy`].
const SAMPLE_POLICY_FLAGS: &[&str] = &[
    "--tools",
    "Read,Bash",
    "--allowedTools",
    "Read",
    "Bash(./scripts/submit.sh:*)",
    "--disallowedTools",
    "Bash(curl:*)",
    "Bash(rm *)",
    "--strict-mcp-config",
    "--setting-sources",
    "",
    "--disable-slash-commands",
];

/// A policy run's argv, exactly: the base argv with the policy's mode, then
/// resume and model as ever, then the policy flags. A run with no policy is
/// the argv it always was, and `build_engine_command_with` is that run.
#[tokio::test]
async fn policy_run_argv_is_exact_and_a_normal_run_is_unchanged() {
    let r = FakeResolver::native(&["claude"]);
    let policy = sample_policy();

    let normal = build_engine_command_with(&r, "claude-code", "/tmp", Some("opus"), None, None)
        .await
        .unwrap();
    assert_eq!(
        args_of(&normal),
        [
            "--permission-prompt-tool",
            "stdio",
            "--permission-mode",
            "default",
            "--print",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
            "--model",
            "opus",
        ]
    );
    let none = build_engine_command_policy(
        &r,
        "claude-code",
        "/tmp",
        Some("opus"),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(args_of(&none), args_of(&normal), "no policy = byte-for-byte");

    // The caller's `mode` does not matter: the policy's is the run's.
    let run = build_engine_command_policy(
        &r,
        "claude-code",
        "/tmp",
        Some("opus"),
        Some("bypassPermissions"),
        None,
        Some(&policy),
    )
    .await
    .unwrap();
    let mut want: Vec<String> = [
        "--permission-prompt-tool",
        "stdio",
        "--permission-mode",
        "dontAsk",
        "--print",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--model",
        "opus",
    ]
    .map(String::from)
    .to_vec();
    want.extend(SAMPLE_POLICY_FLAGS.iter().map(|s| s.to_string()));
    assert_eq!(args_of(&run), want);

    // Resume keeps the policy flags, after `--resume`/`--model`.
    let resumed = build_engine_command_policy(
        &r,
        "claude-code",
        "/tmp",
        Some("opus"),
        None,
        Some("sess-1"),
        Some(&policy),
    )
    .await
    .unwrap();
    let args = args_of(&resumed);
    let i = args.iter().position(|a| a == "--resume").unwrap();
    assert_eq!(args[i + 1], "sess-1");
    assert_eq!(&args[args.len() - SAMPLE_POLICY_FLAGS.len()..], SAMPLE_POLICY_FLAGS);
    // The prompt is never on argv (it rides stdin): nothing after the flags.
    assert_eq!(args.last().map(String::as_str), Some("--disable-slash-commands"));
}

#[tokio::test]
async fn policy_argv_edge_shapes() {
    let r = FakeResolver::native(&["claude"]);
    // No tools at all, no rule lists, project settings.
    let p = ToolPolicy::from_value(&serde_json::json!({
        "tools": [], "mode": "default", "strictMcp": true, "settingSources": ["project"],
    }))
    .unwrap();
    let cmd = build_engine_command_policy(&r, "claude-code", "/tmp", None, None, None, Some(&p))
        .await
        .unwrap();
    let args = args_of(&cmd);
    assert_eq!(args[args.iter().position(|a| a == "--permission-mode").unwrap() + 1], "default");
    let at = args.iter().position(|a| a == "--tools").unwrap();
    assert_eq!(
        &args[at..],
        [
            "--tools",
            "",
            "--strict-mcp-config",
            "--setting-sources",
            "project",
            "--disable-slash-commands"
        ],
        "`--tools \"\"` is the empty set; empty rule lists add no flag"
    );

    // A policy on any other engine is refused, never dropped.
    for engine in ["codex", "opencode", "pi", "antigravity-cli"] {
        let err = build_engine_command_policy(
            &FakeResolver::native(&["codex", "opencode", "pi", "agy"]),
            engine,
            "/tmp",
            None,
            None,
            None,
            Some(&sample_policy()),
        )
        .await
        .err()
        .unwrap();
        assert!(err.contains("only supported for the claude-code engine"), "{engine}: {err}");
    }
}

/// Unknown or malformed policy fields are errors, never ignored.
#[test]
fn malformed_tool_policy_is_rejected() {
    use serde_json::json;
    let ok = || {
        json!({
            "tools": ["Read"], "allowedTools": ["Read"], "disallowedTools": [],
            "mode": "dontAsk", "strictMcp": true, "settingSources": [],
        })
    };
    assert!(ToolPolicy::from_value(&ok()).is_ok());
    // snake_case spellings are accepted like the rest of chi_run's opts.
    assert!(ToolPolicy::from_value(&json!({
        "tools": ["Read"], "allowed_tools": ["Read"], "disallowed_tools": [],
        "mode": "default", "strict_mcp": true, "setting_sources": ["project"],
    }))
    .is_ok());

    let with = |k: &str, v: serde_json::Value| {
        let mut p = ok();
        p[k] = v;
        p
    };
    let without = |k: &str| {
        let mut p = ok();
        p.as_object_mut().unwrap().remove(k);
        p
    };
    let bad: Vec<(&str, serde_json::Value)> = vec![
        ("unknown field", with("bypass", json!(true))),
        ("unknown mode", with("mode", json!("plan"))),
        ("bypass mode", with("mode", json!("bypassPermissions"))),
        ("strictMcp false", with("strictMcp", json!(false))),
        ("strictMcp missing", without("strictMcp")),
        ("tools missing", without("tools")),
        ("mode missing", without("mode")),
        ("tools not a list", with("tools", json!("Read"))),
        ("tools default set", with("tools", json!(["default"]))),
        ("tools Default set", with("tools", json!(["Default"]))),
        ("tools comma", with("tools", json!(["Read,Bash"]))),
        ("tools empty name", with("tools", json!([""]))),
        ("tools pattern", with("tools", json!(["Bash(ls)"]))),
        ("tools number", with("tools", json!([1]))),
        ("allowed flag-like", with("allowedTools", json!(["--dangerously-skip-permissions"]))),
        ("allowed newline", with("allowedTools", json!(["Read\nBash"]))),
        ("allowed padded", with("allowedTools", json!([" Read"]))),
        ("allowed empty", with("allowedTools", json!([""]))),
        ("allowed huge", with("allowedTools", json!(["x".repeat(1025)]))),
        ("disallowed flag-like", with("disallowedTools", json!(["-x"]))),
        ("settingSources user", with("settingSources", json!(["user"]))),
        ("settingSources dup", with("settingSources", json!(["project", "project"]))),
        ("settingSources string", with("settingSources", json!("project"))),
        ("not an object", json!("dontAsk")),
        ("array", json!([])),
    ];
    for (why, v) in bad {
        assert!(ToolPolicy::from_value(&v).is_err(), "{why} must be rejected: {v}");
    }

    // At the `chi_run` argument level: absent is "no policy"; null is an error.
    assert_eq!(policy_from_args(&json!({ "prompt": "p" })).unwrap(), None);
    assert!(policy_from_args(&json!({ "toolPolicy": ok() })).unwrap().is_some());
    assert!(policy_from_args(&json!({ "tool_policy": ok() })).unwrap().is_some());
    assert!(policy_from_args(&json!({ "toolPolicy": null })).is_err());
    assert!(policy_from_args(&json!({ "toolPolicy": "x" })).is_err());
    let mut broken = ok();
    broken["bypass"] = json!(1);
    assert!(policy_from_args(&json!({ "toolPolicy": broken })).is_err());

    // The desktop's own `ChiRunOpts` deserialisation is strict the same way.
    let base = json!({ "engineId": "claude-code", "prompt": "p" });
    let mut with_policy = base.clone();
    with_policy["toolPolicy"] = ok();
    let o: ChiRunOpts = serde_json::from_value(with_policy).unwrap();
    assert_eq!(o.tool_policy.unwrap().tools, ["Read"]);
    let mut bad_policy = base;
    bad_policy["toolPolicy"] = json!({ "tools": [], "mode": "dontAsk", "strictMcp": true, "x": 1 });
    assert!(serde_json::from_value::<ChiRunOpts>(bad_policy).is_err());
}

/// The capability a client gates policy runs on.
#[test]
fn the_daemon_advertises_the_tool_policy_capability() {
    assert_eq!(CAPABILITIES, ["chi.toolPolicy"]);
    assert_eq!(CAPABILITY_TOOL_POLICY, "chi.toolPolicy");
}

#[cfg(unix)]
async fn run_with_policy(
    env: &ChiEnv,
    cwd: &Path,
    persistent: bool,
    policy: Option<ToolPolicy>,
) -> Result<ChiRunResult, String> {
    let mut o = opts("claude-code", "hello", Some(cwd.to_string_lossy().as_ref()));
    o.persistent = persistent;
    o.tool_policy = policy;
    spawn_run(env, &NoInProcessEngines, o, "cli").await
}

/// End to end against the stub claude: the policy is on the real argv, is
/// stored with the run (mode included), is re-applied on resume, and fails
/// closed when the stored policy is missing or unreadable.
#[cfg(unix)]
#[tokio::test]
async fn a_policy_run_applies_stores_and_reapplies_its_policy() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let env = stub_engines_env(&root);
    let cwd = root.join("policy-run");
    std::fs::create_dir_all(&cwd).unwrap();
    let argv = || {
        std::fs::read_to_string(cwd.join("argv"))
            .unwrap_or_default()
            .lines()
            .map(str::to_string)
            .collect::<Vec<_>>()
    };

    let res = run_with_policy(&env, &cwd, false, Some(sample_policy()))
        .await
        .unwrap();
    assert_eq!(res.error, None);
    let run_id = res.run_id;
    assert!(wait_for(|| async { row_status(&env.db, &run_id).await == "done" }).await);
    let args = argv();
    assert!(args.windows(2).any(|w| w == ["--permission-mode", "dontAsk"]), "{args:?}");
    assert_eq!(&args[args.len() - SAMPLE_POLICY_FLAGS.len()..], SAMPLE_POLICY_FLAGS);
    let row = cache_get(&env.db, &run_id).await.unwrap().unwrap();
    assert_eq!(row.mode.as_deref(), Some("dontAsk"), "the row records the policy's mode");
    assert_eq!(
        cache_load_policy(&env.db, &run_id).await.unwrap(),
        Some(sample_policy())
    );

    // Resume: same policy, applied again.
    std::fs::remove_file(cwd.join("argv")).unwrap();
    resume_run(&env, &NoInProcessEngines, run_id.clone(), "again".into())
        .await
        .unwrap();
    assert!(wait_for(|| async { cwd.join("argv").exists() }).await);
    assert!(wait_for(|| async { row_status(&env.db, &run_id).await == "done" }).await);
    let args = argv();
    assert!(args.windows(2).any(|w| w == ["--resume", "sess-claude"]), "{args:?}");
    assert!(args.windows(2).any(|w| w == ["--permission-mode", "dontAsk"]), "{args:?}");
    assert_eq!(&args[args.len() - SAMPLE_POLICY_FLAGS.len()..], SAMPLE_POLICY_FLAGS);

    // Fail closed: a policy run whose stored policy is gone, or no longer a
    // valid policy, does not resume — and the row is left untouched.
    let pool = env.db.ensure_pool().await.unwrap();
    for (why, stored) in [
        ("missing", None),
        ("not json", Some("{nope")),
        ("unknown field", Some(r#"{"tools":[],"mode":"dontAsk","strictMcp":true,"x":1}"#)),
        ("strictMcp off", Some(r#"{"tools":[],"mode":"dontAsk","strictMcp":false}"#)),
    ] {
        sqlx::query("UPDATE chi_cache SET tool_policy = ? WHERE run_id = ?")
            .bind(stored)
            .bind(&run_id)
            .execute(&pool)
            .await
            .unwrap();
        std::fs::remove_file(cwd.join("argv")).ok();
        let err = resume_run(&env, &NoInProcessEngines, run_id.clone(), "x".into())
            .await
            .err()
            .unwrap_or_else(|| panic!("{why}: resume must fail closed"));
        assert!(err.contains("refusing to resume"), "{why}: {err}");
        assert_eq!(row_status(&env.db, &run_id).await, "done", "{why}: row untouched");
        assert!(!cwd.join("argv").exists(), "{why}: no engine was started");
    }

    // The bit alone (no policy text) also fails closed; and a plain run
    // (bit clear, no text) is not a policy run.
    sqlx::query("UPDATE chi_cache SET tool_policy = NULL, policy_run = 0 WHERE run_id = ?")
        .bind(&run_id)
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(cache_load_policy(&env.db, &run_id).await.unwrap(), None);
}

/// A policy is validated before anything exists: a bad one (or one for an
/// engine that cannot apply it) fails the call and leaves no run behind.
#[cfg(unix)]
#[tokio::test]
async fn an_unusable_policy_fails_chi_run_without_a_row() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let env = stub_engines_env(&root);
    let cwd = root.join("bad-policy");
    std::fs::create_dir_all(&cwd).unwrap();

    let mut lax = sample_policy();
    lax.strict_mcp = false;
    let err = run_with_policy(&env, &cwd, false, Some(lax)).await.err().unwrap();
    assert!(err.contains("strictMcp"), "{err}");

    let mut o = opts("codex", "hello", Some(cwd.to_string_lossy().as_ref()));
    o.tool_policy = Some(sample_policy());
    let err = spawn_run(&env, &NoInProcessEngines, o, "cli").await.err().unwrap();
    assert!(err.contains("only supported for the claude-code engine"), "{err}");

    assert!(cache_list(&env.db, None, 10).await.unwrap().is_empty());
    assert!(!cwd.join("argv").exists(), "no engine started");
}

/// `persistent` + policy: the detached chi-runner builds its own argv and
/// cannot apply a policy, so the run stays in-process and says so.
#[cfg(unix)]
#[tokio::test]
async fn a_persistent_policy_run_never_goes_to_chi_runner() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let env = stub_engines_env(&root);
    let cwd = root.join("persistent-policy");
    std::fs::create_dir_all(&cwd).unwrap();

    let res = run_with_policy(&env, &cwd, true, Some(sample_policy()))
        .await
        .unwrap();
    assert_eq!(res.status, "running");
    assert_eq!(res.error.as_deref(), Some(POLICY_NOT_DETACHABLE_WARNING));
    let run_id = res.run_id;
    assert!(wait_for(|| async { row_status(&env.db, &run_id).await == "done" }).await);
    let row = cache_get(&env.db, &run_id).await.unwrap().unwrap();
    assert_eq!(row.pid, None, "ran in-process");
    let argv = std::fs::read_to_string(cwd.join("argv")).unwrap();
    assert!(argv.contains("--disable-slash-commands"), "{argv}");
    let confs = std::fs::read_dir(&env.cache_dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().ends_with(".conf.json"))
        .count();
    assert_eq!(confs, 0, "no runner conf was written");
}

/// A policy run without a policy is untouched: no policy flags, a normal
/// row, and a detached request is not downgraded.
#[cfg(unix)]
#[tokio::test]
async fn a_run_without_a_policy_gets_no_policy_flags() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let env = stub_engines_env(&root);
    let cwd = root.join("no-policy");
    std::fs::create_dir_all(&cwd).unwrap();
    let res = run_with_policy(&env, &cwd, false, None).await.unwrap();
    let run_id = res.run_id;
    assert!(wait_for(|| async { row_status(&env.db, &run_id).await == "done" }).await);
    let argv = std::fs::read_to_string(cwd.join("argv")).unwrap();
    for flag in ["--tools", "--allowedTools", "--strict-mcp-config", "--setting-sources", "dontAsk"] {
        assert!(!argv.contains(flag), "{flag} leaked into a normal run: {argv}");
    }
    assert_eq!(cache_load_policy(&env.db, &run_id).await.unwrap(), None);
}

/// A claude that asks for a decision anyway (stdin is closed after the
/// prompt, so nobody could answer): printed once, written once per process.
#[cfg(unix)]
fn asking_claude() -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    static STUB: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
    STUB.get_or_init(|| {
        let dir = std::env::temp_dir().join(format!("ikenga-chi-ask-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("claude");
        std::fs::write(
            &path,
            r#"#!/bin/sh
cat > /dev/null
printf '%s\n' '{"type":"system","subtype":"init","session_id":"sess-ask"}'
printf '%s\n' '{"type":"control_request","request_id":"r1","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"touch x"},"tool_use_id":"t1"}}'
exec sleep 30
"#,
        )
        .unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    })
    .clone()
}

/// Defence in depth behind `dontAsk`: if the engine asks anyway, a policy run
/// is failed (and its child killed) instead of parking in `awaiting_auth`.
#[cfg(unix)]
#[tokio::test]
async fn a_policy_run_that_is_asked_to_decide_fails_instead_of_parking() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let mut env = stub_env(&root);
    env.resolver = Arc::new(StubResolver(asking_claude()));
    let cwd = root.join("asked");
    std::fs::create_dir_all(&cwd).unwrap();

    let res = run_with_policy(&env, &cwd, false, Some(sample_policy()))
        .await
        .unwrap();
    let run_id = res.run_id;
    assert!(
        wait_for(|| async { row_status(&env.db, &run_id).await == "failed" }).await,
        "status: {}",
        row_status(&env.db, &run_id).await
    );
    let row = cache_get(&env.db, &run_id).await.unwrap().unwrap();
    assert!(row.error.as_deref().unwrap().contains("never waits"), "{:?}", row.error);
}

/// A normal run whose claude asks (claude 2.1.x's `can_use_tool` shape) reads
/// as `awaiting_auth`, not as plainly `running`: nothing can answer it, so the
/// row has to say why it is not moving. It can still be cancelled.
#[cfg(unix)]
#[tokio::test]
async fn a_run_that_asks_for_permission_says_so() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let mut env = stub_env(&root);
    env.resolver = Arc::new(StubResolver(asking_claude()));
    let cwd = root.join("asked");
    std::fs::create_dir_all(&cwd).unwrap();

    let run_id = run_with_policy(&env, &cwd, false, None)
        .await
        .unwrap()
        .run_id;
    assert!(
        wait_for(|| async { row_status(&env.db, &run_id).await == "awaiting_auth" }).await,
        "status: {}",
        row_status(&env.db, &run_id).await
    );
    cancel_run(&env.db, &env.runtime, &env.cache_dir, &run_id)
        .await
        .unwrap();
    assert!(wait_for(|| async { row_status(&env.db, &run_id).await == "cancelled" }).await);
}

/// A run that a spending limit is in the way of never was; one with something
/// left is told how much, and can't be handed to a runner that can't be.
#[cfg(unix)]
#[tokio::test]
async fn a_headless_run_keeps_to_the_spending_limit() {
    use crate::access::spending::tests::{connected, owner, person_limit};
    use crate::server::shared::spending::{self, Agent, Amount, Billing, Cost};

    let tmp = tempfile::tempdir().unwrap();
    let env = stub_env(&tmp.path().canonicalize().unwrap());
    let (store, spending) = connected(None).await;
    spending.now_paid_by("claude-code", Billing::Key);
    spending.now_paid_by("codex", Billing::Key);
    let start_with = |engine: &str, persistent: bool| {
        let mut o = opts(engine, "hello", None);
        o.persistent = persistent;
        let run = spawn_run(&env, &NoInProcessEngines, o, "cli");
        let seat = Agent {
            id: "seat-1".into(),
            name: "Mia".into(),
        };
        spending::IN_TEST.scope(spending.clone(), spending::for_seat(seat, run))
    };

    spending.record(Cost {
        run: "earlier".into(),
        session: "earlier".into(),
        agent: None,
        engine: "claude-code".into(),
        provider: "anthropic".into(),
        billing: Billing::Key,
        at: chrono::Utc::now().timestamp_millis(),
        seq: 0,
        amount: Amount::Total {
            meter: "claude-code:earlier".into(),
            usd: 1.0,
            before: Some(0.0),
        },
    });
    let start = |persistent: bool| start_with("claude-code", persistent);
    person_limit(&store, 1.0).await;
    // Another engine is no way around it.
    for engine in ["claude-code", "codex", "opencode"] {
        let refused = start_with(engine, false).await.err().unwrap();
        assert!(
            refused.starts_with("spending_limit: "),
            "{engine}: {refused}"
        );
    }
    let pool = env.db.ensure_pool().await.unwrap();
    let rows: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM chi_cache")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(rows, 0);

    person_limit(&store, 2.0).await;
    let run = start(true).await.unwrap();
    assert_eq!(run.error.as_deref(), Some(spent::LIMIT_NOT_DETACHABLE_WARNING));
    assert!(wait_for(|| async { row_status(&env.db, &run.run_id).await == "done" }).await);
    let out = tokio::fs::read_to_string(env.run_output_path(&run.run_id))
        .await
        .unwrap();
    assert!(out.contains("--max-budget-usd 0.9000"), "{out}");
    // This Claude doesn't say what it cost.
    let seen = wait_for(|| async {
        let o = owner(&store, "spending_overview", serde_json::json!({})).await;
        o["agents"][0]["name"] == "Mia" && o["agents"][0]["unpriced_runs"] == 1
    })
    .await;
    assert!(seen);
    assert!(wait_for(|| async { !spending.holds_shares() }).await);
}

/// On the shared key a run goes through the server, which counts it: not what
/// Claude says it cost, and with no amount to keep to.
#[cfg(unix)]
#[tokio::test]
async fn a_headless_run_on_the_shared_key_goes_through_the_server() {
    use crate::access::ai_key::tests::Server;
    use crate::server::shared::ai_account::{began_with, Account};
    use crate::server::shared::ai_provider::Provider::Anthropic;
    use crate::server::shared::spending;
    use std::os::unix::fs::PermissionsExt;

    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let claude = root.join("claude");
    let script = r#"#!/bin/sh
printf '%s %s %s\n' "$ANTHROPIC_BASE_URL" "$ANTHROPIC_AUTH_TOKEN" "$*" >> "$(dirname "$0")/starts"
cat > /dev/null
echo '{"type":"system","subtype":"init","session_id":"sess-1"}'
echo '{"type":"result","subtype":"success","is_error":false,"result":"ok","total_cost_usd":7.5}'
"#;
    std::fs::write(&claude, script).unwrap();
    std::fs::set_permissions(&claude, std::fs::Permissions::from_mode(0o755)).unwrap();
    let mut env = stub_env(&root);
    env.resolver = Arc::new(StubResolver(claude));

    let server = Server::new().await;
    server.share_with_everyone().await;
    let part = server.bos_part();
    let starts = || {
        let all = std::fs::read_to_string(root.join("starts")).unwrap_or_default();
        // It is also asked who is signed in.
        let runs = all.lines().filter(|l| l.contains(" --print "));
        runs.map(str::to_string).collect::<Vec<_>>()
    };
    let start = |persistent: bool| {
        let mut o = opts("claude-code", "hello", None);
        o.persistent = persistent;
        let run = spawn_run(&env, &NoInProcessEngines, o, "cli");
        spending::IN_TEST.scope(part.clone(), run)
    };
    let done = |id: String| {
        let db = env.db.clone();
        async move { assert!(wait_for(|| async { row_status(&db, &id).await == "done" }).await) }
    };

    let run = start(true).await.unwrap();
    let warning = run.error.as_deref();
    assert_eq!(warning, Some(spent::SHARED_KEY_NOT_DETACHABLE_WARNING));
    done(run.run_id.clone()).await;
    assert!(starts()[0].starts_with("http://127.0.0.1:"), "{:?}", starts());
    assert!(!starts()[0].contains("--max-budget-usd"));
    assert_eq!(began_with(&env.db, Anthropic, "sess-1").await, Ok(Some(Account::Shared)));
    assert!(wait_for(|| async { !part.holds_shares() }).await);
    assert_eq!(server.spent().await, 0.0, "Claude's own word isn't counted");
    // The pass ends with the run.
    let first = starts()[0].clone();
    let mut words = first.split(' ');
    let (url, pass) = (words.next().unwrap(), words.next().unwrap());
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let over = wait_for(|| async {
        let asked = client.get(format!("{url}/v1/models")).bearer_auth(pass);
        asked.send().await.unwrap().status() == 403
    });
    assert!(over.await);

    // It goes on with the same account, whatever the default is by then.
    server.default_of_bo("own").await;
    let resume = || {
        let id = run.run_id.clone();
        let resumed = resume_run(&env, &NoInProcessEngines, id, "more".into());
        spending::IN_TEST.scope(part.clone(), resumed)
    };
    resume().await.unwrap();
    done(run.run_id.clone()).await;
    assert!(starts()[1].starts_with("http://127.0.0.1:"));
    let own = start(false).await.unwrap();
    done(own.run_id).await;
    assert!(!starts()[2].contains("ikr_"), "nothing of the server's");

    server.owner("ai_key_stop", serde_json::json!({})).await;
    let e = resume().await.err().unwrap();
    assert!(e.starts_with("shared_key: No Claude key is shared"), "{e}");
    assert_eq!(starts().len(), 3, "{:?}", starts());
}

/// A headless run can go to GitHub while it runs, and knows how. One that
/// outlives this process can't, and starts all the same.
#[cfg(unix)]
#[tokio::test]
async fn a_headless_run_can_go_to_github() {
    use crate::access::services::tests::{status, Server};
    use crate::server::shared::spending;
    use std::os::unix::fs::PermissionsExt;

    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let claude = root.join("claude");
    let script = r#"#!/bin/sh
case " $* " in *" --print "*) ;; *) exit 0 ;; esac
cd "$(dirname "$0")"
printf '%s %s %s\n' "$IKENGA_GITHUB_URL" "$IKENGA_GITHUB_PASS" "$*" > start
cat > /dev/null
while [ ! -e go ]; do sleep 0.02; done
echo '{"type":"system","subtype":"init","session_id":"sess-1"}'
echo '{"type":"result","subtype":"success","is_error":false,"result":"ok"}'
"#;
    std::fs::write(&claude, script).unwrap();
    std::fs::set_permissions(&claude, std::fs::Permissions::from_mode(0o755)).unwrap();
    let mut env = stub_env(&root);
    env.resolver = Arc::new(StubResolver(claude));
    let server = Server::new().await;
    let part = server.bos_part();
    let run = spawn_run(&env, &NoInProcessEngines, opts("claude-code", "hello", None), "cli");
    let run = spending::IN_TEST.scope(part, run).await.unwrap();
    let start = || std::fs::read_to_string(root.join("start")).unwrap_or_default();
    assert!(wait_for(|| async { start().ends_with('\n') }).await);
    let start = start();
    assert!(start.contains("--append-system-prompt GitHub is connected"), "{start}");
    let mut words = start.split(' ');
    let (url, pass) = (words.next().unwrap(), words.next().unwrap());
    assert_eq!(status(url, pass, "/").await, 200);
    std::fs::write(root.join("go"), "").unwrap();
    assert!(wait_for(|| async { row_status(&env.db, &run.run_id).await == "done" }).await);
    assert!(wait_for(|| async { status(url, pass, "/").await == 401 }).await);
}

/// An agent whose access is stopped starts nothing, and nothing is written
/// down for it, until it is allowed again.
#[cfg(unix)]
#[tokio::test]
async fn a_headless_run_of_a_stopped_agent_doesnt_start() {
    use crate::access::services::tests::{mia, Server};
    use crate::server::shared::spending;

    let tmp = tempfile::tempdir().unwrap();
    let env = stub_env(&tmp.path().canonicalize().unwrap());
    let server = Server::new().await;
    let part = server.bos_part();
    let start = || {
        let run = spawn_run(
            &env,
            &NoInProcessEngines,
            opts("claude-code", "hello", None),
            "cli",
        );
        spending::IN_TEST.scope(part.clone(), spending::for_seat(mia().unwrap(), run))
    };
    server.stop_mia().await;
    let refused = start().await.err().unwrap();
    assert!(refused.starts_with("agent_stopped: "), "{refused}");
    let pool = env.db.ensure_pool().await.unwrap();
    let rows: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM chi_cache")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(rows, 0);

    server.allow_mia().await;
    let run = start().await.unwrap();
    assert!(wait_for(|| async { row_status(&env.db, &run.run_id).await == "done" }).await);
}
