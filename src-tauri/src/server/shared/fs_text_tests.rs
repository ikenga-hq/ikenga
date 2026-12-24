use super::*;

fn put(dir: &Path, name: &str, bytes: impl AsRef<[u8]>) {
    let path = dir.join(name);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, bytes).unwrap();
}

fn ask(dir: &Path, text: &str) -> Query {
    Query {
        roots: vec![dir.to_string_lossy().into_owned()],
        text: text.into(),
        show_hidden: false,
        show_ignored: false,
    }
}

fn anywhere(raw: &str) -> Result<PathBuf, String> {
    Path::new(raw).canonicalize().map_err(|e| e.to_string())
}

async fn find(q: Query) -> TextSearchResult {
    let s = Searches::default();
    s.run(Who::Owner, q, anywhere, |_| true, |_| false).await.unwrap()
}

/// `name:line:before[hit]after`
fn told(dir: &Path, r: &TextSearchResult) -> Vec<String> {
    let dir = dir.canonicalize().unwrap();
    r.files
        .iter()
        .flat_map(|f| {
            let name = Path::new(&f.path).strip_prefix(&dir).unwrap().to_string_lossy();
            let name = name.replace('\\', "/");
            f.lines
                .iter()
                .map(move |l| format!("{name}:{}:{}[{}]{}", l.n, l.before, l.hit, l.after))
        })
        .collect()
}

#[tokio::test]
async fn finds_lines_nearest_first_in_any_case_and_no_patterns() {
    let d = tempfile::tempdir().unwrap();
    put(d.path(), "src/deep/z.ts", "remainder\n");
    put(d.path(), "b.ts", "one\r\n\tby Remainder(raw) remainder\r\nREMAINDER");
    put(d.path(), "a.ts", "a.b\naxb\n");
    let r = find(ask(d.path(), "remainder")).await;
    assert_eq!(
        told(d.path(), &r),
        [
            "b.ts:2:by [Remainder](raw) remainder",
            "b.ts:3:[REMAINDER]",
            "src/deep/z.ts:1:[remainder]"
        ]
    );
    assert_eq!((r.stopped, r.skipped), (None, Skipped::default()));
    assert_eq!(told(d.path(), &find(ask(d.path(), "a.b")).await), ["a.ts:1:[a.b]"]);
}

#[tokio::test]
async fn reads_utf8_and_utf16_that_says_so_and_counts_the_rest() {
    let d = tempfile::tempdir().unwrap();
    let wide = |bom: u16, to: fn(u16) -> [u8; 2]| {
        let text = "é1\nfind é";
        std::iter::once(bom).chain(text.encode_utf16()).flat_map(to).collect::<Vec<u8>>()
    };
    put(d.path(), "a-bom8.txt", b"\xef\xbb\xbffind \xc3\xa9");
    put(d.path(), "b-le.txt", wide(0xfeff, u16::to_le_bytes));
    put(d.path(), "c-be.txt", wide(0xfeff, u16::to_be_bytes));
    put(d.path(), "d-no-bom16.txt", "find é".encode_utf16().flat_map(u16::to_le_bytes).collect::<Vec<u8>>());
    put(d.path(), "e-latin1.txt", b"find \xe9");
    put(d.path(), "f.bin", b"find\0");
    // Written as two letters, as on a Mac.
    put(d.path(), "g-two.txt", "find e\u{301}");
    let r = find(ask(d.path(), "find")).await;
    assert_eq!(
        told(d.path(), &r),
        [
            "a-bom8.txt:1:[find] é",
            "b-le.txt:2:[find] é",
            "c-be.txt:2:[find] é",
            "e-latin1.txt:1:[find] \u{fffd}",
            "g-two.txt:1:[find] e\u{301}"
        ]
    );
    assert_eq!(r.skipped.binary, 2);
    for way in ["FIND É", "find e\u{301}"] {
        assert_eq!(find(ask(d.path(), way)).await.files.len(), 4, "{way}");
    }
}

#[tokio::test]
async fn leaves_out_what_the_sidebar_does_and_git_always() {
    let d = tempfile::tempdir().unwrap();
    for name in [
        "a.txt", ".env", "node_modules/x/i.js", ".git/config", ".GIT/config", "sub/.git",
        "git~1/config", ".gitignore",
    ] {
        put(d.path(), name, "token");
    }
    assert_eq!(told(d.path(), &find(ask(d.path(), "token")).await), ["a.txt:1:[token]"]);
    let all = Query { show_hidden: true, show_ignored: true, ..ask(d.path(), "token") };
    assert_eq!(
        told(d.path(), &find(all).await),
        [
            ".env:1:[token]",
            ".gitignore:1:[token]",
            "a.txt:1:[token]",
            "node_modules/x/i.js:1:[token]"
        ]
    );
    let s = Searches::default();
    for inside in [".git", "a.txt", "nowhere"] {
        let q = ask(&d.path().join(inside), "token");
        let r = s.run(Who::Owner, q, anywhere, |_| true, |_| false).await;
        assert!(r.is_err(), "{inside}");
    }
}

#[tokio::test]
async fn one_folder_that_cant_be_opened_doesnt_hide_the_others() {
    let d = tempfile::tempdir().unwrap();
    put(d.path(), "a.txt", "x");
    let mut q = ask(d.path(), "x");
    q.roots.insert(0, "/no/such/folder".into());
    let r = find(q).await;
    assert_eq!((r.files.len(), r.unopened), (1, vec!["/no/such/folder".to_string()]));
}

#[cfg(unix)]
#[tokio::test]
async fn follows_no_link_and_waits_for_no_pipe() {
    let d = tempfile::tempdir().unwrap();
    let out = tempfile::tempdir().unwrap();
    put(out.path(), "secret.txt", "token");
    put(d.path(), "a.txt", "token");
    std::os::unix::fs::symlink(out.path(), d.path().join("dir")).unwrap();
    std::os::unix::fs::symlink(out.path().join("secret.txt"), d.path().join("file")).unwrap();
    let pipe = std::ffi::CString::new(d.path().join("pipe").to_str().unwrap()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(pipe.as_ptr(), 0o600) }, 0);
    assert_eq!(told(d.path(), &find(ask(d.path(), "token")).await), ["a.txt:1:[token]"]);
}

#[tokio::test]
async fn is_bounded_in_files_and_lines_and_says_so() {
    let d = tempfile::tempdir().unwrap();
    put(d.path(), "big.txt", "x".repeat(FILE_BYTES as usize + 1));
    put(d.path(), "just.txt", format!("{}y", " ".repeat(FILE_BYTES as usize - 1)));
    let r = find(ask(d.path(), "y")).await;
    assert_eq!((r.files.len(), r.skipped.big), (1, 1));

    let d = tempfile::tempdir().unwrap();
    for i in 0..60 {
        put(d.path(), &format!("{i:02}.txt"), "hit\n".repeat(21));
    }
    let r = find(ask(d.path(), "hit")).await;
    assert_eq!(r.files.len(), LINES / FILE_LINES);
    assert!(r.files.iter().all(|f| f.lines.len() == FILE_LINES && f.more));
    assert_eq!(r.stopped, Some(Stopped::Lines));

    // Exactly as many as fit isn't more.
    let d = tempfile::tempdir().unwrap();
    put(d.path(), "a.txt", "hit\n".repeat(FILE_LINES));
    assert!(!find(ask(d.path(), "hit")).await.files[0].more);
}

#[test]
fn cuts_a_line_between_letters_and_keeps_the_match() {
    let family = "👩‍👩‍👧";
    let line = format!("{}HIT{}", family.repeat(300), "e\u{301}".repeat(300));
    let start = family.len() * 300;
    let l = cut(1, &line, start, start + 3);
    assert_eq!(l.hit, "HIT");
    let before = l.before.strip_prefix('…').unwrap();
    let after = l.after.strip_suffix('…').unwrap();
    assert_eq!(before.len() % family.len(), 0);
    assert!(before.starts_with(family) && after.ends_with("e\u{301}"));
    assert_eq!(before.graphemes(true).count() + 3 + after.graphemes(true).count(), LINE_CHARS);

    let short = cut(1, "    a HIT b  ", 6, 9);
    assert_eq!((short.before.as_str(), short.after.as_str()), ("a ", " b"));
    let end = format!("{}HIT", "a".repeat(500));
    let l = cut(1, &end, 500, 503);
    assert_eq!((l.before.chars().count(), l.after.as_str()), (LINE_CHARS - 3 + 1, ""));
}

/// A `may_read` that takes as long as a slow drive would.
fn slow(ms: u64) -> impl Fn(&Path) -> bool + Send + 'static {
    move |_| {
        std::thread::sleep(Duration::from_millis(ms));
        true
    }
}

#[tokio::test]
async fn stops_at_the_clock_with_what_it_has() {
    let d = tempfile::tempdir().unwrap();
    for i in 0..200 {
        put(d.path(), &format!("{i:03}.txt"), "hit");
    }
    let s = Searches::default();
    let began = Instant::now();
    let time = Duration::from_millis(300);
    let r = s
        .run_within(time, Who::Owner, ask(d.path(), "hit"), anywhere, slow(20), |_| false)
        .await
        .unwrap();
    assert_eq!(r.stopped, Some(Stopped::Time));
    assert!(!r.files.is_empty() && r.files.len() < 200);
    assert!(began.elapsed() < time + HANGS + Duration::from_secs(2));
}

#[tokio::test]
async fn answers_though_a_read_hangs_and_lets_no_second_one_hang_beside_it() {
    let d = tempfile::tempdir().unwrap();
    put(d.path(), "a.txt", "hit");
    put(d.path(), "b.txt", "hit");
    let s = Searches::default();
    let (go, hangs) = std::sync::mpsc::channel::<()>();
    let hangs = Mutex::new(hangs);
    let time = Duration::from_millis(100);
    let stuck = move |p: &Path| {
        if p.ends_with("b.txt") {
            let _ = hangs.lock().unwrap().recv();
        }
        true
    };
    let r = s
        .run_within(time, Who::Owner, ask(d.path(), "hit"), anywhere, stuck, |_| false)
        .await
        .unwrap();
    assert_eq!((r.files.len(), r.stopped), (1, Some(Stopped::Time)));
    // Its thread still hangs.
    let again = |time| {
        s.run_within(time, Who::Owner, ask(d.path(), "hit"), anywhere, |_: &Path| true, |_| false)
    };
    assert_eq!(again(time).await.unwrap_err(), BUSY);
    go.send(()).unwrap();
    assert_eq!(again(TIME).await.unwrap().files.len(), 2);
}

#[tokio::test]
async fn a_newer_search_ends_the_older_of_the_same_person_only() {
    let d = tempfile::tempdir().unwrap();
    for i in 0..400 {
        put(d.path(), &format!("{i:03}.txt"), "hit");
    }
    let s = Arc::new(Searches::default());
    let start = |who: Who, text: &str, ms: u64| {
        let (s, q) = (s.clone(), ask(d.path(), text));
        tokio::spawn(async move { s.run(who, q, anywhere, slow(ms), |_| false).await })
    };
    let ada = || Who::Guest("ada".into());
    let is_in = |who: &str| s.people.lock().unwrap().contains_key(&Some(who.to_string()));
    let first = start(ada(), "hit", 5);
    let other = start(Who::Guest("ben".into()), "hit", 0);
    while !(is_in("ada") && is_in("ben")) {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let second = start(ada(), "hit", 0);
    assert_eq!(first.await.unwrap().unwrap_err(), REPLACED);
    assert_eq!(second.await.unwrap().unwrap().files.len(), 400);
    assert_eq!(other.await.unwrap().unwrap().files.len(), 400);

    // Nothing to look for ends it too.
    s.people.lock().unwrap().clear();
    let third = start(ada(), "hit", 5);
    while !is_in("ada") {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(start(ada(), " ", 0).await.unwrap().unwrap().files.is_empty());
    assert_eq!(third.await.unwrap().unwrap_err(), REPLACED);
}

/// Wait for the thread of the owner's search, without a newer one to end it.
async fn ended(s: &Searches) {
    let turn = s.people.lock().unwrap()[&None].turn.clone();
    let _ = turn.lock().await;
}

#[tokio::test]
async fn a_search_ends_when_the_one_who_asked_has_gone() {
    let d = tempfile::tempdir().unwrap();
    for i in 0..400 {
        put(d.path(), &format!("{i:03}.txt"), "hit");
    }
    let s = Arc::new(Searches::default());
    let looked = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let (s2, l2, q) = (s.clone(), looked.clone(), ask(d.path(), "hit"));
    let asked = tokio::spawn(async move {
        let may = move |_: &Path| {
            l2.fetch_add(1, Ordering::Relaxed);
            std::thread::sleep(Duration::from_millis(5));
            true
        };
        s2.run(Who::Owner, q, anywhere, may, |_| false).await
    });
    while looked.load(Ordering::Relaxed) < 3 {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    asked.abort();
    ended(&s).await;
    assert!(looked.load(Ordering::Relaxed) < 400);
}

#[tokio::test]
async fn guests_share_a_few_places_and_the_owner_needs_none() {
    let d = tempfile::tempdir().unwrap();
    for i in 0..400 {
        put(d.path(), &format!("{i:03}.txt"), "hit");
    }
    let s = Arc::new(Searches::default());
    let start = |who: Who, ms: u64| {
        let (s, q) = (s.clone(), ask(d.path(), "hit"));
        tokio::spawn(async move { s.run(who, q, anywhere, slow(ms), |_| false).await })
    };
    let running: Vec<_> = (0..GUESTS_AT_ONCE)
        .map(|i| start(Who::Guest(format!("g{i}")), 5))
        .collect();
    while s.guests.available_permits() > 0 {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let late = start(Who::Guest("late".into()), 0).await.unwrap();
    assert_eq!(late.unwrap_err(), BUSY);
    assert_eq!(start(Who::Owner, 0).await.unwrap().unwrap().files.len(), 400);
    for r in running {
        r.abort();
    }
    while s.guests.available_permits() < GUESTS_AT_ONCE {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(start(Who::Guest("late".into()), 0).await.unwrap().is_ok());
}

/// A window that is closed, on a server with accounts: its connection ends at the
/// broker, which passed the request on to the owner's process. The search there
/// ends as well. The same two hops as there, with real sockets.
#[tokio::test]
async fn a_dropped_connection_ends_the_search_through_the_broker_too() {
    use axum::routing::post;
    use tokio::io::AsyncWriteExt;
    let d = tempfile::tempdir().unwrap();
    for i in 0..400 {
        put(d.path(), &format!("{i:03}.txt"), "hit");
    }
    let s = Arc::new(Searches::default());
    let looked = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let (s2, l2, dir) = (s.clone(), looked.clone(), d.path().to_path_buf());
    let child = axum::Router::new().route(
        "/api/rpc",
        post(move || {
            let (s, looked, q) = (s2.clone(), l2.clone(), ask(&dir, "hit"));
            async move {
                let may = move |_: &Path| {
                    looked.fetch_add(1, Ordering::Relaxed);
                    std::thread::sleep(Duration::from_millis(8));
                    true
                };
                axum::Json(s.run(Who::Owner, q, anywhere, may, |_| false).await.unwrap())
            }
        }),
    );
    async fn serve(app: axum::Router) -> std::net::SocketAddr {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let at = l.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
        at
    }
    let inner = serve(child).await;
    let http = reqwest::Client::builder().no_proxy().build().unwrap();
    let broker = axum::Router::new().route(
        "/api/rpc",
        post(move || {
            let sent = http.post(format!("http://{inner}/api/rpc")).body("{}").send();
            async move { sent.await.unwrap().text().await.unwrap() }
        }),
    );
    let mut window = tokio::net::TcpStream::connect(serve(broker).await).await.unwrap();
    window
        .write_all(b"POST /api/rpc HTTP/1.1\r\nhost: x\r\ncontent-length: 2\r\n\r\n{}")
        .await
        .unwrap();
    while looked.load(Ordering::Relaxed) < 3 {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    drop(window);
    ended(&s).await;
    assert!(looked.load(Ordering::Relaxed) < 400, "it went on to the end");
}
