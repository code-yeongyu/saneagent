# builtin/prompt-preset

Builtin extension #7. On `before_agent_start` and `model_select`, picks a system prompt preset by **model family** (gpt-5.x through gpt-5.6, the gpt-6 family (astra/sol/luna and 6.1 share the gpt-6-astra preset; GPT-6.2 Astra and Sol share the gpt-6.2 preset; GPT-6.3 Astra has the gpt-6.3 preset), claude-fable-5, claude-fable-5-1, claude-fable-5-2, claude-opus-5-5, claude-opus-5, claude-sonnet-5-5, claude-haiku-5-5, claude-opus-4-{5,6,7,8}, glm-5.2, glm-5.3, deepseek-v4-{flash,flash-0731,pro}, deepseek-v4-1-flash, kimi-k2-{6,7,8}, kimi-k3, kimi-k3-1, grok-4.5, grok-4.6, grok-4.7 (its own tuned core since 2026-09-24, no longer a 4.6 copy), gemini-4-argon) and falls back to the senpi dynamic prompt when nothing matches. Renders the active preset name in the startup header. After 2026-04-30, presets are thin wrappers around `buildDynamicSystemPrompt()` carrying only model-specific tuning.

## FILES

```
prompt-preset/
├── index.ts             # Extension entry — hooks before_agent_start + model_select
├── presets.ts           # Model-id matchers + dispatch (resolvePresetName, resolvePreset)
├── settings.ts          # PromptPresetName settings type ("auto" | family ids)
├── contract.ts          # Model id -> preset name, plus what each preset declares as preset sets: shared-section wording (`presetSharedSections`), the handoff block the todo cue names (`presetHandoffCueKind`), the first-turn plan default (`presetFirstTurnPlanDefault`: off under GPT presets), and whether the core owns the todo rules (`presetOwnsTodoRules`)
├── file-operations.ts   # Shared "use the session's edit verb, not python heredoc" tuning block (codex-style), rendered from the ACTIVE tool names
├── gpt-eval-routing.ts  # GPT-only bridge to eval's model-aware Tool Guidelines
├── execution-tooling.ts # Shared eval-routing stance rule data (`EXECUTION_TOOLING_RULES`, claude + kimi dialects) rendered only when `eval` is selected; wired into every Claude and Kimi preset. The wait-as-subscription stance is NOT here: `monitor` is eval-only, so that line lives in the eval tool description (`senpi-codemode/src/prompt/eval-prompt.ts`), which is the only surface that can teach the `tool.monitor(...)` form
├── gpt-5.ts             # GPT-5 baseline preset
├── gpt-5.2.ts           # GPT-5.2 preset
├── gpt-5.3-codex.ts     # GPT-5.3 Codex preset
├── gpt-5.4.ts           # GPT-5.4 preset
├── gpt-5.5.ts           # GPT-5.5 preset — full-core rewrite via `corePrompt` (outcome-first, per the GPT-5.5 prompting guide)
├── gpt-5.6.ts           # GPT-5.6 series preset (sol/terra/luna) — dieted full-core rewrite via `corePrompt`; Hephaestus-parity autonomous deep worker (implement-don't-propose, Manual QA Gate, binding stop contract: declared per-turn stop condition + Stop Goal) under GPT-5.6 simplify-first doctrine; also owns `GPT56_EXECUTION_RULES` — typed execution-discipline rule data (eval-first code-cell routing, maximum parallel batching, over-call bias, in-kernel reduction, stay-direct exceptions, subagent fan-out, finest-grain todos, the shared test decision, atomic commits, LSP symbol routing) rendered one directive per point of use
├── test-decision.ts     # `TEST_DECISION`: the one test rule the GPT-5.6 full-core preset renders inside `## Verification` (gpt-6-astra dropped its Verification section on 2026-11-02, senpi#5390) (read existing tests as the behavior of record, reproduce before fixing, the run proves the change, a test only where the repo keeps tests for that behavior AND a regression would otherwise pass unnoticed). Replaced test-first on 2026-09-23
├── gpt-6-astra.ts       # GPT-6 Astra preset — full-core rewrite via `corePrompt`, terse since 2026-11-02 (senpi#5390): no Verification, Available Tools or File operations block; `## Writing` is codex's gpt-6-astra "Writing style" verbatim; `## Stop Goal` names the checks (`stop-checks`); `## Scope and Recovery` opens with `root-cause`; tool-bound rules carry `requiresTool` and render only when the session has the tool. History of every rule lives in the file header. The app and chat wordings are derived from the terminal ones through `swap`, which throws when an anchor no longer matches (senpi#6966)
├── gpt-6.2.ts           # GPT-6.2 Astra / Sol preset — one standalone core since senpi#6979 (no text shared with gpt-6-astra), second edition senpi#7101. Renders each rule of `gpt-6.2-rules.ts` once under its section: Intent Gate, Goal and plan, Understand first, Keep going, When to involve the user, Code, Done means verified, Reporting, Limits, then the tool guidelines; a section whose rules are all bound to absent tools is skipped. The opener has two slots (what the user wants, what it is for): the "I read this as" line on the terminal, plain sentences on the app surface (no reply template there, senpi#2377), none on chat. The core owns the goal and todo rules (the harness forces no first-turn todo and appends no Task_Management under it, see `contract.ts`), states that the session reads for itself and when a subagent is started, defines no handoff block and no stop-condition template, and spends no bold or capitalized emphasis. The design note lives in the file header; 6.2 ids resolve before the GPT-6 family signal
├── gpt-6.2-rules.ts     # `GPT62_SECTIONS` and `GPT62_RULES`: every sentence of the gpt-6.2 core as rule data (id, owning section, `requiresTool`, `surfaces`)
├── gpt-6.3.ts           # GPT-6.3 Astra preset (senpi#8563) — the gpt-6.2 core's shape with its own rule table: sections Intent Gate, Goal and plan, Understand first, Keep going, When to involve the user, Done means verified, Reporting, Limits (no Code section), then the tool guidelines. No rule is bound to the `task` tool. The opening reads "This is <app>, a coding agent session...". It joins gpt-6.2 in every contract set (no handoff block, plan after reading, owns the todo rules). The rule-by-rule delta from gpt-6.2 lives in the file header; 6.3 Astra ids resolve before the 6.2 and GPT-6 family signals, other 6.3 tiers keep the family preset
├── gpt-6.3-rules.ts     # `GPT63_SECTIONS` and `GPT63_RULES`: every sentence of the gpt-6.3 core as rule data (id, owning section, `requiresTool`, `surfaces`). The preset's own copy: an edit to the gpt-6.2 rules does not reach it
├── rule-table.ts        # `buildRuleTablePrompt`: the renderer the rule-table presets (gpt-6.3, gpt-6.2, deepseek-v4-1-flash) share. Renders each active rule once under its section and returns `renderedRuleIds`, which `ResolvedPromptPreset` carries so a host can ask whether the core states a rule (such as `refusal-is-final`) without matching its text
├── claude-fable-5.ts    # Claude Fable 5 preset — dieted full-core rewrite via `corePrompt` (Fable 5 prompting guide; binding stop contract)
├── claude-fable-5-2.ts  # Claude Fable 5.2 / Mythos 5.2 preset — standalone copy of the tuned 5.1 core, changed per the Fable 5.2 prompting guide at the sentence that owns each rule: Scope defines an ordinary obstacle (work through it) against a deliberate blocker (leave it alone) where the 5.1 text only said "blocked"; the turn-end check also names a list of what remains and an offer to continue or wait; the retry hard limit names the exact action (repeating a failure that has not been diagnosed); the guide's ownership sentence opens the Scope structure paragraph in place of the smallest-change sentence (owner order); delegation states the cost first, then the brief, and keeps checks of its own change in the session; the writing rule replaces the 5.1 mannered-prose sentence with plain, mostly short sentences and no made-up names. 5.2 / Mythos 5.2 ids resolve before 5.1 and the generic fable-5 substring, and a dated Fable 5 id (`fable-5-2026...`) stays on Fable 5
├── claude-fable-5-1.ts  # Claude Fable 5.1 preset — fable-5 core plus surgical deltas per the Fable 5.1 prompting guide (scope-is-deliverable, batching, surgical edits, test scope, formatting/narration recalibration); dotted release resolves before the generic fable-5 substring
├── claude-opus-5-5.ts   # Claude Opus 5.5 preset — the claude-opus-5 core plus the Opus 5.5 guide deltas: the four text-only turn endings it must not take while work is owed and the two stops it may ("Unattended agentic runs"), explore-before-acting on loosely specified tasks, delegation framed around time as a cost; the dotted release resolves before the generic opus-5 substring
├── claude-sonnet-5-5.ts # Claude Sonnet 5.5 preset — the claude-opus-5-5 core plus the Sonnet 5.5 guide deltas: the three low/medium-effort early stops it must not take (confirm a settled plan, ask a self-answerable question, stop after one part of a multipart task), tests/docs/supporting files only where asked or kept by the repo (mention the rest at the end), and a real check that exercises the change before reporting it done (install declared deps with the project's own package manager; name an unrun check). Sonnet 5 and 4.x stay on the default prompt
├── gemini-4-argon.ts    # Argon preset — the default dynamic core with four spots changed at their source through builder options (identity names the model; terminal Intent Gate says the routing line is plain prose and the tool calls follow in the same response; the Working the Task opening, only when `eval` is a session tool, frames writing code as the superpower: one eval cell per step with real control flow and `parallel(thunks)`, one action at a time only for unseen-input/deploy/approval/destructive calls; the Policies error rule splits transient retries from strategy changes), the plain `gemini` workstation dialect, and a `## Search Grounding` paragraph only when `web_search` is active. Every other section is byte-identical to the default (senpi#3385)
├── claude-haiku-5-5.ts  # Claude Haiku 5.5 preset — the claude-sonnet-5-5 core plus the Haiku 5.5 guide deltas: the documented early stop (handing the task back while asked-for work is owed) replaces the three Sonnet stops, and a search-grounding line (the environment-context date plus the training-data nudge) renders only when web_search is active. Haiku 4.5 and older stay on the default prompt
├── claude-opus-5.ts     # Claude Opus 5 preset — dieted full-core rewrite via `corePrompt` on the fable-5-1 skeleton (one home per rule, Scope section) plus the Opus 5 guide deltas: bounded single-pass verification, delegation caps, correction filter, document length, short conciseness line, outcome-first final summary
├── claude-opus-4-{5,6,7,8}.ts  # Per-snapshot Opus 4.x thin presets: execution-tooling stance + only the guide-documented deltas the shared core lacks (4.7/4.8: literal scope, tool-over-reasoning, same-turn subagent fan-out, house-style counter; 4.8 also reasons over what changed after a user turn; 4.6 carries no tuning text — claude.md documents nothing the dieted core lacks)
├── glm-5.ts             # Shared GLM 5.x builder (`GLM5_TUNING` + `buildGlm5Prompt`): execution-tooling stance in the claude dialect (GLM is Claude-distilled) + a two-sentence tool-over-deliberation / short-loop tuning; 5.2 and 5.3 share one prompting surface (same base model, post-training delta only)
├── glm-5-{2,3}.ts       # GLM 5.2 / 5.3 presets — thin aliases over `buildGlm5Prompt`
├── deepseek-v4.ts       # Shared DeepSeek V4 rule data (`DEEPSEEK_V4_RULES`) + tuning builders (directive authority, todo discipline, missing-info, settled-reading, reasoning-aim)
├── deepseek-v4-flash.ts # DeepSeek V4 Flash preset (thin tuningSection over the shared core)
├── deepseek-v4-flash-0731.ts # DeepSeek V4 Flash 0731 snapshot preset — dated snapshot resolves before the generic flash alias
├── deepseek-v4-1-flash.ts # DeepSeek V4.1 Flash preset — one standalone core since senpi#7100: a sibling of the gpt-6.2 core (V4.1 Flash reacts to conflicting instructions the way the GPT family does) that shares no text with the V4 presets. Renders each rule of `deepseek-v4-1-flash-rules.ts` once under its section, then the tool guidelines; a section whose rules are all bound to absent tools is dropped. It defines no handoff block and no stop-condition template on any surface, carries none of the V4 repairs, no RFC 2119 line and no `<critical>` block, and uses the codex workstation dialect. The design note and the session measurements behind it live in the file header. Resolves every V4.1 id shape (deepseek-flash, v4.1/v4p1/v4-1-flash) and the official provider's retired deepseek-v4-flash / -vision-exp aliases, which the DeepSeek API serves with V4.1 since 2026-09-10
├── deepseek-v4-1-flash-rules.ts # `DEEPSEEK_V41_FLASH_SECTIONS` and `DEEPSEEK_V41_FLASH_RULES`: every sentence of the V4.1 Flash core as rule data (id, owning section, `requiresTool`, `surfaces`). The preset's own copy: an edit to the gpt-6.2 rules does not reach it
├── deepseek-v4-pro.ts   # DeepSeek V4 Pro preset (deep-reasoner calibration)
├── kimi-k2-code.ts      # Shared Kimi K2 coding-family core (`buildKimiK2CodePrompt`): execution-tooling stance in the kimi dialect + the restrained outcome-first tuning, parameterized by model name. K2.7 Code and K2.8 Preview share one prompting surface — Moonshot upgraded Kimi Code's rolling `kimi-for-coding` id to K2.8 in place, same family, same posture
├── kimi-k2-{6,7,8}.ts   # Kimi K2.6 preset (kimi-k2-6.ts) plus the K2.7 / K2.8 thin aliases over `buildKimiK2CodePrompt` (kimi-k2-7.ts, kimi-k2-8.ts). Kimi Code's rolling ids resolve by exact match: `kimi-for-coding` -> kimi-k2-8, `kimi-for-coding-highspeed` -> kimi-k2-7
├── kimi-k3-1.ts         # Kimi K3.1 preset — its own copy of kimi-k3.ts (2026-10-24, Q: later K3 edits must not change K3.1); matched before K3 by `isKimiK31Model` (k3.1-pro, kimi-k3.1-pro, k3p1, "Kimi K3.1")
├── kimi-k3.ts           # Kimi K3 preset — full-core rewrite via `corePrompt` on the Fable 5.1 skeleton, tuned for Moonshot's documented K3 "excessive proactiveness" (Scope section: request = deliverable, pre-existing problems are follow-ups, test scope; reflect-then-ask ambiguity gate; bounded failure cap; delegation with propagated stop condition) + binding stop contract (declared stop condition in the routing line)
└── changes.md           # Fork tracker (model-family rename 2026-04-30, file-operations 2026-05-07)
```

## WHERE TO LOOK

| Task | File |
|------|------|
| Add a preset for a new model release | new `<family>.ts` + entry in `presets.ts` |
| Tune GPT-5.x file-handling guidance | `file-operations.ts` (all GPT presets append it) |
| Tune GPT-5.6 execution discipline (eval/parallel/commits/LSP) | `gpt-5.6.ts` `GPT56_EXECUTION_RULES` + `test/suite/prompt-presets-gpt-5-6.test.ts` |
| Tune the GPT test decision (GPT-5.6 full-core preset) | `test-decision.ts` `TEST_DECISION`; rule id `test-decision` in both rule tables |
| Tune GPT-6 Astra behavior (initiative/instruction precedence/async work/writing) | `gpt-6-astra.ts` `GPT6_ASTRA_RULES` + `test/suite/prompt-presets-gpt-6-astra.test.ts` |
| Tune GPT-6.3 behavior | `gpt-6.3-rules.ts` `GPT63_RULES`: edit the rule that owns the behavior, and measure the o200k token count before and after + `test/suite/prompt-presets-gpt-6-3.test.ts` |
| Tune GPT-6.2 behavior | `gpt-6.2-rules.ts` `GPT62_RULES`: edit the rule that owns the behavior, and measure the o200k token count before and after + `test/suite/prompt-presets-gpt-6-2.test.ts` |
| Change what a preset declares to other extensions (first-turn todo default, Task_Management, handoff cue, shared-section wording) | `contract.ts` preset sets |
| Tune the eval-default stance for Claude, GLM, and Kimi presets | `execution-tooling.ts` + `test/suite/prompt-presets-execution-tooling.test.ts` |
| Tune the wait-as-subscription (`tool.monitor`) stance | `senpi-codemode/src/prompt/eval-prompt.ts` (eval tool description), not this directory |
| Tune GLM 5.x behavior | `glm-5.ts` `GLM5_TUNING` (both 5.2 and 5.3 render it) |
| Tune DeepSeek V4.1 Flash behavior | `deepseek-v4-1-flash-rules.ts` `DEEPSEEK_V41_FLASH_RULES`: edit the rule that owns the behavior, and measure the o200k token count before and after + `test/suite/prompt-presets-deepseek-v4-1-flash.test.ts` |
| Adjust model-id → preset matching | `presets.ts` `resolvePresetName()` |
| User override via settings | `settings.ts` `PromptPresetName` |

## PRESET SHAPE (post 2026-04-30)

```typescript
function buildGpt55Tuning(toolNames: readonly string[]): string {
   return `…model-specific addenda…

${buildFileOperationsTuning({ toolNames })}`;
}

export function buildGpt55Prompt(options: BuildDynamicSystemPromptOptions): string {
   return buildDynamicSystemPrompt({ ...options, tuningSection: buildGpt55Tuning(options.selectedTools) });
}
```

Each preset is ~10 lines. The shared default in `dynamic-prompt/` carries identity, intent gate, exploration, parallel-tools, verification, policies, style. Preset only carries **what's different for that model family**.

Exception: `gpt-5.5.ts`, `gpt-5.6.ts`, `gpt-6-astra.ts`, `gpt-6.2.ts`, `gpt-6.3.ts`, `deepseek-v4-1-flash.ts`, `kimi-k3.ts`, `kimi-k3-1.ts`, `claude-fable-5.ts`, `claude-fable-5-2.ts`, `claude-opus-5.ts`, `claude-opus-5-5.ts`, `claude-sonnet-5-5.ts`, and `claude-haiku-5-5.ts` pass `corePrompt` instead of `tuningSection` — full core rewrites (the two Claude 5 presets are dieted per the Fable 5 prompting guide — strong instruction following makes the shared scaffolding over-prescriptive — and carry the binding declared-stop-condition contract) (GPT-5.5+ wants short, outcome-first prompts, not the shared scaffolding; GPT-5.6 additionally over-compresses under generic brevity wording, so its style rules are prioritization/preserve-first, and its core is dieted per its own guide's simplify-first doctrine — previously duplicated rules stated once, probe-audited; Kimi K3 uses the Fable 5.1 skeleton with the boundaries Moonshot's K3 release notes call for — K3's documented failure is excessive proactiveness, acting on minor issues and ambiguous intent instead of asking, so the core states scope, ambiguity, and failure-cap rules once each and drops the K2.6-era act-bias repetition that used to outvote them). The 5.6 core is modeled on the oh-my-opencode Hephaestus GPT-5.6 prompt (autonomous deep worker: implement-don't-propose, Manual QA Gate, failure-recovery circuit breaker, stop rules), minus omo-only tool contracts. They still reuse `buildTestDisciplineSection()` (Claude and Kimi K3 cores also `buildHandoffSection()`; GPT-only, `buildFileOperationsTuning()`) plus the builder's dynamic assembly, so shared rules stay single-sourced.

## CONVENTIONS

- **Model-family naming, not personas**: presets are named after the model they target (`gpt-5.ts`, not `coder.ts`). The 2026-04-30 rename removed persona-style names.
- **`file-operations.ts` is appended to EVERY GPT-5.x preset**. New GPT preset → mirror this. Negative-only directives lose to model priors; pair them with positive routing.
- **Always hand `buildFileOperationsTuning()` the session's active tool names** — `options.selectedTools` from a `tuningSection` preset, `context.tools.map((tool) => tool.name)` from a `corePrompt` one. It renders the verb the session actually has (#1968); calling it with a stale or empty list silently drops the block or names an absent tool.
- **`resolvePresetName()` is cheap** (used by startup header). `resolvePreset()` builds the full prompt — call only when needed.
- **Don't duplicate identity / intent / exploration** in a preset — they're already in the default builder. The dieted core (2026-09-02/03) also carries one-plan commitment, scope fidelity, the conditional delegation rule, and the auto-compaction continuation fact — a tuning line that restates any of these is dead weight (2026-09-03 audit removed such lines from every Opus 4.x and GLM preset).
- **A tuning line must be documented for the target model**: cite the guide section (or the preset's own probe evidence) in `changes.md`. A preset whose guide documents nothing beyond the core renders execution tooling only (`claude-opus-4-6.ts`).

## ANTI-PATTERNS

- Renaming a preset file to a persona ("coder", "architect", "thinker") — was tried, reverted.
- Embedding full prompt scaffolding in a `tuningSection` — defeats the point of the 2026-04-30 thin-wrapper architecture. A deliberate full rewrite goes through the builder's `corePrompt` override (see `gpt-5.5.ts`), never by duplicating shared sections as tuning text.
- Hardcoding `apply_patch` in preset prose — the tool is gated to GPT ids on OpenAI-family APIs, so a literal mention is wrong for Grok, for any GPT id on an unsupported API, and for any preset pinned through settings. Route through `buildFileOperationsTuning()` and let it read the active toolset (#1968; `grok-4.5.ts` carried exactly this bug, and its own test pinned it).
- Mutating `BuildDynamicSystemPromptOptions` before passing through — pass via spread, add only `tuningSection`.

## NOTES

- Tests under `packages/coding-agent/test/suite/prompt-presets-*.test.ts` validate preset resolution per model-id shape, settings forcing, and catalog coverage; shared tuning text is asserted by shipped-copy equality against the exported constant (`GLM5_TUNING`), never by pinned sentences.
- Prompt-content coverage asserts **parsed rule data**, never pinned sentences (senpi's `prompt-behavior-coverage` test-discipline rule). `prompt-presets-gpt-5-6.test.ts` is the reference shape: ids → concerns, each directive rendered exactly once, and a placement table that fails if a directive drifts out of its owning `## ` section.
- The fork rationale: senpi is a neutral coding agent; persona-named presets collapsed identity into specific personas and made `--model` ↔ active preset hard to reason about. Family naming is the canonical resolution.
- Adding a new model release: copy the closest existing preset, replace the model family in the test, update `presets.ts` matcher, and add a regression test only where the repository keeps tests for this behavior and a regression would otherwise pass unnoticed; a bug regression must fail on the pre-fix code, and an existing owner test that already fails may be that proof.
