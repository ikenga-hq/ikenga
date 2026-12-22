//! Leaving the app. Every way out a person can take ends here first, so that
//! nothing that runs, and nothing unsaved, is lost without a question.
//!
//! The page asks the question: it knows the files and the names
//! (`src/shell/quit/`). This holds the door meanwhile, and doesn't depend on
//! the page: one that doesn't say within [`PAGE_ANSWERS`] that it is asking
//! gets a system box in its place, so a page that hangs keeps nobody in.
//!
//! What can't wait never comes here: a shutdown, a log-out and a signal end the
//! app as they always did. Neither does the Mac's Dock > Quit, which Tauri has
//! no way to stop.
//!
//! [`LastWords`] is the cleanup on the way out, once, whatever ends the app.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

/// How long the page has to say that it is asking.
const PAGE_ANSWERS: Duration = Duration::from_secs(2);

/// The id of the Mac menu's own Quit (`src/shell/native-menu.ts`). Handled
/// here, not in the page, so that ⌘Q works when the page doesn't.
pub const MENU_ID: &str = "ikenga-quit";

const ASK: &str = "quit://ask";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Door {
    Shut,
    /// The page was asked to ask, and may have said that it is.
    Page { seq: u64, heard: bool },
    /// The system box is up.
    Box,
    Open,
}

/// What to do about an attempt to leave.
#[derive(Debug, PartialEq, Eq)]
enum Act {
    Go,
    AskPage(u64),
    Nothing,
}

struct Gate {
    door: Door,
    seq: u64,
}

impl Gate {
    const fn new() -> Self {
        Self { door: Door::Shut, seq: 0 }
    }

    /// Someone wants out. With a question up already the page is asked again:
    /// it brings that question forward, or turns out to have hung since.
    fn attempt(&mut self) -> Act {
        match self.door {
            Door::Open => Act::Go,
            Door::Box => Act::Nothing,
            Door::Shut | Door::Page { .. } => {
                self.seq += 1;
                self.door = Door::Page { seq: self.seq, heard: false };
                Act::AskPage(self.seq)
            }
        }
    }

    fn heard(&mut self, seq: u64) {
        if self.door == (Door::Page { seq, heard: false }) {
            self.door = Door::Page { seq, heard: true };
        }
    }

    /// Time is up for `seq`. Whether to show the system box.
    fn silent(&mut self, seq: u64) -> bool {
        let silent = self.door == Door::Page { seq, heard: false };
        if silent {
            self.door = Door::Box;
        }
        silent
    }

    /// The person stays.
    fn stay(&mut self) {
        if self.door != Door::Open {
            self.door = Door::Shut;
        }
    }

    fn open(&mut self) {
        self.door = Door::Open;
    }
}

pub struct Quit(Mutex<Gate>);

impl Quit {
    pub fn new() -> Self {
        Self(Mutex::new(Gate::new()))
    }

    fn gate(&self) -> std::sync::MutexGuard<'_, Gate> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn is_open(&self) -> bool {
        self.gate().door == Door::Open
    }
}

/// A person wants to leave: the main window's close button, or the menu.
pub fn attempt(app: &AppHandle) {
    let act = app.state::<Quit>().gate().attempt();
    match act {
        Act::Go => app.exit(0),
        Act::Nothing => {}
        Act::AskPage(seq) => {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
            let _ = app.emit_to("main", ASK, seq);
            let app = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(PAGE_ANSWERS);
                if app.state::<Quit>().gate().silent(seq) {
                    ask_without_the_page(&app);
                }
            });
        }
    }
}

fn ask_without_the_page(app: &AppHandle) {
    let handle = app.clone();
    // `rfd` itself, not the dialog plugin over it: the plugin tells a closed
    // box as its second button, and one of the two quits.
    let shown = app.run_on_main_thread(move || {
        let answer = rfd::AsyncMessageDialog::new()
            .set_level(rfd::MessageLevel::Warning)
            .set_title("Quit Ikenga?")
            .set_description(
                "Ikenga can’t show what is still running or not saved.\n\n\
                 If you quit now, agents and commands that are running stop, and \
                 changes you haven’t saved may be lost.\n\n\
                 Quit anyway?",
            )
            .set_buttons(buttons())
            .show();
        std::thread::spawn(move || {
            if quits(&tauri::async_runtime::block_on(answer)) {
                leave(&handle, false);
            } else {
                handle.state::<Quit>().gate().stay();
            }
        });
    });
    if let Err(e) = shown {
        log::error!("[quit] could not ask: {e}");
        app.state::<Quit>().gate().stay();
    }
}

const QUIT: &str = "Quit anyway";

/// The one Return presses stays. Under GTK `rfd` tells a button with words of
/// ours and a closed box alike, but not Yes, No and a closed one.
fn buttons() -> rfd::MessageButtons {
    if cfg!(target_os = "linux") {
        rfd::MessageButtons::YesNo
    } else {
        rfd::MessageButtons::OkCancelCustom("Don’t quit".into(), QUIT.into())
    }
}

/// Only the button that says so quits: not Escape, nor closing the box.
fn quits(answer: &rfd::MessageDialogResult) -> bool {
    match answer {
        rfd::MessageDialogResult::Yes => true,
        rfd::MessageDialogResult::Custom(label) => label == QUIT,
        _ => false,
    }
}

fn leave(app: &AppHandle, restart: bool) {
    app.state::<Quit>().gate().open();
    if restart {
        app.request_restart();
    } else {
        app.exit(0);
    }
}

fn main_only(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err("Only the main window can quit Ikenga.".into())
    }
}

/// The page is asking.
#[tauri::command]
pub fn quit_heard(window: WebviewWindow, seq: u64) -> Result<(), String> {
    main_only(&window)?;
    window.state::<Quit>().gate().heard(seq);
    Ok(())
}

/// The person stays.
#[tauri::command]
pub fn quit_stay(window: WebviewWindow) -> Result<(), String> {
    main_only(&window)?;
    window.state::<Quit>().gate().stay();
    Ok(())
}

/// Leave now: the page has asked, or there was nothing to ask about.
#[tauri::command]
pub fn quit_go(window: WebviewWindow, restart: bool) -> Result<(), String> {
    main_only(&window)?;
    leave(window.app_handle(), restart);
    Ok(())
}

// ─── Scheduled work of packages ─────────────────────────────────────────────

/// Schedules of packages at work now. They run inside this process, and
/// nothing else knows that one is in progress.
static AT_WORK: Mutex<Option<HashMap<(String, String), usize>>> = Mutex::new(None);

fn with_work<T>(f: impl FnOnce(&mut HashMap<(String, String), usize>) -> T) -> T {
    let mut held = AT_WORK.lock().unwrap_or_else(|e| e.into_inner());
    f(held.get_or_insert_with(HashMap::new))
}

pub struct AtWork((String, String));

/// Say that a package's schedule runs, for as long as the answer is held.
pub fn at_work(pkg_id: &str, cron_id: &str) -> AtWork {
    let key = (pkg_id.to_string(), cron_id.to_string());
    with_work(|m| *m.entry(key.clone()).or_default() += 1);
    AtWork(key)
}

impl Drop for AtWork {
    fn drop(&mut self) {
        with_work(|m| {
            if let Some(n) = m.get_mut(&self.0) {
                *n -= 1;
                if *n == 0 {
                    m.remove(&self.0);
                }
            }
        });
    }
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct ScheduleAtWork {
    pub pkg_id: String,
    pub cron_id: String,
}

#[tauri::command]
pub fn quit_schedules() -> Vec<ScheduleAtWork> {
    with_work(|m| {
        m.keys()
            .map(|(pkg_id, cron_id)| ScheduleAtWork {
                pkg_id: pkg_id.clone(),
                cron_id: cron_id.clone(),
            })
            .collect()
    })
}

// ─── The way out ────────────────────────────────────────────────────────────

/// The cleanup before the process ends: once, whatever ends it.
///
/// It is also a resource of the app. The updater ends the process on Windows
/// by itself, without the app's own exit, and all it does before that is to
/// clear the resources (`AppHandle::cleanup_before_exit`).
pub struct LastWords {
    said: AtomicBool,
    say: Box<dyn Fn() + Send + Sync>,
}

impl LastWords {
    pub fn new(say: impl Fn() + Send + Sync + 'static) -> Arc<Self> {
        Arc::new(Self { said: AtomicBool::new(false), say: Box::new(say) })
    }

    pub fn say(self: &Arc<Self>) {
        if self.said.swap(true, Ordering::SeqCst) {
            return;
        }
        // On a thread of its own: it waits for async work, and may be called
        // from an async worker, where waiting isn't allowed.
        let me = self.clone();
        if std::thread::spawn(move || (me.say)()).join().is_err() {
            log::error!("[quit] the cleanup did not finish");
        }
    }
}

/// Says the last words when the app's resources are cleared.
struct OnClear(Arc<LastWords>);

impl tauri::Resource for OnClear {}

impl Drop for OnClear {
    fn drop(&mut self) {
        self.0.say();
    }
}

pub fn install_last_words(app: &AppHandle, words: Arc<LastWords>) {
    app.resources_table().add(OnClear(words.clone()));
    app.manage(words);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    fn asked(g: &mut Gate) -> u64 {
        match g.attempt() {
            Act::AskPage(seq) => seq,
            other => panic!("expected the page to be asked, got {other:?}"),
        }
    }

    #[test]
    fn nothing_leaves_until_the_person_says_so() {
        let mut g = Gate::new();
        let seq = asked(&mut g);
        g.heard(seq);
        assert!(!g.silent(seq), "a page that asks may take its time");
        assert_ne!(g.door, Door::Open);
        g.stay();
        assert_eq!(g.door, Door::Shut);
        asked(&mut g);
        g.open();
        assert_eq!(g.attempt(), Act::Go);
    }

    #[test]
    fn a_silent_page_gets_the_system_box_once() {
        let mut g = Gate::new();
        let seq = asked(&mut g);
        assert!(g.silent(seq));
        assert_eq!(g.attempt(), Act::Nothing, "one box at a time");
        assert!(!g.silent(seq));
        // It wakes up while the box is up: the box stays the one that counts.
        g.heard(seq);
        assert_eq!(g.door, Door::Box);
        g.stay();
        asked(&mut g);
    }

    #[test]
    fn closing_the_system_box_stays() {
        use rfd::MessageDialogResult as R;
        for other in [R::Cancel, R::Ok, R::No, R::Custom("Don’t quit".into())] {
            assert!(!quits(&other), "{other:?}");
        }
        assert!(quits(&R::Custom(QUIT.into())));
        assert!(quits(&R::Yes));
    }

    #[test]
    fn a_page_that_hangs_with_the_question_up_is_found_out() {
        let mut g = Gate::new();
        let first = asked(&mut g);
        g.heard(first);
        let second = asked(&mut g);
        g.heard(first);
        assert!(!g.silent(first), "the first one's time says nothing now");
        assert!(g.silent(second), "an old answer isn't one to this");
    }

    #[test]
    fn a_late_no_does_not_shut_an_open_door() {
        let mut g = Gate::new();
        g.open();
        g.stay();
        assert_eq!(g.attempt(), Act::Go);
    }

    #[test]
    fn a_schedule_is_at_work_while_any_run_of_it_is() {
        let mine = || {
            quit_schedules()
                .iter()
                .filter(|s| s.pkg_id == "com.test.quit")
                .count()
        };
        let a = at_work("com.test.quit", "nightly");
        let b = at_work("com.test.quit", "nightly");
        assert_eq!(mine(), 1);
        drop(a);
        assert_eq!(mine(), 1);
        drop(b);
        assert_eq!(mine(), 0);
    }

    fn counted() -> (Arc<LastWords>, Arc<AtomicUsize>) {
        let n = Arc::new(AtomicUsize::new(0));
        let count = n.clone();
        let words = LastWords::new(move || {
            // What the real one does: wait for async work.
            tauri::async_runtime::block_on(async {
                tokio::time::sleep(Duration::from_millis(5)).await
            });
            count.fetch_add(1, Ordering::SeqCst);
        });
        (words, n)
    }

    #[test]
    fn the_last_words_are_said_once_when_the_resources_go() {
        let (words, n) = counted();
        let mut table = tauri::ResourceTable::default();
        table.add(OnClear(words.clone()));
        drop(table);
        assert_eq!(n.load(Ordering::SeqCst), 1);
        words.say();
        assert_eq!(n.load(Ordering::SeqCst), 1);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_updater_may_clear_them_from_an_async_worker() {
        let (words, n) = counted();
        tokio::spawn(async move { drop(OnClear(words)) }).await.unwrap();
        assert_eq!(n.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn a_cleanup_that_fails_does_not_hold_anyone_up() {
        LastWords::new(|| panic!("no disk")).say();
    }
}
