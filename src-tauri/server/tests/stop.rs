//! Stopping the built `ikenga-server` cleans up after it, from the moment it says
//! that it is there.

#![cfg(target_os = "linux")]

use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

extern "C" {
    fn kill(pid: i32, sig: i32) -> i32;
}

#[test]
fn stopped_as_soon_as_it_is_ready_it_leaves_nothing_behind() {
    let tmp = std::env::temp_dir().join(format!("ikenga-stop-{}", std::process::id()));
    // It listened for the signal a moment too late: once in two or three tries
    // that was enough to kill it.
    for n in 0..8 {
        let home = tmp.join(n.to_string());
        std::fs::create_dir_all(&home).unwrap();
        let data = home.join("data");
        let mut server = Command::new(env!("CARGO_BIN_EXE_ikenga-server"))
            .args(["--port", "0", "--data-dir"])
            .arg(&data)
            // Nothing of the person's who runs this.
            .env("HOME", &home)
            .env("TMPDIR", &home)
            .env("XDG_RUNTIME_DIR", &home)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let ready = data.join("daemon.json");
        let from = Instant::now();
        while !ready.exists() {
            assert_eq!(server.try_wait().unwrap(), None, "try {n}: it exited");
            if from.elapsed() > Duration::from_secs(60) {
                let _ = server.kill();
                panic!("try {n}: never ready");
            }
            std::thread::yield_now();
        }
        // SAFETY: a plain system call on our own child, not waited for yet.
        assert_eq!(unsafe { kill(server.id() as i32, 15) }, 0);
        let status = server.wait().unwrap();
        assert!(status.success(), "try {n}: {status}");
        assert!(!ready.exists(), "try {n}: daemon.json left behind");
    }
    let _ = std::fs::remove_dir_all(&tmp);
}
