## 2026-12-05 - The Claude Code child never inherits bare mode (senpi#5132)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/auth-environment.ts`: `withoutBareMode` drops `CLAUDE_CODE_SIMPLE` (case-insensitively) from an environment, and the same name joins the ambient strip set, so `stripAmbientAuthEnvironment` and `stripManagedAuthEnvironment` (every `claude auth *` spawn built by `buildClaudeCliEnvironment`, the ambient lane and every managed lane) lose it.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/auth-attempt.ts`: `createAttemptMessages` applies it to the final `options.env` of every turn, the one point the ambient, oauth-slots, config-dir and claude-cli lanes all pass through.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/availability.ts`: the ambient `claude auth status` probe's `stripAmbientAuthEnvironment(process.env)` now drops it too.

### Why

- With `CLAUDE_CODE_SIMPLE` set (Claude Code's `--bare` mode), Claude Code authenticates only with `ANTHROPIC_API_KEY` or an `apiKeyHelper` and never reads the OAuth login. A host or parent session in bare mode therefore made every subscription turn fail with `Not logged in` (reported as a rejected OAuth token), and made the ambient probe report the provider as unconfigured.

### Why an extension could not handle it

- The subprocess environment is built inside this builtin's auth lane and probe; no extension hook sees it.

### Expected merge conflict zones

- `auth-environment.ts`: the new helper above `AMBIENT_STRIPPED` and that set's first entry.
- `auth-attempt.ts`: the `CLAUDE_CODE_DISABLE_AUTO_MEMORY` line in `createAttemptMessages`.
- `availability.ts`: the default `spawnProbe` in `probeAmbientClaudeAuthStatus`.

## 2026-12-08 - Refuse adding an already-connected Claude account (senpi#3928)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-cli-auth-status.ts`: the profile keeps `orgId`.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/accounts.ts`: `ClaudeCliAccountProfile.orgId`.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-cli-login-slots.ts`: `connectedAs` finds another slot holding the same account (email, case-insensitive, in the same organization by `orgId`, else `orgName`).
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/oauth-login.ts`: the locked slot write throws the "already connected as" refusal; the guarded step rolls the sign-in back.

### Why

- The CLI sign-in completes against the browser's claude.ai session, so Add account commonly re-signs the existing account and stored a duplicate slot.

### Why an extension could not handle it

- This is the anthropic-subscription builtin's own login flow.

### Expected merge conflict zones

- LOW: the locked `credentials.modify` callback in `oauth-login.ts`; the profile fields in `claude-cli-auth-status.ts`.

## 2026-12-08 - The claude CLI credential read refuses a swapped-in FIFO instead of blocking (senpi#5768)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-cli-account-dir.ts`: `readClaudeCliLogin` opens `.credentials.json` with `O_NONBLOCK` beside `O_NOFOLLOW`, so a FIFO swapped in after the `lstat` is opened at once and refused by the post-open `isFile`/inode check. The open-and-verify step is the exported `readFileAsChecked(file, checked)`, so the regression test swaps the file between check and read without mocking `node:fs/promises`.

### Why

- Without `O_NONBLOCK`, opening a FIFO with no writer blocked forever, and the usage poller's single-flight guard then stopped every later poll in the process.

### Why an extension could not handle it

- The read is this builtin extension's own code.

### Expected merge conflict zones

- LOW: `readClaudeCliLogin`'s read step, now the `readFileAsChecked` call.

## 2026-12-07 - Expected-rebuild classification and turn cache cost on continuity observations (senpi#1976)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/continuity-turn-cost.ts` (new): `continuityTurnCost` reads the last SDK `result` of a turn into `cacheRead`, `cacheWrite`, `inputTokens`, `numTurns`; unreported fields stay absent.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-observability.ts`: `ContinuityObservation` gains those optional fields and `expectedRebuild`; `observeSessionSyncDecision` sets `expectedRebuild` for a flatten whose reason is `tainted_compaction`, `model_changed`, `branch_diverged`, `tainted_fork` or `cross_root_unsupported`; the staged `emit` merges a turn cost; the session.log line writes the new fields.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-turn-attempt.ts`: the retained-completion path emits the staged decision with `continuityTurnCost(turn.messages)`.

### Why

- Expected rebuilds read like defects, and proving a cold re-send needed correlating transcript timestamps with a separate usage dump.

### Why an extension could not handle it

- The observation is staged and emitted inside this builtin's resident turn attempt; no extension sees the retained attempt's SDK `result`.

### Expected merge conflict zones

- MEDIUM: `ContinuityObservation`, `observeSessionSyncDecision`'s flatten branch, `stageContinuityDecision` and `emitContinuityObservation`; the `staged.emit` line in `createSessionTurnAttempt`.

## 2026-12-05 - The ambient lane never hands Claude Code the host API key (senpi#1195)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/auth-environment.ts`: new `stripAmbientAuthEnvironment` drops `SENPI_*` and the host API and gateway auth (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `ANTHROPIC_CUSTOM_HEADERS`, the `CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR` key descriptor and the `CLAUDE_CODE_USE_GATEWAY` switch); `stripManagedAuthEnvironment` builds on it. Both strips and the request-token merge compare names upper-cased, since Windows environment names are case-insensitive and a spread of `process.env` no longer folds case.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/auth-lane.ts`: the ambient branch of `queryWithAuthLane` builds the SDK child environment with `stripAmbientAuthEnvironment`; `options.env` still layers last, so a models.json `baseUrl` (senpi#4765) still reaches Claude Code.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/availability.ts`: `probeAmbientClaudeAuthStatus` spawns `claude auth status` with the same environment.

### Why

- Claude Code prefers a host `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` over the claude.ai login, so a stale key in the host environment (one captured by a long-lived multi-session RPC host) billed the key on every ambient subscription turn and failed only with a credit message. A host gateway URL and its headers go with the credential: kept alone, the gateway would receive the claude.ai bearer. The probe shares the environment so a host key cannot read as a login.

### Why an extension could not handle it

- The child environment is assembled inside this builtin provider immediately before each SDK spawn; no hook sees it.

### Expected merge conflict zones

- LOW: the ambient branch at the top of `queryWithAuthLane` in `auth-lane.ts`, `stripManagedAuthEnvironment` in `auth-environment.ts`, and the probe spawn in `availability.ts`.

## 2026-11-10 - Account stickiness follow-ups (senpi#2987)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/failover.ts`: the in-place same-account retry for a transient failure now waits the server's `retry-after`/`retry-after-ms` hint when it is present and at most 30 seconds (`TRANSIENT_RETRY_AFTER_CAP_MS`); a longer hint falls back to the doubling backoff so a stalled turn fails and session-level retry takes over.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/stream.ts`: the direct `queryWithAuthLane` branch (non-main requests, and main turns with no resident session because `resumeMode` is `"off"` or there is no session id) now passes the session's `preferredAccount`, derived the same way as the resident path (`getSession(sessionId)?.accountName ?? getBinding(sessionId)?.accountName`), instead of letting a fresh HRW selection pick the winning account.
- `packages/coding-agent/test/suite/regressions/2891-anthropic-subscription-account-stickiness.test.ts`: `runTurn` failures now throw `FailedTurnError` carrying `attempts`/`sleeps`/`cause` instead of module-level `attemptLog`/`sleepLog` variables, and three tests cover the `retry-after` wait (seconds, milliseconds, over-cap fallback).
- `packages/coding-agent/test/suite/regressions/2987-anthropic-subscription-account-stickiness.test.ts` (new): regression tests prove through the real resident path with a two-account pool that the next turn prefers the live session's account, a restored binding's account after restart, and that aborting cuts a transient-retry wait short.

### Why

- senpi#2987 items 1–4: the transient retry ignored the server's `retry-after` and always waited the fixed doubling backoff; a summary request re-ran HRW selection and could land on a different account than the session's transcript lives under; test failure logs were module-level variables shared across turns.
- Item 5 (long sessions no longer split across accounts) is by design, observation only, and is not changed by this PR.

### Why an extension could not handle it

- The transient-retry wait and the non-main request's account selection live in this builtin provider's own failover and streaming machinery.

### Expected merge conflict zones

- LOW: the transient-retry branch in `runFailover` and the `queryWithAuthLane` call site in `stream.ts`.

## 2026-11-22 - Release finished child sessions' idle resident processes (senpi#5689)

### What changed

- A settled child identified by `spawnedBy` releases its resident process once its active turn is idle. Saving its binding preserves any pending model switch. Ordinary sessions and forks retain their normal idle TTL.
- `SENPI_CLAUDE_SDK_OAUTH_MAX_IDLE_SESSIONS` caps idle residents (default 8). The registry evicts least-recently-used idle entries without counting active turns.

### Why

- Finished task children previously kept their provider processes for the same 30-minute interval as interactive sessions.

### Why an extension could not handle it

- The builtin subscription provider owns the resident registry, its reaper, and the binding needed to resume a child.

### Expected merge conflict zones

- The registry's admission and settlement handlers share lifecycle state with the idle reaper and model switching.

## 2026-10-30 - Cold seed replays the history as native frames, flat fallback once (senpi#5098)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-stream.ts`: a resident cold seed (flatten/bootstrap, or a failed reattach) in `coldSeedReplay: "frames"` mode sizes the seed, writes it with `writeSeedTranscript` into the attempt lane's transcript root, then spawns the entry with `resume: <seed id>` and sends only the final user message (or `CONTINUE_TURN_INSTRUCTION` after trailing tool results). The seeded assistant uuids populate `assistantUuidByIndex`, keyed by sent user/tool-result count. The entry is created after the size check, so an over-budget seed spawns and writes nothing. `residentSessionMessages` re-runs the turn once with the flat replay when the frames seed is rejected before any visible output (`flatReplayReason: "frames_seed_rejected"`).
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/stream.ts`: the one-shot lane passes the same seed through `Options.sessionStore` + `resume`, with the same once-only flat fallback. Both lanes record a `claude_sdk_oauth_frames_seed_rejected` diagnostic. A resident lane in frames mode pins `CLAUDE_CODE_PROMPT_CACHE_TTL` like the one-shot lane.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/cold-seed-frames.ts` (new): `buildColdSeedFrames`, `framesApply`, `seedConfigDir`, `seedSessionStore`, `isFramesSeedRejection`, `withFlatFallbackOnce`.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/history-transcript.lazy.ts` (new): the lazy boundary for `history-transcript.ts`, which reaches pi-ai's Anthropic Messages conversion (about 20 ms at startup otherwise).
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/history-transcript.ts`: reaches `toAnthropicMessageParams` through a top-level dynamic import, so the bundler keeps pi-ai's Anthropic Messages module in its own `anthropic-messages-*.js` chunk with the `claudeCodeVersion` declaration a downstream installer rewrites; `isFramesSeedRejection` is module-private.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/cold-seed-images.ts`: `frameHistoryImages` applies the frame image policy: hash dedupe, a cut at 2x the target in target-sized steps (tool images first), and a 20 MiB byte cap in half-cap steps.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/settings.ts`: `coldSeedReplay` (`frames` default, `flat`) and `SENPI_CLAUDE_SDK_OAUTH_REPLAY`.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-observability.ts`: `replayMode` on flatten observations and in the log; reason `frames_seed_rejected`.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/prompt-cache-ttl.ts`: `pinnedPromptCacheTtl(env)`.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/sdk-boundary.ts`: re-exports the SDK `SessionStore` type.

### Why

- senpi#1977 and the image half of senpi#3231: the flattened envelope lost tool structure, never matched a native transcript (no cache reuse), and surfaced historical tool images as fresh user attachments. A probe against the pinned Claude Code binary showed that a seeded transcript plus `resume` replays the turns natively and in order.

### Why an extension could not handle it

- It is extension code; this entry records the behavior change for the extension's tracker.

### Expected merge conflict zones

- HIGH: `session-stream.ts` `createResidentAttempt` (entry creation moved after the size check) and `residentSessionMessages`; `stream.ts` `buildOptions` and the one-shot `queryWithAuthLane` call.
- LOW: the `ContinuityReason` union and `SANITIZED_REASONS` in `session-observability.ts`; the provider settings parsers in `settings.ts`.

## 2026-10-30 - Seeded Claude Code transcript builder, not wired yet (senpi#5091)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/history-transcript.ts` (new): `buildSeedTranscript` turns a senpi history (minus a final user message) into Claude Code transcript chain entries via `toAnthropicMessageParams`, with SDK tool names, deterministic content-chained uuids, `assistantUuidByIndex` keyed like the session binding, `payloadBytes`, and one optional tail `cache_control`. `writeSeedTranscript` writes them to `<config root>/projects/<project>/<session>.jsonl` (temporary file + rename, 0600); `claudeProjectDirName` mirrors the CLI's project-key rule including its long-path hash.
- `packages/coding-agent/test/anthropic-subscription-seed-transcript.test.ts` (new): writes a 3-turn history and reads it back with the SDK's `getSessionMessages`.

### Why

- Step 1 of the native-frame cold seed (senpi#1977, image half of #3231): a seeded transcript plus `resume` replays history natively, where the flattened `<conversation_history>` envelope loses tool structure, misses the cache and surfaces tool images as user attachments.

### Why an extension could not handle it

- It is extension code; this entry records the new module for the extension's tracker.

### Expected merge conflict zones

- NONE: new files only; no live path imports `history-transcript.ts` yet.

## 2026-10-30 - A failing turn moves to at most one cold seat (oh-my-openagent#10304, senpi#5013)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/cold-seat-budget.ts` (new): per-session memory of the one cold seat the current turn used, keyed by a digest of the turn's sent messages, expiring after 1 h and capped at 256 sessions; `ColdSeedLimitError` names the cache-holding account and the cold account. It includes their due-back time only when no account can serve the requested model now, so goal recovery immediately starts a new turn when an untried seat is eligible.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/failover.ts`: `runFailover` takes `warmAccount` and `turnKey`. With the warm seat in the pool and account fallback on: while the warm seat can serve, another attempt (a pin) spends nothing and a failure there falls through to it; once it cannot, the turn may use one cold seat (turn retries may run there again) and any other cold seat throws `ColdSeedLimitError` without dispatching. A cold seat's account-level failure is still blocked as before, then the turn stops instead of selecting another seat. Same-seat transient retries, the refused-1M retry and the superseded-token retry are unchanged. A served turn clears the record.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/auth-lane.ts`: passes `preferredAccount` as `warmAccount`, and `turnKey`.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-stream.ts`: computes `turnKey` from the turn's sent-message hashes.

### Why

- Prompt caches are per organization and every subscription seat is its own organization, so each move off the seat that served the session re-sends the whole conversation uncached. One failing turn walked every seat in the pool, and each of the session's turn retries moved to the same cold seat again (6 seat changes for one turn with the default 5 retries).

### Why an extension could not handle it

- Account selection and failover run inside this builtin provider's `runFailover`; no extension hook sits between attempts.

### Expected merge conflict zones

- LOW: `FailoverOptions`, the attempt-selection head of the `runFailover` loop and its post-failure `onFailover` branch in `failover.ts`; the `runFailover` options in `queryWithAuthLane` (`auth-lane.ts`); `residentAuthLaneMessages` in `session-stream.ts`.

## 2026-11-02 - One query, several Anthropic responses: the provider keeps its event protocol sequential

### What changed

- `stream-events.ts`: `applyStreamEvent` ends every block the SDK left open (`closeOpenBlocks`: a `content_block_stop` the provider synthesizes for each block whose `index` is still set, oldest first) before it starts a new block and before a later `message_start`. A later `message_start` (`startResponse`, counted by the new `SdkResponseTracker` in `StreamEventContext`) also appends a `claude_sdk_oauth_response_restart` diagnostic (`response`, `closedBlocks`, `previousStopReason`) and keeps the first response's id. Blocks keep appending by position, as before. Usage keeps main's per-request accounting (`updateUsage` scope `request-start` resets the counters, the SDK's terminal `result` restores the cumulative billing), so a restarted response neither overwrites nor double-counts the billed total.
- `stream.ts`: one `createSdkResponseTracker()` per query, passed in the event context. The terminal `result` usage is applied as before (the SDK's own total).
- `test/anthropic-subscription-output-limit-continuation.test.ts`: the real provider wrapped by the real `wrapStreamWithModelRecovery` against scripted SDK streams: a continuation after a cap stop between blocks, after a cap stop inside a block, a restart while the continuation's own block is open, a block re-emitted at the same index, and the usage split (the latest response as request context, the terminal result as billing).

### Why

Claude Code's output-limit recovery: when a response stops with `max_tokens` (its output cap, 64000 tokens in 2.1.296), the CLI appends its "Output token limit hit. Resume directly …" meta prompt and streams a second response inside the same query; a retried request restarts a response the same way. Every response numbers its blocks from zero and reports its usage from zero, and the restart can arrive while the earlier block is still open. The text-tool-call recovery middleware validates a strict sequential protocol on the provider's events (one open block, indices that only grow) and ends the turn with "Invalid assistant content event order" otherwise; the whole response, 64k tokens of reasoning on Claude Fable 5.1 at `xhigh`, was lost each time.

### Why an extension could not handle it

The builtin lane maps the SDK stream to pi-ai events; an extension sees only the mapped events, after the middleware has already refused them.

### Expected merge conflict zones

- `stream-events.ts`: `applyStreamEvent` (the `message_start` branch moved to `startResponse`), `StreamEventContext`.
- `stream.ts`: the `applyStreamEvent` call's context literal.

## 2026-12-06 - a lost owner refresh lock aborts the claude CLI refresh (senpi#8196)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-cli-owner-refresh.ts`: the refresh lock passes `onLost`. In `refreshOwnerLogin` a lost lock aborts the refresh in flight and throws `FileLockLostError`; a lock lost while the login is re-read stops the refresh before it starts (`assertHeld()`). `refreshWithin` throws at once on an already aborted signal. `awaitLoginRefresh` holds the lock with no work under it and passes a no-op `onLost`.

### Why

- senpi#8194 took the lock without `onLost`, so a holder whose lock was taken over kept refreshing beside the new holder and could send the owner's refresh token twice: the very race the lock exists to stop. The proper-lockfile reference guard rejected the call site on `main`.

### Why an extension could not handle it

- The refresh lock is internal to this builtin's auth lane; no extension hook runs while it is held.

### Expected merge conflict zones

- LOW: `acquireLoginRefreshLock` and `refreshOwnerLogin` in `claude-cli-owner-refresh.ts`.

## 2026-12-06 - a linked account's expired owner login is renewed by the claude CLI (senpi#8193)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/auth-lane.ts`: a linked `claude-cli` slot takes the owner's live token from `linkedOwnerAccessToken` instead of refusing a stale one. The non-linked `claude-cli` path waits out an in-flight refresh of its account dir before it spawns (lock retries wait through the boundary's `sleep`). `prepareClaudeCliSlot` returns its own `verifyInitialization` instead of a `linked` flag, and `claude_linked_sign_in_stale` is gone.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-cli-linked-login.ts` (new, the linked-login unit moved out of `auth-lane.ts`): reads the owner's login, file store first. A file that is there but unusable (a link, a malformed value) refuses as `claude_linked_sign_in_unreadable` and never falls back to the Keychain. Only a missing file consults the Keychain, under the owner's config dir as the owner's engine spells it, then under the resolved path (senpi#7968). A stale login in a real owner account dir is renewed by one claude CLI query run under the spelling the login was found under: no token injected, `persistSession: false` (`--no-session-persistence`), no setting sources, strict MCP config, no tools, one turn, leak-checked with `verifyClaudeCliInitialization`. A stale login with no owner account dir to renew it in refuses as `claude_sign_in_required`. A refresh past its deadline refuses with a reason naming the Keychain prompt (`claude_linked_sign_in_unreadable`), or `claude_sign_in_required` on the file store.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-cli-owner-refresh.ts` (new): `refreshOwnerLogin` (in-process `serializeByKey` plus a proper-lockfile at `<realpath(accountDir)>.refresh-lock`, then re-read, then refresh only when still stale) and `awaitLoginRefresh`. A refresh runs at most `OWNER_REFRESH_TIMEOUT_MS` (45 s): at the deadline its signal aborts, the lock is released even when the run ignores the abort, and `OwnerLoginRefreshTimeout` is thrown. A contender waits up to 60 s, longer than a refresh at its deadline.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/auth-lane-boundary.ts`: `readClaudeCliKeychain` and `ownerRefreshTimeoutMs` seams; `sleep` also paces refresh-lock retries.
- `packages/coding-agent/src/core/linked-sign-in.ts`: `linkedSignInOwner` names the owner's agent dir both as the link spells it and resolved, replacing `linkedSignInOwnerDir`.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-cli-account-dir.ts`: `readClaudeCliLogin` reports `token` / `missing` / `unreadable` / `stale` for the file store, and `parseClaudeCliLogin` is shared with the Keychain reader. `readClaudeCliAccessToken` keeps its contract. `isAccountDir` moved here.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-cli-keychain.ts`: parses through `parseClaudeCliLogin`; `ClaudeCliKeychainRead` aliases `ClaudeCliLoginRead`.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-cli-account-link.ts`: uses the shared `isAccountDir`.

### Why

- An expired access token is renewed only by the claude CLI exchanging the refresh token, and the linked branch never let that happen, so every linked turn failed until the owner ran a turn themselves. The CLI refreshes inside its own config dir under its own lock with a re-read (Claude Code 2.1.337), and `claude auth status` does not refresh. Running that CLI on the owner's store therefore rotates the pair where the owner's CLI reads it and forks nothing, while this engine still never performs a token exchange itself. The engine-side lock and re-read keep several engines from sending the same refresh token. `--no-session-persistence` and no setting sources keep the owner's transcripts, settings, hooks and MCP servers out of the refresh run.
- Claude Code names a config dir's Keychain item `Claude Code-credentials-<sha256(CLAUDE_CONFIG_DIR as spelled)[0:8]>` and never resolves links (2.1.337), while the owner's engine spells its config dir from the unresolved agent dir. Reading or refreshing under the resolved path would miss the owner's item whenever a component of that path is a link, or write a second one.
- A refresh blocked on a Keychain access prompt nobody answers held the refresh lock until the caller aborted, so every other turn on the account failed after 60 s as a busy store with no reason given. The deadline frees the lock and says why.

### Why an extension could not handle it

- The linked-slot credential choice happens inside this builtin's auth lane before the SDK child is spawned. No extension hook runs between reading the owner's login and spawning the turn.

### Expected merge conflict zones

- MEDIUM: `prepareClaudeCliSlot` and the `runAttempt` call site in `auth-lane.ts`.
- LOW: the `AuthLaneBoundary` fields in `auth-lane-boundary.ts`; `linkedSignInOwner` in `linked-sign-in.ts`.
- LOW: the file-store reader in `claude-cli-account-dir.ts`; the parse tail of `readClaudeCliKeychainToken`.

## 2026-12-06 - A mid-turn user message keeps its speaker in the resident delta (senpi#8184)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-sync.ts`: `buildDeltaPromptBlocks` puts a `User message:` header before each user message when the delta also holds a tool result. Deltas without tool output keep their bare shape.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/content-blocks.ts`: `neutralizeToolResultText` also marks any tool-output line that imitates that label, so tool output cannot pass as the user speaking.

### Why

- A message sent while a tool runs reached Claude Code in the same SDK user message as the tool result, separated only by a blank line, so the model read it as the end of the tool output and declined it as untrusted text.

### Why an extension could not handle it

- The delta serializer is this builtin's own wire boundary.

### Expected merge conflict zones

- LOW: the role branch inside `buildDeltaPromptBlocks`; the marker replacement in `neutralizeToolResultText`.

## 2026-12-05 - Suppress claude.ai account connectors by default and classify fixed-overhead / Prompt is too long overflows (senpi#8093)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/settings.ts`: added opt-in `anthropicSubscriptionProvider.claudeAiConnectors` setting, `SENPI_CLAUDE_SDK_OAUTH_CLAUDEAI_CONNECTORS` env override, and `resolveClaudeAiConnectorsEnabled` (default `false`).
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/query-environment.ts`, `options.ts`, `claude-cli-connection-test.ts`: added `claudeCodeInlineSettings` setting `disableClaudeAiConnectors: true` and set `ENABLE_CLAUDEAI_MCP_SERVERS="false"` by default (both omitted when `claudeAiConnectors` is explicitly `true`), and disabled connectors on the connection-test probe as well.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/cold-seed-budget.ts`, `session-stream.ts`, `stream.ts`: added `estimateFixedOverheadTokens`, `FixedOverheadOverflowError` (prefixed with `TURN_RETRY_SUPPRESSION_PREFIX`), and `fixedOverheadOverflow`, checked before resident and one-shot dispatches so fixed-overhead overflows fail fast with zero automatic retries and a stated cause.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/errors.ts`, `provider-diagnostic.ts`: added `"context_overflow"` to `SdkErrorKind` (matching `Prompt is too long`, `context_length_exceeded`, and fixed-overhead overflow before generic `invalid_request`) and mapped it to `{ category: "context_limit", code: "context_length_exceeded" }`.

### Why

- senpi#8071 / senpi#8072 (C9): blocks account-level `mcp__claude_ai_*` remote connector schema injection across `eval` host handoffs by default, counts tool schemas in fixed-overhead budgets, classifies `Prompt is too long` as context overflow, and stops futile automatic retries when fixed overhead exceeds the model window.

### Why an extension could not handle it

- This is the builtin `anthropic-subscription` provider extension owning Claude Agent SDK spawn options, pre-dispatch budgets, and error classification.

### Expected merge conflict zones

- LOW: `settings.ts`, `query-environment.ts`, `options.ts`, `cold-seed-budget.ts`, `session-stream.ts`, `stream.ts`, `errors.ts`, `provider-diagnostic.ts`.

## Opaque subscription skill locations retain the loaded copy (2026-11-22)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/options.ts` passes the session identity to skill-catalog extraction.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/skill-locations.ts` owns the extracted root-table and legacy-location rewrite. A same-file Claude path remains usable; a missing or different Claude path uses an opaque session location. XML entities are decoded before path matching and encoded for the catalog. Paths under the agent and project `skills/` folders are aliased, and so is the config dir itself when a skill file sits directly in `skills/` (`skills/foo.md`) and makes it the catalog root. Sibling folders (a bundled runtime's skills) keep their real path, so the model can read a skill's scripts and references. A query without a session id keeps the real paths instead of failing, since no read could resolve an alias.

### Why

- The old fallback exposed the literal agent directory. Unconditionally rewriting to the Claude directory instead would read a competing installation. The opaque location identifies the loaded file without relying on that link.

### Why an extension could not handle it

- This builtin owns the subscription prompt. An external extension cannot replace the path after this provider has extracted its skill catalog.

### Expected merge conflict zones

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/options.ts`: the skill append call.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/skill-locations.ts`: extracted from the former path helpers in options.ts.

## 2026-12-01 - A Claude policy refusal keeps its type (senpi#7989)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/refusal.ts`: `sdkRefusalOf` finds the `ClaudeSdkRefusalError` a stream failed with, also behind the account pool's `ClassifiedSdkError` wrapper.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/stream.ts`: a failed turn whose error is such a refusal carries `stopDetails: { type: "refusal", explanation }`.

### Why

- The refusal reached the session as plain error text, so it was taken for a hard error and moved the session to a fallback model (senpi#7989). With its type kept, the session ends the turn as a policy refusal.

### Why an extension could not handle it

- This is the extension's own stream boundary.

### Expected merge conflict zones

- LOW: `stream.ts` catch block next to the sign-in cause.

## 2026-11-30 - a linked macOS Claude sign-in is told truly: missing, unreadable or stale (senpi#7887)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-cli-keychain.ts`: the Keychain read checks the item without its secret first, then reads it; it answers `token`, `missing`, `unreadable` or `stale`.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/auth-lane.ts`: the linked branch answers `claude_linked_sign_in_missing`, `claude_linked_sign_in_unreadable` or `claude_linked_sign_in_stale`.

### Why

- A prompt nobody answered, a refusal or a missing item was reported as an expired sign-in.

### Why an extension could not handle it

- This is the builtin's own credential path.

### Expected merge conflict zones

- LOW: the linked branch of `prepareClaudeCliSlot` and the Keychain reader.

## 2026-11-22 - Share Claude pool refusal headings with fallback (senpi#4712)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/guidance.ts` and `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/stream-guidance.ts` share the fixed refusal heading and model-limit lead with the classifier. Rendered guidance is unchanged.

### Why

- The fallback engine needs the pool's summary and retry hint without interpreting account names as error codes.

### Why an extension could not handle it

- This builtin renders the guidance, but the core engine owns retry classification.

### Expected merge conflict zones

- LOW: the all-account refusal heading and model-limit lead.

## 2026-11-30 - a linked Claude CLI account reads the owner's token from the macOS Keychain (senpi#7837)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-cli-keychain.ts` (new): reads, read only, the Keychain item the claude CLI keeps for a config dir (`Claude Code-credentials-<sha256 prefix>`, account `$USER`), with a bounded `security` call; never off macOS.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/auth-lane.ts`: a linked claude-cli slot tries the owner account dir's file store, then its Keychain item.

### Why

- On macOS the claude CLI keeps its login in the Keychain, so a linked agent's Claude CLI account had no token there.

### Why an extension could not handle it

- The token source is part of this builtin's auth lane.

### Expected merge conflict zones

- LOW: the linked branch of `prepareClaudeCliSlot`.

## 2026-11-30 - a Claude CLI slot on a linked store runs on the owner's current token (senpi#7815)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/auth-lane.ts`: on a linked store `prepareClaudeCliSlot` reads the owner's access token read-only from the owner's account dir and passes it as `CLAUDE_CODE_OAUTH_TOKEN` with this agent dir's own `CLAUDE_CONFIG_DIR`; an expired or missing one answers `claude_sign_in_required`. Such a slot skips the inherited-credential check, and its account blocks are not persisted.

### Why

- On Linux the login lives in the owner's account dir; the engine looked in its own empty one, so a linked Claude subscription never worked.

### Why an extension could not handle it

- The slot's environment is prepared inside the auth lane right before the SDK spawn.

### Expected merge conflict zones

- MEDIUM: `prepareClaudeCliSlot` and the `runAttempt` closure in `auth-lane.ts`.

## 2026-11-29 - Under agentDirOnly a Claude-subscription launch never loads the user's Claude settings or the home AGENTS.md (senpi#7774)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-setting-sources.ts` (new): `claudeSettingSources` decides which of Claude Code's settings files a query loads. It is the rule `options.ts` and `claude-settings-env.ts` each spelled before, and it drops the `user` source under `contextFiles.agentDirOnly`.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/preset-append.ts` (new): the preset-append prompt helpers, moved unchanged out of `options.ts`, except that the AGENTS.md walk applies `instructionWalkStep`. It stops below the home directory under `agentDirOnly`, and after `stopAt`.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/options.ts`: `buildAnthropicSubscriptionQueryOptions` reads the instruction scope (`input.instructionScope`, else from the session's settings) and passes it to both.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/settings.ts`: `loadInstructionScopeFromDisk` reads the scope through the same cached settings manager as the provider settings.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-settings-env.ts`: uses `claudeSettingSources`.

### Why

- oh-my-openagent#15455: an engine confined to its agent directory must take no instruction, skill or setting from the user's home. The Claude Code child could still load the user's own Claude config (preset-append on the ambient lane, or an explicit list naming `user`). The preset-append prompt read the home directory's AGENTS.md.

### Why an extension could not handle it

- This is the provider extension itself; the launch options are built here.

### Expected merge conflict zones

- LOW: the import block and the `settingSources` / preset-append lines of `buildAnthropicSubscriptionQueryOptions` in `options.ts`; the tail of `settings.ts`.

## 2026-11-22 - Preserve the typed Claude sign-in error (senpi#5722)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/stream.ts` carries the account labels from `ClaudeSignInRequiredError` onto the failed message.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/account-context.ts` shares its operational account label filter with the stream.

### Why

- The adapter previously retained the guidance text but lost the distinction between sign-in and rejection.

### Why an extension could not handle it

- The built-in adapter is the last boundary with the local exception object.

### Expected merge conflict zones

- LOW: the stream error handler and account label helper.

## 2026-11-03 - Signed-in account dirs record their account (senpi#5594)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-cli-account-link.ts` (new): every read and write is asynchronous (`node:fs/promises`). `writeAccountLink` keeps `.senpi-account.json` inside each signed-in account dir (slot name, `signedInAt`, display name; no token, 0600); `renameAccountLink` rewrites the display name on a rename; `backfillAccountLinks` records existing signed-in accounts; `relinkAfterStaleWrite` runs only while a `legacy_sign_in_retired` slot is left and re-links unreferenced dirs (read in dir-id order; newest sign-in per name wins, ties by dir id; the record's display name wins over the stale slot's; a healthy slot keeps its dir; a missing account is appended), returning the same list when nothing changed so a second load writes nothing.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/oauth-login.ts`: login writes the record under the same lock that claims its slot, so it cannot overwrite a later rename of that slot. A failed record write keeps the sign-in; login reports the failure after the lock is released, and the next load backfills the record.

### Why

- auth.json alone cannot keep the slot-to-dir link while an older engine can overwrite the entry (senpi#5594).

### Why an extension could not handle it

- This is the extension's own login path.

### Expected merge conflict zones

- LOW: the claim step in `login()` of `oauth-login.ts`.

## 2026-11-19 - Claude Code receives senpi's MCP tool descriptions whole (senpi#7032)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/query-environment.ts`: `claudeCodeQueryEnvironment` adds `CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH=16384` unless the host environment (new `hostEnvironment` parameter, default `process.env`) already sets it, and always returns a record.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/options.ts`: `queryOptions.env` is always that record.

### Why

- senpi's tools reach Claude Code as the `custom-tools` MCP server, and Claude Code 2.1.321 keeps only the first 4096 chars of an MCP tool description (16384 when loaded through its tool search). The ~8.1k eval description lost its eval-only tool list, so the model never learned the thread tools existed (oh-my-openagent#14291). 16384 is Claude Code's own ceiling for a loaded tool; a user-set value still wins.

### Why an extension could not handle it

- The Claude Code child environment is built inside this builtin provider extension; no other extension sees it.

### Expected merge conflict zones

- LOW: the body of `claudeCodeQueryEnvironment` and the `queryOptions.env` line in `buildAnthropicSubscriptionQueryOptions`.

## 2026-11-15 - Re-check stale Claude rate-limit blocks once per person-started turn (senpi#6727)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/limit-recheck.ts`: derive a turn-local allowance from the session's admitted person-run identity. Every lookup checks that identity, so a fresh automated run cannot inherit an earlier person's set. Open only the selection view of rate-limit blocks lacking newer usage evidence; preserve model-specific blocks and retain the same attempt set across explicit retries.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/index.ts`, `stream.ts`, `session-stream.ts`, and `auth-lane.ts`: carry the allowance through main resident and one-shot requests; auxiliary requests and connection tests receive none.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/failover.ts`: use normal account selection first. Only an `AllAccountsBlockedError` on a person-started turn allows selection from the temporary re-check view, so a healthy account serves without probing stale-blocked siblings. Spend each account's allowance before attempting it. Half-open requests do not retry the same account. Success uses the existing timestamp-guarded block cleanup, while a spent account receives its fresh reset through normal persistence.

### Why

- A blocked CLI account cannot run Claude Code to renew its own expired token, so usage polling can remain unreadable until a stale reset expires. A person can now ask once without making automated turns probe a spent account.

### Why an extension could not handle it

- The policy lives in this builtin extension. Its private selection and failover boundary must retain the stored block while allowing one request; a separate extension cannot enforce that attempt budget.

### Expected merge conflict zones

- LOW: the input lifecycle wiring in `index.ts`, private allowance plumbing in `stream.ts`, `session-stream.ts`, and `auth-lane.ts`, and selection and same-account retry handling in `failover.ts`.

## 2026-11-15 - A locally refused account pool names its soonest retry to the session retry (senpi#6727)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/stream-guidance.ts`: `withAuthGuidance` ends a pool refusal (`AllAccountsBlockedError` with no limited model) with `(retry-after-ms: <ms>)` until `rateLimitedUntil`, the moment the pool recovers on its own. A failure that left no account to try (`ClassifiedSdkError.poolState`) ends with the same marker. A pool that waits on a re-login, billing or an unknown block gets none, as before. The limited-model refusal keeps its marker.
- `packages/coding-agent/test/suite/regressions/6727-pool-refusal-retry-waits-for-soonest.test.ts` (new).

### Why

- The session read the refusal as a 429 with no retry hint, so it retried at the backoff floor until its budget ran out (`Attempt 5/5`). Every retry was refused locally, and the turn could end seconds before a sibling account returned. With the marker the hint tiers apply: a soonest retry within `hintedWaitCapMs` is waited for in the turn, and one past `probeBackMaxMs` ends the turn at once, naming the wait.

### Why an extension could not handle it

- The refusal text is this extension's own wire output.

### Expected merge conflict zones

- LOW: the return statements of `withAuthGuidance` and `retryAfterMarker` in `stream-guidance.ts`.

## 2026-11-14 - Tool-result text never reaches Claude Code as a slash command (senpi#6667)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/content-blocks.ts`: new `neutralizeToolResultText(blocks, from)` prefixes every non-empty text block appended from `from` with `[tool output] `.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-sync.ts`: `buildDeltaPromptBlocks` applies it to each tool result's content.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/prompt-bridge.ts`: the cold-seed history replay applies it to each historical tool result's content.

### Why

- Claude Code reads a user text block that starts with `/` as one of its own slash commands, and tool output is untrusted text. The prefix is unconditional, so no leading character, visible or invisible, can make tool output read as a command (oh-my-openagent#13380).

### Why an extension could not handle it

- These builders are the anthropic-subscription bridge's own wire mapping; no extension hook runs between them and the Claude Code subprocess.

### Expected merge conflict zones

- LOW: the tool-result branches of `buildDeltaPromptBlocks` and of the cold-seed history loop in `prompt-bridge.ts`.

## 2026-11-12 - A pooled account whose limit was lifted early is selected again (senpi#6536)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/affinity.ts`: `isLimitLiftedEarly(account, now)` is true for a live `rate_limit` block when the account's usage in the subscription limit store, reported after `blockedAt`, shows capacity. `clearExpiredBlocks` removes such a block, so `selectAccount` and `runFailover` use the account again.

### Why

- A confirmed usage limit stores `blockedUntil` at the reset the limit stated. A limit the provider lifted earlier left every account blocked until that time, and the pool refused with `AllAccountsBlockedError` while the account's usage read 0%.

### Why an extension could not handle it

- Account selection is this extension's own code.

### Expected merge conflict zones

- LOW: `clearExpiredBlocks` and the block helpers above it in `affinity.ts`.

## 2026-11-11 - A live model switch no longer holds set_model (senpi#6411)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-entry-annotations.ts`: `switchEntryModel` is synchronous. It starts `query.setModel` without awaiting it and chains it on `entry.pendingModelSwitch`, so switches apply in order and the last one wins. The chain (`pendingModelSwitch.done`) never rejects and carries the model it selects (`pendingModelSwitch.modelId`); `modelId` moves only when Claude Code confirms, so a failed switch leaves the last confirmed model. A failure on the live process is written to session.log as `claude_sdk_oauth_model_switch_failed`.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-registry.ts`: the entry carries the optional `pendingModelSwitch`; `switchSessionModel` is synchronous.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-registry-wiring.ts`: the `model_select` handler no longer awaits the switch; `keepBindingThenClose` moved to `session-reattach.ts`.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-reattach.ts`: `keepBindingThenClose` records a switch still waiting for confirmation on the model it selects, so a close in that window (a thinking-level change, a provider excursion, the wait bound below) resumes on the selected model instead of flattening on `model_changed`.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-turn-attempt.ts`: `waitForModelSwitch` waits for the pending switch, bounded by `SESSION_TURN_ADMISSION_WAIT_MS` and abortable like `waitForActiveTurn`. A switch not confirmed in time retires the process through `keepBindingThenClose` (`model_switch_timeout`, logged as `claude_sdk_oauth_model_switch_timeout`), so the turn reattaches on the selected model.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-stream.ts`: `createResidentAttempt` waits for the pending switch after the previous turn's bookkeeping and before reading continuity. A confirmed switch continues as a delta on the same process; a failed one meets `model_changed` and reattaches the same lineage on a fresh process with the selected model, keeping the binding.

### Why

- Claude Code confirms the model with the API on every `setModel` (80-280 ms, 15 s when unreachable). The awaited `model_select` emit put that round trip inside the `set_model` RPC answer, the slowest interactive step left in the remote desktop budget (senpi#6411).

### Why an extension could not handle it

- The resident session registry, its `model_select` wiring, and turn admission all belong to this builtin provider. No hook runs between `model_select` and the provider's turn admission.

### Expected merge conflict zones

- LOW: `switchEntryModel` in `session-entry-annotations.ts`, `keepBindingThenClose` in `session-reattach.ts`, the `model_select` handler in `session-registry-wiring.ts`, the admission block at the head of `createResidentAttempt` in `session-stream.ts`, and the `AnthropicSubscriptionSessionEntry` interface tail in `session-registry.ts`.

## 2026-11-11 — Claude test failures keep provider diagnostics and credential ownership

### What changed
- `claude-cli-connection-test.ts` keeps the redacted original error and HTTP status, capped at `STORED_CHECK_MESSAGE_MAX_CHARS` after redaction without splitting a surrogate pair. A deadline or caller cancel that fired first still reports `timeout` / `cancelled`.
- `errors.ts` exposes the provider-error text extraction and makes it total for null-prototype objects and Errors whose `message` is not a string.
- `claude-cli-login-slots.ts`, `oauth-login.ts` and `claude-cli-account-test.ts` bind automatic and manual results to the tested CLI directory, and login progress includes the redacted provider response.
- `accounts.ts` adds the optional `message` / `status` check fields.

### Why
- A bare classification such as `other` cannot explain a failure, and a result for a previous credential must not overwrite a fresh sign-in.

### Why an extension could not handle it
- The built-in subscription lane owns the SDK errors, the credential-directory identity and the login transaction.

### Expected merge conflict zones
- The connection-test result and catch paths, and the automatic and manual check updates. Keep classification codes, redaction and the directory comparison.

## 2026-11-11 — Revert the Claude connection-test diagnostics from #6380

### What changed
- `accounts.ts`, `errors.ts`, `claude-cli-connection-test.ts`, `claude-cli-login-slots.ts`, `oauth-login.ts` and `claude-cli-account-test.ts` under `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/` are back to their state before #6380, with the tests #6380 added.

### Why
- #6380 is reverted as one unit so main is green. Its diagnostics and credential-directory binding come back in the re-land.

### Why an extension could not handle it
- This is a revert of the built-in subscription lane. No extension is involved.

### Expected merge conflict zones
- The connection-test result and catch paths, when #6380 is re-landed.

## 2026-11-11 — Claude test failures preserve provider diagnostics and credential ownership

### What changed
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/accounts.ts` adds optional check diagnostics and excludes migrated legacy default placeholders from stored subscription listings.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/errors.ts` exposes the existing provider-error text extraction and makes it total: a null-prototype object or an Error with a non-string `message` no longer throws out of the classifiers.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-cli-connection-test.ts` redacts and retains original errors and HTTP status (the stored message capped at `STORED_CHECK_MESSAGE_MAX_CHARS` after redaction), including readable timeout and missing-result explanations; a deadline or caller cancel that fired before the SDK's own error still reports `timeout` / `cancelled`, as before.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-cli-login-slots.ts`, `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/oauth-login.ts`, and `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-cli-account-test.ts` bind automatic and manual results to the tested CLI directory; login progress includes the redacted provider response.
- Regression tests cover bare API keys, OAuth access/refresh tokens, Bearer JWTs, and structured refresh tokens in thrown and result errors without printing credential values. Late results timestamped after a replacement sign-in are rejected by directory identity; results for the unchanged directory are still stored.
- The commit-before-test login fixture inspects the actual stored account instead of importing a nonexistent normalizer.

### Why
- A classification such as `other` cannot explain a failure. A result for a previous credential must not overwrite a fresh sign-in. Login still awaits durable credential commit before testing.

### Why an extension could not handle it
- The built-in subscription lane owns SDK errors, credential-directory identity, and the login transaction. A UI extension cannot restore information after that lane discards it.

### Expected merge conflict zones
- Check metadata, the connection-test result/catch paths, and automatic/manual check updates. Preserve stable classification codes, secret redaction, and credential-directory comparisons.

## 2026-11-10 - The one-shot cache pin reads the lifetime from loaded settings files (senpi#2988)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-settings-env.ts`: new `resolveClaudeSettingsEnv` reads the effective `env` block through the SDK's own `resolveSettings` merge engine, for exactly the sources the attempt loads; `resolveQuerySettingsEnv` picks those sources (an explicit `settingSources` list, or user/project in preset-append ambient mode) and resolves to nothing otherwise. A merge failure returns undefined instead of failing the turn.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/prompt-cache-ttl.ts`: `pinOneShotPromptCacheTtl` takes the settings env as a fourth input. Precedence is settings env, then explicit env, then the lane default — Claude Code writes each settings source's env over the process env, and launch-env keys are only protected when the session is host-orchestrated, so a settings `FORCE_PROMPT_CACHING_5M` / `CLAUDE_CODE_PROMPT_CACHE_TTL` beats both the process env and `options.env` as well as the managed lanes' 1h assumption, and an ambient lane pins a settings lifetime instead of adding no breakpoint.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/stream.ts`: resolves the settings env once per stream and passes it to the pin only for attempts whose `settingSources` are non-empty.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/sdk-boundary.lazy.ts`: the lazy SDK module also loads `resolveSettings`.

### Why

- The pin only saw process env and query-options env, so a lifetime set in a loaded settings file was invisible: on a managed lane the pin defaulted to 1h while Claude Code used the settings 5m, and the 1h breakpoint could then be rejected by the Messages API — the exact failure senpi#2982 fixed for explicit env.

### Why an extension could not handle it

- This builtin owns the one-shot prompt rebuild, the cache breakpoint, and the SDK boundary the settings merge comes through.

### Expected merge conflict zones

- LOW: `prompt-cache-ttl.ts` (the pin signature) and `stream.ts` (only the pin call site); `claude-settings-env.ts` is new, and `sdk-boundary.lazy.ts` only gains one picked member.

## 2026-11-10 - Claude Code refuses a request only past the window senpi compacts against (senpi#6303)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/context-window.ts`: new exported `claudeCodeMaxContextTokens(window, outputTokens = cap)`, built on the module-local `CLAUDE_CODE_OUTPUT_RESERVE_CAP` (20k) and `CLAUDE_CODE_BLOCKING_BUFFER` (3k), which returns `window + min(outputTokens, 20k) + 3k`.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/query-environment.ts`: while senpi owns compaction, `CLAUDE_CODE_MAX_CONTEXT_TOKENS` is `claudeCodeMaxContextTokens(plannedContextWindow(model))` instead of the bare planned window.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/auth-lane.ts`: the one-shot 200k retry after a refused `[1m]` request passes `claudeCodeMaxContextTokens(200k, outputReserveTokens)`, the output budget it already sends as `CLAUDE_CODE_MAX_OUTPUT_TOKENS`.

### Why

- With `DISABLE_COMPACT` set, Claude Code takes `CLAUDE_CODE_MAX_CONTEXT_TOKENS` as the model's window, but it refuses a request on its own, with a synthetic `Prompt is too long` (`invalid_request`) and no API call, once the conversation passes that window minus its output reserve (the request's output budget, capped at 20k) minus a 3k buffer (`But()` and `Woo` in Claude Code 2.1.321). Handing it the bare planned window put that point 23k below the window senpi compacts against: senpi's hard valve on a 200k window is 200k minus a 16,384 reserve (183,616), and Claude Code refused from 177k. Every turn in between failed in about 30 ms, and the recovery compaction's summarization request, which carries the same history through the same lane, failed the same way. A session on a 200k row (`claude-haiku-4-5`, `claude-opus-4-5`, a legacy id after a 1M refusal, or a models.json row declaring 200k) looped between "Context overflow detected, compacting" and `Prompt is too long`. Windows of 575k and up were not hit only because the scaled reserve (4% of the window, capped at 49,152) already exceeds 23k.
- senpi keeps its own output reserve below the window, so Claude Code's second reserve only moved its refusal point inside senpi's plan. The variable now carries the window plus Claude Code's reserve, and Claude Code's refusal point is the window itself. For the main path the cap is added whatever the model's output budget: Claude Code reserves its own default there, which is at least 20k for every Claude model, and a larger addition only lets a request reach the API's own window check, whose `prompt is too long: N tokens > M maximum` senpi's overflow recovery already parses.
- The value is part of the resident-process fingerprint (`session-sync.ts`), so a resident Claude Code process restarts once at the new value.

### Why an extension could not handle it

- This builtin owns the Claude Code subprocess environment and the 200k retry.

### Expected merge conflict zones

- LOW: `context-window.ts` (new constants and helper after `CLAUDE_CODE_DEFAULT_CONTEXT_WINDOW`), the `CLAUDE_CODE_MAX_CONTEXT_TOKENS` line in `query-environment.ts`, and the `standardWindow` env block in `auth-lane.ts`. Tests that pin the variable (`3801-*`, `4065-*`, `anthropic-subscription-options`, `prompt-presets-claude-fable-5-5`) now compute it through `claudeCodeMaxContextTokens`.

## 2026-11-10 - Floor table no longer reads the Fable 5.5 launch block (senpi#3893)

### What changed

- `executable-model-support.ts`: `OBSERVED_CLAUDE_CODE_MODEL_FLOORS` drops the launch-gated spread. No floor is recorded for `claude-fable-5-2` because none has been observed. A comment names the line to add when the API rejects an older Claude Code for it.

### Why

- The table is append-only from observed rejections; the provisional launch id is retired.

### Why an extension could not handle it

- The table lives in this builtin.

### Expected merge conflict zones

- LOW: the `OBSERVED_CLAUDE_CODE_MODEL_FLOORS` literal.

## 2026-11-09 - An aborted turn releases the anthropic-subscription pump at once (senpi#2974)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-turn-attempt.ts`: `createSessionTurnAttempt` passes an abort-aware `writable()` to the pump: the wait races the queue's `writable()` against a promise that resolves when the turn's abort signal fires. An abort while the consumer is stalled releases the pump immediately, so the terminal result is read and the interrupt receipt decides keep-or-close instead of the 1 s abort grace timer firing first and closing the session as `abort_uncertain`. The grace timer stays as the backstop for an interrupt that never delivers a terminal result.

### Why

- #2973 made the session stream apply backpressure: the pump awaits the turn's `writable()` before reading the next SDK message. When a turn was aborted while its consumer was not reading, the pump waited on a full queue; if that lasted longer than `SESSION_TURN_ABORT_GRACE_MS` (1 s), the grace timer settled the turn as `abort_uncertain` and closed the session, instead of taking the interrupted-and-kept path the interrupt receipt (`still_queued: []`) entitled it to (senpi#2974).

### Why an extension could not handle it

- The pump's backpressure wait and the turn's abort wiring both live in this builtin's session turn path; no extension API exposes the pump's `writable()` wait or the abort signal it must race against.

### Expected merge conflict zones

- LOW: the `writable` closure in `createSessionTurnAttempt` only; no other caller of `submitSessionTurn` passes a `writable`.

## 2026-11-09 - `/claude-account` lists one readable block per account (senpi#6288)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/account-list.ts` (new): `formatClaudeAccountList` maps each slot to a list entry: label, tags (pin with its source, `next turn` for the affinity pick, `from environment`), status rows (account block, login-expired guidance, per-model blocks) and the account's limit readings.
- `packages/coding-agent/src/core/extensions/builtin/account-list-view.ts` (new): provider-neutral plain-text renderer. One header line per account, aligned `label  value` rows, relative times with a short local clock (`formatWhen`), and list wording for account blocks (`describeBlockStatus`).
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/account-command.ts`: `showAccounts` still resolves pin and affinity pick, then notifies `formatClaudeAccountList`; the `|`-row and status helpers moved out.
- `packages/coding-agent/src/core/subscription-limits/limit-summary.ts`: the reading-age helper is exported as `readingAge`; `describeAccountLimits` output is unchanged.
- `packages/coding-agent/src/core/credential-pool/model-scope.ts`: `describeModelBlocks` (UTC ISO wording) is removed; `/claude-account` was its only caller.

### Why

- The old list put every account on one `|`-joined row, packed all limit windows into one line that repeated a full date with year and time zone per window, printed per-model blocks as UTC ISO, and wrapped to column 1 at 80 and 120 columns (senpi#6288, first item of senpi#5100).

### Why an extension could not handle it

- This is the builtin extension's own command output; no core path changes.

### Expected merge conflict zones

- LOW: `showAccounts` in `account-command.ts` and its import block; the `/claude-account` cases of `regressions/4092-account-list-block-reason`, `regressions/5350-login-expired-recovery` and `regressions/omo-9234-account-list-limits`.

## 2026-11-06 - A stored Claude account with no name is a sign-in state, not a crypto TypeError (oh-my-openagent#12228)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/accounts.ts`: `isListedStoredSlot(slot)` also requires a non-empty string `name`, so the one listing rule shared by the lane, the RPC account list and the configured check never hands out an account it cannot name. New `unusableStoredSlotCount(credential)` counts the stored entries that rule drops.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/auth-lane.ts`: `managedPool` refuses with `claude_account_unusable: a stored Claude account has no name, so no turn can use it; run /login anthropic-subscription to add a named account` when the lane defaulted to ambient only because every stored claude-cli account was unusable, instead of spawning the SDK against host credentials. A lane the user set to `ambient` explicitly (settings or `SENPI_CLAUDE_SDK_OAUTH_TOKEN_INJECTION`) is never refused.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/seat-digest.ts`: `seatDigest(accountName)` refuses a value that is not a non-empty string with that same named error rather than passing it to `createHmac(...).update(...)`.

### Why

- `auth.json` is read as JSON and cast, so a stored account entry with no `name` reached the lane as `accountName: undefined`, and the seat digest runs for every resident attempt: `createHmac(...).update(undefined)` threw `The "data" argument must be of type string or an instance of Buffer, TypedArray, or DataView. Received undefined` before any model call, on the main turn and on session-title generation alike, and model fallback repeated it at the same line on the next model. Signing in again could not clear it because the nameless entry stayed in the file and kept being selected (oh-my-openagent#12228).

### Why an extension could not handle it

- This builtin owns the managed account pool, its listing rule and the seat digest that identifies a seat in logs.

### Expected merge conflict zones

- LOW: `accounts.ts` (`isListedStoredSlot` and the new counter) and `seat-digest.ts`; `auth-lane.ts` only in the `managedPool` body, beside the ambient resolution.

## 2026-11-06 - An unusable Claude account dir id is a sign-in state, not a turn failure (oh-my-openagent#12228)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/sign-in-again.ts`: new `isServableAccountSlot(slot)` - a stored CLI slot is servable only when no sign-in is required and its account dir id parses. `signInRequiredAccounts` now also reports a CLI slot whose `dirId` is unusable, as `login_expired`.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/auth-lane.ts`: the pre-failover filter drops every unservable slot through that predicate instead of only the `signInRequired` ones, so a pool that still has a readable account serves the turn and a pool with none fails with the sign-in prompt naming the unusable account.

### Why

- `accountDirFor` refuses an id of any other shape with `Invalid Claude account dir id`, and the lane selected such a slot first: the whole turn failed before the first model call, the error named no remedy, and model fallback repeated it on a sibling model (oh-my-openagent#12228). A stored slot with no usable dir holds no login this engine can read, which is what the sign-in prompt exists for.

### Why an extension could not handle it

- This builtin owns the managed account pool and its pre-failover selection filter.

### Expected merge conflict zones

- LOW: `sign-in-again.ts` (the predicate and `signInRequiredAccounts`) and the sign-in filter in `auth-lane.ts`.

## 2026-11-06 - A rendered skill path names the copy the runtime loaded

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/options.ts`: `claudeSkillsPath` returns the Claude-form path only when it resolves to the same file as the skill path the runtime loaded (`realpathSync` on both sides, `~` expanded against home); otherwise the loaded absolute path is rendered unchanged.

### Why

- The rewrite was unconditional. Where `~/.claude/skills` is a symlink farm into a different install, the prompt named a skill file that install does not ship, so the model read another version's text or fell back to a same-named `SKILL.md` in the project.

### Why an extension could not handle it

- This file is the extension; the rewrite is part of its `preset-append` assembly.

### Expected merge conflict zones

- None upstream: the directory is fork-only. Inside the fork, `claudeSkillsPath` and its two call sites in `rewriteSkillsLocations`.

## 2026-11-01 - A signed-out Claude CLI login needs sign-in again and heals itself (part of senpi#5350)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/accounts.ts`: `ClaudeCliAccountSlot.signInRequired` gains `"login_expired"`.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/auth-block-recovery.ts`: the recovery callback is now `claudeCliStatus`, which returns the `claude auth status` state instead of a boolean. A due `auth_error` re-probe that reports `signed_out` marks the slot `login_expired` and keeps the `auth_error` block (`blockedUntil = now + AUTH_BLOCK_REPROBE_MS`), so the same local probe keeps running. A due `login_expired` slot is probed too, and `signed_in` drops the flag and the block. `unreadable`, `rejected` (including a spawn timeout) and a thrown probe keep today's 15-min re-block. The first transition each way logs `claude_cli_login_expired` / `claude_cli_login_restored` with `{accountName}` only, after the store write lands.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/errors.ts`: a turn result reading `OAuth session expired and could not be refreshed` (Claude Code's refused refresh: `subtype: success`, `is_error`, no HTTP status, `terminal_reason: api_error`) classifies as `auth_error` with `signInRequired: "login_expired"`.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/failover.ts`: `blockedAccount` and `persistBlock` carry that `signInRequired` onto a claude CLI slot, so a refused refresh marks the account `login_expired` at once and a sibling serves the turn. `claude auth status` still reports signed in at that point, so the 15-minute probe can clear the mark again; that residual is tracked on senpi#5350.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/accounts.ts`: `isForeignAuthBlock` never treats a `login_expired` block as another engine's (senpi#5623), since only this engine sets that mark.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/auth-lane.ts`: passes the status state through, and builds the sign-in-required turn error from each account's reason.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/sign-in-again.ts`: all sign-in-required prompts share the prefix `Claude sign-in `, which `isSignInAgainError` keys on. The retired-sign-in text is unchanged. A new `login_expired` text reads `Claude sign-in expired. Sign in again with Claude to keep using: <names>. Run /login anthropic-subscription.` `ClaudeSignInRequiredError` takes names (retired sign-in) or `{name, reason}` entries. `signInRequiredNames` is replaced by `signInRequiredAccounts`.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/account-command.ts`: `/claude-account list` shows `sign-in expired - run /login anthropic-subscription` for a `login_expired` account, in place of the timed-block text.

### Why

- Since senpi#4436 the bundled Claude CLI owns the login. A refused grant makes the CLI blank its store, so `claude auth status` reports `signed_out`. Until now the account was re-blocked every 15 minutes forever and never shown as needing `/login`. Only the literal `signed_out` marks it. Because the cadence probe keeps running, a false `signed_out` (a locked keychain) heals at the next `signed_in` probe, and a still-valid login is never locked out. `/claude-account unblock` does not clear the flag, because `unblockProviderAccount` keeps `auth_error` blocks.

### Why an extension could not handle it

- This builtin owns the managed account pool, its auth-block re-probe and its turn errors.

### Expected merge conflict zones

- LOW: fork-only files; `probeClaudeCliSlot` / `isClaudeCliProbeDue` in `auth-block-recovery.ts`, the `recoverAuthBlockedSlots` call and the sign-in filter in `auth-lane.ts`, `slotStatus` in `account-command.ts`.

## 2026-11-03 - Read a claude CLI account's access token for the usage poll (senpi#5627)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-cli-account-dir.ts`: new `readClaudeCliAccessToken(accountDir, now)` reads `claudeAiOauth.accessToken` from the account dir's `.credentials.json`. It `lstat`s the dir and the file and follows no link, the same rule as `removeAccountDir`; it returns undefined for a missing, unreadable, malformed or expired credential and never refreshes or writes.

### Why

- The usage poll needs the claude CLI account's token to read its limits (senpi#5627); the account dir module owns where that token lives.

### Why an extension could not handle it

- The account dir layout and its credential file are internal to this provider extension.

### Expected merge conflict zones

- LOW: the new function between `accountDirFor` and `claudeCliSharedRoot`, and the `node:fs/promises` import line.

## 2026-10-30 - Honor Claude account strategy (senpi#5068)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/settings.ts`: load and validate `anthropicSubscriptionProvider.accountStrategy` with project-over-global precedence.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/affinity.ts`: use shared strategy ordering and remember round-robin choices, preserving pins, resident preference, disabled fallback, and headroom selection.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/auth-lane.ts`: forward the configured strategy into request selection.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/account-command.ts`: show the strategy's account choice in account listings.

### Why

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/affinity.ts` owns account selection independently of the generic pool, so it must honor the same distribution choices.

### Why an extension could not handle it

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/affinity.ts` is already the builtin provider's selection owner.

### Expected merge conflict zones

- LOW: selection branches in `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/affinity.ts`, provider settings parsing, and selector options in the auth lane and account command.

## 2026-10-30 - Apply headroom preference to Claude accounts (senpi#5053)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/affinity.ts`: use the shared preference after excluding blocked accounts, preserving pins and resident-account affinity.

### Why

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/affinity.ts` ignored the reported allowance when selecting the next account.

### Why an extension could not handle it

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/affinity.ts` is the builtin provider's account-selection owner.

### Expected merge conflict zones

- LOW: imports and the return path of `selectUnblocked` in `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/affinity.ts`.

## 2026-11-03 - A login Claude Code cannot read no longer blocks the account for every session (senpi#5630)

### What changed

- `errors.ts`: Claude Code's `Not logged in` text classifies as the new retryable kind `login_unreadable`, before the SDK error codes.
- `failover.ts`: `login_unreadable` moves the turn to another account when one can serve it, and is stored nowhere (no `auth.json` block, no session block). With no other account, the turn fails with Claude Code's text.
- `guidance.ts`: the turn error names the remedy: unlock a locked macOS keychain (`security unlock-keychain`) and retry, otherwise run `/login anthropic-subscription`.
- `provider-diagnostic.ts`: `login_unreadable` reports the `auth` category.

### Why

- Claude Code prints `Not logged in · Please run /login` (`error: "authentication_failed"`) whenever it cannot read the account's login: an empty account dir, or a login it cannot read, such as a locked macOS keychain in that terminal. senpi stored it as a shared 15-minute `auth_error` block, so every session refused the account, including sessions that could read the login, and the block outlived an unlock. A token the server rejected keeps the shared block.

### Why an extension could not handle it

- Failure classification and block persistence are this extension's own code.

### Expected merge conflict zones

- LOW: `SdkErrorKind` and the top of `classifyErrorKind` in `errors.ts`, the branch before `blockedAccount` in `runFailover`, `sdkErrorGuidance`, `SDK_KIND_DIAGNOSTICS`.

## 2026-11-03 - An auth block an older engine wrote no longer locks out a Claude CLI account (senpi#5623)

### What changed

- `accounts.ts`: a Claude CLI slot's `auth_error` block counts only when the slot's `authVerdict` names the slot's own `dirId` and the block's `blockedAt` (`isForeignAuthBlock`). `listAccounts` returns any other such slot without the block, so selection, the re-check and `/claude-account list` never see it.
- `failover.ts`: an auth failure on a Claude CLI slot records `authVerdict` with the block, and `persistBlock` stores it (or drops a stale one for any other block).
- `auth-block-recovery.ts`: the re-check's re-block of a signed-out login records its own `authVerdict`; a clear removes it.
- `affinity.ts`: `clearExpiredBlocks` drops `authVerdict` with the block it clears.
- `packages/coding-agent/src/core/credential-accounts.ts`: the generic account listing (RPC account summaries, `/account list`) applies `isForeignAuthBlock` to stored Claude slots, so both listings agree with the lane.

### Why

- An engine from before #4436 that is still running on the same agent dir lists a Claude CLI slot, finds no token in it, and fails with `authentication_failed: selected OAuth token is unavailable` without contacting Claude. Its `persistBlock` supersede check compares two absent tokens, so it writes `auth_error` onto the slot. This engine then refused every request for 15 minutes with "All Claude accounts ... are currently blocked (authentication error)", and the older process wrote the block again on its next Claude turn.
- A block with no verdict is ignored, so the request goes to Claude Code. A login that really is gone fails there and gets this engine's own verdict.

### Why an extension could not handle it

- Account selection and block persistence are this extension's own code.

### Expected merge conflict zones

- LOW: `listAccounts` in `accounts.ts`, the auth branch of `blockedAccount` and the slot write in `persistBlock` in `failover.ts`, the re-block in `auth-block-recovery.ts`, `storedSlotBlock` in `credential-accounts.ts`.

## 2026-11-03 - One accounts_changed per /claude-account add (senpi#5616, fixes #5116)

### What changed

- `account-command.ts`: the `addAccount` command no longer emits `accounts_changed` after `ModelRuntime.login` returns. The single event is the one `login` itself emits, with the `login` remedy.
- `test/suite/regressions/5116-account-add-single-event.test.ts` (new): drives the registered `/claude-account add` handler with a stubbed login that emits like the real one and asserts exactly one `accounts_changed` event with remedy `login`.

### Why

- After #5041, one add produced two `accounts_changed` events (login's, plus the command's unconditional one), so RPC clients received duplicate `auth_accounts_changed` events. Listeners only refresh, so behaviour was otherwise unaffected.

### Why an extension could not handle it

- This builtin owns the managed account pool and its command surface; an external extension cannot suppress the builtin command's duplicate emit.

### Expected merge conflict zones

- LOW: the `addAccount` command body in `account-command.ts` and the account-event subscription surface.

## 2026-10-30 - Seat digest uses the shared install salt (senpi#2553)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/seat-digest.ts`: the salt create/read code moved to `core/install-salt.ts`; `seatDigest` calls `installSalt(agentDir, "anthropic-subscription/seat-digest-salt")`. The salt path, digest and fallback behavior are unchanged.

### Why

- The session-affinity key (senpi#2553) needs the same race-safe per-install salt; one implementation serves both.

### Why an extension could not handle it

- This is the extension's own file; the shared salt now lives in core so core can use it without importing an extension.

### Expected merge conflict zones

- LOW: the whole of `seat-digest.ts` (it shrank to the digest function).

## 2026-10-30 - All-accounts refusal is a structured rate limit (senpi#3975)

### What changed

- `affinity.ts`: `AllAccountsBlockedError.rateLimitedUntil` is the soonest reset among the rate-limited accounts, set only when every account not out for billing, organization access, or authentication is rate-limited (account-wide, or on the requested model without an active account-level block), with at least one such account. An unknown block is not a rate limit. The refusal text still names every account with its reason, so a billing account is named as billing.
- `provider-diagnostic.ts`: `anthropicSubscriptionDiagnostic` returns `rate_limit` (`account_pool_blocked`, `resetsAt` = `rateLimitedUntil`) only when `rateLimitedUntil` is set; a pool held by billing, organization, or unknown blocks gets no diagnostic. Every account auth-blocked stays `auth` (`account_pool_auth_blocked`). This replaces the senpi#4672 rule that labeled any non-auth pool refusal a rate limit. `stream.ts` keeps one diagnostic source for the failed turn.

### Why

- senpi#3975: the goal's provider-retry wake prefers a structured reset; the lane's refusal carried its time only in prose. A re-probe deadline alone does not prove a rate limit, so billing and organization refusals must not tell the goal to wait for quota.

### Why an extension could not handle it

- This is the lane's own stream error path.

### Expected merge conflict zones

- LOW: the catch block of `streamAnthropicSubscription`, the `AllAccountsBlockedError` constructor, and the no-candidate branch of `selectAccount`.

## 2026-10-26 - A same-turn retry's cached prefix is pinned against the installed Claude Code (oh-my-openagent#10304, senpi#4299)

### What changed

- `packages/coding-agent/test/suite/regressions/10304-anthropic-subscription-retry-cached-prefix.test.ts`: drives `streamAnthropicSubscription` with the installed Claude Code against a loopback Messages endpoint. Turn 3 fails once, as a stalled request the turn aborts and as a provider 500, and the retry request must equal the failed request in everything the prompt cache keys on: `tools`, `system`, `messages` with every `cache_control` breakpoint, `model`, `thinking`, `output_config`, `context_management` and the `anthropic-beta` header. The comparison leaves out the whole `metadata` object, because its `user_id` names the Claude Code session the fork renews.

### Why

- oh-my-openagent#10304 asked whether a retry changes the cached prefix. It does not, with Claude Code 2.1.306 or with 2.1.296 (the 2026.10.13 pin): the retry checkpoint forks at the pre-turn boundary (`retryCheckpointDecision`), and the forked process sends the failed request again. The incident's repeated full writes were seat switches. In 2026.10.13 an account was blocked in the shared store and the turn moved to another account after two in-place transient retries (fixed by senpi#3466 in 2026.10.16-4), and a prompt cache never crosses organizations.
- The senpi#723 tests drive a scripted SDK and cannot see the request Claude Code builds from a forked transcript. If an SDK bump serialized that transcript differently, every retry would write the whole prefix and nothing would fail.

### Why an extension could not handle it

- Test only; no runtime change.

### Expected merge conflict zones

- None: a new regression file.

## 2026-10-26 - Exhausted extra usage downgrades only a requested legacy window, visibly (senpi#4065)

### What changed

- `errors.ts`: recognizes Claude Code's `You're out of extra usage` prefix on the raw SDK failure text, after SDK error codes decide. Only a no-code response to `[1m]` triggers the 200k safety net; coded billing stays account billing.
- `auth-lane.ts`, `long-context-retry.ts`, `failover.ts`: both retry paths pass the original refusal into a request-local handler. Extra-usage exhaustion overrides only that request's model suffix and window, with no refusal cache or model re-registration. The existing #3408 entitlement refusal still records its six-hour state.
- `stream.ts`, `session-stream.ts`, `long-context-budget.ts`: budget the full prompt against 200k minus the output reserve. Apply the session's cold-seed calibration without scaling already billed usage, and reserve first-turn preamble space before any billed prefix exists. An unsafe retry retains Claude's reason and advises topping up extra usage or starting a new or compacted session.
- `stream.ts`, `auth-lane.ts`, `long-context-budget.ts`: reserve the explicit caller output budget, or adapt Claude Code's 32,000-token default to the space left after the full input and preamble estimate, with an 8,192-token floor. Send that same cap through `CLAUDE_CODE_MAX_OUTPUT_TOKENS` on the 200k retry only; refuse when even the floor cannot fit. Never substitute the catalog's 128k output ceiling for the retry's actual budget.
- `auth-lane.ts`: reset the request-local standard-window override when failover selects a different account; the new account still asks for 1M.
- `stream.ts`, `core/provider-notices.ts`: share the diagnostic type and text with the transcript renderer. RPC message events and saved messages carry `details.contextWindow` and renderable `details.message`.

### Why

- The exhaustion response names no window, so the refusal matcher missed it and a `[1m]` request failed instead of retrying at 200k. Treating it as a refusal without `[1m]` would downgrade requests that never asked for the legacy tier. The 200k retry is a safety net and must not be silent: the model stays selected, and the turn says its request ran at 200k.

### Why an extension could not handle it

- This is the builtin extension's request-scoped SDK failure classification and its own stream output.

### Expected merge conflict zones

- LOW: `errors.ts` `classifyErrorKind` (the SDK-code and exhaustion branches).
- LOW: `long-context-retry.ts` `retryAtStandardWindowOnce`; `auth-lane.ts` `AuthenticatedQueryInput` and the two retry call sites; `stream.ts` the two message sources.

## 2026-11-03 - A thinking block bound to a different conversation is a typed invalid_request failure (senpi#5587)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/provider-diagnostic.ts`: `anthropicSubscriptionDiagnostic` maps the "Invalid `signature` in `thinking` block ... bound to a different conversation" refusal (directly or inside a `ClassifiedSdkError`) to `{ category: "invalid_request", httpStatus: 400, code: "invalid_request_error" }`.

### Why

- The refusal had no SDK error kind with a diagnostic, so the turn ended as `unknown`.

### Why an extension could not handle it

- This is the extension's own diagnostic mapping.

### Expected merge conflict zones

- LOW: the head of `anthropicSubscriptionDiagnostic`.

## 2026-11-03 - A config hot-reload keeps the resident Claude Code process (senpi#5577)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-registry-wiring.ts`: the `session_shutdown` handler returns early for reason `reload` instead of closing the resident session. `quit`, `new`, `resume`, `fork` and `session_extensions_removed` still close it.

### Why

- Any non-routine `settings.json`, `models.json`, `keybindings.json` or `omo.jsonc` write reloads every session sharing the agent dir, and desktop writes these on routine actions. Each reload closed every resident process, so the next turn paid a Claude Code spawn plus a transcript resume, and on a real account a re-attach of the claude.ai connectors (oh-my-openagent#12166). The registry survives a reload and the resident query holds no per-load state (module-constant hooks, deny-only tool handlers). A reload that changes the spawn inputs is still caught by the next turn's `configFingerprint` drift.

### Why an extension could not handle it

- The close is this builtin's own lifecycle wiring of its resident session registry.

### Expected merge conflict zones

- LOW: the `session_shutdown` handler at the end of `registerSessionRegistry` in `session-registry-wiring.ts`.

## 2026-10-28 - A refused account pool ends the turn with a provider diagnostic (#4676)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/provider-diagnostic.ts` (new): `anthropicSubscriptionDiagnostic(error)`. `AllAccountsBlockedError` maps to category `auth` with code `account_pool_auth_blocked` when every account is auth-blocked, otherwise `rate_limit` with code `account_pool_blocked` and `resetsAt` = the soonest retry. A pin (account fallback off) to an account that is no longer configured sets no diagnostic: that is a configuration error, not a limit, and a `rate_limit` would make a goal back off and retry something that cannot succeed. A classified SDK failure maps by kind: `auth_error` -> `auth` (`authentication_error`), `rate_limit` -> `rate_limit` (`rate_limit_error`), `overloaded` -> `provider_unavailable` (`overloaded_error`), `billing` -> `unknown` (`billing_error`), `org_not_allowed` -> `unknown` (`permission_error`); other kinds set nothing. The result is revalidated with `sanitizeProviderDiagnostic`. The pool refusal is found through a bounded walk of the error's `cause` chain (8 links), so a failure that wraps the refusal (the failover keeping the failed account's own error, #4674) still reports the pool diagnostic with its `resetsAt`.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/stream.ts`: the catch block sets `output.providerDiagnostic` from it for an `error` stop (never for an abort).

### Why

- A pool refused locally ended the turn as "The provider returned an error that could not be classified (anthropic-subscription, no code)", because the stream set only `errorMessage` and `provider-failure.ts` then reports `unknown` (code-yeongyu/oh-my-openagent#11683). Same class as the chatgpt-subscription fix (#3771).

### Why an extension could not handle it

- This is the anthropic-subscription extension's own stream adapter.

### Expected merge conflict zones

- LOW: the catch block of `streamAnthropicSubscription` in `stream.ts`.

## 2026-10-28 - An account block keeps the failure that caused it and is logged (#4674)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/failover.ts`: when an account fails and `selectFn` finds no other account (`AllAccountsBlockedError`), `runFailover` throws the original `ClassifiedSdkError` and attaches the pool refusal as `poolState`, instead of letting the refusal replace it. The refusal is also the error's `cause`, and `withAuthGuidance` appends `exhaustedPoolGuidance` (the soonest automatic retry as an ISO time plus each account's state, without the pool refusal note), so goal mode's `providerRetryAt` still reads the soonest retry from the turn's error. Any other `selectFn` error still propagates. Every block that is saved (shared or session-scoped) writes one `account_blocked` session.log line.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/account-block-log.ts`: new `logAccountBlocked`, which writes `account_blocked {seat, reason, until, shared, error}` (error capped at 200 characters) through the extension's session.log boundary. The account is named only by its salted seat digest, never its name (Desktop#4753); `until` is left out when the end time is unknown.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/affinity.ts`: `AllAccountsBlockedError` carries `accounts` (name, reason, until for each candidate) and appends them to its message after the unchanged first sentence. An auth-blocked account is named with `/login anthropic-subscription`.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/guidance.ts`, `stream-guidance.ts`: new `exhaustedPoolGuidance` for a failure that left no other account; `allAccountsBlockedGuidance` takes the account states and lists one line per account, so the user sees which account needs `/login`.

### Why

- One account failing (a refresh failure, a 401) while the others were already blocked surfaced only as "All Claude accounts ... are currently blocked", and nothing in any log recorded which account was blocked or why (code-yeongyu/oh-my-openagent#11683).

### Why an extension could not handle it

- This is the anthropic-subscription extension's own failover and pool selection.

### Expected merge conflict zones

- LOW: the catch block of `runFailover` around `selectFn`, the `AllAccountsBlockedError` constructor and its `selectAccount` call site, and `allAccountsBlockedGuidance`.

## 2026-10-30 - A turn submitted while the previous turn settles waits instead of failing over (senpi#3906, senpi#5015)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-registry-pump.ts`: `submitSessionTurn` waits for the active turn's `settled` promise, bounded by `SESSION_TURN_ADMISSION_WAIT_MS` (10 s) through the request's `scheduleAbort`, then submits. An abort while waiting resolves as an aborted turn; a session closed meanwhile rejects so failover can reattach; a turn that does not settle in time keeps `ConcurrentSessionTurnAdmissionError`.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-turn-types.ts`: `ActiveTurn.settled`, resolved on both outcomes.

### Why

- The synchronous refusal surfaced as a provider failure, and the retry/fallback layer moved the session to another model whenever the agent loop started the next turn before the pump received the previous turn's terminal result.

### Why an extension could not handle it

- Turn admission lives inside this builtin provider's resident-session pump; no extension hook runs between the stream request and `submitSessionTurn`.

### Expected merge conflict zones

- LOW: `submitSessionTurn` and the new `admitAfter` in `session-registry-pump.ts`; `ActiveTurn` in `session-turn-types.ts`.

## 2026-11-01 - The cold-seed upload cap drops old uploads in steps (part of senpi#2988)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/cold-seed-images.ts`: `selectUserFirstThenMostRecent` keeps user uploads as entries in order of appearance; past `MAX_REPLAYED_HISTORY_IMAGES` (8) the oldest entries are dropped in blocks of the new `REPLAYED_UPLOAD_DROP_STEP` (4), keeping 5 to 8 of the newest, and a dropped entry stays dropped. A re-upload of an image whose entry was already dropped opens a new entry, so the new upload is replayed while the old position keeps its note. The current turn's tool images fill the remaining slots, most recent first; one whose bytes match a dropped upload is sent in the current-turn section without making that upload's history entry replayable again.

### Why

- Keeping the 8 most recent uploads meant every upload after the eighth replaced an older one with the capped note in place, so each rebuilt prompt diverged deep in the history, outside the cache lookback, and wrote it to the cache again (senpi#2988 item 3). Now that happens once per 4 new uploads.

### Why an extension could not handle it

- The flattened cold-seed prompt is built inside this builtin provider before any extension sees the request.

### Expected merge conflict zones

- LOW: `selectUserFirstThenMostRecent` in `cold-seed-images.ts` (also edited by senpi#5276, which this PR is stacked on).

## 2026-11-01 - Recognize terminal-formatted Claude login output (senpi#5357)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-cli-auth.ts` removes OSC (including OSC 8 hyperlinks, BEL- or ST-terminated) and CSI sequences with an explicit pattern that keeps the visible text, before extracting the fallback URL or checking success. Its anchored success pattern accepts the exact optional paste-prompt prefix and CRLF, while still requiring exit code 0.
- The fallback URL is passed on only when it is an `https` URL on `claude.ai`, `claude.com`, `platform.claude.com` or `console.anthropic.com`, with no credentials and no explicit port.
- The existing CLI login tests and subprocess fixture cover inline success, colored CRLF output, OSC 8 fallback links with `+` in the URL under both terminators, foreign fallback hosts, code submission, a wrong prefix before the success text, and a nonzero exit containing the success message.

### Why

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-cli-auth.ts` rejected a successful native login when `Login successful.` followed the paste prompt on the same line. The caller then rolled back that login. OSC 8 links also prevented fallback URL detection (senpi#5360).
- `node:util`'s `stripVTControlCharacters` is not used because under Bun 1.4.4 it leaves an OSC 8 link whose URI contains `+` partly in place, and Claude's copy-code URL joins its scopes with `+`, so the fallback URL was still lost on the runtime senpi ships on.

### Why an extension could not handle it

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-cli-auth.ts` is the builtin provider's subprocess-output boundary, shared by browser and copy-code login. A separate extension cannot correct its completion result.

### Expected merge conflict zones

- LOW: the pattern constants, the stdout handler, and the close handler in `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-cli-auth.ts`.

## 2026-11-01 - Current-turn image markers stay module-private (senpi#5352)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/prompt-bridge.ts`: `CURRENT_TURN_IMAGES_OPENER` and `CURRENT_TURN_IMAGES_CLOSER` are no longer exported.

### Why

- Both are used only inside `prompt-bridge.ts`; exporting them (senpi#5276) made knip report two unused exports and turned main's Static checks red.

### Why an extension could not handle it

- The constants live in the builtin extension's own module; only its source can change their visibility.

### Expected merge conflict zones

- LOW: `prompt-bridge.ts` lines 41-42 only.

## 2026-11-01 - Cold-seed history bytes stay the same when an image turn ends (senpi#5275)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/cold-seed-images.ts`: `replayHistoryImages` returns `{ history, currentTurn }`. Every tool image in the history becomes `coldSeedImageText.toolImage` (tool, call id, "not shown in the history"), pending or answered; a pending one is also returned in `currentTurn` under `coldSeedImageText.currentTurnToolOutput`, deduped and capped as before. A user upload carries `coldSeedImageText.userHistory` in every state (reworded so it is true for the in-progress turn's upload too). `coldSeedImageText.answered` and `toolOutput` are gone.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/prompt-bridge.ts`: `currentTurn` goes after `</conversation_history>` inside `<current_turn_tool_images>` (`CURRENT_TURN_IMAGES_OPENER` / `_CLOSER`), past the cache breakpoint.

### Why

- With resume off, a tool image flipped from inline image to the `already seen` note, and a turn's upload from unlabeled to the history label, when the turn ended. The next rebuilt prompt diverged at that turn's first image, and past the ~20-block cache lookback the whole history was written to the cache again (senpi#5275: 52,922 read / 645,236 written with system and tools unchanged).

### Why an extension could not handle it

- The flattened cold-seed prompt is built inside this builtin provider before any extension sees the request.

### Expected merge conflict zones

- MEDIUM: `replayHistoryImages` and its call in `buildPromptBlocks`; #5098 (native frame replay) also edits the cold-seed path of `prompt-bridge.ts`.

## 2026-10-23 - Retry response identity belongs to the retained attempt (senpi#4058)

### What changed

- `auth-attempt.ts` notifies the stream when an authenticated attempt starts, including resident attempts; `auth-lane.ts` and `session-stream.ts` carry that callback.
- `stream.ts` resets the response ID, usage, and streamed-shape flag at that boundary. The first response ID still wins within one attempt, but a discarded attempt no longer supplies the ID for a successful retry's usage. A result-only retry also starts with fresh stream-shape bookkeeping.
- Regression coverage includes retained result-only replies without usage metadata on all three lanes: their context usage stays `null`, rather than retaining the discarded request's counts.

### Why

- A pre-content SDK retry could return the failed attempt's ID with the successful attempt's usage, so downstream Usage could not pair the response with its SDK transcript (desktop#4152).

### Why an extension could not handle it

- The bundled provider owns authenticated retries and the assistant output before session persistence.

### Expected merge conflict zones

- Authenticated attempt inputs, resident auth-lane wiring, and the stream's initial output state.

## 2026-10-30 - Account remedies are distinct from health and listing notices (senpi#3347)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/account-events.ts`: `accounts_changed` can carry an explicit `login` or `reset` remedy; ordinary account notifications keep their existing shape.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/account-management.ts`: a successful explicit unblock publishes the `reset` remedy.

### Why

- The process-global account event bus also carries pool health writes and metadata edits. Only a successful login (including adding an account) or an explicit block reset invalidates the waiting session's provider hold.

### Why an extension could not handle it

- The shared account event bus and this builtin's unblock operation own the remedy signal consumed by the core restore guard.

### Expected merge conflict zones

- LOW: the `accounts_changed` event shape and emitter in `account-events.ts`, and the unblock publish in `account-management.ts`.

## 2026-10-30 - A pool blocked for one model reaches the fallback chain as a model-scoped limit (senpi#5007)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/stream-guidance.ts`: `withAuthGuidance` leads with the `AllAccountsBlockedError` message ("... have hit the usage limit for model <id> until <time>.") when `limitedModel` is set, followed by the same pool guidance as before. The sentence states the reset as relative prose ("resets in H hours M minutes, at <ISO>"), which `usageLimitResetMs` reads, and the text ends with the `(retry-after-ms: N)` marker the session's retry delay reads; with account fallback off and the pinned account out for the model, the sentence names that account instead of all accounts. Account-wide and auth-blocked refusals are unchanged.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/failover.ts`: when the last account in a turn fails with an account-wide limit (or any failure that is not model-scoped) while another account is out for the requested model only, `runFailover` throws the pool's own `AllAccountsBlockedError` (model-scoped, via `selectFn`) instead of that last account's text.

### Why

- In the turn where the last account went out, the pool rethrew that account's own text, so the order accounts were tried in decided between "provider spent for hours" and "only this model limited".
- The guidance replaced the error's message, so the model-limit sentence that `limitedModel` exists to carry never reached the session. `usageLimitScope()` found no usage limit, the fallback chain recorded no model-scoped exhaustion, and `retry_fallback_applied` carried no `limit`.

### Why an extension could not handle it

- The text is produced by this builtin provider's stream error path before any other extension sees the failed message.

### Expected merge conflict zones

- LOW: the `AllAccountsBlockedError` branch of `withAuthGuidance` in `stream-guidance.ts` (also touched by senpi#4674), and the exhausted-loop tail of `runFailover` in `failover.ts`.

## 2026-10-27 - Claude CLI login stack review LOWs (senpi#4436)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/oauth-login.ts`: a re-login reads the slot it replaces inside the lock of its first slot write (it was read when the login started), so a rename, block or model block written during the CLI login survives the sign-in, and the dir it retires and the fields an undo restores are the ones it actually replaced. The rollback says the login "could not be signed out" only when the CLI login had finished; before that it says the sign-out is not confirmed, since `claude auth logout` also fails when nothing was saved.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-cli-login-slots.ts` (new): `signedInSlot`, `withSlot`, `withCheck`, `withoutThisLogin` and `storedSubscription` moved out of `oauth-login.ts`. `withoutThisLogin` now always returns the login-bound fields (`dirId`, `signedInAt`, `profile`, `check`, `signInRequired`) to their previous values when an undone re-login points the slot back at the old dir; other fields keep a value another writer stored meanwhile (blocks are time-bounded, and dropping one could erase a real one).
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-cli-account-test.ts`: `testClaudeCliAccount` refuses an account that must sign in again with the new code `needs_sign_in` before any turn; its docblock names the writes correctly (`check`, plus the slot's `profile` when `claudeCliInitializationCheck` sees a changed one).
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/sign-in-again.ts`: `isSignInAgainError(errorMessage)` recognizes the sign-in-again turn error.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/oauth-login.ts`: the configured check (`configuredFor`, behind `check` and `resolveAmbient`) counts exactly the accounts `listAccounts` lists: stored Claude CLI accounts and env token accounts. A flat credential whose top-level tokens are real (a legacy login, or a token slot projected by slot-scoped resolution) no longer counts as one account, since the lane lists none for that shape; a Claude CLI account projects to no credential at all, so no projection ever counted as one.

### Why

- senpi#4436 review LOWs carried from #4461 (undo semantics, `previous` read outside the lock, sign-out wording), #4497 (the "only write" claim) and S5b/S6 (test of a signed-out account; sibling-model retry).
- senpi#4436 review LOW on #4515: a stored credential with real top-level tokens made the provider report configured while `listAccounts` (`accounts.ts`) listed no account to serve; such a legacy flat credential is signed out at load anyway (S6, senpi#4503).
- Correction of the #4515 fragment, which is not edited: its line that a flat credential holding real (non-sentinel) tokens "still counts as one account; that path is unchanged" no longer holds; it counts as none.
- Correction of the #4458 fragment, which is not edited: a removed `claude-cli` slot does not strictly "never outlive its dir". The account dir is removed first and the slot is dropped right after; when that store write fails the slot outlives its dir until the next removal of that account drops it.

### Why an extension could not handle it

- The Claude CLI sign-in, account slots and the account test are this builtin provider's own machinery.

### Expected merge conflict zones

- MEDIUM: `login()` in `oauth-login.ts` (first slot write, rollback, retire step) and the helpers that moved out of it; LOW: `testClaudeCliAccount` refusals and docblock; LOW: the `accountCount` computation in `configuredFor`.

## 2026-10-27 - No senpi-side Claude token refresh; stored accounts are Claude CLI accounts (senpi#4436, S7)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/accounts.ts`: `AccountSlot` is `EnvAccountSlot | ClaudeCliAccountSlot`; the token-holding stored member (`LegacyAccountSlot` with `authRecoveryGrant`/`importedFrom`) is gone. `listAccounts` lists only stored Claude CLI accounts plus the `CLAUDE_CODE_OAUTH_TOKEN[_N]` env accounts, so a stored account that still holds tokens is never served or refreshed. Removed: `refreshSlot`, `SlotRefresher`, `SlotExpirationCheck`, `upsertAccount`, `authGrantDigest`, `isSentinelSlot`; `isTokenSlot` is now `isEnvSlot`.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/auth-lane-boundary.ts`: no `refresher` (`refreshWithAnthropicOAuth`, `authLaneRefresher` removed) and no `loadAnthropicOAuth` import.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/auth-lane.ts`: no refresh before a turn (`EXPIRING_WITHIN_MS`, `continueWhileStoreBusy` removed); a non-CLI account is an env account, whose token goes to the SDK child or, on the `config-dir` lane, into `writeConfigDirCredential` (env accounts only).
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/auth-block-recovery.ts`: the refresh branch (`isAuthBlockRecoverable`, grant redemption) is removed; only the `claude auth status` re-probe of an auth-blocked CLI account remains.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/refresh-failure.ts`: `isGrantRejected` removed.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/config-dir-credentials.ts`: `writeConfigDirCredential` takes an `EnvAccountSlot`.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-registry.ts`: `isBoundAccountTokenExpiring` removed (no caller; no stored token expires).
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/failover.ts`: an `auth_error` block is kept only while the stored account still names the same account dir (the token comparison is gone).
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/oauth-login.ts`: the token re-login recovery target (`recoveryTargetName`) is removed; a blank name adds an account, an existing name signs it in again.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/accounts.ts`: `isListedStoredSlot` is the one listing rule for stored accounts (only Claude CLI accounts); `listAccounts`, the generic account listing and the configured check all apply it.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/oauth-login.ts`: among stored accounts, the configured check counts only those `isListedStoredSlot` accepts, so a hidden token-holding stored account no longer makes the provider configured. A flat credential that holds real (non-sentinel) tokens, the one-account projection that slot-scoped resolution passes, still counts as one account; that path is unchanged.

### Why

- senpi#4436, owner ruling R7: remove the PKCE direct-login route and all related code, token refresh included. Accounts from that route are already signed out at load (S6, senpi#4503).

### Why an extension could not handle it

- This is the builtin provider's own account model, lane and login.

### Expected merge conflict zones

- MEDIUM: `prepareSlot`/`prepareEnvSlot` and the recovery call in `auth-lane.ts`; the slot types and `listAccounts` in `accounts.ts`; `recoverAuthBlockedSlots`.

## 2026-10-27 - The sign-in-again prompt; the "Move it here" import is gone (senpi#4436, S6)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/sign-in-again.ts` (new): `signInAgainMessage`, `signInRequiredNames` and `ClaudeSignInRequiredError`, the one text every surface shows.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/auth-lane.ts`: a turn whose accounts all must sign in again throws `ClaudeSignInRequiredError` naming them.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/stream-guidance.ts`: that error gets no generic token-refresh hint.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/oauth-login.ts`, `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/index.ts`: the "An Anthropic OAuth login already exists. Move it here..." import (`readAnthropicCredential`, `removeAnthropicCredential`) is removed; no `anthropic` OAuth grant survives the load.

### Why

- senpi#4436 (R1, deletion ledger X10): the prompt is the same everywhere and never suggests refreshing a token senpi no longer holds.

### Why an extension could not handle it

- These are this builtin provider's own lane, guidance and login.

### Expected merge conflict zones

- LOW: the signed-out filter in `queryWithAuthLane`, the head of `withAuthGuidance`, the `createOAuthConfig` deps type and the `login` head.

## 2026-10-27 - Re-test one Claude CLI account; non-colliding default account name (senpi#4436, S5b)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-cli-account-test.ts` (new): `testClaudeCliAccount` runs `runClaudeCliConnectionTest` on one stored `claude-cli` account on the model `connectionTestModel` resolves from the settings' default, writes only `check` onto the slot as it is under the lock, and refuses other providers, unknown names and non-CLI accounts with `ProviderAccountTestError`. `claudeCliDefaultModel(cwd)` reads the settings' default provider and model.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/auth-lane.ts`: `queryWithAuthLane` gains `probe` (with `pinnedAccount`): only that account is tried, even while blocked; auth-block recovery across the pool is skipped; no block is stored or cleared and no failover event is emitted.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/failover.ts`: `FailoverOptions.persistBlocks: false` stores, remembers and clears no block.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-cli-connection-test.ts`: the connection test runs as a probe.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/index.ts`: the sign-in's default model comes from `claudeCliDefaultModel`.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/oauth-login.ts`: the default `account-N` name skips every name already taken, so it never collides with an existing account (#4458 review LOW 4).

### Why

- senpi#4436: Retry of a failed connection test, and a blank or headless second sign-in must add a new account instead of reconnecting an unrelated one that happens to be named `account-N`.

### Why an extension could not handle it

- The connection test, account slots and sign-in naming are this builtin provider's own machinery.

### Expected merge conflict zones

- LOW: `promptAccountName` in `oauth-login.ts`; the `claudeCli` deps literal in `index.ts`; the recovery call in `queryWithAuthLane`; the block persistence and success-clear in `runFailover`.

## 2026-10-27 - Sign-in runs claude auth login, then a connection test (senpi#4436, S5)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/oauth-login.ts`: `createOAuthConfig().login` no longer runs the senpi-owned PKCE flow (`loadAnthropicOAuth` is gone from the login path; the `loginFlow` dep is removed). It asks for the account name first (same `Name for this account (...)` prompt), then relays the method select `Select Anthropic login method:` / `Browser login (default)` / `Copy code login (headless)` through `onSelect` (a host with no select callback gets the browser login), refuses an already-aborted login before anything is spawned, signs into a fresh account dir (a new random `dirId`, for a new account and a re-login alike), and runs `startClaudeCliLogin` (`claude auth login --claudeai`). `auth_url` carries the captured browser URL, or the manual URL in copy-code mode; the paste prompt is titled `Paste the code Anthropic shows after you sign in:` with the manual URL as its placeholder, and a blank answer pastes nothing. On exit 0 `claude auth status` must report a first-party claude.ai login; its email, organization and plan become the slot `profile`, with `signedInAt`. A re-login under an existing name keeps the name, display name, model blocks, pin and order, and clears `signInRequired` and the block fields. Only after it succeeds does the slot move to the fresh dir; the old dir is then signed out and removed (`removeAccountDir`). A cancelled or failed re-login leaves the old slot and dir untouched. One cleanup scope covers everything after the account dir exists (sign-in, `auth status`, the first store write, the connection test). Any throw or cancel takes the slot back: a new account's slot is removed, and for a re-login each field this login wrote is restored unless another writer changed it meanwhile (re-read under the lock). The fresh dir is signed out (`claude auth logout`) whenever its CLI login was started, and a sign-out that fails is reported. Then the fresh dir is removed. A connection test cut short by a cancel is a cancelled login, not a kept account.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-cli-connection-test.ts` (new): `connectionTestModel` (the default model when the default provider is `anthropic-subscription`, else `defaultModelPerProvider["anthropic-subscription"]`) and `runClaudeCliConnectionTest`: one "Reply with OK" turn through `queryWithAuthLane`, pinned to the new account with `accountFallback: false`, no tools, `settingSources: []`, `persistSession: false`, `maxTurns: 1`, 60 s budget. The outcome is stored as the slot's `check` (`classifySdkError` kind as `reason`, never error text); a failed test keeps the account. Progress lines report the test and its result.
- The slot stays written from its first write on, and the caller's commit (`Models.login` / `AuthStorage.set`) merges onto it. A signed-in account dir is therefore never left without the slot that owns it, even when that commit is cancelled or fails. With one shared credential store, the commit adds nothing new, so it issues no account receipt for a Claude CLI account; the display-name offer, the receipt's only consumer, skips provider-named accounts anyway.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-cli-login-outcome.ts` (new): the account and check of the sign-in that ran under a login's signal, taken once by the RPC handler.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/index.ts`: wires the default model (settings `defaultProvider`/`defaultModel`), the provider settings and the cwd into the sign-in.

### Why

- senpi#4436: Claude subscription sign-in moves to the bundled Claude Code CLI's own login, so senpi never holds or refreshes Claude tokens for these accounts, and each new account is tested right after sign-in on the model the user's turns will use.

### Why an extension could not handle it

- The login, account slots and turn lane are this builtin provider's own OAuth config and account machinery.

### Expected merge conflict zones

- HIGH: `login` in `oauth-login.ts` (rewritten) and its deps type.
- LOW: the `createOAuthConfig` deps literal in `index.ts`.

## 2026-10-27 - Per-slot claude-cli lane, shared-root continuity, status-probe recovery, tokenSource guard (senpi#4436, S4)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/auth-lane.ts`: the env is chosen per selected slot. A `claude-cli` slot runs on the new `claude-cli` lane: its account dir's shared links are repaired (`ensureAccountDir`), and the turn env is `buildClaudeCliEnvironment` with `CLAUDE_CONFIG_DIR=<account dir>` and every inherited auth variable (`CLAUDE_CODE_OAUTH_TOKEN[_N]`, `ANTHROPIC_API_KEY`, ...) stripped. A slot with `signInRequired` is never selected; when no other account is left the turn fails with "Sign in with Claude again". Env and legacy slots keep their lane and injection.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-cli-token-source.ts` (new): `verifyClaudeCliInitialization` reads `initializationResult().account`; a `tokenSource` that names an environment variable or any `apiKeySource` other than `none` throws the typed `ClaudeCliTokenSourceLeak`, and so does an initialization with no account or an `apiProvider` other than `firstParty` (matching `claude auth status`). Only after the check passed are the reported email, organization and plan stored into the slot's `profile` when they differ; that write is bookkeeping, so a busy or failing store is logged (`claude_cli_profile_write_failed`) and never fails the turn.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/auth-attempt.ts`, `session-stream.ts`: an attempt can carry `verifyInitialization`; the resident path runs it before the prompt is pushed (and closes the session when it throws), the per-turn path before the first message is read. Both waits go through `initializationOrAbort`, so the turn's abort signal ends a hung initialization (the resident session closes with `initialization_aborted`); `AttemptFactoryInput` carries the turn's `signal`.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/prompt-cache-ttl.ts`: `pinOneShotPromptCacheTtl` takes an `AnthropicSubscriptionAuthLane`; the `claude-cli` lane pins 1 hour like the other subscription lanes.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-cli-account-dir.ts`: `removeAccountDir` accepts an undefined executable and no longer throws on a failed `claude auth logout`; the real account dir is still removed (links unlinked without following) and the outcome is `removed_without_sign_out`, so a missing or broken `claude` binary never leaves an account the user cannot remove.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/account-management.ts`, `account-command.ts`: `/claude-account remove` (`removeProviderAccount`) now takes `removeCredentialAccount`, the same removal as RPC `account_remove` and `/account remove`; it used to drop a `claude-cli` slot without signing it out. The command shows the removal notice as a warning.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/accounts.ts`, `oauth-login.ts`: `upsertAccount` refuses to overwrite a `claude-cli` account (that orphaned its CLI sign-in and dir), and the token login's refresh default never targets one.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-cli-process.ts`, `claude-cli-auth-status.ts`, `claude-cli-account-dir.ts`: `runClaudeCliToExit`/`logoutClaudeCli` take an abort signal (the run is killed on abort), and `removeAccountDir` throws on abort before deleting anything.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/auth-block-recovery.ts`, `auth-lane-boundary.ts`: an `auth_error`-blocked `claude-cli` slot is re-probed at its re-probe time with `claude auth status` for its own dir (boundary `claudeCliAuthStatus`); a login clears the block, anything else keeps it blocked until the next re-probe time.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-cli-environment.ts`: `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR` and `CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR` are stripped too, for turns and `claude auth *` alike; the CLI would otherwise read an inherited credential from that descriptor.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/options.ts`, `session-reattach.ts`, `session-checkpoint-recovery.ts`: `AnthropicSubscriptionAuthLane` gains `claude-cli`, a shared-root lane (`crossAccountResumeSupported` stays true; restart verification reads the shared root its account dirs link `projects` to).

### Why

- senpi#4436: a CLI-store account needs its own lane. Without it the slot failed `authentication_failed`; with an inherited token the CLI would bill the host's token instead of the account's own login (fail closed, billing safety); per-account config dirs must not flatten continuity across accounts.

### Why an extension could not handle it

- Lane selection, attempt env and auth-block recovery are this builtin provider's own account machinery.

### Expected merge conflict zones

- MEDIUM: `prepareSlot` and the `runAttempt`/`recoverAuthBlockedSlots` call in `auth-lane.ts`; `recoverAuthBlockedSlots` in `auth-block-recovery.ts`.
- LOW: the end of `removeAccountDir` in `claude-cli-account-dir.ts`; the `credentialDigest` block in `session-stream.ts` `createResidentAttempt`; `closingQueryMessages` in `auth-attempt.ts`; the boundary type in `auth-lane-boundary.ts`.

## 2026-10-27 - CLI-store account slots with per-account config dirs (senpi#4436, S3)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/accounts.ts`: `AccountSlot` is now `LegacyAccountSlot | ClaudeCliAccountSlot`, discriminated by `store`. A `claude-cli` slot holds no token: `dirId` names its account dir, plus optional `signedInAt`, `profile`, `check` and `signInRequired`. Token-holding helpers (`upsertAccount`, `refreshSlot`, `isSentinelSlot`, `envSlots`) act only on legacy slots. The CLI member declares `access`/`refresh`/`expires`/`authRecoveryGrant`/`importedFrom` as `never` (and the legacy member `dirId`), so a read of a token field on an `AccountSlot` types as `undefined` for a CLI slot and existing token-slot callers keep type-checking; `isTokenSlot` narrows to the legacy member.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-cli-account-dir.ts` (new): `accountDirFor` (`<agentDir>/anthropic-subscription-claude/<32 hex>`), `ensureAccountDir` (0700 dir, creates or repairs the `CLAUDE_CLI_SHARED_LINKS` links to the shared root, junctions on Windows), and `removeAccountDir` (`claude auth logout` for that dir, then unlink without following and remove; a failed sign-out throws and keeps everything). A missing account dir is recreated empty and still signed out, since the CLI keys its store entry on the path; an account dir that is a link or a file (checked with `lstat`) returns `not_an_account_dir` and is never signed out against, followed or deleted.
- `auth-lane.ts`, `auth-block-recovery.ts`, `failover.ts`, `config-dir-credentials.ts`, `oauth-login.ts`, `session-registry.ts`: narrowed to the legacy member. A `claude-cli` slot that reaches the token lane fails `authentication_failed` until S4 gives it its own lane.

### Why

- senpi#4436 moves Claude subscription sign-in to the bundled CLI's own store. Each account needs its own config dir so the CLI keys its credential store per account, while transcripts and user settings stay shared through links. Removal must sign the account out of the CLI store first, or the store entry would be orphaned.

### Why an extension could not handle it

- The slot shape and account dir belong to this builtin provider's account lifecycle, which the core account listing and removal call into.

### Expected merge conflict zones

- LOW: the `AccountSlot` type in `accounts.ts`; the narrowing lines in `auth-lane.ts` `prepareSlot`/`continueWhileStoreBusy` and `failover.ts` `persistBlock`.

## 2026-10-29 - Export the account-level block predicate (senpi#4885)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/affinity.ts`: `isAccountBlocked` is exported (unchanged) so the generic account listing decides this lane's stored blocks with the lane's own rule, which re-probes an auth block whose deadline passed (senpi#3264).

### Why

- One source of truth for "selection skips this account" (senpi#4365 follow-up).

### Why an extension could not handle it

- The predicate is this builtin lane's own selection rule.

### Expected merge conflict zones

- LOW: the `isAccountBlocked` declaration in `affinity.ts`.

## 2026-10-29 - A models.json baseUrl reaches Claude Code as ANTHROPIC_BASE_URL (senpi#4765)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/query-environment.ts` (new): `claudeCodeQueryEnvironment` builds the variables the lane layers over the subprocess environment. It holds the senpi-compaction variables that used to be inline in `options.ts`, and sets `ANTHROPIC_BASE_URL` to `model.baseUrl` whenever that is not the `CLAUDE_SDK_OAUTH_API_ID` registration sentinel.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/options.ts`: `buildAnthropicSubscriptionQueryOptions` takes `options.env` from `claudeCodeQueryEnvironment`. Both auth lanes already merge `options.env` last, so the user's URL wins over the host's `ANTHROPIC_BASE_URL` (ambient lane) and survives the managed lanes' strip.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-sync.ts`: `configFingerprint` hashes `options.env.ANTHROPIC_BASE_URL`, so a changed models.json baseUrl restarts the resident process. An unset value drops out of the digest, so existing fingerprints stay the same.

### Why

- senpi#4765: a models.json `baseUrl` for `anthropic-subscription` was ignored. The lane spawns Claude Code, which takes its endpoint from `ANTHROPIC_BASE_URL` and keeps the selected login as the credential, but the lane never passed the user's URL.

### Why an extension could not handle it

- This is the extension's own transport; the change lives in it.

### Expected merge conflict zones

- LOW: the `options.env` line of `buildAnthropicSubscriptionQueryOptions` in `options.ts` and the `contextWindow` neighbourhood of `configFingerprint` in `session-sync.ts`.

## 2026-10-29 - Revoke the Claude browser sink before removing it (senpi#4705, fixes #4701)

### What changed

- `claude-cli-browser-capture.ts`: close the watcher and rename the private capture directory before recursively deleting it. A browser helper that already loaded its script cannot recreate the old absolute sink path during removal. Cleanup failures cannot escape `dispose` and discard the login result.
- If rename fails (for example, an open Windows handle), removal still attempts the original path with three bounded filesystem retries. Rename and removal failures emit debug session-log events containing only the directory path.

### Why

- Cancellation can kill the CLI while its browser helper still runs with independent stdio. A late sink creation during recursive deletion produces `ENOTEMPTY`; throwing before `settle` resolves loses the cancellation outcome.

### Why an extension could not handle it

- This is the builtin provider's own browser-capture disposal, called inside its login settlement boundary.

### Expected merge conflict zones

- LOW: `claude-cli-browser-capture.ts`, the `dispose` implementation. No upstream counterpart.

## 2026-10-28 - The Windows BROWSER helper leaves the account dir before it writes the URL (senpi#4654)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-cli-browser-capture.ts`: the win32 `capture` helper leaves the account dir before `setlocal`, so `endlocal` restores `%SystemRoot%`; it never holds the account dir after senpi sees the URL.
- `packages/coding-agent/test/anthropic-subscription-claude-cli-auth-windows.test.ts`: the case cancels the login and awaits `login.result` (the claude child's `close`) before teardown removes its temp root; a child still running 15 s after abort fails the case with its executable named.

### Why

- The bundled `claude auth login` starts `$BROWSER` in its own cwd (the account dir) and does not wait for it. Windows refuses to delete a directory that a live process has as its cwd, so the case's teardown raced both the just-aborted claude child and the helper's `cmd.exe` and failed with EPERM (senpi#4654). The helper leaves the account dir before `setlocal`, so the implicit `endlocal` restores `%SystemRoot%`; it never holds the account dir after senpi sees the URL. The claude child is awaited on its `close` event.

### Why an extension could not handle it

- The helper script is generated inside this builtin extension; nothing outside it controls the helper's cwd.

### Expected merge conflict zones

- LOW: `helperScript` in `claude-cli-browser-capture.ts` (fork-only file).

## 2026-10-28 - The subscription lane rewrites skill roots again (senpi#4518)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/options.ts`: `rewriteSkillsLocations` rewrites the `<rN>` entries of the catalog's `<skill_roots>` table that sit at or under the global skills root (`~/.claude/skills`) or the project skills root (`.claude/skills`), keeping the path below the root. The absolute `<location>` rewrite stays for a catalog without the table. A root is matched by path containment, so a sibling such as `skills-extra` is no longer treated as inside `skills`.

### Why

- Since the catalog lists roots once in `<skill_roots>` and locates skills by `rN/` alias (and since #4456 large catalogs have no `<location>` at all), the old rewrite matched nothing and the lane kept senpi's own skill paths (#4518).

### Why an extension could not handle it

- This file is the extension; the rewrite is part of its `preset-append` assembly.

### Expected merge conflict zones

- None upstream: the directory is fork-only.

## 2026-10-27 - Drive Claude sign-in through the bundled CLI's own auth commands (senpi#4436, S2)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-cli-auth.ts` (new): `startClaudeCliLogin` runs `<claude> auth login --claudeai` (never `--console` or `--sso`) in the account dir with its `CLAUDE_CONFIG_DIR`. It captures the one-click URL through a `BROWSER` helper and the copy-code URL from stdout. A pasted code is normalized and written to stdin as one line, never to argv. Cancel and the 10-minute idle timeout send SIGTERM, then SIGKILL after 5 s. Success requires exit 0 plus `Login successful.`; exit-1 stderr maps to typed reasons.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-cli-auth-status.ts` (new): `auth status --json` is accepted only for `loggedIn: true` with exit 0, `authMethod: "claude.ai"` and `apiProvider: "firstParty"`; `logoutClaudeCli` runs `auth logout`.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-cli-environment.ts` (new): the spawn environment strips the managed auth set (`ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN[_N]`, ...), `CLAUDE_SECURESTORAGE_CONFIG_DIR`, an inherited `CLAUDE_CONFIG_DIR` and `BROWSER`, then pins the account dir and `NO_COLOR=1`.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-cli-process.ts` and `claude-cli-browser-capture.ts` (new): spawn/stop of the CLI, and the per-login private helper (POSIX `sh` or Windows `.cmd`) that only appends its argument to a sink.
- Not wired into `createOAuthConfig().login` yet; that is S5 of senpi#4436.

### Why

- senpi#4436 moves Claude subscription sign-in from the hand-rolled OAuth flow to the CLI's own login, store and refresh. This is the driver the later steps build on. An inherited token or API key would take precedence over the stored claude.ai login inside the CLI, so the strip is part of the driver.

### Why an extension could not handle it

- The driver belongs to this builtin provider's login and account lifecycle, and uses the provider's own executable resolution and environment strip.

### Expected merge conflict zones

- NONE: new files only.

## 2026-10-27 - A lone healthy account is not a re-login recovery target (senpi#3619, senpi#4427)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/oauth-login.ts`: `recoveryTargetName` no longer returns the only slot when the pool holds one account. Its only target is the pool's single `auth_error`-blocked slot. A blank or headless login next to one healthy account now appends `account-2`; a blocked lone slot is still refreshed in place, and typing an existing name still refreshes that slot.

### Why

- Adding a second Claude account with the default name, or through a login with no name prompt (RPC, desktop), overwrote the first, working account. The omo#7084 recovery treated "exactly one account" as a dead account without checking its block state.

### Why an extension could not handle it

- The builtin provider owns its login flow and slot naming; no extension hook runs between the OAuth exchange and the slot write.

### Expected merge conflict zones

- LOW: `recoveryTargetName` in `oauth-login.ts` (senpi#3929 also edits it, adding identity checks).

## 2026-10-26 - Claude account listing reports the block reason too (senpi#4365)

### What changed

- `account-management.ts`: `getProviderAccounts` reports `blockedReason` (`auth_error` | `rate_limit` | `disabled`)
  and `blockedUntil` while an account is blocked, matching the generic account listing; a slot with
  `blockReason: "account_disabled"` is now `blocked` (reason `disabled`, no end time) there too.

### Why

- The 1495 regression asserts both listings return the same descriptors.

### Why an extension could not handle it

- This file is the extension; the change keeps it equal to core's listing.

### Expected merge conflict zones

- None upstream: the directory is fork-only.

## 2026-10-26 - An unanswered attempt on another account keeps the serving account's lineage (senpi#4304, senpi#4318)

### What changed

- `session-turn-attempt.ts`: `createSessionTurnAttempt` takes `servedLineage`, the session's binding from before the attempt. An unanswered attempt on an account other than the one that binding names re-publishes the binding instead of its own retry checkpoint, once the attempt's process is gone: after a failure, a discard, or an abort that closed it. If Claude Code rejected a fork boundary, that boundary is dropped from the binding first (`withoutMissingAssistantUuid`). A process kept after an abort, and any attempt on the serving account, record their own retry checkpoint as before.
- `session-stream.ts`: `createResidentAttempt` reads the binding after restored-binding admission and passes it to the attempt.

### Why

- A prompt cache lives on the account that served the session. A failed attempt on account B replaced the session's binding with B's retry checkpoint. The next request then preferred B, which never served the session, over the recovered account A that holds its cache, and wrote the whole conversation to B (oh-my-openagent#10304). When B was still blocked and the request went back to A, the continuity line still read `account_changed` with `seatChanged: true` (senpi#4304).

### Why an extension could not handle it

- The session binding and the account preference are internal to the builtin's resident session lane.

### Expected merge conflict zones

- LOW: the unanswered-attempt branches of `createSessionTurnAttempt` (`session-turn-attempt.ts`); the `servedLineage` line in `createResidentAttempt` (`session-stream.ts`).

## 2026-10-26 - Attribute billing errors to the attempted Claude account (#4364)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/account-context.ts`: keep safe operational account labels and source kinds with each SDK event/error. Attempt-open logs contain only salted seat/directory digests and source/rule metadata, never slot names or absolute paths.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/auth-attempt.ts`: attach account context to resident and auxiliary events and thrown failures without changing their classification.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/errors.ts`: preserve event account context when constructing SDK result and assistant errors.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/stream-guidance.ts`: name the attempted account and source on billing/extra-usage refusals and offer pin/switch/top-up actions.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/auth-lane.ts` and `guidance.ts`: carry effective CLI/settings/stored pin provenance into the attempted account context and reuse its existing actionable switch guidance. Preserve version-floor hints beside billing guidance.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/auth-lane-boundary.ts`: extract the existing OAuth/store boundary and retain the auth-lane exports, keeping the account-selection owner small as pin provenance is added.

### Why

- A billing refusal did not reveal which managed or ambient account actually served the request. Display names can contain email addresses, so diagnostics and guidance use operational account labels instead. Part of desktop#4753; the reporter's root cause remains unproven.

### Why an extension could not handle it

- The bundled provider owns the selected account before SDK dispatch and reconstructs SDK errors before failover and public-stream rendering. Other extensions cannot reliably attribute overlapping attempts or final failover errors.

### Expected merge conflict zones

- LOW: account context around dispatch, SDK error constructors, and final auth guidance. Preserve raw error classification, usage accounting, and retry behavior.

## 2026-10-25 - Keep Claude Code auto memory out of subscription sessions (senpi#4219)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/auth-attempt.ts`: the shared resident and auxiliary dispatch boundary forces `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` after environment merging and sets inline SDK `autoMemoryEnabled` to false. Neither caller options nor inherited environment can enable Claude Code auto memory.

### Why

- Claude Code loads its private auto-memory index independently of `settingSources`, injecting notes from another tool into the subscription session. The policy is permanently off without a user-facing switch.

### Why an extension could not handle it

- The bundled subscription adapter owns the final child environment and SDK dispatch for every authentication lane.

### Expected merge conflict zones

- LOW: `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/auth-attempt.ts`, immediately before the resident/auxiliary dispatch split.

## 2026-10-24 - An assistant_rewritten decision names the first diverged path (senpi#1975)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-commit-divergence.ts` (new): the semantic projection type, a depth-capped snapshot of the provider-final projection, and a bounded walk that returns the first diverged path: `content.length`, then per block `type`, its semantic fields (`text`, `thinking` / `thinkingSignature`, `id` / `name`), then toolCall `arguments.<path>` (objects dot-separated, arrays `[n]`), then `api` / `provider` / `model`. Only the path leaves the walk, never a value.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-commit-boundary.ts`: `captureProviderFinal` keeps a snapshot of the projection next to its digest, and `commit()` returns `{ outcome, divergedPath? }`. The digest input is unchanged, so stored and sidecar hashes stay comparable.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-registry-wiring.ts`: on `rewritten`, the path goes to `recordPendingFork` and onto the binding-invalidation ledger record.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-registry.ts`, `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-entry-annotations.ts`: entries carry `pendingForkDivergedPath`; a pending fork recorded without a path (compaction) clears it.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-observability.ts`: `ContinuityObservation.divergedPath`, passed through `observeSessionSyncDecision` and logged on `claude_sdk_oauth_session_continuity` when present.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-stream.ts`: the resident attempt passes the entry's path into the observation only when the observed reason is `assistant_rewritten`.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-binding.ts`: `BindingInvalidation.divergedPath?` (records without it still validate).

### Why

- The decision said only that the committed assistant differed from what the provider streamed, not where. Each new member of the rewrite class (#691, #1472) had to be found by hand-diffing transcripts; the path turns the next one into a one-line diagnosis.

### Why an extension could not handle it

- The comparison happens inside the `message_end` commit boundary against the in-flight provider-final capture, which no other extension can see; only the boundary can compute the path.

### Expected merge conflict zones

- LOW: `session-commit-boundary.ts` (`AssistantCommitBoundary`), the `message_end` hunk in `session-registry-wiring.ts`, `annotatePendingFork`, the observation type and log line in `session-observability.ts`, one pass-through in `session-stream.ts`, the `BindingInvalidation` type.
- MEDIUM: the 7925 / 691 / 1472 regressions assert the `{ outcome, divergedPath }` shape.

## 2026-10-24 - Claude SDK requests use their session project (senpi#2848)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/stream.ts`: resident and auxiliary requests, option construction, SDK query dispatch, and lane-settings reads share a strict session-cwd validator. Missing or relative directories fail clearly instead of selecting the host project. Provider registration uses the extension session's directory, and `/btw` and `look_at` forward their context's directory.

### Why

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/stream.ts`: the host directory could select another project's Claude Code memory and disagree with the session's compaction-owner policy. Reported by @jaeheungahn in code-yeongyu/oh-my-openagent#11189.

### Why an extension could not handle it

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/stream.ts`: this is the bundled SDK adapter's own query-options construction.

### Expected merge conflict zones

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/stream.ts`: provider settings resolution and `buildAnthropicSubscriptionQueryOptions` arguments.

## 2026-10-22 - All-accounts refusals are pool verdicts, not auth failures (senpi#2081)

### What changed

- `index.ts`: the provider registers with `ownsAccountSelection: true`, so the generic credential pool no longer wraps the lane. This lane is the one owner of account selection, keeping the pin, the resident account, account order, and per-account and per-model limits.
- `affinity.ts`: `AllAccountsBlockedError.blockReason` is `auth_error` only when every candidate is auth-blocked. A pool where any account waits on a deadline reports that deadline as a temporary block.
- `guidance.ts`: every all-accounts and single-account refusal ends with the credential pool's `ACCOUNT_POOL_REFUSAL_NOTE`, so the outer pool fails the request instead of blocking the outer slot that ran the attempt.
- `errors.ts`: an `HTTP 408` or `HTTP 5xx` result is a transient failure even when its text says "unauthorized".

### Why

senpi#2081: a mixed pool (one revoked account, one briefly rate-limited) was reported as an authentication error, persisted as `auth_error` on every outer slot, and refused all requests until a re-login.

### Why an extension could not handle it

This is the bundled Anthropic Subscription extension itself; the outer pool reads its refusal text before any hook runs.

### Expected merge conflict zones

- The `blockReason` argument at the end of `selectAccount`.
- The closing lines of `allAccountsBlockedGuidance` and `singleAccountUnavailableGuidance`.
- The transient branches near the end of `classifyErrorKind`.

## 2026-10-22 - A damaged seat-digest salt is replaced (oh-my-openagent#10304 follow-up)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/seat-digest.ts`: a salt file that is not exactly 32 bytes is removed (only if it is still the file that was read, by inode) and recreated through the same link-into-place path, instead of being ignored in favour of a process-only salt. On a filesystem without hard links (`linkSync` fails with EPERM, ENOTSUP or ENOSYS) the salt is created directly with an exclusive write, so restarts there keep matching too.

### Why

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/seat-digest.ts`: a truncated salt left on disk sent every later process to the process-only fallback forever, so seat digests never matched across restarts on that install (review LOW 2 on senpi#3947); and an agent dir on a filesystem without hard links never stored a salt at all (the senpi#3947 delta review's LOW).

### Why an extension could not handle it

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/seat-digest.ts`: the salt is private state of this extension.

### Expected merge conflict zones

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/seat-digest.ts`: `readOrCreateSalt` and the new `removeDamagedSalt`.

## 2026-10-22 - A same-turn retry on another seat is reported as a seat switch, and every continuity decision names its seat (oh-my-openagent#10304)

### What changed

- `session-continuity.ts`: `decideFromBinding` keeps the retry checkpoint's decision (the same fork boundary and offset, senpi#1973 and senpi#1974) but labels it `account_changed` when the attempt runs on a different account than the binding. A same-seat retry keeps `timeout_retry`.
- `session-observability.ts`: `ContinuityObservation` gains `seat` (the first 8 hex digits of an HMAC-SHA-256 of the account slot name keyed by a per-install salt, never the name) and `seatChanged` (the attempt runs on another account than the lineage's last one). Both reach the `claude_sdk_oauth_session_continuity` session.log line and the continuity diagnostic.
- `seat-digest.ts` (new): `seatDigest` keys the digest with 32 random bytes created once under the agent dir (`anthropic-subscription/seat-digest-salt`, mode 0600), written whole to a private file and hard-linked into place, so the final name never exists half-written and processes racing on the first use converge on the first salt linked (EEXIST re-reads it), so the same slot name digests differently on two installs and a guessed name (`env`, an email address) cannot be confirmed without the salt. Only decision observations carry a seat; the terminal `failed` observation and the non-resident `disabled` one do not.
- `session-stream.ts`: `createResidentAttempt` computes both from the live entry, the in-memory binding or the restored binding, in that order.
- Tests: `test/anthropic-subscription-seat-digest.test.ts` pins the per-install salt; `test/anthropic-subscription-continuity-retry-checkpoint.test.ts` pins both labels at the same boundary; `test/suite/regressions/1432-anthropic-subscription-failover-reattach.test.ts` and `723-anthropic-subscription-timeout-abort-retry-continuity.test.ts` pin `seatChanged: true` on a failover and `false` on a same-seat retry, and that no slot name reaches the observation.

- Supersedes the label in two older entries of this file: the senpi#1432 entry ("same-turn failover forks at the pre-turn boundary with reason `timeout_retry`") and the #723 retry-checkpoint entry. A checkpoint fork on another account is now `account_changed`; the older entries stay as dated history.

### Why

Prompt caches never cross Anthropic organizations, and each subscription seat is its own organization, so the first request on a new seat writes the whole prefix. A same-turn retry that failed over to another seat was labelled `fork / timeout_retry`, the label of a same-seat retry that reads its cache. In the reported incident every such record read only the 29,319-token system and tool prefix and wrote 0.8-0.9M tokens, and nothing in the logs could tell a seat switch from a same-seat retry or say which seat served it.

### Why an extension could not handle it

The continuity decision and its observation are internal to this builtin.

### Expected merge conflict zones

- `session-continuity.ts`: the `retryCheckpointDecision` call in `decideFromBinding`;
- `session-observability.ts`: `ContinuityObservation` and `emitContinuityObservation`;
- `session-stream.ts`: the imports, the top of `createResidentAttempt` and the `stageContinuityDecision` call;
- `seat-digest.ts` is new.

## 2026-10-21 - Launch-gated Fable 5.5 executable floor (senpi#3893)

### What changed

- `executable-model-support.ts`: reads the optional launch model's Claude Code floor from the one `FABLE55_LAUNCH` block. The floor stays unset until observed; no version is guessed.
- The real-binary regression checks the launch chain key from the moment `released` is flipped, because the key exists only then; before release the default chains contain no 5.5 key at all. Every existing promoted model and every recovery rung remains checked.
- Existing family-wide adaptive/xhigh markers in `options.ts` already cover Fable/Mythos 5.5; the usage-credit classifier is not a per-version allowlist. Focused tests verify the new model remains a non-retryable entitlement rather than an account-wide rate limit. The broader classification design in #3752 remains separate.

### Why

- Prepare launch support without falsely declaring that today's Claude Code supports an unreleased model.

### Why an extension could not handle it

- This builtin owns its executable support evidence and subscription request policy.

### Expected merge conflict zones

- `executable-model-support.ts`: imports and the optional floor entry.

## 2026-10-21 - Separate request context from query billing (omo#10792)

### What changed

- `stream-protocol.ts`: usage updates distinguish a new request, a request delta, and cumulative query billing. A request start clears omitted counters; request updates set `Usage.contextUsage`, and terminal billing updates leave that measurement intact. Outputs start with an explicitly unknown context measurement.
- `stream-events.ts`: routes `message_start` and `message_delta` through their respective request scopes.
- `stream.ts`: SDK assistant snapshots supply request usage only when partial events are absent; their placeholder output counts never overwrite streamed output. Successful and failed terminal results still update all billing counters and costs.

### Why

The SDK may make more than one model request inside one senpi turn. Its terminal `result.usage` sums those requests, so replacing request usage with that sum doubled context and falsely triggered compaction. A result-only stream cannot provide a measured context, so it now falls back to transcript estimation rather than presenting billing as context. First-response identity remains unchanged for downstream transcript deduplication.

The SDK's [cost-tracking contract](https://code.claude.com/docs/en/agent-sdk/cost-tracking) documents that assistant snapshots have accurate input/cache counts but placeholder output counts. Without partial events the snapshot therefore measures prompt context, not a complete output-token count; cumulative terminal output must not be substituted for it.

### Why an extension could not handle it

This is the builtin provider's own SDK boundary. The shared optional usage field is required because billing and context readers must retain different values through the same persisted message.

### Expected merge conflict zones

`stream-protocol.ts` usage mapping, `stream-events.ts` request boundaries, and `stream.ts` assistant/result branches. These are fork-only paths.

## 2026-10-20 - Native-1M models are requested by their plain id; only legacy ids use the [1m] opt-in (senpi#3801)

### What changed

- `context-window.ts` (new): `LEGACY_LONG_CONTEXT_MODEL_IDS` lists the ids whose 1M window is reachable only through Claude Code's `[1m]` opt-in: the rows of the bundled Claude Code catalog with `supports_1m_beta` and without `native_1m` (`claude-3-7-sonnet`, `claude-opus-4-6`, `claude-sonnet-4-0`, `claude-sonnet-4-5`, `claude-sonnet-4-6`), pinned against the installed binary by `test/suite/regressions/3801-subscription-legacy-long-context-catalog.test.ts`. `sdkModelId` (moved here from `options.ts`, with `CLAUDE_CODE_DEFAULT_CONTEXT_WINDOW`) adds `[1m]` only for those ids while the opt-in is available; `plannedContextWindow` caps only those ids at 200k after a refusal; `asksLegacyLongContext` tells whether a built request asked for the opt-in.
- `options.ts`: while senpi owns compaction, the SDK child gets `CLAUDE_CODE_MAX_CONTEXT_TOKENS=<planned window>` and `DISABLE_COMPACT=1` next to `CLAUDE_CODE_TOTAL_TOKENS_REMINDER=off`. With `DISABLE_COMPACT` set, Claude Code takes that variable over every model rule of its own, so it plans the window senpi plans; its native compaction was already off through `autoCompactEnabled`. `compactionOwner: "sdk"` gets none of the three.
- `index.ts`: `anthropicSubscriptionModels` plans every model with `plannedContextWindow`, so a native model keeps its catalog window after a refusal.
- `long-context-retry.ts` (new, moved out of `auth-lane.ts`): `sdkFailure`, `visibleSdkMessage` and `retryAtStandardWindowOnce`, which now takes whether the attempt asked for the opt-in. `classifyForRequest` reads a long-context refusal on any other request as an ordinary non-retryable failure.
- `auth-lane.ts`: the ambient retry and the failover classifier use the request shape of the attempt they judge, so only a legacy `[1m]` request records a refusal or retries at 200k.
- `long-context.ts`: the persisted state carries `version: 2`; a state without it (written before this change, possibly by a native-model request) is ignored and removed on first read.
- `session-sync.ts`: the config fingerprint also hashes the planned window passed to Claude Code, which it reads once at spawn, so a switch to a model planned at another window restarts the resident process at that window.
- `session-registry-wiring.ts`: imports `sdkModelId` from `context-window.ts`.

### Why

senpi#3408 asked for 1M with `[1m]` on every model above 200k. On Claude Code that suffix sends the legacy `context-1m-2025-08-07` beta, which a subscription without extra usage refuses ("Extra usage is required for long context") even for models whose 1M window is native on every plan. The refusal then capped every model at 200k for 6 hours.

### Why an extension could not handle it

This is the anthropic-subscription builtin's own request options, model registration, refusal state and retry policy.

### Expected merge conflict zones

- `options.ts`: the imports and the compaction-owner env block;
- `index.ts`: `anthropicSubscriptionModels` and the imports;
- `auth-lane.ts`: the imports, the ambient branch and the `runFailover` call (`runAttempt`, `classify`);
- `long-context.ts`: `load` and the persisted write in `markLongContextRefused`;
- `session-sync.ts`: the fingerprint toolset hash;
- `session-registry-wiring.ts`: the imports.

## 2026-10-19 - Single-account guidance follows the pin's source and the block's cause (senpi#3672)

### What changed

- `affinity.ts`: `AffinityOptions.pinSource` (`cli` | `settings` | `stored`); with account fallback off, `UnavailableAccount.pinnedBy` records it when the one account is a pin. `auth-lane.ts` passes `cli` for a request pin and `settings` or `stored` from the managed pool; `account-command.ts` passes the source it already computes.
- `guidance.ts` (`singleAccountUnavailableGuidance`): the switch line depends on the pin's source. A CLI pin says to start a new session with another `--claude-account`; a settings pin names `anthropicSubscriptionProvider.pinnedAccount` (or `SENPI_CLAUDE_SDK_OAUTH_PINNED_ACCOUNT`); a stored pin, the session's own account, or the order head keeps `/claude-account pin`.
- `guidance.ts`: an auth-blocked account leads with `/login` and calls its time "Next automatic re-check", as the pool-wide guidance does, instead of "Wait until ..., when this account can serve again". A rate-limited account is unchanged.
- Documented and tested: an account that is not configured carries no cause words, so the credential-pool classifier returns `fail_request` rather than a rate-limit cooldown.

### Why

Review follow-ups to #3473. `/claude-account pin` only writes the stored pin, which a CLI or a settings pin outranks (`resolveClaudeAccountPin`), so that advice did nothing for those users. Waiting never fixes an auth block. A missing account cannot come back on a cooldown, so failing the request is the right verdict; it is now pinned by a test.

### Why an extension could not handle it

This is the builtin extension's own guidance and account selection.

### Expected merge conflict zones

`guidance.ts` `singleAccountUnavailableGuidance`, `affinity.ts` `selectAccount` and `AffinityOptions`, `auth-lane.ts` `managedPool`; fork-only files.

## 2026-10-19 - A reply records its Anthropic message id as responseId (oh-my-openagent#10547)

### What changed

- `stream-events.ts`: `applyStreamEvent` copies `message_start`'s `message.id` to the assistant message's `responseId` when the id is present.
- `stream.ts`: an SDK `assistant` message sets `responseId` from `message.message.id` when the stream has not set it, so a result-only turn (no stream events) carries it too.
- Turn identity rule: a senpi assistant message is one Anthropic response (the SDK turn ends at the first `tool_use` through the PreToolUse deny hook; tool-less requests run `maxTurns: 1`). Its `message.id` identifies the turn in both stores, because Claude Code writes the same id as `message.id` on every transcript line of the response. The first id wins on both lanes (`??=` in `applyStreamEvent` and in the `assistant` branch), so they can never record different ids.

### Why

The Claude Agent SDK persists every turn to `~/.claude/projects`, and senpi's resume path needs that transcript, so the copy stays. The OmO desktop Usage page reads both stores and counted each OmO turn twice, once as OmO and once as Claude Code. The Anthropic message id is the only value both records share; with it on the OmO side, a reader drops the Claude Code copy exactly. `entrypoint: "sdk-ts"` cannot be used instead, because other Agent SDK hosts (the desktop's own Claude Code driver) write it too.

### Why an extension could not handle it

This is the builtin extension's own stream mapping.

### Expected merge conflict zones

`stream-events.ts` `applyStreamEvent`, the `message_start` branch; `stream.ts`, the SDK message loop's `assistant` branch. Both fork-only files.

## 2026-10-18 - A compiled build finds Claude Code shipped beside its executable (senpi#3639)

### What changed

- `executable.ts`: `ExecutableDeps.executableDir` (default `dirname(process.execPath)`). When the build is compiled, after the embedded and resolver probes, each platform candidate is also checked under `node_modules` in that directory, and an accepted one is the `bundled` source, so a strictly newer `claude` on PATH still wins (#2033). A build that is not compiled never looks there.

### Why

A compiled build bundles `@anthropic-ai/claude-agent-sdk`, so `import.meta.resolve` of the SDK throws inside the binary and the resolver never reaches a platform package on disk. A distribution that ships Claude Code beside a compiled engine (OmO desktop, sisyphuslabs/omo-desktop-app#3145) had no way to have it found except `CLAUDE_CODE_EXECUTABLE`, which hides a newer user install.

### Why an extension could not handle it

This is the builtin extension's own executable lookup; the resolver order is the contract.

### Expected merge conflict zones

`executable.ts` `acceptBundled` and the `ExecutableDeps` type; fork-only file.

## 2026-10-16 - A transient failure never rotates or blocks an account (senpi#3466)

### What changed

- `failover.ts`: a transient classification (`overloaded`, retryable `other`) is retried on the same account up to `TRANSIENT_RETRIES_PER_TURN` times, then the classified error is thrown. It no longer falls through to `blockedAccount`/`persistBlock`, so no account is blocked and no other account is attempted. A post-delta transient also throws without a block.
- `failover.ts` + `usage-limit-block.ts` (`isConfirmedAccountUsageLimit`) + `auth-lane.ts`: only a verdict that the account cannot serve anyone is written to the shared credential record: a confirmed account-level usage limit (Claude Code's anchored prose or `blocking_limit`, under no status other than 429), a billing or organization refusal, or a rejected token. Every other session then leaves the spent account, which is right. A plain rate limit and a one-model limit still rotate this turn, but the block is kept in memory for the session that hit it only (`sessionKey`, passed from `auth-lane.ts`; a request with no session id keeps the shared block as before); another session on the account keeps using it and finds out on its own request. A success clears the session's own block. Elapsed session blocks of every session are pruned on each turn.
- `account-management.ts`: `unblockProviderAccount` also calls `forgetSessionBlocksFor`, so `/claude-account unblock` lifts session-scoped blocks in every session.
- `usage-limit-block.ts`: `rapid_refill_breaker` is no longer a confirmed account verdict; it keeps the short, session-scoped block.
- Accepted trade-off: an account that keeps failing transiently never fails over to another account in the pool. The turn fails after the bounded retries and the session's own retry, then model fallback, take over. A session prefers the account its transcript lives under and model fallback stays on that account, so if one account alone keeps failing transiently, the session stays broken until the outage ends or the user switches accounts with `/claude-account`. 529s and network failures are almost always provider-wide or local rather than per account, so this is accepted for the hotfix; rotating after N failed turns on one account is a follow-up.

### Why

- Each rotation made the next request on the new account write the whole conversation to a cold cache (about $4 at 850K on Opus 5.5), and the persisted block moved every other session off a healthy account at its next turn. Offline, four accounts with two overloading gave one turn of max20 x3, max5 x1, proA. Regression: the rewritten cases in `test/suite/regressions/2891-anthropic-subscription-account-stickiness.test.ts` (three fail on `main`).

### Why an extension could not handle it

- This is the extension; account rotation lives in its failover module.

### Expected merge conflict zones

- LOW: the transient branch inside `runFailover`.

## 2026-10-16 - An account usage limit blocks the account until its reset (senpi#3462)

### What changed

- `usage-limit-block.ts` (new) + `failover.ts`: `blockedAccount` blocks a spent account until its limit resets, read from an explicit Retry-After, then the reset the message names, then the latest reset among the account's fully used windows in `subscriptionLimits` (from the SDK's `rate_limit_event`). A long block is taken only for Claude Code's own usage-limit error: the message starts with "You've hit/reached your [session|5-hour|daily|weekly|monthly|usage] limit" or "Claude AI usage limit reached", or carries `blocking_limit`/`rapid_refill_breaker`, and names no status other than 429. It never lasts past the limit's own window (5-hour/session 5 h, daily 24 h, weekly 7 d, monthly 31 d, unnamed 5 h; then the 48 h ceiling). Everything else keeps the `60 s x 2^attempt` block.
- `failover.ts`: an account that serves a turn has any stored usage or rate-limit block cleared (an auth block keeps its re-probe). The clear is best-effort: a store failure is logged and never fails or replays the finished turn. A block records when it was stored (`blockedAt` on the slot and in `slotState`), and a success clears only a block stored before its attempt started, so a long turn never lifts a newer block another session wrote meanwhile.
- A `blocking_limit` / `rapid_refill_breaker` reason anywhere in the text takes the long block whatever the prose says: it is Claude Code's structured verdict on a spent subscription, appended by `sdkResultFailure`.
- `account-management.ts` / `account-command.ts`: `/claude-account unblock <id>` lifts a usage or rate-limit block by hand; auth blocks still need a login or the re-probe.

### Why

- Claude Code's usage-limit prose carries no Retry-After, so every spent account was blocked for 60 s. A pinned account outranks the account the session moved to (`affinity.ts`), so after each 60 s block the session retried the spent account, failed, and fork-resumed its healthy account again. omo#10304 measured that fork at 0.8-0.9M cache-write tokens. Regression: `test/suite/regressions/3462-anthropic-subscription-usage-limit-reset-block.test.ts` (10 of 20 turns retried the spent account on `main`, 0 now).

### Why an extension could not handle it

- This is the extension; the block duration lives in its failover module.

### Expected merge conflict zones

- LOW: the tail of `blockedAccount` and the success return in `runFailover` (`failover.ts`); the `/claude-account` action list.

## 2026-10-15 - Transport image elision is hash-neutral in the sent stream (senpi#2768)

### What changed

- `core/image-elision-placeholder.ts` (new; `IMAGE_ELISION_PLACEHOLDER` moved here and re-exported from `core/messages.ts`): `elideOldImages` now replaces a run of elided images with one placeholder that names each image by a 12-hex digest of its bytes (`[Image elided: ...] (image ids: a, b)`), replacing `dedupeConsecutivePlaceholder` for elision. `BLOCKED_IMAGE_PLACEHOLDER` is unchanged.
- `sent-image-slots.ts` (new) + `session-sync.ts`: `sentMessageHashes` digests every image as `{type:"image", id}` and every elision placeholder as the ids it names. An elided image therefore hashes exactly like the image it replaced. A different image, a missing image, or a changed text or tool output still diverges.

### Why

- The transport image budget (24 MB) swaps older images for a placeholder as new ones arrive. The resident SDK session already holds every image it was sent, so the swap changes nothing it receives. Hashing it read as `sent_stream_diverged`, flattened the session, and re-sent the whole history with a full prompt-cache miss. Computer use makes this happen on most turns, because a screenshot may carry up to 5 MB inline. Measured over 30 screenshot turns with the real functions: 24 of 29 turns diverged at 4 MB per screenshot on `main`, 8 of 29 with the stepped cutoff alone, 0 with this change. Regression: `test/suite/regressions/2768-anthropic-subscription-elision-hash-neutral.test.ts`, including controls that a rewritten caption, an image replaced by different bytes, and a removed image still report `sent_stream_diverged`.
- Side effect: the branch-derived hashes recorded for persisted restarts (`session-registry-wiring.ts`, from `convertToLlm`, which never elides) now agree with the transport-derived hashes on image-heavy sessions.

### Why an extension could not handle it

- The sent-stream digest lives in this extension. The placeholder ids have to be written where the elision happens (`core/messages.ts`); without them, a digest cannot tell an elided image from a different one.

### Upgrade note

- Hashes of messages that carry images change format. A resident or persisted binding recorded by an older build sees one `sent_stream_diverged` cold seed on its first image-bearing turn after the upgrade, then continues normally.

### Expected merge conflict zones

- LOW: the two `content:` lines in `sentMessageHashes`; the elided-message `map` in `elideOldImages` (`core/messages.ts`).

## 2026-10-14 - Auth blocks are re-probed on a timer instead of waiting for a token write (senpi#3264)

### What changed

- `failover.ts`: an `auth_error` block now carries `blockedUntil = now + AUTH_BLOCK_REPROBE_MS` (15 min, `credential-pool/auth-reprobe.ts`) instead of no expiry.
- `affinity.ts`: an account is blocked only while `blockedUntil` is in the future; `clearExpiredBlocks` clears elapsed auth blocks too, and an auth block persisted before this change (no `blockedUntil`) clears at once so the next request probes it.
- `auth-block-recovery.ts` / `auth-lane.ts`: recovery also runs for a recoverable account whose re-probe is due, even while a sibling can serve, so a probe never re-sends the rejected token when the saved grant can still refresh. With no usable account every recoverable account is recovered, as before.
- `guidance.ts`, `account-command.ts`, `account-management.ts`: auth blocks show their re-check time instead of "until re-login".

### Why

- A lead session stayed down ~12 h after every account was marked `auth_error` with quota left on all of them: the token was refreshed outside this process (config-dir lane), and an auth block cleared only on a token write. Regressions: `test/suite/regressions/3264-auth-block-reprobe.test.ts`, the new due-refresh case in `2926-anthropic-subscription-auth-block-refresh-recovery.test.ts`.

### Why an extension could not handle it

- This is the extension; the block lifecycle lives in its failover and affinity modules.

### Known trade-off

- This lane has no half-open lease, so every session sees an auth block expire at the same `blockedUntil`; a still-dead token costs about one fast 401 per live session every 15 minutes, each re-blocking. Grant redemption stays once-per-grant because `recoverSlot` re-checks under `store.modify`.

### Expected merge conflict zones

- LOW: `blockedAccount` in `failover.ts`; `isAccountBlocked`/`clearExpiredBlocks` in `affinity.ts`; the candidate filter in `recoverAuthBlockedSlots`.

## 2026-10-14 - Imported accounts remember their source grant (senpi#3259)

- `accounts.ts`: `AccountSlot.importedFrom` (optional) holds the digest of the direct-`anthropic` OAuth grant an account was copied from by the core auth.json migration (`core/anthropic-oauth-migration.ts`). It survives token refresh (slots are rebuilt by spread), so the copy runs once and the source is retired only after the copy is read back. No behaviour in this extension reads it.
- Expected conflict zones: the `AccountSlot` type only.

## 2026-10-08 - An auth-blocked account recovers once through its saved grant (senpi#2926)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/auth-block-recovery.ts` (new): before account selection, when no account can serve the request, each stored slot blocked with `auth_error` that still holds refresh material redeems that grant once under the auth.json lock. Success stores the new token and clears the block; a grant the token endpoint rejects stays blocked. Either way the slot records `authRecoveryGrant`, a digest of the grant it must not redeem again (the rejected one, or the one the recovery produced), so one auth block gets at most one recovery. A throttled or unavailable token endpoint records nothing and is retried on the next request.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/auth-lane.ts`: `queryWithAuthLane` runs that recovery before `runFailover` and takes the re-read pool; when the recovery failed only transiently and still no account is usable, the request fails with the classified refresh error (retryable) instead of "blocked until re-login". A healthy sibling serves the request without any refresh of the blocked slot.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/refresh-failure.ts` (new): the token-endpoint failure classification (`refreshFailure`, `isGrantRejected`) moved out of `auth-lane.ts` unchanged, shared by the lane refresh and the recovery.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/accounts.ts`: `AccountSlot.authRecoveryGrant`, `authGrantDigest`; `upsertAccount` (re-login) clears the recovery marker with the block stamps.

### Why

- An `auth_error` block was kept until re-login (`affinity.ts` `isAccountBlocked` / `clearExpiredBlocks`), and `selectAccount` excluded the slot before `prepareSlot` could refresh it. A slot whose access token failed while its saved refresh token was still accepted therefore dead-ended every request with "All Claude accounts ... are currently blocked (authentication error)" although redeeming its own grant recovered it (senpi#2926).

### Why an extension could not handle it

- Account selection, block state and the refresh lane are owned by this builtin; there is no hook between the stored pool and account selection.

### Expected merge conflict zones

- LOW: `auth-lane.ts` `queryWithAuthLane` (before `runFailover`), `accounts.ts` `AccountSlot` and `upsertAccount`.

## 2026-10-09 - A rebuilt Anthropic Subscription prompt is a cacheable prefix of the next one (senpi#2982, senpi#2891)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/prompt-bridge.ts`: `buildPromptBlocks` takes `{ cacheBreakpoint: "5m" | "1h" }`; when set, the last replayed-history TEXT block carries `cache_control: { type: "ephemeral", ttl }`, before `CONVERSATION_HISTORY_CLOSER` (now exported). Claude Code drops a breakpoint on an image, so a history ending in a screenshot still gets one. The closer, recovered tool results, the instruction and the current message stay after it. `buildDeferredPromptStream` builds the prompt each time it is iterated, so a failover retry gets a full prompt for its own lane.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/prompt-cache-ttl.ts` (new): `pinOneShotPromptCacheTtl` sets `CLAUDE_CODE_PROMPT_CACHE_TTL` on a one-shot query and returns it for the breakpoint: `FORCE_PROMPT_CACHING_5M` wins and pins `5m` (Claude Code reads it first), then an explicit `CLAUDE_CODE_PROMPT_CACHE_TTL`; the managed lanes (`oauth-slots`, `config-dir`) otherwise pin `1h` (Claude Code's subscription default), and the ambient lane pins nothing, so it gets no breakpoint. Known limits: the ambient lane (a `claude` CLI login with no managed accounts) still re-sends without a cache read; a turn with 10 or more parallel tool calls can push the next breakpoint past the API's ~20-block lookback; and once a session has more than 8 distinct history images, a new image replaces an older one with a note, which changes earlier history for that turn.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/prompt-directive-dedupe.ts`: `dedupeUltraworkBlocks` collapses a history directive only when it is byte-identical to the directive just before it, so a changed directive is kept in full and the newest wording is always present; it never collapses after the closer (the current message keeps its directive), and it preserves other block fields (`cache_control`). It used to keep only the LAST copy.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/stream.ts`: the one-shot path (resume off, or no session) pins the cache lifetime in `buildOptions` for the attempt's lane and builds its prompt with that breakpoint through `buildDeferredPromptStream`; the `disabled`/`resume_mode_off` observation carries `settingSource`.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/settings.ts`: `resumeModeSource(settings)` reports which layer set `resumeMode` (`env`, `project`, `global`).
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-observability.ts`: `ContinuityObservation.settingSource`, also written to the session log.

### Why

- With resume off every turn is a fresh query whose prompt replays the whole conversation, and Claude Code's own breakpoints sit after the per-turn tail, so no earlier request ever wrote a cache entry that the next one starts with: a community session wrote ~330K cache tokens on each of 136 turns. The history itself only grows by appending, so a breakpoint at its end makes request k a cache-readable prefix of request k+1. Keeping the last directive copy broke that prefix whenever a new ultrawork prompt arrived, and rebuilding text blocks dropped the breakpoint. Claude Code forwards a `cache_control` set on our user-message block. On subscription auth it marks its own breakpoints 1 hour, and the API rejects a longer lifetime after a shorter one, so ours must match: Claude Code 2.1.292 captured against a local endpoint with senpi's shipped options (string system prompt, a custom tool) sends exactly four breakpoints (two system, ours, its trailing one), all with the pinned lifetime. Four is the API maximum, which the capture test pins. Resume off is only ever set by the user, so the existing once-per-session notice now names where.

### Why an extension could not handle it

- The prompt is assembled inside this builtin lane.

### Expected merge conflict zones

- LOW: `buildPromptBlocks`, `dedupeUltraworkBlocks`, `buildOptions` and the one-shot `queryWithAuthLane` call and the `disabled` observation in `stream.ts`, `loadAnthropicSubscriptionProviderSettings`.

## 2026-10-09 - A session keeps its account through transient errors (senpi#2891)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/failover.ts`: `runFailover` retries a transient failure (`overloaded`, or a retryable `other`: network errors, `server_error`) on the SAME account with a budget of `TRANSIENT_RETRIES_PER_TURN` (2) per turn, not per account, and a doubling delay from `TRANSIENT_RETRY_DELAY_MS` (1 s, abortable), before blocking it and rotating. Usage limits, rate limits, auth and billing failures still rotate at once. New options: `sleep` (injectable wait) and `signal`.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/affinity.ts`: `selectAccount` takes `preferredAccount`, the account the session's SDK transcript lives under; it is chosen after a valid pin and before HRW order while it can serve the model.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/auth-lane.ts`: `AuthenticatedQueryInput.preferredAccount` is passed to selection, and the request signal to `runFailover`.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-stream.ts`: the resident path prefers the live session's or restored binding's account.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-continuity.ts`: on the config-dir lane, a live session whose account differs from the serving account flattens (`cross_root_unsupported`) instead of attempting a reattach that fails with "No conversation found".

### Why

- On the config-dir lane every change of serving account re-sends the whole conversation, because each account has its own `CLAUDE_CONFIG_DIR` transcript root. One transient error rotated the session away (blocking the account for 60 s) and HRW order moved it back on the next turn: two full re-sends per blip. A reporter measured 137-196 such re-seeds per day after one pinned account was hard-limited. A replayed day of 200 turns with 10 overloads and one limit moved accounts 22 times before this change and once after it.

### Why an extension could not handle it

- Account selection, failover and continuity decisions are internal to this builtin lane.

### Expected merge conflict zones

- LOW: `runFailover`'s catch block, `selectUnblocked`, `queryWithAuthLane`'s `selectFn`, `residentAuthLaneMessages`, and the head of `decideFromState`.

## 2026-10-09 - The session stream applies backpressure instead of overflowing (senpi#2822)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/bounded-queue.ts`: `push` no longer throws at capacity; `writable()` resolves once fewer than `capacity` values wait (or the queue ended), and `next`/`close`/`fail` release waiting producers.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-registry-pump.ts`: the pump awaits the active turn's `writable()` before it reads the next SDK message; `SessionTurnRequest` carries it.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-turn-types.ts`: `ActiveTurn.writable`.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-turn-attempt.ts`: passes the queue's `writable` and closes the queue when the consumer stops reading, so the pump is never left waiting.

### Why

- A long streamed tool call (a `team_create` spec, a large `write`) produced more than 256 SDK events before the consumer pulled; `push` threw inside the SDK message callback, the query failed after visible output, and failover marked it `no-turn-retry` (a failure after a visible delta is never retried, to avoid duplicating output), so the tool call was lost (senpi#2822). With backpressure the buffer holds at most `capacity` plus one pump step (the pre-replay flush, itself capped at 64), and nothing throws.

### Why an extension could not handle it

- This is the builtin anthropic-subscription extension's own pump and queue.

### Expected merge conflict zones

- LOW: `runPump` loop in `session-registry-pump.ts`; the attempt generator in `session-turn-attempt.ts`.

## 2026-10-07 - A restored binding with no recorded assistant turn is never resumed unchecked (senpi#2858)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-reattach.ts`: `verifyRestoredTranscript` returns false for a binding with `lastAssistantUuid: null` instead of true without looking at the transcript. `admitRestoredBinding` then forgets the binding and the session is rebuilt (flatten) instead of plain-reattaching.

### Why

- `lastAssistantUuid` is null when Claude Code rejected the newest assistant's boundary (senpi#1958). The skip let such a binding, restored after a restart or crash, plain-reattach to an SDK session the transcript never proved. The store keeps only the newest boundary (`bindingFromStored` maps none when it is null), so the transcript has nothing to verify such a binding against. Found in the review of #2749 (senpi#2858).

### Why an extension could not handle it

- Restored-binding admission and the SDK transcript lookup are private to this builtin provider.

### Expected merge conflict zones

- LOW: the `lastAssistantUuid === null` line of `verifyRestoredTranscript`.

## 2026-10-04 - `compactionOwner` provider setting (senpi default, sdk opt-out)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/settings.ts`: new `compactionOwner` (`"senpi"` | `"sdk"`) in `anthropicSubscriptionProvider`, env override `SENPI_CLAUDE_SDK_OAUTH_COMPACTION_OWNER`, same precedence and invalid-value handling as `resumeMode`. `resolveCompactionOwner` holds the one default: unset means `"senpi"`. Consumed by `options.ts`, `stream.ts` and `compaction/lane-policy.ts`.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/options.ts`: the session-scoped inline settings pin `autoCompactEnabled: false` while senpi owns compaction and `true` only for `"sdk"`, so a session has exactly one compaction owner. While senpi owns, the options also carry `env: { CLAUDE_CODE_TOTAL_TOKENS_REMINDER: "off" }`: Claude Code's per-turn token reminder changes the prompt every turn (measured in another direct Agent SDK integration on this lane: about 3.7% prompt-cache reuse with it, about 97% without, at a 200K window and a 0.75 compaction threshold), and senpi's compaction carries its own budget reminder.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/auth-lane.ts`: both env assignments (ambient and managed slot) layer `options.env` from `buildOptions` over the environment they build, so the lane overlay reaches the subprocess without dropping auth variables.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-sync.ts`: `configFingerprint` hashes `options.settings` into `toolsetHash`. The owner is fixed into the resident process at spawn, so a mid-session owner change fails the fingerprint (`toolset_changed`) and the next turn reattaches with the new setting instead of continuing as a delta on the old process. Persisted restart bindings re-fingerprint once after upgrading, like a `HOST_TOOL_POLICY_FINGERPRINT` bump.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/stream.ts`: while senpi owns compaction, a native `compact_boundary` fails the turn with `NATIVE_COMPACTION_WHILE_SENPI_OWNS` instead of being mirrored, so Claude Code can never silently take over compaction mid-turn. The stopped turn also forgets the session's continuity binding (after the attempt's unwinding re-published a retry checkpoint), so the next turn rebuilds the resident session from senpi's own history instead of resuming the transcript Claude Code just rewrote.
- `docs/providers.md`: the lane's compaction contract, settings list and env table.

### Why

- Maintainer decision on #2749: senpi owns the lane's compaction by default, `"sdk"` stays the explicit opt-out (senpi#2746). With both sides enabled, senpi's between-turn trigger and Claude Code's native trigger race on estimates, so ownership is exclusive, and the review required one owner per turn even across a mid-session toggle. See `compaction/changes.md` (same date).

### Why an extension could not handle it

- The provider settings block, the query options, the subprocess environment and the resident-session fingerprint are all private to this builtin provider.

### Expected merge conflict zones

- LOW: `parseProviderSettings` / `parseEnvironmentSettings` return objects in `settings.ts`; the `settings`/`env` lines of `buildAnthropicSubscriptionQueryOptions` in `options.ts`; the two `options.env` assignments in `auth-lane.ts`; the `settings` field of `configFingerprint` in `session-sync.ts`; the `compact_boundary` branch and the `forgetBinding` line of the catch in `stream.ts`.

## 2026-10-02 - A one-model usage limit blocks only that model on the account (senpi#2555)

### What changed

- `errors.ts`: `classifySdkError` sets `modelFamily` on a `rate_limit` whose text names the family it binds (`rateLimitModelFamily` in `core/credential-pool/model-scope.ts`: "Fable limit", "Fable 5 limit", "Fable weekly limit", "Opus limit", "Sonnet limit").
- `accounts.ts`: `AccountSlot` and env `SlotState` carry optional `modelBlocks` (`{ [family or model id]: { blockedUntil } }`); `upsertAccount` (re-login) clears them with the other block stamps.
- `failover.ts`: `runFailover` takes the requested `model`. A family-scoped rate limit writes a model block that lasts until the reset Claude Code states (`usageLimitResetMs`, capped at 48 h; the exponential default when no reset is given) instead of `blockedUntil`/`blockReason` on the account; `persistBlock` stores it on the stored slot or the env `slotState`.
- `affinity.ts`: `selectAccount` takes `model`; an account blocked only for another model stays eligible (`isBlockedFor`). `clearExpiredBlocks` also drops expired model blocks. When every account is out for the requested model and at least one of them only for that model, `AllAccountsBlockedError` says "have hit the usage limit for model <id> until <iso>" (and carries `limitedModel`), which the fallback chain reads as a model-scoped limit.
- `auth-lane.ts`: `queryWithAuthLane` takes `model` and passes it to selection and failover; `stream.ts` and `session-stream.ts` pass `model.id`.
- `account-command.ts`: `/claude-account list` shows "blocked for fable until <iso>" for a model block.

### Why

- The unified rate-limit headers name the exceeded window: `five_hour`/`seven_day` bind the account, `seven_day_opus`/`seven_day_sonnet`/`seven_day_overage_included` one family, and Claude Code renders that into "session limit" / "weekly limit" vs "Opus limit" / "Sonnet limit" / "Fable limit". Every rate limit was stamped on the account, so an exhausted Fable quota made Opus and Sonnet on the same account unusable until the block expired (oh-my-openagent#9421). Account-wide windows, auth failures and disabled accounts keep blocking the account.

### Why an extension could not handle it

- Account selection, failover and the stored block state are private to this builtin provider.

### Expected merge conflict zones

- LOW: `blockedAccount`/`persistBlock`/`usable` in `failover.ts`, `selectUnblocked`/`clearExpiredBlocks`/`AllAccountsBlockedError` in `affinity.ts`, the `selectAccount`/`runFailover` call in `queryWithAuthLane`, `slotStatus` in `account-command.ts`.
- All production paths are fork-only.

## 2026-10-13 - Cold seeds stop re-sending answered tool images, and a mid-turn replay says there is no new user message (senpi#2768)

### What changed

- `cold-seed-images.ts`: a tool image that a later assistant message already answered is no longer re-sent in a cold seed; it becomes `coldSeedImageText.answered` (`[image returned earlier by the <tool> tool, id=<id>: already seen earlier in this conversation; run the tool again if you need it]`) in its own turn. Pending tool images are labeled `[image returned by the <tool> tool to your own call (tool output, not a user attachment)]`; the user's own uploads from finished turns are labeled `coldSeedImageText.userHistory`, and an upload in the turn still in progress stays unlabeled. The cap (8) ranks only the images still replayed: user uploads first, then the newest.
- `prompt-bridge.ts`: a replay with no new user message whose history ends with a tool result (a model switch or fallback in the middle of a turn) closes with `CONTINUE_TURN_INSTRUCTION` instead of "respond to the user message below", and passes `inProgressTurn` to `replayHistoryImages` so that turn's own images count as current work.

### Why

- A cold seed packs the whole history into one user message. With up to 8 earlier tool screenshots in it, the model answered plain questions as if the user had just sent those images ("checking the 8 images you sent"); in a mid-turn replay it read its own just-generated images as a new upload ("the 6 images you newly sent").

### Why an extension could not handle it

- This is the anthropic-subscription lane's own replay builder; nothing outside the lane assembles the cold-seed prompt.

### Expected merge conflict zones

- `cold-seed-images.ts`: `coldSeedImageText`, `collectOccurrences`, `replayHistoryImages`.
- `prompt-bridge.ts`: the closing instruction in `buildPromptBlocks`.

## 2026-10-01 - Cold seed replays tool-read images as tool output, deduplicated and capped (senpi#2490)

### What changed

- New `cold-seed-images.ts`: `replayHistoryImages` rewrites the image entries of a cold-seed history. A tool-result image is preceded by `[image returned by the <tool> tool (tool output, not a user attachment)]`; identical decoded bytes (sha256) are sent once and later occurrences become a text reference to the first; at most `MAX_REPLAYED_HISTORY_IMAGES` (8) distinct historical images are replayed, the user's own uploads first and then the most recent tool images, the rest becoming a one-line note; image data that is empty or not base64 at all is dropped with a note. Line-wrapped, URL-safe or unpadded base64 is accepted, hashed by its decoded bytes, and a kept image is replayed re-encoded as canonical standard base64. Entries with no data or an unsupported media type keep the shared mapper's existing placeholder.
- The rewrite applies to every whole-conversation replay `buildPromptBlocks` builds: the resident lane's cold seed / flatten (`session-stream.ts`) and the non-resident lane, which rebuilds the whole conversation on every turn (`stream.ts`).
- `prompt-bridge.ts`: `buildPromptBlocks` passes each history message's rewritten content (when it holds an image) to the shared mapper. The final user message is not history and is unchanged, so a fresh re-attachment still goes out.
- `content-blocks.ts`: exports `isSdkImageMediaType` so the replay selects only images the mapper would send.

### Why

- `buildPromptBlocks` appended every historical tool-result image as a bare image block inside the single cold-seed user frame, with no provenance and no dedup. One upload read five times became six images; the model took the reads for new user uploads, read them again, and each later cold seed replayed the new reads too (observed 2 -> 4 -> 8 -> 10).

### Why an extension could not handle it

- The flatten payload is built privately inside this builtin provider; no extension hook sees the SDK content blocks.

### Expected merge conflict zones

- LOW: the history loop in `prompt-bridge.ts` `buildPromptBlocks` (the `replayedImages` lookup) and the export block of `content-blocks.ts`. `session-sync.ts` (resume deltas) is untouched.
- All production paths are fork-only.

## 2026-10-01 - A rejected cold-seed calibrates the next one (senpi#2480)

### What changed

- `cold-seed-budget.ts`: `parseReportedOverflowTokens` reads the count a rejection names (Claude Code's `~N tokens (limit M)`, the API's `N tokens > M maximum`, this lane's own `about N tokens, limit M`). `markColdSeedOverflow` now takes the bytes/4 estimate of the rejected re-send and the senpi session id: it persists `{ estimatedTokens, reportedTokens, reportedLimit }` in the marker's details and remembers `reportedTokens / estimatedTokens` (clamped to `[1, 8]`, only ever raised) as that session's calibration. `coldSeedOverflow(model, estimatedTokens, calibration)` refuses when the calibrated estimate exceeds the window; without a calibration it is the bytes/4 floor it always was.
- `cold-seed-budget.ts`: the lane's own refusal ("The conversation is too long to resend (about N tokens, ...)") never feeds calibration, because it restates the current ratio. The per-session map keeps at most 256 sessions (oldest-touched dropped). `restoreColdSeedCalibration` re-learns a restarted session's ratio from the newest persisted marker carrying both an estimate and a provider count; `session-registry-wiring.ts` calls it on the restart path of `session_start`, next to the binding restore.
- `session-stream.ts`: `createResidentAttempt` computes the estimate once, passes it through `onDispatchShape(coldSeed, estimatedTokens)`, and gates with `coldSeedCalibration(sessionId)`. `stream.ts` keeps the estimate of the attempt it dispatched and hands it, with `options.sessionId`, to the marker.

### Why

- A resident session lost mid-turn whose resume fails re-sends the whole senpi branch, which this lane never compacts (the SDK compacts its own transcript, which is what the footer measures). bytes/4 is a deliberate lower bound, so code, JSON tool results and CJK text pass the gate at 600-700k estimated and the API counts over 1M. After that rejection the count IS known; sizing the compacted re-send by bytes/4 again sent a second request that was rejected the same way, and the one-attempt latch in `agent-session.ts` then ended the turn (oh-my-openagent#7497, #8411). With the calibration the compacted re-send is refused locally when it still cannot fit, which costs no round trip and climbs the next recovery rung at once.

### Why an extension could not handle it

- The gate runs between the continuity decision and the SDK submission inside this builtin's resident attempt; the count only exists on the rejected assistant message this builtin produces.

### Expected merge conflict zones

- LOW: all production paths are fork-only (`cold-seed-budget.ts`, the `onDispatchShape` call in `session-stream.ts`, the catch block of `stream.ts`).

## 2026-09-30 - Accepted senpi compaction replaces the resident Claude transcript

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-continuity.ts`: pending or tainted compaction cold-seeds a fresh SDK session with the compacted context instead of forking the old transcript.
- Existing continuity assertions now name compaction as the exception to resume-first. `test/suite/regressions/anthropic-subscription-manual-compact.test.ts` drives manual compaction through AgentSession and the real provider stream against the scripted SDK, checking the new session receives the summary without discarded history.

### Why

- Manual `/compact` rewrites senpi's context, not Claude Code's transcript. Forking at an old assistant retains the preceding uncompressed history and skips part of the replacement context, so Claude's context does not shrink.

### Why an extension could not handle it

- The continuity decision is private to this builtin provider. Its existing accepted-compaction hook already invalidates detached bindings; the live resident entry must also stop resuming the old transcript.

### Expected merge conflict zones

- MEDIUM: the pending-divergence branch in `session-continuity.ts` and the resume-first assertions in the two continuity test files.
- All production paths are fork-only.

## 2026-09-29 - write and edit reach Claude Code as senpi's own MCP tools, so senpi alone decides and executes them (senpi#2401)

### What changed

- `tools.ts`: `PI_TO_SDK_TOOL_NAME` no longer maps `write` / `edit` to Claude Code's built-in `Write` / `Edit`, and `BUILTIN_SDK_TOOLS` is `Read`, `Bash`, `Grep`, `Glob`. `resolveSdkTools` therefore serves senpi's `write` and `edit` through the existing custom-tools MCP server (`mcp__custom-tools__write`, `mcp__custom-tools__edit`) with senpi's own schemas (`path` + `content`, `path` + `edits[]`), the same path `eval` and every other senpi tool already use. `SDK_TO_PI_TOOL_NAME` and `mapToolArgs` keep their `Write` / `Edit` entries so an older SDK transcript still maps back.
- `tools.ts`: `HOST_TOOL_POLICY_FINGERPRINT` is `host-tool-denial-v3`.

### Why

- Claude Code runs a built-in tool's `validateInput` before any PreToolUse hook and answers a rejection with `<tool_use_error>` without running hooks. Built-in `Write` / `Edit` check Claude Code's own `readFileState`, which is always empty on this lane because the host-denial hook stops the SDK's `Read`. The check is skipped only when Claude Code's permission check would allow the write (a path inside its working directory) and the model is not in its always-enforce set, so every write or edit to a file outside the working directory got `File has not been read yet`. senpi had already captured the `tool_use` and executed it anyway, so one id carried a refusal and a success. Because no hook ran, `continue: false` never ended the SDK turn: Claude Code called the model again with only the refusal, and senpi batched and executed every `tool_use` from that inner loop, so a retry applied the change twice. For a never-read file the refusal gated nothing: the host still wrote it.
- As MCP tools, `write` and `edit` have no Claude Code validator. `HOST_TOOL_DENIAL_HOOKS` (matcher `mcp__custom-tools__.*`) answers every call with the host-execution notice and ends the SDK turn, and senpi executes each call once and returns its one result, exactly as on the direct Anthropic lanes. senpi's host `write` / `edit` semantics are unchanged.
- `Read`, `Bash`, `Grep` and `Glob` stay built-in: a real-binary probe showed their pre-hook validation does not produce a second result for a call senpi also executes.
- Checked alongside: the permission system keys on the pi tool name (`edit` / `write`), which `mapSdkToolNameToPi` still produces from the MCP name; compaction's clearable-tool lists and tool-watch key on pi names; senpi has no telemetry keyed on SDK tool names. The model-facing history and delta labels now read `mcp__custom-tools__edit` / `mcp__custom-tools__write`, matching the tool names the model sees. MCP tool names are always `mcp__<server>__<tool>`, so the built-in names cannot be kept.
- The fingerprint bump is part of `toolsetHash`: a resident session retires its live query once with `toolset_changed` and reattaches (resume, not a flatten) with the new tool list; a persisted restart binding reattaches the same way.

### Why an extension could not handle it

- The SDK tool allowlist and the MCP facade are built inside this provider; Claude Code's validation runs before anything an extension can observe.

### Expected merge conflict zones

- LOW: `PI_TO_SDK_TOOL_NAME`, `BUILTIN_SDK_TOOLS` and `HOST_TOOL_POLICY_FINGERPRINT` in `tools.ts`.

## 2026-09-29 - a cold-seed that cannot fit is refused before dispatch and marked for senpi-owned recovery (senpi#2329)

### What changed

- `cold-seed-budget.ts` (new): `estimateColdSeedTokens` measures a cold-seed request as UTF-8 bytes / 4 over the system prompt, the tool schemas and the flattened blocks (a lower bound for Claude's tokenizer; images and Claude Code's own preamble are left out). `coldSeedOverflow` returns a `ColdSeedOverflowError` ("The conversation is too long to resend (about N tokens, limit M). Compacting it and retrying.", classified as a context overflow by `packages/ai/src/utils/overflow.ts`) when that lower bound already exceeds `model.contextWindow`. `markColdSeedOverflow` appends the `claude_sdk_oauth_cold_seed_overflow` diagnostic to a failed cold-seed turn whose error is a context overflow; `isColdSeedOverflowMessage` reads it back.
- `session-stream.ts`: `createResidentAttempt` reports each attempt's shape through the new `onDispatchShape` callback and, for a flatten/bootstrap that cannot fit, closes the freshly created resident entry and throws before any SDK submission.
- `stream.ts`: tracks whether the last resident attempt was a cold-seed and marks the failed output with `markColdSeedOverflow`, for a pre-dispatch refusal and for an API rejection alike.

### Why

- A cold-seed re-sends the whole senpi branch as one `<conversation_history>` user message. Senpi stands compaction down on this lane, so that branch was never compacted, and the Claude Agent SDK cannot compact a single exchange: the request failed with "Prompt is too long" and nothing recovered it (oh-my-openagent#7975). The marker is persisted with the message, so the compaction lane policy can tell senpi's own flattened history from the SDK's resident transcript, also after a restart.

### Why an extension could not handle it

- The dispatch shape and the failed output are internal to this provider stream.

### Expected merge conflict zones

- MEDIUM: the flatten block computation near the end of `createResidentAttempt` in `session-stream.ts` (also touched by continuity work on #1972-#1974).
- LOW: the `residentSessionMessages` call and the catch block in `stream.ts`.

## 2026-09-29 - A rejected or missing resume checkpoint falls back to an earlier verified boundary (senpi#1973)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-continuity.ts`: `retryCheckpointDecision` forks at the newest mapped boundary inside the proven pre-turn prefix (`newestBoundaryWithin(..., binding.sentCount)`) when `lastAssistantUuid` is gone, instead of flattening with `timeout_retry`. The legacy `decideFromBinding` branch no longer flattens on a missing `lastAssistantUuid` before the senpi#1974 boundary search runs; with no boundary inside the shared prefix it still flattens, keeping `registry_miss` for that shape.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-checkpoint-recovery.ts` (new): `earlierVerifiedCheckpoint` picks the newest mapped boundary strictly below the rejected one that lies inside the hash-proven prefix and appears in the SDK transcript of the SAME session as a top-level assistant; `reattachRecoveringCheckpoint` reattaches and, when Claude Code rejects the fork point with `No message found with message.uuid`, forks at that earlier boundary with `atUuid` and `from` taken from the same boundary. At most 3 recoveries; every retry strictly lowers the index. Each recovery logs `claude_sdk_oauth_checkpoint_recovered` with the two indices only.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-stream.ts`: `createResidentAttempt` reattaches through `reattachRecoveringCheckpoint`; `from` comes from the boundary that actually attached. Any failure the recovery does not absorb still reaches `onResumeFallback` and cold-seeds with `resume_initialization_failed`.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-turn-attempt.ts`: exports `RESUME_MESSAGE_MISSING` so both paths recognize the same Claude Code wording.

### Why

- The first rejected or missing checkpoint re-sent the whole conversation although an earlier boundary was recoverable: a same-turn retry whose pre-turn UUID had just been dropped (senpi#1958 keeps the earlier ones mapped for exactly this), a detached binding without its newest assistant, and a fork point Claude Code no longer holds (oh-my-openagent#8424 finding 4 measured one such re-send at 905,874 B with no cache read).

### Why an extension could not handle it

- The continuity decision and the resident reattach are internal to this builtin; no hook sees the binding or the reattach failure.

### Expected merge conflict zones

- LOW: `session-checkpoint-recovery.ts` is new.
- MEDIUM: the `boundary` block at the tail of `retryCheckpointDecision` and the flatten line after the senpi#1974 search in `decideFromBinding`.
- MEDIUM: the `reattachRecoveringCheckpoint` call inside the reattach/fork branch of `createResidentAttempt`.
- Fail-closed, by design: the config-dir lane, a missing `cwd`, an unreadable transcript, a transcript carrying another session id, a candidate held only as a subagent message, and any boundary outside the proven prefix. The persisted sidecar still stores one checkpoint; nothing invents an older mapping across a restart.

## 2026-09-29 - A detached-binding fork names one boundary for atUuid and from (senpi#1974)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-continuity.ts`: `ContinuityBindingSnapshot` gains the optional `assistantUuidByIndex` entries field (same `readonly (readonly [number, string])[]` shape the runtime `ContinuityBinding` in `session-reattach.ts` already carries, so `admitRestoredBinding`'s structural passthrough needs no other edit). The legacy `decideFromBinding` branch (no `sentPrefixHash`) no longer pairs `atUuid: binding.lastAssistantUuid` with `from: shared`: a new `newestBoundaryWithin(entries, cap)` helper returns the newest mapped boundary with `index >= 1 && index <= shared` — the same strictly-before-the-divergence cap `boundaryBefore` gives the live entry path — and the fork uses that entry's uuid AND index. When no mapped boundary lies inside the shared prefix the decision fails closed to `flatten` with the same reason (`history_rolled_back` / `sent_stream_diverged`). The `sentPrefixHash` branch, `forkOrFlatten`, `retryCheckpointDecision` and the `!lastAssistantUuid` flatten are untouched (the latter belongs to senpi#1973).
- `packages/coding-agent/test/anthropic-subscription-continuity-legacy-fork-pairing.test.ts`: new file (the decision test file is at the 250-pure-LOC ceiling) with the two issue fixtures: a diverged binding whose map carries `[2, a2], [4, a4]` must fork at `a2`/`from 2` (previously `a4` with `from 2`), and a map of only `[4, a4]` must flatten.
- `packages/coding-agent/test/anthropic-subscription-continuity-retry-checkpoint.test.ts`: one assertion was REALIGNED, not deleted. "ignores a checkpoint whose pre-turn prefix no longer matches" had pinned the defective contract (`fork` at `uuid-a2`, whose index sits outside the shared prefix, with `from` unpinned); its binding now carries `assistantUuidByIndex [[1, uuid-a1], [2, uuid-a2]]` and the assertion pins the safe pairing `fork / history_rolled_back / atUuid uuid-a1 / from 1` - strictly more than before.
- `packages/coding-agent/test/anthropic-subscription-restart-binding-drift.test.ts`: "lets a sent-stream divergence dominate the drift reason" (oh-my-openagent#7884) was the second pin of the same defect - its map-less binding forked at `uuid-a2` outside the shared prefix, and its `not.toBe("flatten")` guard failed once that shape fails closed. Its binding also carries `[[1, uuid-a1], [2, uuid-a2]]` now; both original assertions are untouched and the divergence still dominates the drift reason on the fork path.

### Why

- `lastAssistantUuid` maps the assistant committed at `binding.sentCount`, but `from` was the common-prefix length, which can be strictly smaller. `session-stream.ts` then built the reattach binding with `assistantUuidByIndex.filter(([index]) => index <= decision.from)` and `lastAssistantUuid: decision.atUuid`, so the SDK forked after an assistant from OUTSIDE the shared prefix while senpi re-sent the application history from `shared` - the new branch retained an unrelated old-branch assistant and appended replacement user history after it (offline SDK-lineage demonstration: oh-my-openagent#8424 finding 6).
- Every producer that reaches this branch already carries the map: persisted sidecar bindings always have `sentPrefixHash` (schema v1 requires it) and take the other branch, while every in-memory binding is built by `bindingFromEntry`, which copies the live entry's full map. So the search fails closed only where the pairing was unsafe, and the flatten fallback is the recovery gap senpi#1973 owns for the no-boundary shape.

### Why an extension could not handle it

- The continuity decision table is internal to this builtin; no extension hook sees the binding snapshot or chooses the fork point.

### Expected merge conflict zones

- LOW: the `assistantUuidByIndex` field in `ContinuityBindingSnapshot` and the `newestBoundaryWithin` helper next to `boundaryBefore`.
- MEDIUM: the legacy fork block at the tail of `decideFromBinding` - the senpi#1973 lane rebases onto this merge and must keep the boundary search.
- MEDIUM: the realigned assertion in `anthropic-subscription-continuity-retry-checkpoint.test.ts` conflicts with any edit to that case.

## 2026-09-29 - a thinking-level change never kills a streaming turn, and a failed turn is not reported as a re-send (oh-my-openagent#8759)

### What changed

- `session-registry-wiring.ts`: `thinking_level_select` leaves the resident query alone while a turn is in flight (`entry.activeTurn`). Reasoning options are part of `toolsetHash`, so the next admission after the turn settles sees the drift and reattaches with the new level. An idle session still keeps its binding and closes as before.
- `session-stream.ts` / `session-observability.ts`: the terminal observation of a turn whose every attempt failed is the new kind `failed` instead of `flatten`. The interactive notice renders only `flatten` and `disabled`, so a failed turn no longer shows "Session continuity lost - resent the full conversation (query_failed)".
- `session-observability.ts` / `stream.ts`: `claude_sdk_oauth_session_continuity` and `claude_sdk_oauth_session_close` session.log lines carry `sessionId` (the senpi session id). `stageContinuityDecision` and `emitContinuityObservation` take the session id as a parameter.

### Why

- Closing the live query mid-stream ends the SDK iterator, so the pump failed the active turn with "Anthropic Subscription query ended before the active turn completed". Measured on a scripted session: a level change 1.5 s into a streaming answer discarded 690 generated tokens and the user lost the turn; one reporter saw 10 of 12 such failures follow a `thinking_level_selected` close.
- A failed attempt re-sends nothing: the retry checkpoint forks at the pre-turn boundary on the next attempt (measured: five 429s, then `fork / timeout_retry` with a full cache read). Labelling the failure `flatten` inflated flatten counts in session.log (243 of 254 in one reporter's day) and showed a false "resent the full conversation" notice.
- Without a session id, continuity and close lines from several concurrent sessions could not be attributed.

### Why an extension could not handle it

- The query lifecycle, the observation vocabulary and the session.log events are internal to this builtin.

### Expected merge conflict zones

- LOW: the `thinking_level_select` handler in `session-registry-wiring.ts`; the terminal `catch` of `residentSessionMessages`; the signatures of `stageContinuityDecision` / `emitContinuityObservation` and the close log line in `session-observability.ts`.

## 2026-09-28 - refresh-lock contention and token-endpoint hiccups are never an authentication verdict (senpi#2281)

### What changed

- `auth-lane.ts`: when `refreshSlot` cannot take the auth.json lock (`CredentialStoreBusyError`), `prepareSlot` re-reads the store and adopts the slot a sibling rotated meanwhile, or keeps the stored token while it is still inside its lifetime (`now < expires`; the refresh window opens five minutes earlier). Only an expired token with the lock still held fails, with the unprefixed busy error, which is not retryable and writes no block. A refresh aborted by the turn's signal rethrows the abort.
- `auth-lane.ts`: refresh failures map through `refreshFailure`. A throttled or overloaded token endpoint (`429`, `529`) keeps its text and therefore a timed rate-limit block; a `5xx` status, a `TimeoutError` or a network error becomes `server_error:`. Everything else (a rejected grant, an unreadable response) is still `authentication_failed:`.

### Why

- `refreshSlot` redeems the refresh token inside `store.modify`, holding the auth.json lock for the whole exchange. Serialising redemption across processes is deliberate (a single-use refresh token must never be redeemed twice), but a session that reached the refresh window while a sibling held the lock past the 5.5 s wait budget got `CredentialStoreBusyError`, which the old catch relabelled `authentication_failed`. Failover then took the auth-block path for a valid account. With eight concurrent sessions and a 7 s exchange, seven failed that way on `main`.
- The same catch turned token-endpoint throttling, server errors and timeouts into a non-expiring `auth_error` block that only `/login` cleared.

### Why an extension could not handle it

- Slot preparation and its error mapping are internal to this builtin.

### Expected merge conflict zones

- LOW: the catch block of `prepareSlot` and the helpers above it in `auth-lane.ts`.

## 2026-09-27 - a refreshed token never leaves a resident session on the revoked one or auth-blocks a valid account (oh-my-openagent#8762)

### What changed

- `auth-lane.ts`: `prepareSlot` returns the child env together with `credentialDigest` (SHA-256 of the access token the attempt authenticates with), and `runAttempt` passes it on `AuthenticatedAttemptInput`. A refresh aborted by the turn's signal rethrows the abort instead of surfacing as `authentication_failed`.
- `session-continuity.ts`: the entry snapshot and decision input carry `credentialDigest`; `decideFromState` reattaches a resident entry spawned with a different token (new reason `credential_refreshed` in `session-observability.ts`). Unknown digests on either side keep the previous decision.
- `session-stream.ts` / `session-registry.ts`: `createResidentAttempt` records the attempt's digest on the entry it runs on.
- `failover.ts`: `persistBlock` writes an `auth_error` only while the stored slot still holds the rejected `access`/`refresh`; otherwise it writes nothing and returns the stored slot, and `runFailover` retries that account once on the stored material before failing over. Rate-limit blocks are unchanged. Each attempt runs on its own copy of the selected slot: stored slot objects are shared by concurrent requests in one process (RPC host sessions, in-process subagents) and `prepareSlot` refreshes the selected slot in place, so without the copy another request's refresh rewrote the token this attempt reports and `persistBlock` stamped `auth_error` on the fresh stored token (from #2254).

### Why

- Refreshing redeems the refresh token and revokes the previous access token. A resident Claude Code subprocess keeps the `CLAUDE_CODE_OAUTH_TOKEN` it was spawned with, and `decideNativeContinuity` never compared credentials (the `bound_account_token_expiring` input was dropped when the stream moved to it), so the first `delta` after any refresh - this process's own, or a sibling process's on the shared `auth.json` - answered `401 OAuth access token has been revoked`. Failover then stamped `auth_error` on a slot whose stored token was valid, and every process reported the account "blocked until re-login".

### Why an extension could not handle it

- Continuity decisions, the resident registry, and block persistence are internal to this builtin.

### Expected merge conflict zones

- LOW: the `identityDrift` tail of `decideFromState`; `persistBlock` and the catch block of `runFailover`; the return of `prepareSlot` and the `runAttempt` callback in `auth-lane.ts`.

## 2026-09-25 - preserve custom-tool JSON-Schema field descriptions (senpi#2145)

### What changed

- `custom-tools-schema.ts`: applies a JSON-Schema field's `description` to the converted Zod schema before advertising the custom tool to Claude Code.

### Why

- The MCP bridge rebuilt every field as a bare Zod type, so descriptions such as eval's required `summary` guidance disappeared before reaching the model.

### Why an extension could not handle it

- The conversion is inside the provider extension's custom-tool MCP adapter, before the SDK receives its input schema.

### Expected merge conflict zones

- LOW: `schemaToZod` in `custom-tools-schema.ts`.

## 2026-09-27 - another turn's events never fail the pending turn before its replay (senpi#2192)

### What changed

- `session-turn-claim.ts`: `bufferBeforeReplay` holds only main-thread `stream_event`s (a `parent_tool_use_id` event is a background subagent's) and, past the count/byte caps, drops the segment and ignores further events until that foreign turn ends instead of throwing `pre-replay buffer overflow`. New `isForeignResult` (a `user_message_uuid` other than ours, or an autonomous result without one) and `endForeignTurnBeforeReplay`.
- `session-registry-pump.ts`: a foreign `result` before our replay ends that turn's segment and keeps waiting, instead of throwing `result arrived before replay claim`. An unattributable non-autonomous result still throws as before.
- `session-turn-types.ts`: `ActiveTurn.preReplayOverflowed`.

### Why

- Claude Code yields a submitted prompt's replay before that turn's API call, on the same ordered stream, so anything streamed ahead of our replay belongs to a turn it is already running: an autonomous turn (task notification) or a background subagent. Those events filled the 64-message buffer and closed the resident query with a user-visible error, and the foreign turn's result then failed our turn too.

### Why an extension could not handle it

- The claim path is internal to this builtin.

### Expected merge conflict zones

- LOW: `bufferBeforeReplay` and the pre-claim `result` branch in `handleMessage`.

## 2026-09-24 - fingerprint hashes the system prompt verbatim (senpi#2093)

### What changed

- `session-sync.ts`: `GENERATED_DATE_LINE` and `fingerprintSystemPrompt` are removed; `configFingerprint` hashes `options.systemPrompt` as sent.

### Why

- The generated prompt no longer carries a `Current date:` / `Current working directory:` pair (it travels in an `environment-context` message), so a midnight rollover leaves the prompt unchanged and there is nothing to normalize. Keeping the regex would silently rewrite a user-authored date line in an override prompt.

### Why an extension could not handle it

- The fingerprint is internal to this builtin.

### Expected merge conflict zones

- LOW: the `systemPromptHash` line in `configFingerprint`.

## 2026-09-23 - version-floor remedy names the binary that ran; Windows npm shims; promoted-model guard (senpi#2053)

### What changed

- `executable.ts`: `ExecutableResolution` carries `source` (`override` | `bundled` | `path`); `resolveClaudeCodeRun` returns executable + source (`resolveClaudeCodeExecutable` delegates to it). `ExecutableDeps` gains optional `readText`, supplied by the default deps; a skipped PATH batch file is listed in `tried`.
- `executable-path-lookup.ts`: on win32 a `.cmd`/`.bat` hit is parsed as an npm cmd-shim and resolves to the native `.exe` it wraps; a batch file wrapping no native binary (or unreadable) is skipped via `onSkip` and the PATH walk continues.
- `stream.ts` keeps the resolved run for its error path; `stream-guidance.ts` / `guidance.ts` `claudeCodeVersionFloorGuidance(text, ran?)` return a per-source remedy naming the executable.
- `executable-model-support.ts` (new): `bundledClaudeCodeBinary` (platform sidecar only, never PATH), `binaryEmbedsTokens` (chunked whole-token scan), and the append-only `OBSERVED_CLAUDE_CODE_MODEL_FLOORS` ledger used by regression 8700-claude-code-promoted-model-support.

### Why

- The version-floor hint blamed "the bundled Claude Code binary" and told users to update senpi/omo even when CLAUDE_CODE_EXECUTABLE or PATH supplied the binary (oh-my-openagent#8700). On Windows, npm installs Claude Code as `claude.cmd`; the lookup returned the batch file, whose `--version` probe cannot run without a shell and which the SDK cannot spawn, so an updated Claude Code was ignored. Twice a promoted Claude model shipped on a pinned Claude Code that predates it; the bundled binary embeds its model ids, so the pin is checkable offline.

### Why an extension could not handle it

- This IS the extension's executable resolution and guidance.

### Expected merge conflict zones

- `describeClaudeCodeExecutable` / `resolveClaudeCodeExecutable` and `defaultDeps` in `executable.ts`; `findExecutableOnPath` in `executable-path-lookup.ts`; the executable line and catch block of `stream.ts`; `claudeCodeVersionFloorGuidance` in `guidance.ts`.

## 2026-09-23 - a newer claude on PATH beats the bundled binary (senpi#2033)

### What changed

- `executable.ts`: `describeClaudeCodeExecutable` still takes `CLAUDE_CODE_EXECUTABLE` first. When it lands on a bundled binary (compiled-Bun extraction or the platform sidecar), it now looks up `claude` on PATH and returns that one if it reports a strictly newer version. Ties, a PATH binary whose version cannot be read, and deps without `versionOf` keep the bundled binary, so existing callers and tests resolve exactly as before. `ExecutableDeps` gains the optional `bundledVersion` and `versionOf`; the bundled lookup moved into `acceptBundled`.
- `executable-version.ts` (new): `bundledClaudeCodeVersion` reads `claudeCodeVersion` from the imported SDK's manifest, `probeClaudeCodeVersion` runs `<binary> --version` once per path per process (5 s timeout), and `isNewerClaudeCodeVersion` compares `X.Y.Z`. A compiled build that cannot read the manifest probes the bundled binary instead.

### Why

A user who ran `claude update` still got the SDK's older bundled Claude Code, and its version errors, because the bundled binary always won. The newest binary on the machine is the one most likely to accept current models.

### Why an extension could not handle it

This IS the extension's executable resolution.

### Expected merge conflict zones

- `describeClaudeCodeExecutable` in `executable.ts` and the `defaultDeps` object.

## 2026-09-22 - rename internal symbols, files and the extension directory (senpi#1989)

### What changed

- The extension directory moved `packages/coding-agent/src/core/extensions/builtin/claude-sdk-oauth/` -> `.../anthropic-subscription/` (`git mv`, history preserved), and the identifier family renamed to the new spelling: `CLAUDE_SDK_OAUTH_*` -> `ANTHROPIC_SUBSCRIPTION_*`, `ClaudeSdkOauth*` -> `AnthropicSubscription*`, `claudeSdkOauth*` -> `anthropicSubscription*` (e.g. `ANTHROPIC_SUBSCRIPTION_PROVIDER_ID`, `loadAnthropicSubscriptionProviderSettings`, `buildAnthropicSubscriptionQueryOptions`). The matching test cluster (`test/claude-sdk-oauth-*.test.ts` -> `test/anthropic-subscription-*.test.ts`), helpers and `.agents/skills/senpi-qa/scripts/claude-sdk-oauth-*` were renamed likewise, and every importer updated. Behaviour-free: no string literal changed.

### Why

Completion of the provider rename (senpi#1989): after the provider id became `anthropic-subscription`, the internal spellings still named an implementation detail that no longer exists, so every grep for the provider surfaced internals that name nothing real. Deliberately its own commit so review can separate the mechanical rename from the semantic changes.

### Why an extension could not handle it

This IS the extension: the directory name, its import graph and its symbol names are the thing renamed.

### Expected merge conflict zones

- Every file in this directory and every importer of `extensions/builtin/anthropic-subscription/*`: `src/core/agent-session.ts`, `src/core/credential-accounts.ts`, `src/modes/rpc/connection-handler.ts`, `src/modes/app-server/server/account.ts`, `src/modes/app-server/server/server-core.ts`, `src/core/extensions/builtin/index.ts`, `.../builtin/compaction/lane-policy.ts`, `.../builtin/gpt-account.ts`, `.../builtin/cursor-cli-oauth/account-command.ts`.
- The renamed test cluster under `packages/coding-agent/test/` and the `.agents/skills/senpi-qa/scripts/` probes; PRs touching the old paths must rebase onto this rename.

Frozen on purpose (byte-identical values): `ANTHROPIC_SUBSCRIPTION_COMPACT_ENTRY_TYPE` is still `"claude-sdk-oauth-compact"`, the boundary schema still `senpi.claude-sdk-oauth.compact-boundary.v1`, the sidecar still `.claude-sdk-oauth-binding.json`, the tool-watch type still `claude-sdk-oauth-tool-watch`, the managed sentinel still `claude-sdk-oauth-managed`, every `claude_sdk_oauth_*` diagnostic id, every `SENPI_CLAUDE_SDK_OAUTH_*` env-var name, `CLAUDE_CODE_OAUTH_TOKEN*`, the wire api id `CLAUDE_SDK_OAUTH_API_ID` (`"claude-sdk-oauth"`), and the legacy settings-read property `claudeSdkOauthProvider` (the two-release compatibility window).

## 2026-09-22 - multi-binary coexistence pinned for the subscription rename (senpi#1989)

### What changed

- `packages/coding-agent/test/provider-rename-coexistence.test.ts`: a regression that builds an `~/.omo`-shaped agent directory exactly as the OLD binary wrote it - `auth.json`, `settings.json`, `models.json` and the per-account directory all in legacy spellings - and proves the new code reads every one of them, migrates each exactly once, and is byte-stable on a second run.

### Why

The rename ships aliases and migrations across four independent persisted surfaces. Each one was proved in isolation by its own todo, but nothing proved they work TOGETHER for the single user who matters: someone who upgrades with all four already written. This pins that case, including the one-shot property - the `auth.json` backup is taken on the first run and neither re-taken nor rewritten on the second.

### Why an extension could not handle it

The surfaces under test are core credential, settings, model-config and account-directory plumbing; the test drives them directly rather than through any extension.

### Expected merge conflict zones

- `packages/coding-agent/test/provider-rename-coexistence.test.ts`, against any other change to the migration entry points it drives.

## 2026-09-22 - normalize legacy provider ids in the lane's raw reads (senpi#1989)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/index.ts`: `readStoredCredential` reads auth.json through the canonical key and then the legacy spelling.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/tool-watch.ts`: the provider comparison normalizes `ctx.model?.provider` before comparing.

### Why

The lane's auth.json read BYPASSES AuthStorage entirely (a raw `readFileSync` with a swallow-all `catch`), so it never observes the auth.json key migration; a miss there reports the lane logged out with no error at all. tool-watch compares against a session model that, for a session resumed from an earlier version, still carries the legacy id. The adjacent `TOOL_WATCH_CUSTOM_TYPE` is a persisted token and stays byte-identical.

### Why an extension could not handle it

This IS the provider extension's own code; the raw read runs inside its oauth config before any other extension observes it.

### Expected merge conflict zones

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/index.ts` `readStoredCredential`.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/tool-watch.ts` the constant block and the `tool_execution_end` guard.

## 2026-09-22 - read the renamed provider settings block (senpi#1989)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/settings.ts`: `loadAnthropicSubscriptionProviderSettings` now reads the canonical `anthropicSubscriptionProvider` block, falling back to the legacy `claudeSdkOauthProvider` key; the `SettingsWithAnthropicSubscriptionProvider` type carries both.

### Why

The settings-key migration (senpi#1989) renames `claudeSdkOauthProvider` -> `anthropicSubscriptionProvider` on first parse, so a reader that only looked at the legacy key resolved `undefined` for every migrated user (systemPromptMode/File, resumeMode, tokenInjection, ambient enabled). Reading the canonical key first restores the block; the legacy fallback keeps settings that predate the migration working for at least two releases.

### Why an extension could not handle it

This IS the provider extension's own settings reader; the migration happens in core SettingsManager and the extension must read the post-migration key.

### Expected merge conflict zones

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/settings.ts` `loadAnthropicSubscriptionProviderSettings` and the `SettingsWithAnthropicSubscriptionProvider` type.

## 2026-09-22 - move the per-account directory to the canonical name (senpi#1989)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/config-dir-credentials.ts`: new `resolveAccountsDirectory` performs a one-shot, idempotent move of `<agentDir>/claude-sdk-oauth-accounts` -> `<agentDir>/anthropic-subscription-accounts` the first time the lane resolves an account dir; `writeConfigDirCredential` routes through it. Slot names and file contents are preserved byte-for-byte.

### Why

The per-account directory was named for the old provider id. After the rename an existing multi-account user's stored Claude config dirs would be stranded under the legacy name. The move is idempotent (no legacy tree -> canonical name used directly), never merges two trees (if the canonical dir already exists the legacy tree is set aside with a timestamp suffix), and survives a cross-device or Windows sharing-violation `rename` failure by falling back to copy-then-remove with the source left authoritative on a mid-copy failure. A failed move is non-fatal and retried on the next resolve.

### Why an extension could not handle it

The account directory is owned and written by this provider extension; the move must happen where the path is built, before the Claude CLI reads the credential from it.

### Expected merge conflict zones

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/config-dir-credentials.ts` `resolveAccountsDirectory` and the accounts-dir name constants.

## 2026-09-22 - claude-sdk-oauth provider id renamed to anthropic-subscription across the extension (senpi#1989)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/account-management.ts`: `ANTHROPIC_SUBSCRIPTION_PROVIDER_ID` value is `"anthropic-subscription"` (symbol name unchanged).
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-commit-boundary.ts`: `isResidentAssistant` compares `message.api === CLAUDE_SDK_OAUTH_API_ID` and `message.provider === ANTHROPIC_SUBSCRIPTION_PROVIDER_ID`. The old code compared BOTH fields to the provider-id constant, which only worked while api id === provider id; after the value rename it would always be false and the #7925 resident commit boundary would silently die.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/tool-watch.ts`: runtime `PROVIDER_ID` comparison moves to the new id; `TOOL_WATCH_CUSTOM_TYPE` (`claude-sdk-oauth-tool-watch`) is a persisted session custom-entry type and stays.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/guidance.ts`: rendered guidance (`/login anthropic-subscription`) and the override-prompt error use the new id/label.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/oauth-login.ts`: login label is `"Anthropic Subscription (Claude Pro/Max)"`; auth-check source follows.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/account-command.ts`: label constant and every notify/description string read "Anthropic Subscription".
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/affinity.ts`, `bounded-queue.ts`, `failover.ts`, `session-stream.ts`, `session-registry.ts`, `session-registry-pump.ts`, `session-reattach.ts`, `session-turn-claim.ts`: user-visible error/notify strings use the new label. `DEFAULT_AFFINITY_KEY` (`claude-sdk-oauth-default`) is FROZEN — it is the HRW hash-domain constant; renaming it silently remaps every unpinned session to a different account.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-observability.ts`: the close-cause regex accepts BOTH phrasings (`Claude SDK OAuth query|Anthropic Subscription query`) so classification survives the renamed pump messages.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/auth-lane.ts`: the no-managed-accounts error names the new lane and `/login anthropic-subscription`; `CLAUDE_CODE_OAUTH_TOKEN` unchanged.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/errors.ts`: doc comment names the new label.
- Frozen and untouched in this directory: `api-id.ts` wire id, `accounts.ts` `claude-sdk-oauth-managed` literals, `session-binding.ts` `claude-sdk-oauth-binding`, `session-binding-store.ts` `.claude-sdk-oauth-binding.json`, `config-dir-credentials.ts` `claude-sdk-oauth-accounts` directory, every `claude_sdk_oauth_*` diagnostic token, module paths and symbols.

### Why

Same rename series as the api-id split entry directly below: the provider id moves, the wire api id and all persisted identities do not. The builtin extension id in `builtin/index.ts` also stays `"claude-sdk-oauth"` because user settings persist it in `enabledBuiltinExtensions`/`disabledBuiltinExtensions`.

### Why an extension could not handle it

This IS the extension; the provider id is its own registration constant and the strings are its own rendered output.

### Expected merge conflict zones

- `account-management.ts` (the constant), against any other id-following change.
- `session-commit-boundary.ts` `isResidentAssistant`, against #7925-lineage changes.
- `session-registry-pump.ts` error strings, against observability classification changes (`session-observability.ts` must accept both phrasings).

## 2026-09-22 - Split the wire api id from the provider id (senpi#1989)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/api-id.ts`: new `CLAUDE_SDK_OAUTH_API_ID`, frozen at `"claude-sdk-oauth"`. That string is the wire identity sent to the provider and persisted in user data; it must not follow a provider-id rename.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/index.ts`: `registerProvider` still takes the provider id from `ANTHROPIC_SUBSCRIPTION_PROVIDER_ID`. `api` and `baseUrl` now come from `CLAUDE_SDK_OAUTH_API_ID`.
- Guarded by `packages/coding-agent/test/suite/anthropic-subscription-api-id.test.ts`. A failure there means a rename went too far; restore the wire id, do not update the expected value.

### Why

- The extension previously registered provider id, `api`, and `baseUrl` from one constant. Renaming the provider to `anthropic-subscription` would have silently moved the wire api id too. `packages/ai/src/utils/prompt-cache-ttl.ts:358` and the compaction lane policy switch on that exact string.

### Expected merge conflict zones

- LOW: the `registerProvider` call in `index.ts` (`api` / `baseUrl`).
- LOW: the new `api-id.ts` module.

## 2026-09-22 - An append-only tail keeps the restart binding (senpi#1964)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-binding.ts`: `bindingFromStoredBranch` now admits an append-only tail after the committed assistant through a new `isAppendOnlyTailEntry` predicate - the existing ledger-only set, plus `custom_message` entries and `message` entries whose role is `user` or `toolResult`. A later assistant message, and every check around this one, still fail closed.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-reattach.ts`: `verifyRestoredTranscript` now also requires that NO top-level `user` frame follows the anchored assistant in the SDK transcript. Admitting the append-only tail alone would have been unsafe: a process that dies between pushing a turn and committing its assistant leaves that user frame in Claude Code's transcript while the ledger still anchors the previous assistant, so a plain resume from the anchor would send it a SECOND time. The in-memory retry checkpoint that forks past such an orphan (`unansweredTurnDigest`, senpi#723) is never persisted, so the restart path has no equivalent and fails closed instead. Only the orphan COUNT is logged (`claude_sdk_oauth_restored_transcript_orphan_tail`), never content; `session-observability.ts` gained `logContinuityEvent` so this module writes through the same boundary tests already override. Forking at the anchor instead of cold-seeding is the deferred half and belongs to senpi#1973.
- `packages/coding-agent/test/anthropic-subscription-binding-anchor.test.ts`: two assertions were REALIGNED, not deleted. "rejects a later user message after the committed assistant" and "rejects a model-visible custom message after the committed assistant" now expect a binding, with the reason recorded inline; new cases cover a later tool result, the terminal startup notice that triggered the report, and a later assistant message that must still reject.

### Why

- Opening a second terminal on a live session appends a `custom_message` of type `senpi-terminal:notification`. The old predicate rejected the branch, `session-registry-wiring` deleted the sidecar, and the next turn cold-seeded and re-sent the whole conversation as `flatten / registry_miss`. On one machine that reason was the most frequent continuity failure - 20 of 54 observations, median re-sent payload 371,057 bytes, maximum 1,770,192 bytes.
- The rejection was redundant rather than protective. A `custom_message` is never transmitted on this lane (`isTransmittedMessage` in `session-sync.ts` admits only `user` and `toolResult`), so it cannot have reached the SDK transcript and cannot make a resume diverge. A later `user` / `toolResult` IS transmitted, but `decideNativeContinuity` already compares `sentPrefixHash` through `sentCount` before resuming and re-sends the remainder as the delta.
- The two realigned assertions had pinned the defective contract, which is why it survived review. Reverting the predicate turns exactly the four admit cases red and leaves all thirteen fail-closed cases green.
- oh-my-openagent#8424 finding 2 reached the same diagnosis independently.

### Expected merge conflict zones

- LOW: the predicate block near `isLedgerOnlyEntry` and the single guard line in `bindingFromStoredBranch`.
- LOW: the anchor-index block in `verifyRestoredTranscript` and the new `logContinuityEvent` export in `session-observability.ts`.
- MEDIUM: `test/suite/regressions/7925-anthropic-subscription-restart-binding-ledger-entries.test.ts`, whose model-visible table was split into an append-only table and a retiring table.
- MEDIUM: `anthropic-subscription-binding-anchor.test.ts`, whose two flipped assertions will conflict with any upstream edit to the same cases.

## 2026-09-22 - A rejected fork point is dropped, not republished (senpi#1958)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-turn-attempt.ts`: recognizes Claude Code's `No message found with message.uuid of: <id>` alongside the existing missing-session wording, and removes exactly that id from `assistantUuidByIndex` before the retry checkpoint is published. Earlier mapped boundaries survive in the published checkpoint. This entry does NOT make the next admission fork at one of them: with `lastAssistantUuid` gone, `retryCheckpointDecision` and the legacy `decideFromBinding` branch in `session-continuity.ts` still answer `flatten` (`timeout_retry` / `registry_miss`) instead of consulting the surviving entries, so the turn after a rejected fork point re-sends once. Consuming those entries is senpi#1973; this entry only guarantees the dead id is never requested again.

### Why

- The lane already forgot a binding whose SDK *session* id Claude Code reported missing, but a missing *message* id took the ordinary failure path: `rememberRetryCheckpoint` republished the same binding, whose `lastAssistantUuid` is the id the SDK had just rejected. The next admission asked for it again, failed the same way, and fell through to `resume_initialization_failed` - a full-history re-send per turn, repeating for as long as the dead id stayed published.
- senpi#1958 measured the loop in the field: five consecutive turns re-sent 221,279, 223,068, 224,916, 227,103 and 229,153 bytes with no compaction, model switch or options change. oh-my-openagent#8424 reached the same conclusion independently in its finding 5.
- Only the rejected id is dropped. Clearing the whole map would turn every later divergence into a flatten, which is the cost this lane exists to avoid.

### Expected merge conflict zones

- LOW: the constant block at the top of `session-turn-attempt.ts` and the `else` arm of the generator's `catch`.

# claude-sdk-oauth

## 2026-09-17 - Re-login refreshes the slot in place; all-blocked guidance names auth failures (omo#7084, omo#8383)

### What changed

- `accounts.ts`: new `upsertAccount()` — a same-name slot is replaced in place with fresh token material, its block stamps cleared, and its `displayName` preserved; unknown names still append.
- `oauth-login.ts`: a re-login now targets an existing slot instead of minting `account-N+1`. The recovery target is identity-safe: a lone slot, or the pool's one `auth_error`-blocked slot, is refreshed in place; anything else stays append-only unless the user types an existing name, so a blank or headless re-login never overwrites the newest working slot in a multi-account pool. The Anthropic import is now a move — accepting it calls the new `removeAnthropicCredential` dep so one single-use grant never lives in two stores.
- `index.ts`: wires `removeAnthropicCredential` through the locked auth.json backend (`FileAuthStorageBackend.withLockAsync`).
- `affinity.ts`: `AllAccountsBlockedError` carries the dominant block reason (`auth_error` when any slot is auth-blocked).
- `guidance.ts` / `stream-guidance.ts`: the all-blocked guidance for an auth-dominated pool names the authentication failure and the re-login action, so the outer credential-pool classifier maps it to `auth_error` instead of laundering it into a rate-limit cooldown via the generic "(rate limit or auth errors)" wording (omo#8383).

### Why

- Two field reports on 2026.9.16-3: `/claude-account list` showed `default | login | blocked until re-login` and re-login returned to the same state. The lane stamped `auth_error` permanently ("until login refreshes the slot") while `login()` only ever appended or threw on a duplicate name, so the documented recovery could never fire. The import path also forked the Anthropic grant into two stores, guaranteeing a later `invalid_grant`.

### Why an extension could not handle it

- The slot store, the OAuth login flow, and the failover block policy are lane internals; the recovery contract lives inside the lane's own auth.json stamps.

### Expected merge conflict zones

- `oauth-login.ts` (login naming and the import branch).

## 2026-09-16 - Keep the binding across a provider excursion and report the recorded invalidation cause (senpi#1747)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-registry-wiring.ts`: the `model_select` handler no longer invalidates when the newly selected model belongs to another provider. It now uses the existing `keepBindingThenClose`, exactly like `thinking_level_select` and the in-provider `switchSessionModel` failure branch, so the live SDK session closes while the binding and its sidecar survive. The same file now also carries the ledger invalidation cause into process memory: `persistBindingInvalidation` records it as it appends the record, `session_start` re-reads it from the branch on a restart (clearing it for `new`), and the `message_end` marker retires it.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-binding.ts`: adds `invalidationReasonFromBranch`, which returns the reason of the newest binding ledger record when that record is an invalidation (a later marker retires it).
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-reattach.ts`: holds the pending invalidation reason per senpi session id (`rememberBindingInvalidation`, `bindingInvalidationReason`) next to the binding map it replaces.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-continuity.ts`: `ContinuityDecisionInput` accepts `invalidationReason`, and a `bootstrap`/`flatten` that would report the no-record default `registry_miss` reports the recorded cause instead (`model_selected`, `extensions_removed`, `assistant_rewritten` pass through the observation vocabulary; `compaction`, `tree_changed` and `fork` map to `tainted_compaction`, `branch_diverged` and `tainted_fork`). Classification is unchanged: no decision kind moves, and every other reason is left as decided.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/session-stream.ts`: passes the pending reason into the decision input.

### Why

- Cycling the model selector away from Claude and back re-sent the whole conversation (field reports of hundreds of KB per turn, one measured at 226 messages / ~881 KB) because the excursion destroyed a perfectly resumable binding. The module already had the non-destructive path for exactly this situation; the reattach path handles the return trip through `sentPrefixHash` / `commonPrefixLength` with `from: binding.sentCount`, so only the messages added while away are sent. Every safety net still decides the return trip: `identityDrift` flattens on `model_changed`, an unconfirmed SDK session id is refused, and a missing transcript or a diverged sent stream still flattens.
- The invalidation reason was written to the ledger and never read back, so a genuine invalidation (`model_selected`, `compaction`, `tree_changed`, `extensions_removed`) surfaced to the user as `registry_miss` - the reason that is supposed to mean "no record was ever found".

### Why an extension could not handle it

- The model-selector lifecycle wiring, the binding ledger and the continuity decision table are this provider extension's own internals; no extension surface can observe or replace them.

### Expected merge conflict zones

- MEDIUM: the `session_start` and `model_select` handlers in `session-registry-wiring.ts`.
- LOW: the binding map in `session-reattach.ts`, the branch readers in `session-binding.ts`, the decision-input type and the `decideNativeContinuity` entry point in `session-continuity.ts`, the decision-input construction in `session-stream.ts`.

## 2026-09-11 - Detect same-tick settings rewrites

### What changed

- `settings.ts`: the cached provider-settings loader now keys its manager cache on a SHA-256 content revision rather than `mtimeMs:size`, so a rewrite made within one filesystem mtime tick is observed.

### Why

- Linux filesystems can preserve the same mtime for two rapid writes, leaving the loader with stale provider settings despite its re-read contract.

### Why an extension could not handle it

- The cache and its invalidation key are owned by this provider extension's settings loader.

### Expected merge conflict zones

- LOW: `settings.ts` around `settingsFingerprint`.


## 2026-09-10 - Optional Claude account display names (senpi#1495)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/accounts.ts`: `AccountSlot` carries optional `displayName`; immutable `name` remains the operational identity.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/account-management.ts`: explicitly projects safe display metadata alongside existing secret-free account descriptors.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/account-command.ts`: adds rename/clear-name and renders display labels for listings, the pinned-account line and the affinity pick. Post-login naming is delegated to the shared helper, which offers it only for a machine-generated slot ID, so the lane's own "Name for this account" prompt is never followed by a second name prompt. Existing slot creation names, sentinel envelope, refresh, failover, affinity and session continuity are unchanged.

### Why

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/accounts.ts`, `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/account-management.ts` and `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/account-command.ts`: readable labels must not change the account IDs responsible for Claude credentials, config roots and SDK session bindings.

### Why an extension could not handle it

- These three paths are the provider extension's own types and command surfaces. The shared locked metadata operation and login receipt are implemented below this extension.

### Expected merge conflict zones

- LOW: slot shape in `accounts.ts`; descriptor mapper in `account-management.ts`; imports, command hints and list/add handlers in `account-command.ts`.

## 2026-09-10 - Never list a sentinel-material stored slot as an account

### What changed

- `accounts.ts`: `isSentinelSlot` recognizes a stored account whose `access` and `refresh` are both the managed sentinel, and `listAccounts` filters those out.
- `test/anthropic-subscription-accounts.test.ts`: a pool holding a real account plus a generated `login-2` sentinel slot lists only the real one.

### Why

- A shipped build stored this credential's own flat sentinel projection as a generated `login-N` slot. Selecting it fails the provider's auth check and dead-ends the request. The coding-agent auth store heals the stored entry on load (see the core tracker); this filter covers the extension's own direct reads (`readStoredCredential`) so a poisoned entry can never be selected even before that repair runs.

### Why an extension could not handle it

- The account listing is this provider's own pool surface.

### Expected merge conflict zones

- LOW: `storedSlots` filtering in `accounts.ts`.

## Recording a refused model switch keeps the stored binding (2026-09-10)

### What changed

- `session-binding.ts`: `model_change_rejected` joins `LEDGER_ONLY_ENTRY_TYPES`.

### Why

- `bindingFromStoredBranch` fails closed on any entry after the committed assistant that the model could see. The new `model_change_rejected` entry (#1526) is never projected into the LLM context, but it was absent from the set, so recording a refused switch made a later resume discard the stored SDK session: fresh upstream session, full context re-send, prompt-cache loss - caused by an entry the model never sees.

### Why an extension could not handle it

- The set is the builtin's own resume-admission policy.

### Expected merge conflict zones

- LOW: `LEDGER_ONLY_ENTRY_TYPES`.

## 2026-09-10 - Detach completed resume initialization abort listeners

### What changed

- `session-reattach.ts`: the abort listener that bounds `initializationResult`
  is now removed in a `finally` block after initialization settles.
- `test/anthropic-subscription-reattach.test.ts`: cover both successful initialization
  followed by normal request cleanup and genuine abort during pending
  initialization.

### Why

- The request controller is also aborted during normal completed-request
  cleanup. Leaving the initialization listener attached closed a healthy
  resumed query after initialization, forcing the next turn through another
  resume and eventually a full-history cache write.
- Pending and pre-aborted initialization still closes the query and rejects, so
  cancellation remains fail-closed while completed initialization no longer
  has a stale listener.

### Expected merge conflict zones

- LOW: `session-reattach.ts` initialization helper and the adjacent reattach
  regression test; no public API or generated bundle changes.

## 2026-09-10 - Validate the Claude Code executable before the SDK spawns it, fall back to PATH

### What changed

- `executable.ts`: `ExecutableDeps` gains `isFile`. `describeClaudeCodeExecutable` walks `CLAUDE_CODE_EXECUTABLE`, the compiled-Bun extraction, the platform sidecar package(s) resolved through `createRequire` rooted at the imported `@anthropic-ai/claude-agent-sdk` instance, then `claude` on PATH - and accepts a candidate only once its spawnable spelling (`path.resolve`, plus `path.toNamespacedPath` on win32 so it carries the `\?\` prefix) is a regular file in this process. `resolveClaudeCodeExecutable` returns that spelling or throws senpi's own error naming every candidate tried. `overrideExecutableDeps` / `resetExecutableDeps` expose the deps for tests the way `overrideSdkBoundary` does.
- `executable-path-lookup.ts` (new): `findExecutableOnPath` - the `where claude` / `command -v claude` walk with no shell, honouring `PATHEXT` on win32 and skipping anything that is not a regular file.
- `availability.ts`: `describeClaudeLane` reports the same resolution the query path uses (`executable`, `tried`) plus the host `runtime` (`bun` | `node`) for a doctor surface; the ambient probe already shares the resolver, so a path this process cannot stat is never spawned.

### Why

- code-yeongyu/senpi#1541: on a Windows npm-global `omo-ai` install the win32-x64 sidecar resolved (it was hoisted to `omo-ai/node_modules/`) but the SDK reported `Claude Code native binary not found at <that path>` although Explorer showed the file. senpi handed the SDK the first `require.resolve` hit unvalidated, honoured `CLAUDE_CODE_EXECUTABLE` unvalidated, and had no fallback to the working `claude.exe` on PATH; the SDK's generic wrapper then reported the miss.

### Why an extension could not handle it

- The executable string is chosen inside the builtin provider before `query()` is called; no extension hook runs between resolution and `pathToClaudeCodeExecutable`.

### Expected merge conflict zones

- LOW: `executable.ts` is fork-only; `availability.ts` grows an export above `createAmbientAuthStatusReader`. `executable-path-lookup.ts` is new. Tests: `test/claude-sdk-oauth-executable*.test.ts`, `test/anthropic-subscription-availability.test.ts`.

## 2026-09-09 - Classify multi-message cold starts as bootstrap

### What changed

- `session-stream.ts`: `createResidentAttempt` now identifies a first turn by the absence of any prior assistant message in `input.context.messages`, while retaining the no-resident-entry and no-persisted-binding checks. A fresh context can therefore bootstrap even when injected context and the actual prompt produce multiple transmitted user messages; a cold start after an assistant turn remains `flatten` with `registry_miss`.
- `anthropic-subscription-bootstrap-classification.test.ts` covers both observations through the resident session-stream fake SDK boundary.

### Why

- A multi-message first turn was incorrectly shown as `Session continuity lost - resent the full conversation (registry_miss)` even though no SDK session existed and nothing could have been lost. This was reported on Discord by samaronejr on 2026-09-09 while opening a second concurrent OmO session.

### Why an extension could not handle it

- The `firstTurn` predicate is private to the builtin resident admission path, before any extension-facing stream result or continuity observation is emitted.

### Expected merge conflict zones

- LOW: `session-stream.ts` next to the `createResidentAttempt` `firstTurn` predicate and the focused bootstrap classification test.

## 2026-09-08 - `/claude-account add` relays login prompts through the shared account-command interaction

### What changed

- `account-command.ts`: `addAccount` builds its `AuthInteraction` with `createExtensionLoginInteraction` from `../oauth-login-interaction.ts` instead of a local relay that sent every prompt to `ctx.ui.input(prompt.message)`. Prompts now honour their type and placeholder and are dismissed when the provider aborts them; `auth_url` opens the browser in the TUI and `device_code` prints the user code. `ClaudeAccountCommandDeps` gains an optional `openBrowser` so tests can observe the launch. The local `authEventMessage` helper is gone.

### Why

- code-yeongyu/senpi#1485 fixed the same relay shape in `/gpt-account add`; the Claude command shared the placeholder, per-prompt-signal and browser gaps, so both commands now use one implementation.

### Why an extension could not handle it

- The command is registered by the builtin provider extension and drives `modelRuntime.login` directly; no user extension can interpose on that relay.

### Expected merge conflict zones

- LOW: `account-command.ts` import block, `ClaudeAccountCommandDeps`, and `addAccount`. Fork-only file.

## 2026-09-07 - Restart bindings survive ledger entries appended after the committed assistant

### What changed

- `session-commit-boundary.ts`: `assistantContentHash` fingerprints only the semantic payload of each block - `text`, `thinking` (text and signature), and `toolCall` `{id, name, arguments}` - plus role/api/provider/model. Timing stamps, streaming indices, partial JSON, and any other transport metadata no longer participate; an unknown block shape is still hashed whole (fail-closed).
- `session-binding.ts`: `bindingFromStoredBranch` no longer requires the committed assistant to sit immediately after the marker, and no longer checks the suffix against a hard-coded allowlist of custom types. The committed assistant is the first `message` entry after the marker; every entry the session-manager never projects into the LLM context (`custom` of any type, `label`, `session_info`, `thinking_level_change`, `model_change`, `configuration_update`, plus the goal-continuation `custom_message`) is admitted before and after it. Entries the model can see - `message`, any other `custom_message`, `compaction`, `branch_summary` - still fail closed.

### Why

- oh-my-openagent#7925 (`assistant_rewritten` cascade): the commit boundary compared a hash taken at the last `message_update` with the `message_end` message. Both carry the same answer, but the stream pipeline keeps stamping metadata around it after the last update (senpi#691 fixed one such field, thinking timing, by denylisting it). Every new volatile field re-opens the same hole: a plain turn commits as `rewritten`, the next turn forks or flattens, and after a flatten there is no earlier assistant boundary so every following turn flattens again with the whole conversation. Allowlisting the semantic payload closes the class instead of the instance; an extension that actually rewrites text, thinking, or tool arguments is still detected.
- oh-my-openagent#7925: every `omo --session <id>` resume cold-seeded with `registry_miss` and the sidecar vanished. The co-resident memory extension appends `custom` ledger records after each turn and one more on every `session_start`, none of which were in the allowlist, so the next restart deleted a valid sidecar. The allowlist had already been patched twice for the same defect class (stop hooks, rule scans, goal warm-ups); the correct invariant is "never reaches the model", which the entry type decides, not the writer.

### Why an extension could not handle it

- The sidecar validation is private to this builtin's restart path; no extension hook observes it.

### Expected merge conflict zones

- MEDIUM: `session-binding.ts` around `bindingFromStoredBranch` and the retired `SAFE_BINDING_SUFFIX_TYPES` allowlist.
- LOW: `session-commit-boundary.ts` around `assistantContentHash`.

## 2026-09-07 - Emit one continuity observation per turn (discarded attempts stay silent)

### What changed

- `session-turn-attempt.ts`: `staged.emit()` moved out of the attempt generator's `finally` onto the retained-completion path. A discarded attempt (account failover unwinds the generator via `return()`) and an internally-failed attempt (throws to `catch`) now emit nothing; only an attempt consumed to completion emits, so a turn yields exactly one continuity observation. A turn where every attempt fails still yields the single terminal observation from `residentSessionMessages`.

### Why

- senpi#1432 follow-up: the observability contract (session-observability.ts head comment and the AGENTS.md invariant) promises exactly one observation per completed turn, but the `finally` emitted the discarded attempt's staged decision too. A two-account failover turn therefore logged two `claude_sdk_oauth_session_continuity` events (the discarded `delta` plus the retained `fork`), and a fully-failed turn logged its staged decision plus the terminal error - inflating the continuity counts the #1432 report was built on.

### Why an extension could not handle it

- The attempt lifecycle and the staged-observation emit are private to this builtin provider; no extension hook observes attempt retention.

### Expected merge conflict zones

- LOW: `session-turn-attempt.ts` around the generator `try/catch` tail (the removed `finally`).


## 2026-09-07 - Reattach across account failover; retire the unwired failover decision

### What changed

- `session-continuity.ts`: `ContinuityDecisionInput.crossAccountResumeSupported` is a required boolean, filled by `session-stream.ts` from `auth.authLane !== "config-dir"`. `decideFromBinding` flattens account drift only with `cross_root_unsupported` on the config-dir lane; otherwise it falls through to the retry checkpoint (same-turn failover forks at the pre-turn boundary with reason `timeout_retry`) and the prefix checks (a matching prefix reattaches with reason `account_changed`). `model_changed` still flattens.
- Removed `decideFailoverContinuity`, `FailoverContinuityInput`, `FailoverLane`, and `test/claude-sdk-oauth-failover-continuity.test.ts`. Tests were flipped in `anthropic-subscription-restart-binding-drift.test.ts`, `anthropic-subscription-restored-security.test.ts`, and `anthropic-subscription-continuity-retry-checkpoint.test.ts`; added regression coverage in `suite/regressions/1432-anthropic-subscription-failover-reattach.test.ts`.

### Why

- Issue #1432: on multi-account sessions a rate-limited attempt is discarded (`session-turn-attempt.ts` `discard()` closes the live entry), the next account's attempt takes the binding path, and `decideFromBinding` flattened on `account_changed` before the retry checkpoint could run, so every failover re-sent the whole conversation (observed 100 `flatten`/`account_changed` in one day, count up to 409). The session-stable HRW ranking re-selects the primary account when its 60 s block expires, so the cycle repeated. `decideFailoverContinuity` (3b8a5f828, 2026-08-01) described the intended behavior but was never called, and the "shared-root lanes reattach on failover" invariant documented below was never implemented.

### Why an extension could not handle it

- The decision table and the binding admission are private to this builtin.

### Expected merge conflict zones

- MEDIUM: `session-continuity.ts` (`ContinuityDecisionInput`, head of `decideFromBinding`, removed failover block).
- LOW: `session-stream.ts` `decideNativeContinuity` call site; the flipped test files.

## 2026-09-07 - Reattach restart bindings across prompt/toolset drift; date-line normalization survives trailing appends

### What changed

- `session-continuity.ts`: `identityDrift` now reports `system_prompt_changed` / `toolset_changed` instead of the bare `options_changed`. `decideFromBinding` flattens only on `account_changed` / `model_changed`; prompt/toolset drift falls through to the normal prefix checks and a matching prefix reattaches with the drift reason (divergence reasons still win). The live-entry path is unchanged structurally and simply surfaces the split reasons.
- `session-sync.ts`: `GENERATED_DATE_LINE` no longer anchors the `Current working directory:` line to end-of-string, so the date/cwd pair is neutralized wherever it sits in the prompt.
- Tests: `anthropic-subscription-restart-binding-drift.test.ts` (new) pins the restart contract and midnight stability with trailing appends; `anthropic-subscription-fingerprint.test.ts`, `anthropic-subscription-restored-security.test.ts`, `anthropic-subscription-continuity-decision.test.ts`, `anthropic-subscription-session-registry-wiring.test.ts` expectations moved from `options_changed` / `flatten` to the split reasons / `reattach`.

### Why

- oh-my-openagent#7884: a plain `omo --session <id>` resume after a restart printed `Session continuity lost - resent the full conversation (options_changed) - sent 485.5KB`. Two defects compounded: (1) a restart binding flattened on any fingerprint drift, while the live path reattaches on the same drift; (2) the date-line normalization required the cwd line to be the last line of the prompt, but a real prompt carries hundreds of lines of extension appends (`<Task_Management>`, bash timeout policy, terminal prompt, memory) after it, so `systemPromptHash` drifted at every UTC midnight and every restart-resume across a midnight or an engine/prompt upgrade re-sent the whole conversation.
- A restart has no live query: the resume builds a fresh `query()` carrying the CURRENT options and hooks, so the 2026-09-0x note that a `HOST_TOOL_POLICY_FINGERPRINT` bump "cold-seeds once" on the first admission after upgrade is superseded - the bump now reattaches with `toolset_changed`, and resident sessions still re-fingerprint through the live path as before. Account/model drift keeps failing closed because those are lineage identity, not per-query options.
- The split reasons answer the issue's request to see WHICH option group changed: `session.log` continuity events now carry `system_prompt_changed` or `toolset_changed`. `options_changed` stays in the sanitized vocabulary for historical log lines but is no longer emitted.

### Why an extension could not handle it

- The continuity decision table, the persisted binding admission, and the fingerprint digest are private to this builtin provider; no extension hook observes the restart binding or the hash inputs.

### Expected merge conflict zones

- MEDIUM: `session-continuity.ts` `identityDrift` and the head of `decideFromBinding` (drift gate + reattach reasons).
- LOW: `session-sync.ts` `GENERATED_DATE_LINE` regex and its docblock; the four updated test files around `options_changed` expectations.

## 2026-09-06 - Preserve early terminal results during turn claim

### What changed

- `session-registry-pump.ts` and `session-turn-claim.ts` retain a matching SDK result received before replay claim and attribute it when the claim arrives instead of discarding the turn as `SessionTurnAttributionError`.
- `test/anthropic-subscription-session-registry.test.ts` covers the deterministic early-result ordering.

### Why

- Claude SDK OAuth can emit a terminal result before the replayed user message; the result belongs to the submitted turn and must settle it safely.

### Why an extension could not handle it

- The race occurs inside the builtin provider's private async query pump and turn claim state machine, before extension messages are delivered.

### Expected merge conflict zones

- LOW in `session-registry-pump.ts` and `session-turn-claim.ts` around pre-replay buffering and claim handling; test addition near the session registry pump fixtures.


## 2026-09-03 - Persist compaction-aware restart bindings

### What changed

- `session-binding.ts`: requires a matching sent-prefix digest for closed-entry fallback bindings, and admits only labels, approved metadata, goal-cache warmups, and the goal-continuation custom message after a committed assistant.
- `session-registry-wiring.ts`: hashes the converted, compaction-aware session context at `message_end`, including an empty transmitted-message list, and falls back to a verified binding when the resident entry has already closed.

### Why

- Restart persistence must use the same provider-visible projection as admission, preserve valid count-zero anchors, and fail closed when lineage identity is unavailable or later conversation may already have reached the SDK.

### Why an extension could not handle it

- The SDK sent-stream digest, resident binding lifecycle, and restart sidecar are private to this builtin provider lane; no external extension hook can safely reconstruct them at `message_end`.

### Expected merge conflict zones

- MEDIUM: `session-binding.ts` around stored-binding identity checks and safe suffix validation.
- MEDIUM: `session-registry-wiring.ts` at the `message_end` persistence boundary and converted context hashing.

## 2026-09-03 - Classify Fable usage-credit failures as entitlement

### What changed

- `errors.ts`: added `SdkErrorKind` `entitlement` and classified prose matching `requires usage credits`, `/usage-credits`, and `credits_required` as `{ kind: "entitlement", retryable: false }`.
- `guidance.ts`: `sdkErrorGuidance("entitlement")` tells the user to switch models, enable usage credits, or pin another account.

### Why

- #709: Claude Code returns "Fable 5 requires usage credits" for subscription accounts. Classifying that as `rate_limit` would block the single account for 60s and prevent Opus fallback on the same account. Non-retryable entitlement is thrown immediately (no account block); AgentSession's hard-error fallback already advances to the next model.

### Why an extension could not handle it

- SDK error classification and auth guidance live inside this builtin provider before any extension-facing result exists.

### Expected merge conflict zones

- MEDIUM in `errors.ts` around `classifySdkError` prose matchers and the `SdkErrorKind` union.
- LOW in `guidance.ts` around `sdkErrorGuidance`.
## 2026-09-03 - State host-tool denial as a fact, not an instruction to end the turn
## 2026-09-03 - Fail closed when a managed lane has no accounts (LAB-27)

### What changed

- `tools.ts`: `TOOL_EXECUTION_DENIED_MESSAGE` and `HOST_TOOL_EXECUTION_DENIED_MESSAGE` now state that Senpi executes the tool on the host and returns the result as the next user message; the copy no longer tells the model to end the turn. `HOST_TOOL_POLICY_FINGERPRINT` is `host-tool-denial-v2` so resident sessions re-fingerprint instead of silently keeping the old denial text; because `toolsetHash` is also persisted in the restart sidecar, the first admission after upgrading cold-seeds once (`flatten` / `options_changed`) instead of resuming the pre-bump SDK session - intended, pinned by `anthropic-subscription-fingerprint.test.ts`. PreToolUse still denies with `continue: false` and `permissionDecisionReason`; there is no Stop hook.
- `session-sync.ts`: `configFingerprint` still hashes `hostToolPolicy: HOST_TOOL_POLICY_FINGERPRINT` into `toolsetHash`; the bump is what makes a wording-only denial change retire live queries via `options_changed`.

### Why

- senpi#784 / oh-my-openagent#7115: agents diagnosed "Do not retry with other tools; end the turn." as a failure and retried with other tools. The denial is not a failure - Senpi executes the captured call and returns the result as the next user message. A wording-only change without bumping the fingerprint would leave resident queries serving the old reason.

### Why an extension could not handle it

- Host-tool denial hooks and the session fingerprint are private to this builtin provider; no extension hook sees `permissionDecisionReason` or `toolsetHash`.

### Expected merge conflict zones

- LOW: `tools.ts` denial constants and `HOST_TOOL_POLICY_FINGERPRINT`.
- LOW: `session-sync.ts` `configFingerprint` `hostToolPolicy` field.
### What changed

- `auth-lane.ts`: `managedPool` no longer folds an empty account pool into the ambient return. The ambient lane still returns `undefined` and spawns the host Claude CLI lane; an explicit or resolved managed lane (`oauth-slots`, `config-dir`) with zero stored and zero environment accounts now throws `NO_MANAGED_ACCOUNTS_ERROR` (`authentication_failed: No Claude SDK OAuth accounts configured for the managed lane; run /login claude-sdk-oauth or set CLAUDE_CODE_OAUTH_TOKEN`) before any subprocess is spawned.

### Why

- After `/logout claude-sdk-oauth` (or with a hand-written `tokenInjection: "oauth-slots"` and no slots), the combined `lane === "ambient" || accounts.length === 0` guard returned `undefined`, and `queryWithAuthLane` then built an ambient child environment and ran the SDK against whatever the host `claude` CLI happened to be logged into. A user who chose a managed lane silently got answers billed to an unrelated local Claude login, and `/logout` was not authoritative. The availability predicate in `oauth-login.ts` can hide the provider, but `streamAnthropicSubscription` reaches `queryWithAuthLane` directly, so the spawn path had to refuse on its own.
- The ambient default of oh-my-openagent#6784 is preserved deliberately: unset `tokenInjection` with an empty store still resolves to `ambient` through `resolveEffectiveLane` and keeps spawning ambiently.

### Why an extension could not handle it

- Lane resolution and the pre-spawn credential decision live inside this builtin provider's `managedPool`/`queryWithAuthLane`; no extension hook runs between lane selection and the SDK subprocess spawn.

### Expected merge conflict zones

- LOW in `auth-lane.ts` around the `managedPool` lane guard (one condition split into two statements plus one module-level message constant).
## 2026-09-03 - Never resume an SDK session id the SDK never acknowledged

### What changed

- `session-registry.ts`: `AnthropicSubscriptionSessionEntry.sdkSessionIdConfirmed` records whether the SDK acknowledged the entry's session id; entries created from a resume start confirmed, entries whose id `getOrCreate` minted locally start unconfirmed.
- `session-registry-pump.ts`: a `system`/`init` message and the replay echo that claims the turn both mark the entry confirmed (either proves Claude Code runs under that id).
- `session-reattach.ts`: `ContinuityBinding.sdkSessionIdConfirmed` carries the flag; `bindingFromEntry` copies it.
- `session-turn-attempt.ts`: bindings are published with the flag instead of silently; an attempt whose failure says `No conversation found with session ID` forgets the binding outright, because Claude Code has declared the bound id dead.
- `session-continuity.ts`: `withoutUnconfirmedResume` turns a `reattach`/`fork` decision on an unconfirmed binding into `flatten` with the new reason `session_unconfirmed`; same-turn retry checkpoints (`timeout_retry`) are unaffected because they never resume the id.
- `session-observability.ts`: `ContinuityReason` gains `session_unconfirmed`.

### Why

- oh-my-openagent#7562: switching a long session to `claude-sdk-oauth` cold-seeds with a locally minted id; when that first attempt fails before Claude Code echoes anything (result before replay claim, API error), the retry checkpoint still carried the unconfirmed id, the next turn chose `reattach`, Claude Code answered `No conversation found with session ID`, and every later turn repeated the cycle with zero usage. Resuming is now gated on acknowledgement, and an id Claude Code reports missing is dropped instead of retried.

### Why an extension could not handle it

- Continuity decisions and binding publication are private to this builtin's resident-session lane; no extension hook sees the `init`/replay frames or the binding map.

### Expected merge conflict zones

- LOW: `session-continuity.ts` `decideNativeContinuity` entry branch, `session-turn-attempt.ts` publish/catch paths, `session-registry-pump.ts` init/claim handling, the `ContinuityReason` union.
## 2026-09-03 - Map malformed content entries to text instead of broken image blocks

### What changed

- `content-blocks.ts`: new shared `appendSdkContentBlocks` mapper. Raw string entries become text blocks, well-formed images keep `media_type`/`data`, and anything else becomes an omission placeholder.
- `prompt-bridge.ts`: flatten `appendContentBlocks` delegates to the shared mapper and keeps hasText / "(see attached image)" semantics.
- `session-sync.ts`: resident delta `appendContent` delegates to the same mapper and ignores the boolean.

### Why

- Persisted tool results can include raw strings (OmO formatter notes mixed into `toolResult` content). Both bridges treated every non-`text` entry as a base64 image, so a string became `{type:"image", source:{media_type: undefined, data: undefined}}` and Claude Code aborted the next query with a Buffer/string type error ([oh-my-openagent#7660](https://github.com/code-yeongyu/oh-my-openagent/issues/7660)).

### Why an extension could not handle it

- Flatten and resident-delta content-block mapping are private to this builtin provider. An external extension cannot rewrite those SDK blocks after they are assembled.

### Expected merge conflict zones

- LOW in `prompt-bridge.ts` around `appendContentBlocks`.
- LOW in `session-sync.ts` around `appendContent`.
- NEW file `content-blocks.ts`.
## 2026-09-03 - Accept a rotation-projected OAuth slot as configured
## Surface SDK error text and classify is_error results (2026-09-03)

### What changed

- `oauth-login.ts`: the `configuredFor` predicate behind `check` and `resolveAmbient` counts a stored credential whose top-level OAuth fields are concrete (neither `access` nor `refresh` is the managed sentinel) as one account, in addition to the `accounts` array and environment tokens. A projected sentinel still counts as zero, so the ambient opt-in path is unchanged.

### Why

- Shared credential rotation projects one named slot onto the flat credential shape and strips `accounts` before handing the credential to the provider. The predicate only counted `accounts`, so a projected concrete slot counted as zero accounts and the provider reported "Provider is not configured: claude-sdk-oauth" — which a user hit as a failing second login.

### Why an extension could not handle it

- This IS the extension side: the availability predicate lives in this builtin provider's auth config and runs before any request-scoped hook.

### Expected merge conflict zones

- LOW: `oauth-login.ts` around the `accountCount` computation in `configuredFor`. The same hunk appears in the open PRs #1304 and #1196.
- `errors.ts`: added shared extraction for assistant text and `is_error` result failures, transport classification, and SDK code classifications.
- `auth-lane.ts`: shared SDK failure extraction now carries real text, and transient token refresh failures are marked as server errors instead of permanent auth errors.
- `stream.ts`: assistant and result failures terminate ambient streams with their actual text.
- `session-registry-pump.ts`: `is_error` results reject and close claimed resident turns.
- `session-turn-attempt.ts`: only genuine successful results record a successful turn.
- `guidance.ts`: added version-floor and model-not-found remediation guidance.
- `stream-guidance.ts`: appends actionable binary guidance to surfaced SDK errors.

### Why

- Claude Code emits useful API text beside a bare `unknown` assistant error and can mark an otherwise `success` result as `is_error`; losing either signal hides version failures and prevents session-limit and API-error failover.

### Why an extension could not handle it

- These SDK messages are classified inside the builtin provider's ambient stream, managed auth lane, and resident session pump before any extension-facing result exists.

### Expected merge conflict zones

- MEDIUM in `errors.ts`, `auth-lane.ts`, and `stream.ts` around SDK message failure extraction.
- LOW in `session-registry-pump.ts`, `session-turn-attempt.ts`, `guidance.ts`, and `stream-guidance.ts`.
## 2026-09-02 - Honor tool-less summarization requests

### What changed

- The non-resident Claude SDK OAuth lane maps explicit `toolChoice: "none"` requests to `tools: []`, strict MCP configuration, and `maxTurns: 1`, and skips the custom-tools MCP server. Empty tool contexts also send `tools: []` without changing strict MCP, turn limits, or normal MCP behavior.

### Why

- Compaction's tool-use-hijack retry forbids tool calls with `toolChoice: "none"`. The lane previously ignored that option and still offered host-denied built-in and custom tools, causing an empty summary instead of allowing the retry to produce text.

### Why an extension could not handle it

- The SDK query options and custom MCP server are assembled inside this builtin provider lane before the SDK boundary. An external extension cannot alter those request-scoped options after provider dispatch.

### Expected merge conflict zones

- LOW in `options.ts` around `buildAnthropicSubscriptionQueryOptions` tool selection and strict MCP configuration.
- LOW in `stream.ts` around non-resident custom MCP server construction.


## 2026-09-02 - Count SDK api_retry as stream liveness

### What changed

- Regression coverage pins that `system/api_retry` is the first stream event on both query and resident-pump paths.

### Why

- SDK retry notices prove the provider stream is alive and must prevent a false stream-start timeout before assistant content arrives.

### Why an extension could not handle it

- The SDK message-to-stream event boundary is internal to the builtin claude-sdk-oauth lane.

### Expected merge conflict zones

- LOW: claude-sdk-oauth stream regression tests.

## 2026-08-21 - Cache provider settings loads by mtime+size to cut lock convoy

### What changed

- `settings.ts`: `loadAnthropicSubscriptionProviderSettingsFromDisk` caches the `SettingsManager` instance keyed on (cwd, mtimeMs:size of the global and project settings.json). A cache hit skips `SettingsManager.create` and its two locked disk reads; environment overrides are re-parsed on every call so live env changes take effect immediately.

### Why

- `fallbackEligible()` calls this loader on every retry-fallback candidate probe. A fresh `SettingsManager` per call took the cross-process settings lock twice; under error storms this multiplied into hundreds of locked disk reads per session per error, driving the lock-retry busy-wait (fixed in core) that froze the TUI.

### Why an extension could not handle it

- This IS the extension side: the cache is local to the provider settings loader.

### Expected merge conflict zones

- `settings.ts` around `loadAnthropicSubscriptionProviderSettingsFromDisk`.


## 2026-08-20 - Terminate policy refusals without waiting for the stream watchdog

### What changed

- `refusal.ts` recognizes the pinned SDK's terminal `system/model_refusal_no_fallback` message and its documented
  older assistant `message.stop_reason: "refusal"` shape, preserving the policy category and display explanation in a
  typed terminal error. The fallback-retry notice remains non-terminal.
- `auth-lane.ts` classifies that error as non-retryable before account failover, `stream.ts` terminates non-resident
  streams immediately, and `session-registry-pump.ts` settles and closes a resident turn without reading another SDK
  message.
- `test/anthropic-subscription-refusal.test.ts` covers structured ambient and resident refusals plus the legacy assistant
  frame, with iterators that fail if consumption proceeds past the refusal.

### Why

Claude policy and cybersecurity refusals can end without an SDK `result` message. The resident pump treated the
refusal notice as an ordinary message and kept waiting for a result, so the provider watchdog fired about 90 seconds
later and the timeout retry ladder re-sent the paid conversation. Refusal is a terminal model decision, not a
stream-start transport failure or an account failover condition.

### Why an extension could not handle it

The dropped signal sits inside this builtin provider's private SDK message consumer and resident query pump. No
external extension hook can settle the active resident turn or prevent its timeout retry after the SDK message has
been consumed here.

### Expected merge conflict zones

- LOW in `auth-lane.ts` at `sdkFailure`, `stream.ts` at the SDK message loop, and `session-registry-pump.ts` at active
  turn message handling.

## 2026-08-20 - Same-turn timeout retries fork at the pre-turn boundary (issue #723)

### What changed

- `session-reattach.ts`: `ContinuityBinding` gained an optional in-memory-only `unansweredTurnDigest`. It
  rides the existing clone/remember paths but is NEVER persisted: `storedBindingFromEntry`
  (`session-binding.ts`) builds the sidecar record from an explicit field list, and the strict
  `schemaVersion: 1` schema (`session-binding-store.ts`) rejects any record carrying it.
  Tests: `test/anthropic-subscription-binding-store.test.ts` (round-trip rejects it).
- `session-turn-attempt.ts`: an attempt that pushed its user payload but ended aborted, failed, or
  discarded now remembers a retry checkpoint binding anchored at the PRE-TURN boundary
  (`bindingFromEntry(entry, hashes.slice(0, entry.sentCount))` + the attempted turn's full sent-stream
  digest). Covers the `turn.aborted` resolution, the queue-failure (completion rejected) path, and
  `discard()` before `closeSession`.
- `session-continuity.ts`: `decideFromBinding` gains a branch ahead of the existing prefix logic — when
  the binding carries a checkpoint, the FULL current sent stream hashes to it, and the prefix at
  `binding.sentCount` matches, it returns `fork` at `binding.lastAssistantUuid` (`reason:
  "timeout_retry"`), or the cold-seed `flatten` with the same reason when no boundary exists (first
  turn). A digest mismatch falls through to the pre-existing branches unchanged.
- `session-observability.ts`: `ContinuityReason` union and the sanitizer allowlist admit
  `timeout_retry`. No new event types; one observation per main turn is preserved.
- Tests: `test/suite/regressions/723-anthropic-subscription-timeout-abort-retry-continuity.test.ts`,
  `test/anthropic-subscription-continuity-decision.test.ts`, `test/anthropic-subscription-continuity-retry-checkpoint.test.ts`.

### Why

A stream-start-timeout abort closes the SDK session with the turn's user message already appended and
  un-answered. The retry then re-attached to that lineage and appended the SAME message again — one
  duplicate per attempt, ~8K tokens of cache re-billing per attempt, and for a first turn (no assistant
  boundary, binding absent) a full re-flatten of the whole conversation at full price on every attempt
  (issue #723: $25 per 6 minutes, $1084 over 3 days on worker dispatch). Forking at the pre-turn
  boundary rewinds past the orphaned message, so the retry's request byte-layout matches the failed
  attempt's and the provider serves it from prefix cache; a first turn re-seeds byte-identically
  (flatten is a deterministic function of context), which is likewise cache-read after the first write.

### Why an extension could not handle it

- The retry checkpoint must be recorded where the attempt's outcome is known (`session-turn-attempt.ts`)
  and consumed by the resident-lane continuity decision table (`session-continuity.ts`) — both are
  internal to this builtin's resident session machinery; no extension hook observes attempt outcomes or
  continuity bindings.

### Expected merge conflict zones

- `session-continuity.ts` in `decideFromBinding` (head of the function) — upstream continuity reworks
  touch the same function.
- `session-turn-attempt.ts` attempt-outcome block and `discard()` — same file upstream reworked in the
  2026-08-01 continuity pass.
- `session-reattach.ts` `ContinuityBinding` field list.
- `session-observability.ts` `ContinuityReason` union tail and `SANITIZED_REASONS` set (mechanically
  duplicated literals; both must gain the member).

## 2026-08-20 - SDK bundle loads on first stream instead of at CLI startup

### What changed

- New `sdk-boundary.lazy.ts` owns the single deferred `import("@anthropic-ai/claude-agent-sdk")`, caching the
  module and sharing one in-flight promise across concurrent callers. `sdk-boundary.ts` keeps its synchronous
  `getSdkBoundary()` surface and re-exports `loadClaudeAgentSdk`; its default members read the loaded module
  (`getSessionMessages` is async and self-loads, `query` / `createSdkMcpServer` are synchronous SDK functions
  and therefore require the preload). Its exported types are now derived from the loader's module type instead
  of from value imports.
- The three async entry points that reach a synchronous SDK member now await the loader first:
  `stream.ts` (`streamAnthropicSubscription`, before `getSdkBoundary().query` and the resident-session lane),
  `session-reattach.ts` (`reattachSession`, before `getOrCreateSession` builds a query), and `custom-tools.ts`
  (`buildCustomToolServers`, now async, before `createSdkMcpServer`). A future call site that skips the preload
  fails with a named error at that call rather than silently restoring the startup import.
- The tiny `@anthropic-ai/claude-agent-sdk/extract` entrypoint used by `executable.ts` is unaffected and stays
  a static import; only the 1.2 MB `sdk.mjs` bundle moved.

### Why

- Importing `dist/main.js` is roughly 70% of CLI boot wall time, and the SDK bundle was parsed and evaluated on
  every start even though only the claude-sdk-oauth streaming lane ever calls into it. Deferring it removes that
  cost from every run that never opens a Claude SDK stream, with no behavior change for runs that do.

### Why an extension could not handle it

- The static import lives in this builtin provider's own SDK boundary module. An extension cannot remove an
  import edge from a module the core already loads, and re-registering the provider id would fork the auth lane,
  session registry, and failover wiring that live here.

### Expected merge conflict zones

- MEDIUM in `sdk-boundary.ts`: the import block and the `defaultSdkBoundary` literal, which upstream also touches
  when adding SDK members. A new member must be added to `sdk-boundary.lazy.ts`'s module projection as well.
- LOW in `stream.ts` and `session-reattach.ts` at the first statement of the async body (the added `await`).
- LOW in `custom-tools.ts` at the `buildCustomToolServers` signature, now async.

## 2026-08-19 - Kill-switched lane leaves implicit fallback expansion

### What changed

- `index.ts`: the provider registration passes `fallbackEligible`, returning false only under the
  verbatim `enabled: false` kill switch. An absent flag and unreadable settings stay eligible, so an
  explicit senpi-side login keeps the lane in bare-family fallback expansion.
  Tests: `test/suite/anthropic-subscription-fallback-eligibility.test.ts`.

### Why

- Bare expansion ranked lanes by credential only; a kill-switched lane could still consume an expansion
  slot it is guaranteed to refuse (see `core/extensions/changes.md` 2026-08-19).

### Why an extension could not handle it

- This IS the extension side of the `ProviderConfig.fallbackEligible` registration field.

### Expected merge conflict zones

- `index.ts` provider registration object.
 extension changes

## 2026-08-19 - Ambient auth lane requires an explicit opt-in

### What changed

- New provider setting `claudeSdkOauthProvider.enabled` (boolean, absent means false) plus the matching
  `SENPI_CLAUDE_SDK_OAUTH_ENABLED` env var (`1`/`true`/`0`/`false`, case-insensitive), parsed in `settings.ts` with the
  same boolean style the cursor-cli-oauth sibling uses. It follows the directory's standing precedence rule:
  env > project settings > global settings > default.
- `configuredFor` in `oauth-login.ts` now gates **only** the ambient branch: when the resolved lane is `ambient` and no
  `CLAUDE_CODE_OAUTH_TOKEN*` env account exists, it returns false unless the flag is true, instead of probing the host
  Claude CLI. It remains the single predicate behind both `check` and `resolveAmbient`, so availability and resolution
  still cannot disagree.
- Stored auth.json accounts and env OAuth tokens stay available with the flag unset: an explicit senpi-side login is
  itself the opt-in, so this is not a regression for anyone who ran `/claude-account` or exported a token.
- `index.ts` widens its deliberately narrow `readSettings` projection from `{ tokenInjection }` to
  `{ tokenInjection, enabled }` so the flag reaches the predicate, and accepts an optional `readSettings` extension dep
  (alongside the existing `readAmbientAuthStatus`) so tests can declare a settings block without touching disk.

### Why

- The provider reported itself AVAILABLE merely because the host's Claude Code CLI happened to be logged in: the
  SDK-bundled `claude` binary exits 0 for `auth status`, so on any Mac with Claude Code installed senpi silently spent
  the user's Claude Pro/Max subscription with zero senpi-side consent. Host state is not consent; opt-in must be
  explicit and default to off.

### Why an extension could not handle it

- The predicate is the builtin provider's own `oauth.check` / `oauth.resolveAmbient` pair, constructed inside
  `createOAuthConfig`. An external extension cannot narrow another provider's availability without re-registering the
  provider id, and doing so would fork the auth lane, session registry, and failover wiring that live here.

### Expected merge-conflict zones

- LOW in `settings.ts` (`AnthropicSubscriptionProviderSettings` field list, `parseProviderSettings` and
  `parseEnvironmentSettings` return literals - upstream additions land in the same two literals).
- MEDIUM in `oauth-login.ts` at the `configuredFor` ambient branch, which upstream also touches for lane selection.
- LOW in `index.ts` at the `createOAuthConfig` deps literal.
- LOW in `test/support/anthropic-subscription-provider.ts` (`composedProvider` gained a third `settings` parameter) and in the
  ambient tests that now pass `{ enabled: true }`.

## 2026-08-18 - Anchor restart records at branch state (issue #6981 review)

### What changed

- The persisted record is derived from the resident registry entry plus the sent-hashes the branch actually carries.
  The process binding map is no longer read at `message_end`: it holds the previous turn's state while that handler
  runs, and only a prefix digest right after a restart, so reading it anchored this turn's marker to a stale or absent
  sent-stream (duplicate resend after restart) or threw on the restored shape (orphaned marker, silent flatten on the
  next restart).
- The safe-suffix allowlist now admits the whole display-only metadata family the co-resident builtins append after a
  committed assistant: stop-hook state/diagnostics/output, rule activations, and rule scans. Previously a project with
  a Stop hook emitting diagnostics or output failed restore on every restart.
- Records are keyed and compared by canonical session path, so a symlinked directory or another spelling of the same
  file resolves to one sidecar instead of silently losing the binding.
- A non-`clean` commit outcome no longer anchors a record, an orphaned record whose session id does not match is
  deleted rather than left on disk, and the pending-fork labels that lost their producers are gone.
- `session_before_fork` no longer records a taint: forks mint a new session id and file, so the taint was unreachable;
  `session_start(fork)` invalidation plus path/session binding is what isolates a fork.

### Declared residuals

- Branch-derived hashes decline to anchor when a compaction boundary sits on the branch: the walk is not
  compaction-aware while admission compares against the compaction-truncated context, so anchoring across a boundary
  would inflate `sentCount` and flatten every later restart. Declining leaves restart resume unavailable for that
  session instead of silently wrong. Not reachable while this lane is active (the lane stands senpi compaction down),
  so it needs a compaction entry from another provider's turns, a legacy version, or an imported file.
- `isContentlessUserMessage` matches only a literal zero-length array, while the context path normalizes a null or
  missing `content` to an empty array before filtering. A legacy, imported, or hand-edited message with a null
  `content` therefore diverges between the two derivations. It fails closed (cold-seed), and it is the same untrusted
  input class the trust boundary covers.
- `verifyRestoredTranscript` requires the stored assistant boundary to exist in the transcript, not to be its tip.
- A `custom_message` or `branch_summary` entry shifts the same way: the context path converts both to a user message
  and hashes them, while the branch walk skips them because they persist as their own entry types rather than as
  `message`. The branch therefore under-counts, never over-counts, so a restart either flattens (divergence inside the
  anchored prefix) or re-sends the later messages as delta (divergence after it). The cost is a lost cache, not a
  wrong resume, and unlike the compaction residual it self-corrects rather than persisting.

### Trust boundary

- The session JSONL is untrusted input (it can be imported, hand-edited, or copied) and carries only a capability-free
  marker. The sidecar is the trusted store: mode 0600, strict schema, bounded size, keyed to one canonical session
  path and session id. Integrity rests on same-user file ownership, the same boundary as the SDK's own config dir.

### Cost

- Each committed assistant appends one small marker entry to the session file and rewrites the fixed-size sidecar, so
  session files grow by one marker per assistant message (several per tool-loop turn) while the record itself stays
  constant-size regardless of conversation length.

## 2026-08-18 - Persist restart bindings for headless continuation (issue #6981)

### What changed

- Successful resident turns append a capability-free branch marker and atomically replace a private, fixed-size
  sidecar containing the SDK lineage, sent-prefix digest, assistant hash/boundary, identity, and prompt/tool
  fingerprints.
- Startup/resume restores only when the sidecar belongs to the current session file and header, its exact marker and
  adjacent committed assistant remain on the active branch, and the local SDK transcript still contains the stored
  top-level assistant boundary. Imported JSONL and legacy custom payloads are never lineage authority.
- Provider exits, assistant rewrites, accepted compaction, forks, tree navigation, and extension removal delete
  durable and process state. Persisted identity drift and config-dir transcript roots fail closed; reload retains the
  fresher process binding, and nested binding state is copied at the registry boundary.

### Why

- `omo -p -c` restores the Senpi JSONL session in a new process, but the SDK registry and binding maps are module
  memory. The existing checkpoint parser was never wired into runtime append or restore, so every headless
  continuation started without a binding and re-sent the full conversation with `registry_miss`.

### Why an extension could not handle it

- The binding contains private SDK lineage and sent-stream hashes created inside this builtin provider. No external
  extension can reconstruct that state after the provider process exits.

### Expected merge-conflict zones

- MEDIUM in `session-binding.ts`, `session-binding-store.ts`, `session-registry-wiring.ts`,
  `session-continuity.ts`, `session-reattach.ts`, and `session-stream.ts`; LOW in their focused tests and issue #6981
  regression.

## 2026-08-18 - Select the Claude binary for the host libc

### What changed

- Linux executable resolution now tries the glibc package first on glibc hosts and when libc detection is unavailable, and tries the musl package first only when `process.report` identifies musl.
- The libc detector is injectable for deterministic coverage, while the non-preferred Linux package remains a fallback and `CLAUDE_CODE_EXECUTABLE` remains the highest-priority override.

### Why

- The resolver previously selected the musl package first on every Linux host. When both optional packages were installed on glibc, the chosen binary exited with code 127 because `/lib/ld-musl-*` was unavailable.

### Why an extension could not handle it

- The executable path is resolved inside this builtin provider before SDK query construction and ambient authentication probes; no external extension hook can replace that private boundary.

### Expected merge conflict zones

- LOW: `executable.ts` around Linux candidate ordering and default dependency detection.

## Repository audit baseline for the claude-sdk-oauth tracker (2026-08-17)

### What changed

- This entry is the canonical inventory for the repository-wide changes.md audit (`scripts/audit-changes-md.mjs`, pin
  `914cf1472e715297caa30db4b9535d534a9eb718`). The audited production paths whose exact nearest tracker is this file:
  none — every file under `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/` is fork-only (absent
  from the pinned upstream tree), so the audit assigns this tracker no upstream-owned divergence.
- Two leftover diff3 conflict-separator lines were removed from the historical entries below; the surrounding
  history is preserved unchanged.

### Why

- Anchoring the tracker in canonical four-section form keeps future divergences under this directory resolvable by
  the audit gate, and stray conflict markers would corrupt any future structural pass over the history.

### Why an extension could not handle it

- Tracker coverage is repository and release policy, not runtime behavior; it is enforced by repository scripts before
  any extension loader exists.

### Expected merge conflict zones

- NONE: this tracker is fork-only (upstream has no counterpart file).

## 2026-08-14 - Preserve effective ambient request authentication

### What changed

- Ambient resolution now returns the effective `CLAUDE_CODE_OAUTH_TOKEN` slot environment with its sentinel auth result.
- Both resident and non-resident SDK lanes pass only Claude OAuth request slots into account discovery and subprocess environment construction.
- A request token namespace replaces host token slots instead of joining them, and unrelated request values such as `PATH`, `HOME`, or `NODE_OPTIONS` cannot cross the SDK child boundary.
- Present-but-empty request token slots remain in the effective environment returned with the synthetic auth marker, so replay cannot substitute a host token.
- Ambient resolution receives the raw request environment and applies Claude token slots as one namespace. Masking the primary slot therefore cannot import a host secondary slot, and masking a numbered slot cannot import the host primary slot.
- A request token configured with `tokenInjection: "config-dir"` is routed through the non-persisting OAuth environment lane instead of being written into the stable agent credential directory.
- Explicit ambient injection treats request token slots as configured without probing host Claude login state.
- Availability probes reject pre-aborted cold callers, keep one in-flight owner across TTL boundaries, and timestamp only settled cache results.
- Focused coverage drives request tokens through stored/ambient auth, true ambient and resident lanes, real session-title generation, and captured SDK subprocess options while a different host token is present.

### Why

- Request-scoped environment overrides were accepted during availability resolution but discarded before SDK spawn, widened to unrelated process-control values, persisted under `config-dir`, or merged per variable so a different host token slot survived an explicit mask. Empty masks were also dropped before replay. The child could inherit or fail over to a host account, cross account and billing boundaries, persist a request secret, or accept request-controlled Node startup configuration.
- A pre-aborted caller could start and populate a shared probe, while a long-running probe could be duplicated once its future cache TTL elapsed.

### Why an extension could not handle it

- The effective credential crosses the builtin provider's private auth resolver, resident-session adapter, availability cache, and SDK subprocess boundary. No external hook can restore or safely narrow it after those boundaries.

### Expected merge-conflict zones

- MEDIUM: `oauth-login.ts` around ambient resolution, `auth-lane.ts` plus `auth-environment.ts` around environment/account discovery, `config-dir-credentials.ts` around persistent managed-account materialization, and `availability.ts` around in-flight/cache ownership.
- LOW: `stream.ts` and `session-stream.ts` where request options enter the auth lane.

## 2026-08-14 - Pin native auto-compaction on the SDK lane

### What changed

- Every Claude SDK OAuth query now supplies session-scoped inline settings with `autoCompactEnabled: true`.
- The lane deliberately leaves `autoCompactWindow` unset and keeps the SDK's supported window behavior.
- Focused options coverage pins the setting even when the provider configuration has no compaction preference.

### Why

- The ambient lane can load the user's Claude Code settings, including `autoCompactEnabled: false`. Senpi stands down its
  own compaction while a resident SDK query owns the conversation, so inheriting that preference could leave no
  compaction owner at all.
- The SDK's inline `settings` option is loaded into the highest-priority user-controlled flag-settings layer, making the
  lane contract override filesystem preferences for this query without changing the user's global configuration.

### Why an extension could not handle it

- Query options are assembled inside this builtin provider before the Claude Code subprocess starts. External extensions
  cannot inject SDK flag settings at that private spawn boundary.

### Expected merge-conflict zones

- LOW: `options.ts` at the query-options literal and its focused options test; LOW in the provider documentation.

## 2026-08-14 - Ignore rejected compaction events for resident continuity

### What changed

- The session registry wiring now records a pending compaction fork only when `session_compact.accepted` is true.
- Focused lifecycle coverage pins accepted, rejected, missing, and undefined `accepted` values so malformed event shapes fail closed.

### Why

- Core emits `session_compact` with `accepted: false` when compaction is rejected. The previous handler treated that
  notification as a completed transcript rewrite, tainting an unchanged resident SDK session and forcing an
  unnecessary cache-destroying transcript flatten on the next turn.

### Why an extension could not handle it

- The incorrect pending-fork mutation occurs inside this builtin provider's private resident session registry.
  External extensions cannot undo that continuity state once recorded.

### Expected merge-conflict zones

- LOW: `session-registry-wiring.ts` at the `session_compact` handler and its focused wiring test.


## 2026-08-14 - Hide ambient auth probes on Windows

### What changed

- `readAmbientClaudeAuthStatus()` now passes `windowsHide: true` when spawning
  `claude auth status`, preventing the availability check from opening a console
  window on Windows.
- Merged with the bounded ambient probe: `windowsHide` moved onto the default
  `spawnProbe`, so the injected-spawn path and the real spawn stay identical.
- `anthropic-subscription-availability.test.ts` drives the two outcome cases through
  `probeAmbientClaudeAuthStatus` instead of the reader, because the reader
  memoises for 30s and would replay the first probe's `true` to both.

### Expected merge-conflict zones

- LOW: `availability.ts` spawn options.

## 2026-08-13 - Preserve request cancellation through OAuth refresh

### What changed

- Managed account refresh now receives the active turn's `AbortSignal` through both non-resident and resident
  query paths, instead of constructing a detached signal inside the Anthropic OAuth adapter.
- Direct provider login uses the shared `ProviderAuthInteraction` contract and supplies either the caller's
  signal or a concrete never-aborted fallback.
- Focused account, auth-lane, and login tests assert the exact signal identity reaching the refresh and login
  boundaries.

### Why

- Upstream made provider OAuth refresh and login cancellation mandatory. The merge initially satisfied the new
  type with locally constructed signals, which made an aborted turn unable to cancel credential refresh and
  could delay shutdown or failover behind unrelated network work.

### Why an extension could not handle it

- Credential refresh runs inside this builtin provider before the SDK subprocess is spawned. No external hook
  can replace that private auth-lane boundary or retroactively attach the turn's cancellation signal.

### Expected merge-conflict zones

- MEDIUM: `accounts.ts` and `auth-lane.ts` around `SlotRefresher`, `refreshSlot`, and `prepareSlot`.
- LOW: `stream.ts`, `session-stream.ts`, and `oauth-login.ts` at request-to-auth signal plumbing.

## 2026-08-12 - Account-aware default auth lane (issue #6784)

### What changed

- `auth-lane.ts` `managedPool` no longer defaults `tokenInjection` to `ambient`. A new exported `resolveEffectiveLane(settings, accounts)` resolves the lane as `settings.tokenInjection ?? (accounts.length > 0 ? "oauth-slots" : "ambient")`.
- `oauth-login.ts` `createOAuthConfig` gains an optional `readSettings` dep so the OAuth `check` resolves the same effective lane. On a managed lane it reports configured only when accounts exist; on ambient it defers to the ambient Claude CLI probe.
- `index.ts` wires `readSettings` to `loadAnthropicSubscriptionProviderSettingsFromDisk(process.cwd())`.
- `options.ts` `buildAnthropicSubscriptionQueryOptions` aligns its `authLane` fallback to `ambient` so both lane-resolution sites agree (the previous `?? "oauth-slots"` was a dead default contradicted by `managedPool`).

### Why

Commit `606aa052b` (2026-07-27) flipped `managedPool`'s default from `oauth-slots` to `ambient` as a review-time safety hold ("until the live spike proves a managed lane"). The managed lanes matured across the 2026-08-01 and 2026-08-11 waves, but the default was never restored, so OAuth accounts saved by senpi's own login into `~/.omo/auth.json` were NEVER injected into the spawned Claude Code subprocess unless the user explicitly set `claudeSdkOauthProvider.tokenInjection`. On a machine where `claude auth status` is logged out, every query (main turn and `session_title_generation`) failed with "Failed to authenticate: OAuth session expired and could not be refreshed" (oh-my-openagent#6784).

The ambient lane remains the default ONLY when no accounts exist, preserving the zero-config Claude Code CLI-login path documented in the 2026-08-11 entry. An explicit `tokenInjection` setting always wins.

### Why an extension could not handle it

The lane decision lives inside the builtin provider's own `queryWithAuthLane`/`managedPool` and the OAuth availability `check`, both of which no external extension hook can replace.

### Expected merge-conflict zones

LOW in `auth-lane.ts` (new `resolveEffectiveLane` + `managedPool` lane resolution); LOW in `oauth-login.ts` (`readSettings` dep + lane-aware `check`); LOW in `index.ts` (one new import + `readSettings` wiring); LOW in `options.ts` (one fallback literal). LOW in `test/anthropic-subscription-auth-status.test.ts` and `test/suite/regressions/6784-anthropic-subscription-default-lane.test.ts`.

## 2026-08-13 - Bound the ambient probe and let an abandoned request stop waiting

### What changed

- `probeAmbientClaudeAuthStatus` runs under a 10s deadline, killing the status child and reporting unavailable
  when it expires. The probe accepts an injected spawn so the deadline is covered without a real subprocess.
- The reader returned by `createAmbientAuthStatusReader` takes an optional `AbortSignal` and rejects for THAT
  caller once its request is abandoned. The shared probe keeps running for the callers still waiting on it.
- `check()` and `resolveAmbient()` thread the signal supplied by `ApiKeyAuth`, so both paths through
  `configuredFor()` are bounded.

### Why

- `claude auth status` validates credentials and can stall. The probe sits on the auth path of every request and
  its result is shared, so one stall parked every caller that joined it, with no deadline and no way for an
  aborted turn to walk away. Model calls waited behind auth resolution that could never settle.
- Cancelling the shared probe on one caller's abort would be the wrong repair: it would cancel work another live
  request is waiting on. Only the individual wait is abandoned.

### Why an extension could not handle it

- The probe and its cache live inside this builtin provider, behind `Models.getAuth()`. No external hook observes
  that boundary or the per-request signal reaching it.

### Expected merge-conflict zones

- LOW: `availability.ts` around the reader and probe signatures.
- LOW: `oauth-login.ts` at `configuredFor`, `check`, and `resolveAmbient` parameter lists.

## 2026-08-12 - Restore request auth for the ambient lane

- Regression from 2acbb6e0c ("Require a real OAuth login for runtime availability"), which removed the
  `apiKey: "claude-sdk-oauth-managed"` registration placeholder. That placeholder was the provider's only route to
  api-key auth, and `resolveProviderAuth()` reads ambient credentials exclusively through `apiKey.resolve()`.
  Removing it left the provider registering `oauth` alone, so with no stored account every request failed
  `Provider is not configured: claude-sdk-oauth` — including the automatic `session_title_generation` call, which
  surfaced the error on session start before the user typed anything.
- The availability check kept accepting an environment token or a logged-in Claude CLI, so those users still had
  `claude-sdk-oauth` models offered and selected. Availability and resolution disagreed, and no configuration could
  fix it: only a stored credential was ever consulted, while `queryWithAuthLane` has always supported an `ambient`
  lane that `managedPool` selects by default.
- `createOAuthConfig` now exposes `resolveAmbient()`, returning the sentinel access field when the provider is
  usable without a stored credential. `check()` and `resolveAmbient()` share one `configuredFor()` predicate — the
  lane resolution introduced by the entry above, factored out — so availability and resolution cannot drift apart
  again. This does not restore the false availability 2acbb6e0c fixed: resolution applies the same lane rules and
  the same real probe as `check()`, where the removed literal reported configured unconditionally.
- `availability.ts` memoises the ambient probe (30s TTL, shared in-flight read, rejections uncached). The probe
  spawns the Claude binary at roughly 200-650ms and now sits on the per-request auth path rather than only on
  catalog refresh.
- This cannot be implemented by an external extension: the composer discards a provider's ambient credentials
  before `Models.getAuth()` runs, so the resolution path must exist in provider composition.
- Expected merge conflict zones: LOW in `oauth-login.ts` and `availability.ts`; LOW in the focused ambient
  resolution and probe-cache tests.

## 2026-08-11 - Require a real OAuth login for runtime availability

- Removed the literal `apiKey: "claude-sdk-oauth-managed"` registration placeholder. Provider composition treated
  that sentinel as configured API-key authentication, so a machine with no Claude SDK OAuth account still admitted
  `claude-sdk-oauth` models into retry fallback selection before the subprocess returned `Not logged in`.
- Added a provider OAuth availability check that accepts a stored account, any `CLAUDE_CODE_OAUTH_TOKEN` slot, or a
  successful `claude auth status` exit code. Empty and persisted `accounts: []` credentials remain unavailable.
- The ambient probe resolves the same bundled/overridden Claude executable used by requests, discards its output, and
  decides only from the documented exit status, so account identity and credentials never enter logs.
- Errored fallback responses (e.g. `Not logged in`) are rejected as fallback successes both within the active turn
  and on the next turn's retry state, so a green `Fallback model responded` notice cannot surface from a provider
  that was never actually usable ([#803](https://github.com/code-yeongyu/senpi/pull/803)).
- Kept OAuth registration, catalog discovery, login selection, and SDK streaming unchanged for every usable auth lane.
- This cannot be implemented by an external extension: the false availability was created by this builtin provider's
  own auth metadata and must be resolved before retry fallback evaluates candidates.
- Supersedes [#804](https://github.com/code-yeongyu/senpi/pull/804), which introduced the initial account-aware
  availability check for managed lanes.
- Expected merge conflict zones: LOW in `index.ts`, `oauth-login.ts`, and `availability.ts`; LOW in the focused auth
  status and extension registration tests.

## 2026-08-11 - Account-aware auth availability for fallback

### What changed

`createOAuthConfig` (`oauth-login.ts`) now supplies an OAuth `check`, and `index.ts` passes a `readSettings` dep so that check can read the configured `tokenInjection` lane. `ExtensionOAuthConfig` (`provider-composer.ts`) gained an optional `check` that `adaptOAuth` forwards to the composed `OAuthAuth`. The provider still registers the `claude-sdk-oauth-managed` api-key sentinel, which keeps the ambient default configured (see below); only the stored-OAuth-credential path becomes account-aware.

### Why

The fallback engine never skipped this provider as `unauthenticated`. A stored `emptyCredential()` is `{ type: "oauth", ...SENTINEL_OAUTH_FIELDS, accounts: [] }`, and the upstream stored-OAuth branch in `ModelsImpl.checkProviderAuth` reported configured for any OAuth credential without inspecting `accounts`, so a zero-account sentinel still counted as logged in. The new `check` returns configured only when `listAccounts` finds at least one account (stored login/import or a `CLAUDE_CODE_OAUTH_TOKEN` env slot); on a managed lane (`oauth-slots`/`config-dir`) with zero accounts it returns unconfigured so the candidate is skipped. The ambient lane stays configured with zero accounts because the spawned Claude Code engine may hold its own login that senpi cannot see — that deferral is intentional (`auth-lane.ts`, `docs/providers.md`).

### Why an extension could not handle it

The stored-OAuth branch in `ModelsImpl.checkProviderAuth` is a structural short-circuit with no extension hook, and `OAuthAuth` had no `check` field (unlike `ApiKeyAuth`). `Provider.filterModels` filters the catalog in `getAvailable()` but cannot influence `configuredProviders` / `hasConfiguredAuth`, which the fallback controller reads. So the availability decision required the upstream `OAuthAuth.check` added in the companion `packages/ai` change; this extension only supplies the account-aware implementation.

### Expected merge-conflict zones

LOW in `oauth-login.ts` (added `check` to the returned shape + optional `readSettings` dep); LOW in `index.ts` (one added `readSettings` line); LOW in `provider-composer.ts` (`ExtensionOAuthConfig.check` + `adaptOAuth` forwarding, both additive).


## 2026-08-10 - Ignore content-less user messages in sent-stream continuity

- `sentMessages()` now drops user messages whose `content` array is empty. Such a message carries nothing to transmit
  and is transient: it is present for a single provider call and gone by the next. Hashing one shifted every later
  index, so the following turn reported `sent_stream_diverged` and re-sent the entire history even though the
  conversation had not changed.
- Observed live on `2026.8.9-2`: consecutive prefix snapshots of one session held 203 messages both times, with the
  only difference an empty user message at index 201 that vanished on the next call, forcing a 203-message flatten.
- Tool results are never filtered. An empty tool result is a real observation, and its `toolCallId` and `toolName`
  stay hash-significant, so genuine rewrites of already-sent history still resolve to `sent_stream_diverged`.
- This cannot be implemented by an external extension: the transmitted set is computed inside the builtin provider
  before session-registry continuity is decided, and no extension hook can replace it.
- Added `test/suite/regressions/790-anthropic-subscription-empty-user-continuity.test.ts` covering the transient empty
  message, a plain append, a genuine rewrite, and the filter itself.
- Expected merge conflict zones: LOW in `session-sync.ts` (`sentMessages`); LOW in the new regression test.

## 2026-08-07 - Ignore volatile thinking timing in continuity hashes

- Removed `startedAt` and `endedAt` from thinking blocks before hashing the provider-final and committed assistant
  messages. Agent-core adds those display-only fields after the final `message_update`, so hashing them falsely marked
  otherwise identical turns as `assistant_rewritten` and forced full-history replay on the next turn.
- This cannot be implemented by an external extension: the comparison happens inside the builtin provider's private
  commit boundary before session-registry continuity is decided, and no extension hook can replace that digest.
- Kept thinking text, signatures, and every non-thinking block in the hash so real assistant rewrites still trigger
  continuity divergence handling.
- Added a deterministic issue #691 regression covering both the timing-only and semantic-change cases.
- Expected merge conflict zones: LOW in `session-commit-boundary.ts`; LOW in
  `test/suite/regressions/691-anthropic-subscription-thinking-timing.test.ts`.

## 2026-08-04 - Surface flatten payload size and collapsed directive count in continuity observations

- Extended `ContinuityObservation` (`session-observability.ts`) with optional `payloadBytes` and `collapsedDirectives` fields, surfaced only on `flatten` and `bootstrap` observations (not delta/fork/reattach).
- Threaded from `createResidentAttempt` (`session-stream.ts`): the dedupe result's `collapsedDirectives` and the serialized block byte total are passed to `observeSessionSyncDecision` when the lane flattens, so users can see the re-send cost and how many directive blocks were collapsed.
- Updated diagnostic-render and observability tests to use `expect.objectContaining` for flatten/bootstrap observations (the shape intentionally grew).
- Merge-conflict risk: low. Expected conflict zones are `session-observability.ts` (ContinuityObservation type + observeSessionSyncDecision) and `session-stream.ts` (createResidentAttempt observation call).

## 2026-08-04 - Collapse repeated ultrawork directive blocks in flatten serialization

- Added `dedupeUltraworkBlocks` (`prompt-directive-dedupe.ts`), a pure post-process over `buildPromptBlocks` output that collapses repeated `<ultrawork-mode>...</ultrawork-mode>` directive spans to the single most recent copy, replacing earlier copies with a one-line placeholder. Wired into both flatten call sites: the resident lane (`session-stream.ts` `createResidentAttempt`, the primary burner path) and the non-resident lane (`stream.ts`).
- Why: when continuity diverges (compaction, abort, model switch, restart, account failover) the lane flattens the full transcript into one prompt. The omo ultrawork hook re-injects the ~17KB directive on every trigger-matching input with only an input-scoped guard, so copies accumulated and were re-sent verbatim on every flatten — issue #494's 875KB prompt was 73% such duplicates.
- Hash safety: `dedupeUltraworkBlocks` operates only on the serialized output and never mutates `context.messages`, so continuity hashes (derived in `session-sync.ts`) are unaffected. Spans match within a single text block only; a lone open tag in one block and a close tag in another never form a span.
- Why an extension could not handle it: the dedupe must run inside the flatten serialization in `createResidentAttempt` / `stream.ts`, which no extension hook reaches.
- Merge-conflict risk: low. Expected conflict zones are the `buildPromptBlocks` call sites in `stream.ts` and `session-stream.ts` and the new `prompt-directive-dedupe.ts` import.

## 2026-08-01 - Resume-first session continuity (SDK ledger is authoritative)

- **One SDK session lineage per senpi conversation.** A new `query()` is no longer a new session: every query replacement re-attaches with `resume: <sdkSessionId>`, so normal turns, model switches, thinking-level switches, ESC aborts, idle expiry, and shared-root account failover all continue the same lineage. Flattening the transcript into a `<conversation_history>` envelope is demoted to a last resort, reachable only when the SDK transcript is genuinely unusable.
- **Why this mattered.** A full-stack probe against the previous code showed a plain 6-turn conversation already reused one session (`queries=1 lineages=1 flatten_turns=0`). The reported cache-hit decay therefore came from divergence boundaries — compaction, abort, model switch, restart, midnight fingerprint churn, failover — which a long conversation hits constantly, each one re-sending the entire history. Those boundaries are what this change removes.
- **Decision table.** `decideNativeContinuity` (session-continuity.ts) replaces the retired `decideSessionSync` and resolves every admission to `delta` | `reattach` | `fork` | `flatten` | `bootstrap`. `flatten` is reserved for a missing transcript or an unusable binding; a live session is never abandoned for a flattened re-send. The fork point is the last assistant boundary STRICTLY BEFORE the divergence, because forking at the diverged turn would carry the stale assistant into the new branch and leave nothing to re-send.
- **SDK ledger authority.** Assistant-provenance staging is deleted. Divergence is decided at a `message_end` commit boundary (session-commit-boundary.ts) comparing what the provider streamed against what the ledger committed. The previous in-flight staging reported false divergence on result-only turns — a supported SDK response shape — which tainted the session and cold-seeded the next turn.
- **Option intake.** Non-fork reattach passes `resume` and MUST omit `sessionId`; the SDK rejects that pair (sdk.d.ts:1805-1808) and would otherwise start an unrelated session. Fork adds `resumeSessionAt` + `forkSession`.
- **Abort.** `interrupt()` receipts gate the outcome: `still_queued: []` keeps the live session; a legacy or uncertain receipt closes the query but keeps the binding for reattach. Abort never taints and never flattens. Teardown during resume-initialization is synchronous, so an aborted initialization is torn down before the next assertion point.
- **Fingerprint.** The generated `Current date:` line is normalized before hashing, so a UTC midnight rollover no longer retires a live conversation; cwd and every other prompt region stay fail-closed. Host tool policy is fingerprinted by an explicit `HOST_TOOL_POLICY_FINGERPRINT` version instead of callback source text, and the executable path plus `includePartialMessages` now participate.
- **Account failover.** Shared-root lanes (`oauth-slots`, `ambient`) reattach, or fork at the last verified boundary when cross-account resume is denied. The `config-dir` lane keeps per-account credentials inside its own `CLAUDE_CONFIG_DIR` and no official SDK API moves a transcript across roots, so its failover is the one declared residual that still flattens.
- **Restart.** A bounded branch-local checkpoint records the SDK lineage, sent-prefix digest, last assistant boundary, account/model identity, and prompt/tool fingerprints. Startup/resume restores it only when the checkpoint is followed by its committed assistant and the current prefix digest matches; malformed, invalidated, divergent, or unavailable SDK state falls back without guessing a fork boundary.
- **Observability.** Every main turn emits exactly one continuity observation (kind + sanitized reason + delta count) as an assistant diagnostic and a structured `claude_sdk_oauth_session_continuity` `session.log` event (paired with `claude_sdk_oauth_session_close`); the TUI shows a muted notice only for degradations. `closeSession` no longer discards its reason — the retained cause is attributed to the next admission.
- **Escape hatch.** `resumeMode: "off"` (or `SENPI_CLAUDE_SDK_OAUTH_RESUME=off`) still restores the legacy per-turn behaviour and reports `disabled` observations.
- Merge-conflict risk: high across this directory. New modules: session-continuity.ts, session-reattach.ts, session-binding.ts, session-commit-boundary.ts, session-observability.ts, session-reaper.ts, session-entry-annotations.ts.

## 2026-08-01 - Subscription-limit failover classification

### What changed

- Claude subscription-limit responses are classified as account-failover conditions rather than terminal provider errors.

### Why

- Multi-account OAuth sessions should move to an available account when one subscription lane is exhausted.

### Why this cannot be expressed externally

- Classification feeds the built-in auth lane, account affinity, and stream-safe retry state.

### Expected merge conflict zones

- `auth-lane.ts`, provider error classification, and account failover tests.

## 2026-07-31 - Native system prompt, session reuse, env overrides, and transcript hardening

- **System prompt modes (new default: `full`).** Added a `systemPromptMode` setting with three values. `full` (new default) sends senpi's own composed system prompt verbatim — previously the lane rebuilt a prompt from the SDK `claude_code` preset plus three extracted regions, so any region without a dedicated extractor was silently dropped (a persistent response-language instruction never reached the model). `preset-append` is the previous behaviour, now DEPRECATED and kept for one release; selecting it emits a one-time warning. `override` loads the system prompt verbatim from a file (`systemPromptFile`). The legacy `appendSystemPrompt` key still works and maps onto the modes: `false` → `preset-append`, `true`/unset → `full`. Setting both `appendSystemPrompt` and `systemPromptMode` makes `systemPromptMode` win and emits a warning.
- `full` and `override` default `settingSources` to `[]` on every lane, because senpi's prompt already carries project context and loading the SDK's own CLAUDE.md would double-inject it.
- Honest limitation: the CLI always prepends its own `"You are a Claude agent, built on Anthropic's Claude Agent SDK."` block, which senpi cannot suppress. `full` means senpi's prompt is delivered intact, not that it is the only text in the system prompt.
- **No prompt-cache benefit from array splitting.** An earlier draft split the prompt into a `string[]` around a `SYSTEM_PROMPT_DYNAMIC_BOUNDARY` sentinel to keep the stable prefix cacheable. A wire-level probe against the installed CLI (`cc_version=2.1.220.04c`) proved the CLI joins all array elements into a single system block and never honours the sentinel, so the marker reached the model as literal text. The marker has been removed. Per-element cache scoping is not supported by the current CLI.
- **Environment overrides.** Six variables, precedence `env > project settings > global settings > default`. No new CLI flags: `SENPI_CLAUDE_SDK_OAUTH_SYSTEM_PROMPT_MODE`, `SENPI_CLAUDE_SDK_OAUTH_SYSTEM_PROMPT_FILE`, `SENPI_CLAUDE_SDK_OAUTH_RESUME`, `SENPI_CLAUDE_SDK_OAUTH_TOKEN_INJECTION`, `SENPI_CLAUDE_SDK_OAUTH_SETTING_SOURCES`, `SENPI_CLAUDE_SDK_OAUTH_PINNED_ACCOUNT`. Every `SENPI_*` variable is now stripped from the Claude Code subprocess environment on all three lanes (oauth-slots, config-dir, ambient); other inherited variables are preserved.
- **Session reuse.** One long-lived SDK query per senpi session instead of a fresh one per turn, so a conversation continues instead of cold-starting each turn and only the new delta is sent. Always fails closed to a fresh session when the conversation diverges: compaction, branch/fork navigation, account failover, an aborted turn, or a configuration change. Idle sessions are retired after 30 minutes and at most 32 sessions stay resident; a session with a turn in flight is never evicted. After a senpi process restart the lane always starts a fresh SDK session rather than trying to re-attach. `resumeMode` accepts `"auto"` (default) and `"off"`; set `resumeMode: "off"` (or `SENPI_CLAUDE_SDK_OAUTH_RESUME=off`) to restore the old per-turn behaviour. Any other value is silently ignored (falls back to `"auto"`).
- **Fallback transcript hardening.** When a full re-send is unavoidable, the flattened history is wrapped in a `<conversation_history>` envelope with an explicit anchor instruction and the real user message placed last and unlabelled. Previously the flat `USER:`/`ASSISTANT:` transcript read as a continuable document and baited the model into fabricating its own turns.
- Merge-conflict risk: low. The only overlap surface is the settings/env-resolution block in `buildAnthropicSubscriptionQueryOptions`, which the concurrent `stream.ts` / `auth-lane.ts` work also touches.

## 2026-07-31 - Rename the internal provider identity

- Renamed the builtin path, provider/model ID, storage sentinels, account directory, settings key, TypeScript symbols, commands, tests, and QA scenarios from `claude-agent-sdk` to `claude-sdk-oauth`.
- Kept the external dependency and executable packages named `@anthropic-ai/claude-agent-sdk`; only Senpi-owned identity changed.
- Split stream coverage into prompt-bridge and stream-event suites so every edited test file remains below the 250-pure-LOC ceiling.
- Existing persisted entries under the old provider/settings/account-directory names are intentionally not aliased; backward compatibility was not requested for this explicit identity replacement. **SUPERSEDED on 2026-09-22 by the `anthropic-subscription` rename (senpi#1989), which ships aliases and one-shot migrations instead.** That decision was made when this provider was days old and had almost no installed base; it now holds real users' subscription logins, default model and saved accounts, so an un-aliased rename would have silently logged them out. Legacy ids are now normalized at every read boundary, `auth.json` and `settings.json` are migrated once, and the account directory is moved once.
- Merge-conflict risk: high across this directory and its provider-focused tests; PRs touching the old path must be integrated before merge.

## 2026-07-30 - Forward the bounded project rules region into the SDK append

- Added `extractProjectRulesAppend()` and wired it as the third `append` entry, after AGENTS.md and skills.
- Why: this lane never sends senpi's composed system prompt. It rebuilds one from the `claude_code` preset plus `append`, so any region without a dedicated extractor is discarded. Every project rule source (`.omo/rules`, `.claude/rules`, `.cursor/rules`, `.github/instructions`) silently failed to reach the model, while AGENTS.md kept working only because `extractAgentsAppend` re-reads it from disk.
- The region is located by the rules builtin's opaque region sentinels, not by the model-facing `<project_rules>` tags: prompt content this lane does not own (context files before the block, extensions appending after it) may legitimately contain those tags and would otherwise be extracted as project rules. Rule content quoting either the sentinels or the tags is neutralized producer-side.
- The sentinels are a reserved wire literal, but nothing neutralizes them in content the rules builtin does not produce, so every sentinel candidate is structurally validated (it must open with the `<project_rules>` tag followed by the `## Project Instructions` heading and close with the tag) and rejected candidates are skipped. Without that, an `AGENTS.md` carrying a sentinel would either shadow the real block or cross-match its end sentinel and hand the model unrelated text as project rules. Replicating a complete, well-formed frame is out of scope — that is a trusted-extension boundary, not a parsing one.
- Extraction is fail-closed: a region missing its end sentinel is skipped rather than read to end-of-string, so sections appended by extensions registered after `rules` (`mcp`) are never relabelled as project rules. The forwarded append carries the `<project_rules>` envelope; the sentinels themselves are stripped.
- Why an extension could not handle it: the `append` list is assembled inside `buildAnthropicSubscriptionQueryOptions`, which no extension hook can reach.
- Scope note: the other `before_agent_start` system-prompt mutations dropped by this lane (`hooks`, `compaction`, `mcp`, `terminal`, `todotools`, web search) and the project `CLAUDE.md` / parent context files are unchanged here and remain open.
- Merge-conflict risk: low. Expected conflict zones are the `append` array literal in `buildAnthropicSubscriptionQueryOptions` and the extractor cluster next to `extractSkillsAppend`.

## 2026-07-30 - Terminal pre-execution denial for host-captured tools (#494)

- Added an SDK `PreToolUse` hook for the six native Claude Code tools and `mcp__custom-tools__*`.
- The hook denies before Claude Code permission handling or safe-command execution and terminates SDK processing via top-level `continue: false` alongside its terminal do-not-retry instruction.
- Senpi still captures the streamed tool call and executes it through its own validation, hook, and permission pipeline.
- Merge-conflict risk: low. Expected conflict zones are the query options and tool denial constants.

## 2026-07-27 - Initial builtin provider

- New builtin extension: Claude SDK OAuth provider with native multi-account OAuth, HRW session
  affinity, mandatory stream-safe failover, `/claude-account` + `--claude-account`, RPC/app-server
  account events, and auth guidance. See `packages/coding-agent/docs/providers.md` (Claude SDK OAuth)
  and `.omo/plans/claude-sdk-oauth-provider.md`.


## 2026-10-02 - Relay the login method selector through the subscription adapter

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/oauth-login.ts`

The upstream v1.0.0 Anthropic OAuth flow opens with a mandatory `select` prompt (browser default vs copy-code). This adapter has no select callback, so it answered `""` for every select prompt and the flow threw `Unknown Anthropic login method: `, breaking `/claude-account add` and `/login` on the subscription provider. The adapter now returns the option the flow marks `(default)` (the browser login), else the first option, for any select prompt.

### Why

The fork's subscription login path delegates to `createOAuthConfig` here, not to `anthropicOAuth` directly, so the upstream selector tests do not cover it. Defaulting to the flow-declared default preserves the pre-selector browser-login behaviour for this adapter.

### Why an extension could not handle it

The prompt adapter is the fork's OAuth interaction shim for the subscription provider; there is no higher-level extension hook between it and the ai-package flow.

### Expected merge conflict zones

Upstream edits to the Anthropic subscription login adapter at the next sync.

## 2026-10-15 - The window compaction plans against is the window the request gets (senpi#3408)

### What changed
- `options.ts`: `sdkModelId(model)` gives Claude Code `<id>[1m]` while the model's window is over 200k and the account has not refused 1M. That suffix is Claude Code's own subscription path to the 1M window: the installed CLI sends `context-1m-2025-08-07` on the wire for it, while `options.betas` is ignored for OAuth ("Custom betas are only available for API key users"). `queryOptions.model` uses it.
- `session-entry-annotations.ts`, `session-registry.ts`, `session-registry-wiring.ts`: a resident model switch passes the same SDK model id to `setModel`, while the entry keeps senpi's model id for continuity.
- `session-sync.ts`: the config fingerprint hashes only whether a 1M refusal is active, so a refusal or its expiry restarts the resident process at the matching window, while a live model switch stays in place (it reaches the process through `setModel`).
- `long-context.ts` (new): records a refused 1M window for 6 hours, with an atomic persisted write under the agent directory. It tells listeners when the state flips, isolating a failing (stale) listener. Expiry is signalled by an unref'd timer, never by reading the state.
- `errors.ts`: "Extra usage / Usage credits are required for long context" classifies as `long_context_unavailable` (retryable), ahead of the rate-limit codes.
- `failover.ts`: that refusal retries once on the same account through `onLongContextRefused`, without blocking or rotating it.
- `auth-lane.ts`: the ambient lane passes SDK messages through unchanged. On a pre-visible refusal it closes the first query, records the refusal and retries once.
- `index.ts`: each registration is the whole provider config (`providerConfig(longContext)`), with windows capped at 200k while refused. The lane re-registers on every flip and stops following on `session_shutdown`.

### Why
1M models on this lane advertised 1M, so compaction planned for 1M, but Claude Code ran them in its 200k default. Sessions failed with "Prompt is too long" before compaction. The refusal for an account without 1M uses the `rate_limit` code, so it would also have blocked the account.

### Why an extension could not handle it
This is the anthropic-subscription builtin's own model ids, error classification, failover and registration.

### Expected merge conflict zones
- `options.ts`: the query-options model line and the helper above the thinking markers;
- `errors.ts`: the top of `classifyErrorKind`;
- `failover.ts`: the catch block after the retryable check;
- `auth-lane.ts`: the ambient branch;
- `index.ts`: the registration;
- `session-sync.ts`: the fingerprint toolset hash;
- `session-entry-annotations.ts` and `session-registry.ts`: `switchEntryModel` / `switchSessionModel`.

## 2026-10-16 - The host tool handoff never reads as an error (senpi#3417)

### What changed
- `tools.ts`: `TOOL_EXECUTION_DENIED_MESSAGE` now opens "Not an error: this is the normal host handoff, so ignore the 'hook error' label". It tells the model not to mention the message to the user. `HOST_TOOL_POLICY_FINGERPRINT` moves to `host-tool-denial-v4`, so resident sessions reattach with the new reason.

### Why
Claude Code turns every PreToolUse deny into the tool_result `PreToolUse:<Tool> hook error: <reason>` with `is_error: true`. Wire captures with the installed CLI confirmed this for the hookSpecificOutput deny, the legacy `decision: "block"`, and with `suppressOutput` or `systemMessage`. The label can't be changed, and a hook that doesn't deny (or a `canUseTool` deny) lets Claude Code execute the tool itself. senpi never shows that SDK tool_result, but the model read it as a failure on every host-run tool and told the user. Only the reason text can carry the correction.

### Why an extension could not handle it
This is the builtin's own denial reason, which the deny hook hands to Claude Code.

### Expected merge conflict zones
- `tools.ts`: the denial constant and the fingerprint version.

## 2026-10-16 - Opt out of managed account fallback (senpi#3465)

### What changed

- `settings.ts` parses `anthropicSubscriptionProvider.accountFallback` and `SENPI_CLAUDE_SDK_OAUTH_ACCOUNT_FALLBACK`, defaulting to the existing enabled behavior.
- `affinity.ts` limits selection to the explicit pin, resident account, or the first account of the user's order (senpi#3591) over the deterministic affinity ranking when disabled, including subsequent requests after that account is blocked.
- `auth-lane.ts` passes the policy to account selection and `failover.ts`, which limits attempts to one account while preserving same-account retries and refresh recovery. `account-command.ts` uses the same selection policy for the displayed affinity pick.
- `affinity.ts` attaches `unavailableAccount` (`name`, `configured`) to `AllAccountsBlockedError` when fallback is disabled; the error message keeps its machine-read wording. `guidance.ts` adds `singleAccountUnavailableGuidance`, which `stream-guidance.ts` shows for that case: it names the account, says fallback is off, and lists the remedies that work (wait for the reset, `/claude-account pin`, `accountFallback: true`), or, for a pin or resident account that is no longer configured, says so and points at re-pinning or a new session. The cause words stay, so the credential-pool classifier reads the same verdict.

### Why

- Disabling model fallback does not prevent spending another Claude account's allowance. Users need an opt-out without deleting stored credentials.

### Why an extension could not handle it

- This builtin owns the managed account pool and its internal retry loop; an external extension cannot prevent an account switch inside that loop.

### Expected merge conflict zones

- LOW: provider settings parsing, the candidate list in `selectAccount`, and the attempt bound in `runFailover`, plus `AllAccountsBlockedError` construction and the `AllAccountsBlockedError` branch in `withAuthGuidance`.
