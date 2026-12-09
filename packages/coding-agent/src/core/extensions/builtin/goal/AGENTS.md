# builtin/goal

Builtin extension #30. Persistent per-thread **goal** tracking, ported from standalone
`pi-goal` with **zero dependency on it** and **budget-driven behavior fully removed**.
Registers codex-aligned `create_goal` / `update_goal` / `get_goal` plus `/goal`, persists one
goal per thread, re-engages the agent via hidden continuation prompts. 34 `.ts` files, flat;
`changes.md` is the fork tracker.

## FILES (by cluster)

- **Entry/registration**: `index.ts` (441 LOC; lifecycle, accounting, UI),
  `tool-registration.ts`, `command-registration.ts`, `command.ts`.
- **Domain/persistence**: `types.ts` (Goal, statuses, inert `tokenBudget`), `store.ts`
  (serialized mutations), `persistence.ts` (atomic writes, legacy migration),
  `validation.ts`, `errors.ts`.
- **Continuation**: `monitor-continuation.ts` (603 LOC — timers, wake sources, direct-input
  holds, cache-warm scheduling, admission, recovery, disposal) plus `continuation.ts`,
  `lifecycle-helpers.ts`, `direct-input-lifecycle.ts`, `agent-end-continuation.ts`,
  `continuation-recovery.ts`, `reload-reengagement.ts`, `session-start-continuation.ts`
  (trailing-continuation read plus the wake a goal gets when its session opens).
- **Prompt/format**: `prompt.ts` (untrusted-objective + completion audit), `format.ts`,
  `todo-gate.ts`, `todo-owed-backstop.ts` (no-goal turn-end backstop), `last-assistant-message.ts`,
  `terminal-provider-error.ts`.
- **UI/tickers**: `ui.ts` (footer segment), `elapsed-ticker.ts`, `wait-ticker.ts`,
  `wait-progress.ts`, `cache-warm.ts`, `cache-warm-renderer.ts`.

## NO BUDGET-DRIVEN BEHAVIOR

The deliberate divergence from `pi-goal` / codex `ext/goal`. `Goal` may persist an optional
`tokenBudget` **only** as inert legacy metadata; the tools neither
create nor interpret it. No `budgetLimited`/`usageLimited` status, no budget-limit continuation,
no budget-driven transition. `tokensUsed`/`timeUsedSeconds` are display-only. Status is
`active | paused | blocked | complete`; `blocked` carries `blockedReason`/`blockedAt` and
suppresses continuations.

## CONTINUATION POLICY

Admission guards: consecutive-continuation cap of 8 (persisted), stale-signature check on
immediate re-entry, single-flight latch, and the no-progress guard (60 counted continuations
without a new successful tool effect (a call/result fingerprint unlike the last 256; results mask timestamps/durations/ids, non-mutating calls mask argument numbers), a todo change, or human input — typed or from a `human_input`
monitor; persisted, monitor-delayed exempt). There is no fixed total cap (omo#10280). From the 3rd consecutive toolless turn the prompt
gains a `<goal_stall_check>` prefix — monitor-flavored bullets while monitors are active,
generic recovery bullets otherwise. Accepted direct input disarms a pending continuation; a
clean accepted user turn arms a visible 10-second grace countdown before the Goal resumes.
Mechanically blocked Goals reactivate on accepted input, including admitted steering. A
`length` stop gets exactly one truncation recovery, then blocks.
A turn whose tool calls all fail (every grep finds nothing, every test run errors) counts toward the
no-progress guard on purpose: failing is never progress (senpi#3580). The result-noise mask and the tool-kind
argument rule are documented next to `VOLATILE_RESULT_TOKEN` and `MUTATING_TOOL_NAMES` in `continuation.ts`.

A terminal (`willRetry` false, not system-owned) provider error keeps the Goal active and
queues one guarded `providerRecovery` continuation after `agent_settled`, except a terminal
401/403 (`terminalProviderAuthFailure`, #2293) or policy rejection (#1520): those block on the
first hit. The auth block is mechanical (a new user message resumes after the user fixes the
login); the policy block is not. `fallbackExhausted` replaces recovery only after limit-shaped
ladder exhaustion (senpi#3709): one `providerRetry` at the soonest future reset, plus 1 s
(no 6 h cap). Outage-only exhaustion retains immediate recovery and provider backoff.

A refusal for a usage or rate limit (`isLimitRefusal`: a `rate_limit`/`quota` diagnostic or a
status-only 429) and every limit-exhausted ladder is a **limit wait** (senpi#4085). The refused
turn ran no model work, so its wake neither counts toward nor is denied by the consecutive cap
and the no-progress guard. Each re-check waits for the stated reset (a lane refusal's wake is
capped at 6 h, an exhausted ladder's is not) but never less than the provider backoff, 15 s
doubling to 30 min; a ladder that named no reset waits the backoff alone and no longer parks
until input. After `GOAL_LIMIT_WAIT_WAKE_LIMIT` (48) re-checks in a row the goal stays `active`
but parks (`goal_limit_wait_parked`) until a sign-in, an account block reset or input.
`accounts_changed` with a `login`/`reset` remedy fires an armed or parked limit wait at once.

A terminal *system* error preserves the active Goal: schedule the live monitor wait, or queue a
guarded hidden `systemRecovery` continuation after `agent_settled` (staging preserves late user
cancellation; canceling releases the single-flight latch for `/goal resume`). Intentional
blocks — user interrupt or a model-declared `update_goal` block — stay non-recoverable.
Resuming with 8+ trailing continuation entries whose turn ran suppresses session-start
auto-resume (startup, resume and reload alike). A fork inherits a limit wait from its copied branch;
a new session without that history has no wait to inherit. Releasing a held wake rechecks the current branch.
A continuation whose fallback ladder ended in a limit refusal without running a model turn
is not one of them, and a session opened in the middle of a limit wait re-checks that limit with
a wake that spends no continuation budget (`session-start-continuation.ts`, senpi#4085). On
`session_start` reason `resume`, an idle TUI session with a stopped-but-unfinished goal
(`paused`/`blocked`) prompts first (`isResumeOfStoppedGoal`); accepting flips to `active` as
a `"user"` mutation. `active`/`complete` never prompt, except an `active` goal reopened over an
interrupted run (its process died mid-turn): it is first stopped as interrupted, as a quit
would have, so it prompts too, on `resume` and on a `startup` that opens it (`--continue`,
`--session`) alike (senpi#5755). RPC binds a UI context, so the same stop applies there, but
RPC never prompts: the goal stays `blocked` (resuming the interrupted run answers one turn, no
continuation) until the client resumes the goal explicitly.

## CONVENTIONS

- **Single goal per thread.** `create_goal` fails while an UNFINISHED goal exists; over a
  `complete` goal it replaces, archiving to `<threadId>.history.jsonl`. `update_goal` marks
  `complete` or `blocked` (blocked requires a `reason`). `/goal <objective>` replaces with a
  UI confirm.
- **Tool errors are THROWN, never returned.** `AgentToolResult` has no `isError` field; the
  agent loop marks an error only when `execute()` throws (`agent-loop.ts`
  `executePreparedToolCall`). A returned `isError` property is silently ignored.
- **Persistence**: `GoalFile{version:1, goal}` at `<sessionDir>/extensions/goal/<threadId>.json`,
  falling back to `getAgentDir()/extensions/goal/no-session/<sha256(cwd)[:24]>/` when the
  session has no file. Writes are atomic, mutations serialize per goal path via the in-process promise tail
  plus a cross-process proper-lockfile lock (`goal-file-lock.ts`, senpi#2499),
  and legacy `pi-goal` stores/status spellings migrate on read. Objectives trim and cap at
  4,000 code points with a truncation marker plus full-text sidecar.
- **Continuation is opt-in by state**: hidden prompts queue only while the goal is `active`,
  the agent is idle, and no messages are pending. The todo-owed backstop
  (`todo-owed-backstop.ts`) is the no-goal mirror: it queues its hidden followUp only when
  nothing else owns the turn end, at most two per chain of unattended turns (the chain
  resets on accepted direct input, `session_start`, `session_tree`), never in print/json.
- **Live footer is ticker-driven**: `refreshGoalUi` drives `GoalElapsedTicker` once per second
  while a goal is `active` with an open accounting window; `GoalWaitTicker` independently
  refreshes the continuation countdown while a monitor or user-grace timer is armed. Both
  require a TUI context and stop on their owning lifecycle cleanup.
- Inert until a goal exists; `loop` (#31) and later builtins register after it. Tests:
  `test/suite/goal-{store,modules,extension,elapsed-ticker,wait-progress}.test.ts`
  (faux/mocked `pi`, temp-file store, no real APIs), plus
  `test/suite/goal-todo-stale-reminder.test.ts` and
  `test/suite/goal-todo-owed-backstop.test.ts` (harness + faux provider).
