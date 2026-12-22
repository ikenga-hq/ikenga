//! The Mac's Dock > Quit, and whatever else asks the app to end through macOS
//! (`terminate:`). Tauri has no word for it: tao's app delegate only hears that
//! the app *will* end. This gives that delegate the method macOS asks first,
//! `applicationShouldTerminate:`.
//!
//! A log-out, a restart and a shutdown ask in the same way, and must not wait
//! for a question. They name themselves in the event that brings them; those
//! are let through.

use std::sync::OnceLock;

use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
use objc2::{class, ffi, msg_send, sel};
use tauri::{AppHandle, Manager};

use crate::quit::{self, Quit};

/// `NSApplicationTerminateReply`.
const CANCEL: usize = 0;
const NOW: usize = 1;

/// `kAEQuitReason`, `'why?'`.
const QUIT_REASON: u32 = u32::from_be_bytes(*b"why?");

static APP: OnceLock<AppHandle> = OnceLock::new();

type ShouldTerminate = unsafe extern "C" fn(*mut AnyObject, Sel, *mut AnyObject) -> usize;

/// Ask here too from now on. On the main thread, once the app has its
/// delegate. `false`: nothing was changed, and Dock > Quit ends the app at
/// once, as it did.
pub fn install(app: &AppHandle) -> bool {
    if APP.set(app.clone()).is_err() {
        return false;
    }
    unsafe {
        let ns_app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
        if ns_app.is_null() {
            return false;
        }
        let delegate: *mut AnyObject = msg_send![ns_app, delegate];
        if delegate.is_null() {
            return false;
        }
        let class: *const AnyClass = ffi::object_getClass(delegate.cast()).cast();
        let imp = std::mem::transmute::<ShouldTerminate, Imp>(should_terminate);
        // Refused when the class has one already: tao may bring its own.
        let added = ffi::class_addMethod(
            class.cast_mut().cast(),
            sel!(applicationShouldTerminate:).as_ptr(),
            Some(imp),
            c"Q@:@".as_ptr(),
        );
        if !objc2::runtime::Bool::from_raw(added).as_bool() {
            return false;
        }
        // AppKit notes which of these a delegate answers when it is set.
        let _: () = msg_send![ns_app, setDelegate: delegate];
    }
    true
}

unsafe extern "C" fn should_terminate(
    _this: *mut AnyObject,
    _cmd: Sel,
    _sender: *mut AnyObject,
) -> usize {
    // Nothing may unwind into AppKit. If this fails, the app ends as it did.
    std::panic::catch_unwind(|| {
        let Some(app) = APP.get() else { return NOW };
        if app.state::<Quit>().is_open() || system_is_ending() {
            return NOW;
        }
        quit::attempt(app);
        CANCEL
    })
    .unwrap_or(NOW)
}

/// Whether what asks is a log-out, a restart or a shutdown.
fn system_is_ending() -> bool {
    unsafe {
        let manager: *mut AnyObject =
            msg_send![class!(NSAppleEventManager), sharedAppleEventManager];
        if manager.is_null() {
            return false;
        }
        let event: *mut AnyObject = msg_send![manager, currentAppleEvent];
        if event.is_null() {
            return false;
        }
        let reason: *mut AnyObject = msg_send![event, attributeDescriptorForKeyword: QUIT_REASON];
        !reason.is_null()
    }
}
