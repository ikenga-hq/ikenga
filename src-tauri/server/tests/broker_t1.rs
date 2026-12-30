//! The built `ikenga-server --executor-tier t1` broker, end to end, as root
//! (G-PRINCIPAL §3 topology B, §11.1 I-7 and I-8). Accounts come from the
//! real `accounts` CLI; children are real `--principal-child` processes
//! launched through the T1 executor as each principal's uid.
//!
//! The binary must be executable by the principals' uids, so the CI
//! `t1-root` job runs these from `/opt/t1` with `IKENGA_SERVER_BIN`.

#![cfg(target_os = "linux")]

use std::fs::File;
use std::io::Write;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio_tungstenite::tungstenite;

const PASSWORD: &str = "correct horse battery";

fn bin() -> PathBuf {
    std::env::var_os("IKENGA_SERVER_BIN")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_BIN_EXE_ikenga-server")))
}

fn is_root() -> bool {
    std::fs::read_to_string("/proc/self/status")
        .ok()
        .and_then(|s| {
            s.lines()
                .find(|l| l.starts_with("Uid:"))
                .and_then(|l| l.split_whitespace().nth(2).map(|euid| euid == "0"))
        })
        .unwrap_or(false)
}

struct TempDir(PathBuf);

impl TempDir {
    fn new(tag: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "ikenga-broker-{tag}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        // Principals must traverse to their own dirs under the operator root.
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        Self(dir)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Removes the host users the test's accounts created.
struct HostUsers(Vec<String>);

impl Drop for HostUsers {
    fn drop(&mut self) {
        for name in &self.0 {
            // Anything still running as the uid would block userdel.
            let _ = Command::new("pkill").args(["-KILL", "-u", name]).output();
            let _ = Command::new("userdel").arg(name).output();
            let _ = Command::new("groupdel").arg(name).output();
        }
    }
}

/// The broker process; SIGTERM + wait on drop.
struct Broker {
    child: Child,
    port: u16,
    log: PathBuf,
}

impl Broker {
    fn url(&self, path: &str) -> String {
        format!("http://127.0.0.1:{}{path}", self.port)
    }

    fn log(&self) -> String {
        std::fs::read_to_string(&self.log).unwrap_or_default()
    }
}

impl Drop for Broker {
    fn drop(&mut self) {
        // SAFETY: plain syscall on our own child.
        unsafe {
            libc_kill(self.child.id() as i32, 15);
        }
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            if let Ok(Some(_)) = self.child.try_wait() {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

extern "C" {
    #[link_name = "kill"]
    fn libc_kill(pid: i32, sig: i32) -> i32;
}

fn accounts(root: &Path, range: &str, args: &[&str], stdin: &str) {
    let mut cmd = Command::new(bin());
    cmd.args([
        "accounts",
        "--data-dir",
        root.to_str().unwrap(),
        "--uid-range",
        range,
    ])
    .args(args)
    .env_remove("IKENGA_DATA_DIR")
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());
    let mut child = cmd.spawn().unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(stdin.as_bytes())
        .unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(
        out.status.success(),
        "accounts {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
}

fn start_broker(tmp: &Path, root: &Path, range: &str) -> Broker {
    start_broker_with_env(tmp, root, range, &[])
}

/// [`start_broker`] with extra environment for the broker process.
fn start_broker_with_env(tmp: &Path, root: &Path, range: &str, env: &[(&str, &str)]) -> Broker {
    let log = tmp.join("broker.log");
    let child = Command::new(bin())
        .args([
            "--executor-tier",
            "t1",
            "--data-dir",
            root.to_str().unwrap(),
            "--uid-range",
            range,
            "--host",
            "127.0.0.1",
            "--port",
            "0",
            "--insecure-cookie",
            "--static-dir",
            tmp.join("no-spa").to_str().unwrap(),
        ])
        .env_remove("IKENGA_DATA_DIR")
        .env_remove("IKENGA_AUTH_TOKEN")
        .env("RUST_LOG", "info")
        .envs(env.iter().copied())
        .stdout(File::create(&log).unwrap())
        .stderr(File::create(tmp.join("broker.err")).unwrap())
        .spawn()
        .unwrap();
    let mut broker = Broker {
        child,
        port: 0,
        log,
    };
    let meta = root.join("operator/daemon.json");
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        if let Ok(text) = std::fs::read_to_string(&meta) {
            if let Ok(v) = serde_json::from_str::<Value>(&text) {
                if v["pid"] == json!(broker.child.id()) {
                    broker.port = v["port"].as_u64().unwrap() as u16;
                    break;
                }
            }
        }
        if let Ok(Some(status)) = broker.child.try_wait() {
            panic!(
                "the broker exited ({status}): {}\n{}",
                broker.log(),
                std::fs::read_to_string(tmp.join("broker.err")).unwrap_or_default()
            );
        }
        assert!(
            Instant::now() < deadline,
            "no operator/daemon.json: {}",
            broker.log()
        );
        std::thread::sleep(Duration::from_millis(100));
    }
    assert!(
        !root.join("daemon.json").exists(),
        "<root>/daemon.json is a T0 marker; the broker writes operator/daemon.json"
    );
    broker
}

fn http() -> reqwest::Client {
    reqwest::Client::builder().no_proxy().build().unwrap()
}

async fn login(broker: &Broker, username: &str, password: &str) -> String {
    let res = http()
        .post(broker.url("/auth/login"))
        .header("content-type", "application/json")
        .body(json!({ "username": username, "password": password }).to_string())
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 204, "login {username}");
    res.headers()
        .get_all("set-cookie")
        .iter()
        .filter_map(|v| v.to_str().ok())
        .find(|v| v.starts_with("ikenga_session="))
        .map(|v| v.split(';').next().unwrap().to_string())
        .expect("a session cookie")
}

async fn rpc(broker: &Broker, cookie: &str, cmd: &str, args: Value) -> Value {
    let res = http()
        .post(broker.url("/api/rpc"))
        .header("cookie", cookie)
        .header("content-type", "application/json")
        .body(json!({ "cmd": cmd, "args": args }).to_string())
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200, "{cmd}: {}", broker.log());
    serde_json::from_str(&res.text().await.unwrap()).unwrap()
}

async fn get_json(broker: &Broker, path: &str, cookie: Option<&str>) -> (u16, Value) {
    let mut req = http().get(broker.url(path));
    if let Some(c) = cookie {
        req = req.header("cookie", c);
    }
    let res = req.send().await.unwrap();
    let status = res.status().as_u16();
    (
        status,
        serde_json::from_str(&res.text().await.unwrap()).unwrap_or(Value::Null),
    )
}

type Ws =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn ws(broker: &Broker, path: &str, cookie: &str) -> Ws {
    use tungstenite::client::IntoClientRequest;
    let mut req = format!("ws://127.0.0.1:{}{path}", broker.port)
        .into_client_request()
        .unwrap();
    req.headers_mut().insert("cookie", cookie.parse().unwrap());
    req.headers_mut().insert(
        "origin",
        format!("http://127.0.0.1:{}", broker.port).parse().unwrap(),
    );
    tokio_tungstenite::connect_async(req)
        .await
        .unwrap_or_else(|e| panic!("ws {path}: {e}\n{}", broker.log()))
        .0
}

/// uids of the running `--principal-child` processes.
fn child_uids() -> Vec<u32> {
    let mut uids = Vec::new();
    for entry in std::fs::read_dir("/proc").unwrap().flatten() {
        let Ok(cmdline) = std::fs::read(entry.path().join("cmdline")) else {
            continue;
        };
        if !String::from_utf8_lossy(&cmdline).contains("--principal-child") {
            continue;
        }
        if let Ok(meta) = std::fs::metadata(entry.path()) {
            uids.push(meta.uid());
        }
    }
    uids.sort_unstable();
    uids
}

fn account_id(root: &Path, range: &str, username: &str) -> String {
    let out = Command::new(bin())
        .args([
            "accounts",
            "--data-dir",
            root.to_str().unwrap(),
            "--uid-range",
            range,
        ])
        .args(["list", "--json"])
        .env_remove("IKENGA_DATA_DIR")
        .output()
        .unwrap();
    let list: Value = serde_json::from_slice(&out.stdout).unwrap();
    list.as_array()
        .unwrap()
        .iter()
        .find(|a| a["username"] == username)
        .map(|a| a["principal_id"].as_str().unwrap().to_string())
        .unwrap()
}

/// I-7 (and §3): two principals, two children, two uids. Neither can see,
/// attach to or read the other's PTY or files; the T1 health reports a
/// verified probe; `?token=` grants nothing.
#[test]
#[ignore = "t1-root"]
fn t1_root_broker_i7_two_principals_are_isolated() {
    assert!(is_root(), "t1-root tests run as root");
    let users = HostUsers(vec!["ik-t1brk-ada".into(), "ik-t1brk-bob".into()]);
    let tmp = TempDir::new("i7");
    let root = tmp.0.join("root");
    let range = "28200-28210";
    accounts(
        &root,
        range,
        &["create", "t1brk-ada", "--admin", "--password-stdin"],
        &format!("{PASSWORD}\n"),
    );
    accounts(
        &root,
        range,
        &["create", "t1brk-bob", "--password-stdin"],
        &format!("{PASSWORD}\n"),
    );
    let broker = start_broker(&tmp.0, &root, range);

    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let (status, health) = get_json(&broker, "/api/health", None).await;
        assert_eq!(status, 200);
        assert_eq!(health["executor"]["tier"], "t1");
        assert_eq!(health["executor"]["principal_isolation"], true, "{health}");
        assert_eq!(health["probe"]["ok"], true);

        // I-6 end to end: nothing without a session.
        let (status, _) = get_json(&broker, "/auth/me", None).await;
        assert_eq!(status, 401);
        let res = http()
            .post(broker.url("/api/rpc?token=x"))
            .header("authorization", "Bearer x")
            .body(r#"{"cmd":"pty_list"}"#)
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), 401);

        let ada = login(&broker, "t1brk-ada", PASSWORD).await;
        let bob = login(&broker, "t1brk-bob", PASSWORD).await;
        let (_, me) = get_json(&broker, "/auth/me", Some(&ada)).await;
        assert_eq!(me["username"], "t1brk-ada");
        assert_eq!(me["is_admin"], true);

        // Each principal's RPC runs in its own child, as its own user.
        let who_a = rpc(&broker, &ada, "os_username", json!({})).await;
        let who_b = rpc(&broker, &bob, "os_username", json!({})).await;
        assert_eq!(who_a["data"], "ik-t1brk-ada", "{who_a}");
        assert_eq!(who_b["data"], "ik-t1brk-bob", "{who_b}");
        assert_eq!(child_uids(), vec![28_200, 28_201]);

        // Ada's PTY is invisible to Bob, by id and by attach.
        let spawned = rpc(
            &broker,
            &ada,
            "pty_spawn",
            json!({ "terminal_id": "ada-term", "cmd": ["/bin/sh", "-c", "sleep 120"] }),
        )
        .await;
        let pty_id = spawned["data"]["pty_id"].as_str().unwrap_or_else(|| panic!("{spawned}")).to_string();
        let ada_list = rpc(&broker, &ada, "pty_list", json!({})).await.to_string();
        let bob_list = rpc(&broker, &bob, "pty_list", json!({})).await.to_string();
        assert!(ada_list.contains(&pty_id), "{ada_list}");
        assert!(!bob_list.contains(&pty_id) && !bob_list.contains("ada-term"), "{bob_list}");
        let mut attach = ws(&broker, &format!("/ws/pty/{pty_id}"), &bob).await;
        let first = tokio::time::timeout(Duration::from_secs(10), attach.next())
            .await
            .expect("a frame")
            .expect("a frame")
            .unwrap();
        assert!(
            matches!(&first, tungstenite::Message::Text(t) if t.contains("ikenga.gone")),
            "{first:?}"
        );

        // Files: the kernel keeps Bob's child out of Ada's data (0700, uid).
        let ada_id = account_id(&root, range, "t1brk-ada");
        let ada_data = root.join("principals").join(&ada_id).join("data");
        let meta = std::fs::metadata(&ada_data).unwrap();
        assert_eq!((meta.uid(), meta.mode() & 0o777), (28_200, 0o700), "I-9");
        let peek = rpc(
            &broker,
            &bob,
            "pty_spawn",
            json!({
                "terminal_id": "bob-peek",
                "cmd": ["/bin/sh", "-c", format!("ls {} > /dev/null 2>&1; echo rc=$? > $HOME/peek", ada_data.display())],
            }),
        )
        .await;
        assert_eq!(peek["ok"], true, "{peek}");
        let bob_id = account_id(&root, range, "t1brk-bob");
        let peek_file = root.join("principals").join(&bob_id).join("home/peek");
        let deadline = Instant::now() + Duration::from_secs(10);
        let rc = loop {
            if let Ok(s) = std::fs::read_to_string(&peek_file) {
                if !s.is_empty() {
                    break s;
                }
            }
            assert!(Instant::now() < deadline, "bob's probe never ran");
            tokio::time::sleep(Duration::from_millis(100)).await;
        };
        assert_ne!(rc.trim(), "rc=0", "bob listed ada's data dir");
    });
    drop(broker);
    // Stopping the broker stops its children.
    let deadline = Instant::now() + Duration::from_secs(10);
    while !child_uids().is_empty() {
        assert!(Instant::now() < deadline, "children outlived the broker");
        std::thread::sleep(Duration::from_millis(100));
    }
    drop(users);
}

/// I-8: open a proxied WebSocket, run `accounts passwd` from the CLI (a
/// different process), and the socket is closed with 4401 within 2 s; the old
/// session is dead on its next request; the new password works.
#[test]
#[ignore = "t1-root"]
fn t1_root_broker_i8_cli_passwd_closes_a_proxied_socket_within_two_seconds() {
    assert!(is_root(), "t1-root tests run as root");
    let users = HostUsers(vec!["ik-t1brk-eve".into()]);
    let tmp = TempDir::new("i8");
    let root = tmp.0.join("root");
    let range = "28220-28230";
    accounts(
        &root,
        range,
        &["create", "t1brk-eve", "--password-stdin"],
        &format!("{PASSWORD}\n"),
    );
    let broker = start_broker(&tmp.0, &root, range);

    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let cookie = login(&broker, "t1brk-eve", PASSWORD).await;
        let mut socket = ws(&broker, "/ws/fs", &cookie).await;
        // The socket is live through the broker.
        socket
            .send(tungstenite::Message::Ping(b"hi".to_vec()))
            .await
            .unwrap();

        let started = Instant::now();
        accounts(
            &root,
            range,
            &["passwd", "t1brk-eve", "--password-stdin"],
            "a different long password\n",
        );
        let cli_done = Instant::now();
        let code = tokio::time::timeout(Duration::from_secs(3), async {
            while let Some(msg) = socket.next().await {
                match msg {
                    Ok(tungstenite::Message::Close(frame)) => {
                        return frame.map(|f| u16::from(f.code))
                    }
                    Ok(_) => continue,
                    Err(_) => return None,
                }
            }
            None
        })
        .await
        .expect("closed");
        assert_eq!(code, Some(4401), "{}", broker.log());
        assert!(
            cli_done.elapsed() < Duration::from_secs(2),
            "closed {:?} after the CLI's write (started {:?} ago)",
            cli_done.elapsed(),
            started.elapsed()
        );

        let (status, _) = get_json(&broker, "/auth/me", Some(&cookie)).await;
        assert_eq!(status, 401, "the old session is revoked");
        let fresh = login(&broker, "t1brk-eve", "a different long password").await;
        let (status, _) = get_json(&broker, "/auth/me", Some(&fresh)).await;
        assert_eq!(status, 200);
    });
    drop(broker);
    drop(users);
}

/// A stub `claude` (stream-json) in `home/.local/bin`, owned by the
/// principal: it reports `uid=<its uid>`, or `exec sleep 60` when the prompt
/// says `sleep`. The child's augmented PATH includes `$HOME/.local/bin`.
fn install_stub_claude(home: &Path) {
    let meta = std::fs::metadata(home).unwrap();
    let bin = home.join(".local/bin");
    std::fs::create_dir_all(&bin).unwrap();
    let path = bin.join("claude");
    std::fs::write(
        &path,
        r#"#!/bin/sh
prompt=$(cat)
case "$prompt" in *sleep*) exec sleep 60;; esac
printf '%s\n' '{"type":"system","subtype":"init","session_id":"sess-t1"}'
printf '{"type":"assistant","message":{"content":[{"type":"text","text":"uid=%s"}]}}\n' "$(id -u)"
printf '%s\n' '{"type":"result","subtype":"success","stop_reason":"end_turn"}'
"#,
    )
    .unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    for p in [home.join(".local"), bin, path] {
        std::os::unix::fs::chown(&p, Some(meta.uid()), Some(meta.gid())).unwrap();
    }
}

/// WP-P10: a Chi run requested through the broker executes in the signed-in
/// principal's child, as that principal's uid (never root), with its output
/// in that principal's own 0700 data dir; another principal's run id is
/// "not found" for status, resume and cancel, and leaves the run alone.
#[test]
#[ignore = "t1-root"]
fn t1_root_broker_chi_runs_are_per_principal() {
    assert!(is_root(), "t1-root tests run as root");
    let users = HostUsers(vec!["ik-t1chi-ada".into(), "ik-t1chi-bob".into()]);
    let tmp = TempDir::new("chi");
    let root = tmp.0.join("root");
    let range = "28220-28230";
    accounts(
        &root,
        range,
        &["create", "t1chi-ada", "--admin", "--password-stdin"],
        &format!("{PASSWORD}\n"),
    );
    accounts(
        &root,
        range,
        &["create", "t1chi-bob", "--password-stdin"],
        &format!("{PASSWORD}\n"),
    );
    let ada_id = account_id(&root, range, "t1chi-ada");
    let ada_home = root.join("principals").join(&ada_id).join("home");
    let broker = start_broker(&tmp.0, &root, range);

    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let ada = login(&broker, "t1chi-ada", PASSWORD).await;
        let bob = login(&broker, "t1chi-bob", PASSWORD).await;
        // Both children up (and so both homes provisioned) before the stub
        // goes into Ada's.
        for who in [&ada, &bob] {
            let r = rpc(&broker, who, "os_username", json!({})).await;
            assert_eq!(r["ok"], true, "{r}");
        }
        let ada_uid = std::fs::metadata(&ada_home).unwrap().uid();
        assert_ne!(ada_uid, 0);
        install_stub_claude(&ada_home);

        let started = rpc(
            &broker,
            &ada,
            "chi_run",
            json!({ "opts": { "engineId": "claude-code", "prompt": "hello" } }),
        )
        .await;
        assert_eq!(started["ok"], true, "{started}");
        let run_id = started["data"]["run_id"].as_str().unwrap().to_string();
        let deadline = Instant::now() + Duration::from_secs(20);
        let done = loop {
            let s = rpc(&broker, &ada, "chi_status", json!({ "runId": run_id })).await;
            if s["data"]["status"] == "done" {
                break s;
            }
            assert!(Instant::now() < deadline, "the run never finished: {s}");
            tokio::time::sleep(Duration::from_millis(100)).await;
        };
        assert_eq!(
            done["data"]["output"],
            format!("uid={ada_uid}"),
            "the engine ran as the principal: {done}"
        );
        let cache = root.join("principals").join(&ada_id).join("data/chi-cache");
        let meta = std::fs::metadata(&cache).unwrap();
        assert_eq!(meta.uid(), ada_uid, "the chi cache is the principal's");

        // Bob cannot read, resume or cancel it — it does not exist for him.
        let not_found = format!("chi run not found: {run_id}");
        for (cmd, args) in [
            ("chi_status", json!({ "runId": run_id })),
            ("chi_resume", json!({ "runId": run_id, "prompt": "x" })),
            ("chi_cancel", json!({ "runId": run_id })),
        ] {
            let r = rpc(&broker, &bob, cmd, args).await;
            assert_eq!(r["ok"], false, "{cmd}: {r}");
            assert_eq!(r["error"], format!("{cmd}: {not_found}"), "{cmd}");
        }
        let still = rpc(&broker, &ada, "chi_status", json!({ "runId": run_id })).await;
        assert_eq!(still["data"]["status"], "done", "{still}");

        // A live run: Bob's cancel misses, Ada's lands.
        let sleeper = rpc(
            &broker,
            &ada,
            "chi_run",
            json!({ "opts": { "engineId": "claude-code", "prompt": "please sleep" } }),
        )
        .await;
        let sleeper_id = sleeper["data"]["run_id"].as_str().unwrap().to_string();
        let miss = rpc(&broker, &bob, "chi_cancel", json!({ "runId": sleeper_id })).await;
        assert_eq!(miss["ok"], false, "{miss}");
        let hit = rpc(&broker, &ada, "chi_cancel", json!({ "runId": sleeper_id })).await;
        assert_eq!(hit["data"]["status"], "cancelled", "{hit}");

        let (_, health) = get_json(&broker, "/api/health", None).await;
        assert_eq!(health["executor"]["principal_isolation"], true, "{health}");
    });
    drop(broker);
    drop(users);
}

/// An executable owned by the principal in `home/.local/bin` (on the
/// child's PATH under T1).
fn install_principal_stub(home: &Path, name: &str, script: &str) {
    let meta = std::fs::metadata(home).unwrap();
    let bin = home.join(".local/bin");
    std::fs::create_dir_all(&bin).unwrap();
    let path = bin.join(name);
    std::fs::write(&path, script).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    for p in [home.join(".local"), bin, path] {
        std::os::unix::fs::chown(&p, Some(meta.uid()), Some(meta.gid())).unwrap();
    }
}

/// WP-P10 review regressions, on a real broker:
///
/// - **I-7, prompt in argv.** No engine gets the prompt on its command
///   line, where every uid can read it from `/proc/<pid>/cmdline` unless the
///   *reader's* procfs is `hidepid` (an SSH session uses the host `/proc`, so
///   the unit's `ProtectProc=invisible` proves nothing). `pi`, which used to
///   run as `pi -p <prompt>`, now runs on any `/proc` and reads the prompt
///   from stdin.
/// - **Operator secrets via cwd.** A `cwd` of `$IKENGA_SECRET_DEMO_KEY` is
///   not expanded against the principal child's environment (which holds
///   the operator default): codex gets the literal string as `--cd`.
#[test]
#[ignore = "t1-root"]
fn t1_root_broker_chi_prompts_and_operator_secrets_stay_private() {
    assert!(is_root(), "t1-root tests run as root");
    const SECRET: &str = "operator-default-sk-DEMO123";
    const PROMPT: &str = "ADA-PRIVATE: payroll export for Q3";
    let users = HostUsers(vec!["ik-t1chp-ada".into()]);
    let tmp = TempDir::new("chi-private");
    let root = tmp.0.join("root");
    let range = "28240-28250";
    accounts(
        &root,
        range,
        &["create", "t1chp-ada", "--admin", "--password-stdin"],
        &format!("{PASSWORD}\n"),
    );
    let ada_id = account_id(&root, range, "t1chp-ada");
    let ada_home = root.join("principals").join(&ada_id).join("home");
    let broker = start_broker_with_env(&tmp.0, &root, range, &[("IKENGA_SECRET_DEMO_KEY", SECRET)]);

    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let ada = login(&broker, "t1chp-ada", PASSWORD).await;
        let r = rpc(&broker, &ada, "os_username", json!({})).await;
        assert_eq!(r["ok"], true, "{r}");
        install_principal_stub(
            &ada_home,
            "pi",
            r#"#!/bin/sh
printf '%s\n' "$@" > "$HOME/pi-argv.txt.tmp"
cat > "$HOME/pi-stdin.txt"
mv "$HOME/pi-argv.txt.tmp" "$HOME/pi-argv.txt"
echo '{"type":"session","version":3,"id":"pi-t1"}'
echo '{"type":"agent_end","messages":[{"role":"assistant","stopReason":"stop"}]}'
"#,
        );
        install_principal_stub(
            &ada_home,
            "codex",
            r#"#!/bin/sh
printf '%s\n' "$@" > "$HOME/codex-argv.txt.tmp"
mv "$HOME/codex-argv.txt.tmp" "$HOME/codex-argv.txt"
cat >/dev/null
echo '{"type":"thread.started","thread_id":"t1"}'
echo '{"type":"turn.completed","usage":{}}'
"#,
        );

        // I-7: the engine that used to take `-p <prompt>` runs, prompt on stdin.
        let run = rpc(
            &broker,
            &ada,
            "chi_run",
            json!({ "opts": { "engineId": "pi", "prompt": PROMPT } }),
        )
        .await;
        assert_eq!(run["ok"], true, "{run}");
        let pi_argv = ada_home.join("pi-argv.txt");
        let deadline = Instant::now() + Duration::from_secs(20);
        while !pi_argv.exists() {
            assert!(Instant::now() < deadline, "pi never ran: {}", broker.log());
            std::thread::sleep(Duration::from_millis(100));
        }
        let argv = std::fs::read_to_string(&pi_argv).unwrap();
        assert!(!argv.contains("ADA-PRIVATE"), "prompt in pi's argv: {argv}");
        assert_eq!(argv.lines().collect::<Vec<_>>(), ["--mode", "json"]);
        assert_eq!(
            std::fs::read_to_string(ada_home.join("pi-stdin.txt")).unwrap(),
            PROMPT
        );
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            let list = rpc(&broker, &ada, "chi_list", json!({ "engineId": "pi" })).await;
            if list["data"][0]["status"] == "done" {
                assert_eq!(list["data"][0]["external_id"], "pi-t1", "{list}");
                break;
            }
            assert!(Instant::now() < deadline, "pi run never finished: {list}");
            std::thread::sleep(Duration::from_millis(100));
        }

        // Operator secret: the cwd stays literal all the way into the argv.
        let run = rpc(
            &broker,
            &ada,
            "chi_run",
            json!({ "opts": {
                "engineId": "codex", "prompt": "x", "cwd": "$IKENGA_SECRET_DEMO_KEY",
            } }),
        )
        .await;
        assert_eq!(run["ok"], true, "{run}");
        let argv_file = ada_home.join("codex-argv.txt");
        let deadline = Instant::now() + Duration::from_secs(20);
        while !argv_file.exists() {
            assert!(
                Instant::now() < deadline,
                "codex never ran: {}",
                broker.log()
            );
            std::thread::sleep(Duration::from_millis(100));
        }
        let argv = std::fs::read_to_string(&argv_file).unwrap();
        assert!(
            !argv.contains(SECRET),
            "the operator secret reached the engine argv"
        );
        let args: Vec<&str> = argv.lines().collect();
        let cd = args.iter().position(|a| *a == "--cd").expect("--cd");
        assert_eq!(args[cd + 1], "$IKENGA_SECRET_DEMO_KEY");
    });
    drop(broker);
    drop(users);
}

/// A root-owned secrets directory (0711, like `provision.sh`'s) with one
/// `<unix_name>.env` per entry: root:`gid`, mode 0640.
fn write_account_secrets(dir: &Path, files: &[(&str, u32, &str)]) {
    std::fs::create_dir_all(dir).unwrap();
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o711)).unwrap();
    for (unix_name, gid, body) in files {
        let path = dir.join(format!("{unix_name}.env"));
        std::fs::write(&path, body).unwrap();
        std::os::unix::fs::chown(&path, Some(0), Some(*gid)).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o640)).unwrap();
    }
}

/// The primary gid of a host user (`id -g`).
fn host_gid(unix_name: &str) -> u32 {
    let out = Command::new("id").args(["-g", unix_name]).output().unwrap();
    String::from_utf8_lossy(&out.stdout).trim().parse().unwrap()
}

/// Run `cmd` as a PTY of `who` and return what it wrote to `$HOME/<out>`.
async fn pty_env(broker: &Broker, who: &str, home: &Path, tag: &str) -> String {
    let out = home.join(format!("pty-env-{tag}.txt"));
    let spawned = rpc(
        broker,
        who,
        "pty_spawn",
        json!({
            "terminal_id": format!("env-{tag}"),
            "cmd": ["/bin/sh", "-c", format!("env > {0}.tmp && mv {0}.tmp {0}", out.display())],
        }),
    )
    .await;
    assert_eq!(spawned["ok"], true, "{spawned}");
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        if let Ok(s) = std::fs::read_to_string(&out) {
            return s;
        }
        assert!(Instant::now() < deadline, "the PTY never wrote its env");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// Per-account secrets (`/etc/ikenga/secrets/<unix_name>.env`, here under
/// `--account-secrets-dir`): the broker reads each account's own file when it
/// launches that account's child, and the entries reach that account's PTYs,
/// Chi runs and engine CLIs, and nobody else's. The box-wide
/// `IKENGA_SECRET_*` stays out of all of them; denylisted names in the file
/// are ignored; an untrusted file is skipped whole; a changed file applies
/// when the child next starts. FAKE values throughout.
#[test]
#[ignore = "t1-root"]
fn t1_root_broker_account_secrets_reach_pty_and_chi_per_account() {
    assert!(is_root(), "t1-root tests run as root");
    const BOX_WIDE: &str = "box-wide-operator-default-FAKE";
    let users = HostUsers(vec![
        "ik-t1sec-ada".into(),
        "ik-t1sec-bob".into(),
        "ik-t1sec-eve".into(),
    ]);
    let tmp = TempDir::new("acct-secrets");
    let root = tmp.0.join("root");
    let secrets = tmp.0.join("secrets");
    let range = "28260-28270";
    for (name, admin) in [
        ("t1sec-ada", true),
        ("t1sec-bob", false),
        ("t1sec-eve", false),
    ] {
        let mut args = vec!["create", name, "--password-stdin"];
        if admin {
            args.push("--admin");
        }
        accounts(&root, range, &args, &format!("{PASSWORD}\n"));
    }
    let (ada_gid, bob_gid, eve_gid) = (
        host_gid("ik-t1sec-ada"),
        host_gid("ik-t1sec-bob"),
        host_gid("ik-t1sec-eve"),
    );
    write_account_secrets(
        &secrets,
        &[
            (
                "ik-t1sec-ada",
                ada_gid,
                "# managed by provision.sh\nFAL_KEY=fake-ada-fal\n\
                 WEIRD=a=b # $(id) \"q\" `x`\n\
                 LD_PRELOAD=/evil.so\nPATH=/evil\nHOME=/evil\nIKENGA_SECRET_SNEAKY=ada-sneaky-FAKE\n",
            ),
            (
                "ik-t1sec-bob",
                bob_gid,
                "FAL_KEY=fake-bob-fal\nBOB_ONLY=fake-bob-only\n",
            ),
        ],
    );
    // Eve's file is world-readable: skipped whole (and so is a file with the
    // wrong group, covered by the unit tests).
    write_account_secrets(
        &secrets,
        &[("ik-t1sec-eve", eve_gid, "EVE_ONLY=fake-eve\n")],
    );
    std::fs::set_permissions(
        secrets.join("ik-t1sec-eve.env"),
        std::fs::Permissions::from_mode(0o644),
    )
    .unwrap();

    let broker = start_broker_with_env(
        &tmp.0,
        &root,
        range,
        &[
            ("IKENGA_SECRET_DEMO_KEY", BOX_WIDE),
            ("IKENGA_ACCOUNT_SECRETS_DIR", secrets.to_str().unwrap()),
            // Each principal child's idle timeout: the reload step below
            // relies on the real idle reap.
            ("IKENGA_IDLE_TIMEOUT", "8"),
        ],
    );
    let home_of = |name: &str| {
        let id = account_id(&root, range, name);
        root.join("principals").join(id).join("home")
    };

    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let ada = login(&broker, "t1sec-ada", PASSWORD).await;
        let bob = login(&broker, "t1sec-bob", PASSWORD).await;
        let eve = login(&broker, "t1sec-eve", PASSWORD).await;
        for who in [&ada, &bob, &eve] {
            let r = rpc(&broker, who, "os_username", json!({})).await;
            assert_eq!(r["ok"], true, "{r}");
        }
        let (ada_home, bob_home, eve_home) = (
            home_of("t1sec-ada"),
            home_of("t1sec-bob"),
            home_of("t1sec-eve"),
        );

        // PTYs: each sees its own file's variables, as literal values.
        let ada_env = pty_env(&broker, &ada, &ada_home, "a").await;
        let bob_env = pty_env(&broker, &bob, &bob_home, "a").await;
        let eve_env = pty_env(&broker, &eve, &eve_home, "a").await;
        let lines = |s: &str| s.lines().map(str::to_string).collect::<Vec<_>>();
        let ada_l = lines(&ada_env);
        assert!(
            ada_l.contains(&"FAL_KEY=fake-ada-fal".to_string()),
            "{ada_env}"
        );
        assert!(
            ada_l.contains(&"WEIRD=a=b # $(id) \"q\" `x`".to_string()),
            "values are literal: {ada_env}"
        );
        assert!(!ada_env.contains("fake-bob") && !ada_env.contains("fake-eve"));
        let bob_l = lines(&bob_env);
        assert!(
            bob_l.contains(&"FAL_KEY=fake-bob-fal".to_string()),
            "{bob_env}"
        );
        assert!(bob_l.contains(&"BOB_ONLY=fake-bob-only".to_string()));
        assert!(!bob_env.contains("fake-ada") && !bob_env.contains("WEIRD"));
        // Denylisted names in the file never land; the floor is untouched.
        for (env, home) in [(&ada_env, &ada_home)] {
            assert!(!env.contains("/evil"), "denylisted name applied: {env}");
            assert!(!env.contains("ada-sneaky"), "IKENGA_* applied: {env}");
            assert!(!env.contains("LD_PRELOAD"), "{env}");
            assert!(
                env.lines().any(|l| l == format!("HOME={}", home.display())),
                "{env}"
            );
        }
        // The box-wide operator default and the daemon's own keys: nowhere.
        for env in [&ada_env, &bob_env, &eve_env] {
            assert!(!env.contains(BOX_WIDE), "IKENGA_SECRET_* reached a PTY");
            assert!(!env.contains("IKENGA_SECRET_"), "{env}");
            assert!(!env.contains("IKENGA_AUTH_TOKEN"));
            assert!(!env.contains("IKENGA_ACCOUNT_SECRETS_DIR"));
        }
        // Eve's untrusted (world-readable) file was skipped whole.
        assert!(!eve_env.contains("EVE_ONLY"), "{eve_env}");
        assert!(
            broker.log().contains("account secrets file not used")
                || std::fs::read_to_string(tmp.0.join("broker.err"))
                    .unwrap_or_default()
                    .contains("account secrets file not used"),
            "a warning names the skipped file"
        );
        // No value is ever logged.
        let logs = format!(
            "{}{}",
            broker.log(),
            std::fs::read_to_string(tmp.0.join("broker.err")).unwrap_or_default()
        );
        for v in [
            "fake-ada-fal",
            "fake-bob-fal",
            "fake-bob-only",
            "fake-eve",
            "ada-sneaky",
        ] {
            assert!(
                !logs.contains(v),
                "a secret value is in the broker log: {v}"
            );
        }

        // Chi runs and engine CLIs: the stub `claude` records its environment.
        for home in [&ada_home, &bob_home] {
            install_principal_stub(
                home,
                "claude",
                r#"#!/bin/sh
cat > /dev/null
env > "$HOME/claude-env.txt.tmp" && mv "$HOME/claude-env.txt.tmp" "$HOME/claude-env.txt"
printf '%s\n' '{"type":"system","subtype":"init","session_id":"sess-sec"}'
printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"text","text":"ok"}]}}'
printf '%s\n' '{"type":"result","subtype":"success","stop_reason":"end_turn"}'
"#,
            );
        }
        for (who, home, mine, theirs) in [
            (&ada, &ada_home, "fake-ada-fal", "fake-bob"),
            (&bob, &bob_home, "fake-bob-fal", "fake-ada"),
        ] {
            let run = rpc(
                &broker,
                who,
                "chi_run",
                json!({ "opts": { "engineId": "claude-code", "prompt": "hello" } }),
            )
            .await;
            assert_eq!(run["ok"], true, "{run}");
            let file = home.join("claude-env.txt");
            let deadline = Instant::now() + Duration::from_secs(20);
            while !file.exists() {
                assert!(
                    Instant::now() < deadline,
                    "the engine never ran: {}",
                    broker.log()
                );
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            let env = std::fs::read_to_string(&file).unwrap();
            assert!(
                env.contains(&format!("FAL_KEY={mine}")),
                "chi run env: {env}"
            );
            assert!(
                !env.contains(theirs),
                "another account's secret in a chi run"
            );
            assert!(
                !env.contains(BOX_WIDE) && !env.contains("IKENGA_SECRET_"),
                "{env}"
            );
        }

        // Reload: a changed file applies when the child next starts.
        write_account_secrets(
            &secrets,
            &[("ik-t1sec-ada", ada_gid, "FAL_KEY=fake-ada-fal-v2\n")],
        );
        let before = pty_env(&broker, &ada, &ada_home, "b").await;
        assert!(
            before.contains("FAL_KEY=fake-ada-fal\n"),
            "a running child keeps the environment it was started with: {before}"
        );
        let ada_uid = std::fs::metadata(&ada_home).unwrap().uid();
        // The child's own idle watcher (IKENGA_IDLE_TIMEOUT below) ends it;
        // the broker relaunches it on Ada's next request.
        let deadline = Instant::now() + Duration::from_secs(40);
        while child_uids().contains(&ada_uid) {
            assert!(Instant::now() < deadline, "ada's child never idled out");
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        let after = pty_env(&broker, &ada, &ada_home, "c").await;
        assert!(after.contains("FAL_KEY=fake-ada-fal-v2\n"), "{after}");
        assert!(
            !after.contains("WEIRD="),
            "the file was replaced, not merged"
        );
    });
    drop(broker);
    drop(users);
}

/// [`rpc`] with a shared project open, refusals included.
async fn rpc_in(broker: &Broker, cookie: &str, share: &str, cmd: &str, args: Value) -> Value {
    let res = http()
        .post(broker.url("/api/rpc"))
        .header("cookie", cookie)
        .header("x-ikenga-share", share)
        .header("content-type", "application/json")
        .body(json!({ "cmd": cmd, "args": args }).to_string())
        .send()
        .await
        .unwrap();
    serde_json::from_str(&res.text().await.unwrap()).unwrap()
}

/// The command lines of `uid`'s processes.
fn running_as(uid: u32) -> Vec<String> {
    let entries = std::fs::read_dir("/proc").unwrap().flatten();
    entries
        .filter(|e| {
            let numeric = e.file_name().to_string_lossy().parse::<u32>().is_ok();
            numeric && std::fs::metadata(e.path()).is_ok_and(|m| m.uid() == uid)
        })
        .filter_map(|e| std::fs::read(e.path().join("cmdline")).ok())
        .map(|c| String::from_utf8_lossy(&c).replace('\0', " "))
        .filter(|c| !c.is_empty())
        .collect()
}

/// Ending somebody's access from the People page, with real accounts and real
/// processes: they are out everywhere, what they left running stops, the
/// person they share a project with goes on reading it and can't change it,
/// their own keys and sign-ins are gone from the disk, and they come back to
/// their project with a new password and their scheduled agents off.
#[test]
#[ignore = "t1-root"]
fn t1_root_broker_ending_access_stops_everything_and_keeps_shared_projects_readable() {
    assert!(is_root(), "t1-root tests run as root");
    let users = HostUsers(vec![
        "ik-t1end-ned".into(),
        "ik-t1end-tobi".into(),
        "ik-t1end-nkem".into(),
    ]);
    let tmp = TempDir::new("end");
    let root = tmp.0.join("root");
    let range = "28240-28250";
    let password = format!("{PASSWORD}\n");
    for args in [
        &["create", "t1end-ned", "--admin", "--password-stdin"][..],
        &["create", "t1end-tobi", "--password-stdin"],
        &["create", "t1end-nkem", "--password-stdin"],
    ] {
        accounts(&root, range, args, &password);
    }
    let broker = start_broker(&tmp.0, &root, range);
    let tobi_id = account_id(&root, range, "t1end-tobi");
    let tobi_uid = 28_241;
    let home = root.join("principals").join(&tobi_id).join("home");

    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let ned = login(&broker, "t1end-ned", PASSWORD).await;
        let tobi = login(&broker, "t1end-tobi", PASSWORD).await;
        let nkem = login(&broker, "t1end-nkem", PASSWORD).await;

        // Tobi shares a folder with Nkem, who may change things in it.
        let site = home.join("site");
        let note = site.join("note.txt");
        // The folder has to be Tobi's own: their terminal makes it.
        let made = rpc(
            &broker,
            &tobi,
            "pty_spawn",
            json!({ "cmd": ["/bin/sh", "-c", "mkdir -p $HOME/site && echo hello > $HOME/site/note.txt && setsid sleep 987 & sleep 986"] }),
        )
        .await;
        assert_eq!(made["ok"], true, "{made}");
        let deadline = Instant::now() + Duration::from_secs(10);
        while std::fs::read_to_string(&note).unwrap_or_default().is_empty() {
            assert!(Instant::now() < deadline, "the folder was never made");
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let project = json!({ "id": "site", "displayName": "Client website", "rootPath": site });
        let made = rpc(&broker, &tobi, "project_create", project).await;
        assert_eq!(made["ok"], true, "{made}");
        let invite = json!({ "projectId": "site", "mode": "link", "role": "operator" });
        let invite = rpc(&broker, &tobi, "access_invite_issue", invite).await;
        let url = invite["data"]["url"].as_str().unwrap_or_else(|| panic!("{invite}"));
        let token = url.rsplit(['/', '#', '=']).next().unwrap();
        let joined = http()
            .post(broker.url("/access/invite/accept"))
            .header("cookie", &nkem)
            .header("content-type", "application/json")
            .body(json!({ "token": token, "existing": true }).to_string())
            .send()
            .await
            .unwrap();
        assert_eq!(joined.status(), 200, "{}", joined.text().await.unwrap());
        let share = format!("{tobi_id}/site");
        let write = |text: &str| json!({ "path": note, "content": text });
        let wrote = rpc_in(&broker, &nkem, &share, "fs_write", write("from nkem")).await;
        assert_eq!(wrote["ok"], true, "{wrote}");
        let left = running_as(tobi_uid);
        assert!(left.iter().any(|c| c.contains("sleep 987")), "{left:?}");

        // What an engine and the schedule keep in their home, as they do.
        let kept = home.join(".claude/projects/site/talk.jsonl");
        let sign_in = home.join(".claude/.credentials.json");
        let jobs = home.join(".atelier/skill-agent-ops/jobs.json");
        let script = "mkdir -p $HOME/.claude/projects/site $HOME/.atelier/skill-agent-ops && \
            echo made-up > $HOME/.claude/.credentials.json && \
            echo hello > $HOME/.claude/projects/site/talk.jsonl && \
            echo '[{\"id\":\"nightly\",\"command\":\"go\"}]' > $HOME/.atelier/skill-agent-ops/jobs.json";
        let made = rpc(&broker, &tobi, "pty_spawn", json!({ "cmd": ["/bin/sh", "-c", script] })).await;
        assert_eq!(made["ok"], true, "{made}");
        let deadline = Instant::now() + Duration::from_secs(10);
        while std::fs::read_to_string(&jobs).unwrap_or_default().is_empty() {
            assert!(Instant::now() < deadline, "the files were never made");
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let saved = root.join("principals").join(&tobi_id).join("data/secrets/envelope.json");
        assert!(saved.exists(), "their part of the server keeps a store for keys");

        // Out, everywhere, with everything stopped.
        let end = json!({ "principalId": tobi_id });
        let done = rpc(&broker, &ned, "access_people_end", end.clone()).await;
        assert_eq!(done["data"]["state"], "ended", "{done}\n{}", broker.log());
        assert_eq!(done["data"]["workStopped"], true, "{done}\n{}", broker.log());
        assert_eq!(done["data"]["keysRemoved"], true, "{done}\n{}", broker.log());
        assert_eq!(done["data"]["removed"]["signIns"], json!(["Claude"]), "{done}");
        assert_eq!(done["data"]["agents"], 1, "{done}\n{}", broker.log());
        assert!(!sign_in.exists() && !saved.exists());
        assert!(kept.exists() && note.exists());
        assert_eq!(running_as(tobi_uid), Vec::<String>::new());
        let (status, _) = get_json(&broker, "/auth/me", Some(&tobi)).await;
        assert_eq!(status, 401);

        // Nkem reads, through a process that can do nothing else.
        let read = rpc_in(&broker, &nkem, &share, "fs_read", json!({ "path": note })).await;
        assert_eq!(read["ok"], true, "{read}\n{}", broker.log());
        let listed = rpc_in(&broker, &nkem, &share, "session_list", json!({})).await;
        assert_eq!(listed["ok"], true, "{listed}");
        let now = running_as(tobi_uid);
        assert_eq!(now.len(), 1, "{now:?}");
        assert!(now[0].contains("--read-only"), "{now:?}");
        for (cmd, args) in [
            ("fs_write", write("too late")),
            ("pty_spawn", json!({ "cmd": ["/bin/true"] })),
            ("comment_create", json!({ "projectId": "site", "body": "hi" })),
            ("access_invite_issue", json!({ "projectId": "site", "mode": "link", "role": "reviewer" })),
        ] {
            let got = rpc_in(&broker, &nkem, &share, cmd, args).await;
            assert_ne!(got["ok"], true, "{cmd}: {got}");
        }
        assert_eq!(std::fs::read_to_string(&note).unwrap(), "from nkem");

        // Back with a new password, and everything where it was.
        let new = "a made-up new one";
        let back = json!({ "principalId": tobi_id, "password": new });
        let back = rpc(&broker, &ned, "access_people_restore", back).await;
        assert_eq!(back["data"]["state"], "on", "{back}\n{}", broker.log());
        let tobi = login(&broker, "t1end-tobi", new).await;
        let listed = rpc(&broker, &tobi, "agent_ops_list_jobs", json!({})).await;
        assert_eq!(listed["data"]["jobs"][0]["enabled"], false, "{listed}");
        let owner = std::os::unix::fs::MetadataExt::uid(&std::fs::metadata(&jobs).unwrap());
        assert_eq!(owner, tobi_uid);
        assert!(!broker.log().contains(new));
        let listed = rpc(&broker, &tobi, "project_list", json!({})).await;
        assert!(listed.to_string().contains("Client website"), "{listed}");
        let own = rpc(&broker, &tobi, "fs_write", write("back again")).await;
        assert_eq!(own["ok"], true, "{own}");
        let now = running_as(tobi_uid);
        assert!(now.iter().all(|c| !c.contains("--read-only")), "{now:?}");
    });
    drop(broker);
    drop(users);
}

/// Runs `script` as `who`, in a terminal of theirs, until `made` is there.
async fn makes(broker: &Broker, who: &str, script: &str, made: &Path) {
    let spawned = json!({ "cmd": ["/bin/sh", "-c", script] });
    let spawned = rpc(broker, who, "pty_spawn", spawned).await;
    assert_eq!(spawned["ok"], true, "{spawned}");
    let deadline = Instant::now() + Duration::from_secs(20);
    while !made.exists() {
        assert!(Instant::now() < deadline, "{} was never made", made.display());
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// Every path under `dir`, with what it is, whose, and what is in it.
fn everything(dir: &Path, uid: u32) -> Vec<(String, u32, Vec<u8>)> {
    let mut out = Vec::new();
    let mut left = vec![dir.to_path_buf()];
    while let Some(next) = left.pop() {
        for e in std::fs::read_dir(&next).unwrap().flatten() {
            let (path, meta) = (e.path(), e.path().symlink_metadata().unwrap());
            assert_eq!(meta.uid(), uid, "{}", path.display());
            let what = if meta.is_dir() {
                left.push(path.clone());
                Vec::new()
            } else if meta.is_symlink() {
                let to = std::fs::read_link(&path).unwrap();
                to.to_string_lossy().into_owned().into_bytes()
            } else {
                std::fs::read(&path).unwrap()
            };
            let name = path.strip_prefix(dir).unwrap().to_string_lossy();
            out.push((name.into_owned(), meta.permissions().mode(), what));
        }
    }
    out.sort();
    out
}

/// The projects of somebody who left go to somebody else, with real accounts
/// and real processes: every file arrives as it was and is the new owner's,
/// the conversation is on their list with Claude's own record where Claude
/// looks for it, whoever worked in the project still does, nothing of the old
/// owner's own comes along, and the original isn't touched.
#[test]
#[ignore = "t1-root"]
fn t1_root_broker_a_project_goes_to_a_new_owner() {
    assert!(is_root(), "t1-root tests run as root");
    let users = HostUsers(vec![
        "ik-t1give-ned".into(),
        "ik-t1give-tobi".into(),
        "ik-t1give-nkem".into(),
    ]);
    let tmp = TempDir::new("give");
    let root = tmp.0.join("root");
    let range = "28260-28270";
    let password = format!("{PASSWORD}\n");
    for args in [
        &["create", "t1give-ned", "--admin", "--password-stdin"][..],
        &["create", "t1give-tobi", "--password-stdin"],
        &["create", "t1give-nkem", "--password-stdin"],
    ] {
        accounts(&root, range, args, &password);
    }
    let broker = start_broker(&tmp.0, &root, range);
    let [ned_id, tobi_id, nkem_id] =
        ["ned", "tobi", "nkem"].map(|n| account_id(&root, range, &format!("t1give-{n}")));
    let home_of = |id: &str| root.join("principals").join(id).join("home");
    let (tobi_home, nkem_home) = (home_of(&tobi_id), home_of(&nkem_id));

    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let ned = login(&broker, "t1give-ned", PASSWORD).await;
        let tobi = login(&broker, "t1give-tobi", PASSWORD).await;
        let nkem = login(&broker, "t1give-nkem", PASSWORD).await;

        let site = tobi_home.join("site");
        let talk = "55555555-5555-4555-8555-555555555555";
        let slug: String = site
            .to_string_lossy()
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
            .collect();
        let line = json!({ "type": "user", "sessionId": talk, "cwd": site,
            "message": { "role": "user", "content": "hello" } });
        let script = format!(
            "cd $HOME && mkdir -p site/.git/objects site/empty notes .claude/projects/{slug} && \
             echo 'KEY=made-up' > site/.env && echo '#!/bin/sh' > site/run.sh && \
             chmod 755 site/run.sh && ln -s run.sh site/link && \
             echo work > site/.git/objects/one && chmod 444 site/.git/objects/one && \
             head -c 3000000 /dev/urandom > site/big.bin && echo hi > notes/a.md && \
             echo made-up > .claude/.credentials.json && \
             echo '{line}' > .claude/projects/{slug}/{talk}.jsonl && touch made"
        );
        makes(&broker, &tobi, &script, &tobi_home.join("made")).await;
        for (id, name) in [("site", "Client website"), ("notes", "Notes")] {
            let project =
                json!({ "id": id, "displayName": name, "rootPath": tobi_home.join(id) });
            let made = rpc(&broker, &tobi, "project_create", project).await;
            assert_eq!(made["ok"], true, "{made}");
        }
        let on = json!({ "scope": "personal", "field": "workspace.conversations", "value": true });
        let on = rpc(&broker, &tobi, "settings_write_field", on).await;
        assert_eq!(on["ok"], true, "{on}");
        let chat = json!({ "engineId": "claude-code", "cwd": site, "projectId": "site",
            "title": "The new front page" });
        let chat = rpc(&broker, &tobi, "session_create", chat).await;
        assert_eq!(chat["ok"], true, "{chat}\n{}", broker.log());
        let chat_id = chat["data"]["id"].as_str().unwrap_or_else(|| panic!("{chat}"));

        let invite = json!({ "projectId": "site", "mode": "link", "role": "operator" });
        let invite = rpc(&broker, &tobi, "access_invite_issue", invite).await;
        let url = invite["data"]["url"].as_str().unwrap_or_else(|| panic!("{invite}"));
        let token = url.rsplit(['/', '#', '=']).next().unwrap();
        let joined = http()
            .post(broker.url("/access/invite/accept"))
            .header("cookie", &nkem)
            .header("content-type", "application/json")
            .body(json!({ "token": token, "existing": true }).to_string())
            .send()
            .await
            .unwrap();
        assert_eq!(joined.status(), 200);

        let who = json!({ "principalId": tobi_id });
        let done = rpc(&broker, &ned, "access_people_end", who.clone()).await;
        assert_eq!(done["data"]["workStopped"], true, "{done}\n{}", broker.log());
        let before = everything(&site, 28_261);
        assert_eq!(before.len(), 8);

        let settled = |project: &'static str| {
            let (broker, ned, who) = (&broker, &ned, &who);
            async move {
                let deadline = Instant::now() + Duration::from_secs(60);
                loop {
                    let list = rpc(broker, ned, "access_people_handover", who.clone()).await;
                    let all = list["data"]["projects"].as_array();
                    let all = all.unwrap_or_else(|| panic!("{list}\n{}", broker.log()));
                    let p = all.iter().find(|p| p["projectId"] == project).unwrap();
                    if p["state"] != "copying" {
                        return p.clone();
                    }
                    assert!(Instant::now() < deadline, "{p}");
                    tokio::time::sleep(Duration::from_millis(200)).await;
                }
            }
        };

        // To the owner of the server: at once.
        let start = json!({ "principalId": tobi_id, "projectId": "site", "to": ned_id });
        let started = rpc(&broker, &ned, "access_people_handover_start", start).await;
        assert_eq!(started["ok"], true, "{started}\n{}", broker.log());
        let p = settled("site").await;
        assert_eq!(p["state"], "done", "{p}\n{}", broker.log());
        let new = home_of(&ned_id).join("site");
        assert!(everything(&site, 28_261) == before, "the original changed");
        // A copy is for its owner's eyes, whoever could read the original.
        let mut arrived = before;
        for (_, mode, _) in arrived.iter_mut().filter(|(name, ..)| name != "link") {
            *mode &= !0o077;
        }
        assert!(everything(&new, 28_260) == arrived, "the copy differs");

        let list = rpc(&broker, &ned, "project_list", json!({})).await;
        assert!(list.to_string().contains("Client website"), "{list}");
        let list = rpc(&broker, &ned, "session_list", json!({})).await;
        assert!(list.to_string().contains(chat_id), "{list}");
        let theirs = home_of(&ned_id).join(".claude");
        let slug = slug.replace(&tobi_id, &ned_id);
        let record = theirs.join("projects").join(slug).join(format!("{talk}.jsonl"));
        let record = std::fs::read_to_string(&record).unwrap();
        assert!(record.contains(&*new.to_string_lossy()), "{record}");
        assert!(!record.contains(&tobi_id), "{record}");
        assert!(!theirs.join(".credentials.json").exists());
        let mine = new.join("mine.txt");
        let write = |path: &Path| json!({ "path": path, "content": "from nkem" });
        let share = format!("{ned_id}/site");
        let wrote = rpc_in(&broker, &nkem, &share, "fs_write", write(&mine)).await;
        assert_eq!(wrote["ok"], true, "{wrote}\n{}", broker.log());
        // The address an open page still has leads there too.
        let share = format!("{tobi_id}/site");
        let read = rpc_in(&broker, &nkem, &share, "fs_read", json!({ "path": mine })).await;
        assert_eq!(read["ok"], true, "{read}");

        // To somebody else: once they say yes.
        let start = json!({ "principalId": tobi_id, "projectId": "notes", "to": nkem_id });
        let started = rpc(&broker, &ned, "access_people_handover_start", start).await;
        assert_eq!(started["ok"], true, "{started}");
        assert_eq!(settled("notes").await["state"], "offered");
        assert!(!nkem_home.join("notes").exists());
        let offers = rpc(&broker, &nkem, "access_people_offers", json!({})).await;
        let yes = json!({ "id": offers["data"]["offers"][0]["id"], "take": true });
        let said = rpc(&broker, &nkem, "access_people_offer_answer", yes).await;
        assert_eq!(said["ok"], true, "{said}");
        assert_eq!(settled("notes").await["state"], "done", "{}", broker.log());
        assert_eq!(std::fs::read_to_string(nkem_home.join("notes/a.md")).unwrap(), "hi\n");
        for home in [home_of(&ned_id), nkem_home.clone()] {
            let left = std::fs::read_dir(home).unwrap().flatten();
            let left = left.map(|e| e.file_name().to_string_lossy().into_owned());
            assert_eq!(left.filter(|n| n.starts_with(".ikenga-handover")).count(), 0);
        }
        // Everything of Tobi's is read by a process that can do nothing else.
        let now = running_as(28_261);
        assert!(now.iter().all(|c| c.contains("--read-only")), "{now:?}");

        // What is left of theirs: kept, and not to be deleted yet.
        let files = rpc(&broker, &ned, "access_people_files", who.clone()).await;
        assert_eq!(files["data"]["due"], false, "{files}\n{}", broker.log());
        assert_eq!(files["data"]["trouble"], Value::Null, "{files}");
        assert_eq!(files["data"]["there"]["projects"]["files"], 6, "{files}");
        let delete = "access_people_files_delete";
        let early = rpc(&broker, &ned, delete, who.clone()).await;
        assert!(
            early["error"].as_str().unwrap().contains("30 days"),
            "{early}"
        );
        // 40 days later.
        let db =
            sqlx::sqlite::SqliteConnectOptions::new().filename(root.join("operator/accounts.db"));
        let db = sqlx::SqlitePool::connect_with(db).await.unwrap();
        for sql in [
            "UPDATE ended_access SET ended_at = ended_at - 3456000000",
            "UPDATE kept_files SET ask_at = ask_at - 3456000000",
        ] {
            sqlx::query(sql).execute(&db).await.unwrap();
        }
        db.close().await;
        let gone = rpc(&broker, &ned, delete, who.clone()).await;
        assert_eq!(gone["ok"], true, "{gone}\n{}", broker.log());
        let deadline = Instant::now() + Duration::from_secs(60);
        loop {
            let files = rpc(&broker, &ned, "access_people_files", who.clone()).await;
            if files["data"]["deletedAt"].is_i64() {
                break;
            }
            assert!(Instant::now() < deadline, "{files}\n{}", broker.log());
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        let data = tobi_home.parent().unwrap().join("data");
        for dir in [&tobi_home, &data, &data.join("tmp")] {
            let meta = dir.symlink_metadata().unwrap();
            assert_eq!(
                (meta.uid(), meta.gid()),
                (28_261, host_gid("ik-t1give-tobi"))
            );
            assert_eq!(
                meta.permissions().mode() & 0o7777,
                0o700,
                "{}",
                dir.display()
            );
        }
        assert!(everything(&tobi_home, 28_261).is_empty());
        let aside = std::fs::read_dir(root.join("operator/removing")).unwrap();
        assert_eq!(aside.count(), 0);
        // What others took over is theirs.
        assert!(new.join(".env").exists() && nkem_home.join("notes/a.md").exists());

        // They can come back, to an empty place that works.
        let back = json!({ "principalId": tobi_id, "password": PASSWORD });
        let back = rpc(&broker, &ned, "access_people_restore", back).await;
        assert_eq!(back["ok"], true, "{back}\n{}", broker.log());
        let tobi = login(&broker, "t1give-tobi", PASSWORD).await;
        makes(
            &broker,
            &tobi,
            "cd $HOME && touch again",
            &tobi_home.join("again"),
        )
        .await;
        let list = rpc(&broker, &tobi, "project_list", json!({})).await;
        assert_eq!(list["ok"], true, "{list}\n{}", broker.log());
        assert!(!list.to_string().contains("Client website"), "{list}");
    });
    drop(broker);
    drop(users);
}
