## 2026-11-20 - A bash command starts only after its session-spawn record exists (#7128, senpi#7061)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/spawn.ts`: a command attested to a session (linux, darwin) or launched behind the tool child's barrier starts behind the go-line shim (moved here from `terminal-jobs.ts`). `spawnCommandSession` writes the session-spawn record, lets the barrier admit the launch, and only then writes the go-line, a random `~senpi-go-<hex>` token.
- `packages/coding-agent/src/core/extensions/builtin/terminal/go-line-echo.ts` (new): `GoLineEchoFilter` drops the token's echo from the front of a gated command's output and passes everything else through.
- `packages/coding-agent/src/core/extensions/builtin/terminal/runtime-session.ts`: `TerminalRuntimeOptions.goLine`; the session runs its output through the filter and flushes it at exit.
- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/context.ts`: `TerminalLaunchBarrier` is one method, `admit(session)`; it no longer wraps the launch or writes the go-line.

### Why

- senpi#7061 / senpi#7120: the record was written a few event-loop turns after the command started, so a command that proves its session as it starts (a seat gate run from bash) usually found none: 8 of 10 immediate self-checks on a Linux host.
- A native PTY echoes the go-line: 20 of 20 runs on macOS printed it ahead of the command's output, even with the old shim's `stty -echo`, which ran after the line arrived. The shim no longer touches the terminal's echo settings; the filter is what keeps the line out of the output.
- `runtime-session.ts` also ingests the decoder's final partial UTF-8 bytes at exit when no redactor is set; they were dropped before.

### Why an extension could not handle it

- This is the terminal builtin's own spawn path.

### Expected merge conflict zones

- MEDIUM: `spawnCommandSession` in `tools/spawn.ts`. LOW: the data callback and exit handler in `runtime-session.ts`; `TerminalLaunchBarrier` in `tools/context.ts`.

## 2026-11-14 - Relative and home monitor targets stay local (senpi#6243)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/rpc-monitor-targets.ts`: `isRemoteShape` no longer reads a target whose first segment starts with `.` or `~` (`./s`, `../s`, `~/s`, `.omo/s`) as `<device>/<session>`, and matches the `.jsonl` suffix in any case. Those targets parse as `{ kind: "id" }` again; `<device>/<session>` and `<device>/*` are unchanged.

### Why

- Since the remote target case (senpi#6151), a relative or home session path with one `/` was refused as a session on another device, or handed to a registered remote source (senpi#6243).

### Why an extension could not handle it

- The target grammar is the terminal builtin's own parse; a remote source only serves targets this parse already classified as remote.

### Expected merge conflict zones

- LOW: `isRemoteShape` and the constants above `parseRpcTarget`.

## 2026-12-06 - Terminal input handling ignores a delivered message (senpi#8229)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/extension.ts`: `session_control` input is skipped like extension input.

### Why

- While a blocking ask-user question waited, a message the user typed or sent through a messenger was queued as a steer behind the blocking tool, so the question waited for its 30-minute timeout and Stop dropped the message (#3774, #3786). Ported from #3777.

### Why an extension could not handle it

- The terminal builtin's input handling lives in the builtin.

### Expected merge conflict zones

- LOW: the `input` handler.

## 2026-12-05 - Persistent monitors report as restorable wake work (senpi#3872)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/monitor-wake-state.ts` (new, the wake-state projection moved out of `extension-state.ts`, which now imports it): the `terminal-monitors` wake source publishes `restorableCount`, the number of persistent watches, only while `monitorsDurable(state)` holds: this generation's manifest writer is bound (it holds the lease) and none of its writes failed. Without a writer (a live foreign lease holder, a failed acquire, the lazy window before the first bind) or after a failed write it is 0, because `stopPersistence` could not record the watches and the reopen would not bring them back. `publishMonitorWakeState` re-publishes when only durability changed.
- `packages/coding-agent/src/core/extensions/builtin/terminal/extension.ts`: the RPC-subscribe replay reads `monitorsDurable(state)` when a client subscribes; the reload rebind re-publishes once its writer is bound.
- `packages/coding-agent/src/core/extensions/builtin/terminal/restore-session.ts`: `PersistenceState.onMonitorDurability`; `own()` re-publishes after binding the writer (first registration or a lease takeover) and on a failed manifest write.
- `packages/coding-agent/src/core/extensions/builtin/terminal/terminal-manifest.ts`: `TerminalManifestWriter` takes `onPersistFailure`, called after `persistFailure` is set.
- `packages/coding-agent/src/core/extensions/builtin/monitor-state-event.ts`: `WakeSourceStateEvent.restorableCount`.

### Why

- senpi#3872: an unload must tell persistent watches, which come back, from work that does not.
- Durability is claimed only when it can be kept (review of #8116): a state dir alone overpromised while another process held the lease or after a failed manifest write, and a non-forced unload then dropped the watch silently.

### Why an extension could not handle it

- The wake source is the terminal builtin's own publication.

### Expected merge conflict zones

- Fork-only surface.

## 2026-11-22 - A sizes-only startup leaves the session's terminals alone (senpi#4104)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/extension.ts`: `session_start` skips `startPersistence` when `event.sizesOnly` is set, so `--print-prompt-sizes` never takes the session's terminal lease or restores its manifest.

### Why

- Pointed at an existing session, the one-shot inspection acquired that session's lease and restored its terminals, which can kill confirmed orphan processes.

### Why an extension could not handle it

- The behavior lives in the builtin terminal extension's own session_start handler.

### Expected merge conflict zones

- LOW: the `session_start` handler in `terminal/extension.ts`.

## 2026-11-22 - Preserve durable file monitor age on restore (senpi#2968)

### What changed
- `packages/coding-agent/src/core/extensions/builtin/terminal/durable-file.ts` passes the manifest creation time when restoring a durable watch.
- `packages/coding-agent/src/core/extensions/builtin/terminal/file-monitor-record.ts` uses it as the restored record's start time.

### Why
- The footer derives elapsed time from the live record. Using the restore time discarded the watch's age before restart.

### Why an extension could not handle it
- The terminal builtin owns the manifest restore and the record read by status consumers.

### Expected merge conflict zones
- File-watch registration options and the checkpointed-file restore handler.

## 2026-11-12 - A failed auto-reap stops being promised, and a parked reap_failed is still delivered (senpi#6252)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/background-age.ts`: `BackgroundAgeSchedule.clearAutoReap` forgets a session's auto-reap age; milestones keep their schedule.
- `packages/coding-agent/src/core/extensions/builtin/terminal/session-bundle.ts`: `notifyBackgroundReapFailed` clears the subject's reap age after dispatching the failure notice, so later `running` events carry `autoReapMinutes: null`. A `reap_failed` raised while the bundle is parked is kept in a separate `#parkedReapFailed` map and flushed on `bind` before the newest parked age notice; an exit while parked drops it, and `teardown` clears it.

### Why

- senpi#6252: after a `reap_failed`, later `running` notices still carried the auto-reap age and promised a reap that will not happen, contradicting the documented contract that `autoReapMinutes` is null "when nothing will stop it"; and a `reap_failed` raised while the bundle is parked was overwritten by the next `running` milestone, so the one-shot failure notice and its reason never reached the agent or RPC.

### Why an extension could not handle it

- The terminal builtin owns the background sessions, their bundle and their age schedule; this is fork-only code.

### Expected merge conflict zones

- LOW: `notifyBackgroundReapFailed`/`bind`/`teardown` in `session-bundle.ts`, `BackgroundAgeSchedule` in `background-age.ts`.

## 2026-11-19 - A session stop kills every shell and monitor and empties the restore record (oh-my-openagent#14390, senpi#7084)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/stop-all.ts` (new): `stopAllTerminalWork` tree-kills every terminal session and every monitor (command, file and rpc watches), drops each monitor's restore state dir and reports the monitors and the still-running background shells (an already exited shell is not reported); a state dir that cannot be removed is reported as failed (the monitor is still killed and not restored) without skipping the rest.
- `packages/coding-agent/src/core/extensions/builtin/terminal/extension.ts`: answers `session_stop`: waits for a restore in flight, stops all terminal work, then records the manifest closed (the record a graceful close leaves), so a reopen restores nothing.
- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/kill-bash.ts`: `kill_bash { all: true }` uses the same kill path; its reported count is unchanged, and a monitor state dir it could not remove is named under it.

### Why

Persistent monitors came back after a restart even though the user had asked to stop; only a graceful close removed their restore record.

### Why an extension could not handle it

The terminal builtin owns the sessions, the monitors and the restore manifest.

### Expected merge conflict zones

- LOW: the handler block after `registerRestoreDigestRenderer` in `extension.ts`; the `input.all` branch in `kill-bash.ts`.

## 2026-11-29 - An actionable restore digest tells the model to report and wait (senpi#7690)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/restore-digest.ts`: `deliverRestoreDigest` sends an actionable digest (the one that starts a turn) with `UNATTENDED_RESTORE_REMINDER` (exported) appended. Nobody asked for the turn, so the model tells the user what was lost or is still running, then waits, with no side-effecting call in that turn. The UI notice keeps the status sentence; a digest that starts no turn is delivered as built.

### Why

- The digest wakes the agent with nobody present when a background job survived the restart or a watch was lost; its text gave no rule for that turn, so a lost task could be started again on every restart (senpi#7689).

### Why an extension could not handle it

- This is the terminal builtin's own delivery path.

### Expected merge conflict zones

- LOW: `deliverRestoreDigest` in `restore-digest.ts`.

## 2026-11-29 - A busy monitor watch is paced, never paused, by repeated wakes (senpi#7682)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/monitor-wake-streak.ts` (new): the session-wide streak of line-only wakes. The first `monitorWakeBudget` wakes since the last tool call or user input go at the base rate; each later line-only wake waits twice the previous gap, up to the persistent-watch pace (`3600000 / monitorWakesPerHour`, 300 s by default). A quiet spell longer than twice the current gap ends the streak.
- `packages/coding-agent/src/core/extensions/builtin/terminal/monitor-notify.ts`: the wake-budget pause is gone (`pauseMonitors` dep removed). Line-only wakes wait for the streak's next slot, lines in between batch and spill as before, completion summaries are never held, and `noteActivity` (tool call, user input) restores the base rate and reschedules held lines. A runaway-guard pause summary still does not end the streak.
- `packages/coding-agent/src/core/extensions/builtin/terminal/monitor-notify-format.ts`: `WAKE_BUDGET_PAUSE_NOTICE` is replaced by `pacedWakeNotice(gap)`, which states the next gap and promises no completion; `monitor-wake-fit.ts` reserves its longest form.
- `packages/coding-agent/src/core/extensions/builtin/terminal/notify.ts`: the `forceWake` delivery option, used only by the pause, is removed.
- `packages/coding-agent/src/core/extensions/builtin/terminal/extension.ts`: no longer wires `pauseMonitors`.
- `packages/coding-agent/src/core/extensions/builtin/terminal/prompt.ts`, `packages/coding-agent/src/core/terminal-settings.ts`: describe pacing instead of the pause.

### Why

- A model that waits correctly (a text-only reply per wake) had its watch paused after five wakes, about 22 s into a busy stream, and the notice promised a completion wake that a never-ending stream never sends. The agent stopped hearing the stream for good.

### Why an extension could not handle it

- Monitor wake delivery is owned by the terminal builtin's notifier.

### Expected merge conflict zones

- LOW: `#flush` and `#scheduleNext` in `monitor-notify.ts`; the monitor paragraph of `prompt.ts`.

## 2026-11-22 - Replay live terminal state on RPC subscription (senpi#4669)

### What changed
- `packages/coding-agent/src/core/extensions/builtin/terminal/extension.ts` binds replay to the session lifecycle.
- `packages/coding-agent/src/core/extensions/builtin/terminal/extension-state.ts` uses the live bundle to report monitor and wake-source snapshots.

### Why
- Late listeners missed the initial publication, and terminal wake-source changes stayed on the internal bus.

### Why an extension could not handle it
- The terminal builtin owns the monitor registry and background session state.

### Expected merge conflict zones
- Terminal state publication and bundle binding.

## 2026-11-12 - The process boot instant comes from the kernel's boot record (senpi#3152)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/process-identity.ts`: `processBootAtMs()` reads the kernel's recorded boot instant (`btime` in `/proc/stat` on Linux, `kern.boottime` from `/usr/sbin/sysctl`, by absolute path, on macOS) instead of rounding `now - os.uptime()`; elsewhere it still computes from uptime. The read is asynchronous (`fs.promises.readFile`, and an async `execFile` of `sysctl` on macOS) so a session never blocks the shared host on it, and it is cached once per process as a promise: every later call awaits that promise and does no I/O. A read that found no value is dropped, so the next call retries it, and the uptime fallback is never memoized. Callers keep their 120 s `sameBoot` tolerance.
- The kernel's recorded boot instant moves with a wall-clock step, so a cached value can go stale. `sameBootAsOwn` (used by the lease, reclaim-lock, orphan-reaper and schedule-runner checks) re-reads the record fresh, uncached, once before a 'different boot' verdict stands, and the fresh read replaces the cache; the probes take an optional `{ fresh: true }` for this (`OwnBootReader`, default `ownBootAtMs`). A live peer that recorded the moved instant is no longer called stale.
- `processBootAtMs()` is now async, and so are `holdSessionFile`, `currentResidentWriter` and the `bootAtMs` probe of `WriterProbes` and the orphan reaper. `AgentSessionRuntime`'s constructor no longer takes the session hold: `createAgentSessionRuntime` and the multi-session switch take it with the new `holdRuntimeSession` and pass it in, releasing it if construction throws. `TerminalRuntimeSession` takes the boot instant from its async creator. Each writer fence resolves the boot instant before its check-then-write, so nothing yields between the check and the write it guards.

### Why

- `os.uptime()` counts whole seconds, so two reads that straddled an uptime tick computed boot instants a second apart (senpi#3152, senpi#4301). Caching one read instead would break agreement between processes after a wall-clock step; the kernel's record moves for every reader alike.

### Why an extension could not handle it

- The boot instant is read by the builtin terminal and schedule lease code itself.

### Expected merge conflict zones

- LOW: `processBootAtMs` in `process-identity.ts`.
- MEDIUM: callers of `holdSessionFile`, `processBootAtMs`, `currentResidentWriter`, and `new AgentSessionRuntime(...)` / `new TerminalRuntimeSession(...)` (both take one more argument).

## 2026-11-14 - An interrupt's stop names a session the manager no longer holds

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/session-bundle.ts`: `stopForInterrupt` fails with `the terminal manager has no session <id> to stop` when `manager.stop` found no registry entry, and keeps `<id> was still running after the stop (TERM, then KILL)` for a session the stop did not end, as the auto-reap reports them.

### Why

- Both cases were reported as still running after a TERM and a KILL that were never sent for the first one.

### Why an extension could not handle it

- This is the terminal builtin; the change is inside it.

### Expected merge conflict zones

- LOW: `stopForInterrupt` in `session-bundle.ts`.

## 2026-11-19 - A graceful close leaves nothing to restore (oh-my-openagent#14313, senpi#7046)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/terminal-manifest.ts`: `recordClosed()` drops every monitor, background job and pending checkpoint, and the manifest file goes away with the last entry.
- `packages/coding-agent/src/core/extensions/builtin/terminal/restore-session.ts`, `extension.ts`: a `session_shutdown` with `closed: true` records `recordClosed()` instead of `recordShutdown()`.

### Why

- oh-my-openagent#14313 (and senpi#7033's shape): a restored monitor that fires on reopen opens a run the restore sweep then marks interrupted. A session closed on purpose has nothing to restore.

### Why an extension could not handle it

- This is the terminal builtin's own manifest.

### Expected merge conflict zones

- LOW: `stopPersistence` in `restore-session.ts`.

## 2026-11-15 - Terminal notices from a hand (senpi#6763, PR #6767)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/extension.ts`: `bindNotifiers` builds the completion and monitor notifiers at load as well as at every `session_start`, so a hand (which never gets `session_start` for builtins) has them. They send through `pi.sendMessage`; `createTerminalExtension({ sendMessage })` (S14) is removed.
- `packages/coding-agent/src/core/extensions/builtin/terminal/notify.ts`: `TerminalNotifierDeps.loopRemote`; on a hand the session guards (mode, model) are the receiving loop's (agent-core's `deliverHandWake` applies them), so they are skipped here.

### Why

- A background command's exit notice and monitor events on a hand were dropped without a trace.

### Why an extension could not handle it

- The notifier guards live inside the terminal builtin.

### Expected merge conflict zones

- LOW: the `session_start` notifier block of `extension.ts`.

## 2026-11-14 - The monitor prompt names the `<device>/<session>` target (senpi#6674)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/prompt.ts`: the rpc `target` line of the diet section and of the full section name `<device>/<session>` for a session on another device, with one example.
- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/monitor-schema.ts`: the `target` parameter description names the same form.

### Why

- `packages/coding-agent/src/core/extensions/builtin/terminal/prompt.ts`: `rpc-monitor-targets.ts` already parses `<device>/<session>`, but no prompt or schema text taught it, so an agent could not discover a cross-device watch (senpi#6674).

### Why an extension could not handle it

- `packages/coding-agent/src/core/extensions/builtin/terminal/prompt.ts`: this builtin owns the terminal prompt and the monitor tool schema (`tools/monitor-schema.ts`).

### Expected merge conflict zones

- LOW: the rpc `target` line in `packages/coding-agent/src/core/extensions/builtin/terminal/prompt.ts` and the `target` description in `packages/coding-agent/src/core/extensions/builtin/terminal/tools/monitor-schema.ts`.

## 2026-11-14 - Background sessions belong to the turn that started them

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/extension-state.ts`: every background session (`run_in_background` or auto-detached) is recorded with `ctx.registerRunBackgroundJob` as a `bash` job whose stop is the bundle's.
- `packages/coding-agent/src/core/extensions/builtin/terminal/session-bundle.ts`: `stopForInterrupt(id, turnId)` tree-kills the session through `manager.stop` and fails typed when it lives on the tool child or is still running after the stop; `trackRunJob` holds the release, dropped at the session's exit or the bundle's teardown; the exit of a session an interrupt stopped carries `stoppedByInterrupt`.
- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/context.ts`: `TerminalExitView.stoppedByInterrupt?: { turnId }`.
- `packages/coding-agent/src/core/extensions/builtin/terminal/notify.ts`: such an exit's notice reads `was stopped when turn <id> was interrupted` and is sent `nextTurn` with no `triggerTurn`, so it reaches the next turn and starts none; the notifier's `sendMessage` dependency accepts `deliverAs: "nextTurn"`.

### Why

- Stopping the interrupted turn's background bash must not itself wake the session: its exit notice is what woke it before.

### Why an extension could not handle it

- This is the terminal builtin; the change is inside it.

### Expected merge conflict zones

- LOW: `onBackgroundStart` in `extension-state.ts`, `notifyBackgroundExit` and `teardown` in `session-bundle.ts`, `buildNotice`/`deliverCompletion` in `notify.ts`.

## 2026-11-08 - A still-running background session reports its age; auto-reap is opt-in (senpi#6201)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/background-age.ts` (new): `BackgroundAgeSchedule` keeps one unref'd timer per session bundle, armed for the earliest due notice across every background session, and reports each session at 10 minutes and then every 30 minutes (10, 40, 70, ...). A late timer or a session registered after it started reports once for the milestones it missed, never a burst. `backgroundAgeEvent` builds the `TerminalBackgroundAgeEvent` payload.
- `packages/coding-agent/src/core/extensions/builtin/terminal/session-bundle.ts`: `notifyBackgroundStart` takes the command and the auto-reap age and adds the session to the schedule; exit, teardown and the schedule's `remove`/`dispose` clear it. A new sink `onBackgroundAge` receives `running` notices, on an exit whose view says it was reaped one `reaped` notice, and from `notifyBackgroundReapFailed` one `reap_failed` notice carrying the reason while the session stays on the schedule. While parked only the newest notice per session is kept, and it is dropped when the session exits.
- `packages/coding-agent/src/core/extensions/builtin/terminal/extension-state.ts`: the `onBackgroundAge` sink emits `terminal_background_age` on `pi.events` and `pi.rpc`, shows a TUI notice, and hands a `running` or `reap_failed` notice to the notifier; `onBackgroundReapFailed` reaches the bundle; `onBackgroundStart` forwards the command and the auto-reap age; the tool context exposes `backgroundAutoReapMinutes`.
- `packages/coding-agent/src/core/extensions/builtin/terminal/notify.ts`: `describeBackgroundAge` writes the notice (session id, command or label, age, the `kill_bash` call); `TerminalNotifier.notifyAge` delivers it like a completion notice; a completion notice of a reaped session says it was stopped automatically after N minutes.
- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/background-auto-reap.ts` (new): `trackBackgroundSession` announces a background session and, only when `auto_reap_minutes` or the setting asks for it, arms one unref'd timer that stops the session through `manager.stop` (TERM, then KILL to the group, as `kill_bash` does) at that age and marks its exit view `autoReapedAfterMinutes` only once that stop resolved and the session really exited (the exit report waits for the stop); a stop that rejects, finds no session, or leaves it running is logged as `bash_auto_reap_failed`, reported once through `onBackgroundReapFailed`, and never retried. The timer is cleared on exit. `resolveAutoReapMinutes` gives the call's value precedence and treats 0 as off.
- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/bash.ts`: new `auto_reap_minutes` parameter; both background starts (`run_in_background` and the auto-detach) go through `trackBackgroundSession`.
- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/context.ts`: `backgroundAutoReapMinutes`, the `autoReapMinutes` argument of `onBackgroundStart`, `onBackgroundReapFailed`, and `TerminalExitView.autoReapedAfterMinutes`.
- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/child-placement.ts`: the job args carry `backgroundAutoReapMinutes`; the child's start wake carries the command and the reap age, its exit wake the reap, and a `background_reap_failed` wake a failed reap, so the same notices work under `--tool-runtime child`.
- `packages/coding-agent/src/core/extensions/builtin/terminal/settings.ts`: `terminal.backgroundAutoReapMinutes` resolves to a whole number of minutes >= 1, or undefined (off, the default).

### Why

- A background session that is still running keeps the agent in `waiting_background` for as long as it runs, and nothing told the agent, the user or an RPC driver (senpi#6201). Killing it on a timer would remove the capability of long sessions, so the default is a notice that names the session and the call that stops it; stopping at an age is opt-in.

### Why an extension could not handle it

- The terminal builtin owns the background sessions, their bundle and their stop path; this is fork-only code.

### Expected merge conflict zones

- LOW: `notifyBackgroundStart`/`notifyBackgroundExit`/`teardown` in `session-bundle.ts`, the sinks in `extension-state.ts`, the two background-start sites in `tools/bash.ts`.

## 2026-11-07 - Monitor rpc targets on another device through an extension source (senpi#6151)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/rpc-remote-source.ts` (new): the `RpcRemoteSource` seam (`open(target, { events, exclude, resumeFrom? }, { record, resynced, cursor, lost, ended })` resolving to `{ initial, stop }`) and its registry (`registerRpcRemoteSource`, latest registration wins).
- `packages/coding-agent/src/core/extensions/builtin/terminal/rpc-monitor-remote.ts` (new): `RpcRemoteFeed`, the remote half of a watch. Records go through the watch's own render path with the device in the socket's place; a lost device is said once; a resync reports each status change, gone session and settled turn once; `agent_settled` is reported once per `turnId`; an ended access settles the monitor.
- `packages/coding-agent/src/core/extensions/builtin/terminal/rpc-monitor-targets.ts`: `RpcTarget` gains `{ kind: "remote", device, session }`. `<device>/<session>` and `<device>/*` (one `/`, no leading `/`, no `.jsonl` suffix, no drive letter) parse as remote while a source is registered and are refused without one. Every other target parses as before.
- `packages/coding-agent/src/core/extensions/builtin/terminal/rpc-monitor-watch.ts`: a remote target starts an `RpcRemoteFeed` instead of endpoint observers; the checkpoint carries `remote: { cursor?, settled }`, `diffSince` adds the turns that settled while detached, and `stop` stops the source.
- `packages/coding-agent/src/core/extensions/builtin/terminal/rpc-monitor-render.ts`: `detachedLabel(key)`, the label `diffSince` already used, shared with the remote feed.
- `packages/coding-agent/src/core/extensions/builtin/terminal/rpc-monitor-source.ts`: passes the remote source, the restored checkpoint and an `ended` hook (settles with reason `exit`) to the watch; a remote open that rejects leaves no record behind.
- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/monitor-rpc.ts`: a remote open the source refuses answers the call as an error naming the reason.
- `packages/coding-agent/src/core/extensions/builtin/terminal/terminal-manifest-model.ts`, `terminal-manifest-parse.ts`: the rpc checkpoint's optional `remote` block, parsed strictly.

### Why

- oh-my-openagent#12719: a session on a daemon-only host can be driven over the relay, but nothing woke the calling agent when it finished. `monitor` rpc is the one wake surface, so a remote session is one more target, served by the omo extension that owns the relay; senpi itself knows no relay.

### Why an extension could not handle it

- The target grammar, the watch, its checkpoint and its restore live in this builtin; an extension can supply the source but not the monitor branch that renders and persists it.

### Expected merge conflict zones

- LOW: `parseRpcTarget`, `RpcMonitorWatch.start`/`checkpoint`/`diffSince`/`stop`, `RpcMonitorSource.register`/`settle`, `createRpcMonitor`, the rpc checkpoint type and its parse.

## 2026-11-03 - Full terminal section for the Opus and Fable presets (senpi#5665)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/prompt.ts`: `buildTerminalPromptSection` renders the pre-#5342 section for `sharedSections: "full"`.
- `packages/coding-agent/src/core/extensions/builtin/terminal/extension.ts`: passes `activeSharedSections(ctx)`.
- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/bash.ts`: the PTY bash tool's pre-#5342 guideline as `fullPromptGuidelines`.

### Why

- A beta tester reported that Opus 5.5 got slower and less capable after the senpi#5335 diet (#5342) shipped. Q's order: revert the diet only for the Fable and Opus presets; every other model keeps it.

### Why an extension could not handle it

- The text lives in builtin prompt generators, builtin tool definitions, and builtin extension prompt hooks, and the preset that selects the wording is a builtin extension.

### Expected merge conflict zones

- LOW: the terminal section builder and its before_agent_start hook.

## 2026-11-01 - System prompt diet, shared modules (senpi#5335)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/prompt.ts`: `## Persistent terminal sessions` is rewritten shorter and now owns the bash timeout facts (kill deadline, default timeout, foreground auto-detach window) from the removed timeout policy section; every monitor branch keeps its own call shape, the git-fetch baseline recipe example is dropped, and `TerminalPromptOptions` gains `foregroundWindowSeconds` / `defaultTimeoutSeconds`.
- `packages/coding-agent/src/core/extensions/builtin/terminal/extension.ts`: passes the resolved foreground window and default timeout to the section.
- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/bash.ts`: the PI_* guideline reads "PI_* environment variables carry the current model and session details."
- Terse pass: `packages/coding-agent/src/core/extensions/builtin/terminal/prompt.ts` and the PI_* guideline in `packages/coding-agent/src/core/extensions/builtin/terminal/tools/bash.ts` render the terse wording with every call shape unchanged.

### Why

- senpi#5335: the section was the largest prose block and repeated the monitor schema; the timeout policy section restated two of its facts.

### Why an extension could not handle it

- This extension owns the terminal prompt section.

### Expected merge conflict zones

- LOW: `buildTerminalPromptSection` body and its `before_agent_start` call.

## 2026-10-29 - Terminal examples match monitor validation and bash capabilities (senpi#4792)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/prompt.ts`: include the required RPC monitor description; select long-job advice for PTY or native bash. Assembled-prompt tests parse every monitor call shape and exercise the monitor tool's schema and runtime argument validation.

### Why

- `packages/coding-agent/src/core/extensions/builtin/terminal/prompt.ts`: the RPC example omitted a required argument, and native-bash sessions were told to use the PTY-only `run_in_background` parameter.

### Why an extension could not handle it

- `packages/coding-agent/src/core/extensions/builtin/terminal/prompt.ts`: this builtin owns the terminal prompt and already receives the active bash capability.

### Expected merge conflict zones

- LOW: command deadline guidance and the RPC call shape in `packages/coding-agent/src/core/extensions/builtin/terminal/prompt.ts`.

## 2026-10-29 - Give monitor guidance one system-prompt owner (senpi#4767)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/monitor.ts`: stop emitting a second set of monitor guidelines through tool metadata.
- `packages/coding-agent/src/core/extensions/builtin/terminal/prompt.ts`: retain the restart example and every command, timeout, path and RPC branch in the canonical terminal section, including the unique wait-routing and stream-filter advice.
- `packages/coding-agent/src/core/extensions/builtin/terminal/extension.ts`: retain monitor guidance when native bash replaces PTY bash, omitting only the unavailable PTY-bash instructions.

### Why

- Tool Guidelines and the terminal companion section repeated the same recipes in every assembled prompt. Direct and eval-only sessions need one reachable call shape per branch, not two independently maintained copies.

### Why an extension could not handle it

- This builtin owns both the monitor tool metadata and the terminal prompt contribution; deduplication belongs at those producers rather than in a downstream string filter.

### Expected merge conflict zones

- LOW: monitor tool metadata, terminal prompt text and the terminal before-agent-start handler.

## 2026-10-28 - Deferred terminal callbacks retire with their context (senpi#4711)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/context-lifetime.ts`: share the existing stale-context classifier at deferred callback boundaries; unrelated errors are rethrown unchanged.
- `packages/coding-agent/src/core/extensions/builtin/terminal/monitor-notify.ts`: dispose the queue when a scheduled flush or an incoming monitor event reads a retired context, without re-arming its timer.
- `packages/coding-agent/src/core/extensions/builtin/terminal/notify.ts`: retire completion delivery when its captured context retires.
- `packages/coding-agent/src/core/extensions/builtin/terminal/extension-state.ts`: stop stale monitor-end cleanup callbacks and skip widget attachment to a retired session.
- `packages/coding-agent/src/core/extensions/builtin/terminal/restore-session.ts`: retire digest delivery, detached acquisition/restoration, and lease-keeper UI callbacks; retain acquired lease identity for shutdown.
- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/monitor-rpc.ts`: capture the session key at registration so RPC record and lost-host checkpoint callbacks keep persisting through the current writer after reload, without reading the retired tool context.
- Deterministic regressions cover timers, callbacks, promise continuations, disposal, and unrelated error identity.

### Why

- A pending terminal callback can outlive session replacement or reload. Guarded context getters then throw `StaleExtensionContextError`, which must retire the callback rather than escape an asynchronous boundary.

### Why an extension could not handle it

- These callbacks and their retained contexts belong to the terminal builtin itself, just like its already-guarded footer ticker.

### Expected merge conflict zones

- LOW: terminal notification scheduling, bundle sinks, and persistence callback boundaries; no extension API or runner behavior changes.

## 2026-10-29 - Background sessions are re-tapped when job widgets come back (job widgets P4b)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/job-widget-tap.ts`: each background session is kept as an offer for its life. When a reload turns the session's job widgets off, every tap is dropped (its output listener stops and nothing fills an undrained tap); when they come back on, each offer still running and not typed into is tapped again with its output so far. Exit and eviction behave as before.

### Why

- Sessions tapped while widgets were turned off by a reload kept a dead handle and a growing tap, and were never offered again when widgets came back on.

### Why an extension could not handle it

- The terminal owns its background sessions; it reaches job widgets only through the session registry.

### Expected merge conflict zones

- LOW: `tapBackgroundSession` / `untapBackgroundSession` in `terminal/job-widget-tap.ts`.

## 2026-10-29 - bash_output leads with the job's widget line (job widgets P4)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/bash-output.ts`: when the session being read has a live or finished job widget, the result's `details.jobWidget` carries that widget entry as of the read (already redacted by the job-widgets engine). The text the model reads is unchanged.
- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/render.ts`: `renderBashOutputResult` draws that entry as one line (title, headline, spark; no id, the call row names the job) above the output, through `formatJobWidgetLine` and the theme passed to the renderer.

### Why

- A peek at a long job's output reads better with the numbers it has produced so far; the summary is taken at read time so a replayed transcript shows what that read saw.

### Why an extension could not handle it

- The terminal owns the `bash_output` tool and its renderer.

### Expected merge conflict zones

- LOW: the `details` built in `createBashOutputTool`'s `execute`, and `BashOutputResultComponent` in `tools/render.ts`.

## 2026-10-28 - Background sessions feed job widgets (job widgets P3)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/job-widget-tap.ts` (new): `tapBackgroundSession` offers a background session to the session's job widgets through `registerJobWidgetSource`: its decoded output (the retained output first, so an auto-detached command keeps what it printed in its window) feeds a text tap, its exit settles the widget, and its runtime's disposal (eviction or teardown) forgets it. `untapBackgroundSession` withdraws a session someone typed into. When the session has no widgets nothing is tapped.
- `packages/coding-agent/src/core/extensions/builtin/terminal/extension-state.ts`: `onBackgroundStart` taps the session when its runtime lives in this process (a tool child's sessions do not); new `onSessionInput` untaps it.
- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/context.ts`: `onBackgroundStart` takes an optional fourth `command` argument; new optional `onSessionInput(id)`.
- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/bash.ts`: both background starts (`run_in_background` and the auto-detach) pass `input.command`.
- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/bash-input.ts`: calls `onSessionInput` after input or keys were written.
- `packages/coding-agent/src/core/extensions/builtin/terminal/runtime-session.ts`: `onDispose(listener)`, called once when the wrapper is disposed.

### Why

- Background sessions are the main source of long jobs worth charting; a session driven through `bash_input` is interactive, not a metric stream, and monitor watchers never become background sessions.

### Why an extension could not handle it

- The terminal owns the sessions' runtimes and their start, input, exit and eviction; nothing outside it sees them.

### Expected merge conflict zones

- LOW: `buildToolContext` in `extension-state.ts`, the two `onBackgroundStart` calls in `tools/bash.ts`, and `dispose` in `runtime-session.ts`.

## 2026-10-27 - bash_input and bash_resize are search-exposed (senpi#4454)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/shared.ts`: `bash_input` and `bash_resize` are deferred to by-name activation through the tool search.
- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/bash-input.ts`: `bash_input` is search-exposed and activates on its first call.
- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/bash-resize.ts`: `bash_resize` is search-exposed and activates on its first call.

### Why

- Each deferred tool leaves the first request's tool list and system prompt, so every request carries fewer tool-schema tokens (senpi#4454).

### Why an extension could not handle it

- This builtin owns its tool registration.

### Expected merge conflict zones

- LOW: `packages/coding-agent/src/core/extensions/builtin/terminal/shared.ts`, `packages/coding-agent/src/core/extensions/builtin/terminal/tools/bash-input.ts`, `packages/coding-agent/src/core/extensions/builtin/terminal/tools/bash-resize.ts`.

## 2026-10-14 - Pulse the footer watching glyph while idling on monitors (senpi#3270)

### What changed

- `monitor-status.ts`: `formatMonitorStatus()` takes an optional `animate` flag; when set, the `watching` glyph pulses through a width-1 frame set (`◉◎○`) derived from the clock.
- `monitor-status-ticker.ts`: `tick()` now calls `formatMonitorStatus()` and re-reads the animate gate inside the stale-context `try` (#2549), so a stale context during formatting or gating is swallowed the same way as the status write. The pulse advances on the existing tick; no new timer.
- `extension.ts`: passes the animate gate (TUI mode, agent idle, `reducedMotion` off) to the ticker. `reducedMotion` is read once per session.

### Why

A long idle wait on monitors looked frozen; the pulse shows the session is alive.

### Why an extension could not handle it

The footer monitor status and its ticker are owned by this builtin.

### Expected merge conflict zones

`monitor-status-ticker.ts` `tick()` body; `formatMonitorStatus()` signature and glyph selection in `monitor-status.ts`.

## 2026-10-26 - Apply bash redaction before persistent terminal retention (senpi#4358)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/settings.ts`: resolve the bash output setting with a disabled default.
- `packages/coding-agent/src/core/extensions/builtin/terminal/extension.ts`: load settings from the active session's agent directory, including SDK and isolated CLI sessions.
- `packages/coding-agent/src/core/extensions/builtin/terminal/extension-state.ts`: expose the resolved setting to command launches.
- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/context.ts`: carry the optional output-redaction flag.
- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/spawn.ts`: pass the setting into each new runtime.
- `packages/coding-agent/src/core/extensions/builtin/terminal/manager.ts`: accept runtime options at creation.
- `packages/coding-agent/src/core/extensions/builtin/terminal/runtime-session.ts`: redact before screen feeds, retained buffers and observers, including the final token at process exit. Flush ordinary idle prompts and completed controls after 50 ms; withhold started credential shapes, including short Bearer values, until a delimiter or exit. Clear idle timers at exit and disposal.
- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/child-placement.ts`: forward the flag into terminal child jobs.

### Why

- Background notices, monitor overflow, screen reads and subsequent output peeks must consume the same sanitized stream as the initial bash result.

### Why an extension could not handle it

- This builtin owns the persistent terminal buffers and output observers, below external result hooks.

### Expected merge conflict zones

- Terminal runtime ingestion/exit, settings resolution and the session-start settings load in `packages/coding-agent/src/core/extensions/builtin/terminal/extension.ts`, and spawn/job option construction.

## 2026-10-25 - Name monitor wake items by their stable id (senpi#3864)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/extension-state.ts`: the `terminal-monitors` `wake_source_state` item ids use the stable `mon_` monitor id instead of the runtime session id; the legacy `terminal_monitor_state` payload is unchanged.

### Why

- Item ids feed the lifecycle custody signature, so runtime id churn on an unchanged monitor set republished the obligation.

### Why an extension could not handle it

- The terminal extension is the producer of this wake source; the id it emits is the fix.

### Expected merge conflict zones

- LOW: `extension-state.ts` `onMonitorState` wake-source emission.

## 2026-10-24 - RPC monitors authenticate public POSIX hosts before subscribing (senpi#3815)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/rpc-monitor-observer.ts`: the public POSIX dial runs the challenge-response before `subscribe_sessions` (still marked observing) and accepts a `keyRoot`. Raw-secret TUI and Windows endpoints keep their handshake.

### Why

- `packages/coding-agent/src/core/extensions/builtin/terminal/rpc-monitor-observer.ts`: an observing connection must also prove the endpoint key once the host enforces authentication, without counting as an attachment.

### Why an extension could not handle it

- `packages/coding-agent/src/core/extensions/builtin/terminal/rpc-monitor-observer.ts`: this is the terminal extension's own transport bootstrap.

### Expected merge conflict zones

- LOW: imports and the connect/subscribe setup in `packages/coding-agent/src/core/extensions/builtin/terminal/rpc-monitor-observer.ts`.

## 2026-10-18 - Monitor deadline docs, accurate & / nohup guidance, and a killed-at-deadline summary (senpi#3611)

### What changed

- `tools/bash.ts` (`run_in_background` description), `prompt.ts`, and the bun-1-4 skill: state what the code does — a plain `&` job dies with the call's PTY hangup (native backend; the pipe fallback never hangups); `nohup` racily escapes that hangup (a child can still die when the call returns before nohup takes effect) and survives as an untracked orphan (no `bash_id`, no captured log) that the call's timeout group-kill still removes, while `setsid` leaves the process group entirely and survives even that kill (reviewer probe: after `kill(-pgid, SIGKILL)` the setsid child stayed alive, the nohup child died); a non-persistent command watch's `timeout_ms` kills the watched command on both backends (native `session_threads.rs` group kill, pipe `terminateChildTree`).
- `tools/monitor.ts`: the guidelines list gains the watcher-with-a-deadline line — `timeout_ms` KILLS the watched command of a non-persistent watch, so long jobs belong in `run_in_background` and are only watched from there.
- `command-monitor-source.ts` `#settle`: a timed-out command watch now summarizes as `watcher killed at deadline (timed_out)`; the exit code is deliberately omitted in this branch (a killed child's code is noise).
- `rpc-monitor-source.ts`: the deadline summary stays `watcher timed_out` (an RPC watch kills nothing) and both its sites share `RPC_WATCHER_TIMED_OUT_SUMMARY`, so the ended-reason classifier can never drift from the settle string.
- `test/suite/terminal-monitor.test.ts`: the timed-watch test asserts the machine-read ended reason `timeout` through `MonitorRegistry`'s `onEnded` instead of pinning summary prose, plus the structural no-exit-code-suffix guard.
- `test/suite/terminal-bash-foreground-exit.test.ts` (new): proves the other side of the contract — a readiness-gated `nohup` job SURVIVES a normal foreground return (nothing signals the group on a normal exit; only the deadline path ever kills), with finally-block cleanup.

### Why

Both behaviors strand or destroy long jobs agents believed they had started, and the old `watcher timed_out` read as an observation rather than the kill it is on the command branch (senpi#3611, reported via KakaoTalk). Verified by real runs under the bash tool: with the child ready before the shell exits, a `nohup sleep` survives a normal foreground return (reparented to init) while the plain `&` sleep dies at PTY hangup — though an IMMEDIATE return can kill the nohup child too, the hangup racing nohup's SIGHUP-ignore (5/5 dead in the reviewer's probe); inside a call that hits its timeout the nohup job dies with the group kill on both backends.

### Why an extension could not handle it

- The tool descriptions, the prompt section, the monitor summaries and the ended-reason classifier are this builtin's own registered contract; an external extension cannot re-describe another extension's tools or re-word its emitted summaries.

### Expected merge conflict zones

- LOW: this tracker's top, the `tools/monitor.ts` guidelines list, the first bullet of the prompt section, and `rpc-monitor-source.ts` around the deadline settle.

## 2026-10-21 - Persistent command monitors are paced instead of muted after 200 lines (senpi#3889)

### What changed

- `command-monitor-source.ts` / `shared.ts`: the rolling fire budget no longer mutes a watch. `DEFAULT_DURABLE_MONITOR_FIRE_BUDGET` and `FIRE_BUDGET_AUTO_MUTE_SUMMARY` are removed; the persisted `fireWindow` is still counted and written (a statistic, and older readers keep parsing). A durable command watch instead carries a runaway guard: more than `monitorRunawayLinesPerMinute` matched lines in each of `monitorRunawayMinutes` consecutive minutes pauses it with one summary starting `paused: runaway output` (`RUNAWAY_PAUSE_SUMMARY_PREFIX`) that names the rearm call. A quiet or skipped minute resets the run; resume clears it.
- `monitor-notify.ts`: per-monitor wake pacing. A paced monitor (`wakesPerHour` dep) spends one token per wake from a bucket of `wakesPerHour` tokens refilled at `wakesPerHour` an hour; with no token its lines keep batching and the flush is scheduled for the next token. The batch caps (`maxLinesPerInjection`, `maxCharsPerInjection`) now apply per monitor, so a paced monitor holding lines cannot push another monitor's lines into overflow, and once a monitor overflows its later lines overflow too (inline lines stay first). Overflow lines go to the `spillOverflow` dep in chunks of 256, and the wake says `[N more lines in <path>]`; without a path it keeps the `peek bash_output` notice. The session-global wake budget is unchanged; the runaway summary, like the old mute summary, does not reset its streak.
- Review fixes (same PR): a wake is filled within `maxCharsPerInjection`, measured from the real wrapper (reminder tags, pause notice, each monitor's actual overflow notice) rather than an assumed reserve (`monitor-wake-fit.ts`, new). Monitors with a summary go first, then queue order; a monitor that does not fit whole waits for the next wake; only an oversized first monitor sends a prefix and keeps the rest and its overflow queued. A shared wake is therefore never clipped. A session wake-budget pause pauses only the monitors in that wake and keeps every other monitor's queued lines and unwritten overflow. A paced monitor out of tokens arms its flush for its next token instead of every coalesce window. Pacing, overflow bookkeeping, wake rendering and telemetry details moved to `monitor-wake-pacing.ts`, `monitor-overflow.ts`, `monitor-notify-format.ts` and `monitor-notify-details.ts` (new). The overflow file reports a rotation (the wake then names `<path>.1` too), a failing file warns once per monitor (`extension.ts`), pacing state is dropped when a monitor's summary goes out, and files older than a durable watch's lifetime are swept at session start (`restore-session.ts`).
- `monitor-overflow-file.ts` (new): appends to `<terminal state dir>/overflow/<mon_id>.log` (0600, dir 0700), rotating to one `.1` copy at 4 MiB. It is outside `SENPI_MONITOR_STATE_DIR`, which is removed when a watch ends, while the agent may still read the overflow after the final wake.
- `monitor-registry.ts`: `setRunawayGuard(guard)` (settings change across a reload; the registry does not) and `wakePacing(id)` (persistent command watches only, with the watch's own override).
- `settings.ts` / `core/terminal-settings.ts`: `monitorWakesPerHour` (default 12, max 3600), `monitorRunawayLinesPerMinute` (default 120), `monitorRunawayMinutes` (default 5, max 1440).
- `tools/monitor-schema.ts` / `tools/monitor.ts`: `wakes_per_hour` (integer 1..3600) on persistent command monitors; rejected on any other watch. It is recorded in the manifest spec (`wakesPerHour`, optional, ignored by older readers), parsed strictly, and re-applied by `durable-command.ts` on restore.
- `extension.ts`: wires `wakesPerHour` (override or setting), `spillOverflow` and the runaway guard.

### Why

- 200 matched lines a day muted busy but healthy standing watches (chat bridges, CI feeds) mid-day, and every later line was dropped until a rearm. The cost the budget guarded against is wakes, and the notifier already coalesces lines into wakes, so pacing wakes bounds the cost (about 300 wakes a day per watch at the default) without losing a line, and only a sustained flood is paused, visibly.

### Why an extension could not handle it

- Monitor delivery and the registry are this builtin's own.

### Expected merge conflict zones

- MEDIUM: `monitor-notify.ts` `notifyEvent` / `#flush` / `#buildMessage`; `command-monitor-source.ts` `#consume`.
- LOW: `settings.ts` defaults, `monitor-schema.ts` properties, the manifest model/parse/writer command fields.

## 2026-10-18 - An unreadable holder start time is reported as unproven (senpi#3658)

### What changed

- `lease-file.ts`: `reclaimLockState` still returns `held` for a live pid whose start time cannot be read now, but marks it `unproven: true`. A readable start time is compared as before.

### Why

- An unreadable start time cannot tell the holder from a process wearing its reused pid. The session-holder reader (`core/session-holders.ts`) may then reclaim the record on positive evidence that the holder's host generation ended; without that evidence it stays held (#1609). Windows run: sisyphuslabs/omo-desktop-app#3157, https://github.com/sisyphuslabs/omo-desktop-app/actions/runs/39166325038.

### Why an extension could not handle it

- The lease primitives are this builtin's own.

### Expected merge conflict zones

- LOW: the tail of `reclaimLockState`.

## 2026-10-18 - Terminal launches can pass the tool child's execution barrier (senpi#3566 todo 9)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/extension.ts`: `bash`, `bash_output`, `bash_input`, `bash_resize` and `kill_bash` are registered with `placement: "child"` and a `childJob` (`tools/child-placement.ts`); `monitor` stays on the server. Under `--tool-runtime in-process` both are ignored.
- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/child-placement.ts` (new): the job each tool runs on the child; a child's session ids carry its generation (`bash_c<gen>_<n>`, via `TerminalManager`'s `idScope`), so `placement` sends a call naming a server session (a monitor's `bash_N`, `mon_*`, `watch_*`, `rpc_*`) to the server, a child id to the child, and `kill_bash` without an id to both; `result` reports a child id from an earlier generation `lost`; the bash job's `wake` hands the child's background start/exit to `onBackgroundStart`/`onBackgroundExit` and `childExited` ends the background sessions of an exited generation with a notice.
- `packages/coding-agent/src/core/extensions/builtin/terminal/manager.ts`: `TerminalManagerOptions.idScope`, passed to the pty `SessionRegistry`.
- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/context.ts`, `notify.ts`, `session-bundle.ts`, `extension-state.ts`, `tools/spawn.ts` (`describeExit`): a background exit is read through `TerminalExitView` (`exitResult` + `fullOutput()`), which a live session satisfies and which the server builds from the child's exit summary.
- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/spawn.ts`: a refused barrier release stops the session it had registered.
- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/context.ts`: optional `TerminalToolContext.launchBarrier` (`wrap` + `release`).
- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/spawn.ts`: `spawnCommandSession` starts the command through `launchBarrier.wrap` and awaits `launchBarrier.release` (the server records the started PTY session's group, then the go-line is written) before any stdin-transport command is written. Without a barrier - the in-process path - it spawns exactly as before.

### Why

On the session's tool child every launch must pass the execution barrier, PTY launches included; the terminal bodies run there unchanged, so the hook sits at their one spawn point.

### Why an extension could not handle it

The spawn point is inside the terminal extension's own tool bodies, which the tool child reuses.

### Expected merge conflict zones

- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/context.ts`: the end of `TerminalToolContext` and the new `TerminalLaunchBarrier`.
- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/spawn.ts`: the `manager.create` call and the lines after it.

## 2026-10-17 - Human-input command monitors (oh-my-openagent#10280)

### What changed

- `tools/monitor-schema.ts` / `tools/monitor.ts`: command monitors accept `human_input: true` for watches whose output lines are messages a person wrote (a chat or inbox bridge); the file and rpc branches refuse it.
- `command-monitor-source.ts` tags that watch's output lines `humanInput: true` (`monitor-types.ts`); restore notices and exit summaries stay untagged. `monitor-notify.ts` sets `humanInput: true` on the matching `details.monitors` entry, and the custom type plus `isHumanInputMonitorNotification` live in the shared `monitor-state-event.ts` seam the goal builtin reads.
- `terminal-manifest*.ts` / `durable-command.ts`: the flag persists on the manifest entry and a restored watch keeps it.

### Why

- Goal continuation must count a person's words as new input even when they arrive through a monitor, while machine status must not reset its no-progress guard. Only the agent that arms the watch knows which kind it is.

### Why an extension could not handle it

- The notification payload and the durable monitor record are owned by this builtin.

### Expected merge conflict zones

- LOW: the monitor schema, `#consume` in `command-monitor-source.ts`, `#monitorDetails` in `monitor-notify.ts`, the manifest field lists.

## 2026-10-13 - Session workers share the host process start instant (senpi#3255)

### What changed

- `process-identity.ts` accepts the host's process-start instant from session worker data. Other callers keep the existing load-time capture.

### Why

Bun worker uptime starts at isolate creation. A worker lease using that instant was removed by the host's admission recheck as a reused PID, leaving holder endpoint evidence undiscoverable.

### Why an extension could not handle it

The identity is needed when the runtime first publishes its lease.

### Expected merge conflict zones

`process-identity.ts` load-time start capture.

## 2026-10-12 - Retire Codex app-server compatibility (senpi#3167)

### What changed

Import the unchanged shared process identity implementation from utils/process-identity.ts instead of the retired app-server tree.

- `packages/coding-agent/src/core/extensions/builtin/terminal/process-identity.ts`
- `packages/coding-agent/src/core/extensions/builtin/terminal/process-start-probe.ts`

### Why

The executable Codex compatibility layer is being removed. Shared Native runtime behavior and historical records must remain independent of that layer.

### Why an extension could not handle it

These host contracts, import paths and build or verification targets belong to the repository; an extension cannot retire them.

### Expected merge conflict zones

The listed paths, especially command dispatch, mode unions and process identity imports. Keep the supported runtime branches and the shared utility behavior.

## 2026-10-12 - An exited session keeps its final screen, not its screen model (senpi#3171)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/runtime-session.ts`: when the process exits, `TerminalRuntimeSession` flushes its `TerminalScreen`, keeps the final snapshot with an empty `scrollback`, then disposes the screen and drops the reference. `snapshot()` returns that final screen, `resizeScreen()` is a no-op, and output that arrives later still reaches the output buffer. `screenReleased()` resolves once the release has happened.
- Tests (`packages/coding-agent/test/suite/regressions/3171-exited-terminal-releases-screen.test.ts`): six real PTY sessions that each print 4,000 lines retain under 3 MB each after exit (12.5-16.8 MB each on main; 5.4 MB with #3170's flat replay history applied), and each keeps `row 4000` on its final visible screen (wrapped rows joined).

### Why

- The registry prunes an exited session only when a new one would exceed 32, so an agent session kept up to 31 exited terminals, each with a live xterm (10,000 lines of scrollback) and its replay history. After exit only the visible grid (`bash_output view:"screen"`) is read; output reads use the bounded buffer. On a task host this repeated per child session (senpi#2929).

### Why an extension could not handle it

- The screen model is private to the terminal builtin's runtime session.

### Expected merge conflict zones

- `runtime-session.ts` constructor, `ingest`, `snapshot`, `resizeScreen` and `dispose`.

## 2026-10-08 - Share process identity parsing with held-session admission (senpi#2951)

### What changed

- `process-start-probe.ts` uses the existing daemon process reader's shared start-time parser for ps and ISO output. Linux still reads procfs; Windows retains its 5 s per-pid probe.
- `process-identity.ts` keeps its public comparator and tolerance exports, forwarding them from the same shared leaf. The 3 s tolerance is unchanged.

### Why

- Held-session snapshot fallback and lease validation must interpret the same process start identity without separate parsers or tolerances.

### Why an extension could not handle it

- Lease identity validation runs before extension admission.

### Expected merge conflict zones

- `process-start-probe.ts` parsing and `process-identity.ts` comparator exports.

## 2026-10-02 - Monitor footer ticker retires on a stale context (senpi#2549)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/monitor-status-ticker.ts`: `tick()` catches the error a retired extension context throws (`isStaleExtensionContextError` from `../goal/stale-context.ts`), stops the ticker and returns `false`; `sync()` returns early on `false`, so a sync whose immediate render hits the retired context does not re-arm the interval. The next `sync()` with a live context re-arms it. Any other render error is rethrown unchanged.
- Tests (`packages/coding-agent/test/suite/regressions/2549-monitor-status-ticker-stale-context.test.ts`): the ticker retires on both retirement messages, re-arms on the next live sync, does not re-arm a sync whose first render is stale, and still throws a non-stale render error; through the real extension and a real `cat` monitor, a reload and a disposed new/fork session leave no throw and the next session renders and advances the watch.

### Why

- The render reads the extension's captured `state.ctx`, whose guarded `ui` getter throws once the session is retired. The throw ran inside the 1 s `setInterval` callback, where nothing catches it, so the process exited with an `uncaughtException` (senpi#2549). `session_shutdown` stops the ticker, but a session disposed without `session_shutdown` (app-server thread unload/delete, `modes/app-server/threads/registry.ts`) leaves it armed, and #1028 already established that shutdown ordering is not a guarantee for tickers.

### Why an extension could not handle it

- The ticker and its render closure are the terminal builtin's own footer wiring.

### Expected merge conflict zones

- `monitor-status-ticker.ts` `sync()`/`tick()`. Fork-only surface.

## 2026-09-30 - Persistent monitors: no per-session cap by default (senpi#2420)

### What changed

- `settings.ts` / `core/terminal-settings.ts`: new `terminal.maxDurableMonitors` setting, a positive integer or `"unlimited"` (the default). Zero, negative, non-numeric and unknown string values resolve to `"unlimited"`; a fractional number is truncated like the other integer settings.
- `tools/monitor-manifest-binding.ts`: `durableAdmissionError` reads the resolved setting through the new optional `TerminalToolContext.maxDurableMonitors` (wired in `extension-state.ts`) instead of the removed `MAX_DURABLE_MONITORS = 5` constant in `shared.ts`. With no setting every durable create is admitted; with a number it refuses exactly as before (before any spawn or registration), and the message names the limit and the setting.
- `prompt.ts` and `tools/monitor-schema.ts`: the model-visible text no longer claims a cap of 5; it states the default (no cap) and names the setting.
- Unchanged: the 7-day absolute expiry (`DURABLE_MONITOR_EXPIRY_MS`), the restart re-run/rescan, the restart-report line, and the per-monitor wake and fire budgets.

- Tests (`packages/coding-agent/test/suite/terminal-durable-admission.test.ts`): 12 persistent monitors are admitted with no setting; with `maxDurableMonitors: 3` the 4th is refused with no spawn and no registration; `"unlimited"`, an unknown string, zero and a negative number all behave as no cap. The ephemeral-exclusion and queued-before-bind tests now run against a configured cap of 3.

### Why

- Long-running orchestration sessions need more standing watches than 5 (CI settles, base-branch moves, release checks, reminders), and the fixed cap forced them to kill one watch to arm another. The owner wants no cap by default, with an opt-in limit for anyone who wants one.

### Why an extension could not handle it

- The cap lives inside the builtin terminal extension's own admission path (`tools/monitor-manifest-binding.ts`), which runs before any spawn or registration; another extension cannot widen or replace that check.

### Expected merge conflict zones

- `settings.ts` (`ResolvedTerminalSettings` and the resolver), `tools/context.ts`, `extension-state.ts` (tool-context getters), and the persistent-monitor paragraph in `prompt.ts`. Fork-only surfaces.

## 2026-09-24 - Monitor resume durability: identity leases, grace-window restores, one digest (senpi#2108)

### What changed

Ownership (who may restore a session):

- `manifest-lease.ts`: the lease record is v2, `{v: 2, token, pid, startedAtMs, bootAtMs, processStartedAtMs, acquiredAtMs}`. `startedAtMs` duplicates `acquiredAtMs` so a v1 reader still parses the file instead of reclaiming it. A found lease is classified `self`, `dead`, `reused` (pid alive but its OS start instant differs from the recorded one, so the pid was reused and the lease is reclaimed) or `live-foreign`. A boot mismatch alone never reclaims an alive pid. Same pid is `live-foreign` only when the lease token belongs to a generation of this process that is still running; tokens are retired the moment a shutdown starts, so an in-process `/resume` re-enters its own lease. Release compares the token, so a stale release is a no-op.
- `lease-keeper.ts`: a generation that lost to a live foreign holder polls every 10 s with `stat` and `kill(pid, 0)` only, re-runs the acquire when the holder's file or pid is gone, and hands over exactly once. A `stop()` that lands while that acquire is in flight releases the lease it got, and shutdown awaits the keeper's tick before releasing.
- `lease-file.ts`: on a filesystem with hard links a lease is never visible half-written: it is written to a private temp file and published with `link` (exclusive) or `rename` (replace). Every removal of a lease, by an acquire or by the GC, is a reclaim under an exclusive `<lease>.lock` that removes the file only while it still holds exactly the record that was judged stale, so a fresh lease another process published meanwhile is never deleted. A reclaim lock records its holder's pid, boot and start instant (checked the same way for this process's own pid) and is broken only when that process is gone or its pid was reused, and only if it still holds what was judged stale; a lock that cannot be parsed is abandoned after 30 s. An acquire that finds a reclaim in progress waits on that live reclaimer, never on the stale record. If an acquire still cannot settle (the lease kept changing), the session waits on the keeper instead of staying undecided. Residual limits, both needing a reclaim lock left by a crash (kill -9 inside a few file operations) first: breaking that lock can race another reclaimer inside sub-millisecond windows and, in the worst interleaving, end with two lease owners; and a lock put back after such a race can belong to a process that already finished, so it counts as held (blocking reclaim of a dead lease) until that process exits. Neither is reachable without a crash-left lock. The GC applies the same rules to locks and removes temp files abandoned for more than 30 s. A v1 lease (no `processStartedAtMs`) is a reuse only when the pid's process started after the lease was taken.
- `process-identity.ts`: boot instant from `os.uptime`, own start from `process.uptime` floored to the second like `ps` and captured once at load (a Linux suspend stops that clock), and the tolerances (boot 120 s, process start 3 s). `process-start-probe.ts` reads a foreign pid's start instant cold (procfs, one `ps`, or one PowerShell query).
- `terminal-state-gc.ts`: a bounded background sweep (at most 500 entries) of the shared terminal state dir unlinks dead and reused leases and empty manifests; unparseable leases go through the same reclaim; unparseable manifests and the current session's files are kept.

What the manifest records:

- `terminal-manifest-model.ts`: monitors and background sessions gain an optional `runtime` `{pid, processGroupId?, startedAtMs, bootAtMs, argv}` and ephemeral monitors an optional absolute `deadlineMs`. Both are optional and unknown keys are ignored on read, so `TERMINAL_MANIFEST_VERSION` stays 1 in both directions. A malformed runtime record fails closed like every other field.
- `runtime-session.ts` exposes `identity()` from the PTY child's pid and process group. `packages/pty` and `crates/senpi-pty` expose `pid`/`processGroupId` on session handles (additive napi getters, ABI sentinel unchanged; the darwin-arm64 prebuild was rebuilt).
- `terminal-manifest-parse.ts`: the strict fail-closed parse, moved verbatim out of `restore.ts`.
- Persistence is lazy: no lease and no manifest until the first durable registration or an existing manifest to restore. An empty manifest is unlinked instead of written. Print and JSON one-shot modes persist nothing (`monitor-state-dir.ts` returns no dir for them). A reload generation seeds its writer from disk (SF-2), so the first post-reload transition keeps the pre-reload entries.

What a watched command sees (`tools/monitor.ts`, `tools/kill-bash.ts`, `monitor-state-dir.ts`):

- `SENPI_MONITOR_ID` on every command watch. `SENPI_MONITOR_STATE_DIR` only on a persistent one: `<sessionDir>/extensions/terminal/state/<mon_id>/`, removed by `kill_bash`, kept when the process dies so the restore can hand it back. A restore re-spawn adds `SENPI_MONITOR_RESTORED=1` and `SENPI_MONITOR_DOWNTIME_MS`, an upper bound.
- `prompt.ts`: the restore-aware base-HEAD baseline pattern (baseline file in the state dir, `git fetch -q || true` before comparing) taught inside the 3435-byte section ceiling.

How entries come back:

- `restore.ts` classifies every entry up front, runs the handlers concurrently and returns a result per monitor (outcome, reason, orphan handling), each background session as running (pid, confirmed by boot, start instant and argv on every platform) or exited, and a downtime upper bound: now minus the newest of the manifest's last transition and the last transcript entry before this process started (`session-activity.ts`). An ephemeral watch with time left is re-spawned with only that time; one past its deadline is lost with that reason.
- `orphan-reaper.ts`: before a re-spawn, a crash-orphaned watcher is killed (process group, SIGTERM then SIGKILL) only when confirmed: alive on the same boot, start within 2 s of the recorded instant, and a content marker (`SENPI_MONITOR_ID=<id>` in `/proc/<pid>/environ` on Linux, argv elsewhere). Anything unverifiable is left running and reported. win32 never kills.
- `durable-command.ts`: the re-spawn waits `RESTORE_GRACE_MS` (2000 ms). A non-zero exit inside the window is `lost` with `exited <code> in <ms>ms: <first output line, sanitized, capped>`; a zero exit is the new outcome `completed`; a survivor is `restored` and gets one injected line through `registry.emitLine`, `restored after up to <d> offline; the command started fresh`, which isn't a budget hit.
- After every decided restore the manifest is rewritten to the truth (removed when nothing survived): a re-spawned watch's new `runtime` is recorded, so a second crash finds and stops that process instead of starting another copy, and a lost, expired or completed watch is dropped so it is never re-run. A restore that throws still decides (a `corrupt` digest) and keeps the lease bound for shutdown.
- A persistent watch's state dir is removed whenever it ends for good: `kill_bash`, its command exiting, its expiry, or a restore that reports it lost, expired or completed. Only a shutdown or reload (the watch is suspended, not ended) keeps it.
- `durable-file.ts` / `monitor-registry.ts`: a persistent file watch has no live deadline (SF-1); a live ephemeral file entry is re-registered with its remaining time.

How the session learns about it:

- `restore-digest.ts`: ONE custom message per generation, type `senpi-terminal:restore-digest`, `display: true`, content starting `Terminal state after restart`, details `{generation, outcome: decided|deferred|corrupt, downtimeMs, downtimeIsUpperBound, holder?, actionable, monitors, backgroundSessions}`, rendered through `registerMessageRenderer`. A slot keeps it pending until a model is bound and delivers exactly one decided digest. Actionable (lost, orphan, running background) goes as a `followUp` with `triggerTurn`; the rest ride the `nextTurn`. `terminal.notify: off` keeps it a user notice. No RPC event was added.
- `restore-session.ts` and `extension-state.ts`: `session_start` takes the lease, restores on a detached promise and fills the slot. A live foreign holder shows `monitors held by pid N` in the footer, leaves a deferred note, and starts the keeper, whose takeover runs the same restore once. The digest flushes on decision, `model_select` and real input. Shutdown stops the keeper, awaits an in-flight restore, suspends and flushes the manifest, and releases the lease by token.

### Why

A pid alone proved nothing: a reused pid looked like a live holder, a same-pid `/resume` saw itself as foreign, and a crashed process left its watcher running while the restore spawned a second one. A heartbeat wouldn't have fixed it: it needs a timer in every session and still can't tell a stalled holder from a dead one, while boot instant plus process start instant identifies the holder without any writer. Counting a re-spawn as restored before it ran hid missing scripts, and a restore with no model bound dropped its digest.

### Why an extension could not handle it

The lease, manifest, restore handlers and the PTY child identity are this builtin's own state and its spawn path; the pid getters needed the native binding.

### Expected merge conflict zones

`extension.ts` lifecycle hooks (`session_start`, `model_select`, shutdown), `tools/monitor.ts` create path and env, `restore.ts` return shape, `terminal-manifest-model.ts` types, `packages/pty` session handle types.

## 2026-09-23 — PTY bash truncation markers are model-only text parts (senpi#2063)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/output-format.ts`: `formatTerminalToolOutput` also returns the kept output (`body`) and the truncation `marker` separately; `text` is unchanged. New `splitModelOnlyNotices(text, notices)` turns line-delimited notices into `audience: "model"` parts whose "\n"-join is byte-identical to `text`.
- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/context.ts`: `TerminalToolResult.content` is `TextContent[]`; new `noticedResult`.
- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/bash.ts`: the final foreground result emits the `[Showing lines A-B of N; earlier output dropped]` marker as a model-only part; streaming progress updates (display-only) use the body without the marker.
- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/bash-output.ts`: the `[N earlier chars dropped]` notice and the truncation marker are model-only parts.
- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/render.ts`: the bash_output/monitor result renderer joins visible text parts and skips model-only parts.

### Why

#2062 made built-in tool notices model-only, but the live `bash` tool is this PTY builtin, whose formatter appended its own marker to the body, so every truncated bash card still showed `earlier output dropped` in the TUI and desktop. A scripted run against the published 2026.9.23-4 bundle showed the marker; after this change it is gone while the model's tool messages stay byte-identical (26,875 bytes, same content).

### Why an extension could not handle it

This is the terminal builtin's own result shape; the notice has to be split where the result is built.

### Expected merge conflict zones

`tools/bash.ts` near the final `textResult`/`noticedResult` return and the progress emitter; `tools/bash-output.ts` read-delta return; `tools/render.ts` `setResult`.

## 2026-09-21 - Stop parked-session file polling (#1902)

### What changed

- `extension.ts` consumes retained-session parked/resumed events.
- `monitor-registry.ts` pauses file-watch loops while parked, including watches registered by a detached turn, and resumes only watches not independently muted.

### Why

- The last socket disconnect did not stop the 250ms file-watch polls. Parking must not be persisted as a user mute or reset a monitor's wake budget.

### Why an extension could not handle it

- This builtin owns the live monitor registry and its polling loops.

### Expected merge conflict zones

- Terminal lifecycle subscriptions and monitor registration/check/resume paths.

## 2026-09-17 - Load pi-pty on the first terminal session (senpi#1781)

### What changed

- New `pty.lazy.ts` owns the single deferred `import("@earendil-works/pi-pty")`; `manager.ts` and `runtime-session.ts` keep type-only pi-pty imports.
- `TerminalManager.create` awaits `loadPty()` before constructing the session registry and the runtime session; the constructor no longer builds a registry, and the synchronous get/list/stop/teardown/reserve paths treat an unloaded registry as empty.
- `SessionRegistryCapacityError` is re-exported as a type; `isCapacityError` matches `instanceof` against the loaded class and falls back to the error name before pi-pty has loaded.
- `runtime-session.ts` top-level-awaits `loadPty()` so its synchronous constructor still works, and `manager.ts` dynamic-imports it so that await never joins the engine startup graph.

### Why

- pi-pty's `dist/screen.js` imports `@xterm/headless` at module evaluation, whose initialization spent about 458ms in `RegExp.prototype.test` on every CLI boot even when no terminal session was ever created.

### Why an extension could not handle it

- The terminal builtin is the in-tree owner of the PTY session graph; an outside extension cannot change its static imports.

### Expected merge conflict zones

- MEDIUM: the `manager.ts` constructor, `create`, `isCapacityError` and the capacity-error re-export.
- LOW: `runtime-session.ts` constructor imports.

## 2026-09-15 - Monitor bounds: paused watch zero-poll, capped line buffer (#1698)

### What changed

- `monitor-registry.ts` delegates to three extracted units: `monitor-line-buffer.ts` (tail capped at 64KiB), `monitor-file-watch.ts` (poll timer cleared while paused, immediate check on resume), and `monitor-file-digest.ts` (the sampled SHA-256 digest, moved unchanged).
- A paused file monitor now does zero stat/digest work (its 250ms timer is cleared, not just ignored); resume runs one immediate check, preserving the deferred-fire semantics for changes made during the pause.

### Why

- A paused monitor still polled and digested its file every 250ms, and a newline-less output stream grew the session monitor's retained line tail without bound — both measured as idle-session CPU and memory growth.

### Why an extension could not handle it

- The poll scheduling and line buffering are internal to the monitor registry; extensions see only the public pause/resume API.

### Expected merge conflict zones

- LOW: `monitor-registry.ts` record fields (`poll` -> `watch`, `lineBuffer` string -> `MonitorLineBuffer`), pause/resume bodies, `#consume`. Public API and event payloads unchanged.

# terminal builtin extension — fork surface

## Replacement bash preserves declared eval exposure (2026-09-14, #1678)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/bash.ts` declares `exposure: "eval"` on the PTY-backed bash replacement, matching the core bash definition.

### Why

- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/bash.ts` replaces the core definition in normal SDK/CLI sessions. Without its own declaration, removing bash from the fixed eval-only set unintentionally exposes the replacement directly to the model.

### Why an extension could not handle it

- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/bash.ts` owns this builtin replacement's definition. The declaration belongs on that definition, not in another name-based policy exception.

### Expected merge conflict zones

- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/bash.ts`: the definition returned by createPtyBashTool. Spawn, path and process handling are unchanged.

## Foreground git commands stay non-interactive (2026-09-08)

### What changed

- `shared.ts`: `FOREGROUND_ENV_OVERRIDES` gains two keys. `GIT_EDITOR: "true"` makes git spawn `/usr/bin/true` as the editor for foreground one-shot commands — git treats a zero-exit editor as accepted, so a `git commit` without `-m` aborts with `Aborting commit due to empty commit message` and a `git rebase -i` takes the todo list as-is instead of parking the captured PTY inside nvim on COMMIT_EDITMSG. `GIT_TERMINAL_PROMPT: "0"` makes git fail fast on credential prompts (exit 128, `could not read Username`) — the same opt-out `package-manager.ts` uses for its own git calls. Background PTY sessions still spawn with only `sessionEnvOverrides` (`runBackground` in `tools/bash.ts`), so interactive git in a background session keeps the user's real settings.

### Why

- Child agents and foreground one-shot commands run with a captured PTY: when git opens an editor or asks for credentials on that terminal nobody can type, and the tool blocks until the timeout kills the command. The existing foreground overrides already removed color/pager interactivity; the editor and credential prompts were the two remaining terminal-input paths.

### Why an extension could not handle it

- The overrides are injected by this builtin's own `runForeground` spawn path from its shared constants; an outside extension cannot alter the environment of a PTY the terminal manager spawns.

### Expected merge conflict zones

- LOW: the `FOREGROUND_ENV_OVERRIDES` constant and its doc comment in `shared.ts`, plus the foreground/background env assertions in `test/terminal-bash-tool-output.test.ts`.

## File monitors resolve parent identity without realpath and gate `fs.watch` behind a bounded open (2026-09-07)

### What changed

- `monitor-registry.ts`: the five `fs.promises.realpath` calls (approved parent at registration, target identity after open, activation parent before `watch`, and both re-checks in `#checkFileImpl`) now use `realpathWithoutOpen` from `src/utils/paths.ts` — the lstat/readlink walker the permission parser uses for the approved parent, so both sides compute the same string by construction.
- Immediately before the synchronous `fs.watch(parent)`, registration awaits `probeDirectoryOpenable(parent)` (`src/utils/fs-watch.ts`: `opendir` + one `read` + `close`) through `#registrationAwait`, so a directory whose open never returns fails the registration at `timeoutMs` instead of blocking the host main thread inside `watch()`.
- The watch target goes through `canonicalWatchPath` (`src/utils/fs-watch.ts`), which resolves `realpathSync.native` on Windows only; that keeps the issue #1229 guarantee (libuv aborts on a non-canonical 8.3 directory watch) without touching realpath on POSIX.

### Why

- Bun implements every `fs.realpath*` by `open(2)`-ing each directory. On a macOS host whose autofs automounter is wedged, `realpath("/home")` never returns: on the permission parser's main-thread call that froze the TUI (#1416 follow-up), and in the registry it parked a pool thread until the deadline. With the parser no longer opening anything, the registry had to switch too — Bun's realpath canonicalises case, the walker preserves it, and the TOCTOU checks compare the two strings for equality.
- Removing realpath from the registry would otherwise have let a wedged parent reach `fs.watch`, which opens the directory synchronously on the main thread; the bounded `opendir` probe restores the deadline that the async realpath used to provide.

### Why an extension could not handle it

- The registry and the permission parser are both fork builtins; the approved-parent handshake between them is internal.

### Expected merge conflict zones

- `monitor-registry.ts` imports, `registerFile` (parent identity, target identity, activation + `watch`), `#checkFileImpl` re-checks.
- `src/utils/fs-watch.ts` (`canonicalWatchPath`, `probeDirectoryOpenable`; `watchWithErrorHandler` now delegates its win32 canonicalisation).
- `test/suite/terminal-monitor-parent-resolution.test.ts` (new: registration with realpath rejecting, deadline on a non-openable parent, parser/registry symlink agreement, swapped-parent rejection).

## `persistent` reads as the standing-watch switch (2026-09-04)

### What changed

- `tools/monitor.ts`: the `persistent` parameter description now states the whole durable contract in one breath — no deadline, survives a session restart (the command re-run once, the file rescanned with any detached change reported), expires 7 days after creation, at most 5 per session, stop one with `kill_bash`. `timeout_ms` says "ignored when persistent" instead of naming "persistent monitors" again, and the tool's top-level description was compressed to the branch contract (`command` XOR `path`, what each injects, `create` firing only on appearance, `filter` rejected on the path branch, `bash_id` returned immediately) — the dedup, restart and one-shot-gate teaching it duplicated already lives in `prompt.ts`. No new parameter and no new action value.
- `prompt.ts`: the path-branch call shape gains `persistent?`, the false "takes no `persistent`" clause is gone, and one added sentence teaches the standing watch: `persistent: true`, no deadline, survives a restart, 7-day expiry, capped at 5, accounted for in the one restart-report line on session start.
- Docs brought in line: `docs/terminal-tools.md` gains a "Standing watches" section (stable `mon_` id, per-class restore behavior, the one restore sentence with its real clause shapes, the 5/7-day caps, foreign-live-process case) and three anti-pattern rows; `AGENTS.md` documents the five durability modules and the four invariants (`persistent` = durable, ONE digest per restart, transition-only writes, runtime-id-only pause/resume/rearm).

### Measured prompt budget

- `monitor.ts` `description:` literals: **1630 → 1342 bytes** (ceiling 1476; P2/P3 had breached it by 154 while adding durability wording).
- `buildTerminalPromptSection({ evalOnly: false })`: **2523 → 2839 bytes** (ceiling 3435). The tool surface paid for its own rewording; the prompt grew only by the one standing-watch sentence.

### Fixed false doc claims

- Both `prompt.ts` and `docs/terminal-tools.md` claimed the native file branch takes no `persistent`. That has been wrong since the `checkpointed-file` durability class landed: a persistent file watch is exactly what is checkpointed and restored. Both now show `persistent?` on the path branch.

### Why

- `persistent` was described as "keep watching until the command exits or kill_bash stops its bash_id" — a lifetime hint that says nothing about the durability the flag actually buys, while the bounds that make it safe to hand to a model (7-day expiry, cap of 5) lived only in the source. The switch has to read as what it is, and it has to do so without growing the per-turn prompt: the same guidance was being paid for twice, once in the tool schema and once in the terminal prompt section.

### Why an extension could not handle it

- Both surfaces are this builtin's own: the parameter descriptions are its TypeBox schema and the section is its prompt contribution. Nothing outside can reword them.

### Expected merge conflict zones

- LOW: `tools/monitor.ts` description literals and the `monitor` bullet in `prompt.ts` are fork-only prose; the docs are fork-only files.

## Prompt section renders the reachable bash/monitor call form (2026-09-03)

### What changed

- `prompt.ts`: the `TERMINAL_PROMPT_SECTION` constant becomes `buildTerminalPromptSection({ evalOnly })`. Under `evalOnly` the `bash` and `monitor` call shapes render as `tool.bash(` / `tool.monitor(` (including both create branches and the `rearm` shapes); otherwise the direct shapes are unchanged. The steering companions `bash_output`, `bash_input`, `bash_resize` and `kill_bash` keep their direct shapes in both branches because the policy never withholds them.
- `extension.ts`: the `before_agent_start` handler calls the builder with `evalOnly: isEvalOnlyRouting(pi)`.

### Why

- This section is appended to the system prompt unconditionally, so its hardcoded direct shapes taught a call the model cannot make in any session that routes shell tools through eval cells. A prompt that describes an impossible call is worse than a silent one.

### Why an extension could not handle it

- The section is this builtin's own prompt surface; only it can render the branch its tools are registered under.

### Expected merge conflict zones

- LOW: `prompt.ts` is a fork-only surface; the `extension.ts` change is a single handler line.

## bash_output muted-monitor metadata (2026-09-02)

### What changed

- `bash_output` looks up the peeked `bash_id` in `monitorRegistry.snapshot()`. When that monitor is paused, it prepends a concise muted note (including `mutedDropped` when lines were dropped) to both log and screen results and attaches `{ monitorMuted, mutedDropped }` details. Non-monitor sessions are unchanged: no note, no monitor details.

### Why

- The one-shot pause notice can scroll away or disappear after compaction, and the footer is not in the model's textual context. `bash_output` is a surface the model reads directly, so muted state and the dropped-line count need to stay legible there without altering runtime history.

### Why an extension could not handle it

- `bash_output` is the builtin peek surface over the terminal manager and monitor registry; only it can prepend the note onto the result the model reads.

### Expected merge conflict zones

- LOW: `tools/bash-output.ts` and `test/suite/terminal-monitor.test.ts`.

## Muted monitor dropped-line counts (2026-09-02)

### What changed

- Filter-matching complete lines received while a command monitor is muted are counted and reported when the monitor is re-armed; the count resets on resume.

### Why

- A re-arm report tells the agent how much matching output it missed without retaining or replaying dropped text.

### Why an extension could not handle it

- The monitor registry owns line consumption, pause state, and the re-arm lifecycle.

### Expected merge conflict zones

- LOW: `monitor-registry.ts`, `tools/monitor.ts`, and terminal monitor tests.

## Monitor footer muted label (2026-09-02)

### What changed

- The monitor footer now renders paused monitors as `muted` or `N muted`.
- The `paused` wire field remains unchanged.

### Why

- `muted` communicates temporary silencing without implying that the monitor is frozen or stuck.

### Why an extension could not handle it

- The footer formatter owns the human-readable monitor status label.

### Expected merge conflict zones

- LOW: `monitor-status.ts` and terminal monitor footer tests.

## External user input resumes paused monitors (2026-09-02)

### What changed

- Interactive and RPC user input now resumes all paused monitors and clears their notifier delivery bookkeeping; extension-generated input and tool calls remain streak-reset-only and do not resume monitors.

### Why

- Real user input is an intentional re-engagement signal, while agent-owned activity must preserve wake-storm protection.

### Why an extension could not handle it

- The authoritative monitor registry and notifier delivery bookkeeping are private to the builtin terminal extension's session state.

### Expected merge conflict zones

- LOW: `extension.ts` input handling, `prompt.ts`, and the terminal monitor external-resume regression test.

## Scoped monitor wake-budget pauses (2026-09-02)

### What changed

- Monitor pause state is authoritative in the registry; wake-budget exhaustion pauses only the noisy monitor(s) that contributed to that injection. Rearming one monitor or all paused monitors clears delivery bookkeeping so intermediate events resume correctly.

### Why

- A global notifier pause could mute quiet monitors permanently after a noisy monitor exhausted the shared wake budget.

### Why an extension could not handle it

- The registry owns monitor lifecycle and pause state, while the notifier owns wake-budget batching and deduplication; only the builtin terminal extension coordinates both.

### Expected merge conflict zones

- LOW: `monitor-registry.ts`, `monitor-notify.ts`, `tools/monitor.ts`, `extension.ts`, and terminal monitor tests.


## Teach the monitor file branch on every prompt surface (2026-09-02)

### What changed

- `prompt.ts`: the monitor bullet now states `command` XOR `path` and documents both branches.
  It previously published the signature as
  `monitor({ description, command, filter?, timeout_ms?, persistent? })`, which omitted the file
  branch added on 2026-08-29 and presented `command` as unconditionally required.
- `tools/monitor.ts`: the tool `description` and `promptSnippet` no longer scope the tool to a
  command's output, and the schema branch labels are symmetric — `command` reads
  "Create, command branch (XOR path)" and `path` reads "Create, file branch (XOR command)".
  Previously `command` claimed "Create (required)" while `path` carried no branch label at all,
  so the prose asserted a requirement that `execute` does not enforce.
- `docs/terminal-tools.md`: the "File or port transition" recipe is split. Awaiting a file is now
  the native `path` branch; the sleep loop survives only in the port recipe, which has no native
  watch. The summary Tools table row now shows `command` XOR `path` instead of a command-only
  signature, and anti-pattern rows cover polling `test -f`, passing both branches, and using the
  default `create` event on a file that already exists.
- Every file-branch surface states that `create` fires only when the file appears after
  registration. `registerFile` records `present: initial !== null` and the create predicate is
  `!record.present && present`, so a `create` watch on an already-existing file can never fire and
  silently waits out its timeout; that surface needs `event: "modify"`.
- The same surfaces state the branch's registration preconditions, because `registerFile` rejects
  a missing parent directory, a symlink, and a non-regular file outright. Recommending it as a
  drop-in for `test -f` polling was wrong for the common case of awaiting a build artifact whose
  directory the build itself creates; that case keeps a `command` poll loop.
- Deleted the trailing "Typical flow" paragraph in `prompt.ts`: it restated the bullets above it
  and duplicated the bash_output completion-notification sentence verbatim.

### Why

- The 2026-08-29 feature landed in the schema and in `execute` but in no narrative surface. Models
  following the prompt literally do not generalize a documented `command` signature into an
  undocumented `path` branch, and the XOR rule existed only in a runtime error string. An agent
  reading these surfaces concluded that the schema forced both `command` and `path`, declared
  monitor impossible to register, and fell back to a background bash session — losing event
  injection, dedup, and rearm for no reason. Nothing in the schema marks any field required:
  every property is `Type.Optional` and no provider conversion adds `required`
  (`tool-schema-compat.ts` only narrows it to the intersection of branches).
- `test/monitor-branch-prompt-surface.test.ts` locks the gap class: every create-branch schema
  property must appear on the shipped prompt surfaces, each branch must show its own
  `monitor({ ... })` call shape, and the file branch's `modify` caveat must accompany it wherever
  it is taught. Bare name presence alone is too weak — deleting the file-branch bullet still
  leaves `path` in the XOR sentence and `filter`/`persistent` in its negation — so the call-shape
  assertion is what actually detects a dropped branch. It keys on schema properties and call
  shapes, never on prose wording.

### Why this cannot be expressed externally

- These are the builtin's own tool description, prompt section, and shipped docs.

### Expected merge conflict zones

- LOW: the monitor bullet in `prompt.ts`, the `description`/`promptSnippet`/schema labels in
  `tools/monitor.ts`, and the monitor recipe list in `docs/terminal-tools.md`.


## Add native one-shot file monitors (2026-08-29)

### What changed

- `monitor({ path, event: "create" | "modify" })` now watches a file with a `watch_N` identity.
- Native watches serialize reconciliation and settlement, handle watcher errors, fence registration during teardown/reload, preserve paused transitions, validate regular files and access errors, detect content-preserving rewrites, share promptly reconciled terminal capacity, use external-directory approval for external paths, and revalidate the approved canonical parent before registration to close symlink retargeting races. Fingerprints sample the first, middle, and last 64 KiB; duplicate hints are coalesced into at most one trailing reconciliation pass per burst, while the 250 ms poll remains the stable-state backstop.

### Why

- Native monitors must deliver exactly once and remain safe across cancellation, reload, permission boundaries, filesystem timestamp limitations, and terminal capacity churn. Replacements that expose a symlink or a hardlink to an already-unrelated inode fail closed; a regular-file rename with `nlink === 1` is indistinguishable from a safe atomic save under this predicate and may be reported as `modify`. A theoretically reusable `(dev, ino)` tuple (inode ABA) cannot be distinguished by this bounded identity check; an observed delete is handled as absence, while an unobserved ABA window is outside the filesystem guarantees of this native monitor.

### Why this cannot be expressed externally

- The watcher, stat reconciliation, lifecycle ownership, and shared terminal reservation are private to the builtin terminal extension.

### Expected merge conflict zones

- LOW: `monitor-registry.ts`, `manager.ts`, and the native monitor regression suite.


## Monitor snapshots cross the RPC wire (2026-08-28)

### What changed

- `extension.ts`: the monitor-state sink now builds one payload and publishes it
  on both `pi.events` (`terminal_monitor_state`, consumed in-process by goal)
  and `pi.rpc.emit` so JSONL RPC clients receive `{ type: "extension_event",
  name: "terminal_monitor_state", data }` when they advertise `extension_events`.

### Why

- Ordinary `pi.events` channels are never forwarded over RPC. Desktop and other
  RPC hosts could not observe live monitor snapshots without this second emit.

### Why an extension could not handle it

- The authoritative monitor registry is private to the terminal builtin; only
  this sink sees the snapshot.

### Expected merge conflict zones

- LOW: `extension.ts` `onMonitorState` sink next to the existing `pi.events.emit`.

## Align terminal bash environment guidance (2026-08-13)

### What changed

- Matched the terminal extension's bash prompt guideline to the core tool:
  `You can inspect PI_* environment variables for current model and session
  details.`

### Why

- The default terminal extension replaces the core bash tool, so stale wording
  otherwise overrides the canonical SDK prompt contract.

### Why an extension could not handle it

- This is the builtin extension's own registered tool description.

### Expected merge conflict zones

- LOW: `tools/bash.ts`, in `promptGuidelines`.

## Burst-aware monitor pauses force a wake (2026-08-11)

### What changed

- The monitor wake budget now counts a burst of actual model-visible injections instead of accumulating every update since the last user or tool action. A strict gap greater than twice the resolved monitor rate limit resets the streak before the next nonduplicate batch consumes budget.
- Deferred and byte-identical batches do not update the streak timestamp. The existing budget, sticky pause, summary delivery, fresh-monitor reset, and explicit rearm behavior remain unchanged.
- The batch that reaches the wake budget now forces `steer` delivery when terminal notifications use `next-turn`. Ordinary `next-turn` monitor updates remain follow-ups, while `off`, noninteractive modes, and sessions without an active model remain suppressed.

### Why

A real `gh pr checks --watch --interval 30` monitor delivered useful progress snapshots (`5 -> 6 -> 8 -> 10 -> 13 -> 14` successful checks) over several minutes. The previous lifetime counter treated those widely spaced updates as one unbroken wake storm and paused after five injections. Raising the budget would only postpone the same failure while weakening protection against actual bursts.

When a true burst does exhaust the budget, entering the sticky paused state is an actionable session-state change. It must wake the main session immediately even when ordinary monitor notifications are configured to wait for the next turn.

### Why this cannot be expressed externally

The streak counter, duplicate suppression, rate-limit readiness, pause transition, and hidden message delivery mode are private state inside the builtin terminal notifier. An extension or wrapper command cannot distinguish actual injections from deferred or suppressed batches, nor can it upgrade only the pause-triggering hidden message from follow-up to steer without bypassing terminal notification guards.

### Expected merge conflict zones

- `monitor-notify.ts` around the notifier's wake-budget state and `#flush()` injection boundary.
- `notify.ts` around the internal `TerminalNotificationDelivery.send` options and `deliverAs` selection.
- `terminal-monitor-notify.test.ts` and `terminal-monitor-dup-suppression.test.ts` around wake-budget timing assertions.

## Terminal wake-source snapshots (2026-08-09)

### What changed

- Monitor snapshots now publish `wake_source_state` under `terminal-monitors` while permanently retaining the legacy `terminal_monitor_state` emission.
- The bundle-owned active background-session set publishes `terminal-background-sessions` on explicit background launch, foreground detach, exit, kill, teardown, and session rebind.

### Why

Goal continuation must count every terminal activity that can wake or unblock the session, not only monitor watches, using the same source-keyed contract as other packages.

### Why this cannot be expressed externally

The authoritative monitor registry and background-session lifecycle are private to the terminal builtin and its reload-surviving session bundle.

### Expected merge conflict zones

- MEDIUM in `extension.ts` and `session-bundle.ts` around snapshot sinks and reload replay.

## Native PTY waits no longer exhaust the libuv threadpool (2026-08-09)

### What changed

- `crates/senpi-pty/src/lib.rs`: `waitExit()` and `wait()` now obtain the existing waiter
  synchronously, create a N-API deferred promise, and join the waiter on a named private Rust
  reaper thread. The reaper resolves or rejects the deferred only after the waiter has completed
  its existing child wait and reader-drain sequence.
- Native lifecycle regressions start six pending waits with `UV_THREADPOOL_SIZE=1` and prove DNS,
  filesystem, and PBKDF2 work still completes; a companion tears down a Worker environment while
  its native wait is pending and proves the process exits naturally after the PTY child is killed.

### Why

The prior N-API `AsyncTask` ran `JoinHandle::join()` on a libuv worker for the PTY child's entire
lifetime. Enough long-lived terminal sessions exhausted the shared pool and indefinitely queued
unrelated DNS and filesystem work, which could leave provider requests and the terminal UI stuck.

### Why this cannot be expressed externally

The blocked worker was owned by the Rust-to-N-API promise implementation below the TypeScript PTY
facade. An extension cannot move native wait completion off libuv or safely settle a promise after
native reader teardown.

### Expected merge conflict zones

- `crates/senpi-pty/src/lib.rs` around `NativePtySession::waitExit` / `wait` and native promise
  settlement.
- `packages/pty/test/native-wait-threadpool.test.ts` and its native subprocess fixtures.


## Terminal monitor and background-bash resumption channels (2026-08-08)

### What changed

- Monitor registry transitions still emit the byte-compatible `terminal_monitor_state` payload and
  now also emit the shared `resumption_channel_state` snapshot under source
  `"terminal-monitor"`, with matching counts and channel identity metadata.
- `TerminalSessionBundle` now owns the live background-session snapshot. Explicit background bash
  launches and foreground auto-detaches register a channel, while exit, `kill_bash`, and bundle
  teardown remove it. Every transition emits the complete source snapshot under
  `"terminal-bash"`.
- Bundle binding re-publishes both monitor and background snapshots during `session_start`, including
  after reload, so a goal consumer that clears session-scoped counts sees channels that remained
  alive across the boundary.

### Notification tradeoff

Background sessions count as live resumption channels unconditionally, including non-interactive
sessions and terminal `notify: "off"`. The notify setting controls whether completion injects a wake
notification; it does not change whether work is still alive. A muted session can therefore delay a
goal continuation even though its completion will not wake the agent, but the existing four-minute
continuation backstop bounds that delay. Keeping liveness independent from notification policy avoids
the measured 53ms premature continuation seen with `notify: "off"` (52ms with notifications enabled).

## Fixed foreground window replaces cache budget; sleep-wait commands detach early (2026-08-07)

### What changed

- `tools/foreground-window.ts` (new): the foreground blocking window is a fixed value —
  `PI_BASH_FOREGROUND_SECONDS`, default 60s (`DEFAULT_FOREGROUND_WINDOW_SECONDS`) — no longer
  tied to the prompt-cache safe-wait budget. A classified sleep-wait uses a shorter 5s window
  (`SLEEP_WAIT_WINDOW_SECONDS`) because its remaining time is pure waiting with nothing to show.
  `resolveForegroundWindowSeconds(env)` parses the env override with a positive-finite guard,
  falling back to the default.
- `tools/sleep-wait.ts` (new): `classifySleepWait(command)` detects four wait-shaped patterns —
  R1 bare `sleep N`, R2 leading `sleep N; cmd`, R3 polling loop (`while`/`until`/`for` containing
  `sleep`), R4 trailing `cmd; sleep N` — after stripping `bash -lc` / `env A=1 sh -c` wrappers
  (up to three levels deep via `unwrap()`). `longestSleepSeconds()` extracts the largest `sleep`
  argument. A 10s threshold (`SLEEP_WAIT_THRESHOLD_SECONDS`) keeps short settle sleeps like
  `pkill; sleep 1` foreground; inside a loop the threshold drops to 2s
  (`SLEEP_WAIT_LOOP_THRESHOLD_SECONDS`). The `POWER_MANAGEMENT` guard (`pmset`/`caffeinate`/
  `systemsetup`/`displaysleep`/`disksleep`) prevents power-management arguments from matching.
- `tools/bash.ts`: `resolveAutoDetachDelayMs` takes a new `sleepWait: SleepWaitClassification |
  undefined` parameter and returns the sleep-wait window (5s) when classified, otherwise the
  foreground window (60s). The old `ctx.getSessionContext?.()?.getPromptCacheSafeWaitSeconds?.()`
  budget call is removed. `runForeground` calls `classifySleepWait(input.command)` before resolving
  the detach delay. A sleep-wait detach gets a dedicated `guidance` string that tells the model to
  end its turn and wait for the completion notification — explicitly not to poll
  `bash_output` — and recommends `monitor({command, filter})` for pattern waits. Non-sleep-wait
  detaches keep the existing guidance. The tool result `details` gains `sleep_wait: true` for
  classified commands. The `timeout` schema description and the bash tool `description` are
  rewritten to describe the window + auto-detach + kill-deadline semantics.
- Auto-detach mechanism is unchanged: `createForegroundDetachGate` + `scheduleDetachedSweep` move
  a still-running process to a live background session, and `timeout` remains the process kill
  deadline enforced after detach.

### Why

A census of real local coding-agent session stores found ~7,073 sleep-wait bash commands — poll
loops, `sleep 45; gh pr view ...`, bare `sleep 30` — where agents burned foreground turn time on
waiting. The runtime now hands such waits to the background instead of blocking or killing them:
a sleep-wait detaches at 5s, an ordinary command still running at the 60s window detaches then.
The completion notification delivers exit status and output tail, so polling `bash_output` is
unnecessary.

### Why this cannot be expressed externally

- The foreground window replaces the session-context `getPromptCacheSafeWaitSeconds` hook that
  only the built-in `bash` tool reads inside `runForeground`. An extension cannot intercept the
  foreground wait lifecycle, inject a per-command classification before the detach gate commits,
  or author the handoff `guidance` message that `runForeground` returns.

### Expected merge conflict zones

- `tools/bash.ts` `resolveAutoDetachDelayMs` (signature change, budget removal) and the
  detached-result `guidance` block where the sleep-wait message branch lives.
- `tools/foreground-window.ts` and `tools/sleep-wait.ts` (new fork-owned files; upstream has no
  equivalent).
- `test/suite/sleep-wait.test.ts` (new) and `test/suite/terminal-bash-auto-detach.test.ts`
  (`setup()` drops `safeWaitSeconds`, describe block renamed to "foreground window auto-detach").

## Paused monitors still deliver completion (2026-08-04)

### What changed

- `MonitorNotifier.notifyEvent()` keeps dropping intermediate line events after the
  session wake budget pauses live monitors, but a terminal summary now releases the
  notifier pause, resets the consecutive-wake streak, and bypasses the prior line
  injection's rate-limit timestamp. Summary delivery does not consume the wake budget
  or emit another pause notice after the monitor has exited.
- The wake-budget notice now says completion still wakes automatically and limits
  explicit rearm guidance to callers that need intermediate events.
- A regression exhausts the wake budget, proves another line stays suppressed, and
  then proves the same monitor's completion wakes the session without `rearm()`.

### Why

- Session `019fceb6-df3a-7a90-ac5f-cfcb0de5fba2` used a noisy `gh run watch`
  monitor. The wake budget correctly paused repeated status updates, but the notifier
  also discarded the monitor's exit summary. The agent therefore had to rearm to learn
  completion, which reset the wake budget and recreated the wake loop.
- A paused monitor is still a live resumption channel. Pausing must suppress
  intermediate noise without hiding the terminal event the session is waiting for.

### Why this cannot be expressed externally

- Wake-budget state, notification rate limits, and monitor summaries meet inside the
  built-in session-scoped `MonitorNotifier`; extensions cannot intercept or reorder
  that delivery transition.

### Expected merge conflict zones

- LOW: `monitor-notify.ts` around `notifyEvent()`, wake-budget wording, and the
  notification regression tests.

## Fresh monitors reset a spent wake budget (2026-08-03)

### What changed

- Creating a monitor now resets the session-global monitor notification pause before
  the new runtime can emit output or its completion summary.
- A regression drives a real monitor after a prior watch exhausts the wake budget and
  proves the fresh monitor's completion still triggers a model-visible wake.

### Why

- The wake budget intentionally pauses noisy watches, but that pause previously leaked
  into later monitors. A newly requested watch could run and disappear from the TUI
  without delivering its completion, leaving deferred goal work looking stopped.

### Why this cannot be expressed externally

- The fix depends on the built-in monitor tool's ordering relative to the
  session-scoped notifier and monitor registry.

### Expected merge conflict zones

- `tools/monitor.ts` around monitor creation and `tools/context.ts` around notifier
  callbacks.
- `test/suite/terminal-monitor-notify.test.ts` around wake-budget coverage.

## Backfill: Anthropic availability monitoring (2026-08-01)

### What changed

- Persistent terminal monitoring recognizes Anthropic availability and reports it through the existing observable-state channel.

### Why

- Agents must distinguish a provider becoming usable from arbitrary terminal output.

### Why this cannot be expressed externally

- The signal is produced inside the built-in monitor process and terminal event parser.

### Expected merge conflict zones

- Monitor event parsing, provider availability matching, and terminal status tests.

The persistent-terminal tool suite (`bash` swapped to PTY-backed + `bash_output`,
`kill_bash`, `bash_input`, `bash_resize`). Backed by `@earendil-works/pi-pty`.

## Duplicate monitor batches no longer re-wake the session (2026-07-31)

### What changed

- `monitor-notify.ts`: `MonitorNotifier.#flush` now fingerprints each ready monitor's
  line-only batch (joined sanitized bodies) and compares it with that monitor's previous
  injection. A byte-identical batch is dropped silently: no injection, no wake, no
  wake-budget tick, and `#lastInjectionAt` is left untouched so a real change delivers at
  the next flush. Fingerprints are recorded per monitor on every actual injection,
  cleared on `rearm` and `dispose`, and skipped entirely for batches containing a
  summary (exit) event or overflow, which always deliver.
- `tools/monitor.ts`: the tool description now tells the model that unchanged repeats
  are dropped instead of re-waking the session.
- `test/suite/terminal-monitor-notify-harness.ts` (new): the `FakeScheduler` +
  `createNotifier` fixtures extracted from `terminal-monitor-notify.test.ts`, shared with
  the new `terminal-monitor-dup-suppression.test.ts` describe cluster (dup drop, change
  wake, multi-line batch, per-monitor independence, summary exemption, wake-budget
  neutrality, rearm reset).

### Why

Observed live (session 019fb7da-e8a1, "watching PR 603 CI checks"): a
`gh pr checks --watch --interval 10` monitor with a status filter reprinted the same
summary every refresh, waking the idle session every ~10.5s for byte-identical content
(29 injections, only 14 unique bodies; each wake replayed ~240K cached context). The
wake budget paused the flood every 5 wakes, but each explicit rearm reset it and the
cycle repeated. Waking a full-context session for zero new information is waste the
harness can prevent deterministically.

### Expected merge conflict zones on next upstream sync

- LOW: fork-owned `monitor-notify.ts` flush path and the monitor tool description.

## Live elapsed footer for monitors + enriched monitor state event (2026-07-31)

### What changed

- `monitor-registry.ts`: `MonitorSnapshotEntry` gains `startedAtMs` (epoch ms at registration).
- `monitor-status.ts`: `formatMonitorStatus(snapshot, nowMs)` renders a goal-style compact
  elapsed label (`5s`/`3m`/`2h 30m`) for the oldest live watch, merged with the paused suffix
  as `(3m, paused)` / `(3m, 1 paused)`. 48-char budget and `+N more` packing unchanged.
- `monitor-status-ticker.ts` (new): `MonitorStatusTicker` mirrors the goal builtin's
  `GoalElapsedTicker` — 1s unref'd interval, renders only when the formatted label changes,
  stops and clears the status when the last watch settles. The extension's `onMonitorState`
  sink now drives the ticker instead of formatting inline; `session_shutdown` stops it.
- `builtin/monitor-state-event.ts`: `TerminalMonitorStateEvent` gains an additive optional
  `monitors` array (`{ id, description, paused, startedAtMs }`) so event-bus consumers (and
  RPC clients, which already receive footer statuses through the `setStatus`
  `extension_ui_request` bridge) can render their own elapsed views. `activeCount` and the
  type guard are unchanged; old payloads still validate.

### Tests

- `test/suite/terminal-monitor-footer.test.ts`: elapsed rendering, oldest-watch selection,
  clock-skew clamp, paused-suffix merge, budget preservation, `startedAtMs` in snapshots.
- `test/suite/terminal-monitor-status-ticker.test.ts` (new): unref'd 1s interval, label
  dedupe, stop-on-settle, re-sync without leaking intervals.
- `test/suite/terminal-monitor-state-event.test.ts`: `monitors[]` payload assertions.

## Background sessions and monitors survive session reload (2026-07-29)

### What changed

- `session-bundle.ts` (new): `TerminalSessionBundle` owns the long-lived per-session runtime
  (the `TerminalManager` plus the `MonitorRegistry`) and routes monitor events, monitor-state
  snapshots, and background-exit notifications through mutable sinks the current extension
  instance binds. A module-level parked map (`parkBundle`/`claimParkedBundle`/
  `teardownParkedBundle`, keyed by `ctx.sessionManager.getSessionId()`, at most one parked
  bundle per session) hands the bundle across the extension-runner replacement a reload performs.
- `extension.ts`: `session_shutdown` with `reason:"reload"` parks the bundle instead of tearing
  it down; every other reason (`quit`/`new`/`resume`/`fork`) keeps the full teardown AND sweeps
  any stale parked bundle. `session_start` with `reason:"reload"` claims the parked bundle,
  re-binds sinks to the new instance's notifiers, re-publishes the `monitors` footer status, and
  flushes events buffered during the reload window (bounded: 100 monitor events, 32 exits);
  other reasons keep today's fresh-bundle behavior. `onBackgroundExit` now dispatches through
  the bundle so exit listeners registered before a reload reach the post-reload notifier.
- Result: after `/reload`, existing `bash_N` ids remain addressable (`bash_output`,
  `bash_input`, `kill_bash`), monitors keep injecting events, and background completion
  notifications reach the new runner instead of dying with the old one. Previously reload
  tree-killed every background session and orphaned every watcher the model knew about.
- Known bounds: terminal `maxSessions`/`scrollback` setting changes apply to bundles created
  after a non-reload session start (a preserved bundle keeps its construction-time caps); a
  headless host that skips `session_start` after reload leaves the bundle parked until the next
  real shutdown sweep.
- Tests: `test/suite/terminal-reload-survival.test.ts` (monitor survival + footer re-publish,
  background-session id survival via screen peek, post-reload completion-notification routing,
  quit-teardown characterization pin).

### Why

Observed live: a reload during an active `gh pr checks --watch` monitor orphaned the watcher
(process kept running, session lost the subscription, footer went blank, all bash ids dangled).
Waiting state parked behind a reload must keep waiting, cleanly.

### Expected merge conflict zones on next upstream sync

- LOW: fork-owned `extension.ts` session lifecycle handlers and the new `session-bundle.ts`.

## Theme-aware active-monitor footer (2026-07-29)

### What changed

- Active monitor footer text is wrapped with the current TUI theme's `text` foreground and
  `selectedBg` background before publication through `ctx.ui.setStatus`.
- Styling is restricted to `ctx.mode === "tui"`; RPC, app-server, JSON, and print contexts keep
  the original plain status string, and an empty monitor snapshot still clears with `undefined`.
- The formatter remains unchanged, so the 48-column cap, whole-description packing, watch glyph,
  monitor count, and paused suffix stay independent of ANSI byte length.

### Why

The live `◉ watching …` row could blend into adjacent footer content. Reusing the active theme's
selection background creates a visible but restrained chip in both dark and light themes without
introducing a monitor-specific color token.

### Expected merge conflict zones on next upstream sync

- LOW: the fork-owned monitor registry `onChange` callback in `extension.ts` and its focused footer
  wiring test.

## bash_output ghost wait_for params removed (2026-07-28)

### What changed

- `bash_output` no longer exposes the `wait_for`, `block`, and `timeout` params,
  and the `BASH_OUTPUT_WAIT_REMOVED_GUIDANCE` migration string and
  `GHOST_PARAM_DESCRIPTION` were removed from `tools/bash-output.ts`.
- `BashOutputInput` is now exactly `{ bash_id, filter?, view? }`; any caller still
  sending the removed params gets a generic schema-validation error instead of
  the migration text.
- Tests that pinned the ghost guidance were removed:
  - `test/bash-output-peek.test.ts` `describe("bash_output removed blocking params")` block.
  - `test/suite/terminal-extension.test.ts` `it("wait_for ghost param returns migration guidance …")`.
  - `test/prompt-surface-stale-wait-idioms.test.ts` `it("the ghost guidance exists …")`.
- The negative guards in `prompt-surface-stale-wait-idioms.test.ts` (no surface
  teaches `wait_for` / `block until` / tmux backgrounding) stay in place.

### Why

The ghost params kept the removed `wait_for` idiom visible to the model in the
schema, so it kept being called and returning the guidance text — the migration
message never stopped appearing. Dropping the params from the schema removes the
mention entirely; the monitor/notification model in `terminal/prompt.ts` and
`docs/terminal-tools.md` is already the single taught path.

### Expected merge conflict zones on next upstream sync

- LOW: fork-owned `bash_output` schema and the removed ghost-param tests.

## Hidden agent wake notifications (2026-07-28)

### What changed

- Terminal completion and monitor-event notifications now use `display:false` custom messages
  with `triggerTurn:true`, preserving idle wake and streaming steer/follow-up behavior without
  rendering synthetic `<system-reminder>` blocks as user input.
- Monitor events use `senpi-monitor:notification`; background terminal completion notices use
  `senpi-terminal:notification`.
- App-server extension turns may bootstrap from a custom-message wake, but custom wakes do not
  emit a visible `userMessage` item.

### Expected merge conflict zones on next upstream sync

- LOW: fork-owned terminal notification delivery wiring and app-server extension-turn bootstrap.

## Cache-aware foreground timeout promotion (2026-07-28)

### What changed

- `TerminalToolContext.timeoutAction` now receives the resolved terminal setting from
  `extension.ts`; the previously declared `terminal.timeoutAction` setting is implemented.
- Foreground `bash` calls whose native timeout exceeds the live prompt-cache-safe wait budget
  auto-detach at that budget when `timeoutAction` is `background`. The original native timeout
  remains authoritative, and a bounded post-timeout sweep preserves the existing teardown path.
- Detach consumes the output delta once, wires the normal background completion notifier, and
  returns the persistent `bash_N` handle with instructions for output and termination.

### Why

A foreground wait beyond the prompt-cache-safe deadline risks invalidating the prompt cache.
Promotion preserves the command and its original kill deadline while returning control to the
agent before that cache deadline. `timeoutAction: "kill"`, absent cache budgets, and timeouts at
or below the budget retain their existing foreground behavior.

### Expected merge conflict zones on next upstream sync

- LOW: `tools/bash.ts` foreground lifecycle and `extension.ts` tool-context getters.

## Footer status for active monitors (2026-07-28)

### What changed

- `monitor-registry.ts`: `MonitorRegistry` accepts optional `MonitorRegistryOptions.onChange`, fired
  with a `snapshot()` (`{id, description, paused}[]`) on register, pauseAll (when any paused),
  rearm, settle, and dispose. `snapshot()` is public.
- `monitor-status.ts` (new): `formatMonitorStatus(snapshot)` — undefined when nothing is watched
  (clears the footer status), `watching <desc>` for one, `watching N: <d1>, <d2>` elided to a
  48-char cap for many, `(paused)` / `(k paused)` markers. `MONITOR_STATUS_KEY = "monitors"`.

### Count-forward visibility rework (2026-07-28)

- `formatMonitorStatus` now leads with the `◉` watch glyph (session-selector glyph family) so the
  status is visually distinct from other extension statuses, and packs whole descriptions instead
  of mid-word elision: `◉ watching <desc>` for one, `◉ watching N: <d1>, <d2> +k more` for many.
  The monitor count and the `(paused)` / `(k paused)` suffix always survive truncation; only the
  description list shrinks (whole-name packing first, single-name `…` truncation as last resort).
  48-char cap unchanged. Tests updated in `test/suite/terminal-monitor-footer.test.ts`.
- `extension.ts`: the session monitor registry is created with an onChange that publishes
  `ctx.ui.setStatus(MONITOR_STATUS_KEY, formatMonitorStatus(snapshot))` — the goal-builtin
  footer-status pattern. Non-interactive modes no-op via the optional ctx; settle/shutdown
  dispose clears the status.
- `test/suite/terminal-monitor-footer.test.ts` (new): formatter cases, registry transition
  notifications (register/pause/rearm/settle/dispose with real pipe-forced sessions), and
  extension wiring (fake pi + ui.setStatus spy, real monitor tool execution).

### Why extension system could handle this

- Entirely extension-owned: `ctx.ui.setStatus` is the established footer surface
  (goal/websearch/webfetch precedent); no core or footer-layout changes.

### Expected merge conflict zones on next upstream sync

- LOW: fork-owned `monitor-registry.ts` constructor/notify points, `extension.ts`
  monitorRegistry getter, new `monitor-status.ts`.

## Wait-discipline routing: bash surface redirect + guidance dedup (2026-07-28)

### What changed

- `tools/bash.ts`: the PTY `bash` tool description now carries the wait redirect — waiting on
  observable state (a build finishing, a server coming up, a log line) is never a sleep/poll
  loop; subscribe with the `monitor` tool instead. The bash surface is where a model actually
  types `sleep 30`, and cross-tool routing in the misused tool's description follows the same
  pattern as the grep→rg snippet rule (`test/bash-prompt-snippet.test.ts`). The upstream core
  bash (`src/core/tools/bash.ts`) is deliberately untouched: its toolset has no monitor, and
  guidance must never name a tool the toolset lacks.
- `tools/monitor.ts`: promptGuidelines collapsed to the single when-to-use decision rule. The
  command-shaping sentence duplicated the TERMINAL_PROMPT_SECTION bullet near-verbatim; each
  aspect is now stated once (decision rule → Tool Guidelines; mechanics → terminal section;
  redirect → bash schema; long-run routing → bash-timeout policy).
- `prompt.ts`: the monitor bullet dropped its embedded when-to-use sentence (kept as the monitor
  tool's guideline) and keeps the subscribe framing plus shaping/filtering/rearm mechanics.
- `test/prompt-surface-stale-wait-idioms.test.ts`: the consistency gate now enumerates every
  registered terminal tool surface (description + promptSnippet + promptGuidelines of bash,
  bash_output, monitor, bash_input, bash_resize, kill_bash) plus the bash-timeout prompt
  section; new gates assert the bash description routes waits to monitor, and that no
  agent-facing terminal surface teaches tmux as the backgrounding mechanism — a tmux mention is
  allowed only when the negation targets tmux itself ("do NOT use tmux"), so "use tmux; never
  X" cannot slip through.
- `test/suite/terminal-monitor-notify.test.ts`: the watcher-discipline case now asserts the
  routing rule at its owning surface (the monitor tool's promptGuidelines) instead of
  TERMINAL_PROMPT_SECTION, and the noise-control match is wrap-tolerant.

### Expected merge conflict zones on next upstream sync

- LOW: `tools/bash.ts` description string, `tools/monitor.ts` promptGuidelines, `prompt.ts`
  monitor bullet, gate-test surface list (all fork-owned).

## Monitor flat schema + subscribe-not-poll prompt (2026-07-27)

### What changed

- `monitorSchema` is now a single flat `Type.Object` (action via a string enum; description,
  command, filter, timeout_ms, persistent, bash_id all optional at schema level). Branch
  requirements moved to runtime: create requires description+command, rearm requires bash_id,
  each returning a clear `errorResult` instead of relying on schema-union validation.
- Why: several provider payload paths rebuild tool schemas from top-level `properties` only
  (Anthropic's legacy input_schema conversion in packages/ai `convertTools`), so the previous
  top-level `Type.Union` reached Claude as an EMPTY schema — the model saw a parameterless
  `monitor` tool and fell back to foreground sleep/poll loops.
- Tool description, promptSnippet, promptGuidelines, and the `prompt.ts` monitor bullet were
  rewritten to event-subscription framing (subscribe-not-poll, command shaped by notification
  count), referencing Claude Code's Monitor tool prompt but far shorter.
- `renderMonitorCall` falls back to command/empty when the now-optional description is absent.

### Expected merge conflict zones on next upstream sync

- LOW: `tools/monitor.ts` (fork-owned tool), `tools/render.ts` label line, `prompt.ts` monitor
  bullet, `test/suite/terminal-monitor.test.ts` new schema/validation cases.

## bash_output peek-only (2026-07-26)

### What changed

- `bash_output` is now a pure non-blocking peek: new output since the last read, the status
  line, or `view:"screen"`. The `wait_for` blocking path (plus `block` and the wait
  `timeout`) is removed from the tool and from `TerminalRuntimeSession` (waiter machinery,
  `waitFor()`, exit-settling) — watchers subscribe through `onOutput` (the monitor path)
  instead of blocking inside a read call.
- `wait_for`, `block`, and `timeout` stay in the schema as deprecated ghost params: passing
  any of them returns `BASH_OUTPUT_WAIT_REMOVED_GUIDANCE`, a one-line migration error that
  redirects pattern watches to `monitor({command, filter})`, names the peek-or-relaunch
  fallback for already-running sessions, and notes completion notifications carry the tail.
- The terminal prompt section, `docs/terminal-tools.md`, the senpi-qa skill, and the
  pty-drive self-test now teach the monitor/notification model; a repo consistency-gate
  test (`test/prompt-surface-stale-wait-idioms.test.ts`) fails on any non-ghost `wait_for`
  teaching in shipped prompt surfaces.

### Why

Corpus mining (875 sessions) showed 76% of `bash_output` calls were `wait_for` waits and
30% were empty polls — the notification channel and the monitor tool already do that work.
`bash_input`, `kill_bash`, `run_in_background`, and the notify pipeline are untouched
(plan: `.omo/plans/eval-exec-merge-and-injection-wakeup.md`, todo 13).

### Expected merge conflict zones on next upstream sync

- LOW: `tools/bash-output.ts` schema + execute path (fork-owned tool).
- LOW: `runtime-session.ts` (fork-owned class; waiter removal is additive-safe upstream).
- LOW: `prompt.ts` terminal prompt section.

## Monitor watcher sessions (2026-07-26)

### What changed

- Added the PTY-backed `monitor` terminal-extension tool. `monitor({ description, command,
  filter?, timeout_ms?, persistent? })` starts through the existing `TerminalManager` and returns
  its normal `bash_N` id immediately, so `bash_output` remains the bounded peek surface and
  `kill_bash` terminates the same watcher process tree. `action:"rearm"` deliberately reports a
  no-op for a live non-paused monitor; wake-budget pausing and rearming delivery land with the
  notification layer.
- `monitor-registry.ts` line-buffers terminal output with one bounded unfinished line per live
  watcher, emits only complete stdout lines (optionally regex-filtered), and emits one final
  completion/timeout/kill summary. The terminal runtime retains the bounded full output, so
  filtered and overflow lines remain peekable.
- The permission parser classifies monitor commands in the existing `bash` permission class,
  preserving the same approval path as `bash` rather than creating a parallel executor policy.

### Why

Long-running builds, CI, and log tails should report decision-relevant state changes without
polling. Keeping monitor inside the terminal extension is required because its session manager is
session-scoped private state; a shared cross-tool registry would enlarge the fork surface without
improving the handle contract (plan: `.omo/plans/eval-exec-merge-and-injection-wakeup.md`, todo 3).

### Event delivery (2026-07-26)

- `monitor-notify.ts` batches stdout events for two seconds and applies a per-monitor five-second
  injection limit by default. One session queue coalesces simultaneous monitors, caps each message
  at 50 lines / 4KB with a `bash_output` peek reminder for overflow, and bounds retained queue
  state to that one capped batch.
- The existing terminal notification guard and mode mapping are shared: `wake` steers,
  `next-turn` follows up, `off` suppresses, and `print`/`json` plus sessions without a model never
  inject or create an auth-less turn. Five monitor-only wakes add one pause notice to the fifth
  injection and pause live watchers until `monitor({ action:"rearm", bash_id })` explicitly
  resumes delivery.
- `terminal.monitorCoalesceWindowMs`, `monitorRateLimitMs`, `monitorMaxLinesPerInjection`,
  `monitorMaxCharsPerInjection`, and `monitorWakeBudget` tune the coalescing/rate/batch/budget
  limits. Monitor calls render with their description or rearm handle, and the terminal prompt
  teaches decision-relevant watcher output rather than noisy log forwarding.

### Expected merge conflict zones on next upstream sync

- LOW: `extension.ts` terminal tool registration and session teardown.
- LOW: `settings.ts` terminal notification settings shape.
- LOW: `shared.ts` companion tool list and terminal tool constants.

## Payload-rich background completion notifications (2026-07-26)

### What changed

- `notify.ts` `buildNotice()`: the background-session completion notice now embeds the exit
  status (unchanged) AND the final output tail (sanitized via `sanitizeTerminalOutput`,
  tail-capped at `NOTICE_TAIL_MAX_CHARS` = 2000 chars, with a truncation note that the full
  history is still peekable) INSTEAD of the old `Use bash_output({ bash_id: "..." }) to read
  its output` instruction. Notify modes (`wake`/`next-turn`/`off`) and all guards
  (non-interactive `print`/`json` suppression, no auth-less turn spin, once per session id)
  are unchanged. `bash_output` itself is untouched.

### Why

Real session evidence: session `019f79b8-3bec` received the old reminder, dutifully called
`bash_output`, and got `(no new output)` — a wasted round per background completion. The
notification is authoritative; receiving it must make a follow-up read unnecessary
(plan: `.omo/plans/eval-exec-merge-and-injection-wakeup.md`, todo 1 / lane S1).

### Expected merge conflict zones on next upstream sync

- LOW: `notify.ts` `buildNotice()` body (single function; guards untouched).

## Model-facing output is sanitized and bounded (2026-07-21)

### What changed

- `output-format.ts` (new): `sanitizeTerminalOutput()` strips ANSI escape sequences (OSC/CSI/
  designate/single-char) and folds carriage-return/backspace redraw semantics so spinner and
  progress frames collapse to their final visible state; `formatTerminalToolOutput()` then
  tail-truncates to the core-bash budget (`TERMINAL_TOOL_MAX_LINES` 2000 / `TERMINAL_TOOL_MAX_BYTES`
  50 KB via `core/tools/truncate.ts`) with an "earlier output dropped" marker.
- `tools/bash.ts`: foreground results now go through `formatTerminalToolOutput()` instead of
  returning the raw scrollback (up to 1 MB of ANSI soup) verbatim; truncated results carry
  `details.truncation`. Background start-grace output is formatted the same way.
- `tools/bash.ts` + `tools/spawn.ts` + `shared.ts`: foreground spawns merge
  `FOREGROUND_ENV_OVERRIDES` (`NO_COLOR=1`, `TERM=dumb`, `COLORTERM=`, `PAGER/GIT_PAGER/GH_PAGER=cat`,
  codex-style) over `ctx.getEnv()` so cooperative tools never emit spinner/color frames; background
  (interactive) sessions keep the user's real `TERM`.
- `tools/bash-output.ts`: `bash_output` log-view deltas are sanitized and bounded the same way.

### Why

A single `gh run view --log-failed` returned 999,998 chars (the 1 MB session buffer) straight into
the conversation — context jumped 154k → 404k tokens and forced an emergency compaction; a
`gh pr checks --watch` result was 118k chars of raw spinner frames. Real session evidence:
`--Users-yeongyu-local-workspaces-omo--/2026-07-21T03-07-29-890Z_019f82a4-...` (two compactions
within 15 minutes, both driven by oversized bash results).

### Expected merge conflict zones on next upstream sync

- LOW: `tools/bash.ts` `runForeground` result construction and `runBackground` early-output block.
- LOW: `tools/bash-output.ts` log-view result construction.
- LOW: `tools/spawn.ts` `SpawnRequest` shape and `manager.create` env merge.

## Core files touched (2026-07-07)

- `core/extensions/builtin/index.ts`: register `terminal` after `bash-timeout`/`anthropic-bash`
  so (a) bash-timeout's injected default reaches PTY `bash`, and (b) mutual-exclusion with
  native Anthropic bash is evaluated after anthropic-bash registers.
- `utils/shell.ts`: `getShellConfig` now honors `SENPI_GIT_BASH_PATH` (Windows-first) and
  resolves an explicit shell path by KIND (`cmd.exe` → `/c`, PowerShell → `-NoProfile -Command`,
  bash/sh → `-c`/`-s`). New exports `resolveShellKind`, `GIT_BASH_PATH_ENV`, `ShellKind`, and a
  `kind` field on `ShellConfig`. See `utils/changes.md`.
- `core/settings-manager.ts`: `TerminalSettings` gains `defaultCols/defaultRows/scrollback/
  maxSessions/timeoutAction/notify` for the terminal tool suite (read via `settings.ts`).
- `core/extensions/builtin/permission-system/parsers.ts`: `bash_input` is gated in the SAME
  `bash` permission class (parsed off its `input` field), so read-only/ask presets are not
  bypassable through a live session. See `permission-system/changes.md`.

## Design decision: mutual exclusion with anthropic-bash

The extension registers a tool named `bash` that overrides core `bash` in the session tool
registry (extension tools override base tools by name in `agent-session._refreshToolRegistry`).
On `session_start` AND `model_select`, `syncToolset` re-evaluates:

- Native Anthropic bash active (`PI_ANTHROPIC_BASH` truthy AND `model.api ===
  "anthropic-messages"`): the four companion tools are DEACTIVATED so none dangle without a
  usable persistent `bash`. anthropic-bash's `before_provider_request` already strips the
  function `bash` from the payload and injects the native `bash_20250124`, so the model uses
  native bash; a one-line `ctx.ui.notify` notice is shown once.
- Otherwise: PTY `bash` + all four companions are (re)activated.

Because extension tools permanently shadow core `bash` by name, a name-toggle cannot recover
the ORIGINAL core `bash` executable once the terminal tool is registered. Rather than add a
core tool-restore API (a larger fork-surface change), the step-aside relies on anthropic-bash's
existing payload sanitization to present native bash to the model; the shadowed PTY `bash` only
executes a native-bash `tool_use` in the rare case one is dispatched, where its foreground path
(command runs; unknown `restart` ignored) is functionally correct. Companion orphaning — the
correctness the plan targets — is fully prevented by deactivation.

## pi-pty note

`packages/pty/src/registry-session.ts` `waitForTerminalSessionExit` was fixed to invoke
`session.waitExit()` via the session object rather than a detached reference, so class-based
sessions (pi-pty `TerminalSession`) keep their `this` binding under `SessionRegistry.stop/
teardown`. Regression test: `packages/pty/test/registry.test.ts`.

## Fast-exit PTY output drain (2026-07-14)

- `crates/senpi-pty/src/session.rs`: synchronous and background waits close the PTY writer/master
  and join the reader before reporting exit, preserving final output from fast-exiting commands.
- `crates/senpi-pty/src/lib.rs`: native data callbacks wait until the JavaScript callback has run,
  preserve callback exceptions, and unblock only when the thread-safe function reports N-API
  environment teardown, so the reader join guarantees delivery without leaking a blocked thread.
- `core/extensions/builtin/terminal/runtime-session.ts`: constructs `TerminalSession` explicitly,
  registers output/exit listeners, then calls `start()` so startup output cannot beat subscription.

This ordering belongs below the extension layer: an extension cannot change native PTY teardown or
subscribe before a session created by the convenience factory has already started. During upstream
merges, preserve the close-writer → close-master → join-reader sequence, the N-API delivery
acknowledgement, and listener-before-start construction. Expected conflict zones are native session
lifecycle code, the N-API `startPtySession` callback, and terminal runtime construction.

## Foreground abort/timeout must release the tool (2026-07-18)

- `tools/bash.ts`: foreground abort now sends one decisive group `SIGKILL` (the pi-pty `kill()` is one-shot
  idempotent, so a first gentle SIGTERM would block escalation and a SIGTERM-ignoring command pinned the agent
  forever). The exit wait is raced against `KILLED_SESSION_EXIT_GRACE_MS` (new in `shared.ts`, 5s) armed on abort
  and on `timeoutMs + grace`: the native wait joins the PTY reader thread, which blocks while any surviving
  descendant (own process group, inherited slave fd) holds the PTY open — previously ESC appeared dead while
  "Running bash" counted up for hours. When the grace releases the wait, the session entry may settle later
  through the registry's own `onExit` subscription (an unkillable holder can keep it `stopping`).
- Aborted foreground runs now report `Command aborted` (core bash parity) instead of `Command exited with code
  137`; timeout-grace releases report the standard `Command timed out after N seconds`.
- A signal already aborted at execute-entry returns `Command aborted` without spawning a session; the
  timeout-grace timer is not armed when `timeoutMs + grace` exceeds the 32-bit `setTimeout` range (no false
  early timeout); on a grace release the tool sweeps the session via `ctx.manager.stop(id)` (fire-and-forget).
- `@earendil-works/pi-pty` `SessionRegistry` gained `stopExitGraceMs` (default 5s): `stop()`/`teardown()` now
  bound their exit wait and mark a never-settling session `stopping` instead of hanging — without this, the
  terminal extension's awaited `manager.teardown()` made `/exit` hang on the same held-open PTY. Residual: a
  `stopping` entry still occupies a registry slot until its exit finally settles (capacity cap 32).
- Regression coverage: `test/terminal-bash-abort.test.ts` (pre-aborted signal spawns nothing, SIGTERM-ignoring
  command, PTY held open across abort and timeout, plain-run pin) and `packages/pty/test/registry.test.ts`
  (bounded stop/teardown on a session that never reports exit).

## Monitor telemetry over extension events (2026-09-08)

### What changed

- `monitor-registry.ts`: live monitor snapshots now carry command/filter/persistence/deadline and fire counters, and each monitor emits one typed ended record with its terminal reason and exit code.
- `extension.ts` and `session-bundle.ts`: publish enriched state and `terminal_monitor_ended` through the existing extension and RPC event channels; replay endings across a parked reload exactly once. Fire-stat refreshes do not trigger manifest writes or wake-source transitions.
- `monitor-notify.ts`, `notify.ts`, and `tools/monitor.ts`: retain monitor details in coalesced `senpi-monitor:notification` custom-message entries, including overflow-only monitors, and capture registration metadata without changing the monitor schema or description. `details` is already accepted and persisted by the custom-message API, so no fallback event or content prefix is needed.
- `durable-command.ts` and `durable-file.ts`: retain command/persistence metadata after restart. `fireCount` counts emitted line and summary events in this registry lifetime, including the final summary; paused/filtered lines are excluded. Existing persistent file-watch lifetime semantics are unchanged.

### Why

- omo-desktop needs complete monitor records, lifecycle history, and monitor ids on each coalesced notification to render runtime details and timeline joins.

### Why an extension could not handle it

- The registry owns monitor lifecycle, fire accounting, and terminal exit classification; the builtin terminal extension is the existing event publisher and notification owner.

### Expected merge conflict zones

- MEDIUM: `monitor-registry.ts` lifecycle and snapshot paths; LOW: `extension.ts`, `session-bundle.ts`, `durable-command.ts`, `durable-file.ts`, `monitor-notify.ts`, `notify.ts`, and `tools/monitor.ts`.
