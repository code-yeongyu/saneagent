use super::{PtySession, PtySessionOptions};
#[cfg(windows)]
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::time::Duration;

#[cfg(unix)]
#[test]
fn pty_session_streams_raw_bytes_and_exit_code() {
    let output = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&output);
    let mut session = PtySession::start(
        PtySessionOptions::new("sh")
            .arg("-lc")
            .arg("printf 'hello-stream\\n'"),
        move |chunk| seen.lock().unwrap().extend_from_slice(chunk),
    )
    .unwrap();

    let exit = session.wait().unwrap();
    assert_eq!(exit.exit_code, Some(0));
    assert!(!exit.cancelled);
    assert!(!exit.timed_out);
    assert_eq!(
        String::from_utf8_lossy(&output.lock().unwrap()).as_ref(),
        "hello-stream\r\n"
    );
}

#[cfg(unix)]
#[test]
fn pty_session_env_remove_unsets_an_inherited_name() {
    let output = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&output);
    let mut session = PtySession::start(
        PtySessionOptions::new("sh")
            .arg("-c")
            .arg("printf '[%s]' \"${HOME-unset}\"")
            .env_remove("HOME"),
        move |chunk| seen.lock().unwrap().extend_from_slice(chunk),
    )
    .unwrap();

    session.wait().unwrap();
    assert_eq!(
        String::from_utf8_lossy(&output.lock().unwrap()).as_ref(),
        "[unset]"
    );
}

#[cfg(unix)]
#[test]
fn pty_session_reports_shell_pid_and_process_group_after_exit() {
    let output = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&output);
    let mut session = PtySession::start(
        PtySessionOptions::new("sh").arg("-c").arg("printf 'PID=%s;' $$"),
        move |chunk| seen.lock().unwrap().extend_from_slice(chunk),
    )
    .unwrap();
    let pid = session.pid().unwrap();
    let process_group = session.process_group_id().unwrap();

    session.wait().unwrap();
    assert_eq!(
        String::from_utf8_lossy(&output.lock().unwrap()).as_ref(),
        format!("PID={pid};")
    );
    assert_eq!(process_group, pid as i32);
    assert_eq!(session.pid(), Some(pid));
    assert_eq!(session.process_group_id(), Some(process_group));
}

#[cfg(unix)]
fn child_env(options: PtySessionOptions) -> String {
    let output = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&output);
    let mut session = PtySession::start(options.arg("-c").arg("env"), move |chunk| {
        seen.lock().unwrap().extend_from_slice(chunk)
    })
    .unwrap();
    assert_eq!(session.wait().unwrap().exit_code, Some(0));
    let text = String::from_utf8_lossy(&output.lock().unwrap()).replace('\r', "");
    text
}

// Cargo puts CARGO_MANIFEST_DIR in the test binary's OS environment, so it stands in for a variable the JS caller
// deleted from process.env but the OS environment still holds (omo#12157), without a racy set_var.
#[cfg(unix)]
#[test]
fn pty_session_with_exact_env_drops_every_inherited_variable_the_env_leaves_out() {
    let probe = "CARGO_MANIFEST_DIR";
    assert!(
        std::env::var_os(probe).is_some(),
        "{probe} must be in the test environment"
    );
    let path = std::env::var("PATH").unwrap();
    let home = std::env::temp_dir().to_string_lossy().into_owned();
    let given = PtySessionOptions::new("/bin/sh")
        .exact_env()
        .env("PATH", path.clone())
        .env("HOME", home.clone());
    let inherited = PtySessionOptions::new("/bin/sh").env("HOME", home.clone());

    let cleared = child_env(given);
    let overlaid = child_env(inherited);

    assert!(
        !cleared.contains(&format!("{probe}=")),
        "cleared env leaked {probe}: {cleared}"
    );
    assert!(
        cleared.lines().any(|line| line == format!("PATH={path}")),
        "PATH missing: {cleared}"
    );
    assert!(cleared.lines().any(|line| *line == format!("HOME={home}")));
    assert!(
        overlaid.contains(&format!("{probe}=")),
        "the control must still inherit {probe}"
    );
}

// senpi#5519 on Windows: a deleted inherited variable (the engine trust closure) never reaches the child, while
// portable-pty's registry environment still does - including a value added after this process started, and a
// user's own registry value for a name the caller deleted from the inherited environment.
#[cfg(windows)]
fn has_var(output: &str, name: &str) -> bool {
    let upper = output.to_ascii_uppercase();
    let needle = format!("{name}=");
    upper.match_indices(&needle).any(|(index, _)| {
        index == 0 || {
            let before = upper.as_bytes()[index - 1];
            !before.is_ascii_alphanumeric() && before != b'_'
        }
    })
}

// Writes into the runner's real HKCU\Environment. Drop deletes the values; a process killed before Drop leaves them
// behind, which is acceptable only on an ephemeral CI runner - never run this case on a developer machine.
#[cfg(windows)]
struct RegistryValues(&'static [&'static str]);

#[cfg(windows)]
impl RegistryValues {
    fn add(
        names_and_values: &'static [(&'static str, &'static str)],
        names: &'static [&'static str],
    ) -> Self {
        for (name, value) in names_and_values {
            let status = std::process::Command::new("reg")
                .args([
                    "add",
                    "HKCU\\Environment",
                    "/v",
                    name,
                    "/t",
                    "REG_SZ",
                    "/d",
                    value,
                    "/f",
                ])
                .status()
                .unwrap();
            assert!(status.success(), "reg add {name} failed");
        }
        Self(names)
    }
}

#[cfg(windows)]
impl Drop for RegistryValues {
    fn drop(&mut self) {
        for name in self.0 {
            let _ = std::process::Command::new("reg")
                .args(["delete", "HKCU\\Environment", "/v", name, "/f"])
                .status();
        }
    }
}

// The scenario needs the closure in this process's OS environment. A process-wide set_var would race the other
// tests of this harness, so the scenario runs in a fresh copy of this test binary launched with the closure, the
// way the launcher execs the engine with it.
#[cfg(windows)]
#[test]
fn pty_session_with_exact_env_keeps_the_windows_registry_environment_and_drops_the_closure() {
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "session_tests::windows_registry_and_closure_scenario",
            "--ignored",
            "--nocapture",
            "--test-threads=1",
        ])
        .env("SSL_CERT_FILE", "C:\\senpi-closure\\empty.pem")
        .env("SSL_CERT_DIR", "C:\\senpi-closure\\empty.d")
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success() && stdout.contains("1 passed"),
        "the scenario did not run and pass: {stdout}{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[cfg(windows)]
#[test]
#[ignore = "run by pty_session_with_exact_env_keeps_the_windows_registry_environment_and_drops_the_closure"]
fn windows_registry_and_closure_scenario() {
    let probe = "CARGO_MANIFEST_DIR";
    assert!(
        std::env::var_os(probe).is_some(),
        "{probe} must be in the test environment"
    );
    // The closure an engine was exec'd with (set by the parent test), then deleted from its JS environment.
    assert!(std::env::var("SSL_CERT_FILE").is_ok_and(|value| value.contains("senpi-closure")));
    // Set by the user in System Properties after the engine started.
    let _registry = RegistryValues::add(
        &[
            ("SENPI_PTY_REG_ADDED", "reg-added"),
            ("SSL_CERT_DIR", "C:\\user-certs"),
        ],
        &["SENPI_PTY_REG_ADDED", "SSL_CERT_DIR"],
    );
    let shell = std::env::var("ComSpec").unwrap_or_else(|_| "cmd.exe".to_string());
    let mut options = PtySessionOptions::new(shell)
        .arg("/d")
        .arg("/s")
        .arg("/c")
        .arg("set")
        .exact_env()
        .timeout(Duration::from_secs(120));
    for (key, value) in std::env::vars() {
        let deleted = [probe, "SSL_CERT_FILE", "SSL_CERT_DIR"];
        if !deleted.iter().any(|name| key.eq_ignore_ascii_case(name)) {
            options = options.env(key, value);
        }
    }
    let output = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&output);
    let mut session = PtySession::start(options, move |chunk| {
        seen.lock().unwrap().extend_from_slice(chunk)
    })
    .unwrap();
    let exit = session.wait().unwrap();
    let text = String::from_utf8_lossy(&output.lock().unwrap()).into_owned();
    let upper = text.to_ascii_uppercase();

    assert_eq!(exit.exit_code, Some(0), "default shell failed: {text}");
    for name in ["PATH", "SYSTEMROOT", "COMSPEC", "USERPROFILE", "TEMP"] {
        assert!(
            has_var(&text, name),
            "{name} missing from the child environment: {text}"
        );
    }
    // Absence is checked on the raw output: a ConPTY escape sequence right before a name cannot hide a leak.
    assert!(
        !upper.contains(&format!("{probe}=")),
        "a deleted inherited variable leaked: {text}"
    );
    assert!(!upper.contains("SENPI-CLOSURE"), "the closure leaked: {text}");
    assert!(
        upper.contains("SENPI_PTY_REG_ADDED=REG-ADDED"),
        "a post-start registry value was lost: {text}"
    );
    assert!(
        upper.contains("SSL_CERT_DIR=C:\\USER-CERTS"),
        "the user's registry value was dropped: {text}"
    );
}

#[test]
fn background_wait_does_not_complete_before_reader_drain() {
    let output = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&output);
    let reader_gate = Arc::new((Mutex::new(false), Condvar::new()));
    let callback_gate = Arc::clone(&reader_gate);
    let (reader_started_tx, reader_started_rx) = mpsc::channel();
    let mut session = PtySession::start(fast_exit_command(), move |chunk| {
        reader_started_tx.send(()).unwrap();
        let (lock, ready) = &*callback_gate;
        let mut released = lock.lock().unwrap();
        while !*released {
            released = ready.wait(released).unwrap();
        }
        seen.lock().unwrap().extend_from_slice(chunk);
    })
    .unwrap();

    reader_started_rx.recv_timeout(Duration::from_secs(2)).unwrap();
    let waiter = session.wait_in_background().unwrap();
    let (wait_done_tx, wait_done_rx) = mpsc::channel();
    std::thread::spawn(move || wait_done_tx.send(waiter.join().unwrap()).unwrap());

    let early_result = wait_done_rx.recv_timeout(Duration::from_millis(100));
    let completed_before_drain = early_result.is_ok();
    let (lock, ready) = &*reader_gate;
    *lock.lock().unwrap() = true;
    ready.notify_one();

    let exit = match early_result {
        Ok(result) => result.unwrap(),
        Err(mpsc::RecvTimeoutError::Timeout) => wait_done_rx
            .recv_timeout(Duration::from_secs(2))
            .unwrap()
            .unwrap(),
        Err(mpsc::RecvTimeoutError::Disconnected) => panic!("background wait channel disconnected"),
    };

    assert!(
        !completed_before_drain,
        "background wait completed before the reader callback drained final output"
    );
    assert_eq!(exit.exit_code, Some(0));
    assert!(String::from_utf8_lossy(&output.lock().unwrap()).contains("fast-exit-final-output"));
}

#[cfg(unix)]
fn fast_exit_command() -> PtySessionOptions {
    PtySessionOptions::new("sh")
        .arg("-lc")
        .arg("printf fast-exit-final-output")
}

#[cfg(windows)]
fn fast_exit_command() -> PtySessionOptions {
    PtySessionOptions::new("cmd.exe")
        .arg("/d")
        .arg("/q")
        .arg("/c")
        .arg("echo fast-exit-final-output")
        .timeout(Duration::from_secs(120))
}

#[test]
fn pty_session_reports_nonexistent_command_error() {
    let result = PtySession::start(
        PtySessionOptions::new("__senpi_missing_command_for_pty_test__"),
        |_| {},
    );

    assert!(result.is_err());
}

#[cfg(unix)]
#[test]
fn pty_session_times_out_hung_command() {
    let mut session = PtySession::start(
        PtySessionOptions::new("sh")
            .arg("-lc")
            .arg("sleep 30")
            .timeout(Duration::from_millis(100)),
        |_| {},
    )
    .unwrap();

    let exit = session.wait().unwrap();
    assert!(exit.cancelled);
    assert!(exit.timed_out);
}

#[cfg(unix)]
#[test]
fn pty_session_writes_stdin_round_trip() {
    let output = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&output);
    let mut session = PtySession::start(PtySessionOptions::new("cat"), move |chunk| {
        seen.lock().unwrap().extend_from_slice(chunk);
    })
    .unwrap();

    session.write(b"cat-round-trip\n").unwrap();
    wait_until(Duration::from_secs(2), "cat-round-trip output", || {
        String::from_utf8_lossy(&output.lock().unwrap()).contains("cat-round-trip")
    });
    session.kill().unwrap();
    let _ = session.wait().unwrap();
    assert!(String::from_utf8_lossy(&output.lock().unwrap()).contains("cat-round-trip"));
}

#[cfg(unix)]
#[test]
fn pty_session_resizes_reported_terminal_size() {
    let output = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&output);
    let mut session = PtySession::start(
        PtySessionOptions::new("sh")
            .arg("-lc")
            .arg("sleep 0.2; stty size"),
        move |chunk| seen.lock().unwrap().extend_from_slice(chunk),
    )
    .unwrap();

    session.resize(101, 33).unwrap();
    let exit = session.wait().unwrap();
    assert_eq!(exit.exit_code, Some(0));
    assert!(String::from_utf8_lossy(&output.lock().unwrap()).contains("33 101"));
}

#[cfg(unix)]
#[test]
fn pty_session_sends_signal_to_process_group() {
    let output = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&output);
    let mut session = PtySession::start(
        PtySessionOptions::new("sh")
            .arg("-lc")
            .arg("trap 'echo got-term; exit 7' TERM; echo ready; sleep 30"),
        move |chunk| seen.lock().unwrap().extend_from_slice(chunk),
    )
    .unwrap();

    wait_until(Duration::from_secs(2), "ready output", || {
        String::from_utf8_lossy(&output.lock().unwrap()).contains("ready")
    });
    session.signal("term").unwrap();
    let exit = session.wait().unwrap();
    assert_eq!(exit.exit_code, Some(7));
    assert!(String::from_utf8_lossy(&output.lock().unwrap()).contains("got-term"));
}

#[cfg(unix)]
#[test]
fn pty_session_kill_removes_child_process_tree() {
    let output = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&output);
    let mut session = PtySession::start(
        PtySessionOptions::new("sh")
            .arg("-lc")
            .arg("sleep 30 & echo child=$!; wait"),
        move |chunk| seen.lock().unwrap().extend_from_slice(chunk),
    )
    .unwrap();

    let child_pid = wait_for_child_pid(&output);
    session.kill().unwrap();
    let exit = session.wait().unwrap();
    assert!(exit.cancelled);
    wait_until(Duration::from_secs(3), "child process exit", || {
        !process_exists(child_pid)
    });
    assert!(!process_exists(child_pid), "child pid {child_pid} still exists");
}

#[cfg(unix)]
#[test]
fn pty_session_write_after_exit_returns_benign_error() {
    let mut session = PtySession::start(PtySessionOptions::new("true"), |_| {}).unwrap();
    let exit = session.wait().unwrap();
    assert_eq!(exit.exit_code, Some(0));

    let error = session.write(b"late").unwrap_err();
    assert!(error.to_string().contains("closed"));
}

#[cfg(unix)]
fn wait_for_child_pid(output: &Arc<Mutex<Vec<u8>>>) -> u32 {
    let mut child_pid = None;
    wait_until(Duration::from_secs(2), "child pid output", || {
        let text = String::from_utf8_lossy(&output.lock().unwrap()).into_owned();
        child_pid = text
            .split_whitespace()
            .find_map(|part| part.strip_prefix("child=")?.parse().ok());
        child_pid.is_some()
    });
    child_pid.expect("child pid output")
}

#[cfg(windows)]
#[test]
fn windows_pty_session_writes_resizes_kills_and_reports_exit() {
    let output = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&output);
    // The timeout is only a hang guard: ConPTY startup on shared CI runners can take tens of
    // seconds, so it must stay far above the wait_until deadlines below.
    let mut session = PtySession::start(
        PtySessionOptions::new("cmd.exe")
            .arg("/d")
            .arg("/q")
            .timeout(Duration::from_secs(120)),
        move |chunk| seen.lock().unwrap().extend_from_slice(chunk),
    )
    .unwrap();

    // Fail fast with forensics if anything below blocks (e.g. a reader-thread join that never
    // returns): abort well before the 45-minute CI job timeout so the run stays diagnostic.
    let watchdog_done = Arc::new(AtomicBool::new(false));
    spawn_windows_test_watchdog(
        Duration::from_secs(240),
        Arc::clone(&watchdog_done),
        Arc::clone(&output),
    );

    session.resize(100, 30).unwrap();
    // The session answers ConPTY's startup cursor-position query itself (see session.rs), so the
    // withheld prompt is released without the test standing in for a terminal. Just wait for it.
    windows_wait(
        &output,
        Duration::from_secs(60),
        "initial cmd.exe prompt",
        |text| text.contains('>'),
    );
    session.write(b"echo windows-pty-round-trip\r\n").unwrap();
    windows_wait(
        &output,
        Duration::from_secs(30),
        "windows-pty-round-trip output",
        |text| text.contains("windows-pty-round-trip"),
    );
    session.kill().unwrap();
    let exit = session.wait().unwrap();
    watchdog_done.store(true, Ordering::SeqCst);

    assert!(exit.cancelled);
    assert!(String::from_utf8_lossy(&output.lock().unwrap()).contains("windows-pty-round-trip"));
}

#[cfg(unix)]
fn wait_until(timeout: Duration, what: &str, mut predicate: impl FnMut() -> bool) {
    let deadline = std::time::Instant::now() + timeout;
    while std::time::Instant::now() < deadline {
        if predicate() {
            return;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(predicate(), "timed out after {timeout:?} waiting for {what}");
}

/// Wait until `ready` holds, or panic with forensic evidence (bytes received, lossy transcript, hex
/// head) on timeout so a Windows CI failure is diagnostic rather than opaque. ConPTY's startup
/// cursor-position query is answered by the session itself, so this only observes output.
#[cfg(windows)]
fn windows_wait(output: &Arc<Mutex<Vec<u8>>>, timeout: Duration, what: &str, ready: impl Fn(&str) -> bool) {
    let deadline = std::time::Instant::now() + timeout;
    loop {
        let text = String::from_utf8_lossy(&output.lock().unwrap()).into_owned();
        if ready(&text) {
            return;
        }
        if std::time::Instant::now() >= deadline {
            let raw = output.lock().unwrap();
            panic!(
                "timed out after {timeout:?} waiting for {what}: received {} bytes; \
                 lossy={:?}; hex_head=[{}]",
                raw.len(),
                String::from_utf8_lossy(&raw),
                windows_hex_head(&raw, 256),
            );
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[cfg(windows)]
fn windows_hex_head(bytes: &[u8], max: usize) -> String {
    bytes
        .iter()
        .take(max)
        .map(|byte| format!("{byte:02x}"))
        .collect::<Vec<_>>()
        .join(" ")
}

/// Spawn a detached watchdog that aborts the test process with forensic evidence if `done` is not
/// set within `limit`. This bounds any unexpected block (a hung reader-thread join, a stuck kill)
/// so a Windows CI failure surfaces a diagnostic dump instead of silently consuming the 45-minute
/// job timeout.
#[cfg(windows)]
fn spawn_windows_test_watchdog(limit: Duration, done: Arc<AtomicBool>, output: Arc<Mutex<Vec<u8>>>) {
    std::thread::spawn(move || {
        let deadline = std::time::Instant::now() + limit;
        while std::time::Instant::now() < deadline {
            if done.load(Ordering::SeqCst) {
                return;
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        if done.load(Ordering::SeqCst) {
            return;
        }
        let raw = output.lock().unwrap();
        eprintln!(
            "WATCHDOG: Windows PTY test exceeded {limit:?} without completing; \
             received {} bytes; lossy={:?}; hex_head=[{}]",
            raw.len(),
            String::from_utf8_lossy(&raw),
            windows_hex_head(&raw, 256),
        );
        std::process::abort();
    });
}

#[cfg(unix)]
fn process_exists(pid: u32) -> bool {
    // SAFETY: libc::kill with signal 0 performs existence/permission checking only. The pid comes
    // from test child output and no Rust memory is shared with libc.
    unsafe { libc::kill(pid as i32, 0) == 0 }
}

/// senpi#2161: a session's output carries only its own child's bytes while other sessions are
/// being spawned on other threads at the same moment.
#[cfg(unix)]
#[test]
fn concurrent_session_spawns_never_leak_bytes_into_another_session() {
    use std::sync::atomic::{AtomicBool, Ordering};

    let stop = Arc::new(AtomicBool::new(false));
    let spawners: Vec<_> = (0..4)
        .map(|_| {
            let stop = Arc::clone(&stop);
            std::thread::spawn(move || {
                while !stop.load(Ordering::SeqCst) {
                    let mut other = PtySession::start(PtySessionOptions::new("true"), |_| {}).unwrap();
                    other.wait().unwrap();
                }
            })
        })
        .collect();
    let mut leaked = Vec::new();
    for _ in 0..200 {
        let output = Arc::new(Mutex::new(Vec::new()));
        let seen = Arc::clone(&output);
        let mut session = PtySession::start(
            PtySessionOptions::new("sh").arg("-c").arg("printf 'own;'"),
            move |chunk| seen.lock().unwrap().extend_from_slice(chunk),
        )
        .unwrap();
        session.wait().unwrap();
        let text = String::from_utf8_lossy(&output.lock().unwrap()).into_owned();
        if text != "own;" {
            leaked.push(text);
        }
    }
    stop.store(true, Ordering::SeqCst);
    for spawner in spawners {
        spawner.join().unwrap();
    }
    assert!(
        leaked.is_empty(),
        "{} of 200 sessions saw foreign bytes, e.g. {:?}",
        leaked.len(),
        leaked.first()
    );
}
