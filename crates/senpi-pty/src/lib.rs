mod session;
mod session_input;
mod session_threads;
mod signals;

pub use session::{PtyError, PtyExit, PtyResult, PtySession, PtySessionOptions};

use napi::bindgen_prelude::{
    Buffer, Either3, Env, Function, JsValue, PromiseRaw, Result as NapiResult, Status, Uint8Array,
};
use napi::threadsafe_function::ThreadsafeFunctionCallMode;
use napi::Error as NapiError;
use napi_derive::napi;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::mpsc;
use std::time::Duration;

/// Native ABI version. This is INTENTIONALLY decoupled from the package/CalVer
/// version: it identifies the shape of the native surface (exports + signatures)
/// that `packages/pty/src/loader.ts` requires. Bump it ONLY on a
/// backward-incompatible change to that surface, and update `NATIVE_PTY_ABI_VERSION`
/// in the loader + the `__senpiPtyAbi<N>` sentinel export together. A CalVer
/// release must NOT change it — otherwise every release invalidates the prebuilt
/// binaries. See the sentinel export below.
const NATIVE_PTY_ABI_VERSION: &str = "1";

#[napi(object)]
pub struct NativePtySessionOptions {
    pub command: String,
    pub args: Option<Vec<String>>,
    pub cwd: Option<String>,
    pub env: Option<HashMap<String, Option<String>>>,
    pub cols: u16,
    pub rows: u16,
    pub timeout_ms: Option<u32>,
}

#[napi(object)]
pub struct NativePtyExit {
    pub exit_code: Option<i32>,
    pub signal: Option<String>,
    pub cancelled: bool,
    pub timed_out: bool,
}

#[napi(js_name = "PtySession")]
pub struct NativePtySession {
    session: Option<PtySession>,
}

#[napi]
impl NativePtySession {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self { session: None }
    }

    #[napi]
    pub fn write(&mut self, data: Either3<String, Buffer, Uint8Array>) -> NapiResult<()> {
        let bytes = match data {
            Either3::A(text) => text.into_bytes(),
            Either3::B(buffer) => buffer.to_vec(),
            Either3::C(array) => array.to_vec(),
        };
        self.open_session()?.write(&bytes).map_err(to_napi_error)
    }

    #[napi]
    pub fn resize(&mut self, cols: u16, rows: u16) -> NapiResult<()> {
        self.open_session()?.resize(cols, rows).map_err(to_napi_error)
    }

    #[napi]
    pub fn kill(&mut self, signal: Option<String>) -> NapiResult<()> {
        let session = self.open_session()?;
        if let Some(signal) = signal {
            session.signal(&signal).map_err(to_napi_error)
        } else {
            session.kill().map_err(to_napi_error)
        }
    }

    #[napi(js_name = "waitExit")]
    pub fn wait_exit<'env>(&mut self, env: &'env Env) -> NapiResult<PromiseRaw<'env, NativePtyExit>> {
        let waiter = self.open_session()?.wait_in_background().map_err(to_napi_error)?;
        let (deferred, promise) = env.create_deferred::<NativePtyExit, _>()?;
        std::thread::Builder::new()
            .name("senpi-pty-reaper".to_string())
            .spawn(move || match waiter.join() {
                Ok(Ok(exit)) => deferred.resolve(move |_env| Ok(exit.into())),
                Ok(Err(error)) => deferred.reject(to_napi_error(error)),
                Err(_) => deferred.reject(NapiError::new(Status::GenericFailure, "pty wait thread panicked")),
            })
            .map_err(|error| NapiError::new(Status::GenericFailure, error.to_string()))?;
        Ok(PromiseRaw::new(env.raw(), promise.raw()))
    }

    #[napi]
    pub fn wait<'env>(&mut self, env: &'env Env) -> NapiResult<PromiseRaw<'env, NativePtyExit>> {
        self.wait_exit(env)
    }

    #[napi(getter)]
    pub fn pid(&self) -> Option<u32> {
        self.session.as_ref().and_then(PtySession::pid)
    }

    #[napi(getter, js_name = "processGroupId")]
    pub fn process_group_id(&self) -> Option<i32> {
        self.session.as_ref().and_then(PtySession::process_group_id)
    }
}

impl NativePtySession {
    fn open_session(&mut self) -> NapiResult<&mut PtySession> {
        self.session
            .as_mut()
            .ok_or_else(|| NapiError::new(Status::GenericFailure, "pty session is closed"))
    }
}

impl Default for NativePtySession {
    fn default() -> Self {
        Self::new()
    }
}

#[napi(js_name = "startPtySession")]
pub fn start_pty_session(
    options: NativePtySessionOptions,
    on_data: Function<'_, Buffer, ()>,
) -> NapiResult<NativePtySession> {
    let on_data = on_data
        .build_threadsafe_function::<Vec<u8>>()
        .build_callback(|context| Ok(Buffer::from(context.value)))?;
    let session = PtySession::start(options.into_session_options(), move |chunk| {
        let (delivered_tx, delivered_rx) = mpsc::channel();
        let status = on_data.call_with_return_value(
            chunk.to_vec(),
            ThreadsafeFunctionCallMode::NonBlocking,
            move |result, _env| {
                let _ = delivered_tx.send(());
                result.map(|_| ())
            },
        );
        if status == Status::Ok {
            loop {
                match delivered_rx.recv_timeout(Duration::from_millis(100)) {
                    Ok(()) | Err(mpsc::RecvTimeoutError::Disconnected) => break,
                    Err(mpsc::RecvTimeoutError::Timeout) if on_data.aborted() => break,
                    Err(mpsc::RecvTimeoutError::Timeout) => {}
                }
            }
        }
    })
    .map_err(to_napi_error)?;

    Ok(NativePtySession {
        session: Some(session),
    })
}

#[napi]
pub fn version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

// Stable ABI sentinel. The `js_name` MUST be a string literal (napi requirement),
// so it is spelled `__senpiPtyAbi<N>` where N == NATIVE_PTY_ABI_VERSION. The loader
// derives the same name from its own ABI constant and also checks the return value,
// rejecting any prebuilt binary compiled against a different ABI. This is decoupled
// from the CalVer package version on purpose so releases don't invalidate prebuilds.
#[napi(js_name = "__senpiPtyAbi1")]
pub fn senpi_pty_abi_sentinel() -> String {
    NATIVE_PTY_ABI_VERSION.to_string()
}

#[cfg(test)]
mod session_input_pty_tests;
#[cfg(test)]
mod session_input_tests;
#[cfg(test)]
mod session_tests;

impl NativePtySessionOptions {
    fn into_session_options(self) -> PtySessionOptions {
        let mut options = PtySessionOptions::new(self.command).size(self.cols, self.rows);

        for arg in self.args.unwrap_or_default() {
            options = options.arg(arg);
        }
        if let Some(cwd) = self.cwd {
            options = options.cwd(PathBuf::from(cwd));
        }
        // A JS caller's env is the complete child environment: the OS environment of a Bun process still holds
        // what JS deleted from process.env (omo#12157), and a None value is a deletion, never an inheritance.
        if let Some(env) = self.env {
            options = options.exact_env();
            for (key, value) in env {
                options = match value {
                    Some(value) => options.env(key, value),
                    // An `undefined` entry unsets the name, including one this process inherited.
                    None => options.env_remove(key),
                };
            }
        }
        if let Some(timeout_ms) = self.timeout_ms {
            options = options.timeout(Duration::from_millis(u64::from(timeout_ms)));
        }

        options
    }
}

impl From<PtyExit> for NativePtyExit {
    fn from(exit: PtyExit) -> Self {
        Self {
            exit_code: exit.exit_code,
            signal: None,
            cancelled: exit.cancelled,
            timed_out: exit.timed_out,
        }
    }
}

fn to_napi_error(error: PtyError) -> NapiError {
    NapiError::new(Status::GenericFailure, error.to_string())
}
