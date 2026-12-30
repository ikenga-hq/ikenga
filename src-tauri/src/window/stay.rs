//! Ikenga's own windows show Ikenga. An address from outside opens in the browser, by
//! whichever way it was asked for: a link, a new window, a page that sends itself on.
//!
//! What each system lets us see (wry 0.55.1):
//!
//! | | the window going somewhere | a new window |
//! |---|---|---|
//! | Windows | `on_navigation` is `NavigationStarting`: the window itself, not the frames in it | asked first |
//! | Linux | `on_navigation` hears of frames as well and doesn't say which it is; the answer to it says so, before the page changes | asked first |
//! | macOS | `on_navigation` hears of frames as well and doesn't say which it is | asked first |
//!
//! Frames (artifacts, packages) go where their own rules let them, so `on_navigation` is
//! only used where it is about the window. On macOS the page holds its own links back
//! (`src/lib/window/stay.ts`), and what still gets through is left again once it shows.

use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::{AppHandle, Manager, Runtime, Url, WebviewWindow, WebviewWindowBuilder};

use crate::viewer_server::VIEWER_PATH_PREFIX;

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
enum Way {
    /// Ikenga itself.
    Here,
    Browser,
    Nowhere,
}

/// `home` is the address the window was opened with.
fn way(home: &Url, to: &Url) -> Way {
    if to.origin() == home.origin() && to.origin().is_tuple() && to.scheme() == home.scheme() {
        // Files people look at are served from here too, for the frames they are shown in.
        let file = to.path().to_ascii_lowercase().starts_with(VIEWER_PATH_PREFIX);
        return if file { Way::Nowhere } else { Way::Here };
    }
    match to.scheme() {
        "http" | "https" | "mailto" => Way::Browser,
        "about" if to.path() == "blank" => Way::Here,
        _ => Way::Nowhere,
    }
}

/// Whether the window may go there; the browser does otherwise, where it can.
fn may_go<R: Runtime>(app: &AppHandle<R>, home: &Url, to: &Url) -> bool {
    let way = way(home, to);
    if way == Way::Browser {
        open_outside(app, to);
    }
    if way != Way::Here {
        tracing::info!("[window] kept from {}: {way:?}", to.scheme());
    }
    way == Way::Here
}

fn open_outside<R: Runtime>(app: &AppHandle<R>, to: &Url) {
    use tauri_plugin_shell::ShellExt;
    let (app, to) = (app.clone(), to.to_string());
    // Not in the webview's own callback: starting a browser can take its time.
    std::thread::spawn(move || {
        #[allow(deprecated)]
        if let Err(e) = app.shell().open(to, None) {
            tracing::warn!("[window] could not open the browser: {e}");
        }
    });
}

/// For every window that shows Ikenga itself, before it is built.
pub fn stays<'a, R: Runtime, M: Manager<R>>(
    builder: WebviewWindowBuilder<'a, R, M>,
    app: &AppHandle<R>,
    home: &Url,
) -> WebviewWindowBuilder<'a, R, M> {
    let (new_app, new_home) = (app.clone(), home.clone());
    let back = home.clone();
    let builder = builder
        .on_new_window(move |url, _| {
            may_go(&new_app, &new_home, &url);
            NewWindowResponse::Deny
        })
        .on_page_load(move |window, page| {
            // Says so when another page is already there. It should never come to this.
            if page.event() == PageLoadEvent::Started && way(&back, page.url()) != Way::Here {
                tracing::warn!("[window] back from another page");
                let _ = window.navigate(back.clone());
            }
        });
    #[cfg(windows)]
    let builder = {
        let (app, home) = (app.clone(), home.clone());
        builder.on_navigation(move |url| may_go(&app, &home, url))
    };
    builder
}

/// The same, for what can only be set once it is built.
#[cfg(all(target_os = "linux", feature = "desktop"))]
pub fn stays_built<R: Runtime>(window: &WebviewWindow<R>, home: &Url) {
    use webkit2gtk::glib::object::Cast;
    use webkit2gtk::{
        PolicyDecisionExt, PolicyDecisionType, ResponsePolicyDecision, ResponsePolicyDecisionExt,
        URIResponseExt, WebViewExt,
    };
    let (app, home) = (window.app_handle().clone(), home.clone());
    let set = window.with_webview(move |view| {
        // The answer is there, and the page still the one before: the first moment
        // WebKit says whether it is for the window or for a frame in it.
        view.inner().connect_decide_policy(move |_, decision, kind| {
            if kind != PolicyDecisionType::Response {
                return false;
            }
            let Some(answer) = decision.dynamic_cast_ref::<ResponsePolicyDecision>() else {
                return false;
            };
            let to = answer.response().and_then(|r| r.uri());
            let Some(to) = to.and_then(|u| Url::parse(&u).ok()) else {
                return false;
            };
            if !for_the_window(answer) || may_go(&app, &home, &to) {
                return false;
            }
            decision.ignore();
            true
        });
    });
    if let Err(e) = set {
        tracing::warn!("[window] could not watch where it goes: {e}");
    }
}

/// WebKitGTK says so since 2.40. It is looked up, not linked: with an older one the app
/// has to start all the same, and the window comes back by itself (`on_page_load`).
#[cfg(all(target_os = "linux", feature = "desktop"))]
fn for_the_window(answer: &webkit2gtk::ResponsePolicyDecision) -> bool {
    use std::sync::OnceLock;
    use webkit2gtk::glib::object::ObjectType;
    type Ask = unsafe extern "C" fn(*mut std::ffi::c_void) -> std::ffi::c_int;
    static ASK: OnceLock<Option<Ask>> = OnceLock::new();
    let ask = ASK.get_or_init(|| {
        let name = c"webkit_response_policy_decision_is_main_frame_main_resource";
        // SAFETY: a lookup by name; the function takes the decision and answers a gboolean.
        unsafe {
            let at = libc::dlsym(libc::RTLD_DEFAULT, name.as_ptr());
            (!at.is_null()).then(|| std::mem::transmute::<*mut libc::c_void, Ask>(at))
        }
    });
    // SAFETY: `answer` is alive for the call and of the type the function asks for.
    ask.is_some_and(|ask| unsafe { ask(answer.as_ptr().cast()) } != 0)
}

#[cfg(not(all(target_os = "linux", feature = "desktop")))]
pub fn stays_built<R: Runtime>(_window: &WebviewWindow<R>, _home: &Url) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_ikenga_itself_is_here() {
        let home: Url = "http://localhost:47821/?window=a".parse().unwrap();
        let ways = [
            ("http://localhost:47821/", Way::Here),
            ("http://localhost:47821/settings?tab=x#y", Way::Here),
            ("about:blank", Way::Here),
            // Another port, name or scheme is someone else.
            ("http://localhost:47822/", Way::Browser),
            ("http://localhost/", Way::Browser),
            ("http://127.0.0.1:47821/", Way::Browser),
            ("https://localhost:47821/", Way::Browser),
            ("http://localhost:47821@e.example/", Way::Browser),
            ("http://localhost.e.example:47821/", Way::Browser),
            ("https://e.example/a?b=c", Way::Browser),
            ("mailto:a@e.example", Way::Browser),
            // A file someone looks at is not Ikenga, though it comes from the same place.
            ("http://localhost:47821/__viewer/token/a.html", Way::Nowhere),
            ("http://localhost:47821/x/../__viewer/token/a.html", Way::Nowhere),
            ("http://localhost:47821/__VIEWER/token/a.html", Way::Nowhere),
            ("blob:http://localhost:47821/0-0", Way::Nowhere),
            ("data:text/html,x", Way::Nowhere),
            ("file:///etc/passwd", Way::Nowhere),
            ("javascript:alert(1)", Way::Nowhere),
            ("about:srcdoc", Way::Nowhere),
            ("ftp://e.example/", Way::Nowhere),
            ("ms-settings:privacy", Way::Nowhere),
        ];
        for (to, expected) in ways {
            assert_eq!(way(&home, &to.parse().unwrap()), expected, "{to}");
        }
    }
}
