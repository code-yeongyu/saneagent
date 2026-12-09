## 2026-12-08 - Keeping nothing cuts at the newest cut point (senpi#8308)

### What changed

- `packages/coding-agent/src/core/compaction/compaction.ts`: `findProjectedCutPoint` no longer skips zero-weight trailing entries when `keepRecentTokens` is 0 or less, so a failed attempt kept by its `context_edit` replacement cannot pull the cut back onto the oversized turn it answered.

### Why

- Overflow recovery's second rung asks to keep nothing. The walk skipped the weightless failed attempt and cut at the turn's user prompt, so an oversized turn was kept whole on every rung. Only the no-history case escaped, through the `forceProgress` fallback that keys on the cut equalling `boundaryStart`.

### Why an extension could not handle it

- Cut-point selection runs inside `prepareCompaction` before any extension hook, and extension summaries reuse its preparation.

### Expected merge conflict zones

- LOW: the token walk in `findProjectedCutPoint`.

## 2026-12-08 - Compaction keeps the session's first user message verbatim (oh-my-openagent#9570)

### What changed

- `packages/coding-agent/src/core/compaction/compaction.ts`: `prepareCompaction` picks its cut through `findCutPointWithPinnedBrief`. A first user message outside the kept window is charged against `keepRecentTokens`, and the charge never shrinks the window below the newest whole turn. An in-window first message that alone reaches the budget moves the window past it, never onto unsent input or a context-invisible entry, so it is pinned and the rest summarized.

### Why

- A task child's brief is its session's first user message. Once compaction moved past it, only the summary carried it, and the split-turn summarizer rewrote "Original Request" from the last user-role message, so a later wake, recall or steer replaced the brief. The pinned copy needs room in the budget so compaction still converges.

### Why an extension could not handle it

- Cut-point selection runs inside `prepareCompaction` before any extension hook, and extension-provided summaries reuse the core preparation, so an extension cannot change which entries every route keeps.

### Expected merge conflict zones

- LOW: the `findProjectedCutPoint` call in `prepareCompaction`; the new helper sits beside the projected cut-point helpers.

## 2026-12-08 - Summary input: gaps marked in place, CJK-aware fit check, bound moved into core (senpi#4079)

### What changed

- `packages/coding-agent/src/core/compaction/compaction.ts`: the history fit check and the prompt budget (previous summary, custom instructions) use `estimateSerializedTokens`; the summary request text comes from `serializeSummarizationInput`, which marks each omitted gap where it is; the local CJK weighting copy is gone (`cjkExtraChars` is imported).
- `packages/coding-agent/src/core/compaction/compaction-execution.ts`: the same two changes for the split-turn prefix summary.
- `packages/coding-agent/src/core/compaction/overflow-retry.ts`: moved here from `extensions/builtin/compaction/`; adds `estimateSerializedTokens`, exports `cjkExtraChars`, cuts an over-budget `bashExecution` request's output, and records the origin of each cut request (`summarizationInputOrigin`).
- `packages/coding-agent/src/core/compaction/summarization-input-text.ts`: new, `serializeSummarizationInput`.

### Why

- One leading `<omitted-history>` marker misplaced the gap the bound leaves inside a long turn; a chars/4 fit check let CJK-heavy input overflow on the first billed attempt; a huge shell output as the request could never be bounded; the bound is mechanics and belongs in core.

### Why an extension could not handle it

- The core summarizer builds these requests itself.

### Expected merge conflict zones

- LOW: the fit check and prompt build in `generateSummaryWithUsage` (`compaction.ts`) and `generateTurnPrefixSummary` (`compaction-execution.ts`); the `overflow-retry.ts` import lines.

## 2026-12-07 - Projected estimate takes the request prefix (senpi#3159)

### What changed

- `packages/coding-agent/src/core/compaction/compaction.ts`: `estimateProjectedContextTokens` accepts an optional `RequestPrefix` (system prompt + active tools). When no trusted usage anchors the estimate, it counts that prefix once, in place of a persisted system snapshot; the trusted-usage branch is unchanged.

### Why

- The projection measured only the transcript, so admission missed the prompt and tool schemas the request also carries.

### Why an extension could not handle it

- The estimate is a core compaction helper used by session admission.

### Expected merge conflict zones

- LOW: the projection-only tail of `estimateProjectedContextTokens`.

## 2026-12-01 - Branch summaries never replay a policy-refused turn (senpi#7989)

### What changed

- `packages/coding-agent/src/core/compaction/branch-summarization.ts`: `prepareBranchEntries` skips every message of a turn a policy refusal ended (`refusedTurnIndexes`).

### Why

- A summary carrying the refused input makes later requests refused again (senpi#7989). Compaction reads the session projection, which already leaves those turns out; branch summaries read raw entries.

### Why an extension could not handle it

- Branch summarization is core compaction mechanics.

### Expected merge conflict zones

- LOW: `prepareBranchEntries` second pass.

## 2026-11-29 - Branch summary collection reads the session asynchronously (senpi#3968)

### What changed

- `packages/coding-agent/src/core/compaction/branch-summarization.ts`: `collectEntriesForBranchSummary` is async and awaits `getBranch` / `getEntry`, whose results now come with bodies read back from the session file.

### Why

- senpi#3968: session body reads became asynchronous so an opened session holds no entry body.

### Why an extension could not handle it

- The collector reads the session through the core `SessionManager` API whose contract changed.

### Expected merge conflict zones

- LOW: `collectEntriesForBranchSummary`'s signature and its two path reads.

## 2026-10-31 - Weight CJK text in compaction cut-point budgets (senpi#5203, fixes #4617)

### What changed

- `packages/coding-agent/src/core/compaction/compaction.ts`: the cut-point keep-budget estimate weights CJK runs instead of counting chars/4, so `keepRecentTokens` keeps about the configured tokens for CJK-heavy sessions.

### Why

- `packages/coding-agent/src/core/compaction/compaction.ts`: with chars/4, CJK sessions kept ~3x the configured tokens (#4617).

### Why an extension could not handle it

- `packages/coding-agent/src/core/compaction/compaction.ts`: the cut point is chosen inside the compaction core; no extension hook sees the budget accumulation.

### Expected merge conflict zones

- LOW: the token-estimate helpers and the cut-point loop in `compaction.ts`.

## 2026-10-30 - Check compaction values without redundant assertions (senpi#4973)

### What changed

- `packages/coding-agent/src/core/compaction/utils.ts`: use the existing tool-argument record type for file-operation tracking and conversation serialization.
- `packages/coding-agent/src/core/compaction/compaction-execution.ts`: check summary details with `satisfies CompactionDetails`.

### Why

- These values already have the required shape. The compiler now checks them without redundant assertions, and the emitted JavaScript is unchanged.

### Why an extension could not handle it

- Extensions cannot change the compile-time checks inside compaction's built-in implementation.

### Expected merge conflict zones

- LOW: the file-operation argument, tool-call serialization alias, and returned summary details.

## 2026-10-22 - Preserve message cut classification across bookkeeping (senpi#3864)

### What changed

- `packages/coding-agent/src/core/compaction/compaction.ts`: classifies a projected cut's turn boundary before backing its retained entry index over invisible metadata. Forced recovery advances to the second message cut rather than incrementing the raw entry index.

### Why

- `packages/coding-agent/src/core/compaction/compaction.ts`: invisible custom entries (extension notes, and the session-lifecycle records senpi#3864 adds) before a retained user message made the backed-up entry look like a split of the previous turn, retaining the previous assistant and preventing compaction progress. Leading metadata also made the raw-index recovery step choose the first message cut again. The metadata stays retained, but it does not define the message boundary.

### Why an extension could not handle it

- `packages/coding-agent/src/core/compaction/compaction.ts`: cut classification is core preparation shared by manual, overflow, and retry compaction.

### Expected merge conflict zones

- `packages/coding-agent/src/core/compaction/compaction.ts`: `findProjectedCutPoint` metadata backup and split-turn classification.

## 2026-10-21 - Compaction reads request context instead of query billing (omo#10792)

### What changed

- `packages/coding-agent/src/core/compaction/compaction.ts`: `calculateContextTokens` prefers the latest request's input-plus-output measurement. An explicit unknown measurement returns zero so transcript estimation supplies context; absent retains the legacy usage contract.

### Why

- `packages/coding-agent/src/core/compaction/compaction.ts`: the SDK bills overlapping internal requests cumulatively. Treating the sum as occupied context doubled percentages and triggered false compaction thresholds.

### Why an extension could not handle it

- `packages/coding-agent/src/core/compaction/compaction.ts`: core mechanics supply the common calculation to session display, RPC, admission, and extension policy; changing only one extension would leave other consumers wrong.

### Expected merge conflict zones

- LOW: `packages/coding-agent/src/core/compaction/compaction.ts`, `calculateContextTokens`. Keep the additive request snapshot preference ahead of upstream's legacy fallback.

## 2026-10-11 - Preserve cache-friendly summary hook identity (senpi#3125 delta)

### What changed

- `packages/coding-agent/src/core/compaction/compaction.ts`: cache-retaining summaries pass the caller's `onPayload` through unchanged. Only standalone, non-cache-retaining summaries use server-search exclusion.

### Why

- Source-context summaries reuse the main turn's warm prefix, including its tools and include fields; replacing the payload hook breaks that contract.

### Why an extension could not handle it

- Core constructs the summary request options before extension payload hooks run.

### Expected merge conflict zones

- The isolated summarization options and cache retention policy.

## 2026-10-11 - Exclude server search from summaries (senpi#3122 review)

### What changed

- `compaction.ts`: `completeSummarization` wraps the caller's payload hook with request-local server-search exclusion, covering ordinary and branch summaries without changing the next user turn.

### Why

- A summary does not need injected search and has no search-fallback continuation.

### Why an extension could not handle it

- Shared summary options are constructed in core before provider hooks run.

### Expected merge conflict zones

- The isolated summarization options.

## 2026-10-07 - Per-message token estimates cached behind their JSON text (senpi#2525)

### What changed

- `packages/coding-agent/src/core/compaction/compaction.ts`: `estimateTokens` memoizes per message object in a WeakMap, keyed by a key derived from the message's JSON text (`packages/coding-agent/src/core/compaction/estimate-cache-key.ts`): under Bun its length plus a 128-bit digest, so an entry holds no second copy of the text; elsewhere the exact text. Any in-place change (strings of any length, numbers, booleans, shape, the resident store's token/text swaps) misses the cache and re-estimates; building the key costs less than the estimate it guards (about 4 ms vs 6-8 ms for the previous structural fingerprint on 10k messages). A message marked transient (`markTransientMessage`, a non-enumerable symbol flag: the runner's per-turn clone when a `context` handler is undeclared, and admission's sizing probes) is estimated directly, with no key and no cache entry: a fresh clone never repeats, so caching it only added cost.

### Why

senpi#2525: the per-turn context pipeline re-estimated every message every turn; on the issue's 10k-message transcript the estimators were about 55% of run-loop time. The estimates are pure functions of message content, so a validated cache makes the per-turn cost proportional to what changed.

### Why an extension could not handle it

The estimator is core mechanics shared by the extension pipeline, admission checks, and summarization sizing; memoizing it inside one extension would leave the other callers uncached.

### Expected merge conflict zones

- `compaction.ts`: the `estimateTokens` definition.

## 2026-10-01 - A failed assistant weighs nothing in the keep budget (senpi#2480)

### What changed

- `packages/coding-agent/src/core/compaction/compaction.ts`: `findCutPoint` and `findProjectedCutPoint` weigh only the messages `keepBudgetWeighted` keeps: `dropFailedAssistantTurns` over the walked range (error/aborted assistants and the tool results only they declared). Those weigh zero; they stay valid cut points. A truncated (`length`) response keeps its weight: it is real content, and the truncated-response retry depends on where it cuts.

### Why

- A failed assistant is never sent to the provider. The second overflow-recovery rung in `agent-session.ts` compacts with `keepRecentTokens: 0`, and walking that budget back from the newest entry stopped on the rejected attempts that followed the overflowing turn, so the kept tail held only the failure and the retry had no turn to answer. Weighing them zero lands the cut on the turn being answered.

### Why an extension could not handle it

- The cut-point walk is core preparation inside `prepareCompaction()`; extensions receive the finished preparation in `session_before_compact` and cannot move where the kept tail starts.

### Expected merge conflict zones

- LOW: the token sum inside the backward walk of `findCutPoint()` and `findProjectedCutPoint()`; keep `keepBudgetTokens` as the weight function if upstream reshapes the loop.

## 2026-09-30 - Sync with upstream v0.99.1 (6a4af07d6): compaction

### What changed

- `packages/coding-agent/src/core/compaction/branch-summarization.ts`: resolved by L3b against upstream v0.99.1 (6a4af07d6): upstream constructs adopted, fork behavior kept.
- `packages/coding-agent/src/core/compaction/compaction.ts`: resolved by L3b against upstream v0.99.1 (6a4af07d6): upstream constructs adopted, fork behavior kept.
- `packages/coding-agent/src/core/compaction/utils.ts`: resolved by L3b against upstream v0.99.1 (6a4af07d6): upstream constructs adopted, fork behavior kept.

### Why

Upstream v0.99.1 (6a4af07d6) changed these paths while the fork carries its own behavior; compaction keeps the fork machinery and cache-friendly safety tokens and adopts upstream split-turn and retain-none fixes (plan D-15).

### Why an extension could not handle it

Compaction mechanics run inside the session core; the compaction extension only sets policy.

### Expected merge conflict zones

Every path listed above conflicts again where upstream edits the hunks named in its line; the fork-kept constructs named there are the anchors to preserve.

## 2026-09-16 - Bound one compaction and settle its stream inside the watchdog (#1741)

### What changed

- `packages/coding-agent/src/core/compaction/stream-watchdog.ts`: `consumeStreamWithIdleTimeout` gains an optional `settle()` callback and returns its value, awaiting the stream's final `result()` under the SAME idle and wall-clock timers as iteration (overloads keep the settle-less call sites at `Promise<void>`). Adds the compaction-wide bound `SUMMARIZATION_TOTAL_BUDGET_MS` (900,000 ms), `summarizationTotalBudgetMs(attemptOverrideMs?)`, `SummarizationTotalBudgetError`, and `createSummarizationDeadline(totalBudgetMs, now?)` whose `attemptBudgetMs()` clamps one attempt to the compaction's remaining budget and throws once nothing is left.
- `packages/coding-agent/src/core/compaction/compaction.ts`: `completeSummarization` returns the value settled inside `consumeStreamWithIdleTimeout` instead of awaiting `responseStream.result()` after the watchdog's `finally` cleared its timers.

### Why

- Issue #1741: final `result()` settlement sat outside the watchdog, so a provider whose iterator ends without a terminal `done`/`error` event parked compaction forever with no timer armed at all.
- The per-attempt budget is size-scaled (2 ms per estimated input token, 30-minute ceiling) and every retry re-arms it, so a large session's total wait grew with the very thing that made it slow. One compaction now shares a single deadline that never scales with the input; only an explicit `compaction.summarizationMaxDurationMs` override raises it.

### Why an extension could not handle it

- The watchdog is core compaction mechanics shared by the core route and the builtin extension route; an extension cannot arm a timer around a stream core owns, nor bound an operation whose attempts core and the extension split between them.

### Expected merge conflict zones

- MEDIUM: `stream-watchdog.ts` `consumeStreamWithIdleTimeout` signature and its loop exits.
- LOW: `compaction.ts` `completeSummarization` stream settlement.

## 2026-09-07 - Effective admission reserve (#7921 case 2)

### What changed

- `packages/coding-agent/src/core/compaction/compaction.ts`: resolve the effective reserve in `shouldCompact` through the shared policy resolver.

### Why

- code-yeongyu/oh-my-openagent#7921: a million-token model must reserve 40,000 tokens by default, not the raw 16,384.

### Why an extension could not handle it

- Core admission calls this predicate before extension compaction can enforce its budget. The policy imports core types only, so this runtime import introduces no cycle.

### Expected merge conflict zones

- `shouldCompact` and policy imports.

## 2026-09-07 - Stuck-overflow classification (#1422)

### What changed

- New `packages/coding-agent/src/core/compaction/stuck-overflow.ts`: `isTurnStuckOnContextOverflow(message, contextWindow)` is true for a provider overflow error and for a zero-output `length` stop that filled the window, false for a completed answer whose usage merely exceeds the window. Imported by path from `agent-session.ts` and the goal extension; the barrel stays selective.

### Why

- Overflow recovery and the goal continuation guard need one definition of "this turn cannot progress by re-sending the same context".

### Expected merge conflict zones

- None upstream; the module is fork-only.

## 2026-09-05 - Re-anchor Astra configuration updates after compaction

### What changed

- packages/coding-agent/src/core/compaction/compaction.ts: preserve the configuration-update message role at compaction boundaries.

### Why

- A compacted GPT-6 Astra session must retain the effective reasoning transition without changing the request-level cache baseline.

### Why this lives in the fork

- Compaction owns the context cut and cannot be corrected by an extension after the cut is selected.

### Expected merge conflict zones

- Compaction context selection and retained-tail assembly.

# changes.md — compaction

## 2026-09-04 - Token estimation excludes failed provider turns

### What changed

- `packages/coding-agent/src/core/compaction/compaction.ts`: `estimateContextTokens` runs the shared `dropFailedAssistantTurns` from `@earendil-works/pi-ai` on its input before anchoring on the last assistant usage and summing trailing tokens. Assistant turns with `stopReason` `error`/`aborted`, and the tool results orphaned by that drop, no longer count toward the context estimate.
- `packages/coding-agent/test/compaction.test.ts`: pins the exclusion for both failure kinds (the estimate with a failed trailing turn equals the estimate without it).

### Why

- `convertToLlm` now drops failed turns from every request, so an estimator that still counted them overstated context usage after any provider error or abort and could trigger compaction the next request did not need. The estimate must measure what is actually sent.

### Why an extension could not handle it

- The estimator is called by the core compaction admission path with raw session messages before any extension seam; an extension cannot rewrite the count the core uses to decide whether to compact.

### Expected merge conflict zones

- LOW: the head of `estimateContextTokens` in `packages/coding-agent/src/core/compaction/compaction.ts` (the `countedMessages` prelude) and the `@earendil-works/pi-ai` import line.

## Ideal-pipeline settings split out of the compaction module (2026-08-29)

### What changed

- `compaction.ts` no longer declares the compaction settings surface inline. `CompactionSettings`
  and `DEFAULT_COMPACTION_SETTINGS` move to `compaction-settings.ts`, and the knobs this branch adds
  (grace band, tool admission, reminder, reserve scaling, speculative lead) live in
  `ideal-compaction-settings.ts`, which that type composes. `compaction.ts` re-exports both names, so
  every existing importer keeps its path.

### Why

- `compaction.ts` was already far past the module size ceiling, and the project rule forbids growing
  a file that is already over it. Splitting the settings surface by responsibility keeps the added
  knobs out of an oversized module instead of appending to it.

### Why an extension could not handle it

- The settings shape is the contract the builtin compaction extension and the session manager both
  resolve against; an external extension cannot introduce fields that core admission reads before
  any extension runs.

### Expected merge conflict zones

- Upstream edits to the `CompactionSettings` interface or to `DEFAULT_COMPACTION_SETTINGS` now land
  in `compaction-settings.ts` rather than in `compaction.ts`.

## Compaction re-diverges from upstream dcd4619 (2026-08-25)

### What changed

- `packages/coding-agent/src/core/compaction/compaction.ts` keeps the fork compaction pipeline:
  image/text content handling in summaries, the retry surface (policies plus callbacks), and the
  fork's transport-aware message conversion, re-asserted after this sync's resolution regressed it.

### Why

These are fork-owned product surfaces (senpi branding, provider wire behavior, fork runtime features) that upstream does not carry; the sync must re-assert them on top of upstream's tree.

### Why this lives in the fork

The divergence lives in core wiring, package identity, or build plumbing that executes before any extension loads, so no extension hook can express it.

### Expected merge conflict zones

- The summarization request assembly and retry wiring inside
  `packages/coding-agent/src/core/compaction/compaction.ts`.

## 2026-08-20 - Ignore implausible billed usage for compaction threshold

### What changed

- `packages/coding-agent/src/core/compaction/compaction.ts`: adds `resolveThresholdContextTokens`. If the local estimate is at least 50k and billed usage is more than 8× that estimate, compact against the estimate; otherwise use `max(usage, estimate)`.

### Why

- Cursor dashboard-cumulative cacheRead can be millions while the live window is ~150k. Folding that into the threshold forced a useless compact and a 0-token `resource_exhausted`.

### Why an extension could not handle it

- Compaction threshold math runs in core before any extension compaction hook is consulted.

### Expected merge conflict zones

- `packages/coding-agent/src/core/compaction/compaction.ts` `resolveThresholdContextTokens`

## Summarization request identity, watchdog, and summary-safe filtering after the 59a71b23 pin (2026-08-19)

### What changed

- `packages/coding-agent/src/core/compaction/compaction.ts`: `completeSummarization()` keeps the fork's
  affinity/request-identity split instead of upstream's single routing id. Upstream (pin
  `59a71b235dadb4ad0d67557a8abb0aaa093e68b4`) sets `sessionId: options.sessionId ?? uuidv7()`; the fork sets
  `affinitySessionId: options.affinitySessionId ?? options.sessionId` and always mints a fresh `sessionId` per
  request, so provider affinity follows the caller's session while each summary request stays its own identity.
  The same function keeps the fork's request-local `AbortController` plus `consumeStreamWithIdleTimeout()`
  (`DEFAULT_SUMMARIZATION_IDLE_TIMEOUT_MS` / `DEFAULT_SUMMARIZATION_MAX_DURATION_MS`) over `streamSimple`, so a
  stalled summarization is torn down without aborting the caller's signal.
- `compaction.ts` also keeps: `extraBody`/`sessionId`/`transformContext` parameters through `generateSummary()`,
  `generateSummaryWithUsage()`, `compact()`, and `generateTurnPrefixSummary()`; `contentTextForSummary()` in place
  of `contentText()`; context-excluded custom-message filtering (`contextMessagesForCompactionEntry()`,
  `filterContextExcludedMessages()`) across cut-point scanning and token estimation; base64-run weighting in
  `estimateTokens()`; `prepareCompaction(forceProgress, allowSummaryOnly)`; and the fork compaction settings
  (speculative, restoration, idle) on `CompactionSettings`/`DEFAULT_COMPACTION_SETTINGS`.
- `packages/coding-agent/src/core/compaction/branch-summarization.ts`: keeps the `session_before_compact`
  emission for branch summaries (`reason: "branch"`, fresh `requestId`, synthesized `CompactionPreparation` via
  `createBranchCompactionPreparation()`, cancel and precomputed-summary handling), `extraBody` on
  `GenerateBranchSummaryOptions` with the env-carrying `BranchSummaryStreamOptions`, context-excluded custom
  entries skipped in `getMessageFromEntry()`, and `contentTextForSummary()` for the produced summary text.

### Why

- Upstream's centralized summary-request path reuses the caller's session id as the routing id; the fork's
  providers key prompt-cache affinity and per-request identity separately, so collapsing them would either move a
  summary onto the main turn's cache identity or lose affinity entirely. The watchdog, summary-safe content
  extraction, and context-exclusion filters exist because fork sessions carry provider-native replay blocks and
  fork-only custom messages that must never enter or stall a summarization request.

### Why an extension could not handle it

- These are the core fallback summarization paths: they run exactly when no extension returned a compaction
  result, and the branch-summary hook is emitted from inside `generateBranchSummary()` itself.

### Expected merge conflict zones

- MEDIUM: `completeSummarization()` request-option construction and the produce/watchdog body — upstream edits
  this function whenever it changes caching or routing; keep `affinitySessionId` plus the fresh `sessionId`.
- LOW-MEDIUM: the trailing parameter lists on the four public summary functions; the
  `session_before_compact` block in `branch-summarization.ts`.

## Repository audit baseline for the compaction tracker (2026-08-17)

### What changed

- This entry is the canonical inventory for the repository-wide changes.md audit (`scripts/audit-changes-md.mjs`, pin
  `914cf1472e715297caa30db4b9535d534a9eb718`). The audited production paths whose exact nearest tracker is this file:
  `packages/coding-agent/src/core/compaction/compaction.ts`,
  `packages/coding-agent/src/core/compaction/branch-summarization.ts`, and
  `packages/coding-agent/src/core/compaction/utils.ts`.

### Why

- The audit requires every upstream-owned production divergence to be covered by one entry with all four canonical
  sections in its exact nearest tracker; `utils.ts` divergence predated the gate and had no entry naming it.

### Why an extension could not handle it

- Tracker coverage is repository policy enforced by repository scripts before any extension loader exists.

### Expected merge conflict zones

- NONE: this tracker merges to `ours`; the inventory names pin-relative paths so it survives edits below.

## Summary content normalization and apply_patch file operations (2026-08-17)

### What changed

- `utils.ts`: new `contentTextForSummary()` extracts text from content that may retain provider-native replay blocks
  by filtering `providerNative` blocks out of a copy before `contentText()`; `serializeConversation()` uses it for user,
  assistant, and tool-result arms. Provider-native blocks stay on the persisted message for same-provider replay and
  are never mutated.
- `utils.ts`: `extractFileOpsFromMessage()` recognizes `apply_patch` calls — patched paths extracted from the patch
  text via `extractPatchedPaths()` are recorded as edited — and each tool arm validates its own argument shape
  instead of sharing one pre-checked `path` variable.

### Why

- Provider-native blocks are outside `pi-ai`'s portable `contentText` contract, so summarization either cast them
  away or crashed; apply_patch mutations were invisible to the file-operation lists that summaries use to describe
  what the compacted history changed on disk.

### Why an extension could not handle it

- These helpers run inside the core compaction fallback (`compact()` with no extension result) and inside branch
  summarization before any extension hook can substitute content.

### Expected merge conflict zones

- LOW: `utils.ts` `extractFileOpsFromMessage()` switch and the `contentTextForSummary()` helper; the
  `gpt-apply-patch` import is a fork-only dependency direction.

## Summarization request options: extra body, session affinity, env (2026-08-17)

### What changed

- `compaction.ts`: `generateSummary()`, `generateSummaryWithUsage()`, `compact()`, and `generateTurnPrefixSummary()`
  accept `extraBody` (merged into the outgoing provider payload) and `sessionId`; `createSummarizationOptions()`
  passes `extraBody` and sets `affinitySessionId` from the session id.
- `compaction.ts`: `completeSummarization()` keeps summary requests standalone — `cacheRetention: "none"`, a fresh
  `sessionId` per request, affinity inherited from the caller's session — and its option type is
  `SimpleStreamOptions & { env }` so provider-scoped environment values ride the request.
- `branch-summarization.ts`: `GenerateBranchSummaryOptions` gains `extraBody` alongside `env`, and the branch-summary
  stream options carry the same environment typing.

### Why

- Summaries are one-shot requests: they must not write cache entries nothing will reuse, they must be attributable
  to the session that produced them, and fork providers need per-request body fields (routing, affinity) applied to
  the summarization request exactly as to main turns.

### Why an extension could not handle it

- The core fallback summarization request is dispatched inside `compact()` where extensions that returned no result
  never see the request; option plumbing at this seam is the only path those requests have.

### Expected merge conflict zones

- LOW-MEDIUM: the option-parameter lists on the four public functions (upstream adds parameters here periodically);
  re-apply the trailing `extraBody`/`sessionId` parameters on sync.

## Cut-point fallback, forced progress, and summary-only regeneration (2026-08-17)

### What changed

- `compaction.ts`: `findCutPoint()` falls back to the last valid cut point when the token budget is exceeded before
  any cut point exists at or after the scan index (previously it returned the boundary start and prepared nothing);
  the backward cut-extension scan also stops at context-excluded custom entries.
- `compaction.ts`: `prepareCompaction()` accepts `forceProgress` — when the natural cut point equals the boundary
  start, it advances to the next valid cut point and recomputes the split-turn window — and `allowSummaryOnly`, which
  permits regeneration of an existing summary even when no new messages would otherwise be summarized.

### Why

- Overflow recovery and retry-fallback model switches need a compaction that provably shrinks the next prompt:
  without the fallback, a session whose kept-window landed before the first cut point could not compact at all, and a
  model switch to a smaller context window could not regenerate an oversized summary.

### Why an extension could not handle it

- Cut-point selection and preparation are pure core functions feeding both the extension hook
  (`session_before_compact`) and the core fallback; the admission gates compare against these results.

### Expected merge conflict zones

- MEDIUM: `findCutPoint()` scan loop and `prepareCompaction()` cut-point block; keep the fallback and the
  `forceProgress`/`allowSummaryOnly` parameters together with their admission callers in `agent-session.ts`.

## Extension context transform for summarization sources (2026-08-17)

### What changed

- `compaction.ts`: `generateSummaryWithUsage()` and `compact()` accept `transformContext`; `transformSummarySource()`
  runs it over the previous summary (injected as a sentinel message with a unique negative timestamp) plus the current
  messages, then splits the transformed previous summary back out and re-serializes it for the `<previous-summary>`;
  untransformed paths are unchanged.

### Why

- Providers and extensions that rewrite context (sanitization, format conversion, provider-native replay) must apply
  the same transform to what compaction summarizes, or the summary and the kept window diverge from what the provider
  actually saw.

### Why an extension could not handle it

- The transform must wrap the exact message array handed to the summarization request inside core; the
  `session_before_compact` hook replaces summary content but cannot transform the source window itself.

### Expected merge conflict zones

- LOW: `transformSummarySource()` and the two call sites; the sentinel-timestamp scheme is fork-owned.

## Wall-clock budget includes provider stream acquisition (2026-07-28)

### What changed

- `stream-watchdog.ts`: `consumeStreamWithIdleTimeout()` now accepts a promised stream and starts its absolute
  duration budget before waiting for that promise to resolve.
- `compaction.ts`: `completeSummarization()` passes the provider stream promise directly into the watchdog instead of
  awaiting connection setup outside the protected interval.

### Why

- A provider adapter that never returned its event stream left compaction permanently stuck before either the idle or
  wall-clock watchdog existed. The request-local abort controller and normal compaction failure cleanup now run after
  the same 120s bound whether the provider stalls before or after stream creation.
- Session `019fa809-5ef4-7db3-bdc3-048da7e0fd9d` exposed the user-visible failure mode: the TUI stayed in compaction
  long enough to appear permanently frozen while provider-side summarization work held the session lifecycle open.

### Expected merge conflict zones

- LOW: `stream-watchdog.ts` around promised-stream acquisition.
- LOW: `compaction.ts` around the `completeSummarization()` stream setup.

## Wall-clock budget for summarization streams (2026-07-28)

### What changed

- `stream-watchdog.ts`: `consumeStreamWithIdleTimeout()` accepts an optional `maxDurationMs` and throws the new
  `StreamDurationBudgetError` when one stream outlives it. The budget is a single absolute deadline for the whole
  stream, not a per-read timer, and it is cleared alongside the idle timer. Caller aborts still win over the budget.
- `DEFAULT_SUMMARIZATION_MAX_DURATION_MS` = 120s, applied by `compaction.ts` `completeSummarization()` and the
  extension's `speculative.ts` request path. `retryAssistantCall` applies it per attempt.

### Why

- The idle watchdog only catches a *silent* connection. A summarization stream that keeps trickling events stays
  under the 300s idle budget indefinitely, and that work is serialized on `AgentSession`'s agent-event queue, which
  `beforeToolCall` waits on before every tool prepare. A live-but-slow summarization therefore froze a whole session:
  tool results withheld at the parallel-batch barrier, typed input queued, TUI stuck on "Working", recoverable only by
  ESC (which releases compaction before the run signal in `_abortActiveAgentAndRetry`).
- Observed in a real session: two freezes of 241s and 208s, both under the idle cap, on a session whose earlier
  auto-compaction had already blocked the same queue for 44s.

### Expected merge conflict zones

- LOW: `stream-watchdog.ts` around the contender race in `consumeStreamWithIdleTimeout()`.
- LOW: `compaction.ts` around the `consumeStreamWithIdleTimeout` call in `completeSummarization()`.

## Lifecycle ownership and required-admission safety (2026-07-23)

### What changed

- `lifecycle.ts` now owns the active compaction controller together with reducer transitions, so feedback from an older
  generation cannot progress or terminate a newer one. Feedback-only cancellation emits one terminal
  `compaction_end`, and accepted compactions emit their terminal event before `session_compact` handlers can start
  another generation.
- Extension contexts retain the signal returned by `beginCompaction()` and supply it to legacy `updateCompaction()` /
  `endCompaction()` calls that omit one. Core accepts feedback mutations only from the current signal.
- Provider admissions now share one required-compaction gate for prompt preflight, extension-triggered turns, and
  next turns. Silent provider overflow and threshold-required compaction synchronously stop agent-core's
  post-`agent_end` queue drain so only an accepted `AgentSession` recovery may resume queued work, and overflow can
  force a split-turn preparation when keeping the only oversized prompt would otherwise leave no compactable source.
- Compaction rejects stale source snapshots with `stale-revision` before the durable entry append.
- Retry fallback model changes invalidate prior-model compaction and re-check the selected model's context window.
  Summary-only re-compaction is allowed only for this retry boundary.
- Assistant history is classified around the latest compaction by persisted branch order; an older payload timestamp
  cannot hide a message whose entry was appended after the compaction boundary.
- Execution routes pass their own controller into core compaction; an auto request supersedes unrelated feedback
  instead of inheriting/promoting its controller and leaving outer compaction state stuck.
- The one-turn post-compaction and post-retry stale-usage exemptions are shared across synchronous queue ownership,
  asynchronous checking, and admission resampling, while explicit provider overflow is never exempt.

### Why

A late extension completion could overwrite fresh feedback, and some continuation routes skipped required compaction.
Compacting a source that changed during summary generation could also append a stale checkpoint over intervening work.

### Expected merge conflict zones

- LOW: `lifecycle.ts` and the compaction admission calls in `agent-session.ts`.

## Operation lifecycle reducer (2026-07-23)

### What changed

- `lifecycle.ts` adds the pure `idle` / `running` / `completed` / `failed` / `aborted` transition model used by
  `AgentSession`, including monotonic generations, feedback-to-execution promotion, and stale terminal-event rejection.

### Why

- Compaction completion must remain observable after controllers are released, while delayed work from an older
  generation must not overwrite the active operation.

### Expected merge conflict zones

- NONE: `lifecycle.ts` is a new fork-owned module.

## Summarization stream idle watchdog (2026-07-21)

### What changed

- `stream-watchdog.ts` (new, fork-owned): `consumeStreamWithIdleTimeout()` drains an event stream
  and throws `StreamIdleTimeoutError` when no provider event arrives within the idle budget
  (default 300s, `DEFAULT_SUMMARIZATION_IDLE_TIMEOUT_MS`, matching the agent stream idle-timeout
  default). On trip it aborts a request-local controller and returns the iterator; caller aborts
  end the wait quietly so ESC still reads as the stream's own aborted result.
- `compaction.ts` `completeSummarization()`: both the `streamSimple` and custom-`streamFn` routes
  now consume the summarization stream through the watchdog under a request-local
  `AbortController` linked to the caller's signal, instead of awaiting `completeSimple()` /
  `stream.result()` with no bound.

### Why

Local compaction summarization had no timeout at any layer: a stalled provider/gateway connection
hung the session on "Compacting…" forever (observed: 11+ minutes, recovered only by ESC abort).
The agent loop has had this protection for main turns (`StreamIdleTimeoutError` in
packages/agent); this ports the same guarantee to compaction requests.

### Why extension system couldn't handle this

- The core `compact()` fallback route (`session_before_compact` handlers returning no result)
  dispatches its own summarization request inside core; extensions cannot bound a request they
  never see.

### Expected merge conflict zones

- MEDIUM: `compaction.ts` around `completeSummarization()` and the pi-ai/compat import
  (`completeSimple` → `streamSimple`).
- NONE: `stream-watchdog.ts` is a new file.

## Base64-aware token estimation (2026-07-18)

### What changed

- `compaction.ts`: `estimateTokens()` now weights long unbroken base64-ish runs (512+ chars of `[A-Za-z0-9+/=_-]`) at
  ~1 token per character instead of the chars/4 prose heuristic. Applied to string/text-block content, tool-call
  arguments, and bash output via a shared `weightedChars()` helper.

### Why

- Providers tokenize base64 near 1 token/char. A tool result carrying a ~1 MB inline screenshot data URL estimated at
  ~256K tokens while Anthropic counted ~1M, so pre-flight compaction never triggered and the provider rejected the
  request (`prompt is too long: 1029893 tokens > 1000000 maximum`). Real reproducer: session
  `019f711b-587a-75ba-9eda-48fd5b2c2c01` (compaction recorded `tokensBefore: 319506` for a context the provider
  counted at 1.03M).

### Why extension system couldn't handle this

- `estimateTokens()` is core and feeds `estimateContextTokens()`, which `agent-session.ts` uses for the pre-prompt
  compaction gate before any extension sees the turn.

### Expected merge conflict zones

- LOW: `compaction.ts` around `estimateTextAndImageContentChars()` and the `estimateTokens()` switch arms. Keep the
  weighting applied to every text surface the estimator counts.

## Split-turn compaction serialization sync (2026-07-02)

### What changed

- `compaction.ts`: accepted upstream serialization of split-turn compaction summaries so single-concurrency providers do
  not receive overlapping generations.

### Why

- Split-turn compaction can be triggered while the session is still processing summary work. Serializing those summaries
  avoids provider-side 429/concurrency failures and keeps compaction state deterministic.

### Why extension system couldn't handle this

- The serialization boundary is inside core compaction preparation/execution. Extensions can provide or observe
  summaries, but they cannot serialize the underlying core summary request queue from outside.

### Expected merge conflict zones

- LOW: `compaction.ts` around summary generation scheduling and split-turn helper calls.

## Plugsuit-style Threshold Foundation (2026-04-28)

### What changed

- `compaction.ts`: Added speculative compaction settings fields (`speculativeEnabled`, `speculativeFraction`, `speculativeCooldownMs`) to `CompactionSettings` and defaults.
- `extensions/builtin/compaction/policy.ts`: Removed the 0.78 OMO threshold floor. Effective threshold now follows the adaptive plugsuit-style tiers directly (0.45/0.50/0.55/0.60/0.65), with yield adjustment clamped to the existing 0.4-0.7 adaptive range.
- `extensions/builtin/compaction/policy.ts`: Added `SPECULATIVE_FRACTION`, `shouldStartSpeculativeCompaction()`, `computeEffectiveKeepRecentTokens()`, and `isAtHardLimit()` for later speculative/emergency phases.
- `settings-manager.ts`: Resolved compaction settings now include speculative and restoration fields.
- `extensions/builtin/compaction/index.ts` and `speculative.ts`: Builtin compaction uses resolved settings from `ExtensionContext` instead of hardcoded defaults for before-turn threshold checks and snapshot preparation.

### Why

- Plugsuit starts compaction much earlier than the OMO 78% floor. Keeping the floor made senpi's auto-compaction late and mostly reactive.
- Removing the floor alone is unsafe for small context windows because the default `keepRecentTokens` (20000) can exceed the useful compactable range. The effective keep-recent cap prevents early thresholds from producing empty preparations.
- Speculative and emergency phases need stable policy functions and settings keys before they can be wired safely.

### Why extension system couldn't handle this

- The policy constants live in the builtin compaction extension and must be shared by unit tests, speculative snapshots, and future emergency pruning.
- Resolved settings are owned by core `SettingsManager`; builtin extensions needed a typed `ExtensionContext` reader to avoid bypassing user `settings.json`.

### Modified upstream files

- `compaction.ts` — additive `CompactionSettings` fields and defaults.
- `settings-manager.ts` — resolved setting defaults for new compaction fields.

### Expected merge conflict zones

- LOW: `compaction.ts` settings interface/defaults.
- MEDIUM: `settings-manager.ts` `CompactionSettings` and `getCompactionSettings()` if upstream changes settings shape.

### Migration notes

- Preserve the invariant that adaptive threshold and effective keep-recent cap are updated together. Do not reintroduce a hard floor without also proving small-context compaction can still prepare non-empty summaries.

## prepareCompaction Rejects Empty Summarization (2026-04-28)

### What changed

- `compaction.ts`: `prepareCompaction()` now returns `undefined` when both `messagesToSummarize` and `turnPrefixMessages` are empty.
- `_executeCompaction()` (unchanged) reaches its existing "Nothing to compact (session too small)" error path, which surfaces as a clear failure instead of silently invoking the LLM with an empty `<conversation>` block.

### Why

When `keepRecentTokens` (default 20000) is larger than the total session token count, `findCutPoint` defaults to the first valid cut point and then `findCutPoint`'s backward scan extends the cut all the way to entry 0 (model_change / thinking_level_change). The result was a preparation with `messagesToSummarize: []`, `turnPrefixMessages: []`, and `firstKeptEntryId` pointing at the very first non-message entry. The new builtin compaction extension then called the LLM with an empty `<conversation></conversation>` block and the 9-section prompt's R2 rule ("If a section has no content, write 'None.'") forced the model to emit `None.` for every section. That all-`None.` summary was persisted as a real compaction entry, **destroying the conversation that should have been summarized**.

A real reproducer: `~/.senpi/agent/sessions/--Users-yeongyu-local-workspaces-senpi-mono--/2026-04-28T01-50-51-950Z_*.jsonl` contains two consecutive compactions on a tiny Kimi K2.6 hello session, both stored as all-`None.` summaries with `tokensBefore` of 11527 and 11690.

### Why extension system couldn't handle this

`prepareCompaction()` is core; it computes the cut point, the messages to summarize, and the previous summary. Extensions can override the summary content via `session_before_compact`, but they cannot decide whether the core preparation step itself should reject the request. Without this guard in core, every extension and the upstream fallback `compact()` call would have to repeat the same emptiness check.

### Modified upstream files

- `compaction.ts` — `prepareCompaction()` returns `undefined` when there is nothing to summarize.

### Expected merge conflict zones

- LOW: `compaction.ts` `prepareCompaction()` is rarely changed upstream. The guard is a small additive check immediately before the final return; conflict resolution is to keep the guard and apply it after upstream's preparation logic computes `messagesToSummarize` / `turnPrefixMessages`.

### Migration notes

If upstream changes `prepareCompaction()` to compute additional summary inputs (for example a separate "trailing reminders" array), extend the emptiness guard to include them. The invariant: never return a defined `CompactionPreparation` whose total summarizable content is empty.

## Branch Summarization Routes Through Compaction Hook (2026-04-27)

### What changed

- `branch-summarization.ts`: `generateBranchSummary()` now emits `session_before_compact` with `reason: "branch"` before the default branch prompt path when an extension runner is provided.
- `branch-summarization.ts`: Branch entries are converted into an equivalent `CompactionPreparation` object for extensions.
- `branch-summarization.ts`: Extension `{ compaction: CompactionResult }` responses override the branch summary; `{ cancel: true }` aborts branch summarization.

### Why

- Branch summary was a separate route with a different prompt and no Critical Context section, causing the 9 inconsistencies the user listed.
- Routing through `session_before_compact` lets the builtin extension provide one canonical 9-section prompt across all 6 routes.
- The existing `BRANCH_SUMMARY_PROMPT` remains the fallback when no extension overrides.

### Why extension system couldn't handle this

The branch summarization path did not emit a compaction event before building its default prompt. Extensions can only replace branch summary content after this seam exists in core.

### Modified upstream files

- `branch-summarization.ts` — emits `session_before_compact` for branch summaries and accepts extension-provided compaction summaries.

### Expected merge conflict zones

- LOW: `branch-summarization.ts` is rarely touched upstream. If upstream changes branch summary preparation, keep the hook emission before default prompt construction and update the `CompactionPreparation` mapping to match the new data flow.

### Migration notes

If upstream changes branch summary preparation or adds new branch summary data sources, keep the `session_before_compact` hook emission before default prompt construction and update the `CompactionPreparation` mapping to match the new data flow. The `BRANCH_SUMMARY_PROMPT` fallback must remain intact for sessions without the compaction extension.

## 2026-09-03 - Preserve compaction request identity without forcing tool choice

### What changed and why

- Removed the unconditional `toolChoice: "none"` from `completeSummarization` while retaining senpi cache retention, affinity/session identity split, retry, and watchdog behavior.

### Why

- Providers without tools can reject a tool-choice directive even though summarization does not require it; provider-specific tool-call refusal remains owned by the speculative-summary extension.

### Why an extension could not handle this

- The request options are assembled at the shared core summarization choke point before extensions can affect the provider call.

### Expected merge conflict zones

- `compaction.ts` around `completeSummarization` request option construction.

## 2026-09-06 - Support an optional compaction summarization model

### What changed

- `packages/coding-agent/src/core/compaction/compaction.ts`: extends the exported compaction settings contract with an optional `model` provider/model override.

### Why

- Claude SDK OAuth sessions need an explicit senpi summarization model escape hatch when SDK-native compaction does not fire.

### Why an extension could not handle it

- The settings type is consumed by core compaction execution and must be part of the shared compaction contract before extension hooks run.

### Expected merge conflict zones

- `packages/coding-agent/src/core/compaction/compaction.ts` settings type re-export near the module imports.

## 2026-09-08 - Scale the summarization duration budget with the input size

### What changed

- `stream-watchdog.ts`: new `summarizationMaxDurationMs()` computes the per-attempt wall-clock budget as the larger of the 120s floor and 2ms per estimated input token, clamped to a 30-minute cap, with an optional explicit override.
- `compaction.ts`: `completeSummarization()` estimates the context being summarized and applies the scaled budget instead of the fixed `DEFAULT_SUMMARIZATION_MAX_DURATION_MS`; `generateSummary()` and `generateSummaryWithUsage()` accept an optional override that flows from the resolved compaction settings.
- `compaction-execution.ts`: `compact()` forwards `settings.summarizationMaxDurationMs` to history and turn-prefix summaries.
- `compaction-settings.ts`: the resolved settings contract gains the optional `summarizationMaxDurationMs` override.
- `compaction-settings-access.ts` / `compaction-settings-resolver.ts`: new optional `compaction.summarizationMaxDurationMs` setting; non-positive and non-finite values fall back to the adaptive default.

### Why

- #1068: a 257k-token session summarization on a slower provider exceeds the hardcoded 120s budget while still streaming, so every compaction attempt is rejected and the session cannot drop below its compaction threshold. At a 1M context window the automatic threshold fires only when the summarizable input is already hundreds of thousands of tokens, so the fixed 120s budget guarantees failure exactly when compaction becomes mandatory.

### Why an extension could not handle it

- `completeSummarization()` is the shared core choke point for every summarization stream; the extension policy layer reaches it only through this function's options, and the budget must apply per attempt inside the core watchdog.

### Expected merge conflict zones

- LOW: `compaction.ts` around `completeSummarization` and the `generateSummary*` signatures.
- LOW: `compaction-settings.ts`, `compaction-settings-access.ts`, and `compaction-settings-resolver.ts` settings contracts.

## 2026-09-12 - Upstream sync (upstream/main@71dca871) integration repairs

### What changed

- `packages/coding-agent/src/core/compaction/branch-summarization.ts`: fork `BranchSummaryStreamOptions` (`extraBody`, `extensionRunner` emitting `session_before_compact`, `CompactionPreparation` hand-off, `randomUUID` entry ids) unioned with upstream's `maxTokens = min(4096, model.maxTokens)` clamp and its `getSummarizationFailure` routing so length-capped summaries become typed errors.

### Why

- Branch summaries must go through the fork's extension hook and payload options while honoring upstream's output cap and failure classification.

### Why an extension could not handle it

- The summarization request is built inside core before `session_before_compact` fires; an extension can veto it but not change its budget or error typing.

### Expected merge conflict zones

- MEDIUM: `generateBranchSummary` option plumbing and the `streamSimple`/`streamFn` call.

## 2026-10-23 - Bound the core summarizer input to the model window (senpi#4032)

### What changed

- `packages/coding-agent/src/core/compaction/compaction.ts`: `generateSummaryWithUsage`, on the standalone (non cache-friendly) path, bounds the serialized history with the builtin compaction's rule when the request would not fit the window: `boundSummarizationInput` (0.6 of the window, oldest messages first; the newest message is kept if bounding would leave nothing), and on a provider context overflow it retries with `shrinkSummarizationInputForOverflowRetry` under `allowOverflowRetry`, throwing `SummarizationOverflowExhaustedError` when exhausted. A request that already fits is sent unchanged. When bounding or the shrink-retry drops the oldest history, the summarized conversation opens with `<omitted-history messages="N" />`, so the summary records the gap rather than losing it silently; the fit check counts the summarization system prompt and the request wrappers too.

### Why

- The core summarizer summarized every message it compacts in one unbounded request. After an overflow, or for a required pre-prompt compaction, that history is close to the window by construction, so the summary request overflowed the same window and the compaction (and with it overflow recovery) could never succeed.

### Why an extension could not handle it

- The summary request is built and sent inside core `generateSummaryWithUsage`; `session_before_compact` can replace the whole compaction but cannot bound core's own request.

### Expected merge conflict zones

- MEDIUM: `generateSummaryWithUsage` around the prompt build and `completeSummarization` call (now a bounded retry loop), and the `overflow-retry.ts` import.

## 2026-10-23 - Bound the split-turn prefix summary to the model window (senpi#4079)

### What changed

- `packages/coding-agent/src/core/compaction/compaction-execution.ts`: `generateTurnPrefixSummary`, on the standalone (non cache-friendly) path, bounds the turn prefix with `boundSummarizationInput` when the request would not fit the window, retries on a provider context overflow with `shrinkSummarizationInputForOverflowRetry` under `allowOverflowRetry`, and throws `SummarizationOverflowExhaustedError` when exhausted, exactly like the history summary (senpi#4032). The turn's request is always kept; its oldest tool steps go first, and the conversation opens with `<omitted-history messages="N" />` when steps were left out. A request that already fits is sent unchanged. The shared bound changes the history summary of `generateSummaryWithUsage` (senpi#4032) the same way: once the history before the last turn is gone, it prunes that turn's oldest tool steps and keeps its request. When the request alone is over the budget, its text is cut to fit (never dropped), so a giant pasted prompt still compacts.
- `packages/coding-agent/src/core/compaction/compaction.ts`: `generateSummaryWithUsage` drops its own empty-bound fallback (`summarizedMessages.slice(-1)`), because `boundSummarizationInput` now never returns an empty list; both summary paths rely on the shared helper for that.

### Why

- When the compaction cut lands inside one long turn, the turn's prefix is summarized in its own request, and that request was unbounded. A single turn close to the window made it overflow, so the compaction failed and the next prompt threw `RequiredCompactionError`: such a session could never compact.

### Why an extension could not handle it

- The turn prefix request is built and sent inside core `generateTurnPrefixSummary`; `session_before_compact` can replace the whole compaction but cannot bound core's own request.

### Expected merge conflict zones

- MEDIUM: `generateTurnPrefixSummary` around the prompt build and `completeSummarization` call (now a bounded retry loop), and the `overflow-retry.ts` import.
