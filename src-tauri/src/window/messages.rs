//! On Windows the page of a window can speak to the app in two ways: by request, where the
//! browser itself says which page asks, and by message, where only the message does. Tauri
//! uses requests and keeps messages for when those fail. Here only requests are left, so
//! that what a page may do always hangs on the address the browser gives.
//!
//! What this rests on (WebView2, wry 0.55.1, Tauri 2.11.5):
//!
//! - The setting counts from the next page that is loaded. wry goes to a window's address
//!   while it makes the window, so the window is made with an empty page, the setting is
//!   made, and only then does it go to Ikenga. That it counts from the next page is from
//!   memory of Microsoft's description and **not tried**.
//! - Tauri's second way is gone with it. Where requests don't get through, the app would
//!   not work at all, instead of more slowly.
//!
//! The other systems give start scripts to the window's own page alone, so a page inside
//! it has nothing to send a message with that would be taken.

use tauri::{Runtime, Url, WebviewWindow};

/// What the window is made with; `shows` sends it to `home`.
pub fn made_with(home: &Url) -> Url {
    if cfg!(windows) {
        "about:blank".parse().expect("static address")
    } else {
        home.clone()
    }
}

#[cfg(windows)]
pub fn shows<R: Runtime>(window: &WebviewWindow<R>, home: &Url) -> tauri::Result<()> {
    let set = window.with_webview(|view| {
        // SAFETY: the controller is alive for the call, on the thread it belongs to.
        let off = unsafe {
            view.controller()
                .CoreWebView2()
                .and_then(|w| w.Settings())
                .and_then(|s| s.SetIsWebMessageEnabled(false.into()))
        };
        match off {
            Ok(()) => tracing::info!("[window] messages from pages are off"),
            Err(e) => tracing::warn!("[window] could not switch messages off: {e}"),
        }
    });
    if let Err(e) = set {
        tracing::warn!("[window] could not switch messages off: {e}");
    }
    // Both go to the window's thread, one after the other.
    window.navigate(home.clone())
}

#[cfg(not(windows))]
pub fn shows<R: Runtime>(_window: &WebviewWindow<R>, _home: &Url) -> tauri::Result<()> {
    Ok(())
}
