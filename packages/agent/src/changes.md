## 2026-12-11 - A tool call no longer leaves its abort listener on the run's signal (senpi#8523)

### What changed

- `packages/agent/src/agent-loop.ts`: `abortRelease` (formerly `abortReleasePromise`) returns the abort promise together with a `release` that removes its listener from the run's signal; `executePreparedToolCall` calls it once the race between the tool and the abort settles.

### Why

- Each tool call added an abort listener to the run's signal and never removed it, so a run kept one listener per call for its whole life, each holding its promise, the race's reaction and the result it settled with (senpi#8522, oh-my-openagent#16561).

### Why an extension could not handle it

- The race between a tool's execution and the run's abort is inside the agent loop; no extension point wraps it.

### Expected merge conflict zones

- LOW: `abortRelease` and the race in `executePreparedToolCall` in `packages/agent/src/agent-loop.ts`.

## 2026-12-11 - A streaming turn no longer keeps every event it streamed (senpi#8521)

### What changed

- `packages/agent/src/agent-loop.ts`: `readNextAssistantEvent` adds one abort listener per read and removes it when the read settles, instead of racing every read against one per-turn `abortPromise`. `createAssistantEventReader` no longer creates that promise, and its `dispose` is gone with it.

### Why

- The per-turn `abortPromise` settles only on abort, so each `Promise.race` left a reaction on it holding the event that read returned, partial message included. An RPC host's memory grew with every streamed event of a long turn: heap snapshots of a draining host showed about 49,000 retained promises and reactions every 10 minutes with four streaming sessions (oh-my-openagent#16561).

### Why an extension could not handle it

- The read loop over the provider stream is the agent loop itself; no extension point sits between a read and its abort.

### Expected merge conflict zones

- MEDIUM: `createAssistantEventReader` and `readNextAssistantEvent` in `packages/agent/src/agent-loop.ts`, and the turn's `try`/`finally` that used to call the reader's `dispose`, now removed and its body dedented.

## 2026-12-08 - Tool lanes re-issue a call refused at an older epoch (senpi#6034)

### What changed

- `packages/agent/src/execution/remote-link.ts`: `createHandLink`'s `epoch` is a provider read at each transmission; every message is stamped with the epoch the hand acked on its lane (`transmit(message, acked)`, `stamp(lane)` for aborts and acks), and `whenOpen` asks the lane again when the provider rose past the acked epoch while the answer was on its way, so nothing is sent at an epoch whose floor was never acked; a `refused` echoing an epoch below the current one re-issues the same execution id at the current epoch once the lane's floor is acked there, at most once per epoch (`Pending.reissuedAt`); a failed send of a waiting message (dispatch or re-issue) ends it `unreachable` (`deliver`).
- `packages/agent/src/execution/remote-epoch-gate.ts`: `createEpochGate(epoch: () => number, send)`; a lane asked at an older epoch is asked again on its next `open`, and only the answer to the lane's latest floor decides (`Lane.asked`, `Lane.unanswered`, reset on `resend`). `open` resolves a `GateVerdict` (`open` at the acked epoch, or `refused`), and `acked(lane)` gives the epoch acked last on a lane.
- `packages/agent/src/execution/remote-epoch.ts`: `fencedRefusal(fence, scope, call)` and `echoFloor(fence, scope, call, message)` build the echoed `epoch_fenced` refusal.
- `packages/agent/src/execution/remote-executor.ts`: every `epoch_fenced` refusal (admission check, ledger walk reply, fenced in-flight joiner, unledgered dispatch point) carries the echo.
- `packages/agent/src/execution/remote-protocol.ts`: `RemoteRefused` gains optional `epoch` and `floor`; the decoder refuses a malformed `floor`.
- `packages/agent/src/execution/remote-tool-host.ts`: `RemoteToolHostOptions.epoch` is `() => number`.
- `packages/agent/src/execution/testing/epoch-harness.ts`: passes each brain's epoch as a provider.

### Why

The reliable transport re-delivers an unacknowledged invoke from its stored bytes after a same-instance reclaim, stamped with the old epoch. Once the floor rose, the hand refused it `epoch_fenced` and the brain ended the call although it still owned the scope (senpi#6034, the tool-lane twin of senpi#5916). Reading the provider at the send alone was not enough: an epoch rise between a floor and its ack sent the invoke at the new epoch before the hand had raised its floor there, while the previous epoch's messages were still admissible (review P1 on senpi#8426).

### Why an extension could not handle it

The epoch is stamped and the refusal answered inside the brain/hand link and the hand's executor, below any extension point.

### Expected merge conflict zones

- MEDIUM: `remote-link.ts` frame dispatch, `dispatch` and `whenOpen`; `remote-epoch-gate.ts` (whole file).
- LOW: `remote-executor.ts` `invoke` refusal sites; `remote-protocol.ts` `RemoteRefused` and its decoder; `remote-epoch.ts` tail; `remote-tool-host.ts` options.

## 2026-11-15 - The loop-hook link cancels a call its caller stopped waiting for (senpi#5898)

### What changed

- `packages/agent/src/execution/loop-hook-host-protocol.ts`: new message `hook.cancel { callId }` (loop host to hand), on the call's lane.
- `packages/agent/src/execution/loop-hook-host.ts`: when a `run` caller's signal aborts, the host sends `hook.cancel` for that call besides rejecting it.
- `packages/agent/src/execution/loop-hook-host-hand.ts`: `LoopHookRunner` takes a third argument, the call's `AbortSignal`; `serveLoopHooks` aborts it on `hook.cancel`.

### Why

- An aborted call only rejected the loop host's own wait, so the user's hooks kept running on the user's machine after the loop cancelled compaction.

### Why an extension could not handle it

- The loop-hook link is agent-core protocol; nothing above it can reach a call in flight on the other machine.

### Expected merge conflict zones

- LOW: the message union and decoder in `loop-hook-host-protocol.ts`, `run`'s abort handler in `loop-hook-host.ts`, `serve` in `loop-hook-host-hand.ts`.

## 2026-12-05 - Epoch floor catch-up to the owner of record, and its record-read follow-ups (senpi#5860, senpi#6040)

### What changed

- `packages/agent/src/execution/remote-epoch.ts`: the fence accepts the owner of record's raise to its recorded epoch, refreshes a stale record copy (coalesced per scope, outside the admission line) for a raise ahead of it, opens a first floor at the recorded epoch, and answers a raise below the record with the floor in force. It keeps the newest record read per scope, a removal included, and decides a raise at its turn on that newest read; a missing copy or a recorded removal names no owner. Each read attempt is bounded in time (its `AbortSignal` aborts at the bound), and a failed attempt (rejected, thrown synchronously or timed out) is retried with doubling backoff up to a fixed count; after the last, an `OwnerRecordReadError`, which `answerFloor` answers as `floor_refused` `peer_unauthorized` and reports to `onFault`. A sender's next record read starts only after its previous one settles. A removal read for a scope with no copy and no earlier read is not kept, and a read naming an epoch is dropped once the copy names a later epoch or the read's own principal at its epoch; a copy naming another principal at that epoch names no owner, and a read naming a bare principal is kept.
- `packages/agent/src/execution/remote-epoch-gate.ts`: an ack whose floor is below the requested epoch ends the lane as `epoch_superseded` (the separate `epoch_floor_mismatch` diagnostic is gone).
- `packages/agent/src/execution/remote-executor.ts`: passes `onFault` to `answerFloor`, so a failed record read is reported and the floor still answered.
- `packages/agent/src/index.ts`: exports `ScopeOwner`, `OwnerRecordReadError` and the `OWNER_RECORD_READ_*` bounds.

### Why

Ownership moves by claim one epoch per won claim, but the floor rose only when an owner raised it. A winner that died before its raise left the next owner two steps above the floor, refused for good (senpi#5860). The record reads that fix it brought follow-ups (senpi#6040): a removed record still let the last-read owner raise, a failed read sent no floor answer so the gate waited until a resend (and a single transient failure was final for the rightful owner, while a read that never settled held the raise forever), any peer could force reads in parallel, and the read map grew by one entry per scope ever raised on.

### Why an extension could not handle it

The decision runs inside the hand's fence, on the same admission path as every invoke, and the floor answer is sent by the hand's executor.

### Expected merge conflict zones

`remote-epoch.ts` raise handling, options and the record-read helpers (`attemptRead`, `readRecord`, `refreshed`, `copyOf`, `readFor`, `ownerAtTurn`, `answerFloor`); `remote-epoch-gate.ts` ack handling; the floor branch of `remote-executor.ts`'s frame handler; the `remote-epoch.ts` export block of `index.ts`.

## 2026-10-27 - Compaction summaries can carry the user's reply language (omo#11527)

### What changed

- `packages/agent/src/harness/messages.ts`: `CompactionSummaryMessage` gains the optional `userLanguage` and `userLanguageRequested`, set by the coding agent's session projection.

### Why

- The `AgentMessage` union takes `compactionSummary` from this interface, so the coding agent's reply-language note needs the fields here (omo#11527).

### Why an extension could not handle it

- A type in the shared message union.

### Expected merge conflict zones

- LOW: the `CompactionSummaryMessage` interface.

## 2026-11-05 - Epoch fence on the loop-hook lane (senpi#5916)

### What changed

- `packages/agent/src/execution/loop-hook-host-protocol.ts`: `hook.call` carries an optional `epoch`; new `hook.refused` (including the epoch-less `epoch_missing` / unfenced `callId_taken` shape) and `hook.restarted` messages with total decoders.
- `packages/agent/src/execution/loop-hook-host-hand.ts`: fence check against the tool scope's floor that refuses an epoch-less call (`epoch_missing`) on new and known calls, sender-keyed replay before the floor check, `callId_taken` for any other sender (never a replay), refusals never recorded, `hook.restarted` for records started by another process; options `fence`, `sender`, `ownerOf`, `records`.
- `packages/agent/src/execution/loop-hook-host.ts`: `epoch: () => number` stamped per transmission, one re-issue per epoch on a stale refusal (a refusal echoing no epoch ends the call), `LoopHookRefusedError`, `hook.restarted` handling.
- `packages/agent/src/execution/remote-epoch.ts`: `HandEpochFence.floorOf(scope)`.
- `packages/agent/src/index.ts`: exports `LoopHookRefusedError`, `LoopHookRecord` and `LoopHookRefusal`.

### Why

S35 fenced the tool lanes only; the loop-hook lane had no epoch and no floor check, so after a move the old owner's late hook call ran the user's hooks (senpi#5916, found by the hosted-hooks design review).

### Why an extension could not handle it

The check must run on the hand's own hook lane before any hook starts, with the same fence the tool lanes use.

### Expected merge conflict zones

`loop-hook-host-hand.ts` `serve`; `loop-hook-host.ts` frame dispatch and `send`; `loop-hook-host-protocol.ts` decoder; `remote-epoch.ts` fence interface; `src/index.ts` exports.

## 2026-12-08 - providerTools is exported for admission estimates (senpi#3159)

### What changed

- `packages/agent/src/agent-loop.ts`: `providerTools` is exported and takes only the `tools` and `declaredTools` fields of the context, so coding-agent admission counts exactly the tool list a request sends.

### Why

- One rule decides which tool schemas a request carries; the admission estimate reads it instead of a copy.

### Why an extension could not handle it

- The tool selection is internal to the agent loop and session admission.

### Expected merge conflict zones

- LOW: the `providerTools` signature in `agent-loop.ts`.

## 2026-12-08 - Compaction aborts are owned by `abortSource: "compaction"` (senpi#4172)

### What changed

- `packages/agent/src/agent.ts`: the thrown-run terminal message takes its owner from `ownedAbortSource(error)` instead of testing `ProviderRetryWatchdogAbortError` inline.
- `packages/agent/src/index.ts`: exports `CompactionAbortError`.
- `packages/agent/src/assistant-terminal-state.ts`: `CompactionAbortError` and `ownedAbortSource` (provider watchdog -> `provider`, compaction -> `compaction`).

### Why

A compaction that stops the running turn to rebuild the context is an intentional, self-recovering pause; rendering it as `System operation aborted` and, after a transcript rebuild, `The operation was aborted` read as failures (#4172).

### Why an extension could not handle it

The terminal assistant message is built inside the agent loop; no extension sees the abort reason there.

### Expected merge conflict zones

- `packages/agent/src/agent.ts`: the terminal failure message literal.
- `packages/agent/src/index.ts`: the `assistant-terminal-state.ts` export list.

## 2026-12-08 - Harness compaction pins the session's first user message (senpi#8307)

### What changed

- `packages/agent/src/harness/session/types.ts`: `CompactionEntry` and the durable compaction preparation gain optional `firstUserMessage`.
- `packages/agent/src/harness/compaction/session-brief.ts` (new): `findSessionBrief` and `sameMessage`.
- `packages/agent/src/harness/compaction/compaction.ts`: `prepareCompaction` records the brief when it lies before the retained tail (carried forward from a previous pin) and moves the window past a brief that alone fills `keepRecentTokens`.
- `packages/agent/src/harness/session/context.ts`: a compaction projects `firstUserMessage`, then its summary, then its retained tail.
- `packages/agent/src/harness/runtime/drive/structural.ts`: the durable preparation carries the pin, the published entry writes it (hook results included), and overflow recovery is refused when the brief alone reaches the context window.

### Why

- The harness's own compaction summarized the brief away, so a task lost its brief after compaction; an oversized brief must stay whole rather than be compacted out for a retry.

### Why an extension could not handle it

- The compaction entry shape and its context projection are harness core; hooks only supply summaries.

### Expected merge conflict zones

- LOW: `CompactionEntry`, `DurableStructuralPreparation`, `prepareCompaction`'s cut-point lines, the compaction branch of `sessionEntryToContextMessages`, and `prepareOverflowCompaction`.

## 2026-12-08 - A device authority for hand links keyed by an authenticated device (senpi#5924)

### What changed

- `packages/agent/src/execution/grant-verify.ts`: `HandAuthority` gains `{ kind: "device", device }`, a device the hand's local endpoint authenticated by its signed device key. `authorize` checks no grant for it, as for `self`; `fenceSender` names the sender the epoch fence sees for each authority kind.
- `packages/agent/src/execution/remote-executor.ts`: the executor's fence sender comes from `fenceSender`, so a device link's frames are fenced by its authenticated device.

### Why

- The production `--hand` had no authenticated sender for its epoch fence. A roster id that a frame or a connection names is an assertion, not an authentication, so the fence must key on the identity the hand verified itself.

### Why an extension could not handle it

- The remote executor and its authority type are agent-core execution internals; no extension API reaches them.

### Expected merge conflict zones

- LOW: the `HandAuthority` union and `authorize` in `grant-verify.ts`; the `sender` line in `createRemoteExecutor`.

## 2026-12-08 - The ui-dialog nested plane: a hand's dialog is asked by the owning loop (senpi#5823)

### What changed

- `packages/agent/src/index.ts`: exports the `ui-dialog` plane (`UI_DIALOG_PLANE`, `askRemoteDialog`, `serveDialogPlane`) from `execution/remote-ui.ts`.
- The invoke carries the nested planes the session serves to the call (`planes`), sent only when there is one, through the remote link, protocol and executor; the conformance registry gains `DIALOG_CASES` / `DIALOG_DECLARATIONS`.

### Why

- A dialog raised by a tool on a hand had no UI to answer it and resolved to its no-UI default.

### Why an extension could not handle it

- The remote execution protocol and its nested planes are owned by the agent package.

### Expected merge conflict zones

- LOW: the remote execution exports in `index.ts`; the invoke fields and their validation in `remote-protocol.ts`.

## 2026-12-08 - An answer the agent asked for can queue ahead of earlier input (senpi#3785)

### What changed

- `packages/agent/src/agent.ts`: `Agent.steer` and `Agent.followUp` take `{ ahead?: boolean }`; `ahead` prepends the message to its queue instead of appending it.

### Why

- An asynchronous ask-user answer was appended behind messages the user queued before it, so the model received those messages first.

### Why an extension could not handle it

- The steering and follow-up queues are private to `Agent`; only it can place a message ahead of the queued ones.

### Expected merge conflict zones

- LOW: the `steer` / `followUp` method bodies in `agent.ts`.

## 2026-12-07 - Re-land bounded raw subscriber waits with emit-time usage snapshots (senpi#4054)

### What changed

- `packages/agent/src/agent.ts`: re-land the per-subscriber deadline and run-owned abort/release race of #4080 (reverted in #8231). A timeout identifies the listener, marks a local failure, aborts the run, and retires that listener only for the current run.
- `packages/agent/src/local-failure.ts`: share the local-failure marker with subscriber deadline errors so they cannot enter provider fallback.
- `packages/agent/src/agent-loop.ts`: build the `message_start` and `message_update` message from the usage recorded when the provider pushed the event (`usageAtPush`), not from the live partial.

### Why

A raw `Agent.subscribe` promise was awaited without a bound, so a stuck subscriber kept the run busy forever. Re-landing it exposed a race: the provider keeps writing usage into the one shared partial while the loop awaits subscribers, so an event emitted later carried a later chunk's usage. The extra microtasks of the bounded wait changed which value leaked through (senpi#8230).

### Why an extension could not handle it

Subscriber dispatch and assistant event construction are core loop code below the extension lifecycle.

### Expected merge conflict zones

`AgentOptions`, subscriber dispatch and run finalization in `agent.ts`; the `start` and content-event cases of `streamAssistantResponse` in `agent-loop.ts`.

## 2026-12-06 - Transport-silence bound and provider-wait status (senpi#4608)

### What changed

- `packages/agent/src/transport-silence.ts` (new): `watchTransportSilence` arms a bound on a provider request that receives no bytes at all, re-armed by every transport byte and assistant event, and reports `TransportSilenceStatus` (`silentSince` after 15 s without bytes, `undefined` once bytes resume or the request ends). Expiry ends the request with `StreamTransportSilentError` ("Provider transport went silent and timed out after Nms ...").
- `packages/agent/src/agent-loop.ts`: `streamAssistantResponse` starts the watch before the stream function runs, feeds it from `onTransportActivity` and from each read event, enforces the bound only when `sendsTransportKeepAlives(model)`, aborts the request with the error on expiry, counts that error with the other bounds when a caller abort follows, and disposes the watch in `finally`.
- `packages/agent/src/types.ts`: `AgentLoopConfig.transportSilenceTimeoutMs` and `onTransportSilence`.
- `packages/agent/src/agent.ts`: `AgentOptions.transportSilenceTimeoutMs`, `Agent.transportSilenceTimeoutMs`, and `Agent.onTransportSilence(listener)`, forwarded into the loop config.
- `packages/agent/src/index.ts`: exports `StreamTransportSilentError`, `TRANSPORT_SILENCE_NOTICE_MS` and `TransportSilenceStatus`.

### Why

- A connection that accepted a request and then delivered nothing (no events, no `ping`, no `:` keep-alives) held the turn until the long start bound, with nothing on screen. Routes that send keep-alives while the model thinks do not go a minute without bytes, so silence that long is a dead attempt.

### Why an extension could not handle it

- The bound has to see transport bytes of the loop's own provider request and abort that request; extensions see neither.

### Expected merge conflict zones

- MEDIUM: `agent-loop.ts` `streamAssistantResponse` (before the stream function call, its `onTransportActivity`, the event loop head, `callerAbortedPastBound`, `finally`).
- LOW: the keep-alive neighbourhood of `types.ts` and `agent.ts`, and the export list in `index.ts`.

## 2026-12-06 - Revert bounded raw subscriber waits (senpi#8230)

### What changed

- `packages/agent/src/agent.ts`, `packages/agent/src/local-failure.ts`: restored to their state before #4080 (`git revert -m 1 5a291df8d5`). The "Bound raw subscriber waits without losing ordering (senpi#4054)" entry is withdrawn until #4054 relands.

### Why

After #4080, a pre-settlement draft committed by an `agent_before_settle` hook during an abort was lost (`agent-session-boundaries.test.ts`). It also put `usage` 0 -> 1/1/2 on a `toolcall_delta` message update in every fused-equivalence case. Both turned `main` red (senpi#8230).

### Why an extension could not handle it

This is a revert of core event dispatch, which sits below the extension lifecycle.

### Expected merge conflict zones

The same zones #4080 touched in `agent.ts` (subscriber dispatch, run finalization) and `local-failure.ts`.

## 2026-12-05 - A session opens a scope's epoch floor before its first call (#8146)

### What changed
- `packages/agent/src/execution/remote-link.ts`: `HandLink.openScope(scopeId, signal?)` sends `floor` on the scope's lane and resolves `{ kind: "open" }` only on the hand's `floor_ack` at exactly this epoch, else `{ kind: "refused", reason }` with the lazy path's refusal strings, or `aborted` when the signal fires first. A closed link answers `{ kind: "refused", reason: "hand_closed" }` without sending a floor, and `close()` settles every `openScope` still waiting the same way (its abort listener removed). The first-dispatch open (`whenOpen`) goes through it; `createEpochGate` stays private.
- `packages/agent/src/execution/remote-tool-host.ts`: `createRemoteToolHost(...)` exposes `openScope`.
- `packages/agent/src/index.ts`: exports the `OpenScopeResult` type.
- `packages/agent/src/execution/testing/epoch-harness.ts`: the epoch rig gains `openScope(brain, scope, signal?)`.

### Why
- senpi#5932: loop hooks run before a scope's first tool call, and the floor opened only at that first call, so a fresh or just-moved session left the hand without a floor while hooks ran, and an old owner's late call was still admitted.

### Why an extension could not handle it
- The floor gate and the transport's only frame receiver (which routes `floor_ack`) are private to the hand link; no extension can send a floor or observe its answer.

### Expected merge conflict zones
- LOW: `packages/agent/src/execution/remote-link.ts` (`HandLink` interface, `whenOpen`), `packages/agent/src/index.ts` (one type export next to `createRemoteToolHost`).

## 2026-11-22 - show_html_page reports an inline display from the client's inline_html capability (senpi#6346)

### What changed

- `packages/agent/src/execution/remote-protocol.ts`
- `packages/agent/src/execution/remote-tool-host.ts`
- `packages/agent/src/execution/remote-executor.ts`: a `RemoteInvoke` carries the optional boolean `inlineHtml` (validated on decode), the remote tool host reads it per batch from its new `inlineHtml` option, and the executor hands it to the hand's `HandCall`.

### Why

- show_html_page read the `app` prompt surface as "this host renders the page inline", but the prompt surface only says how replies are formatted, so a client that opens with `app` and renders no pages got a result claiming the reader saw the page (senpi#6346).

### Why an extension could not handle it

- The tool's result depends on what the connected RPC client declared in the handshake, and only the RPC connection handler, the extension runner's tool context and the brain/hand call wire carry that to the tool.

### Expected merge conflict zones

- LOW: the touched spots are fork-only additions next to the senpi#6921 `promptSurface` plumbing.

## 2026-11-05 - Durable remote call and loop-hook call ids (senpi#5867)

### What changed

- `packages/agent/src/execution/tool-host.ts`: `ToolHostCall` carries an optional durable `turn` key.
- `packages/agent/src/agent-loop.ts`: each tool batch passes `turn` (the assistant message's `timestamp:responseId`).
- `packages/agent/src/execution/remote-tool-host.ts`: `remoteExecutionId(scope, turn, index, toolCallId)` replaces the per-dispatch random id for turn-bound calls; `mintId` stays for device-file operations.
- `packages/agent/src/execution/loop-hook-host.ts`: `loopHookCallKey`, an optional `callKey` on `run`, and `LoopHookClosedError` on close.
- `packages/agent/src/execution/testing/hand-harness.ts`, `testing/epoch-harness.ts`: the harnesses dispatch with a turn and can replace the brain with a fresh instance.
- `packages/agent/src/index.ts`: exports `remoteExecutionId`, `loopHookCallKey` and `LoopHookClosedError`.
- `packages/agent/src/execution/remote-tool-host.ts`: the execution id also carries the call's block index, so two calls a provider gave one id stay two calls; a result is acknowledged to the hand only after the session durably recorded its result message (`AgentLoopConfig.messageRecorded`, set by `agent-session.ts`; `remote-link.ts` hands the receiver an `ack` and no longer acknowledges an outcome nobody took; `remote-device-files.ts` acks a file outcome when its caller takes it).
- `packages/agent/src/execution/loop-hook-host.ts`: a hook call issued again under the same durable key while it waits joins the first caller's waiter; `loopHookCallKey` defines its `ordinal` (the call's position among the turn's calls of that event).
- `packages/agent/src/execution/loop-hook-host-hand.ts`: a repeated hook call this process started and has not answered is told `hook.started`, so a fresh loop host that joined it rejects with `LoopHookRestartedError` on a hand restart instead of sending the call again.
- `packages/agent/src/execution/remote-hand-ledger.ts`, `remote-executor.ts`: the ledger keeps each running call's outcome, and an invoke admitted `in_flight` on another link's executor (a successor brain after a move) waits on it and gets the result on its own link instead of no answer. Only an invoke of the same request (name, arguments and scope) joins; another scope naming that execution id is refused `identity_conflict`, as after the call settled, and a joiner whose sender the fence no longer admits once it waited is refused `epoch_fenced` instead of getting the outcome.
- `packages/agent/src/execution/testing/epoch-harness.ts`: the epoch rig can hold tool bodies.
- `packages/agent/src/types.ts`: `AgentLoopConfig.messageRecorded`, the durable-record hook a remote host waits on before acknowledging an outcome.
- `packages/agent/src/agent.ts`: `Agent.messageRecorded`, passed to the loop config.
- `packages/agent/src/execution/remote-tool-host.ts`: `remoteExecutionId` documents its precondition: the id is only as durable as `scope.id`.
- `packages/coding-agent/src/core/execution/pipeline-witness.ts`: the execution scope id is derived from the durable session id (a hash, never the id itself), per root, so a re-opened session's re-dispatch names the scope the hand recorded and an allowed cwd override starts a fresh scope.

### Why

The brain minted a new random id per dispatch, so a restarted or moved brain re-dispatching the same call reached the hand as a new call and ran it again (senpi#5867, found by the session-move and hosted-hooks design reviews).

### Why an extension could not handle it

The id is minted inside the agent loop's dispatch and the loop-hook link, before any extension sees the call.

### Expected merge conflict zones

`agent-loop.ts` tool batch dispatch; `remote-tool-host.ts` invoke construction; `loop-hook-host.ts` `run` and `close`; `src/index.ts` exports; `AgentLoopConfig` in `types.ts` and the `Agent` fields and loop config in `agent.ts`.

## 2026-10-23 - Bound raw subscriber waits without losing ordering (senpi#4054)

### What changed

- `packages/agent/src/agent.ts`: give each asynchronous subscriber a configurable finite deadline and a run-owned abort/release race. Keep registration-order awaits inside the budget. A timeout identifies the listener, marks a local failure, aborts the run, and retires that listener only from the current run's remaining events. Later rejection stays observed. The core still owns finalization and the next run retains the subscription.
- `packages/agent/src/local-failure.ts`: share the existing local-failure marker with subscriber deadline errors so they cannot enter provider fallback.

### Why

A raw `Agent.subscribe` promise was awaited without a bound. The core never reached `finishRun`, session settlement stayed busy, and neither queued input nor Escape could recover it. The existing extension-handler budget did not cover raw core listeners.

### Why an extension could not handle it

The wait is inside core event dispatch, below extension lifecycle budgets. Releasing it must retain core ownership, error classification and event ordering.

### Expected merge conflict zones

`AgentOptions`, subscriber registration/dispatch, run creation/finalization and abort handling in `agent.ts`; local error classification in `local-failure.ts`.

## 2026-11-06 - Session listing skips files that vanish mid-list; listDir fails when its directory is removed (senpi#5621)

### What changed

- `packages/agent/src/harness/session/jsonl/repo.ts`: `readSessionMetadata` skips a session file whose header read fails with `not_found` (deleted or renamed after `listDir` returned it); any other read error still fails the listing.
- `packages/agent/src/harness/env/nodejs.ts`: `listDir` re-checks the listed directory when an entry was skipped as missing, so a directory removed mid-call fails with `not_found` instead of silently returning a partial list. The re-check follows a symlink as `readdir` did, so a listed link left dangling by the removal fails the same way.
- `packages/agent/src/harness/types.ts`: documents the `listDir` race contract on `FileSystem.listDir`.

### Why

A session file can disappear between listing and reading (the same race as #5272, one step later), and a directory can disappear mid-list so every remaining `lstat` reports ENOENT; the first failure aborted the whole listing and the second silently returned a partial list.

### Why an extension could not handle it

Session listing and the Node filesystem adapter are harness internals; no extension point wraps `JsonlSessionRepo` listing or `NodeExecutionEnv.listDir`.

### Expected merge conflict zones

- LOW: `packages/agent/src/harness/session/jsonl/repo.ts` `readSessionMetadata`; `packages/agent/src/harness/env/nodejs.ts` `listDir`.

## 2026-12-05 - Nested execution boundaries (#8073)

### What changed
- `packages/agent/src/agent-loop.ts` signals the boundaries before and after execution to callers of `runToolCall`.

### Why
- A validation or preflight failure must not be counted as tool execution.

### Why an extension could not handle it
- Only the pipeline knows if the prepared tool body actually ran.

### Expected merge conflict zones
- LOW: `RunToolCallOptions` and `runToolCall` in `packages/agent/src/agent-loop.ts`.

## 2026-11-22 - Queue-scoped removal of a queued message (senpi#7316)

### What changed

- `packages/agent/src/agent.ts`: `removeQueuedMessage(message, queue?)` removes only from the named steering or follow-up queue when one is given; without it, behavior is unchanged.

### Why

- Post-compaction requeue must never move a message between queues (senpi#4068).

### Why an extension could not handle it

- The steering and follow-up queues are private to `Agent`.

### Expected merge conflict zones

- LOW: `removeQueuedMessage` in `agent.ts`.

## 2026-11-29 - The read tool uses the package's one base64 encoder (senpi#7703)

### What changed

- `packages/agent/src/harness/tools/image.ts`: the hand-rolled `encodeBase64` is removed; the read tool uses the exported `encodeBase64` of `execution/device-files.ts` (btoa over 32 KiB chunks). Both emit standard padded base64. (Landed in 4d521a6714 without its tracker entry; recorded here so the whole-tree audit passes.)

### Why

- Two encoders for the same output is duplicate code with two places to fix.

### Why an extension could not handle it

- The read tool's image encoding is part of the agent harness, not an extension surface.

### Expected merge conflict zones

- LOW: `image.ts` lost one function; an upstream change to that encoder would conflict there.

## 2026-11-22 - Expose transport activity to Agent callers (#5018)

### What changed
- `packages/agent/src/agent.ts` adds `Agent.onTransportActivity(listener)` and forwards the loop's `onTransportActivity` (SSE pings, keep-alive comments of the active request) to its subscribers.

### Why
- `packages/agent/src/agent.ts` kept transport bytes inside the loop, so the session retry watchdog could not tell a provider that was alive but not yet streaming from a wedged one.

### Why an extension could not handle it
- Transport bytes are reported only through the loop config `packages/agent/src/agent.ts` builds; no event or extension hook carries them.

### Expected merge conflict zones
- `packages/agent/src/agent.ts`: the public fields block, the method next to `subscribe`, and the loop config object (`streamKeepAliveTimeoutMs` neighbourhood).

## 2026-11-29 - The read tool uses the package's one base64 encoder (senpi#7729, part of senpi#7703)

### What changed

- `packages/agent/src/harness/tools/image.ts`: the hand-rolled `encodeBase64` next to `detectSupportedImageMimeType` is removed; `harness/tools/read.ts` imports the exported `encodeBase64` from `execution/device-files.ts` instead. Both emit standard padded base64, so the read tool's image output is byte-for-byte unchanged.

### Why

- Two base64 encoders with the same contract in one package; the read tool now shares the one the device file transfer already uses.

### Why an extension could not handle it

- This is an internal helper of a built-in tool, not an extension surface.

### Expected merge conflict zones

- LOW: the import block of `harness/tools/read.ts` and the tail of `harness/tools/image.ts`.

## 2026-11-04 - Thinking-off is never sent to a thinking-only model (senpi#5720)

### What changed

- `packages/agent/src/agent-loop.ts`: `streamAssistantResponse` sends thinking-off to a model whose level map vetoes `off` at that model's lowest supported level (`clampThinkingLevel(model, "off")`), and records that level on the reply. Explicit levels and models that support `off` are unchanged.

### Why

- A level carried over from another model (a mid-session switch to Kimi K3.1 Pro at `off`) reached the provider unclamped; K3.1 Pro rejects thinking-off with a 400 on every attempt (code-yeongyu/oh-my-openagent#12316).

### Why an extension could not handle it

- The request's model and level are fixed inside the loop after `prepareRequest`; only the loop sees the pair that is actually sent.

### Expected merge conflict zones

- LOW: the `streamFunction` call and the `result()` thinking-level stamp in `streamAssistantResponse`.

## 2026-11-20 - parked follow-ups join the next run's first turn; `all` lists every queued message (oh-my-openagent#14428)

### What changed

- `packages/agent/src/agent.ts`: a run that ends in a provider error with follow-ups still queued marks them parked, whoever owns that run's post-run decision (a retry, a compaction or `agent_before_settle`, which suppress the core's own drain). The next run started from new input (a prompt, a started delivery, a goal continuation's message) sets `takeFollowUpsAtStart`, so those follow-ups enter it at its first turn boundary instead of only after its first response; a retry or other `continue()` leaves the mark for that run, so follow-up work still waits behind a retry. A run that starts from the follow-up queue itself clears the mark. `peekQueuedMessages({ all: true })` returns every queued steering and follow-up message (new `PendingMessageQueue.all()`); in `one-at-a-time` mode it returned only each queue's next drain.
- `packages/agent/src/agent-loop.ts`: the loop's first queue poll also drains follow-ups when `takeFollowUpsAtStart` is set and no steering is queued.
- `packages/agent/src/internal-events.ts`: `InternalLoopConfig` carries the internal `takeFollowUpsAtStart` flag; the public `AgentLoopConfig` is unchanged.

### Why

- oh-my-openagent#14428: follow-ups another session queued while a run was failing were parked, and every later run whose request failed too (a started delivery, a goal continuation) settled without writing them, so they stayed pending for hours. The transcript entry is the delivery: the next run writes them before its request, whatever that request returns.
- `takeQueuedDeliveries()`, `clearQueue()` and the ticket lookups used `peekQueuedMessages({ all: true })` as "every queued message". With user input queued ahead of a delivery, an interrupt dropped the delivery from the admission ledger while it stayed queued, so the sender's redelivery was written twice.

### Why an extension could not handle it

- Queue polling inside a run and the queue snapshot are agent-loop internals; no extension hook runs at a run's first turn boundary or owns the native queues.

### Expected merge conflict zones

- LOW: `runWithLifecycle()`, `createLoopConfig()` and `peekQueuedMessages()` in `agent.ts`; the first steering poll in `runLoop()` in `agent-loop.ts`.

## 2026-11-15 - What a closed hand link suppresses, stated exactly (senpi#6777, PR #6801)

### What changed

- `packages/agent/src/execution/remote-link.ts`: comment only. A closed link ignores every inbound frame before decoding it, so a late `settled` / `terminal` frame is not acked, a `hello` re-sends no floor, and a nested `plane.request` gets no `plane.refused` (or any other plane answer). This states precisely what #6796's entry summarised as "no nested plane answer is written"; behaviour is unchanged.

### Why

- #6796 review L1: the claim about plane answers had no test; this PR adds the proof and the exact wording.

### Why an extension could not handle it

- The hand link is an agent-core execution internal.

### Expected merge conflict zones

- LOW: the comment at the top of the `transport.onFrame` handler in `remote-link.ts`.

## 2026-11-15 - A closed hand link writes nothing for inbound frames (senpi#6777, PR #6796)

### What changed

- `packages/agent/src/execution/remote-link.ts`: the inbound frame handler returns at once on a closed link, so a late `settled` / `terminal` frame is not acked, a `hello` re-sends no floor, and no nested plane answer is written.

### Why

- After `close()` the link still wrote through its closed transport in response to frames (#6791 review L1).

### Why an extension could not handle it

- The hand link is an agent-core execution internal.

### Expected merge conflict zones

- LOW: the top of the `transport.onFrame` handler in `remote-link.ts`.

## 2026-11-15 - A closed hand link sends nothing (senpi#6777, PR #6791)

### What changed

- `packages/agent/src/execution/remote-link.ts`: `close()` marks the link closed; a `dispatch` after it settles at once as `{ kind: "closed", sent: false }` (the tool host's `cancelled`, a device file operation's `hand_unreachable`) instead of sending on the closed link.

### Why

- A call made after `close()` went out on a link whose transport the host had already closed (#6785 review L2). The one designed re-send, a durable hand's `hello`, happens on an open link, so nothing relies on post-close sends.

### Why an extension could not handle it

- The hand link is an agent-core execution internal.

### Expected merge conflict zones

- LOW: `dispatch` and `close()` in `remote-link.ts`.

## 2026-11-15 - A sent device file operation is interrupted when the hand link closes; split-local closed calls (senpi#6777, PR #6783)

### What changed

- `packages/agent/src/execution/remote-device-files.ts`: a `closed` reply for an operation that was sent fails `interrupted` with `reason: "hand_restarted"` and `uncertain: true`, like a `terminal` reply; one never sent stays `hand_unreachable`.
- With #6778, a closed tool call under `placement: "split-local"` returns the non-error `TOOL_RESULT_PLACEHOLDER` (sent or not), where it used to return an error; this follows the split-local recovery rule, under which the session's own recovery decides.

### Why

- `hand_unreachable` reads as "did not happen" and invites a retry of a write that may have landed (#6778 review L1). The split-local outcome was not stated (#6778 review L4).

### Why an extension could not handle it

- The device file client and the remote tool host are agent-core execution internals.

### Expected merge conflict zones

- LOW: the `closed` case of `valueOf` in `remote-device-files.ts`.

## 2026-11-15 - A tool call pending when the hand link closes ends as hand_restarted or cancelled (senpi#6777, PR #6778)

### What changed

- `packages/agent/src/execution/remote-link.ts`: the `closed` reply carries `sent`, whether the call's invoke had been handed to the transport.
- `packages/agent/src/execution/remote-tool-host.ts`: a `closed` reply maps through `terminalResult`: `hand_restarted` (uncertain, hooks may have run) when sent, `cancelled` (no effect) when never sent, instead of an untyped error.

### Why

- When the hand dies or is replaced mid-call, the model needs to know whether the call may have run; a hosted brain had to patch this locally.

### Why an extension could not handle it

- The remote tool host and the hand link are agent-core execution internals.

### Expected merge conflict zones

- LOW: the `resultOf` switch in `remote-tool-host.ts`; `close()` in `remote-link.ts`.

## 2026-11-15 - Late hand results reach the brain over a durable, bounded wake link (senpi#5778, senpi#6763, PR #6767)

### What changed

- `packages/agent/src/execution/wake-link.ts` (new): the wake link on the hand transport's `hand.wake` lane. `createHandWakeLink` (hand end) commits each wake before sending it; on start and on the brain's `wake_reoffer` it sweeps the outbox, then sends every due drop report as `wake_dropped` with its `eventId` and every un-acked wake as `wake`, and applies the brain's `wake_receipt`. A wake it cannot record goes out as a best-effort `wake_dropped` (`unrecorded`, no `eventId`). `serveHandWakes` (brain end) passes the brain's `check` to `inbox.receive`, which runs it only for a new wake of a bound scope (an unbound scope is retryable `unknown_scope`; `not_scope_session` is reported as `WakeRefusedError`), commits each wake or durable drop report to the inbox, answers the receipt only after the commit, hands first commits to `onCommitted` and best-effort drops to `onDropped`, and reports an undecodable frame to `onFault`.
- `packages/agent/src/execution/wake-outbox.ts`: optional `limits` (per scope and total; past either a wake the brain refused for good is evicted with all its state, reported `refused`, or else the new wake is refused before it is sent, `WakeOverflowError`, reported `overflow`; a sent wake is never evicted) and `onFault`. Drop reports (`overflow`, `expired`, `refused`, `malformed`) are durable records in the outbox document (`drops`), acked like wakes, coalesced only while this instance never sent them, never bounded and never reported dropped themselves. A refusal for good records its time; when it lapses after the retention the wake is reported `refused`, and `sweep` purges refusal entries whose wake is gone. `sweep` also removes malformed entries (reported `malformed`, `MalformedWakeError` to `onFault`). `due()` lists drop reports first, then un-acked wakes.
- `packages/agent/src/execution/wake-outbox-record.ts` (new): the strict outbox record codec and the drop-report bookkeeping.
- `packages/agent/src/execution/wake-inbox.ts`: `receive(sender, wake, check?)` acks a duplicate first, then refuses a closed scope, then checks the binding and runs `check`; optional `onUndeliverable` and `maxAttempts` (default 3). With them a wake whose consumer throws is reported, kept for later drains with its failure count in the record (`failures`), and taken as poisoned at its last attempt, while the wakes behind it are delivered. Without them a failure rejects the drain, as before. `sweep` keeps the other fields of the record.
- `packages/agent/src/execution/wake-types.ts`: `WakeRefusal` adds `not_scope_session`; `WakeDropReason`, `WAKE_DROPPED_SOURCE`, `WakeLimits`; the outbox record's `drops` and timed `refused`; the inbox record's `failures`; the meaning of `WakeEvent.scope`.
- `packages/agent/src/execution/wake-delivery.ts` (new): the brain side of a hand's wakes. `parseHandWake` (sources `message`, `user_message`, `entry`, `notice`, `wake.dropped`), `deliverHandWake` (the call a local session makes; a wake that would start a turn is skipped in a one-shot session or one without a model), `deliverHandDrop` (the consumer of `onDropped`: a warning notice), `scopeSessionCheck` (for `serveHandWakes({ check })`), `ONE_SHOT_MODES`.
- `packages/agent/src/index.ts`: exports all of the above, `createWakeOutbox`, `createWakeInbox`, `WAKE_RETENTION_MS` and the `MemoryStoreMedium` type.

### Why

- S14 built the durable outbox and inbox but nothing wired them, so a hand's late results had no reliable way to the brain (senpi#5778, senpi#6763). The #6767 review asked for a bound on un-acked wakes with reported drops (M1), strict decoding (L2) and a session check on the brain (L3). The hosted brain's lane (omo-service#1176) asked for the delivery functions from `packages/agent/src/index.ts`, the package entry it already imports, for undecodable frames to be reported, and for one undeliverable wake to stop blocking the inbox.

### Why an extension could not handle it

- The outbox, the inbox, the wake link and the hand transport are agent-core primitives below the extension layer, and only `packages/agent/src/index.ts` makes them reachable from the package.

### Expected merge conflict zones

- LOW: the export block of `packages/agent/src/index.ts`.

## 2026-11-08 - Agent forwards a hosted commitStep to every loop run (senpi#6236)

### What changed

- `packages/agent/src/agent.ts`: `AgentOptions.commitStep` (typed as `AgentLoopConfig["commitStep"]`), kept in a private read-only field and forwarded by `createLoopConfig` only when set. Every loop entry (initial prompt, queued continuation, `continue()`, post-run drains) goes through `createLoopConfig`, so this one site reaches them all.

### Why

- Custody C6 C.P3 (row CK1p): a hosted session must install its durable step commit through a public option instead of patching the agent's private loop config. Fused and split-local agents leave it unset, and their stream options stay key-identical.

### Why an extension could not handle it

- The loop config is assembled inside `Agent`; an extension has no access to it, and the hosted wrapper constructs the `Agent` itself.

### Expected merge conflict zones

- LOW: the `AgentOptions` interface, the field list, the constructor assignments and the `createLoopConfig` object in `packages/agent/src/agent.ts`, each one added line beside `executionScope`.

## 2026-11-05 - Session entries on the store's append-only record log (S21b-a, senpi#5955)

### What changed

- `packages/agent/src/durable/session-store.ts`: a session's entries are records in the store's append-only log, one kind per session (`session/<id>`). A record is an append (one entry) or a rewrite (the full header and entries, replacing everything before it). `readSessionState` reads the last rewrite plus every later append in seq order (a key seen twice keeps its first record). The manifest document holds only the header a new session starts with; a divergence is its own document (`divergenceWrite`). `manifestWrite`, `divergenceWrite`, `appendRecordWrites` and `rewriteRecordWrite` are the one layout both writers use; the manifest key and record kind stay module-private. An append's record id names the session, the rewrite count the handle last saw and the entry key, so a key another process committed first is refused by the store (`duplicate-record-id`) and surfaces as the session store's `duplicate-entry`; a handle still refuses a duplicate key against the entries it holds. A session stored in the layout before the record log (a manifest with `entryIds`) is refused as `corrupt-session`, with the instruction to re-import it from its JSONL file.
- `packages/agent/src/index.ts`: exports that layout (`manifestWrite`, `divergenceWrite`, `appendRecordWrites`, `rewriteRecordWrite`, `readSessionState`, `SessionState`) from the main entry for the S07 importer.

### Why

Measured: two processes bound to one session, each appending, kept only one writer's entries. Each handle held the entry list in memory and wrote the whole manifest per append, so the last writer won. Row S21b (senpi#5822) needs co-bound Bun processes to keep writing. The store contract (DurableStore/SyncCommitStore) does not change.

### Why an extension could not handle it

The session store's own storage layout.

### Expected merge conflict zones

`session-store.ts` (layout functions, readSessionState, planAppend/planRewrite, the open handles); the durable-store export block in `packages/agent/src/index.ts`.

## 2026-11-06 - Hand rig steps take a measured number of event-loop turns (senpi#6115)

### What changed

- `packages/agent/src/execution/testing/hand-harness.ts`: `drain`, the wait every rig step takes between manual-clock advances, now takes a fixed `IO_TURNS_PER_STEP = 8` event-loop turns (`setImmediate`, or a timer turn where the host has none) instead of exactly one. The count is measured, not derived (an immediate turn and a timer hop are not one-to-one): on the FAULT-HAND cases over the async store, 2 turns per step still fails, 4 passes on every run, and 8 is 4 with the same margin again.

### Why

- senpi#6114: `test/execution/hand-conformance-async-store.test.ts` FAULT-HAND-01..05 failed `every call settled: not reached within 600000 ms of transport time` on main. The async store confirms each write only after three `setTimeout(0)` hops, the rig delivers carrier messages on the manual clock, and one `setImmediate` per 5 ms tick let a write land one hop per tick while the fault profile's own timers kept re-arming ahead of it, so `settle` spent its whole transport budget. Deterministic locally from #6051's own commit (which added the test); the previous main runs were green only by runner timing.
- The turns are immediates, not `setTimeout(0)`: node clamps `setTimeout(0)` to about 1 ms, and a 600 s transport budget is 120,000 ticks, so timer turns cost about 150 s per case against vitest's 30 s wall limit. `setImmediate` costs microseconds, and each loop iteration still runs the timers phase, so pending `setTimeout(0)` hops land between two immediates. A fixed count, not a quiet-loop probe: the rig cannot observe from inside the loop whether other work is pending (a probe built from immediates always reads busy), so the count is stated as the measured bound, and an adapter needing more raises it.

### Why an extension could not handle it

- The harness is the conformance rig every hand case runs on; its step semantics are not reachable from an extension.

### Expected merge conflict zones

- LOW: the `drain`/`ioTurn` block near the top of `hand-harness.ts`.

## 2026-11-05 - The local device files carry a brand (senpi#6054)

### What changed

- `packages/agent/src/index.ts`: exports `isLocalDeviceFiles` and `LOCAL_DEVICE_FILES` from the device-files module.

### Why

An extension that keeps its own local file path on a fused session must tell `ctx.deviceFiles` on a fused session (the local filesystem) from a split session's hand channel; a fresh `localDeviceFiles()` object carried no marker (senpi#5839).

### Why an extension could not handle it

The objects are built by the engine, and the session side is not exposed to extensions.

### Expected merge conflict zones

The device-files export block in `index.ts`.

## 2026-11-05 - Session store exported from the main entry (S20b, senpi#5897)

### What changed

- `packages/agent/src/index.ts`: exports `openSessionStore`, `openSyncSessionStore`, `SessionStoreError`, their handle/session types and `SyncCommit`/`SyncCommitStore` from the package's main entry, alongside the `./conformance` exports.

### Why

`packages/coding-agent`'s `SessionManager` binding (S20b, senpi#5827) uses the session store at runtime and imports only the main entry; the `./conformance` entry is a test-support surface.

### Why an extension could not handle it

Package entry exports are part of the package itself.

### Expected merge conflict zones

The durable-store export block in `packages/agent/src/index.ts`.

## 2026-11-05 - Harness tool bodies run on the cleared arguments (senpi#5883)

### What changed

- `packages/agent/src/harness/execution/tools.ts`: `executeToolCall()` runs the body on `call.args` (the object `after_tool` sees) instead of the host's frozen copy, after a new `unrecordableArguments()` check that settles arguments JSON cannot carry as a tool error.
- `packages/agent/src/harness/execution/tool-host-call.ts`: `runOnPreparedToolHost()`'s `run` no longer receives the host's arguments copy.

### Why

senpi#5861: since senpi#5859 the body got the host's JSON copy, so in-place edits no longer reached `after_tool`, a `Date` from `prepareArguments` arrived as a string, and a BigInt threw untyped. The host still records its JSON copy.

### Why an extension could not handle it

The harness's tool execution is internal to `AgentHarness`; no extension point wraps it.

### Expected merge conflict zones

- LOW: `execution/tools.ts` `executeToolCall()`; `tool-host-call.ts` `runOnPreparedToolHost()`.

## 2026-11-05 - A tool result JSON cannot carry settles as a tool error (senpi#5878)

### What changed

- `packages/agent/src/execution/prepared/executor-freeze.ts`: new `recordedResult()` pairs a settled body with its durable ledger value. When `resultValue()` cannot serialize the content, it returns an `isError` result reading `Tool result content is not JSON: <reason>` and records that instead.
- `packages/agent/src/execution/prepared/executor.ts`: the release path settles through `recordedResult()` instead of calling `resultValue()` directly.

### Why

senpi#5864: after a tool body ran on the prepared ToolHost, content JSON cannot carry made the release reject with `TypeError: Do not know how to serialize a BigInt`. Before the host, the caller got the tool's result back. A typed tool error keeps the run going and names the broken content contract.

### Why an extension could not handle it

The release path is internal to the prepared executor; no hook runs between the body's result and the ledger write.

### Expected merge conflict zones

- LOW: `executor.ts` `runReleased()` around the result step; `executor-freeze.ts` after `resultValue()`.

## 2026-11-05 - ToolHost.deviceFiles (senpi#5839)

### What changed

- `packages/agent/src/execution/tool-host.ts`: `ToolHost` gains an optional `deviceFiles(scope)` that returns the `DeviceFiles` of the device the host runs calls on.

### Why

Extensions on the loop side of a split session need the hand's file channel for the session's scope (senpi#5839).

### Why an extension could not handle it

The tool host is chosen by the embedder below the extension layer; an extension cannot reach it.

### Expected merge conflict zones

The `ToolHost` interface in `tool-host.ts`.

## 2026-11-05 - Sync commit capability and a session store over DurableStore (S20a, senpi#5866)

### What changed

- `packages/agent/src/durable/store.ts`: `SyncCommit` (`commitSync`) and `SyncCommitStore`. `DurableStore` itself is unchanged and stays async.
- `packages/agent/src/durable/store-memory.ts`: `openMemoryStore` returns a `SyncCommitStore`; `commit` wraps `commitSync`.
- `packages/agent/src/durable/session-store.ts` (new): `openSessionStore` (any `DurableStore`) and `openSyncSessionStore` (a `SyncCommitStore` only, enforced by the parameter type). It keeps S07's key schema for the manifest and entries, so the importer and the store share one format.
- `packages/agent/src/durable/testing/sync-commit-cases.ts` (new): SYNC-COMMIT-01/02, a separate registry run only by backends with `commitSync`. The Durable Object store confirms durability only asynchronously, so it is not in it.
- `packages/agent/src/conformance/index.ts`: exports the types, the session store and the SYNC-COMMIT cases.

### Why

Plan row S20 (senpi#5827), part a: the store-first session needs a durable session record a hosted brain can hold, and `SessionManager`'s "a throw means the entry did not take" contract has to hold on the same call. That needs a synchronous durable commit on the backends it runs on.

### Why an extension could not handle it

The durable store contract and its backends are core packages; extensions do not reach them.

### Expected merge conflict zones

`durable/store.ts` after the `DurableStore` interface; `store-memory.ts` `openMemoryStore`; the store export block in `conformance/index.ts`.

## 2026-11-04 - Export the admission line type from the conformance entry (S37, senpi#5732)

### What changed

- `packages/agent/src/conformance/index.ts`: exports the `AdmissionLine` type, so a writer outside this package can take the store's single admission line.

### Why

- The headless engine's takeover ledger shares the store's admission line (senpi#5732).

### Why an extension could not handle it

- It is this package's public type surface.

### Expected merge conflict zones

- LOW: one export line, identical to the one senpi#5660 adds.

## 2026-11-05 - The session plane and the user-set thread chain count (senpi#5882)

### What changed

- `packages/agent/src/execution/plane-session.ts` is new: `SESSION_PLANE`, `SessionPlaneRequest`, `decodeSessionPlaneRequest()`, `loopSideToolNames()`, `serveSessionPlane()`, `createSessionPlaneClient()`, `createLoopToolHost()` and `createSplitToolHost()`.
- `packages/agent/src/execution/chain-count.ts` is new: `CHAIN_COUNT_LIMIT`, `CHAIN_ORIGIN`, `ChainCountLimitError`, `nextChainCount()`, `decodeChainCount()` and `admitChainCall()`.
- `packages/agent/src/index.ts`: exports both.

### Why

On a split session the session tools (todo, thread tools, subagents, and the other tools declared `runs: "brain"`) must run where the loop runs: the hand owns no session. A hand-run tool that needs one asks the brain over the nested plane from S31. Thread chains may recurse across sessions (A→B→A is allowed); the only limit is a count the user sets, unlimited by default, and there is no cost limit (decision K8).

### Why an extension could not handle it

Placement is decided per call by the loop's ToolHost, which an extension cannot replace for the session's own loop.

### Expected merge conflict zones

`src/index.ts` exports.

## 2026-11-05 - Harness tool bodies run on the prepared ToolHost (senpi#5859)

### What changed

- `packages/agent/src/harness/execution/tool-host-call.ts` is new: `runOnPreparedToolHost()` runs one cleared harness call as a one-call sequential batch on `createPreparedToolHost` with its own in-memory batch store, a pass-through argument schema (the harness already prepared, validated and hooked the call) and the caller's witness sink.
- `packages/agent/src/harness/execution/tools.ts`: `executeToolCall()` runs the tool body through it inside the same effect-gate admission, keeping the harness's own abort signal, update callback, `isError` rules and error result.
- `packages/agent/src/harness/agent-harness.ts`, `runtime/types.ts`, `runtime/harness.ts`, `runtime/drive/tools.ts`: the `onExecutionPipeline` option reaches `executeToolCall()`.

### Why

Plan row S19c (senpi#5829): no harness tool body runs outside the ToolHost.

### Why an extension could not handle it

The harness's tool execution is internal to `AgentHarness`; no extension point wraps it.

### Expected merge conflict zones

`execution/tools.ts` `executeToolCall()`; the `AgentHarnessOptions` interface; `Config` in `runtime/types.ts`.

## 2026-11-05 - Optional commitStep loop hook and the ModelEgress types (custody CK1, senpi#5857)

### What changed

- `packages/agent/src/agent-loop.ts`: one statement after a step's provider tool results are emitted and before `shouldTerminateAssistantTurn`: `if (config.commitStep) await config.commitStep({ message, providerToolResults })`. A rejection leaves the loop with no further events and no tool dispatch.
- `packages/agent/src/types.ts`: `StepCommit`, `StepCommitFn` and the optional `AgentLoopConfig.commitStep`.
- `packages/agent/src/index.ts`: exports the egress types (`packages/agent/src/egress/types.ts`, new) and `StepCommitError` / `isStepCommitError` / `StepCommitFailure` (`packages/agent/src/step-commit.ts`, new; the error is branded with a registry symbol, so a value from another copy of the package is still recognised).

### Why

A hosted brain must make each model step durable before the loop acts on it (dispatches tools, ends the turn), so a crash or a moved session never acts on a step that is not committed (#5830). Every local assembly leaves `commitStep` unset; the statement is then a false branch with no await, pinned by a microtask-count golden recorded on the loop before the change.

### Why an extension could not handle it

The commit point sits inside the loop between the provider tool-result emits and the turn-end decision; no event or hook runs at that point with the step's complete message and its provider tool results, and an event sink cannot make several sink calls one durable write.

### Expected merge conflict zones

- LOW: the provider tool-result loop in `runLoop` of `agent-loop.ts`; the `finishTurn` neighbourhood of `AgentLoopConfig` in `types.ts`; the `agent-loop.ts` export line in `index.ts`.

## 2026-11-04 - Loop-hook link and KILL-HOOK (S33, senpi#5741)

### What changed

- `packages/agent/src/execution/loop-hook-host-protocol.ts`, `loop-hook-host.ts`, `loop-hook-host-hand.ts` are new: the one-lane loop-hook protocol, the loop host's side (`createLoopHookHost`) and the user machine's side (`serveLoopHooks`).
- `packages/agent/src/execution/testing/kill-hook.ts` is new: KILL-HOOK-01..05.
- `packages/agent/src/conformance/registry.ts` registers the KILL-HOOK cases; `packages/agent/src/conformance/index.ts` exports `KILL_HOOK_CASES` and `KILL_HOOK_DECLARATIONS`.
- `packages/agent/src/index.ts` exports the loop-hook host and hand.

### Why

Brain/hand split S33 (decisions C8, K5, K7): with the loop away from the user's machine, the user's loop hooks still run on that machine and shape the provider request, and the work pauses while that machine is offline.

### Why an extension could not handle it

The link runs below the session, on the execution transport; no extension sees the loop host's provider requests before they leave.

### Expected merge conflict zones

`conformance/registry.ts` tail (the registry chain S27a, S26b, S33, S35); the `execution/` export block of `src/index.ts`; the `./conformance` export list.

## 2026-11-04 - Epoch floor on the hand (senpi#5739)

### What changed

- `packages/agent/src/execution/remote-epoch.ts` and `remote-epoch-gate.ts` are new: the hand's per-scope epoch fence and the session's floor gate.
- `packages/agent/src/execution/remote-protocol.ts`: `floor`, `floor_ack` and `floor_refused` messages; an optional `epoch` on invoke, abort and ack.
- `packages/agent/src/execution/remote-executor.ts`: optional `fence`; floor frames answered; fenced invokes refused (without a ledger, again right before the tool runs) and fenced aborts and acks ignored.
- `packages/agent/src/execution/remote-tool-host.ts`: optional `epoch`, passed to the hand link.
- `packages/agent/src/execution/remote-link.ts`: with an epoch, each lane dispatches calls and file operations after its floor ACK, stamps the epoch on every invoke, file operation, abort and ack, re-sends the floor on `hello` and re-sends pending calls only after its new ACK; a refused epoch ends the message `epoch_refused`.
- `packages/agent/src/execution/remote-file-call.ts`, `remote-device-files.ts`: a file operation carries its epoch to the hand's fence; an epoch refusal is `refused_by_policy`.
- `packages/agent/src/execution/ledger.ts`, `ledger-types.ts`: an optional in-slot guard on `admit` and `apply`; refusal `epoch_fenced`.
- `packages/agent/src/execution/remote-hand-ledger.ts`: the guard on every walk step and on the ack, a fenced walk's record cancelled, recovery once per process.
- `packages/agent/src/index.ts`: exports the fence surface and the floor message types.

### Why

Brain/hand split S35 (senpi#5729): after a move, an old owner's delayed command must not run after the new owner's first one, and the new owner dispatches only after the hand acknowledged its floor.

### Why an extension could not handle it

The check must run inside the hand's own ledger admission slot and before its scope opens.

### Expected merge conflict zones

`remote-executor.ts` frame dispatch and options; `remote-tool-host.ts` dispatch; `src/index.ts` exports.

## 2026-11-04 - Prepared executor and batch host in the agent package (senpi#5738)

### What changed

- `packages/agent/src/execution/prepared/` is new: the prepared executor and the prepared batch host, moved from `packages/coding-agent/src/core/execution/`. A loop with no execution scope (an empty workspace root) now admits its per-batch ledger under a fixed in-process workspace name.
- `packages/agent/src/execution/canonical-digest.ts` is new: the one canonical JSON and Web Crypto SHA-256 every execution digest hashes.
- `packages/agent/src/execution/coordinator-plan.ts`: the manifest digest uses `canonical-digest.ts` instead of its own copy.
- `packages/agent/src/index.ts`: exports `createPreparedToolHost`, `canonicalJson`, `toStoreValue`, `openMemoryBatchStore` and `BatchStoreMissingError`, and the package entry's `Agent` and loop functions from `public-entry.ts` (they shadow the loop core's).
- `packages/agent/src/agent-loop.ts`: with no `toolHost`, the default host is the prepared pipeline over `config.batchStoreFactory`; no factory throws `BatchStoreMissingError`.
- `packages/agent/src/agent.ts` and `packages/agent/src/types.ts`: the `batchStoreFactory` option and the `BatchStoreFactory` type.
- `packages/agent/src/execution/tool-host.ts`: `BatchStoreMissingError`, `PreflightCarryMissingError` and `noPreflightCarry`.
- `packages/agent/src/execution/prepared/executor-pipeline.ts` (senpi#5795): `PreparationSource` requires `afterToolFreeze`, and the pipeline's `afterFreeze` calls it, so every `createPreparedToolHost` caller must say what follows a call from its preflight object to the frozen copy. `agent.ts`, `types.ts`, `agent-loop.ts` (refuses with `PreflightCarryMissingError` when unset), `index.ts` and `public-entry.ts` (defaults `noPreflightCarry`) carry the option.
- `packages/agent/src/execution/prepared/pipeline-prepared-batch.ts` (senpi#5796): a call's command ID is its block position and the resolved-tool map is keyed by the call, so a batch that repeats a call ID runs each block.
- `packages/agent/src/public-entry.ts` and `packages/agent/src/execution/prepared/memory-batch-store.ts` are new: the package entry's defaulting wrappers and the fresh per-batch in-memory store, both outside the loop-core closure.
- `packages/agent/src/conformance/loop-core-manifest.ts`: lists the host-free prepared pipeline modules; `durable/store-memory.ts` stays out.
- Removal (S36, Z3.d1): `agent-loop.ts` loses its own scheduler (`executeToolCallsSequential`, `executeToolCallsParallel`, `runPreparedToolCall`, `isSequentialToolCall`); `tool-name-alias.ts` loses `resolveCallTool`, whose only caller was that scheduler; `execution/tool-host.ts` narrows the witness to `pipeline: "prepared"`; `execution/coordinator-plan.ts` reworded a comment that named the removed scheduler.

### Why

Plan row S36: the legacy scheduler in `agent-loop.ts` can only be removed once the loop's own package carries the pipeline that replaces it. The executor needed only agent-core, and a browser-safe digest keeps `node:crypto` out of the core. Amendment A4: the loop core names only the store factory type and builds no store (senpi#4996); the entry supplies a fresh store per batch, because a call's command ID is the model's call ID and providers reuse those across turns.

### Why an extension could not handle it

The loop's default tool execution is the agent package's own contract.

### Expected merge conflict zones

`src/index.ts` exports; `coordinator-plan.ts` digest helpers.

## 2026-11-03 - Device run operation for the memory component's git and lsof (senpi#5696)

### What changed

- `packages/agent/src/index.ts`: exports `RUN_CHANNEL`, `DeviceRunRequest` and `DeviceRunResult`. `DeviceFiles` gains `run()`, a direct spawn on a fused session; on a split session it is the hand's allowlisted `run`, advertised as `run/1`.

### Why

- The memory component also runs `git` and `lsof`. Running them on the device, inside a fixed allowlist, is the only option that keeps every memory capability while its files stay on the device (senpi#5645, design option (b)).

### Why an extension could not handle it

- The operation rides the hand's execution protocol and admission, which live in the agent core.

### Expected merge conflict zones

- LOW: the device-file export block in `packages/agent/src/index.ts`.

## 2026-11-03 - Export the admission line type from the conformance entry (S34, senpi#5652)

### What changed

- `packages/agent/src/conformance/index.ts`: exports the `AdmissionLine` type, so a writer outside this package can take the store's single admission line.

### Why

- The headless engine's presence ledger shares the store's admission line (senpi#5652).

### Why an extension could not handle it

- It is this package's public type surface.

### Expected merge conflict zones

- LOW: one export line.

## 2026-11-03 - Device files reach the hand's disk through a file channel (senpi#5691)

### What changed

- `packages/agent/src/index.ts`: exports the device file channel (`DeviceFiles`, `DeviceFileError`, its codes, the operation and outcome codecs, `FILE_CHANNEL`, `FILE_CHANNEL_MAX_BYTES`, `HELLO_WAIT_MS`) and the `RemoteFile` message type. The new modules under `src/execution/` are fork-only; `src/node.ts` adds the node-only `localDeviceFiles()`.

### Why

- Memory operations must stay on the device wherever the loop runs (senpi#5645, S40): extension code needs one way to the device's files that is the local filesystem on a fused session and the hand's own disk, through its grant, handlers and policy, on a split one.

### Why an extension could not handle it

- The channel rides the hand's execution protocol and admission (grant, scope binding, ledger), which live in the agent core; an extension cannot add a wire message kind or reach the hand's executor.

### Expected merge conflict zones

- LOW: the export list in `packages/agent/src/index.ts`, next to the remote executor exports.

## 2026-11-03 - In-process ToolHost context (senpi#5657)

### What changed

- `packages/agent/src/agent-loop.ts`: passes `local: { context, assistantMessage }` to the ToolHost.
- `packages/agent/src/execution/tool-host.ts`: optional `ToolHostOptions.local`.
- `packages/agent/src/execution/tool-outcome-events.ts`: the module description is a file comment instead of the first function's JSDoc.
- `packages/agent/src/index.ts`: exports the coordinator, ledger, memory store, admission line and `withToolNameCorrection`.

### Why

The prepared pipeline (brain/hand split S18b) runs today's preparation steps in the loop's process and needs the loop's context and the issuing assistant message; a remote host never reads them.

### Why an extension could not handle it

The ToolHost seam's options are the agent loop's own contract.

### Expected merge conflict zones

`agent-loop.ts` at the ToolHost call; `src/index.ts` exports.

## 2026-11-03 - Durable scope lifecycle on the endpoint; LIFECYCLE, SCOPE and MULTI-LIFE-01 cases (S15, senpi#5681)

### What changed

- `packages/agent/src/execution/scope-lifecycle.ts` (new): `createScopeLifecycle` keeps a durable record per scope. A lifecycle event from the issuer commits its handler's effect before it is admitted, and later calls of that scope wait for it. Only the issuer closes. A forced close writes every live resource's terminal outcome first. The idle TTL never closes a scope with live resources. Close and the sweep decide inside the admission line, so a racing hold is never dropped. A close waits for an event in progress. A call on a closed or unknown scope throws `ScopeUnavailableError` and never runs.
- `packages/agent/src/execution/testing/{lifecycle-cases,scope-cases,multi-lifecycle-cases,lifecycle-registry}.ts` (new): LIFECYCLE-01..03, SCOPE-01..02, MULTI-LIFE-01. `batch-harness.ts`: `scopes(idleTtlMs, dieAt?)`.
- `packages/agent/src/conformance/{registry,index}.ts`: the cases are registered and exported with `createScopeLifecycle`.
- `packages/agent/src/execution/nested.ts`: re-opening a parent and re-registering an activity compare fields regardless of key order, and `open` refuses a non-finite generation, admission time or lease, so no unreadable record is written (#5673 review).

### Why

- A split scope had no durable lifecycle: no commit-before-next-call order, no issuer-only close, and no guard on the TTL or a forced close (design 5.6.6, senpi#5681).

### Why an extension could not handle it

- It is the agent package's own execution layer.

### Expected merge conflict zones

- LOW: new files; one line each in the registry, the conformance index and the run-suite case map.

## 2026-11-03 - Durable wakes from a hand to the brain; WAKEX and KILL-WAKEX cases (S14, senpi#5675)

### What changed

- `packages/agent/src/execution/{wake-types,wake-outbox,wake-inbox}.ts` (new):
  - A hand's outbox commits a wake before sending it and re-offers un-acked wakes in order (except those refused for good). It removes a wake only on its ack, and drops wakes after scope close plus 7 days with a logged `wake_expired`.
  - The brain's inbox accepts a wake only from the hand bound to its scope and deduplicates by event id. It acks only after its commit, and hands each wake to the loop until the take is recorded.
- `packages/agent/src/execution/testing/{wake-exec-cases,kill-wakex,wake-registry}.ts` (new): WAKEX-01..07, KILL-WAKEX-01..06. `batch-harness.ts`: `wakeOutbox`, `wakeInbox`, `wakeLog`; kill labels cover every `execution.*` write.
- `packages/agent/src/conformance/{registry,index}.ts`: the cases are registered and exported with `createWakeOutbox`, `createWakeInbox` and `WAKE_RETENTION_MS`.

### Why

- A wake from a hand (a background job finishing) had no durable path to the brain that owns its scope (design 5.6.4, senpi#5675).

### Why an extension could not handle it

- It is the agent package's own execution layer.

### Expected merge conflict zones

- LOW: new files; one line each in the registry, the conformance index and the run-suite case map.

## 2026-11-03 - Nested admission on the brain that owns the parent; NEST, CANCEL and KILL-NEST cases (S13, senpi#5669)

### What changed

- `packages/agent/src/execution/{nested,nested-types,nested-codec}.ts` (new): `createNestedAdmission` admits a nested request only from the parent's recorded executor for its generation and scope. It persists `(parent, childRequestId) -> child` together with the budget debit, so a replay returns the same child and is debited once. It keeps the phase-scoped nested set (preparation, then body at release) with the parent's lease and 24-hour lifetime cap, and registers background activities that are a subset of the parent. A parent cancel is linearized with admissions, and its cascade to admitted children is durable. A cost or budget that is not a finite number >= 0 is refused, an activity is registered only for a live parent within its current phase, and re-opening a parent with different fields is refused.
- `packages/agent/src/execution/testing/{nest-cases,cancel-cases,kill-nest,nest-registry}.ts` (new): NEST-01..09, CANCEL-01..02, KILL-NEST-01..03. `batch-harness.ts`: `nested(dieAt?)` over the brain's medium; its kill labels include nested writes.
- `packages/agent/src/conformance/{registry,index}.ts`: the cases are registered and exported with `createNestedAdmission`.
- `packages/agent/src/execution/coordinator-consent.ts`: an `expired` Gate B answer no longer aborts the call. The endpoint settles `lease_expired` on its own lease, and the brain records it uncertain (#5667 review).

### Why

- A nested request from a hand had no admission on the brain that owns its parent (design 5.6.3, senpi#5669).

### Why an extension could not handle it

- It is the agent package's own execution coordinator.

### Expected merge conflict zones

- LOW: new files; one line each in the registry, the conformance index and the run-suite case map.

## 2026-11-03 - Gate A/B consent on the batch coordinator; CONSENT-01 and CONSENT-02 (S12, senpi#5663)

### What changed

- `packages/agent/src/execution/coordinator-consent.ts` (new), `coordinator.ts`, `coordinator-types.ts`, `coordinator-codec.ts`: an optional `consent` port on the coordinator. Gate A asks for approval of a raw call's request digest before preparation when the port classifies it as needing consent; Gate B asks for approval of a `prepared_awaiting_consent` call's frozen digest and applies it with `BatchExecutor.consent`. A denial is a blocked per-call result (`consent_denied`); an expiry or a late approval settles `lease_expired` and ABORTs the unreleased calls with no successor. Every answer is durable in the batch record (`consents`) before the step it decides.
- `packages/agent/src/execution/testing/{consent-cases,seq-registry,batch-executor,batch-harness}.ts`: CONSENT-01 and CONSENT-02, a reference executor that gates the `gated`/`ask` tools, and a harness with a movable executor clock and a consent port per brain.
- `packages/agent/src/execution/coordinator-sequential.ts`: a one-call batch that ABORTs on a blocked preparation outcome hands the later calls `interrupted_preparation`, as one batch does (#5662 review). `testing/multi-seq-cases.ts`: MULTI-FAIR-02's starvation bound stays under the test timeout and is cleared.

### Why

- A cross-machine call that needed consent had no durable consent step (design 5.6.1 Gate A/B, 5.6.2 decision table; senpi#5663).

### Why an extension could not handle it

- It is the agent package's own execution coordinator.

### Expected merge conflict zones

- LOW: `coordinator.ts` prepare loop; one line each in the conformance index and the run-suite case map.

## 2026-11-03 - Sequential mode on the batch coordinator; SEQ-01 and MULTI-FAIR-02 (S11, senpi#5661)

### What changed

- `packages/agent/src/execution/coordinator-sequential.ts` (new): `createSequentialCoordinator` runs each call of a plan as its own one-call batch (`<batchId>#<index>`) in source order, so a call is prepared and run to its outcome before the next is prepared; a rerun after a crash resumes from the durable one-call batches; a call whose batch ABORTs ends the run and the later calls are `not_run`.
- `packages/agent/src/execution/testing/{seq-cases,multi-seq-cases,seq-registry}.ts` (new): SEQ-01 and MULTI-FAIR-02; `batch-harness.ts`: the brain factory takes an issuer.
- `packages/agent/src/conformance/{registry,index}.ts`: the new cases are registered and exported with `createSequentialCoordinator`; the transport case registered as `MULTI-FAIR-02` moves, unchanged, to `MULTI-FAIR-03` (`transport/testing/multi-cases.ts`).

### Why

- Today's `toolExecution: "sequential"` interleaving had no durable equivalent on the coordinator (design 5.6.1, senpi#5661).

### Why an extension could not handle it

- It is the agent package's own execution coordinator.

### Expected merge conflict zones

- LOW: new files; one line each in the registry, the conformance index and the transport case map.

## 2026-11-03 - Shared tool-outcome events (senpi#5648)

### What changed

- `packages/agent/src/agent-loop.ts`: `createErrorToolResult`, `emitToolExecutionUpdate`, `emitToolExecutionEnd`, `createToolResultMessage`, `emitToolResultMessage` and `shouldTerminateToolBatch` moved, unchanged, to the new `packages/agent/src/execution/tool-outcome-events.ts`; the loop imports them.
- `packages/agent/src/conformance/loop-core-manifest.ts`: the new module is part of the declared loop-core closure.
- `packages/agent/src/index.ts`: exports the helpers.

### Why

The prepared pipeline (brain/hand split S18b) is a ToolHost that keeps the loop's side of a batch; it must emit exactly the loop's event and message shapes, so both use one implementation instead of a copy.

### Why an extension could not handle it

The helpers are the agent loop's own event construction.

### Expected merge conflict zones

`agent-loop.ts` near the tool-result helpers at the end of the file and the import block.

## 2026-11-03 - The model plane: a hand call's nested model requests (senpi#5640)

### What changed

- `packages/agent/src/execution/plane.ts` is new: plane messages (`plane.request`, `plane.abort`, `plane.reply`, `plane.refused`) and their codec; `createPlaneServer()` for the brain (admission by live parent and lane, one serve per request with replayed answers, abort on parent end) and `createPlaneClient()` for the hand.
- `packages/agent/src/execution/plane-model.ts` is new: `MODEL_PLANE`, `ModelPlaneRequest`, `decodeModelPlaneRequest()`, `serveModelPlane()` and `createModelPlaneClient()`.
- `packages/agent/src/execution/remote-tool-host.ts`: optional `planes`; a call's end ends its nested requests.
- `packages/agent/src/execution/remote-executor.ts`: `HandCall.nested`; a call's end fails its open nested requests.
- `packages/agent/src/index.ts`: exports the plane and model-plane surface.

### Why

A model-backed tool running on a hand has no model: the hand owns no session and none of its credentials. Its completion has to come from the brain that owns the call (design 5.6.3), never from another hand, and the hand must not be able to steer the brain's provider endpoint or credentials.

### Why an extension could not handle it

The admission rule depends on the remote ToolHost's live-call table and on the executor's per-call abort, which only these modules hold.

### Expected merge conflict zones

`remote-tool-host.ts` and `remote-executor.ts` frame handlers; `src/index.ts` exports.

## 2026-11-03 - Offline grant check on the hand (senpi#5659)

### What changed

- `packages/agent/src/execution/grant-verify.ts` is new: grant snapshot, verifier, `HandAuthority` and `authorize()`.
- `packages/agent/src/execution/remote-executor.ts`: required `authority`; the grant check runs after the closed and lane checks and before the seen set, the ledger and the scope; the scope opens on the canonical root; a snapshot replacement aborts running calls it no longer allows.
- `packages/agent/src/execution/testing/hand-harness.ts`: passes `{ kind: "self" }`.
- `packages/agent/src/index.ts`: exports the verifier surface.

### Why

Brain/hand split S27b (R14.b): across machines the pair grant is the whole authority model for a user's own devices, checked with no per-call round trip. Design approved by the security gate (capability `execute`).

### Why an extension could not handle it

The check must precede the executor's own durable admission and scope opening.

### Expected merge conflict zones

`remote-executor.ts` invoke ordering and options; `src/index.ts` exports.

## 2026-11-03 - List a directory while another process removes one of its entries (senpi#5615)

### What changed

- `packages/agent/src/harness/env/nodejs.ts`: `NodeExecutionEnv.listDir` omits an entry whose `lstat` fails with `ENOENT` after `readdir` listed it, instead of failing the whole listing. Any other per-entry error is still returned.

### Why

- A Session worker holds its session through a `<session>.jsonl.lock` directory next to the session file and removes it on release. A session listing that read the directory just before a worker released its lock failed with `Failed to list sessions directory ...: ENOENT ... lstat '<session>.jsonl.lock'`, so a server refreshing its session catalog while a worker retired failed that refresh (senpi#5272). The removed entry is now absent from the listing, as if `readdir` had run a moment later.

### Why an extension could not handle it

- `listDir` is the harness file-system primitive under `JsonlSessionRepo.list`; no extension hook runs between `readdir` and the per-entry `lstat`.

### Expected merge conflict zones

- LOW: the per-entry `try`/`catch` in `NodeExecutionEnv.listDir`.

## 2026-11-02 - A hand's durable call record and its conformance cases (senpi#5513)

### What changed

- `packages/agent/src/execution/remote-hand-ledger.ts` is new: `createHandLedger()` admits each invoke into the execution ledger and walks it to `dispatched` before it runs, records its result, answers a re-delivered invoke from the record (refusing `identity_conflict` when the record holds another request under that execution ID), and on restart runs the ledger's recovery, then re-sends the outcomes the session has not acknowledged.
- `packages/agent/src/execution/ledger.ts`: `ExecutionLedger.scan()` lists every row.
- `packages/agent/src/execution/remote-executor.ts`: optional `ledger`, required `onFault` (a failed restart recovery is reported there and the hand then answers no frame), a `hello` after a restarted hand recovered, and `ack` handling; a call's scope is opened before the call is recorded, so a scope that cannot open leaves no record.
- `packages/agent/src/execution/remote-tool-host.ts`: required `placement`; `terminal` outcomes mapped per placement; every outcome acknowledged; waiting calls re-sent on `hello`.
- `packages/agent/src/execution/remote-protocol.ts`: `ack`, `terminal` and `hello` messages.
- `packages/agent/src/execution/testing/{hand-harness,kill-hand,multi-hand-cases,fault-hand-cases}.ts` are new, registered in `packages/agent/src/conformance/registry.ts` and exported from `packages/agent/src/conformance/index.ts`; `packages/agent/src/index.ts` exports the new hand APIs.

### Why

- Brain/hand split (senpi#5482): a hand that dies after receiving a call left the session waiting forever, and a restarted hand had no record to keep it from running a call twice.

### Why an extension could not handle it

- The execution ledger, the ToolHost seam and the conformance registry are the agent core's.

### Expected merge conflict zones

- LOW: the end of `CONFORMANCE_REGISTRY` in `registry.ts` and the hand export blocks in `index.ts` and `conformance/index.ts`.

## 2026-11-02 - Remote ToolHost and hand executor (senpi#5483)

### What changed

- `packages/agent/src/execution/remote-tool-host.ts` is new: `createRemoteToolHost({ transport, sessionRef? })` sends each raw call of a batch to a hand on the scope's lane, emits the tool events, waits per call in `sequential` mode, forwards an abort, and returns result messages in source order; a call is never re-sent.
- `packages/agent/src/execution/remote-executor.ts` is new: `createRemoteExecutor({ transport, openScope })` opens scopes lazily, refuses a known scope with another root and a repeated execution ID, never passes the session reference on, and keeps `sequential` tool barriers per scope.
- `packages/agent/src/execution/remote-protocol.ts` is new: the `invoke`, `abort`, `settled` and `refused` messages and a strict decoder.
- `packages/agent/src/index.ts` exports the three modules, the reference transport and the `Transport` types.

### Why

- Brain/hand split (senpi#5482): a session must be able to run its tool calls on a hand, first on one machine over the in-process carrier.

### Why an extension could not handle it

- The ToolHost seam and the transport live in the agent core; an extension cannot replace where the loop dispatches tool calls.

### Expected merge conflict zones

- LOW: `packages/agent/src/index.ts` export list, next to the internal-events exports.

## 2026-11-02 - Durable batch coordinator (senpi#5429)

### What changed

- `packages/agent/src/execution/coordinator.ts`, `coordinator-types.ts`, `coordinator-plan.ts` and `coordinator-codec.ts` implement the brain-side batch coordinator over DurableStore and the `BatchExecutor` port.
- `packages/agent/src/execution/testing/` supplies the reference batch executor, the BATCH-01..03/05..09, REPLAY-01..02 and KILL-BATCH cases, and their registry entries.
- `packages/agent/src/conformance/registry.ts` and `packages/agent/src/conformance/index.ts` register and expose the cases.

### Why

- A batch's prepare replies, decision and release marks need one durable owner on the coordinating side, so a crash there recovers without rerunning hooks or bodies, and an interrupted preparation replays as it does today.

### Why an extension could not handle it

- The coordinator is a host-neutral execution primitive below extension callbacks.

### Expected merge conflict zones

- LOW: the conformance registry and barrel exports; the coordinator modules are new.

## 2026-11-02 - The agent proxy handles `message_tool_arguments_reset` (senpi#5300)

### What changed

- `packages/agent/src/proxy.ts`: `ProxyAssistantMessageEvent` gains the `message_tool_arguments_reset` record, typed from `AssistantProgress`. `processProxyEvent` moves unchanged in its other cases to the fork-only `packages/agent/src/proxy-event-reducer.ts` (proxy.ts was over the 250-line file ceiling); `streamProxy` imports it from there, and the package's public exports are unchanged.
- `packages/agent/src/proxy-event-reducer.ts`: `processProxyEvent` replaces the tool call's raw arguments with the record's `rawArgumentPrefix` and re-parses them, so the next `toolcall_delta` extends that prefix. The delta and reset cases share one `setRawArguments` step. The record produces no public event.

### Why

- `packages/agent/src/proxy.ts`: the proxy was the only in-repo consumer that buffers raw tool-call arguments. A reset fell through to `Unhandled proxy event type`, so a following delta at offset 0 carrying the whole prefix was appended to the stale buffer. The call's arguments then parsed from a doubled string (`{"path":"a{"path":"a.ts"}` gave `{ path: "a{" }`).

### Why an extension could not handle it

- `streamProxy` decodes the proxy wire and owns the partial message; extensions see neither the proxy events nor the raw argument buffer.

### Expected merge conflict zones

- MEDIUM: an upstream change to `processProxyEvent` lands in `packages/agent/src/proxy.ts` but the function now lives in `packages/agent/src/proxy-event-reducer.ts`; port it there.
- LOW: the `ProxyAssistantMessageEvent` union and the `parseStreamingJson`/`ToolCall` imports in `packages/agent/src/proxy.ts`.

## 2026-10-31 - Harness provider requests carry the session cwd (senpi#5257, fixes #5256)

### What changed

- `packages/agent/src/harness/context.ts`: new `withSessionCwd(cwd, context)` / `getSessionCwd(context)` attach and read the session working directory on a context.
- `packages/agent/src/harness/compaction/compaction.ts`: `createSummaryRequestOptions` adds `cwd` from the request options or the context, so every summary request it builds (history summary, split-turn prefix, branch summary, and the standalone `compact` / `generateSummaryWithUsage` / `generateBranchSummary` helpers) carries it.
- `packages/agent/src/harness/runtime/drive/structural.ts`: compaction and branch-summary requests run under a context carrying `session.metadata.cwd`.
- `packages/agent/src/harness/runtime/drive/generation.ts`: assistant turn requests pass `cwd: session.metadata.cwd`.

### Why

- A provider that requires an absolute session cwd (`anthropic-subscription`) rejected every harness compaction, branch summary and turn, because no harness request carried one (#5256, downstream oh-my-openagent#12026).

### Why an extension could not handle it

- The summary request options are built inside the harness; an extension never sees them before the provider rejects the request.

### Expected merge conflict zones

- LOW: `createSummaryRequestOptions` in `compaction.ts`, the summary branch of `performStructuralAttempt` in `structural.ts`, and the `streamSimple` options in `generation.ts`.

## 2026-10-30 - Produce source-bound conformance archives (senpi#5059)

### What changed

- `packages/agent/scripts/pack-conformance-archive.ts` snapshots one selected commit, builds and packs its agent package, and includes the original registry-relative implementation sources with a SHA-256 manifest.
- The producer loads the packed conformance export and compares its reconstructed manifest with the same commit's source manifest.
- `packages/agent/scripts/deterministic-tar-gz.ts` writes the archive as a gzip ustar whose bytes depend only on its files (sorted entries, fixed mode/owner/mtime, no gzip timestamp); `Bun.Archive` stamps each entry with the build time, so two builds of one commit differed.
- The archive regression test checks compressed round-trip bytes, digests, zero entry and gzip timestamps, byte-identical repeat builds, and the existing CONF.bun suite-hash contract.

### Why

- An external host needs both executable conformance cases and the exact source bytes used by the suite-hash contract. A compiled package alone cannot provide the latter.

### Why an extension could not handle it

- The artifact boundary belongs to the engine's package and source registry. A versioned producer keeps external hosts from inventing a separate hash input or mixing source revisions.

### Expected merge conflict zones

- LOW: agent package scripts and development dependencies; generated dependency lockfiles. New producer, test, and documentation files.

## 2026-10-30 - Unprepared scoped ToolHost seam (senpi#5030)

### What changed

- `packages/agent/src/agent-loop.ts` passes raw batches and scope through the optional ToolHost before resolution, preparation and hooks; its default adapter calls the existing legacy scheduler.
- `packages/agent/src/agent.ts` carries the host, scope and receipt callback into each loop configuration.
- `packages/agent/src/types.ts` exposes the contract and configuration, with definitions in `packages/agent/src/execution/tool-host.ts`.

### Why

- The execution boundary must precede effectful preparation so a later executor can own the complete tool pipeline.

### Why an extension could not handle it

- Extensions receive callbacks after the loop has already resolved and prepared a call.

### Expected merge conflict zones

- MEDIUM: `packages/agent/src/agent-loop.ts` batch dispatch and loop initialization; `packages/agent/src/agent.ts` options and loop configuration; `packages/agent/src/types.ts` execution configuration.

## 2026-10-30 - Durable execution endpoint ledger (senpi#5004)

### What changed

- `packages/agent/src/execution/ledger.ts`, `ledger-types.ts`, `ledger-transition.ts`, and `ledger-codec.ts` implement the executor ledger over DurableStore.
- `packages/agent/src/execution/testing/` supplies LEDGER-01..12 and KILL-LEDGER cases.
- `packages/agent/src/conformance/registry.ts` and `packages/agent/src/conformance/index.ts` register and expose the portable cases.

### Why

- Execution identity, effect boundaries, terminal ordering and restart outcomes need one durable owner before prepared execution is integrated.

### Why an extension could not handle it

- The ledger is a host-neutral execution primitive below extension callbacks.

### Expected merge conflict zones

- LOW: the conformance registry and barrel exports; the execution modules are new.

## 2026-10-30 - Harness skill loader: ignore files no longer hide symlinked skills (senpi#5069)

### What changed

- `packages/agent/src/harness/skills.ts`: `loadSkillsFromDirInternal` skips the parent's ignore rules for an entry the environment reports as a symlink, and walks a linked directory with a fresh ignore matcher, matching the coding-agent skill walkers (senpi#5060).

### Why

- After senpi#5061 the two loaders disagreed: the coding-agent walkers loaded a git-ignored linked skill, the harness loader still dropped it silently.

### Why an extension could not handle it

- Skill discovery in the harness is a library function with no extension hook.

### Expected merge conflict zones

- LOW: the directory loop of `loadSkillsFromDirInternal` in `skills.ts`.

## 2026-10-27 - Agent state carries the stable system prefix to the provider context (senpi#4447)

### What changed

- `packages/agent/src/types.ts`: `AgentState.systemPromptStablePrefix` and `AgentContext.systemPromptStablePrefix`.
- `packages/agent/src/agent.ts`: the initial state and the context snapshot copy it.
- `packages/agent/src/agent-loop.ts`: `buildProviderContext` passes it to `normalizeContext`.

### Why

- The boundary computed when the system prompt is composed has to reach the provider request with the prompt.

### Why an extension could not handle it

- Provider context assembly in `packages/agent/src/agent-loop.ts` has no extension seam.

### Expected merge conflict zones

- LOW: `AgentState`/`AgentContext` in `packages/agent/src/types.ts`, `createMutableAgentState`/`createContextSnapshot` in `packages/agent/src/agent.ts`, `buildProviderContext` in `packages/agent/src/agent-loop.ts`.

## 2026-10-30 - Keep-alive bytes keep a slow first token alive; keep-alive-only silence is capped (senpi#4608)

### What changed

- `packages/agent/src/stream-keepalive.ts` (new): `createTransportLiveness` records when the provider last reported bytes and when the last assistant event arrived, and judges a fired silence bound: expire it, extend it to one bound after the last byte, or end the request with `StreamKeepAliveTimeoutError` once keep-alives alone exceeded the keep-alive budget.
- `packages/agent/src/agent-loop.ts`: `streamAssistantResponse` passes `onTransportActivity` to the stream function (chaining a caller's own hook) and hands the liveness to the assistant event reader. When the start or idle bound fires and the provider reported bytes within one full configured bound, the deadline is re-armed instead of ending the request; each assistant event restarts the keep-alive budget. A caller abort past a keep-alive timeout still reads as the abort.
- `packages/agent/src/types.ts`: `AgentLoopConfig.streamKeepAliveTimeoutMs` (unset or non-positive: keep-alives are unbounded).
- `packages/agent/src/agent.ts`: `AgentOptions.streamKeepAliveTimeoutMs` and `Agent.streamKeepAliveTimeoutMs`, forwarded into the loop config.

### Why

- The silence bounds counted only public assistant events. With the empty-assistant recovery wrapper holding `start` back until content commits, the start bound is a first-content bound, so a request the provider had accepted and kept alive with SSE `ping` events or `:` comment keep-alives was cut at `streamStartTimeoutMs` (90 s until 2026-09-02, 300 s since) while the model was still producing its first token. The retry re-sent and re-billed the whole prompt, and relays in front of the API had to inject a synthetic content-shaped event to keep slow requests alive.

### Why an extension could not handle it

- The bounds live inside the loop's per-request event reader; no hook sees a request between its start and its first event, and the bytes are only visible to the provider adapter.

### Expected merge conflict zones

- MEDIUM: `agent-loop.ts` `streamAssistantResponse` stream-function options, `createAssistantEventReader` and `readNextAssistantEvent` signatures and deadline handler.
- LOW: `types.ts` next to `streamStartTimeoutMs`; `agent.ts` timeout option plumbing.

## 2026-10-30 - Remove redundant compaction type assertions (senpi#4979)

### What changed

- `packages/agent/src/harness/compaction/compaction.ts`: use the declared `MessageEntry.message` type directly in message extraction, assistant-usage lookup and cut-point token estimation.
- `packages/agent/src/harness/compaction/utils.ts`: use the discriminant-narrowed tool-call argument type in conversation serialization.

### Why

- `packages/agent/src/harness/compaction/compaction.ts`: the three assertions repeat the `MessageEntry` contract and can conceal future type changes.
- `packages/agent/src/harness/compaction/utils.ts`: the `toolCall` discriminant already supplies the argument record type; the assertion adds no information.

### Why an extension could not handle it

- `packages/agent/src/harness/compaction/compaction.ts`: these are internal compaction implementation types.
- `packages/agent/src/harness/compaction/utils.ts`: extensions cannot remove an internal source assertion; emitted runtime behavior is unchanged.

### Expected merge conflict zones

- `packages/agent/src/harness/compaction/compaction.ts`: message extraction, assistant-usage lookup and cut-point token estimation expressions.
- `packages/agent/src/harness/compaction/utils.ts`: the `toolCall` branch in `serializeConversation`.

## 2026-10-29 - Share tree-sitter runtime initialization (senpi#4748)

### What changed

- `packages/agent/src/harness/utils/read-folders/tree-sitter/engine.ts`: share initialization by resolved runtime path independently of parser caching. Serialize each initialization and its grammar loads on one process-global queue that survives cache resets. Discard only failed runtime and grammar loads, checking that the failing promise still owns its cache entry; retain genuinely missing grammars as negative cache entries.
- `packages/agent/src/harness/utils/read-folders/index.ts` and the read-summary selection receipt refresh the engine source hash and receipt digest only. Historical measurements, measurement commit, language choices, and every receipt assertion remain unchanged; the boundary safety and harness suites requalify this initialization-only change.

### Why

- Concurrent uncached TypeScript and JavaScript loads reinitialized process-global web-tree-sitter state while a grammar was loading, producing an incompatible-language failure. Different injected runtime paths have the same process-global race, and pre-reset failures must not discard newer entries. Missing grammars must not repeat filesystem resolution on every cached read.

### Why an extension could not handle it

- Runtime initialization and parser caching are internal to the read folder engine, before any extension receives a folder.

### Expected merge conflict zones

- LOW: the runtime and grammar caches in `engine.ts`, plus the selection receipt hash binding in `index.ts`.

## 2026-10-27 - Win32 simulation profile for code-level Windows tests (senpi#4510)

### What changed

- `packages/agent/src/testing/win32-sim.ts` (fork-only, test support): drive-letter `\` paths over a backing directory, case-insensitive and case-preserving names, `\\.\pipe\<name>` endpoints, `EBUSY`/`EPERM` with Windows errno values on rename or delete of an open file, and signal-less termination (`win32Kill`: supported signals terminate at once with no handler; others throw `ENOSYS`).

### Why

- `packages/agent/src/testing/win32-sim.ts`: Windows behavior is verified by code-level tests with simulated OS behavior rather than a VM, so every suite needs the same profile.

### Why an extension could not handle it

- `packages/agent/src/testing/win32-sim.ts`: it is test support imported by package test suites, not runtime behavior.

### Expected merge conflict zones

- None upstream: the file is fork-only.

## 2026-10-26 - Thrown provider errors pass the provider error boundary (senpi#4282)

### What changed

- `packages/agent/src/assistant-terminal-state.ts`: `createTerminalFailureAssistantMessage` runs pi-ai's `sanitizeProviderErrorMessage` on the message it builds from a thrown error, so the terminal message is classified (`errorCause: { type: "model_config" }`) and redacted before `message_start`/`message_end`.
- `packages/agent/src/agent.ts`: `handleRunFailure` runs `sanitizeProviderErrorMessage` on the failure message of a run that threw between turns.
- `packages/agent/src/harness/pico3/kinds/generation.ts`: the terminal message the generation builds from a thrown stream error runs `sanitizeProviderErrorMessage`, so it is classified and redacted before it is recorded.

### Why

- An error the stream function throws, or one that fails the run between turns, never passes `AssistantMessageEventStream`: its raw text reached every event and the session file, and a thrown `404 model_not_found` lost its classification, so the session retried it and walked the fallback chain onto another model.

### Why an extension could not handle it

- Both messages are built inside the agent loop and published to every subscriber before an extension sees them.

### Expected merge conflict zones

- LOW: the end of `createTerminalFailureAssistantMessage`; the two lines before the first `processEvents` call in `handleRunFailure` and the `pi-ai` import block of `agent.ts`; the `pi-ai` import block and the stream `catch` of `generation.ts`.

## 2026-10-25 - Identify assistant stream starts for lifecycle activity (senpi#3864)

### What changed

- `types.ts` adds optional `streaming: true` to the `message_start` event.
- `agent-loop.ts` sets the marker only at the provider assistant stream-start boundary; prepared messages, user messages, tool results, and synthetic failures do not set it.

### Why

- An assistant role alone cannot distinguish a live model stream from a prepared or synthetic assistant message.

### Why an extension could not handle it

- Only the agent loop knows whether a message start came from the provider stream or from prepared input.

### Expected merge conflict zones

- `agent-loop.ts`: provider stream-start event.
- `types.ts`: additive message-start event metadata.

## 2026-10-26 - Hand the internal channel to Agent at construction (senpi#4349, part of #4272)

### What changed

- `packages/agent/src/index.ts`: exposes only the internal channel factory and types for the session layer, never
  `subscribeInternalAgent` or `dispatchInternalAgent`. `createInternalAgentChannel`, `InternalAgentChannel`,
  `OrderedAgentRecord` and the `AgentOptions.internalChannel` constructor option DO ship in the published `.d.ts`
  (marked `@internal`; no `stripInternal`): they are published surface, but construction-only. Passing a channel
  when an Agent is built is the only way to receive its records; an existing Agent has no attach path.
- `packages/agent/src/agent.ts`: consumes the internal channel option at construction and stores it in a private
  field, with no getter or attach method. Only that channel receives this Agent's ordered records.
- `packages/agent/src/internal-events.ts`: owns channel-local sequencing and listeners, acquiring capture on the
  first listener and releasing it on the last. A run started without a listener still gets no progress sink.

### Why

- `packages/agent/src/index.ts`, `packages/agent/src/agent.ts`, and `packages/agent/src/internal-events.ts`: an
  extension holding an existing Agent cannot attach a channel; a package subpath is public npm API, not privacy.

### Why an extension could not handle it

- `packages/agent/src/index.ts`, `packages/agent/src/agent.ts`, and `packages/agent/src/internal-events.ts`: this
  construction-time capability belongs below extension delivery, inside the session-owned agent pipeline.

### Expected merge conflict zones

- LOW: `packages/agent/src/index.ts` export list; `packages/agent/src/agent.ts` constructor options and internal
  dispatch wiring; `packages/agent/src/internal-events.ts` channel implementation.

## 2026-10-26 - Empty-assistant recovery forwards the kept attempt's records (senpi#4307, part of #4272)

### What changed

- `empty-assistant-recovery.ts` (fork-only): reads attempts with `assistantEvents`, holds controls beside the events
  they follow, forwards both when the attempt commits and discards both with a discarded attempt; replaced terminals
  relay their capture.

### Expected merge conflict zones

- None upstream: the file is fork-only.

## 2026-10-25 - Internal-only ordered agent channel for capture records (senpi#4277, part of #4272)

### What changed

- `packages/agent/src/agent-loop.ts`: when the run has an internal sink, `streamAssistantResponse` reads the
  provider stream as ordered records, hands progress records to the sink in order, and carries the provider
  carrier onto `message_start`, `message_update` and `message_end` (the terminal carrier holds the final
  normalized message). Agent-stamped thinking timing goes to the sink as `message_block_metadata` after the event
  it amends. Progress records do not re-arm the idle or start bound. Without a sink the loop reads the public stream
  exactly as before.
- `packages/agent/src/agent.ts`: a run's loop config gets the sink only when an internal listener exists at run
  start; `processEvents` dispatches each event to the internal channel before public listeners, with no microtask
  when there is no internal listener.
- `packages/agent/src/internal-events.ts` (fork-only, new): `subscribeInternalAgent` registers an internal-only
  listener (not exported from the package barrel, no production subscriber in this increment); records are frozen
  `{ event | progress, sequence }` with one increasing sequence per agent.

### Why

- Contract-owner lane decision (option 3): S02a ends at an ordered internal agent channel that public
  `Agent.subscribe` listeners, extensions and emitted events never see; the AgentSession bridge is S02b.

### Why an extension could not handle it

- `Agent.subscribe` is the public listener path and reaches extensions; an internal-only channel cannot be built on
  top of it.

### Expected merge conflict zones

- MEDIUM: `agent-loop.ts` `streamAssistantResponse` (iterator creation, the record branch, the thinking case and
  the terminal emits) and `createAssistantEventReader`.
- LOW: `agent.ts` `createLoopConfig` return object and the `processEvents` listener loop.

## 2026-10-24 - Settle response stop reasons before message_end (senpi#3029)

### What changed

- `packages/agent/src/assistant-terminal-state.ts`: `settleStopReason` promotes stops with pending tool calls and demotes tool use without tool calls.
- `packages/agent/src/agent-loop.ts`: settle the stop reason before storing the terminal response and emitting `message_end` on normal, stream-end, and idle-finalization paths. Preserve response timing stamps and pass the same object to `finishTurn` and `turn_end`.

### Why

- Normalizing after `message_end` created an unpersisted copy. Identity-based entry lookup then failed and skipped every `turn_end` extension handler for that turn.

### Why an extension could not handle it

- The copy was made inside the loop between persistence and turn completion, with no extension hook between them.

### Expected merge conflict zones

- MEDIUM: `packages/agent/src/agent-loop.ts`, the response handling in `runLoop` and terminal branches in `streamAssistantResponse`.
- LOW: `packages/agent/src/assistant-terminal-state.ts`, stop-reason normalization helpers.

## 2026-10-23 - Product copy punctuation (senpi#4040)

### What changed

- `packages/agent/src/agent-loop.ts`: replace em dashes in copy with ordinary punctuation, or document an intentional non-copy lint exception.

### Why

- The product-copy oxlint rule rejects em dashes in strings, templates and JSX text. Existing copy must pass it without changing control flow or punctuation matching.

### Why an extension could not handle it

- These source strings and lint directives are read before runtime extensions can rewrite them.

### Expected merge conflict zones

- The listed copy strings and adjacent lint comments only.


## 2026-10-21 - The agent loop stamps each response's timing (senpi#3879)

### What changed

- `packages/agent/src/agent-loop.ts`: `streamAssistantResponse` marks the request just before the stream function is called, feeds the provider's `start` and streamed delta events to a timing recorder, and stamps `timing` on the final message on every terminal path (the former `propagateThinkingTiming` is now `stampTiming`, which also stamps the thinking blocks as before). A failure before the request was issued gets no timing.
- `packages/agent/src/response-timing.ts` (fork-only): the recorder, plus the exported `reasonedBeforeFirstDelta` / `STREAMED_DELTA_TYPES` rule that the TPS notice (`builtin/tps.ts`) also uses, so both measure one window. Wall-clock fields use `Date.now()`; `generationMs` uses the monotonic clock and the TPS notice's window (first delta to last delta, or from the response start when it reasoned before its first delta, senpi#3393).
- `packages/agent/src/index.ts`: re-exports `response-timing.ts`.

### Why

- The final message is what the session persists and what `message_end`/`entry_appended` carry to RPC clients, so timing recorded there survives reloads and reaches the desktop turn stats line (desktop #3729).
- `packages/agent/src/index.ts`: exports the generation-window rule so the TPS notice and the persisted timing share one implementation.

### Why an extension could not handle it

- Extensions see `message_update` events but cannot write a field onto the persisted final message before it is appended.
- `packages/agent/src/index.ts`: the shared rule has to be importable by the coding-agent's TPS extension, which only reaches the package root.

### Expected merge conflict zones

- MEDIUM: `packages/agent/src/agent-loop.ts` `streamAssistantResponse`: the stream function call, the `start` case, the delta cases and the four terminal `stampTiming` calls.
- LOW: `packages/agent/src/index.ts`, one `export *` line after `agent-loop.ts`.

## 2026-10-21 - Harness compaction reads request context (omo#10792)

### What changed

- `packages/agent/src/harness/compaction/compaction.ts`: `calculateContextTokens` prefers the optional request measurement and treats an explicit unknown as unmeasured, allowing transcript estimation.

### Why

- `packages/agent/src/harness/compaction/compaction.ts`: cumulative SDK billing for multiple overlapping requests must not trigger compaction as if it occupied one context window.

### Why an extension could not handle it

- `packages/agent/src/harness/compaction/compaction.ts`: the optional harness is independently callable and owns its context estimator below coding-agent extensions.

### Expected merge conflict zones

- LOW: `packages/agent/src/harness/compaction/compaction.ts`, `calculateContextTokens`. Preserve the existing fallback for providers without request measurements.

## 2026-10-22 - Inspect both message queues (senpi#3864)

### What changed

- `packages/agent/src/agent.ts`: `peekQueuedMessages({ all: true })` returns steering and follow-up queues without consuming them.

### Why

- `packages/agent/src/agent.ts`: delivery-ticket retries must see every queued copy.

### Why an extension could not handle it

- `packages/agent/src/agent.ts`: the queues are private to `Agent`.

### Expected merge conflict zones

- `packages/agent/src/agent.ts`: `peekQueuedMessages`.

## 2026-10-21 - A run that failed in the queued-input port is marked local (senpi#3866)

### What changed

- `packages/agent/src/agent.ts`: `takeQueuedMessages` and `createLoopConfig` call the owner's `queuedInputPort` through `localFailurePort` (new `packages/agent/src/local-failure.ts`), which remembers every error the port's `claim`, `release` or `commitConsumption` raised. `handleRunFailure` stamps the failure message of a run that ended on such an error with `failureSource: "local"` (not on an abort).

### Why

- `packages/agent/src/agent.ts`: on Windows the coding-agent's pending-input journal failed its fsync with EPERM inside `commitConsumption`. `handleRunFailure` turned it into an ordinary `stopReason: "error"` message stamped with the current model, and the session took it for a model hard error and walked its whole fallback chain (omo#10781). The port is local bookkeeping, never a provider request, so its failures say so.

### Why an extension could not handle it

- `packages/agent/src/agent.ts`: the failure message is built inside the agent from the thrown error; only the agent knows the error came from the port.

### Expected merge conflict zones

- LOW: `packages/agent/src/agent.ts`, the import block, the `port` line in `takeQueuedMessages`, the `queuedInputPort` line in `createLoopConfig`, and the spread list of `handleRunFailure`'s failure message.

## 2026-10-21 - Inspect both message queues for delivery-ticket retries (senpi#3864)

### What changed

`packages/agent/src/agent.ts`: `peekQueuedMessages({ all: true })` snapshots both steering and follow-up queues. Without the option it still previews only the next selected queue.

### Why

`packages/coding-agent/src/core/agent-session.ts` must detect a retained ticket in either queue before retrying admission; a pending steer must not hide an already queued follow-up.

### Why an extension could not handle it

The native agent owns both queues and their message identities.

### Expected merge conflict zones

`packages/agent/src/agent.ts`: queue preview methods.

## 2026-10-17 - Queued input's consumption is committed before a provider sees it (senpi#3549)

### What changed

- `packages/agent/src/types.ts`: `AgentLoopConfig.commitQueuedConsumption(queue, messages)`, awaited with the drained queued messages before any of them enters the context.
- `packages/agent/src/agent-loop.ts`: `runLoop` remembers which queue the pending messages were drained from and awaits `commitQueuedConsumption` before inserting them; a rejection restores them to that queue and fails the attempt, so no provider request carries them.
- `packages/agent/src/agent.ts`: an optional `AgentOptions.queuedInputPort` with `claim` (the native drain runs under the owner's gate), `release` (the native restore, likewise) and `commitConsumption`. The loop's queue polls and restores go through it, and so do the runs started from a queue (`continue()` after an assistant message, `continueWithQueuedMessages()`, the drain after `agent_end`): `takeQueuedMessages` claims, commits, and releases on a failed commit. Without a port every queue path behaves as before.

### Why

- `packages/agent/src/agent-loop.ts`: the coding-agent session journals a pending input's delivery; a message must not reach a provider before that record is durable, or a crash would leave it sent but still pending (desktop #2838).

### Why an extension could not handle it

- `packages/agent/src/agent-loop.ts`: the drain-to-context step happens inside the loop, with no hook between them.

### Expected merge conflict zones

- MEDIUM: `packages/agent/src/agent-loop.ts`, the queue drains in `runLoop` (each now goes through `drainSteering` / `drainFollowUp`) and the insertion before the next request.
- MEDIUM: `packages/agent/src/agent.ts` `continue`, `continueWithQueuedMessages`, `runQueuedMessagesAfterAgentEnd` (their drains now go through `runQueuedMessages` / `takeQueuedMessages`) and `createLoopConfig`.
- LOW: `packages/agent/src/agent.ts` `AgentOptions`; `packages/agent/src/types.ts` `AgentLoopConfig`.

## 2026-10-17 - A caller's plain abort reason is carried as the turn's message (senpi#3510)

### What changed

- `packages/agent/src/agent-loop.ts`: `abortError` keeps the caller's own words as the error message: a non-empty string reason (`controller.abort("user stop")`) or an object's non-empty `message`, capped at 500 characters with an ellipsis. An `Error` reason is kept as before (uncapped); a blank, empty, or any other reason still gets "Request was aborted".

### Why

- `packages/agent/src/agent-loop.ts`: a client that aborts with a reason expects to see it; the reason was dropped unless it was an `Error`.

### Why an extension could not handle it

- `packages/agent/src/agent-loop.ts`: the abort error is built inside the agent loop's request path.

### Expected merge conflict zones

- LOW: `packages/agent/src/agent-loop.ts`, `abortError`.

## 2026-10-17 - A caller-aborted turn past the pre-stream bound carries the abort's message (senpi#3481)

### What changed

- `packages/agent/src/agent-loop.ts`: `streamAssistantResponse`'s failure path gives a turn the caller aborted the abort's own error (`abortError(signal.reason)`) when the error it ended on is the pre-stream bound's `StreamStartTimeoutError` / `StreamIdleTimeoutError`. The `stopReason` was already `aborted`; only the message changes. Every other failure keeps its error.

### Why

- `packages/agent/src/agent-loop.ts`: a turn aborted while a pre-stream step never finished ended at the bound and told the user a provider timed out and to raise a timeout setting; the user had stopped it.

### Why an extension could not handle it

- `packages/agent/src/agent-loop.ts`: the terminal assistant message is built inside one provider request in the agent loop.

### Expected merge conflict zones

- LOW: `packages/agent/src/agent-loop.ts`, the `createTerminalFailureAssistantMessage` call in `streamAssistantResponse`.

## 2026-10-16 - The pre-stream bound leaves a caller abort as it was (fixes the #3472 regression)

### What changed

- `packages/agent/src/agent-loop.ts`: `createPreStreamBound`'s `run()` no longer races the caller's abort. Only the bound ends a pre-stream step; a caller abort reaches the step through the request signal and the request proceeds as it did before #3472 (the provider is still called with the aborted signal, and the turn reads aborted).

### Why

- `packages/agent/src/agent-loop.ts`: #3472 made `run()` reject the moment the caller aborted, so an abort during the context transform or key lookup ended the turn before the provider call. That changed the caller's abort semantics and broke `post-compaction-stale-usage-queue-exemption.test.ts` ("does not resurrect deferred work after InteractiveMode abort clears the visible queue": one provider call instead of two).

### Why an extension could not handle it

- `packages/agent/src/agent-loop.ts`: the bound and the request it aborts are internal to one provider request in the agent loop.

### Expected merge conflict zones

- LOW: `packages/agent/src/agent-loop.ts`, `createPreStreamBound`'s `run()`.

## 2026-10-16 - The start bound covers the work before a provider stream (senpi#3471)

### What changed

- `packages/agent/src/agent-loop.ts`: `streamAssistantResponse` runs the context transform, the API key lookup and the stream function under `createPreStreamBound`: the start bound (or, without one, the idle bound) now starts before them, and a step that does not finish in time ends the turn with `StreamStartTimeoutError` (or `StreamIdleTimeoutError`) and aborts the request, whose signal the transform now receives. The first stream read gets only the rest of the start budget, but its timeout error still names the configured bound (which `retry.ts` parses and users raise). A caller abort still ends the turn as aborted; work that settles after the turn ended is handled (no unhandled rejection), and a stream returned after the bound fired is closed.

### Why

- `packages/agent/src/agent-loop.ts`: those three awaits ran before any bound existed, so a key lookup or a provider that never returned a stream left the turn waiting forever on every surface (TUI, desktop, RPC), with no failure to show (omo-desktop-app #2856).

### Why an extension could not handle it

- `packages/agent/src/agent-loop.ts`: the bound and the request it aborts are internal to one provider request in the agent loop; no hook sees that request before its stream starts.

### Expected merge conflict zones

- LOW: `packages/agent/src/agent-loop.ts`, the top of `streamAssistantResponse`'s `try` and the start-timeout argument of `createAssistantEventReader`.

## 2026-10-15 - Remove or replace one queued message by identity (senpi#1971)

### What changed

- `packages/agent/src/agent.ts`: `PendingMessageQueue.remove/replace` and `Agent.removeQueuedMessage/replaceQueuedMessage` act on one exact message object; false once it was drained into a turn.

### Why

The session's dequeue/edit must reach the queue the agent drains, not only its own visible lists.

### Why an extension could not handle it

The queues are private agent-core state.

### Expected merge conflict zones

- `packages/agent/src/agent.ts`: `PendingMessageQueue` and the queue methods next to `clearSteeringQueue`.

## 2026-10-07 - Terminal auth failures preserve retry diagnostics (senpi#2893)

### What changed

- `packages/agent/src/assistant-terminal-state.ts`: branded transient refresh errors get a fixed diagnostic with provider-only details; existing partial diagnostics remain intact.

### Why

An auth setup error otherwise became a terminal assistant message with only wording to drive retry.

### Why an extension could not handle it

The agent loop constructs terminal messages before session-level retry handling.

### Expected merge conflict zones

- `createTerminalFailureAssistantMessage`.

## 2026-10-02 - Interrupted shell commands keep their full-output path (upstream v1.0.0 port P-2)

### What changed

- `packages/agent/src/harness/types.ts`: `ExecutionError` gains an optional `spillPath`, the file holding the complete output preserved before a timeout or abort.
- `packages/agent/src/harness/env/nodejs.ts`: `NodeExecutionEnv.exec` sets `spillPath` on the `timeout` and `aborted` errors when the output had spilled; a command interrupted before any output still returns an error without it and creates no file.
- `packages/agent/src/harness/tools/bash.ts`: when the execution error carries `spillPath` and the streamed view does not, the tool names that path in its truncation notice, or as `[Full output: <path>]` when no output was streamed.

### Why

Upstream v1.0.0 made the same fix in its durable runtime (`packages/durable/src/env/node.ts`, the `interrupted` branch): a timed-out or aborted command dropped the path of the spill file, so the complete output was written to disk but unreachable from the result. The fork keeps its own harness copy (decision D-1), so the fix is ported here. Upstream's companion change of the spill stream `highWaterMark` from 8 MiB to 1 MiB is not ported: it accompanied the removal of `OutputCapture`, which the fork keeps.

### Why an extension could not handle it

The spill path is known only inside `NodeExecutionEnv.exec` and the error type is the harness's public execution contract; an extension sees the result after the path has been dropped.

### Expected merge conflict zones

- `packages/agent/src/harness/env/nodejs.ts`: the timeout/aborted settlement in the `waitForChildProcess` continuation of `exec`.
- `packages/agent/src/harness/types.ts`: the `ExecutionError` class fields.
- `packages/agent/src/harness/tools/bash.ts`: the `capture` selection and truncation notice after `env.exec`.

## 2026-10-02 - Sync with upstream v1.0.0 (a13d35a74): truncateHead reports the limit that actually cut output (port P-4)

### What changed

- `packages/agent/src/harness/utils/truncate.ts`: `truncateHead` sets `truncatedBy` from what was dropped: a byte break reports `"bytes"`, otherwise omitted lines (`outputLines < totalLines`) report `"lines"` and a cut with every line kept reports `"bytes"` (only the trailing newline exceeded `maxBytes`). Before, it reported `"lines"` whenever the loop ended without a byte break. Every other export of the file is unchanged.

### Why

Content whose lines all fit but whose trailing newline pushed it past `maxBytes` was labelled line-truncated, so the harness read tool printed the line-limit continuation notice instead of the byte-limit one. Upstream fixed the same rule in its durable copy (`packages/durable/src/truncate.ts`) after deleting this file in 7fd478a2e; the fork keeps the harness copy (sync decision D-1) and ports the fix (D-3, P-4).

### Why an extension could not handle it

`truncateHead` is a harness utility called directly by the built-in read tool and exported from `@earendil-works/pi-agent-core`; an extension cannot change its return value.

### Expected merge conflict zones

- LOW: upstream deleted this file in v1.0.0; at the next sync, diff `packages/durable/src/truncate.ts` BASE..THEIRS and port any further change to the `truncatedBy` assignment after the line loop in `truncateHead`.

## 2026-10-02 - Harness compaction: durable Package 20 fixes ported into the kept harness (upstream v1.0.0 sync)

### What changed

- `packages/agent/src/harness/compaction/compaction.ts`: `prepareCompaction` computes `tokensBefore` from usage reported after the newest compaction only; until a newer response reports usage, the summary and retained tail are estimated from their content. `estimateContextTokens` itself is unchanged.
- `packages/agent/src/harness/compaction/compaction.ts`: a summary response that stopped on the token limit, called a tool, or carried no text fails with `summarization_failed` (history summary and split-turn prefix summary alike) instead of becoming the compaction summary.
- `packages/agent/src/harness/runtime/drive/structural.ts`: threshold and overflow compaction start only when the cut leaves history to summarize (`messagesToSummarize` or `turnPrefixMessages` non-empty); manual compaction keeps its existing behavior.
- `packages/agent/src/harness/runtime/drive/structural.ts`: overflow compaction is skipped when `settings.compaction.enabled` is false, so the overflow fails with the provider error.

### Why

Upstream rewrote the harness as `packages/durable` and fixed these in its compaction (ed0d6b91b, Package 20); the fork keeps its harness, so the fixes are ported into the kept copy (P-5). A retained assistant keeps the usage it reported before the compaction, when it measured the history the compaction replaced; the first checkpoint after a compaction (a new run, `checkpoint.ts` `startRun`) anchored on it and compacted again. An empty, truncated, or tool-call response replaced the summarized history with nothing usable; the coding-agent compaction already rejects these (`core/compaction/compaction.ts` `getSummarizationFailure` and its tool-call check). With nothing before the cut, an automatic compaction spent a summarization request on an empty conversation, re-fired at every checkpoint, and an overflow compacted nothing before failing; the coding-agent compaction already treats this as nothing to compact. `CompactionSettings.enabled` turns automatic compaction off, yet the overflow path never read it; the coding-agent overflow recovery already honors it (`agent-session.ts`).

### Why an extension could not handle it

The context estimate, the summary validity check, and the automatic compaction triggers run inside the harness drive before any hook sees a result; `before_compaction` can only decline or supply a summary.

### Expected merge conflict zones

- LOW: `prepareCompaction`, `generateSummaryWithRequest` and `generateTurnPrefixSummary` in `packages/agent/src/harness/compaction/compaction.ts` (upstream deleted this file in 7fd478a2e; the fork keeps it, D-1).
- LOW: `prepareCompactionThreshold` and `prepareOverflowCompaction` in `packages/agent/src/harness/runtime/drive/structural.ts`.
## 2026-10-01 - Back-to-back background notices share one turn (senpi#2508)

### What changed

- `packages/agent/src/agent.ts`: in `one-at-a-time` mode a queue that starts with app-defined notices (custom roles such as monitor, task or background-command events) drains that whole leading run at once. User, assistant, tool-result and system messages still drain one at a time and end a run of notices. `all` mode is unchanged (it already drained everything).
- `packages/agent/src/types.ts`: the `QueueMode` documentation describes the notice batching.

### Why

In `one-at-a-time` mode every queued notice started its own model turn, so a burst of 100 monitor events meant 100 turns, each re-preparing the whole context while the TUI streamed each reply; input froze for seconds. Notices are context for the agent, not separate requests.

### Why an extension could not handle it

The queue drain policy is inside the agent loop; extensions only enqueue.

### Expected merge conflict zones

- `packages/agent/src/agent.ts`: `PendingMessageQueue.peek`.
- `packages/agent/src/types.ts`: the `QueueMode` doc comment.

## 2026-09-30 - Sync with upstream v0.99.1 (6a4af07d6): paths divergent from the new pin

### What changed

- `packages/agent/src/harness/pico3/harness.ts`: same code as the pinned upstream file; the `export { isCoreKind, withAbortSignal }` line sits after the view re-exports with its names sorted, as the fork's biome configuration orders them.
- `packages/agent/src/harness/pico3/types.ts`: same types as the pinned upstream file; conditional types (`ConfigOfKinds`, `TaskOf`, `InputOf`, `HooksOf`, `ConfigOf`, `SlotOf`) are laid out the way the fork's formatter prints them and the trailing `export type { ... }` list is sorted.

### Why

The fork runs biome with its own formatter and import-sorting rules over every package (`npm run check` fails on warnings), so upstream-added files are stored in the fork's layout. No behavior differs from upstream.

### Why an extension could not handle it

Source formatting of package files is enforced by the repository check, not by any runtime surface.

### Expected merge conflict zones

- LOW: any upstream edit to the reformatted conditional types in `types.ts` or the export lines at the end of `harness.ts`; take upstream's content and let the formatter re-apply the fork layout.

## 2026-09-30 - Sync with upstream v0.99.1 (6a4af07d6): shared type roots (contract wave)

### What changed

- `packages/agent/src/types.ts`: What changed: adopted upstream finishTurn/FinishTurn/AgentTurnDecision, prepareRequest/PrepareRequest/AgentRequestUpdate, AgentLoopTurnUpdate.messages, AgentTurnContext, TranscriptContext StreamFn, structuredContent/outputSchema, AgentToolCallOutcome; removed shouldStopAfterTurn (mirrors upstream Breaking entry). Kept fork: optional AgentContext.systemPrompt, writable AgentState.systemPrompt, AgentToolResult.addedToolNames, thinkingSelection/reasoningBaseline/declaredTools/providerDiagnostic, Cursor exec handlers, stream-start and initial-request timeouts, restorePendingMessages, removedToolHints, resolveUnknownToolCall. Why: upstream finishTurn/prepareRequest hooks are required by the adopted agent-session projection and virtual models; the fork loop keeps its prompt carrier and lazy-tool plumbing. Why an extension could not handle it: agent-loop configuration and state types are core contracts. Expected merge conflict zones: pi-ai import list, prepareNextTurn doc, AgentState tools/messages docs, AgentToolResult tail, AgentContext.

### Why

Upstream v0.99.1 (6a4af07d6) changed these paths while the fork carries its own behavior; the four shared type roots (plan D-24 contract wave, D-2, D-3, D-16).

### Why an extension could not handle it

They are the public type contracts every provider, the agent loop, extensions and RPC compile against; an extension consumes these types and cannot change them.

### Expected merge conflict zones

Every path listed above conflicts again where upstream edits the hunks named in its line; the fork-kept constructs named there are the anchors to preserve.

## 2026-09-30 - Sync with upstream v0.99.1 (6a4af07d6): agent core

### What changed

- `packages/agent/src/agent-loop.ts`: What changed: kept the fork runLoop skeleton and grafted upstream v0.99.1 hooks: `finishTurn` runs after the assistant message and every tool-result message and before `turn_end`, both on normal turns (decision applied where `shouldStopAfterTurn` sat, after the abort check) and on the hard-exit branch (decision ignored); `{ action: "continue" }` drives `explicitContinuation` in the outer loop (one context-only request when no tool-result, steering or follow-up request satisfies it; it also keeps a terminating tool batch with empty queues alive for that request); `prepareRequest` runs after prepared/queued messages are appended and before the initial-request timeout selection; `AgentLoopTurnUpdate.messages` from `prepareNextTurn` are appended before the next request; `declareToolChanges` announces tool loadout deltas, fed with `providerTools(context, model).tools`; `buildProviderContext` returns `normalizeContext({ systemPrompt, messages, ...providerTools })` (TranscriptContext) with tools mapped through `toProviderToolDeclaration` (keeps fork `freeform`, drops executable fields); assistant results record `thinkingLevel`; `runToolCall`/`RunToolCallOptions`/`ToolCallHooks` exported; tool update events go through an `onUpdate` sink; `afterToolCall` `structuredContent` replacement adopted. Removed `shouldStopAfterTurn`. Kept fork: `prepareNextTurn` at the end of the iteration (not loop-top) with drain/restore, `firstProviderRequest` + initial timeouts, `isCursorExecResolved` filtering and provider tool results, `toolBatchTerminated`, `drainedTerminatingQueue` + `refreshTerminatingQueueDrain`, restore-on-prepare-failure/abort, `thinkingSelection`/`abortServerSideFallback` updates (now shared by prepareNextTurn and prepareRequest through `applyLoopUpdate`), `providerTools` allowed-tools (senpi#2095), stream-start and idle timeouts, request abort controller, empty-assistant recovery, tool-name alias correction, removed-tool hints, `addedToolNames` on tool-result messages. Why: the adopted agent-session request projection and virtual models need `finishTurn`/`prepareRequest`; the fork loop's timeouts, Cursor exec bridge, terminating-queue drain and allowed-tools prefix are pinned by fork tests. `declareToolChanges` treats the fork shorthand (systemPrompt + provider tools folded into the leading system message) as already declared, so a shorthand-only context never gains a duplicate transcript declaration. Why an extension could not handle it: the provider/tool loop and its scheduling are the core runtime every session drives; extensions only see its hooks. Expected merge conflict zones: pi-ai import list, runAgentLoop initial messages, runLoop declarations, pending-message injection + prepareRequest block, hard-exit branch, finishTurn/turn_end/terminating-batch block, outer follow-up/continuation tail, declareToolChanges, buildProviderContext, streamAssistantResponse result(), tool execution sinks and runToolCall, finalizeExecutedToolCall.
- `packages/agent/src/agent.ts`: What changed: adopted `finishTurn` (an `end` decision also suppresses the fork post-run queue drain), `prepareRequest`, `onProviderStreamEvent` options/fields forwarded into the loop config, `peekQueuedMessages()` with a non-consuming queue `peek()`, `AgentInitialState` type, system messages in `defaultConvertToLlm`, `continue()` rejecting a system-only transcript, `buildProviderContext` returning TranscriptContext. Removed `shouldStopAfterTurn`. Kept fork: writable `systemPrompt` state not copied into `messages` (A2 C-AG-4; `reset()` clears the whole transcript), `declaredTools`, `reasoningBaseline`, `thinkingSelection`, provider diagnostics, queue clear generations + `restorePendingMessages`, `continueWithQueuedMessages`, continuation timeout overrides, Cursor exec handlers, `emitExternalEvent`, run-failure lifecycle. Why: same as agent-loop.ts; the fork keeps the prompt/tool carrier on agent state and folds it per request. Why an extension could not handle it: Agent is the core state owner. Expected merge conflict zones: pi-ai imports, createMutableAgentState/AgentInitialState, AgentOptions, PendingMessageQueue, Agent fields/constructor, reset/continue, createLoopConfig.
- `packages/agent/src/harness/messages.ts`: upstream upstream v0.99.1 (6a4af07d6) auto-merge reviewed by L1 and accepted; fork lines unchanged.
- `packages/agent/src/proxy.ts`: upstream upstream v0.99.1 (6a4af07d6) auto-merge reviewed by L1 and accepted; fork lines unchanged.

### Why

Upstream v0.99.1 (6a4af07d6) changed these paths while the fork carries its own behavior; the agent loop keeps the fork runLoop skeleton and grafts upstream finishTurn/prepareRequest/explicitContinuation (plan D-16).

### Why an extension could not handle it

The turn loop, its abort/queue semantics and the provider request are the agent core that extensions run inside.

### Expected merge conflict zones

Every path listed above conflicts again where upstream edits the hunks named in its line; the fork-kept constructs named there are the anchors to preserve.

## 2026-09-26 - Resolve embedded tree-sitter grammars under Node bundles (senpi#2032)

### What changed

- `harness/utils/read-folders/tree-sitter/grammar-assets.ts`: embedded grammar and runtime imports are now attempted on every runtime; missing or rejected imports still fall back to the installed resolver.
- `test/harness/fixtures/read-summary/selection.json`: regenerated the tracked source hash for the selection receipt.

### Why

- Published npm bundles run under Node, where the Bun-only gate previously prevented the bundled JavaScript grammar from loading and forced structural reads onto the heuristic folder.

### Why an extension could not handle it

- The runtime gate is inside the agent package's embedded asset resolver, before extensions or read-tool hooks can observe the grammar selection.

### Expected merge conflict zones

- LOW: `harness/utils/read-folders/tree-sitter/grammar-assets.ts` and the adjacent selection receipt hash.

## 2026-09-24 - Lenient tool-name matching through one shared matcher (senpi#2111)

### What changed

- `packages/agent/src/tool-name-alias.ts`: `resolveToolNameAlias` delegates to `resolveToolNameMatch` from `@earendil-works/pi-ai/utils/tool-name-match` instead of carrying its own regex and fold. It now also folds the full requested name (`MCP__srv__tool` -> `mcp__srv__Tool`), strips namespaces whose id contains underscores (`mcp__my_server__Memory` -> `memory`), and strips the namespace a registered tool carries (`create_issue` -> `mcp_github_create_issue`). It resolves only on a unique match, as before.

### Why

- The agent copy folded only the namespace-stripped suffix while the Anthropic tool-reference copy folded both the full name and the suffix. That drift is how senpi#2104 happened, and it left several plausible spellings answering `Tool <name> not found`.

### Why an extension could not handle it

- Tool-call name resolution runs inside the agent loop before any hook sees the call.

### Expected merge conflict zones

- LOW: `tool-name-alias.ts` (fork-only).

## 2026-09-24 - Strip a gateway namespace whatever the casing of its prefix (senpi#2104)

### What changed

- `packages/agent/src/tool-name-alias.ts`: `GATEWAY_TOOL_NAMESPACE` matches the `mcp__<id>__` prefix case-insensitively, so `Mcp__686f__Eval` and `MCP__686f__Eval` resolve to `eval` like `mcp__686f__Eval` already did. The unique-match rule is unchanged.

### Why

- A model carried the gateway's mixed-case tool names onto the prefix itself and called `Mcp__686f__Eval`. The lowercase-only strip left the prefix in place, the fold compared `mcp686feval` with `eval`, and the call failed with `Tool Mcp__686f__Eval not found`.

### Why an extension could not handle it

- Tool-call name resolution runs inside the agent loop before any hook sees the call.

### Expected merge conflict zones

- LOW: the `GATEWAY_TOOL_NAMESPACE` line in `tool-name-alias.ts` (fork-only).

## 2026-09-24 - Declared tools stay stable while the callable set changes (senpi#2095)

### What changed

- `packages/agent/src/types.ts`: `AgentContext.declaredTools` and `AgentState.declaredTools`, an optional superset of `tools` to declare to the provider.
- `packages/agent/src/agent.ts`: the initial state and `createContextSnapshot` carry `declaredTools`; `Agent.buildProviderContext` passes the current model.
- `packages/agent/src/agent-loop.ts`: `buildProviderContext` takes an optional model. When the context has `declaredTools` and the model passes `supportsAllowedToolChoice`, the provider context gets the declared tools (plus any active tool missing from them) as `tools` and the active names as `activeToolNames`; otherwise it gets the active tools exactly as before. Tool-call resolution still reads `context.tools`, so a call to a declared but inactive tool gets the existing `Tool <name> not found` result.

### Why

Shrinking the active tool set rewrote the provider `tools` list and dropped the whole cached prefix on OpenAI GPT-5.6+.

### Why an extension could not handle it

The provider context is assembled inside the agent loop from its context snapshot; no hook runs between the snapshot and the stream call.

### Expected merge conflict zones

- LOW: `buildProviderContext` in `agent-loop.ts` plus one import; `createMutableAgentState`, `buildProviderContext` and `createContextSnapshot` in `agent.ts`; `AgentState` / `AgentContext` in `types.ts`.

## 2026-09-23 - A resolved tool-call name is invisible outside the model's view (senpi#2064)

### What changed

- `packages/agent/src/tool-name-alias.ts`: owns `resolveCallTool` (exact name, then the host `resolveUnknownToolCall`, then the alias rule) and `withToolNameCorrection`, moved out of `agent-loop.ts`. The `[auto-corrected]` notice is now a model-only text part (`audience: "model"`, senpi#2041): the model still receives the exact text, renderers omit it.
- `packages/agent/src/agent-loop.ts`: the sequential and parallel executors resolve the tool before emitting `tool_execution_start`, so the start event names the tool that runs, matching `tool_execution_end` and the tool result. `prepareToolCall` takes the resolved tool.

### Why

- After senpi#2025 the call ran as the resolved tool, but the user still saw the correction: the start event and the transcript carried the requested `mcp__<id>__Edit` name, and the notice was plain visible text.

### Why an extension could not handle it

- Tool resolution and event emission happen inside the agent loop before any hook runs.

### Expected merge conflict zones

- LOW: the `tool_execution_start` emit sites in `executeToolCallsSequential`/`executeToolCallsParallel` and the head of `prepareToolCall` in `agent-loop.ts`; `tool-name-alias.ts` (fork-only).

## 2026-09-23 - Resolve gateway-namespaced and recased tool-call names (senpi#2025)

### What changed

- `packages/agent/src/tool-name-alias.ts`: new `resolveToolNameAlias(requested, available)`. An exact name wins; otherwise a `mcp__<id>__` gateway namespace is stripped and the remainder is compared with case and `-`/`_` separators folded away. A name resolves only when exactly one available tool owns the folded key, so two candidates are never guessed between. `toolNameCorrectionNotice` renders the `[auto-corrected]` line the result carries.
- `packages/agent/src/agent-loop.ts`: `prepareToolCall` tries the alias against the active tools after the exact lookup and the host's `resolveUnknownToolCall`. When the resolved tool's name differs from the requested one, preparation continues on a copy of the call carrying the canonical name, so `beforeToolCall`, execution, `tool_execution_update`/`tool_execution_end` and the tool result all see the registered name; the result is prefixed with the correction notice. Sequential-mode lookup and immediate outcomes use the resolved call.
- `packages/agent/src/index.ts`: exports `resolveToolNameAlias` so a host with a deferred catalog applies the same rule.

### Why

- On a Claude-Code-compatible gateway path the model sees non-native tools as `mcp__<id>__<PascalName>`. For a deferred tool it learned by its bare name from `tool_search`, a model wrote `mcp__686f__team_create`; the exact lookup answered `Tool mcp__686f__team_create not found` and a full turn was wasted before the model retried the bare name. senpi#1480 already folds the same shapes when repairing replayed history; the inbound call path had no equivalent.
- Hooks must see the canonical name: a permission hook that matches `bash` would otherwise be bypassed by a call named `mcp__x__Bash` that still ran `bash`.

### Why an extension could not handle it

- Tool lookup happens inside the agent loop before any `tool_call` hook fires; an extension cannot rename a call the loop has already rejected as unknown.

### Expected merge conflict zones

- MEDIUM: `prepareToolCall` in `packages/agent/src/agent-loop.ts` (split into `prepareToolCall` + `prepareResolvedToolCall`), the `PreparedToolCall` type, and the tail of `finalizeExecutedToolCall`.
- LOW: `packages/agent/src/tool-name-alias.ts` is new; one export line in `packages/agent/src/index.ts`.

## 2026-09-22 - Tool-argument preparation runs on a detached copy (senpi#1472)

### What changed

- `packages/agent/src/tool-arguments.ts`: new home for `prepareToolArguments` and `prepareAgentToolCallArguments`. The shim now receives `structuredClone(args)`, so what it returns is always a separate object from the one the assistant message holds.
- `packages/agent/src/index.ts`: exports `prepareToolArguments` so a package outside the agent loop reaches the same detach seam instead of calling a tool's shim directly.
- `packages/agent/src/agent-loop.ts`: delegates `prepareAgentToolCallArguments` to that module and re-exports it, so the public surface is unchanged. The old identity guard (`prepared === toolCall.arguments` short-circuits to the original call) is gone: it only ever held for a shim that returned its input, which is exactly the shim that had already rewritten it.
- `packages/senpi-codemode/src/tool/render.ts`: the eval call renderer clamps the summary it displays through `clampEvalSummary`. Before this change the in-place mutation clamped the message itself, so every render surface inherited the limit for free; with preparation detached, the persisted assistant keeps the provider's full summary and a rebuilt transcript would have shown it untruncated. The clamp is idempotent, so a live turn (whose `tool_execution_start` already carries the prepared arguments) renders identically.

### Why

- `prepareArguments` is documented as a normalizer, but several shims normalize by mutating the object they were handed and returning that same reference: `packages/senpi-codemode/src/tool/eval-tool.ts` assigns and deletes `record.summary`, and `packages/agent/src/harness/tools/edit.ts` assigns `args.edits`. That object is the one stored in the assistant message, so preparation silently rewrote the answer the provider had produced.
- On the `claude-sdk-oauth` lane the consequence is expensive rather than cosmetic. `AssistantCommitBoundary` fingerprints the streamed assistant at `message_update` and the committed assistant at `message_end`; a mutated tool argument makes those digests differ, the turn commits as `assistant_rewritten`, the binding is invalidated, and the next turn re-sends the whole conversation. senpi#1472 measured a single such re-send at 1,209,471 bytes with 562,740 cache-write tokens, and one reporting session hit it eleven times.
- The same mutation also breaks restarts: the persisted sidecar stores `assistantContentHash` of the committed assistant, and a later run compares it against the transcript copy that preparation had already edited.
- Fixing it at the caller covers every shim, present and future, instead of the one tool that happened to be reported. `validateToolArguments` (`packages/ai/src/utils/validation.ts`) already clones for the same reason, so the cost profile is established.

### Why an extension could not handle it

- `prepareArguments` is invoked by the agent loop between the provider stream and tool execution. No extension hook sits at that seam, and an extension cannot change how the loop hands arguments to a tool it does not own.

### Expected merge conflict zones

- LOW: the import block of `packages/agent/src/agent-loop.ts` and the single re-export line where `prepareAgentToolCallArguments` used to be defined.
- LOW: `packages/agent/src/tool-arguments.ts` is new; upstream has no file at that path.

## 2026-09-16 - Grammar-backed fold boundaries for structural reads (senpi#1685)

### What changed

- `packages/agent/src/harness/utils/read-folders/tree-sitter/syntax.ts`: a pure fold rule over a parsed syntax tree. It mirrors the compiler oracle's whitelist - block, module, switch, object and array interiors plus non-documentation comments - and protects parameter lists, heritage clauses, decorators, import declarations, binding patterns, computed member names, destructuring assignment targets, type annotations, `as`/`satisfies` operands and every declaration line through the line that opens its body. Any candidate overlapping a protected interval is dropped.
- `packages/agent/src/harness/utils/read-folders/tree-sitter/engine.ts`: loads one grammar per language on first use, parses inside a 250 ms budget, and returns the injected fallback folder's own result when the grammar is absent, the tree has an error or the budget is exhausted.
- `packages/agent/src/harness/utils/read-folders/tree-sitter/grammar-assets.ts`: resolves the vendored grammar and runtime artifacts from the package, the compiled binary's embedded assets, or the pinned measurement dependency, in that order.
- `packages/agent/src/harness/utils/read-folders/compose.ts`: the hierarchy and scan-to-result composition both engines share, lifted out of `packages/agent/src/harness/utils/read-folders/index.ts`.
- `packages/agent/src/harness/utils/read-folders/prepare.ts`: resolves the folder a default read must use for a path; only a language the frozen selection binds to `wasm` loads a grammar.
- `packages/agent/src/harness/utils/read-folders/index.ts`: the frozen selection now names `wasm` for `.js` with the measured raw reasons for TypeScript and TSX, and `isReadSummaryPath` accepts a `wasm` selection.
- `packages/agent/src/harness/tools/read.ts`: awaits the prepared folder before composing the default summary.
- `packages/agent/src/index.ts` and `packages/agent/src/runtime-assets.d.ts`: export the prepare seam and declare the packaged WebAssembly asset imports.

### Why

- After #1644 the dependency-free scan qualified only for JSON; TypeScript and JavaScript were frozen raw pending the owner's WASM decision. #1685 answered it, and the re-run bake-off measures both engines per language under the same oracle, threshold rule and frozen-selection mechanism: JavaScript reaches a 41.93% median token saving against its 35.54% bar (heuristic: 0%), while TypeScript and TSX stay raw because the minimum oracle skeleton of most of their files exceeds the view's 100 visible-line budget.

### Why an extension could not handle it

- The read tool's default output and its frozen per-language selection are decided inside the agent package before any extension hook observes the read; an extension cannot change which folder the tool composes, nor bind an engine to the measurement receipt.

### Expected merge conflict zones

- LOW: the `READ_FOLDER_SELECTION` literal and the `fold` switch in `packages/agent/src/harness/utils/read-folders/index.ts`, which the fork already owns.
- LOW: the summary call site in `packages/agent/src/harness/tools/read.ts`, now preceded by an awaited folder resolution.

## 2026-09-16 - Fork-local rate guard withdrawn; the loop bounds silence only (senpi#1759)

### What changed

- `packages/agent/src/agent-loop.ts`: the assistant event reader no longer measures how fast a live stream delivers, and no longer aborts the request controller on a rate verdict. It is back to the two silence bounds - the stream-start bound until the first event, and the inter-event idle bound.
- `packages/agent/src/types.ts`: the loop-config option that carried the rate thresholds is removed.
- `packages/agent/src/agent.ts`: the matching runtime option, its public field and its forwarding into every loop config are removed.
- `packages/agent/src/index.ts`: the exports that published that module's surface are removed, and the module itself is deleted.

### Why

- The guard failed healthy turns: a normal stream measured just under the shipped floor had its request aborted mid tool call, and thinking-heavy models and gateways that batch several tokens into one delta routinely stay under it. Aborting the controller also discarded the partial answer instead of delivering it slowly. It is withdrawn rather than retuned, so these files match their pre-guard shape again.

### Why an extension could not handle it

- The bound lived inside the agent loop's stream reader, which no extension can observe or replace; removing it likewise has to happen here.

### Expected merge conflict zones

- LOW: `createAssistantEventReader` / `readNextAssistantEvent` in `packages/agent/src/agent-loop.ts` are back to the upstream shape, so an upstream edit to the start or idle bounds now applies cleanly.

## 2026-09-16 - Forward thinking live in the empty-assistant recovery wrapper (#1733)

### What changed

- `packages/agent/src/empty-assistant-recovery.ts` commits an attempt (starts forwarding) on the first meaningful content event: non-blank `thinking_delta`, visible `text_delta`, `toolcall_start`, or a `text_end`/`thinking_end` carrying content. Previously only `toolcall_start` and visible `text_delta` committed, so a reasoning model's whole thinking phase was buffered.
- `CommitPolicy.thinkingCommits` is false for the Kimi XTML lane (`hasKimiTextToolCallRecovery`): that thinking channel is the documented misrouting vector for text tool calls, and `wrapStreamWithKimiThinkingRecovery` forwards deltas untouched and only rewrites the finished message, so streaming it live would expose protocol fragments the recovery later removes (the #759 production incident). Kimi keeps the buffered contract until the thinking recovery sanitizes deltas and partials as they stream.
- A committed attempt that ends as an empty stop or a `tool_use` stop without a tool call is not retried inside the wrapper. It ends as a `stopReason: "error"` message with `FORWARDED_EMPTY_RESPONSE_ERROR` / `FORWARDED_EMPTY_TOOL_USE_ERROR` (defined in pi-ai `utils/empty-response-errors.ts`), the streamed content preserved, and a `{ retries: 0, forwarded: true }` recovery diagnostic. pi-ai's retry classifier treats those two texts as retryable, so `AgentSession` drops the message from agent state and re-requests.
- Uncommitted attempts keep the one silent retry and the terminal "twice" errors unchanged.

### Why

- Session data over seven days showed 79-83% of Claude and Kimi turns with thinking were held invisible for a median of 15-28 s (p90 31-52 s) until the first text delta, while the wrapper's silent retry fired 12 times in 58,801 assistant messages. oh-my-pi's `withReplaySafeStreamRetry` commits on `thinking_delta` and leaves post-commit empty stops to its session-level turn recovery; this mirrors that split with senpi's existing turn retry.

### Why an extension could not handle it

- The hold happens inside the agent loop's stream function wrapper, below `before_provider_request` and above every subscriber; no extension hook observes events before they are forwarded.

### Rejected alternative

- Replaying a retry after forwarding and splicing its events onto the first attempt's partial. A second `start` duplicates the partial message in the loop, and a message mixing attempt-one thinking with attempt-two content cannot be replayed to Anthropic, whose signed thinking blocks must be returned unmodified with the response that produced them.

### Expected merge conflict zones

- MEDIUM: `packages/agent/src/empty-assistant-recovery.ts` forwarding gate and terminal handling; `packages/ai/src/utils/retry.ts` RETRYABLE pattern list. Preserve the split: uncommitted -> in-stream retry, committed -> retryable error.

## 2026-09-15 - Do not fold fields-only class bodies (#1639)

### What changed

- `packages/agent/src/harness/utils/read-folders/brace-scanner.ts` no longer marks a class-body `{` foldable after `HeaderProtection.open` consumes the class header. Initializer objects, static-block bodies and method bodies inside the class remain eligible.
- `packages/agent/src/harness/utils/read-folders/header-protection.ts` returns whether `open` closed a class header, and clears the sticky assignment-target marker on the next word token so ASI-style value objects are not over-protected.
- The adversarial grammar adds class-field, static-block, accessor, computed getter/setter and async-generator computed-method contexts. Enumeration pins 1440 programs / 244 emitted ranges / 0 counterexamples.
- `packages/agent/src/harness/utils/read-folders/index.ts` re-freezes the measured selection receipt hash and its measurement commit after the requalified bake-off.

### Why

- A class whose members are only fields or `static` blocks has no method-header intervals, so a wholesale class-body fold hid every member declaration and emitted a range the independent oracle rejects.

### Why an extension could not handle it

- The public folder returns these ranges below either reader's extension surface; member declarations must remain visible before rendering or qualification.

### Expected merge conflict zones

- MEDIUM: `packages/agent/src/harness/utils/read-folders/brace-scanner.ts` class-body foldability and `header-protection.ts` `open` return. Preserve the class-body exclusion; do not whitelist `ClassBody` in the oracle.

## 2026-09-14 - Computed members and assignment-pattern retention (#1639)

### What changed

- `packages/agent/src/harness/utils/read-folders/brace-scanner.ts` protects computed names in object literals as well as class bodies, and marks every value-position array/object so a later `=` can reclassify it.
- `packages/agent/src/harness/utils/read-folders/header-protection.ts` gives every protected member context an interval for the overlap filter, and retrospectively protects expression-shaped assignment targets at `=`.
- `packages/agent/src/harness/utils/read-folders/lexical-context.ts` replaces the class-only computed-name marker with that value-position marker; the brace parent now supplies member context.
- `packages/agent/src/harness/utils/read-folders/index.ts` re-freezes the measured selection receipt hash and its measurement commit after the requalified bake-off.
- The independent AST oracle excludes complete assignment target subtrees, and the production bake-off requires the fixed adversarial grammar to pass before freezing a receipt.

### Why

- Computed member names and destructuring-assignment defaults can contain executable object literals without becoming implementation bodies. Both interior and enclosing folds must retain them.

### Why an extension could not handle it

- The public folder returns these ranges below either reader's extension surface; safety must be proved before rendering or qualification.

### Expected merge conflict zones

- MEDIUM: `packages/agent/src/harness/utils/read-folders/brace-scanner.ts` and `packages/agent/src/harness/utils/read-folders/header-protection.ts` delimiter state. Preserve retrospective target protection and rejection of every overlapping fold.

## 2026-09-14 - Declaration-safe read qualification (#1639)

### What changed

- `packages/agent/src/harness/utils/read-folders/header-protection.ts` tracks class/function headers and protected parameter, binding and nested declaration intervals until a proven implementation body.
- `packages/agent/src/harness/utils/read-folders/brace-scanner.ts` rejects every candidate range that overlaps those intervals and fails raw when a type/operator boundary cannot be proved.
- `packages/agent/src/harness/utils/read-folders/{index,lexical-context,lexical-spans}.ts` freeze the requalified JSON-only default while retaining safe JS/TS candidates for measurement.

### Why

- Declaration text inside class heritage, return types or nested headers must remain visible even when a numerically valid outer body range would contain it. The conservative candidate no longer meets the JavaScript quality threshold, so JavaScript must ship raw.

### Why an extension could not handle it

- The shared folder and default-language registry run below extensions in both read implementations; only this layer can prevent unsafe ranges from reaching the renderer.

### Expected merge conflict zones

- MEDIUM: `packages/agent/src/harness/utils/read-folders/brace-scanner.ts` lexical state and `index.ts` frozen selection. Preserve overlap rejection and JSON-only enablement during upstream integration.

## 2026-09-13 - Corrective production read selection (#1639)

### What changed

- `packages/agent/src/harness/tools/read.ts` reuses `FileError("aborted")` after fresh bytes and before folding.
- `packages/agent/src/harness/utils/read-folders/index.ts` originally bound JS/JSON defaults; the 2026-09-14 requalification above supersedes that selection and keeps JS/TS raw.
- `packages/agent/src/harness/utils/read-folders/brace-scanner.ts` protects arrow-return signatures and classifies definite call arguments, balanced brace-free type arguments and comparison scopes without dropping ambiguity guards.
- `packages/agent/src/harness/utils/segmented-read-view.ts` proves renderer exhaustiveness while preserving runtime invalid-segment errors.

### Why

- `packages/agent/src/harness/tools/read.ts` must preserve the environment's structured cancellation code rather than throwing an untyped cancellation error.

### Why an extension could not handle it

- `packages/agent/src/harness/tools/read.ts` is the injectable lower-level filesystem reader below extension execution.

### Expected merge conflict zones

- `packages/agent/src/harness/tools/read.ts`: error imports and the post-read cancellation check; both truncators remain unchanged.

## 2026-09-13 - Structural default reads with exact range fallback

### What changed

- `packages/agent/src/harness/tools/read.ts`: default construction injects the frozen folder and composes the shared view only after the existing truncator accepts the input. Explicit ranges and optional-folder absence preserve verbatim reads; cancellation is checked before folding.
- `packages/agent/src/harness/utils/segmented-read-view.ts`: adds the shared default-read eligibility adapter without duplicating rendering or footer policy.
- `packages/agent/src/harness/utils/read-folders/index.ts`: exposes eligibility from the frozen language selection so custom folders cannot bypass prose/unsupported exemptions.

### Why

- `packages/agent/src/harness/tools/read.ts` must match the coding-agent reader's default summary and exact offset/limit rereads without altering existing truncation inclusivity or edit anchors.

### Why an extension could not handle it

- `packages/agent/src/harness/tools/read.ts` is the lower-level injectable tool used without the coding-agent extension runtime; both readers must call the same pure implementation.

### Expected merge conflict zones

- LOW: imports, default options and the text-output branch in `packages/agent/src/harness/tools/read.ts`. Preserve the raw/truncation branches and both truncate modules unchanged.

## 2026-09-13 - Measured folders and shared segmented read views

### What changed

- `packages/agent/src/index.ts`: exports the selected folder, immutable D4 policy and pure segmented-view contract.
- `packages/agent/src/harness/tools/read.ts`: adds the optional `ReadToolOptions.folder` type seam only; execution is unchanged pending read integration.
- `packages/agent/src/harness/utils/segmented-read-view.ts`: owns segment validation, FIFO breadth-first refinement, exact source rendering and offset/limit footer metadata.
- `packages/agent/src/harness/utils/read-folders/{index,types,brace-scanner,lexical-spans}.ts`: productionizes the row-17 TS/JS/JSON scanner and frozen selection without grammar dependencies; unsupported languages and prose remain explicit fallbacks.

### Why

- `packages/agent/src/index.ts` exposes a single reusable contract so both read surfaces can consume identical validated views without an agent-to-coding-agent dependency.
- `packages/agent/src/harness/tools/read.ts` reserves the folder injection seam without changing today's raw reader before parity integration is verified.

### Why an extension could not handle it

- `packages/agent/src/index.ts` and `packages/agent/src/harness/tools/read.ts` own the public library exports and reader options used below the coding-agent extension layer.

### Expected merge conflict zones

- LOW: `packages/agent/src/index.ts` utility re-exports and `packages/agent/src/harness/tools/read.ts` imports/options; no execute or truncation changes.

## 2026-09-13 - Keep the harness/session entry graph off the AI barrel

### What changed

- `packages/agent/src/harness/messages.ts`: `dropFailedAssistantTurns` is imported from `@earendil-works/pi-ai/utils/drop-failed-assistant-turns` and AI message types stay `import type` from the barrel. `convertToLlm` behavior is unchanged.

### Why

- `./harness/session` value-imports `jsonl/legacy-v3.ts` through storage/repo, and that file value-imports the two summary factories from `messages.ts`. The mixed barrel import of `dropFailedAssistantTurns` (ab68b5eb0) turned that type-only edge into a runtime walk of `packages/ai/src/index.ts` (132 files vs budget 25). The helper is a leaf already exported on `./utils/*`.

### Why an extension could not handle it

- Entry-graph budgets are a compile-time import contract. Extensions cannot change which module `messages.ts` evaluates.

### Expected merge conflict zones

- LOW: the import lines at the top of `packages/agent/src/harness/messages.ts`.

## 2026-09-10 - Honor an inline isError on returned tool results

### What changed

- packages/agent/src/types.ts: `AgentToolResult` declares `isError?: boolean` so a tool can report a failure without throwing while keeping `content` and `details` intact.
- packages/agent/src/agent-loop.ts: `executePreparedToolCall` carries `settled.isError === true` into the executed outcome instead of hardcoding `isError: false`, so `tool_execution_end` and the `toolResult` message flag the failure.

### Why

- Structured-failure tools (omo's team and memory tools, the terminal tool) return `isError: true` with typed `details` for the model to branch on. The loop dropped that flag, so the TUI painted the row as success, the RPC `tool_execution_end.isError` the desktop GUI maps to "failed" stayed false, and `tool_result` hooks saw a success.

### Why this lives in the fork

- The error flag is decided inside the loop's execution outcome before any hook runs; extensions can only rewrite it per tool through `tool_result`, not restore the contract for every tool.
- This deliberately diverges from upstream pi-mono, which documents "returning a value never sets the error flag"; `packages/coding-agent/docs/extensions.md` now documents both signaling paths.

### Expected merge conflict zones

- `executePreparedToolCall` return in packages/agent/src/agent-loop.ts and the `AgentToolResult` interface in packages/agent/src/types.ts.

## 2026-09-10 - Use native TypeScript builds for omob performance

### What changed

- packages/agent/package.json: build uses tsgo for the emitted workspace build.

### Why

- The native compiler reduces omob build time without changing runtime JavaScript.

### Why this lives in the fork

- The package build manifest owns the compiler used by the fork's release pipeline.

### Expected merge conflict zones

- The `build` script in packages/agent/package.json.
## 2026-09-05 - Preserve Astra reasoning effort across session changes

### What changed

- packages/agent/src/agent.ts: preserve the branch reasoning baseline for GPT-6 Astra requests.
- packages/agent/src/harness/agent-harness.ts: persist trusted configuration-update entries.
- packages/agent/src/harness/compaction/branch-summarization.ts: preserve configuration-update entries through branch summaries.
- packages/agent/src/harness/compaction/compaction.ts: keep configuration-update entries at compaction boundaries.
- packages/agent/src/harness/reducer.ts: restore effective configuration-update state.
- packages/agent/src/harness/session/context.ts: replay the latest configuration update.
- packages/agent/src/harness/session/jsonl/codec.ts: decode configuration-update entries.
- packages/agent/src/harness/session/types.ts: define the durable configuration-update entry.
- packages/agent/src/types.ts: carry the configuration-update message role.

### Why

- GPT-6 Astra changes reasoning through a positional configuration-update item so request-level effort remains stable for prompt caching.

### Why this lives in the fork

- The agent loop and durable session contracts own baseline and replay state before provider adapters run.

### Expected merge conflict zones

- Agent loop configuration and session entry unions.

## 2026-09-05 - Preserve Astra reasoning effort across session changes

### What changed

- `packages/agent/src/agent.ts`, `packages/agent/src/agent-loop.ts`, `packages/agent/src/types.ts`, and `packages/agent/src/harness/**` preserve the branch reasoning baseline and durable configuration-update state while keeping non-Astra thinking changes unchanged.

### Why

- GPT-6 Astra changes reasoning through a positional configuration-update item so request-level effort remains stable for prompt caching.

### Why this lives in the fork

- The agent loop and durable session contracts own baseline and replay state before provider adapters run.

### Expected merge conflict zones

- Agent loop configuration and session entry unions.

# Changes

## 2026-09-08 - Recover empty native tool-use responses

### What changed

- `packages/agent/src/empty-assistant-recovery.ts`: retry terminal native `toolUse` responses with no tool-call blocks once, then surface an error and telemetry diagnostic; preserve existing empty-stop gating.
- `packages/agent/src/assistant-terminal-state.ts`: demote contradictory tool-use terminal messages without tool calls, stamping an `empty_tool_use_terminal_state` diagnostic so the demotion stays identifiable after the stop reason is rewritten.
- `packages/agent/src/agent-loop.ts`: compose terminal normalization with pending-tool promotion.
- `packages/agent/src/index.ts`: export `EMPTY_TOOL_USE_DEMOTION_DIAGNOSTIC` so the goal builtin can recognize a demoted malformed turn.

### Why

- Providers can lose a streamed tool call while retaining the `toolUse` stop reason, which otherwise silently ends the user's session.

### Why an extension could not handle it

- Provider stream buffering and terminal-state normalization occur inside the core agent loop before extension callbacks observe the message.

### Expected merge conflict zones

- MEDIUM: `empty-assistant-recovery.ts` stream terminal handling and `agent-loop.ts` terminal message normalization.
- LOW: the `assistant-terminal-state.ts` re-export line in `index.ts`.


## 2026-09-04 - Drop the byte count from write-tool results

### What changed

- `packages/agent/src/harness/tools/write.ts`: the write tool's success text reports `Successfully wrote to <path>` without the byte count, adopting upstream e583b290a; the fork's tool tests were aligned to the wording in 9e64e52d1.

### Why

- The count reported UTF-16 code units as bytes, which is wrong for any non-ASCII payload; upstream removed the count instead of rescanning the content.

### Why an extension could not handle it

- The result text is produced inside the built-in write tool before any extension hook can rewrite it.

### Expected merge conflict zones

- LOW: `packages/agent/src/harness/tools/write.ts` success-note wording during upstream syncs.

## 2026-09-04 - Harden the proxy stream boundary and pass through provider thinking levels

### What changed

- `packages/agent/src/proxy.ts`: `streamProxy` flushes the decoder and processes a final SSE line that is not newline-terminated, and a clean EOF that never produced a done or error event pushes a synthesized error (`Connection closed by proxy server before the response completed`) instead of ending the stream with no result (upstream ebc374490, #8997).
- `packages/agent/src/proxy.ts`: terminal done and error proxy events carry an optional `providerThinkingLevel` that is copied onto the partial assistant message, part of the sync's per-turn thinking-effort preservation (upstream 4e69b0c28).

### Why

- A proxy that dropped the connection mid-response left `EventStream.result()` pending forever because no terminal event ever arrived; consumers awaiting the result hung indefinitely. Surfacing the provider's actual thinking level lets the session observe what the provider admitted for the turn instead of inferring it from the request.

### Why an extension could not handle it

- The proxy SSE transport is the runtime streaming boundary beneath every extension hook; extensions cannot synthesize terminal events or repair a dropped stream.

### Expected merge conflict zones

- MEDIUM: `packages/agent/src/proxy.ts` read loop, residual-buffer flush, and terminal-event synthesis.

## 2026-09-04 - Run next-turn preparation after every completed turn

### What changed

- Invoke `prepareNextTurn` after every completed assistant turn that can reach the preparation boundary, including a normal stop response with no tool calls, while preserving the terminating queue boundary and ownership refresh before a continuation provider request.

### Why

- The upstream loop only prepared at the top of a re-entered inner loop, so a completed no-tool turn could emit `agent_end` without running the session's next-turn admission hook.

### Why an extension could not handle it

- Turn completion, queue draining, and provider admission ordering are owned by the core agent loop before extension callbacks can observe or alter them.

### Expected merge conflict zones

- MEDIUM: `agent-loop.ts` completed-turn preparation and terminating queue boundary; `types.ts` preparation callback contract.

## 2026-09-04 - Honor queue clears on terminating continuations

### What changed

- Emit the terminating continuation boundary before refreshing drained queue messages, so a queue clear or replacement at `turn_start` wins before pending input is injected.

### Why

- A terminating tool previously moved queued input into loop-local state before the continuation boundary, allowing cleared steering or follow-up messages to reach the provider.

### Why an extension could not handle it

- Terminating queue ownership and continuation-boundary ordering are enforced inside the core agent loop before extension hooks can change the provider request.

### Expected merge conflict zones

- MEDIUM: `agent-loop.ts` terminating queue refresh and continuation turn admission; `types.ts` loop configuration contract.

## 2026-09-03 - Restore queue ownership and preflight abort barriers

### What changed

- Restored classifier refusals as terminal assistant turns, preserved terminating queue re-poll/restore ownership across next-turn preparation, and completed all parallel tool preflight checks before releasing execution.

### Why

- The upstream loop merge allowed refused calls, cleared queue snapshots, and already-prepared tools to cross the next provider/execution boundary.

### Why an extension could not handle it

- Queue drain ownership and tool execution scheduling are core agent-loop responsibilities before extension hooks can observe or veto execution.

### Expected merge conflict zones

- MEDIUM: `agent-loop.ts` turn admission, queue restoration, and parallel tool scheduling.

## 2026-09-04 - Failed provider turns leave the LLM context on every lane

### What changed

- `packages/agent/src/harness/messages.ts`: the harness `convertToLlm` runs the shared `dropFailedAssistantTurns` from `@earendil-works/pi-ai` as its final step, removing assistant turns with `stopReason` `error`/`aborted` and the tool results orphaned by that drop from the returned `Message[]`; an id re-declared by a kept assistant keeps its result, and `stop`/`length`/`toolUse` turns pass through untouched.
- `packages/agent/src/harness/compaction/compaction.ts`: `estimateContextTokens` applies the same `dropFailedAssistantTurns` before anchoring on usage and summing trailing tokens, so the estimate counts exactly the set the next request carries; failed turns and their orphaned results no longer inflate the compaction trigger.
- `packages/agent/test/harness/convert-to-llm.test.ts` (new) and `packages/agent/test/harness/compaction.test.ts`: pin the harness `convertToLlm` drop (error, aborted, re-declared-id keep) and the estimator exclusion for both failure kinds.

### Why

- Compaction, branch summarization, and any consumer building an LLM request from the converted list had no `stopReason` filter, so after a provider error or abort every subsequent request replayed the failed turn's partial text and unexecuted tool calls; the provider transform layer dropped them for pi-ai API requests only.

### Why an extension could not handle it

- The drop must happen inside `convertToLlm`, which consumers call before any extension seam runs; extensions observe the already-built context and cannot remove a failed assistant turn from every downstream request shape deterministically.

### Expected merge conflict zones

- LOW: the tail of `convertToLlm` in `packages/agent/src/harness/messages.ts` (the new `dropFailedAssistantTurns` return).
- LOW: the head of `estimateContextTokens` and the `counted` parameter of `getLastAssistantUsageInfo` in `packages/agent/src/harness/compaction/compaction.ts`.

## 2026-09-02 - Name the stream-start timeout setting

### What changed

- `StreamStartTimeoutError` now names `retry.provider.streamStartTimeoutMs` and explains that `0` disables the guard.

### Why

- A provider stream-start timeout must tell users which setting to raise when the configured bound is too aggressive.

### Why an extension could not handle it

- The error is constructed inside the core provider stream loop before extension code can alter its user-visible message.

### Expected merge conflict zones

- LOW: `agent-loop.ts` stream-start timeout error wording.

## 2026-08-29 - Propagate asynchronous shell capture callbacks

### What changed

- `packages/agent/src/harness/types.ts`, `packages/agent/src/harness/env/nodejs.ts`, and `packages/agent/src/harness/utils/shell-output.ts` now observe asynchronous stdout, stderr, and capture callbacks, terminate execution on rejection, and preserve the original rejection as the execution error cause.

### Why

- Exported shell capture callbacks could reject while large-output commands still resolved successfully, leaving spill files and an unhandled rejection.

### Why an extension could not handle it

- Stream callback dispatch and process cleanup occur inside the harness execution environment before tool or agent extension hooks run.

### Expected merge conflict zones

- LOW: shell stream callback types and dispatch in the Node execution environment and shell capture adapter.

## 2026-08-27 - Optional postMutate seam inside the file mutation queue

### What changed

- `packages/agent/src/harness/tools/tool-context.ts` adds an optional `postMutate` hook to
  `ExecutionToolContext` plus the `PostMutateContext`, `PostMutateResult`, and `PostMutateHook`
  contracts describing it.
- `packages/agent/src/harness/tools/post-mutate.ts` (fork-only) runs the hook and degrades a
  rejecting hook into an appended warning note, so a landed write is never discarded.
- `packages/agent/src/harness/tools/write.ts` invokes the hook inside the `withFileMutationQueue`
  callback right after `env.writeFile` succeeds and appends the returned note to the success text.
- `packages/agent/src/harness/tools/edit.ts` invokes the hook in the same position and re-reads the
  file whenever the hook may have touched it (`changed: true`, or the hook rejected after a partial
  rewrite) so the returned diff, unified patch, and first-changed-line describe the bytes actually
  on disk. A hook that leaves the file unreadable is reported as a note on the successful edit
  rather than as an edit failure, because the edit itself already landed.
- `packages/agent/src/harness/tools/index.ts` exports the new post-mutate types.

### Why

Fork tooling (formatters, codegen, normalizers) must observe and adjust a file as an atomic part of
the mutation that produced it. A `tool_result` extension hook runs outside the mutation queue, so a
concurrent same-path mutation can interleave and the edit tool's diff metadata can describe bytes
that are no longer on disk. Placing the seam inside the queue slot makes the post-write step
unobservable to other mutations and lets edit report the committed content.

### Why an extension could not handle it

`withFileMutationQueue` is internal to the harness tool implementations; no extension hook executes
inside a queue slot, and the edit tool computes its diff metadata before any extension sees the
result.

### Expected merge conflict zones

- LOW: the `execute` bodies of `write.ts` and `edit.ts` (post-`writeFile` lines), the
  `ExecutionToolContext` declaration in `tool-context.ts`, and the `tool-context.ts` export block in
  `index.ts`.

## Agent loop config surface re-diverges from upstream dcd4619 (2026-08-25)

### What changed

- `packages/agent/src/agent.ts` keeps the fork run-loop surface on top of upstream: the
  `buildProviderContext` re-export from `agent-loop.ts`, and the config passthroughs `timeoutMs`,
  `streamStartTimeoutMs`, `removedToolHints`, `resolveUnknownToolCall`, `abortServerSideFallback`,
  and `cursorExecHandlers`.

### Why

These are fork-owned product surfaces (senpi branding, provider wire behavior, fork runtime features) that upstream does not carry; the sync must re-assert them on top of upstream's tree.

### Why this lives in the fork

The divergence lives in core wiring, package identity, or build plumbing that executes before any extension loads, so no extension hook can express it.

### Expected merge conflict zones

- The `AgentConfig`/loop-config type blocks and the `agent-loop.ts` import list in
  `packages/agent/src/agent.ts`.

## 2026-08-25 - Preserve provider retry watchdog abort provenance

### What changed

- `packages/agent/src/agent.ts` accepts an abort reason and emits a provider-owned assistant abort for retry-watchdog cancellation.
- `packages/agent/src/agent-loop.ts` preserves an explicit abort Error instead of replacing it with generic `Request was aborted` text.
- `packages/agent/src/assistant-terminal-state.ts` stamps provider provenance where terminal stream failures are constructed.
- `packages/agent/src/index.ts` exports the typed watchdog abort reason for session hosts.

### Why

- The session watchdog must carry the real provider stall cause through low-level Agent cancellation so retry classification and terminal reporting do not lose the provider failure.

### Why an extension could not handle it

- Abort reason propagation and assistant failure-message construction occur inside the browser-safe agent lifecycle.

### Expected merge conflict zones

- LOW: `agent.ts` abort API and `agent-loop.ts` event-reader cancellation path.

## 2026-08-20 - End the turn when idle after completed Cursor tools

### What changed

- `packages/agent/src/agent-loop.ts`: `streamAssistantResponse` catch now treats `StreamIdleTimeoutError` after Cursor-resolved tools or buffered exec results as a finished turn (`stopReason: "stop"`) instead of a terminal error.
- `packages/agent/src/assistant-terminal-state.ts`: `isStreamIdleTimeoutError` and `shouldFinalizeIdleAsStop` decide when that idle is a completed turn versus a real hang.

### Why

- After Cursor-resolved tools (or buffered exec results) the parent stream can sit silent until the 300s idle timeout and die as `StreamIdleTimeoutError` even though the child work already finished (issue #997).

### Why an extension could not handle it

- The idle reader and `streamAssistantResponse` catch live inside the agent loop; no extension hook sits between the idle timeout and the terminal assistant message it currently emits.

### Expected merge conflict zones

- `packages/agent/src/agent-loop.ts` `streamAssistantResponse` catch
- `packages/agent/src/assistant-terminal-state.ts` idle helpers appended after `shouldTerminateAssistantTurn`

## 2026-08-20 - Continue when stop still has pending toolCalls

### What changed

- `packages/agent/src/assistant-terminal-state.ts`: `promoteStopWithPendingToolCalls` rewrites assistant `stopReason` from `stop` to `toolUse` when the message still contains `toolCall` blocks; text-only stop stays terminal.
- `packages/agent/src/agent-loop.ts`: apply that promotion after streaming so pending (non-exec-channel) tool calls execute in the same turn and their results go back to the model. Cursor exec-resolved blocks stay filtered out of the local batch and do not re-enter the loop.

### Why

- Cursor often ends a turn as `stop` while toolCall blocks are still present. The loop treated that as a finished turn and dropped the pending tools (issue #1010).

### Why an extension could not handle it

- Stop-reason classification lives inside the agent loop after the stream returns; no extension hook sits between stream completion and tool-batch execution.

### Expected merge conflict zones

- `packages/agent/src/assistant-terminal-state.ts` promotion helper
- `packages/agent/src/agent-loop.ts` success path after `streamAssistantResponse`

## 2026-08-20 - Cursor exec handlers bind to the owning run signal

### What changed

- `packages/agent/src/agent-loop.ts`: when `config.cursorExecHandlers` is a factory, the loop now
  resolves it with the outer owning-run signal (`signal ?? requestAbortController.signal`) instead of
  the per-request idle-timeout controller, and normal request completion aborts the request-scoped
  fallback so signal-less direct loop callers cannot leave stale handlers live.

### Why

- The bridge session (`cursor-exec-bridge-session.ts`) verifies ownership by identity against the
  agent's live run signal. The per-request controller is a different object by construction, so every
  native Cursor exec frame failed the check and returned `Tool execution has no active run`
  (issues #979/#1000/#1003, regression from 31a71f0c5).

### Why an extension could not handle it

- The factory resolution happens inside the loop's provider-request assembly; no extension hook sits
  between `streamAssistantResponse` and the provider options it constructs.

### Expected merge conflict zones

- `agent-loop.ts` provider-request assembly and the request `finally` teardown (fork-only Cursor exec
  channel; upstream has no cursor provider).

## Finalize idle-after-completed-tools as stop (2026-08-19)

If the provider stream goes idle after Cursor-resolved tool calls (or buffered exec results) and there is no pending local work, the turn ends as `stop` instead of `StreamIdleTimeoutError`. A hang with no tools is still an idle error.

Conflict zone: `agent-loop.ts` `streamAssistantResponse` catch.

## Loop and agent divergence re-established against upstream 59a71b23 (2026-08-19)

### What changed

- `packages/agent/src/agent-loop.ts` stays divergent from the new pin on the fork's own turn machinery:
  per-request stream bounds (`StreamStartTimeoutError` / `StreamIdleTimeoutError`, the
  `initialRequestTimeoutMs` / `initialRequestStreamStartTimeoutMs` overrides that apply to the first
  provider request only, after which the configured idle timeout resumes so a healthy reasoning gap is
  not bound by the short liveness probe);
  queued-input recovery (`drainedTerminatingQueue` plus `refreshTerminatingQueueDrain`, which hands
  steering/follow-up messages back to `config.restorePendingMessages` on every terminating path instead
  of dropping them); `streamKind: "main"` stamped on the loop's own provider request so auxiliary calls
  stay distinguishable downstream; thinking-block `startedAt` / `endedAt` stamping from the
  `thinkingTiming` map at stream-event receipt; the Cursor exec-channel bridge (handler factory resolved
  with the outer owning-run signal rather than the provider request's idle-timeout signal, mid-stream
  tool results buffered and appended, `kCursorExecResolved`
  blocks excluded from the executable tool batch); `withEmptyAssistantRecovery` around the stream fn; and
  the `prepareNextTurn` merge of `thinkingSelection` and `abortServerSideFallback`.
- `packages/agent/src/agent.ts` stays divergent on the run-ownership surface those loop features require:
  `AgentContinuationOptions` (`deferQueuedMessages`, `timeoutMs`, `streamStartTimeoutMs`),
  `continueWithQueuedMessages()` — queue-first continuation that re-delivers drained steering input when a
  compaction leaves custom context at the tail — the `clearGeneration` counter and `prepend()` on the
  message queue, `suppressQueuedMessageDrain()` for one active run, the `restorePendingMessages` wiring
  back into the queues, and the runtime options carried onto the loop config (`timeoutMs`,
  `streamStartTimeoutMs`, `removedToolHints`, `resolveUnknownToolCall`, `abortServerSideFallback`,
  `cursorExecHandlers`).

### Why

- Upstream `59a71b235d` has no per-request stream bounds, no queued-input ownership contract, and no
  provider-executed-tool channel, so every one of these behaviors re-diverges on merge rather than being
  reconciled away. The behavioral rationale for each lives in the dated entries below (stream-start and
  continuation-scoped timeouts 2026-07-29, empty-assistant recovery 2026-07-30, Cursor exec-channel
  contract 2026-08-16 and 2026-08-18, thinking-selection provenance 2026-08-18); this entry records that
  the sync to the new pin leaves both files divergent for exactly those reasons.

### Why an extension could not handle it

- Stream-request construction, abort-signal ownership, the pending-message queues, and the tool-batch
  filter are the loop's own control flow. An extension observes turn events after the fact and cannot
  bound a stream that never emits, re-park input the loop already drained, or exclude a block from the
  batch the loop is about to execute.

### Expected merge conflict zones

- HIGH: `agent-loop.ts` `streamAssistantResponse` request construction and the timeout/idle wrappers;
  the tool-call collection and execution block; the `prepareNextTurn` config merge.
- MEDIUM: `agent.ts` `runPromptMessages` / `continue` entry points and the loop-config assembly that
  forwards the fork's runtime options.

## Cursor exec handlers bind to their owning run (2026-08-18)

### What changed

- `packages/agent/src/types.ts`: `AgentLoopConfig.cursorExecHandlers` also
  accepts a `(runSignal: AbortSignal) => CursorExecHandlers` factory.
- `packages/agent/src/agent-loop.ts`: when a factory is supplied, the loop
  resolves it with the outer owning-run signal. Direct loop callers without an
  outer signal retain the request controller as a scoped fallback, and normal
  request completion aborts that fallback so stale handlers cannot remain live.

### Why

- A host bridge built once per session cannot tell which run an exec frame
  belongs to. Handing it the owning run's signal at stream creation lets the
  host refuse a straggler frame from a stream whose run already ended, instead
  of executing it inside the replacement run.
- The plain-object form is unchanged, so existing hosts keep working.

### Why an extension could not handle it

- Only the loop knows which run owns the stream it is opening. The owning
  signal exists solely inside `streamAssistantResponse` at stream creation, so
  no extension hook can supply it to the host bridge after the fact.

### Expected merge conflict zones

- `agent-loop.ts` `execHandlers` injection block, `types.ts`
  `cursorExecHandlers` declaration.

## 2026-08-18 - Thinking-selection provenance through the agent loop

### What changed

- `packages/agent/src/types.ts`: `AgentState` gains `thinkingSelection`; `AgentLoopTurnUpdate` gains a
  tri-state `thinkingSelection` (undefined leaves unchanged, null clears).
- `packages/agent/src/agent.ts`: `createLoopConfig` forwards the state selection alongside `reasoning`.
- `packages/agent/src/agent-loop.ts`: mid-run `prepareNextTurn` updates re-propagate the selection.
- `packages/agent/src/proxy.ts`: the selection joins the serializable proxy request options.

### Why

- Providers that encode reasoning on the wire (Cursor) must distinguish an explicit user choice from the
  always-materialized effective level, which startup defaults to `medium`.

### Why an extension could not handle it

- Loop config assembly, turn-update merging, and proxy request serialization are core agent-loop seams with
  no extension hook.

### Expected merge conflict zones

- `agent-loop.ts` prepareNextTurn config merge, `proxy.ts` serializable option list, `types.ts` state and
  turn-update interfaces.

## Late Cursor bridge lifecycle events after run teardown (2026-08-18)

### What changed

- `packages/agent/src/agent.ts`: `Agent.emitExternalEvent()` now accepts the
  originating run signal and
  discards bridge-generated lifecycle events when that signal no longer owns
  the active run.

### Why

- Cursor exec handlers can outlive an aborted provider stream. Their final
  `tool_execution_end` event previously reached `processEvents()` after
  `finishRun()` cleared `activeRun`, producing an unhandled
  `Agent listener invoked outside active run` rejection.
- The ownership guard remains specific to externally injected events. Internal
  loop events still require an active run, and listener failures during the
  owning active run still propagate.

### Why the extension system could not handle this

- The race occurs in the engine contract between the provider-owned Cursor exec
  handler and the agent run lifecycle, before an extension can intercept or
  recover the rejected event promise.

### Expected merge conflict zones

- `packages/agent/src/agent.ts`: the external event entry point and active-run
  ownership checks.

> Audit backfill (2026-08-17): the canonical four-section records added today were recorded during
> the repository-wide changes.md audit of divergences from the upstream pin (v0.84.2, `914cf1472e`)
> so every audited production path assigned to this tracker carries a canonical record; they are
> dated by their underlying work. Legacy entries keep their original wording and detail.

## Agent source audit backfill (2026-08-17)

### What changed

- Recorded the fork divergences this tracker owns against the pinned upstream
  (badlogic/pi-mono v0.84.2, `914cf1472e715297caa30db4b9535d534a9eb718`) so the
  repository-wide changes.md audit reports them covered. The pre-backfill audit
  report assigned zero already-covered and thirteen uncovered production paths
  to this tracker; this entry is their canonical four-section record.
- Audited production paths covered by this entry:
  - `packages/agent/src/agent-loop.ts`
  - `packages/agent/src/agent.ts`
  - `packages/agent/src/types.ts`
  - `packages/agent/src/proxy.ts`
  - `packages/agent/src/stream-fn.ts`
  - `packages/agent/src/harness/types.ts`
  - `packages/agent/src/harness/messages.ts`
  - `packages/agent/src/harness/reducer.ts`
  - `packages/agent/src/harness/env/nodejs.ts`
  - `packages/agent/src/harness/session/state.ts`
  - `packages/agent/src/harness/compaction/branch-summarization.ts`
  - `packages/agent/src/harness/compaction/compaction.ts`
  - `packages/agent/src/harness/compaction/utils.ts`
- `packages/agent/src/empty-assistant-recovery.ts` and
  `packages/agent/src/assistant-terminal-state.ts` are fork-only files absent
  from the pin tree, so the audit exempts them; their behavior stays recorded
  in the 2026-08-09 and 2026-07-27 entries.
- Legacy entries predate the canonical four-heading format (their "What changed
  and why" style does not canonicalize), so the per-change detail for the paths
  above remains in those dated entries; the audit-backfill sections added today
  carry the canonical records for the harness reducer, session store,
  compaction, and stream-function surfaces.

### Why

- Root policy requires every fork-specific source change to update the nearest
  `changes.md` in the same verified increment, and `scripts/audit-changes-md.mjs`
  now enforces the canonical-section contract mechanically. Without this record
  the gate reports every agent-core divergence as untracked.

### Why an extension could not handle it

- Tracker hygiene for fork-owned agent-core divergence. The audited surfaces
  themselves (loop scheduling, harness session and compaction internals, proxy
  wire types, stream-function plumbing) execute below the coding-agent
  extension runtime, as the per-change entries already document.

### Expected merge conflict zones

- NONE for this record itself (tracker prose only). The underlying per-file
  zones are unchanged and stay listed in the dated entries: MEDIUM for
  `packages/agent/src/agent-loop.ts` tool-call collection and stream plumbing
  and `packages/agent/src/agent.ts` continuation/lifecycle queues; LOW for the
  harness type, reducer, session-state, Windows kill, proxy wire, and
  compaction content sites.

## 2026-08-16 - Cursor exec-channel contract in the agent loop

### What changed and why

- `agent-loop.ts`: the tool-call collection sites (loop collection and the
  `executeToolCalls` re-filter) skip `toolCall` blocks stamped
  `kCursorExecResolved` — Cursor's server-driven protocol already executed
  those tools mid-stream through the exec bridge, and re-running them would
  duplicate side-effecting bash/write calls.
- `streamAssistantResponse` returns `{ message, providerToolResults }`: when
  `config.cursorExecHandlers` is set, the loop injects `execHandlers` plus a
  buffering `onToolResult` into the stream options; buffered results are
  emitted as ordinary `message_start`/`message_end` events and appended to the
  context right after the assistant message — including on terminal
  error/abort paths, so resolved calls never end up unpaired.
- The idle watchdog (`readNextAssistantEvent`) re-arms instead of failing when
  the provider stream reports pending local work
  (`AssistantMessageEventStream.hasPendingLocalWork`), because a
  server-requested tool run legitimately emits no events while it executes.
- `agent.ts`: `AgentOptions.cursorExecHandlers` flows onto the loop config;
  `emitExternalEvent()` (new) lets the exec bridge inject
  `tool_execution_start`/`tool_execution_end` lifecycle events for tools that
  run inside the provider stream, outside the loop's executor.
- `types.ts`: `AgentLoopConfig.cursorExecHandlers`.

### Why the extension system could not handle this

- Tool-call execution skipping and transcript ordering are loop-core
  decisions made between the provider stream ending and `executeToolCalls`
  starting; no extension hook exists in that window, and a `tool_call` block
  hook can only produce error-shaped results.

### Expected merge conflict zones on next upstream sync

- MEDIUM: `agent-loop.ts` at the tool-call collection block and
  `streamAssistantResponse`'s return shape (upstream returns the bare
  message).
- LOW: `agent.ts` options/config plumbing (additive), `types.ts` additive
  field.

## Durable harness reducer and SessionState projection hardening (2026-08-13)

### What changed

- `packages/agent/src/harness/reducer.ts`: the durable-log projection guards in
  `validateToolStart` and `deriveToolBatch` replaced the negated disjunction
  (`!assistantEntry || assistantEntry.type !== "message" || ...`) with
  optional-chain narrowing (`assistantEntry?.type !== "message" || ...`), so
  tool-start validation and tool-batch derivation keep narrowing the projected
  assistant entry under the repository's warning-as-error type gate.
- `packages/agent/src/harness/session/state.ts`: the fork-target guard applies
  the same optional-chain narrowing (`entry?.type !== "message"`) before
  rejecting a non-message fork target with `invalid_fork_target`.
- `packages/agent/src/harness/types.ts`: `getOrUndefined` is now a generic
  null-to-undefined normalizer — the fork removed the dead Result-unwrapping
  original on 2026-06-10 and the v0.84.x sync reintroduced the name with the
  narrowed semantics — and the harness error classes (`FileError`,
  `ExecutionError`, `CompactionError`) declare a typed `readonly cause`
  assigned after `super()` so `cause` stays typed under ES2021 library
  declarations.
- Consolidates the 2026-08-13 "Upstream harness type cleanup" and 2026-05-11
  "Harness ES2021 diagnostic compatibility" records under the canonical
  four-section format; runtime behavior is unchanged.

### Why

- The merged durable harness code had to pass the fork's stricter diagnostics
  and library level without weakening the durable projection invariants: a tool
  start must reference a projected assistant entry, a fork target must be a
  message entry, and harness errors must carry a typed cause for callers that
  inspect failure chains.

### Why an extension could not handle it

- These guards run inside the durable session reducer and the `SessionState`
  projection, and the error contracts are exported harness primitives consumed
  before any coding-agent extension loads.

### Expected merge conflict zones

- LOW: `packages/agent/src/harness/reducer.ts` tool-start validation and
  tool-batch derivation guards; `packages/agent/src/harness/session/state.ts`
  fork-target validation; `packages/agent/src/harness/types.ts`
  `getOrUndefined` and the error-class cause declarations.

## Atomic JSONL publication and session-name clearing on the durable store (2026-08-13)

### What changed

- Adopted, with the upstream v0.84.1/v0.84.2 syncs, the durable session store
  whose JSONL publication is crash-safe:
  `packages/agent/src/harness/session/jsonl/storage.ts` stages a complete
  sibling `.tmp` file and atomically renames it over the destination, so a
  crash while populating a fork or repair leaves the published file untouched
  and at most an ignored temporary behind; a torn tail (an unacknowledged
  partial append after a crash) is repaired by atomically publishing the valid
  prefix.
- Session names became clearable through the same durable mutation log:
  `setName(name: string | undefined)` enqueues a `name` fact mutation and
  passing `undefined` clears the name
  (`packages/agent/src/harness/session/jsonl/storage.ts`,
  `packages/agent/src/harness/session/jsonl/codec.ts`,
  `packages/agent/src/harness/session/memory.ts`,
  `packages/agent/src/harness/session/session.ts`).
- The retired `jsonl-repo`/`memory-repo` layer referenced by the 2026-05-11
  UUID entry is gone; that conflict zone now maps to the store files above
  behind the session facade. The only fork divergence left in this tree is the
  `SessionState` projection guard recorded in the reducer entry.

### Why

- Crash-safe publication and torn-tail repair keep a forked or repaired session
  recoverable instead of half-written, and clearable names let hosts release
  stale labels without deleting durable history. Recording the migration keeps
  the tracker's legacy conflict zones honest after the store refactor.

### Why an extension could not handle it

- JSONL staging, atomic rename, torn-tail truncation, and name-fact mutations
  are storage-layer durability mechanics inside the harness session store,
  below every extension hook.

### Expected merge conflict zones

- LOW: `packages/agent/src/harness/session/jsonl/storage.ts` staged publication
  and torn-tail repair; `packages/agent/src/harness/session/state.ts`
  projection guards (fork narrowing only).

## Durable compaction API migration (2026-08-13)

### What changed

- Adopted the promoted durable harness compaction API from the upstream
  v0.84.x syncs: compaction runs against the durable session model with
  Result-typed helpers in `packages/agent/src/harness/types.ts`, compaction
  entries persist as session entries, and the split-turn summary-request
  serialization accepted earlier (2026-07-02 entry) kept its scheduling slot
  through the promotion (`packages/agent/src/harness/compaction/compaction.ts`).
- The fork's surviving compaction-surface divergences on top of the promoted
  API: `CompactionSummaryMessage.details` in
  `packages/agent/src/harness/messages.ts` (provider-native compaction route
  details for TUI rendering and replay, 2026-05-15 entry) and the summary-safe
  request-content wiring plus cut-point retention recorded in the adjacent
  2026-08-13 summary-safe entry.

### Why

- The promotion moved compaction onto the same durability and error contracts
  as the rest of the harness; recording it keeps the tracker's compaction
  history continuous across the API change instead of implying the fork still
  patches the pre-promotion call sites.

### Why an extension could not handle it

- Compaction entry persistence, Result error contracts, and summary-request
  scheduling run inside the harness compaction helpers before coding-agent
  extensions observe a compacted session.

### Expected merge conflict zones

- LOW: `packages/agent/src/harness/messages.ts` around
  `CompactionSummaryMessage`; `packages/agent/src/harness/types.ts` compaction
  error contracts; `packages/agent/src/harness/compaction/compaction.ts`
  summary-request scheduling and content extraction.

## Summary-safe request content for branch summarization and compaction (2026-08-13)

### What changed

- `packages/agent/src/harness/compaction/utils.ts` exports
  `contentTextForSummary()`, which filters provider-native replay blocks from a
  copy before handing content to pi-ai's portable `contentText()`; the
  provider-native blocks stay on the persisted assistant message for
  same-provider replay, and the persisted message is never cast or mutated.
- Wired into every summarization request path:
  `packages/agent/src/harness/compaction/branch-summarization.ts`
  (`generateBranchSummary`), `packages/agent/src/harness/compaction/compaction.ts`
  (`generateSummaryWithUsage`, `generateTurnPrefixSummary`), and
  `serializeConversation()`'s user/assistant/tool-result extraction in
  `packages/agent/src/harness/compaction/utils.ts`.
- `findCutPoint()` in `packages/agent/src/harness/compaction/compaction.ts`
  keeps the last valid cut point when the recent-token budget overshoots the
  newest eligible cut point instead of dropping the compaction (PR #40,
  2026-06-15).
- Consolidates the 2026-08-13 "Summary-safe branch compaction text" record
  under the canonical four-section format.

### Why

- Provider-native replay content must not leak into durable summaries, and a
  token-budget overshoot must still compact rather than leave the session over
  context; both decide request content before any extension sees the payload.

### Why an extension could not handle it

- The summary request content is assembled inside harness compaction helpers
  before coding-agent extensions can inspect or rewrite the session entry
  payload.

### Expected merge conflict zones

- LOW: `packages/agent/src/harness/compaction/utils.ts` around
  `contentTextForSummary()` and `serializeConversation()`;
  `packages/agent/src/harness/compaction/branch-summarization.ts` in
  `generateBranchSummary()` content extraction;
  `packages/agent/src/harness/compaction/compaction.ts` content extraction and
  the `findCutPoint()` overshoot branch.

## 2026-08-13 - Summary-safe branch compaction text

### What changed and why

- Branch summarization and compaction use `contentTextForSummary()` instead of
  the portable-only AI `contentText()` helper.
- Provider-native replay blocks must be filtered while preserving the text that
  belongs in a durable branch summary.

### Why the extension system could not handle this

- Harness compaction constructs the summary request before any coding-agent
  extension can inspect or rewrite the session entry payload.

### Expected merge conflict zones on next upstream sync

- LOW: `harness/compaction/branch-summarization.ts`, in
  `generateBranchSummary()` content extraction.
- LOW: `harness/compaction/utils.ts`, where the summary-safe helper is defined.

## 2026-08-13 - Upstream harness type cleanup

### What changed and why

- Removed an unused compaction image type import and adopted optional-chain narrowing in reducer and session-state
  guards introduced by the upstream harness v2 merge.
- Runtime behavior is unchanged; the edits make the merged harness pass the repository's warning-as-error gate.

### Why the extension system could not handle this

- These are internal harness compiler and lint boundaries, evaluated before any coding-agent extension loads.

### Expected merge conflict zones on next upstream sync

- LOW: harness compaction imports, reducer assistant-entry guards, and session fork-target validation.

## 2026-08-11 - Resolve eligible inactive tools at model call time

### What changed and why

- `AgentLoopConfig.resolveUnknownToolCall` is consulted before the existing unknown-tool result is emitted.
- A host may return a newly activated tool, which then follows the normal argument validation, hooks, execution, and result lifecycle.
- Returning `undefined` preserves the existing `Tool <name> not found` behavior byte-for-byte.

### Why the extension system could not handle this

- Unknown tool names were rejected inside the low-level agent loop before coding-agent tool hooks or extension callbacks ran.

### Expected merge conflict zones on next upstream sync

- LOW: `types.ts` next to tool-loop callback configuration.
- LOW: `agent-loop.ts` unknown-tool preparation branch.
- LOW: `agent.ts` loop-config forwarding.

## 2026-08-11 - Windows process-tree kill survives an unresolvable taskkill

### What changed and why

- `harness/env/nodejs.ts`: the Windows branch of the harness `killProcessTree` moved into the exported
  `killWindowsProcessTree`, which walks the ordered launcher list from the new `windowsTaskkillCandidates` export
  (every existing absolute `System32` / `Sysnative` `taskkill.exe`, then the bare PATH-resolved name), runs each with
  `spawnSync` under a 5s timeout, and only degrades to `process.kill(pid)` when no launcher starts at all.
- `spawn("taskkill", ...)` resolves through PATH and reports a failed lookup asynchronously on the child's `error`
  event, so the surrounding `try`/`catch` never observed it. Without a listener Node re-emits ENOENT as an uncaught
  exception, killing the host process instead of the target tree whenever PATH had lost `%SystemRoot%\System32`.
- The kill is synchronous so a caller that tears down and exits in the same tick still terminates its children;
  `spawnSync` also reports a failed lookup on its returned `error` field instead of emitting it. The direct
  `process.kill` stays a last resort because `TerminateProcess` leaves descendants orphaned.
- The same fix lands in `packages/coding-agent/src/utils/shell.ts`; the two harnesses keep independent copies of this
  helper as they already do for `getShellEnv` and bash resolution.

### Why the extension system could not handle this

- The kill runs inside the Node harness's own process supervision, below every extension hook.

### Expected merge conflict zones on next upstream sync

- LOW: the Windows branch of `killProcessTree` and the `node:child_process` / `node:fs` import lines in
  `harness/env/nodejs.ts`.

## 2026-08-10 - Refresh server-fallback policy between tool turns

### What changed and why

- `AgentLoopTurnUpdate` can now replace `abortServerSideFallback` together with the model and thinking level before
  the next provider request in an active run.
- `agent-loop.ts` applies the refreshed value when rebuilding its request config after tool execution. Previously the
  loop snapshotted the option at run start, so a host that changed models mid-turn could send the next request with
  the prior model's server-fallback policy.
- An explicit `false` remains authoritative because the update uses nullish fallback rather than truthiness.

### Why the extension system could not handle this

- The provider options object is owned and snapshotted inside agent-core before extensions observe the next request;
  only the loop can replace request policy between tool turns.

### Expected merge conflict zones on next upstream sync

- LOW: `types.ts` `AgentLoopTurnUpdate`.
- LOW: `agent-loop.ts` next-turn config replacement.

## 2026-08-09 - Recover invisible text-protocol assistant stops

### What changed and why

- Empty-assistant recovery now covers every model selected for text-tool-call recovery or configured with a text tool
  format, expanding the previous Kimi-only gate to Claude, ANTML, Hermes, morph-XML, YAML-XML, Gemma delimiters, and
  other configured text protocols. A `stop` turn with no visible text and no tool call is discarded and retried once;
  a second invisible stop retains the existing explicit `Model returned an empty response twice` failure.
- Both the completed-message gate and the first-visible-event gate use pi-ai's shared Unicode visibility predicates.
  Unicode format-only deltas such as the U+200B block emitted by the Apitopia Kimi-K3 gateway remain buffered, so
  malformed thinking/tool-marker events from the discarded attempt never reach subscribers.
- The approved universal gate was narrowed after the full-suite audit: buffering all model streams suppressed ordinary
  thinking updates, changed provider stream-start/idle-timeout semantics, and prevented coding-agent TTSR from
  observing and aborting malformed reasoning streams. Plain native-protocol models therefore keep direct streaming,
  while every model exposed to the text-protocol failure mode receives bounded recovery.
- Healthy visible text, tool calls, and non-`stop` terminal states retain their existing pass-through behavior.

### Why the extension system could not handle this

- Provider stream buffering and retry happen inside agent-core before message-update events are forwarded or an
  assistant turn is committed; extensions cannot retract leaked attempt-one events or replace the committed turn.

### Expected merge conflict zones on next upstream sync

- MEDIUM: `empty-assistant-recovery.ts` visibility checks and stream wrapper gate.
- LOW: `agent-loop.ts` at the recovery wrapper call site.

## Default StreamFn compatibility for empty-assistant recovery (2026-07-30)

### What changed

- `packages/agent/src/stream-fn.ts` re-exports `withEmptyAssistantRecovery`
  from `packages/agent/src/empty-assistant-recovery.ts`, keeping the injectable
  stream-function seam (`setDefaultStreamFn`/`getDefaultStreamFn`) the single
  place a host wires streaming.
- `packages/agent/src/agent-loop.ts` wraps the resolved stream function with
  `withEmptyAssistantRecovery(requestConfig.model, streamFunction)` before each
  provider request, so bounded empty-assistant recovery applies to every
  StreamFn in effect — explicitly passed or installed as the host default —
  without hosts importing the wrapper from a deep path.
- Landed with the Kimi empty-response retry; the 2026-07-30 and 2026-08-09
  recovery entries remain the accurate behavioral history and are preserved
  unchanged.

### Why

- Recovery must compose with host-installed default stream functions (the
  browser-safe core ships no provider catalog of its own), and the re-export
  keeps the loop importing its stream plumbing from one module.

### Why an extension could not handle it

- The wrapper sits between the loop and the provider stream, buffering and
  retrying empty assistant responses before message-update events reach
  subscribers or a turn is committed; extensions cannot retract leaked
  attempt-one events or replace the committed turn.

### Expected merge conflict zones

- LOW: `packages/agent/src/stream-fn.ts` re-export line;
  `packages/agent/src/agent-loop.ts` at the recovery wrapper call site.

## 2026-07-30 - Bound empty Kimi assistant responses

### What changed and why

- Kimi-family provider streams that finish with `stop` but contain neither non-empty visible text nor a tool call
  are discarded before turn commitment and retried once with the same request.
- A successful second attempt is the only assistant turn committed and carries an
  `empty_assistant_response_recovery` diagnostic. A second empty response becomes a visible error instead of
  ending the session silently or looping indefinitely.
- Error, aborted, refusal, length, and tool-call turns keep their existing behavior. The stream gate buffers only
  Kimi responses before their first visible text/tool signal, avoiding reasoning-stream regressions for other
  model families.
- Coverage: agent-loop tests pin one-shot recovery, bounded failure, terminal-state preservation, and tool
  execution. The real CLI mock-loop scenario proves the user-visible recovery path.

## 2026-07-29 - Bounded provider stream start (streamStartTimeoutMs)

### What changed and why

- `agent-loop.ts` bounds the wait for the FIRST provider stream event with a new optional
  `AgentLoopConfig.streamStartTimeoutMs`. Providers emit their first event only once the HTTP
  response begins, so a dead upstream that accepts a request and never answers was previously
  bounded only by `timeoutMs` (the idle timeout, default 5 minutes): every attempt froze the
  session for 300s with zero events, zero usage, and nothing persisted. Observed in a donated
  5h session log where the same session hung deterministically on reopen while new sessions
  worked. After the first event arrives the idle bound governs as before.
- The failure message `Provider stream start timed out after <ms>ms (raise streamStartTimeoutMs — retry.provider.streamStartTimeoutMs in senpi settings; 0 disables)` deliberately contains
  "timed out" so the existing retryable-error classifier (`isRetryableErrorMessage`) retries
  it instead of dead-ending the session; the request-local abort controller tears the dead
  request down exactly like an idle timeout.
- `agent.ts` plumbs `streamStartTimeoutMs` through `AgentOptions`/`Agent` into the loop config.

### Files modified

- `agent-loop.ts`
- `agent.ts`
- `types.ts`
- `../test/agent-loop-stream-start-timeout.test.ts`

## 2026-07-29 - Continuation-scoped queue and timeout controls

### What changed and why

- `Agent.continue()` and `continueWithQueuedMessages()` accept continuation-only options that defer queued input from
  the first provider request and override both stream idle and stream-start bounds for that request without mutating
  the agent's configured defaults. Later requests in the same run restore the configured bounds; after the first
  retry event, the configured idle timeout also governs inter-event gaps so healthy silent reasoning is not capped.
- Queue-first recompaction recovery takes precedence over deferral: the selected queued message is the continuation
  input, while first-request timeout overrides still apply.
- The core run lifecycle intentionally parks queued steering and follow-up input after terminal error or abort
  responses until an external retry/compaction owner or a later admitted prompt consumes it. This stop-reason policy
  is distinct from `suppressQueuedMessageDrain()`, which transfers one active run's post-`agent_end` ownership.
- Coding-agent retries use these controls after a silent provider stream so a doomed retry cannot consume newly
  queued user input and a later ordinary provider request automatically returns to the configured timeout.

### Files modified

- `agent.ts`
- `types.ts`
- `agent-loop.ts`
- `../test/agent.test.ts`
- `../README.md`

### Why the extension system could not handle this

- Provider-request queue polling, event-reader timeout selection, and post-run native queue draining happen inside
  agent core before coding-agent extensions can safely claim or restore that work.

### Expected merge conflict zones on next upstream sync

- MEDIUM: `agent.ts` continuation APIs/config creation and active-run lifecycle queue draining.
- MEDIUM: `agent-loop.ts` provider-request timeout selection inside `runLoop()`.

## 2026-07-27 - End classifier-refused turns before tool execution

### What changed and why

- `assistant-terminal-state.ts` owns terminal assistant classification, including typed classifier refusals;
  `agent-loop.ts` now consults it before any partial tool calls are executed. Anthropic can emit a tool call and
  then finish the same stream with a refusal/sensitive stop; treating the message as ordinary `toolUse` previously
  ran the refused call and continued on the same model.
- The terminal `agent_end` lets the coding-agent retry/fallback controller immediately apply its configured pinned
  refusal fallback.

## 2026-07-23 - Session-owned post-agent_end queue drain suppression

### What changed and why

- `Agent` now exposes `suppressQueuedMessageDrain()` for the active run. It stops only the lifecycle-owned
  post-`agent_end` steering/follow-up drain, retaining both queues without aborting the run signal.
- `Agent` now exposes `continueWithQueuedMessages()` so compaction recovery can deliver retained steer/follow-up input
  when custom context leaves the transcript tail non-assistant.
- The coding-agent compaction admission gate uses this ownership transfer for required recovery. Real user aborts
  continue to abort the active signal and retain the normal terminal semantics.
- Scheduled continuation can revalidate a model changed by `session_compact`, recompact if required, and then deliver
  retained queues without inventing an empty continuation turn.

### Files modified

- `agent.ts`
- `../test/agent.test.ts`

### Why the extension system could not handle this

- Native queue draining and active-run signal ownership occur inside `Agent` after event subscribers return.

### Expected merge conflict zones on next upstream sync

- MEDIUM: `agent.ts` active-run lifecycle and post-`agent_end` queue draining.

## 2026-07-23 - uuidv7 concurrency refutation + immutable launch profile

### What changed and why

- `harness/session/uuid.ts`: the inlined UUIDv7 implementation uses a synchronous counter over module
  state. A concurrency refutation test (`test/uuid-concurrency.test.ts`) records that N interleaved
  async tasks calling `uuidv7()` produce unique, monotonic-per-timestamp ids — the synchronous counter
  makes uniqueness hold under interleaving (no `await` between timestamp read and counter increment).
  This is a recorded refutation WITH a test, not a bare assertion; it documents that the existing
  synchronous-counter design is correct under interleaving so future refactors do not "fix" a
  non-bug by adding an async lock that would change id ordering.
- `core/agent-session-runtime.ts` (`CreateAgentSessionRuntimeFactory`, `:35,74-242,411`): runtime
  construction now carries an immutable per-open launch profile
  `{ permissionPreset, creationModel, initialThinkingLevel, cwd }`. The profile is retained by
  `AgentSessionRuntime` and survives `new_session`/`switch_session`/reload unless the command
  explicitly changes it. This carries per-session `cwd`, permission-preset, model selection, and
  thinking level with identical semantics to today's spawn flags, without `main.ts` closing over
  process-level parse.

### Files modified

- `harness/session/uuid.ts` (no production change; refutation test only)
- `../test/uuid-concurrency.test.ts` (new)
- `core/agent-session-runtime.ts`

### Why the extension system could not handle this

- The UUIDv7 counter and the launch-profile retention live inside `pi-agent-core` before coding-agent
  extensions or mode renderers participate; the profile must be carried by the runtime the session
  registry constructs inside `runWithProviderScope`.

### Expected merge conflict zones on next upstream sync

- LOW: `harness/session/uuid.ts` (unchanged production code; test is fork-only).
- MEDIUM: `core/agent-session-runtime.ts` around `CreateAgentSessionRuntimeFactory` options.
## 2026-07-17 - Truncation-recovery flagged-call failure and proxy payload

### What changed and why

- A tool call that the text tool-call middleware could only partially recover now arrives at the
  agent loop carrying `incomplete: true`. Previously a truncated text-protocol call could be silently
  dropped, leaked as raw markup, or executed from stale arguments; the loop had no way to treat a
  partially recovered call as a failure and ask the model to retry.
- `prepareToolCall` now produces an immediate error outcome for any flagged call (an `isError` tool
  result carrying a retry diagnostic such as "Re-issue the tool call"), skipping
  validation/hooks/execution while preserving source-order event emission in the same scheduler. The
  existing native `length` stop rule is preserved for provider-native streams; only the text-middleware
  wrapper converts a terminal `length` to `toolUse` when tool-call activity was finalized.
- The flagged error result keeps the inner loop alive (`failToolCallsFromTruncatedMessage` already
  returns `{ terminate: false }`), so the loop streams another assistant turn and the model re-issues
  the truncated call — the retry contract.
- Flagged-call diagnostics always append `Re-issue the tool call with complete arguments.` to parser-provided error messages without duplicating a final period.
- `proxy.ts` `toolcall_end` wire event gains an optional full `toolCall` payload so a flagged call
  (which emits no argument deltas) can still be delivered to clients. The client prefers the payload
  and falls back to delta reconstruction; against an older server that omits it, the client degrades
  to the legacy delta-only path. The producing server is external; the in-repo deliverable is the
  wire type, the client merge, and the skew-degradation tests.

### Files modified

- `agent-loop.ts`
- `proxy.ts`
- `../test/agent-loop.test.ts`, `../test/proxy-events.test.ts`

### Why the extension system could not handle this

- Flagged-call routing into an immediate error outcome, the retry decision, and the proxy wire type
  all live inside `pi-agent-core` before coding-agent extensions or mode renderers participate.

### Expected merge conflict zones on next upstream sync

- MEDIUM: `agent-loop.ts` around `prepareToolCall` and `failToolCallsFromTruncatedMessage`.
- LOW: `proxy.ts` around the `toolcall_end` wire event and client reconstruction.

## 2026-07-20 - Terminating queue recovery survives compaction preparation

### What changed and why

- `agent-loop.ts` re-polls a terminating turn's drained steering or follow-up queue after next-turn preparation, restoring it on preparation failure or abort and continuing only with work that remains queued.
- This keeps queued recovery input owned by agent-core while coding-agent compaction settles, preventing a queued prompt from being dropped or dispatched from stale history.

### Files modified

- `packages/agent/src/agent-loop.ts`
- `packages/agent/test/agent.test.ts`

### Why the extension system could not handle this

- Queue draining, restoration, and next-turn preparation run inside the agent loop before coding-agent extensions can observe or safely requeue the consumed messages.

### Expected merge conflict zones on next upstream sync

- MEDIUM: `packages/agent/src/agent-loop.ts` around terminating tool batches, queue polling, and next-turn preparation.

## 2026-07-06 - Stream idle timeout aborts the dangling provider request

### What changed and why

- The idle-timeout reader rejected the turn but left the underlying provider request dangling:
  `iterator.return()` is a no-op on `EventStream`, so a silently dead connection (network drop + reconnect) kept its
  socket and stream alive forever.
- The agent loop now owns a per-request `AbortController`, propagates caller aborts into it through a single listener,
  and aborts it with `StreamIdleTimeoutError` when the reader times out, tearing the request down so auto-retry can
  recover the turn.

### Files modified

- `packages/agent/src/agent-loop.ts`
- `packages/agent/test/agent-loop.test.ts`

### Why the extension system could not handle this

- Stream lifetime and abort propagation live inside the agent loop's provider-request plumbing, upstream of any
  coding-agent extension hook.

### Expected merge conflict zones on next upstream sync

- MEDIUM: `packages/agent/src/agent-loop.ts` around provider stream creation, idle-timeout reading, and abort-signal
  wiring.

## 2026-07-02 - Upstream harness timeout and compaction serialization sync

### What changed and why

- Accepted upstream harness changes for rejecting invalid/non-positive Node timeouts and serializing split-turn compaction
  summary requests.
- This keeps the fork aligned with upstream runtime validation and prevents single-concurrency providers from receiving
  overlapping compaction-summary generations.

### Files modified

- `packages/agent/src/harness/compaction/compaction.ts`
- `packages/agent/src/harness/env/nodejs.ts`

### Why the extension system could not handle this

- Timeout validation and harness compaction scheduling happen inside shared agent-core helpers before coding-agent
  extensions or mode renderers participate.

### Expected merge conflict zones on next upstream sync

- LOW: `packages/agent/src/harness/env/nodejs.ts` around timeout parsing and validation.
- LOW: `packages/agent/src/harness/compaction/compaction.ts` around summary request scheduling.

## 2026-05-15 - Tool abort loop termination

### What changed and why

- Stopped the core agent loop immediately after a tool batch finishes under an aborted signal.
- This prevents a tool-level abort result from continuing into `prepareNextTurn`, steering queue polling, follow-up queue
  polling, or another provider request.
- This closes the remaining abort path not covered by terminal assistant stream event normalization.

### Files modified

- `packages/agent/src/agent-loop.ts`
- `packages/agent/test/agent-loop.test.ts`

### Why the extension system could not handle this

- The decision to poll queued steering after tool execution happens inside the core loop before extensions can safely
  restore UI/editor queue state.

### Expected merge conflict zones on next upstream sync

- `packages/agent/src/agent-loop.ts` after `turn_end` emission in `runLoop()`.

## 2026-05-15 - Upstream harness refactor sync preservation

### What changed and why

- Preserved the fork's ES2021 diagnostic compatibility while accepting upstream's result-based harness/environment refactor.
- Kept stream option patching on `Object.prototype.hasOwnProperty.call` instead of `Object.hasOwn`.
- Kept harness error `cause` capture without relying on two-argument `Error` construction.

### Files modified

- `packages/agent/src/harness/agent-harness.ts`
- `packages/agent/src/harness/types.ts`

### Why the extension system could not handle this

- These are exported harness primitives and internal option-merging helpers that are evaluated before coding-agent
  extensions can participate.

### Expected merge conflict zones on next upstream sync

- `packages/agent/src/harness/agent-harness.ts` around `applyStreamOptionsPatch()`.
- `packages/agent/src/harness/types.ts` around harness error constructors.

## 2026-05-15 - Compaction summary metadata

### What changed and why

- Added optional `details` metadata to the harness `CompactionSummaryMessage` type.
- This keeps the shared agent-core message augmentation compatible with coding-agent compaction summaries that carry
  provider-native compaction route details for TUI rendering and replay.

### Files modified

- `packages/agent/src/harness/messages.ts`

### Why the extension system could not handle this

- This is exported type metadata in the shared harness message model. Extensions can populate compaction details, but they
  cannot alter the core `CustomAgentMessages` declaration merge.

### Expected merge conflict zones on next upstream sync

- LOW: `packages/agent/src/harness/messages.ts` around `CompactionSummaryMessage`.

## 2026-05-12 - Abort terminal event normalization

### What changed and why

- Normalized terminal assistant stream messages in `agent-loop.ts` so the event-level `reason` is authoritative for
  `done`/`error` events.
- This prevents an abort event with a stale assistant `stopReason` from being treated as a normal stop and draining queued
  steering/follow-up messages after the user interrupted the run.

### Files modified

- `packages/agent/src/agent-loop.ts`
- `packages/agent/test/agent.test.ts`

### Why the extension system could not handle this

- The stale-stopReason decision happens inside the core agent loop before extensions see a completed turn.
- Extensions can observe abort events after the fact, but they cannot prevent the loop from deciding to continue into
  queued messages.

### Expected merge conflict zones on next upstream sync

- `packages/agent/src/agent-loop.ts` around terminal `done`/`error` stream handling.

## 2026-04-05 - Parallel tool completion emission

### What changed and why

- Updated `executeToolCallsParallel()` to finalize prepared tool calls concurrently after sequential preflight.
- This lets `tool_execution_end` and `toolResult` message events appear as soon as each tool finishes instead of waiting behind an earlier slow tool.
- The returned `toolResults` array still stays in assistant source order, which preserves next-turn context ordering and matches existing semantic expectations.

### Files modified

- `packages/agent/src/agent-loop.ts`
- `packages/agent/src/types.ts`
- `packages/agent/README.md`
- `packages/agent/test/agent-loop.test.ts`

### Why the extension system could not handle this

- The scheduling and final result collection logic lives in `@mariozechner/pi-agent-core`, specifically `executeToolCallsParallel()`.
- Coding-agent extensions can observe and mutate tool inputs/results, but they cannot replace the agent loop's internal await/collection strategy or `toolExecution` scheduling behavior.
- The existing builtin `parallel-tool-calls` extension only changes provider payloads (`parallel_tool_calls: true`) and does not control runtime result finalization.

### Expected merge conflict zones on next upstream sync

- `packages/agent/src/agent-loop.ts` around `executeToolCallsParallel()`
- `packages/agent/src/types.ts` tool execution mode docs
- `packages/agent/README.md` tool execution behavior description

## 2026-05-11 - Inline harness UUIDv7 generation

### What changed and why

- Replaced upstream harness imports of `uuid/v7` with a local UUIDv7 generator backed by Node's `crypto.randomBytes`.
- This keeps clean package-manager builds working without adding a new direct `uuid` dependency to `@earendil-works/pi-agent-core`.

### Files modified

- `packages/agent/src/harness/session/uuid.ts` (current location; the generator originally landed in the since-restructured session repo/storage files)

### Why the extension system could not handle this

- The failing imports live inside the agent harness session storage implementation and run before any coding-agent extension can intercept them.

### Expected merge conflict zones on next upstream sync

- `packages/agent/src/harness/session/uuid.ts`
- its importers `packages/agent/src/harness/session/{repo-utils,memory-storage,jsonl-storage}.ts` around session/entry id creation.

## 2026-05-11 - Harness ES2021 diagnostic compatibility

### What changed and why

- Replaced `ErrorOptions`/two-argument `Error` construction in `FileError` with an equivalent local `{ cause }`
  option stored on the class.
- Replaced `Object.hasOwn` with `Object.prototype.hasOwnProperty.call` in the stream option patch helper.
- This keeps the upstream harness behavior intact while avoiding diagnostics in environments that type-check the package with
  ES2021 library declarations.

### Files modified

- `packages/agent/src/harness/types.ts`
- `packages/agent/src/harness/agent-harness.ts`

### Why the extension system could not handle this

- These are type-level compatibility fixes in exported harness primitives and internal option-merging code that run before
  coding-agent extensions are involved.

### Expected merge conflict zones on next upstream sync

- `packages/agent/src/harness/types.ts` around `FileError` construction.
- `packages/agent/src/harness/agent-harness.ts` around `hasOwn()`.

## 2026-07-22 - Per-thinking-block stream timing

### What changed and why

- `agent-loop.ts` now stamps each streamed thinking block's `startedAt` and `endedAt` with best-effort receipt timestamps. Every thinking update is restamped because thinking projection middleware may replace the block object between events; terminal completion, error/abort, reader failure, and normal stream fallthrough all close unfinished blocks before emitting the final message.

### Files modified

- `packages/agent/src/agent-loop.ts`
- `packages/agent/test/agent-loop.test.ts`

### Why the extension system could not handle this

- The timestamps must be attached at the agent loop's provider-event choke point, before extensions receive message updates or terminal messages.

### Expected merge conflict zones on next upstream sync

- LOW: `packages/agent/src/agent-loop.ts` streaming event switch and terminal response paths.

## 2026-09-12 - Upstream sync (upstream/main@71dca871) integration repairs

### What changed

- `packages/agent/src/harness/compaction/branch-summarization.ts`: upstream body, but the summary text comes from the fork's `contentTextForSummary` (summary-safe content extraction) instead of `contentText`.
- `packages/agent/src/harness/compaction/compaction.ts`: upstream body plus the fork's `dropFailedAssistantTurns` accounting in `estimateContextTokens` (a counted set so failed turns are neither estimated nor used as the last usage anchor, indices still relative to the input array), the fork cut-point fallback to the last candidate when no cut point clears the budget, and `contentTextForSummary` at both summary sites.
- `packages/agent/src/harness/env/nodejs.ts`: upstream capture/spill rewrite plus the fork's shell hardening: `windowsTaskkillCandidates`/`killWindowsProcessTree` (synchronous `spawnSync` over every existing System32/Sysnative `taskkill.exe` before the PATH name, direct kill as last resort), promise-returning `onUpdate` observers tracked and awaited with a 5 s `NORMAL_CALLBACK_SETTLEMENT_TIMEOUT_MS` bound, and `callback_error` carrying the raw rejected value as `cause`.
- `packages/agent/src/harness/messages.ts`: `convertToLlm` ends with the fork's `dropFailedAssistantTurns` so failed provider turns never replay, and `CompactionSummaryMessage` keeps the fork `details?: unknown` field.
- `packages/agent/src/harness/runtime/drive/retry.ts`: `retryNotBefore` widens its policy `Pick` to include `random` so the fork's injectable jitter source reaches `retryDelayMs` from the runtime retry path (the fork jitters before the `maxAgentDelayMs` cap, D-M).
- `packages/agent/src/harness/tools/edit.ts`: upstream signature and mutation-queue plumbing plus the fork `postMutate` seam (`runPostMutate` inside the same queue slot, re-read on `fileMayHaveChanged`, diff and patch recomputed against the committed bytes, `rereadNote`, `appendPostMutateNote`).
- `packages/agent/src/harness/tools/write.ts`: same `postMutate` seam; the success text stays `Successfully wrote to <path>` with the hook note appended.
- `packages/agent/src/harness/types.ts`: `ShellExecOptions.onUpdate` returns `void | PromiseLike<void>` so awaited output callbacks survive; `FileError`/`ExecutionError`/`CompactionError` expose a `readonly cause?: unknown` and `ExecutionError` accepts a non-Error cause; `getOrUndefined` keeps the fork nullable-normalizing signature (no caller of upstream's Result-unwrapping overload on either side).
- `packages/agent/src/harness/utils/shell-output.ts`: `ShellCaptureOptions.onChunk` may return a promise and its settlement is returned to the environment so a rejection becomes `ExecutionError("callback_error")` instead of an unhandled rejection.
- `packages/agent/src/index.ts`: adds the fork export line for `EMPTY_TOOL_USE_DEMOTION_DIAGNOSTIC` and `ProviderRetryWatchdogAbortError` from `assistant-terminal-state.ts`.
- `packages/agent/src/types.ts`: keeps the fork loop surface: `thinkingSelection`, `abortServerSideFallback`, `cursorExecHandlers` (with the run-signal factory form), `streamStartTimeoutMs`/`initialRequestTimeoutMs`/`initialRequestStreamStartTimeoutMs`, `restorePendingMessages`, `removedToolHints`, `resolveUnknownToolCall`, wave-based parallel tool scheduling docs, `AgentToolResult.isError`, `reasoningBaseline` and the `@earendil-works/pi-agent-core` module-augmentation example.

### Why

- The fork's loop contract (failed-turn dropping, Astra prompt-cache prefix stability, Cursor exec channel, stream-start watchdogs, post-mutate hooks, hardened Windows process-tree kills, awaited output observers) has to survive upstream's runtime/session generation; these files are the living boundaries where that behavior is expressed.

### Why an extension could not handle it

- Context estimation, message projection, tool execution order, error `cause` typing and the harness's public option types are core wire and type contracts consumed by every lane; an extension cannot interpose on them.

### Expected merge conflict zones

- HIGH: `packages/agent/src/harness/env/nodejs.ts` capture pipeline and Windows kill path; `packages/agent/src/types.ts` `AgentLoopConfig`/`AgentTool` interfaces.
- MEDIUM: `estimateContextTokens`/`findCutPoint` in `compaction.ts`; `execute` bodies of `tools/edit.ts` and `tools/write.ts`; `ShellExecOptions` in `harness/types.ts`.
- LOW: `convertToLlm` tail in `harness/messages.ts`; `retryNotBefore` signature; the `assistant-terminal-state.ts` export line in `index.ts`.

## 2026-09-27 — Carry providerDiagnostic through the agent (#2197)

### What changed

- `packages/agent/src/agent.ts`: `AgentState` keeps `providerDiagnostic` next to `errorMessage`: `turn_end` sets it (revalidated with `sanitizeProviderDiagnostic`) whenever it sets `errorMessage`, and reset/run start clear it with `errorMessage`. `handleRunFailure` copies `readProviderDiagnostic(error)` onto the synthesized failure message when the run was not aborted.
- `packages/agent/src/types.ts`: `AgentState.providerDiagnostic?: ProviderDiagnostic`.
- Fork-only `src/assistant-terminal-state.ts`: `createTerminalFailureAssistantMessage` copies `readProviderDiagnostic(error)` for `reason: "error"`.

### Why

- Terminal failure messages are rebuilt field by field, so an adapter's diagnostic attached to a thrown provider error was lost before it reached SDK consumers; `AgentState` exposed only the string error.

### Why an extension could not handle it

- The terminal message literals and `AgentState` reducer are core agent-loop contracts; an extension only sees the rebuilt message.

### Expected merge conflict zones

- MEDIUM: `MutableAgentState`/`createMutableAgentState`, `handleRunFailure` and the `turn_end` case of `processEvents` in `agent.ts`.
- LOW: the `AgentState` interface tail in `types.ts`.

- Covered production paths: `packages/agent/src/agent.ts`, `packages/agent/src/types.ts`.

## 2026-10-02 - Harness tools kept after upstream moved them (upstream v1.0.0 sync)

### What changed

- `packages/agent/src/harness/tools/edit-diff.ts`
- `packages/agent/src/harness/tools/path-utils.ts`

Both files stay exactly as they were in the fork; upstream moved them into its durable package.

### Why

They belong to the fork-owned harness listed in `.github/agent/fork-owned-trees.txt`; the fork's edit and path handling depend on them.

### Why an extension could not handle it

The agent harness is package source, not an extension surface.

### Expected merge conflict zones

Upstream renames or deletes of these files; keep ours and port real fixes.

## 2026-10-02 - Mutation queue keys new files by their canonical parent (upstream v1.0.0 sync, port P-1)

### What changed

- `packages/agent/src/harness/tools/file-mutation-queue.ts`: when the target file does not exist yet, the queue key is its canonical parent joined with its name (recursively for new directories) instead of the uncanonicalized absolute path.

### Why

Upstream fixed the same defect in its durable copy of this queue: a write that creates a file through a symlinked directory and a mutation of the same file through its real directory got different keys and could interleave. The fork keeps its harness, so the fix is ported here; the fork's per-environment queue state is kept (upstream's process-wide `env.id` key needs an environment id the fork does not have).

### Why an extension could not handle it

Every built-in mutating tool goes through this queue inside the harness.

### Expected merge conflict zones

None from upstream (it no longer ships this file); future ports from `packages/durable/src/tools/file-mutation-queue.ts`.

## 2026-10-02 - Edit argument preparation no longer rewrites the provider call (upstream v1.0.0 sync, port P-3)

### What changed

- `packages/agent/src/harness/tools/edit.ts`: `prepareEditArguments` normalizes a copy of the arguments (edits sent as a JSON string, a single edit object, or a top-level oldText/newText pair) and returns array input unchanged so validation rejects it.

### Why

Upstream fixed the same defect in its durable copy: the fork assigned the normalized `edits` back into the provider's tool-call arguments, which rewrote the recorded assistant message and threw on frozen arguments. The fork keeps its harness, so the fix is ported here.

### Why an extension could not handle it

Argument preparation runs inside the harness before any tool hook sees the call.

### Expected merge conflict zones

None from upstream (it no longer ships this file); future ports from `packages/durable/src/tools/edit.ts`.
