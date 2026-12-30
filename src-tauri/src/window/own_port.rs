//! Ikenga's windows are served from this computer (`viewer_server`), and what they may ask
//! of the app is granted to that one address. Its port is only known once it is bound, so
//! the grant is made then: the permissions are those of the files in `capabilities/`,
//! which on their own hold for no address.

use serde_json::{json, Value};
use tauri::{AppHandle, Manager, Runtime, Url};

/// What each kind of window may do.
const WINDOWS: [&str; 2] = [
    include_str!("../../capabilities/default.json"),
    include_str!("../../capabilities/window-detached.json"),
];

/// The file's permissions and windows, for `home` alone.
fn granted_to(home: &Url, file: &str) -> Result<String, String> {
    let mut cap: Value = serde_json::from_str(file).map_err(|e| e.to_string())?;
    let origin = home.origin();
    if !origin.is_tuple() || home.port().is_none() {
        return Err(format!("{home} is no address with a port"));
    }
    let id = cap["identifier"].as_str().ok_or("a capability without a name")?;
    cap["identifier"] = json!(format!("{id}-own-port"));
    cap["local"] = json!(false);
    cap["remote"] = json!({ "urls": [format!("{}/**", origin.ascii_serialization())] });
    Ok(cap.to_string())
}

fn add<R: Runtime>(app: &AppHandle<R>, cap: String) -> Result<(), String> {
    // Tauri panics over a capability it can't make sense of.
    let added = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        app.add_capability(cap).map_err(|e| e.to_string())
    }));
    added.unwrap_or_else(|_| Err("Tauri refused it".into()))
}

/// Before the first window opens. `home` is the address it will show.
pub fn grant<R: Runtime>(app: &AppHandle<R>, home: &Url) -> Result<(), String> {
    for file in WINDOWS {
        add(app, granted_to(home, file)?)?;
    }
    tracing::info!("[window] what windows may do is granted to {home}");
    Ok(())
}

/// Nothing in a window would work without it, so there is none: a message says what to
/// do, and closing it ends the app. It is shown by the loop that is about to run. Waiting
/// for it here would keep that loop, and on Linux the message with it, from ever starting.
#[cfg(feature = "desktop")]
pub fn say_it_failed<R: Runtime>(app: &AppHandle<R>, why: &str) {
    tracing::error!("[window] could not grant the windows what they may do: {why}");
    let log = crate::log_dir().map(|d| d.display().to_string());
    let shown = app.run_on_main_thread(move || {
        let read = rfd::AsyncMessageDialog::new()
            .set_level(rfd::MessageLevel::Error)
            .set_title("Ikenga can’t start")
            .set_description(format!(
                "Something in this installation is broken. Install the latest version of \
                 Ikenga over it: your projects and settings stay.\n\n\
                 If it happens again, the reason is in the log:\n{}",
                log.unwrap_or_else(|| "the app’s log folder".into())
            ))
            .show();
        std::thread::spawn(move || {
            tauri::async_runtime::block_on(read);
            std::process::exit(1);
        });
    });
    if shown.is_err() {
        std::process::exit(1);
    }
}
#[cfg(not(feature = "desktop"))]
pub fn say_it_failed<R: Runtime>(_app: &AppHandle<R>, why: &str) {
    tracing::error!("[window] could not grant the windows what they may do: {why}");
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::ipc::{CallbackFn, InvokeBody};
    use tauri::test::{get_ipc_response, mock_builder, MockRuntime, INVOKE_KEY};
    use tauri::webview::InvokeRequest;
    use tauri::{WebviewUrl, WebviewWindow, WebviewWindowBuilder};

    const HOME: &str = "http://localhost:50123";

    /// The app's real permissions, with one command that only says it was reached.
    fn app(grant_it: bool) -> tauri::App<MockRuntime> {
        let app = mock_builder()
            .invoke_handler(|invoke| {
                invoke.resolver.resolve("reached");
                true
            })
            .build(tauri::generate_context!(test = true))
            .unwrap();
        if grant_it {
            grant(app.handle(), &HOME.parse().unwrap()).unwrap();
        }
        app
    }

    fn window(app: &tauri::App<MockRuntime>, label: &str) -> WebviewWindow<MockRuntime> {
        let url = WebviewUrl::External(HOME.parse().unwrap());
        WebviewWindowBuilder::new(app, label, url).build().unwrap()
    }

    fn asks(window: &WebviewWindow<MockRuntime>, from: &str, cmd: &str) -> Result<(), String> {
        let request = InvokeRequest {
            cmd: cmd.into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: from.parse().unwrap(),
            body: InvokeBody::default(),
            headers: Default::default(),
            invoke_key: INVOKE_KEY.to_string(),
        };
        get_ipc_response(window, request)
            .map(|_| ())
            .map_err(|e| e.to_string())
    }

    #[test]
    fn only_the_own_port_is_answered() {
        let app = app(true);
        let main = window(&app, "main");
        let detached = window(&app, "detached-1");
        for cmd in ["fs_read", "pty_spawn"] {
            assert_eq!(asks(&main, HOME, cmd), Ok(()), "{cmd}");
            assert_eq!(asks(&detached, HOME, cmd), Ok(()), "{cmd}");
            for other in [
                "http://localhost:50124",
                "http://localhost",
                "https://localhost:50123",
                "http://127.0.0.1:50123",
                "http://localhost.e.example:50123",
                "https://e.example",
            ] {
                for w in [&main, &detached] {
                    let said = asks(w, other, cmd).unwrap_err();
                    assert!(said.contains("not allowed"), "{other} {cmd}: {said}");
                }
            }
        }
        // A window of a kind nobody described gets nothing, from the own port either.
        let odd = window(&app, "odd");
        assert!(asks(&odd, HOME, "fs_read").is_err());
    }

    #[test]
    fn the_files_alone_hold_for_no_address() {
        let app = app(false);
        let main = window(&app, "main");
        for from in [HOME, "http://localhost:47821", "http://localhost:3000"] {
            assert!(asks(&main, from, "fs_read").is_err(), "{from}");
        }
    }

    #[test]
    fn a_permission_nobody_knows_is_an_error_not_a_crash() {
        let app = app(false);
        let cap = granted_to(&HOME.parse().unwrap(), WINDOWS[0]).unwrap();
        let odd = cap.replace("core:default", "core:nothing");
        assert_ne!(cap, odd);
        assert!(add(app.handle(), odd).is_err());
    }

    /// Tauri merges the paths of capabilities that are added while it runs, whoever they
    /// are for: with one place that adds any, and no path in it, there is nothing to merge.
    #[test]
    fn nothing_else_is_granted_while_the_app_runs() {
        fn visit(dir: &std::path::Path, found: &mut Vec<String>) {
            for entry in std::fs::read_dir(dir).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    visit(&path, found);
                } else if path.extension().is_some_and(|e| e == "rs") {
                    let text = std::fs::read_to_string(&path).unwrap();
                    if text.contains(".add_capability(") || text.contains("CapabilityBuilder::") {
                        found.push(path.file_name().unwrap().to_string_lossy().into_owned());
                    }
                }
            }
        }
        let mut found = Vec::new();
        visit(&std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src"), &mut found);
        assert_eq!(found, ["own_port.rs"]);
        for file in WINDOWS {
            assert!(!file.contains("\"allow\""), "a path in a window's permissions");
        }
    }

    #[test]
    fn no_window_reaches_files_past_the_apps_own_commands() {
        let app = mock_builder()
            .plugin(tauri_plugin_fs::init())
            .build(tauri::generate_context!(test = true))
            .unwrap();
        grant(app.handle(), &HOME.parse().unwrap()).unwrap();
        for label in ["main", "detached-1"] {
            let w = window(&app, label);
            for cmd in ["read_file", "read_text_file", "read_dir", "write_file", "write_text_file", "remove"] {
                for from in [HOME, "tauri://localhost"] {
                    let said = asks(&w, from, &format!("plugin:fs|{cmd}")).unwrap_err();
                    assert!(said.contains("not allowed"), "{label} {from} {cmd}: {said}");
                }
            }
        }
    }

    #[test]
    fn no_file_opens_every_port_of_this_computer() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("capabilities");
        let mut looked = 0;
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            let cap: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
            looked += 1;
            // Pages of others, in the browser package's own windows, with one command.
            if cap["identifier"] == "pkg-browser-child" {
                assert_eq!(cap["permissions"], json!(["allow-iyke-browser-reply"]));
                continue;
            }
            assert!(cap.get("remote").is_none(), "{}", path.display());
        }
        assert_eq!(looked, WINDOWS.len() + 1, "a new file: does it belong in WINDOWS?");
    }

    #[test]
    fn an_address_without_a_port_is_refused() {
        for home in ["about:blank", "http://localhost/", "file:///x"] {
            assert!(granted_to(&home.parse().unwrap(), WINDOWS[0]).is_err(), "{home}");
        }
    }
}
