# changes

## 2026-12-11 - `foldAgentDirGuardCase` sits beside the guard's hook key (senpi#8526)

### What changed

- `packages/coding-agent/src/utils/paths.ts`: `foldAgentDirGuardCase(path)` lowercases on win32 and darwin and returns the path unchanged elsewhere. `config.ts` and `test/support/agent-dir-guard-path-forms.ts` both use it.

### Why

- Case folding is a string operation, so the guard can apply it without the preload's synchronous canonicalization. One definition keeps the product fallback and the test hook from drifting apart.

### Why an extension could not handle it

- It is a helper of the core test-run guard, and `config.ts` cannot take it from a module that imports `config.ts`.

### Expected merge conflict zones

- LOW: one new export after `AGENT_DIR_GUARD_PATH_FORMS_KEY`.

## 2026-11-22 - Handle-inherit clearing caches a failed loader and rejects -2 (senpi#7310)

### What changed

- `packages/coding-agent/src/utils/private-fd-inherit.ts`: a failed native loader is cached as fail-closed, and `_get_osfhandle` results of -2 are rejected with the other invalid handles.

### Why

- A partial `dlopen` failure repeated both load attempts on every descriptor, and -2 reached `SetHandleInformation` (senpi#4873).

### Why an extension could not handle it

- Descriptor inheritance is cleared at the process receipt boundary before extensions load.

### Expected merge conflict zones

- LOW: `clearPrivateFdInherit` in `private-fd-inherit.ts`.

## 2026-12-08 - Clipboard OSC 52 reaches the controlling terminal (senpi#4263)

### What changed

- `packages/coding-agent/src/utils/clipboard.ts`: delegate OSC 52 delivery to the shared TUI clipboard transport while retaining the encoded-size limit.

### Why

- `packages/coding-agent/src/utils/clipboard.ts`: ipmaru diagnosed and supplied a patch for clipboard escapes diverted into a log by stdout redirection and consumed by tmux without DCS passthrough.

### Why an extension could not handle it

- `packages/coding-agent/src/utils/clipboard.ts`: the clipboard utility owns the terminal write before callers report copy success.

### Expected merge conflict zones

- LOW: `packages/coding-agent/src/utils/clipboard.ts`: imports and the final write in `emitOsc52`.

## 2026-12-06 - Reuse the path utility for the settings guard hook (#6246, #8213)

### What changed

- `paths.ts` owns `AGENT_DIR_GUARD_PATH_FORMS_KEY`, shared by config and the test preload. The standalone key module is removed.

### Why

- The extra module made the supervisor's measured base graph 56 modules against its unchanged 55-module ceiling. Reusing config's existing path dependency removes that load without moving synchronous canonicalization into production code or importing config before quarantine.

### Why an extension could not handle it

- The test preload installs the hook before extensions and config load.

### Expected merge conflict zones

- LOW: the exported key above the path helpers.

## 2026-12-04 - processIsRunning reads a zombie state from the kernel instead of a ps child (oh-my-openagent#16191)

### What changed

- `packages/coding-agent/src/utils/process-identity.ts`: `processIsRunning` asks the kernel whether a live pid is an exited, unreaped process before it falls back to `ps -o stat=`: `/proc/<pid>/stat` field 3 on Linux, and libproc `proc_pidinfo(PROC_PIDTBSDINFO)` `pbi_status == SZOMB` through `bun:ffi` on macOS (bound once, `process.getBuiltinModule("bun:ffi")`, as `core/process-footprint.ts` does). `ps` runs only where neither answers (macOS under Node, other POSIX platforms).

### Why

- `processIsRunning` is synchronous and runs on the engine's main thread. A `ps` child started there blocks the event loop for as long as its spawn takes, and a spawn stuck in the kernel froze the whole engine (oh-my-openagent#16191). Linux and macOS can answer the same question in-process.

### Why an extension could not handle it

- `processIsRunning` is a core liveness helper used by the RPC host reservations and tool-child group ownership.

### Expected merge conflict zones

- LOW: `processIsRunning` and the new `kernelZombieState` / `loadDarwinStatus` helpers below it in `process-identity.ts`.

## 2026-11-30 - The agent shell env withholds engine-only names (senpi#7901)

### What changed

- `packages/coding-agent/src/utils/shell.ts`: `getUserShellEnv()` (the base of `getShellEnv()`) spreads `agentChildEnvironmentOf(process.env)` instead of `childEnvironmentOf(process.env)`, so the bash tool, the PTY bash tool and its monitors, and user `!` commands never carry an engine-only name or the list variable.

### Why

- Model-run commands could read variables meant for the engine's extensions only.

### Why an extension could not handle it

- The shell environment is built here, in core, for every shell child.

### Expected merge conflict zones

- LOW: `packages/coding-agent/src/utils/shell.ts` (the import block and the `getUserShellEnv` spread).

## 2026-11-30 - bundled bun shims are owner-only inside the agent dir

### What changed

- `packages/coding-agent/src/utils/bundled-bun.ts`: the shim directories are created 0700 (an existing one is narrowed off the session path), the `bun`/`bunx` shims are written 0700 and the `.generation` record 0600, explicitly and whatever the umask.

### Why

- The shims live inside the agent dir, which keeps its files private; they were written 0755 explicitly, so a Dori's profile showed group- and other-readable files.

### Why an extension could not handle it

- The shims are written by the engine's own shell setup.

### Expected merge conflict zones

- LOW: `writeIfChanged` and `materialize` in `bundled-bun.ts`.

## 2026-11-30 - A POSIX process-identity read is bounded by default (senpi#7823)

### What changed

- `packages/coding-agent/src/utils/process-identity.ts`: `readProcessIdentity` bounds a POSIX `ps` read at `POSIX_IDENTITY_READ_TIMEOUT_MS` (5 s) when the caller names no budget, as it already bounded a Windows read at 1 s; a read that runs out resolves `{ kind: "error" }`.

### Why

- About eight callers passed no budget, several on an engine start's awaited path (`waitForStartTime`'s attempts in `startHost`, the supervisor's key publication); one `ps` that never returned held them forever (senpi#7823).

### Why an extension could not handle it

- The read is the engine's own process-ownership primitive, used by the RPC host lifecycle before any extension loads.

### Expected merge conflict zones

- LOW: the `effectiveTimeoutMs` line of `readProcessIdentity`.

## 2026-11-26 - One transient-replace policy for every rename over a live file (senpi#3305)

### What changed

- `packages/coding-agent/src/utils/paths.ts`: exports `renameRetryingTransient` and `isTransientRenameError`: a rename Windows refuses for a moment (`EPERM`, `EBUSY`, `EACCES`) is retried after 10, 20, 40, 80 and 160 ms and the last refusal is thrown; any other error is thrown on the first attempt. The policy moved here from `core/credential-pool/state-file.ts`, which now imports it, and the RPC host's `writeJsonAtomic` uses it too.

### Why

- Host state files are now replaced by rename (senpi#3305), and on Windows another process (an antivirus, the indexer, a lock-free reader) can hold the target open for a moment. The credential pool already retried those refusals; the host writer needs the same, from one place. This module sits below `core/` and `modes/` and the RPC host supervisor already loads it, so neither direction nor the supervisor's module budget changes.

### Why an extension could not handle it

- Both writers run in the engine before any extension loads, and the RPC host supervisor loads no extensions at all.

### Expected merge conflict zones

- LOW: the end of `utils/paths.ts`, where the policy is appended.

## 2026-11-29 - The open-free walk takes injected lstat/readlink (senpi#4565, senpi#7574)

### What changed

- `packages/coding-agent/src/utils/realpath-without-open.ts`: `realpathWithoutOpenWith` / `realpathWithoutOpenStrictWith` walk over an injected `OpenFreeWalkIo`; `realpathWithoutOpen` / `realpathWithoutOpenStrict` keep the synchronous calls inline in their own bodies, so the no-sync audits still see every caller that makes them. `canonicalizePath` in `utils/paths.ts` is unchanged: the lifecycle supervisor loads `paths.ts`, its module budget has no room for the automount gate, and its conversion is tracked in senpi#7561.

### Why

- The permission decision and the monitor registration resolve caller paths on the host thread; they now walk over facts fetched off it (senpi#4565).

### Why an extension could not handle it

- The walker is a shared utility called from core and builtin code.

### Expected merge conflict zones

- LOW: `realpath-without-open.ts`, `resolveWithoutOpen`'s signature.

## 2026-11-27 - The open-free walk stops at an unmounted automount (senpi#4565, senpi#7557)

### What changed

- `packages/coding-agent/src/utils/paths.ts`: the open-free walk (`realpathWithoutOpen`, `realpathWithoutOpenStrict` and their helpers) moves unchanged into its own module, `utils/realpath-without-open.ts`, so `paths.ts` imports nothing from machine-ops: the lifecycle supervisor loads `paths.ts` through `config.ts` and its module budget (`test/supervisor-import-graph.test.ts`) has no room for the automount gate.
- `packages/coding-agent/src/utils/realpath-without-open.ts`: the walk calls `refuseUnmountedAutomountPath` before each component's `lstat`. A component under an unmounted automount trigger ends the walk like a missing one (`EAUTOMOUNT` joins `ENOENT`/`ENOTDIR` as a tolerated code): the rest of the path is kept verbatim.

### Why

- The walk avoids `open(2)` but still `lstat`s every component on the host thread; under a macOS `/home` whose automounter does not answer that call can block for good (senpi#4565).

### Why an extension could not handle it

- The walker is a shared utility used by the permission system and the monitor registration on the host thread.

### Expected merge conflict zones

- MEDIUM: `paths.ts`, the removed walk block between `canonicalizePathStrict` and `getFileRevision`; any upstream edit there now belongs in `realpath-without-open.ts`.

## 2026-11-19 - Agent children never inherit the RPC host's identity (senpi#7034)

### What changed

- `packages/coding-agent/src/utils/shell.ts`: `getUserShellEnv()` (the base of `getShellEnv()`) spreads `childEnvironmentOf(process.env)` instead of `process.env`, so the bash tool, PTY terminal, monitors and `!` commands never carry the host's hand-off and carry the origin attribution instead.

### Why

- Every process a session started through its shell inherited the RPC host's identity and launch-default client capabilities (senpi#7034).

### Why an extension could not handle it

- `getShellEnv()` is the environment the built-in shell tools spawn with, before any extension can intervene.

### Expected merge conflict zones

- LOW: the `return` of `getUserShellEnv()` and its new import.

## 2026-11-16 - Agent shells never receive a declared credential (senpi#6828)

### What changed

- `packages/coding-agent/src/utils/shell.ts`: `getShellEnv()` passes the user shell environment through `withCredentialProxy()` before the kill guard's layer. Every variable named in the user's global `credentialProxy.credentials`, and any other variable carrying one of those values, is set to a fixed placeholder; a declared `baseUrlEnv` points at the credential's loopback proxy route. `getUserShellEnv()` (the user's own `!` commands) is unchanged.

### Why

- The bash tool, PTY bash, monitors and the tool child all spawn with `getShellEnv()`, which handed every engine credential to every agent command (senpi#6828). Step 1 of the agent vault design: a credential is used only through the injection proxy.

### Why an extension could not handle it

- The environment is built here before any extension sees a spawn; an extension cannot remove a value from it.

### Expected merge conflict zones

- LOW: `getShellEnv()` body and its import block.

## 2026-11-06 - Process start-time probes read in UTC (senpi#3067 L1)

### What changed

- `packages/coding-agent/src/utils/process-identity.ts`: `readProcessStartTime` gains an optional `timeZone: "UTC" = "UTC"` parameter and passes it through to `readProcessIdentity`, so every live-process start-time probe reads in UTC by construction. Legacy local-format records are still parsed as local time by `processStartTimeMs`.

### Why

- senpi#3067 L1: `holderPids` probes the live process in local form while `host-child.pid` records a UTC-tagged start time. During a DST fall-back the local time `01:30` happens twice and `Date.parse` takes the earlier offset, so a child started in the repeated hour reads one hour off and stops counting as a holder of its sessions. The same mixed-format comparison existed in every other `readProcessStartTime` consumer (pidfile matching, published claims, `rpc-public-key` records); all direct `readProcessIdentity` call sites already passed `"UTC"`.

### Why an extension could not handle it

- Process identity is read in core RPC/host plumbing before any extension loads, and no extension hook runs between the OS probe and the holder comparison.

### Expected merge conflict zones

- LOW: `readProcessStartTime` in `packages/coding-agent/src/utils/process-identity.ts` and its call sites in `packages/coding-agent/src/modes/rpc/`.

## 2026-11-15 - The image byte sniffer moves to a module without Node imports (senpi#6740)

### What changed

- `packages/coding-agent/src/utils/mime.ts`: `detectSupportedImageMimeType` and its helpers move to `image-mime.ts`, re-exported here; this module keeps `detectSupportedImageMimeTypeFromFile`.

### Why

- A host that runs the built-in tools in a Worker / non-Node host through an injected ToolMachine (senpi#6739) must offer the model the same bash, read, write and edit tools as a local session; their modules reached Node builtins (tools-manager, photon, the TUI renderers, cross-spawn, the temp-file spill), so they could not be bundled for such a host.

### Why an extension could not handle it

- The sniffer is a core utility the built-in read tool imports.

### Expected merge conflict zones

- LOW: `mime.ts` is now the file reader plus a re-export.

## 2026-11-13 - Binary installs read the update version from the latest GitHub Release (senpi#6633)

### What changed

- `packages/coding-agent/src/utils/version-check.ts`: when the running install is a standalone binary (`detectInstallMethod() === "bun-binary"`) and no branded channel is set, `getLatestPiRelease` reads `https://api.github.com/repos/code-yeongyu/senpi/releases/latest` and takes the version from `tag_name` (`readLatestReleaseVersion`, which refuses drafts and prereleases). npm-based installs keep npm `latest`; branded channels keep their dist-tag. `getLatestPiRelease`, `getLatestPiVersion` and `checkForNewPiVersion` accept an optional `installMethod`.

### Why

- A binary can only be updated from a GitHub Release, but its notice came from npm `latest`. Since senpi#6627 npm can publish before the release exists, which told binary users about a version they could not download.

### Why an extension could not handle it

- The startup update notice and `senpi update` call this module directly; no extension hook decides where the installable version comes from.

### Expected merge conflict zones

- LOW: the request URL and headers in `getLatestPiRelease` and the `checkForNewPiVersion` signature in `version-check.ts`.

## 2026-11-06 - Copy reaches a remote viewer without SSH/Mosh markers (senpi#6108, PR #6109)

### What changed

- `packages/coding-agent/src/utils/clipboard.ts`: `copyToClipboard()` also emits OSC 52 after a verified native or command clipboard write when stdout is a terminal, so the terminal that displays the session receives the text too. `isRemoteSession()` also treats `SSH_TTY` as a remote marker. Success still rests on a write that was verified or, as before, on OSC 52 where it is the only route (remote or display-less sessions); a failed local write with a terminal on stdout still throws.

### Why

- A persistent terminal session can be viewed from another machine while the program's environment carries no SSH/Mosh markers. On macOS the native write to the execution host's clipboard succeeded, OSC 52 was skipped, and the user saw "Copied!" while the viewing machine's clipboard was unchanged.

### Why an extension could not handle it

- `copyToClipboard()` is the core clipboard writer used by the interactive copy paths; an extension cannot change what the core writer sends to the terminal.

### Expected merge conflict zones

- LOW: `isRemoteSession()` and the OSC 52 condition near the end of `copyToClipboard()`.

## 2026-11-01 - getShellEnv carries the kill guard's runtime layer (senpi#5349, PR #5358)

### What changed

- `packages/coding-agent/src/utils/shell.ts`: `getShellEnv()` passes `getUserShellEnv()` (the previous `getShellEnv()` body, now also used for the user's own `!` commands) through `withKillGuardRuntime()`. While a session has the kill guard's runtime layer active, that function puts the shim directory first on `PATH`, sets `BASH_ENV` to the wrapper (keeping a user's own `BASH_ENV` in `SENPI_KILL_GUARD_USER_BASH_ENV`), exports the judge variables, and sets `SHLVL=1` when the environment has no usable level. bash skips `BASH_ENV` in a top-level shell whose stdin is a socket (its rshd rule; Node and libuv pipes are sockets) or that sshd started, and an inherited `SHLVL` makes every agent `bash -c` a nested shell. With no active layer the environment is unchanged.

### Why

- PTY bash, the core bash tool and monitors all spawn with `getShellEnv()`. Putting the shims there makes every agent command and its children judge `kill`, `pkill` and `killall` on their real argv.

### Why an extension could not handle it

- The environment is built here before any extension can intervene, and the core bash tool that SDK consumers get never passes through the terminal extension.

### Expected merge conflict zones

- LOW: `getShellEnv()`, the new `getUserShellEnv()` below it, and the new import.

## 2026-11-02 - Order zero-padded and -1 CalVer versions (#5406, PR #5411)

### What changed

- `packages/coding-agent/src/utils/version-check.ts`: Senpi CalVer parsing accepts any `-N` revision with N >= 1 (`-1` equals the bare date, `-10` > `-9`) and compares month and day numerically, so `2026.11.02-1`, `2026.11.2-1` and `2026.11.2` are one release. When only one side is CalVer, the semver fallback receives that side in its canonical unpadded form.

### Why

- Release `2026.11.02-1` stamped a zero-padded version with a `-1` suffix. The pattern only accepted `-2` and higher, and semver rejects the padded `02`, so `isNewerPackageVersion` was always false: users on that release were never offered an update, and the self-update tests went red on main.

### Why an extension could not handle it

- Version ordering for the update check and `senpi update` runs in core bootstrap code before extensions load.

### Expected merge conflict zones

- LOW: `SENPI_CALVER_PATTERN` and `comparePackageVersions` in `packages/coding-agent/src/utils/version-check.ts`.

## 2026-10-31 - Adopt Windows pipes by mode bits (#5137, PR #5142)

### What changed

- `packages/coding-agent/src/utils/inherited-duplex.ts`: exports `isFifoMode` and adopts an inherited descriptor when its file-type mode bits are FIFO, instead of `Stats.isFIFO()`, so adoption accepts every pair the parser accepts.

### Why

- On Windows source runtimes `Stats.isFIFO()` is false for real pipes, so a parsed pair was never adopted and the private channel silently stayed down.

### Why an extension could not handle it

- Private channel adoption runs during bootstrap, before extensions load.

### Expected merge conflict zones

- Inherited descriptor type checks.

## 2026-10-29 - Compose and protect inherited pipe pairs (#4859)

### What changed

- `packages/coding-agent/src/utils/inherited-duplex.ts`: reads the first descriptor and writes the second, retaining partial-write handling and backpressure; destroying the Duplex closes both.
- `packages/coding-agent/src/utils/private-fd-inherit.ts`: binds the Windows CRT descriptor-to-HANDLE conversion and `SetHandleInformation` synchronously through the existing Bun builtin boundary. Checks that each descriptor is open before touching FFI, even after loader caching, and returns false on loader, conversion or handle-information failures. Rejects null and signed or pointer-width unsigned INVALID_HANDLE_VALUE sentinels before any handle-information call.

### Why

- The Windows pair has two owners to dispose and must not leak into ordinary children.

### Why an extension could not handle it

- These helpers run at process receipt and supply core transport ownership.

### Expected merge conflict zones

- Inherited duplex construction and destruction.

## 2026-10-29 - Shared inherited duplex adoption (senpi#4771)

### What changed

- `packages/coding-agent/src/utils/inherited-duplex.ts` (new): the Node socket / Bun file-stream adoption of an inherited pipe or socket, extracted from `mcp-presenter-bootstrap.ts` so MCP enrollment and named private descriptors share one implementation.

### Why

- One owner for inherited-descriptor adoption instead of two copies (#4749).

### Why an extension could not handle it

- It is used by core startup code before extensions load.

### Expected merge conflict zones

- None expected; new file.

## 2026-10-27 - Bundled bun shims are written per engine trust generation (omo#10762)

### What changed

- `packages/coding-agent/src/utils/bundled-bun.ts`: the shim directory key and the shim bytes come from `bundled-bun-shim.ts`; with no adopted generation both are exactly as before.
- `packages/coding-agent/src/utils/bundled-bun-shim.ts` (new): POSIX and `.cmd` shim writers. Under an adopted generation a shim sets `NODE_EXTRA_CA_CERTS` and the owned `SSL_CERT_FILE`/`SSL_CERT_DIR` closure only for its own exec, a server launch clears `NODE_USE_SYSTEM_CA` and `BUN_OPTIONS`, a fallback generation prints one degraded-import notice per generation, and an unencodable `.cmd` value yields a shim that exits 78 with the `set-tmpdir` action.
- `packages/coding-agent/src/engine-trust/actions.ts` (new): the engine trust action catalog (reason or refusal code to action id and text).

### Why

- omo#10762, design r13 5.6 and 6.6: an agent's `bun` must use the engine's trust generation, never Bun's unfiltered system store or the OpenSSL default inputs, and the agent shell itself must never hold the generation.

### Why an extension could not handle it

- The shim directory is appended to the agent shell's PATH by the shell environment builder in `utils/shell.ts`, below the extension surface.

### Expected merge conflict zones

- LOW: `shimFiles` and `materialize` in `bundled-bun.ts`.

## 2026-10-19 - Never signal a child whose spawn failed (senpi#3706)

### What changed

- `packages/coding-agent/src/utils/clipboard-command.ts`: its stop/timeout/abort path calls `signalSpawnedChild` (`packages/coding-agent/src/utils/child-signal.ts`), which sends nothing to a child without a pid, instead of calling `kill()` on it directly.

### Why

On Node before 24.22.0 / 26.10.0 (nodejs/node#65052), `kill()` on a child whose spawn failed (no pid) becomes `kill(0, signal)` and signals the caller's own process group, killing senpi and the rest of the terminal's foreground job.

### Why an extension could not handle it

The affected calls are inside core stop paths; nothing outside them owns those child processes.

### Expected merge conflict zones

The single `kill()` call on each listed path's stop/timeout/abort branch.

## 2026-10-18 - `isWSL` recognizes `WSL_INTEROP` and injectable kernel-version paths (Refs senpi#3628)

### What changed

- `packages/coding-agent/src/utils/wsl.ts`: `isWSL` also accepts `WSL_INTEROP` as an env marker and takes an optional `procVersionPath` (default `/proc/version`) so callers and tests can pin the kernel-version file.

### Why

- `packages/coding-agent/src/utils/wsl.ts`: WSL sessions launched with a sanitized environment set `WSL_INTEROP` but not the two markers the helper read, and keybinding defaults could not test the `/proc/version` fallback without a fixture path.

### Why an extension could not handle it

- `packages/coding-agent/src/utils/wsl.ts`: clipboard interop and keybinding defaults call this leaf helper directly; extensions have no earlier hook.

### Expected merge conflict zones

- `packages/coding-agent/src/utils/wsl.ts`: the marker list and the optional parameter.

## 2026-10-12 - Retire Codex app-server compatibility (senpi#3167)

### What changed

Move the shared PID identity, start-time parsing, liveness and validated signaling implementation unchanged out of the removed app-server directory. Native RPC and terminals remain its owners.

- `packages/coding-agent/src/utils/process-identity.ts`

### Why

The executable Codex compatibility layer is being removed. Shared Native runtime behavior and historical records must remain independent of that layer.

### Why an extension could not handle it

These host contracts, import paths and build or verification targets belong to the repository; an extension cannot retire them.

### Expected merge conflict zones

The listed paths, especially command dispatch, mode unions and process identity imports. Keep the supported runtime branches and the shared utility behavior.

## 2026-10-09 - Windows tree kills no longer use taskkill /T (senpi#2999 follow-up)

### What changed

- `packages/coding-agent/src/utils/shell.ts`: `killWindowsProcessTree()` builds its `taskkill` arguments with `windowsTreeKillArgs()` from `@earendil-works/pi-agent-core/node`.
  - It reads one bounded synchronous process listing (`listWindowsProcessRowsSync`) and kills the root plus its genuine descendants, pid by pid, with no `/T`.
  - A process counts as a descendant only when it was created at or after the parent it names.
  - A protected OS image or an ancestor of this process in the tree shrinks the kill to the root alone, or to nothing when the root is one of them.
  - Without a listing it falls back to `/T` on the root.
  - It stays synchronous, and keeps the absolute-path launcher candidates and the direct-pid fallback.

### Why

- `taskkill /T` adopts every process whose recorded `ParentProcessId` equals the root's pid. Windows never rewrites that field when a parent exits, and it reuses pids, so after a wraparound an older, unrelated process that names a long-dead parent can be killed with the tree.
- #2353 showed the same pid-reuse adoption take down a CI runner through the WebView cleanup's own walk; #2991 fixed that walk. This applies the same rule to the remaining tree kills.

### Why an extension could not handle it

- The kill path is the core bash tool's and the shutdown registry's synchronous teardown, which runs before any extension can intervene.

### Expected merge conflict zones

- LOW: the body of `killWindowsProcessTree()` and `taskkillHandledTree()` in `shell.ts` (its argument list changed), plus the new import. Upstream still spawns `taskkill /F /T /PID <pid>`; keep the computed argument list.

## 2026-10-08 - Script children inherit runtime options, not caller entry modes (senpi#2599)

### What changed

- `packages/coding-agent/src/utils/runtime-exec-argv.ts`: shares the existing Node/Bun entry-mode filter outside RPC without changing its filtering contract.

### Why

An eval or print flag belongs to the embedding caller. Passing it before a child script entry replays the caller instead of starting that child; loader and runtime flags still have to reach the child.

### Why an extension could not handle it

Native process launchers construct their command before a child can load an extension.

### Expected merge conflict zones

- LOW: the shared runtime argument filter and its direct launch-site imports.

## 2026-10-01 - Agent shells get a real `bun` inside a compiled executable (omo#9362)

### What changed

- `packages/coding-agent/src/utils/shell.ts`: `getShellEnv()` returns its environment through `withBundledBunCommands()`. In a `bun build --compile` executable, that appends a directory to `PATH` holding `bun`/`bunx` scripts (`bun.cmd`/`bunx.cmd` on Windows), which run this executable with `BUN_BE_BUN=1`. Outside a compiled executable the environment is unchanged.
- `packages/coding-agent/src/utils/bundled-bun.ts` (fork-only): detects a compiled executable from `Bun.main` (`/$bunfs/`, `<drive>:\~BUN\`), writes the scripts under `<agentDir>/bundled-bun/<execPath hash>/` with a `tmpdir()` fallback, and appends that directory to `PATH`.

### Why

- Bun Shell runs `bun` as `process.execPath` when `PATH` has no Bun. In a compiled engine that is the engine itself, so an eval cell's `bun test` booted a second agent and returned its reply as exit-0 output, while the bash tool's `/bin/sh` reported `bun: command not found`. The child cannot tell it was meant to be Bun, so the parent has to provide a real `bun`. Appending keeps a user's own Bun first, and `BUN_BE_BUN` is scoped to that one command, so engine self-spawns keep running the engine.

### Why an extension could not handle it

- `getShellEnv()` is the environment the built-in bash tool and terminal spawn with, before any extension can intervene; the eval extension reuses the same helper through the public `withBundledBunCommands` export.

### Expected merge conflict zones

- LOW: the `return` of `getShellEnv()` in `shell.ts` and its new import; upstream has no compiled-executable handling there.

## 2026-09-30 - Sync with upstream v0.99.1 (6a4af07d6): tools and shell utilities

### What changed

- `packages/coding-agent/src/utils/paths.ts`: `utils/paths.ts`: `isLocalPath` treats `builtin:` as non-local. `utils/paths.ts`: `getFileContentRevision`.
- `packages/coding-agent/src/utils/shell.ts`: `utils/shell.ts`: `sanitizeBinaryOutput` body is upstream's single-regex strip. `utils/shell.ts`: SYNC kill path kept (`killWindowsProcessTree`, `killProcessTree`, `killTrackedDetachedChildren`; landmine L32) plus the existing spawn-error (ENOENT/EACCES) guard; the `hasUnsafeDisplayCharacter` fast path stays in front of the upstream regex.
- `packages/coding-agent/src/utils/syntax-highlight.ts`: `utils/syntax-highlight.ts`: `json` joins the eager highlight.js languages. `utils/syntax-highlight.ts`: extensionless highlight.js specifiers.

### Why

Upstream v0.99.1 (6a4af07d6) changed these paths while the fork carries its own behavior; tools and shell utils adopt upstream bash/read fixes and keep fork output shapes and hooks (plan D-15).

### Why an extension could not handle it

Built-in tool execution and shell handling are core tool implementations that extensions call, not replace.

### Expected merge conflict zones

Every path listed above conflicts again where upstream edits the hunks named in its line; the fork-kept constructs named there are the anchors to preserve.

## 2026-09-17 - Detect managed tools by stat, not by spawn (senpi#1781)

### What changed

- `packages/coding-agent/src/utils/tools-manager.ts`: `commandExists` walks `PATH` and accepts a regular file carrying an exec bit, with a `PATHEXT` candidate list on Windows, instead of running `spawnSync(cmd, ["--version"])`.

### Why

- The probe sat on the interactive startup path through `ensureTool`, costing a process spawn per candidate. The new `tui` timing namespace measured that seam at a median of 11 ms with a 30 ms worst case on a loaded host; stat-ing the same directories answers the same question in about 1 ms and removes the spawn's load sensitivity.

### Why an extension could not handle it

- Managed-tool resolution is host infrastructure consumed by the bash and grep tools before extensions run.

### Expected merge conflict zones

- LOW: `commandExists` and its new `executableCandidates` helper in `tools-manager.ts`.

## 2026-09-15 - Track detached children by process group until the last descendant exits (senpi#1697)

### What changed

- `packages/coding-agent/src/utils/shell.ts`: the detached-child shutdown registry now stores `{ pid, pgid, leaderExited }` entries keyed by pid instead of bare pids. `trackDetachedChildPid()`/`untrackDetachedChildPid()` keep their signatures and route through that model; new `noteDetachedChildExited()` releases an entry on the leader's exit only when `process.kill(-pgid, 0)` reports the group empty (win32 keeps untrack-on-exit, having no such group); new `pruneTrackedDetachedChildren()` drops drained groups; new `listTrackedDetachedChildren()` exposes frozen copies for diagnostics and tests.
- `packages/coding-agent/src/utils/shell.ts`: `killTrackedDetachedChildren()` prunes first, then SIGKILLs each tracked group (`kill(-pgid)`) and only falls back to `kill(pid)` while the leader is still known to be alive — it no longer reuses `killProcessTree()`'s unconditional direct-pid fallback. It stays synchronous, because shutdown paths call it and then `process.exit()` in the same tick.

### Why

- Detached shells are spawned into their own process group, and background descendants (`sleep 30 &`, `nohup server &`) keep running in that group after the shell exits. Releasing ownership at the leader's exit left those descendants running past shutdown, and re-killing a long-lived tracked pid directly risked signalling an unrelated process after pid reuse ([#1697](https://github.com/code-yeongyu/senpi/issues/1697)).

### Why an extension could not handle it

- The registry is a leaf utility shared by the bash tool, hook command runner, and every shutdown path (print, interactive, rpc, multi-session host); extensions run inside the process this registry cleans up after and cannot observe group membership on its behalf.

### Expected merge conflict zones

- MEDIUM: the tracked-children block in `packages/coding-agent/src/utils/shell.ts` (upstream carries a plain `Set<number>` with `killProcessTree` per pid); keep the group model and re-apply upstream edits inside it.

## 2026-09-11 - Parse versioned changelog entries for branded sources (senpi#1583)

### What changed

- `packages/coding-agent/src/utils/changelog.ts`: parses dated version headers and fenced examples safely, compares SemVer and CalVer entries, preserves prerelease suffixes, bounds notifications to the active source version, and de-duplicates repeated versions.

### Why

- Changelog notifications must understand Senpi's CalVer revisions and branded prerelease labels without showing entries from another source or future release.

### Why an extension could not handle it

- Parsing and ordering happen inside the host's changelog utility before interactive extensions receive control.

### Expected merge conflict zones

- LOW: changelog header parsing and version comparison helpers.

## 2026-09-11 - Add content revisions for file-backed caches

### What changed

- `packages/coding-agent/src/utils/paths.ts` adds a SHA-256 file-content revision helper for auth and provider-settings caches.

### Why

- A content change must invalidate a cache even when the filesystem reports unchanged mtime and size.

### Why an extension could not handle it

- The revision primitive is shared by core auth storage and provider settings loaders.

### Expected merge conflict zones

- LOW: `packages/coding-agent/src/utils/paths.ts` file-revision helpers.

## Canonical identity resolves through the native realpath (2026-09-07)

### What changed

- `paths.ts`: `canonicalizePath` resolves through `realpathSync.native` instead of `realpathSync`. Its contract is unchanged - it still swallows to the raw input on throw, so the callers that use it for identity comparison keep the convenience behaviour they depend on.
- `paths.ts`: `canonicalizePathStrict` is new. It resolves the same way but does not swallow, so a caller that cannot act on an unconfirmed path gets an error instead of its own input handed back. The convenience form keeps every existing caller.

### Why

- Node's JS-implemented `realpathSync` collapses a `..` inside a symlink target lexically, before following the symlink that segment sits behind, so it can answer a path that differs from the one the kernel opens. Two spellings that name one file could therefore compare unequal, and a path that escapes through a symlinked parent could compare as though it did not. `realpathSync.native` (libuv) agrees with the kernel on both platforms measured.

### Why an extension could not handle it

- `canonicalizePath` is the identity primitive the loader and trust plumbing call before any extension is constructed, so nothing downstream can correct an answer it has already returned.

### Expected merge conflict zones

- LOW: the single `realpathSync` call inside `canonicalizePath`; no signature or control-flow change.

## Open-free resolution follows realpath(3) for `.` and `..` (2026-09-07)

### What changed

- `paths.ts`: the walker applies `.` and `..` against the already-resolved prefix and no longer normalizes either the requested path or a link target before traversal. `realpathWithoutOpenStrict` is new: it keeps the missing-descendant tolerance but throws on EACCES, EIO, ELOOP and hop exhaustion instead of returning a guess.

### Why

- Collapsing `..` lexically diverges from realpath(3) whenever the `..` sits in a link target behind another symlink: for `entry -> "jump/../secret"` with `jump -> outside/subdir` the lexical answer is allowed/secret while the I/O reaches outside/secret. A containment policy fed the lexical answer approves one directory while the read leaves it, and an identity key built from it treats one file as two.
- The tolerant contract is right for the classifier and the monitor parent, where a blocked main thread is worse than an approximate answer, and wrong for a policy or identity decision, which needs to fail closed. Hence two functions rather than one.

### Why an extension could not handle it

- The resolver is host infrastructure shared by the permission classifier, the terminal monitor registry and the core file tools.

### Expected merge conflict zones

- `paths.ts` resolver body and its exports.
- `test/canonical-path-identity.test.ts`, `test/bounded-realpath.test.ts` (new).

## Open-free path resolution and watch-target helpers (2026-09-07)

### What changed

- `paths.ts` gains `realpathWithoutOpen(path)`: realpath(3) semantics with one `lstatSync`/`readlinkSync` per component (`MAX_SYMLINK_HOPS` 40), components from the first missing or unreadable one kept verbatim, never throws. It is the walker `permission-system/external-dir.ts` introduced on 2026-09-06, moved here so the permission parser and `terminal/monitor-registry.ts` share one implementation.
- `fs-watch.ts` gains `canonicalWatchPath(path)` (the win32-only `realpathSync.native` lookup `watchWithErrorHandler` already performed, now reusable) and `probeDirectoryOpenable(directory)` (`opendir` + one `read` + `close` on the async pool, so a caller can bound the open that a synchronous `fs.watch` would otherwise perform on its own thread).

### Why

- Bun's `fs.realpath*` opens every directory it resolves; on a wedged autofs trigger that open never returns and freezes the host main thread. Paths that a model merely mentions must be resolved without `open(2)`; `canonicalizePath` stays realpath-based for startup/config paths that senpi owns.

### Why an extension could not handle it

- Both consumers are in-tree: the permission `tool_call` hook (`permission-system/parsers.ts`) and the file-monitor registry (`terminal/monitor-registry.ts`) run on the host itself, and they must derive the same identity string from the same walker. An extension cannot replace the resolution the host performs before its own hook fires.

### Expected merge conflict zones

- `paths.ts` import block and the new exported function; `fs-watch.ts` (upstream has no such helpers).

## Keep synchronous Windows process-tree kill; never throw on missing taskkill (2026-09-03)

### What changed

- `shell.ts` keeps the fork's synchronous `killWindowsProcessTree(pid, taskkillPaths)` /
  `killProcessTree` / `killTrackedDetachedChildren` path (`spawnSync` over
  `windowsTaskkillCandidates`). Upstream 7af2d27dc's async `spawn` + `child.once("error")` is not
  adopted because RPC host shutdown and hooks call the killer in the same tick as `process.exit`.
- The ENOENT / spawn-failure guard is already the fork `spawnSync` `result.error` / try-catch
  path: a missing or failed `taskkill` never throws. Regression `6596-taskkill-enoent` is adapted
  to mock `spawnSync` instead of async `spawn`.

### Why

- Adopting upstream's async kill would make shutdown reaping fire-and-forget and leave orphaned
  children. Dropping the ENOENT guard (or leaving the upstream test mocking `spawn`) would crash
  or false-pass when `taskkill` is absent from PATH.

### Why an extension could not handle it

- Process-tree kill runs from RPC host shutdown, hooks, and bash abort inside core utilities
  before any extension hook can wrap it.

### Expected merge conflict zones

- `shell.ts` import of `spawn` vs `spawnSync`, and the win32 branch of `killProcessTree`.

## Branded build labels never advertise a bogus engine update (2026-09-04)

### What changed

- `packages/coding-agent/src/utils/version-check.ts`: `isNewerPackageVersion` returns `false` for version pairs it cannot order instead of falling back to string inequality, so branded build labels (for example `omo@c6e7dd7 2026-09-04 10:17 +09:00`) stop advertising an engine update on every startup.

### Why

- A branded distribution injects a free-form `SENPI_BRAND.displayVersion` that no version parser can order against a registry CalVer. The old inequality fallback made every such pair look "newer", showing a false update toast.

### Why an extension could not handle it

- The comparison lives in the engine's own update-check utility; extensions cannot replace its semantics.

### Expected merge conflict zones

- LOW: the tail of `isNewerPackageVersion` in `packages/coding-agent/src/utils/version-check.ts`.

## Fix biome import-order format drift from #1230 (2026-08-31)

### What changed

- `packages/coding-agent/src/utils/fs-watch.ts` import specifiers reordered by `biome check --write` (type-only `FSWatcher` after `realpathSync`). Formatting only; zero behavior change.

### Why

- #1230 merged with biome format drift on this file, so every subsequent contributor's pre-commit `--write` pass re-fixed it and smuggled the hunk into unrelated commits. Same class as #1231.

### Why an extension could not handle it

- Not applicable: repository formatting hygiene, no runtime surface.

### Expected merge conflict zones

- LOW: `fs-watch.ts` import block only.

## Canonicalize Windows fs.watch paths before watching (2026-08-31)

### What changed

- `packages/coding-agent/src/utils/fs-watch.ts` resolves existing watch paths with `realpathSync.native()` on Windows before calling `fs.watch()`, keeping the raw path when resolution fails (missing paths still surface through the existing `onError` flow).

### Why

- libuv's Windows fs-event implementation `abort()`s the whole process (`Assertion failed: !_wcsnicmp(filename, dir, dirlen), src\win\fs-event.c:72`) when a watched directory path carries a non-canonical component (8.3 short name, junction) and an incoming event's long-path conversion no longer prefix-matches the stored watch path. Entering a session from the `/resume` selector re-creates the runtime while such watchers are armed, killing the app ([#1229](https://github.com/code-yeongyu/senpi/issues/1229)).

### Why an extension could not handle it

- The abort happens inside libuv native code before any JavaScript `error` event fires, and every repository watcher (footer git watchers, theme watcher, config-reload) routes through this shared wrapper.

### Expected merge conflict zones

- LOW: the `watchWithErrorHandler` body in `packages/coding-agent/src/utils/fs-watch.ts`.

## Utils re-diverge from upstream dcd4619 (2026-08-25)

### What changed

- `packages/coding-agent/src/utils/shell.ts` keeps `ShellKind` classification, the
  `SENPI_GIT_BASH_PATH` override, and PTY-aware invocation argument selection.
- `packages/coding-agent/src/utils/syntax-highlight.ts` keeps upstream's per-language lazy
  registration but rewrites every import to the extensionless exported subpaths
  (`highlight.js/lib/core`, `highlight.js/lib/languages/*`): the fork pins highlight.js 11, whose
  strict `exports` map rejects upstream's `.js`-suffixed deep paths (written against v10) — the
  exact failure that broke every CI test job on this PR before the rewrite.

### Why

These are fork-owned product surfaces (senpi branding, provider wire behavior, fork runtime features) that upstream does not carry; the sync must re-assert them on top of upstream's tree.

### Why this lives in the fork

The divergence lives in core wiring, package identity, or build plumbing that executes before any extension loads, so no extension hook can express it.

### Expected merge conflict zones

- The import block of `packages/coding-agent/src/utils/syntax-highlight.ts` whenever upstream edits
  its language set (fork must keep extensionless specifiers while highlight.js 11 is pinned).

## Repository audit baseline for the utils tracker (2026-08-17)

### What changed

- This entry is the canonical inventory for the repository-wide changes.md audit (`scripts/audit-changes-md.mjs`, pin
  `914cf1472e715297caa30db4b9535d534a9eb718`, tag v0.84.2). It assigns every audited production path whose exact
  nearest tracker is this file, summarizing each fork delta; the dated history below it remains authoritative for the
  feature narrative. `packages/coding-agent/src/utils/tools-manager.ts` is already covered by the 2026-08-13 entry
  below.
- `packages/coding-agent/src/utils/child-process.ts`: abort-aware `waitForChildProcess` and post-exit stdout drain
  (dated entries below).
- `packages/coding-agent/src/utils/shell.ts`: synchronous Windows process-tree kill, shell-kind resolution for
  persistent terminals, and the sanitize fast path (dated entries below).
- `packages/coding-agent/src/utils/fs-watch.ts`: optional recursive-watch options (2026-07-21 entry below).
- `packages/coding-agent/src/utils/paths.ts`: shared `shortenPath()` display helper (2026-05-24 entry below).
- `packages/coding-agent/src/utils/version-check.ts` and `packages/coding-agent/src/utils/pi-user-agent.ts`:
  brand-aware update channel and outbound identity (own entry below).
- `packages/coding-agent/src/utils/clipboard-image.ts`: equivalent optional-chaining guard on the native image check
  (own entry below).
- `packages/coding-agent/src/utils/highlight-js-lib-index.d.ts`: deleted ambient module declaration, with
  `packages/coding-agent/src/utils/syntax-highlight.ts` importing the typed package entry instead (own entry below).

### Why

- The pre-backfill audit reported these paths uncovered because the entries that describe them predate the canonical
  four-section format (their conflict-zone headings carried suffixes) or never named the exact path. This inventory
  closes that gap without rewriting accurate history below.

### Why an extension could not handle it

- Tracker coverage is repository policy enforced by repository scripts before any extension loader exists; the paths
  themselves are shared leaf utilities beneath the extension API.

### Expected merge conflict zones

- NONE for this inventory: the tracker merges to `ours` and the path list is pin-relative.

## Brand-aware update channel and outbound identity (2026-08-17)

### What changed

- `packages/coding-agent/src/utils/version-check.ts`: latest-version checks query the npm registry
  (`registry.npmjs.org` package documents, or a brand update channel's dist-tags endpoint) instead of the engine's
  release site; `readAvailableVersion()` reads whichever document shape was fetched. Version comparison gained a
  Senpi CalVer comparator (`YYYY.M.D` with an optional hotfix component) ahead of the semver fallback, release notes
  link to the senpi changelog tag or the brand's changelog template, and the offline/skip gates read brand-scoped
  environment values. A brand without an update channel skips the check entirely: the engine's own releases are not
  installable from inside a branded distribution.
- `packages/coding-agent/src/utils/pi-user-agent.ts`: the update-check user agent identifies as
  `BRAND?.userAgent ?? APP_NAME` and defaults its version argument to `DISPLAY_VERSION`.

### Why

- `senpi update` and startup update checks must compare against senpi or brand releases, never upstream engine
  releases, and CalVer hotfix segments do not order under plain semver comparison.

### Why an extension could not handle it

- Startup version checks run from core utilities before extensions load; an extension cannot redirect the fetch
  target or rewrite the user agent of a check that has already fired.

### Expected merge conflict zones

- MEDIUM: `packages/coding-agent/src/utils/version-check.ts` endpoint selection and version comparator.
- LOW: `packages/coding-agent/src/utils/pi-user-agent.ts` identity line.

## Clipboard native-read equivalent guard (2026-08-17)

### What changed

- `packages/coding-agent/src/utils/clipboard-image.ts`: the native backend's image check collapsed
  `!clipboard || !clipboard.hasImage()` into the equivalent `!clipboard?.hasImage()`.

### Why

- Optional-chaining parity with the fork's erasable-syntax tree; behavior is unchanged — a missing native backend
  and a backend reporting no image both still return no image.

### Why an extension could not handle it

- Clipboard image decoding is a shared leaf utility consumed by core input paths; extensions call into it rather than
  around it.

### Expected merge conflict zones

- LOW: the single guard line in the native clipboard read.

## Removed highlight.js ambient module declaration (2026-08-17)

### What changed

- Deleted `packages/coding-agent/src/utils/highlight-js-lib-index.d.ts`, the hand-written ambient declaration that
  typed a deep `lib/index.js` import.
- `packages/coding-agent/src/utils/syntax-highlight.ts` imports `hljs` from the package's typed entry point instead,
  so the highlight interface comes from upstream types rather than a fork copy.

### Why

- The declaration existed only to type an untyped deep import; the package entry is typed, and maintaining a fork
  declaration let it drift from the real highlight API.

### Why an extension could not handle it

- Module typing is compile-time; extensions cannot supply ambient declarations for the host package build.

### Expected merge conflict zones

- LOW: the import line in `packages/coding-agent/src/utils/syntax-highlight.ts`; the deletion is clean unless
  upstream edits the removed file.

## Brand-aware offline package management (2026-08-13)

### What changed

- Kept the package manager's offline gate routed through
  `envValue("OFFLINE")` instead of reading `PI_OFFLINE` directly.
- Kept `downloadFile` typed against Node's readable-stream interface rather
  than an untyped response body.

### Why

- Senpi supports branded environment prefixes while retaining upstream
  compatibility, and package downloads need a concrete stream contract.

### Why an extension could not handle it

- Package installation and self-update execute before extension loading and own
  the process environment and download pipeline.

### Expected merge conflict zones

- LOW: `tools-manager.ts`, at the offline environment gate and `downloadFile`
  response-body handling.

## Windows process-tree kill survives an unresolvable taskkill (2026-08-11)

### What changed

- `shell.ts`: the Windows branch of `killProcessTree` moved into `killWindowsProcessTree`, which walks the ordered
  launcher list from the new `windowsTaskkillCandidates` export (every existing absolute `System32` / `Sysnative`
  `taskkill.exe`, then the bare PATH-resolved name), runs each with `spawnSync` under a 5s timeout, and only degrades
  to `process.kill(pid)` when no launcher starts at all. Both new functions are exported for regression coverage.

### Why

- `spawn("taskkill", ...)` resolves the executable through PATH and reports a failed lookup asynchronously on the
  child's `error` event, so the surrounding `try`/`catch` never saw it. On a session whose PATH had lost
  `%SystemRoot%\System32`, `killTrackedDetachedChildren()` during shutdown raised
  `Error: spawn taskkill ENOENT` as an uncaught exception and took the CLI down instead of exiting, and no tracked
  child was killed.
- The kill is synchronous because `emergencyTerminalExit()` calls `killTrackedDetachedChildren()` and then
  `process.exit(129)` in the same tick. An asynchronous killer — or a fallback wired to the child's `error` event —
  never runs on that path, so the tracked child would survive. `spawnSync` reports a failed lookup on its returned
  `error` field instead of emitting it, so ENOENT can no longer become an uncaught exception either.
- The candidate list exists because the reported failure was PATH resolution, not a missing binary: a broken PATH must
  not downgrade a tree kill to a direct kill. `process.kill` maps to `TerminateProcess` and leaves descendants
  orphaned, the same limitation `packages/pty/src/pipe-fallback.ts` documents, so it stays a last resort.

### Why extension system couldn't handle this

- Detached-child bookkeeping and the shutdown signal handlers live in core modes; no extension hook runs inside the
  signal path that kills tracked children.

### Expected merge conflict zones on next upstream sync

- LOW: the Windows branch of `killProcessTree` and the `node:path` / `child_process` import lines in `shell.ts`.

## Config-reload recursive watch option (2026-07-21)

### What changed

- `fs-watch.ts`: `watchWithErrorHandler` now accepts an additive optional Node `WatchOptions` argument, allowing callers to request recursive directory watches while retaining its existing error handling.

### Why

- The config-reload watch engine watches directories rather than individual files so editor atomic-save rename-replaces remain observable.

### Why extension system couldn't handle this

- The watcher wrapper is a shared leaf utility used by core and mode code.

### Expected merge conflict zones on next upstream sync

- LOW: `watchWithErrorHandler` parameter list and `fs.watch` invocation.


## Shell resolution for persistent terminals (2026-07-07)

### What changed

- `shell.ts`: `getShellConfig` honors `SENPI_GIT_BASH_PATH` (checked before Windows Git-Bash
  probing) and resolves an explicit shell path by KIND — `cmd.exe` → `/c`, PowerShell/pwsh →
  `-NoProfile -Command`, bash/sh → `-c`/`-s`. New exports: `resolveShellKind`, `GIT_BASH_PATH_ENV`,
  `ShellKind`, and a `kind` field on `ShellConfig`.

### Why

- The persistent-terminal builtin (`terminal`) resolves the shell + args + transport via this
  helper and passes them into `@earendil-works/pi-pty`, so non-bash shells (cmd, PowerShell)
  and a user-pinned Git Bash spawn correctly on Windows.

### Why extension system couldn't handle this

- Shell resolution is a core utility shared by `core/tools/bash.ts` and the terminal extension.

### Expected merge conflict zones on next upstream sync

- LOW: `getShellConfig` resolution order and `ShellConfig` shape.

## Pinned update changelog links (2026-06-29)

### What changed

- `version-check.ts`: update notes link to the changelog anchored at the specific released version instead of a
  floating link that could drift after later releases.

### Why

- "What's new" links in the update notice must show the notes for the version being offered.

### Why extension system couldn't handle this

- Update-notice construction is a startup core utility.

### Expected merge conflict zones on next upstream sync

- LOW: `version-check.ts` release-notes URL formatting.

## Drain delayed child stdout (2026-06-28)

### What changed

- `child-process.ts`: output collection keeps reading delayed descendant stdout after the parent process exits,
  instead of resolving at parent exit and truncating late output (upstream issue #5303).

### Why

- Commands whose descendants hold the pipe past parent exit lost trailing output in tool results.

### Why extension system couldn't handle this

- Child process stream collection is shared core utility code under the bash tool.

### Expected merge conflict zones on next upstream sync

- MEDIUM: `child-process.ts` stream-drain/exit-resolution ordering (upstream fixed the same class of bug in
  #5753; expect overlapping hunks).

## Output hot-path fast paths (2026-06-13)

### What changed

- `shell.ts`: `sanitizeBinaryOutput()` returns the input string immediately when it contains no unsafe display
  characters, skipping the per-code-point filter on the (dominant) clean case. RPC-side batching is in
  `../modes/rpc/changes.md` 2026-06-13.

### Why

- Output sanitization showed up on streaming hot paths for large tool outputs.

### Why extension system couldn't handle this

- Sanitization runs inside shared output utilities used by core tools.

### Expected merge conflict zones on next upstream sync

- LOW: `shell.ts` around `sanitizeBinaryOutput()`.

## Shared path shortening (2026-05-24)

### What changed

- `paths.ts`: `shortenPath()` (`~/…` shortening) is a shared utility used by core and builtins for consistent short display paths. It previously also backed the fork's `/sessions` session-observer HUD picker (builtin `session-observer`), which was removed on 2026-07-26; `shortenPath()` itself stays — other consumers remain.

### Why

- Callers that list paths across `~/.senpi/agent/sessions/` cwd-subdirs need consistent short display paths.

### Why extension system couldn't handle this

- The helper lives in shared utils so core and builtins format paths identically.

### Expected merge conflict zones on next upstream sync

- LOW: `paths.ts` helper exports.

## Senpi-branded outbound identity (2026-05-11)

### What changed

- `core/sdk.ts`: `getProviderHeaders()` no longer hardcodes `"pi"` / `"pi-coding-agent"`. The OpenRouter `X-OpenRouter-Title` and the Cloudflare `User-Agent` now interpolate the runtime `APP_NAME` from `config.ts` (`"senpi"` in this fork).

### Why

- Every outbound request should identify as senpi, not pi. Hardcoded `"pi"` strings broke that contract.

### Why extension system couldn't handle this

- These are core SDK internals; an extension cannot rewrite headers built by `core/sdk.ts`.

### Expected merge conflict zones on next upstream sync

- LOW: provider-header builder.

## Senpi version metadata lookup (2026-05-02)

### What changed

- `version-check.ts`: Latest-version checks now query the configured senpi package metadata from npm instead of pi.dev.
- `pi-user-agent.ts`: The update-check user agent now uses the runtime app name from package metadata.

### Why

- `senpi update` and startup update checks must compare against senpi releases, not upstream pi-mono releases.

### Why extension system couldn't handle this

- Startup version checks run from core utilities before extensions can intercept the fetch target.

### Expected merge conflict zones on next upstream sync

- LOW: version-check URL and user-agent formatting utilities.

## Bash abort/timeout wait release (2026-07-18)

### What changed

- `child-process.ts`: `waitForChildProcess` accepts `options?: { signal?: AbortSignal; abortExitGraceMs?: number }`.
  When the signal aborts (the caller has killed the process and abandoned its output), tail preservation ends: the
  stdio pipes are destroyed so descendants that survived the kill cannot re-arm the post-exit idle grace forever,
  and the wait resolves on `exit` — or after `abortExitGraceMs` (default 5s) when the kill never lands
  (uninterruptible IO, failed `taskkill`).

### Why

- Aborting (ESC) or timing out a bash command killed the process group but completion still waited on
  `waitForChildProcess`, whose pi#5303 idle grace re-arms on every chunk. A daemonized/`detached` descendant that
  escaped the group kill and kept writing into the inherited pipe pinned the tool — and the agent's abort — forever.

### Why extension system couldn't handle this

- The wait lives inside the core bash tool's local execution backend; no extension hook can release a promise the
  core tool is awaiting.

### Expected merge conflict zones on next upstream sync

- MEDIUM: `waitForChildProcess` signature and the listener wiring around the pi#5303 idle-grace logic.

## OpenCode-parity duration formatting (2026-07-22)

### What changed

- `duration.ts`: added `formatDuration`, matching OpenCode's duration display boundaries and rounding behavior.

### Why

- Shared duration displays need the same compact output as OpenCode, including its sub-minute rounding behavior.

### Why extension system couldn't handle this

- `formatDuration` is a leaf utility intended for direct use by core display surfaces.

### Expected merge conflict zones on next upstream sync

- LOW: new `duration.ts` utility and its fork-tracker entry.

## Upstream sync (upstream/main@71dca871) integration repairs (2026-09-12)

### What changed

- `packages/coding-agent/src/utils/tools-manager.ts`: the offline gate reads `envValue("OFFLINE")` (SENPI_ then PI_ prefix) instead of `process.env.PI_OFFLINE`, and the download stream is typed as `NodeReadableStream<Uint8Array>` instead of `as any`; upstream's musl fd/rg and version lookup changes were adopted.

### Why

- Every environment switch in the fork honors the brand prefix, and the fork lints with `--error-on-warnings`.

### Why an extension could not handle it

- Tool download runs during startup before extensions load.

### Expected merge conflict zones

- LOW: `isOffline()` and the `pipeline(Readable.fromWeb(...))` call.
