# Changelog

## [Unreleased]

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.12.11-2] - 2026-12-11

### Breaking Changes

### Added

### Changed

### Fixed

- A long streaming turn no longer retains every event it has streamed until the turn ends ([#8521](https://github.com/code-yeongyu/senpi/pull/8521))
- A long run no longer keeps one abort listener, and the tool result it raced, per tool call ([#8523](https://github.com/code-yeongyu/senpi/pull/8523))
- A prepared tool call no longer keeps its settled result reachable through an abort listener on the run signal ([#8530](https://github.com/code-yeongyu/senpi/pull/8530))

### Removed

## [2026.12.11] - 2026-12-11

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.12.10] - 2026-12-10

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.12.9] - 2026-12-09

### Breaking Changes

- `createRemoteToolHost({ epoch })` and `createHandLink(..., epoch)` take an epoch provider (`() => number`) instead of a number; `createEpochGate(epoch, send)` takes the provider too. Pass `() => n` for a fixed epoch.

### Added

- The loop-hook link sends `hook.cancel` when a caller aborts a hook call, and the hand's runner receives an `AbortSignal` that it aborts ([#6753](https://github.com/code-yeongyu/senpi/pull/6753))

### Changed

### Fixed

- A claim winner that died before raising its epoch floor no longer strands the scope (`src/execution/remote-epoch.ts`, senpi#5860): `ownerOf(scope)` may return the owner's recorded epoch, and the hand acks a raise by the owner of record up to exactly that epoch at any step from the floor. A raise above the recorded epoch or by anyone else is still refused, a floor never lowers, and every earlier owner stays fenced. When a raise's epoch is above the hand's copy of the record, the hand re-reads the record once (coalesced per scope) before deciding; a raise at or below the copy never triggers a read. With no floor yet, an earlier instance of the record's owner opens the floor at the recorded epoch, never its own lower one. The record is read before the raise joins the ledger's admission line, so a slow read never holds a ledger step. A raise by the record's principal below its recorded epoch is acked with the floor in force, and the session's floor gate (`src/execution/remote-epoch-gate.ts`) reads that answer as `epoch_superseded`.
- A scope whose owner record was removed no longer lets the owner the hand last read raise its epoch floor (senpi#6040). The fence keeps the newest record read per scope, a removal included, and decides a raise at its turn on that newest read (unless the copy names a higher epoch). A missing copy, or a removal the newest read found, names no owner: a raise arriving then reads the record again, and a raise already on the admission line with no read of its own is refused `peer_unauthorized`.
- A failed owner-record read no longer leaves the session's floor gate waiting for a resend (senpi#6040). Each attempt is bounded by `OWNER_RECORD_READ_TIMEOUT_MS` (the `AbortSignal` passed to `refreshOwner` aborts when an attempt is abandoned there), and a `refreshOwner` that rejects, throws synchronously or times out is tried again, up to `OWNER_RECORD_READ_ATTEMPTS` attempts with doubling backoff from `OWNER_RECORD_READ_BACKOFF_MS` (all three exported). Only then does the hand refuse the floor `peer_unauthorized` and report an `OwnerRecordReadError` (exported, with the last attempt's error as `cause`) to the executor's `onFault`.
- A sender holds at most one owner-record read in flight, so it cannot force reads in parallel by raising on many scopes or epochs; a read that found no record for a scope with no copy and no earlier read is not kept (every raise there reads again), and a kept read is dropped only once a copy naming an epoch catches up with a read naming one: a later epoch, or the read's own principal at its epoch. A copy naming another principal at the read's epoch names no owner until a newer read decides (senpi#6040).
- `ScopeOwner`, the type `ownerOf` and `refreshOwner` return, is exported from the package index (senpi#6040).
- A tool call re-delivered at an older epoch after a same-instance reclaim is re-issued at the current epoch instead of ending as refused (senpi#6034). `createRemoteToolHost`'s `epoch` option is now an epoch provider (`() => number`), read at each transmission, and a scope lane's floor is raised again once the epoch rose. Invokes, file operations, aborts and acks carry the epoch the hand acked on their lane, never one the provider rose to while that floor's answer was on its way: such a send asks the newer floor and waits for its ack first. The hand's `epoch_fenced` refusal echoes the refused message's `epoch` and the scope's `floor` (`RemoteRefused.epoch` / `.floor`). A refusal echoing an epoch below the session's current one re-issues the same execution id at the current epoch, at most once per epoch; any other refusal ends the call as before. A refusal is never recorded on the hand.

### Removed

## [2026.12.8] - 2026-12-08

### Breaking Changes

### Added

- A remote tool invoke carries `inlineHtml`, whether the issuing session's client shows a `show_html_page` result inline, and `createRemoteToolHost` takes an `inlineHtml` reader ([#7345](https://github.com/code-yeongyu/senpi/pull/7345))
- `createRemoteToolHost(...).openScope(scopeId, signal?)` opens a scope's epoch floor before its first tool call, so a moved session fences its old owner before loop hooks run ([#8146](https://github.com/code-yeongyu/senpi/pull/8146)).
- `transportSilenceTimeoutMs` ends a provider request that receives no bytes at all for that long on routes that send keep-alives, with a retryable stall error, and `Agent.onTransportSilence` reports the wait after 15 s on every route ([#8232](https://github.com/code-yeongyu/senpi/pull/8232))
- Remote execution: the `ui-dialog` nested plane, so a dialog a tool raises on a hand is asked by the loop that owns the call ([#8304](https://github.com/code-yeongyu/senpi/pull/8304))
- `HandAuthority` `{ kind: "device", device }`: a hand link fenced by the device its endpoint authenticated ([#8312](https://github.com/code-yeongyu/senpi/pull/8312))

### Changed

- Reverted the bounded raw-subscriber waits from #4080 because they regressed abort-time draft commits and fused-equivalence usage reporting. The entry for [#4054](https://github.com/code-yeongyu/senpi/issues/4054) in this release does not apply until it relands ([#8230](https://github.com/code-yeongyu/senpi/issues/8230)).

### Fixed

- Async event subscribers can no longer hold a run open indefinitely. Each has a 60-second budget by default (`AgentOptions.listenerTimeoutMs`), and abort releases held subscriber waits. A timeout names the listener and event, ends the run as a local failure rather than a provider failure, and preserves the subscription for later runs ([#4054](https://github.com/code-yeongyu/senpi/issues/4054)).
- A resumed or moved brain no longer runs a remote tool call or a loop hook twice (senpi#5867). A remote call's execution id is now `remoteExecutionId(scope, turn, index, toolCallId)`, built only from durable turn state (`ToolHostCall.turn`, the issuing assistant message's identity), so every dispatch of that call by any brain instance carries the same id (given a durable execution scope id, which a coding-agent session binds) and the hand answers a repeat from its record: a call still running is joined, an outcome the session did not record is handed over, and one it already recorded is refused `result_expired`, never run again. `LoopHookHost.run(event, payload, signal, callKey)` takes a durable key (`loopHookCallKey(session, turn, event, ordinal)`), so a new loop host re-issues a pending hook under the same id: a settled hook is answered from the hand's stored answer and a started one is joined. `close()` rejects with the new `LoopHookClosedError`.
- Re-landed bounded subscriber waits: an async event subscriber can no longer hold a run open indefinitely. Each has a 60-second budget by default (`AgentOptions.listenerTimeoutMs`), and abort releases held subscriber waits; a timeout ends the run as a local failure and keeps the subscription for later runs ([#4054](https://github.com/code-yeongyu/senpi/issues/4054)).
- `message_start` and `message_update` events now report the usage as of the provider chunk that produced them. Before, a subscriber could see usage from a later chunk, because the provider keeps writing the shared partial while subscribers run ([#4054](https://github.com/code-yeongyu/senpi/issues/4054)).
- Harness compaction keeps the session's first user message verbatim, exactly once, and refuses overflow recovery when that message alone fills the context window ([#8314](https://github.com/code-yeongyu/senpi/pull/8314))
- After a session moves, its old owner's late loop-hook call no longer runs the user's hooks (senpi#5916). The hand admits an epoch-bearing hook call only through the tool scope's epoch fence and answers a refusal with `hook.refused {callId, reason, epoch, floor}` (`floor_missing`, `epoch_fenced` or `callId_taken`; never recorded as an answer). A fenced hand refuses a call without an epoch as `hook.refused {callId, reason: "epoch_missing"}` on every path, so an absent epoch never skips the fence. A known call is replayed before the floor check, but only to the sender that presented it or the scope's owner; any other sender is refused (`callId_taken` without `epoch`/`floor` on a hand with no fence) and never gets the record's answer. `serveLoopHooks` gains `ownerOf` and `records`; a record started by another process answers `hook.restarted`. The loop host's `epoch` option is now `() => number`, read at each transmission; a refusal echoing an older epoch re-issues the same call once per epoch, and other refusals reject `LoopHookRefusedError`.

### Removed

## [2026.12.6] - 2026-12-06

### Breaking Changes

### Added

- `Agent.removeQueuedMessage` accepts an optional queue (`"steer"` or `"followUp"`) to remove from that queue only ([#7316](https://github.com/code-yeongyu/senpi/pull/7316))
- `runToolCall` can notify the caller when execution and post-processing begin ([#8073](https://github.com/code-yeongyu/senpi/pull/8073)).

### Changed

### Fixed

- Session listing skips a session file that vanishes before its header is read, and `listDir` fails with `not_found` when its directory is removed mid-call ([#5621](https://github.com/code-yeongyu/senpi/issues/5621))

### Removed

## [2026.12.5] - 2026-12-05

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.12.3] - 2026-12-03

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.12.1-6] - 2026-12-02

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.12.1-5] - 2026-12-01

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.12.1-4] - 2026-12-01

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.12.1-3] - 2026-12-01

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.12.1-2] - 2026-12-01

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.12.1] - 2026-12-01

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.30-5] - 2026-11-30

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.30-4] - 2026-11-30

### Breaking Changes

### Added

- `Agent.onTransportActivity(listener)` reports the active request's keep-alive bytes to callers ([#7313](https://github.com/code-yeongyu/senpi/pull/7313)).

### Changed

### Fixed

### Removed

## [2026.11.30-3] - 2026-11-30

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.30-2] - 2026-11-30

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.30] - 2026-11-30

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.29-4] - 2026-11-29

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.29-3] - 2026-11-29

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.29-2] - 2026-11-29

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.29] - 2026-11-29

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.28-2] - 2026-11-28

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.28-1] - 2026-11-28

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.28] - 2026-11-28

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.27] - 2026-11-27

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.26] - 2026-11-26

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.25] - 2026-11-25

### Breaking Changes

### Added

### Changed

### Fixed

- A request at thinking-off to a model that has no thinking-off is sent at the model's lowest supported level ([#5721](https://github.com/code-yeongyu/senpi/pull/5721))

### Removed

## [2026.11.24] - 2026-11-24

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.23] - 2026-11-23

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.22-2] - 2026-11-22

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.22] - 2026-11-22

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.21-2] - 2026-11-21

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.21] - 2026-11-21

### Breaking Changes

### Added

### Changed

### Fixed

- Follow-ups parked by a run that ended in a provider error are written at the next run's first turn, even when that run's request fails too, and `peekQueuedMessages({ all: true })` lists every queued message in `one-at-a-time` mode ([oh-my-openagent#14428](https://github.com/code-yeongyu/oh-my-openagent/issues/14428))

### Removed

## [2026.11.20] - 2026-11-20

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.19-5] - 2026-11-19

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.19-4] - 2026-11-19

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.19-3] - 2026-11-19

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.19-2] - 2026-11-19

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.19] - 2026-11-19

### Breaking Changes

### Added

- The hand protocol's `invoke` carries the issuing session's optional `promptSurface`. `createRemoteToolHost` sends it (option `promptSurface`), and a hand's `HandCall.promptSurface` exposes it ([#6925](https://github.com/code-yeongyu/senpi/pull/6925))

### Changed

### Fixed

### Removed

## [2026.11.18-3] - 2026-11-18

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.18-2] - 2026-11-18

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.18] - 2026-11-18

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.17-2] - 2026-11-17

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.17] - 2026-11-17

### Breaking Changes

### Added

- Durable wake link between a hand and the brain that owns its scopes (`createHandWakeLink`, `serveHandWakes`, `HAND_WAKE_LANE`): commit before send, receipt after the inbox commit, re-offer on start and on request, bounded un-acked wakes with durable drop reports (`overflow`, `expired`, `refused`, `malformed`; best-effort `unrecorded`), and a brain-side session check ([#6767](https://github.com/code-yeongyu/senpi/pull/6767))
- The brain side of a hand's wakes: `parseHandWake`, `deliverHandWake` (with the local notifiers' turn guards), `deliverHandDrop`, `scopeSessionCheck` ([#6767](https://github.com/code-yeongyu/senpi/pull/6767))

### Changed

- `createWakeInbox({ onUndeliverable, maxAttempts })`: one wake the loop cannot take is reported and poisoned after its attempts instead of holding every wake behind it ([#6767](https://github.com/code-yeongyu/senpi/pull/6767))

### Fixed

- A remote tool call still pending when the hand link closes ends as `hand_restarted` (its invoke went out, outcome uncertain) or `cancelled` (never sent), not an untyped error ([#6778](https://github.com/code-yeongyu/senpi/pull/6778))
- A device file operation sent before the hand link closed fails `interrupted` with its outcome uncertain instead of `hand_unreachable`; under split-local placement a closed tool call returns the non-error placeholder ([#6783](https://github.com/code-yeongyu/senpi/pull/6783))
- A remote tool call made after its hand link was closed settles at once as `cancelled` (never sent) instead of being sent on the closed link ([#6791](https://github.com/code-yeongyu/senpi/pull/6791))
- A closed hand link no longer acks late replies or re-sends floors when frames still arrive ([#6796](https://github.com/code-yeongyu/senpi/pull/6796))

### Removed

## [2026.11.15-4] - 2026-11-15

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.15-3] - 2026-11-15

### Breaking Changes

### Added

- `@earendil-works/pi-agent-core/read-folders`: the structural read folder without the agent loop or the AI package ([#6740](https://github.com/code-yeongyu/senpi/pull/6740))

### Changed

### Fixed

### Removed

## [2026.11.15-2] - 2026-11-15

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.15] - 2026-11-15

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.13] - 2026-11-13

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.12] - 2026-11-12

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.11] - 2026-11-11

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.10-3] - 2026-11-10

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.10-2] - 2026-11-10

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.10-1] - 2026-11-10

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.10] - 2026-11-10

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.9-2] - 2026-11-09

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.9] - 2026-11-09

### Breaking Changes

### Added

- `AgentOptions.commitStep`: an optional hook that makes each finished model step durable before the loop acts on it, forwarded to every loop run only when set ([#6236](https://github.com/code-yeongyu/senpi/pull/6236))

### Changed

### Fixed

### Removed

## [2026.11.6-3] - 2026-11-08

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.6-2] - 2026-11-07

### Breaking Changes

### Added

### Changed

### Fixed

- Two processes bound to one durable session (same store, same epoch) no longer lose each other's entries: session entries are records in the store's append-only log, so every append is kept in commit order ([#5955](https://github.com/code-yeongyu/senpi/pull/5955)).

### Removed

## [2026.11.6-1] - 2026-11-06

### Breaking Changes

### Added

- The conformance entry exports the `AdmissionLine` type, so a writer outside the package can take a store's single admission line ([#5732](https://github.com/code-yeongyu/senpi/issues/5732))
- `SyncCommit` / `SyncCommitStore`: the memory and Bun SQLite durable stores now offer `commitSync`, a commit that is durable when it returns and throws a refusal on the same call ([#5866](https://github.com/code-yeongyu/senpi/pull/5866)).
- A session store over `DurableStore` (`openSessionStore`, `openSyncSessionStore`, `SessionStoreError`, exported from `@earendil-works/pi-agent-core/conformance`): a session's header and entries with atomic append and rewrite, async on every backend and synchronous on a `SyncCommitStore` ([#5866](https://github.com/code-yeongyu/senpi/pull/5866)).
- `ToolHost` may serve the files of the device it runs calls on: an optional `deviceFiles(scope)`, which the remote ToolHost already provides ([#5869](https://github.com/code-yeongyu/senpi/pull/5869)).
- `isLocalDeviceFiles(files)` and the `LOCAL_DEVICE_FILES` registry symbol: `localDeviceFiles()` objects carry the brand, so an extension can tell a fused session's local filesystem from a split session's file channel ([#6054](https://github.com/code-yeongyu/senpi/pull/6054)).

### Changed

### Fixed

- A tool result whose content JSON cannot carry (for example a BigInt inside a content part) now settles that call as an `isError` tool result naming the problem on the prepared executor, instead of rejecting the whole call with an untyped `TypeError`. Model-issued calls, `pi.executeTool()` and the agent harness all reach it ([#5878](https://github.com/code-yeongyu/senpi/pull/5878)).
- Agent harness tool bodies run on the cleared arguments object again, not the prepared ToolHost's JSON copy of it: a value `prepareArguments` added that JSON would change (a `Date`) reaches the body unchanged, and the body's in-place edits reach `after_tool`'s `args`. Arguments JSON cannot carry (a BigInt, a cycle) now settle as a tool error before the body runs, instead of an untyped `TypeError` ([#5883](https://github.com/code-yeongyu/senpi/pull/5883)).
- Hand conformance cases (KILL-HAND, MULTI-HAND, FAULT-HAND) now pass on a store whose writes confirm only after I/O, such as Durable Object SQLite: the hand rig takes an event-loop turn between transport clock steps, and MULTI-KILL-01 waits for every record to be acknowledged instead of a fixed 200 ms ([#6053](https://github.com/code-yeongyu/senpi/pull/6053))
- Hand conformance cases on a store whose writes confirm after I/O no longer time out: each rig step now takes eight event-loop turns instead of one, enough for a write that confirms after several I/O hops to land before the clock moves ([#6114](https://github.com/code-yeongyu/senpi/issues/6114), [#6115](https://github.com/code-yeongyu/senpi/pull/6115))

### Removed

## [2026.11.5-1] - 2026-11-05

### Breaking Changes

### Added

- The conformance entry exports the `AdmissionLine` type, so a writer outside the package can take a store's single admission line ([#5652](https://github.com/code-yeongyu/senpi/issues/5652))
- `createRemoteToolHost({ filePlanes })`: the planes a pending device file operation may host on its own lane, so a split session can serve a two-sided extension's forwarded tool events for a file operation. Absent, the default, a file operation hosts no nested request, as before. A hand passes each file operation its own nested requester (`HandScope.file` takes it) ([#5664](https://github.com/code-yeongyu/senpi/pull/5664)).
- `DeviceFiles.run`: the memory component's `git` and `lsof` calls run on the device through an allowlisted operation, with no shell, a bounded environment, the hand's `tool_call` handlers, and the git-activity lock held as fd 3 ([#5696](https://github.com/code-yeongyu/senpi/pull/5696))
- Main-entry exports of `createPreparedToolHost` (the prepared pipeline as an in-process ToolHost), `canonicalJson` and `toStoreValue` ([#5738](https://github.com/code-yeongyu/senpi/pull/5738)).
- `AgentLoopConfig.batchStoreFactory` / `AgentOptions.batchStoreFactory`, `openMemoryBatchStore` (a fresh in-memory store per tool batch) and `BatchStoreMissingError` ([#5738](https://github.com/code-yeongyu/senpi/pull/5738)).
- `AgentLoopConfig.afterToolFreeze` / `AgentOptions.afterToolFreeze` (runs once per call after it is frozen, with the arguments object `beforeToolCall` saw and the frozen copy the tool receives), `noPreflightCarry` and `PreflightCarryMissingError` ([#5795](https://github.com/code-yeongyu/senpi/issues/5795)).
- A hand fences a moved session's old owner with an epoch floor (`src/execution/remote-epoch.ts`, brain/hand S35, relay design 4.4): `createHandEpochFence({ ownerOf, durable? })` keeps one floor per execution scope that only the scope's owner raises, one epoch at a time, that never lowers and remembers its owner; with `durable` it persists on the hand's store on the ledger's admission line. `createRemoteExecutor({ fence })` answers `floor` frames and refuses an invoke below the floor (`epoch_fenced`) before anything of it is recorded, opened or run, also inside each step of a call's walk. `createRemoteToolHost({ epoch })` dispatches a scope lane's calls only after the hand acked exactly its epoch; a late or duplicate floor answer cannot change a decided lane, and after a hand restart a pending call is re-sent only once the re-sent floor is acked. Without a ledger the hand re-checks the epoch right before the tool runs, and an acknowledgement is fenced inside its admission slot. A second link's executor on a live hand no longer re-runs restart recovery. Adds the EPOCH, MULTI-EPOCH and KILL-EPOCH conformance cases ([#5739](https://github.com/code-yeongyu/senpi/pull/5739)).
- Loop-hook link for a loop that runs away from the user's machine: `createLoopHookHost` sends each hooked loop event to the user's machine (`serveLoopHooks`) and resolves with its result before the provider request. While that machine is offline the call waits and resumes exactly once. A call the previous process never started is sent again with the same ID; one it started is never re-run and ends `LoopHookRestartedError`. KILL-HOOK-01..05 conformance cases are registered and exported from `./conformance` ([#5741](https://github.com/code-yeongyu/senpi/pull/5741)).
- `AgentLoopConfig.commitStep` (optional): called once per model step after its provider tool results are emitted and before the loop ends the turn or dispatches tools; a rejection ends the run with that error. Plus the `ModelEgress` route types, `StepCommitError` and `isStepCommitError` ([#5857](https://github.com/code-yeongyu/senpi/pull/5857))
- `AgentHarnessOptions.onExecutionPipeline`: every harness tool body now runs on the in-process prepared ToolHost, and this sink receives one `{ pipeline: "prepared", toolCallId }` receipt per call, as `Agent.onExecutionPipeline` does ([#5859](https://github.com/code-yeongyu/senpi/pull/5859)).
- Added the session plane (`src/execution/plane-session.ts`): `createSplitToolHost()` runs each call to a tool declared `runs: "brain"` on the loop's own pipeline (`createLoopToolHost()`) and every other call on the hand, keeping the batch's mode and the model's source order; `serveSessionPlane()` / `createSessionPlaneClient()` let a hand-run tool ask the brain that owns its call for a loop-side tool call, and refuse any tool that is not loop-side. Added the thread chain count (`src/execution/chain-count.ts`): a chain call carries its hop count and is refused with `chain_count_limit` only past a count the user set; unset means unlimited, and there is no cost limit ([#5882](https://github.com/code-yeongyu/senpi/pull/5882)).

### Changed

- An agent loop with no `toolHost` runs model-issued tool batches on the prepared pipeline (batch coordinator + prepared executor) instead of its own scheduler. The package entry's `Agent`, `agentLoop`, `agentLoopContinue`, `runAgentLoop` and `runAgentLoopContinue` supply `openMemoryBatchStore` unless a factory is passed, so existing callers change nothing. A batch that repeats a tool call ID runs each block as its own call, as the removed scheduler did ([#5796](https://github.com/code-yeongyu/senpi/issues/5796)). The package entry also supplies `noPreflightCarry` unless an `afterToolFreeze` is passed. The loop core alone refuses a tool batch with `BatchStoreMissingError` when no factory is configured and with `PreflightCarryMissingError` when no `afterToolFreeze` is configured ([#5738](https://github.com/code-yeongyu/senpi/pull/5738), [#5795](https://github.com/code-yeongyu/senpi/issues/5795)).

### Fixed

### Removed

- The agent loop's own tool scheduler; every tool batch without a `toolHost` runs on the prepared pipeline ([#5738](https://github.com/code-yeongyu/senpi/pull/5738)).

## [2026.11.4-2] - 2026-11-04

### Breaking Changes

### Added

- `ToolHostOptions.local` (the loop's context and assistant message, for a ToolHost running in the loop's process) and main-entry exports of `createBatchCoordinator`, `createExecutionLedger`, `createMemoryStoreMedium`, `openMemoryStore`, `createAdmissionLine` and `withToolNameCorrection` ([#5657](https://github.com/code-yeongyu/senpi/pull/5657)).
- `DeviceFiles`: extension code reaches the device's files through one channel, the local filesystem on a fused session and the hand's disk, through its grant, `tool_call` handlers and filesystem policy, on a split session ([#5691](https://github.com/code-yeongyu/senpi/pull/5691))

### Changed

### Fixed

### Removed

## [2026.11.4-1] - 2026-11-04

### Breaking Changes

### Added

- Added the model plane (`src/execution/plane.ts`, `src/execution/plane-model.ts`): a call running on a hand can ask the brain that owns it for a model completion over the call's own scope lane. The brain admits a nested request only while its parent call is live on that lane, serves each request once (a replay gets the same answer), aborts it with its parent, and keeps only a model's provider and ID, context and sampling options from the hand's request. `createRemoteToolHost()` takes optional `planes`; `HandCall.nested` carries the call's nested requests. Nothing serves or calls a plane yet ([#5640](https://github.com/code-yeongyu/senpi/pull/5640)).
- Exported the helpers that turn a finished tool call into its `tool_execution_update` / `tool_execution_end` events and its result message (`src/execution/tool-outcome-events.ts`): `createErrorToolResult`, `emitToolExecutionUpdate`, `emitToolExecutionEnd`, `createToolResultMessage`, `emitToolResultMessage`, `shouldTerminateToolBatch`. The agent loop uses the same functions, unchanged ([#5648](https://github.com/code-yeongyu/senpi/pull/5648)).
- A sequential mode for the durable batch coordinator (`createSequentialCoordinator`), with the SEQ-01 and MULTI-FAIR-02 conformance cases; nothing selects it yet ([#5661](https://github.com/code-yeongyu/senpi/issues/5661))
- Consent mechanics for cross-machine executions on the durable batch coordinator: Gate A on the raw call, Gate B on the frozen call, durable answers, and the CONSENT-01/02 conformance cases. Nothing configures consent yet ([#5663](https://github.com/code-yeongyu/senpi/issues/5663))
- Nested admission on the brain that owns a parent execution (`createNestedAdmission`), with the NEST-01..09, CANCEL-01..02 and KILL-NEST-01..03 conformance cases. Nothing routes nested requests to it yet ([#5669](https://github.com/code-yeongyu/senpi/issues/5669))
- Durable wakes from a hand to the brain that owns its scope (`createWakeOutbox`, `createWakeInbox`: commit before send, dedup by event id, ack after commit, re-offer, 7-day retention), with the WAKEX-01..07 and KILL-WAKEX-01..06 conformance cases. Nothing configures it yet ([#5675](https://github.com/code-yeongyu/senpi/issues/5675))
- A durable scope lifecycle for split endpoints (`createScopeLifecycle`: commit-before-next-call, issuer-only close, forced close writes outcomes first, the idle TTL spares live scopes), with the LIFECYCLE-01..03, SCOPE-01..02 and MULTI-LIFE-01 conformance cases. Nothing routes lifecycle to it yet ([#5681](https://github.com/code-yeongyu/senpi/issues/5681))

### Changed

- The conformance case that resends a lost transport frame on its own lane's deadline is now `MULTI-FAIR-03` (was `MULTI-FAIR-02`, now the sequential fairness case); its behavior is unchanged ([#5661](https://github.com/code-yeongyu/senpi/issues/5661))

### Fixed

- A sequential run whose call ABORTs on a blocked preparation outcome now replays the later calls as an interrupted preparation, as one batch does ([#5663](https://github.com/code-yeongyu/senpi/issues/5663))

### Removed

## [2026.11.3-3] - 2026-11-03

### Breaking Changes

### Added

- Added a batch coordinator that runs a tool batch as a durable two-step decision across executors (manifest, source-ordered prepare, one decision, release by dependencies) with brain-crash recovery, plus portable BATCH, REPLAY and KILL-BATCH conformance cases and a reference batch executor ([#5429](https://github.com/code-yeongyu/senpi/pull/5429)).
- Added `createRemoteToolHost()` and `createRemoteExecutor()` (`src/execution/remote-tool-host.ts`, `src/execution/remote-executor.ts`): a `ToolHost` that runs a session's tool calls on a hand over the durable-core `Transport`, one lane per execution scope, and the hand's side that runs them, each execution ID at most once and each scope bound to its root. The reference transport (`createReliableTransport`, `createInProcessNetwork`, `localEndpoint`) and the `Transport` types are exported from the package root. Nothing selects the remote ToolHost yet ([#5483](https://github.com/code-yeongyu/senpi/pull/5483)).
- Added `createHandLedger()` (`src/execution/remote-hand-ledger.ts`): a hand's durable record of its calls on the execution ledger, so a hand killed mid-call never runs the call again and the session always gets an outcome. `createRemoteToolHost()` takes a required `placement` (`"split-local"`: an interrupted call gets today's placeholder result; `"cross-machine"`: a `hand_restarted` outcome, uncertain once effects were possible). Adds the KILL-HAND, MULTI-HAND/MULTI-KILL and FAULT-HAND conformance cases, exported from `./conformance`. Nothing creates a hand yet ([#5513](https://github.com/code-yeongyu/senpi/pull/5513)).
- A hand checks the sender's capability grant offline before running a call (`src/execution/grant-verify.ts`): `createGrantVerifier()` requires the exact 0009 row `(peer, this hand, workspace, execute)` from an installed snapshot of the verified roster, places the call's canonical root in a configured workspace by whole path components (default label `omo`), refuses an expired or missing snapshot, ignores a rolled-back one and re-checks running calls on replacement. `createRemoteExecutor()` takes a required `authority` (`{ kind: "self" }` or a peer with its verifier); a refused call is never recorded, opened or run ([#5659](https://github.com/code-yeongyu/senpi/pull/5659)).

### Changed

### Fixed

- Fixed `NodeExecutionEnv.listDir` failing the whole listing when another process removed an entry after it was read, so listing sessions no longer fails with `ENOENT` while a Session worker releases its session lock ([#5615](https://github.com/code-yeongyu/senpi/pull/5615)).

### Removed

## [2026.11.3-2] - 2026-11-03

### Breaking Changes

### Added

- Added a `block` event to the execution ledger: an executor records a preparation that ended without a frozen call as a durable `blocked` outcome, so a re-sent prepare after a restart gets the stored reply ([#5428](https://github.com/code-yeongyu/senpi/pull/5428)).

### Changed

### Fixed

### Removed

## [2026.11.3-1] - 2026-11-03

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.2-3] - 2026-11-02

### Breaking Changes

### Added

- Produce conformance candidate archives containing a packed agent export and its same-commit implementation sources ([#5059](https://github.com/code-yeongyu/senpi/pull/5059)).

### Changed

### Fixed

- Harness compaction, branch-summary and turn requests now carry the session working directory, so providers that require it (such as Anthropic Subscription) no longer reject them ([#5257](https://github.com/code-yeongyu/senpi/pull/5257))
- `streamProxy` accepts `message_tool_arguments_reset`: it replaces the tool call's raw arguments, so a delta at offset 0 carrying the whole prefix no longer doubles them ([#5300](https://github.com/code-yeongyu/senpi/issues/5300))

### Removed

## [2026.11.2-2] - 2026-11-02

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.11.02-1] - 2026-11-02

### Breaking Changes

### Added

- Added an unprepared, scoped ToolHost batch boundary with the existing in-process scheduler as its default ([#5030](https://github.com/code-yeongyu/senpi/pull/5030)).

### Changed

### Fixed

### Removed

## [2026.10.31-2] - 2026-10-31

### Breaking Changes

### Added

- Added an execution ledger with durable endpoint transitions, lease and restart recovery, and portable ledger conformance cases ([#5004](https://github.com/code-yeongyu/senpi/pull/5004)).

### Changed

### Fixed

### Removed

## [2026.10.31-1] - 2026-10-31

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.30-2] - 2026-10-30

### Breaking Changes

### Added

### Changed

- Compaction relies on declared message and tool-call argument types instead of redundant assertions; runtime behavior is unchanged ([#4979](https://github.com/code-yeongyu/senpi/pull/4979)).

### Fixed

### Removed

## [2026.10.30-1] - 2026-10-30

### Breaking Changes

### Added

- `@earendil-works/pi-agent-core/testing/win32-sim`: a win32 simulation profile for code-level Windows tests ([#4510](https://github.com/code-yeongyu/senpi/pull/4510))
- `@earendil-works/pi-agent-core/conformance`: the durable-core conformance case registry, a suite hash over case IDs and implementation hashes, a manifest export, and a suite runner that reports pass or fail per case and never skips ([#4727](https://github.com/code-yeongyu/senpi/pull/4727), fixes [#4726](https://github.com/code-yeongyu/senpi/issues/4726)).
- Durable core: the DurableStore contract (atomic commit with adopt-on-durable, owner-epoch claim that raises the epoch by exactly one, ID minting, record and document scans, claim + import between hosts), an in-memory backend, the single admission line above the store, and the STORE-01..07 and KILL-STORE-01..06 conformance cases, registered in the `@earendil-works/pi-agent-core/conformance` registry and exported from it with the store contract and the host adapter interface, so other packages' host adapters run the same cases ([#4730](https://github.com/code-yeongyu/senpi/pull/4730), fixes [#4729](https://github.com/code-yeongyu/senpi/issues/4729)).
- Durable core: the WakeHost contract (a recovery alarm armed before admitted work and kept armed while any admission is in flight, so a concurrent update or fire cannot clear it before the work commits, updated from the loop's wake after each commit, re-armed before resume on fire, and a fallback on every new instance), a Bun timer host serving many sessions with alarms persisted in each session's DurableStore under the owner epoch and re-checked across machine sleep, and the WAKE-01..03, WAKE-RET-01, KILL-WAKE-01..08 and MULTI-HOST-01 conformance cases, registered in the `@earendil-works/pi-agent-core/conformance` registry and exported from it together with the WakeHost contract, the Bun timer host, the store-backed alarm persistence, the wake conformance adapter types and manual timers, so other hosts run the same cases ([#4735](https://github.com/code-yeongyu/senpi/pull/4735), fixes [#4733](https://github.com/code-yeongyu/senpi/issues/4733)).
- Durable core: the Transport contract (opaque frames on named lanes with per-lane order, exactly-once delivery, resume from each lane's last ACK after the carrier re-attaches, per-lane backpressure, and a per-lane retransmit deadline, so ACK progress on one lane never postpones a lost frame's resend on another) with a carrier seam, a reference transport over an in-process carrier addressed by local endpoints (owner-only Unix sockets on POSIX, named pipes on Windows), and the TRANSPORT-01..03, MULTI-LANE-01, MULTI-FAIR-01..02 and FAULT-TRANSPORT-01..05 conformance cases with five deterministic fault profiles, exported with the adapter types from `@earendil-works/pi-agent-core/conformance` ([#4741](https://github.com/code-yeongyu/senpi/pull/4741), fixes [#4738](https://github.com/code-yeongyu/senpi/issues/4738)).

### Changed

### Fixed

- Share tree-sitter runtime initialization across concurrent grammar loads, including uncached parsers, and serialize different runtime paths through pending grammar loads. Retain missing-grammar cache entries and allow later loads after failures without evicting newer cache entries ([#4752](https://github.com/code-yeongyu/senpi/pull/4752)).

### Removed

## [2026.10.27-2] - 2026-10-27

### Breaking Changes

### Added

- Assistant stream-start events carry an optional `streaming` marker so consumers can distinguish live model streams from prepared and synthetic messages ([#4231](https://github.com/code-yeongyu/senpi/pull/4231)).

### Changed

### Fixed

### Removed

## [2026.10.27-1] - 2026-10-26

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.26-2] - 2026-10-26

### Breaking Changes

### Added

- Empty-assistant recovery forwards captured records for the kept attempt only, so recovered streams (including Claude models) reach the internal agent channel ([#4307](https://github.com/code-yeongyu/senpi/pull/4307))

### Changed

### Fixed

### Removed

## [2026.10.26-1] - 2026-10-26

### Breaking Changes

### Added

- An internal-only, ordered agent channel carries captured stream records; public listeners and extensions do not see it and their events are unchanged ([#4277](https://github.com/code-yeongyu/senpi/pull/4277))

### Changed

### Fixed

### Removed

## [2026.10.25-4] - 2026-10-25

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.25-3] - 2026-10-25

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.25-2] - 2026-10-25

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.25-1] - 2026-10-25

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.24-4] - 2026-10-24

### Breaking Changes

### Added

### Changed

### Fixed

- Settle response stop reasons before `message_end` so `turn_end` handlers resolve the persisted assistant entry when a provider ends with `stop` and pending tool calls or `toolUse` without tool calls ([#3029](https://github.com/code-yeongyu/senpi/issues/3029)).

### Removed

## [2026.10.24-3] - 2026-10-24

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.24-2] - 2026-10-24

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.24-1] - 2026-10-24

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.23-1] - 2026-10-23

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.21-3] - 2026-10-22

### Breaking Changes

### Added

### Changed

### Fixed

- Harness compaction uses request-level context when a provider reports cumulative billing for multiple internal requests ([omo#10792](https://github.com/code-yeongyu/oh-my-openagent/issues/10792)).

### Removed

## [2026.10.21-2] - 2026-10-22

### Breaking Changes

### Added

- Every assistant response the agent loop streams carries `timing`: when the request was issued, its first and last streamed token, when it ended, and its streamed generation time. It is saved with the session, so time to first token and a reply's generation rate can be shown after a reload and by RPC clients ([#3879](https://github.com/code-yeongyu/senpi/issues/3879)).

- A run that fails on an error from the `queuedInputPort` (`claim`, `release`, `commitConsumption`) ends with a failure message marked `failureSource: "local"`, so callers can tell a local failure from a provider one ([#3866](https://github.com/code-yeongyu/senpi/issues/3866)).

### Changed

### Fixed

### Removed

## [2026.10.21-1] - 2026-10-21

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.20-1] - 2026-10-20

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.19-2] - 2026-10-20

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.19-1] - 2026-10-19

### Breaking Changes

### Added

### Changed

### Fixed

- The `pico3` harness bash tool no longer SIGKILLs its own process group when a run is aborted after `bash` failed to start (Node < 24.22 / 26.10 signals the caller's group for a child without a pid) ([#3706](https://github.com/code-yeongyu/senpi/issues/3706)).

### Removed

## [2026.10.19] - 2026-10-19

### Breaking Changes

### Added

- `AgentOptions.queuedInputPort`: the owner of queued input claims every drain, releases every restore, and commits consumption before any queued message reaches a provider request; a rejected commit keeps it queued ([#3549](https://github.com/code-yeongyu/senpi/issues/3549)).

### Changed

### Fixed

### Removed

## [2026.10.18-1] - 2026-10-18

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.18] - 2026-10-18

### Breaking Changes

### Added

### Changed

### Fixed

- A turn you stop with a reason (`abort("user stop")`, or an object with a `message`) shows that reason, capped at 500 characters, not "Request was aborted" ([#3510](https://github.com/code-yeongyu/senpi/issues/3510)).
- A turn you stop while its context transform or API key lookup is still running ends with your stop, not with "Provider stream start timed out" and advice to raise a timeout setting ([#3481](https://github.com/code-yeongyu/senpi/issues/3481)).

### Removed

## [2026.10.16-4] - 2026-10-16

### Breaking Changes

### Added

### Changed

### Fixed

- Aborting a turn while its context transform or API key lookup is still running behaves as it did before the start bound covered that work: the request still goes out with the aborted signal and the turn ends aborted; the bound only ends a step that nothing else ended.

- A turn no longer waits forever when the context transform, the API key lookup or the provider's stream function never finishes: the start bound (or the idle bound when none is set) now covers that work and ends the turn with a provider timeout ([#3471](https://github.com/code-yeongyu/senpi/issues/3471)).

### Removed

## [2026.10.16-3] - 2026-10-16

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.16-2] - 2026-10-16

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.16] - 2026-10-16

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.15] - 2026-10-15

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.13] - 2026-10-13

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.12] - 2026-10-12

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.11] - 2026-10-11

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.10-12] - 2026-10-10

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.10-11] - 2026-10-09

### Breaking Changes

### Added

### Changed

### Fixed

- On Windows, `NodeExecutionEnv` stops a command's process tree without `taskkill /T`: the tree is computed from creation times and each process is ended by pid, so an older, unrelated process holding a recycled parent pid is never killed ([#2999](https://github.com/code-yeongyu/senpi/issues/2999)).

### Removed

## [2026.10.10-10] - 2026-10-09

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.10-9] - 2026-10-08

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.10-8] - 2026-10-08

### Breaking Changes

### Added

### Changed

### Fixed

- Terminal assistant messages preserve a structural retry diagnostic when request preparation fails on transient OAuth refresh ([#2893](https://github.com/code-yeongyu/senpi/issues/2893)).

### Removed

## [2026.10.10-6] - 2026-10-07

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.10-5] - 2026-10-07

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.10-4] - 2026-10-06

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.10-3] - 2026-10-06

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.10-2] - 2026-10-05

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.10] - 2026-10-05

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.9] - 2026-10-04

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.8] - 2026-10-04

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.7] - 2026-10-04

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.6] - 2026-10-04

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.5] - 2026-10-03

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.4] - 2026-10-03

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.3] - 2026-10-03

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.2] - 2026-10-02

### Breaking Changes

### Added

### Changed

### Fixed

- In `one-at-a-time` follow-up and steering modes, consecutive queued non-user messages (custom notices) are delivered together in one turn; user messages are still delivered one per turn and in order ([#2508](https://github.com/code-yeongyu/senpi/issues/2508)).

### Removed

## [2026.10.1-3] - 2026-10-01

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.1-2] - 2026-10-01

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.10.1] - 2026-10-01

### Breaking Changes

- Removed the inherited `AgentOptions.shouldStopAfterTurn` and `AgentLoopConfig.shouldStopAfterTurn`. Use `finishTurn` and return `{ action: "end" }` to stop after the completed turn. `finishTurn` runs after the assistant message and every tool result are finalized and before `turn_end`, and its decision applies after `turn_end`. It also runs for error and aborted responses, which stay hard exits, so guard them to keep the old normal-response-only behavior:

  ```ts
  finishTurn: async (turn, signal) => {
    if (turn.message.stopReason === "error" || turn.message.stopReason === "aborted") return;
    return (await shouldStop(turn, signal)) ? { action: "end" } : undefined;
  },
  ```

- The inherited `StreamFn` now receives the branded `TranscriptContext` instead of `Context`, so custom stream functions find the system prompt as the leading system message of `context.messages` (read it with `getCurrentSystemPrompt()`) because there is no `systemPrompt` field.

### Added

- Added the inherited `prepareRequest` hook, which runs before every provider request, including the first. Return `{ context: { ...context, messages: persistedMessages } }` to install canonical context after already-selected input is emitted, without another queue poll.

- Added the inherited `finishTurn` hook. Return `{ action: "end" }` to end a normal run after `turn_end`, `undefined` to keep normal scheduling, or `{ action: "continue" }` to make sure one more provider request happens.

- Added the inherited `Agent.peekQueuedMessages()`, which previews the next queue-selected batch without consuming it.

- Added the inherited `onProviderStreamEvent` agent option, passed to provider streams so callers can observe parsed provider events before normalization ([#9784](https://github.com/earendil-works/pi/issues/9784), [#9901](https://github.com/earendil-works/pi/pull/9901) by [@davidbrai](https://github.com/davidbrai)).

- The agent loop records the requested thinking level as `thinkingLevel` on each assistant message (inherited).

### Changed

### Fixed

- Fixed inherited harness reads misclassifying text files that begin with `GIF` as images ([#9755](https://github.com/earendil-works/pi/issues/9755)).

### Removed

## [2026.9.30] - 2026-09-30

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.29-5] - 2026-09-29

### Breaking Changes

### Added

### Changed

### Fixed

- Published Node bundles now load their embedded JavaScript tree-sitter grammar for structural reads instead of silently falling back to the heuristic folder. ([#2032](https://github.com/code-yeongyu/senpi/issues/2032))

### Removed

## [2026.9.29-4] - 2026-09-29

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.29-3] - 2026-09-29

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.29-2] - 2026-09-29

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.29] - 2026-09-29

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.28-7] - 2026-09-28

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.28-6] - 2026-09-28

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.28-5] - 2026-09-28

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.28-4] - 2026-09-28

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.28-3] - 2026-09-28

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.28-2] - 2026-09-28

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.28] - 2026-09-28

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.27-4] - 2026-09-27

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.27-3] - 2026-09-27

### Breaking Changes

### Added

- `AgentState.providerDiagnostic` mirrors the structured provider failure family of the turn that set `errorMessage`, and terminal failure messages synthesized from a thrown provider error keep the diagnostic its adapter attached. ([#2197](https://github.com/code-yeongyu/senpi/issues/2197))

### Changed

### Fixed

### Removed

## [2026.9.27-2] - 2026-09-27

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.27] - 2026-09-27

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.26] - 2026-09-26

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.25] - 2026-09-25

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.24-3] - 2026-09-24

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.24-2] - 2026-09-24

### Breaking Changes

### Added

- `AgentState.declaredTools` / `AgentContext.declaredTools`: a superset of the active tools to declare to models that accept an allowed-tools restriction. The provider receives the declared tools plus `activeToolNames`; calls still resolve against the active tools only. ([#2095](https://github.com/code-yeongyu/senpi/issues/2095))

### Changed

### Fixed

- Tool-call name correction is more lenient about case and namespaces. A call resolves to the single matching registered tool when it differs only by a recased full name (`MCP__srv__tool` for `mcp__srv__Tool`), a namespace whose id contains underscores (`mcp__my_server__Memory` for `memory`), or a missing namespace the registered tool carries (`create_issue` for `mcp_github_create_issue`). Names that match more than one tool still fail. ([#2111](https://github.com/code-yeongyu/senpi/issues/2111))
- A tool call whose `mcp__<id>__` gateway namespace prefix is capitalized, such as `Mcp__686f__Eval` or `MCP__686f__Eval`, now resolves to the unique registered tool the same way `mcp__686f__Eval` does, instead of failing with `Tool <name> not found`. Replayed native tool-search references with a capitalized prefix fold onto the request's tools the same way. ([#2104](https://github.com/code-yeongyu/senpi/issues/2104))

### Removed

## [2026.9.24] - 2026-09-24

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.23-5] - 2026-09-23

### Breaking Changes

### Added

### Changed

### Fixed

- `tool_execution_start` names the tool a call resolves to, matching `tool_execution_end` and the tool result, and the `[auto-corrected]` tool-name notice is a model-only text part. ([#2064](https://github.com/code-yeongyu/senpi/issues/2064))

### Removed

## [2026.9.23-4] - 2026-09-23

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.23-3] - 2026-09-23

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.23-2] - 2026-09-23

### Breaking Changes

### Added

### Changed

### Fixed

- A tool call whose name differs from a registered tool only by a `mcp__<id>__` gateway namespace, letter case, or `-`/`_` separators now runs that tool when exactly one tool matches, instead of failing with `Tool <name> not found`. Hooks, events and the tool result carry the registered name, and the result starts with an `[auto-corrected]` note. Ambiguous names still fail. ([#2025](https://github.com/code-yeongyu/senpi/issues/2025))

### Removed

## [2026.9.23] - 2026-09-23

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.22-4] - 2026-09-22

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.22-3] - 2026-09-22

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.22-2] - 2026-09-22

### Breaking Changes

### Added

### Changed

### Fixed

- Preparing a tool call's arguments no longer rewrites the assistant message the model actually produced. Shims that normalize in place — the `eval` run summary clamp and the `edit` tool's `edits` coercion — now run against a detached copy. On the `claude-sdk-oauth` lane this removes the dominant cause of `Session continuity lost - resent the full conversation (assistant_rewritten)`, where a clamped summary made an otherwise unchanged turn look rewritten and forced a full-history re-send. ([#1472](https://github.com/code-yeongyu/senpi/issues/1472))

### Removed

## [2026.9.22] - 2026-09-21

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.21-2] - 2026-09-21

### Breaking Changes

### Added

### Changed

- Updated the test runner to Vitest 5.0.1 and V8 coverage to @vitest/coverage-v8 5.0.1, and migrated session timing benchmarks to the new benchmark API. ([#1895](https://github.com/code-yeongyu/senpi/issues/1895))

### Fixed

### Removed

## [2026.9.21] - 2026-09-21

### Breaking Changes

### Added

### Changed

- Updated the bundled dependencies: typebox 1.3.27 -> 1.3.34, ignore 7.0.8 -> 7.0.9 and yaml 2.9.0 -> 2.9.1. ([#1895](https://github.com/code-yeongyu/senpi/issues/1895))

### Fixed

### Removed

## [2026.9.20] - 2026-09-20

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.19-2] - 2026-09-19

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.19] - 2026-09-19

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.18-6] - 2026-09-18

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.18-5] - 2026-09-18

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.18-4] - 2026-09-18

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.18-3] - 2026-09-18

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.18-2] - 2026-09-18

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.18] - 2026-09-18

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.17-4] - 2026-09-17

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.17-3] - 2026-09-17

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.17-2] - 2026-09-17

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.17] - 2026-09-17

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.16-3] - 2026-09-16

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.16-2] - 2026-09-16

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.16] - 2026-09-16

### Breaking Changes

### Added

- Added structural read folders and a segmented read view, exported as `selectedReadFolder`, `createDefaultReadSummary`, `createSegmentedReadView` and the `ReadFolder` type. A folder is a pure, synchronous lexer over TS/JS/JSON that marks foldable interiors (bodies of four or more lines, comments of six or more) and refuses any fold that overlaps a declaration header: class heritage, decorators, parameter lists, return types, arrow-return object types, computed member names, destructuring targets and nested declaration headers stay visible, and class bodies made only of fields, static blocks or accessors are never folded. Ambiguous lexical input (unproved type-operator or angle syntax, unclosed literals, unicode-set regexes) yields `parse_failure` instead of a partial fold. The view keeps exact source slices, inserts an ellipsis line per elision and lists numeric `offset`/`limit` rereads in its footer; it unfolds breadth-first until 50 source lines are visible and returns `no_summary` for inputs under 100 lines, oversized skeletons or views with no byte saving. No parser runtime, WASM or subprocess is added ([#1639](https://github.com/code-yeongyu/senpi/issues/1639)).

### Changed

- Default `read` calls on eligible `.json` files now return the structural view. TypeScript and JavaScript stay raw: the measured candidate missed the required median saving for both, so only JSON is selected in the frozen `READ_FOLDER_SELECTION`. Explicit `offset`/`limit` requests, truncated input, markdown and `.txt` keep the verbatim path. `createReadTool()` with no options uses `selectedReadFolder`; passing an options object without `folder` reads raw, and a custom folder can be injected. The tool also honors an abort that arrives while the file bytes are being read ([#1639](https://github.com/code-yeongyu/senpi/issues/1639)).

### Fixed

- The empty-assistant recovery wrapper (`withEmptyAssistantRecovery`) no longer withholds a wrapped model's thinking until its first visible text or tool call. The attempt now starts forwarding on the first meaningful content event (a non-blank `thinking_delta`, a visible `text_delta`, `toolcall_start`, or a `text_end`/`thinking_end` with content), so reasoning streams live and the assistant `message_start` reaches subscribers when the provider's `start` event does. The Kimi XTML lane is the one exception: its thinking channel is where misrouted text tool calls land and `recoverKimiXtmlThinking` only rewrites the finished message, so a leaked protocol fragment forwarded live could not be retracted; that lane keeps the buffered contract. An attempt that never forwarded anything keeps the existing silent retry and bounded "twice" errors. An attempt that had already forwarded reasoning and then stopped empty (or reported `tool_use` without a tool call) is no longer replayed inside the stream; it ends as a retryable `error` that keeps the streamed content and carries the `empty_assistant_response_recovery` / `empty_tool_use_response_recovery` diagnostic with `{ retries: 0, forwarded: true }`, and the session's turn retry re-requests it ([#1733](https://github.com/code-yeongyu/senpi/issues/1733)).

### Removed

## [2026.9.15-2] - 2026-09-15

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.15] - 2026-09-15

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.13-2] - 2026-09-13

### Breaking Changes

### Added

### Changed

### Fixed

- `convertToLlm` still drops failed assistant turns, but `dropFailedAssistantTurns` is imported from `@earendil-works/pi-ai/utils/drop-failed-assistant-turns` so the `./harness/session` entry stays off the AI barrel.

### Removed

## [2026.9.13] - 2026-09-13

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.12-3] - 2026-09-12

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

- Removed the withdrawn manual-drive configuration, action inspection methods, action outcomes, and snapshot action field from `AgentHarness`; the harness now runs on upstream's runtime/drive generation.

## [2026.9.12-2] - 2026-09-12

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.12] - 2026-09-12

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.11] - 2026-09-11

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.10-2] - 2026-09-10

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.10] - 2026-09-10

### Breaking Changes

### Added

### Changed

### Fixed

- A tool result returned with `isError: true` is now treated as a tool error: `tool_execution_end.isError` and the `toolResult` message carry the flag while `content` and `details` stay intact, so structured failures (team, memory, terminal tools) render and report as failures instead of successes. `AgentToolResult` declares the optional `isError` field.

### Removed

## [2026.9.9-2] - 2026-09-09

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.9] - 2026-09-09

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.8] - 2026-09-08

### Breaking Changes

### Added

### Changed

### Fixed

- Recover a provider response that reports the `tool_use` stop reason while carrying no tool-call block. The turn is retried once on models that already use stream recovery, and the contradictory terminal state is demoted to a coherent stop for every model, so a lost tool call no longer ends the turn silently.

### Removed

## [2026.9.7-2] - 2026-09-07

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.7] - 2026-09-07

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.6] - 2026-09-06

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.5-3] - 2026-09-05

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.5-2] - 2026-09-05

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.5] - 2026-09-05

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.4-3] - 2026-09-04

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.4-2] - 2026-09-04

### Breaking Changes

### Added

### Changed

### Fixed

- Fixed proxied assistant responses dropping persisted provider-native thinking levels.
- Fixed the write tool reporting UTF-16 code-unit counts as byte counts by removing the misleading count ([#8979](https://github.com/earendil-works/pi/issues/8979)).
- Fixed Windows `NodeExecutionEnv` aborts crashing when `taskkill.exe` is unavailable on `PATH` ([#6596](https://github.com/earendil-works/pi/issues/6596)).

- Fixed queued steering and follow-up messages still reaching the provider after a queue clear on a terminating continuation: the terminating continuation boundary now runs before the drained queue is refreshed, so a clear or replacement at `turn_start` wins over pending input.
- Fixed `prepareNextTurn` and `prepareNextTurnWithContext` being skipped on completed turns without tool calls: the next-turn preparation now runs after every completed assistant turn that can reach the preparation boundary, including a normal stop response, while the terminating queue boundary and ownership refresh are preserved before a continuation provider request.
- Fixed next-turn compaction firing on completed turns that will not reach the provider: compaction is now gated on real provider admission (a tool continuation or queued message actually being admitted), while the next-turn callback keeps running on every completed turn and the late queue re-sample and one bounded callback replay after compaction are retained.

- The harness `convertToLlm` (`packages/agent/src/harness/messages.ts`) now drops assistant turns with `stopReason` `error` or `aborted`, and the tool results orphaned by that drop, from its output via the shared `dropFailedAssistantTurns` from `@earendil-works/pi-ai`, so compaction, branch summarization, and any consumer building an LLM request from the converted list never replay a failed provider turn's partial text or unexecuted tool calls. A call id re-declared by a kept assistant keeps its result.

### Removed

## [2026.9.4] - 2026-09-04

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.3-3] - 2026-09-03

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.3-2] - 2026-09-03

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.3] - 2026-09-03

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.2-4] - 2026-09-02

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.2-3] - 2026-09-02

### Breaking Changes

### Added

### Changed

### Fixed

- Provider stream-start timeout errors now name `retry.provider.streamStartTimeoutMs` and explain that `0` disables the guard.

### Removed

## [2026.9.2-2] - 2026-09-02

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.9.2] - 2026-09-02

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.31] - 2026-08-31

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.30-3] - 2026-08-30

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.30-2] - 2026-08-30

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.30] - 2026-08-30

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.29] - 2026-08-29

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.28-2] - 2026-08-28

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.28] - 2026-08-28

### Breaking Changes

### Added

- Harness tool contexts accept an optional `postMutate` hook. It runs inside the file mutation queue immediately after `write` or `edit` commits its bytes, so a formatter or normalizer can adjust the file as an atomic part of the same mutation. `edit` recomputes its diff and unified patch against the post-hook file contents whenever the hook may have touched the file, and a rejecting hook is reported as an appended warning note rather than discarding the landed write. Tool behavior is unchanged when no hook is supplied.

### Changed

### Fixed

### Removed

## [2026.8.27] - 2026-08-27

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.26-2] - 2026-08-26

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.26] - 2026-08-26

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.25] - 2026-08-25

### Breaking Changes

### Added

### Changed

### Fixed

- Fixed single-object `edit` tool inputs failing validation by accepting them as one-edit arrays ([#7835](https://github.com/earendil-works/pi/issues/7835)).
- Fixed root Markdown files such as `README.md` and `AGENTS.md` in skill directories being reported as broken skills unless they declare valid skill frontmatter ([#7805](https://github.com/earendil-works/pi/issues/7805)).
### Removed

## [2026.8.24] - 2026-08-24

### Breaking Changes

### Added

### Changed

- Updated the shared TypeBox runtime to 1.3.18, keeping agent schemas aligned with the protocol, AI, coding-agent, and codemode packages.

### Fixed

### Removed

## [2026.8.23] - 2026-08-23

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.22-2] - 2026-08-22

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.22] - 2026-08-22

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.21-3] - 2026-08-21

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.21-2] - 2026-08-21

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.21] - 2026-08-21

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.20-2] - 2026-08-20

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.20] - 2026-08-20

### Breaking Changes

### Added

### Changed

### Fixed

- Provider idle after completed Cursor tools (or buffered exec results) now ends the turn as `stop` instead of hanging until `StreamIdleTimeoutError` ([#999](https://github.com/code-yeongyu/senpi/pull/999) by [@leeseunguk](https://github.com/leeseunguk)).
- Cursor often ends a turn as `stop` while the assistant message still contains toolCall blocks. Those turns now continue as `toolUse` so pending tools run instead of being dropped ([#1016](https://github.com/code-yeongyu/senpi/pull/1016) by [@leeseunguk](https://github.com/leeseunguk)).
- Cursor exec handler factories now receive the owning run's abort signal instead of the per-request
  idle-timeout controller, so native Cursor exec tool calls pass the run-ownership check again instead
  of failing every call with `Tool execution has no active run` ([#1002](https://github.com/code-yeongyu/senpi/pull/1002) by [@HeiTuz](https://github.com/HeiTuz)).

### Removed

## [2026.8.19] - 2026-08-19

### Breaking Changes

### Added

### Changed

### Fixed

- Aborting a run now releases a tool call that ignores its abort signal and never settles. Tool execution races the run's abort signal instead of awaiting the tool alone, so the run reaches `agent_end` and the session goes idle instead of hanging with an unresponsive ESC while the TUI shows `Running <tool>` ([#970](https://github.com/code-yeongyu/senpi/pull/970)).

### Removed

## [2026.8.18-3] - 2026-08-18

### Breaking Changes

### Added

- `ThinkingSelection` provenance now travels from agent state through `createLoopConfig`, mid-run
  `prepareNextTurn` updates (undefined leaves unchanged, null clears), and the remote proxy's
  serializable options, letting providers distinguish an explicit user choice from the
  always-materialized effective reasoning level.

### Changed

- `AgentLoopConfig.cursorExecHandlers` additionally accepts a factory taking the owning run's abort signal, so
  a host bridge can bind each Cursor exec stream to the run that opened it. The plain-object form is unchanged.

### Fixed

### Removed

## [2026.8.18-2] - 2026-08-18

### Breaking Changes

### Added

### Changed

### Fixed

- Late Cursor exec-bridge lifecycle events that settle after an abort or timeout are tied to their originating run, so they neither raise an unhandled `Agent listener invoked outside active run` error nor leak into a replacement run ([#935](https://github.com/code-yeongyu/senpi/pull/935)).

### Removed

## [2026.8.18] - 2026-08-18

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.17] - 2026-08-17

### Breaking Changes

### Added

- The agent loop understands Cursor's server-driven tool execution: tool calls the `cursor-agent` provider already executed mid-stream (marked `kCursorExecResolved`) are never re-executed, their provider-buffered results are appended right after the assistant message (also on error/abort paths so calls never end up unpaired), and the stream idle watchdog re-arms while the provider reports pending local tool work instead of aborting a healthy request. `AgentOptions.cursorExecHandlers` carries the host's exec bridge onto the loop config, and `Agent.emitExternalEvent()` lets bridge-run tools surface `tool_execution_*` lifecycle events ([#910](https://github.com/code-yeongyu/senpi/pull/910)).

### Changed

### Fixed

### Removed

## [2026.8.16] - 2026-08-16

### Breaking Changes

### Added

### Changed

### Fixed

- Windows process-tree shutdown now resolves `taskkill.exe` through absolute `System32` and `Sysnative` paths before PATH lookup, executes synchronously so same-tick exits still terminate descendants, and falls back to the direct child only when no launcher can start ([#807](https://github.com/code-yeongyu/senpi/pull/807) by [@yeongjunyoo](https://github.com/yeongjunyoo)).

### Removed

## [2026.8.14] - 2026-08-14

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.13-2] - 2026-08-13

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.13] - 2026-08-13

### Breaking Changes

- Replaced the legacy harness session model with the lane-based `Session`, `SessionStorage`, and `SessionRepo`
  APIs, including durable operation records, global facts, shared sequence numbers, and tree-scoped lane views.
- Promoted `AgentHarness` v2 and the new session API to the default export, removed the experimental subpaths,
  and removed the legacy JSONL and in-memory repository APIs.
- Required harness file-system implementations to provide atomic same-filesystem `renameFile()` semantics.

### Added

- Added typed AI-request and harness telemetry schemas, reusable callbacks, and a generated schema reference.
- Added bounded branch-entry queries, indexed open-operation recovery, a compile-complete `AgentHarness` v2
  scaffold, and the append-only v4 `JsonlSessionRepo`.
- Added `AgentOptions.shouldStopAfterTurn`, arbitrary OpenAI-compatible `samplingParams` proxy forwarding, and
  blocked-tool `terminate` handling for all-terminating batches.

### Changed

- Backfilled the durable `AgentHarness` design docs (`docs/harness.md`, `docs/harness-v2.md`) from upstream
  v0.83.0; upstream v0.82.1 and v0.83.0 shipped no other agent-package changes.

### Fixed

- Fixed `Agent.reset()` mutating transcript and runtime state during active runs; reset now rejects until idle.
- Fixed Windows path handling for execution-environment basenames, recursive skill loading, and prompt templates.
- Fixed JSONL session IDs being treated as globally unique across working directories.
- Fixed JSONL forks and torn-tail repairs publishing non-atomically after interrupted writes.

### Removed

## [2026.8.12-4] - 2026-08-12

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.12-3] - 2026-08-12

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.12-2] - 2026-08-12

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.12] - 2026-08-12

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.11-6] - 2026-08-11

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.11-5] - 2026-08-11

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.11-4] - 2026-08-11

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.11-3] - 2026-08-11

### Breaking Changes

### Added

### Changed

### Fixed

- Refresh `abortServerSideFallback` from the host's next-turn snapshot so an active agent run cannot carry a prior
  model's server-fallback policy into the next provider request
  ([#796](https://github.com/code-yeongyu/senpi/pull/796)).
- The Node harness Windows process-tree kill no longer raises an uncaught `spawn taskkill ENOENT`. It tries every
  absolute `System32` / `Sysnative` `taskkill.exe` before the PATH-resolved name, runs synchronously so a teardown
  that exits in the same tick still terminates its children, and degrades to killing the direct child only when no
  launcher starts at all ([#812](https://github.com/code-yeongyu/senpi/issues/812),
  [#807](https://github.com/code-yeongyu/senpi/pull/807)).

### Removed

## [2026.8.11-2] - 2026-08-10

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.11] - 2026-08-10

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.10] - 2026-08-10

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.9-2] - 2026-08-09

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.9] - 2026-08-09

### Breaking Changes

### Added

### Changed

### Fixed

- Retry one assistant `stop` response with no visible text or tool call for Claude, Kimi, and configured text-tool
  protocols instead of only Kimi. Unicode format-only output such as zero-width spaces stays buffered with the
  discarded attempt, and a second invisible response remains a bounded explicit error.

### Removed

## [2026.8.7] - 2026-08-07

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.6] - 2026-08-06

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.5-2] - 2026-08-05

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.5] - 2026-08-05

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.4-2] - 2026-08-04

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.4] - 2026-08-04

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.3-3] - 2026-08-03

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.3-2] - 2026-08-03

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.8.3] - 2026-08-03

### Breaking Changes

- Changed `Session` into the sole opened-session aggregate and replaced `SessionStorage`, `SessionRepo`, and concrete per-session persistence classes with a non-owning `SessionRepository` and caller-owned, async-disposable `SessionStore` instances. Create stores with `createInMemorySessionStore()` or `createJsonlSessionStore()`, compose them with `createSessionRepository({ store, search: createScanningSessionSearch(store) })`, and dispose the store after draining harness and session work.
- `Session` instances are now created by `SessionRepository`; direct construction from an independently supplied store and snapshot was removed.

### Added

### Changed

### Fixed

### Removed

## [2026.8.1] - 2026-08-01

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.7.31-2] - 2026-07-31

### Breaking Changes

### Added

### Changed

- Mark every primary agent-loop model request with `streamKind: "main"`, allowing providers to reserve persistent
  session state for real conversation turns while treating unlabeled compaction, title, and helper streams as
  auxiliary one-shot work.

### Fixed

### Removed

## [2026.7.31] - 2026-07-31

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.7.30-2] - 2026-07-30

### Breaking Changes

### Added

### Changed

### Fixed

- Retry one Kimi-family provider turn when it ends with `stop` but contains neither non-empty visible text nor a tool
  call. A successful retry is committed once with an `empty_assistant_response_recovery` diagnostic; a second empty
  result becomes a visible bounded error instead of silently ending the session or looping. Error, abort, refusal,
  length, and tool-call terminal states retain their prior behavior
  ([#523](https://github.com/code-yeongyu/senpi/pull/523)).

### Removed

## [2026.7.30] - 2026-07-30

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.7.29-6] - 2026-07-29

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.7.29-5] - 2026-07-29

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.7.29-4] - 2026-07-29

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.7.29-3] - 2026-07-29

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.7.29-2] - 2026-07-29

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.7.29] - 2026-07-29

### Breaking Changes

### Added

- Added a separate `streamStartTimeoutMs` agent-loop guard for bounding time to the first provider event independently from the normal between-event idle timeout ([#451](https://github.com/code-yeongyu/senpi/pull/451)).

### Changed

### Fixed

- Preserve queued steering and follow-up messages across provider idle-timeout retries, apply a 30-second idle cap only to the retry continuation, restore the configured timeout afterward, and retain queued input when the retry terminates with an error or abort ([#458](https://github.com/code-yeongyu/senpi/pull/458) by [@realsigridjin](https://github.com/realsigridjin)).
- Abort and classify provider requests that never emit a first event through the new stream-start timeout so dead upstreams fail into retry/fallback policy instead of freezing an agent run for the full idle budget ([#451](https://github.com/code-yeongyu/senpi/pull/451)).

### Removed

## [2026.7.28-3] - 2026-07-28

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.7.28-2] - 2026-07-28

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.7.28] - 2026-07-28

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.7.26] - 2026-07-26

### Breaking Changes

### Added

### Changed

- Expanded timeout-output and classifier-refusal regression coverage around terminal agent-loop behavior.

### Fixed

- End classifier-refused assistant turns before executing any partial tool calls, allowing the host to apply its refusal fallback policy safely.

### Removed

## [2026.7.25-2] - 2026-07-25

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.7.25] - 2026-07-25

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.7.24] - 2026-07-24

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [0.82.0] - 2026-07-24

### Breaking Changes

- Replaced `AgentHarness`'s `ExecutionEnv` dependency and context-free `AgentTool` inputs with application-defined `toolContext` values and context-aware `AgentHarnessTool` definitions.

### Added

- Added context-aware `read`, `write`, `edit`, and `bash` harness tools backed by `ExecutionEnv`, including async bash execution preparation.

### Changed

- Aligned harness tool path handling, edit serialization, shell output capture, explicit non-inherited environments, and cross-platform process cleanup with coding-agent behavior.

### Fixed

- Fixed compaction and branch-summary requests to use fresh routing session IDs with prompt caching disabled where supported ([#6618](https://github.com/earendil-works/pi/pull/6618) by [@tmustier](https://github.com/tmustier)).

## [0.81.1] - 2026-07-21

### Added

- Added retry policy support and lifecycle events for compaction and branch-summary operations in `AgentHarness` ([#6901](https://github.com/earendil-works/pi/pull/6901) by [@davidbrai](https://github.com/davidbrai)).

### Fixed

- Restored the `Agent` `streamFn` option and host-configurable fallback for omitted agent-loop stream functions without reintroducing a `pi-ai/compat` dependency ([#6915](https://github.com/earendil-works/pi/issues/6915)).

## [0.81.0] - 2026-07-21

### Breaking Changes

- Changed `SessionStorage` to use `getPathToRootOrCompaction()`, require session name and statistics methods, support cursor-based entry reads, and store retained compaction tails as self-contained checkpoints ([#6594](https://github.com/earendil-works/pi/pull/6594) by [@cristinaponcela](https://github.com/cristinaponcela)).
- Moved the `uuidv7` export to `@earendil-works/pi-ai` ([#6834](https://github.com/earendil-works/pi/pull/6834) by [@xl0](https://github.com/xl0)).
- Replaced the optional `Agent` `streamFn` fallback with a required `streamFunction` and made low-level loop stream functions required, preventing `@earendil-works/pi-ai/compat` and all built-in providers from entering selective-provider bundles ([#6851](https://github.com/earendil-works/pi/issues/6851)).

### Added

- Added usage metadata to tool results, compaction entries, and branch summaries in the agent harness ([#6671](https://github.com/earendil-works/pi/pull/6671) by [@davidbrai](https://github.com/davidbrai)).

## [2026.7.23] - 2026-07-23

### Breaking Changes

### Added

- Added timing metadata to completed thinking blocks so clients can present per-section durations.

### Changed

### Fixed

### Removed

## [2026.7.22-2] - 2026-07-22

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.7.22] - 2026-07-22

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.7.20-2] - 2026-07-20

### Breaking Changes

### Added

### Changed

### Fixed
- Fixed terminating turns to retain queued steering and follow-up input through compaction preparation failures and aborts.

### Removed

## [2026.7.20] - 2026-07-20

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.7.17-5] - 2026-07-17

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.7.17-4] - 2026-07-17

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.7.17-3] - 2026-07-17

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [2026.7.17-2] - 2026-07-17

## [2026.7.17] - 2026-07-17

## [2026.7.16-3] - 2026-07-16

## [2026.7.16-2] - 2026-07-16

## [2026.7.16] - 2026-07-16

## [0.80.10] - 2026-07-16

## [0.80.9] - 2026-07-16

## [0.80.8] - 2026-07-16

## [2026.7.14-3] - 2026-07-14

## [0.80.7] - 2026-07-14

### Added

### Changed

### Fixed

### Removed

## [2026.7.14-2] - 2026-07-14

### Added

### Changed

### Fixed

### Removed

## [2026.7.14] - 2026-07-14

### Added

### Changed

### Fixed

- Skipped next-turn preparation when every tool result terminates the current batch and no queued message requires another provider turn, retained queued input when next-turn preparation fails, and stopped before provider continuation when next-turn preparation aborts.

### Removed

## [2026.7.13] - 2026-07-13

### Added

### Changed

### Fixed

### Removed

## [2026.7.11] - 2026-07-11

### Added

- Added `AgentToolResult.addedToolNames` propagation to `ToolResultMessage` so tools introduced by a result can be loaded from that transcript point onward ([#6474](https://github.com/earendil-works/pi-mono/pull/6474)).

### Changed

### Fixed

### Removed

## [2026.7.10-2] - 2026-07-10

## [0.80.6] - 2026-07-09

### Added

- Added the `max` model thinking level after `xhigh`.

### Changed

### Fixed

### Removed

## [2026.7.10] - 2026-07-10

### Added

### Changed

### Fixed

### Removed

## [2026.7.9-2] - 2026-07-09

### Added

- Exported `InMemorySessionStorage` and `JsonlSessionStorage`.
- Supported custom metadata in JSONL session headers.

### Changed

### Fixed

- Added session context entry projection for harness sessions.
- Failed tool calls from length-truncated assistant messages.
- Normalized null message content at ingestion boundaries.

### Removed

## [2026.7.9] - 2026-07-09

### Added

- Added an exported `prepareAgentToolCall` helper so host integrations can reuse agent-loop tool argument preparation and schema validation.

### Changed

### Fixed

- Fixed harness session storage short entry ids to use the random tail of the generated uuidv7 instead of the timestamp prefix, which was nearly constant between calls ([#6242](https://github.com/earendil-works/pi/issues/6242)).
- Fixed the agent loop leaving the provider request dangling when the stream idle timeout fires: the loop now passes a per-request abort signal to the stream function and aborts it on idle timeout, so dead connections (e.g. after a network drop and reconnect) are torn down instead of leaking.

### Removed

## [2026.7.5-2] - 2026-07-05

### Added

### Changed

### Fixed

### Removed

## [2026.7.5] - 2026-07-05

### Added

### Changed

### Fixed

### Removed

## [2026.7.4] - 2026-07-04

### Added

### Changed

### Fixed

### Removed

## [2026.7.3] - 2026-07-03

### Added

### Changed

### Fixed

### Removed

## [2026.7.2] - 2026-07-02

### Added

### Changed

### Fixed

- Fixed harness split-turn compaction to serialize summary requests so single-concurrency providers are not asked to run overlapping generations ([#5536](https://github.com/earendil-works/pi/issues/5536)).
- Fixed oversized harness shell execution timeouts to fail with a clear validation error instead of being clamped to an immediate timeout ([#6181](https://github.com/earendil-works/pi/issues/6181)).

### Removed

## [2026.6.30-2] - 2026-06-30

### Added

- Added `prepareNextTurnWithContext` for `Agent` users that need the next-turn loop context.

### Changed

### Fixed

- Fixed `Agent.prepareNextTurn` to keep receiving the run abort signal instead of the next-turn context.

### Removed

## [2026.6.30] - 2026-06-30

### Added

### Changed

### Fixed

### Removed

## [2026.6.28-4] - 2026-06-28

### Added

### Changed

### Fixed

### Removed

## [2026.6.28-3] - 2026-06-28

### Added

### Changed

### Fixed

### Removed

## [2026.6.28-2] - 2026-06-28

### Added

### Changed

### Fixed

### Removed

## [2026.6.28] - 2026-06-28

### Added

### Changed

### Fixed

### Removed

## [2026.6.23-2] - 2026-06-23

### Added

### Changed

- Renamed the public harness shell execution options type from `ExecutionEnvExecOptions` to `ShellExecOptions`.

### Fixed

### Removed

## [2026.6.23] - 2026-06-23

### Added

- Added the inherited harness Models integration so agent harness streams resolve provider auth exclusively through a required Models instance.

### Fixed

- Fixed inherited session-name normalization.
- Fixed fork compatibility with the restored `@earendil-works/pi-ai/compat` streaming API after the Models runtime migration.

### Removed

## [2026.6.22] - 2026-06-22

### Removed

- Removed the temporary `@earendil-works/pi-agent-core/base` entrypoint and selective provider-registration surface.

## [0.79.10] - 2026-06-22

## [2026.6.21] - 2026-06-21

## [0.79.9] - 2026-06-20

### Fixed

- Fixed Node execution environment commands through legacy WSL `bash.exe` to pass scripts over stdin so shell variables expand in the target bash ([#5893](https://github.com/earendil-works/pi/issues/5893)).

## [0.79.8] - 2026-06-19

### Added

- Added `@earendil-works/pi-agent-core/base` for bundlers that want to pair the agent core with selective `@earendil-works/pi-ai/base` provider registration ([#5348](https://github.com/earendil-works/pi/pull/5348) by [@FredKSchott](https://github.com/FredKSchott)).

## [0.79.7] - 2026-06-18

## [0.79.6] - 2026-06-16

## [0.79.5] - 2026-06-16

## [0.79.4] - 2026-06-15

## [0.79.3] - 2026-06-13

## [0.79.2] - 2026-06-12

### Fixed

- Fixed late tool progress callbacks after tool settlement to be ignored instead of emitting stale `tool_execution_update` events ([#5573](https://github.com/earendil-works/pi/issues/5573)).

## [0.79.1] - 2026-06-09

## [0.79.0] - 2026-06-08

### Fixed

- Fixed the compaction summarization system prompt to use neutral AI assistant wording for non-coding agents ([#5401](https://github.com/earendil-works/pi/issues/5401)).

## [0.78.1] - 2026-06-04

## [0.78.0] - 2026-05-29

## [0.77.0] - 2026-05-28

### Breaking Changes

- Renamed agent harness `model_select` and `thinking_level_select` events to `model_update` and `thinking_level_update`.

### Added

- Added agent harness tool registry APIs, `tools_update` events, branch-scoped active-tool persistence, and duplicate tool validation.

## [0.76.0] - 2026-05-27

### Fixed

- Fixed context token estimates to count user image attachments consistently with tool result images ([#4983](https://github.com/earendil-works/pi/issues/4983)).

## [0.75.5] - 2026-05-23

## [0.75.4] - 2026-05-20

### Changed

- Changed source syntax to avoid TypeScript constructs that require JavaScript emit, keeping the package compatible with Node.js strip-only TypeScript checks.
- Removed the package-level development watch script now that the root TypeScript check validates strip-only-compatible sources.

### Fixed

- Fixed tool-call preflight to stop preparing sibling tool calls after the run is aborted ([#4276](https://github.com/earendil-works/pi/issues/4276)).
- Fixed tail truncation for oversized single-line output that ends with a trailing newline ([#4715](https://github.com/earendil-works/pi/issues/4715)).
- Fixed Windows Node execution environment command spawns to hide helper console windows from background processes ([#4699](https://github.com/earendil-works/pi/issues/4699)).

## [0.75.3] - 2026-05-18

## [0.75.2] - 2026-05-18

## [0.75.1] - 2026-05-18

## [0.75.0] - 2026-05-17

### Breaking Changes

- Raised the minimum supported Node.js version to 22.19.0.

## [0.74.1] - 2026-05-16

## [0.74.0] - 2026-05-07

## [0.73.1] - 2026-05-07

## [0.73.0] - 2026-05-04

## [0.72.1] - 2026-05-02

### Changed

- Changed the default agent transport to `auto` so providers can use their best available transport by default ([#4083](https://github.com/badlogic/pi-mono/issues/4083)).

## [0.72.0] - 2026-05-01

### Added

- Added `shouldStopAfterTurn` to the low-level agent loop config for gracefully exiting after a completed turn before polling queued messages or starting another LLM call.

## [0.71.1] - 2026-05-01

## [0.71.0] - 2026-04-30

## [0.70.6] - 2026-04-28

## [0.70.5] - 2026-04-27

## [0.70.4] - 2026-04-27

## [0.70.3] - 2026-04-27

## [0.70.2] - 2026-04-24

## [0.70.1] - 2026-04-24

## [0.70.0] - 2026-04-23

## [0.69.0] - 2026-04-22

### Breaking Changes

- Migrated public TypeBox-facing types and examples from `@sinclair/typebox` 0.34.x to `typebox` 1.x. Install and import from `typebox` instead of relying on `@sinclair/typebox` transitively ([#3112](https://github.com/badlogic/pi-mono/issues/3112))

### Added

- Added `terminate: true` tool-result hints to skip the automatic follow-up LLM call when every finalized tool result in the current batch opts into early termination ([#3525](https://github.com/badlogic/pi-mono/issues/3525))

## [0.68.1] - 2026-04-22

### Fixed

- Fixed `streamProxy()` to preserve the proxy-safe serializable subset of stream options, including session, transport, retry-delay, metadata, header, cache-retention, and thinking-budget settings ([#3512](https://github.com/badlogic/pi-mono/issues/3512))
- Fixed parallel tool execution to emit `tool_execution_end` as soon as each tool is finalized, while still emitting persisted tool-result messages in assistant source order ([#3503](https://github.com/badlogic/pi-mono/issues/3503))

## [0.68.0] - 2026-04-20

### Changed

- Clarified parallel tool execution ordering docs to specify that final tool lifecycle and tool-result artifacts are emitted in tool completion order.

## [0.67.68] - 2026-04-17

## [0.67.67] - 2026-04-17

### Fixed

- Fixed parallel tool-call finalization to convert `afterToolCall` hook throws into error tool results instead of aborting the batch ([#3084](https://github.com/badlogic/pi-mono/issues/3084))

## [0.67.6] - 2026-04-16

## [0.67.5] - 2026-04-16

## [0.67.4] - 2026-04-16

## [0.67.3] - 2026-04-15

## [0.67.2] - 2026-04-14

## [0.67.1] - 2026-04-13

## [0.67.0] - 2026-04-13

## [0.66.1] - 2026-04-08

## [0.66.0] - 2026-04-08

## [0.65.2] - 2026-04-06

## [0.65.1] - 2026-04-05

## [0.65.0] - 2026-04-03

### Breaking Changes

- `AgentState` has been reshaped:
  - `streamMessage` was renamed to `streamingMessage`
  - `error` was renamed to `errorMessage`
  - `isStreaming`, `streamingMessage`, `pendingToolCalls`, and `errorMessage` are now readonly in the public API
  - `pendingToolCalls` is now typed as `ReadonlySet<string>`
  - `tools` and `messages` are now accessor properties, and assigning either field copies the provided top-level array instead of preserving array identity
- `AgentOptions.initialState` no longer accepts runtime-owned fields. Remove `isStreaming`, `streamingMessage`, `pendingToolCalls`, and `errorMessage` from `initialState` values.
- Removed `Agent` mutator methods in favor of direct property access:
  - `agent.setSystemPrompt(value)` -> `agent.state.systemPrompt = value`
  - `agent.setModel(model)` -> `agent.state.model = model`
  - `agent.setThinkingLevel(level)` -> `agent.state.thinkingLevel = level`
  - `agent.setTools(tools)` -> `agent.state.tools = tools`
  - `agent.replaceMessages(messages)` -> `agent.state.messages = messages`
  - `agent.appendMessage(message)` -> `agent.state.messages.push(message)`
  - `agent.clearMessages()` -> `agent.state.messages = []`
  - `agent.setToolExecution(mode)` -> `agent.toolExecution = mode`
  - `agent.setBeforeToolCall(fn)` -> `agent.beforeToolCall = fn`
  - `agent.setAfterToolCall(fn)` -> `agent.afterToolCall = fn`
  - `agent.setTransport(transport)` -> `agent.transport = transport`
- Removed queue mode getter/setter methods in favor of properties:
  - `agent.setSteeringMode(mode)` -> `agent.steeringMode = mode`
  - `agent.getSteeringMode()` -> `agent.steeringMode`
  - `agent.setFollowUpMode(mode)` -> `agent.followUpMode = mode`
  - `agent.getFollowUpMode()` -> `agent.followUpMode`
- `Agent.subscribe()` listeners are now awaited and receive the active `AbortSignal`:
  - `agent.subscribe((event) => { ... })` -> `agent.subscribe(async (event, signal) => { ... })`
  - `agent_end` is now the final emitted event for a run, but not the idle boundary
  - `agent.waitForIdle()`, `agent.prompt(...)`, and `agent.continue()` now settle only after awaited `agent_end` listeners finish
  - `agent.state.isStreaming` remains `true` until that settlement completes

## [0.64.0] - 2026-03-29

### Added

- Added `AgentTool.prepareArguments` hook to prepare raw tool call arguments before schema validation, enabling compatibility shims for resumed sessions with outdated tool schemas

## [0.63.2] - 2026-03-29

### Added

- Added `Agent.signal` to expose the active abort signal for the current turn, allowing callers to forward cancellation into nested async work ([#2660](https://github.com/badlogic/pi-mono/issues/2660))

## [0.63.1] - 2026-03-27

## [0.63.0] - 2026-03-27

## [0.62.0] - 2026-03-23

## [0.61.1] - 2026-03-20

## [0.61.0] - 2026-03-20

## [0.60.0] - 2026-03-18

## [0.59.0] - 2026-03-17

## [0.58.4] - 2026-03-16

### Fixed

- Fixed steering messages to wait until the current assistant message's tool-call batch fully finishes instead of skipping pending tool calls.

## [0.58.3] - 2026-03-15

## [0.58.2] - 2026-03-15

## [0.58.1] - 2026-03-14

## [0.58.0] - 2026-03-14

### Added

- Added `beforeToolCall` and `afterToolCall` hooks to `AgentOptions` and `AgentLoopConfig` for preflight blocking and post-execution tool result mutation.

### Changed

- Added configurable tool execution mode to `Agent` and `agentLoop` via `toolExecution: "parallel" | "sequential"`, with `parallel` as the default. Parallel mode preflights tool calls sequentially, executes allowed tools concurrently, and emits final tool results in assistant source order.

## [0.57.1] - 2026-03-07

## [0.57.0] - 2026-03-07

## [0.56.3] - 2026-03-06

## [0.56.2] - 2026-03-05

## [0.56.1] - 2026-03-05

## [0.56.0] - 2026-03-04

## [0.55.4] - 2026-03-02

## [0.55.3] - 2026-02-27

## [0.55.2] - 2026-02-27

## [0.55.1] - 2026-02-26

## [0.55.0] - 2026-02-24

## [0.54.2] - 2026-02-23

## [0.54.1] - 2026-02-22

## [0.54.0] - 2026-02-19

## [0.53.1] - 2026-02-19

## [0.53.0] - 2026-02-17

## [0.52.12] - 2026-02-13

### Added

- Added `transport` to `AgentOptions` and `AgentLoopConfig` forwarding, allowing stream transport preference (`"sse"`, `"websocket"`, `"auto"`) to flow into provider calls.

## [0.52.11] - 2026-02-13

## [0.52.10] - 2026-02-12

## [0.52.9] - 2026-02-08

## [0.52.8] - 2026-02-07

## [0.52.7] - 2026-02-06

### Fixed

- Fixed `continue()` to resume queued steering/follow-up messages when context currently ends in an assistant message, and preserved one-at-a-time steering ordering during assistant-tail resumes ([#1312](https://github.com/badlogic/pi-mono/pull/1312) by [@ferologics](https://github.com/ferologics))

## [0.52.6] - 2026-02-05

## [0.52.5] - 2026-02-05

## [0.52.4] - 2026-02-05

## [0.52.3] - 2026-02-05

## [0.52.2] - 2026-02-05

## [0.52.1] - 2026-02-05

## [0.52.0] - 2026-02-05

## [0.51.6] - 2026-02-04

## [0.51.5] - 2026-02-04

## [0.51.4] - 2026-02-03

## [0.51.3] - 2026-02-03

## [0.51.2] - 2026-02-03

## [0.51.1] - 2026-02-02

## [0.51.0] - 2026-02-01

## [0.50.9] - 2026-02-01

## [0.50.8] - 2026-02-01

### Added

- Added `maxRetryDelayMs` option to `AgentOptions` to cap server-requested retry delays. Passed through to the underlying stream function. ([#1123](https://github.com/badlogic/pi-mono/issues/1123))

## [0.50.7] - 2026-01-31

## [0.50.6] - 2026-01-30

## [0.50.5] - 2026-01-30

## [0.50.3] - 2026-01-29

## [0.50.2] - 2026-01-29

## [0.50.1] - 2026-01-26

## [0.50.0] - 2026-01-26

## [0.49.3] - 2026-01-22

## [0.49.2] - 2026-01-19

## [0.49.1] - 2026-01-18

## [0.49.0] - 2026-01-17

## [0.48.0] - 2026-01-16

## [0.47.0] - 2026-01-16

## [0.46.0] - 2026-01-15

## [0.45.7] - 2026-01-13

## [0.45.6] - 2026-01-13

## [0.45.5] - 2026-01-13

## [0.45.4] - 2026-01-13

## [0.45.3] - 2026-01-13

## [0.45.2] - 2026-01-13

## [0.45.1] - 2026-01-13

## [0.45.0] - 2026-01-13

## [0.44.0] - 2026-01-12

## [0.43.0] - 2026-01-11

## [0.42.5] - 2026-01-11

## [0.42.4] - 2026-01-10

## [0.42.3] - 2026-01-10

## [0.42.2] - 2026-01-10

## [0.42.1] - 2026-01-09

## [0.42.0] - 2026-01-09

## [0.41.0] - 2026-01-09

## [0.40.1] - 2026-01-09

## [0.40.0] - 2026-01-08

## [0.39.1] - 2026-01-08

## [0.39.0] - 2026-01-08

## [0.38.0] - 2026-01-08

### Added

- `thinkingBudgets` option on `Agent` and `AgentOptions` to customize token budgets per thinking level ([#529](https://github.com/badlogic/pi-mono/pull/529) by [@melihmucuk](https://github.com/melihmucuk))

## [0.37.8] - 2026-01-07

## [0.37.7] - 2026-01-07

## [0.37.6] - 2026-01-06

## [0.37.5] - 2026-01-06

## [0.37.4] - 2026-01-06

## [0.37.3] - 2026-01-06

### Added

- `sessionId` option on `Agent` to forward session identifiers to LLM providers for session-based caching.

## [0.37.2] - 2026-01-05

## [0.37.1] - 2026-01-05

## [0.37.0] - 2026-01-05

### Fixed

- `minimal` thinking level now maps to `minimal` reasoning effort instead of being treated as `low`.

## [0.36.0] - 2026-01-05

## [0.35.0] - 2026-01-05

## [0.34.2] - 2026-01-04

## [0.34.1] - 2026-01-04

## [0.34.0] - 2026-01-04

## [0.33.0] - 2026-01-04

## [0.32.3] - 2026-01-03

## [0.32.2] - 2026-01-03

## [0.32.1] - 2026-01-03

## [0.32.0] - 2026-01-03

### Breaking Changes

- **Queue API replaced with steer/followUp**: The `queueMessage()` method has been split into two methods with different delivery semantics ([#403](https://github.com/badlogic/pi-mono/issues/403)):
  - `steer(msg)`: Interrupts the agent mid-run. Delivered after current tool execution, skips remaining tools.
  - `followUp(msg)`: Waits until the agent finishes. Delivered only when there are no more tool calls or steering messages.
- **Queue mode renamed**: `queueMode` option renamed to `steeringMode`. Added new `followUpMode` option. Both control whether messages are delivered one-at-a-time or all at once.
- **AgentLoopConfig callbacks renamed**: `getQueuedMessages` split into `getSteeringMessages` and `getFollowUpMessages`.
- **Agent methods renamed**:
  - `queueMessage()` → `steer()` and `followUp()`
  - `clearMessageQueue()` → `clearSteeringQueue()`, `clearFollowUpQueue()`, `clearAllQueues()`
  - `setQueueMode()`/`getQueueMode()` → `setSteeringMode()`/`getSteeringMode()` and `setFollowUpMode()`/`getFollowUpMode()`

### Fixed

- `prompt()` and `continue()` now throw if called while the agent is already streaming, preventing race conditions and corrupted state. Use `steer()` or `followUp()` to queue messages during streaming, or `await` the previous call.

## [0.31.1] - 2026-01-02

## [0.31.0] - 2026-01-02

### Breaking Changes

- **Transport abstraction removed**: `ProviderTransport`, `AppTransport`, and `AgentTransport` interface have been removed. Use the `streamFn` option directly for custom streaming implementations.

- **Agent options renamed**:
  - `transport` → removed (use `streamFn` instead)
  - `messageTransformer` → `convertToLlm`
  - `preprocessor` → `transformContext`

- **`AppMessage` renamed to `AgentMessage`**: All references to `AppMessage` have been renamed to `AgentMessage` for consistency.

- **`CustomMessages` renamed to `CustomAgentMessages`**: The declaration merging interface has been renamed.

- **`UserMessageWithAttachments` and `Attachment` types removed**: Attachment handling is now the responsibility of the `convertToLlm` function.

- **Agent loop moved from `@mariozechner/pi-ai`**: The `agentLoop`, `agentLoopContinue`, and related types have moved to this package. Import from `@mariozechner/pi-agent-core` instead.

### Added

- `streamFn` option on `Agent` for custom stream implementations. Default uses `streamSimple` from pi-ai.

- `streamProxy()` utility function for browser apps that need to proxy LLM calls through a backend server. Replaces the removed `AppTransport`.

- `getApiKey` option for dynamic API key resolution (useful for expiring OAuth tokens like GitHub Copilot).

- `agentLoop()` and `agentLoopContinue()` low-level functions for running the agent loop without the `Agent` class wrapper.

- New exported types: `AgentLoopConfig`, `AgentContext`, `AgentTool`, `AgentToolResult`, `AgentToolUpdateCallback`, `StreamFn`.

### Changed

- `Agent` constructor now has all options optional (empty options use defaults).

- `queueMessage()` is now synchronous (no longer returns a Promise).
