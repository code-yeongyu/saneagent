use crate::session_input::PtyInput;
use crate::session_threads::{spawn_reader, spawn_timeout};
use crate::signals::{kill_signal, process_group, send_signal, signal_signal};
use portable_pty::{Child, ChildKiller, CommandBuilder, MasterPty, PtySize};
use std::fmt::{Display, Formatter};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

pub type PtyResult<T> = Result<T, PtyError>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PtyError {
    message: String,
}

impl PtyError {
    pub(crate) fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

impl Display for PtyError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> std::fmt::Result {
        self.message.fmt(formatter)
    }
}

impl std::error::Error for PtyError {}

impl From<std::io::Error> for PtyError {
    fn from(error: std::io::Error) -> Self {
        Self::new(error.to_string())
    }
}

#[derive(Debug, Clone)]
pub struct PtySessionOptions {
    pub command: String,
    pub args: Vec<String>,
    pub cwd: Option<PathBuf>,
    pub env: Vec<(String, String)>,
    /// When set, `env` names the child's whole environment: every variable this process inherited that `env`
    /// leaves out is removed, so a variable the caller deleted never comes back from the OS environment
    /// (senpi#5519). What portable-pty adds on top (the Windows registry environment, a default SHELL) is kept.
    pub exact_env: bool,
    /// Names the child must not inherit from this process's environment.
    pub env_remove: Vec<String>,
    pub cols: u16,
    pub rows: u16,
    pub timeout: Option<Duration>,
}

impl PtySessionOptions {
    pub fn new(command: impl Into<String>) -> Self {
        Self {
            command: command.into(),
            args: Vec::new(),
            cwd: None,
            env: Vec::new(),
            exact_env: false,
            env_remove: Vec::new(),
            cols: 80,
            rows: 24,
            timeout: None,
        }
    }

    pub fn arg(mut self, arg: impl Into<String>) -> Self {
        self.args.push(arg.into());
        self
    }

    pub fn cwd(mut self, cwd: impl Into<PathBuf>) -> Self {
        self.cwd = Some(cwd.into());
        self
    }

    pub fn env(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.env.push((key.into(), value.into()));
        self
    }

    pub fn exact_env(mut self) -> Self {
        self.exact_env = true;
        self
    }

    pub fn env_remove(mut self, key: impl Into<String>) -> Self {
        self.env_remove.push(key.into());
        self
    }

    pub fn size(mut self, cols: u16, rows: u16) -> Self {
        self.cols = cols;
        self.rows = rows;
        self
    }

    pub fn timeout(mut self, timeout: Duration) -> Self {
        self.timeout = Some(timeout);
        self
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PtyExit {
    pub exit_code: Option<i32>,
    pub cancelled: bool,
    pub timed_out: bool,
}

pub struct PtySession {
    master: Arc<Mutex<Option<Box<dyn MasterPty + Send>>>>,
    input: Arc<PtyInput>,
    child: Option<Box<dyn Child + Send + Sync>>,
    killer: Box<dyn ChildKiller + Send + Sync>,
    reader_thread: Arc<Mutex<Option<JoinHandle<()>>>>,
    finished: Arc<AtomicBool>,
    cancelled: Arc<AtomicBool>,
    timed_out: Arc<AtomicBool>,
    user_wrote: Arc<AtomicBool>,
    pid: Option<u32>,
    process_group: Option<i32>,
    exit: Option<PtyExit>,
}

impl PtySession {
    pub fn start(
        opts: PtySessionOptions,
        mut on_chunk: impl FnMut(&[u8]) + Send + 'static,
    ) -> PtyResult<Self> {
        let pty_system = portable_pty::native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: opts.rows,
                cols: opts.cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|error| PtyError::new(error.to_string()))?;

        let mut command = CommandBuilder::new(&opts.command);
        command.args(&opts.args);
        if let Some(cwd) = &opts.cwd {
            command.cwd(cwd);
        }
        if opts.exact_env {
            remove_inherited_absent(&mut command, &opts.env);
        }
        for (key, value) in &opts.env {
            command.env(key, value);
        }
        for key in &opts.env_remove {
            command.env_remove(key);
        }

        let reader = pair
            .master
            .try_clone_reader()
            .map_err(|error| PtyError::new(error.to_string()))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|error| PtyError::new(error.to_string()))?;
        let child = pair
            .slave
            .spawn_command(command)
            .map_err(|error| PtyError::new(error.to_string()))?;
        let killer = child.clone_killer();
        let timeout_killer = child.clone_killer();
        let pid = child.process_id();
        let process_group = process_group(&*pair.master).or_else(|| pid.map(|pid| pid as i32));
        let finished = Arc::new(AtomicBool::new(false));
        let cancelled = Arc::new(AtomicBool::new(false));
        let timed_out = Arc::new(AtomicBool::new(false));
        let input = Arc::new(PtyInput::new(writer));
        let user_wrote = Arc::new(AtomicBool::new(false));

        // On Windows, portable-pty's ConPTY is created with PSEUDOCONSOLE_INHERIT_CURSOR, so it
        // emits a DSR cursor-position query (ESC[6n) at startup and withholds the child's output
        // until a terminal answers it. A raw byte pipe has no terminal, so the reader answers the
        // startup handshake itself (see answer_conpty_cursor_query); the window closes on the first
        // consumer write so later DSR queries pass through to the consumer.
        #[cfg(windows)]
        let reader_input = Arc::clone(&input);
        #[cfg(windows)]
        let reader_user_wrote = Arc::clone(&user_wrote);
        #[cfg(windows)]
        let mut dsr_tail: Vec<u8> = Vec::new();
        #[cfg(windows)]
        let mut dsr_answered_initial = false;
        let reader_thread = spawn_reader(reader, move |chunk| {
            #[cfg(windows)]
            answer_conpty_cursor_query(
                chunk,
                &mut dsr_tail,
                &mut dsr_answered_initial,
                &reader_input,
                &reader_user_wrote,
            );
            on_chunk(chunk);
        });

        if let Some(timeout) = opts.timeout {
            spawn_timeout(
                timeout,
                Arc::clone(&finished),
                Arc::clone(&cancelled),
                Arc::clone(&timed_out),
                process_group,
                timeout_killer,
            );
        }

        Ok(Self {
            master: Arc::new(Mutex::new(Some(pair.master))),
            input,
            child: Some(child),
            killer,
            reader_thread: Arc::new(Mutex::new(Some(reader_thread))),
            finished,
            cancelled,
            timed_out,
            user_wrote,
            pid,
            process_group,
            exit: None,
        })
    }

    pub fn pid(&self) -> Option<u32> {
        self.pid
    }

    pub fn process_group_id(&self) -> Option<i32> {
        self.process_group
    }

    pub fn write(&mut self, bytes: &[u8]) -> PtyResult<()> {
        if self.finished.load(Ordering::SeqCst) {
            return Err(PtyError::new("pty session is closed"));
        }
        // The first consumer write closes the ConPTY cursor-query auto-answer window.
        self.user_wrote.store(true, Ordering::SeqCst);
        self.input.send(bytes)
    }

    pub fn resize(&self, cols: u16, rows: u16) -> PtyResult<()> {
        self.master
            .lock()
            .map_err(|_| PtyError::new("pty master lock poisoned"))?
            .as_ref()
            .ok_or_else(|| PtyError::new("pty session is closed"))?
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|error| PtyError::new(error.to_string()))
    }

    pub fn signal(&mut self, signal: &str) -> PtyResult<()> {
        self.signal_number(signal_signal(signal)?)
    }

    pub fn kill(&mut self) -> PtyResult<()> {
        self.cancelled.store(true, Ordering::SeqCst);
        match self.signal_number(kill_signal()) {
            Ok(()) => Ok(()),
            Err(error) if error.to_string().contains("No such process") => Ok(()),
            Err(_) => self.killer.kill().map_err(PtyError::from),
        }
    }

    pub fn wait(&mut self) -> PtyResult<PtyExit> {
        if let Some(exit) = &self.exit {
            return Ok(exit.clone());
        }
        let mut child = self
            .child
            .take()
            .ok_or_else(|| PtyError::new("pty session is closed"))?;
        let status = child.wait()?;
        self.finished.store(true, Ordering::SeqCst);
        drain_output(&self.input, &self.master, &self.reader_thread);
        let exit = PtyExit {
            exit_code: Some(status.exit_code() as i32),
            cancelled: self.cancelled.load(Ordering::SeqCst) || self.timed_out.load(Ordering::SeqCst),
            timed_out: self.timed_out.load(Ordering::SeqCst),
        };
        self.exit = Some(exit.clone());
        Ok(exit)
    }

    pub fn wait_in_background(&mut self) -> PtyResult<JoinHandle<PtyResult<PtyExit>>> {
        if let Some(exit) = &self.exit {
            let exit = exit.clone();
            return Ok(std::thread::spawn(move || Ok(exit)));
        }
        let mut child = self
            .child
            .take()
            .ok_or_else(|| PtyError::new("pty session is closed"))?;
        let finished = Arc::clone(&self.finished);
        let cancelled = Arc::clone(&self.cancelled);
        let timed_out = Arc::clone(&self.timed_out);
        let input = Arc::clone(&self.input);
        let master = Arc::clone(&self.master);
        let reader_thread = Arc::clone(&self.reader_thread);

        Ok(std::thread::spawn(move || {
            let status = child.wait()?;
            finished.store(true, Ordering::SeqCst);
            drain_output(&input, &master, &reader_thread);
            Ok(PtyExit {
                exit_code: Some(status.exit_code() as i32),
                cancelled: cancelled.load(Ordering::SeqCst) || timed_out.load(Ordering::SeqCst),
                timed_out: timed_out.load(Ordering::SeqCst),
            })
        }))
    }

    fn signal_number(&mut self, signal: i32) -> PtyResult<()> {
        if self.finished.load(Ordering::SeqCst) {
            return Err(PtyError::new("pty session is closed"));
        }
        send_signal(self.process_group, signal, &mut *self.killer)
    }
}

fn drain_output(
    input: &PtyInput,
    master: &Arc<Mutex<Option<Box<dyn MasterPty + Send>>>>,
    reader_thread: &Arc<Mutex<Option<JoinHandle<()>>>>,
) {
    if let Ok(guard) = master.lock() {
        if let Some(master) = guard.as_deref() {
            disable_eof_injection(master);
        }
    }
    input.close();
    // Drop the PTY master before joining the reader thread. On Windows the ConPTY output pipe
    // never reaches EOF just because the child exited; only closing the pseudo console unblocks the
    // pending read. On POSIX closing the master here is harmless early cleanup.
    if let Ok(mut guard) = master.lock() {
        guard.take();
    }
    let reader_thread = reader_thread.lock().ok().and_then(|mut guard| guard.take());
    if let Some(reader_thread) = reader_thread {
        let _ = reader_thread.join();
    }
}

/// portable-pty's Unix writer writes `\n` + VEOF into the master when dropped, to hand a live child
/// an EOF. The child has already exited when a session drains, and while another thread's freshly
/// forked child still holds this terminal's slave (between its fork and exec), the line discipline
/// echoes that `\n` back as `\r\n` into this session's output (senpi#2161). Disabling VEOF first
/// makes the drop write nothing.
#[cfg(unix)]
fn disable_eof_injection(master: &dyn MasterPty) {
    let Some(fd) = master.as_raw_fd() else {
        return;
    };
    // SAFETY: `fd` is the live master descriptor owned by `master`, which the caller keeps locked
    // for the duration; `termios` is a plain C struct that tcgetattr fully initializes on success.
    unsafe {
        let mut termios: libc::termios = std::mem::zeroed();
        if libc::tcgetattr(fd, &mut termios) == 0 {
            termios.c_cc[libc::VEOF] = 0;
            libc::tcsetattr(fd, libc::TCSANOW, &termios);
        }
    }
}

#[cfg(windows)]
fn disable_eof_injection(_master: &dyn MasterPty) {}

/// Answer ConPTY's startup DSR cursor-position query so the child's withheld output is released.
///
/// portable-pty 0.9's ConPTY is created with PSEUDOCONSOLE_INHERIT_CURSOR, which makes it emit
/// `ESC[6n` at startup and hold back the child's output until a terminal replies with a
/// cursor-position report. senpi-pty is a raw byte pipe with no terminal attached, so it answers the
/// startup handshake on the consumer's behalf. The reply window is bounded: the very first query is
/// always answered (so a consumer that writes immediately cannot race past the handshake), and
/// further queries are answered only until the first consumer write — afterwards DSR queries pass
/// through untouched so a consumer that is itself a terminal owns the exchange.
#[cfg(windows)]
fn answer_conpty_cursor_query(
    chunk: &[u8],
    tail: &mut Vec<u8>,
    answered_initial: &mut bool,
    input: &PtyInput,
    user_wrote: &Arc<AtomicBool>,
) {
    const DSR_CURSOR_QUERY: &[u8] = b"\x1b[6n";
    const CPR_RESPONSE: &[u8] = b"\x1b[1;1R";

    // Prepend the few bytes carried from the previous read so a query split across reads is still
    // detected, then keep the trailing bytes that could start the next boundary-straddling match.
    let mut window = std::mem::take(tail);
    window.extend_from_slice(chunk);
    let seen = window
        .windows(DSR_CURSOR_QUERY.len())
        .any(|candidate| candidate == DSR_CURSOR_QUERY);
    let keep = DSR_CURSOR_QUERY.len() - 1;
    *tail = if window.len() > keep {
        window[window.len() - keep..].to_vec()
    } else {
        window
    };

    if !seen || (*answered_initial && user_wrote.load(Ordering::SeqCst)) {
        return;
    }
    *answered_initial = true;
    let _ = input.send(CPR_RESPONSE);
}

#[cfg(windows)]
fn env_name(name: &str) -> String {
    name.to_ascii_uppercase()
}

#[cfg(not(windows))]
fn env_name(name: &str) -> String {
    name.to_string()
}

/// Removes each inherited variable `given` does not name, but only while the command still holds the inherited
/// value: a value portable-pty took from the Windows registry instead (the user's own setting, possibly changed
/// after this process started) differs from it and stays. `given` is applied afterwards, so it always wins.
/// It reads the process environment once per spawn and assumes no other thread of this process calls
/// setenv/unsetenv meanwhile: a variable set concurrently could be missed by the walk and so be inherited.
fn remove_inherited_absent(command: &mut CommandBuilder, given: &[(String, String)]) {
    let named: std::collections::HashSet<String> = given.iter().map(|(key, _)| env_name(key)).collect();
    for (key, inherited) in std::env::vars_os() {
        if named.contains(&env_name(&key.to_string_lossy())) {
            continue;
        }
        if command.get_env(&key) == Some(inherited.as_os_str()) {
            command.env_remove(&key);
        }
    }
}
