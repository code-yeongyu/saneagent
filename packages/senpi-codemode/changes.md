## 2026-12-08 - The Python permission core checks the whole module registry (senpi#4507)

### What changed

- `packages/senpi-codemode/src/kernels/py/registry_ledger.py` (new): records every name in the interpreter's module dict and the exact object it maps to, extends that record only through `importlib._bootstrap._find_and_load` for a name absent when its load began, and reports the first name added outside a load or recorded name removed or rebound. A registry left changed while nothing was enforced is recorded again at the next enforced decision. It also pins by identity what admission rests on (the `_find_and_load` binding and the class of `importlib._bootstrap`, the code, defaults, closure contents and globals of its own functions), the `sys` registry attributes and the `sys.meta_path`/`sys.path_hooks` entries; a module-entry mismatch refuses while it stands and a registry restored to the record by identity decides again, while a rebound loader or a changed hook list latches once a decision detects it and is reported at every later decision, even once undone (a change made and undone between two decisions is not observed).
- `packages/senpi-codemode/src/kernels/py/interpose.py`: makes the imports its guarded paths make on first use (`FIRST_USE_IMPORTS`: `importlib.readers`, and from Python 3.13 `importlib.resources._adapters`, which `importlib.resources.files` defers) before the ledger is taken, and every enforced decision refuses through `tamper` when the ledger reports a change; the install-time name comparison and the untyped hook-list refusal are gone.
- `packages/senpi-codemode/src/kernels/py/permission_bridge.py`: `ImportRegistryTamperError`, a `CellPermissionError` carrying the change's kind and key, raised by the new `tamper` argument of `install`.
- `packages/senpi-codemode/src/kernels/py/permission-core.md`: documents the above.

### Why

- Only the names present at install were compared, so a cell holding the real `sys.modules` through a base descriptor could add a name unnoticed (senpi#4507). This must be closed before the core is enforced in production (senpi#6433).

### Why an extension could not handle it

- The interposition layer is the kernel's own permission boundary; it runs before any user code.

### Expected merge conflict zones

- LOW: `interpose.py` `install` signature, `active()` and the registry capture next to `import_codes`; senpi#6433 touches the same file.

## 2026-12-05 - Eval kernels run Git Bash for a bare bash on Windows (Fixes oh-my-openagent#10894, senpi#3990)

### What changed

- `packages/senpi-codemode/src/extension/kernel-path-env.ts`: new `kernelShellEnv`, the shell environment every kernel child gets through the session environment. It keeps the bundled `bun` directory (omo#9362). On win32 it resolves the bash the bash tool uses, in `getShellConfig`'s order: the `shellPath` setting, then `SENPI_GIT_BASH_PATH`, then the Git for Windows install, then `bash.exe` on PATH. The PATH step scans PATH in-process and skips the `System32`/`Sysnative` WSL launcher instead of running `getShellConfig`'s synchronous `where bash.exe` (up to 5 s) while the runtime is created. The `shellPath` setting is read through a callback that runs only on win32, so macOS and Linux read no settings files for it. It puts that bash's directory first, once, only when the directory is a Git-style `bin` that holds `bash.exe` and `sh.exe` and no `find.exe`/`sort.exe`/`timeout.exe` that would shadow System32 for every kernel child. On win32 it also names that bash to the Python kernel (`SENPI_KERNEL_BASH`), even when its directory does not qualify for PATH. A missing bash, a missing configured path, or the WSL launcher changes nothing, and other platforms are unchanged. After the security read: a candidate counts only when it is absolute (a relative `shellPath`, `SENPI_GIT_BASH_PATH` or PATH entry would be the kernel's working directory, a project's own `bash.exe`), the install and PATH steps probe only local drive paths (never a UNC or device path), only the Git install or a configured path may go first on PATH (a bash found on PATH is named, never promoted), the launcher is matched as `<SystemRoot>\System32|Sysnative\bash.exe` after normalizing (or under `C:\Windows`), and on win32 `SENPI_KERNEL_BASH` is always set, empty when there is no bash, so an inherited value never applies. `sessionShellPath(ctx)` reads `shellPath` the way the session's bash tool does: from this session's agent dir, and from project settings only when the project is trusted.
- `packages/senpi-codemode/src/extension/runtime-factory.ts`: the session environment uses `kernelShellEnv({ readShellPath: () => sessionShellPath(ctx) })` in place of the local `bundledBunPathEntry`.
- `packages/senpi-codemode/src/kernels/py/prelude.py`: at startup the kernel reads and removes `SENPI_KERNEL_BASH`, so cells and their children never see it. On Windows a bare `bash`/`sh` in `subprocess.Popen` and `asyncio.windows_utils.Popen` (used by `asyncio.create_subprocess_exec`) argv or command lines runs exactly that bash, and `%%bash`/`%%sh` run it with `-c`, the bash tool's launch, instead of going through cmd.exe. A command line's head may be followed by any whitespace or be quoted. Without a named bash nothing is patched; POSIX is unchanged.
- `packages/senpi-codemode/test/kernel-path-env.test.ts`, `test/py-prelude-windows-bare-shell.test.ts`: Windows lookup is simulated with temp-dir PATHs and fake `bash.exe`/`sh.exe` files, including the Git for Windows install, a configured `shellPath`, `SENPI_GIT_BASH_PATH`, a usr\bin-like directory with coreutils and a WSL launcher ahead of it on PATH; `sessionShellPath` runs against temp agent and project settings, trusted and untrusted. The prelude loads as a module; its helpers, its Windows install (with a stand-in `asyncio.windows_utils`), `%%bash` launch and environment removal run with a host-named fake bash, and a live kernel shows `main()` consumes the name.
- `packages/senpi-codemode/.gitignore`: ignore `__pycache__/` and `*.pyc` so a compiled prelude never gets committed.

### Why

- A default Git for Windows install puts only `Git\cmd` on PATH, so a bare `bash` in a cell resolved to `C:\Windows\System32\bash.exe`, the WSL launcher, and booted the WSL VM. The bash tool never did that because it resolves through `getShellConfig`. In Python, CreateProcess searches System32 before PATH, so the PATH entry alone does not reach list-form `subprocess` calls. The review follow-ups (senpi#3990) removed settings reads off Windows, the blocking `where` call at runtime creation, and the narrow command-line parsing, and covered the Windows install.

### Why an extension could not handle it

- The kernel environment and the embedded Python prelude are built inside this package before any cell runs.

### Expected merge conflict zones

- The `sessionEnv` line in `runtime-factory.ts`, the `%%bash` branch of `_magic_cell`, and `_shell` plus `main` in `prelude.py`.

## 2026-12-08 - The Python permission layer installs on Windows again (senpi#8395)

### What changed

- `packages/senpi-codemode/src/kernels/py/interpose.py`: `capture()` returns a C builtin unchanged and rebinds only Python functions onto frozen globals.

### Why

- Since Python 3.12, Windows `ntpath.isfile` is the C builtin `nt._path_isfile`, which has no `__code__`. `capture(os.path.isfile, ...)` (senpi#8317) raised at host-init, so no Python cell could start on Windows. A builtin reads no module globals, so passing it through leaves nothing for a cell to rebind.

### Why an extension could not handle it

- The interposition layer is the kernel's own permission boundary; it runs before any user code.

### Expected merge conflict zones

- LOW: `capture()` in `interpose.py` `install()`.

## 2026-12-08 - The Python permission core runs exactly what it checked (senpi#6592)

### What changed

- `packages/senpi-codemode/src/kernels/py/exact_arguments.py` (new): converts each cell argument once to an exact built-in (paths through `os.fspath`, descriptors and flags through `int.__index__`, flags through `bool`), copies argv and `posix_spawn` file actions, and binds `Popen.__init__` arguments from its code object.
- `packages/senpi-codemode/src/kernels/py/exact_arguments.py` also copies a spawn's environment, standard handles and `pass_fds` to plain values, and converts integers through their own `__index__`.
- `packages/senpi-codemode/src/kernels/py/trusted_region.py` (new): the original implementations allowed to run authorized (their code objects, captured before interposition) and the code-bearing names they read, re-verified whenever the bypass is honored. The bypass holds only while every frame from the guarded primitive back to the region's entry is trusted or layer code, so cell code reached inside the region, and anything it calls, is checked.
- `packages/senpi-codemode/src/kernels/py/program_path.py` (new): looks a bare program name up once on the PATH the primitive would use and pins the absolute path; the host judges the found path when the cell's PATH finds a different file than the kernel's own.
- `packages/senpi-codemode/src/kernels/py/interpose.py`: every wrapper checks and passes the exact values; modes are judged from exact values; a cwd lock spans each enforced check and run; `perform`'s bypass is limited to the trusted region; `posix_spawn` file actions are checked; spawn environments, handles and descriptors are plain values before the region; PATH lookups (`posix_spawnp`, `exec*p*`/`spawn*p*`, Popen, `pty.spawn`) are pinned.
- `packages/senpi-codemode/src/kernels/py/permission-core.md`: documents the above.

### Why

- Between the host's check and the run, cell code or cell-supplied values could change what ran: rebound helpers inside the authorized region, arguments converted twice, modes judged through the cell's object, and argv or cwd rewritten by another cell thread (senpi#6592). These must be closed before the core is enforced in production (senpi#6433).

### Why an extension could not handle it

- The interposition layer is the kernel's own permission boundary; it runs before any user code.

### Expected merge conflict zones

- MEDIUM: `interpose.py` wrappers (`opening`, `wrap_paths`, `popen_init`, the spawn wrapper, `perform`); senpi#6433 and the senpi#4507 work touch the same file.

## 2026-12-05 - Enforcing sessions refuse JS kernels that cannot enforce (senpi#8177, refs senpi#6574, senpi#8174)

### What changed

- `packages/senpi-codemode/src/kernels/js/enforcement-runtime.ts` (new): `assertEnforceableKernel` throws `JavaScriptEnforcementRuntimeError` (`code: "enforcement_runtime_unsupported"`) when a session's rules are active and the JavaScript kernel runs on the Bun runtime (any isolation; checked first, so the message names running senpi on Node) or is process-isolated.
- `packages/senpi-codemode/src/kernels/js/permission-host.ts`: `admit()` calls it before every kernel start and kernel-tool invocation, so a refused kernel never starts and the cell reports why.
- `packages/senpi-codemode/src/kernels/js/context-manager.ts`: `#startNext` calls it before every queued start, sandbox host entries included, so a cell queued before the rules turned on is refused even when the host did not revoke the kernel.

### Why

- Process-isolated kernels run no permission core, so an enforcing session with process isolation ran cells unchecked. On Bun, `Bun.fetch`, `Bun.plugin` and `Bun.WebView` (and `globalThis.Bun`) cannot be redefined, so a cell could read denied files through the real Bun object by a computed name (senpi#8174).

### Why an extension could not handle it

- `senpi-codemode` is the extension; this is its own kernel admission.

### Expected merge conflict zones

- LOW: `KernelPermissionHost.admit()`.

## 2026-12-05 - Remember recent 12 succeeded %load paths in kernel loss notices (#8167)

### What changed
- `packages/senpi-codemode/src/tool/types.ts` and `packages/senpi-codemode/src/tool/run-eval-cell.ts`: pass `loadedPath: magic.target` on non-isolated `%load` cells into `kernel.run()`.
- `packages/senpi-codemode/src/kernels/shared/kernel-death.ts` and `packages/senpi-codemode/src/extension/kernel-globals-ledger.ts`: add `MAX_LOST_LOADED_PATHS = 12`, `hasLostState`, and `appendLoadedPath` (recency-ordered deduplication, capped at the 12 most recent succeeded `%load` paths per kernel generation), persist `loadedPaths` in `<artifacts>/kernels/<language>-globals.json`, and append `. Loaded: ...` to restart and reload/resume notices when present (leaving notices without `%load` paths byte-identical).
- `packages/senpi-codemode/src/kernels/js/js-globals-lifecycle.ts`, `packages/senpi-codemode/src/kernels/js/context-manager.ts`, `packages/senpi-codemode/src/extension/kernel-replacement.ts`, and `packages/senpi-codemode/src/extension/idle-parking-kernel.ts`: record `loadedPath` on succeeded cells only (ignoring failed/cancelled `%load`s and preserving paths across ordinary cells), include them in loss notices across forced restarts, crashes, idle-park restarts, and session reloads/resumes even when 0 user globals were defined, and clear them on explicit `reset()`.

### Why
- Completes codemode ideal-state gate K3 (#8072): when a kernel generation is lost or replaced, the first result now tells the model up to the 12 most recent succeeded `%load` paths from that generation so it knows which scripts to re-load.

### Why an extension could not handle it
- `%load` target resolution runs in `run-eval-cell.ts`, per-generation persistence lives in `KernelGlobalsLedger`, and loss-notice assembly lives in `kernel-death.ts` and the kernel lifecycle wrappers.

### Expected merge conflict zones
- LOW: `packages/senpi-codemode/src/kernels/shared/kernel-death.ts`, `packages/senpi-codemode/src/extension/{kernel-globals-ledger,kernel-replacement,idle-parking-kernel}.ts`, `packages/senpi-codemode/src/tool/{run-eval-cell,types}.ts` (zero edits to `extension/session-manager.ts`).

## 2026-12-05 - Idle Python kernel 10-minute retirement with GC/trim (#8132)

### What changed
- `packages/senpi-codemode/src/kernels/py/prelude.py`, `packages/senpi-codemode/src/kernels/py/transport.ts`, and `packages/senpi-codemode/src/kernels/py/kernel.ts`: handle `retire-offer` in the Python kernel; retire cleanly when there are zero user globals, zero defined kernel tools, zero live user threads, zero pending asyncio tasks/timers/watchers, and zero live child processes, otherwise run `gc.collect()` + `malloc_trim(0)` (`trim_idle()`) and reply `retire-declined` keeping all state intact.
- `packages/senpi-codemode/src/extension/kernel-replacement.ts`, `packages/senpi-codemode/src/extension/idle-parking-kernel.ts`, `packages/senpi-codemode/src/config/memory-settings.ts`, and `packages/senpi-codemode/src/bridge/protocol.ts`: forward `retireIfIdle` through `ReplaceableKernel` when the underlying kernel supports it and default unset `memory.idleParkMinutes` to **10 minutes** for Python while preserving **30 minutes** for JavaScript (zero edits to `extension/session-manager.ts`).

### Why
- Completes codemode ideal-state gate K1 (#8072, refs #7770): idle Python kernels with zero user globals and no live background work previously stayed resident indefinitely, while JS keeps its 30-minute default retirement (measured <= 5 MB host anonymous RSS and 0 Workers per worked-then-idle session).

### Why an extension could not handle it
- Determining whether a Python interpreter holds user globals, threads, asyncio work, or children and trimming glibc arenas runs inside the Python prelude and kernel lifecycle.

### Expected merge conflict zones
- LOW: `packages/senpi-codemode/src/extension/idle-parking-kernel.ts`, `packages/senpi-codemode/src/extension/kernel-replacement.ts`, `packages/senpi-codemode/src/kernels/py/{kernel,transport}.ts`, `packages/senpi-codemode/src/kernels/py/prelude.py` (zero edits to `extension/session-manager.ts`).

## 2026-12-05 - Lazy (path, mtime)-cached interpreter probing and lazy bridge HTTP server (senpi#8110)

### What changed

- `packages/senpi-codemode/src/interpreters/probe-cache.ts` (new), `packages/senpi-codemode/src/interpreters/detect.ts`, `packages/senpi-codemode/src/extension/runtime-factory.ts`: added a host-process `(resolvedPath, args, mtimeMs)` interpreter probe cache (registered `per-copy-safe` in `scripts/realm-census.json`) and stat-only `peekInterpreterAvailability` so `session_start` spawns zero probe processes and child sessions reuse the host cache.
- `packages/senpi-codemode/src/extension/lazy-bridge.ts` (new), `packages/senpi-codemode/src/extension/session-manager-contract.ts`, `packages/senpi-codemode/src/extension/session-manager.ts`: deferred bridge HTTP server startup until the first non-JS kernel (or explicit `ensureBridgeEndpoint()`), so JS-only sessions open zero listening sockets.

### Why

- senpi#8072 (Wave 2D: L10, L11): eliminates eager `python3 --version` spawns on every session start and eager loopback TCP socket opens in JS-only sessions.

### Why an extension could not handle it

- `senpi-codemode` is the extension; this records its own runtime startup and kernel session-manager changes.

### Expected merge conflict zones

- LOW: `detect.ts`, `runtime-factory.ts`, `session-manager.ts`, `scripts/realm-census.json`, and `test/gate/allowlist.json`.

## 2026-12-05 - JS globals ledger, 50-name lost-globals cap, and details.kernel (#8106)

### What changed
- `packages/senpi-codemode/src/kernels/js/worker-global-sizes.js`, `packages/senpi-codemode/src/kernels/js/worker-runtime.js`, and `packages/senpi-codemode/src/kernels/js/worker-core.js`: collect and emit JS user-defined globals (`globalNames` up to 64 and `globalCount`, covering both `globalThis` own properties and shadowed `senpi.kernel.userScope` bindings while excluding runtime baselines, extension prelude exports, and `__senpi*` internals) on every JS cell result.
- `packages/senpi-codemode/src/kernels/js/js-globals-lifecycle.ts`, `packages/senpi-codemode/src/kernels/js/context-manager.ts`, `packages/senpi-codemode/src/kernels/js/active-cell-control.ts`, `packages/senpi-codemode/src/kernels/js/kernel-memory.ts`, and `packages/senpi-codemode/src/kernels/js/process-memory-host.ts`: wire `KernelGlobalsLedger` directly inside `JavaScriptKernel` (`<artifacts>/kernels/js-globals.json`) and unify JS restart notices and `lostGlobals` across worker crashes, process-mode crashes, forced timeout/interrupt restarts, memory-ceiling recycles, and session reloads/host restarts/resumes, while explicit `reset()` clears the ledger.
- `packages/senpi-codemode/src/kernels/shared/kernel-death.ts` and `packages/senpi-codemode/src/bridge/protocol.ts`: raise `NAMED_LOST_GLOBALS` from 20 to 50, report both remaining and total counts when more than 50 globals were lost (`and N more (T total)`), add `lostGlobalNames` / `isReplacedKernelNotice`, and add optional host-set `lostGlobals` (up to 50 names) to result frames.
- `packages/senpi-codemode/src/extension/kernel-replacement.ts`, `packages/senpi-codemode/src/extension/idle-parking-kernel.ts`, and `packages/senpi-codemode/src/tool/cell-runtime.ts`: propagate `lostGlobals` on restarted results for JS and subprocess kernels, deduplicate idle-park restart notices against inherited cross-generation notices so an idle-parked JS kernel with `artifactsDir` announces lost globals once, and populate `EvalToolDetails.kernel` (`{ restarted, lostGlobals }`).

### Why
- Completes codemode ideal-state gate K2 (#8072): JS kernels previously lost globals silently on forced restarts, worker crashes, idle parks, and session reloads/resumes, lost-global notices truncated at 20 names without stating the total count, and `EvalToolDetails.kernel` remained unpopulated.

### Why an extension could not handle it
- User global enumeration runs inside the JS worker realm, restart/crash/reload persistence lives in the JS kernel and idle-park lifecycle, and `EvalToolDetails.kernel` is assembled by the eval cell result builder.

### Expected merge conflict zones
- LOW: `packages/senpi-codemode/src/kernels/js/context-manager.ts`, `packages/senpi-codemode/src/kernels/shared/kernel-death.ts`, `packages/senpi-codemode/src/extension/idle-parking-kernel.ts`, `packages/senpi-codemode/src/tool/cell-runtime.ts` (zero edits to `extension/session-manager.ts`).

## 2026-12-05 - Enforce deadlines on nested host tool calls with abort and typed timeout errors (senpi#8099)

### What changed

- `packages/senpi-codemode/src/tool/nested-tool-deadline.ts` (new): `withNestedToolDeadline` and `NestedToolTimeoutError` (`code: "nested_tool_timeout"`) enforce a call's explicit `timeout` (seconds), `timeoutMs`, or `timeout_ms` deadline plus a bounded grace buffer (`500 ms` default, `6,000 ms` for foreground `bash` so cooperative partial-result and exit-flush paths win; skipping background lifetime flags on `monitor` and `bash(run_in_background: true)`), clamped to 32-bit `MAX_TIMEOUT_MS` (`2_147_483_647 ms`), or a 30-minute default ceiling when omitted.
- `packages/senpi-codemode/src/tool/nested-tool-call.ts`, `packages/senpi-codemode/src/extension/bridge-tool-call.ts`, and `packages/senpi-codemode/src/tool/cell-handler.ts`: wrap both JS and subprocess nested host tool calls in `withNestedToolDeadline`, guard `onUpdate` in both `nested-tool-call.ts` and `bridge-tool-call.ts` against late zombie callbacks after settlement/abort, and omit misleading schema hints on `nested_tool_timeout` replies.

### Why

- senpi#6189 (senpi#8072 K5): nested host tool calls previously had no generic deadline wrapper, so a tool call that never settled held its kernel cell indefinitely even when the caller passed `timeout: 2`.

### Why an extension could not handle it

- `senpi-codemode` is the extension; this records its own nested tool dispatch and bridge behavior.

### Expected merge conflict zones

- LOW: `runNestedTool` in `nested-tool-call.ts`, `routeBridgeToolCall` in `bridge-tool-call.ts`, and `#deliverToolReply` in `cell-handler.ts`.

## 2026-12-05 - Recover reload-disposed eval runtimes while keeping terminal shutdowns strict (senpi#8095)

### What changed

- `packages/senpi-codemode/src/extension/start-recovery.ts` and `packages/senpi-codemode/src/index.ts`: inspect `event.reason === "reload"` in `session_shutdown`; arm `StartRecovery.sessionReloadShutdown()` on reload shutdown so the next `eval` (including `reset: true`) automatically rebuilds the runtime if `session_start` was missed, while keeping `recovery.sessionEnded()` strict for terminal shutdowns (`quit`, `new`, `resume`, `fork`, or missing reason). Route `withStartRecovery` executions and post-recreation retries through the latest registered `eval` tool `execute` so recovered calls run against the live post-recovery `HandleRegistry`, `EvalDetachedCellManager`, and `onCellSettled` handler rather than the stale pre-reload closure.

### Why

- senpi#7546 (senpi#8072 K6): a disposed session manager must never be a terminal state for a live session after an incomplete reload, while ended sessions must remain disposed.

### Why an extension could not handle it

- `senpi-codemode` is the extension; this records its own lifecycle shutdown and recovery behavior.

### Expected merge conflict zones

- LOW: `session_shutdown` listener in `packages/senpi-codemode/src/index.ts` and `StartRecovery` in `packages/senpi-codemode/src/extension/start-recovery.ts`.

## 2026-12-05 - Guard image payloads/display integrity, cap artifacts at 16 MiB, and cap inline output at 36,864 B (senpi#8092)

### What changed

- `packages/senpi-codemode/src/kernels/js/image-payload-guard.js` (new), `packages/senpi-codemode/src/kernels/js/display-image.js`, `packages/senpi-codemode/src/kernels/js/value-repr.js`, and `packages/senpi-codemode/src/kernels/js/worker-runtime.js`: redact image `dataBase64` fields, `type: "image"` base64 payloads, and raw image bytes in returned values, logs, and JSON display fallbacks into concise placeholders while preserving direct `display(image)` / `display(toolResult)` image attachments and avoiding false positives on BM-prefixed text buffers or non-image base64.
- `knip.jsonc`: remove `packages/senpi-codemode/src/kernels/js/display-image.js#sniffImageMimeType` from `preExistingExports` now that `image-payload-guard.js` imports it.
- `packages/senpi-codemode/src/tool/image-integrity.ts` (new), `packages/senpi-codemode/src/tool/image-resize.ts`, `packages/senpi-codemode/src/tool/image.ts`, and `packages/senpi-codemode/src/tool/cell-runtime.ts`: validate encoded PNG, JPEG, GIF, and WebP integrity before retaining display images; truncated or corrupted images are dropped (never kept in toolResult content) and settle the cell cleanly as an error.
- `packages/senpi-codemode/src/output/artifact-writer.ts` (new) and `packages/senpi-codemode/src/output/streaming-output.ts`: cap spilled cell artifacts at 16 MiB (3 MiB head + omitted-bytes marker + tail) and define `DEFAULT_EVAL_TAIL_BYTES = 16_384`.
- `packages/senpi-codemode/src/config/settings.ts`, `packages/senpi-codemode/src/tool/cell-handler.ts`, `packages/senpi-codemode/src/tool/cell-runtime.ts`, and `packages/senpi-codemode/src/tool/image.ts`: add `outputSink.tailBytes` (default 16,384 B) alongside `headBytes: 20,480` and enforce the 36,864 B inline text ceiling including the truncation notice and artifact pointer.

### Why

- senpi#8072 (C7, C8, C6), code-yeongyu/oh-my-openagent#12185, code-yeongyu/oh-my-openagent#14884: returning screenshot tool results previously serialized ~440 KB of base64 into context, truncated PNGs passed magic-header checks and poisoned every subsequent model turn with 400 errors, spilled artifacts grew without bound, and inline cell text allowed up to 71.7 KB into context.

### Why an extension could not handle it

- `senpi-codemode` is the extension; this records its own JS worker serialization, image validation, output sink, and settings behavior.

### Expected merge conflict zones

- LOW: `outputSink` defaults in `settings.ts`, `#mirrorRaw` in `streaming-output.ts`, `#processImages` in `image.ts`, `#finish` in `cell-runtime.ts`, and `#display`/`formatValue` in `worker-runtime.js`.

## 2026-12-05 - Normalize Python exception codes and settle invalid result frames cleanly (senpi#8088)

### What changed

- `packages/senpi-codemode/src/kernels/py/prelude.py`: `bridge_error()` converts non-`None` `exc.code` values (including integer HTTP status codes from `urllib.error.HTTPError`) to `str` and validates `permissionRule` before emitting the bridge error frame.
- `packages/senpi-codemode/src/bridge/protocol-validation.ts` (new) and `packages/senpi-codemode/src/bridge/protocol.ts`: `validateBridgeMessage()` narrows schema validation errors to the matching message variant by `type` (and `ok`), naming the exact failing field path (e.g. `/error/code`) instead of reporting unrelated `init` fields.
- `packages/senpi-codemode/src/kernels/py/transport.ts`: `#handleLine()` settles the active `cellId` immediately with `BridgeProtocolError` (`code: "invalid_bridge_frame"`) when a `result` frame fails schema validation instead of dropping it until timeout, keeping the Python process and its globals alive.

### Why

- senpi#8019 (senpi#8072 K4): raising `HTTPError(url, 403, ...)` in Python previously emitted numeric `code: 403`, failed bridge validation with a misleading `sessionId, connection` error, and dropped the result frame until the cell timed out and restarted the kernel.

### Why an extension could not handle it

- `senpi-codemode` is the extension; this records its own bridge protocol validation and Python kernel transport behavior.

### Expected merge conflict zones

- LOW: `bridge_error` in `prelude.py`, `validateBridgeMessage` in `protocol.ts`, and `#handleLine` in `py/transport.ts`.

## 2026-12-05 - Attribute real JS and subprocess eval calls (#8086)

### What changed
- `packages/senpi-codemode/src/index.ts`, `packages/senpi-codemode/src/extension/runtime-factory.ts`, `packages/senpi-codemode/src/tool/eval-tool-options.ts` and `packages/senpi-codemode/src/tool/run-eval-cell.ts` select the invocation executor without changing lazy activation or completion bookkeeping. `packages/senpi-codemode/src/extension/bridge-tool-call.ts` and `packages/senpi-codemode/src/tool/nested-tool-output.ts` carry it with the per-cell update binding.

### Why
- JS and subprocess kernels must expose the same nested timings without attributing detached work to a newer turn.

### Why an extension could not handle it
- Codemode owns the per-run secret that connects a subprocess request to its cell.

### Expected merge conflict zones
- LOW: eval runtime construction, invocation options, and subprocess bridge dispatch.

## 2026-12-05 - Optional cell observation fields (#8079)

### What changed
- `packages/senpi-codemode/src/tool/types.ts` defines optional host, scan, admission, truncation and kernel observations. `packages/senpi-codemode/src/tool/cell-runtime.ts` projects existing truncation metadata into kept bytes, total bytes, and the artifact path when available.

### Why
- Consumers can inspect recorded output loss without parsing the text notice; other producers have a shared contract without reporting unmeasured zeros.

### Why an extension could not handle it
- The settled cell result owns the output collector's metadata.

### Expected merge conflict zones
- LOW: `EvalToolDetails` in `packages/senpi-codemode/src/tool/types.ts` and the metadata projection in `packages/senpi-codemode/src/tool/cell-runtime.ts`.

## 2026-12-05 - Written-files scan budget, cwd cache, SIGKILL escalation, and write-hook parity (senpi#8078)

### What changed

- `packages/senpi-codemode/src/written-files/cell-may-write.ts`, `cell-may-write-js.ts`, `cell-may-write-py.ts`, `cell-may-write-tables.ts` (new): conservative static check so cells with no possible workspace write outside `write()`/`tool.write`/`tool.edit` skip baseline and settlement git scans completely.
- `packages/senpi-codemode/src/written-files/cwd-verdict-cache.ts` (new): disk-backed per-cwd verdict cache (`over_budget`, `plain`, `repository`) with TTL and `.git` ancestor invalidation, wired in `packages/senpi-codemode/src/extension/runtime-factory.ts`.
- `packages/senpi-codemode/src/written-files/scan-boundaries.ts`: replaced `execFile` in `createGitRunner` with `spawn` and process-group `SIGTERM` -> `SIGKILL` escalation so a SIGTERM-ignoring git child is killed and settles within 600 ms.
- `packages/senpi-codemode/src/written-files/workspace-scan.ts`, `git-status-parse.ts` (new): enforce one combined deadline across git commands and `fs.stat` batches so slow stat phases feed the same over-budget strike counter; consume and populate the cwd verdict cache.
- `packages/senpi-codemode/src/written-files/tracker.ts`, `recorded-writes.ts` (new), `tracker-diff.ts` (new), `model-call-hold.ts` (new), `window.ts`, `written-files.ts`, `packages/senpi-codemode/src/tool/run-eval-cell.ts`, `packages/senpi-codemode/src/kernels/{py/prelude.py,rb/prelude.rb,jl/prelude.jl}`: record prelude `write()` paths and run write hooks once even after the workspace scan is disabled; resolve `write`/`edit` paths via shared `resolveToCwd`.
- `packages/senpi-codemode/src/written-files/source-file.ts`, `write-hooks.ts`: fatally validate full-file UTF-8 (and reject NUL bytes) via `decodeSourceText` so invalid UTF-8 after 8 KiB is never handed to write hooks.
- `packages/senpi-codemode/src/written-files/model-writes.ts`: track in-flight `startToolCall` promises synchronously so `tool_execution_end` or `turn_start` arriving before `realpath` resolves never leaks a file hold.

### Why

- senpi#7334 and senpi#8072 (L8, S3): eliminate git-scan overhead on read-only cells and over-budget cwds, bound both git children and stat phases under one deadline with SIGKILL escalation, prevent double-hooking `file://` writes, prevent invalid UTF-8 beyond 8 KiB from reaching hooks, and ensure `write()` files still get hooked once even when the workspace scan is disabled.

### Why an extension could not handle it

- `senpi-codemode` is the extension; this records its own written-files subsystem behavior.

### Expected merge conflict zones

- LOW: `packages/senpi-codemode/src/written-files/`, `packages/senpi-codemode/src/tool/run-eval-cell.ts`, `packages/senpi-codemode/src/extension/runtime-factory.ts`.

## 2026-12-05 - Suppress JS assignment echo, cap auto-display at 8 KiB, and warn on un-awaited Promises (senpi#8077)

### What changed

- `packages/senpi-codemode/src/kernels/js/assignment-expression.js` (new) and `packages/senpi-codemode/src/kernels/js/last-expression.js`: `captureLastExpression` skips auto-returning when the final statement is any JavaScript assignment form (`=`, compound assignments, object/array destructuring assignments, member assignments, or logical assignments), so assignment cells emit 0 bytes instead of echoing the assigned value.
- `packages/senpi-codemode/src/kernels/js/worker-indirect-eval.js`, `packages/senpi-codemode/src/kernels/js/value-repr.js` (new), and `packages/senpi-codemode/src/kernels/js/worker-core.js`: `wrapUserCode` reports whether the result came from implicit auto-display vs an explicit `return`; `formatValueRepr` caps auto-displayed values at 8,192 UTF-8 bytes with a `[truncated: <N> bytes total]` marker and replaces nested un-awaited Promises with an explicit guidance placeholder instead of `{}`.
- `packages/senpi-codemode/src/kernels/js/promise-tracker.js` (new), `packages/senpi-codemode/src/kernels/js/kernel-tools-define.js`, and `packages/senpi-codemode/src/kernels/js/worker-runtime.js`: async JS kernel helpers return a `TrackedHelperPromise`; `console.log`/`console.error`/`print` and `display()` emit one-line `await` guidance when given an un-awaited Promise (no `{}` JSON frame for `display(promise)`), and cell completion emits at most one bounded notice (<= 300 B) for helper Promises neither awaited nor returned.

### Why

- senpi#8072 (C4, C5), senpi#8064, senpi#6215: trailing JS assignments like `globalThis.AGG = agg` previously echoed megabytes into tool output, and un-awaited helper Promises stringified as `Promise { <pending> }` or `{}` without guidance.

### Why an extension could not handle it

- `senpi-codemode` is the extension; this records its own JS worker runtime and cell transform behavior.

### Expected merge conflict zones

- LOW: `captureLastExpression` in `last-expression.js`, `wrapUserCode` in `worker-indirect-eval.js`, `#installGlobals`/`#display`/`run` in `worker-runtime.js`, and `runCell` in `worker-core.js`.

## 2026-12-05 - Measure installed nested calls and hooked roundtrips (#8075)

### What changed
- `packages/senpi-codemode/scripts/qa-inproc-latency.ts` samples installed eval tools. `packages/senpi-codemode/scripts/bench-hooked-session.ts`, `packages/senpi-codemode/scripts/bench-scenarios-latency.ts`, and `packages/senpi-codemode/scripts/bench-session.ts` add a separately measured read that runs both hook phases on the target checkout.

### Why
- A synthetic file read can measure the bridge but cannot reveal latency in the session's tool pipeline.

### Why an extension could not handle it
- The comparison must load the base and head sessions independently, outside the extension being timed.

### Expected merge conflict zones
- LOW: scenario registration and target module loading in the codemode benchmark scripts.

## 2026-12-05 - Name workspace-scan wait explicitly on detached and live eval cells (senpi#7543)

### What changed

- `packages/senpi-codemode/src/tool/queued-wait.ts` (new): single phrase builder (`queuedWaitPhrase`, `queuedWaitDetachClause`) for queued/detached cell wait wording (`"workspace"` scan vs kernel readiness).
- `packages/senpi-codemode/src/tool/held-cell-waits.ts` (new): process-local map of active pre-kernel waits keyed by eval tool call id, registered in `scripts/realm-census.json` as `per-copy-safe`.
- `packages/senpi-codemode/src/tool/run-eval-cell.ts`, `cell-runtime.ts`, `detached-cell-contract.ts`, `detached-cell-snapshot.ts`, `detached-eval-result.ts`, `managed-cell.ts`, `render-live.ts`, `render-result.ts`, `types.ts`: record `waitingFor: "workspace"` while awaiting the pre-run written-files scan without emitting an extra update event, and render the workspace-scan wait wording in detach answers, `eval({ action: "list" })`, peeks, and live partial TUI rows.

### Why

- senpi#7535 / senpi#5564 / senpi#8072 (K8): a cell detached while waiting for the pre-run written-files scan previously reported that it was waiting for the kernel to be ready even though the kernel was ready.

### Why an extension could not handle it

- `senpi-codemode` is the extension; this documents its own cell wait-state and rendering changes.

### Expected merge conflict zones

- LOW: pre-kernel wait wrapper in `packages/senpi-codemode/src/tool/run-eval-cell.ts`, `queued-wait.ts`, `held-cell-waits.ts`, and `render-result.ts`.

## 2026-11-22 - A bash run with no output hands eval callers empty text (senpi#7209)

### What changed

- `packages/senpi-codemode/src/tool/tool-result-marshal.ts`: `marshalToolResult` leaves only the empty-output placeholder out of `.text`. Injected nested `AGENTS.md` context, project rules and other model-only notices stay in `.text` as before.
- `packages/senpi-codemode/src/tool/call-capture.ts`: `toolCallResultPreview` skips model-only parts, as the result renderer does.

### Why

- `tool.bash({ command: "true" }).text` was the literal `"(no output)"`, so eval code could not tell empty output from that text and `if (out)` guards misfired.
- The injectors record their context as delivered when it is attached to the result. Through eval the cell's text is how that context reaches the model, so it must not be dropped.

### Why an extension could not handle it

- The marshal and the nested-call preview are this extension's own boundary between a host tool result and what a cell and its row show.

### Expected merge conflict zones

- LOW: the text-part filter at the top of `marshalToolResult` and the part loop in `toolCallResultPreview`.

## 2026-12-01 - A stopped cell closes its WebViews and ends their Chrome; detached cells are turn jobs (senpi#7984)

### What changed

- `packages/senpi-codemode/src/kernels/js/worker-webview.js`: a cell's release closes its views with `ownerStopped`, so the main-thread service retires Chrome once idle; a view stopped before its launch was requested never launches, and one whose launch is in flight is closed when it lands. On a process-isolated kernel, a stopped cell's native views close and, when no view the kernel opened is still open, `WebView.closeAll()` ends that kernel's Chrome. Views of finished cells (kept on `globalThis`) stay session-scoped.
- `packages/senpi-codemode/src/tool/detached-cell-manager.ts`, `packages/senpi-codemode/src/tool/detached-cell-contract.ts`, `packages/senpi-codemode/src/index.ts`: a cell that detaches is recorded as an `eval_cell` run job of the running turn (`registerRunJob` -> `ctx.registerRunBackgroundJob`); the job's stop cancels it with its notice held for the next turn, and the job is released when the cell ends.
- `packages/senpi-codemode/src/tool/eval-cell-not-found.ts` (new): `EvalCellNotFoundError` and `closestCellId`, moved out of `detached-cell-manager.ts`.

### Why

- senpi#7984: a person's Stop must end everything the stopped turn started, the cell's Chrome included, and name the detached cell it stopped.

### Why an extension could not handle it

- senpi-codemode is the extension; this records its own behaviour.

### Expected merge conflict zones

- LOW: the native and proxied constructors in `worker-webview.js`, `detach`/`#settle` in `detached-cell-manager.ts`.

## 2026-12-01 - A stop's process-table reads are no longer killed as the cell's own children (senpi#2881)

### What changed

- `packages/senpi-codemode/src/kernels/js/worker-kill-guard.js`: new `spawnAsEngine(fn)` / `isEngineSpawn()`, a synchronous depth counter marking a subprocess the engine starts for itself.
- `packages/senpi-codemode/src/kernels/js/process-tree.js`, `packages/senpi-codemode/src/kernels/js/windows-tree-kill.js`: the `ps` lookups (and the Windows listing and `taskkill`) that retire a cell's tree start as engine spawns.
- `packages/senpi-codemode/src/kernels/js/worker-shell-capture.js`: `capturedSpawn` never refuses an engine spawn from a released cell or tracks it as a cell child; the kill guard still judges it and the pinned environment still applies.

### Why

- A stop's `ps` lookups ran through the cell-capturing `Bun.spawn` while the cell was active, so they were recorded as its children, and the stop's own release killed them mid-read. On a loaded host both kill legs then read empty output, signalled only the tracked shell, and the shell's forked grandchild escaped to init (the main-run flake in `js-kernel-interrupt-bun` "whole tree is gone").

### Why an extension could not handle it

- The defect is inside the eval kernel's own worker runtime; nothing outside the kernel sees its retirement subprocesses.

### Expected merge conflict zones

- LOW: `capturedSpawn` in `worker-shell-capture.js` and the `ps()` helper in `process-tree.js`; fork-only files.

## 2026-11-30 - A session stop ends every detached eval cell (oh-my-openagent#14390, senpi#7084)

### What changed

- `packages/senpi-codemode/src/index.ts`: answers `session_stop` by stopping every detached eval cell and reporting each as an `eval_cell` item named by its summary.
- `packages/senpi-codemode/src/tool/detached-cell-manager.ts`: `stopAllDetached(reason, { notice })` (the client background stop's method) takes `notice`: `next-turn` (the background stop, unchanged), `wake` (`dispose()`, unchanged) or `none` (the session stop: a stopped cell queues no completion notice). Queued cells are dequeued first; `dispose()` now uses it.

### Why

- A detached cell is where `agent()` fan-outs and workflow runs live. Left running after `/stop all` it kept spawning children, and its cancellation notice (`triggerTurn: true`) would wake the session the user had just stopped.

### Why an extension could not handle it

- Only codemode owns its detached cells and their notification queue.

### Expected merge conflict zones

- LOW: the `CodemodeEvent` union and the `session_shutdown` handler in `index.ts`; `stopAllDetached()` and `dispose()` in `detached-cell-manager.ts`.

## 2026-11-30 - Eval kernels never inherit engine-only names (senpi#7901)

### What changed

- `packages/senpi-codemode/src/extension/runtime-factory.ts`: the kernels' inherited environment is `agentChildEnvironmentOf(process.env)` (JS worker and process kernels, py/rb/jl interpreters, the pip installer, the written-files git runner, JS environments).
- `packages/senpi-codemode/src/kernels/session-env.ts`: `inheritedEnvironmentDelta` removes a name whose inherited value is `undefined` (a withheld name), not only an absent one, so a worker-thread kernel drops it from its `process.env` copy.
- `packages/senpi-codemode/src/config/feature-settings.ts`: `JsIsolationHost` gains `engineOnlyEnv` (from `engineOnlyEnvActive()`), and `resolveJsIsolation` returns `process` whenever it is set, over the `isolation.js` setting and `SENPI_CODEMODE_JS_ISOLATION`.

### Why

- Model code in an eval cell could read variables meant for the engine's extensions only.
- A worker or inline JS kernel runs inside the engine's process: whatever its `process.env` view, its cells read the engine's launch environment through `/proc/self/environ` (measured under Bun and Node on Linux), so while an engine-only list is set the JS kernel must be its own process.

### Why an extension could not handle it

- This is the eval extension's own spawn path.

### Expected merge conflict zones

- LOW: `packages/senpi-codemode/src/extension/runtime-factory.ts` (import and `inheritedEnv`), `packages/senpi-codemode/src/kernels/session-env.ts` (`removedEnv`), `packages/senpi-codemode/src/config/feature-settings.ts` (`JsIsolationHost`, the first line of `resolveJsIsolation`).

## 2026-11-22 - An idle Python kernel reaps children whose Popen handle a cell dropped (senpi#7246)

### What changed

- `packages/senpi-codemode/src/kernels/py/prelude.py`: `main()` runs `subprocess._cleanup()` after each handled message and on a 1 s timed wait on the command queue.

### Why

- CPython collects a child whose `Popen` handle was dropped only when a later `Popen` starts, so an idle kernel kept it as a zombie that `kill(pid, 0)` liveness checks read as alive. The reaper waits only on dropped handles: retained handles and `os.fork`, `os.spawn*` or `pty.fork` children keep their exit status.

### Why an extension could not handle it

- The kernel's own main loop is the only place that runs between cells in the kernel process.

### Expected merge conflict zones

- LOW: the command-queue wait at the top of the loop in `main()` in `prelude.py`.

## 2026-11-29 - An idle JavaScript kernel with nothing alive in it retires itself (senpi#7770)

### What changed

- `packages/senpi-codemode/src/tool/types.ts`: `EvalKernel.retireIfIdle?()`. True: the kernel ended itself because nothing was alive in it and is closed as after `close()`. False: something is alive, or a cell is running or queued; the kernel stays, state intact.
- `packages/senpi-codemode/src/bridge/protocol.ts`: host-to-kernel `retire-offer` and kernel-to-host `retire-declined`.
- `packages/senpi-codemode/src/kernels/js/retire-offer.js` (new) and `worker-core.js`: on `retire-offer` with no cell, tool call or kernel tool, the kernel asks its transport to stop holding the event loop open (`release()`) and arms an unref'd 200 ms timer. With nothing else alive the runtime ends the kernel first; otherwise the timer restores the transport and answers `retire-declined`. A message that arrives during the offer ends it first.
- `packages/senpi-codemode/src/kernels/js/permission-runtime.js`: the worker transport's `release()` unrefs `parentPort` and keeps its listener.
- `packages/senpi-codemode/src/kernels/js/process-control-channel.js` (new) and `process-entry.js`: on the private control fd the channel is read by its own thread instead of a stream on the fd, which cannot let go of the loop without being closed. `release()` unrefs that thread and the fd 1 output thread. Where fd 0 is the channel itself (no libc), the stream stays and an offer is always declined.
- `packages/senpi-codemode/src/kernels/shared/subprocess-queue.ts`: ignores `retire-declined`, which only the JS kernel sends.
- `packages/senpi-codemode/src/kernels/js/worker-slot.ts`: `offerRetire()` holds every host message back while an offer is open, sends them in order on a decline, and takes the worker's end during an offer as acceptance rather than a crash.
- `packages/senpi-codemode/src/kernels/js/context-manager.ts`: `JavaScriptKernel.retireIfIdle()`; on acceptance the kernel closes as `close()` does.
- `packages/senpi-codemode/src/extension/idle-parking-kernel.ts`: a kernel with `retireIfIdle` is only offered retirement when its window elapses; a declined offer re-arms the window, and a cell submitted during an offer waits for the answer. `parkWhenIdle` takes the unset setting: a kernel with `retireIfIdle` gets a 30-minute window by default, any other kernel is left alone. `0` wraps nothing, and `N` wraps every kernel.
- `packages/senpi-codemode/src/extension/session-manager.ts`: passes `memory.idleParkMinutes` through unset instead of reading unset as 0.
- `packages/senpi-codemode/src/config/memory-settings.ts`: the setting's documented meaning.

### Why

- A session that ran one JavaScript cell kept its kernel (a worker thread of 7-15 MB, or a 19 MB process) for as long as the session stayed loaded. The opt-in `memory.idleParkMinutes` closed kernels blindly, ending servers, timers and children a cell left running, so it could not be the default (senpi#7770).
- The runtime's own event loop is the one authority on whether anything is alive. `process.getActiveResourcesInfo()` is always empty on Bun, and a list of wrapped resource kinds would miss whatever it does not wrap.

### Why an extension could not handle it

- The kernel runtimes, their transports and the session's kernel ownership are the codemode extension itself.

### Expected merge conflict zones

- LOW: `scripts/realm-census.json` (process-entry bindings); the control-channel block of `process-entry.js` (the token reader and the `transport` object), `onMessage` in `worker-core.js`, `#publish` and `postMessage` in `worker-slot.ts`, `#park` and `parkWhenIdle` in `idle-parking-kernel.ts`.

## 2026-11-29 - Every bridge route requires the session bearer token (senpi#7681)

### What changed

- `packages/senpi-codemode/src/bridge/http-server.ts`: the bearer check runs before any route; `/permission_check` and `/kill_guard_check` are no longer exempt (`/permission_check` still checks its capability token as well).
- `packages/senpi-codemode/src/kernels/py/kill_guard.py`: `install(port, protected, token)` sends `Authorization: Bearer` on each kill-guard check.
- `packages/senpi-codemode/src/kernels/py/permission_bridge.py`: `initialize(config, port, bridge_token)` sends `Authorization: Bearer` on each permission check.
- `packages/senpi-codemode/src/kernels/py/prelude.py`: both shims get the init connection's token, the one `bridge_post` already uses for `/call`.

### Why

- Two bridge routes answered without the session token while every other route required it.

### Why an extension could not handle it

- The bridge server and the kernel shims are part of the codemode runtime itself.

### Expected merge conflict zones

- LOW: the authorization block in `handleRequest` of `http-server.ts`; `_install_kill_guard` and the `init` branch of `_handle_message` in `prelude.py`.

## 2026-11-22 - Files an eval cell writes go through the write hooks and are listed in its result (senpi#7232)

### What changed

- `packages/senpi-codemode/src/written-files/` (new): `source-file.ts` holds the one definition of a source file (a regular file inside the session cwd, outside `.git`, `node_modules` and the session's artifacts directory, not ignored by the workspace, at most 1 MiB, whose first 8 KiB are UTF-8 text). `workspace-scan.ts` lists the candidates: in a repository through `git status --porcelain=v2` (files that differ from HEAD or are untracked, plus files committed since the previous scan), elsewhere through `git ls-files --others --exclude-standard` against an empty repository kept in the session artifacts, so the workspace's own ignore files apply. `scan-boundaries.ts` is the injected git and filesystem boundary. `tracker.ts` compares a scan before the first live cell starts with one at each settlement. `write-hooks.ts` sends each written file through `ctx.reportToolResult()` as a `write` result. `report.ts` adds the block to the result. `model-writes.ts` records the `write` and `edit` calls the model issues while a detached cell runs.
- Containment and restored files (review findings): `scan-boundaries.ts` confines every stat and read through `workspaceFs()` over the injected `FsAccess`. A candidate's directories are resolved first and its real location must lie inside the real workspace root; the stat and the read use that resolved path, the read refuses a symlink as the last entry (`O_NOFOLLOW`) and returns nothing when the directories resolve elsewhere once it is done. A tracked path below a directory that now links out of the workspace is neither listed, read nor hooked. In a repository `workspace-scan.ts` keeps the previous scan's candidates as candidates, inside the same 5,000-path limit, so a modified tracked file the cell writes back to its HEAD content is listed and hooked; a file the cell deleted is not reported.
- Exclusions, carried candidates and the final entry (second review findings): `workspace-fs.ts` (new) holds `ScanFs` and `workspaceFs()`, the one place that decides whether a path may be stat'd and read: its real location must lie inside the real workspace root and outside `.git`, `node_modules` and the real session artifacts directory, so an in-workspace alias to one of those is not read. A read first lstats the resolved path and reads only when the file it opened is that regular file (same device and inode, checked in `FsAccess.read` before a byte is read), so a last entry swapped for a symlink is not followed where the platform has no `O_NOFOLLOW`; without an inode nothing is read. The open is non-blocking so a FIFO swapped in cannot hold it. `workspace-scan.ts` carries over only the previous scan's tracked candidates (`ScannedFiles.tracked`): an untracked file leaves `git status` only when it is deleted, committed (found by the diff) or ignored, so a file the cell makes ignored is not reported.
- Case, index deletions and a moved last entry (third review findings): `workspace-fs.ts` also excludes a resolved segment that differs from `.git` or `node_modules` only in case when the filesystem resolves both spellings to the same directory (`FsAccess.identity()`, the new device-and-inode lookup that follows links), so a case-insensitive workspace cannot reach its own `node_modules` as `NODE_MODULES` while a case-sensitive one still lists such a directory as ordinary source. `FsAccess.read()` now asks its `accept` callback asynchronously, after the open and before any read, and `workspaceFs()` answers yes only when the path still resolves to the same location, the final entry's real location is that location and an lstat still sees the checked regular file; a last entry replaced by a link to the checked file moved out of the workspace (same device and inode) is therefore not read without `O_NOFOLLOW`. What remains is documented there: the checks bracket the open, not the read, so a file moved out afterwards is read through the descriptor opened while it was inside, and a directory swapped away and back between checks is not seen. `workspace-scan.ts` reads an index deletion (`1 D.`, as after `git rm --cached`) as untracked, reads the commit diff through `--name-status`, and lets neither such a deletion nor a committed one carry a path forward from the earlier scan, so a file taken out of the index and then ignored is neither listed nor hooked.
- Unknown lookups, records git does not write, and hook rewrites (fourth review findings): `FsAccess.identity()` now returns a `PathIdentity` (`found`, `absent` for ENOENT and ENOTDIR, `unknown` for any other failure) instead of a value or undefined. `workspace-fs.ts` lets a case variant of `.git` or `node_modules` through only when one of the two spellings is confirmed absent or both are found to be different directories. A lookup that cannot tell excludes the segment, so a failed lookup of `node_modules` no longer lets `NODE_MODULES/example.ts` be read. In a repository, `workspace-scan.ts` carries an earlier tracked candidate that left `git status` without a record only when one `git --literal-pathspecs ls-files -z --cached -- <paths>` call, under the same deadline and path limit, finds it in the index. `git rm --cached` of a file HEAD does not have writes no deletion record, so before this such a file, once ignored, was still listed and hooked. When git cannot answer, nothing is carried. `tracker.ts` makes a settlement own the files it reports until its write hooks for them return, so a formatter's rewrite is never charged to a cell that settles meanwhile. The claim is taken inside the settling scan's queue slot, so no scan runs between report and claim. A scan that finds an owned file changed leaves it out and keeps its baseline, and after the hook returns, its result is recorded as hooked (`WrittenFilesWindow.hooked()`), also when the hook call failed. `release()` and `close()` drop what is left. No lock is held across the hooks: a hook may call `write` (recorded without queueing) or run an eval cell (its scans queue behind nothing of the hooking cell), so neither can deadlock. A stuck hook holds only its own file, and only until the host's `tool_result` handler deadline (120 s by default). Waiting on the hooks instead was rejected because a hook that runs a cell would wait on itself.
- Claims and cancellation (fifth review findings): a settlement now owns only the files it will send through the write hooks. `selectWrittenFiles()` in `write-hooks.ts` picks them (the first 20 source files, none on a host without the hooks) inside the settling scan's queue slot, and `tracker.ts` claims that same selection, so a change another cell makes to a file the first cell only counted, past the limit or not source, is listed and hooked by that cell instead of being skipped as owned. A file whose hook will not start is let go at once (`WrittenFilesWindow.skipped()`): the cell was cancelled, or the file could not be read back. `reportWrittenFiles()` checks the cell's signal again after reading a file back, so a cell cancelled during that read starts no new hook; a hook already running is not interrupted. A cell that closes while the selection reads its files claims nothing.
- Cancellation during a hook, and names that begin with two dots (sixth review findings): a claim is now pending until its hook is dispatched and started from then on, and `WrittenFilesWindow.start()` in `tracker.ts` is the one place that marks it, called by `reportWrittenFiles()` just before each `tool_result` dispatch. Closing a cell lets go of its pending claims and keeps a started one until that hook returns, fails or reaches the host's handler deadline; the state the hook left is then recorded as hooked. Before, a cell cancelled and closed while a formatter ran let go of that file, so a second cell could list and hook the formatter's rewrite before the first hook returned. `start()` refuses once the cell has closed, so a cell closed while its settlement was still selecting dispatches nothing, whether or not its signal was aborted. The tracker now uses the same rule as `workspace-fs.ts` (`escapesWorkspace()`, which rejects only the parent segment and the paths below it), so a file named `..draft.ts` is released and has its hook's rewrite recorded like any other file.
- Unhooked claims, model writes in flight, and the claim boundary (seventh review findings): the shared baseline now advances per file only for a change that is reported. A claim that ends without its hooks starting (the cell was cancelled, closed, its `start()` refused, or its settlement failed first) puts that file's baseline back through the scan queue, unless a later settlement has already reported a newer change to it, and a cell closed while its settlement was selecting keeps the baseline of the files it listed. Before, such a cell advanced the baseline anyway, so the next cell missed a write no one hooked. A file the cell reports it could not read back keeps the advanced baseline. `model-writes.ts` now holds a model `write` or `edit` call's file from `tool_execution_start`, which the host finishes before the call runs, through its own `tool_result` handlers, until `tool_execution_end` (`WrittenFiles.startToolCall()`, `WrittenFilesTracker.holdForCall()`). A settlement in between skips the file and keeps its baseline, and the end records the state the call left. Before, the tracker learned the path only at the end, so a detached cell settling during the call's hooks listed the file and ran a second hook chain for it. A call whose end never arrives is let go at the next `turn_start`, since a turn starts only once every call of the previous turn has ended. A claim lasts until the whole handler chain for its file returns, not until one handler's deadline, and a write a handler makes after that is reported by whichever cell settles next.
- A model write that starts during a settlement (eighth review finding): a settlement checked ownership once, before it awaited the selection, and claimed and dispatched afterwards, so a model `write` or `edit` that started on a listed file in between could get a second `tool_result` chain from the cell, run on the model's content while the model's own chain was still running. Ownership is now checked again, with no await between the check and the state change, at the selection commit (right after `select` returns, together with the claims) and at dispatch (`WrittenFilesWindow.start()`, now returning `started`, `refused` or `ceded`). `FileOwnership.watchHolds()` records the files model calls take from the settlement's first look to its claims, and a call that takes a claimed file marks the claim contested. A file taken in either window is ceded: no hook, not listed, not counted, and its baseline is kept, so the call's end records what it left and a later change is reported normally. A call that starts while the cell's hook for the file is already running gets its own chain; the cell's contested claim then records nothing when its hook returns, so a failed call's content is reported by the next cell instead of being taken as hooked. The window types and `offWindow()` moved from `tracker.ts` to the new `window.ts`.
- `packages/senpi-codemode/src/tool/run-eval-cell.ts`: a cell opens the check before kernel acquisition, waits for the first scan before its code runs, and settles it after the kernel result with its run budget and idle watchdog paused. The result gains one text part and `details.writtenFiles`. The cell's state is published from the kernel result before that settlement, so a stop, `eval_cells.list` or the wake-source count never waits on the write hooks, and a stop that arrives while they run returns the ended state and cancels nothing.
- `packages/senpi-codemode/src/tool/detached-cell-manager.ts` and `managed-cell.ts`: `complete()` takes the settling result as an optional third argument, makes it the cell's result when it lands (a new cell under the same id supersedes it) and holds the completion notification and `waitForTerminal()` until then; `stop()`, `peek()` and `list()` do not wait. A detached cell's own settlement therefore runs its hooks once, attributed to its own call, whether or not another cell ever runs.
- `packages/senpi-codemode/src/tool/detached-notification-queue.ts`: a pending notification may carry `ready`; it joins a batch only once that resolves, and `flush()` waits for those still waiting. A `ready` that rejects still delivers the notification, with the result the cell has. A detached cell's notification is ready when its own written files settled, so one cell's slow write hook no longer holds back another cell's notification.
- `packages/senpi-codemode/src/written-files/model-writes.ts` and `src/index.ts`: a model `write` or `edit` call takes its hold at `tool_call_ready`, on the path it runs with, and no longer at `tool_execution_start`. A call a `tool_call` handler blocked or redirected therefore never holds the path it was first given, so it cannot take that file from a cell that wrote it (which, with no later cell, left the cell's write unhooked). `tracker.ts` holds the file under the workspace path of its real location as well (`FsAccess.realpath`, the same lookup a scan's containment check uses, which gives the on-disk spelling), so a call that names a file in another case on a case-insensitive filesystem, or through a symlinked alias, holds and records the spelling a scan reports. `WrittenFiles.startToolCall()` and `WrittenFilesTracker.holdForCall()` are now async.
- `packages/senpi-codemode/src/extension/runtime-factory.ts`: one check per session runtime; `createExecuteTool()` reports each nested call that completed without an error, so a file a nested `write` or `edit` took through the hooks is not sent again. On a hand whose loop runs elsewhere the files are listed and no hook runs.
- `packages/senpi-codemode/src/tool/types.ts`: `EvalToolDetails.writtenFiles` (`EvalWrittenFilesDetails`).
- `packages/senpi-codemode/src/index.ts`: subscribes to `tool_call_ready`, `tool_execution_end` and `turn_start` for `model-writes.ts`.
- `packages/senpi-codemode/src/tool/detached-settling.ts` (new), `src/tool/detached-cell-manager.ts`, `src/tool/detached-notification-queue.ts`: a detached cell whose notification waits on its `ready` stays in the codemode wake-source count from the moment it ends until the notification was handed to the notifier (`onDelivered`, called also when settlement or the snapshot fails; one throwing call no longer skips the rest of its batch). The engine takes custody of a notification only at delivery, so without this the run could report done with a notification still owed (fused-equivalence E08). The wake source is used rather than an extension-opened obligation because the engine retires wake-source records when a session is restored, so a process that dies mid-settlement cannot leave the resumed session waiting forever.
- Bounds: one `git` process per scan killed at 500 ms, at most 5,000 changed or untracked paths per scan, at most two scans per cell; three scans in a row that fail or run over budget turn the check off for the session and the cell says so. The first 20 files are listed and hooked, the rest are counted; hook output is capped at 2,000 code points per file and 12,000 per cell.
- A detached cell delivers the same block in its completion notification, which is built from the settled result's text.
- `packages/senpi-codemode/test/gate/allowlist.json`: the eight new modules enter the extension and first-kernel import scopes; the new contract rows are listed.

### Why

- A cell can write through its `write()` helper, `fs`, `Bun.write`, a child process or a Python, Ruby or Julia cell. None of those is a `write` or `edit` call, so the files skipped diagnostics and every write hook extensions register. In a multi-harness build comparison, agents wrote most of their source from eval cells (34 file writes in one run, every file in another).
- Comparing the workspace before and after the cell is the only detection that covers every way of writing. Asking git for the changed set keeps the cost independent of how the cell wrote and bounded on a large repository.

### Why an extension could not handle it

- The cell runner is this extension: only it knows when a cell's code starts and settles, and only it assembles the result the model reads.

### Expected merge conflict zones

- LOW: `executeCell()` in `run-eval-cell.ts` (the open, the wait before `kernel.run`, the settle after `handler.finalize`, the close in `finally`).
- LOW: `complete()`, `#settle()` and `create()` in `detached-cell-manager.ts` (the pending final result).
- LOW: `createRuntime()` and `createExecuteTool()` in `runtime-factory.ts`.
- LOW: `CodemodeEvent` and the `createEvalTool` options in `index.ts`.

## 2026-11-21 - JS eval locates syntax errors in the submitted cell (senpi#7200)

### What changed

- A failed JS cell compilation can report the original line, column and excerpt. A shell heredoc inside a template literal also gets a quoting hint.

### Why

- An unescaped backtick inside a multiline command produced only an engine error. Positions in the generated persistence wrapper do not identify the same column in the submitted cell.

### Why an extension could not handle it

- The codemode extension owns both the compilation step and the eval result; it can distinguish a parse failure from a running cell throwing `SyntaxError`.

### Expected merge conflict zones

- LOW: the JS worker's eval call and the ordinary-cell result path.

## 2026-11-19 - The eval description names eval-only tools first (senpi#7032)

### What changed

- `packages/senpi-codemode/src/prompt/eval-prompt-template.ts`: the `Eval-only tools (...)` line moves from `<prelude>` to right after the description's first line and says the tools are called inside a cell as `tool.<name>(args)`.

### Why

- A host that caps tool descriptions (Claude Code cuts MCP tool descriptions at 4096 chars) dropped the line, which sat at ~char 4.8k: the one place the thread tools are named (oh-my-openagent#14291).

### Why an extension could not handle it

- The eval description is this extension's own template.

### Expected merge conflict zones

- LOW: the head of `EVAL_PROMPT_TEMPLATE` and the `tool.<name>()` entry of its prelude.

## 2026-11-17 - A nested tool result with isError: true counts as a failure (senpi#6906, senpi#6904)

### What changed

- `packages/senpi-codemode/src/tool/tool-result-marshal.ts`: `toolResultIsError` reads the result's own `isError` first and keeps `details.isError` as a fallback.

### Why

- A tool that failed the documented way (`AgentToolResult.isError`, no throw) was a successful nested call: a success tick in the eval cell, its text as the result preview, no `hasError` for the kernel (senpi#6904).

### Why an extension could not handle it

- It is codemode's own reading of nested results.

### Expected merge conflict zones

- LOW: `toolResultIsError`.

## 2026-11-17 - A nested call of a tool with its own renderers is drawn by them (senpi#6903)

### What changed

- `packages/senpi-codemode/src/tool/tool-widgets.ts`: `renderToolCallWidget` takes a `renderers` lookup; for a non-core tool it draws the call with the tool's `renderCall` and the result with its `renderResult` (bounded: call 5 lines, result 5 collapsed / 40 expanded), and keeps the generic row when there are none, the args were truncated, no details were kept, or the renderer throws.
- `packages/senpi-codemode/src/tool/call-capture.ts`, `nested-tool-call.ts`, `cell-handler.ts`: a nested call of a non-core tool with `renderResult` keeps a JSON copy of its result details (at most 16 KiB) on its summary; the six core tools, drawn by codemode's own widgets, keep none.
- `packages/senpi-codemode/src/tool/tool-widgets.ts`: a tool's renderers keep their `state` and last components per nested call across frames (a `WeakMap` keyed by the call's summary), so a renderer that prefetches (the edit row's diff read) does that work once per call, not on every frame.
- `packages/senpi-codemode/src/tool/render-detail.ts`, `render-result.ts`, `src/index.ts`, `src/bridges/schema-bridge.ts`: the lookup is passed from the eval tool's result renderer to the widget; it reads `pi.getAllTools()` once per eval result render, on first use.

### Why

- Every non-core `tool.<name>()` call drew as `tool.<name>(<JSON args>)` plus the raw result preview, so eval-only tools that bring a readable row (omo's thread tools) showed raw fields in a cell (oh-my-openagent#12994).

### Why an extension could not handle it

- The nested rows are codemode's own rendering.

### Expected merge conflict zones

- MEDIUM: `renderToolCallWidget` and the context helpers in `tool-widgets.ts`.
- LOW: `recordToolCall`'s parameter list, `runNestedTool`'s signature, the `renderers` object in `index.ts`.

## 2026-11-17 - The eval description names the eval-only tools (senpi#6886)

### What changed

- `packages/senpi-codemode/src/extension/reachable-tools.ts`: `evalOnlyToolNames(pi)` reads `ToolInfo.evalOnly`.
- `packages/senpi-codemode/src/prompt/eval-prompt.ts`, `src/prompt/eval-prompt-template.ts`, `src/tool/eval-tool.ts`, `src/tool/eval-tool-options.ts`: `evalOnlyTools` adds `Eval-only tools (absent from your direct tool list, reachable only here): ...` under the `tool.<name>(args)` prelude entry; the `tool_schema(name?)` entry states the no-name result `{ tools: [every tool name] }`.
- `packages/senpi-codemode/src/index.ts`, `src/extension/kernel-preludes.ts`: `evalDescriptionKey` covers the prelude docs and the eval-only names, so eval re-registers at turn start when either changes.
- `packages/senpi-codemode/src/bridges/schema-bridge.ts`: `EvalSchemaToolInfo.evalOnly`.

### Why

- A host may replace the whole system prompt and drop the session's eval-only paragraph; the eval description is always read. The tool_schema() doc said "list tool names" while the call returns `{ tools: [...] }`, and a caller that took the keys saw only `tools`.

### Why an extension could not handle it

- This is the codemode extension's own description.

### Expected merge conflict zones

- LOW: the `tool.<name>` and `tool_schema` prelude lines of the template; `registerEvalForRuntime` and the `turn_start` handler in `index.ts`.

## 2026-11-16 - Null spawn options keep the pinned worker environment (senpi#6830)

### What changed

- `packages/senpi-codemode/src/kernels/js/worker-shell-capture.js`: `Bun.spawn(cmd, null)` and an explicit `env: null` (array and object forms, and `Bun.spawnSync`) get the worker's pinned environment view like an omitted `env`; before, `null` options threw outside an active cell and `env: null` passed through to the OS environment (review LOW L1 on #6821/#6828).
- `packages/coding-agent/docs/security.md`: names that only variables whose whole value equals a declared credential are replaced (review LOW L2).

### Why

- senpi#6820: a kernel child must never inherit the OS environment that still holds withheld credentials.

### Why an extension could not handle it

- The spawn capture is this extension's own kernel code.

### Expected merge conflict zones

- LOW: the `env` checks in `capturedSpawn` and `capturedSpawnSync`.

## 2026-11-16 - Kernels never receive a declared credential (senpi#6828)

### What changed

- `packages/senpi-codemode/src/extension/runtime-factory.ts`: the kernel session environment includes the placeholder and proxy route for every declared credential (`withCredentialProxy(process.env)` entries that differ from `process.env`). The session environment overrides each kernel's inherited environment (py, rb, jl subprocesses, js worker and process kernels, `%npm`-style installs), so the value never reaches a kernel or its children.
- `packages/senpi-codemode/src/kernels/js/worker-shell-capture.js`: `Bun.spawn` pins the worker's environment view also when no cell is active, so a spawn from a timer or callback after its cell settled no longer inherits the OS environ that still holds the value (review M1).

### Why

- senpi#6820.

### Why an extension could not handle it

- The kernel environment is built in this extension.

### Expected merge conflict zones

- LOW: the `sessionEnv` line and one new function.

## 2026-11-15 - Detached-cell notices on a hand (senpi#6763, PR #6767)

### What changed

- `packages/senpi-codemode/src/extension/eval-notifier.ts`: `EvalNotifierDeps.loopRemote`; on a hand, the session guards (context, mode, model) belong to the receiving loop, so they are skipped here.
- `packages/senpi-codemode/src/index.ts`: `CodemodeExtensionAPI.isLoopRemote?`, passed to the notifier.

### Why

- A detached eval cell's completion on a hand was dropped: a hand has no session context.

### Why an extension could not handle it

- The notifier guard is inside this extension; the fact that the loop is remote comes from the host's `pi`.

### Expected merge conflict zones

- LOW: the `EvalNotifier` construction in `index.ts`.

## 2026-11-11 - A running eval row never shrinks while nested calls slide through the collapsed window (senpi#6406)

### What changed

- `src/tool/render-blocks.ts`: `PlainTextComponent` keeps a height floor while its cell is live. A render never returns fewer lines than the tallest one so far. The floor resets when the cell stops being live, the width changes, or `syncLiveTicker`'s new layout key changes.
- `src/tool/render-result.ts`: passes the layout key (expanded or collapsed) to `syncLiveTicker`.

### Why

- The collapsed nested-call block keeps the newest five calls, and each row takes one to four lines. A sliding window changed the block's height while calls streamed, and the TUI below it jumped (senpi#6390).

### Why an extension could not handle it

- The eval row's renderer is the codemode package's own component.

### Expected merge conflict zones

- LOW: `PlainTextComponent`'s fields and the end of its `render()`.

## 2026-11-11 - The Python sqlite guard parses SQLite URIs without urllib.parse (senpi#6377)

### What changed

- `src/kernels/py/sqlite_uri.py` (new): `parse_sqlite_uri(uri)` splits a `file:` URI into the percent-decoded path and every `mode` value, following SQLite's URI rules. A `%00` ends the path, key or value it appears in, as in SQLite, so `mode%00=rw` reads as `mode=rw`. It imports nothing and runs with interpose.py's frozen builtins.
- `src/kernels/py/interpose.py`: `database_path` uses `parse_sqlite_uri` instead of `urllib.parse`. A URI counts as in-memory only when every `mode` is `memory`, and as read-only only when every `mode` is `ro`.

### Why

- The guard read `urllib.parse` functions, module globals, a shared `lru_cache` and the `SplitResult` class, and cell code could rebind or poison any of them. On Python 3.11.2 that crashed the guard with a `TypeError`. On 3.12, rebinding `unquote_plus` or patching `SplitResult.path` let a read-only open skip the permission check (#6376).

### Why an extension could not handle it

- The guard is the kernel's own permission interposition.

### Expected merge conflict zones

- LOW: `database_path` and the module loaders at the top of `interpose.py`.

## 2026-11-09 - Eval-exposed tools stay reachable for agent(), output() and the kernel preludes (senpi#6276)

### What changed

- `src/extension/reachable-tools.ts` (new): `reachableToolNames(pi)` = `pi.getActiveTools()` plus every `pi.getAllTools()` entry whose `exposure` is `"eval"`.
- `src/extension/runtime-factory.ts`: `spawns` and `createExecuteTool(...).isToolAvailable` read the reachable set instead of the active list.
- `src/extension/kernel-preludes.ts`: `activeKernelPreludes` keeps the kernel prelude of a reachable (active or eval-exposed) tool.
- `src/bridges/schema-bridge.ts`: `EvalSchemaToolInfo.exposure` (optional), the field the host's `getAllTools()` already reports.

### Why

- The session withholds an eval-exposed tool from the model whenever eval is registered, so it is absent from the active list while `executeTool` still reaches it. With the task tool family declaring `exposure: "eval"` (Q 2026-11-09, the omo plugin), `agent()`/`output()` threw `AgentUnavailableError`, the eval prompt lost its spawn helpers and the tool's kernel prelude vanished.

### Why an extension could not handle it

- This is the codemode extension itself.

### Expected merge conflict zones

- LOW: the `activeTools` lines of `createRuntime` and `createExecuteTool` in `runtime-factory.ts`.

## 2026-11-09 - Hide the console window for codemode installer and kernel spawns on Windows (senpi#3965)

### What changed

- `packages/senpi-codemode/src/environments/js-installer.ts`: the installer spawn (npm/pnpm) now passes `windowsHide: true`.
- `packages/senpi-codemode/src/environments/py-installer.ts`: the interpreter spawn (python/pip) now passes `windowsHide: true`.
- `packages/senpi-codemode/src/kernels/shared/subprocess-process.ts`: the default kernel subprocess spawn now passes `windowsHide: true`.

### Why

- Installers, interpreters, and kernel children can all be console-subsystem exes on Windows; without `windowsHide` each start flashed a console window.

### Why an extension could not handle it

- The spawns are the codemode package's own environment/kernel lifecycle, not an extension surface.

### Expected merge conflict zones

- LOW: one options line in each of three codemode files.

## 2026-11-09 - A settled nested tool's lines stay in the eval live update until the cell replaces them (senpi#6257)

### What changed

- `src/tool/nested-tool-output.ts`: `drop()` keeps the settled call's last text as the one held text (only the newest settled call is held, so a cell that settles many calls without printing keeps one tail); a live call's next text, `releaseSettled()` and `clear()` remove it; `appendTo`/`appendLines` show it before the live calls.
- `src/tool/cell-runtime.ts`: the cell's own output chunk releases held nested lines before it is appended; `nestedToolSettled` no longer emits an update of its own (settling changes nothing on screen). `#finish` still clears everything, so the cell's result never contains nested output.
- `test/eval-nested-tool-updates.test.ts`: 200 settled calls without cell output leave only the last call's tail held; after the last nested tick is live, no update may show the running cell with neither the ticks nor the cell's own output.

### Why

When a nested tool that streamed lines settled, the cell emitted one live update showing only its header (the throttled update scheduled by the last tick, or the settle itself), about 10 ms before the cell's own output or completion. Clients rendering every update showed the lines, an empty running cell for one frame, then the lines again (a desktop client measured the blank at 50-103 ms in 4 of 5 runs).

### Expected merge conflict zones

- LOW: `nested-tool-output.ts` and `cell-runtime.ts` (`nestedToolSettled`, `dropNestedTool`, the collector's `onChunk`).

## 2026-11-06 - JavaScript kernel defaults to process isolation on bun hosts (senpi#6095)

### What changed

- `packages/senpi-codemode/src/config/feature-settings.ts`: `resolveJsIsolation` takes the host (`currentJsIsolationHost`: the runtime name of `process.execPath` and `process.platform`) and, with no file or environment value, returns `defaultJsIsolation(host)`: `process` when the host's executable is `bun` on a non-Windows platform, else `worker`. The environment still wins over the file and the file over the host default.
- `packages/senpi-codemode/src/kernels/js/runtime-name.ts` (new): `runtimeNameOf` moved out of `process-worker.ts`, which re-exports it, so the settings module does not import the kernel graph.
- `packages/senpi-codemode/README.md`: the isolation section and the settings table describe the host-dependent default.
- `.agents/skills/senpi-qa/scenarios/fused-equivalence/golden/{linux-x64,darwin-arm64}/E{08,16,20}.json`: the B0 goldens of the three cases that run eval cells, recorded with a bun child runtime, now carry the new default's shape: every eval `runtime` block gains `isolation: "process"` (124 blocks) and E16's memory readings report `measure: "footprint"` instead of `"heap"` (7 per platform). No other golden field changes.
- `packages/senpi-codemode/test/gate/allowlist.json`: a `senpi#6095` node records the fourteen new gate keys as reviewed additions (twelve contract titles, the new `runtime-name.ts` module in the extension and firstKernel import maps); the frozen baseline is unchanged.

### Why

- senpi#6094: a bun-hosted TUI session dies with `SIGBUS`/`SIGTRAP`/`SIGSEGV`/`SIGABRT` on its `WebWorker::create` thread, the codemode JavaScript kernel's `Worker`, several times a day; one frame is the cross-thread stack-sanitizer class of code-yeongyu/oh-my-openagent#12369. The class is open upstream (oven-sh/bun#41857, oven-sh/bun#43663) and Bun 1.4.4 is the newest release. A kernel in its own process cannot take the session down, and the opt-in process mode already settles the crashed cell with the signal and restarts the kernel for the next one.
- A Node.js host keeps the worker thread (its `worker_threads` are not the faulting runtime). A compiled binary keeps it too: its executable cannot run `process-entry.js`, so process mode there needs a `bun` or `node` on `PATH`, which only an explicit setting should ask for. A Windows bun host keeps it as well: the crash evidence is macOS, and the process kernel's Windows channel (no libc; cell output shares the frame channel) has no CI coverage, so the mode stays opt-in there (review finding on this PR).
- This reverses the 2026-09-30 codemode plan call that kept the worker default with process isolation opt-in; that call predates the production crashes.

### Why an extension could not handle it

- The default is read by the builtin codemode session manager and runtime factory before any session kernel starts; an extension cannot choose the mode a session's `eval` kernel is created with.

### Expected merge conflict zones

- LOW: the `resolveJsIsolation` signature in `feature-settings.ts`; the import block of `process-worker.ts`; the README isolation section and settings table.

## 2026-11-03 - Full eval guidelines for the Opus and Fable presets (senpi#5665)

### What changed

- `packages/senpi-codemode/src/prompt/eval-prompt.ts`: `buildEvalPrompt` also returns `fullPromptGuidelines`, the pre-#5342 per-dialect batching line and reset line.
- `packages/senpi-codemode/src/tool/eval-tool.ts`: passes them as the eval tool's `fullPromptGuidelines`.

### Why

- A beta tester reported that Opus 5.5 got slower and less capable after the senpi#5335 diet (#5342) shipped. Q's order: revert the diet only for the Fable and Opus presets; every other model keeps it.

### Why an extension could not handle it

- The text lives in builtin prompt generators, builtin tool definitions, and builtin extension prompt hooks, and the preset that selects the wording is a builtin extension.

### Expected merge conflict zones

- LOW: the eval prompt parts and the tool definition.

## 2026-11-01 - System prompt diet, shared modules (senpi#5335)

### What changed

- `packages/senpi-codemode/src/prompt/eval-prompt.ts`: the per-dialect batching guideline is removed (each dialect's description already carries it) and the remaining guideline keeps only the kernel memory notice rule.
- Terse pass: the kernel memory notice guideline in `packages/senpi-codemode/src/prompt/eval-prompt.ts` is shortened.

### Why

- senpi#5335: the batching guideline and the reset rule restated the eval description.

### Why an extension could not handle it

- The eval tool definition owns its guidelines.

### Expected merge conflict zones

- LOW: `promptGuidelines` in `buildEvalPrompt`.

## 2026-10-31 - eval infers an omitted run language when it is unambiguous (senpi#5154)

### What changed

- `packages/senpi-codemode/src/tool/eval-language-inference.ts` (new): `inferEvalLanguage` fills an omitted run language with the only enabled kernel, or, when exactly js and py are enabled, with `classifyEvalCode`: a strong marker of one language (py: `def name(`, a plain `import x` / `from x import y` line; js: `await` on a call, a template literal, `JSON.`/`Object.`/`Array.`, `const`/`let`, `=>`, `console.log(`, ESM imports) and no strong or weak signal of the other. `print(` is no signal, since the prelude gives both runtimes `print`. Any conflict fills nothing.
- `packages/senpi-codemode/src/tool/eval-argument-validator.ts`: the eval validator fills the language before its missing-field check, records the fill as `language_inferred`, and drops a caller-sent `language_inferred`. An explicit language is never changed. A filled call that still fails validation reports the caller's own arguments.
- `packages/senpi-codemode/src/tool/eval-request.ts`: `parseEvalRequest` applies the same inference for direct callers and carries `language_inferred` on the run request; a `language_inferred` argument counts only on an object the validator filled.
- `packages/senpi-codemode/src/tool/eval-tool.ts`: a run whose language was inferred leads its result with `language_inferred: <lang> (<basis>)`.

### Why

- senpi#5154: a run call that omitted language always failed with the teaching error, even when the kernel could not be anything else, and a weaker tool-calling model could repeat that omission many times.

### Expected merge conflict zones

- LOW: the language checks in `parseEvalRequest`, the validator closure from senpi#5150, and `execute` in `createEvalTool`.

## 2026-10-30 - Restore Windows Python startup assets and builtin helpers (senpi#4955, senpi#5048)

### What changed

- `packages/senpi-codemode/src/kernels/py/path_identity_windows.py`: rebuild only Python lexical functions with private globals, retaining native builtin helpers directly and preserving function defaults.
- `.github/workflows/ci.yml`: copy every Python runtime sibling into the isolated compiled Python host, rather than copying only `prelude.py`.
- `packages/senpi-codemode/test/py-canonical-parity.test.ts`: simulate a builtin `ntpath.normpath` and poison module attributes after capture.
- `packages/senpi-codemode/test/py-packaged-assets.test.ts`: compare the actual CI sidecar copy selection with the runtime Python asset set.

### Why

- CPython's builtin `ntpath.normpath` has no `__code__`. The isolated CI host also omitted the permission bridge and path-identity siblings required by the prelude.

### Why an extension could not handle it

- Permission identity capture runs before user cells, and the isolated host's runtime files are selected by CI before startup.

### Expected merge conflict zones

- LOW: Windows lexical-helper capture and the isolated Python host copy step.

## 2026-10-31 - A mistyped detached cell id names the one close known id (senpi#5153)

### What changed

- `packages/senpi-codemode/src/tool/detached-cell-manager.ts`: `EvalCellNotFoundError` takes an optional suggestion; the unknown-id lookup behind `peek`, `stop` and `waitForTerminal` compares the requested id with every live, interrupting and retained settled id and appends `did you mean "<id>"?` when exactly one is within a quarter of the id's length in edit distance (at least one edit). No close id or a tie leaves the message byte-identical; `errorCode` stays `eval_cell_not_found`.
- `packages/senpi-codemode/test/eval-cell-id-suggestion.test.ts`: match on a settled cell (peek), match on a live cell (stop), no match, and an ambiguous tie.

### Why

- Cell ids are long opaque strings; a weaker tool-calling model often drops or swaps a character when copying one and then repeats the same wrong id.

## 2026-10-31 - eval validates a run call's missing fields first (senpi#5138)

### What changed

- `packages/senpi-codemode/src/tool/eval-argument-validator.ts` (new): `registerEvalArgumentValidator` registers the eval schema's argument validator. A run call (`action` omitted or `"run"`) missing `language`, `code` or `summary` (absent, null, or a blank summary) fails with one `required` error per missing field, in that order, carrying the eval teaching text (`language` names the enabled languages). Every other call goes through the generic `validateToolArguments` path and its coercion unchanged; when that fails, the generic path's own error is rethrown, so the message (including its `Received arguments` block) is exactly what the schema gets without a registered validator.
- `packages/senpi-codemode/src/tool/eval-request.ts`: `evalRunFieldRequiredMessage` is the single source of the three run-field teaching errors, shared by validation and `parseEvalRequest`.
- `packages/senpi-codemode/src/tool/eval-tool.ts`: `createEvalTool` registers the validator for its schema.

### Why

- senpi#5138: a run call missing `language` got the generic anyOf dump (every branch's failure), and the eval-specific error in `parseEvalRequest` was never reached because validation failed first.

### Expected merge conflict zones

- LOW: one import and one call in `createEvalTool`.

## 2026-10-29 - Preserve executable group-signal detection while ignoring inert shell text (senpi#3019)

### What changed

- `packages/senpi-codemode/src/kernels/js/group-signal-notice.js`: blank quoted literals, comments and inert heredoc text before scanning, while preserving executable command substitutions and shell scripts. Substitution boundaries skip shell comments and distinguish case-pattern closers from the substitution's closing parenthesis. Honor escaped ANSI-C quotes and share a finite work and nesting budget; conservatively apply the existing raw patterns when a limit is reached.
- `packages/senpi-codemode/test/group-signal-notice.test.ts`: retain the quoted-text and executable-substitution cases and cover nested case patterns, ANSI-C quoting, hostile nesting, repeated scan work, oversized text and unclosed substitutions. Keep group-signal notices after exhausted masking, including long heredocs and all three raw patterns.
- `packages/senpi-codemode/test/gate/allowlist.json`: register the corresponding additive detector contracts under `senpi#3019`.

### Why

- `packages/senpi-codemode/src/kernels/js/group-signal-notice.js`: regex-only scanning warned about inert quoted text. Quote masking must preserve executable substitutions and ANSI-C quote boundaries without letting deeply nested or repeatedly scanned text exhaust the worker's stack or work budget. Exhaustion must not hide a real group signal that the existing raw patterns identify.

### Why an extension could not handle it

- `packages/senpi-codemode/src/kernels/js/group-signal-notice.js`: the eval worker's spawner wrappers classify the command before running it; extensions cannot replace this internal detector.

### Expected merge conflict zones

- `packages/senpi-codemode/src/kernels/js/group-signal-notice.js`: substitution boundaries, quote-blanking helpers and shared advisory scan limits.
- `packages/senpi-codemode/test/group-signal-notice.test.ts`: detector table cases.
- `packages/senpi-codemode/test/gate/allowlist.json`: the `senpi#3019` contract block.

## 2026-10-29 - Eval-kernel WebKit Bun.WebViews are served from the main thread (senpi#4794)

### What changed

- `packages/senpi-codemode/src/kernels/js/worker-webview.js`: `needsMainThread()` routes every kernel `Bun.WebView` to the main-thread WebView service, the macOS default WebKit backend included; only a process-mode kernel keeps native views, because its cells already run on the child's main thread.
- `packages/senpi-codemode/src/kernels/js/worker-webview.js`: the proxied view exposes `goBack()`/`goForward()`, the names `Bun.WebView` has; it had `back()`/`forward()`, which no real view answers, so a proxied view could not walk its history.
- `packages/senpi-codemode/test/js-kernel-webview.test.ts`: a default-backend view walks its history with `goBack()`/`goForward()`; the default-backend case expects a proxied view on every platform, and two darwin cases cover a fresh view after a kernel reset and two kernels driving WebKit views at once.

### Why

- Bun's WebKit host client is one per process, bound to the thread that first spawns it, and settles every view's replies in that thread's heap (oven-sh/bun#47334). A second kernel worker's WebKit views corrupted the process heap (omo sessions died with SIGSEGV), and after the binding worker exited every later view failed with `Failed to spawn WebView host process`.

### Why an extension could not handle it

- The kernel's `Bun` stand-in and its WebView routing are installed inside the kernel worker by codemode itself, before any extension code runs in a cell.

### Expected merge conflict zones

- LOW: the `goBack()`/`goForward()` methods in `worker-webview.js`; `needsMainThread()` and the header comment in `worker-webview.js`; the default-backend case in `js-kernel-webview.test.ts`.

## 2026-10-26 - Python eval permission enforcement (senpi#4392, part of #4309)

### What changed

- `packages/senpi-codemode/src/kernels/py/interpose.py` and `packages/senpi-codemode/src/kernels/py/permission_bridge.py`: install Python API wrappers and synchronous, invocation-authenticated checks before user code. Cover process creation, mode-aware files and descriptors, filesystem mutations, listing, SQLite, loader sources, and package resources.
- `packages/senpi-codemode/src/kernels/py/permission-host.ts`, `packages/senpi-codemode/src/kernels/py/kernel.ts`, `packages/senpi-codemode/src/kernels/py/kernel-contract.ts`, `packages/senpi-codemode/src/kernels/py/kernel-tools-host.ts`, `packages/senpi-codemode/src/kernels/py/transport.ts`, and `packages/senpi-codemode/src/kernels/py/prelude.py`: carry host-minted tokens through cells and callbacks, publish read-only mapped authority words, cancel pending checks, and gate replacement on observed interpreter exit.
- `packages/senpi-codemode/src/bridge/permission-check.ts` and `packages/senpi-codemode/src/bridge/http-server.ts`: add the nonce-bound permission-check route without using the owner's bridge bearer.
- `packages/senpi-codemode/src/kernels/js/permission-slots.d.mts`: add `read` and `ls` to the shared operation type without changing the JavaScript slot protocol.
- `packages/senpi-codemode/src/kernels/shared/subprocess-contract.ts`, `packages/senpi-codemode/src/kernels/shared/subprocess-kernel.ts`, `packages/senpi-codemode/src/kernels/rb/kernel.ts`, and `packages/senpi-codemode/src/kernels/jl/kernel.ts`: refuse Ruby and Julia cells while enforcement is active, including queued-cell admission.
- `packages/senpi-codemode/src/kernels/py/permission-core.md`: document transport, lifetime, engine provenance, and integration ownership. The Python API matrix, lifetime tests, and unsupported-kernel tests provide RED/GREEN coverage.
- Review fold: capture private stdlib dependencies and JSON/socket primitives; cover native `posix`/`nt` aliases, direct builtin/dynamic extension loading, path metadata mutations, and base-descriptor registry writes. Keep inactive copied contexts and background tasks usable after their originating cell settles. Load engine assets without bytecode-cache writes and keep the raw FileIO constructor out of the adapter's MRO. The import registries (`sys.modules`, `sys.meta_path`, `sys.path_hooks`) are never replaced: CPython's C-level import reads the interpreter's own module dict rather than the `sys` attribute, so any substitute diverges from it and modules first imported in a cell become invisible to C importers. Cells reach the registries only through views that refuse mutation, and every enforced decision re-verifies that they are still the interpreter's own objects with their captured entries.
- `packages/senpi-codemode/test/gate/allowlist.json`: approve the 468 measured additive contracts owned by this PR without editing the frozen compatibility baseline or inherited stack approvals.

### Why

- Python code could previously perform operations that the user's configured tool deny rules would refuse. Kernel-tool callbacks also need their own authority lifetime rather than borrowing the current cell.
- Revocation must invalidate new operations immediately and must observe interpreter exit before admitting a replacement. Ruby and Julia cannot yet provide equivalent API coverage and therefore fail closed only when enforcement applies.

### Why an extension could not handle it

- Interposition must precede user code inside the interpreter, while invocation tokens, the bridge, authority publication, and process retirement belong to the kernel host. The permission extension supplies the decision service and reload events through the typed seam; it cannot retrofit these boundaries from outside a running cell.

### Expected merge conflict zones

- Python bootstrap, init/run frames, callback dispatch, and retirement in the listed Python files; the HTTP bridge route table; Ruby/Julia startup options and shared subprocess admission.
- The `CellOperation` union may overlap the JavaScript API-coverage stack member. No slot layout or transition changes are included.
- Known limitation: reads performed by the runtime's native module resolver (bare packages, tsconfig aliases, package.json #imports, symlinked packages) are not covered by this work; tracked in #4380.

## 2026-10-29 - Python cells send executed spellings and canonical identity (senpi#4392)

### What changed

- `packages/senpi-codemode/src/kernels/py/interpose.py`: preserve the written and cwd-joined executed spellings, including directory-descriptor listings, and compute canonical identity before sending the request. Invalid UTF-8 input retains the existing wire-contract handling.
- `packages/senpi-codemode/src/kernels/py/path_identity.py`, `packages/senpi-codemode/src/kernels/py/path_identity_posix.py`, and `packages/senpi-codemode/src/kernels/py/path_identity_windows.py`: mirror the JS version-1 ancestor climb, dangling links, missing tails, native casing, Darwin NFC normalization and per-volume case probe. Captured native primitives follow the hosting runtime. Inputs without a proven local representation omit canonical identity and retain host fallback.
- `packages/senpi-codemode/src/bridge/permission-check.ts`: admit validated canonical and unresolvable fields alongside the written and executed paths. The permission service uses its existing shared version check.
- `packages/senpi-codemode/src/kernels/py/permission-host.ts` and `packages/senpi-codemode/src/kernels/py/permission_bridge.py`: carry the hosting runtime into canonicalizer initialization.
- `packages/senpi-codemode/src/kernels/py/permission-core.md`: document the identity contract and explicit fallback classes.
- `packages/senpi-codemode/test/py-kernel-permission-path-identity.test.ts`: the Python dimension of the rule-spelling x request-spelling table (symlinked directory and file, relative spelling, `link/../x`, `os.chdir`, case and Unicode-form aliases where the volume folds them, directory listings through a path and through a directory descriptor, the lossy-bytes refusal), under an active deny and an inactive kernel.

### Why

- Python and JavaScript cells need the same path-identity decision when the resolver cannot start. The interpreter knows its executed spelling and can supply the versioned native identity independently of that worker.

### Why an extension could not handle it

- The executed spelling and native primitives belong to the Python kernel. The bridge must preserve their versioned result for the existing permission service.

### Expected merge conflict zones

- `packages/senpi-codemode/src/kernels/py/interpose.py` (`install` captures, `path_input`), the Python native identity modules and bootstrap fields, and `packages/senpi-codemode/src/bridge/permission-check.ts` (input field admission).

## 2026-10-26 - Extend JS eval operation permission checks (senpi#4391)

### What changed

- `packages/senpi-codemode/src/kernels/js/interpose.js`: install operation families before builtin namespaces and hand engine-owned originals to their consumers once.
- `packages/senpi-codemode/src/kernels/js/interpose-fs.js`, `packages/senpi-codemode/src/kernels/js/interpose-resources.js`, and `packages/senpi-codemode/src/kernels/js/interpose-paths.js`: check filesystem operations, both-path effects, numeric open flags, and per-worker resource grants.
- `packages/senpi-codemode/src/kernels/js/interpose-process.js`: check actual shell text and shell-quoted argv for process APIs and Bun shell calls.
- `packages/senpi-codemode/src/kernels/js/interpose-bun.js`: check Bun file methods, writers, listing, file fetches, and mappings. Check file sources entering native writes, Response/Request bodies, fetch, Blob/File constructors, FormData and `Bun.serve` route/static maps while preserving memory-backed Blob operations.
- `packages/senpi-codemode/src/kernels/js/interpose-bun.js` and `packages/senpi-codemode/src/kernels/js/interpose-process.js`: decide every file handle by the intrinsic path read through the native `name` getter captured at startup, so a copied handle or a per-instance `name` override reaches the same decision, and close `Bun.write` destinations and parts, `BunFile` write/writer/delete/unlink, and `Bun.spawn`/`Bun.spawnSync` stdio redirects. A file-backed handle whose path cannot be read neither receives bytes nor hands any out.
- `packages/senpi-codemode/src/kernels/js/interpose-process.js`: decide each `Bun.spawn`/`Bun.spawnSync` redirect in both of the forms that can carry it. Bun gives an explicit `stdio[i]` entry priority over the matching `stdin`/`stdout`/`stderr` key, so each named key and each array slot is now decided on its own instead of one standing in for the other, and every slot is decided, not only the first three. A slot at index 3 or above has no named option and reaches the child as an ordinary descriptor it can both read and write, so it is decided in both directions.
- `packages/senpi-codemode/src/kernels/js/interpose-bun.js`: walk nested `Bun.serve` route values. A route may be a per-method map (`{'/f':{GET: handle}}`) that Bun reads the handle out of exactly like the flat form, so nested values are decided the same way the top-level ones are.
- `packages/senpi-codemode/src/kernels/js/interpose-bun.js`: decide reads of a handle whose path cannot be read at all. A clone of an fd-backed `BunFile` keeps the file and loses the grant and the intrinsic path that could name it, so it is refused rather than allowed; a memory-backed Blob carries no file, answers nothing from the native `stat`, and is untouched.
- `packages/senpi-codemode/src/kernels/js/interpose-bun.js`: decide `size`, `lastModified`, `exists` and `stat` on the stand-in handed out for a read-denied path, so metadata about the file is refused the way its content is.
- `packages/senpi-codemode/src/kernels/js/interpose-modules.js` and `packages/senpi-codemode/src/kernels/js/interpose.js`: keep a cell's own worker transparent to itself. A user worker's script reaches its own `workerData` and `parentPort` through `node:worker_threads`, which #4387 guarantees, so the module is treated as a capability only in the cell context; sealing it in every worker left such a script unable to read the data it was started with.
- `packages/senpi-codemode/src/kernels/js/interpose.js`, `packages/senpi-codemode/src/kernels/js/permission-runtime.js` and `packages/senpi-codemode/src/kernels/js/permission-host.ts`: hand a user worker started under an active token the guarded `Worker` through `require` and through `import` alike. Bun copies a builtin's ESM namespace from the module object at the worker's first import and never refreshes it (`module.syncBuiltinESMExports()` does not reach it, and a resolver plugin never sees `node:` specifiers), so swapping the constructor later left `import` handing out the raw one, and a grandchild started through it wrote a file the rule denied. The host now marks such a worker as enforced, and its entry puts a non-writable, non-configurable forwarder on the module before any namespace exists; the forwarder constructs the guarded class, so deleting or overwriting it cannot reach the raw constructor. Every other context, including a kernel with no permission rules, keeps the engine's own `Worker` on the module, with `eval: true`, `.once` and `threadId`.
- `packages/senpi-codemode/src/kernels/js/interpose-modules.js`: refuse only the `node:worker_threads` bindings that escape the interposition, and only when the decision refuses. The guard decides first: with nothing enforced the cell gets the engine's own module, export for export, exactly as `import()` returns it, so no-rules behaviour is unchanged. When the decision refuses, `require` hands back a frozen namespace of `MessageChannel`, `MessagePort` and `BroadcastChannel`, which grants nothing a cell cannot already reach through `globalThis`, while `Worker`, `parentPort` and `workerData` stay absent, because the raw `Worker` would spawn an uninterposed one. `import` and `process.getBuiltinModule` cannot substitute a namespace, so under enforcement they refuse the module outright.
- `packages/senpi-codemode/src/kernels/js/permission-slots.mjs`: keep waiting when a park ends on something other than the answer. The host claims a slot before it decides and that claim does not notify, so a worker that parked after the claim woke on a state carrying no answer and reported the check as interrupted, refusing an operation the decider had allowed. The requester now waits while the slot is still its own request or held by the host, bounded by the same deadline; only a timeout or a foreign state ends the wait.
- `packages/senpi-codemode/src/kernels/js/permission-host.ts`: hold an invoker binding per retained token instead of losing track of it. A released live token with no deny rules was dropped from the registry without giving its binding back, so only worker retirement could clear it. The binding now ends with the token, and closing the kernel ends every token it still holds. It does not end earlier: a token released alive is still alive, because #4387's rule keeps a settled continuation's async resources, so until the kernel closes that invoker can still revoke and retire the owner's kernel. That residual is the invariant #4390 pins, a settled cross-session continuation stays revocable by its invoker, and it cannot be narrowed by tying the binding to the continuation itself, because the runtime reports no such event: `node:async_hooks` `createHook` emits no init or destroy callbacks under Bun 1.4.4.
- `packages/senpi-codemode/src/kernels/js/interpose-fs.js` and `packages/senpi-codemode/src/kernels/js/interpose-resources.js`: preserve omitted, undefined and null open flags and callback overloads; cover lchown/lchmod in callback, sync and promise forms without losing requested path spelling.
- `packages/senpi-codemode/src/kernels/js/interpose-modules.js`: remove the unused engine module set; the existing bootstrap seal still gates module authorization.
- `packages/senpi-codemode/src/kernels/js/interpose-modules.js`: resolving an observed specifier re-enters the resolver hook, which asked again for the same import and amplified one nested-worker import into roughly two thousand identical read decisions. The hook now treats its own re-entry as the import it is already deciding, so every route still decides each import, and none of them loop.
- `packages/senpi-codemode/src/kernels/js/permission-slots.mjs`, `packages/senpi-codemode/src/kernels/js/permission-runtime.js`, `packages/senpi-codemode/src/kernels/js/permission-host.ts`, and `packages/senpi-codemode/src/kernels/js/kernel-contract.ts`: make the permission-check wait deadline injectable through `permissions.checkDeadlineMs`. Production keeps its 2s deadline; integration suites raise it so host load cannot turn an allowed check into a timeout, and the deadline behaviour stays covered by the held-host tests.
- Prove refusal attribution is deterministic: a denied spawn whose stdio target is also denied reports the rule of the first decision in request order, whichever decision the decider delays.
- `packages/senpi-codemode/src/kernels/js/interpose-sqlite.js`: check database constructors and aliases, secondary-file operations, authorizers, and extension capabilities.
- `packages/senpi-codemode/src/kernels/js/interpose-modules.js`, `packages/senpi-codemode/src/kernels/js/interpose-capabilities.js`, and `packages/senpi-codemode/src/kernels/js/interpose-code.js`: guard relative/absolute resolution, mutable capability surfaces, and prepared-cell dynamic-code preflight.
- `packages/senpi-codemode/src/kernels/js/local-module-loader.ts` and `packages/senpi-codemode/src/kernels/js/rewrite-imports.ts`: prepare dynamic-code checks on the host and guard cell import routes without changing native import attributes.
- `packages/senpi-codemode/src/kernels/js/permission-runtime.js` and `packages/senpi-codemode/src/kernels/js/worker-core.js`: activate guards before user statements, including nested Worker preloads, and preserve the existing slot/token protocol.
- `packages/senpi-codemode/src/kernels/js/worker-cwd.js`: avoid resolving covered paths before permission checks.
- `packages/senpi-codemode/src/kernels/js/worker-runtime.js` and `packages/senpi-codemode/src/kernels/js/worker-file-helpers.js`: extract prelude file helpers so requested spelling is authorized before engine-owned execution I/O.
- `packages/senpi-codemode/src/kernels/js/worker-package-resolve.js`, `packages/senpi-codemode/src/kernels/js/process-tree.js`, and `packages/senpi-codemode/src/kernels/js/windows-tree-kill.js`: preserve engine resolution and retirement through one-time private-original handoffs.
- `packages/senpi-codemode/src/kernels/js/worker-webview.js`: use the existing cell-local Bun binding for its guarded plugin entry.
- `packages/senpi-codemode/src/kernels/js/permission-core.md`: document the coverage and native-library capability residual.
- Add operation, capability/resource/module, lexical-eval, and numeric-flag test tables with denied-effect and inactive compatibility controls.
- Add `permission-native-loader-driver.ts` and `js-kernel-permission-native-loader.test.ts`: prove native plugin-loaded and dynamically evaluated code retains synchronous/asynchronous write and spawn enforcement, with allowed and inactive controls in worker and inline modes.
- `packages/senpi-codemode/test/gate/allowlist.json` and `packages/senpi-codemode/test/gate/baseline.json`: record only this PR's ten new first-kernel imports and thirteen measured contract cells; inherited stack additions remain with their owning PRs.
- `packages/senpi-codemode/src/kernels/shared/path-identity.mjs` (+ `.d.mts`): the canonical form of a path for permission decisions, computed from the native `realpath` of the deepest existing ancestor plus the missing tail, dangling links followed, Unicode and case folded where the volume does; plain JS with injected primitives and a `PATH_IDENTITY_VERSION` the host checks before trusting a kernel value.
- `packages/senpi-codemode/src/kernels/js/interpose-paths.js` and `interpose.js`: cells now send the path they execute in addition to the path as written (`input.executedPath`), plus the canonical form computed in the kernel thread (`input.canonical: { v, path, foldCase }`, or `input.unresolvable` with the error code). `input.path` stays byte-for-byte the written spelling, so existing rules keep matching exactly as before. The prelude `read`/`write` helpers report the artifact path as the executed one, and the module guard reports the resolved module path as both.
- `packages/senpi-codemode/src/kernels/js/permission-slots.d.mts`: declares the additive `executedPath`, `canonical` and `unresolvable` input fields and corrects the `tool` union to `bash | read | write | ls`, which is what the kernel sends.
- `packages/senpi-codemode/src/kernels/js/permission-runtime.js` and `local-module-loader.ts`: a module's own imports and top-level file access are decided under the importing cell's authority instead of being refused as unavailable. Module resolution hooks and module bodies run outside the cell's async context, so the cell's `import()` (and a user worker's script and preload imports) open a per-token loading window; an out-of-context operation is attributed to that token only while it is the sole loader, bound, active and alive, and no other bound token is active. Every other shape keeps today's refusal.
- `packages/senpi-codemode/test/fixtures/path-identity.ts`: the drivers' decider now decides by file identity, so the boundary driver passes with a symlinked `TMPDIR` (CI runs it with `TMPDIR=/tmp` on macOS). `permission-path-identity-driver.ts`/`js-kernel-permission-path-identity.test.ts` prove the rule-spelling x request-spelling x operation table (symlinks, `/tmp`, case, Unicode form, relative, `file:` URL, dangling links, imports, user workers, zero rules); `permission-module-chain-driver.ts`/`js-kernel-permission-module-chain.test.ts` prove the loading window rows.

### Why

- Cell code could reach file and process APIs without consulting the user's tool deny rules.
- Resource operations need their open-time access grants and current authority liveness, rather than trusting arbitrary integer descriptors.
- Engine cleanup and package resolution must remain functional when user operations are denied.

### Why an extension could not handle it

- These APIs execute inside the JS kernel without re-entering the host extension dispatcher. Interposition must precede builtin namespace creation, and the kernel must preserve original engine operations privately.

### Expected merge conflict zones

- `packages/senpi-codemode/src/kernels/js/interpose.js`, `packages/senpi-codemode/src/kernels/js/permission-runtime.js`, and `packages/senpi-codemode/src/kernels/js/worker-core.js`: bootstrap and invocation setup.
- `packages/senpi-codemode/src/kernels/js/worker-cwd.js`, `packages/senpi-codemode/src/kernels/js/local-module-loader.ts`, and `packages/senpi-codemode/src/kernels/js/rewrite-imports.ts`: cwd and import preparation.
- `packages/senpi-codemode/src/kernels/js/worker-runtime.js`, `packages/senpi-codemode/src/kernels/js/worker-webview.js`, `packages/senpi-codemode/src/kernels/js/worker-package-resolve.js`, `packages/senpi-codemode/src/kernels/js/process-tree.js`, and `packages/senpi-codemode/src/kernels/js/windows-tree-kill.js`: engine-owned I/O handoffs.

### Behaviour change under a deny

- With no deny configured, every handle, consumer and transport behaves exactly as before, and `Bun.file` still returns the native `BunFile`.
- Under a deny, `Bun.file` of a read-denied path returns a non-native stand-in instead of a `BunFile`. It cannot be cloned, posted to a Worker or a MessagePort, or handed to a native API; those calls fail instead of reading or writing the file. Its metadata is refused with its content. Operations whose decision passes, such as writing to a read-denied destination, still run.
- `Bun.file()` asks for its read decision when the handle is minted, including for a handle the cell goes on to use only for writing, so an `ask` read rule prompts on write-only use. That decision cannot be deferred to the first read or metadata call, because the decision is what selects the object to return: an allowed path has to return the native `BunFile` (the identity and native-consumer rows require the real handle while enforcement is active), and a read-denied path has to return the stand-in, which is what keeps a native consumer this interposer does not enumerate from reading the file. Both choices are made before the handle escapes, so the question cannot be asked afterwards.

### Native-library capability residual

- Native-library registration/evaluation itself remains available under the provisional lane ruling, subject to the lead's final acceptance. The regression matrix proves the resulting code cannot perform the denied writes or spawns. The engine adds no onLoad transform.

## 2026-10-26 - Cross-session kernel-tool permission authority (senpi#4390, part of #4309)

### What changed

- `packages/senpi-codemode/src/kernels/js/permission-host.ts`, `kernel-contract.ts`, and `context-manager.ts`: mint invoker tokens and reject cross-session invocations before dispatch when either session enforces. A settled inactive invocation keeps its invoker binding until the worker retires, so that session's revocation still reaches the continuations it left behind.
- `packages/senpi-codemode/src/kernels/js/permission-worker-frames.ts`: discover transferred MessagePorts without spreading collections, so a frame with an array or Set past the engine's argument limit is still delivered (#4387 review follow-up).
- `packages/senpi-codemode/src/kernels/shared/invocation-authority.ts` and `kernel-tools-pump.ts`: resolve host-only session snapshots, forward invocation options into the host hook, and release authority on settlement. Cross-session refusals identify the authority barrier and enforcing session, not an operation matched by the first deny rule.
- `packages/senpi-codemode/src/kernels/py/kernel.ts` and `kernel-contract.ts`: apply the same refusal before Python tool bodies execute.
- `packages/senpi-codemode/src/kernels/js/permission-core.md`: document the integration resolver for invoking sessions without kernels.
- `packages/senpi-codemode/test/gate/allowlist.json` and `baseline.json`: approve only this PR's two invocation-authority import memberships and invocation contracts, preserving every inherited baseline cell and approval.

### Why

- Kernel tools retained the owning session's authority even when another session invoked them. Either session's deny rules must prevent sharing retained kernel resources.

### Why an extension could not handle it

- Caller identity and invocation admission belong to the dispatcher, shared pump, and kernel host; cell code cannot authenticate its own caller.

### Expected merge conflict zones

- Kernel-tool invocation, permission token minting, Python startup/close, and the shared host pump.
- The real permission-system registry is connected by the integration PR through the typed session resolver; this PR remains stacked on the JS permission core.
- Known limitation: reads performed by the runtime's native module resolver (bare packages, tsconfig aliases, package.json #imports, symlinked packages) are not covered by this work; tracked in #4380.

## 2026-10-26 - JS eval permission core (senpi#4387, part of #4309)

### What changed

- `packages/senpi-codemode/src/kernels/js/interpose.js`, `worker-entry.js`, `inline-worker-entry.js`, `permission-runtime.js`, and `permission-worker-entry.js`: patch synchronous spawn/write builtins before runtime imports, retain originals privately, carry per-context authority, and bootstrap cell-created Workers.
- `packages/senpi-codemode/src/kernels/js/permission-slots.mjs` and `permission-slots.d.mts`: implement four generation-tagged CAS slots, bounded messages, a 2000 ms deadline, stale-interrupt protection and pre-wrap retirement.
- `packages/senpi-codemode/src/kernels/js/permission-authority.mjs` and `permission-authority.d.mts`: decide present-token and no-token authority, with dead words always refusing.
- `packages/senpi-codemode/src/kernels/js/permission-host.ts`, `permission-sessions.ts`, `kernel-contract.ts`, `context-manager.ts`, `worker-host.ts`, `inline-worker.ts`, `worker-slot.ts`, and `worker-startup.ts`: mint owner-session tokens, dispatch a host CellDecider, revoke session kernels, observe main/child Worker exits, fence abandoned sessions, and emit the typed onRevocationFailed hook.
- `packages/senpi-codemode/src/kernels/js/worker-core.js`, `worker-core.d.ts`, `kernel-tools-pump.js`, and `worker-cwd.js`: bind cell/invocation async contexts and preserve the requested path spelling for policy before cwd resolution.
- `packages/senpi-codemode/src/bridge/protocol.ts`: allow structured deciding-rule identity on a permission refusal.
- `packages/senpi-codemode/src/kernels/js/permission-core.md`: document integration seams and scope.
- Review fold: preserve inactive continuations and long-lived Workers after cell settlement while revocation still refuses them; restore user workerData, arbitrary message values, error metadata and close events.
- Review fold: claim a slot before decoding its request and reclaim interrupted generations; add deterministic slot, lifetime and Worker parity matrices.
- Review fold: `permission-host.ts` forwards MessagePorts a cell-created Worker transfers through raw `parentPort` frames, reports a frame it cannot forward as the Worker's `messageerror` (handled in `permission-runtime.js`) instead of throwing in the host listener, and releases inactive tokens on interrupt and timeout exactly as settlement does.
- `packages/senpi-codemode/scripts/gate-import-observer.ts` and `packages/coding-agent/test/runtime-snapshot/inventory-preload.mjs`: capture the direct write primitive so trusted loader observations do not re-enter the cell's interposed writer during bootstrap.

### Why

- Direct-tool deny enforcement did not cover operations issued by eval code. The core needs a synchronous fail-closed check without blocking the host event loop.
- Revocation must mean observed termination, including nested Workers, rather than a termination request. A late response or stale interrupt must never corrupt a successor slot.

### Why an extension could not handle it

- The extension cannot interpose already-created builtin namespaces or carry authority into worker-local async contexts. These mechanisms belong to the worker bootstrap and kernel host.

### Expected merge conflict zones

- Kernel startup, WorkerSlot retirement, context-manager admission, worker-core execution, kernel-tool invocation, and worker-cwd wrappers.
- Direct-tool DEAD enforcement and the real permission-system decider belong to the integration PR. Cross-session invocation refusal belongs to PR 2b. Full API coverage belongs to PR 3.
- Known limitation: reads performed by the runtime's native module resolver (bare packages, tsconfig aliases, package.json #imports, symlinked packages) are not covered by this work; tracked in #4380.

## 2026-10-23 - Product copy punctuation (senpi#4040)

### What changed

- `packages/senpi-codemode/test/gate/baseline.json`: refresh the 240 prompt-copy cells and their byte/token estimates from the real prompt builder; preserve every non-prompt baseline section.
- `packages/senpi-codemode/test/gate/allowlist.json`: list each intended prompt-cell edit under `senpi#4040` with a punctuation-only reason, as required by the baseline review guard.
- `packages/senpi-codemode/src/tool/image.ts`: replace em dashes in copy with ordinary punctuation, or document an intentional non-copy lint exception.
- `packages/senpi-codemode/src/tool/eval-request.ts`: replace em dashes in copy with ordinary punctuation, or document an intentional non-copy lint exception.
- `packages/senpi-codemode/src/prompt/eval-prompt-template.ts`: replace em dashes in copy with ordinary punctuation, or document an intentional non-copy lint exception.
- `packages/senpi-codemode/src/bridges/schema-hint.ts`: replace em dashes in copy with ordinary punctuation, or document an intentional non-copy lint exception.
- `packages/senpi-codemode/src/kernels/js/display-image.js`: replace em dashes in copy with ordinary punctuation, or document an intentional non-copy lint exception.
- `packages/senpi-codemode/src/kernels/js/worker-indirect-eval.js`: replace em dashes in copy with ordinary punctuation, or document an intentional non-copy lint exception.
- `packages/senpi-codemode/src/kernels/js/worker-shell-capture.js`: replace em dashes in copy with ordinary punctuation, or document an intentional non-copy lint exception.
- `packages/senpi-codemode/src/kernels/js/worker-webview.js`: replace em dashes in copy with ordinary punctuation, or document an intentional non-copy lint exception.

### Why

- The product-copy oxlint rule rejects em dashes in strings, templates and JSX text. Existing copy must pass it without changing control flow or punctuation matching.

### Why an extension could not handle it

- These source strings and lint directives are read before runtime extensions can rewrite them.

### Expected merge conflict zones

- The listed copy strings and adjacent lint comments only.


# senpi-codemode fork changes

## 2026-10-20 - Remove the built-in llama.cpp image exception (senpi#3202)

### What changed

- `packages/senpi-codemode/src/tool/image-resize.ts`: remove the deleted built-in llama.cpp provider from WebP exclusions.

### Why

- `packages/senpi-codemode/src/tool/image-resize.ts`: the `/llama` integration no longer registers that provider; generic local-server exclusions remain supported.

### Why an extension could not handle it

- `packages/senpi-codemode/src/tool/image-resize.ts`: the exclusion is implemented in the eval tool's image conversion path.

### Expected merge conflict zones

- `packages/senpi-codemode/src/tool/image-resize.ts`: the provider predicate in `webpExclusionForModel`.

## 2026-10-23 - The gate records its baseline on Linux only

### What changed

- `packages/senpi-codemode/scripts/gate-baseline-review.ts`: `baselineHostRefusal(platform)` returns a refusal for every host except Linux.
- `packages/senpi-codemode/scripts/gate-eval.ts`: `--write-baseline` on another host adds that refusal as a gate failure, so `test/gate/baseline.json` is never written there; the re-record hint now says "on Linux".
- `packages/senpi-codemode/test/gate/baseline-review.test.ts`: Linux is allowed; macOS and Windows are refused with the reason.

### Why

- The gate runs on the Linux CI image. A baseline recorded on macOS or Windows carries that host's import sizes and OS-specific contract outcomes, so every later Linux run would report drift that never happened.

### Expected merge conflict zones

- The end of `gate-eval.ts` `main()` (report and baseline writes). Measurement and comparison are unchanged.

## 2026-10-15 - Write Julia startup frames pre-encoded (Fixes senpi#3048)

### What changed

- `packages/senpi-codemode/src/kernels/jl/runner.jl`: the host-init status and ready frames are constant strings written through `senpi_emit_line`, the same locked println and flush path `senpi_emit` now uses for encoded frames. Frame bytes, order and flush points are unchanged.
- `packages/senpi-codemode/test/kernels/jl/startup-frames.test.ts` and `test/gate/allowlist.json`: a real-Julia interrupt contract reads the encoder's recorded specializations in the first and in the replacement interpreter and requires none before the first cell, while all three startup stages still reach the host for both interpreters.

### Why

- Every fresh or replacement interpreter ran the generic frame encoder at host-init on a nested heterogeneous dictionary, which interpreted 8 `senpi_json` and 10 `senpi_escape` calls and built 7 specializations before any cell existed. Constant frames remove that work from startup reporting; the first encode now happens with the first result, as before startup reporting existed.

### Why an extension could not handle it

- Startup protocol emission belongs to the embedded Julia runner before user cells execute.

### Expected merge conflict zones

- Julia frame emission and the init branch. The watchdog, replacement, queued-cell ownership and state-loss reporting are unchanged.

## 2026-10-14 - Bound stored display jsonOutputs and render them safely (Fixes senpi#3261)

### What changed

- `packages/senpi-codemode/src/tool/display-json-size.ts`: new module owning the display JSON budget (`MAX_DISPLAY_TEXT_BYTES`, moved from `image.ts`; `MAX_DISPLAY_JSON_BYTES` aliases it so a stored entry never outweighs the text the model saw), the serialized-Buffer detection and `<Buffer N KB|MB>` placeholder, and `displayJsonSizeExceeds`, an iterative early-exit size estimate for legacy stored entries.
- `packages/senpi-codemode/src/tool/display-json-bounds.ts`: new module with `sanitizeDisplayJson` (serialized `{type:"Buffer",data:[...]}` collapses to `<Buffer N KB|MB>`; the value is trimmed inside, never replaced: every shown key first reserves a stub value and the remaining room is shared max-min fairly, so small siblings such as `total`/`page` survive a large `rows` array; long strings, arrays and keys keep a prefix with a visible `[…Nch elided…]` / `… (N more items)` / `"…": "N more keys"` marker; keys are trimmed with escaping counted and kept unique (a uniqueness suffix stays inside the 64-char key limit); string and key sizes count each character at its real serialized length, so characters above U+FFFF cost two units and trims never split a surrogate pair; the real `JSON.stringify` length is checked last and falls back to a skeleton of every top-level key, so the entry never exceeds the budget).
- `packages/senpi-codemode/src/tool/image.ts`: `display()` stores `sanitizeDisplayJson(value)` in `jsonOutputs` instead of the full parsed value; the model-facing text path is unchanged.
- `packages/senpi-codemode/src/tool/render-detail.ts`: `renderJsonOutputs` renders a `<Buffer N MB>` placeholder for serialized-Buffer entries, a one-line elision summary for entries beyond the storage budget (multi-MB entries in pre-fix sessions), and a local `[display value could not be rendered]` line when an entry throws, and caps the sibling lines of a legacy entry with a nested Buffer at the expanded line cap, so one bad entry cannot stall the session render.
- `packages/senpi-codemode/src/kernels/js/display-image.js`: a plain object whose own `buffer` field holds bytes with a PNG/JPEG/GIF/WebP signature (e.g. an omowright screenshot `{ buffer, width, height }`) resolves to an image frame plus a JSON text of the remaining metadata instead of the JSON path; BMP's two-byte signature is only trusted when the header file-size field is plausible, so BM-prefixed plain text stays JSON.
- `packages/senpi-codemode/test/gate/allowlist.json`: register the seven additive contracts in `test/eval-display-json-bounds.test.ts` without changing the frozen compatibility baseline.

### Why

- `packages/senpi-codemode/src/tool/image.ts`: `#jsonOutputs.push(value)` stored the full parsed display value while only the model-facing text was capped, so one `display()` of a Buffer-wrapping object wrote a multi-MB `details.jsonOutputs` line into the session file and broke its render.
- `packages/senpi-codemode/src/tool/render-detail.ts`: sessions recorded before the bound still carry those entries; rendering must degrade locally rather than throw across the tool component.
- `packages/senpi-codemode/src/kernels/js/display-image.js`: the reported repro `display(shot)` intended the screenshot image, but the wrapped shape fell through to the JSON path; recognizing it is the small, clean extension of the existing raw-bytes image detection.

### Why an extension could not handle it

- `packages/senpi-codemode/src/tool/`: the value stored in `EvalToolDetails.jsonOutputs` and the renderer that reads it are internal to this package's eval tool pipeline.
- `packages/senpi-codemode/src/kernels/js/display-image.js`: display-value classification happens inside the JS kernel before the bridge message exists.

### Expected merge conflict zones

- `packages/senpi-codemode/src/tool/image.ts`: the `display()` JSON branch around the `jsonOutputs` push.
- `packages/senpi-codemode/src/tool/render-detail.ts`: the per-entry loop of `renderJsonOutputs`.
- `packages/senpi-codemode/src/kernels/js/display-image.js`: the tail of `resolveDisplayOps`.

## 2026-10-12 - Prepare an eval cell without a Babel parse unless it has import syntax (Fixes senpi#3205)

### What changed

- `packages/senpi-codemode/src/kernels/js/rewrite-imports.ts`: `rewriteImports` parses only when the text has import syntax (the keyword followed by a binding, `{`, `*`, a specifier string or `(`), and walks the AST only when it has a dynamic `import(`.
- `test/gate/allowlist.json`: register the two additive host-cost contracts in `test/js-rewrite-imports-host-cost.test.ts` without changing the frozen compatibility baseline.

### Why

- `packages/senpi-codemode/src/kernels/js/rewrite-imports.ts`: cells are prepared on the shared RPC host loop. A large cell whose text merely mentioned `import` cost up to 2.7 s of synchronous parse and walk there, stalling every session on the host.

### Why an extension could not handle it

- `packages/senpi-codemode/src/kernels/js/rewrite-imports.ts`: cell preparation is internal to the JS kernel.

### Expected merge conflict zones

- `packages/senpi-codemode/src/kernels/js/rewrite-imports.ts`: the head of `rewriteImports`.

## 2026-10-12 - Restore the installer module and approve cleanup contracts (Refs senpi#3064)

### What changed

- `packages/senpi-codemode/src/environments/py-installer.ts`: restore the existing isolated environment builder to its original module, retaining retrying scratch removal and nonmasking cleanup diagnostics.
- Remove `packages/senpi-codemode/src/environments/pip-environment.ts`; cleanup did not require that extraction or its two import-census additions.
- `test/gate/allowlist.json`: add only the fixture-child exit contract and three pip cleanup-error outcome contracts to the existing senpi#3064 approvals.
- `test/gate/baseline.json`: retain every existing value and add only those four passed legacy-contract observations. The requested clean-main recording passed; its unrelated historical surface additions were discarded.

### Why

- `packages/senpi-codemode/src/environments/py-installer.ts`: keep the cleanup fix local to the installer and preserve the original import surface.

### Why an extension could not handle it

- `packages/senpi-codemode/src/environments/py-installer.ts`: scratch ownership and installer outcomes belong to this implementation.

### Expected merge conflict zones

- `packages/senpi-codemode/src/environments/py-installer.ts`: isolated environment construction and final scratch cleanup.

## 2026-10-12 - Pip cleanup preserves the install outcome (Refs senpi#3064)

### What changed

- `packages/senpi-codemode/src/environments/py-installer.ts`: scratch removal retries three times; an exhausted cleanup failure emits `SENPI_PIP_SCRATCH_CLEANUP` without replacing success or the install's typed failure/cancellation.
- `packages/senpi-codemode/src/environments/pip-environment.ts`: move the existing isolated environment builder unchanged into its own module; `py-installer.ts` retains its public re-export.
- Process-kernel test fixtures close their tracked kernels before removing cwd roots; test host and subreaper handles are awaited after termination.

### Why

- `packages/senpi-codemode/src/environments/py-installer.ts`: transient Windows handle errors must not hide the outcome callers branch on. Kernel fixtures previously had no teardown hook.

### Why an extension could not handle it

- `packages/senpi-codemode/src/environments/py-installer.ts`: the installer owns scratch and the primary outcome.

### Expected merge conflict zones

- `packages/senpi-codemode/src/environments/py-installer.ts`: final scratch cleanup and installer diagnostics.

## 2026-10-10 - Pip scratch belongs to the install revision (senpi#3064)

### What changed

- `packages/senpi-codemode/test/gate/allowlist.json`: register the three additive pip scratch lifetime regression contracts without changing the frozen compatibility baseline.

- `packages/senpi-codemode/src/environments/py-installer.ts`: create a per-install scratch directory inside the staged revision, pass it as TMPDIR/TEMP/TMP to Python and build backends, and remove it in finally after success, failure or cancellation.

### Why

- Cancellation kills pip's process tree before Python can clean its own temporary directories. Inheriting the OS temp directory leaked pip-install/pip-target/build-tracker/wheel-cache directories in real cancelled %pip installs as well as tests.

### Why an extension could not handle it

- The installer owns the subprocess environment and the revision's lifetime.

### Expected merge conflict zones

- Pip subprocess spawn and settlement. Preserve environment isolation, cancellation errors and process-tree termination.

## 2026-10-11 - Session-scoped eval cell RPC control (senpi#3072)

### What changed

- `packages/senpi-codemode/src/index.ts` registers model-invisible `eval_cells.list`, `eval_cells.peek`, and `eval_cells.stop` handlers through `packages/senpi-codemode/src/extension/eval-cells-rpc.ts`, resolving the current session generation's manager on every request.
- `packages/senpi-codemode/src/tool/detached-eval-result.ts` shares the list projection with RPC; `packages/senpi-codemode/src/tool/detached-cell-manager.ts` gives unknown cells a typed error and stops listed foreground cells as well as detached/queued cells. Terminal cells retain their existing snapshot and notification behavior.
- The existing dual publication of `wake_source_state` remains the RPC liveness event; peek/stop return text-only snapshots with a byte-bounded UTF-8 tail.
- `packages/senpi-codemode/src/tool/detached-cell-manager.ts` retains cells only during a pending interrupt so concurrent stop responses await the same retained-state outcome. The regression exercises both retained and restarted kernels, exactly one interrupt, and exactly one completion notification.
- `packages/senpi-codemode/test/gate/allowlist.json` approves this RPC module's two additive census memberships. Clean-base and head recordings use the head harness; the frozen baseline changes only those two import arrays.

### Why

Desktop clients need to inspect and stop their session's cells without making a model tool call or adding control entries to session history.

### Why an extension could not handle it

The control handlers are implemented in the owning codemode extension. The wire command aliases and typed RPC client live in the host transport.

### Expected merge conflict zones

- None upstream: codemode is fork-only. Preserve the manager's exactly-once settlement and notification queue when merging future lifecycle changes.

## 2026-10-10 - Install Julia globals sizing only on request (Refs senpi#3048)

### What changed

- `packages/senpi-codemode/src/kernels/jl/runner.jl`: load the sizing asset once from the serialized memory-globals handler and resolve newly installed bindings in the latest world. If the asset cannot be loaded, return an empty globals result, preserving the diagnostic reply contract rather than emitting `init-failed`.
- `packages/senpi-codemode/src/kernels/jl/globals.jl`: retain the original sizing constants, type, constructors, traversal and largest-globals implementation verbatim.
- `packages/senpi-codemode/test/kernels/memory-globals-harness.ts`, `test/kernels/jl/lazy-globals.test.ts` and `test/gate/allowlist.json`: instrument the defining asset and protect zero installed sizing bindings before a below-threshold first result.

### Why

- Below-threshold cells already avoided globals walks, but each fresh interpreter still paid to lower and install the unused sizing implementation.

### Why an extension could not handle it

- Julia binding installation and the read-only diagnostic request belong to the embedded runner.

### Expected merge conflict zones

- Runner sizing definitions and memory-globals dispatch. Host thresholds, ceilings, hysteresis, stop settlement, reply ownership and sizing budgets remain unchanged.

## 2026-10-10 - Include Julia handles at first use (Refs senpi#3048)

### What changed

- `packages/senpi-codemode/src/kernels/jl/prelude.jl`: serialize the first handles include under a lock, resolve the asset relative to the prelude directory even inside a child task, and resolve newly installed bindings in the latest world.
- `packages/senpi-codemode/src/kernels/jl/runner.jl`: load named handle bindings before evaluation and serialize newly created handles in the latest world.
- `packages/senpi-codemode/test/kernels/jl/lazy-handles.test.ts` and `test/gate/allowlist.json`: retain the reviewed zero-installation, concurrent first-use, annotation, display, completion and reset regressions. Run fixtures from an empty cwd and cover indirect first use inside `@async` and `Threads.@spawn`, plus missing/invalid globals assets.

### Why

- A fresh interpreter otherwise installs handle types and Base extensions before any handle is requested.
- Known limitation: pre-eval installation uses lexical triggers. A cell that first reaches `handle` indirectly (for example, `getproperty(Main, Symbol("han" * "dle"))`) can load methods mid-cell and then hit a world-age "method too new" error when it uses the handle later in that cell. Use a direct `handle` reference to preload the bindings, or use the returned handle in a subsequent cell.

### Why an extension could not handle it

- Julia binding installation and world age belong to the embedded runner.

### Expected merge conflict zones

- Prelude handle producer and runner evaluation/result encoding. Handle implementation and wait semantics are unchanged; indirect mid-cell access retains the world-age limitation above.

## 2026-10-09 - Benchmark CPU includes result serialization (Refs senpi#3048)

### What changed

- `packages/senpi-codemode/scripts/bench-session.ts`, `scripts/bench-process-cpu.ts`, `scripts/bench-process-cpu.py`: obtain interpreter identity from the completed probe result, then read cumulative process CPU on the host. Darwin converts native Mach units; Linux converts process ticks; Node uses the already-required Python reader.
- `packages/senpi-codemode/scripts/bench-cpu-contract.ts`, `scripts/bench-runtime.ts`, `scripts/bench-worker.ts`, `scripts/bench-eval.ts`, `scripts/bench-rescore.ts`: tag post-result CPU reports and reject legacy saved samples that cannot reconstruct serialization work.
- `packages/senpi-codemode/scripts/bench-measure.ts`, `scripts/bench-scenarios-latency.ts`, `scripts/bench-scenarios-crash.ts`, `scripts/bench-compare.ts`, `scripts/bench-head-budget.ts`, `scripts/bench-validate.ts`, `scripts/bench-inject.ts`: retain PID-delta aggregation, millisecond units, comparator/budget arithmetic and injection semantics on complete post-result snapshots.
- Tests cover cold work before evaluation and during encoding, flush/receive ordering, legacy-report refusal and updated runtime-report fixtures.

### Why

- An interpreter's embedded CPU clock is evaluated before its result is encoded. Startup reporting moved cold heterogeneous-Dict encoding before that clock, so old live samples compared different boundaries.

### Why an extension could not handle it

- The benchmark owns CPU sampling and saved-report provenance; runtime behavior is unchanged.

### Expected merge conflict zones

- Benchmark probe, report schemas and saved-report fixture metadata. No kernel protocol, progress, interrupt or runtime encoder changes.

## 2026-10-09 - Reduce Python per-cell queue and capture bookkeeping (senpi#3034)

### What changed

- `packages/senpi-codemode/src/kernels/py/prelude.py`: the control-reader/main FIFO uses `queue.SimpleQueue` instead of `queue.Queue`; cell and callback execution share one combined stdout/stderr capture scope, retaining both thread-local targets and inherited context variables.
- `packages/senpi-codemode/test/py-kernel-bookkeeping.test.ts`, `packages/senpi-codemode/test/py-kernel-bookkeeping.py`: count actual FIFO operations, Python queue condition entries/notifications, capture setups and owner acquisition/release on successful and raised cells. The real reader finishes admission before dispatch so scheduler-dependent waits do not enter the count.
- `packages/senpi-codemode/test/gate/allowlist.json`: add the new regression key under `senpi#3034`; the baseline remains unchanged.

### Why

- The FIFO only needs put/get. Per cell, two Python queue lock entries and two notifications disappear, and capture setups fall from two to one. The reader thread and owner token remain in place.

### Why an extension could not handle it

- Control-frame dispatch and interpreter output routing belong to the embedded Python kernel.

### Expected merge conflict zones

- Python stream capture and main-loop queue construction; no ownership, scope, cancellation or descriptor changes.

## 2026-10-09 - Ruby and Julia globals diagnostics are requested only above host thresholds (senpi#3028)

### What changed

- `packages/senpi-codemode/src/kernels/shared/kernel-memory-host.ts`: keep current-footprint accounting on every result, collect globals at or above either enabled notice/ceiling threshold regardless of notice hysteresis, and omit ordinary below-threshold result payloads.
- `packages/senpi-codemode/src/kernels/shared/subprocess-memory-globals.ts`: bound the read-only diagnostic request to five seconds and fence replies by interpreter, pending run, and cell identity.
- `packages/senpi-codemode/src/kernels/shared/subprocess-kernel.ts`, `packages/senpi-codemode/src/kernels/shared/subprocess-queue.ts`: retain FIFO ownership until diagnostics settle, settle an already-finished result without globals when stop arrives during that optional request, and clear the pending request on retirement.
- `packages/senpi-codemode/src/bridge/memory-protocol.ts`, `packages/senpi-codemode/src/bridge/protocol.ts`: advertise runner support and validate the cell-owned globals request/reply.
- `packages/senpi-codemode/src/kernels/jl/runner.jl`, `packages/senpi-codemode/src/kernels/rb/runner.rb`: replace eager post-cell sizing and nested result serialization with a read-only request using the unchanged bounded sizers. Successful and raised cells both receive globals when their host-read footprint reaches a threshold.

### Why

- Every successful scalar cell previously walked all globals and serialized a memory payload even below the default 1024 MiB notice threshold. Work-count tests prove zero walks/payloads below threshold, and snapshots captured from main preserve above-threshold notices and sizing.

### Why an extension could not handle it

- Interpreter protocol, result settlement, footprint accounting, and kernel ownership belong to codemode itself.

### Expected merge conflict zones

- Shared subprocess result/retirement paths and Ruby/Julia runner dispatch; no peak-RSS gate, eval schema, or threshold changes.


## 2026-10-04 - The pi codemode sandbox runtime is vendored with streaming output and a store policy (codemode plan node 18, part 1)

### What changed

- `packages/senpi-codemode/src/kernels/sandbox/vendor/pi-codemode/`: seven files of @earendil-works/pi-codemode 1.0.1 from the upstream repository at tag v1.0.1:
  - `packages/senpi-codemode/src/kernels/sandbox/vendor/pi-codemode/runtime/host.ts`
  - `packages/senpi-codemode/src/kernels/sandbox/vendor/pi-codemode/runtime/worker.ts`
  - `packages/senpi-codemode/src/kernels/sandbox/vendor/pi-codemode/runtime/prelude-source.ts`
  - `packages/senpi-codemode/src/kernels/sandbox/vendor/pi-codemode/runtime/protocol.ts`
  - `packages/senpi-codemode/src/kernels/sandbox/vendor/pi-codemode/types.ts`
  - `packages/senpi-codemode/src/kernels/sandbox/vendor/pi-codemode/wasm.ts`
  - `packages/senpi-codemode/src/kernels/sandbox/vendor/pi-codemode/identifier.ts`

  They come with the upstream LICENSE and `VENDORED.md` (provenance, per-file SHA-256, local changes). Two opt-in host options sit in `// senpi-change` blocks: `output: "stream"` (frames under a credit window, delivered in order, nothing collected) and `builtins.store: "reject"` (store/load defined but stateless). The defaults are upstream's behaviour.
- `packages/senpi-codemode/package.json`: `quickjs-wasi` 3.6.2, exact pin.

### Why

Isolated sandbox cells (node 18, part 2) need a sandbox host that streams large output without keeping it, which no published version does, and the published package carries only compiled `dist`, so the change has to live in source that ships with this package.

### Why an extension could not handle it

The change is inside the sandbox host and worker; an extension sees only the settled result.

### Expected merge conflict zones

- None: new files only. A future upstream sync re-applies the `senpi-change` blocks.


## 2026-10-02 - Display images are validated before they are kept (upstream v1.0.0 sync)

### What changed

- `packages/senpi-codemode/src/tool/image.ts`: an image `display()` payload is kept only when it is valid base64 with a PNG, JPEG (not JPEG-LS), GIF or WebP signature; line breaks are dropped, the detected type replaces the declared one, and invalid data is dropped with a `[display: image dropped — <reason>]` line in the output.

### Why

Upstream fixed the same defect in its codemode `image()` helper (d2931ad3d): providers reject a whole request on a bad image, and a kept image block is resent on every later turn, so one corrupted image broke the session. Providers also reject a declared type that does not match the bytes.

### Why an extension could not handle it

This is the eval extension's own output collector.

### Expected merge conflict zones

None from upstream (fork-only package).

## 2026-09-30 - Self-contained eval action schemas (senpi#2240)

### What changed

- `packages/senpi-codemode/src/tool/types.ts`: each action branch declares its own properties. Runs require `language`, `code`, and `summary`, including when `action` is omitted. `list` requires only its action; `peek` and `stop` require `cell_id`.
- `packages/senpi-codemode/test/eval-schema-required-fields.test.ts`: covers missing run fields, implicit runs, enabled languages, control calls, branch-local field declarations, provider schema conversions, and OpenAI strict-mode fallback.
- `packages/senpi-codemode/scripts/qa-e2e-eval.ts`: expects incomplete runs to fail schema validation before execution. The README describes the action-specific requirements.

### Why

- With the issue's forced `tool_choice: "any"`, Mistral-hosted GLM 5.3 returned only `{"action":"run"}` with the constraint-only branches. Adding `required` without declaring the fields inside the branch still failed in a live reproduction. Self-contained branches let the provider generate complete calls.

### Why an extension could not handle it

- This package is the extension that owns the eval schema.

### Expected merge conflict zones

- LOW: `createEvalInputSchema` in `packages/senpi-codemode/src/tool/types.ts`.
## 2026-10-02 - Detached-cell footer ticker retires on a stale context (senpi#2549)

### What changed

- `packages/senpi-codemode/src/extension/stale-context.ts` (new): `isStaleExtensionContextError` matches the two messages the host retires a context with (replacement prefix and reload message), mirroring the host's `builtin/goal/stale-context.ts`. The host keeps that module internal to its builtins (the `@code-yeongyu/senpi` package does not export it) and older host versions predate the reload message, so codemode carries the two messages locally for compatibility.
- `packages/senpi-codemode/src/extension/eval-status-ticker.ts`: `tick()` catches that error, stops the ticker and returns `false`; `sync()` does not re-arm after a stale immediate render; the next live `sync()` re-arms. Other render errors are rethrown.
- Tests: `test/eval-status-ticker-stale-context.test.ts` (retire on both messages, re-arm, no re-arm on a stale first render, non-stale error surfaces) and `test/eval-status-wiring-stale-context.test.ts` (a reload, new session and switch while a detached cell ticks: no throw, and the next session's cell renders and advances).

### Why

- The render reads the captured `activeContext`, whose `ui` getter throws once its session is retired, from inside the 1 s interval callback, which ended the process (senpi#2549).

### Why an extension could not handle it

- The ticker is codemode's own footer wiring.

### Expected merge conflict zones

- `eval-status-ticker.ts` `sync()`/`tick()`. Fork-only surface.
## 2026-10-01 - Explicit state-loss notice for Stop during a native shell wait (senpi#2453)

### What changed

- `packages/senpi-codemode/src/kernels/js/worker-shell-capture.js` and `packages/senpi-codemode/src/kernels/js/worker-shell-capture.d.ts` track active native promise waits without starting lazy commands.
- `packages/senpi-codemode/src/kernels/js/worker-runtime.js` and `packages/senpi-codemode/src/kernels/js/worker-core.js` report shell-wait changes through the existing acknowledgement while interruption is in flight, including waits entered during cooperative grace.
- `packages/senpi-codemode/src/kernels/js/run-queue.ts`, `packages/senpi-codemode/src/kernels/js/context-manager.ts`, and `packages/senpi-codemode/src/kernels/js/interrupt-bounds.ts` retain the cell-fenced shell-wait state and report cleared variables with Bun.spawn/bash guidance only on a forced restart.
- Cooperative interrupts, successful cells, native shell interpretation, and the default eval prompt are unchanged.
- Event-ordered real-kernel tests observe command connection and exit, cleared globals, retained non-shell globals, and successful native read paths.

### Why

- Lead decision A keeps native shell behavior while making forced-restart state loss explicit. Thanks to floweredao's investigation in senpi#2475. Native cancellation remains tracked in oven-sh/bun#11868.

### Why an extension could not handle it

- The kernel owns shell capture and the forced-restart outcome.

### Expected merge conflict zones

- JS shell capture, interrupt acknowledgements, and run settlement.

## 2026-10-01 - Event-driven Python bootstrap with stage-specific hang detection (senpi#2452)

### What changed

- `src/kernels/py/prelude.py` emits bootstrap status frames before stdlib imports, runtime initialization, and the host init loop; `ready` remains the only admission event.
- `src/kernels/py/startup.ts` owns a per-stage inactivity guard. The default 11 seconds is twice the measured fresh-cache Windows p99 of 5,220 ms, rounded up to a second (Actions run 36882163342, 30 samples). Only forward stage transitions refresh it.
- `src/kernels/py/transport.ts` waits for that ready event and retains the stalled stage, interpreter stderr, and original error cause. `startupTimeoutMs` is now a per-stage override.
- `src/kernels/py/kernel.ts` applies the measured default guard; `src/kernels/py/kernel-contract.ts` documents per-stage `startupTimeoutMs` and exposes the separate `onStartupProgress` observer.
- Bootstrap control frames stay out of ordinary cell output and status-disabled sessions. The optional `onStartupProgress` diagnostic callback observes accepted stage transitions separately.
- `test/py-kernel-startup.test.ts` covers progressing startup beyond the former total deadline, hung imports, and duplicate or unknown progress that cannot postpone a hang.
- The direct prelude SIGINT regression subscribes to ready and running-cell display events without chunk-order assumptions or timing sleeps.
- `scripts/qa-python-startup.ts` bounds its post-ready cell and records the error class separately, retaining a failing exit code for retirement failures.

### Why

- A healthy cold interpreter exceeded the five-second total readiness deadline on Windows; the host killed it before it could report ready. Warm starts passed.

### Why an extension could not handle it

- The interpreter bootstrap and child retirement belong to the Python transport.

### Expected merge conflict zones

- LOW: Python transport initialization and prelude imports; no prompt or eval schema changes.

## 2026-10-01 - The bun-1-4 pointer names the cells that need the skill (senpi#2505)

### What changed

- `packages/senpi-codemode/src/prompt/eval-prompt-template.ts`: on a Bun kernel with the skill active, the runtime line says "Before a cell that installs a package, spawns a server or PTY, or starts a long run, read the bun-1-4 skill at <path> - its builtins replace the npm packages you would otherwise install" instead of "MUST READ the bun-1-4 skill at <path> before your first js cell - ...".
- `packages/senpi-codemode/src/skill/bun-1-4/SKILL.md`: the frontmatter description opens with the same condition instead of "MUST READ before your first js eval cell".
- `test/prompt.test.ts`, `test/eval-tool-prompt-runtime.test.ts`: assert the new sentence and that "before your first js cell" is gone; the no-skill and Node branches still assert the pointer is absent.

### Why

- Every GPT-6 Astra session paid one 8 KB skill read before its first cell, including cells that only read two files; a 2026-09-27 A/B found this read was the only skill read left once the catalog was removed. The condition now sits where the skill's content matters (dependency, server, PTY, long run).

### Why an extension could not handle it

- This is the eval tool's own description.

### Expected merge conflict zones

- `eval-prompt-template.ts` line 32; the skill frontmatter.

## 2026-10-01 - Animate quiet running eval cells (senpi#2503)

### What changed

- `packages/senpi-codemode/src/tool/render.ts`: derive missing host spinner frames from the cell's render-time elapsed clock and repaint live cards every 100 ms. Keep the abandoned-row timeout at 60 seconds.

### Why

- Running eval cells otherwise stay on the first spinner frame while only elapsed time advances.

### Why an extension could not handle it

- The eval extension owns its renderer and live repaint ticker.

### Expected merge conflict zones

- LOW: live ticker constants and `cellHeader` in `src/tool/render.ts`.

## 2026-09-29 - Eval return values reach the model whole, and every cut says so (senpi#2402)

### What changed

- `packages/senpi-codemode/src/output/streaming-output.ts`: `OutputSink.push` takes an optional `{ clampColumns: false }`; such a chunk skips the per-line `maxColumns` clamp (default 768 bytes) while still counting toward the byte and line budgets and the artifact spill.
- `packages/senpi-codemode/src/tool/image.ts`, `src/tool/cell-runtime.ts`: the cell's return value (`valueRepr`) goes through the new `EvalOutputCollector.pushValue`, so a long single-line value is no longer clipped with a bare `…`. Printed output and error messages keep the clamp.
- `packages/senpi-codemode/src/output/output-meta.ts`, `src/tool/cell-runtime.ts`: when the output was cut for any reason (column clamp, byte budget, line budget), the model-facing text ends with `[Output truncated: kept <kept> of <total> bytes. <detail>]` and `[Full output: <path>]`, built by the new `formatModelTruncationNotice`. Before, that meta and notice lived only in `details` for the TUI.
- `packages/senpi-codemode/src/output/output-meta.ts`: `formatTruncationWarning` names a middle elision inside one line by its size (`47.2KB elided from the middle of a line`) instead of `Showing lines 1-2 and 2-2 of 2; 0 middle lines (47.2KB) elided`, since that text now reaches the model.
- Test: `test/eval-result-truncation-notice.test.ts`.

### Why

- #2402: a ~2.9 KB single-line return value reached the model cut after 768 bytes with a bare ellipsis, no sizes and no path, on every provider lane; the full value was already spilled to a session artifact that the model was never told about.

### Why an extension could not handle it

- The output sink and the eval tool result are this package's own code.

### Expected merge conflict zones

- LOW: `OutputSink.push` and `#clampColumns` in `streaming-output.ts`, `CellResultBuilder.finalize` / `#finish` in `cell-runtime.ts`.

## 2026-09-28 - Retired JS worker children are collected, not left as zombies (senpi#1962)

### What changed

- `packages/senpi-codemode/src/kernels/js/context-manager.ts`, `kernel-contract.ts`, `src/extension/session-manager.ts`, `src/host-sdk.ts`: after `#retireWorkerChildren()` kills a retired worker's children it calls the new optional `collectOrphanedChildren` kernel option, which the session manager wires to `collectOrphanedChildren` from `@code-yeongyu/senpi` (exact-pid `waitpid(pid, WNOHANG)`, never `waitpid(-1)`).

### Why

- `worker.terminate()` destroys the exit watchers of every child the worker spawned, and the host only signalled those pids, so each one stayed a zombie for the life of the process (#1962).

### Why an extension could not handle it

- The worker lifecycle and its child tracking belong to this package's kernel.

### Expected merge conflict zones

- LOW: `#retireWorkerChildren` in `context-manager.ts` and the kernel options object in `session-manager.ts`.

## 2026-09-28 - JavaScript kernel interrupt deadlines are injectable (senpi#2275)

### What changed

- `packages/senpi-codemode/src/kernels/js/interrupt-bounds.ts`: `JavaScriptInterruptBounds` (`ackMs`, `graceMs`, `terminateDeadlineMs`) and `DEFAULT_INTERRUPT_BOUNDS`, built from the unchanged production constants (`INTERRUPT_ACK_MS` 500, `JS_INTERRUPT_GRACE_MS` 2000, `WORKER_TERMINATE_DEADLINE_MS` 3000).
- `packages/senpi-codemode/src/kernels/js/kernel-contract.ts`, `context-manager.ts`, `worker-slot.ts`: optional `interruptBounds` on `JavaScriptKernelOptions`; the kernel passes it to `awaitCooperativeSettlement`, `retireWorker`, and `abandonedWorkerNote`. Absent, every deadline is the production default, so no shipped behavior changes.
- Tests: `test/js-kernel-interrupt-bun.test.ts` and `test/js-kernel-cell-end-children-bun.test.ts` choose the stop path through the bounds and assert the path taken (abandoned-worker note, `stateRetained`, a fresh worker, the child's recorded `SIGKILL` exit signal) instead of wall-clock budgets.

### Why

- #2275: the Bun process-tree tests asserted elapsed-time budgets and depended on the 500 ms acknowledgement deadline, so on a loaded host the kernel correctly took the blocked-worker path and the cooperative assertions failed on `main`.

### Why an extension could not handle it

- The interrupt deadlines are private to the JavaScript kernel in this package; nothing outside it can choose them.

### Expected merge conflict zones

- LOW: the `#stopActive` settle/abandon branch of `context-manager.ts`, `WorkerSlot.retire`, and the `JavaScriptKernelOptions` interface (the memory lane added fields next to it).

## 2026-09-28 - Python, Ruby, and Julia kernel memory: footprint report, collection, notice, ceiling restart (senpi#2261)

### What changed

- `packages/senpi-codemode/src/kernels/py/prelude.py`: `init` carries the memory thresholds; after each cell `run_cell` reads the process footprint in-process (darwin `proc_pid_rusage` `ri_phys_footprint`, Linux `/proc/self/status` `RssAnon`, win32 `K32GetProcessMemoryInfo` `PrivateUsage`, otherwise peak `ru_maxrss` flagged `approximate`), runs `gc.collect()` and glibc `malloc_trim(0)` under the same growth/notice/ceiling triggers as the JS worker (plus a rate-floored collection while the watermark stays live, the synchronous analog of the JS idle collection), names the five largest user globals when live memory reaches the notice or ceiling, and attaches `memory` to the result frame.
- `packages/senpi-codemode/src/kernels/py/kernel.ts`, `kernel-contract.ts`, `transport.ts`: thresholds reach the prelude on `init`; results pass through the shared policy; an over-ceiling kernel is reset only once no cell is running or queued, and its next result is marked `recycled`.
- `packages/senpi-codemode/src/kernels/shared/kernel-memory-host.ts` (new), `kernel-memory.ts`, `subprocess-kernel.ts`, `subprocess-contract.ts`, `src/kernels/rb/kernel.ts`, `src/kernels/jl/kernel.ts`: the host half of the ceiling protocol for process-backed kernels; Ruby and Julia results carry the interpreter footprint read by the host (`readProcessFootprint`) and restart over the ceiling; the notice advice per language (`del`, `= nil`, `= nothing`) comes from the policy.
- `packages/senpi-codemode/src/bridge/memory-protocol.ts`: optional `approximate` on the memory report.
- `packages/senpi-codemode/src/extension/session-manager.ts`: py/rb/jl kernels receive the resolved thresholds (and the footprint reader for rb/jl).

### Why

- #2261: only the JS kernel collected, reported, and capped its memory; a Python kernel holding gigabytes stayed silent until the machine ran out, and no kernel other than JS had a ceiling.

### Why an extension could not handle it

- The Python prelude, the kernel hosts, and the result frame belong to this package.

### Expected merge conflict zones

- MEDIUM: `run_cell` and the `init` handler in `prelude.py`, `#onResult`/`#spawn` in `py/kernel.ts`, `handleMessage`/`spawnProcess` in `subprocess-kernel.ts`, and `#createKernel` in `session-manager.ts`.

## 2026-09-28 - JavaScript kernel memory: post-cell and idle collection, large-globals notice, ceiling restart (senpi#2261)

### What changed

- `packages/senpi-codemode/src/kernels/js/worker-memory.js`, `worker-heap.js`, `worker-global-sizes.js`, `worker-core.js`: the JS worker measures its own heap after each cell (Bun `bun:jsc` `heapSize()` after an eden collection; Node used heap plus external memory), runs a full collection when the heap grew past the watermark, crossed the notice line, or reached the ceiling, schedules an idle collection about a second after a cell that leaves at least the watermark live (cleared by the next `run`, `interrupt`, or `close`; delayed so collections take at most 1/20 of the time; only on Node and Bun before 1.4.3, whose own idle collections run in Workers since oven-sh/bun#43174 and #43681), and names the largest user globals when live memory reaches the notice line.
- `packages/senpi-codemode/src/bridge/memory-protocol.ts`, `protocol.ts`, `reserved.ts`: optional `memory` thresholds on `init`, optional `memory` report on `result`, and the `memory-collected` status op for idle collections.
- `packages/senpi-codemode/src/kernels/shared/kernel-memory.ts`, `src/kernels/js/context-manager.ts`, `kernel-contract.ts`, `worker-startup.ts`: a per-kernel policy decides the notice (25% growth hysteresis, re-armed below half the threshold) and the ceiling; the JS host restarts an over-ceiling kernel only once its queue is empty and marks the next result `recycled`.
- `packages/senpi-codemode/src/config/memory-settings.ts`, `settings.ts`, `src/extension/session-manager.ts`: `memory.gcWatermarkMb` / `noticeMb` / `ceilingMb` settings with `SENPI_CODEMODE_MEMORY_*_MB` overrides.
- `packages/senpi-codemode/src/tool/cell-runtime.ts`, `types.ts`, `detached-cell-notification.ts`, `src/prompt/eval-prompt.ts`: the notice is its own text content part plus `details.memory`; detached notifications say when the kernel restarts or was restarted; one prompt guideline sentence names the notice.

### Why

- A JS kernel's worker collected only under allocation pressure, so memory from dropped globals stayed resident until reset (2 GB footprint 60 s after deleting every global), and nothing told the model which globals held tens of gigabytes.

### Why an extension could not handle it

- The kernel worker, its bridge protocol, and the eval result belong to this package.

### Expected merge conflict zones

- MEDIUM: `worker-core.js` `runCell`/`onMessage`, the `result`/`init` schemas in `protocol.ts`, the result-settle path of `context-manager.ts`, and the `memory` settings object shared with the settled-cell cache budget.

## 2026-09-28 - Kernel dispatcher no longer pins the first cell

### What changed

- `packages/senpi-codemode/src/extension/session-manager.ts`: the per-kernel message dispatcher passed to kernels is a bound method (`#dispatchTo`) instead of a closure created inside `getKernel`, and the manager exposes `releaseKernelListener(language, onMessage)` which identity-checks and deletes the per-cell listener from the rebind map.
- `packages/senpi-codemode/src/extension/session-manager-proxy.ts`: the proxy forwards `releaseKernelListener` to the current generation's manager, best-effort like the rest of the proxy surface.
- `packages/senpi-codemode/src/tool/types.ts`: `EvalKernelManager` gains the optional `releaseKernelListener` contract.
- `packages/senpi-codemode/src/tool/run-eval-cell.ts`: each cell releases its kernel listener in the settle `finally` after the output flush; interpreter startup stderr still lands in the first cell because `getKernel` still registers the listener before kernel creation.
- Tests: `test/session-manager-first-cell-pin.test.ts` (spawns Bun — JSC retains the closure environment, V8 does not), `test/session-manager-lifecycle.test.ts` (startup stderr routing, between-cells release, identity-checked stale release), `test/session-manager-proxy.test.ts` (release forwarding).

### Why

- The dispatcher closure captured the `getKernel` frame that created the kernel; under Bun/JSC that pinned the first cell's `onMessage` — its `CellHandler`, output buffers, and display images — for the whole kernel generation, and the rebind map kept the most recent settled cell's listener alive until the next cell or dispose (#2260).

### Why an extension could not handle it

- Kernel dispatch, listener rebinding, and cell settlement live in codemode's session manager and eval cell runtime.

### Expected merge conflict zones

- LOW: `getKernel`/dispose in `session-manager.ts`, the proxy kernel surface, the `EvalKernelManager` interface, and `executeCell`'s finally block in `run-eval-cell.ts` (the other eval-memory lanes touch nearby settlement code).

## 2026-09-28 - Settled-cell snapshots are byte-bounded and drop delivered images
## 2026-09-28 - Settled-cell snapshot images spill to disk under a byte budget

### What changed

- `packages/senpi-codemode/src/tool/settled-image-spill.ts` (new): writes each settled-cell image as a raw base64 file under `<artifactsDir>/settled-images/`, keeps only a reference (path, mimeType, length) in memory, re-reads it on demand (a missing file becomes a one-line text note), deletes the oldest files beyond a disk byte budget (never the newest cell's), and removes the directory on clear.
- `packages/senpi-codemode/src/tool/terminal-snapshot-store.ts`: the settled-cell LRU spills image payloads through the spill, rebuilds them on `get`, deletes a snapshot's files when it is evicted or replaced, tracks an estimated in-memory byte size (text and code/output as UTF-16, inline image base64, serialized `jsonOutputs`), and evicts beyond an in-memory byte budget as well as the 32-entry count cap (always keeping the newest). `list()` serves the in-memory snapshots without reading the disk.
- `packages/senpi-codemode/src/tool/detached-cell-manager.ts`, `packages/senpi-codemode/src/tool/detached-cell-contract.ts`: `retainedResultsBytes` / `retainedImagesBytes` options; the spill is enabled when the manager has an `artifactsDir`.
- `packages/senpi-codemode/src/config/memory-settings.ts` (new), `packages/senpi-codemode/src/config/settings.ts`, `packages/senpi-codemode/src/index.ts`: `memory.retainedResultsMb` (default 32, env `SENPI_CODEMODE_RETAINED_RESULTS_MB`) and `memory.retainedImagesMb` (default 256, env `SENPI_CODEMODE_RETAINED_IMAGES_MB`), 0 = count cap only, wired into the detached-cell managers.
- Tests: `test/eval-settled-snapshot-budget.test.ts`, `test/eval-list-and-reset.test.ts`, `test/config.test.ts`. QA: `scripts/qa-settled-snapshot-retention.ts`.

### Why

- #2259: the 32 settled results kept their base64 images in the session heap for the session lifetime (measured +83 MB host heap after 40 image cells, up to ~768 MB at the per-cell image cap). `peek` must keep returning the full result, so the payload moves to disk instead of being dropped.

### Why an extension could not handle it

- The settled-cell store and the eval peek path belong to this package.

### Expected merge conflict zones

- LOW: the fork-only detached-cell manager, snapshot store, new spill module, and the settings memory block.

## 2026-09-28 - Stable JS kernel prelude source URL (#2263)

### What changed

- `packages/senpi-codemode/src/kernels/js/worker-runtime.js`: the loader/contribution prelude is evaluated under one stable source URL (`senpi:kernel-prelude`) instead of a per-cell `` `${cellId}:prelude` `` URL, so identical prelude text reuses the engine's eval code-cache entry instead of gaining one per cell. Tests: `test/js-kernel-prelude-source-url.test.ts` pins the shared URL via the `__senpi_import__` stack frame across two cells.

### Why

- Every JavaScript eval cell re-evaluated identical prelude text under a cell-unique source name, which defeated the eval code cache: ~2.6 KB of kernel heap per cell, plateauing at ~3.5 MB across 2,000 code-cache entries after ~1,000 cells (#2263).

### Why an extension could not handle it

- The prelude evaluation site is the kernel worker runtime owned by this package.

### Expected merge conflict zones

- LOW: the prelude eval site in `worker-runtime.js`; the eval-mem-fix memory lane extends the same file's run path.

## 2026-09-28 - Live eval output updates stay proportional to the chunk

### What changed

- `packages/senpi-codemode/src/output/streaming-output-buffer.ts`: `TailBuffer` queues chunks and drops whole chunks that fall out of its window on append, trimming to the exact code-point boundary only when the window is read (same result as truncating after every append), so an append costs time and memory proportional to the chunk; a new `TailLineRing` keeps the last lines of a trailing byte window over a chunk stream in time proportional to the chunk.
- `packages/senpi-codemode/src/output/streaming-output.ts`: re-exports `TailLineRing`.
- `packages/senpi-codemode/src/tool/image.ts`: `EvalOutputOptions.onChunk` now receives the chunk itself instead of two whole-tail strings, and `EvalOutputCollector` exposes `cellTailText()` for the running cell state.
- `packages/senpi-codemode/src/tool/cell-runtime.ts`: the live update text reads an eight-line `TailLineRing` instead of splitting the whole aggregate tail per chunk, and output-driven live updates are coalesced to one per 100 ms (leading update immediately, trailing update with the latest tail; the same cadence as the core bash tool's `BASH_UPDATE_THROTTLE_MS`). `state.output` is refreshed with each emitted update and by `liveResult()` (detached peek), and the final result is unchanged.
- Tests: `test/output/tail-line-ring.test.ts` (byte-identical to the truncate-then-split reference over generated chunk sequences), `test/output/streaming-output.test.ts` (TailBuffer reference equivalence), `test/eval-cell-runtime-live-output.test.ts` (builder-level live-text equivalence per window, burst coalescing, `liveResult` current without waiting, no whole-output text reads while streaming); `test/eval-tool-output.test.ts` live-tail tests drive chunks one window apart with fake timers.

### Why

- Every output chunk rebuilt both retained tails and split the full aggregate tail to render a live preview, so a cell printing thousands of lines paid quadratic time and allocations (#2262). One update per chunk also produced tens of thousands of update objects carrying a fresh copy of the output tail, which raised the process memory peak whenever output streamed faster than consumers drained it.

### Why an extension could not handle it

- The output collector, the live update text, and the tail buffers belong to codemode.

### Expected merge conflict zones

- LOW: `streaming-output-buffer.ts`, the `onChunk` signature in `image.ts`, and the live-text block in `cell-runtime.ts`.

## 2026-09-27 - Tool kernel preludes in the eval kernels

### What changed

- `packages/senpi-codemode`: installs each active tool's `kernelPrelude` in the JS and Python kernels before a cell (only when an export is missing), removes a deactivated tool's exports, and lists each prelude's documentation line in the eval prompt.

### Why

- Extension tools can offer eval globals with no codemode edit.

### Why an extension could not handle it

- The kernels and the eval prompt belong to codemode.

### Expected merge conflict zones

- LOW: the kernel prelude plan, the eval prompt helper list, and the eval tool options.

## 2026-09-24 - Eval language errors list the enabled kernels

### What changed

- `packages/senpi-codemode/src/tool/eval-request.ts`: `parseEvalRequest` takes the enabled language list; a missing or unknown `language` fails with `eval run requires language — one of` those tokens, not the full js/py/rb/jl set.
- `packages/senpi-codemode/src/tool/eval-tool.ts`: execute passes the session's enabled languages into the parser so the teaching error matches the schema the model already sees.
- Tests: `test/eval-request-language.test.ts` pins a js-only execute path and a py+js parse path. QA: `scripts/qa-e2e-eval.ts` expects `one of "js", "py"` on the default host.

### Why

- The published schema already enumerates only enabled kernels. The teaching error still listed Ruby and Julia, which are off by default, so a model that omitted `language` was told to retry with a kernel that would then fail as unsupported.

### Why an extension could not handle it

- The eval request parser belongs to this package.

### Expected merge conflict zones

- LOW: the fork-only eval parser, its tests, and the QA driver.

## 2026-09-24 - Eval run schema and parser agree on required language/code

### What changed

- `packages/senpi-codemode/src/tool/types.ts`: the `language` union and `code` field descriptions now state "REQUIRED for run" (the language description also explains per-kernel persistent state). Both stay optional in the wire schema because the control actions (`peek`, `stop`, `list`) share it — the same treatment `summary` already had.
- `packages/senpi-codemode/src/tool/eval-request.ts`: a run with a missing or unknown `language` now fails with `eval run requires language — one of "js", "py", "rb", "jl"`, and a run without `code` fails with `eval run requires code — the cell body to execute, verbatim`, replacing the bare `eval run requires language` / `eval run requires code`.
- Tests: `test/eval-request-language.test.ts` pins the actionable parse errors, the schema descriptions, and the tool-execute error path. QA: `scripts/qa-e2e-eval.ts` drives the omitted-language call through a real session and asserts the actionable error.

### Why

- The published schema marked `language` (and `code`) optional with no description, so models omitted them and burned a round trip on an opaque TypeError. No default or last-used kernel exists, and py+js are both enabled by default, so guessing a default kernel could run the cell in the wrong interpreter — a surprising failure that still spends a kernel run. An explicit schema contract plus an actionable error is the root fix and matches the existing `summary` treatment.

### Why an extension could not handle it

- The eval tool's schema and request parser belong to this package.

### Expected merge conflict zones

- LOW: the fork-only eval schema/parser, its tests, and the QA driver.

## 2026-09-24 - Python preview ruff timeout follows the formatter budget (#2076 follow-up)

### What changed

- `packages/senpi-codemode/src/tool/display-python.ts` passes the ruff timeout (the formatter budget minus one second) as the formatter script's first argument; `display-python-script.ts` uses it instead of a fixed `timeout=4`.
- `test/eval-display-python.test.ts`: the fake-ruff tests share a `fakeRuff` helper with a 25 s budget and assert a marker file the fake writes, so a ruff that timed out can no longer pass the docstring-rejection test.

### Why

- The final gate review measured 3-13 s first-run latency for freshly written executables on macOS; the fixed 4 s timeout made the fake-ruff test fail there and let the docstring test pass without ruff running.

### Why an extension could not handle it

- The eval renderer belongs to this package.

### Expected merge conflict zones

- LOW: the Python display modules only.

## 2026-09-24 - Eval preview equivalence guards (#2076 follow-up)

### What changed

- `packages/senpi-codemode/src/tool/display-js-layout.ts`: the long-array break rewrites only the whitespace in each gap, so the parentheses of a parenthesized element (`[(a, 1), (b, 2)]`) stay.
- `packages/senpi-codemode/src/tool/display-js.ts`: besides the character guard, the preview must re-parse to the same program as the cell (positions, raw spellings, and parenthesization flags ignored; comments compared), otherwise the cell is shown as sent.
- `packages/senpi-codemode/src/tool/display-python-script.ts`: `same_tokens` becomes `equivalent`: a formatter result is kept only when `ast.dump` of it equals the source's and its string, number, f-string, and comment tokens have the same text. Rejects docstring normalization and `ast.unparse` output that is not valid Python (`1 .real`).
- `packages/senpi-codemode/src/tool/display-python.ts`: a rejected formatter promise settles as "no formatted cell" instead of an unhandled rejection.
- Tests: `test/eval-display-fixtures.ts` gains the parenthesized-element array; `test/eval-display-python.test.ts` gains a fake ruff that rewrites a docstring and the `1 .real` cell.

### Why

- A post-merge gate review of #2078 reproduced both cases: the character guard ignored `()` and Python whitespace inside strings, so a preview with a different meaning passed.

### Why an extension could not handle it

- The eval renderer belongs to this package.

### Expected merge conflict zones

- LOW: the display modules only.

## 2026-09-24 - Bun-laid-out JS previews and interpreter-formatted Python previews (#2076)

### What changed

- `packages/senpi-codemode/src/tool/display-code.ts`: `displayCode(code, language, onFormatted?)` dispatches dense cells (a line over 100 characters) per language. JavaScript is laid out only when the renderer runs on Bun (`process.versions.bun` plus a constructible `Bun.Transpiler`); on Node it is shown as sent. Python goes to the user's interpreter in the background. Ruby and Julia are shown as sent. The #2050 Babel line breaker is removed.
- `packages/senpi-codemode/src/tool/display-js.ts`, `display-js-mask.ts`, `display-js-layout.ts`, `display-js-ast.ts` (new): every literal, template, tagged template, identifier (one placeholder per spelling so labels resolve), private name, and directive is swapped for a placeholder, statement-level comments become placeholder statements, `Bun.Transpiler` lays the masked cell out (unwrapped for module syntax, inside an async function for top-level `return`), and the source text is substituted back with exact occurrence counts. Trailing line comments return to their statement's line, `for` headers print as `for (a; b; c)` / `for (;;)`, and one-line arrays over 60 characters still break one element per line. A comment inside an expression, a Bun parse failure, a count mismatch, or any non-layout character difference shows the cell as sent.
- `packages/senpi-codemode/src/tool/display-python.ts`, `display-python-script.ts` (new): the interpreter the py kernel detection finds (`python3`, `python`, `py -3`) runs a formatter script with the cell on stdin: ruff (PATH or the `ruff` package, `quote-style = 'preserve'`), then black (`string_normalization=False`), then `ast.unparse` over a cell whose strings, f-strings, and numbers are masked, only when it has no comments. A result that differs from the source beyond layout is discarded. Results are cached; at most two formatter processes run at once, each with a 5 s timeout.
- `packages/senpi-codemode/src/tool/code-preview.ts` (new, moved out of `render.ts`): `highlightedCode` passes the repaint callback. `render.ts` threads `context.invalidate` as `RenderEnvironment.repaint` for complete call args and results; the no-theme call frame passes it to `displayCode` the same way.
- `packages/senpi-codemode/AGENTS.md`: the "No Bun-only APIs" invariant now allows them only behind runtime detection with a correct Node path, and records the display-only fidelity rule.
- Tests: `test/eval-display-code.test.ts` (Node: cells shown as sent), `test/eval-display-code-bun.test.ts` (spawns `bun` for the layout and fidelity battery plus the rendered frame), `test/eval-display-python.test.ts` (real `python3`: ast layout, fallbacks, a fake ruff on PATH, repaint wiring), fixtures in `test/eval-display-fixtures.ts`.

### Why

- The #2050 preview only split lines, so dense cells kept minified spacing. The renderer runs on Bun in the compiled distribution, and Bun ships a printer; a raw `Bun.Transpiler` round trip is not faithful (it rewrites `"a\nb"` into a multi-line template, `0xff` into `255`, emoji into escapes, folds `typeof undefined`, and drops comments and directives), hence the masking. Python has no printer in the host runtime, so the user's own interpreter and formatters are borrowed when present.

### Why an extension could not handle it

- The eval renderer belongs to this package.

### Expected merge conflict zones

- LOW: `packages/senpi-codemode/src/tool/render.ts` imports, `RenderEnvironment`, the call and result `environment` literals, and the no-theme call frame; the display modules are new.

## 2026-09-23 - Readable preview for dense JS eval cells (#2050)

### What changed

- `packages/senpi-codemode/src/tool/display-code.ts` (new): `displayCode(code, language)` reformats a JS cell with a line longer than 100 characters. It parses with `@babel/parser` (top-level `await`/`return` allowed, as in the kernel) and turns the whitespace, comma, and comment regions between statements, inside non-empty blocks, and between the elements of a one-line array longer than 60 characters into indented line breaks. Every other character is copied verbatim. Parse failures, non-JS languages, and non-dense code return the input unchanged; results are memoized (64 entries).
- `packages/senpi-codemode/src/tool/render.ts`: `highlightedCode` and the no-theme call frame preview `displayCode(...)` instead of the raw cell.
- `packages/senpi-codemode/test/eval-display-code.test.ts`: the dense cell shape from the report, top-level `await`/`return`, comments, identity cases, and the rendered cell frame.

### Why

- Models often send a cell as one line of semicolon-joined statements, and the preview hard-wrapped it into an unreadable block. Reformatting only at display time keeps the tool arguments byte-identical (senpi#1472). Babel works under Node (the package's Node 24 target and Vitest) and Bun, and it keeps comments, which `Bun.Transpiler` would drop.

### Why an extension could not handle it

- The eval renderer belongs to this package.

### Expected merge conflict zones

- LOW: `packages/senpi-codemode/src/tool/render.ts` `highlightedCode` and the no-theme branch of `renderEvalCall`; `display-code.ts` is new.

## 2026-09-23 - Uncapped, purpose-framed eval summary (#2050)

### What changed

- `packages/senpi-codemode/src/tool/types.ts`: the `summary` field loses `maxLength` and `EVAL_SUMMARY_MAX_LENGTH`; its description drops the language-specific example and the truncation claim and asks for one line, in the language the user writes in, that is a progress update saying what the agent is doing and why rather than a label for the code. A literal English template ("Working on <task> to <purpose>") was tried and rejected: a real model copied the English words into a Korean summary.
- `packages/senpi-codemode/src/tool/eval-request.ts`: `clampEvalSummary` becomes `normalizeEvalSummary` (trim, whitespace collapse, blank -> absent; no truncation). The teaching error uses the same framing. `eval-tool.ts` `prepareArguments` and the render-time `displaySummary` call it.
- `packages/senpi-codemode/src/tool/render.ts`: `summaryVisualLines`/`summaryBlock` show the first `SUMMARY_PREVIEW_LINES` (3) wrapped lines of a collapsed summary with a trailing ellipsis and the whole summary when expanded, in the cell frame, the no-theme call frame, and the plain result frame.
- Tests: `packages/senpi-codemode/test/eval-request-summary.test.ts` and `packages/senpi-codemode/test/eval-render-summary.test.ts` (renamed from `eval-render-summary-clamp.test.ts`) pin the uncapped contract and the display bound; the coding-agent #1472 regressions exercise whitespace normalization, the preparation difference that remains.

### Why

- "WHAT this cell does" produced labels for the code block rather than a statement of the work in progress and its purpose, and the 80-character cap cut the purpose clause. The language-specific example is redundant with "the language the user writes in".
- The display bound keeps the src/tool rule that rendered output is capped, without capping what the model may write.

### Why an extension could not handle it

- The schema, request parser, and renderer are this package's own eval tool.

### Expected merge conflict zones

- LOW: `packages/senpi-codemode/src/tool/types.ts` summary field, `packages/senpi-codemode/src/tool/eval-request.ts` summary normalization, `packages/senpi-codemode/src/tool/render.ts` summary rendering.

## 2026-09-23 - Bound interpreter test concurrency in CI (#2039)

### What changed

- `packages/senpi-codemode/vitest.config.ts` limits CI and GitHub Actions to two fork workers, matching the existing coding-agent suite.
- `test/ci-worker-policy.test.ts` imports the actual configuration in isolated processes and verifies both CI signals, unchanged assertion deadlines, and unchanged local defaults.

### Why

- Real interpreter tests can each spawn several child runtimes. The default four-core scheduler ran three interpreter test files concurrently; the explicit bound reduces simultaneous runtime startup without increasing any timeout or skipping assertions.
- The reported Julia timeout was not reproduced in isolated macOS or Linux checks. This is concurrency hardening, not a claim that its exact historical delay was identified.

### Why an extension could not handle it

- `packages/senpi-codemode/vitest.config.ts` owns the test runner's worker pool, outside the runtime extension API.

### Expected merge conflict zones

- LOW: `packages/senpi-codemode/vitest.config.ts`, the `test` options; the regression is a new file.

## 2026-09-21 - Remove write-only Python prelude session state

### What changed

- `packages/senpi-codemode/src/kernels/py/prelude.py`: remove the unused `SESSION_ID` initializer, global declaration and init-frame assignment.

### Why

- `packages/senpi-codemode/src/kernels/py/prelude.py`: the internal variable had no readers in the package or its tests and was not exposed in the cell namespace. The init frame and `PI_SESSION_ID` environment contract remain unchanged.

### Why an extension could not handle it

- `packages/senpi-codemode/src/kernels/py/prelude.py`: the write-only state belongs to the embedded runner, so its removal is internal to that asset.

### Expected merge conflict zones

- LOW: `packages/senpi-codemode/src/kernels/py/prelude.py`, module globals and the init branch of `handle`.


## 2026-09-21 - Busy py kernel retires when its host died before boot finished (senpi#1659)

### What changed

- `src/kernels/py/prelude.py` starts a `senpi-named-parent-watch` daemon thread when `SENPI_PY_KERNEL_PARENT_PID` is set: every 500 ms it checks `os.kill(pid, 0)` and calls `_terminate_process_group()` on `ProcessLookupError`, closing the gap where the host died before the interpreter captured its baseline ppid (`getppid()` already returns the posthumous value, so the existing ppid watch sees no transition).
- `src/kernels/py/process.ts` `defaultSpawn` passes its own pid via `SENPI_PY_KERNEL_PARENT_PID` on non-Windows platforms; Windows spawns non-detached, so host-loss semantics differ there and the env var is not set.
- `test/py-kernel-parent-watchdog.test.ts` drives the kernel through the production `defaultSpawn` under a throwaway parent: a busy kernel retires within 3 s of host death and an idle kernel still retires on stdin EOF (skipped on win32 / when no python3 is present).

### Why

A detached py kernel whose host died before the prelude captured its baseline ppid never notices the loss: a busy cell never returns to the stdin loop, `getppid()` never transitions, and the orphan sleeps under init for days (senpi#1659) — a slow resource leak on long-lived hosts.

### Why an extension could not handle it

The host pid must be present in the kernel's environment at spawn time and the watchdog must run inside the kernel process itself; a host-side extension cannot inject a parent-death signal into an already-spawned detached interpreter, and the ppid it could observe is already posthumous at boot.

### Expected merge conflict zones

- LOW: `src/kernels/py/prelude.py` (`_watch_parent`/`_start_parent_watch` region), `src/kernels/py/process.ts` (`defaultSpawn`), `test/py-kernel-parent-watchdog.test.ts` (new file).

## 2026-09-21 - Forward agent isolation options to capable task hosts (senpi#1910)

### What changed

- `src/bridges/agent-bridge.ts` probes the configured task schema once per bridge via the existing host catalog, forwards advertised `isolated`/`apply`/`merge` options, normalizes boolean merge aliases, and preserves the unsupported-host warning. Foreground unapplied isolation raises `AgentIsolationNotAppliedError` with recovery fields; host isolation metadata is preserved, including on immediate handles.
- `src/bridges/reserved-dispatch.ts` passes the same catalog used by `tool_schema()` to the agent bridge for JS and HTTP transports.
- `src/kernels/js/worker-runtime.js`, `src/kernels/py/prelude.py`, `src/kernels/rb/prelude.rb`, and `src/kernels/jl/prelude.jl` preserve optional handle isolation details; Python no longer coerces string merge modes to booleans.
- `src/kernels/js/prelude.ts`, the Python/Ruby/Julia prelude docs, `src/prompt/eval-prompt-template.ts`, and `README.md` document capability gating, merge aliases, foreground errors, and waiting for background completion.
- `test/agent-bridge.test.ts` and `test/workpool-prelude.test.ts` cover bridge contracts and real-language transports; the existing prompt snapshot follows the updated shipped helper documentation.

### Why

- Capable task engines must receive the requested isolation controls instead of silently dropping them; unapplied foreground changes must not appear successful.

### Why an extension could not handle it

- This extension owns the reserved agent bridge and language adapters. Isolation execution remains entirely in the host task engine; no orchestration dependency or task-handle schema change is introduced.

### Expected merge conflict zones

- LOW: agent option/result mapping, reserved dispatch catalog forwarding, and the four language helper adapters and docs.

## 2026-09-21 - Configurable detached capacity and multi-job QA (senpi#1908)

### What changed

- `src/config/settings.ts` accepts the numeric `maxDetachedCells` setting (default 15) and resolves `SENPI_CODEMODE_MAX_DETACHED_CELLS` with the run-budget parser. `src/index.ts` and `src/tool/eval-tool.ts` share that resolver; the manager's cap also supplies `buildEvalPrompt`.
- README and package/kernel/tool guides describe queued same-language execution on one kernel, the global cap, `list`, and `eval_kernel_busy_reset_refused`.
- `test/config.test.ts` and `test/extension.test.ts` exercise file/default/environment admission and registration; `scripts/qa/eval-multi-job.ts` records a real session with JS/Python barriers, queued cancellation, reset refusal, completion notices and cleanup.
- `src/tool/eval-kernel-reset-refused-error.ts` includes its stable code in the refusal message, preserving the identifier when the session serializes thrown errors as text.

### Why

- File and environment settings must control both the advertised cap and actual admission after registration.

### Why an extension could not handle it

- This extension owns settings resolution, manager construction, and the eval prompt.

### Expected merge conflict zones

- LOW: settings schema/resolvers, manager creation, and README settings table.

## 2026-09-21 - Eval list and busy-kernel reset refusal (senpi#1908)

### What changed

- `src/tool/{types,eval-request,eval-tool,eval-tool-options,detached-eval-result,render}.ts` accept and render list controls with typed, cross-language live/recent metadata, without touching notifications. Peek/stop schema validation requires a nonempty cell id.
- `src/tool/{detached-cell-contract,detached-cell-snapshot}.ts` retain submission timestamps and reset-refusal error codes in terminal snapshots.
- `src/tool/{run-eval-cell,eval-kernel-reset-refused-error}.ts` reject busy-language resets, excluding the requesting queued cell, without resetting or stopping existing work.
- `src/prompt/eval-prompt-template.ts`, its shipped-copy snapshot, and README explain list observation and reset refusal. `test/eval-list-and-reset.test.ts` covers schema, execution, listing, notification preservation, reset refusal and recovery.

### Why

- Callers need a session-wide view of eval work and must not erase state used by another live cell.

### Why an extension could not handle it

- This extension owns the schema, cell registry, reset boundary, and renderer.

### Expected merge conflict zones

- MEDIUM: eval tool schema/execute overloads, detached snapshots/results, reset boundary, and prompt sentence.

## 2026-09-21 - Foreground capacity window and queued eval guidance (senpi#1908)

### What changed

- `src/tool/run-eval-cell.ts`, `cell-execution.ts`, and `src/timeouts/idle-timeout.ts` re-arm one submission-bound foreground wait after a refused detach. Bridge pauses cannot extend that deadline; shorter at-cap cells complete normally.
- `src/tool/detached-eval-result.ts`, `detached-cell-manager.ts`, and `types.ts` return a typed capacity cancellation, preserve queued-detached status, and report live-cell counts and queue predecessors. `cell-runtime.ts` emits queued progress.
- `src/tool/eval-tool.ts`, `src/prompt/{eval-prompt,eval-prompt-template}.ts`, and `src/extension/eval-status.ts` thread the configured cap into model guidance and show a queued marker rather than a fabricated elapsed time. README and the eval prompt snapshot follow the new contract.
- `test/eval-detach.test.ts`, `eval-steering-detach.test.ts`, and `eval-status-queued.test.ts` cover FIFO notifications, the 30/45/60-second cap window, targeted cancellation, bridge pauses, acquisition, and steering without cancellation.

### Why

- Reaching background capacity must neither reject short work nor block the turn beyond its foreground window. Queued work needs clear non-retry guidance and must not look like executing work.

### Why an extension could not handle it

- This extension owns foreground execution, watchdog cleanup, detached settlement, and the model-facing tool contract.

### Expected merge conflict zones

- MEDIUM: run-eval-cell, CellExecution watchdog, detached result conversion, eval prompt sentence and snapshot.

## 2026-09-21 - Capped detached set and queued kernel admission (senpi#1908)

### What changed

- `src/tool/detached-cell-{manager,contract,state,snapshot,status}.ts`, `managed-cell.ts`, and `terminal-snapshot-store.ts` track queued/running execution separately from detachment, cap detached cells globally, list live/recent cells, and dequeue queued stops without interrupting active work.
- `src/tool/{eval-tool,eval-tool-options,run-eval-cell,cell-runtime,detached-eval-result,eval-execution-event,types,render}.ts` admit same-language work, bind per-run callbacks, start budgets on kernel activation, expose `queued_ms` and queue predecessors, and render queued state.
- `src/config/settings.ts`, `src/index.ts`, `src/extension/eval-status.ts`, and `src/prompt/eval-prompt-template.ts` wire the default-15 cap and document submission-time hard limits versus execution-time budgets.

### Why

- Detached cells must not reject subsequent same-language work or consume its budget while it waits. Cell-specific callbacks prevent a later submission from stealing earlier output.

### Why an extension could not handle it

- The extension owns this cell state machine, kernel admission boundary, and renderer contract.

### Expected merge conflict zones

- MEDIUM: detached-cell manager, run-eval-cell, result/status rendering, and deadline fixtures.

## 2026-09-17 - Reject cell declarations that would replace kernel globals (senpi#1784)

### What changed

- `src/kernels/js/worker-shadow-guard.js` (new) lazily snapshots `globalThis` own names at the first guard call — the first cell's transform, when prelude globals exist but no cell-created global does — and reports the first binding that would replace a protected global.
- `src/kernels/js/worker-indirect-eval.js` calls the guard from `rewriteDeclaration` before emitting `globalThis[...]` assignments; a colliding top-level `const`/`let`/`var` (plain or destructured) now fails the cell with an error naming the identifier, the rename remedy, and the explicit `globalThis.<name>` escape hatch.
- `test/kernel-js-persistence.test.ts` covers plain/let/var/destructured rejection, native-global survival in the next cell, prelude-global protection, re-declaration of cell-created globals, and explicit `globalThis` assignments staying untouched.
- `scripts/qa-js-shadow-guard.ts` (new) drives the real kernel end to end: guard error text, native-global survival, destructured rejection, and re-declaration.

### Why

- Hoisting a declaration named after an existing global (`const fetch = ...`, `const [fetch] = ...`) silently replaced the platform or prelude global for every later cell; sessions wedged with confusing TypeErrors far from the cause and only a kernel reset recovered. The guard rejects the declaration before execution, so the failure is loud, local, and actionable.

## 2026-09-16 - Bind kernel-tools types to the host declaration (senpi#1731)

### What changed

- `src/kernels/js/kernel-tools-types.ts` aliases `KernelToolsInvokeOptions` / `KernelToolsInvokeScope` / `KernelToolsHostScope` from `@code-yeongyu/senpi`'s `KernelToolInvokeOptions` / `KernelToolInvokeScope`, types `KernelToolsCapability` as `ExtensionKernelTools`, and `KERNEL_TOOLS_CAPABILITIES satisfies ExtensionKernelTools["capabilities"]`.
- `src/tool/run-eval-cell.ts` types the cell capability object with `satisfies ExtensionKernelTools`.

### Why

- Coding-agent owns the public `ExtensionContext.kernelTools` declaration; this package implements it. Importing the host types here is the drift check (#1731).

### Why an extension could not handle it

- The capability object is constructed by the codemode kernel and published onto the host `kernelToolsStorage`; only this package can bind that object to the host type.

### Expected merge conflict zones

- LOW: `src/kernels/js/kernel-tools-types.ts`, `src/tool/run-eval-cell.ts`.

## 2026-09-16 - Call-scoped host-tool policy for kernel-tool invoke (#1731)

### What changed

- `src/kernels/js/kernel-tools-types.ts` adds `KernelToolsInvokeScope`/`KernelToolsHostScope`/`KernelToolsInvokeOptions`, the `KERNEL_TOOLS_CAPABILITIES` marker (`invokeScope: true`) and widens `KernelToolsCapability.invoke` to `(request, options?: AbortSignal | KernelToolsInvokeOptions)`.
- `src/kernels/js/kernel-tools-host.ts` normalizes the second argument, copies the caller's lists onto the `kernel-tool-invoke` frame only when the call names host tools, and rebuilds the typed refusal (`kernel_tool_host_denied` plus its `details`) from the reply.
- `src/bridge/kernel-tools-protocol.ts` carries the optional `scope` on `kernel-tool-invoke` and the optional `details` payload on kernel-tool errors.
- `src/kernels/js/kernel-tools-scope.js` holds the policy (deny wins, allow list refuses everything it does not name, malformed list fails closed) and the refusal factory; `src/kernels/js/kernel-tools-pump.js` puts the scope in the call-scoped bridge store and serializes `details`; `src/kernels/js/worker-core.js` refuses a scoped nested host call before it reaches the bridge.
- `src/tool/run-eval-cell.ts` publishes `capabilities` on the cell's capability object and forwards the options through `JavaScriptKernel.invokeKernelTool`.

### Why

- A consumer granting a parent's kernel tool to a child with a narrower tool policy had only two options: refuse the grant, or let the closure's nested `tool.<host>()` calls run with the parent's full permissions (#1731). The scope is per call, so the parent's own cells and queue are untouched.

### Why an extension could not handle it

- The refusal must happen inside the JS worker's call-scoped bridge context, between the closure and the host bridge, which only the codemode kernel owns.

### Expected merge conflict zones

- LOW: `src/kernels/js/kernel-tools-*`, `src/bridge/kernel-tools-protocol.ts`, `src/tool/run-eval-cell.ts`.

## 2026-09-16 - Kernel-tool capability on the worker tool-call path (#1754)

### What changed

- `src/tool/run-eval-cell.ts` computes the cell's `kernelTools` capability before the handler exists and passes it into `CellHandler` through `CellBridgeRuntime`.
- `src/tool/cell-handler.ts` enters `kernelToolsStorage.run(kernelTools, ...)` around each `tool-call` dispatch (reserved `agent()`/`output()` bridges, completion, and ordinary host tools), so `ExtensionContext.kernelTools` resolves for exactly the duration of every host tool call a live JS cell makes.

### Why

- The kernel's message callback fires from the worker's own message loop, outside the `kernelToolsStorage.run` scope that only wrapped the awaited run chain, so every host tool dispatched by a running cell saw an empty store and refused kernel-tool grants with `tools_unavailable` (#1754); the capability from #1647 was unreachable in the shipped product.

### Why an extension could not handle it

- The dispatch boundary between the JS worker's message loop and the host tool runtime is owned by the codemode cell handler.

### Expected merge conflict zones

- LOW: `src/tool/cell-handler.ts`, `src/tool/run-eval-cell.ts`.

## 2026-09-16 - Live host and foreign kernel-tool name collisions (#1647)

### What changed

- Session manager passes live `hostToolNames` / `foreignLanguageNames` providers into the JS kernel. Foreign names come from `listKernelToolNames()` on the other kernels of the same session (py/rb/jl).
- Worker init still carries optional name arrays. The host re-resolves providers on worker start and before each cell via `kernel-tools-names`, so MCP attach after kernel start collides at `tool()`.
- py/rb/jl kernels expose `listKernelToolNames()` (currently empty) as the source of truth for cross-language collisions.

### Why

- Host names were a one-shot `listTools()` snapshot, and `foreignLanguageNames` never left session-manager, so production JS `tool()` missed Python-side names and tools attached after worker start.

### Why an extension could not handle it

- Collision sets live in the worker registry and session kernel map.

### Expected merge conflict zones

- MEDIUM: `src/extension/session-manager.ts`, `src/kernels/js/worker-startup.ts`, `src/kernels/js/context-manager.ts`, `src/bridge/kernel-tools-protocol.ts`.

## 2026-09-16 - Fail-closed JS kernel-tool parser and nested interrupt (#1647)

### What changed

- `src/kernels/js/kernel-tools-parse.js` is the only parser (Babel `.ts` copy removed). It accepts `function name(` / `async function name(` with IdentifierName parameters, including unicode and arrow-containing bodies, and rejects trailing commas, defaults, rest, destructuring, arrows, generators, and classes.
- Worker init carries `hostToolNames` / `foreignLanguageNames` into `createKernelToolRegistry`. JS names that would require MCP mangling are rejected rather than rewritten.
- Parent interrupt aborts nested kernel-tool waits with `kernel_tool_stale` so the host waiter settles once.
- py/rb/jl kernels expose describe/invoke that return `tools_unavailable`.

### Why

- Unit tests locked the unused Babel parser while the worker guessed trailing commas, over-rejected `=>` in bodies, skipped live collision rules, and hung nested invokes across interrupt.

### Why an extension could not handle it

- Worker parser, init protocol, and nested pending maps are kernel internals.

### Expected merge conflict zones

- MEDIUM: `src/kernels/js/kernel-tools-parse.js`, `src/kernels/js/worker-core.js`, `src/kernels/js/worker-runtime.js`, `src/bridge/protocol.ts`.

## 2026-09-16 - Reentrant JS kernel tool pump (#1647)

### What changed

- Host/worker protocol adds correlated kernel-tool describe/invoke/cancel/reply frames serviced off the top-level run queue.
- Nested invokes use a call-scoped pending-reply map so `read()` inside a parent tool cannot deadlock behind `agent()`.
- Recursive `agent()`/`workpool()` from a kernel tool returns `kernel_tool_recursion`; reset/kill rejects waiters with `kernel_tool_stale`.
- `scripts/qa/omp-item6.ts` event-gates parent-awaits-child and reset/recursion cases.

### Why

- A parent JS cell awaiting a child must keep pumping nested host bridges without a second top-level eval.

### Why an extension could not handle it

- Worker message dispatch and run-queue ownership are kernel internals.

### Expected merge conflict zones

- MEDIUM: `src/kernels/js/worker-core.js`, `src/kernels/js/context-manager.ts`, `src/bridge/protocol.ts`.

## 2026-09-16 - Fenced JS kernel tool descriptors (#1647)

### What changed

- `src/kernels/js/kernel-tools-*.js` parse named functions, apply MCP naming rules, and fence descriptors by generation/revision.
- `tool(fn, metadata?)` is callable in the JS worker while `tool.<name>()` host calls remain.
- `src/bridges/agent-bridge.ts` accepts and forwards `tools: string[]`.
- Bridge protocol schemas include kernel-tool describe/invoke frames; production invoke pumping is not enabled yet.
- `vitest.config.ts` merges workspace source aliases from `vitest.base.ts` so Node-hosted Vitest can load agent-bridge tests without package dist.

### Why

- In-process children need live, fenced parent JS functions without persisting closures or colliding with host/reserved names.

### Why an extension could not handle it

- Kernel globals, bridge frames, and agent argument forwarding are owned by codemode.

### Expected merge conflict zones

- MEDIUM: `src/bridge/protocol.ts` host/kernel unions, `src/kernels/js/worker-runtime.js` `tool` global, `src/bridges/agent-bridge.ts` argument schema.

## 2026-09-16 - Workpool aggregate QA and reset retention (#1646)

### What changed

- `src/bridges/agent-bridge.ts` sets `additionalProperties: true` on the task-handle schema so extra producer fields match the frozen contract.
- `scripts/qa/omp-item2-plugin.mjs` subscribes to `senpi-task.workpool-aggregate` on the parent session JSONL before close and asserts `pool_id`, keyed results in input order, and no `yield_unavailable`.

### Why

- Happy QA hardcoded `aggregateVerified: false` and could not certify a working O2 producer; kernel-reset tests inspected a canned fixture ID that could not observe a dropped engine pool.

### Why an extension could not handle it

- Task-handle validation and the checked-in workpool QA runner are owned by codemode; an extension cannot change the consumer schema or the ship-gate assertion.

### Expected merge conflict zones

- LOW: `agent-bridge.ts` schema options and `scripts/qa/omp-item2-plugin.mjs` aggregate extraction.

## 2026-09-13 - Typed task handles and host workpool sugar (#1646)

### What changed

- `src/bridges/agent-bridge.ts` validates structural `task_id`/`run_epoch` details and removes all final-handle prose fallback. Background failures raise `invalid_task_handle`; foreground text/schema behavior is unchanged.
- The JS/Python/Ruby/Julia preludes forward `workpool` create/push/close/inspect/cancel through the existing host-tool surface and retain only an opaque pool ID. Task handles retain the host epoch in every language.
- `src/bridge/http-server.ts`, `src/tool/cell-handler.ts`, and the kernel error transports preserve typed error codes. Missing workpool hosts produce `workpool_unavailable`.
- The eval helper documentation describes engine ownership and explicit close; `scripts/qa/omp-item2.ts` exercises all kernels and the separately built local O2 plugin without paid calls.

### Why

- Multiple task IDs in prose must not bind the wrong task, and kernel reset must not become the owner of engine work. A convenience adapter cannot select a worker default or emulate missing aggregate support.

### Why an extension could not handle it

- These bridge result boundaries and embedded prelude globals are owned by codemode. The engine itself remains an external host tool; no orchestration package is imported by product code.

### Expected merge conflict zones

- LOW: agent result validation, prelude helper installation, typed error forwarding, and helper documentation. No kernel scheduler, reserved bridge, task polling, or isolation changes.

## 2026-09-15 - Static detached cards and self-stopping live ticker (#1696)

### What changed

- `packages/senpi-codemode/src/tool/render.ts` narrows `isLiveCellStatus` to `pending`/`running`, so detached cell cards render static (frozen elapsed time) instead of arming the 1 Hz repaint ticker forever.
- `PlainTextComponent` gains an idle guard: the ticker counts ticks since the last `render()` and stops itself after 60 (a live row repaints every tick, so 60 renderless ticks means the row was dropped by a transcript rebuild or session switch); the next `render()` rearms it.

### Why

- Detached snapshot cards never receive a terminal re-render, so their 1 Hz tickers ran for the session lifetime; rows dropped by transcript rebuilds had no dispose path and accumulated intervals. Measured idle sessions burned 2-8% CPU each on leaked repaint timers.

### Why an extension could not handle it

- The ticker is an internal component lifetime decision; extensions see neither the render component contract nor the host's row-replacement cycle.

### Expected merge conflict zones

- LOW: `render.ts` ticker block and `isLiveCellStatus`. Rendered output for pending/running/terminal cards is unchanged; detached cards keep their icon and label with a frozen elapsed value.

## 2026-09-15 - Bound eval-cell, tool-call, and display retention (#1695)

### What changed

- `packages/senpi-codemode/src/tool/detached-cell-manager.ts` moves settled cells out of the live registry into a 32-entry terminal snapshot LRU (`terminal-snapshot-store.ts`), keeping `peek`/`stop`/`waitForTerminal` answerable for recent cells while `dispose` clears both maps; the managed-cell factory moved to `managed-cell.ts`.
- `packages/senpi-codemode/src/kernels/js/context-manager.ts` caps the pull-API pending tool-call queue at 256 (drop-oldest) and clears it on interrupt/reset/close/crash, mirroring the subprocess kernel; `packages/senpi-codemode/src/kernels/shared/subprocess-queue.ts` gains the same cap.
- `packages/senpi-codemode/src/tool/image.ts` caps per-cell display buffers (8 images, 24 MB base64, 64 JSON outputs) with elision counters and a sink note; resize and result marshalling split into `image-resize.ts` and `tool-result-marshal.ts`.

### Why

- Long-lived sessions retained every settled cell (result + closures), every unconsumed tool-call message (full tool arguments), and every display payload for the session lifetime, growing idle session heaps to multiple GB.

### Why an extension could not handle it

- The live-cell registry, kernel message queues, and the per-cell output collector are all internal ownership boundaries; no extension hook sees settled cells, kernel bridge frames, or display messages before retention.

### Expected merge conflict zones

- LOW: `detached-cell-manager.ts` settlement and lookup paths; `context-manager.ts` tool-call branch and lifecycle teardown; `image.ts` display collection. Behavior of active cells, the pull-based `nextToolCall` contract within its 256-message budget, and display ordering under the caps is unchanged.

## 2026-09-13 - Session cwd and authoritative goal-store environment (#1663)

### What changed

- `packages/senpi-codemode/src/kernels/session-env.ts` adds `PI_SESSION_CWD` and optional `PI_GOAL_STORE_FILE` from the extension context, clearing inherited values before applying the active session. The shared subprocess environment carries both to Python, Ruby, and Julia.
- `packages/senpi-codemode/src/kernels/js/worker-core.js` mirrors both keys in its worker-init clearing list, including the isolated inline fallback and children spawned by cells.

### Why

- A kernel's process cwd or session JSONL path cannot identify the authoritative goal store for an overridden session directory or an in-memory session. Consumers need host-resolved values, and an omitted optional value must never expose a stale parent session's path.

### Why an extension could not handle it

- `packages/senpi-codemode/src/kernels/session-env.ts` owns the environment contract at interpreter creation; `packages/senpi-codemode/src/kernels/js/worker-core.js` owns the separate worker environment before cells or their imports run. Consumer extensions cannot sanitize either boundary themselves.

### Expected merge conflict zones

- LOW: `packages/senpi-codemode/src/kernels/session-env.ts` key list, structural context slice, and resolver; `packages/senpi-codemode/src/kernels/js/worker-core.js` mirrored key list. Runtime factory plumbing is unchanged because it already passes the context.

### Tests

- `test/session-env.test.ts`: resolution, optional omission, inherited-value clearing.
- `test/js-kernel-session-env.test.ts`: worker/inline cells and children, inherited-value clearing.
- `test/py-kernel-session-env.test.ts`: subprocess sanitization and live Python/child values.
- `test/extension-session-env.test.ts`: session-start forwarding and exact environment snapshots.

## 2026-09-13 - Steering detaches eligible foreground evaluations (#1637)

### What changed

- `packages/senpi-codemode/src/tool/run-eval-cell.ts` subscribes to the invocation's steering-only signal before acquiring a kernel, checks queued steering at readiness, and reuses the idle watchdog's successful detach transition. Failed steering admission preserves the foreground wait without cancellation. The listener is removed when the foreground call returns or rejects.
- `packages/senpi-codemode/src/tool/detached-cell-manager.ts` refuses a detach when its language already has a detached owner, preserving the existing one-slot limit at the transition itself.

### Why

- Queued steering should release the interactive turn without killing computation or in-flight bridge work. Boot-time steering must not be lost, and a colliding detach must not replace another cell's ownership.

### Why an extension could not handle it

- `packages/senpi-codemode/src/tool/run-eval-cell.ts` owns the foreground wait and cancellation separation; `packages/senpi-codemode/src/tool/detached-cell-manager.ts` owns atomic detached admission. Neither transition is replaceable from a consumer extension.

### Expected merge conflict zones

- LOW: `packages/senpi-codemode/src/tool/run-eval-cell.ts` around idle detachment, kernel readiness, and foreground settlement.
- LOW: `packages/senpi-codemode/src/tool/detached-cell-manager.ts` around `detach()` admission. No kernel queue, capacity setting, or deadline duration changes.

## 2026-09-11 - Column-capped eval output keeps a recovery artifact

### What changed

- `src/output/streaming-output-buffer.ts` and
  `src/output/streaming-output.ts`: raw output now starts the existing spill
  artifact when the per-line column cap drops bytes, even if the total output
  has not crossed the spill threshold.
- `src/prompt/eval-prompt-template.ts`: large text guidance now directs eval
  callers to bounded chunks or offset-based file reads and treats truncation
  notices as incomplete output.
- `test/output/streaming-output.test.ts`: column-cap truncation proves that the
  preview remains bounded while the artifact contains the complete raw stream.

### Why

- A long `console.log` line can be truncated by the output column cap before
  the spill threshold. Without an artifact, the model has no reliable way to
  recover the omitted bytes.

### Why an extension could not handle it

- The column cap and raw-stream mirroring are owned by `OutputSink` before the
  eval tool result and notice are built; an external extension cannot recover
  bytes that the sink never writes.

### Expected merge conflict zones

- LOW in `src/output/streaming-output.ts` around `push()` and `#mirrorRaw()`.
- LOW in `src/prompt/eval-prompt-template.ts` and
  `test/output/streaming-output.test.ts`.

## 2026-09-10 - Every eval cell gets a run budget; `timeout` is that budget

### What changed

- New `src/timeouts/run-budget.ts` (`RunBudget`): a pausable, cumulative watchdog over a cell's own execution time. Unlike `IdleTimeout` it does not restart after each host tool call; it charges only un-parked time (nested pause depth), fires once with a `TimeoutError` naming the budget, and is disposable.
- New `src/tool/cell-deadlines.ts` (`CellDeadlines`): the wall-clock hard limit timer moved here out of `detached-cell-manager.ts`, next to the run budget; first expiry wins and disarms the other. `EvalDetachedCellManager` creates one per cell at `create()` (hard limit = `max(hardLimitSeconds, timeout)`, run budget = `timeout ?? runBudgetSeconds`), exposes `pause(cell)`/`resume(cell)`, and routes both expiries through the existing foreground (`onKill` -> `CellExecution.cancel`) and detached (`#cancel` -> `kernel.interrupt`) paths. The snapshot carries `runBudgetSeconds` when the budget killed the cell and the completion notification says so.
- `src/config/settings.ts`: `runBudgetSeconds` (default 300, `SENPI_CODEMODE_RUN_BUDGET_SECONDS`, `resolveRunBudgetSeconds`); the three env resolvers share one parser.
- `src/tool/run-eval-cell.ts` (split out of `eval-tool.ts`, which sat at 258 pure LOC) and `cell-execution.ts`: the idle watchdog is now optional and only interactive calls get one, with `timeoutMs = min(cellTimeoutSeconds, foregroundWindowSeconds)`; `timeout` no longer feeds it. `timeout-pause`/`timeout-resume` status frames are forwarded to the manager as well as the idle watchdog.
- `src/tool/types.ts`: the `timeout` and `on_timeout` descriptions are rendered from `EvalDeadlineSeconds` (run budget, effective detach point, hard limit) so a settings or env override shows in the tool contract. `src/prompt/eval-prompt-template.ts` (template split out of `eval-prompt.ts`) states the run budget and the kernel-loss cost of a kill; `index.ts` threads `runBudgetSeconds` into both tool registrations and both cell managers.

### Why

- A detached js cell had no bound on its own work short of the 1800s bash-parity hard limit, while one running cell blocks its whole language kernel and a killed js cell that cannot settle (a pending `Bun.$`, a sync call) restarts the worker with every global lost. Observed 2026-09-10: two `find` walks over a 450-node_modules volume held the js kernel for 10.5 minutes, then the same mistake in the py kernel; the model had no number to reason against because the schema named none. Five minutes of own execution time is the default now, host tool calls are exempt so `agent()` DAG cells keep working, and the contract is in the schema.
- `timeout` carried two meanings (detach budget capped at the window, plus a hard-limit raise) that matched neither bash nor the model's intent ("let it run this long"). It is now one thing: the cell's run budget, bash's kill-deadline reading.
- Print/json calls used to die at a 30s idle watchdog; they are now bounded by the same run budget as interactive cells, so a `timeout` means the same thing in every mode.

### Tests

- `test/run-budget.test.ts`: cumulative accounting, parked time not charged, nested pauses, orphan resume, dispose, single fire.
- `test/eval-run-budget.test.ts`: detached kill and notification, parked survival with resumed counting, hard limit while parked, explicit `timeout` both directions, detach at the idle budget with a larger `timeout`, print-mode kill by the budget, kernel status frames freezing the budget, in-budget completion.
- `test/eval-schema-deadlines.test.ts`: configured numbers reach the schema descriptions and the eval description.
- Contract updates: `eval-detach` (print mode), `eval-foreground-window` (window caps the idle budget), `eval-hard-limit` (explicit timeout raise measured on a parked cell), `eval-tool-timeout-state` / `eval-bridge-finalization` / `eval-tool-interrupt` (budget message), `config`, `interpreter`, `extension`, prompt snapshot.

## 2026-09-09 - Eval description teaches cell mechanics; routing moved to the presets

### What changed

- `src/prompt/eval-prompt.ts`: every dialect block (`<eval_first_batching>`, `<gpt_eval_dialect>`, codex, kimi, default) drops the "default execution surface / one cell per multi-call step / never a chain / return ONLY distilled facts" wording and keeps mechanics: batch a step's independent calls in one cell with `parallel(thunks)`, write real code around them, keep every failed or missing item in the result verbatim, re-read truncated output before deciding, and (with monitor) start long-running work through `tool.monitor`. `BATCHING_GUIDELINES` are one-line pointers without capitals. The routing decision (what is batched, what runs one at a time and is observed) now lives once, in the model's preset.
- `test/prompt.test.ts`: the guideline equality uses the new default line; dialect markers are checked by tag and by shape (no all-caps words of five or more letters in the Kimi instruction, no `NEVER` in the default instruction) instead of pinned slogans.

### Why

- The same instruction rendered in three homes per session (tool description, preset rule, system guideline). Prompt-engineering skill: one home per rule; the description is the right home for mechanics because it renders for every model, the preset for routing because that wording is per model. Distilled-only returns hid the detail the next step needed in 14% of sampled cells (2026-09-09 census), so the description now names the failure-verbatim rule instead of "return ONLY distilled facts". o200k: default 1396 -> 1278, claude 1390 -> 1291, kimi 1397 -> 1277, codex/gpt 1325 -> 1321.

## 2026-09-07 - Bun.spawnSync inherits the pinned session environment

### What changed

- `src/kernels/js/worker-shell-capture.js` wraps `Bun.spawnSync` under the same environment pin gate as `Bun.spawn`: when a session environment was applied and the call passes no explicit `env`, the worker's `process.env` view is injected (array and object call forms); explicit `env` is left untouched and the original is restored on uninstall.

### Why

- Measured on Bun 1.4.0: a Worker's `process.env` writes are visible to `Bun. and `node:child_process` but not to `Bun.spawn`/`Bun.spawnSync` without an explicit `env`, which inherit the OS environ. The 2026-09-07 session-environment change covered `Bun.spawn` only, so a cell using `Bun.spawnSync` could still route per-session tooling (e.g. the omo ulw-loop toolkit keyed on `PI_SESSION_ID`) to the wrong scope.

### Tests

- `test/js-kernel-shell-capture.test.ts`: pinned / explicit-env / object-form `spawnSync` cases and a no-session pass-through plus restore case (fake Bun records `spawnSync` calls).
- `test/js-kernel-session-env.test.ts`: the worker + inline matrix runs a real `Bun.spawnSync` child when the cell runtime is Bun.


## 2026-09-07 - Eval kernels carry the session environment

### What changed

- New `src/kernels/session-env.ts` resolves the per-session `PI_*` environment (`PI_SESSION_ID`, `PI_SESSION_FILE`, `PI_PROVIDER`, `PI_MODEL`, `PI_REASONING_LEVEL`) from the extension session context and merges it over the inherited environment with the bash tool's delete-then-set semantics.
- `runtime-factory` resolves the environment at session start and threads it through `CreateCodemodeSessionManagerOptions.sessionEnv` into every kernel: the JS worker applies it to its own `process.env` at worker init (so `env()`, `process.env`, `Bun.$`, `Bun.spawn`, and `child_process` children all see it), and the py/rb/jl interpreters spawn with it merged into their environment (so `os.environ` and their children see it). Restarted or reset interpreters re-apply it because it is a kernel option, not a one-shot spawn side effect.
- Under Bun a `delete process.env.X` does not unsetenv, so `worker-shell-capture.js` additionally pins the worker's environment view (`$.env` seed plus explicit `env` on captured `Bun.spawn` calls without one) whenever the session environment deleted inherited keys; without this, children would still see deleted `PI_*` values in the OS environment.

### Why

- A child spawned from an eval cell saw no `PI_SESSION_ID`, so `omo-agent-toolkit ulw-loop` invoked from a cell resolved the cwd-global state instead of the active session — a real data-corruption path. The contract is that a child spawned from eval sees the same session environment a child spawned from the `bash` tool sees; the core exposes no importable helper for that set (its bash implementation is private and the host package is a type-only dependency here), so the five-key contract is mirrored in one documented helper.

## 2026-09-07 - Fail clearly when compiled codemode assets are missing

### What changed

- Kernel runtime asset resolution now rejects Bun virtual paths and reports the missing codemode sidecar beside the executable, while skill contribution resolution remains non-throwing.

### Why

- Compiled binaries cannot pass embedded `/$bunfs` paths to workers or subprocesses; the actionable error identifies the expected sidecar asset and deployment fix.


## 2026-09-06 - Bun eval description steers away from Bun.spawnSync

### What changed

- `src/prompt/eval-prompt.ts`: the Bun runtime sentence gains one instruction after the WebView
  clause: "Shell out through `Bun.$` or `Bun.spawn`, never `Bun.spawnSync`: a synchronous child blocks
  the worker, so a stop or timeout then loses every variable."

### Why

- Session audit (#1403): models wrapped shell commands in `Bun.spawnSync` inside cells; a worker blocked
  in a synchronous call cannot honour `interrupt`, so the stop that #1406 made bounded still has to
  replace the worker and drop its globals. The model cannot derive the worker-thread limit; the async
  forms settle cooperatively and keep the kernel.

### Why an extension could not handle it

- Prompt text owned by this package; no runtime behavior changed.

### Expected merge conflict zones

- LOW: fork-only description text.

## 2026-09-06 - JS kernel: cooperative interrupt, bounded stop, stdin isolation (#1403)

### What changed

- `src/kernels/js/worker-core.js`: handles the `interrupt` bridge message. It emits an
  `interrupt-ack` status at once, rejects every pending bridge `tool.*` call and any later call from
  the same cell with `CellInterruptedError` (`JS cell interrupted: <reason>`), and asks the runtime to
  kill the cell's children, so a cell parked on a bridge call or a spawned child settles without
  losing the worker.
- `src/kernels/js/worker-runtime.js`: tracks `Bun.spawn` children created during the active cell
  (forgotten when they exit or the cell ends) and kills the live ones on `interrupt()`.
- `src/kernels/js/worker-shell-capture.js` (+ `.d.ts`): while a cell is active every `Bun.$`
  template is framed as `true | (\n<template>\n)` so no command inherits the host's terminal as
  stdin; `Bun.spawn` children are reported through the new optional `onChild` hook.
- `src/kernels/js/context-manager.ts`: `interrupt()` and the kernel timeout go through
  `#stopActive` - post `interrupt`, wait for the ack (`INTERRUPT_ACK_MS`) and then the settlement
  grace (`JS_INTERRUPT_GRACE_MS`), and only replace the worker when the cell stays unsettled;
  the host-composed result (`interruptResult`) wins over the worker's own error text; a worker
  abandoned at the termination deadline gets a stderr note into the cell output. The worker
  generation moved to `src/kernels/js/worker-slot.ts` (startup with inline fallback, message
  fencing, bounded retirement) and the startup sequence to `src/kernels/js/worker-startup.ts`
  (also the new home of `resolveJsWorkerEntryUrl`, re-exported from `context-manager.ts`).
- `src/kernels/js/interrupt-bounds.ts`: `awaitCooperativeSettlement`, `retireWorker` (bounded by
  `WORKER_TERMINATE_DEADLINE_MS`), `abandonedWorkerNote`.
- `src/kernels/js/run-queue.ts`: pending runs carry `settlement`, `interruptResult`,
  `interruptAck`, `settledByWorker`; `settleAll` prefers the in-flight interrupt result.
- `src/bridge/reserved.ts`: `INTERRUPT_ACK_OP`.
- `src/tool/detached-cell-manager.ts`: `stop` and the hard limit cancel through `#cancel`, which
  parks the completion notification (`interruptOutcome`) until the kernel reported whether state
  survived and keeps the handle's `note`; the public snapshot/notifier/options interfaces moved to
  `src/tool/detached-cell-contract.ts` (re-exported) and the status/wake-source projections to
  `src/tool/detached-cell-status.ts`; `src/tool/detached-notification-queue.ts` awaits async
  snapshots; `src/tool/detached-cell-snapshot.ts` and `src/tool/detached-eval-result.ts` carry
  `interruptNote` into the stop result.
- `src/tool/cell-execution.ts` + `src/tool/interrupt-note.ts`: the foreground timeout path keeps the
  whole interrupt handle (`interruptHandle`) so `describeTimeoutState` can wait for a bounded stop
  and append the kernel's note; `src/tool/types.ts` adds the optional `note` to
  `KernelInterruptHandle`.
- `src/tool/detached-cell-notification.ts`: the state note comes from `interruptionStateNote` /
  `unknownInterruptionStateNote` (`src/tool/interrupt-note.ts`) instead of a per-language constant.

### Why

- Audit of 30k eval calls (#1403): `stop` on a worker blocked in `Bun.spawnSync` hung the tool call
  (51 min in production) because `worker.terminate()` had no deadline; `Bun.$` inherited the TUI's
  stdin so `cat`, ssh/git prompts, and keychain dialogs blocked cells forever; every interrupt or
  timeout wiped the VM and the note claimed the worker was "unresponsive" without ever asking it.
  Python already preserves state on SIGINT; JavaScript now matches it where the cell can settle and
  tells the truth where it cannot.

### Why an extension could not handle it

- Interrupt delivery, worker lifecycle, and the shell wrapper live inside the kernel package's
  worker protocol; no extension can reach the worker thread or the run queue.

### Expected merge conflict zones

- MEDIUM: `src/kernels/js/context-manager.ts` was split; an upstream change to worker startup or
  interrupt lands in `worker-slot.ts` / `worker-startup.ts` / `interrupt-bounds.ts` now.
- LOW: `worker-core.js`, `worker-runtime.js`, `worker-shell-capture.js`, `detached-cell-*.ts`.

## 2026-09-05 - Explain eval's run-only language requirement

- The live and exported eval schemas describe `language` as required for runs,
  with no default kernel, while keeping it optional for `peek` and `stop`.
- Request parsing distinguishes an omitted language from an unsupported value
  and lists the supported language identifiers for invalid values.
- The README documents explicit language selection for runs and language-free
  `peek`/`stop` requests.
- Regression: `test/eval-request-language.test.ts` covers distinct diagnostics,
  omitted run languages, and language-free control requests. Fixes #1395.

## 2026-09-05 - GPT eval dialect routes waits through tool.monitor

### What changed

- `src/prompt/eval-prompt.ts`: in `<gpt_eval_dialect>` the `tool.monitor` line moves ahead of the
  detach line and reads "A wait or a long run (build, test run, deploy, watch) starts through
  `tool.monitor({ command, filter })` in that same cell with the decisive-line filter; its event wakes
  the turn, so no cell sits on the wait and no child is spawned for it." The detach sentence is
  unchanged and now describes computation cells. The GPT batching guideline (the line senpi renders
  under `## Tool Guidelines`) becomes monitor-aware: with `monitor` reachable it reads "Use eval to
  compose tool work in one cell; a wait or a long run starts through `tool.monitor` in that cell, so
  no cell sits on it and nothing polls."; without it the previous detach wording stays.
- `test/prompt.test.ts`: pins the monitor-aware guideline copy for `gpt-5.6` with `monitor: true`,
  and that the gpt description names `tool.monitor(` before "detach on timeout" and carries "no cell
  sits on the wait". Existing gating and dialect assertions are unchanged.

### Why

- The GPT guideline said "long cells detach on timeout and notify on completion, so do not poll" -
  the only wait mechanism the system prompt named for GPT models, while the subscription route lived
  three lines down in the tool description. A multi-round backtest against the real `gpt-6-astra`
  (eval-only tool shape) showed the consequence on a CI-then-merge request: 2 of 3 samples awaited
  `gh pr checks --watch` through `Bun.spawn` inside a cell, a form the guideline sanctioned. Two routes
  for one situation is the contradiction the GPT-5.6 guide warns about; the guideline now names the
  route, the description states the cost once (a cell that waits holds the kernel; a child spawned
  to watch burns a session), and the detach fact stays as mechanics rather than advice.

### Why extension system couldn't handle this differently

- Prompt text owned by this package; no runtime behavior changed.

### Expected merge conflict zones on next upstream sync

- LOW: fork-only dialect text and its test.

## 2026-09-04 - eval tool description diet, second pass

### What changed

- `src/prompt/eval-prompt.ts`: the `Fields:` block is gone; the description names the enabled
  `language` values and defers every per-field rule (`summary`, `timeout`, `on_timeout`, `reset`,
  `action`) to the parameter schema, which already carries each of them. The detach paragraph is one
  sentence pair (what detaches, how to peek/stop). Helper doc lines drop restated words but keep every
  signature; the `<workflow>` block keeps the graph rules in one sentence each. The `jl` handle form
  now gets a separator when it follows `py`/`js` (`/ \`handle=true\``), fixing a fused
  `}\`\`handle=true\`` render that the all-languages snapshot had pinned.
- `test/prompt.test.ts` + snapshot: the field-semantics test now asserts the schema is the single home
  (no `- \`timeout\``/`\`on_timeout\`` in the description) and that the guideline still states reset
  scope; the handle-form test gains the four-language case and rejects the fused `jl` form.

### Why

- After the first diet the gpt/codex dialect still rendered 1,489 o200k tokens (description +
  guidelines, py+js, spawns). The `Fields:` list restated the parameter schema word for word (198
  tokens of schema text billed twice), and the detach/busy-kernel text said the same thing in three
  places. Every deleted sentence has a surviving home; no helper signature or dialect block changed.

### Why an extension could not handle it

- The description is built inside this package's `buildEvalPrompt`; there is no hook that lets an
  outer extension shorten a tool description it does not own.

### Expected merge conflict zones

- LOW: `EVAL_PROMPT_TEMPLATE` prose and the three snapshot files. Upstream pi has no codemode
  package, so the zone is fork-only.

## 2026-09-04 - eval tool description diet

### What changed

- `src/prompt/eval-prompt.ts`: dropped `REUSE_CHAIN_EXAMPLES` (three embedded JSON call examples), collapsed the `<workflow>` block to one dense rule sentence, merged the three state-persistence restatements into one, tightened the timeout/on_timeout/hard-limit/detach prose, and removed the per-dialect "sleeping/timed retries are not waiting" clause from the monitor bullets (the terminal section owns that doctrine). Helper signatures and dialect selection are unchanged. Fixed the workflow block's fused `handle=True{ handle: true }` into per-language correct forms.
- `test/prompt.test.ts`: removed the reuse-chain filter test (its subject is gone), added the handle-form regression test, regenerated snapshots.

### Why

- The description cost ~2.0k tokens on every eval-enabled turn; the cuts are content the model already does by default or that the terminal section states. codex dialect 2002 -> 1588, claude 2058 -> 1648, kimi 2073 -> 1668, default 2079 -> 1668 (o200k).

### Expected merge conflict zones

- LOW: `eval-prompt.ts` template and the prompt snapshots; regenerate snapshots rather than merging.


## eval foreground window caps the interactive detach budget (2026-09-04)

### What changed

- `packages/senpi-codemode/src/config/settings.ts` adds `foregroundWindowSeconds` to the settings schema, `CodemodeSettings`, `defaultCodemodeSettings` (`60`), and `mergeSettings`, plus `DEFAULT_FOREGROUND_WINDOW_SECONDS`, `FOREGROUND_WINDOW_ENVIRONMENT_FLAG` (`SENPI_CODEMODE_FOREGROUND_SECONDS`), and `resolveForegroundWindowSeconds()` mirroring the hard-limit resolver.
- `packages/senpi-codemode/src/tool/eval-tool.ts` computes the timeout behavior first, then clamps the detach watchdog budget to `min(timeout ?? cellTimeoutSeconds, foregroundWindowSeconds)` only when the behavior is `"detach"`; `"error"` keeps the unclamped deadline. The wall-clock hard limit (`max(hardLimitSeconds, timeout)`) is untouched.
- `packages/senpi-codemode/src/tool/eval-tool-options.ts` adds the optional `foregroundWindowSeconds` factory option; `packages/senpi-codemode/src/index.ts` passes `resolveForegroundWindowSeconds(...)` at both eval registration sites.
- `packages/senpi-codemode/src/prompt/eval-prompt.ts` and `packages/senpi-codemode/src/tool/types.ts` document that `timeout` is the detach budget capped at the foreground window and that a larger value extends the hard limit, not the foreground block.

### Why

- A real session passed `timeout: 7000` to keep a long detached orchestration cell alive; because `timeout` had no cap it blocked the agent loop for ~2h and then hit the 7000s hard limit, killing the cell and restarting the kernel. The bash tool already separates a 60s foreground window from the kill deadline; eval had no equivalent, so `timeout` did the worst of both worlds.

### Why an extension could not handle it

- The detach-vs-error decision and the idle watchdog budget are computed inside this package's `runEvalCell`; no downstream hook can re-cap the detach timer before the cell is scheduled, and the setting must live in this package's settings schema and registration path.

### Expected merge conflict zones

- LOW in `src/config/settings.ts` around the settings schema, defaults, and resolver functions.
- LOW in `src/tool/eval-tool.ts` around the `timeoutMs` computation in `runEvalCell`.
- LOW in `src/index.ts` at the two `createEvalTool` registration sites.
- LOW in `src/tool/types.ts` and `src/prompt/eval-prompt.ts` around the `timeout`/`on_timeout` descriptions.


## Eval description subscribes to monitor events when available (2026-09-03)

### What changed

- `packages/senpi-codemode/src/prompt/eval-prompt.ts` adds a capability-gated monitor-subscription bullet to each emphasis dialect and folds filter/join/aggregate wording into the existing result-reduction bullets.
- `packages/senpi-codemode/src/tool/eval-tool-options.ts` carries the optional `monitor` capability, and `packages/senpi-codemode/src/tool/eval-tool.ts` forwards it to prompt construction.
- `packages/senpi-codemode/src/index.ts` detects `monitor` in `pi.getAllTools()` for session-runtime eval registration; the pre-extension fallback registration passes `false` deliberately because monitor is not loaded yet.
- `packages/senpi-codemode/test/prompt.test.ts` asserts both gated directions across all five dialects, and `packages/senpi-codemode/test/__snapshots__/prompt.test.ts.snap` records the intentional result-reduction wording change.

### Why

- With monitor reachable only through an eval cell, the eval description is the only model-facing surface that can teach the callable `tool.monitor({ command, filter })` form and the event-driven wait stance without naming an unavailable tool. The existing monitor rule is being removed from the preset, so this compact addition preserves the contract while consolidating result reduction.

### Why an extension could not handle it

- The description is composed by the eval tool factory before the model can invoke a cell; an external extension cannot add a capability-gated instruction to that tool's registered description or change its dialect rendering.

### Expected merge conflict zones

- LOW in `src/prompt/eval-prompt.ts` around the dialect template, `src/tool/eval-tool-options.ts` and `src/tool/eval-tool.ts` around prompt options, and `src/index.ts` around baseline/session-runtime eval registration.

## Bun child-process output stays inside the JS cell (2026-09-03)

### What changed

- New `src/kernels/js/worker-shell-capture.js` (+ `.d.ts`): `installShellCapture({ isActive, emitText })` replaces `Bun.$` and `Bun.spawn` on the worker's `Bun` global. While a cell is active, every `Bun.$` promise is switched to native quiet mode before its command starts and its captured stdout/stderr are echoed once into the cell's `text` stream when it settles — unless the cell reads it through `.quiet()`/`.text()`/`.json()`/`.lines()`/`.arrayBuffer()`/`.bytes()`/`.blob()`, which Bun itself keeps silent. Shell-level `env`/`cwd`/`nothrow`/`throws` chain on the captured shell; the `Shell`/`ShellPromise`/`ShellError`/`braces`/`escape` statics are carried over. `Bun.spawn` calls that leave `stderr` at its default get `stderr: "pipe"` and the pipe is drained into the cell's stderr stream; explicit `stderr`/`stdio` choices pass through. Outside an active cell both surfaces behave exactly as before (inline-worker mode shares the host globals). On Node the installer is a no-op.
- `src/kernels/js/worker-runtime.js` installs the capture beside the existing `console`/`process.stdout.write` routing and restores it from `__senpi_restore_console__`.
- `test/js-kernel-shell-capture.test.ts` pins the contract against a fake that mirrors the verified Bun 1.4 `ShellPromise` behavior (lazy start on `then`, internal quiet for the read methods, same-object chaining); `test/js-kernel-shell-capture-bun.test.ts` runs the real kernel under `bun` (skipped when `bun` is absent) and asserts the markers never reach the driver's fd 1/2.

### Why

- Bun's shell streams a command's output to the process' fd 1/2 unless `.quiet()` is applied or the output is read through a `.text()`-style helper (verified on bun 1.4.0: `await Bun.$\`echo x\`.nothrow()` prints `x` to stdout AND captures it), and `Bun.spawn` defaults `stderr` to `inherit`. Inside the JS kernel those fds are the interactive TUI's terminal, so a cell doing `await $\`vibe-notion page get … --pretty\`.nothrow().then(r => r.stdout)` dumped the whole pretty-printed JSON onto the screen (observed 2026-09-03: a Notion page's block JSON landed in the user's editor and was pasted into the next prompt). The existing `routeWrite` only intercepts JS-level `process.stdout.write`; native child-output writes bypass it.
- Echoing the captured output into the cell instead of only silencing it keeps Bun's documented "the output is visible" semantics at the correct sink, consistent with how `console.log` is routed today.

### Why an extension could not handle it

- The worker's `Bun` global and the cell-activity gate (`#hooks`) live inside this package's worker runtime; nothing outside the worker can wrap `Bun.$` before a cell's first `then` or attribute an emission to the running cell.

### Expected merge conflict zones

- LOW in `src/kernels/js/worker-runtime.js` around `#installGlobals` (import plus install/restore lines).
- NONE for the new module and tests.
## Binary skill resolution and stdout-safe miss reporting (2026-09-02)

### What changed

- `packages/senpi-codemode/src/extension/skill-contribution.ts` resolves the bundled
  `bun-1-4` SKILL.md through `resolveCodemodeRuntimeAsset`, so a compiled binary falls
  back to the sidecar at
  `node_modules/@code-yeongyu/senpi-codemode/src/skill/bun-1-4/SKILL.md` next to the
  executable instead of only probing the embedded module-relative path.
- The "skill not found" notice moves from `console.debug` to `console.error`.
- `test/bun-skill-contribution.test.ts` pins both contracts: sidecar resolution in a
  compiled-binary layout, and stderr-only reporting with stdout untouched.

### Why

- The compiled binary has no readable module-relative asset, so the skill was silently
  skipped for every binary user, and the notice was written to stdout - the same stream
  that carries the RPC JSONL protocol. `scripts/smoke-standalone-binary.mjs` parses that
  stream and failed with `received malformed RPC output`, which failed the `Build binaries`
  job of `build-binaries.yml` and skipped its final `Dispatch publish-npm.yml` job. Both
  the v2026.9.2 and v2026.9.2-2 tag runs failed this way, so neither release reached npm.
- The Ruby and Julia kernel runners already resolve their assets through the same sidecar
  helper; this brings the skill asset onto that established path.

## Eval QA owns its temporary agent directory (2026-08-30)

### What changed

- `packages/senpi-codemode/scripts/qa-e2e-eval.ts` now always creates its own
  temporary agent directory instead of reusing an inherited
  `SENPI_CODING_AGENT_DIR`.
- `test/qa-e2e-eval-sandbox.test.ts` runs the real QA driver with an external
  sentinel agent directory and proves the directory remains unchanged after
  the driver exits.

### Why

- A QA command launched from an active Senpi or branded Omo session inherits
  the live runtime's agent directory. The driver previously treated that path
  as QA-owned scratch space, wrote test settings into it, and recursively
  removed it during cleanup.
- In the observed incident, deleting the live sessions directory made the
  running UI appear to open a new session. The surviving processes recreated
  headerless JSONL fragments, so the resume picker no longer found the recent
  sessions.

### Why an extension could not handle it

- The destructive path selection and cleanup happen in the standalone QA
  driver before extension behavior can impose a filesystem boundary. The
  driver itself must create and own the paths it removes.

### Expected merge conflict zones

- LOW in `scripts/qa-e2e-eval.ts` around sandbox setup and cleanup.
- LOW in the new focused QA sandbox regression test.

## Compiled eval kernels resolve runtime assets from the sidecar (2026-08-27)

### What changed

- JavaScript worker entries and the Python prelude now resolve through the compiled-runtime sidecar, matching the existing Ruby and Julia kernel behavior.
- Added coverage for all three assets in the compiled runner path tests.

### Why

- Bun-compiled eval kernels received `$bunfs` paths that are not usable by `Worker` or an external `python3` process. The staged sidecar provides real filesystem paths next to the compiled executable.

### Expected merge conflict zones

- LOW in the JavaScript and Python kernel asset resolution paths and compiled runner path tests.

## Session teardown failures stay out of lifecycle handler rejections (2026-08-25)

### What changed

- `SessionManagerProxy` catches inner-manager `dispose()` failures in `replace()` and `dispose()` and routes them through an injectable reporter (default: one `[senpi-codemode] session teardown failed: …` stderr line, AggregateError causes inlined) instead of propagating them to the caller.
- `test/session-manager-proxy.test.ts` pins the contract: a replacement installs even when the outgoing manager's dispose rejects, `dispose()` resolves while reporting the failure, and a superseded replacement's dispose failure is contained.

### Why

- A kernel that misses its post-SIGKILL reap window (500ms in `subprocess-process.ts`) makes `subprocess-kernel.close()` throw `KernelRetirementError`; `DefaultCodemodeSessionManager` aggregates it into `Failed to dispose codemode session manager`, and the rejected `session_shutdown`/`session_before_switch` handler surfaced as a user-facing `extension_error` warning in RPC hosts (observed as a Work Log warning row in the omo desktop app). Teardown is best-effort — the interpreter is already SIGKILLed — so the failure is diagnostics, not a session error.
- The inner manager keeps its throwing dispose contract (pinned in `session-manager-lifecycle.test.ts`); only the proxy boundary that lifecycle handlers call absorbs it.

### Expected merge conflict zones

- LOW in `src/extension/session-manager-proxy.ts` around `replace()`/`dispose()`.

## Detached-eval spill notices carry absolute paths (2026-08-23)

### What changed

- `packages/senpi-codemode/src/tool/detached-cell-notification.ts` now writes the plain absolute spill path into the oversized-output notice (`Buffered output overflowed; full output: <absolute path>`) instead of a `local://…` URI. The `localUri` helper and the unused `artifactsDir` parameter on `buildDetachedCellNotification` are gone; `DetachedNotificationQueue` no longer stores `artifactsDir`.
- `test/eval-detach.test.ts` locks the contract: the notice must contain `join(artifactsDir, "local", "detached-eval-<id>.log")` and must not contain `local://`.

### Why

- `local://` is a kernel-helper scheme resolved from the session artifact root inside eval cells (`read()`/`write()` prelude helpers). The agent-facing `read` tool resolves plain paths only, so a model that followed the notice's `local://detached-eval-<id>.log` got `ENOENT: <cwd>/local:/detached-eval-<id>.log`. This reproduces the documented invariant: spill notices contain plain absolute paths, not a custom URI scheme.

### Why an extension could not handle it

- The spill notice text is composed inside this package's notification builder; no downstream hook can rewrite the notice before it is queued to the notifier.

### Expected merge conflict zones

- LOW in `src/tool/detached-cell-notification.ts` around the spill-notice composition and the removed helper.
- LOW in `src/tool/detached-notification-queue.ts` around the constructor and flush mapping.
- LOW in `test/eval-detach.test.ts` around the crash-spill assertions.

## Detached-cell notices deliver as internal custom messages (2026-08-23)

### What changed

- `packages/senpi-codemode/src/extension/eval-notifier.ts` now delivers detached-cell completion notices through `sendMessage` with the new `EVAL_NOTIFICATION_CUSTOM_TYPE` (`senpi-codemode:notification`) and `display: false`, instead of `sendUserMessage`. Wake/next-turn mode still selects `steer` vs `followUp`, and delivery stays once-per-cell per session generation.
- `CodemodeExtensionAPI` requires `sendMessage` in place of `sendUserMessage`; the host binding forwards to `pi.sendMessage`.

### Why

- `sendUserMessage` enqueues into the same steering queue that holds real user input, and that queue carries no provenance. A host projecting it (the OmO desktop composer) rendered the raw `<system-reminder>Detached eval cell ... cancelled.` notice under its STEERING heading as if the user had typed and queued it.
- The sibling injectors already solved this: terminal (`senpi-terminal:notification`), monitor (`senpi-monitor:notification`), and loop-guard notices all use `sendMessage` with a `customType`, documented as "deliver a model-visible notification without rendering synthetic user input". The eval notifier was the sole caller still using the user-input door, so this aligns it with the existing contract rather than adding a new mechanism.

### Why an extension could not handle it

- The notifier is owned by this package and constructed during its extension factory wiring; the delivery door it calls is chosen inside `senpiCodemode`, so no downstream extension can redirect it.

### Expected merge conflict zones

- LOW in `src/extension/eval-notifier.ts` around the deps interface and the notify body.
- LOW in `src/index.ts` around the `CodemodeExtensionAPI` surface and the notifier construction.
- LOW in the codemode test fakes that implement the host API surface.

## Subprocess readiness gates cell execution (2026-08-21)

### What changed

- `packages/senpi-codemode/src/kernels/shared/subprocess-kernel.ts` now keeps Ruby and Julia cells queued until the active subprocess emits `ready`; only then does it write the `run` frame and arm that cell's timeout.
- An `init-failed` frame now fails queued work immediately as a kernel startup error instead of leaving it to an unrelated cell timeout.

### Why

- The shared kernel previously sent `init` and immediately started the first cell's timeout without observing readiness. Under load, interpreter and prelude startup could consume the entire cell budget, time out the state-setting cell, restart into a clean process, and make the following state-read cell fail nondeterministically.

### Why an extension could not handle it

- Subprocess generation ownership, protocol readiness, run queue dispatch, and timeout arming are private to the shared kernel implementation; an extension cannot safely order those lifecycle transitions from outside the package.

### Expected merge conflict zones

- LOW in `packages/senpi-codemode/src/kernels/shared/subprocess-kernel.ts` around process startup and protocol-message dispatch.
- LOW in the Ruby subprocess lifecycle tests that now emit the protocol readiness event explicitly.

## Eval completion throughput badge (2026-08-17)

### What changed

- Final single-cell eval frames now append the exact initiated nested tool-call count, a two-decimal
  calls-per-second rate, and true wall-clock elapsed time to the completed header, for example
  `eval py done ✓ · 2 calls · 1.00 calls/s · 2s · timeout 420s`.
- `EvalToolDetails` carries `wallDurationMs` and `toolCallCount` alongside the existing
  kernel-reported `durationMs`; the renderer uses wall time for final elapsed and throughput while
  preserving kernel duration for consumers that need interpreter timing.
- A cell that initiated no tool calls renders no throughput badge at all: both the count and the
  rate segments are dropped, so the header reads `eval py done ✓ · <1s` instead of
  `eval py done ✓ · 0 calls · 0.00 calls/s · <1s`. Positive calls without a positive wall duration
  render `n/a calls/s`, so the TUI never displays `Infinity` or `NaN`.
- Partial, pending, running, error, and synthetic multi-cell frames do not show a misleading final
  aggregate. The legacy no-cells result path renders the same final metadata when the new fields are
  available and preserves old output when they are absent.

### Why

- The eval extension already measures every nested tool invocation and true end-to-end wall time,
  but users could only see completion duration and per-call rows. Surfacing count and throughput in
  the final header makes eval composition efficiency observable without opening an analytics view.
- Dividing by kernel-reported duration would overstate throughput whenever host tool calls wait
  outside interpreter timing, so the visible elapsed label and the rate denominator share the same
  wall-clock source.

### Why this cannot be expressed externally

- The completed frame is owned by the eval renderer, while exact initiated-call counts and cell
  start time are owned by the eval runtime before the generic tool result reaches any external
  extension. An external renderer cannot reconstruct both facts reliably.

### Expected merge conflict zones

- MEDIUM in `src/tool/render.ts` around `cellHeader`, `renderDetailedLines`, and final result metadata.
- LOW in `src/tool/types.ts` and `src/tool/cell-runtime.ts` around `EvalToolDetails` construction.
- LOW in eval renderer and execution-event tests.

## Eval execution metadata event (2026-08-16)

### What changed

- Every settled eval cell now publishes one versioned `senpi.eval.execution` event. The in-process
  event bus receives the full bounded payload, while the external RPC channel receives a
  metadata-only projection that excludes prompts, arguments, call ids, errors, and result previews.
- The payload records producer timestamps, true end-to-end eval wall time, kernel-reported runtime,
  terminal status, detached status, every initiated nested tool-call count (including calls still
  pending when an error cell settles), distinct tool names, and per-tool aggregate durations.
- Generic and MCP tools retain the existing 30-call enrichment cap while every call still
  contributes to exact counts and aggregates. Reserved agent/output calls now receive the same
  bounded argument and duration capture; internal schema bridge calls preserve their legacy shape.
- Captured names and identifiers are length-bounded, at most 64 distinct names receive individual
  aggregates, excess names roll into an exact overflow aggregate, and the RPC projection has a
  final 32 KiB serialized-byte ceiling with a deterministic aggregate-only fallback.
- Session-generation fencing suppresses events from retired codemode runtimes.

### Why

- OMO needs producer-side timing data to determine whether eval composition and parallel tool calls
  actually reduce round trips and wall-clock time, rather than relying on model-side assumptions.
- OMO can consume rich metadata from the in-process event bus and later publish an explicitly
  redacted or capability-gated desktop projection. The current desktop adapter decodes but ignores
  unknown extension event names, so desktop rendering remains a separate consumer change.

### Why this cannot be expressed externally

- The eval extension owns kernel message dispatch, per-call bridge timing, bounded argument/result
  capture, detached settlement, and session-generation fencing. An external extension cannot
  reconstruct those facts accurately after the eval tool result has returned.

### Expected merge conflict zones

- MEDIUM in `src/index.ts`, `src/tool/eval-tool.ts`, and `src/tool/cell-handler.ts` around runtime
  registration, settlement, and nested tool-call capture.
- LOW in `src/tool/cell-runtime.ts`, `src/tool/eval-tool-options.ts`, and the new event builder.

## Eval cell hard limit (2026-08-13)

### What changed

- A cell now carries a wall-clock kill deadline resolved from the new `hardLimitSeconds` setting
  (default 1800s, `SENPI_CODEMODE_HARD_LIMIT_SECONDS` override), raised per call by an explicit
  larger `timeout`.
- `EvalDetachedCellManager` arms that deadline when the cell is created and clears it only on
  settlement, so it survives `detach()` and is never paused by bridge tool calls. On expiry the cell
  is interrupted, settles as cancelled, and the detached-cell notification tells the main agent it
  was killed at the hard limit.

### Why

- `cellTimeoutSeconds` only feeds the idle watchdog: `CellExecution.detach()` disposes that watchdog
  and `withBridgeTimeoutPause` pauses it for the whole duration of every host tool call, so a
  detached or tool-call-heavy cell had no upper bound at all — one observed cell ran 1h13m. The bash
  tool has enforced a kill deadline since `bash-timeout/timeout.ts`; eval now matches it.

### Why this cannot be expressed externally

- Cell lifetime, kernel interruption, and the detached-cell notification queue all live inside the
  package; an extension cannot observe a detached cell, let alone kill it.

### Expected merge conflict zones

- MEDIUM in `src/tool/detached-cell-manager.ts` around cell creation and settlement.
- LOW in `src/config/settings.ts` schema/defaults and the prompt timeout wording.

## Compiled binary runner sidecar resolution (2026-08-11)

### What changed

- Ruby and Julia kernels now preserve their normal module-relative runner path
  in source/npm execution but fall back to the standalone executable's
  `node_modules/@code-yeongyu/senpi-codemode/src/kernels/...` sidecar when the
  embedded `$bunfs` path does not exist.
- Focused tests pin Ruby, Julia, and non-compiled local-path behavior.

### Why

- The compiled coding-agent embeds the codemode factory and JavaScript
  dependency graph, but Ruby and Julia execute external runner files that Bun
  does not expose at the embedded module's `import.meta.dirname`.

### Why this cannot be expressed externally

- Runner paths are selected inside kernel construction before user code or an
  extension wrapper can replace the subprocess arguments.

### Expected merge conflict zones

- `src/kernels/rb/kernel.ts` and `src/kernels/jl/kernel.ts` runner arguments.
- `src/kernels/shared/runtime-asset.ts` compiled sidecar layout.

## Detached eval cell wake-source contract (2026-08-09)

### What changed

- The duplicated cross-package event literal is now `wake_source_state`, with source `senpi-codemode` and optional per-cell `items` metadata.
- Detached-cell detach, completion, stop, and session-dispose transitions publish the current active count through the optional host `events` passthrough; synchronous cells do not emit a lifecycle transition.
- The focused wiring suite pins event-bus delivery, completion-to-zero, bus-less compatibility, and the exact duplicated literal.

### Why

Goal continuation now aggregates every producer under one wake-source contract, so codemode must use the same event and a stable package-owned source key rather than the retired resumption-channel name.

### Why this cannot be expressed externally

Detach and settlement ownership lives inside `EvalDetachedCellManager`, and only the extension entry has access to the host event bus.

### Expected merge conflict zones

- MEDIUM in `src/index.ts` and `src/tool/detached-cell-manager.ts` around lifecycle snapshot wiring.
- LOW in the duplicated event contract and focused tests.

## Detached eval cell resumption-channel liveness (2026-08-08)

### What changed

- New `src/extension/resumption-channel.ts` duplicates the cross-package `resumption_channel_state` event literal and
  payload type locally; senpi-codemode is a separate package and must not import from packages/coding-agent, so a
  sentinel test pins the literal to catch drift.
- `src/tool/detached-cell-manager.ts`: new optional `onChannelState` callback fires a full per-source snapshot
  (`{ source: "eval-detached", activeCount, channels: [{ id, description, startedAtMs }] }`) on the same transitions as
  the existing `#emitStatus` footer seam (detach / settle / stop / dispose). `description` mirrors the footer label
  fallback (`summary` else cell id). A public `publishChannelState()` re-publishes the current snapshot.
- `src/index.ts`: the local `CodemodeExtensionAPI` widens with an optional `events?: { emit(name, data) }`; emission
  goes through `pi.events?.emit(...)` so hosts without an event bus are a harmless no-op. Both cell-manager
  constructions wire the callback, and the `session_start` handler re-publishes the snapshot because the consuming
  goal builtin clears its per-session counts there.
- `test/eval-resumption-channel.test.ts`: pins the single-cell snapshot, the two-cells-settling count sequence, the
  bus-less host no-op, the `session_start` re-emit plus bus transport, and the event-name sentinel.

### Why

- The goal builtin delays its hidden "keep going" continuation while a live resumption channel is on duty, but it only
  ever learned about terminal monitors. Detached eval cells are a real live channel that reported nothing, so the goal
  nagged itself immediately at turn end while a cell was still computing. This change makes codemode EMIT its liveness;
  a sibling lane owns the consuming side in the goal builtin.
- The legacy `terminal_monitor_state` event keeps its single-owner full-snapshot semantics; emitting it from a second
  source would clobber the terminal's count, so only the new source-keyed event is used.

### Why this cannot be expressed externally

- The liveness transitions live inside the detached-cell manager and the extension entry; an external extension cannot
  observe detach/settle/dispose without reimplementing the cell lifecycle.

### Expected merge conflict zones

- LOW: `src/index.ts` around the cell-manager constructions and the `session_start` handler.
- LOW: `src/tool/detached-cell-manager.ts` around `#emitStatus`.
- MEDIUM: `CHANGELOG.md` `[Unreleased]` when sibling lanes land entries; keep both bullets.

## Compact elapsed labels for simple eval results (2026-08-06)

### What changed

- `src/tool/render.ts`: final eval results without detailed cell records now route `durationMs` through the same compact formatter already used by cell headers, agent progress, and nested tool-call widgets.
- `test/eval-result-duration.test.ts`: focused coverage pins sub-second, seconds, minutes, and hours output plus the surrounding status/summary/phase/output frame.
- Existing renderer-state expectations now preserve the compact `<1s` label for very short completed and failed evaluations.

### Why

- The simple-result branch was the only eval duration surface that interpolated raw milliseconds, producing labels such as `took 3720000ms` while the detailed branch rendered the same duration as `1h 2m`.
- Consistent compact labels make completed tool-call timing readable without changing live footer, working-status, or thinking-duration policies.

### Why this cannot be expressed externally

- The inconsistency lives inside the eval tool's result renderer and must be corrected at the branch that builds transcript metadata.

### Expected merge conflict zones

- LOW: `src/tool/render.ts` around `resultMetadata()`.
- LOW: `test/eval-render-state.test.ts` and `test/eval-result-duration.test.ts`.

## Eval `summary` replaces `title` (2026-08-04)

### What changed

- `title` removed from the eval input surface entirely (schema, `EvalToolInput`, `EvalCellResult`, `EvalToolDetails`, renderers, detached surfaces, prompt, README, tests, QA scripts). Phase/status-event `title` is a different concept and is untouched.
- `summary` is now REQUIRED for run requests: schema property stays optional because the flat schema object is shared with the peek/stop actions, so required-ness is enforced in `parseEvalRequest` exactly like `language`/`code`, with the teaching error: `eval run requires summary — one line in the user's language: what this cell does and for what purpose`.
- The 80-char clamp runs in the `ToolDefinition`'s `prepareArguments` hook, which executes BEFORE schema validation, so an over-long summary can never become a validation error.
- The schema description carries the user-language WHAT+WHY writing guide the model reads at call time.
- Rendering: title-less header, muted summary line beneath it in transcript frames and live-update text; detached footer label is `summary ?? cellId`.
- Back-compat: callers still sending `title` keep validating (value ignored); legacy stored results (title-only details) re-render without a label and without crashing.

### Why

- `title` was decorative metadata the model rarely populated meaningfully; `summary` forces a one-line, user-language description of intent at every run, improving transcript readability and downstream debugging.
- Enforcing required-ness in the parser (not the schema) keeps the shared flat schema valid for peek/stop while still rejecting run requests that omit `summary`.

### Why this cannot be expressed externally

- The change spans the tool schema, request parser, type definitions, renderers, detached-cell manager, status events, prompt instructions, README, and all QA scripts — a single coordinated fork commit.

### Expected merge conflict zones

- `src/tool/types.ts`, `src/tool/eval-request.ts`, `src/tool/eval-tool.ts`, `src/tool/cell-runtime.ts`, `src/tool/render.ts`, `src/tool/detached-cell-manager.ts`, `src/tool/detached-cell-snapshot.ts`, `src/extension/eval-status.ts`, `src/prompt/eval-prompt.ts`, `README.md`, `test/`, `scripts/`.

## Backfill: persistent eval lifecycle and tool surface (2026-08-01)

### What changed

- Eval cells can detach, report state-aware timeouts, and reuse neither active nor completed detached cell IDs.
- Eval now has one normalized tool surface with bounded current-main status history and rich detached-cell peeks.
- Bridge aborts, reserved bridge routing, tool-schema feedback, and tool widgets are handled explicitly.

### Why

- Long-running eval work must remain observable, addressable, and safe across retries, timeouts, and UI rendering.

### Why this cannot be expressed externally

- The contracts span the persistent kernel manager, bridge routing, tool schema, detached notification state, and renderer.

### Expected merge conflict zones

- `src/tool/eval-tool.ts`, detached cell manager/state/notification files, bridge code, status events, and eval rendering/tests.

## Live elapsed footer for detached eval cells (2026-07-31)

- `src/tool/detached-cell-manager.ts`: `ManagedCell` and `EvalDetachedCellStatusEntry` gain
  `startedAtMs` (epoch ms at cell creation); the manager accepts an injectable `now`.
- `src/extension/eval-status.ts`: `formatEvalCellStatus(entries, nowMs)` appends the oldest
  cell's goal-style elapsed label (`↗ py · title (45s)`, `↗ eval 2: a, b (3m)`); the 48-char
  budget and `+N more` packing are preserved.
- `src/extension/eval-status-ticker.ts` (new): `EvalStatusTicker`, same shape as the terminal
  builtin's `MonitorStatusTicker` — 1s unref'd interval, label dedupe, stop-and-clear when the
  last detached cell settles. `src/index.ts` routes `showDetachedCells` through the ticker and
  stops it in `dropRuntime`; `SenpiCodemodeOptions` gains an optional `now` clock for tests.
- Tests: `test/eval-status.test.ts` (elapsed rendering + budget), `test/eval-status-ticker.test.ts`
  (new; interval discipline), `test/eval-status-wiring.test.ts` (footer advances 1s→2s→3s while
  a cell stays detached, clears on completion).


- `src/extension/eval-status.ts` (new): `formatEvalCellStatus(entries)` — undefined when
  no cell is detached, `↗ <lang> · <title>` for one (cellId fallback when untitled),
  `↗ eval N: <packed titles>` for many, 48-char budget with whole-label packing and a
  `+N more` tail. `EVAL_CELLS_STATUS_KEY = "eval-cells"`. Semantics mirror the terminal
  extension's monitor-status so both live watches read the same in the footer.
- `src/tool/detached-cell-manager.ts`: `EvalDetachedCellStatusEntry` plus the
  `onStatusChange` option. Emissions happen only inside `#transition` (the single
  detach/terminal boundary) and in `detach()`, so the listener always observes the
  exact live detached set; an empty array means "clear the status".
- `src/index.ts`: `showDetachedCells` publishes the formatted status through
  `ctx.ui.setStatus("eval-cells", ...)`, highlighted with `selectedBg` in tui mode and
  left plain elsewhere. Hosts that hand a partial ui surface (no theme) fall back to
  plain text instead of breaking the cell lifecycle.
- Tests: `test/eval-status.test.ts` (formatter), new `eval detached cell status
  emissions` block in `test/eval-detach.test.ts` (manager contract), and
  `test/eval-status-wiring.test.ts` (extension → footer wiring through session_start).

## wake_source_state reaches the rpc channel

`emitWakeSourceState` in `src/index.ts` publishes on `pi.rpc` before `pi.events`, mirroring
`onCellSettled`. Out-of-process consumers (rpc mode with `extension_events`) now receive the
live-cell transitions; `test/eval-wake-source.test.ts` pins the rpc case and the wiring test
filters the settle payload instead of asserting an rpc-channel exact list. (#1943)


## 2026-09-23 — Hide eval artifact and truncation renderer warnings

### What changed

`packages/senpi-codemode/src/tool/render.ts`: Remove both renderer-owned artifact/truncation warning paths and omit model-only text from the fallback. Stop pattern-based footer stripping from ordinary output. The existing artifactNotice and formatTruncationWarning helpers do not attach text to model results, so eval model text and grouping stay unchanged.

### Why

Eval bookkeeping should not be duplicated in visible cards or cause ordinary user output to be stripped by resemblance.

### Why an extension could not handle it

These card builders own the rendered details and cannot be corrected by an external extension.

### Expected merge conflict zones

Detailed eval cells and fallback result blocks; no collector, output grouping, or model content changes.

- Covered production paths: `packages/senpi-codemode/src/tool/render.ts`.

## Eval kernels see the session's browser engine (2026-10-03)

### What changed

- `src/kernels/session-env.ts`, `src/kernels/js/worker-core.js`: `OMO_BROWSER_ENGINE` joins the session environment keys. A kernel gets the value of its own session (when the session chose one) and a value inherited from the host process is cleared for a session that chose none, in the cell and in every child it spawns.

### Why

`open_session.browserEngine` is per session (senpi#2611); an eval cell's `process.env` is the one place a skill reads it from.

### Why an extension could not handle it

The kernel environment is applied by the kernel worker before any cell runs.

### Expected merge conflict zones

`SESSION_ENVIRONMENT_KEYS` in both `session-env.ts` and the mirror list in `worker-core.js`.
