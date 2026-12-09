## 2026-12-08 - Model usability verdict counts the kept first user message (senpi#8411)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/model-usability-budget.ts`: `projectModelUsabilityBudget` takes optional `keptFirstMessageTokens`. That message plus the fixed overhead is a floor on `requiredTokens` (and so on `shortfallTokens`, `usable` and every verdict, `fits-now` included), applied as a floor rather than added to the live context again, so positive reported usage cannot make the target look like it fits. When the floor exceeds the window, the verdict is `impossible`. `postCompactionRequiredTokens` (the keep-recent geometry a held switch's compaction is sized from) is unchanged. The projection reports `keptFirstMessageTokens` and `keptFirstMessageOutgrowsWindow`, and a switch refused for that reason says the first message is kept through every compaction and that compacting cannot help.

### Why

- A verdict that ignored the pinned first message predicted a fit that compaction could not deliver (#8305 keeps that message verbatim).

### Why an extension could not handle it

- The projection is the core admission arithmetic every switch path shares; an extension sees neither the verdict nor the refusal before it is decided.

### Expected merge conflict zones

- LOW: the verdict expression and the returned projection in `projectModelUsabilityBudget`, and the switch branch of `ModelUsabilityBudgetError`'s message.

## 2026-12-08 - OpenAI remote compaction replay keeps the task brief outside the provider payload (senpi#8307)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/openai-remote-replay.ts` (new): the replay-boundary unit (`markOpenAiRemoteReplayBoundary`, `rewriteOpenAiPayloadWithRemoteCompaction` and their helpers) moved out of `openai-remote.ts` unchanged, then changed: the session's first user message (the compaction's pinned brief, or its own entry) leaves the replaced checkpoint region and leads it with a `pinnedBrief` boundary; the payload rewrite keeps those items and drops a provider-retained user item equal to them.
- `packages/coding-agent/src/core/extensions/builtin/compaction/openai-remote.ts`: re-exports both replay functions and exports `EmitCompactionEvent`.

### Why

- The remote replay replaced every checkpoint message with the provider's `replacementInput`, the #8305 pin included, so the next request carried the brief only if the provider kept it, in its own form; the v2 route keeps only the encrypted compaction item.

### Why an extension could not handle it

- The replay boundary is this builtin's own payload rewrite; another extension cannot reorder the marked checkpoint region without breaking its provenance check.

### Expected merge conflict zones

- LOW: `openai-remote.ts` imports and the end of the file (the moved replay unit); `openai-remote-replay.ts` is new.

## 2026-12-08 - The summary bound moved into core compaction (senpi#4079)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/overflow-retry.ts`: moved to `packages/coding-agent/src/core/compaction/overflow-retry.ts`. `context-pipeline.ts`, `context-reduction-frontier.ts`, `context-reduction-lifecycle.ts`, `deterministic-fallback.ts`, `emergency-prune.ts`, `speculative.ts`, `transient-failure.ts` and `../btw/side-query.ts` import it from there.

### Why

- The bound and shrink-retry are mechanics core uses; core no longer imports them from the builtin.

### Why an extension could not handle it

- Import paths only.

### Expected merge conflict zones

- LOW: the `overflow-retry.ts` import line of each listed file.

## 2026-11-20 - Context budget notice removed (senpi#7113, senpi#3241)

### What changed

The context budget notice is gone: `token-budget-reminder.ts`, its `before_agent_start` delivery (`resolveBeforeAgentStartMessage`), the `context`-event injection (`injectTokenBudgetReminder`) and the `compaction.reminderEnabled` setting. `before_agent_start` now returns only the restoration directive. Sessions that already hold a persisted `compaction-token-budget` custom message keep it as history; nothing reads its `tokenBudgetReminderEpoch` any more.

### Why

Background compaction is meant to be silent to the model. The notice told the model to wrap up shortly before compaction, against the core prompts, and its text changed every turn inside its zone, which re-wrote the prompt cache near the threshold (senpi#3241).

### Why an extension could not handle it

This builtin owned the notice.

### Expected merge conflict zones

`onBeforeAgentStart` in `index.ts`, the head of `orchestration.ts`, and the outgoing step of `buildCompactionContext` in `context-pipeline.ts`.

## 2026-11-18 - The hard-limit emergency prune leaves an append-only transcript untouched (senpi#6949)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/context-pipeline.ts`: `buildCompactionContext` skips `hardLimitEmergencyPrune` when `appendOnlyTranscript === true`, as it already does when the lane owns compaction. The messages pass through unpruned, with `needsAggressiveCompaction: false`.
- `packages/coding-agent/test/compaction/omo-14073-append-only-hard-limit-prune.test.ts`: an append-only transcript keeps its sent prefix past the hard limit, and a lane that isn't append-only is still pruned.

### Why

- senpi#6949 / oh-my-openagent#14073. The 2026-10-04 append-only entry exempted the per-turn context reduction but left the latched hard-limit prune running. Past 95% of the window, the prune dropped already-sent messages, so the resident anthropic-subscription lane diverged (`sent_stream_diverged`) and cold-seeded the whole history, and the compaction that followed re-sent it again (`tainted_compaction`). Measured on a scripted 40-turn fixture with 9 compactions: flattens fell from 18 to 9, re-sent cold-seed tokens from 650,593 to 217,357, and total payload by 39%.

### Why an extension could not handle it

- The context pipeline is the builtin compaction extension's own policy.

### Expected merge conflict zones

- LOW: the `emergency` assignment in `buildCompactionContext`.

## 2026-11-16 - The core route rejects a transient summary failure as `transient-failure` (senpi#6760)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/index.ts`: when the core-route summary generation fails and no deterministic recovery applies, a failure that `isRetryableSummaryAttempt` accepts is cancelled with `rejectionCause: "transient-failure"` (the reason text is unchanged).
- `packages/coding-agent/src/core/extensions/builtin/compaction/speculative.ts`: `isRetryableSummaryAttempt` is exported so the rejection and the in-request retry share one definition of a transient provider failure.

### Why

- The bare cancel was recorded as `cancelled-by-extension`, which the session answered by latching admission. The rejected `session_compact` event still records a circuit-breaker failure, so three consecutive transient rejections still cool automatic compaction down for 60 s; the session does not latch on that cooldown rejection either.

### Why an extension could not handle it

- This is the builtin compaction extension's own policy.

### Expected merge conflict zones

- LOW: the generator-failure `catch` of the `session_before_compact` handler in `index.ts`; the `isRetryableSummaryAttempt` declaration in `speculative.ts`.

## 2026-11-07 - Valid configurationUpdate messages are replay-safe in retained suffixes (senpi#8566)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/retained-message-safety.ts`: `hasUnsafeRetainedContent` gains a `configurationUpdate` case. A bounded shape is accepted — `effort` in the ThinkingLevel enum (`off`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`, the values `appendConfigurationUpdate` writes), empty `content`, finite numeric `timestamp` — and returns safe. Malformed shapes still fall through to unsafe.
- `packages/coding-agent/test/suite/regressions/8566-configuration-update-retained-safety.test.ts`: new regression coverage at the validator, the live session projection, and the deterministic fallback boundary.

### Why

- senpi#8566: a reasoning-effort change projects to a `configurationUpdate` message that normal request conversion accepts, but the safety checker rejected it through its default branch. On current `main` the omit-unsafe repair then silently discarded the latest reasoning configuration from the retained suffix instead of keeping it.

### Why an extension could not handle it

- The retained-suffix safety check runs in the builtin compaction policy before any provider request, and no extension hook sits between the projection and the fallback's suffix validation.

### Expected merge conflict zones

- LOW: the `configurationUpdate` case in `retained-message-safety.ts` and its regression test.

## 2026-11-05 - Summary request estimate: stale usage, cut input and activated tools (senpi#5905, PR #5948)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/speculative-summary.ts`: `estimateSummaryRequestTokens` no longer trusts provider usage from a message that predates the branch's latest compaction or context edit (a message kept through an earlier compaction); that request is estimated whole, system prompt and tools included, like a transcript without usage. When pruning, input bounding or an overflow shrink cut messages before the usage message, their estimated size is taken off the usage figure. Tool schemas a later tool result activated (`addedToolNames`) are counted on top of the usage, as pi-ai's estimator does.
- `packages/coding-agent/src/core/extensions/builtin/compaction/speculative.ts`: `runExtensionCompaction` passes the uncut summarization input so the estimate can measure what was cut.

### Why

- The usage figure measured the transcript before it was cut, or a context an earlier compaction replaced, so the attempt budget could be sized for a much larger request than the one sent. Tools activated after the last usage were never billed in it, so they were missing from the estimate.

### Why an extension could not handle it

- This is the compaction builtin's own summary route.

### Expected merge conflict zones

- LOW: `estimateSummaryRequestTokens` in `speculative-summary.ts`; the `sourceMessages` setup before `boundSummarizationInput` in `runExtensionCompaction`.

## 2026-11-05 - Summary budget sized to the request it sends (senpi#5905, PR #5909)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/speculative-summary.ts`: new `estimateSummaryRequestTokens` sizes a summary request from the last provider-reported usage inside the summarized transcript plus an estimate of what follows it; with no usage it estimates the whole request, system prompt and tools included. `generateSummaryMessage` uses it for its default budget.
- `packages/coding-agent/src/core/extensions/builtin/compaction/speculative.ts`: `runExtensionCompaction` sizes each attempt budget with it instead of the transcript's chars/4 estimate.

### Why

- The request carries the agent system prompt, the tool schemas and replayed reasoning, which the transcript estimate never saw: on large OpenAI sessions it measured a third of the provider-reported context, so a ~145k-token compaction stayed on the 120s floor and failed with "Summarization stream exceeded its 120000ms wall-clock budget" (senpi#5905).

### Why an extension could not handle it

- This is the compaction builtin's own summary route.

### Expected merge conflict zones

- LOW: the `attemptBudgetMs` computation in `runExtensionCompaction`; the default budget in `generateSummaryMessage`.

## 2026-10-30 - SIWC remote compaction never falls through to the compact endpoint (senpi#5101)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/openai-remote.ts`: retains the Responses v2 stream route for SIWC, then returns to local summarization if v2 is disabled or produces no checkpoint; timeout metadata names that same next step.

### Why

- `packages/coding-agent/src/core/extensions/builtin/compaction/openai-remote.ts`: SIWC plan usage supports streaming POST `/v1/responses`, not `/v1/responses/compact` or a WebSocket fallback.

### Why an extension could not handle it

- `packages/coding-agent/src/core/extensions/builtin/compaction/openai-remote.ts`: the builtin remote-compaction runner owns the transport fallback chain.

### Expected merge conflict zones

- LOW: `packages/coding-agent/src/core/extensions/builtin/compaction/openai-remote.ts` v2 timeout next-step selection and fallback boundary.

## 2026-11-02 - Speculative warm summaries are kept across turns (senpi#5481, PR #5504)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/orchestration.ts`: `resolveIdleWarmAction` takes the job's completion state, anchor validity, fit and the clock. It returns `replace` for a job whose summarized prefix was rewritten, `none` for a running job (no replace on growth), `reuse` for a finished summary that fits, and `regenerate` for one that does not once `speculativeCooldownMs` has passed; only a failed job keeps the replace-on-growth rule.
- `packages/coding-agent/src/core/extensions/builtin/compaction/warm-candidate.ts` (new): `assessWarmCandidateFit` projects the context a finished warm summary would leave on the current branch and compares it with `threshold - lead`.
- `packages/coding-agent/src/core/extensions/builtin/compaction/rejected-recovery.ts`: `projectCompactedContextTokens` is split out of `wouldCompactionOverflow`, which now calls it; the overflow result is unchanged.
- `packages/coding-agent/src/core/extensions/builtin/compaction/speculative-job.ts`: a job records its result and completion time when it settles.
- `packages/coding-agent/src/core/extensions/builtin/compaction/index.ts`: the `agent_end` idle paths keep a running or fitting warm summary, regenerate an unfit one at most once per lineage and only when the fresh cut moved past its anchor (`MAX_WARM_REGENERATIONS`, reset on an accepted compaction and on a rewritten prefix), and replace a job whose prefix was rewritten; `before_agent_start` drops such a job before the grace-band and threshold decision; the idle apply also runs on `agent_settled` for a summary that finished before `agent_end`, and every guard that stands it down logs a reason.
- `packages/coding-agent/src/core/extensions/builtin/compaction/log.ts`: new events `speculative_reused`, `speculative_regenerated` and `idle_apply_skipped`.

### Why

- On one developer host about 90% of warm summaries were generated and discarded unused every week, and on 1M-window sessions the idle apply landed on 1.8% of idle triggers: every turn that grew the session by more than `max(keepRecentTokens, 8192)` aborted the running summary and started another one over the whole prefix (senpi#5481). The reference designs keep a prepared summary while its source prefix is unchanged and regenerate it at most once.

### Why an extension could not handle it

- This is the compaction builtin's own policy; the warm job, its apply guards and the log live inside this extension.

### Expected merge conflict zones

- MEDIUM: the `agent_end` handler's two idle branches and the start of `before_agent_start` in `index.ts`; `armIdleApply`, now split into `armIdleApply` + `tryIdleApply`.
- LOW: `resolveIdleWarmAction` in `orchestration.ts`; the event list in `log.ts`; `wouldCompactionOverflow` in `rejected-recovery.ts`.

## 2026-10-26 - Share Claude preamble runway with the subscription safety net (senpi#4066)

### What changed

- `model-usability-budget.ts` and subscription `long-context-budget.ts` import `CLAUDE_SAFETY_MARGIN_TOKENS` from the dependency-free `claude-safety-margin.ts` rather than duplicating the Claude-family margin.

### Why

- The first-turn fallback preamble reserve must stay aligned with Claude-family admission without loading the compaction runtime graph.

### Why an extension could not handle it

- Both consumers are builtin extension budget calculations.

### Expected merge conflict zones

- LOW: the Claude-family profile in `model-usability-budget.ts`.

## 2026-10-27 - Compaction authenticates as the session's account (senpi#3924)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/speculative.ts`, `compaction/openai-remote.ts`, `compaction/index.ts`: `getApiKeyAndHeaders` receives `{ sessionId: sessionManager.getSessionId() }`; the remote-compaction context type accepts the option.

### Why

- A pooled provider's flat entry is not an account. For a provider-managed pool it is the `<provider>-managed` sentinel with `expires: 0`, so a request that resolved it without a slot sent the sentinel to the token endpoint: every compaction on a pooled `chatgpt-subscription` failed with a 401 while the session's own turns, leased on the pinned slot, kept working.

### Why an extension could not handle it

- The builtin is the caller; the fix is passing its session to the registry.

### Expected merge conflict zones

- LOW: the `getApiKeyAndHeaders` call lines.

## 2026-10-27 - Compaction summary requests split the system prompt like the turn (senpi#4447)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/speculative.ts`, `packages/coding-agent/src/core/extensions/builtin/compaction/index.ts`: speculative and core-route summary snapshots record `ctx.getSystemPromptStablePrefix()` next to `systemPrompt`.
- `packages/coding-agent/src/core/extensions/builtin/compaction/speculative-summary.ts`: the summary request passes it as `systemPromptStablePrefix` when it sends the agent's own prompt.

### Why

- A summary request meant to reuse the turn's cached prefix must send the same system blocks and breakpoint as the turn.

### Why an extension could not handle it

- These are the compaction builtin's own request builders.

### Expected merge conflict zones

- LOW: the snapshot objects in `speculative.ts` and `index.ts`, the request context in `speculative-summary.ts`.

## 2026-10-26 - Terminal summarizer failures degrade on every compaction kind (senpi#4340)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/index.ts`: a generator failure classified `summarization-provider-failure` authorizes the deterministic fallback on any compaction kind (like `unsafe-retained-content`), not only required compaction; timeouts, truncation, overflow-exhaustion, empty-summary, refusals, aborts, transient failures and ordinary bugs keep their existing authorization.

### Why

- `packages/coding-agent/src/core/extensions/builtin/compaction/index.ts`: a soft-threshold `pre_prompt` compaction whose summarizer model 404'd cancelled, the session rejected it, and the pending prompt failed with RequiredCompactionError — "Compaction rejected: compaction generator failed" while the deterministic recovery sat gated off.

### Why an extension could not handle it

- `packages/coding-agent/src/core/extensions/builtin/compaction/index.ts`: the recovery authorization lives in the builtin generator's catch; no extension hook can widen it.

### Expected merge conflict zones

- LOW: the generator catch condition in `compaction/index.ts`.

## 2026-10-24 - Persist budget notices after the cached system prefix (senpi#4166)

### What changed

- `orchestration.ts`: budget notices use a hidden custom message with explicit
  before-prompt placement, including when attached to a new restoration payload.
- `index.ts`: returns that message through before_agent_start's persisted message delivery,
  never a systemPrompt rewrite. Existing restoration payloads receive the notice only when
  their new message is created; sent messages remain unchanged.
- `token-budget-reminder.ts`: persisted notice metadata is scoped to the latest accepted
  compaction entry on the active branch. Reload and resume inside that epoch do not
  append another notice; a new compaction permits a new estimate.

### Why

Changing or removing a numeric budget notice in the system text invalidated the cached prefix.
The notice and its stale numeric estimate intentionally remain in conversation history
until compaction. This differs from the standalone reminder rolled back on 2026-08-30:
the notice precedes the user's prompt instead of following it, preserving the final user
message for fallback dispatch without rewriting the system or earlier checkpoints.

### Why an extension could not handle it

The compaction builtin itself owns budget calculation and delivery.

### Expected merge conflict zones

- `index.ts`: before_agent_start return; `orchestration.ts`: reminder delivery.

## 2026-10-24 - Budget-only fallback searches shorter safe suffixes (senpi#4161)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/deterministic-fallback.ts`: an over-budget candidate enables the later-boundary search, retaining the existing replay, tool-chain, reconstruction and budget checks. Rejection diagnostics prioritize budget failures at structurally valid boundaries over invalid-cut noise, retaining per-reason counts, the first candidate and the smallest measured candidate. Each boundary is checked once across search passes.
- The selected suffix can start after the latest user turn, as the unsafe-content recovery already allowed; only checkpoint `taskIntent`, when available, carries that request into the reduced context.

### Why

- `packages/coding-agent/src/core/extensions/builtin/compaction/deterministic-fallback.ts`: default retention could reject every earlier boundary while never considering a smaller safe suffix. Budget failures also received reconstruction/reload advice. Reported by 승기 in the OmO KakaoTalk room (#4161). This does not change #4148's envelope estimator or #2942's broader recovery ladder.

### Why an extension could not handle it

- `packages/coding-agent/src/core/extensions/builtin/compaction/deterministic-fallback.ts`: this is the builtin compaction extension's existing fallback selector and diagnostic formatter.

### Expected merge conflict zones

- `packages/coding-agent/src/core/extensions/builtin/compaction/deterministic-fallback.ts`: candidate rejection accounting, the later-safe-boundary guard, and rejection formatting.

## 2026-10-22 - Frontier steps keep the reduced prefix cacheable (senpi#3242)

### What changed

- `context-reduction-frontier.ts`: the frontier re-reduces `[0, cut)` with `clearToolResults.keepRecent: 0`, like `collapse` and `shrinkAssistant` already are inside the prefix. The recent tail after the cut stays protected as before.
- `context-reduction-frontier.ts`: every engaged result marks the last assistant message before the cut with `promptCacheBreakpoint` (a copy; the session history is never mutated). The request that advances the frontier marks both the old cut (read) and the new cut (written for the next step).
- `test/support/context-reduction-fixture.ts`: `reductionBytes` ignores the hint, which moves with the frontier like a breakpoint and is not transcript content.

### Why

- With `keepRecent: 6` inside the prefix, the six newest results before the old cut were cleared at the next advance, so the first changed message sat about 16 messages before the old cut and the prefix could not be reused. With `keepRecent: 0` the first changed message is the old cut at every advance.
- Without a breakpoint at the cut, a step's request read only the system prefix. SIMULATED on a 1M-window tool loop (`test/compaction/context-reduction-cache-replay.test.ts`, 1-hour TTL prices: write 2.0, read 0.1), the bytes re-written by a frontier step after the first fell from 142K-188K tokens (from the system prompt on) to 24K-27K (the newly reduced block and the tail).

### Why an extension could not handle it

- This is the compaction builtin's own reduction.

### Expected merge conflict zones

- `context-reduction-frontier.ts`: `reducePrefix` and every return after `state.engaged = true`.

## 2026-10-21 - Reduction anchors use request context (omo#10792)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/context-reduction-lifecycle.ts`: anchors use an explicit request measurement rather than cumulative billing. Unknown measurements do not establish an anchor; legacy usage keeps its prompt-only calculation.

### Why

- `packages/coding-agent/src/core/extensions/builtin/compaction/context-reduction-lifecycle.ts`: an inflated anchor can trigger false context pressure after later projection. The request snapshot's input preserves the prompt-only anchor without subtracting cumulative output or double-counting output in later growth.

### Why an extension could not handle it

- `packages/coding-agent/src/core/extensions/builtin/compaction/context-reduction-lifecycle.ts`: this is the builtin's own reduction bookkeeping.

### Expected merge conflict zones

- LOW: `packages/coding-agent/src/core/extensions/builtin/compaction/context-reduction-lifecycle.ts`, the `message_end` usage anchor.

## 2026-10-21 - Preserve prefix cache keys during remote compaction (omo#10775)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/openai-remote.ts`: compact endpoint requests derive their key with the same versioned prefix function as Responses providers (from the system prompt alone, since the compact body sends no tools, so the value differs from the parent request's key but stays stable between compactions). Stream payload rewrites preserve the provider's key. The request retains a separate session id for transport routing.

### Why

The compaction rewrite replaced the provider key with the session UUID, defeating cross-session affinity even after fixing the provider builder.

### Why an extension could not handle it

This builtin owns the compaction request rewrite and compact endpoint body.

### Expected merge conflict zones

- `packages/coding-agent/src/core/extensions/builtin/compaction/openai-remote.ts`: request construction, stream rewrite, and transport session headers.

## 2026-10-19 - The compaction checkpoint's agent name is folded, not read from a full-history view (senpi#3110)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/checkpoint-state.ts`: `deriveAgentName` (used by `captureAgentCheckpoint`) folds the latest `agentName`/`agent` custom entry with `sessionManager.reduceHistory`, the same way #2537 moved `getLatestCheckpoint`, instead of scanning `getEntries()` twice per entry.

### Why

Compaction captures the agent's state while a run is active. On a reopened compacted session (#3519 trims the mirror to the latest compaction window), `getEntries()` re-parses the whole transcript file and keeps it as the full-history view until the session settles idle, so each compaction of a busy task child held about four times its transcript. The fold reads the history once per load and keeps only its own state.

### Why an extension could not handle it

This is the compaction builtin's own read; the fix uses the public `ReadonlySessionManager.reduceHistory`.

### Expected merge conflict zones

- `checkpoint-state.ts` `deriveAgentName` and the new `latestAgentName` reducer above it.

## 2026-10-12 - Retire Codex app-server compatibility (senpi#3167)

### What changed

Remove app-server from the persistent-mode set; TUI and Native RPC still qualify for idle compaction.

- `packages/coding-agent/src/core/extensions/builtin/compaction/idle.ts`

### Why

The executable Codex compatibility layer is being removed. Shared Native runtime behavior and historical records must remain independent of that layer.

### Why an extension could not handle it

These host contracts, import paths and build or verification targets belong to the repository; an extension cannot retire them.

### Expected merge conflict zones

The listed paths, especially command dispatch, mode unions and process identity imports. Keep the supported runtime branches and the shared utility behavior.

## 2026-10-10 - Stable request-local reduction frontier (senpi#900)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/context-reduction-frontier.ts`: builds on @codeg-dev's #901 latch with a cut index and SHA-256 fingerprint of the unreduced prefix. The existing reducers in `context-reduction.ts` see only that prefix. The cut protects five messages and 3,000 recent tokens; clearing also keeps six clearable results within the prefix.
- `packages/coding-agent/src/core/extensions/builtin/compaction/context-reduction-state.ts`: persists the latch, cut, fingerprint, and same-lineage provider-usage anchor in `senpi.context-reduction.v1`. After engagement, projection takes the maximum of the reduced estimate plus overhead and the matching request's reported input usage plus estimated growth. In-flight handoff flags are not persisted.
- `packages/coding-agent/src/core/extensions/builtin/compaction/context-pipeline.ts`: gates on the unreduced estimate plus overhead. The frontier normally uses a 10% window tail budget. At 95% of the ceiling, a step must advance at least a full 10% block, save at least 2% of the window, and reach 85% or less. An already-engaged frontier requests compaction when it cannot advance; an initial attempt retains provider fallback when no cut exists or its prefix is smaller than a full ceiling block. An eligible block that fails the gain/headroom guard still requests compaction, including on initial engagement. The final post-prune size is checked after engagement or an actual prune, and a request legal only because emergency pruning changed its prefix also requires compaction. Provider-native models bypass the latch but retain their deterministic breaker fallback; external-owner and append-only lanes retain their ownership rules.
- Before engagement, no provider-usage anchor is recorded: the ceiling is estimate-only (character estimate plus known overhead), emergency pruning retains the full prompt-window budget, and an unprunable request can reach the existing provider-overflow/compaction/retry route. Unknown provider overhead is not bounded by the estimate. Post-prune recovery uses engagement or an actual prune, not anchor availability; advancing the frontier clears its anchor without disabling admission.
- `packages/coding-agent/src/core/extensions/builtin/compaction/context-reduction-lifecycle.ts`: owns live-request capture and branch persistence. Summarizer/cache-friendly projections run on scratch state without borrowing a live usage anchor or persisting changes. Resume, forks, and tree navigation restore the destination branch's saved frontier when its fingerprint matches. Accepted compaction resets it; rejection does not release the latch.
- `packages/coding-agent/src/core/extensions/builtin/compaction/context-reduction-handoff.ts`: uses the existing system-abort/compaction action, fences callbacks to their branch, and requests continuation only after acceptance when no work is already queued. Rejection stops the current request but does not persist an orphaned handoff that would block future requests.
- `packages/coding-agent/src/core/extensions/builtin/compaction/index.ts` delegates frontier lifecycle wiring to the extracted modules. Tests cover 60-turn near-ceiling growth, byte stability, overflow, gain and block guards, persisted anchors, scratch projections, native fallback, branch restoration, and accepted/rejected/stale handoffs.
- The replay's `--block-budget-percent` accepts one percentage or a comma-separated sensitivity sweep on the same in-memory input snapshot, and reports mean outgoing request tokens including the fixed prompt prefix. The internal pipeline accepts an optional budget ratio for this measurement; normal extension calls retain the 10% default, covered by a boundary test distinguishing it from 5% and 20%.
- Replay modules use static imports. Baseline comparison runs the same JSONL snapshot through a separate process. Historical usage is never assigned an invented frontier: only matching persisted anchors can supply the corrected ceiling bound. Replay output identifies compaction-required projections; it does not generate counterfactual summaries. Cache reads and summary requests are excluded, so the dollar estimates describe projected cache writes, not the total bill.
- The SDK-alignment controls now exceed the unreduced gate and include the protected recent tail. Their resident-transcript assertions are retained, and the delta test crosses the actual estimate gate rather than changing only a mocked usage number.

### Why

- Reports by @daehwanahn and @ddotz establish two independent costs: alternating full/reduced requests around the 50% usage gate, and tail-relative reducer decisions rewriting an already-warm reduced prefix. A latch alone fixes only the first.
- Persisting the actual cut preserves the exact decision across restarts, including ceiling-driven steps and model-window changes. Deriving it from history alone would have to reconstruct request boundaries and past model/budget settings. The 10% block budget is 100k on a 1M window; hysteresis and the gain guard prevent repeated small rewrites near the ceiling.
- Prefix hashing remains linear in prefix bytes per request. Message IDs and object identity do not guarantee immutable content across prior context handlers, so caching the hash without a content-version contract could silently accept a rewritten prefix. Full validation is retained rather than claiming an unsafe incremental optimization.

### Why an extension could not handle it

- `packages/coding-agent/src/core/extensions/builtin/compaction/context-reduction.ts`, `packages/coding-agent/src/core/extensions/builtin/compaction/context-pipeline.ts`, and `packages/coding-agent/src/core/extensions/builtin/compaction/index.ts` are the builtin extension that owns request-local reductions and compaction lifecycle state. This change stays within that boundary.

### Expected merge conflict zones

- `packages/coding-agent/src/core/extensions/builtin/compaction/context-reduction.ts`: stateless reducers and the initial gate.
- `packages/coding-agent/src/core/extensions/builtin/compaction/context-reduction-frontier.ts`, `context-reduction-state.ts`, `context-reduction-lifecycle.ts`, and `context-reduction-handoff.ts`: frontier geometry, persistence, and callback ownership.
- `packages/coding-agent/src/core/extensions/builtin/compaction/context-pipeline.ts`: reduction inputs, native fallback, and post-prune handoff.
- `packages/coding-agent/src/core/extensions/builtin/compaction/index.ts`: lifecycle registration and accepted-compaction reset.
- Eval clearability is deliberately unchanged; it belongs to #3100.

## 2026-10-07 - Compaction context hook declares non-mutation (senpi#2525)

### What changed

- `index.ts`: the `context` handler is registered `{ mutatesMessages: false }`. The pipeline only derives or replaces messages, never mutates them in place — audited through `admitContextToolResults`, `reduceContextMessages`, `hardLimitEmergencyPrune`, `injectTokenBudgetReminder`, `markOpenAiRemoteReplayBoundary`, `repairOrphanedToolResults` and `convertToLlm`.
- `orchestration.ts`, `context-reduction.ts`, `emergency-prune.ts`: every `{ ...message }` derivation routes through `inheritSessionContextEntryId`, so entry identity survives derivation without writing to the transcript objects.
- `overflow-retry.ts`: `estimateWireTokens` memoizes per message object behind the same JSON-text key as `estimateTokens`, and reuses that serialization for its CJK scan, so a miss costs no extra `JSON.stringify` and an unchanged message skips the scan.

### Why

senpi#2525: on a 10k-message uncompacted transcript the per-turn clone plus re-estimation dominated turn preparation; the declaration lets the runner share the transcript, and the caches make estimation proportional to what changed.

### Why an extension could not handle it

This is the extension; the declaration and the identity propagation only take effect because the host runner honors them (see `src/core/extensions/changes.md`).

### Expected merge conflict zones

- `index.ts`: the `pi.on("context")` registration.
- The derivation lines in `orchestration.ts`, `context-reduction.ts` and `emergency-prune.ts`.

## 2026-10-05 - Attribute shared compaction logs to a session (senpi#2778)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/log.ts`: logger options accept a session identity reader, evaluated when each event is emitted; `sessionId` is allowlisted.
- `packages/coding-agent/src/core/extensions/builtin/compaction/index.ts`: the builtin supplies the current session identity.

### Why

- Several sessions share the agent-directory log and can reuse the same generation number. A nearby stale event without session identity cannot be attributed to the affected session.

### Why an extension could not handle it

- The compaction builtin owns the logger and its privacy allowlist.

### Expected merge conflict zones

- `log.ts`: logger options and allowed fields; `index.ts`: lazy logger construction.

## 2026-10-04 - senpi owns compaction on the anthropic-subscription lane by default

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/lane-policy.ts`: `isSdkNativeCompactionLane` is true only for an explicit `compactionOwner: "sdk"` (resolved from `anthropicSubscriptionProvider.compactionOwner` / `SENPI_CLAUDE_SDK_OAUTH_COMPACTION_OWNER` through `resolveCompactionOwner`, unset means `"senpi"`). By default `disablesSenpiCompaction` is false on the resident lane, so the speculative, idle, threshold, overflow, hard-limit, degradation and restoration routes run there as on every other provider (the per-turn context reduction stays off, see the append-only entry below). `"sdk"` keeps the SDK-native stand-down exactly as before.
- `lane-policy.ts`: the per-cwd settings cache is removed. `resumeMode` and the owner are read on every call (the loader is already cached by settings-file revision), the same live value the query options read for the next turn, so a mid-session owner change can never leave senpi and the resident process disagreeing about who compacts.
- Tests: `test/suite/regressions/2746-anthropic-subscription-single-compaction-owner.test.ts` drives a real session against the scripted SDK: the default turn's resident process carries `autoCompactEnabled: false` and the token-reminder overlay, both owner flips restart the resident process with the new setting, a failed senpi overflow compaction ends the turn with its error and no native compaction, and a native `compact_boundary` under senpi stops the turn. `test/compaction/lane-policy.test.ts` pins the new default and the live read; the SDK-owned alignment and #7975 cases now set `"sdk"` explicitly.

### Why

- Maintainer decision on #2749 (senpi#2746): senpi owns the lane by default. On the resident lane the context otherwise grows to the SDK's native trigger (~967k of a 1M window, observed in real sessions) with every senpi compaction feature off. Since senpi#2440 an accepted compaction always cold-seeds the compacted branch, and the SDK's native auto-compact is pinned off for a senpi-owned session (see `anthropic-subscription/changes.md`, same date), so exactly one side compacts.

### Why an extension could not handle it

- Lane ownership is this builtin's own policy.

### Expected merge conflict zones

- LOW: `isSdkNativeCompactionLane`, `SdkNativeLaneInput` and `createCompactionLanePolicy` in `lane-policy.ts`.

## 2026-10-04 - The resident anthropic-subscription transcript stays append-only

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/lane-policy.ts`: new `hasAppendOnlyTranscript` on the lane policy, true on the resident `anthropic-subscription` lane (`resumeMode` not `off`) whoever owns compaction. The per-cwd `resumeMode` read moved into a shared `resolveResumeMode` with the same fail-closed behavior.
- `packages/coding-agent/src/core/extensions/builtin/compaction/context-pipeline.ts` + `index.ts`: the `context` handler passes it to `buildCompactionContext`, which then skips the no-LLM context reduction on that lane, including the tripped circuit breaker's deterministic fallback (the same per-turn rewrite). Tool-result admission (a fixed per-result cap, so a sent result never changes), the latched hard-limit emergency prune and every compaction route are unchanged.
- Tests: `test/compaction/lane-policy.test.ts` (the predicate), `test/compaction/external-owner-breaker-isolation.test.ts` (a tripped breaker leaves an append-only transcript untouched), and `test/anthropic-subscription-compaction-alignment.test.ts` (a `compaction.model` override on the lane leaves the context messages untouched while the same load reduces them for other providers, and the turn after usage crosses the reduction gate still continues as a `delta` instead of `sent_stream_diverged`).

### Why

- The resident SDK session only accepts appended messages. With the documented `compaction.model` escape hatch senpi owns compaction on the lane, so the context reduction ran there: past its 50% gate it rewrites older messages, the sent stream diverges from the SDK transcript (`sent_stream_diverged`) and every later turn re-sends the history through a fork or a cold-seed instead of a delta. Measured on the real lane (claude-haiku-4-5, 120k window, senpi-owned): from the first rewrite on, cache reads dropped to the ~20k system prompt with 13-43k cache writes per turn; with the reduction skipped every turn stayed `delta / prefix_matched` and cache reads grew turn by turn.

### Why an extension could not handle it

- The context pipeline and lane policy are this builtin's own policy.

### Expected merge conflict zones

- LOW: `hasAppendOnlyTranscript` / `resolveResumeMode` in `lane-policy.ts`; the reduction gate in `context-pipeline.ts`; the `context` handler arguments in `index.ts`.

## 2026-10-01 - Remote compaction budget scales with the context size, and timeouts are reported (senpi#2434)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/openai-remote-timeout.ts`: `openAiRemoteCompactionTimeoutMs(model, compactionTokens)` replaces the flat per-lane budget with a per-attempt budget of `min(15 min, max(lane floor, 2 ms x tokens))`. The floors stay 90 s for the subscription lane and 15 s for `openai-responses` lanes, so small compactions keep their short budget. `createRemoteCompactionDeadline` gives every remote attempt of one compaction a shared 15-minute deadline: each attempt gets its own budget clamped to what is left, so a lane that falls through v2, WebSocket and the compact endpoint never waits more than 15 minutes in total before the local summary (which keeps its own budget, as before). `runWithRemoteTimeout` reports the measured wait, and `formatRemoteCompactionTimeoutNotice` words a timeout: the wait, the token count, and the next step.
- `packages/coding-agent/src/core/extensions/builtin/compaction/openai-remote.ts`: the budget is sized from the request's `tokensBefore`, and each `remote-compaction-timeout` fallback event carries a `timeout` record (`waitedMs`, `tokens`, `next`: `websocket`, `compact-endpoint` or `local-summary`; `local-summary` whenever the shared deadline is spent). A route that would start after the deadline is skipped with a `remote-compaction-budget-exhausted` fallback event.
- `packages/coding-agent/src/core/extensions/builtin/compaction/openai-remote-responses-v2.ts`: the v2 attempt takes a `describeTimeout` callback and reports its measured wait and next step in the same record.
- `packages/coding-agent/src/core/extensions/builtin/compaction/extension-wiring.ts` + `index.ts`: `reportRemoteCompactionTimeout` turns that record into a TUI warning and a `compaction_progress` text update on both the core route and the blocking route. Which fallback runs is unchanged.
- Thanks @rhyme227 for the measurements in the report.

### Why

- The subscription lane's flat 90 s covered about 85k tokens at the measured ~1.06 ms/token, while compaction fires near 280k on a 400k window: a real 383k-token compaction took 257 s, so the remote path timed out exactly when it was needed and every large session paid 90 s before the local summary even started.
- A timeout was visible only in a debug event; the user saw a slow compaction and a local summary with no reason.

### Why an extension could not handle it

- The remote compaction budget and its user feedback are this builtin's own policy.

### Expected merge conflict zones

- LOW: `openAiRemoteCompactionTimeoutMs` and the notice formatter in `openai-remote-timeout.ts`; the timeout fallback events in `openai-remote.ts` and `openai-remote-responses-v2.ts`; `reportRemoteCompactionTimeout` and its imports in `extension-wiring.ts`; the two remote emit callbacks in `index.ts`.

## 2026-09-30 - Compaction accepts ambient request-time authentication (senpi#2441)

### What changed

- `speculative.ts`: the summary-auth pre-check accepts the model registry's preserved `ambient` marker in addition to API keys and credential headers.
- `test/suite/regressions/2441-bedrock-ambient-compaction.test.ts`: an Amazon Bedrock model authenticated only by an `AWS_PROFILE` reaches the mocked Bedrock summary request through `runExtensionCompaction`; an unconfigured keyed provider remains rejected before dispatch.

### Why

- Amazon Bedrock and Google Vertex resolve shared cloud credential chains as ambient auth with an empty request-auth object because their SDKs authenticate at request time. Compaction discarded that provider decision and rejected the request before the normal model runtime could apply it.

### Why an extension could not handle it

- The rejection happens inside the builtin compaction summary generator before any provider request is sent.

### Expected merge conflict zones

- LOW: the auth guard near the start of `runExtensionCompaction()` in `packages/coding-agent/src/core/extensions/builtin/compaction/speculative.ts`.

## 2026-09-30 - Recover stalled pre-prompt compaction across unsafe split turns (senpi#1735)

### What changed

- `pre_prompt` compaction now enters deterministic failure recovery only when
  known usage has reached the effective hard cap. A failed proactive
  below-cap attempt remains fail-closed and preserves the full context.
- When every prepared or earlier boundary retains unsafe split-turn content,
  deterministic recovery now scans forward and selects the earliest suffix that
  already passes the existing replay-safety, atomic tool-chain, and effective
  token-budget checks.

### Why

- A resumed session at its hard cap could stall during provider summarization,
  reject compaction, and then fail admission without attempting the
  deterministic fallback. Below the cap, provider admission remains possible,
  so destructive recovery would lose context without a liveness benefit.
- Long split turns can contain an unsafe historical tool result with no later
  user boundary. Scanning only prepared, user, and earlier boundaries retains
  that unsafe result forever even when a later assistant boundary is safe.

### Why an extension could not handle it

- Required-compaction recovery and the retained-suffix candidate order are this
  builtin's own policy.

### Expected merge conflict zones

- `extension-wiring.ts`: required fallback reason classification.
- `deterministic-fallback.ts`: retained-suffix candidate ordering.

## 2026-09-29 - ChatGPT subscription remote compaction goes through responses-v2 and replays on its own lane (senpi#2378)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/openai-remote.ts`: `runOpenAiRemoteCompaction` routes the `chatgpt-subscription` / `openai-codex-responses` lane through responses-v2 and returns after that one attempt, so the lane never calls the retired `/codex/responses/compact` route and never falls through to a second remote request. The v2 checkpoint's replay origin is the same canonical origin later turns present: the request-local `x-codex-beta-features: remote_compaction_v2` header is no longer part of the tenant fingerprint, which made the replay hook refuse every v2 checkpoint (on the `openai` lane too). The remote timeout is chosen per lane.
- `packages/coding-agent/src/core/extensions/builtin/compaction/openai-remote-responses-v2.ts`: `supportsOpenAiResponsesRemoteCompactionV2` is true for the subscription lane; the v2 run accepts either lane's model, records the lane's own identity (`openAiRemoteCompactionIdentity`) instead of a hard-coded `openai-responses`, and sends the subscription lane's request with `maxRetries: 0` through the provider-turn transport (the model runtime), so it uses the same auth, env and proxy handling as a normal turn.
- `packages/coding-agent/src/core/extensions/builtin/compaction/openai-remote-timeout.ts`: `openAiRemoteCompactionTimeoutMs(model)` keeps 15 s for `openai-responses` and gives the subscription lane `CHATGPT_SUBSCRIPTION_REMOTE_COMPACTION_TIMEOUT_MS` = 90 s. A live subscription-lane v2 compaction on this branch measured 17,740 ms at 16,735 context tokens; 90 s is about a 5x margin over that, leaving headroom for larger contexts (the lane's window is 400k) and slower links, while a timeout still falls back to the local summary.
- `packages/coding-agent/src/core/extensions/builtin/compaction/openai-remote-dependencies.ts`: `OpenAiResponsesStreamRunner` accepts either remote-compaction model.

### Why

- The ChatGPT backend no longer serves `/codex/responses/compact` (404), so every compaction on this lane fell back to the local summary after one or two failed requests. The backend serves responses-v2 (`input` plus `{"type":"compaction_trigger"}` with `x-codex-beta-features: remote_compaction_v2`).
- A real v2 compaction on this lane takes longer than 15 s (17.7 s measured live at 16.7k tokens).
- A v2 checkpoint stored `api: "openai-responses"` and a fingerprint including the v2 beta header, so the next turn's replay check refused it and the model saw only the placeholder summary.
- A failed or timed-out attempt stores nothing and the compaction takes the local summary; a later refusal after an account or model switch is tracked in senpi#2382.

### Why an extension could not handle it

- Remote compaction routing, checkpoint provenance and replay are this builtin's own policy.

### Expected merge conflict zones

- LOW: the responses-v2 branch of `runOpenAiRemoteCompaction` in `openai-remote.ts`; `runOpenAiResponsesV2Compaction` options and details in `openai-remote-responses-v2.ts`; the timeout constants in `openai-remote-timeout.ts`.

## 2026-09-29 - senpi owns the overflow of a failed cold-seed on the anthropic-subscription lane (senpi#2329)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/lane-policy.ts`: `ownsCompaction(context, "overflow")` returns true on the SDK-native lane when the newest assistant on the branch since the latest compaction carries the `claude_sdk_oauth_cold_seed_overflow` marker. `LaneContext` gains an optional `sessionManager` branch reader (the real `ExtensionContext` already provides it). Threshold, pre-prompt and every unmarked overflow stay SDK-owned.

### Why

- A cold-seed re-sends senpi's own, never-compacted history as one message the SDK cannot compact, so only senpi can recover its overflow; rejecting it as `external-owner` killed the session (oh-my-openagent#7975).

### Why an extension could not handle it

- Ownership is this builtin's own policy.

### Expected merge conflict zones

- LOW: `ownsCompaction` and the `LaneContext` interface in `lane-policy.ts`.

## 2026-09-25 - Todo snapshots carry the captured ask (senpi#2121)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/todo-bridge.ts`: `createTodoSnapshot` records the latest todo state's `ask`, `findLatestTodoSnapshot` keeps a valid snapshot `ask`, and the `compaction.todo-restore-request` message details therefore re-emit it. The restore message type comes from `todotools/state.ts` (`TODO_RESTORE_REQUEST_TYPE`).

### Why

The todo tool anchors a rebuilt list to the ask in the restore request, so a list restored after compaction keeps the user's original request instead of the newest message.

### Why an extension could not handle it

Snapshot capture and restore are private to this builtin.

### Expected merge conflict zones

- LOW: `todo-bridge.ts` snapshot shape and restore parsing.

## 2026-09-22 - claude-sdk-oauth provider id renamed to anthropic-subscription in compaction comments (senpi#1989)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/lane-policy.ts`: doc comment names the `anthropic-subscription` main lane. The lane-detection comparisons already route through `ANTHROPIC_SUBSCRIPTION_PROVIDER_ID` and follow the constant's new value; the frozen tokens in this file (`claude-sdk-oauth-compact` entry type, `claude_sdk_oauth_compact_boundary` diagnostic, `senpi.claude-sdk-oauth.compact-boundary.v1` schema) are untouched.
- `packages/coding-agent/src/core/extensions/builtin/compaction/speculative-summary.ts`: comment names the provider by its new id.

### Why

Comment accuracy after the provider-id rename; no behavior change in this directory.

### Why an extension could not handle it

Comments inside this builtin; nothing for an extension to override.

### Expected merge conflict zones

- `lane-policy.ts` header comment, against lane-policy edits.

## 2026-09-22 - chatgpt-subscription provider id in the compaction lane (senpi#1989)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/openai-remote.ts` and `packages/coding-agent/src/core/extensions/builtin/compaction/openai-remote-model.ts`: the remote-compaction provider checks use the new id.
- `packages/coding-agent/src/core/extensions/builtin/compaction/speculative-summary.ts`: the same provider check on the speculative path.
- `packages/coding-agent/src/core/extensions/builtin/compaction/speculative.ts`: the speculative-compaction provider gate uses the new id.

### Why

The OpenAI subscription provider id was renamed from `openai-codex` to `chatgpt-subscription` (senpi#1989): the old id named a CLI rather than the thing a user signs in with. These modules resolve or display that provider id at runtime, so they move with it. The wire api id `openai-codex-responses` is deliberately NOT renamed - it names the dialect, not the provider - and neither are file names or module paths.

### Why an extension could not handle it

The provider id is resolved inside the package before any extension loads, and these call sites compare or render it while building requests and UI. An extension cannot rewrite an id the package has already used.

### Expected merge conflict zones

- These three files, against any other change to the remote-compaction provider gate.

## Hold a model switch until the next send can compact for it (2026-09-20)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/switch-admission.ts` (new): `PendingModelSwitch` plus `createPendingModelSwitch`, the switch-side counterpart to `resume-admission.ts`, and `pendingSwitchKeepRecentTokens`, which recovers the keep-recent size the *pending* model's window is designed around from that model's own projection (`postCompactionRequiredTokens` minus the fixed overhead).
- The geometry and the summarizer deliberately come from different models: the reduction targets the window the transcript must end up inside, while the summary request is still issued by the model that can hold the transcript today. Aiming at the current model's geometry leaves a result the target still cannot hold; aiming at whatever merely fits leaves no room for the summary the compaction is about to add.

### Why

- The session-side half of #1873 needs a reduction target that belongs to a model which is not the active one. Every existing geometry helper resolves against the active model, so the pending switch had no way to express "compact as if you were already on the target".

### Why an extension could not handle it

- The value is consumed inside `_executeCompaction`'s settings resolution, which no hook can reach, and it is derived from an admission projection that is private to this extension.

### Expected merge conflict zones

- LOW: new file; only its import in `agent-session.ts` can conflict.
- Coverage: `test/suite/regressions/1873-deferred-model-switch.test.ts`.

## Project a three-tier admission verdict instead of one usable boolean (2026-09-20)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/model-usability-budget.ts`: the projection now carries `verdict` (`fits-now` / `fits-after-compaction` / `impossible`) plus the two geometries it is derived from, `postCompactionRequiredTokens` (fixed overhead plus the keep-recent floor) and `compactionRequiredTokens` (live context plus the overhead a summarization request itself must carry). Both were already computed inside the resume relaxation branch; they are now computed for every admission and returned, so a caller can tell "needs a smaller transcript" from "this model can never serve this session" without re-deriving the arithmetic.
- `usable`, `requiredTokens`, and `shortfallTokens` keep their meaning exactly: the relaxation that flips `usable` is still scoped to `admission === "resume"` with the lead excluded and compaction enabled. `verdict` is a capability statement and deliberately does not consult `compaction.enabled`, because whether a session may reduce its transcript (and whether it summarizes or slices) is the caller's policy - the split `sdk.ts` already makes on resume.

### Why

- A switch onto a model that one compaction would make usable is refused outright today, and a Ctrl+P cycle skips it silently (#1378), so the model the user picked is simply not applied. Resume already repairs this case; switch and fallback cannot reach that machinery because it is keyed on the resume admission. Repairing them needs a signal that separates a repairable shortfall from an overhead-bound model, which is what `verdict` provides. This is the first of three stacked changes for #1873; the consumers land next.

### Why an extension could not handle it

- The admission projection is private to the builtin compaction extension and runs inside `AgentSession`'s switch and resume guards. No public hook observes a refused model switch or can contribute a budget verdict to it.

### Expected merge conflict zones

- LOW: `model-usability-budget.ts` around the projection interface and the resume relaxation branch, which was rewritten to reuse the hoisted geometries rather than recompute them.
- Coverage: `test/suite/model-usability-budget.test.ts` (`classifies admission as fits-now, fits-after-compaction, or impossible`).

## Retry compaction summarization without the reasoning override after an empty stop (2026-09-17)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/speculative.ts`: an empty summary with `stopReason: "stop"` spends one retry of the same request with `omitReasoningOptions: true` before the terminal `empty-summary` throw, gated on `hasSummarizationReasoningOverride(model)` the way the bare-tool-call retry is gated on `summarizationToolsOffered`. A model whose first attempt carried no override (non-reasoning, or an api family `summarizationReasoningOptions` leaves alone) keeps the single-call terminal contract.
- `packages/coding-agent/src/core/extensions/builtin/compaction/speculative-summary.ts`: `generateSummaryMessage` accepts `omitReasoningOptions` and skips `summarizationReasoningOptions` when it is set; new `hasSummarizationReasoningOverride(model)` reports whether that override is non-empty. On `anthropic-messages` the override is `thinkingEnabled: false`, so the retry there runs with the provider's default thinking, clamped by the compaction deadline.

### Why

- Incident 2026-09-17: `z-ai/glm-5.3-flash` behind a custom cline-backed OpenAI-completions relay returned HTTP 200 SSE streams carrying only the role prelude (completion=7 tokens, reasoning=0) on large tool-bearing summarization prompts, repeatedly, while the same model answered ordinary agent traffic (no effort pin). The relay records 200/success, so each empty answer threw `SummaryGenerationError("empty-summary")` at the first response: it never reaches the overflow shrink branch (`isContextOverflow` is false for an empty 200) and `isRetryableSummaryAttempt` rejects `SummaryGenerationError`. The repeats came from every route that re-triggers compaction (`pre_prompt` before each turn, the idle warm-up plus `MAX_IDLE_WARMUP_RETRIES`, the breaker reopening after `COOLDOWN_MS`), each paying one full summarization request; on non-required reasons (`isRequiredCompactionFallbackReason` covers manual/threshold/overflow only) the deterministic checkpoint does not apply, which is where "Compaction rejected: summarization response contained no text (stopReason: stop)" came from. Dropping the reasoning override is the one request-level lever the summarizer owns, and it is only a lever when the first request carried one; persistent emptiness still falls through to the deterministic fallback.

### Why an extension could not handle it

- The retry loop, the summarizer request options, and the empty-summary classification are private state of the builtin compaction extension; no public hook observes an empty stop response or rewrites the summarizer request between attempts.

### Expected merge conflict zones

- LOW: `speculative.ts` around the empty-summary branch in the summarization retry loop and the `reasoningOverrideOffered` flag.
- LOW: `speculative-summary.ts` around the summarizationStream options spread and `hasSummarizationReasoningOverride`.
- Coverage: `test/compaction/summarization-empty-stop-retry.test.ts` (faux provider: override retry, persistent emptiness, non-reasoning single call, Anthropic `thinkingEnabled`, bare-tool-call then empty-stop interaction) and `test/compaction/summarization-empty-stop-retry-wire.test.ts` (real openai-completions adapter over local HTTP: `reasoning_effort` present on attempt 1, absent on attempt 2).

## Authorize the deterministic fallback for a provider-killed summary stream (2026-09-16)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/deterministic-fallback.ts`: `RequiredCompactionFallbackFailure` gains `summarization-provider-failure`, and `classifyRequiredCompactionFallbackFailure` now recognizes a summary stream terminated by a provider or credential fault - any `CredentialFailoverError`, any error whose message carries the `senpi:no-turn-retry:` marker, and a non-transient, non-refused `SummaryRequestError` with no structured failure kind - plus `SummarizationTotalBudgetError` as `summarization-timeout`. User aborts, policy refusals, missing credentials and ordinary bugs stay unauthorized. Adds `stripTurnRetrySuppressionPrefix()` and `formatRequiredCompactionFallbackNotice()`.
- `packages/coding-agent/src/core/extensions/builtin/compaction/speculative.ts`: `SummaryRequestError` carries an explicit `refused` flag (set from `refusal`/`sensitive` stop details); `isRetryableSummaryAttempt` mirrors the new class so a marker-bearing or credential-failover error is never re-billed while genuinely transient failures still retry; `runExtensionCompaction` opens one `createSummarizationDeadline` for the whole compaction, re-clamps every attempt budget to what is left, and refuses a retry once the deadline passed.
- `packages/coding-agent/src/core/extensions/builtin/compaction/speculative-summary.ts`: `generateSummaryMessage` returns the message settled inside `consumeStreamWithIdleTimeout` instead of awaiting `responseStream.result()` after the watchdog cleared its timers.
- `packages/coding-agent/src/core/extensions/builtin/compaction/transient-failure.ts`: a compaction-wide total-budget trip degrades like the other watchdog trips.
- `packages/coding-agent/src/core/extensions/builtin/compaction/index.ts`: `recoverRequiredCompaction` takes the context and the causing error, notifies the user once through `ctx.ui.notify` when the deterministic checkpoint is applied, and every compaction message built from an error message is stripped of the `senpi:no-turn-retry:` prefix.

### Why

- Issue #1741: a summarization stream killed by a credential-rotation or provider error classified as `undefined`, so the deterministic fallback that exists precisely for "summarization did not complete" never ran. The blocking route rethrew, the marker disabled both session retry and model fallback, the context stayed above the threshold, and the next prompt repeated the identical failure forever; the circuit breaker never debited because the failure was non-transient.
- The marker is a session-internal replay-suppression signal. It must stay on the error object the session predicates read, and never appear in what the user is shown.

### Why an extension could not handle it

- The classification is this builtin's private authorization contract for destructive context reduction, and the retry predicate lives inside its own summarization loop; no external extension can observe a summary attempt's provenance or participate in required-compaction admission.

### Expected merge conflict zones

- LOW: `deterministic-fallback.ts` failure-kind union and classifier.
- LOW: `speculative.ts` `SummaryRequestError` shape, `isRetryableSummaryAttempt`, and the summarization while-loop.
- LOW: `speculative-summary.ts` stream settlement, `transient-failure.ts` predicate, `index.ts` `recoverRequiredCompaction` call sites.

# changes.md — builtin compaction policy

## Deterministic resume slice for an over-window restored context (2026-09-10)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/resume-slice.ts` (new, fork-only): `planResumeSlice()` derives the fixed admission overhead from the failed resume projection, then walks `findCutPoint()` from the largest keep budget downwards, measuring each candidate through `buildSessionContext()` with a preview compaction entry, and returns the first cut whose context plus overhead fits the window. It carries the previous checkpoint summary forward under a bounded character budget and returns `undefined` when the fixed overhead alone cannot fit.

### Why

- Issue #1524: resume admission had no recovery for a restored context larger than the window itself, and summarization cannot be the first step there because the summarization request would itself be over the window.

### Why an extension could not handle it

- The plan is consumed inside `createAgentSession()` before extensions are wired, so it cannot live behind an extension hook.

### Expected merge conflict zones

- NONE: the module is fork-only. Its callers in `sdk.ts` and `agent-session.ts` are tracked in `packages/coding-agent/src/core/changes.md`.

## Resume oversized sessions into required compaction (2026-09-09)

### What changed

- Resume admission now retains an unusable model-budget projection instead of throwing when compaction is enabled. The session emits the projection and a bounded notice through the existing session event stream, then forces the existing pre-provider compaction route before its first prompt.
- Fresh startup and live model switches continue to reject unusable projections. `--no-tools` remains an explicit manual escape hatch.

### Why

- Restored context is projected with tool schemas and output reserves before extensions bind. That constructor-time projection can reject a session that the existing required-compaction path could reduce, leaving no way to reach `/compact` without disabling tools first.

### Why an extension could not handle it

- `createAgentSession` performs the resume projection before extension hooks are wired. Only core can retain the projection and defer provider admission until the existing compaction gate runs.

### Expected merge conflict zones

- MEDIUM: `sdk.ts` resume assertion and `agent-session.ts` required-compaction admission/event seams.
- LOW: `resume-admission.ts`, the regression suite, and interactive event rendering.


## Allow compaction-eligible restored transcripts during resumed-session admission (2026-09-09)

### What changed

- `projectModelUsabilityBudget`: on `admission: "resume"`, when compaction is enabled and speculation lead is omitted, transcripts whose uncompacted tokens would exceed the target window due to full output generation reserves are now admitted if the uncompacted context fits within the model's summarization capacity (`liveContextTokens + compactionReserveTokens + safetyMarginTokens <= contextWindow`) and the post-compaction context fits for execution (`effectiveKeepRecentTokens + baseRequiredTokens <= contextWindow`).
- `test/suite/model-usability-budget.test.ts`: added tests covering resume admission for uncompacted transcripts requiring compaction (such as 346k tokens on a 400k model with 128k output reserve) and confirming rejection when compaction is disabled.

### Why

- Resuming a session with a high-context model (e.g. `gpt-6-astra` with a 400,000 window and 128,000 maxTokens output reserve) charged the full output generation reserve (128,000) against the uncompacted transcript (e.g. 346,286 tokens) on startup admission.
- The resulting 520,291-token requirement threw `ModelUsabilityBudgetError` before the session could open, preventing the compaction extension from running its automatic `before_agent_start` compaction and permanently locking the session.

### Why an extension could not handle it

- `createAgentSession` evaluates model usability during session construction before extension event hooks are wired.

### Expected merge conflict zones

- `model-usability-budget.ts` projection calculation; `test/suite/model-usability-budget.test.ts`.

## Scale the speculative attempt budget and retry allowance with the input size (2026-09-08)

### What changed

- `speculative-summary.ts`: `generateSummaryMessage` applies `summarizationMaxDurationMs()` to the summarization stream (the size-adaptive default, or the resolved budget passed by the caller) instead of the fixed 120s default.
- `speculative.ts`: computes one per-attempt budget from the summarization input and `compaction.summarizationMaxDurationMs`, passes it into `generateSummaryMessage`, and feeds the same value to the retry gate.
- `summarization-retry.ts`: `allowSummarizationRetry()` now takes the attempt budget and keeps the "half of one attempt" total allowance (`summarizationRetryTotalBudgetMs()`), so large sessions keep proportional retry room instead of being disqualified after 60s of elapsed time.

### Why

- #1068: with a fixed 120s attempt budget, large sessions lose every summarization attempt to the wall-clock watchdog; the extension route's fixed 60s retry allowance compounds the deadlock by refusing retries after one slow attempt.

### Why an extension could not handle it

- The watchdog constants live in core; the extension route owns the attempt loop, so both sides must share one budget number.

### Expected merge conflict zones

- LOW: `speculative-summary.ts` options and stream consumption.
- LOW: `speculative.ts` retry-loop budget computation.

## Recover fitting retained suffixes with consistent token accounting (2026-09-08)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/deterministic-fallback.ts` estimates serialized envelopes and checkpoint text through the shared weighted token estimator instead of treating UTF-8 bytes as tokens. Only actual image payloads are omitted from envelope estimation; image costs remain additive and opaque metadata remains charged.
- Candidate chain validation is suffix-local: discarded historical duplicate IDs cannot invalidate a retained unique pair. Recovery also backtracks from the latest user request to its complete tool-chain boundary.
- `packages/coding-agent/src/core/extensions/builtin/compaction/index.ts` now passes fallback diagnostics into a bounded rejection message containing the effective window, reserve, budget, candidate, and unsafe message location, with recovery guidance.
- Fresh blocking compaction and unchanged failed warm snapshots now use the same required fallback as manual/core compaction. Stale warm failures are regenerated against a fresh snapshot; abort, generation, revision, lane, and core apply checks remain in place.

### Why

- code-yeongyu/oh-my-openagent#7952 reported a chain-valid latest turn of roughly 136k tokens that could not recover. The serialized-byte floor could charge that prose as over 540k tokens, while the production caller discarded the diagnostic that distinguished budget rejection from malformed content.
- Real CLI validation found that the separate automatic blocking route never reached deterministic recovery after a classified summary failure, so correcting only the core/manual hook left that route unprotected.

### Why an extension could not handle it

- The builtin owns candidate acceptance and cancels required compaction before another extension can correct its estimate or select a valid boundary. The repair stays inside that builtin rather than modifying session-core admission.

### Expected merge conflict zones

- `packages/coding-agent/src/core/extensions/builtin/compaction/deterministic-fallback.ts`: suffix scan, chain-valid ranges, candidate diagnostics.
- `packages/coding-agent/src/core/extensions/builtin/compaction/index.ts`: classified summarization failure handler.
- Tests: `test/suite/regressions/issue-7952-compaction-recovery.test.ts` and the existing deterministic-fallback budget/unsafe-message fixtures.

## Normalize failed and aborted assistant fragments in the fallback projection (2026-09-07)

### What changed

- New `fallback-failed-turn-normalization.ts` reuses the transport's canonical `dropFailedAssistantTurns` (the last step of `convertToLlm` in `packages/coding-agent/src/core/messages.ts`) to mark, positionally, the messages a provider request never receives: assistant turns that stopped with `error` or `aborted`, plus the tool results orphaned by that drop.
- `deterministic-fallback.ts` applies that mask to its own candidate projection before structural acceptance runs, so a failed fragment's dangling `toolCall` block is no longer counted as an unpaired or incomplete call and its bytes are no longer charged against the retained budget. The mask is local to the projection; raw session history and the emitted `CompactionResult` boundary are unchanged.
- Existing acceptance is untouched for everything else: valid call/result pairs, rejection of an incomplete ACTIVE call (`stopReason` `toolUse`/`stop` whose result is genuinely pending), malformed image and signature rejection, duplicate or reversed chains, and the effective-reserve budget all keep their behavior and diagnostics.

### Why

- code-yeongyu/oh-my-openagent#7921 case 7: after a provider error or abort, the retained suffix carries assistant fragments whose `toolCall` blocks never got a result. Structural acceptance treated those as cut atomic chains and rejected every candidate, so the deterministic fallback returned `undefined` and the session stayed wedged above its threshold - even though the transport already drops exactly those turns before the next request, meaning the rejected candidate would have been valid on the wire.

### Why an extension could not handle it

- Required-compaction fallback admission is this builtin's private recovery contract. An external extension observes only the final cancel reason and cannot re-admit a candidate this handler has already refused.

### Expected merge conflict zones

- LOW: the projection scan head in `deterministic-fallback.ts` (the mask lookup inside the reverse suffix loop).
- LOW: `fallback-failed-turn-normalization.ts` is fork-owned and new.
- Tests: `test/compaction/required-compaction-deterministic-fallback.test.ts`.

## Count retained image tokens separately from serialized payload bytes (2026-09-07)

### What changed

- `deterministic-fallback.ts` replaces only the escaped `data` bytes of validated top-level tool-result image blocks with their existing `estimateTokens` image cost.
- The conservative serialized-byte floor still includes all text, JSON delimiters, image metadata, tool arguments, and unrelated `data` fields. Image costs remain additive when that text floor dominates the ordinary estimator.
- Bounded-value checks, malformed-content rejection, atomic tool-chain validation, effective reserve scaling, and transport byte budgets are unchanged.

### Why

- Issue #1455: a valid 512x512 PNG costs 1,200 estimated image tokens but its Base64 payload exceeds 1.3 million bytes. Charging those bytes against the token window rejected the prepared suffix after summarization failed, even after #1412 allowed valid image blocks.

### Why an extension could not handle it

- Required-compaction fallback admission is owned by this builtin. A later extension cannot correct its rejection without bypassing normal recovery.

### Expected merge conflict zones

- LOW: retained-message sizing in `deterministic-fallback.ts`.
- Tests: `test/suite/regressions/issue-1455-*`.

## Allow explicit manual compaction on SDK-owned automatic lanes (2026-09-07)

### What changed

- `lane-policy.ts` exposes one reason-aware `ownsCompaction` predicate: manual requests are senpi-owned for recovery even on SDK-native lanes; automatic threshold, overflow, pre-prompt, and speculative routes remain SDK-owned. The predicate is used for the before-compact admission and failure-accounting sites; the message-end degradation site is automatic-only and remains unchanged.
- Failed manual compactions are recorded by the circuit breaker, including on SDK-native lanes; manual requests no longer bypass the breaker.
- Concurrent SDK/native and senpi work is protected by the existing speculative generation and message-revision checks before generated results are applied.

### Why

- A rejected downsizing leaves the larger model selected so the user can compact first. Cancelling explicit `/compact` with `external-owner` blocked that recovery; manual requests must reach the existing summary generation and persistence path without weakening model admission.

### Why an extension could not handle it

- The cancellation is owned by this builtin hook. Another extension cannot safely undo its rejection or replace the coordinated compaction lifecycle.

### Expected merge conflict zones

- LOW: `packages/coding-agent/src/core/extensions/builtin/compaction/index.ts` around the SDK-native lane guard in `session_before_compact`.

## Omit speculation lead from resumed-session admission (2026-09-03)

### What changed

- `projectModelUsabilityBudget` accepts `includeSpeculationLead` (default true) and `admission`
  (`start` | `resume` | `switch`). Resume projections report `speculationLeadTokens: 0` when the
  lead is omitted, so the error breakdown matches the charged budget.
- `createAgentSession` resume admission passes `includeSpeculationLead: false` and
  `admission: "resume"`. Fresh startup and live model switches keep charging the lead.
- `ModelUsabilityBudgetError` uses "cannot resume" for restored transcripts instead of the
  switch copy that told the user to compact a session that never started.

### Why

- Speculative compaction is enabled by default and starts on `before_agent_start` / idle warmup.
  Startup admission ran *before* that hook and charged the speculation lead against the full
  uncompacted transcript, so a session already in the speculative band could not open and
  auto-compaction never ran. Live miss: 828k restored / 1.05M window / 32,768 lead / 28,351
  shortfall (`#1339`, `#1340`).
- Model switch on a live session can still charge the lead: the user can compact first.

### Why an extension could not handle it

- `createAgentSession` throws `ModelUsabilityBudgetError` before the compaction extension is
  wired; no extension hook can intercept that constructor-time reject.

### Expected merge conflict zones

- `model-usability-budget.ts` projection + error copy; `sdk.ts` startup `assertModelUsable` call;
  `agent-session.ts` `assertModelUsable` options; `test/suite/model-usability-budget.test.ts`.

## Recover classified manual compaction failures deterministically (2026-09-02)

### What changed

- Manual `/compact` requests now use the existing deterministic, no-LLM recovery when summarization fails with a classified failure (`summarization-timeout`, `upstream-stream-truncated`, `summarization-overflow-exhausted`, or `summarization-empty-summary`).
- The recovery preserves the existing `required-compaction-recovery` diagnostic and failure kind; unclassified failures remain fail-closed.

### Why

A manual compaction is an explicit request to reduce context immediately. Failing closed on a classified summarizer failure could leave the session above its compaction threshold and eventually trip the compaction breaker, despite a safe local recovery already being available.

### Why an extension could not handle it

The fallback decision is made inside the builtin `session_before_compact` core route, where the summarizer failure classification, compaction preparation boundary, and breaker bookkeeping are coordinated. An external extension cannot safely admit this recovery after the builtin route throws.

### Expected merge conflict zones

- LOW: `extension-wiring.ts` required-compaction reason predicate.
- LOW: compaction route tests and changelog entries.

## Emergency-prune counter emitted at its one true site (2026-09-01)

### What changed

The `emergency_prune` debug event previously fired in `index.ts` on the proactive
speculative-start branch, so the counter recorded speculation starts, not prunes,
and incident analysis (the 2026-08-30 session-death shape) read a corrupted value.
That mislabeled emission is removed (the speculative start already logs
`speculative_started` itself), and `buildCompactionContext` now emits the real
`emergency_prune` exactly when `hardLimitEmergencyPrune` engaged - new array or
`needsAggressiveCompaction` - through a `logEmergencyPrune` callback passed from
the context handler. The thrash harness pins the shipped output-adjusted basis at
the production context callsite with a band payload (image blocks, which bypass the
text-part admission cap): the assertion fails when the callsite reverts to the full
window.
## Recover compaction from a summarizer tool-call hijack (2026-08-31)

### What changed

- `speculative.ts` `runExtensionCompaction` spends exactly one retry when a summarization response ends `stopReason: toolUse` with zero text blocks and the request had offered tools: the same request is resent with `toolChoice: "none"` (`speculative-summary.ts` gains a `forbidToolCalls` option). The tools param stays in the retried request because Anthropic rejects histories containing tool_use blocks when tools are absent, and the unchanged shape keeps the anti-distillation and cache posture of the first attempt.
- `deterministic-fallback.ts` adds the `summarization-empty-summary` failure kind: `classifyRequiredCompactionFallbackFailure` routes `SummaryGenerationError` kind `empty-summary` (never kind `auth`) into the required-compaction deterministic fallback, so `threshold`/`overflow` routes reduce context without another provider request instead of wedging.

### Why

- Incident 2026-08-31 (openai-codex gpt-5.6-sol, high reasoning): the summarizer hijacked the forwarded agent tools and answered with a bare tool call. The resulting empty-summary error was neither retried (`isRetryableSummaryAttempt` rejects `SummaryGenerationError`) nor classified for the deterministic fallback, so the session wedged on `Compaction rejected: summarization response contained no text (stopReason: toolUse)` followed by `Context remains above the compaction threshold because compaction did not complete` on every subsequent turn.
- A request that forbids tool calling cannot stop on `toolUse`, so the single forbidden retry deterministically converts a hijack into a summary; the fallback classification guarantees the required route cannot wedge on this class even when the retry also produces no text.

### Why an extension could not handle it

- The retry lives inside this builtin's own summarization loop and shares its overflow shrink/abort budgets, and the fallback classification is this builtin's private recovery contract; an external extension can neither observe the per-attempt stop reason nor participate in required-compaction admission.

### Expected merge conflict zones

- LOW: `speculative.ts` around the summarization while-loop and the empty-summary throw.
- LOW: `speculative-summary.ts` `generateSummaryMessage` options and stream options.
- LOW: `deterministic-fallback.ts` failure-kind union and classifier.

## Deliver retry-safe ephemeral budget reminders (2026-08-30)

### What changed

- `before_agent_start` now arms a one-user-turn reminder lease keyed to the accepted-compaction epoch instead of returning a custom reminder message or consuming an undelivered generation.
- The context projection prepends the leased reminder to the real user message without persisting or adding a turn. Repeated provider projections reuse that shape, so retry/model fallback sees one reminder while the next user turn, disablement, or accepted compaction clears the lease.
- Restoration custom messages remain separate and unchanged.

### Why

- Ordinary turns had no restoration payload for the reminder to ride on, so the previous state advanced without delivering anything. Returning a standalone custom message fixed delivery but suppressed model fallback. A context-only lease reaches every attempt of the same logical turn without entering session history or changing retry dispatch.

### Why an extension could not handle it

- The lease coordinates this builtin's private compaction epoch, reminder policy, restoration payload, and context transform. Another extension cannot safely observe or mutate that state.

### Expected merge conflict zones

- MEDIUM: `index.ts` around accepted `session_compact`, `before_agent_start`, and `context` handlers.
- LOW: `token-budget-reminder.ts`, `orchestration.ts`, and `context-pipeline.ts` around reminder state/projection.

## Preserve structured tool-result content during admission (2026-08-30)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/orchestration.ts` now projects oversized text
  blocks in place while preserving every image/non-text block and the original mixed-content ordering.
- The real OpenAI replay pipeline is characterized with an oversized checkpoint-owned tool result: the extension
  runner's enumerable session-entry identity survives admission and authorizes native replay without extra identity
  copying in production.

### Why

- Replacing an admitted mixed tool result with one synthesized text block silently discarded images. The separate
  replay-loss report was incorrect because the extension runner materializes session-entry identity as an enumerable
  request-local property before context handlers run, and the existing message spread retains it.

### Why an extension could not handle it

- Admission is the builtin compaction extension's first context transform; later extensions cannot recover structured
  blocks that this handler has already removed.

### Expected merge conflict zones

- LOW: the tool-result content mapping in `orchestration.ts`.

## Deterministic diskless tool admission (2026-08-30)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/tool-admission.ts` now replaces oversized tool
  results with a deterministic in-memory head/tail projection instead of synchronously writing full results to
  random spill files. Projection keeps shrinking until its estimated text is at or below the configured admission
  cap, and visible marker text is never interpreted as trusted state.
- `packages/coding-agent/src/core/extensions/builtin/compaction/orchestration.ts` no longer allocates a shared
  temporary spill directory or bypasses admission when tool output contains a marker-shaped line.

### Why

- Context projections are rebuilt from persisted original messages on every provider request. Random spill names
  therefore caused unbounded duplicate files with umask-dependent permissions, while synchronous filesystem
  failures could abort this context handler and skip downstream compaction transforms. A forgeable marker also
  allowed oversized output to bypass the cap.

### Why an extension could not handle it

- This is the builtin compaction extension's context-admission boundary itself. An external extension cannot make
  an earlier builtin handler deterministic or recover downstream transforms after that handler throws.

### Expected merge conflict zones

- LOW: the admission call in `orchestration.ts` and the projection format and cap loop in `tool-admission.ts`.
# Builtin compaction extension changes

## Preserve replay-safe Gemini signed state in deterministic fallback recovery (2026-08-18)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/retained-message-safety.ts`: Replaced blanket rejection of `thoughtSignature`, `thinkingSignature`, and `textSignature` with format-aware validation (`isValidProviderSignature`). Allowed valid base64 signatures on assistant blocks while continuing to fail closed on malformed values.
- `packages/coding-agent/src/core/extensions/builtin/compaction/deterministic-fallback.ts`: Added `hasValidToolChains` validation to guarantee retained tool results are never orphaned from their preceding tool calls. Implemented backward boundary search to find earlier safe cut points when the initial cut point would fragment an atomic tool chain. Added structured diagnostic reasons (`DeterministicFallbackRejectionReason`) and telemetry fields for rejection observability without logging secret/signature payloads.

### Why

- During required compaction recovery under Gemini 3+, legitimate assistant turns often contain `thoughtSignature` on tool calls with empty text, or signed thinking/text blocks without visible text. Unconditionally rejecting these valid provider states prevented deterministic fallback recovery from succeeding on valid sessions, causing hard failure.

### Why an extension could not handle it

- The deterministic fallback recovery path and its message-safety validation are internal sub-policies of the builtin compaction extension (`retained-message-safety.ts` and `deterministic-fallback.ts`).

### Expected merge conflict zones

- `packages/coding-agent/src/core/extensions/builtin/compaction/retained-message-safety.ts`
- `packages/coding-agent/src/core/extensions/builtin/compaction/deterministic-fallback.ts`

## Align idle warm lifecycle with compaction lane ownership (2026-08-30)

### What changed

- `index.ts` enrolls newly started sub-threshold idle warm jobs in the same bounded transient-failure retry lifecycle as above-threshold idle jobs. Retry admission now re-checks the warm-generation floor instead of requiring the apply threshold; the idle apply still requires a fresh above-threshold decision.
- Sub-threshold local warming is skipped for OpenAI remote-compaction-capable models. Above-threshold idle generation and apply remain local, and the existing remote-first blocking route still falls back to local generation when remote compaction is unavailable.
- `idle-retry.ts` names its retry gate for warm eligibility rather than threshold eligibility.

### Why

- The half-window idle path started a speculative job without arming its retry watcher. One transient failure therefore left a failed job for later threshold admission to inherit, even though the established idle lifecycle had bounded retries for the same failure class.
- A completed sub-threshold local summary cannot be consumed by OpenAI remote compaction. Successful remote threshold admission aborted that already-paid local work, so warming it had cost without a viable owner.

### Why an extension could not handle it

- Speculative job ownership, idle retry registration, and remote/local route ordering are private state inside this builtin. Another extension cannot attach lifecycle watchers or transfer a warm job between these routes.

### Expected merge conflict zones

- MEDIUM: `index.ts` around `armIdleWarmupRetry` and the `agent_end` warm-action branch.
- LOW: `idle-retry.ts` retry decision naming.

## Model usability budget admission (2026-08-30)

### What changed

- `model-usability-budget.ts` projects one typed minimum context budget from the assembled system
  prompt, active tool schemas, model output reserve, effective compaction reserve, speculation lead,
  a data table of model-family safety margins, and (for a downswitch) the current live context.
- `agent-session.ts` rejects an unusable model during direct or favorite-cycle selection before any
  model, history, or default mutation; `sdk.ts` applies the fixed-budget check after session setup has
  assembled the runtime prompt and active tools. A live-context rejection carries compact, revalidate,
  and retry guidance, while a successful explicit compaction lets the caller retry the same switch.
- Disabling compaction removes both its reserve and speculation lead from the projection, while
  disabling speculation removes only the lead. Reserve-scaling opt-out continues to use the exact
  configured reserve.

### Why

- Small-context models could have a speculation lead at or beyond their compaction threshold and
  enter permanent compaction before the prompt and tool surface left any room for useful work.
  A measured rejection explains the exact shortfall instead of silently degrading.
- A statically usable target could still be too small for a transcript accumulated on a larger model;
  committing that downswitch deferred the failure until the next provider request. The live projection
  now refuses that invalid state and makes compaction an explicit, revalidated recovery step.

### Why an extension could not handle it

- Initial session creation and model mutation must reject before a provider request is admitted;
  an extension cannot atomically guard every core model-selection and runtime-creation path.

### Expected merge conflict zones

- LOW: the projection imports shared compaction geometry and output-reserve helpers; keep those
  dependencies aligned if either helper moves.

## Apply idle warm compaction during the idle gap (2026-08-26)

### What changed

- `index.ts` adds an idle-apply watcher (`armIdleApply`) on the speculative job started by the
  `agent_end` idle trigger (and by the idle warm-up retry timer). When generation completes while
  the session is still idle and over threshold, the summary is applied immediately through the
  shared `applyGeneratedCompaction` guards instead of being held warm until the next
  `before_agent_start`. A new `sessionIdleSinceAgentEnd` flag fences the watcher; it is cleared by
  `before_agent_start` and `session_shutdown`. Stale or refused applies keep the warm hold, so the
  next prompt consumes the job exactly as before.
- `log.ts` adds the `idle_applied` debug event.
- `test/compaction/idle-compaction.test.ts` updates the two idle warm-up tests to the new contract:
  one apply at idle, never replayed on the following prompt.

### Why

- Holding the warm summary until the next submit made the user watch their own prompt wait behind
  a compaction they could not see coming; the [compaction] block rendered at submit time even
  though generation had finished minutes earlier. Applying during the idle gap renders the block
  first and lets the next message stack below it.

### Why an extension could not handle it

- The speculative job registry, idle retry timer, and apply admission are private policy inside
  this builtin; external extensions cannot observe or consume the warm job.

### Expected merge conflict zones

- MEDIUM: `index.ts` `agent_end` / `before_agent_start` handlers during upstream syncs.

## Bound todo snapshots and keep successful compaction admission open (2026-08-25)

### What changed

- `todo-bridge.ts` now snapshots only the latest todo phases from the active branch instead of
  persisting every historical `senpi.todo-state` session envelope. Restore checks use the same
  branch-local current state, and legacy snapshots containing raw custom entries are normalized
  to their latest todo payload before any restore message is emitted.
- `per-turn-cap.ts` retains successful-compaction counters as telemetry but no longer rejects a
  long-lived session after ten accepted compactions. The independent circuit breaker remains
  responsible for repeated failed or ineffective attempts.

### Why

- Repeated snapshots recursively retained the full todo-state history, growing from kilobytes to
  megabytes and immediately refilling context after compaction.
- The absolute success cap then permanently rejected threshold, overflow, manual, and pre-prompt
  compaction routes after ten effective compactions, leaving no in-session recovery path.

### Why an extension could not handle it

- Snapshot capture/restore and admission accounting are private policy inside this builtin.
  External extensions cannot replace the persisted metadata payload or override this builtin's
  pre-compaction rejection decision.

### Expected merge conflict zones

- LOW: `todo-bridge.ts` around snapshot parsing, current-state capture, and restore suppression.
- LOW: `per-turn-cap.ts` around the former absolute-cap exports and admission predicate.

## Skip Cursor compaction while the session is not idle (2026-08-19)

Blocking and generated apply refuse `cursor` / `cursor-cli-oauth` when `!ctx.isIdle()`. Mid-run Cursor compact poisons `conversationId`. Idle `agent_end` / `pre_prompt` still compact.

Conflict zone: `applyBlockingCompaction`, `applyGeneratedCompaction`.

## Stand down silently when a compaction request is aborted (2026-08-16)

### What changed

- The `session_before_compact` handler returns immediately when `event.signal` is already aborted,
  before touching warm-job ownership, and converts an abort-driven throw from
  `runOpenAiRemoteCompaction` into a silent stand-down (`return undefined`) instead of letting the
  raw `Request was aborted` escape through `ExtensionRunner.emit` as a stack-bearing extension
  error ([#886](https://github.com/code-yeongyu/senpi/issues/886)).
- `applyBlockingCompaction`'s catch treats an aborted feedback signal as a cancellation: it ends
  feedback with `aborted: true` and no `errorMessage`, records no circuit-breaker failure, and
  returns `{ applied: false, reason: "rejected" }` instead of painting
  `Compaction failed: Request was aborted` and rethrowing out of `before_agent_start`. This
  matches the faux-route contract already pinned by
  `blocking-compaction-review-hardening.test.ts` ("degrades silently with no error message").

### Why

- Compaction claims are last-writer-wins in core (`_claimCompactionController`), so a resumed
  session where a queued extension message races the user's prompt routinely aborts the loser's
  in-flight remote compaction. The remote route deliberately rethrows on abort
  (`openai-remote.ts` abort guard, `openai-remote-timeout.ts` entry guard); without handler-level
  containment every such race rendered `Extension "<builtin:compaction>" error: Request was
  aborted` with a full async stack.
- The stand-down must NOT use the `{cancel: true}` path: a cancel emits `session_compact` with
  `accepted: false`, which records a circuit-breaker failure — aborts are not failures.
- CONTRACT CHANGE: an aborted-at-entry request previously returned `{cancel: true}` without a
  reason (pinned by `before-compact-error-surfacing.test.ts` and
  `required-compaction-deterministic-fallback.test.ts`, both updated). The rendering is
  unchanged — core's aborted classification still shows the plain "Compaction cancelled" — but
  the abort no longer debits the circuit breaker through the rejected-compaction path.

### Why an extension could not handle it

- The defect is inside this builtin's own handlers; no core change is involved in this half of
  the fix (the admission-side half lives in `core/agent-session.ts`, see `src/core/changes.md`).

### Expected merge conflict zones

- `index.ts` `session_before_compact` handler entry and the core-route `runOpenAiRemoteCompaction`
  call site; `applyBlockingCompaction`'s catch block.

## Survive provider body-size rejections and strict turn alternation in summarization requests (2026-08-16)

### What changed

- Gateway HTTP 413 body-size rejections ("Request body too large", "Request Entity Too Large")
  now flow into the existing overflow shrink-retry: the summarization input halves across
  attempts and exhaustion throws the classifiable `SummarizationOverflowExhaustedError`, so
  threshold/overflow compactions degrade through the deterministic fallback instead of wedging
  the session on `Compaction rejected: compaction generator failed: 413 ...`
  ([#884](https://github.com/code-yeongyu/senpi/issues/884)).
- New `summarization-turn-order.ts` normalizes the final summarization message list at the
  `generateSummaryMessage` seam (after `convertToLlm` + pair repair, where roles are final):
  adjacent assistant messages merge, and content before the first user message is dropped.
  Gemini's 400 `function call turn must come immediately after a user turn` fired twice in the
  incident because sessions carry adjacent assistants (split turns, retries) and budget pruning
  can drop the leading user message.
- `overflow-retry.ts` request sizing now adds a CJK density correction (weight 3, mirroring the
  base64-run weighting) to the chars/4 estimate: Korean text tokenizes near 1 token per 1.5
  characters, and the 4.00 chars/token estimate let Korean-heavy sessions send first attempts
  far over provider size limits. The correction rides `estimateTotalTokens`, so it also reaches
  `hardLimitEmergencyPrune` and the `/btw` side-query bound — both prune Korean-heavy sessions
  slightly earlier, which is the same undercount corrected in the safe direction.

### Why

- A live session hit all three defects in one compaction: two gateway 413 shapes never reached
  the shrink path (unclassified), gemini-3.7-flash-high rejected the request's turn order twice,
  and the final model stalled the 120s wall-clock on the oversized input. Every fallback model
  retried the same payload and failed identically, permanently wedging the session.

### Why an extension could not handle it

- The shrink-retry classification, the request message construction, and the input sizing all
  live inside this builtin's summarization pipeline; an external extension observes only the
  final cancel reason.

### Expected merge conflict zones

- LOW: `speculative.ts` at the `requestContext` construction (one wrapped call site);
  `overflow-retry.ts` estimator internals. New module `summarization-turn-order.ts` is
  fork-only with no upstream counterpart.

## Surface the concrete reason a compaction did not apply (2026-08-14)

### What changed

- `endCompactionFeedback` now threads the remote stage's fallback reason (captured from the `remote_fallback` event) and the terminal local reason (`unavailable` / `stale`) into `ctx.endCompaction`'s `errorMessage`, so the decision log and TUI show e.g. `Compaction did not apply: remote-compaction-timeout; local fallback unavailable` instead of the bare generic string.
- An aborted compaction still renders `Compaction cancelled` downstream and carries no failure message.

### Why

- Both the remote-timeout path and the `unavailable`/`stale` fallback collapsed into the generic `Compaction did not apply`, so the actual cause was not diagnosable after the fact. The remote reason was previously emitted only on an event bus with no subscriber.

### Why an extension could not handle it

- The reason is produced inside this builtin's blocking route; an external extension cannot observe the remote stage's fallback event or the feedback call site.

### Expected merge conflict zones

- LOW: `index.ts` `endCompactionFeedback` and the remote-capture emit in `applyBlockingCompaction`; LOW in the compaction tests that pinned silent degradation.

## Report provider-owned compaction as delegated (2026-08-14)

### What changed

- The SDK-native lane's `session_before_compact` cancellation now carries the structured `external-owner` rejection
  cause while preserving its existing human-readable reason.
- The lane-policy documentation now describes the structured ownership signal instead of the former generic
  extension cancellation.

### Why

- Core admission must distinguish a provider lane that will compact inside the admitted query from an ordinary
  extension refusal. Treating both as `cancelled-by-extension` made over-threshold SDK-native sessions fail with
  `RequiredCompactionError` before the provider could run.

### Why an extension could not do this

- The builtin compaction extension owns the lane cancellation verdict and is the only layer that can identify this
  cancellation as provider ownership before core records the lifecycle failure.

### Expected merge-conflict zones

- LOW: `index.ts`, in the SDK-native lane branch of `session_before_compact`.
- LOW: `lane-policy.ts`, around `SDK_NATIVE_LANE_REJECTION_REASON` documentation.

## Stand the idle warm-up watcher down on a retired generation (2026-08-13)

### What changed

- `index.ts` gained `isContextRetired(ctx)`, and `armIdleWarmupRetry` now consults it in BOTH continuations that
  outlive the runner generation that armed them: the `job.failure` continuation and the armed retry `setTimeout`.
- `index.ts` registers a `session_shutdown` handler that cancels the pending warm-up timer, resets the attempt
  counter, and aborts the in-flight speculative job.

### Why

- `AgentSession.reload()` retires the old extension generation (`oldExtensionRunner.invalidate("stale extension
  generation after reload")`), after which every `ExtensionContext` getter throws. The warm-up watcher outlived that
  invalidation and read the retired context anyway, and neither call site had a caller left to receive the throw:
  the failure continuation is spawned with `void` (an unhandled rejection) and the timer callback throws straight
  into the timer queue. Interactive mode promotes that to `uncaughtCrash`, so a reload landing inside the warm-up
  retry window killed the CLI with:

  ```
  pi exiting due to uncaughtException:
  Error: stale extension generation after reload
      at ExtensionRunner.assertActive (core/extensions/runner.js)
      at Object.getContextUsage (core/extensions/runner.js)
      at core/extensions/builtin/compaction/index.js
  ```

- `session_shutdown` fires on the reload path BEFORE the invalidation, so tearing the watcher down there is the
  deterministic fix; `isContextRetired` remains the backstop for any path that retires a generation without
  emitting the event.
- The probe reads a getter inside `try`/`catch` because `ExtensionContext` deliberately exposes no liveness flag.
  Adding one is a public-API change that this crash does not justify.

### Why an extension could not do this

- This is the builtin extension's own private warm-up watcher. No external extension can observe, cancel, or guard
  another extension's armed timer or in-flight summarization continuation.

### Expected merge-conflict zones

- MEDIUM: `index.ts` `armIdleWarmupRetry` (both guard sites) — upstream has no such watcher, so a sync that
  rewrites this function will drop the guards.
- LOW: the trailing `session_shutdown` handler at the end of the extension factory.

## 2026-08-13 - Let the core route claim the idle warm summary

### What changed

- `session_before_compact` now attempts `claimWarmSummaryForCoreRoute()` BEFORE invalidating, and
  returns the warm result as its `compaction` when the claim holds. The claim detaches the job
  synchronously (before any `await`) so exactly one route can own it, and deliberately does NOT abort
  its controller - aborting is what threw the already-paid summarization away.
- A claim requires: no custom instructions (manual compaction keeps its own wording), a speculative
  origin, the same model identity, a valid `WarmAnchorSnapshot` against the event branch, and a
  boundary equal to the core preparation's `firstKeptEntryId`. Anything else falls through to the
  existing fresh generation, unchanged.
- The claimed job's generation is logged as `warm_consumed` with `route: "core-route"`.

### Why

On a new prompt the ordering is deterministic, not a race: `_enforceCompactionBeforeProvider` runs
before `emitBeforeAgentStart`, so the CORE route always reaches compaction first. Its handler called
`invalidateSpeculativeCompaction()` as its first statement, so the idle warm-up - whose entire purpose
is to keep summarization off the user's critical path - was destroyed and re-billed exactly when it
was needed. PR #853 fixed the extension route only; this closes the other half.

### Why an extension could not do it

The warm job lives in this extension, but the route that discarded it is the core-driven
`session_before_compact` emission; the fix has to happen inside that handler.

### Expected merge-conflict zones

- `index.ts` `session_before_compact` handler head and the block preceding core-route snapshot creation.

## 2026-08-13 - Anchor warm summaries to the summarized prefix

### What changed

- `applyGeneratedCompaction` no longer discards a warm summary on message-revision
  inequality alone. When the revision moved, it builds a warm-anchor snapshot from
  `preparation.firstKeptEntryId` (`core/compaction/warm-anchor.ts`) and applies the warm
  result while the summarized prefix is unchanged.
- That path passes `expectedWarmAnchor` instead of `expectedRevision`, and the core
  compare-and-apply gate re-validates it with the SAME shared validator before mutating the
  transcript, so the two gates cannot drift apart.
- The compaction boundary is compared by entry ID, never by array position. Compaction records
  are appended after the entries they summarize, so a valid next-generation anchor routinely
  precedes the boundary it updates, and sibling branches can hold different boundaries at the
  same index. A positional rule silently rejected every warm summary in an already-compacted
  session while still admitting a cross-branch boundary.

### Why

The idle warm-up exists to move summarization off the user's critical path, but
`_messageRevision` increments on every appended message. A session parked in a cache-warm
wait appends wait notices, monitor state, and finally the user's own prompt, so the warm
summary was guaranteed stale exactly when the blocking route needed it. Field logs showed
415 warm-ups started, 36 consumed and only 10 applied; the rest paid a second full
summarization for work already done. A summary describes the entries before its cut, so
appends after the anchor cannot invalidate it - only a rewrite of the summarized prefix can.

### Why an extension could not do it

The compare-and-apply admission gate lives in `core/agent-session.ts`; admitting a warm
summary under a content anchor requires that core option and its revalidation.

### Expected merge-conflict zones

- `speculative.ts` `applyGeneratedCompaction` and the `applyCompaction` context signature.
- `core/agent-session.ts` `applyCompaction` guard block.

## 2026-08-13 - Preserve auth-resolved local compaction endpoints

### What changed

- Local speculative and blocking compaction overlay the snapshot model with the
  base URL returned by `ModelRegistry.getApiKeyAndHeaders()` before dispatching
  summarization.

### Why

- OAuth providers such as GitHub Copilot derive account-specific enterprise
  endpoints from credentials; using the catalog model silently fell back to the
  individual endpoint.

### Why an extension could not handle it

- The builtin compaction extension owns this alternate summarization path.

### Expected merge-conflict zones

- MEDIUM: `speculative.ts`, around auth resolution and summary request snapshot
  construction.

## 2026-08-13 - Make retry-policy tests deterministic

### What changed

- Blocking compaction retry tests now advance fake time through the production
  1s/2s/4s backoff instead of waiting on wall-clock timers.

### Why

- The full retry budget is seven seconds, longer than Vitest's five-second test
  timeout. Real-time waits made the merged tests fail deterministically despite
  correct retry behavior.

### Why an extension could not handle it

- This is test-harness coverage for the builtin extension's retry policy; no
  shipped runtime behavior changed.

### Expected merge-conflict zones

- LOW: blocking compaction retry-policy tests.

## 2026-08-13 - Preserve nullable provider-header overrides

### What changed

- Speculative and OpenAI remote compaction auth contracts now accept `ProviderHeaders`, preserving `null`
  deletion markers through registry and provider-request transforms.
- Concrete compact-endpoint and WebSocket request construction remains the boundary that materializes final
  wire headers.

### Why

- Upstream widened provider headers so a later layer can explicitly remove an inherited header. String-only
  structural types introduced during merge resolution either failed compilation or silently discarded those
  deletion markers before the canonical request boundary.

### Why an extension could not handle it

- These types bridge the builtin compaction route directly to the model registry and stream runtime. An external
  extension cannot recover a deleted marker after this private structural boundary has narrowed it away.

### Expected merge-conflict zones

- MEDIUM: `speculative.ts`, `openai-remote.ts`, and `openai-remote-responses-v2.ts` auth option shapes.

## Retry transient blocking summarization failures (2026-08-12)

### What changed

- `speculative.ts` now runs the summarization request inside `retryTransientCall` from `@earendil-works/pi-ai`, with
  the budget in the new `summarization-retry.ts` (3 retries, 1s base delay, 60s total wall-clock bound).
- The provider `error` stop is raised INSIDE the retried producer, so a transient failure spends the retry budget.
  Overflow shrinking and abort handling stay in the surrounding loop and are never answered by replaying a request.
- Retry is limited to `core-route` and `blocking` snapshot origins. The speculative warm-up keeps `idle-retry.ts`,
  whose idle/breaker/threshold guards are re-evaluated between attempts against live session state, and a failed warm
  job stays inheritable so the next blocking route degrades on it instead of paying for a second request.
- `isRetryableSummaryAttempt()` refuses every class that has a deterministic zero-LLM recovery: watchdog timeouts,
  `upstream-stream-truncated`, and overflow exhaustion are rebuilt for free by the required-compaction fallback. Those
  classes are mirrored from `classifyRequiredCompactionFallbackFailure` rather than imported, because
  `deterministic-fallback.ts` imports this module.
- Exhaustion is unchanged externally: one `compaction_end` carrying the verbatim upstream message and exactly one
  circuit-breaker failure, not one per attempt.

### Why

- The core `compact()` route already retries summarization through `completeSummarization` with
  `SettingsManager.getRetrySettings()`, but the extension route had no retry at all. A real session on 2026-08-12 hit
  an upstream Cloudflare Worker OOM (`500 Worker exceeded memory limit.`, 28ms round trip, 471,441 tokens) and the
  route reported `willRetry:false` on attempt one, even though `isTransientSummarizationFailure` already classified
  that message as transient.
- The wall-clock bound exists because one attempt may hold the session for
  `DEFAULT_SUMMARIZATION_MAX_DURATION_MS` (120s); replaying a slow failure would stack deadlines, which is the freeze
  the budget and the speculative-handoff degrade path exist to prevent.

### Why an extension could not do this

- This is the builtin extension's private summarization request path. `ExtensionContext` exposes no retry-policy
  accessor, and no external extension can wrap another extension's in-flight summary generation.

### Expected merge-conflict zones

- MEDIUM: `speculative.ts` inside `runExtensionCompaction`'s request loop and its import block.
- LOW: `summarization-retry.ts` is new and fork-owned.
- LOW: blocking-route tests that express attempts against `MAX_SUMMARIZATION_ATTEMPT_RETRIES`.

## Regenerate after a warm summary goes stale (2026-08-09)

### What changed

- `applyBlockingCompaction()` now discards a stale warmed speculative result and falls through to fresh core-route summary generation while retaining the active compaction feedback signal.
- Applied warm results remain terminal, rejected results retain their existing feedback restart, and the `speculative_stale` debug event remains unchanged.
- The separate OpenAI remote blocking generation-race branch is intentionally unchanged: that path owns and advances its generation directly, while this fix targets idle/speculative warm-summary consumption after an external message-revision bump.

### Why

- Idle warm-up snapshots pin the current message revision. A hidden extension message, bash update, model reselection, tool-set change, or other idle revision bump can make the completed warm summary stale before the next threshold-triggered blocking compaction.
- Treating that stale result as terminal ended feedback as "Compaction did not apply" without reducing context, so repeated warm/stale cycles let the context keep growing. A blocking route is running because the current session requires compaction and must regenerate against current state.

### Why an extension could not do this

- This is the builtin compaction extension's private warm-job consumption and feedback lifecycle; an external extension cannot replace its in-flight speculative job or continue its blocking route.

### Expected merge-conflict zones

- `index.ts` inside `applyBlockingCompaction()` around pending speculative-job result handling.
- `test/compaction/stale-warm-blocking-repro.test.ts` is focused regression coverage for this path.

## Remove the fatal per-turn compaction soft cap (2026-08-05)

### What changed

- `per-turn-cap.ts` no longer exports `softCap`/`isOverSoftCap`; `shouldRejectByCap()` takes only the
  state and rejects solely on the absolute session cap (`hardCap = 10` accepted compactions).
- The manual/extension bypass options were removed together with the soft cap: below the absolute cap
  there is nothing left to bypass, and the absolute cap already bound every route since 2026-08-03.
- The `session_before_compact` cap rejection keeps the historical `rejectionCause: "per-turn-cap"`
  identifier for extension-API stability but now reports `absolute compaction cap reached for this
  session` and logs `acceptedAbsolute` instead of the per-turn counter.
- Turn-end zero-yield recovery is admitted again after ineffective attempts (bounded by the absolute cap
  and the circuit breaker) instead of being starved by the combined per-turn counter.
- `acceptedThisTurn`/`ineffectiveAttemptsThisTurn` remain in state as per-turn observability counters and
  still reset on `turn_end`/`agent_end`.

### Why

- The soft cap counted accepted + ineffective compactions per turn and rejected required
  (overflow/blocking) compactions once it reached 3. A long tool-heavy turn that legitimately needed a
  fourth compaction had its required compaction rejected, fatally ending the turn. First reported and
  attempted in [#728](https://github.com/code-yeongyu/senpi/pull/728) by @realsigridjin; this entry lands
  the same intent with the changelog/docs/QA gates satisfied.
- Runaway protection is preserved by the absolute session cap (10) and the failure circuit breaker.

### Why an extension could not do this

- Cap admission runs inside the builtin compaction extension's own `session_before_compact` and blocking
  routes; an external extension cannot override another extension's cancel decision.

### Expected merge-conflict zones

- `per-turn-cap.ts` (whole file), `index.ts` around the `session_before_compact` cap check, and the cap
  tests under `test/compaction/`.

## Treat caller-aborted summary stream failures as cancellation (2026-08-03)

### What changed

- `runExtensionCompaction()` now converts a summary-generation rejection to the existing
  `undefined` cancellation result when its caller signal has been aborted.
- Non-abort stream and provider failures are still rethrown unchanged.
- A focused regression test reproduces the late stream-result rejection seen after ESC and
  separately proves an ordinary stream failure remains visible.

### Why

- The compaction watchdog can stop waiting as soon as ESC aborts the caller signal, while the
  provider stream's final result rejects a moment later with
  `Assistant message stream consumption was cancelled`.
- That late rejection escaped the documented `runExtensionCompaction()` cancellation contract,
  causing the builtin extension runner to print an error and stack trace after the normal
  `Auto-compaction cancelled` notice.

### Why an extension could not do this

- This is the builtin compaction extension's own summary-stream consumption boundary. No external
  extension hook can intercept the private stream result before `runExtensionCompaction()` returns
  to the extension runner.

### Expected merge-conflict zones

- `speculative.ts` around `runExtensionCompaction()` and its call to `generateSummaryMessage()`.
- Compaction stream cancellation tests under `test/compaction/`.

## Reset the cap per provider turn and retain a safe deterministic suffix (2026-08-03)

### What changed

- `turn_end` now resets the soft compaction counters after the completed turn's degradation and
  zero-yield recovery checks. `agent_end` keeps its existing final reset, and the absolute session cap
  is checked before every manual, extension, or automatic route.
- Deterministic required recovery projects the exact post-compaction context and ignores cumulative
  assistant usage that refers to the discarded prefix.
- The fallback prefers the prepared boundary, then tries the latest meaningful persisted user boundary
  once and retains every following message in order.
- Recovery remains fail-closed for oversized suffixes, images, provider-native blocks, opaque replay
  signatures, branch summaries, malformed message envelopes or known block schemas, and empty or
  default-ignorable user boundaries.

### Why

- The previous “per-turn” counter lasted for an entire multi-tool agent run, so the fourth valid
  compaction was rejected even after three separate provider turns.
- A loaded skill is ordinary user text, but stale assistant usage could make that small suffix appear
  larger than the input cap, and the fallback had no later safe boundary to try.

### Why this cannot be expressed externally

- The behavior depends on builtin lifecycle state, canonical session reconstruction, and internal
  replay-safety metadata.

### Expected merge conflict zones

- `index.ts` `turn_end`/`agent_end` lifecycle accounting and blocking-compaction admission.
- `deterministic-fallback.ts` retained-suffix projection and metadata.
- `retained-message-safety.ts` normalized replay-envelope and content validation.

## Idle warm-up retries transient failures while the session stays idle (2026-08-03)

### What changed

- New `idle-retry.ts`: pure retry policy (`shouldRetryIdleWarmup`, `MAX_IDLE_WARMUP_RETRIES` = 2,
  `IDLE_WARMUP_RETRY_DELAY_MS` = 15s). A retry requires: transient failure, session still idle, breaker
  untripped, context still over the soft threshold, attempts under the cap.
- `index.ts` `agent_end` idle trigger arms a watcher on the warm job's `failure` promise. On a transient
  failure it schedules a delayed re-warm that invalidates the dead job and starts a fresh speculative
  snapshot (fresh message revision), then re-arms. Every path is fenced on the observed job reference,
  `ctx.isIdle()`, and a `before_agent_start` cancel, so a prompt or newer warm-up stands the watcher down.
- Retries log `idle_trigger` with `count` = attempt number.

### Why

- Since #561 the idle trigger only warms (apply is deferred to the next prompt). A transient summarization
  failure (stream stall, wall-clock budget, 429) left a dead warm job for the whole idle period, and the
  next prompt paid a full blocking summarization - or an outright failed compaction - on the user's
  critical path (2026-08-03 incident: visible "Compacting context..." stall at message time).

### Why not an extension

- This IS the builtin compaction extension.

### Merge-conflict zones

- `index.ts` around the `agent_end` idle trigger and the `before_agent_start` entry; `idle-retry.ts` is
  fork-owned.

## Compaction log actually writes; idle_trigger enters the allowlist (2026-08-03)

### What changed

- `getLogger` reads the typed `ctx.agentDir` that core now provides instead of casting for a property that
  never existed, so `logs/compaction.log` is written for the first time since the logger shipped.
- `log.ts` EVENTS allowlist gains `"idle_trigger"`; the type union already declared it, so every idle warm-up
  decision was silently dropped by the `EVENTS.has(event)` guard even with a live logger.

### Why

- The 2026-08-03 incident (session 019fc4cb, gpt-5.6-sol-fast at 63% of a 372k window) could not be diagnosed
  from logs: no compaction.log existed anywhere on the machine and the idle trigger had no logging path at all.

### Why not an extension

- This IS the builtin compaction extension; the missing context field was a core seam gap fixed via the
  public `ExtensionContext` contract (see `../../changes.md`).

### Merge-conflict zones

- LOW: `index.ts` `getLogger` definition; `log.ts` EVENTS set.

## Bounded summarization overflow retries (2026-08-03)

### What changed

- New `overflow-retry.ts`: the summarization overflow-retry policy extracted from `speculative.ts`.
  `MAX_SUMMARIZATION_OVERFLOW_RETRIES` (3), `SUMMARIZATION_OVERFLOW_TOTAL_BUDGET_MS` (240s across
  retries), `SUMMARIZATION_INPUT_BUDGET_RATIO` (0.6 of the window), `SummarizationOverflowExhaustedError`,
  `boundSummarizationInput` (pre-sizes the summarization input, prompt-token aware), and
  `shrinkSummarizationInputForOverflowRetry` (halves the estimated input per retry instead of dropping
  one history item, keeping the drop-oldest fallback when every message sits at the turn boundary).
  The old-message pruning helpers moved here unchanged.
- `speculative.ts` `runExtensionCompaction`: pre-sizes the summarization input before the first billed
  attempt and bounds the overflow-retry loop by attempt cap and cumulative wall-clock budget; exhaustion
  throws the typed error instead of looping or falling through a generic `Error`.
- `deterministic-fallback.ts` classifies the exhaustion as `summarization-overflow-exhausted`, so
  required compaction degrades to the deterministic fallback; `transient-failure.ts` treats it as a
  transient lane failure so the circuit breaker records it and the next run starts pre-sized.

### Why

- Issue #650: on openai-codex/gpt-5.6-sol a blocking compaction wedged for ~48 minutes on
  "Compacting...". The retry loop removed exactly one history item per FULL billed summarization attempt
  with no attempt cap, no cumulative budget, and no session.log evidence; the summarization input itself
  was unbudgeted (only tool results were pruned), so a session whose provider-side input exceeded the real
  window drew an overflow verdict on every completed attempt. Observed cost: ~13.5M tokens for a
  compaction that never landed; ESC was the only exit.

### Why not an extension

- This IS the builtin compaction extension; the bound belongs in the retry policy itself.

### Merge-conflict zones

- LOW: `speculative.ts` around `runExtensionCompaction`; `overflow-retry.ts` is fork-owned.

## Session-log visibility for compaction start (2026-08-03)

### What changed

- `core/agent-session.ts` `_logSessionEvent` mirrors `compaction_start` (reason only) into
  `logs/session.log`; previously only `compaction_end` was mirrored, so a wedged compaction left zero
  log evidence for its entire lifetime (issue #650).

### Merge-conflict zones

- LOW: `_logSessionEvent` early-return chain.

## Lane-policy hardening: prune stand-down, live resumeMode, boundary ledger (2026-08-01)

### What changed

- `hardLimitEmergencyPrune` now stands down when `lanePolicy.disablesSenpiCompaction(ctx)` is true, matching the
  reduction-lane gate: destructively pruning the provider context near the hard limit would break the resident
  claude-sdk-oauth session's continuity the same way the gated reduction lane would.
- `disablesSenpiCompaction` keeps the per-cwd `resumeMode` cache (the intended contract pinned by
  `lane-policy.test.ts`); a mid-session mode switch takes effect on the next cwd or session.
- SDK `compact_boundary` messages are converted into ledger entries in the lane-policy collector so native
  compactions are recorded instead of discarded.

### Why

Cubic review on PR #637: the prune path defeated the claude-sdk-oauth stand-down, and native compact_boundary
events never reached the ledger. (The cached-resumeMode concern was assessed against the pinned per-cwd contract
and left as intended.)

### Why not an extension

These are corrections to the lane-policy gate itself, not new behavior an extension could provide.

### Merge-conflict zones

- `index.ts` (prune gate), `lane-policy.ts` (resumeMode read, boundary collection).

## SDK-native lane opt-out + one-shot checkpoint directive (2026-08-01)

### What changed

- New `lane-policy.ts`: provider-scoped opt-out for the `claude-sdk-oauth` main lane. When that provider is active and
  its `resumeMode` is not the `off` escape hatch, senpi's auto-compaction and context reduction stand down: the
  `before_agent_start` triggers (hard limit, threshold, speculative), the `agent_end` idle warm-up, the `turn_end`
  degradation recovery, the `model_select` warm-up, the degradation monitor, and the `context` reduction pass all skip,
  and a requested `session_before_compact` is cancelled with the reason "the Claude Agent SDK owns compaction for this
  session". `index.ts` only gained call-site guards and `context-reduction.ts` was not touched at all: the lane verdict
  feeds its existing `shouldApplyContextReduction({ isProviderNativeCompactionPath })` gate. All net-new logic lives in
  `lane-policy.ts`.
- `lane-policy.ts` also owns the mirrored SDK compaction boundary: a `compact_boundary` system message transported as the
  `claude_sdk_oauth_compact_boundary` assistant-message diagnostic is appended to the senpi session as a
  `claude-sdk-oauth-compact` custom entry (schema `senpi.claude-sdk-oauth.compact-boundary.v1`, storing the SDK
  `compact_metadata` verbatim) from the `message_end` hook, so SDK-native compactions stay visible in UI/history.

### INTENTIONAL cross-lane change: the checkpoint restoration directive is now one-shot

- **Before**: `before_agent_start` appended the restoration directive to the *system prompt* on EVERY request while the
  latest agent checkpoint was younger than 60s. N requests inside that window carried N copies, and the base system
  prompt was not byte-identical while the window stayed open (prompt-cache churn, repeated directive).
- **After**: the system prompt is never rewritten. The directive rides the existing one-shot hidden post-compact
  restoration message (`compaction.post-compact-restoration`, `display: false`) exactly once per checkpoint; when no
  restoration payload is pending, the directive is delivered as that message on its own. A checkpoint older than 60s
  still delivers nothing.
- This applies to ALL provider lanes, not just `claude-sdk-oauth`, and is a deliberate semantic change rather than a
  behavior-preserving refactor. Both sides are pinned:
  `test/compaction/checkpoint-directive-characterization.test.ts` states each pre-change behavior next to the assertion
  that replaced it (the pre-change run was captured green before the change), and
  `test/compaction-checkpoint-oneshot.test.ts` pins the one-shot delivery.

### Why

- The `claude-sdk-oauth` lane keeps one resident SDK session per senpi session and the Claude Agent SDK runs its own
  native auto-compaction over that transcript. Senpi compacting on top of it would rewrite a history senpi no longer
  owns. The opt-out is conditional on residency: with `resumeMode: "off"` senpi flattens its own history into every
  request, so its compaction must stay fully active there.
- Repeating the checkpoint directive on every request inside the 60s window bought nothing over delivering it once with
  the restoration payload, and it mutated the system prompt (the most cache-sensitive prefix) for up to a minute.

### Scope

- Senpi compaction remains FULLY active for every non-`claude-sdk-oauth` provider; that is pinned by the
  characterization block in `test/anthropic-subscription-compaction-alignment.test.ts`.
- Coverage: `test/compaction/lane-policy.test.ts`, `test/anthropic-subscription-compaction-alignment.test.ts`,
  `test/compaction-checkpoint-oneshot.test.ts`, `test/compaction/checkpoint-directive-characterization.test.ts`.

### Expected merge conflict zones

- MEDIUM: `index.ts` around the `before_agent_start`, `context`, `agent_end`, `turn_end`, `model_select`, `message_end`
  and `session_before_compact` hooks (call-site guards only).
- LOW: `checkpoint-state.ts` around `injectRestorationDirective` (kept for its legacy overloads) and the new
  `attachRestorationDirective`.

## Blocking compaction route guards (2026-08-01)

### What changed

- Blocking compaction routes reject unsupported states before attempting a compaction transition.

### Why

- Unsupported route/state combinations otherwise strand the session or apply compaction through the wrong lifecycle.

### Why this cannot be expressed externally

- The guards depend on built-in compaction state, route ownership, and session transition timing.

### Expected merge conflict zones

- `index.ts` blocking route selection and blocking-compaction route guard tests.

## Deterministic required-compaction recovery (2026-07-31)

- Required threshold/overflow recovery may synthesize one local checkpoint after a summarization watchdog or a transient `SummaryRequestError` carrying the structured `upstream-stream-truncated` failure kind, without issuing another provider request. Generic thrown text is never fallback authorization, even when it contains truncation-like markers.
- Recovery is accepted only with a real non-empty retained boundary whose fully reconstructed context fits the effective reserve budget (`contextWindow - resolveEffectiveReserveTokens(contextWindow, settings)`), including the exact cap boundary. Acceptance therefore uses the same scaled reserve as the hard-limit valve, so a recovered context can never be admitted only to be compacted again on the next request; `reserveScalingEnabled: false` keeps the configured reserve verbatim. An absent or unfit suffix cancels without appending a compaction entry or dropping the latest request.
- The checkpoint carries parsed or inherited task intent and a UTF-8-safe bounded prior summary. Todo and agent-checkpoint snapshots remain solely in their canonical custom entries persisted after acceptance, avoiding duplicate unbounded objects in compaction details. Manual, aborted, and unrelated failures remain fail-closed.
- Local summaries now persist parsed task intent and inherit it through subsequent local compactions while ignoring remote checkpoint metadata.
- Coverage: `test/compaction/required-compaction-deterministic-fallback.test.ts`, `test/compaction/task-intent-anchor.test.ts`, and the existing blocking/runtime-provider suites.

### Expected merge conflict zones

- MEDIUM: `index.ts` around `session_before_compact`; `speculative.ts` snapshot and summary result assembly.
## Idle compaction warms without committing a transcript boundary (2026-07-31)

### What changed

- The `agent_end` idle trigger now starts speculative summary generation instead of applying compaction immediately.
- The next `before_agent_start` consumes and applies the warmed result through the existing blocking-admission path.
- Issue #561 regression coverage pins normal idle and queued-follow-up idle behavior, plus the disabled control.

### Why

- A durable compaction entry created at idle could become the branch leaf before the next user prompt. If the context
  remained near the limit, the last-entry guard prevented normal pre-prompt compaction and later recovery could place
  another compaction after the fresh prompt, corrupting the apparent boundary and risking duplicate or lost intent.
- Summary generation remains off the user's critical path, while durable apply now happens only at the admission
  boundary that includes the pending prompt and existing staleness/overflow checks.

### Scope

- The change is isolated to the builtin extension's idle trigger. Core compaction preparation, abort ordering,
  queued-message ownership, and overflow recovery are unchanged.
- Expected upstream conflict zone: `builtin/compaction/index.ts` around the `agent_end` idle trigger.

## Runtime provider dispatch for summarization (2026-07-31)

### What changed

- `speculative.ts` dispatches the summarization request through `context.modelRegistry.modelRuntime.stream()` when a registry is present, and only falls back to the compat `stream()` when a `SpeculativeCompactionContext` is built without one.
- `openai-remote.ts` resolves its stream runner the same way (`resolveRemoteStreamRunner`): an injected `dependencies.streamRunner` still wins, otherwise the model runtime serves the native remote-compaction request and compat is the last resort.
- Summarization auth now accepts a credential request header as resolved auth instead of requiring an `apiKey`, so `headers`-authenticated providers (models.json `headers`, extension `headers`) can compact.
- Issue #543 regression coverage: `test/suite/regressions/543-compaction-runtime-provider.test.ts` (runtime-only api id, plus a header-authenticated provider) and `test/suite/regressions/543-remote-compaction-runtime-provider.test.ts` (native remote route through the runtime).

### Why

- Providers registered through `pi.registerProvider()` (builtin `claude-agent-sdk`, extension providers such as `senpi-accounts`' Kiro) never land in compat's builtin api-registry, so every compaction attempt failed with `compaction generator failed: No API provider registered for api: <api>` while normal agent turns on the same model worked. Same bug class as #488 for `/btw`.
- The two follow-on holes had the same shape: a provider that senpi considers fully authenticated and fully routable for normal turns must be equally compactable. A header-only credential resolved `{ok: true, apiKey: undefined}` and died as "credentials unavailable"; an extension `openai-responses` proxy opting into `supportsRemoteCompactionV2` had its own transport bypassed on the remote route.

### Merge-conflict zones

- `speculative.ts` import block, the single `stream(...)` call site in `generateSummaryMessage`, and the auth guard at the top of `runExtensionCompaction`.
- `openai-remote.ts` `OpenAiRemoteCompactionContext.modelRegistry` shape plus the two stream-runner defaults.

## Proactive idle compaction (2026-07-30)

### What changed

- Added a proactive idle-time compaction trigger. When the agent finishes a turn (`agent_end`) and the context is over the soft threshold (`policy.shouldTriggerCompaction`), the extension runs the full compaction now via `applyBlockingCompaction` so the next user message starts without compaction latency. The handler awaits the compaction — unlike `turn_end`'s fire-and-forget ineffective-recovery — so the context is fully compacted before the next `before_agent_start`.
- Guards: skipped when the run will auto-continue (`willRetry`), was aborted, when the circuit breaker is tripped, in one-shot modes (`print`/`json`), or when `idleCompactionEnabled` is false.
- New pure module `idle.ts` (`shouldRunIdleCompaction` predicate + `IDLE_COMPACTION_INSTRUCTIONS`); `index.ts` only wires it. New setting `compaction.idleCompactionEnabled` (default `true`) on both `CompactionSettings` interfaces. New logger event `idle_trigger`. New fixture #14 `idle-trigger/over-threshold-at-idle.jsonl`.
- Expected merge-conflict zones: `compaction/index.ts` `agent_end` handler; `core/compaction/compaction.ts` `CompactionSettings` + `DEFAULT_COMPACTION_SETTINGS`; `settings-manager.ts` local `CompactionSettings` + `getCompactionSettings()` return.

## Plugsuits wave1: observability, ineffective-cap, task-intent anchor (2026-07-29)

### What changed

- `summary.v1` now carries an origin marker in `details.origin`, and compaction logging is always on via `compaction.log`; when `SENPI_COMPACTION_DEBUG` is enabled, the same log stream is mirrored to stderr for local debugging.
- Structural yield is now embedded at generation time in `details.structuralYield`, so the accept/reject path no longer has to reconstruct it later. The ineffective predicate is `savedTokens < 1024 || ratio < 0.10`; would-overflow attempts count toward the per-turn cap, while breaker and accepted-result semantics stay unchanged.
- Task intent is now anchored across compaction by extracting it, persisting it, and reinjecting it into the post-compaction prompt. The baseline is Claude, with a terse GPT preset for the compact form.

### Why

- These changes make compaction behavior observable and debuggable without changing the underlying acceptance semantics, and they preserve intent through compaction so follow-up turns stay grounded.

### Expected merge conflict zones

- `index.ts` around logger/origin/cap wiring.
- `speculative.ts` around `structuralYield`/taskIntent extraction.
- `prompts.ts` around PASS-1/family selection.

## Degrade wall-clock budget trips like stalled streams (2026-07-28)

### What changed

- `transient-failure.ts` (new): `isTransientSummarizationFailure()` owns the degrade-vs-surface decision.
  Watchdog trips (`StreamDurationBudgetError`, `StreamIdleTimeoutError`) always degrade; `SummaryRequestError`
  keeps its metadata-aware verdict; everything else falls back to `isRetryableErrorMessage`.
- `index.ts` `applyBlockingCompaction()`: uses that predicate instead of the inline classification, so a
  summarization that blows its wall-clock budget records a circuit-breaker failure and returns
  `{ applied: false, reason: "failed" }` rather than escaping to the ExtensionRunner as a raw stack on top of the
  `compaction_end` message the user already saw.
- Behavior change for the pre-existing stall path: `StreamIdleTimeoutError` now degrades the same way. Its message
  ("Summarization stream stalled: ... treating the request as dead") matches none of the transient patterns in
  `isRetryableErrorMessage`, so before this change a stalled summarization rethrew loudly - the exact double-surface
  the 2026-07-27 transient-degrade entry removed for network drops. Both watchdog trips are infrastructure slowness
  and are pinned as transient in `test/compaction/summarization-budget-degrade.test.ts`.
- `speculative.ts`: the speculative request path applies `DEFAULT_SUMMARIZATION_MAX_DURATION_MS`, so a warm-start
  summary that a blocking route later awaits cannot pin the session either.

### Why

- Without the budget the freeze class described in `core/compaction/changes.md` (2026-07-28) reached the session
  queue; with it, the trip has to land in the same quiet degrade path the transient-transport work established, or
  the fix would trade a freeze for a loud extension error.

### Also in this change

- `index.ts`: a blocking route that inherits a speculative job whose summary failed now degrades through the shared
  watchdog-failure path on that job instead of discarding it and paying for a second full-budget request. The job
  keeps its settled failure next to its result promise, so the double deadline the reviewer flagged cannot recur.
- `test/compaction/speculative-budget-handoff.test.ts`: pins the no-second-request guarantee end to end (fails as
  `SummaryRequestError: No more faux responses queued` from `applyBlockingCompaction` when the handoff is reverted).

### Expected merge conflict zones

- LOW: `index.ts` around the `applyBlockingCompaction()` catch classification.
- LOW: `speculative.ts` around the `consumeStreamWithIdleTimeout` options.

## Explicit Responses v2 compaction for verified proxies (2026-07-27)

- `openai-remote-model.ts`: official OpenAI remains eligible by default; custom `openai-responses` providers require `compat.supportsRemoteCompactionV2: true`. Persisted checkpoint identity now retains the exact custom provider id instead of coercing it to `openai`.
- `openai-remote-responses-v2.ts`: native compaction sends a standard Responses request with a `compaction_trigger` input item and the `remote_compaction_v2` beta capability header. A returned native `compaction` item becomes the durable checkpoint replacement.
- Existing WebSocket, legacy compact-endpoint, and local-summary paths remain ordered fallbacks. Endpoint and auth-tenant provenance checks remain mandatory for replay.

## Portable low-cost reasoning for compaction summaries (2026-07-27)

- `speculative.ts`: compaction summarization now starts at `low` instead of forcing `minimal`. Some OpenAI-compatible gateways expose stale or narrower capability metadata and reject `minimal` even when the local model map advertises it; `low` is the lowest portable effort across those endpoints.
- The selector still falls upward through `medium` and `high`, respects explicit `null` unsupported entries, disables Anthropic thinking, and omits the override when no low-cost level is available.
- Regression coverage exercises OpenAI Responses and Completions models that advertise both `minimal` and `low`, plus a model with every low-cost level explicitly disabled.

## Canonical remote compaction provenance and route ownership (2026-07-24)

- `openai-remote-model.ts`: provenance now hashes the normalized endpoint and every final header by default. The only excluded volatile transport headers are `content-length`, `user-agent`, `request-id`, `x-request-id`, and `x-client-request-id`; raw values are never persisted. This binds non-Codex checkpoints to authorization plus final tenant/workspace routing headers.
- Codex checkpoints instead bind to the JWT-derived `chatgpt-account-id` and every other final non-volatile header, deliberately excluding only the rotating `authorization` bearer value. Codex remote compaction now applies normal Responses header ordering: extension header transforms first, then configured authorization/account, originator, user agent, beta, and session/cache-affinity fields.
- `agent-session.ts`: each compaction execution now proves its explicit auto/manual route controller still owns the operation before beginning lifecycle state. An auto compaction superseded during async auth admission publishes no lifecycle events and cannot disturb the newer manual operation.
- Regressions: `test/compaction/canonical-routes.test.ts`, `test/suite/regressions/issue-296-openai-codex-remote-compaction.test.ts`, and `test/suite/compaction-race.test.ts` cover header routing differences, refresh-stable Codex account provenance, canonical override repair, and auth-admission supersession.

## Replay remote checkpoints from final context payloads (2026-07-24)

- `openai-remote.ts`: replay proves the checkpoint boundary by projecting the compaction-aware session prefix through
  the same OpenAI Responses converter used by the real provider request, then requiring the final payload prefix to
  match item-for-item. It only replaces a proven prefix; a context hook that inserts, removes, reorders, or changes a
  checkpoint item declines native replay and sends the final transformed full payload unchanged. The post-checkpoint
  suffix, including the in-flight prompt, always comes directly from that final payload and is never reconstructed
  from persisted raw messages.
- `openai-remote.ts`: both the direct compact endpoint and WebSocket route validate the final
  `before_provider_request` replacement as an OpenAI compact body. Invalid replacements emit
  `remote_fallback` with `invalid-compact-request-payload` and are rejected before transport, never retried with the
  pre-hook payload.
- Regressions: `test/compaction/canonical-routes.test.ts` covers a context hook that changes prefix cardinality and
  confirms final-payload fallback, while `test/compaction/openai-remote-compaction.test.ts` covers invalid downstream
  compact request replacements, final-payload redaction, and native/mixed-history provenance. The Codex regression
  exercises the same proven-prefix replay path.
- Repeated checkpoints project their prefix through the same compaction-aware branch view as normal session context,
  excluding superseded older summaries before canonical Responses conversion.
- Non-remote summarization runs context hooks on raw `AgentMessage` values before `convertToLlm`, preserving
  role/customType-based redaction contracts while leaving persisted messages byte-identical.
- Remote checkpoint provenance now records normalized endpoint/trust-domain identity plus a SHA-256 fingerprint of the
  effective auth tenant (never raw credentials). Legacy, cross-endpoint, or cross-tenant entries decline replay.
- Replay boundaries require non-enumerable message/item provenance to survive the canonical context pipeline. Missing,
  duplicated, reordered, reconstructed, or mutated provenance keeps the final transformed full payload unchanged.

## Degrade transient blocking-compaction failures instead of erroring the turn (2026-07-27)

- `index.ts` `applyBlockingCompaction()`: when the summarization request fails with a transient
  transport/provider error (classified by `isRetryableErrorMessage` from `@earendil-works/pi-ai`), the catch
  no longer rethrows. It still ends compaction feedback with `Compaction failed: <message>`, then records a
  circuit-breaker failure and returns `{ applied: false, reason: "unavailable" }`. Previously a network drop
  during blocking compaction (`before_agent_start` hard-limit/proactive routes, degradation-monitor recovery)
  escaped to the ExtensionRunner, which printed `Extension "<builtin:compaction>" error: Connection error.`
  plus a raw stack on top of the compaction_end message - two surfaces for one outage - while the turn's own
  provider request was about to report the same outage a third time through the normal retry path. Matches
  Claude Code (swallow + consecutive-failure breaker), Codex (single structured error event, session stays
  usable), and oh-my-pi (emit errorMessage, no rethrow). Non-transient failures (policy refusals, real bugs)
  still rethrow; `SummaryGenerationError` and user-abort paths are unchanged.
- `index.ts` `before_agent_start`: while the breaker cools down, the proactive blocking route and speculative
  warm start are skipped so an offline session does not pay a doomed summarization request on every prompt.
  The hard-limit emergency route still attempts unconditionally.
- Review hardening: transient failures now return `{ applied: false, reason: "failed" }` (new
  `SpeculativeCompactionResult` member) so `degradation-monitor.ts` can suppress the recovery notification
  for a failure that already surfaced its own compaction_end errorMessage; `unavailable` results keep
  notifying. The `model_select` window-shrink route also skips speculative warm starts while the breaker
  cools down. Provider `error` stops throw `SummaryRequestError` carrying `isRetryableAssistantError`'s
  metadata-aware verdict, so a refusal whose text looks retryable still surfaces loudly instead of being
  string-classified as transient.
- Tests: `test/compaction/blocking-compaction-network-degrade.test.ts` (transient degrade with a single clean
  errorMessage surface, breaker skip during cooldown, non-transient loud rethrow pin, credential-failure
  degrade pin) and `test/compaction/blocking-compaction-review-hardening.test.ts` (refusal metadata, breaker
  gating of model_select warm starts, blocking abort/empty-summary pins, recovery-notification suppression),
  sharing `test/helpers/blocking-compaction-harness.ts`.

Expected upstream conflict zones: `builtin/compaction/index.ts` around the `applyBlockingCompaction` catch
block and the `before_agent_start` route selection; LOW on `packages/ai/src/utils/retry.ts` exports.

## Reasoning-free summarization + shrink warm start (2026-07-26)

- `speculative.ts` `generateSummaryMessage` now merges `summarizationReasoningOptions(model)` into the stream
  options: `thinkingEnabled: false` for anthropic-messages and the cheapest catalog-supported effort for the
  OpenAI Responses/Completions families (minimal when legal, otherwise low/medium/high), with reasoning summaries
  disabled for Responses. Summarization requests previously inherited each provider's *default* reasoning mode;
  a hard-coded `minimal` also disappeared at adapter resolution on catalog rows where `minimal: null`, restoring
  that default. Both cases burned latency and output budget on invisible thinking before emitting the summary.
  Codex now sends `summary: "off"` while direct/Azure Responses omit the summary field; non-reasoning models are
  untouched.
- `index.ts` `model_select`: on a context-window shrink (e.g. 1M -> 256k) with usage already over the new
  window's speculative threshold, the handler now starts a speculative compaction at switch time. Previously
  nothing ran until the next turn, so the first request to the smaller-window model could overflow, surface the
  raw provider error, and only then recover. The warm-started job also lets the next turn's blocking compaction
  await a finished summary instead of generating one while the user waits.
- Duplicate `model_select` delivery for the same selected model reuses the in-flight/finished speculative job
  instead of aborting it and launching a second summary.
- Tests: `test/compaction/summarization-reasoning-options.test.ts` (per-API options),
  `test/compaction/summarization-reasoning-payload.test.ts` (final OpenAI/Codex/Azure/Kimi payloads), and
  `test/suite/model-shrink-speculative-warmstart.test.ts` (threshold start plus duplicate-event idempotency).

Expected upstream conflict zones: `builtin/compaction/speculative.ts` around the stream options in
`generateSummaryMessage`, and `builtin/compaction/index.ts` around the `model_select` handler.

## Active-tool-only summarization requests (2026-07-23)

- `index.ts`: direct local summarization requests now map the current active tool names to registered definitions.
  Inactive registered tools, including inactive MCP catalog entries, no longer consume remote compaction payload
  budget or appear as callable tools to the summarizer.
- Applied speculative summaries carry their handler's feedback signal, allowing core to reject a superseded apply
  before durable session mutation.

Expected upstream conflict zones: `builtin/compaction/index.ts` tool snapshot construction and
`builtin/compaction/speculative.ts` apply path.

## Session-owned compaction completion state (2026-07-23)

- AgentSession now records compaction as `idle`, `running`, `completed`, `failed`, or `aborted` with a monotonic
  generation and operation identity.
- Compaction snapshots the current AgentSession model at operation start. If main-thread retry fallback selected a
  different model, that active model performs compaction; there is no compaction-specific fallback policy.
- Extension feedback starts the same operation before summary generation and carries its abort signal through
  progress, application, and terminal feedback.
- Stale or duplicate terminal events cannot overwrite a newer compaction operation.
- Durable append is guarded by the current operation and controller identity.
- Required compaction remains fail-closed when generation or application fails, including provider-confirmed overflow
  that the local token estimate places below the configured threshold; rejected recovery restores the overflow
  context so a later prompt cannot bypass the same requirement.

Expected upstream conflict zones: `agent-session.ts` around compaction execution, abort handling, and status access;
`core/compaction/lifecycle.ts`.

## Sanitize Anthropic tool pairs on direct summarization requests (2026-07-23)

- `speculative.ts`: local compaction summarization now applies the existing Anthropic payload sanitizer at the direct
  `stream()` boundary. Unlike normal agent turns, this side request does not run the extension runner's
  `before_provider_request` hooks, so an orphan `tool_result` that survived message conversion previously reached
  Anthropic unchanged and permanently rejected compaction for an over-limit session.
- Regression: `test/compaction/anthropic-tool-pair-guard.test.ts` drives the real Anthropic wire adapter against a local
  endpoint that rejects orphan results, proving the summarization request is valid before it leaves senpi.

Expected upstream conflict zones: `builtin/compaction/speculative.ts` direct summary stream options.

## Support native remote compaction for OpenAI Codex models (2026-07-23)

- `openai-remote-model.ts`, `openai-remote-schema.ts`, `openai-remote.ts`, `openai-remote-convert.ts`,
  `index.ts`: native remote compaction now treats `openai-codex` / `openai-codex-responses` as a supported
  provider capability.
  Codex compaction uses the ChatGPT backend's `/codex/responses/compact` route with OAuth Bearer auth,
  the JWT-derived `chatgpt-account-id`, Codex session/window identity headers, the Responses beta flag,
  and `originator: senpi`. The compact parser accepts Codex's output-only JSON response while retaining
  strict direct-OpenAI response validation.
- Codex OAuth remote compaction is restricted to the canonical ChatGPT origin and loopback QA/proxy
  origins, preventing OAuth bearer tokens and conversation history from being sent to arbitrary remote
  custom URLs. Persisted replacement history is replayed only when its provider/API identity exactly
  matches the current model family.
- Persisted remote-compaction details retain the paired provider/API identity so the next Codex request
  replays the encrypted compaction item and in-flight prompt through the existing payload rewrite hook.
  Direct `openai` / `openai-responses` endpoint and WebSocket behavior remains unchanged.
- Regressions: `test/suite/regressions/issue-296-openai-codex-remote-compaction.test.ts` and
  `test/suite/regressions/issue-296-openai-codex-remote-compaction-boundaries.test.ts`.

## Preserve the in-flight prompt in remote-compaction payload replay (2026-07-22)

- `index.ts`, `openai-remote.ts`, `openai-remote-convert.ts`: the `before_provider_request` replay after a
  remote compaction rebuilt the payload from the persisted branch only. The in-flight user prompt is not yet
  persisted at that point, so the replayed payload silently dropped it — the model never saw the first message
  after a remote compaction. The `context` handler now stashes the not-yet-persisted tail messages
  (`pendingProviderMessages`) and the rewrite appends their conversion after the branch-derived items.
  Pre-existing on main; surfaced by the mixed-history e2e QA scenario.
- Tests: `test/compaction/openai-remote-compaction.test.ts` (pending-prompt rewrite case) and
  `.agents/skills/senpi-qa/scripts/compaction-remote-qa.mjs` (asserts the post-compaction payload carries the prompt).

Expected upstream conflict zones: `builtin/compaction/index.ts` context/provider-request handlers,
`builtin/compaction/openai-remote.ts` payload rewrite.

## OpenAI remote compaction gated on provider capability, not history provenance (2026-07-22)

- `openai-remote-convert.ts` (new, extracted from `openai-remote.ts`): the remote-compaction route no longer
  requires the entire session branch to be OpenAI Responses-native. The route gate is now provider capability
  only (current model is `provider "openai"` + `api "openai-responses"`, matching codex's
  `supports_remote_compaction()`), and branch conversion is total: entries flow through the same
  `sessionEntryToContextMessages` + `convertToLlm` pipeline the normal context path uses, so foreign-provider
  assistant messages, bash executions, branch summaries, custom messages, and prior LOCAL compaction entries
  degrade to their canonical text form instead of forcing a local-summarization fallback. Prior OpenAI remote
  compaction entries still splice their native `replacementInput` in order.
- Image-bearing tool results now mirror the Responses payload builder: structured `input_text`/`input_image`
  parts for image-capable models, `(see attached image)` placeholder otherwise.
- `rewriteOpenAiPayloadWithRemoteCompaction` no longer silently skips the rewrite when post-compaction history
  is not OpenAI-native (previously the session then sent the full uncompacted context on the next turn).
- The `session-not-openai-native` fallback reason is gone; request building can only decline on an empty input
  (`empty-compaction-input`).
- Tests: `test/compaction/openai-remote-compaction.test.ts` — degradation cases for mixed providers, bash
  executions, local compaction entries, branch/custom entries, image tool results, a mixed-history remote run
  through `runOpenAiRemoteCompaction`, and the post-compaction payload rewrite with a non-native tail.

Expected upstream conflict zones: `builtin/compaction/openai-remote.ts` request building and payload rewrite;
`builtin/compaction/openai-remote-convert.ts` (new file, no upstream counterpart).

## Skip placeholder synthesis for errored/aborted assistants (2026-07-22)

- `repair-tool-pairs.ts` no longer synthesizes placeholder tool results for toolCalls declared by
  assistant messages with `stopReason "error" | "aborted"`. `transformMessages`
  (`packages/ai/src/api/transform-messages.ts`) drops those assistants from every provider request, so a
  synthesized placeholder became a `role:"tool"` message whose `tool_call_id` no assistant declared —
  strict providers (apitopia/kimi openai-completions) answered `400 tool_call_id ... is not found` and the
  session's compaction was permanently rejected. The primary fix lives in `transformMessages` (results of
  dropped assistants are no longer emitted); this guard is defense in depth. The sibling copy
  `packages/ai/src/utils/tool-pair-repair.ts` received the identical change; the files remain verbatim
  copies, so the "duplicated verbatim" comments still hold.
- Tests: `test/compaction/tool-pair-repair.test.ts` asserts no synthesis for errored/aborted assistants.

Expected upstream conflict zones: `builtin/compaction/repair-tool-pairs.ts` dangling-call synthesis loop
and the shared `packages/ai/src/utils/tool-pair-repair.ts` copy.

## Omit non-"fc" item ids in remote-compaction tool-call replay (2026-07-22)

- `openai-remote.ts` `convertToolCall()` now spreads the replayed item `id` only when it
  begins with "fc", matching the Responses API item-id rule. A custom tool call stored as
  `<call_id>|custom` previously produced `id: "custom"` in remote-compaction input, which
  the API rejects with `Invalid 'input[N].id': 'custom'`.
- Tests: `test/compaction/openai-remote-compaction.test.ts` (sentinel omission in the
  remote request input) and `test/compaction/custom-tool-call-id-replay.test.ts`
  (wire-level: drives `runExtensionCompaction` against a local Responses server that
  enforces the id rule, proving the poisoned history compacts successfully).

Expected upstream conflict zones: `builtin/compaction/openai-remote.ts` `convertToolCall()`.

## Diagnosable summary-generation failures + thinking headroom (2026-07-21)

- `speculative.ts` `runExtensionCompaction()` no longer collapses every non-summary
  outcome into a silent `undefined` (which the handler could only report as
  "compaction generator returned no summary"). It now resolves `undefined` **only
  for aborts** and throws a typed `SummaryGenerationError` otherwise:
  - missing/unresolvable credentials → `kind: "auth"`,
    `summarization credentials unavailable: <registry error>`.
  - a completed response with zero text blocks (adaptive-thinking models can burn
    the whole output budget on thinking; tool-forwarding means a model can also
    answer with a bare tool call) → `kind: "empty-summary"`,
    `summarization response contained no text (stopReason: <reason>)`.
- `index.ts` `session_before_compact` handler maps outcomes precisely:
  - `SummaryGenerationError` → `{ cancel: true, reason: error.message }` so
    `/compact` shows the real diagnosis via `compaction_end.errorMessage`.
  - aborted generation with `event.signal.aborted` → `{ cancel: true }` with **no
    reason**, letting agent-session's aborted branch render the plain
    "Compaction cancelled" instead of the misleading "returned no summary"
    (core hardcodes `aborted: true` for extension cancels and suppresses
    `errorMessage` only when no extension reason is present).
  - any other `undefined` keeps the legacy "compaction generator returned no
    summary" reason as a defensive fallback.
- `index.ts` `applyBlockingCompaction()` catches `SummaryGenerationError` and
  degrades to the legacy "unavailable" outcome, so automatic routes
  (hard-limit/proactive/turn-end recovery/degradation monitor) behave exactly as
  before instead of erroring the turn; the precise reason still surfaces when the
  hook route runs.
- Summarization output budget: the flat `MAX_SUMMARY_TOKENS = 8192` became
  `summaryMaxTokens(model, contextWindow)` =
  `min(32768, model.maxTokens, floor(contextWindow / 2))` (the headroom cap
  applies when the model reports no output cap). Adaptive-thinking models emit
  reasoning tokens before the summary text, so the 8192 cap could be consumed
  entirely by thinking and end the stream with zero text — the exact "returned
  no summary" failure this change diagnoses. The half-window clamp reserves
  half the window for input so providers enforcing input + output <=
  contextWindow no longer reject requests up-front (catalog models with
  contextWindow == maxTokens); oversized conversations still flow through the
  existing overflow-retry prune. Models with `maxTokens < 8192` also stop
  receiving an over-cap request.
- Abort precedence: `runExtensionCompaction()` checks the caller signal before
  and after credential resolution, so a user abort can never surface as a
  "summarization credentials unavailable" rejection.
- Tests: `test/compaction/speculative-compaction.test.ts` (typed errors, token
  caps) and `test/compaction/before-compact-error-surfacing.test.ts` (handler
  reason mapping, abort-without-reason).

Expected upstream conflict zones: `builtin/compaction/speculative.ts` around the
auth check, `getSummaryText` consumption, and stream options;
`builtin/compaction/index.ts` `session_before_compact` cancel paths and
`applyBlockingCompaction`.

## Idle watchdog on local summarization streams (2026-07-21)

- `speculative.ts` `generateSummaryMessage` now drives the summarization stream through a
  request-local `AbortController` (linked to the caller's signal) and
  `consumeStreamWithIdleTimeout()` (`core/compaction/stream-watchdog.ts`,
  `DEFAULT_SUMMARIZATION_IDLE_TIMEOUT_MS` = 300s, matching the agent stream idle-timeout default).
  A provider connection that goes silent mid-summary — previously an unbounded "Compacting…"
  stall recoverable only by ESC — now tears the request down and throws `StreamIdleTimeoutError`,
  which the existing failure paths surface as `compaction generator failed: Summarization stream
  stalled …` (manual/blocking route) or reject the speculative job. Caller aborts still read as
  the stream's own aborted result, unchanged from the pre-watchdog behavior.
- This stays in the builtin extension because the summarization request lifecycle is
  extension-owned; the shared helper and the core `compact()` route live in
  `core/compaction/` (see `core/compaction/changes.md`).

Expected upstream conflict zones: `builtin/compaction/speculative.ts` around
`generateSummaryMessage`.

## Structured rejection reasons on session_before_compact (2026-07-20)

- `index.ts` cancel paths now attach a structured `rejectionCause` plus a
  human-readable `reason` on the `SessionBeforeCompactResult`:
  - per-turn cap → `{ rejectionCause: "per-turn-cap", reason: "per-turn compaction cap reached for this turn" }`.
  - tripped circuit breaker → `{ rejectionCause: "circuit-breaker", reason: "compaction circuit breaker cooling down (Ns left)" }` with the real remaining cooldown.
  - summarization threw → `{ reason: "compaction generator failed: <message>" }` (no `rejectionCause`; core defaults to `cancelled-by-extension`).
  - summarization returned no summary → `{ reason: "compaction generator returned no summary" }`.
  Core threads these into `compaction_end.errorMessage` so `/compact` produces a
  specific line instead of the bare "Compaction cancelled" the plan flagged.
- `ctx.ui.notify("Compaction rejected: ...", "warning")` was removed from the
  `session_compact` `!accepted` branch and `ctx.ui.notify("Compaction failed: ...", "error")`
  was removed from the provider-throw cancel path. Both facts now travel through
  the canonical `compaction_end` event; duplicating them as toasts produced
  double surfaces while the compaction status indicator was still animating
  (plan §1 Q3). `breaker.recordFailure` in the `!accepted` branch stays live now
  that core actually emits the rejection event.

## Native-form summarization requests and honest compaction errors (2026-07-20)

- `speculative.ts` no longer serializes the conversation into one `<conversation>` text dump for the
  summarization request. Anthropic's anti-distillation classifier deterministically refuses large
  serialized transcripts ("reverse engineering or duplicating model outputs"), which made `/compact`
  fail with a bare "Compaction cancelled" on big sessions (reproduced at ~340k tokens; the same
  content passes as native blocks). `generateSummaryMessage` now sends the conversation as native
  LLM messages (via `convertToLlm` + `repairOrphanedToolResults`) with the merged compaction prompt
  as a trailing user message, plus the agent's system prompt and tool definitions on the request so
  it matches normal agent traffic.
- `runExtensionCompaction` stops swallowing provider failures: an `error` stop reason now throws
  with the provider's message, an `aborted` stream returns undefined (a partial summary is never
  applied), and the post-generation `COMPACTION_BUDGET_RATIO` rejection is gone — it measured the
  size of the *discarded* input, deterministically rejecting successful summaries of large sessions;
  the core `_wouldCompactionOverflow` check still guards the applied result.
- `index.ts` surfaces generation failures on the manual/blocking `session_before_compact` route via
  `ctx.ui.notify(..., "error")` before cancelling, and the fire-and-forget `turn_end` recovery
  compaction now catches rejections so a thrown summarization error cannot become an unhandled
  rejection.
- This stays in the builtin extension because the summarization request shape and failure policy are
  extension-owned; core compaction (`core/compaction/compaction.ts`) is untouched.

Expected upstream conflict zones: `builtin/compaction/speculative.ts` around
`generateSummaryMessage`/`runExtensionCompaction`, and `builtin/compaction/index.ts` around the
`session_before_compact` handler and snapshot construction.

## Truncation-recovery error placeholders for incomplete tool calls (2026-07-17)

- A truncated text-protocol tool call that the middleware could only partially recover now reaches
  history as an `incomplete`-flagged `ToolCall`. `repair-tool-pairs.ts` previously synthesized a
  successful (`isError: false`) placeholder for any dangling `tool_use`, which would bless a
  never-executed truncated call as if it had run. The local compaction copy now emits an
  `isError: true` retry-diagnostic placeholder for flagged dangling calls (reusing the call's
  `errorMessage` when present) so the model is asked to re-issue the call rather than seeing a
  phantom success.
- The matching `packages/ai/src/utils/tool-pair-repair.ts` helper is updated identically; both
  copies are idempotent and legacy (non-flagged) placeholders are not upgraded, so histories written
  before this change are not silently rewritten.

Expected upstream conflict zones: `builtin/compaction/repair-tool-pairs.ts` around the
dangling-call placeholder synthesis and the shared `packages/ai/src/utils/tool-pair-repair.ts` copy.

## Threshold-first emergency tool-result pruning (2026-07-09)

- `index.ts` no longer mutates live `tool_result` events with head/tail truncation before they enter session
  history. Tool outputs stay byte-identical until the assembled provider context exceeds the emergency threshold.
- `speculative.ts` now checks the original message estimate against the 0.95 context-window target before calling the
  existing tool-result prune/truncate helpers. Once over target, the emergency valve still uses the existing
  truncate-then-old-message-prune behavior.
- This stays in the builtin extension because provider-context pressure is extension-owned policy; core only assembles
  and retries provider requests.

Expected upstream conflict zones: `builtin/compaction/index.ts` around event hook wiring and
`builtin/compaction/speculative.ts` around `hardLimitEmergencyPrune`.

## Running token total for emergency prune trimming (2026-06-16)

- `speculative.ts` prunes the compaction budget with a running token total instead of re-tokenizing the retained
  window on every trim step, cutting emergency-prune cost on long sessions (benchmarked in
  `bench/compaction-trim.ts` against `bench/baseline/compaction-trim-baseline.json`).
- This stays in the builtin extension because trim policy and its cost model are extension-owned compaction policy.

Expected upstream conflict zones: `builtin/compaction/speculative.ts` around budget accounting and trim loops.

## Honor the runtime restorationEnabled setting (2026-06-10)

- `index.ts` reads `ctx.getCompactionSettings().restorationEnabled` at gate time instead of the compile-time
  `DEFAULT_COMPACTION_SETTINGS.restorationEnabled` constant (hardcoded `true`), so disabling
  `compaction.restorationEnabled` in settings actually turns post-compact context restoration off. Previously the
  setting was parsed by settings-manager but never consumed.

Expected upstream conflict zones: `builtin/compaction/index.ts` around the restoration gate and
`getCompactionSettings()` call sites.

## Speculative compaction invalidation on abort and model switch (2026-05-23)

- `index.ts` now invalidates the in-memory speculative compaction job on `model_select` and on assistant
  `message_end` events with `stopReason: "aborted"`.
- This prevents a summary generated under the old context-window assumptions from being reused by the next blocking
  compaction route after the user aborts or switches models.
- This stays in the builtin extension because speculative generation ownership lives in the extension closure; core only
  owns the visible compaction abort controllers and message revision.

Expected upstream conflict zones: `builtin/compaction/index.ts` around speculative job lifecycle events and
`message_end` degradation-monitor wiring.

## OpenAI remote compaction timeout fallback (2026-05-19)

- Added a bounded timeout around both OpenAI Responses WebSocket compaction and `/responses/compact` remote compaction.
- When the remote route does not respond, the extension emits a `remote_fallback` event with `remote-compaction-timeout` and lets normal local compaction proceed.
- This stays in `openai-remote.ts` because endpoint selection, timeout, and fallback are provider-native compaction policy, not core session lifecycle.

Expected upstream conflict zones: `builtin/compaction/openai-remote.ts` around remote route execution and fallback events.

## OpenAI remote compact API path (2026-05-15)

- Added `openai-remote.ts` as a builtin-extension module that can compact with OpenAI provider-native history when the
  current session branch is entirely representable as OpenAI Responses input.
- WebSocket-capable OpenAI Responses models use the Codex-style `context_compaction` streaming route first. The
  `/v1/responses/compact` endpoint remains the fallback for non-WebSocket models or failed WebSocket compaction attempts.
- The extension stores the returned native compacted input on `CompactionResult.details`, then rewrites later OpenAI
  Responses provider payloads so the compacted session can continue from the provider-native history.
- The extension emits `senpi:compaction` events for remote start, completion, fallback, and payload rewrite points so other
  extensions can observe which compaction route was used.
- This remains in the builtin extension because provider compatibility, endpoint selection, fallback, and provider-payload
  rewriting are all extension-hookable. Core only needs to carry opaque compaction details to the renderer.

Expected upstream conflict zones: `builtin/compaction/openai-remote.ts`, `builtin/compaction/index.ts` around
`session_before_compact`, and `before_provider_request` hook wiring if upstream changes compaction extension policy,
remote compaction protocol, or provider request events.

## Blocking compaction feedback scope

- Changed `index.ts` so blocking extension compaction calls `ctx.beginCompaction()` before awaiting an in-flight speculative job or generating a fresh summary.
- The feedback signal is linked to speculative generation aborts, and `ctx.endCompaction()` is used only when no compaction entry is applied.
- This remains in the builtin extension because the policy deciding when to await speculative work or generate a fresh summary is extension-owned; the core only provides the visible feedback/cancellation scope.

Expected upstream conflict zones: `builtin/compaction/index.ts` around `applyBlockingCompaction()` and `core/agent-session.ts` around extension compaction context actions.

## 2026-05-12 - Local tool-pair repair for packaged senpi

### What changed
- Added `repair-tool-pairs.ts` to keep compaction's tool-call/tool-result repair logic inside the coding-agent package.
- Switched `builtin/compaction/index.ts` and the compaction repair tests to use the local helper instead of importing `repairOrphanedToolResults` from `@earendil-works/pi-ai`.

### Why
- The published `@code-yeongyu/senpi` package depends on the registry `@earendil-works/pi-ai@^0.74.0`, but the fork-only `repairOrphanedToolResults` export is not present in that published dependency.
- That mismatch makes `senpi` crash during module loading with `SyntaxError: The requested module '@earendil-works/pi-ai' does not provide an export named 'repairOrphanedToolResults'` before any command can run.

### Why extension system couldn't handle this
- The failure happens at ESM module evaluation time while loading a builtin extension, before runtime hooks or settings can intervene.

### Expected merge conflict zones
- LOW: `builtin/compaction/index.ts` import block and any future attempt to re-share this helper from `pi-ai`.

## Post-compact restoration tracker

- Added `restoration-tracker.ts` as a builtin-extension module so file and skill context can be restored without modifying core session flow.
- Added compaction extension hooks for `tool_call`, accepted `session_compact`, and one-shot `before_agent_start` injection.
- Added optional restoration settings to `CompactionSettings` and state storage for the tracker.
- Extension system is sufficient because the feature only needs tool-call observation, compaction lifecycle events, and custom-message injection.

Expected upstream conflict zones: `builtin/compaction/index.ts`, `builtin/compaction/state.ts`, and `core/compaction/compaction.ts` if upstream changes compaction settings or extension hook wiring.

## 2026-07-28 - Emergency-prune hysteresis (prompt-cache thrash)

### What changed
- `speculative.ts`: added `EMERGENCY_CONTEXT_RELEASE_RATIO` (0.85) alongside the existing
  `EMERGENCY_CONTEXT_TARGET_RATIO` (0.95), plus `EmergencyPruneLatch` / `createEmergencyPruneLatch()`.
  `hardLimitEmergencyPrune(messages, contextWindow, latch?)` now takes an optional latch: once the prune
  engages it stays engaged until the estimate falls below the release ratio. Called without a latch the
  function keeps its exact previous single-threshold behaviour, so existing callers and tests are unaffected.
- `index.ts`: the compaction extension owns one latch per instance (per session) and passes it at the
  `context` hook call site.

### Why
A session parked near the emergency threshold alternated between the pruned and un-pruned history on
consecutive requests. Because pruning rewrites old tool results, every alternation changed the message
prefix and invalidated the provider prompt cache. Measured on a real session (`quotio-openai/gpt-5.6-sol-fast`,
372k context): `cacheRead` collapsed from ~263,000 to the 39,424-token head on 23 turns in 13 minutes,
re-billing ~226K tokens per turn at $10/M instead of $1/M — about $44 wasted in a single session. A sibling
session on the same gateway and model in the same minutes had zero misses, isolating this to the prune toggle.

### Scope
Only *when* the prune disengages changes; what gets pruned and the `needsAggressiveCompaction` signal are
untouched. Expected upstream conflict zones: `builtin/compaction/speculative.ts` around
`hardLimitEmergencyPrune`, and `builtin/compaction/index.ts` around the `context` hook.

## 2026-08-29

- Integrated ideal-compaction policy primitives into builtin event wiring: scaled reserve tokens, explicit speculative lead tokens, grace-band deferral, idle warm-floor refresh and stale warm invalidation.
- Added optional settings for grace-band deferral, tool-result admission, context reminders, reserve scaling, and a configured speculative lead override; all feature gates default to enabled.
- Tool results exceeding the admission cap are spilled to `os.tmpdir()/senpi-tool-spill` and represented by bounded excerpts, with marker-aware re-admission bypass.
- Context reminders are delivered through the existing `before_agent_start` custom-message return seam and reset after accepted compaction. Breaker trips retain deterministic context reduction rather than leaving the context untouched.

## 2026-08-30 - External lane ownership survives the circuit breaker

### What changed

- `index.ts` `session_compact`: a rejection carrying `rejectionCause: "external-owner"` returns before `breaker.recordFailure()`. Every other rejection cause still debits the breaker exactly as before. The cause is read off the event, so the lane policy is not re-consulted and no additional provider-settings read is paid.
- `context-pipeline.ts`: the breaker's deterministic context-reduction fallback is now `breakerFallback && !laneOwnsCompaction`. The reduction pass therefore stands down on an externally owned lane even when the breaker is tripped, narrowing the 2026-08-29 entry above: breaker trips retain deterministic reduction only on lanes senpi owns.

### Why

- Senpi declining to compact an SDK-native lane is a policy stand-down, not a senpi failure. Debiting the breaker for it tripped senpi's own health accounting on a perfectly healthy session after three ordinary turns.
- Once tripped, `breakerFallback` short-circuited ahead of `shouldApplyContextReduction()`, whose `isProviderNativeCompactionPath` gate already stands reduction down for owned lanes. That let senpi rewrite a history the Claude Agent SDK owns — the exact thing `lane-policy.ts` exists to prevent. The two guards are independent because a breaker tripped by earlier senpi-owned failures must still stand down once the session moves onto an SDK-native lane.

### Why an extension could not handle it

- Both the breaker counter and the context-reduction fallback are private state of the builtin compaction extension closure; no public hook observes a rejection cause before the debit or intercepts the reduction pass.

### Expected merge conflict zones

- LOW: `index.ts` around the `session_compact` rejected branch.
- LOW: `context-pipeline.ts` around the `sourceMessages` reduction predicate.
- Coverage: `test/compaction/external-owner-breaker-isolation.test.ts`.

## 2026-09-06 - Re-enable senpi compaction for configured SDK-lane overrides

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/lane-policy.ts`: accepts resolved compaction settings and lifts the Claude SDK OAuth stand-down when `compaction.model` is configured, while preserving the stand-down when it is unset.

### Why

- A configured alternate summarization model makes senpi the owner of summarization for the lane, preventing resident SDK sessions from growing without a compaction path.

### Why an extension could not handle it

- Lane ownership is decided by the builtin compaction policy before compaction triggers and context-reduction decisions; no external extension seam can override that policy safely.

### Expected merge conflict zones

- LOW: `lane-policy.ts` `LaneContext` and `disablesSenpiCompaction()` provider-scoping logic.

## 2026-10-10 - Recover unsafe newest entries without retrying identical rejections (senpi#3060)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/deterministic-fallback.ts`: fallback checkpoints select a replay policy that repairs unsafe messages before candidate sizing and pairing checks; rejection diagnostics describe RPC-capable recovery rather than requiring a new session.
- `packages/coding-agent/src/core/extensions/builtin/compaction/retained-message-projection.ts`: normalize through the session writer's `transformJson` before bounded replay classification. Unsafe results retain their call ID as error placeholders. Unsafe signed assistants and their associated results are omitted together; readable user text survives malformed attachments. Active incomplete, duplicate, reversed and orphaned tool chains still fail structural admission.
- `packages/coding-agent/src/core/extensions/builtin/compaction/rejected-recovery.ts`: persisted retained-context fingerprint plus reason/entry records stop repeated impossible recovery until context, model or compaction settings change. Summarized history, mirror-reconnected parent IDs and bookkeeping entries do not release the latch on reopen.
- `packages/coding-agent/src/core/extensions/builtin/compaction/index.ts`: record failed recovery and gate blocking/speculative automatic routes on that durable state.

### Why

The cumulative unsafe suffix check rejected all 246 candidates when the newest eval result was unsafe. Live non-plain details could also fail bounded classification although their persisted JSON was safe. Time-based circuit breakers could not stop identical retries permanently.

### Why an extension could not handle it

This is the owning builtin. The projection must also be applied by the session manager, and core automatic admission must check the latch before opening another attempt.

### Expected merge conflict zones

- `packages/coding-agent/src/core/extensions/builtin/compaction/deterministic-fallback.ts`: recovery details, sizing and diagnostics.
- `packages/coding-agent/src/core/extensions/builtin/compaction/index.ts`: recovery helper and blocking/speculative admission.
- `retained-message-projection.ts` and `rejected-recovery.ts` are new fork-owned helpers.

## 2026-10-10 - Distinguish terminal retained-context rejection from summarizer failure (senpi#3061)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/index.ts`: only a successful provider summary that core admission would reject, followed by a failed zero-summary suffix viability probe, produces a typed terminal rejection. A failed summarizer may still use deterministic recovery, but a rejected recovery from that path never writes the durable latch.
- `packages/coding-agent/src/core/extensions/builtin/compaction/deterministic-fallback.ts`: add `UnsafeRetainedSuffixError`, carry its diagnostics separately from provider failure kinds, and support a zero-summary viability probe. Only latched terminal diagnostics claim automatic compaction is paused.
- `packages/coding-agent/src/core/extensions/builtin/compaction/rejected-recovery.ts`: read only records carrying the deterministic `unsafe-retained-content` failure kind. Older untyped records and unrelated failure kinds cannot suppress a recovered provider or overwrite a valid context latch. Core and the extension share the existing projected-overflow calculation, including Cursor admission, so a conservative fallback estimate cannot overrule a usable generated summary.

### Why

- A rejected emergency checkpoint after a failed provider request does not establish that the next provider summary would fail: a short successful summary may fit where the recovery marker does not. Network, timeout, abort, rate-limit, empty-summary and other summarizer errors retain their existing retry/backoff behavior.
- The deterministic terminal decision is made only after successful summary generation fails the exact core admission calculation and tests suffix viability without summary text or previous-checkpoint overhead. Structural, pairing and retained-token failures are terminal; missing boundaries and reconstruction errors are not promoted to a durable context fault.
- Explicit manual retry remains allowed. A provider failure during that retry neither clears the earlier deterministic context finding nor writes a replacement; a changed context/model/budget still releases it.

### Why an extension could not handle it

- This is the owning builtin. Core delegates its existing projected-overflow calculation to the shared helper; there is no public extension API change.

### Expected merge conflict zones

- `packages/coding-agent/src/core/extensions/builtin/compaction/index.ts`: local summary generation and recovery decision points.
- `packages/coding-agent/src/core/extensions/builtin/compaction/deterministic-fallback.ts`: failure-kind classifier, candidate summary construction and diagnostic formatting.
- `packages/coding-agent/src/core/extensions/builtin/compaction/rejected-recovery.ts`: persisted rejection selection.

## 2026-10-11 - Preserve fallback before the reduction frontier commits

### What changed

- `context-reduction-frontier.ts`: an initial reduction attempt rolls back `engaged` when the protected tail leaves no candidate cut or the candidate prefix is below one ceiling block, regardless of message count. The gain/headroom guard still requests compaction under ceiling pressure; failing to commit a cut there does not roll back engagement.
- `context-pipeline.ts`: emergency pruning subtracts known overhead when `state.engaged`; post-prune handoff requires engagement or an actual prune-only rewrite. A freshly advanced frontier remains protected before its next usage anchor arrives.
- `context-reduction-state.ts`: provider usage is not recorded before the frontier engages.
- Fixture coverage: `test/fixtures/compaction/context-reduction/pre-engagement-short-history.jsonl` and its owner regression encode the no-reducible-prefix transition.
- `test/compaction/cache-replay.test.ts`: the persisted-anchor case now uses a long enough synthetic branch to represent an actually engaged frontier.
- `test/suite/regressions/900-fallback-admission.test.ts` covers six short messages before a large history and preserves model fallback with a tiny candidate prefix. `test/compaction/context-reduction-admission.test.ts` covers final request overflow after an unanchored frontier step and distinguishes an actual prune from an unprunable pre-engagement request.

### Why

Ceiling pressure could mark a fresh frontier engaged even when the protected recent tail left no reducible prefix. That disabled the fallback path and requested compaction before deterministic reduction had changed the request.

### Why an extension could not handle it

This is private state and request-assembly policy inside the owning builtin compaction extension; no public hook can safely repair the frontier after the context event.

### Expected merge conflict zones

- `context-reduction-frontier.ts` around initial engagement and failed cut admission.
- `context-pipeline.ts` around emergency-prune budgeting and handoff detection.
- `context-reduction-state.ts` around request usage anchors.

## 2026-10-11 - Summarize away from spent accounts (senpi#3131)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/speculative.ts`: resolves the session-selected usable summary model before auth and bounds redirected input to its context window.
- `packages/coding-agent/src/core/extensions/builtin/compaction/index.ts`: native remote compaction is skipped when the summary model differs from the active replay provider; an unavailable account reports the common limit error.

### Why

The builtin route previously ignored the core compaction resolver and sent summaries to spent accounts.

### Why an extension could not handle it

This is the builtin extension that owns summary generation and native routing.

### Expected merge conflict zones

Summary auth/snapshot setup in `speculative.ts` and native-compaction gates in `index.ts`.

## 2026-10-22 - Overflow retries use the summary model's window (senpi#830)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/speculative.ts`: a configured summary model with no credentials at request time (kept while availability was unknown) falls back to the session model instead of failing the summary, so compaction is never disabled by the override.
- `packages/coding-agent/src/core/extensions/builtin/compaction/speculative.ts`: overflow detection and the overflow-retry input shrink use the request snapshot's context window, which is the selected summary model's window, instead of the session model's.

### Why

With `compaction.model` now honoured on healthy sessions (senpi#830), the summary model often differs from the session model. A smaller summary window could let a silent overflow (input above the window without a provider error) go undetected, and retries shrank toward the wrong budget.

### Why an extension could not handle it

This is the builtin extension that owns summary generation and its retry loop.

### Expected merge conflict zones

The overflow branches of the retry loop in `runExtensionCompaction` in `speculative.ts`.

## 2026-10-23 - Summarization bound reaches inside the last turn (senpi#4079)

### What changed

`overflow-retry.ts`: `boundSummarizationInput` and `shrinkSummarizationInputForOverflowRetry` now prune through `pruneSummarizationInputToBudget`. It drops the oldest history first, as before, and then, when the last turn alone is still over the budget, that turn's oldest tool call/result pairs, never a call without its result. The turn's request is never dropped: when it alone is over the budget, `boundSummarizationInput` cuts its text to fit (`truncateRequestToBudget`), and the shrink-retry does the same when the request is the only message left; otherwise the shrink-retry's last-resort drop removes the oldest entry after the request instead of the request itself. Every caller of the two helpers gets this: core's history summary (senpi#4032) and split-turn prefix summary, and this extension's merged request. `boundSummarizationInput` never returns an empty list: a turn with no user-like request (one that starts with a custom or summary entry) keeps its newest message, so the callers need no fallback of their own. A request cut again by a later retry carries one note with the combined count, and the cut ratio is measured on its text alone. `pruneOldMessagesToBudget`, which live-context pruning (`emergency-prune.ts`, `btw/side-query.ts`) uses, is unchanged.

### Why

A single turn close to the window could not be bounded at all: the old rule only removed messages before the last user message, so the summary request overflowed and the compaction failed. Core's split-turn prefix summary and this extension's merged request share the rule.

### Why an extension could not handle it

This is the builtin extension that owns these helpers; core imports them for its own summary requests.

### Expected merge conflict zones

`boundSummarizationInput` / `shrinkSummarizationInputForOverflowRetry` in `overflow-retry.ts`.
