# bash-timeout builtin extension — fork surface

Injects the default `timeout` into every `bash` call and appends the "Bash Tool Timeout Policy"
section to the system prompt.

## 2026-12-05 - Declare the target for bash preflight timeout defaults (#8087)

### What changed
- `packages/coding-agent/src/core/extensions/builtin/bash-timeout/index.ts` declares the existing tool-name restriction when registering the hook.

### Why
- Other tools need neither a context nor hook lifecycle events for this handler.

### Why an extension could not handle it
- The builtin owns this registration; external code cannot safely narrow it.

### Expected merge conflict zones
- LOW: the registration of the bash preflight timeout defaults hook.

## 2026-11-03 - Bash timeout policy for the Opus and Fable presets (senpi#5665)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/bash-timeout/timeout.ts`: `buildBashTimeoutPrompt` is back.
- `packages/coding-agent/src/core/extensions/builtin/bash-timeout/index.ts`: the `## Bash Tool Timeout Policy` before_agent_start hook is back, and renders only when `activeSharedSections(ctx)` is `full`.

### Why

- A beta tester reported that Opus 5.5 got slower and less capable after the senpi#5335 diet (#5342) shipped. Q's order: revert the diet only for the Fable and Opus presets; every other model keeps it.

### Why an extension could not handle it

- The text lives in builtin prompt generators, builtin tool definitions, and builtin extension prompt hooks, and the preset that selects the wording is a builtin extension.

### Expected merge conflict zones

- LOW: the before_agent_start hook.

## 2026-11-01 - System prompt diet, shared modules (senpi#5335)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/bash-timeout/index.ts`, `packages/coding-agent/src/core/extensions/builtin/bash-timeout/timeout.ts`: the `## Bash Tool Timeout Policy` section and `buildBashTimeoutPrompt` are removed, and `index.ts` no longer re-exports `BASH_MAX_TIMEOUT_SECONDS` (its only importers read it from `timeout.ts`); the extension keeps applying the default timeout on `tool_call`, and the terminal section states the facts. `scripts/sync-builtin-extensions.mjs` now lists bash-timeout under `MANUAL_PACKAGES`, so a re-sync from upstream cannot bring the removed section back.

### Why

- senpi#5335: the section restated the terminal section and the bash schema.

### Why an extension could not handle it

- The section was this extension's own prompt contribution.

### Expected merge conflict zones

- LOW: the removed `before_agent_start` handler and prompt builder.

## 2026-10-31 - The timeout policy names the reachable bash call shape (senpi#5140)

### What changed

- `timeout.ts`: `BashTimeoutPromptOptions` gets back the `evalOnly` field its doc comment still described; under `evalOnly` the policy says shell commands run from an eval cell as `tool.bash({ command, timeout })` instead of naming a direct `bash` tool. Without it the text is byte-identical to before.
- `index.ts`: `before_agent_start` passes `evalOnly: isEvalOnlyRouting(pi)` and appends nothing when the session registers no `bash` tool. A host without `getAllTools` keeps today's policy. The unused `BashTimeoutPromptOptions` type re-export is dropped.

### Why

- Eval-only routing withholds `bash` from the model's direct tool list, so the policy described a call the model cannot make, and a weaker tool-calling model emitted it anyway. The terminal section already renders `tool.bash(` under eval-only routing; this section lost that branch in 36b60e110.

### Why an extension could not handle it

- The policy text is rendered by this builtin extension itself; another extension cannot rewrite its prompt contribution.

### Expected merge conflict zones

- LOW: the `before_agent_start` handler in `bash-timeout/index.ts` and `buildBashTimeoutPrompt` in `timeout.ts`.

## 2026-09-24 - Pin pi-bash-timeout 0.1.2, no port needed (senpi#2079)

pi-bash-timeout 0.1.2 is a toolchain refresh with no `src/` change since 0.1.1; senpi's copy keeps its own defaults and prompt (entries below). Only `external-versions.json` changes.

## 2026-09-04 - Timeout policy stops restating the terminal waiting doctrine

### What changed

- `timeout.ts`: the wait-routing bullet (`monitor({command, filter})` vs foreground sleep/poll) and the `run_in_background`/`kill_bash` bullet are removed; the detach bullet keeps the window, `bash_id`, and kill-deadline facts and hands steering to the terminal session tools. `BashTimeoutPromptOptions.evalOnly` is gone with the only text that read it.
- `index.ts`: stops resolving and passing `evalOnly`.
- `test/suite/bash-timeout-extension.test.ts`: the byte-identical golden policy is re-pinned to the shortened text and the six pins for sentences that moved out are dropped.

### Why

- `TERMINAL_PROMPT_SECTION` already owns the monitor/notification model and the session tools, and both sections ship together whenever the PTY bash tool is live. The policy drops from 243 to 92 tokens while keeping every timeout fact it alone states.

### Expected merge conflict zones

- LOW: the template literal tail and the golden constant in the test.

## Timeout policy renders the reachable bash/monitor call form (2026-09-03)

### What changed

- `timeout.ts`: `buildBashTimeoutPrompt`'s second positional `foregroundWindowSeconds` parameter becomes a `BashTimeoutPromptOptions` object (`foregroundWindowSeconds?`, `evalOnly?`). Under `evalOnly` the wait-routing bullet names `tool.monitor({ command, filter })` and the background-session bullet names `tool.bash({ command, run_in_background: true })`; otherwise both keep their direct forms. The kill-deadline contract, the detach bullets, and their omission when no PTY bash is live are unchanged.
- `index.ts`: the `before_agent_start` handler passes the resolved window and `evalOnly: isEvalOnlyRouting(pi)` through the new options object.

### Why

- The policy is appended to every system prompt and hardcoded `monitor({command, filter})`, so in any eval-routed session it pointed the model at a tool that is not on its direct tool list. The bullet that exists to stop sleep/poll waits was the one bullet naming an uncallable form.

### Why an extension could not handle it

- The policy text is built and appended by this builtin; only it can choose the call form for the session it is rendering into.

### Expected merge conflict zones

- LOW: both files are fork-only; the signature change is contained to this extension and its tests.

## Kill-deadline semantics (2026-08-07)

### What changed

- `timeout.ts`: the built-in default and recommended maximum are both 1800s (30 min). The
  prompt-cache safe-wait capping is removed: the terminal extension now bounds foreground
  blocking at the ~60s window and auto-detaches survivors alive to background sessions, so
  `timeout` is purely the process kill deadline. The prompt rider teaches the
  detach → notification → monitor model.
- `index.ts`: both handlers use the env-resolved defaults directly. The live-model budget
  lookup and the native-Anthropic-bash exception are gone.

### Why

A 60s foreground window sits far below every cache lifetime, so blocking can no longer breach a
cache-derived ceiling. The deadline that still applies after detach is enforced by
`scheduleDetachedSweep` in `terminal/tools/bash.ts`.

### Supersedes

This replaces the 2026-07-28 cache-aware-ceiling entry below. The ceiling math is gone, but its
native-Anthropic-bash exception survives in a narrower form: when `PI_ANTHROPIC_BASH` is active for
an `anthropic-messages` model the PTY `bash` tool steps aside, so `buildBashTimeoutPrompt` receives
an `undefined` window and omits the auto-detach bullets rather than promising behavior nothing
implements. The policy also names the *configured* window (`PI_BASH_FOREGROUND_SECONDS`) instead of
a hardcoded 60s.

## Cache-aware ceiling and native-Anthropic-bash exception (2026-07-28)

### What changed

- `timeout.ts`: `resolveEffectiveBashTimeouts(defaults, safeWaitSeconds)` lowers the recommended
  maximum to the prompt-cache safe-wait budget (`ExtensionContext.getPromptCacheSafeWaitSeconds()`),
  pulling the injected default down with it when the budget is smaller. `buildBashTimeoutPrompt`
  names the ceiling, the prompt-cache reason, and steers cleanup through `kill_bash`.
- `index.ts`: the policy prompt is rebuilt per `before_agent_start` from the LIVE model, and the
  budget is suppressed when native Anthropic bash is active for an `anthropic-messages` model.

### Why the native-Anthropic-bash exception exists

When `PI_ANTHROPIC_BASH` is enabled the provider replaces the PTY `bash` tool and the `terminal`
extension steps aside (`terminal/extension.ts` `shouldStepAside`). Nothing then implements the
cache-deadline auto-detach, so advertising a cache ceiling would promise behavior that cannot
happen. The budget therefore only applies while the PTY tool is live.

### Behavior when no budget applies

Byte-identical to the pre-change policy: the same injected default, the same recommended maximum,
and a prompt string that compares equal under strict `===`.
