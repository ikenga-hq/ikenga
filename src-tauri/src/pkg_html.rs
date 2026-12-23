//! Pure HTML rewrites for serving a pkg's iframe entry document.
//!
//! Headless core (no `tauri`, no `AppHandle`) so BOTH surfaces that hand a pkg
//! document to an iframe share one implementation:
//!
//! * desktop — `crate::pkg_content::PkgContentServer::mint_html`, which puts
//!   the result in an `<iframe srcdoc>` because WebKitGTK on Linux refuses
//!   subresource fetches from `about:srcdoc` documents targeting
//!   `http://127.0.0.1:*` (Tauri #12767 territory).
//! * headless daemon — `crate::server::pkg_static::PkgStaticService::mint_html`,
//!   which inlines for a completely different reason: `/pkgs/:id/*` lives
//!   inside the daemon's auth layer, and a browser attaches neither an
//!   `Authorization` header nor `?token=` to an iframe's *relative subresource*
//!   fetches. An inlined bundle issues no subresource fetch, so there is
//!   nothing to authenticate.
//!
//! Same code, two motivations — which is exactly why it lives here rather than
//! being copied. Lifted verbatim out of `pkg_content/mod.rs` (the
//! `crate::path_allow` shape), with two deliberate changes: the two failed-
//! inline warnings moved from `log::warn!` to `tracing::warn!` (the `log::`
//! macros are silently dropped in this crate, so on desktop those lines were
//! never reaching anyone), and their prefix went from `[pkg_content]` to
//! `[pkg_html]` because both surfaces emit them now.
//!
//! What did NOT move, and why: `absolutize_relative_urls` (and its
//! `next_skip_block` / `absolutize_chunk` helpers) stayed in `pkg_content`.
//! That one really is a WebKitGTK workaround — it exists because WebKit
//! ignores `<base href>` in `srcdoc` documents. Every browser the daemon
//! talks to honours `<base>`, so porting it would have been carrying a
//! workaround into a place that does not have the bug.

use std::path::Path;

use anyhow::{anyhow, Context, Result};

/// Replace relative `<script src="…">` and `<link rel="stylesheet" href="…">`
/// tags with their on-disk contents inlined as `<script>` / `<style>`.
///
/// Why: WebKitGTK on Linux refuses to issue subresource fetches from
/// `about:srcdoc` iframes targeting `http://127.0.0.1:*` (Tauri #12767
/// territory). `<base href>` and absolutized URLs both fail. Inlining is
/// the only reliable path. Dynamic imports inside the bundle still go
/// through the axum server (those URLs survive `absolutize_relative_urls`).
///
/// Pure string transform — we don't parse HTML. Only acts on tags whose
/// `src` / `href` value is a relative path (no scheme, no leading `/`).
/// Relative paths resolve against `resource_base` (the served HTML file's own
/// directory); `dist_root` is the traversal boundary — a resolved subresource
/// that escapes it (e.g. via `../`) is rejected. For a top-level
/// `dist/index.html` the two are the same directory.
pub(crate) fn inline_subresources(html: &str, resource_base: &Path, dist_root: &Path) -> String {
    let mut out = String::with_capacity(html.len());
    let mut cursor = 0;
    while cursor < html.len() {
        let rest = &html[cursor..];
        let s_idx = find_case_insensitive(rest, "<script");
        let l_idx = find_case_insensitive(rest, "<link");
        let (tag_rel, is_script) = match (s_idx, l_idx) {
            (Some(s), Some(l)) => {
                if s <= l {
                    (s, true)
                } else {
                    (l, false)
                }
            }
            (Some(s), None) => (s, true),
            (None, Some(l)) => (l, false),
            (None, None) => {
                out.push_str(rest);
                break;
            }
        };
        let tag_start = cursor + tag_rel;
        out.push_str(&html[cursor..tag_start]);
        // Find end of opening tag.
        let open_end_rel = match html[tag_start..].find('>') {
            Some(p) => p + 1,
            None => {
                out.push_str(&html[tag_start..]);
                break;
            }
        };
        let open_end = tag_start + open_end_rel;
        let open_tag = &html[tag_start..open_end];

        if is_script {
            if let Some(src) = extract_attr(open_tag, "src") {
                if is_relative_url(&src) {
                    let close_search = &html[open_end..];
                    if let Some(close_rel) = find_case_insensitive(close_search, "</script>") {
                        let close_end = open_end + close_rel + "</script>".len();
                        match read_subresource(resource_base, dist_root, &src) {
                            Ok(content) => {
                                let lower = open_tag.to_ascii_lowercase();
                                let is_module = lower.contains("type=\"module\"")
                                    || lower.contains("type='module'");
                                if is_module {
                                    out.push_str("<script type=\"module\">");
                                } else {
                                    out.push_str("<script>");
                                }
                                // Avoid breaking out of the script context if
                                // the bundle contains a literal `</script>`.
                                out.push_str(&content.replace("</script", "<\\/script"));
                                out.push_str("</script>");
                                cursor = close_end;
                                continue;
                            }
                            Err(e) => {
                                tracing::warn!("[pkg_html] inline script {src} failed: {e}");
                            }
                        }
                    }
                }
            }
            out.push_str(open_tag);
            cursor = open_end;
        } else {
            // <link>
            let lower = open_tag.to_ascii_lowercase();
            let is_stylesheet = lower.contains("rel=\"stylesheet\"")
                || lower.contains("rel='stylesheet'")
                || lower.contains("rel=stylesheet");
            if is_stylesheet {
                if let Some(href) = extract_attr(open_tag, "href") {
                    if is_relative_url(&href) {
                        match read_subresource(resource_base, dist_root, &href) {
                            Ok(content) => {
                                out.push_str("<style>");
                                out.push_str(&content.replace("</style", "<\\/style"));
                                out.push_str("</style>");
                                cursor = open_end;
                                continue;
                            }
                            Err(e) => {
                                tracing::warn!("[pkg_html] inline stylesheet {href} failed: {e}");
                            }
                        }
                    }
                }
            }
            out.push_str(open_tag);
            cursor = open_end;
        }
    }
    out
}

fn extract_attr(tag: &str, name: &str) -> Option<String> {
    let lower = tag.to_ascii_lowercase();
    let needles = [
        (format!("{}=\"", name.to_ascii_lowercase()), '"'),
        (format!("{}='", name.to_ascii_lowercase()), '\''),
    ];
    for (needle, quote) in &needles {
        if let Some(p) = lower.find(needle) {
            // Make sure we matched on a word boundary (preceded by space, tab,
            // newline, or `<` for the opener case — but `<name=` doesn't
            // happen for real attributes, so just check the preceding char).
            if p > 0 {
                let prev = tag.as_bytes()[p - 1];
                if !(prev == b' ' || prev == b'\t' || prev == b'\n' || prev == b'\r') {
                    continue;
                }
            }
            let val_start = p + needle.len();
            let rest = &tag[val_start..];
            if let Some(end) = rest.find(*quote) {
                return Some(rest[..end].to_string());
            }
        }
    }
    None
}

fn is_relative_url(url: &str) -> bool {
    !(url.is_empty()
        || url.starts_with('/')
        || url.starts_with('#')
        || url.starts_with("http://")
        || url.starts_with("https://")
        || url.starts_with("data:")
        || url.starts_with("blob:")
        || url.starts_with("about:")
        || url.starts_with("mailto:")
        || url.starts_with("javascript:"))
}

fn read_subresource(resource_base: &Path, dist_root: &Path, url: &str) -> Result<String> {
    // Strip query string + fragment. Vite emits hashed filenames so we don't
    // expect either, but be defensive.
    let bare = url.split(['?', '#']).next().unwrap_or(url);
    // Resolve relative to the served HTML file's own directory. `./assets/x.js`
    // in `dist/sub/index.html` lives at `dist/sub/assets/x.js`. Strip a leading
    // `./` / `/`, but leave `../` intact so `Path::join` climbs correctly.
    let trimmed = bare.trim_start_matches("./").trim_start_matches('/');
    let abs = resource_base.join(trimmed);
    let canon = abs
        .canonicalize()
        .with_context(|| format!("canonicalize {}", abs.display()))?;
    // Traversal guard stays anchored at `dist_root`: a `../` may climb out of
    // `resource_base` but must never escape the pkg's dist root.
    if !canon.starts_with(dist_root) {
        return Err(anyhow!("subresource `{url}` resolves outside dist_root"));
    }
    std::fs::read_to_string(&canon).with_context(|| format!("read {}", canon.display()))
}

/// Inject a `<base href="<base_url>">` into the HTML's `<head>` so relative
/// subresource loads (`./app.js`, `styles.css`) resolve against the per-token
/// pkg-content URL. Pure-string transform: we don't parse HTML. If `<head>`
/// is missing we prepend a synthetic head (rare for real packages but the
/// no-script smoke fixtures relied on it).
pub(crate) fn inject_base_href(html: &str, base_url: &str) -> String {
    let tag = format!("<base href=\"{}\">", base_url);
    if let Some(idx) = find_case_insensitive(html, "<head>") {
        let insert_at = idx + "<head>".len();
        let mut out = String::with_capacity(html.len() + tag.len());
        out.push_str(&html[..insert_at]);
        out.push_str(&tag);
        out.push_str(&html[insert_at..]);
        out
    } else if let Some(idx) = find_case_insensitive(html, "<html") {
        // No <head>: insert one right after <html ...> (closing >).
        let after_html = html[idx..]
            .find('>')
            .map(|p| idx + p + 1)
            .unwrap_or(html.len());
        let mut out = String::with_capacity(html.len() + tag.len() + 16);
        out.push_str(&html[..after_html]);
        out.push_str("<head>");
        out.push_str(&tag);
        out.push_str("</head>");
        out.push_str(&html[after_html..]);
        out
    } else {
        // Headless fragment — prepend tag.
        format!("{}{}", tag, html)
    }
}

pub(crate) fn find_case_insensitive(haystack: &str, needle: &str) -> Option<usize> {
    let lower = haystack.to_ascii_lowercase();
    lower.find(&needle.to_ascii_lowercase())
}

/// The iyke iframe bridge, bundled from `src/lib/iyke/iframe-bridge.entry.ts`
/// (`bun run iyke:bundle`). Injected into every package page so the shell's
/// iyke DOM / console / network / keyboard tools reach package content over
/// postMessage. Package pages have an opaque origin (the sandbox withholds
/// `allow-same-origin`), so the shell can no longer read their `contentDocument`
/// directly; this bridge is how those surfaces keep working. It only ever reads
/// its own document and posts to `window.parent`, so it is origin-independent.
const IYKE_BRIDGE_JS: &str = include_str!("../resources/iyke-iframe-bridge.js");

/// The package-frame screenshot responder, bundled from
/// `src/lib/pkg/frame-capture.entry.ts` (`bun run pkg:capture:bundle`). A
/// package page has an opaque origin, so the shell's DOM-to-PNG screenshot path
/// cannot walk into it and drops it from the clone (a blank pane). This lets the
/// frame render itself and answer the same `capture` protocol artifact frames
/// use, so the host stands the rendering in for the frame. Package pages only —
/// viewer-served frames already carry the artifact bridge's own responder, so it
/// is NOT part of the iyke bundle (which both surfaces share).
const PKG_CAPTURE_JS: &str = include_str!("../resources/pkg-capture-responder.js");

/// Host shim injected ahead of the package bundle. It carries no package logic:
/// it mirrors the shell's theme onto the package document, announces readiness
/// so the shell can connect the AppBridge without reading `contentDocument`,
/// reports user input so the idle lock still sees activity inside the pane, and
/// forwards CSP violations. Every message it accepts is checked by source
/// window (`e.source === window.parent`), never by origin — the package frame's
/// origin is `"null"`. It writes only to its own `documentElement` and posts
/// only to `window.parent`.
const HOST_SHIM_JS: &str = r#"<script>(function(){
var APPEARANCE=['data-theme','data-mode','data-density','data-workspace','data-tint-strength'];
function applyTheme(a){if(!a)return;var r=document.documentElement;for(var i=0;i<APPEARANCE.length;i++){var k=APPEARANCE[i];if(a[k]!=null)r.setAttribute(k,a[k]);}}
function ready(){try{window.parent.postMessage({__ikenga_pkg:'ready'},'*');}catch(e){}}
// External links: the sandbox withholds allow-popups, and the opaque origin
// means a package cannot reach window.parent to ask the host directly, so
// window.open() silently does nothing. Forward the URL to the host, which
// validates it (http/https/mailto only) and opens it. Returns null like a
// blocked popup so callers that check the handle degrade the same way.
try{window.open=function(u){try{window.parent.postMessage({__ikenga_pkg:'openlink',url:String(u==null?'':u)},'*');}catch(e){}return null;};}catch(e){}
// Ordinary links too: a plain <a href> would navigate the package's own page to
// an outside site (carrying the URL there), and <a target="_blank"> silently
// does nothing (no allow-popups). Catch a click on a link leaving the package's
// origin and forward it to the host, which opens it in the browser (on the
// first click; the host rate-limits so a page can't open a burst by itself).
// Same-origin / in-page links are left alone, so the package's own pages and
// anchors work. Capturing,
// so it runs before the page's own handlers. This sees links in the package's
// OWN document (including HTML it injects); a nested iframe a package builds is
// a separate document and is not covered here.
try{document.addEventListener('click',function(e){
  if(e.defaultPrevented||e.button!==0||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;
  var t=e.target;var a=t&&t.closest?t.closest('a[href]'):null;if(!a)return;
  var href=a.getAttribute('href');if(!href)return;
  var u;try{u=new URL(href,document.baseURI);}catch(_){return;}
  // The frame is opaque, so location.origin is "null"; compare against the base
  // URL's origin (the package's own content server) instead, so same-folder
  // relative links stay in the frame and only links to another origin are sent.
  var base;try{base=new URL(document.baseURI);}catch(_){base=null;}
  if(base&&u.origin===base.origin)return;
  e.preventDefault();
  try{window.parent.postMessage({__ikenga_pkg:'openlink',url:u.href},'*');}catch(_){}
},true);}catch(e){}
// Copying. navigator.clipboard.writeText is blocked in an opaque frame, so a
// "Copy" button would fail. Do it the older way, which works there and only
// during a click or a key press. Reading the clipboard stays unavailable.
try{Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:function(t){
  var a=document.activeElement,x=document.createElement('textarea'),ok=false;
  x.value=String(t);x.setAttribute('readonly','');x.style.cssText='position:fixed;top:0;left:0;opacity:0';
  (document.body||document.documentElement).appendChild(x);x.select();
  try{ok=document.execCommand('copy');}catch(e){}
  x.remove();try{if(a&&a.focus)a.focus({preventScroll:true});}catch(e){}
  return ok?Promise.resolve():Promise.reject(new DOMException('Copying was not allowed','NotAllowedError'));
}}});}catch(e){}
// Synthetic localStorage. The opaque frame's own localStorage throws, so we
// install a Storage-shaped object seeded synchronously (before the page's code
// runs) from the host-backed per-package store, whose writes post back to the
// host to persist. A package only ever sees its own keys. setItem enforces a
// per-package budget like a browser's and throws a QuotaExceededError like the
// real API when over it. A write in one pane is
// pushed to the host, which relays it to the package's other panes; those apply
// it without re-broadcasting and fire a `storage` event, matching real
// cross-tab behaviour. sessionStorage is an in-memory stand-in (session scope
// is ephemeral by definition).
var MAXT=5242880;
function makeStore(seed,persist){
  var m=new Map(), total=0, proxy;
  function sz(k,v){return k.length+v.length;}
  if(seed){for(var sk in seed){if(Object.prototype.hasOwnProperty.call(seed,sk)){var sv=String(seed[sk]);m.set(String(sk),sv);total+=sz(String(sk),sv);}}}
  function post(op,key,value){if(!persist)return;try{window.parent.postMessage({__ikenga_pkg_storage:{op:op,key:key,value:value}},'*');}catch(e){}}
  function fire(key,oldValue,newValue){try{window.dispatchEvent(new StorageEvent('storage',{key:key,oldValue:oldValue,newValue:newValue,storageArea:proxy}));}catch(e){}}
  function setLocal(k,v){k=String(k);v=String(v);var had=m.has(k),old=had?m.get(k):null,delta=sz(k,v)-(had?sz(k,old):0);
    if(total+delta>MAXT){throw new DOMException('package storage quota exceeded','QuotaExceededError');}
    m.set(k,v);total+=delta;return old;}
  function rmLocal(k){k=String(k);if(!m.has(k))return null;var old=m.get(k);total-=sz(k,old);m.delete(k);return old;}
  var api={getItem:function(k){k=String(k);return m.has(k)?m.get(k):null;},
    setItem:function(k,v){setLocal(k,v);post('set',String(k),String(v));},
    removeItem:function(k){rmLocal(k);post('remove',String(k));},
    clear:function(){m.clear();total=0;post('clear');},
    key:function(i){var a=Array.from(m.keys());return a[i]!=null?a[i]:null;},
    // Apply a write relayed from another pane of this package; never re-posts.
    __applySync:function(op,key,value){if(op==='set'){var old;try{old=setLocal(key,value);}catch(e){return;}fire(String(key),old,String(value));}else if(op==='remove'){var old2=rmLocal(key);fire(String(key),old2,null);}else if(op==='clear'){m.clear();total=0;fire(null,null,null);}}};
  Object.defineProperty(api,'length',{configurable:true,get:function(){return m.size;}});
  proxy=new Proxy(api,{get:function(t,p){if(p in t)return t[p];if(typeof p==='string'&&m.has(p))return m.get(p);return undefined;},
    set:function(t,p,v){if(p in t){try{t[p]=v;}catch(e){}return true;}api.setItem(p,v);return true;},
    has:function(t,p){return (p in t)||m.has(String(p));},
    deleteProperty:function(t,p){api.removeItem(p);return true;},
    ownKeys:function(){return Array.from(m.keys());},
    getOwnPropertyDescriptor:function(t,p){if(m.has(String(p)))return {enumerable:true,configurable:true,value:m.get(String(p))};return undefined;}});
  return proxy;
}
try{Object.defineProperty(window,'localStorage',{configurable:true,value:makeStore(window.__ikengaPkgStorageSeed,true)});}catch(e){}
try{Object.defineProperty(window,'sessionStorage',{configurable:true,value:makeStore(null,false)});}catch(e){}
try{delete window.__ikengaPkgStorageSeed;}catch(e){}
window.addEventListener('message',function(e){if(e.source!==window.parent)return;var d=e.data;if(!d||typeof d!=='object')return;if(d.__ikenga_pkg_theme)applyTheme(d.__ikenga_pkg_theme);else if(d.__ikenga_host==='probe')ready();else if(d.__ikenga_pkg_storage_sync){var s=d.__ikenga_pkg_storage_sync;try{window.localStorage.__applySync(s.op,s.key,s.value);}catch(_){}}},false);
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',ready);else ready();
window.addEventListener('load',ready);
var last=0;function act(){var n=Date.now();if(n-last<1000)return;last=n;try{window.parent.postMessage({__ikenga_pkg:'activity'},'*');}catch(e){}}
['pointerdown','keydown','wheel','pointermove'].forEach(function(t){window.addEventListener(t,act,{capture:true,passive:true});});
window.addEventListener('securitypolicyviolation',function(e){try{window.parent.postMessage({__ikenga_pkg:'csp',violatedDirective:e.violatedDirective||'',blockedURI:e.blockedURI||'',disposition:e.disposition||''},'*');}catch(_){}} ,true);
})();</script>"#;

/// Inject the storage seed, the host shim and the iyke bridge as the first
/// elements inside `<head>`, ahead of the package's own inlined bundle so the
/// synthetic `localStorage` is seeded and the theme/readiness wiring is in
/// place before the package script runs. `storage_seed` is a JSON object
/// literal (`{}` when empty) of the package's stored keys; `<` is escaped so a
/// value can never close the `<script>`. Mirrors `inject_error_capture`'s
/// placement.
pub(crate) fn inject_host_bridges(html: &str, storage_seed: &str) -> String {
    // The seed is a JSON literal built from stored values someone else may have
    // written, embedded in an inline <script>. Escape the characters that could
    // end the script or the comment, or break the JS string: `<` (…</script>,
    // <!--), `>` (…-->), `&`, and the U+2028/U+2029 line separators (valid in
    // JSON strings but line terminators in JS). The values survive intact —
    // these become \uXXXX escapes, which JSON.parse / the JS engine read back
    // identically.
    let safe_seed = storage_seed
        .replace('<', "\\u003c")
        .replace('>', "\\u003e")
        .replace('&', "\\u0026")
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029");
    let seed_script = format!("<script>window.__ikengaPkgStorageSeed={safe_seed};</script>");
    let payload = format!(
        "{seed_script}{HOST_SHIM_JS}<script type=\"module\">{IYKE_BRIDGE_JS}</script><script type=\"module\">{PKG_CAPTURE_JS}</script>"
    );
    if let Some(idx) = find_case_insensitive(html, "<head>") {
        let insert_at = idx + "<head>".len();
        let mut out = String::with_capacity(html.len() + payload.len());
        out.push_str(&html[..insert_at]);
        out.push_str(&payload);
        out.push_str(&html[insert_at..]);
        out
    } else {
        format!("{payload}{html}")
    }
}

#[cfg(test)]
mod inject_tests {
    use super::*;

    const DOC: &str = "<!doctype html><html><head></head><body></body></html>";

    #[test]
    fn injects_storage_seed_shim_iyke_and_capture_responder() {
        let out = inject_host_bridges(DOC, "{}");
        // Seed first, then the host shim, then the two module bundles.
        assert!(out.contains("window.__ikengaPkgStorageSeed={}"));
        assert!(out.contains("APPEARANCE")); // the host shim body
                                             // The package screenshot responder bundle is injected (opaque frames can't
                                             // be walked by the shell's DOM-to-PNG path; they render themselves).
        assert!(out.contains("__ikengaPkgCaptureMounted"));
        // Injected right after the opening <head> tag, seed first (don't compare
        // against a `<body>` search — the responder bundle's own code contains
        // `<body`-like substrings).
        assert!(out.contains("<head><script>window.__ikengaPkgStorageSeed={}"));
        // The whole injected payload sits before the document's real </head>.
        assert!(out.find("__ikengaPkgCaptureMounted").unwrap() < out.rfind("</head>").unwrap());
    }

    #[test]
    fn redefines_window_open_to_forward_external_links() {
        // The sandbox has no allow-popups and the opaque origin blocks
        // window.parent, so window.open is shimmed to post the URL to the host.
        let out = inject_host_bridges(DOC, "{}");
        assert!(out.contains("window.open=function"));
        assert!(out.contains("__ikenga_pkg:'openlink'"));
    }

    #[test]
    fn gives_the_page_a_copy_that_works_in_an_opaque_frame() {
        let out = inject_host_bridges(DOC, "{}");
        assert!(out.contains("defineProperty(navigator,'clipboard'"));
        assert!(out.contains("execCommand('copy')"));
    }

    #[test]
    fn escapes_angle_brackets_in_the_seed_so_a_value_cannot_close_the_script() {
        let hostile = r#"{"k":"</script><script>alert(1)</script>"}"#;
        let out = inject_host_bridges(DOC, hostile);
        assert!(!out.contains("</script><script>alert(1)"));
        assert!(out.contains("\\u003c/script\\u003e"));
    }
}
