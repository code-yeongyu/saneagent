# core/tools changes

## 2026-12-08 - Reland the core Bash timeout description (senpi#5345)

### What changed

- `packages/coding-agent/src/core/tools/bash-schema.ts`, the bash-timeout and websearch builtins and the README tool descriptions: #7294 relanded unchanged after its #8231 revert (senpi#8230), with the E29 gondolin fused-equivalence golden re-recorded for the new `timeout` description and prompt line.

### Why

- The revert was only for the stale E29 golden. Without the change, the core Bash schema still promises "no default timeout" while the bash-timeout extension applies 1800 s.

### Why an extension could not handle it

- The `timeout` parameter description is part of the core tool schema.

### Expected merge conflict zones

- The core Bash timeout parameter and the bash-timeout builtin prompt guidance.

## 2026-12-06 - Revert the core Bash timeout description change (senpi#8230)

### What changed

- `packages/coding-agent/src/core/tools/bash-schema.ts`, the bash-timeout and websearch builtins and the README tool descriptions: restored to their state before #7294 (`git revert -m 1 0e9ee7b68c`). The "Avoid a false core Bash default (senpi#5345)" entry is withdrawn until #5345 relands.

### Why

#7294 changed the bash `timeout` schema description and the system prompt text (+67 chars) without re-recording the E29 gondolin golden, so `E29 example extension gondolin, unmodified` failed on `main` (senpi#8230).

### Why an extension could not handle it

This is a revert of the core tool schema text.

### Expected merge conflict zones

The core Bash timeout parameter and the bash-timeout builtin prompt guidance.

## 2026-11-22 - Windows bash redirects to nul reach /dev/null instead of creating a nul file (senpi#3765)

### What changed

- `packages/coding-agent/src/core/tools/bash.ts`: `createLocalBashOperations` passes every command through `commandForShell` (new fork-only `windows-nul-redirect.ts`), deciding by the platform of the machine that runs it (`machine.ops.info.host().os`), so a session's Windows device gets the mapping and a non-Windows device does not. The same helper runs in the terminal tools' `spawnCommandSession` (PTY `bash`, `monitor`, durable commands) and the tool child's `!` user command (`user-bash-job.ts`).
- `commandForShell` changes the command only on Windows and only for a POSIX shell (`bash`, `sh`): cmd.exe and PowerShell keep `nul`, their own null device. `mapWindowsNulRedirects` rewrites an unquoted output-redirect target that is exactly `nul` to `/dev/null`, and returns the command unchanged when it holds syntax the scanner does not track (`$'...'`, `[[ ]]`, `(( ))`, `$[ ]`, `${...}`, a here-document, or a command substitution inside double quotes). A `#` after whitespace or `;`, `&`, `|`, `(`, `)` starts a comment. A rewrite is logged once at debug level (`windows_nul_redirect_rewritten`, with the shell kind and the count).

### Why

- Git Bash creates a literal `nul` file for a cmd.exe-style `2>nul`/`>nul`, which git cannot index, so later checkpoints failed on every turn.

### Why an extension could not handle it

- The local bash operations are built inside the core tool; a `spawnHook` is per-tool-instance user configuration and is not applied to `user_bash` or other callers of `createLocalBashOperations`.

### Expected merge conflict zones

- LOW: `createLocalBashOperations` in `bash.ts`; the fork-only callers (`terminal/tools/spawn.ts`, `tool-child/user-bash-job.ts`) take the command from the helper where they build the shell argv.

## 2026-11-22 - Avoid a false core Bash default (senpi#5345)

### What changed
- `packages/coding-agent/src/core/tools/bash-schema.ts` describes an optional timeout without claiming the runtime applies no default.

### Why
- The timeout builtin supplies a configured deadline when the caller leaves the timeout out.

### Why an extension could not handle it
- The core definition supplies the schema text independently of the extension's prompt.

### Expected merge conflict zones
- The core Bash timeout parameter.

## 2026-11-27 - The read path variants take an injected existence check (senpi#4565, senpi#7574)

### What changed

- `packages/coding-agent/src/core/tools/path-utils.ts`: `resolveReadPathWith(filePath, cwd, exists)` is `resolveReadPath` over an injected existence check; `resolveReadPath` keeps its synchronous one. The permission parser passes its prefetched path facts, so classifying a `read` call no longer stats the path on the host thread.

### Why

- The permission decision runs on the host thread for every tool call; a synchronous probe of a path on a mount that does not answer froze the host (senpi#4565).

### Why an extension could not handle it

- The read tool and the permission parser share this resolver; both must agree on the file a read opens.

### Expected merge conflict zones

- LOW: `path-utils.ts`, the head of `resolveReadPath`.

## 2026-11-27 - Read path variants skip paths under an unmounted automount (senpi#4565, senpi#7557)

### What changed

- `packages/coding-agent/src/core/tools/path-utils.ts`: the synchronous `fileExists` behind `resolveReadPath` answers `false` for a path under an unmounted automount trigger (`automountTriggerPathSync`) instead of calling `accessSync` on it.

### Why

- `resolveReadPath` runs on the host thread while the permission system parses a `read` call. A synchronous access of a path under a macOS `/home` whose automounter does not answer never returns and stops the whole host (senpi#4565).

### Why an extension could not handle it

- The permission system and the read tool share this resolver; it is core tool code.

### Expected merge conflict zones

- LOW: `path-utils.ts`, the top of `fileExists`.

## 2026-11-27 - find, ls and grep apply a policy's entry pruning before counting (senpi#7576)

### What changed

- `packages/coding-agent/src/core/tools/ls.ts`: entries a policy excludes are dropped before the limit and notices.
- `packages/coding-agent/src/core/tools/find.ts`: entries a policy excludes are dropped; a page left short of `limit` is refilled by asking the walk for twice as many, so the page and its limit notice read as if those entries did not exist.
- `packages/coding-agent/src/core/tools/grep/index.ts`, `grep/engine.ts`, `grep/rg-engine.ts`, `grep/rg/enumerate.ts`: a walk that may prune runs on the rg engine, whose candidate enumeration drops excluded files before ordinals, binary counts, `filesSearched` and the search argv. A walk below a root no policy prunes keeps the native engine.

### Why

- omo#12466: a pruned entry must leave no trace in the result: no line, no count, no notice beyond what an empty directory would give.

### Why an extension could not handle it

- Counts, limits and scan statistics are computed inside the tools.

### Expected merge conflict zones

- LOW: the policy check blocks in `find.ts`, `ls.ts` and `grep/index.ts`; `enumerateCandidates` in `grep/rg/enumerate.ts`.

## 2026-11-22 - edit and write warn when a JS, TS or JSON file stops parsing (senpi#7256)

### What changed

- `packages/coding-agent/src/core/tools/syntax-check.ts` (new, worker-safe): `createSyntaxChecker({ parseScript? })` checks `.json` with `JSON.parse` and `.js .jsx .mjs .cjs .ts .tsx .mts .cts` with an injected `ScriptParser`; files over 1 MiB of text, unknown extensions, a missing parser and any parser failure that is not a syntax error give no verdict. Loaders: `.mjs` and `.cjs` parse as plain JS and `.mts`/`.cts` as TS, all without JSX; `.js` keeps JSX because React toolchains and Bun accept JSX in `.js` files, so JSX added to a `.js` file meant for plain Node gets no warning (a stated limitation). A leading BOM is not content: it is skipped before checking, and positions are counted after it. `parseBreakWarning` builds the one advisory block: it fires only when the content after the call does not parse and the content before it did (a newly created file counts as having parsed), and names the first syntax error's `line:column` when one is known. It is the single advisory boundary of both tools and returns a plain string or `undefined` for any input: every call into the checker or locator and every read of their result fields happens inside it, a failure there gives no warning and leaves the tool's success result as it is, and a position that is not a positive integer line and column is left out. For JSON, the message is always the `JSON.parse` message; `SyntaxChecker.locate` adds a position only when it is confirmed: the offset where strict parsing stops, and where V8 appends `at position N` to the message (only that trailing suffix is read, never input quoted earlier in the message, and never an offset past the content), the same offset.
- `packages/coding-agent/src/core/tools/strict-json-offset.ts` (new, worker-safe): `strictJsonErrorOffset` scans the ECMA-404 grammar that `JSON.parse` implements and returns the first offset at which no valid JSON text can continue (the text length when it ends early). It is linear and keeps nesting in an array: about 25 ms for a 1 MiB file on Bun 1.4.5, about 130 ms for 1 MiB of nested `[`.
- `packages/coding-agent/src/core/tools/text-position.ts` (new, worker-safe): `lineAndColumn` turns an offset into a 1-based line and UTF-16 column, counting a lone LF, a lone CR and a CRLF pair as one line break each (scripts also break at U+2028/U+2029, JSON does not), matching V8's JSON positions and Bun's script lines; `utf16IndexOfUtf8Offset` maps Bun's UTF-8 byte offsets to string indices.
- `packages/coding-agent/src/core/tools/bun-syntax-check.ts` (new, local only): `createLocalSyntaxChecker(bun?)` uses `Bun.Transpiler#scan` for JS/TS when the `Bun` global is present (tests pass a stand-in). A `BuildMessage` is a syntax error and an `AggregateError` of them (several errors at once) reports its first; a `BuildMessage` for an exhausted parser stack, and anything else thrown, is no verdict. The position is recomputed from Bun's byte offset with `lineAndColumn` (Bun's own column is one short after a lone CR) and used where its line agrees with Bun's; otherwise Bun's own line and column stand (Bun puts an end-of-file error at the end of the last line). JSON needs nothing from the host; on Node only JSON is checked.
- `packages/coding-agent/src/core/tools/edit-core.ts`: new `CoreEditToolOptions.checkSyntax` (default: JSON only). After the write, the BOM-stripped, LF-normalized content before and after the edit is checked and the warning, if any, is appended to the success text after a blank line. No extra file read; the written bytes, `isError` and `details` are unchanged.
- `packages/coding-agent/src/core/tools/write-core.ts`: new `CoreWriteToolOptions.checkSyntax` (default: JSON only). The existing write baseline supplies the before content: `present` compares, `missing` treats the call as a new file (new-file warning text), `unavailable` (custom operations, unreadable file) gives no warning.
- `packages/coding-agent/src/core/tools/edit.ts`, `packages/coding-agent/src/core/tools/write.ts`: the local tools pass `checkSyntax: createLocalSyntaxChecker()`.

### Why

- In a multi-harness build comparison, a model wrote garbled JavaScript three times and found out each time from a later runtime error. The result now tells the model at once, the way the reference harness's advisory parse warning does, without rejecting the edit (senpi#7234).
- Review findings: a throwing checker made `write` reject after the file was on disk; a more lenient JSON parser could replace the strict error with a later one (`{"a": 0x1, "b": 2,}` was reported as a trailing comma); and a position could be read from input that V8 quotes in its message. Hence one advisory boundary, the strict message with a confirmed position only, and the anchored suffix.
- Second review findings: formatting read the checker's result fields outside the boundary, so a throwing field still failed the call; a lone CR was not counted as a line break; and `.mjs` was parsed with JSX. An adversarial pass over the whole path also found that a BOM made valid JSON warn, that Bun's several-error `AggregateError` gave no verdict, and that Bun's parser-stack overflow on deeply nested valid code was reported as a syntax error.

### Why an extension could not handle it

- The edit and write result text is built inside the built-in tools, which are the only place holding both the before and after contents without a second read; an extension wrapping the tool would have to re-read the file before and after every call.

### Expected merge conflict zones

- LOW: the options interfaces and the returned `content` in the `execute` bodies of `edit-core.ts` and `write-core.ts`; the `createCore*ToolDefinition` option lists in `edit.ts` and `write.ts`.

## 2026-11-18 - The local shell attests its spawned shell to the calling session (#6978)

### What changed

- `packages/coding-agent/src/core/tools/shell-operations.ts`: `BashOperations.exec` options take an optional `sessionId`, and `ShellExecHost` an optional `attestSessionSpawn(sessionId, pid)`. When both are present, the spawned shell's pid is attested on spawn and released on exit, alongside the host's own `onSpawn`/`onExit`.
- `packages/coding-agent/src/core/tools/bash-core.ts` passes the session id whenever it exposes the session environment.
- `packages/coding-agent/src/core/tools/bash.ts` (`createLocalShellOperations`) supplies `attestSessionSpawn` from `core/session-spawn-attestation.ts`; the worker-safe core imports nothing new.

### Why

- senpi#6972: a process a tool call started must be provable as that session's, not as whichever session its environment names.

### Why an extension could not handle it

- The pid exists only inside the core shell path's spawn callback.

### Expected merge conflict zones

- LOW: the `exec` option list in `shell-operations.ts` and the `createLocalShellOperations` host object in `bash.ts`.

## 2026-11-15 - The tool cores show the fs code a wrapped machine error keeps (senpi#6745)

### What changed

- `packages/coding-agent/src/core/tools/fs-error-code.ts`: the fs code on the error itself or on its `cause` wins; the operation layer's `not_found`/`permission_denied`/`aborted` map back to ENOENT/EACCES/ABORT_ERR only when no fs code is carried.
- `packages/coding-agent/src/tools-core.ts`: exports the `CoreCodingTools` type.

### Why

- Review LOWs on #6740 (senpi#6744): a machine that wraps EISDIR as `io_error` made the core edit tool show `io_error` where the local tool shows EISDIR; consumers of the tools-core entry could not name the tuple `createCoreCodingTools` returns.

### Why an extension could not handle it

- Both live in the built-in tools' worker-safe cores and their package entry.

### Expected merge conflict zones

- LOW: `fs-error-code.ts` (fork-only) and the coding-tools export in `tools-core.ts`.

## 2026-11-15 - The bash, read, write and edit tools split into worker-safe cores and local extras (senpi#6740)

### What changed

- `packages/coding-agent/src/core/tools/bash.ts`, `packages/coding-agent/src/core/tools/read.ts`, `packages/coding-agent/src/core/tools/write.ts`, `packages/coding-agent/src/core/tools/edit.ts`: each factory now composes a worker-safe core (new `bash-core.ts`/`bash-schema.ts`/`shell-operations.ts`/`shell-output.ts`, `read-core.ts`/`read-text.ts`, `write-core.ts`, `edit-core.ts`) with its local extras: renderers, the temp-file spill, photon image processing, the local shell config and detached-group tracking, `resolveToCwd` and variant probing, realpath canonicalization and the machine-ops mutation queue. Exported names, option types and results are unchanged; `ReadOperations.readFile` and `EditOperations.readFile` now return `Uint8Array` (a `Buffer` still satisfies them).
- `packages/coding-agent/src/core/tools/output-accumulator.ts`: the accumulator logic moves to `output-accumulator-core.ts` behind an `OutputSpill`; this module keeps `OutputAccumulator` with the same temp-file spill as its default (`createTempFileSpill`).
- `packages/coding-agent/src/core/tools/truncate.ts`: `Buffer` byte work is replaced by `encoding.ts` (TextEncoder/TextDecoder) with identical results; `tail-window.ts` and `secret-output-redactor.ts` likewise.
- `packages/coding-agent/src/core/tools/edit-diff.ts`: `computeEditsDiff` (the fs-reading preview) moves to `edit-preview.ts`; the module keeps only pure helpers.
- `packages/coding-agent/src/core/tools/path-utils.ts`: `resolveReadPathAsync` delegates to the shared `resolveReadPathVariants` (`file-tool-host.ts`); the variant helpers move there unchanged.
- New worker-side helpers: `fs-error-code.ts` maps the operation layer's error codes (`not_found`, `permission_denied`) back to fs codes, so the write baseline and edit error text match the local tools on a machine that reports its own codes; `posix-signals.ts` numbers signals per machine OS for the 128 + n exit code (Linux, Darwin and the BSDs, win32 as Node numbers it, and the common POSIX table for any other OS); the machine spill skips cleanup when nothing reached the machine.
- `machine.ts` builds on the new `tool-machine.ts`; the tool-path `OpContext.limits` now derive from `ops.limits` (the local machine's are `DEFAULT_LIMITS`).

### Why

- A host that runs the built-in tools in a Worker / non-Node host through an injected ToolMachine (senpi#6739) must offer the model the same bash, read, write and edit tools as a local session; their modules reached Node builtins (tools-manager, photon, the TUI renderers, cross-spawn, the temp-file spill), so they could not be bundled for such a host.

### Why an extension could not handle it

- The tool definitions and their default operations are built inside these core modules; an extension can replace a tool but cannot make the built-in one bundle for another host.

### Expected merge conflict zones

- MEDIUM: the import blocks and factory bodies of `bash.ts`, `read.ts`, `write.ts`, `edit.ts` and `output-accumulator.ts` (their execute bodies now live in the `*-core.ts` modules); the `Buffer` lines in `truncate.ts`; the tail of `edit-diff.ts`; the variant probe in `path-utils.ts`.

## 2026-11-15 - bash reads the session's device machine when a command runs (senpi#6720)

### What changed

- `packages/coding-agent/src/core/tools/bash.ts`: `deviceMachine` may be a resolver, read when the command runs, so a machine an extension registers after the tools are built is used. With `OMO_TOOLS_VIA_DAEMON=bash` and no machine, the existing `DeviceUnavailableError`.

### Why

- The device machine now comes from `registerDeviceMachine`, which an extension may call after the bash tool exists.

### Why an extension could not handle it

- The bash tool resolves its executor inside the built-in tool.

### Expected merge conflict zones

- LOW: the operations choice in `createShellToolDefinition`.

## 2026-11-15 - bash gets an executor seam for the session's device, off by default (senpi#6713)

### What changed

- `packages/coding-agent/src/core/tools/bash.ts`: `BashToolOptions.deviceMachine` and the `OMO_TOOLS_VIA_DAEMON` flag (default off). With `bash` named, the tool runs on the injected device machine; with no device the bash tool fails with `DeviceUnavailableError` and never runs locally. Only the bash tool is covered: powershell keeps its own operations, and user `!` commands still run locally (slice 1b, senpi#6717). Slice 1a only: nothing supplies a device machine yet, so no call goes through the device daemon; the relay transport is slice 1b.

### Why

- Q's order that every tool call on a remote device go through that device's hands daemon. A probe showed remote sessions run their tools in-process on the device, so the tool executor needs a seam a relay transport can plug into.

### Why an extension could not handle it

- The executor is chosen inside the built-in tool's construction; an extension cannot swap the operation layer the built-in bash tool uses without this option.

### Expected merge conflict zones

- LOW: `BashToolOptions` and the operations choice in `createBashToolDefinition`.

## 2026-11-11 - The grep description no longer says "inside eval" to agents that get grep as a direct tool (senpi#6426)

### What changed

- `grep/index.ts`: the description reads "Search file contents by pattern and path (from eval, call it as tool.grep({ pattern, path }))" instead of "with tool.grep({ pattern, path }) inside eval".

### Why

- grep is declared `exposure: "eval"`, but the eval-only policy is armed only when an eval tool is registered, so an agent without eval (the QA-executor agent, for one) receives grep as a direct tool and read an instruction it could not follow (code-yeongyu/oh-my-openagent#12522, finding 3).

### Why an extension could not handle it

- The description is the builtin tool's own.

### Expected merge conflict zones

- LOW: the grep description string.

## 2026-11-05 - `read` and `grep` descriptions state folding and page caps (senpi#5998)

### What changed

- `packages/coding-agent/src/core/tools/read.ts`: the description adds that a `.js` or `.json` file of 100+ lines read without offset/limit may come back folded, with markers that are not source and a footer of ranges to reread.
- `packages/coding-agent/src/core/tools/grep/index.ts`: the description adds the defaults (limit 100 matches per page, timeoutMs 30000), the min(20, limit) files-per-page and 20-matches-per-file (200 for one file) caps, and that skip is ignored for a single file.

### Why

- The default read folder and the grep page caps already ran; the descriptions left them out, so an agent took a folded view for the whole file and expected `limit` to raise the per-file cap (senpi#5995).

### Why an extension could not handle it

- The descriptions live on the built-in tool definitions in this directory.

### Expected merge conflict zones

- LOW: the `description` strings in `read.ts` and `grep/index.ts`.

## 2026-11-03 - Multi-file mutation slots are taken once per file and in one order (senpi#5691)

### What changed

- `packages/machine-ops/src/files/mutation-queue.ts` (`@code-yeongyu/senpi-machine-ops`, re-exported from `packages/coding-agent/src/core/tools/file-mutation-queue.ts`): adds `withFileMutationQueues(filePaths, fn)`. It keys every path as the queue does (realpath, case-folded), takes one slot per file, and takes the slots in key order. The hand's device-file rename and the `apply_patch` builtin use it.

### Why

- Nesting two `withFileMutationQueue` calls waits forever when both paths name one file (`a.md` and `./a.md`, a case-only alias, a symlink). Two operations over the same files in swapped order can also wait on each other. `apply_patch` deduplicated and sorted by raw path string, so an alias inside one patch deadlocked it.

### Why an extension could not handle it

- The slot keys and the queue are private to this module; only the module can order and deduplicate by the key it uses.

### Expected merge conflict zones

- LOW: `packages/machine-ops/src/files/mutation-queue.ts`, next to `withFileMutationQueue`.

## 2026-11-03 - Built-in file and shell tools run on the shared machine-ops layer (senpi#5592)

### What changed

- `packages/coding-agent/src/core/tools/read.ts`, `packages/coding-agent/src/core/tools/write.ts`, `packages/coding-agent/src/core/tools/edit.ts`, `packages/coding-agent/src/core/tools/ls.ts`: the default `ReadOperations`, `WriteOperations`, `EditOperations` and `LsOperations` call `MachineOps.files` (`read`, `write`, `edit`'s read/write, `stat`, `list`) through a `ToolMachine` (new `machine` option). Caller-supplied `operations` still win, and `serverPinned` and the write baseline still key on them. Rendering, truncation and error text are unchanged: filesystem errors pass through the layer as the same `fs` errors.
- `packages/coding-agent/src/core/tools/find.ts`: the default fd search runs as `MachineOps.files.glob` (same fd arguments, `.gitignore` handling, limit notice and error text); custom `FindOperations.glob` is unchanged.
- `packages/coding-agent/src/core/tools/bash.ts`, `packages/coding-agent/src/core/tools/powershell.ts`: `createLocalShellOperations` runs the shell through `MachineOps.process.exec` (own process group, same abort/timeout/stream-callback handling, same detached-group tracking via `onSpawn`/`onExit`). The tool path records no scope token: it writes nothing under the agent dir and the command's environment is exactly `getShellEnv()`, as before. `createLocalBashOperations` and `createLocalPowerShellOperations` take an optional machine.
- `packages/coding-agent/src/core/tools/index.ts`: `ToolsOptions` gains `machineOps` and `machinePolicy` (typed `ToolPathPolicy`: only `beforeOp`; `filesystem` and `afterOp` are compile errors because the tool path would ignore them); `createAllToolDefinitions`, `createCodingTools` and `createReadOnlyTools` pass one `ToolMachine` to every tool. With a `machinePolicy.beforeOp`, each tool call runs it exactly once before any effect, and a denial throws its reason; without one the tools keep their exact timing (no added await).
- `packages/coding-agent/src/core/tools/file-mutation-queue.ts`, `packages/coding-agent/src/core/tools/filesystem-policy.ts`, `packages/coding-agent/src/core/tools/bounded-realpath.ts`: re-export the implementations that moved to `@code-yeongyu/senpi-machine-ops`. The package carries its own copies of the open-free realpath walker and `waitForChildProcess`; `src/utils/paths.ts` and `src/utils/child-process.ts` keep theirs because release scripts and worker bundles load them from source without a package build.
- New `packages/coding-agent/src/core/tools/machine.ts`: the process-wide local `MachineOps` (no `stateDir`, so no disk state; in-process PTY holder, `killProcessTree`, fd via `ensureTool`) and `createToolMachine`.
- `packages/coding-agent/src/core/tools/grep/index.ts`: the path probe uses `MachineOps.files.stat`; the search engine is unchanged.

### Why

- A remote machine executor and the agent's own tools must share one implementation of file and process operations, their limits and their permission checks. The shared layer is the new engine-free workspace package `packages/machine-ops` (`@code-yeongyu/senpi-machine-ops`), which imports nothing from `packages/agent` or `packages/coding-agent`.

### Why an extension could not handle it

- The built-in tools' default operations live in core; an extension can replace a tool but cannot change the default implementation behind `ReadOperations`, `WriteOperations`, `EditOperations`, `LsOperations` or `createLocalBashOperations`.

### Expected merge conflict zones

- MEDIUM: the default-operations blocks and the start of `execute` in `read.ts`, `write.ts`, `edit.ts`, `ls.ts`, `find.ts`; `createLocalShellOperations` in `bash.ts`; `createAllToolDefinitions` in `index.ts`.

## 2026-11-03 - Full-section guidelines for the built-in tools (senpi#5665)

### What changed

- `packages/coding-agent/src/core/tools/bash.ts`, `powershell.ts`, `edit.ts`, `read.ts`, `write.ts`, `grep/index.ts`: each `*ToolSystemPromptContribution` keeps its pre-#5342 `fullGuidelines` beside the diet `guidelines`, exposed as `fullPromptGuidelines` (`ShellToolConfig.fullPromptGuidelines` for the shell tools).

### Why

- A beta tester reported that Opus 5.5 got slower and less capable after the senpi#5335 diet (#5342) shipped. Q's order: revert the diet only for the Fable and Opus presets; every other model keeps it.

### Why an extension could not handle it

- The text lives in builtin prompt generators, builtin tool definitions, and builtin extension prompt hooks, and the preset that selects the wording is a builtin extension.

### Expected merge conflict zones

- LOW: the contribution constants and the definitions' prompt fields.

## 2026-11-01 - System prompt diet, shared modules (senpi#5335)

### What changed

- `packages/coding-agent/src/core/tools/edit.ts`: the four guideline bullets (all restated by the `edits[]` schema) become one: "Put every change to one file into a single edit call."
- `packages/coding-agent/src/core/tools/grep/index.ts`: the grep guideline is dropped; `getEvalOnlyGrepGuideline` carries the merged rule.
- `packages/coding-agent/src/core/tools/bash.ts`, `packages/coding-agent/src/core/tools/powershell.ts`: the PI_* guideline reads "PI_* environment variables carry the current model and session details."
- Terse pass: `packages/coding-agent/src/core/tools/read.ts`, `packages/coding-agent/src/core/tools/write.ts`, `packages/coding-agent/src/core/tools/edit.ts`, `packages/coding-agent/src/core/tools/bash.ts`, and `packages/coding-agent/src/core/tools/powershell.ts` shorten their guideline wording.

### Why

- senpi#5335: tool guidelines restated the tool schema.

### Why an extension could not handle it

- Tool guidelines are defined on the core tool definitions.

### Expected merge conflict zones

- LOW: the `guidelines` arrays of the four tools.

## 2026-10-31 - Agent-shell results carry the engine trust status under a fallback (senpi#5241)

### What changed

- `packages/coding-agent/src/core/tools/bash.ts`: the non-zero exit result calls `annotateShellTrust` (`engine-trust/shell-trust.ts`). Under an adopted fallback generation it adds `trust` (`status` from the adopted record, plus a heuristic `hint` with the matched pattern id when the output looks like a certificate verification error) to `details` and `structuredContent`, and appends one fixed catalog line for the model only when a hint is present. `BashToolDetails` gains the optional `trust` field. The success `outputSchema` and every result without a fallback are unchanged.

### Why

- omo#10762 design 6.7: an agent-shell command can fail TLS verification under a degraded certificate import while the engine's own requests succeed. The status must come from the adopted record, never from command output, which can forge any footer or trust line (design M16).

### Why an extension could not handle it

- The adopted trust record and the structured bash result are both built inside the core tool's result path. An extension sees the result after it is built and has no trusted view of the exit status and full output together.

### Expected merge conflict zones

- LOW: the `exitCode !== 0` branch of `createShellToolDefinition`'s execute, and the `BashToolDetails` interface.

## 2026-11-02 - read can ignore the context model on a runtime without a session (senpi#5413)

### What changed

- `packages/coding-agent/src/core/tools/read.ts`: new `ReadToolOptions.contextModel` (default `true`). When `false`, `read` does not read `ctx.model`: no model-specific image note, and the image resize profile falls back to `resizeOptions`, as it already does when no execution context is passed.

### Why

- A runtime that owns no session (`bootstrapRuntime()` without a `sessionManager`, senpi#5223) refuses its loop-side context members by name, `model` included, so `read` threw on every call there. That runtime is how a tool-execution-only process will run the built-in tools (brain/hand split).

### Why an extension could not handle it

- `read` is a core built-in tool; how it reads its execution context is decided inside its definition.

### Expected merge conflict zones

- LOW: the `ReadToolOptions` property list and the two `model` reads in `createReadToolDefinition`'s image branch.

## 2026-10-27 - The core bash tool applies the session's caller env (fixes senpi#4381)

### What changed

- `packages/coding-agent/src/core/tools/bash.ts`: `resolveSpawnContext` applies `ctx.sessionEnv` to the subprocess environment after the session's `PI_*` values, when the session environment is exposed.

### Why

- On a shared host the process environment is every session's; the variables a caller passed for ONE session must come from that session's context, as `OMO_BROWSER_ENGINE` does.

### Why an extension could not handle it

- The core bash tool's spawn environment is built inside the tool, out of reach of the extension API.

### Expected merge conflict zones

- LOW: the `exposeSessionEnvironment` block in `resolveSpawnContext`.

## 2026-10-26 - Redact shell output before accumulation (senpi#4358)

### What changed

- `packages/coding-agent/src/core/tools/secret-output-redactor.ts`: bounded incremental tokenization for credential prefixes, JWTs, PEM private keys, Bearer credentials and secret-named assignments; preserve incomplete-token state across chunks and omit hidden OSC payloads.
- Review fixes: detect credential prefixes inside URL/path/assignment tokens at non-alphanumeric boundaries, consume full charset-designation escapes, anchor AUTH/AUTHORIZATION key segments, require token-shaped Bearer values, and end unclosed quoted assignments at a newline.
- Idle flush withholds tokens once a full public credential prefix or Bearer value has begun, including incomplete AWS/Google keys and JWTs. Mere prefix fragments (`I`, `e.g.`, `git`, `sk`, `AI`) remain visible. Delimiters release withheld tokens redacted or verbatim using complete-shape rules; EOF masks incomplete started shapes as public prefix plus `<redacted>`, without repeating published prefix characters. Secret assignment values remain masked from their first character.
- `packages/coding-agent/src/core/tools/bash.ts`: opt-in per-stream redaction before output accumulation, streaming updates, truncation, structured output and spill writes; flush pending tokens on completion or error.

### Why

- Redacting a final result is too late: a partial token or an unredacted spill file can already have reached the agent.

### Why an extension could not handle it

- The accumulator and its spill writes are internal to the core tool's execution.

### Expected merge conflict zones

- `BashOperations` output callback options and `createShellToolDefinition` output ingestion/finalization.

## 2026-10-19 - Read-only built-in tools declare `workspaceEffect: "read"` (senpi#3717)

### What changed

- `packages/coding-agent/src/core/tools/read.ts`, `find.ts`, `ls.ts` (and fork-only `glob.ts`, `grep/index.ts`): each definition sets `workspaceEffect: "read"`, so it runs while a tool barrier is armed.

### Why

A client that captures a pre-turn workspace checkpoint had to finish the capture before sending the prompt, because a write tool could run before it was ready; that capture sat on the send-to-first-request path. A session tool barrier lets the prompt go out at once while workspace-changing tools wait for the client's release.

### Why an extension could not handle it

The built-in definitions are upstream-owned; the classification belongs on the definition, not in a name list an extension would have to keep in sync.

### Expected merge conflict zones

- Each factory's returned definition head (the `name` property line).

## 2026-10-19 - A stuck lock holder fails its waiters fast (senpi#3622)

### What changed

- `packages/coding-agent/src/core/tools/file-mutation-queue.ts`: `acquireFileMutationLock` resolves with a `FileMutationLock` - the release, plus `markStuck(holder)`. A stuck mark keeps the slot held and fails every waiter on that file (queued or later, through `acquireFileMutationLock` or `withFileMutationQueue`) with `FileLockedByStuckModuleError` (`file_locked_by_stuck_module`), passing each refused waiter's queued slot on as an abort does; the release clears the mark. Both entry points now share one registration and one wait.

### Why

An in-process `ctx.offload` module that outlives its deadline cannot be stopped, so its lock must stay held (a release could interleave a second writer with its write); without the mark, the session's own edit and write tools would wait on that file forever.

### Why an extension could not handle it

The queue and its waiters are module-private to this file; only it can refuse a waiter that is already queued.

### Expected merge conflict zones

- `packages/coding-agent/src/core/tools/file-mutation-queue.ts`: the bodies of `acquireFileMutationLock` and `withFileMutationQueue`, now over the shared `registerSlot` / `waitTurn`.

## 2026-10-18 - The file mutation queue can be held across a call (senpi#3566 todo 7)

### What changed

- `packages/coding-agent/src/core/tools/file-mutation-queue.ts`: `acquireFileMutationLock(filePath, signal?)` takes the same per-file slot as `withFileMutationQueue` (same map, same `getMutationQueueKey` identity, same registration order) and resolves with its release once every earlier mutation of the file has finished. A waiter whose signal aborts rejects without ever holding the slot, and the slot it queued passes on as soon as its predecessor finishes. `withFileMutationQueue` is unchanged.

### Why

A tool body running in the session's tool child must serialize its writes with the session's own file tools; the server holds the slot for it between `lock_file` and `unlock_file`, which a callback-scoped queue cannot express.

### Why an extension could not handle it

The queue map is module-private to this file; a second queue elsewhere would not serialize against the built-in edit and write tools.

### Expected merge conflict zones

- `packages/coding-agent/src/core/tools/file-mutation-queue.ts`: the new export between `getMutationQueueKey` and `withFileMutationQueue`.

## 2026-10-19 - Tool-dispatcher review fixes: every call through the dispatcher, exact server pins (senpi#3574)

### What changed

- `packages/coding-agent/src/core/tools/tool-definition-wrapper.ts`: with a dispatcher, every call goes through `dispatcher.run`, including the context-less one (the dispatcher's in-process path runs it unchanged); the wrapped tool's details type admits `ToolUnavailableDetails`.
- `packages/coding-agent/src/core/tools/bash.ts`: `createShellToolDefinition` also pins the tool to the server when the caller injected a `spawnHook`.
- `packages/coding-agent/src/core/tools/powershell.ts`: drops the pin its own default local operations would set and pins only for caller-injected `operations` or `spawnHook`.

### Why

The #3574 review: a call that skipped the dispatcher was never observed or placed, a `spawnHook` is caller code that must run where the caller is, and PowerShell's default operations are not caller-injected, so they must not pin it.

### Why an extension could not handle it

Tool wrapping and the built-in tool factories are core; an extension cannot route a built-in tool's calls or set its placement.

### Expected merge conflict zones

- `packages/coding-agent/src/core/tools/tool-definition-wrapper.ts`: the `execute` body of `wrapToolDefinition`.
- `packages/coding-agent/src/core/tools/bash.ts`: the `serverPinned` spread at the head of `createShellToolDefinition`'s returned definition.
- `packages/coding-agent/src/core/tools/powershell.ts`: `createPowerShellToolDefinition`'s body.

## 2026-10-19 - Never signal a child whose spawn failed (senpi#3706)

### What changed

- `packages/coding-agent/src/core/tools/find.ts`: its stop/timeout/abort path calls `signalSpawnedChild` (`packages/coding-agent/src/utils/child-signal.ts`), which sends nothing to a child without a pid, instead of calling `kill()` on it directly.

### Why

On Node before 24.22.0 / 26.10.0 (nodejs/node#65052), `kill()` on a child whose spawn failed (no pid) becomes `kill(0, signal)` and signals the caller's own process group, killing senpi and the rest of the terminal's foreground job.

### Why an extension could not handle it

The affected calls are inside core stop paths; nothing outside them owns those child processes.

### Expected merge conflict zones

The single `kill()` call on each listed path's stop/timeout/abort branch.

## 2026-10-18 - Tool factories pin injected operations to the server; the wrapper routes through ToolDispatcher (senpi#3566)

### What changed

- `packages/coding-agent/src/core/tools/tool-definition-wrapper.ts`: `wrapToolDefinition`/`wrapToolDefinitions` take an optional `ToolDispatcher`; with one and a resolved context, execute goes through `dispatcher.run({ definition, toolCallId, params, signal, onUpdate, ctx })`; otherwise the call is unchanged, keeping upstream's `as ExtensionToolContext` idiom for the factory-less no-context case, so standalone `createBashTool` consumers keep today's behavior.
- `packages/coding-agent/src/core/tools/read.ts`, `edit.ts`, `write.ts`, `find.ts`, `ls.ts`, `bash.ts`, `grep/index.ts`: each factory sets `serverPinned: true` on its returned definition when the caller injected `operations` or a filesystem-policy override (bash marks injected `operations`; powershell inherits through `createShellToolDefinition`, which always passes explicit operations). Such definitions execute on the session's server process even under `--tool-runtime child` with `placement: "child"`.

### Why

A definition that closes over caller-injected operations or policy cannot run in a tool child, and the dispatcher needs the single wrapper seam for every tool call (senpi#3566).

### Why an extension could not handle it

Core tool factories and the core wrapper are upstream-owned surfaces an extension cannot replace.

### Expected merge conflict zones

- `packages/coding-agent/src/core/tools/tool-definition-wrapper.ts`: the `wrapToolDefinition` execute.
- Each factory's returned definition head (the `name` property line).

## 2026-09-30 - Sync with upstream v0.99.1 (6a4af07d6): extension loader, runner and wrappers

### What changed

- `packages/coding-agent/src/core/tools/tool-definition-wrapper.ts`: What changed: forwards both fork `freeform` and upstream `outputSchema` in `wrapToolDefinition()` and `createToolDefinitionFromAgentTool()`; context factory is upstream `ToolContextFactory(toolCallId, signal) => ExtensionToolContext`. Why: structured tool output and freeform tools coexist. Why an extension could not handle it: core tool wrapper. Expected merge conflict zones: the property lists after `parameters`.

### Why

Upstream v0.99.1 (6a4af07d6) changed these paths while the fork carries its own behavior; the extension loader/runner/wrapper adopt upstream contracts additively and keep the fork builtins, signatures and loader alias table (plan D-2).

### Why an extension could not handle it

This is the extension host itself; extensions cannot redefine how they are loaded, wrapped or dispatched.

### Expected merge conflict zones

Every path listed above conflicts again where upstream edits the hunks named in its line; the fork-kept constructs named there are the anchors to preserve.

## 2026-09-30 - Sync with upstream v0.99.1 (6a4af07d6): tools and shell utilities

### What changed

- `packages/coding-agent/src/core/tools/bash.ts`: `core/tools/bash.ts`: structured bash result (`outputSchema` = `bashOutputSchema`; `structuredContent` = { output, truncated, full_output_path?, exit_code, wall_time_seconds }) for programmatic callers, capped at 1 MiB (`STRUCTURED_OUTPUT_MAX_BYTES`); empty output is `""` there while the model text stays `(no output)`. `core/tools/bash.ts`: a non-zero exit is now an `isError: true` result carrying `structuredContent` instead of a thrown error; the error text is unchanged (`<output>\n\nCommand exited with code N`). `core/tools/bash.ts`: signal-terminated shells report 128 + signal number (`child.signalCode` via `os.constants.signals`, 1 when unknown); a null exit code from custom `BashOperations` throws `Command terminated without an exit code`. `bash.ts`: eval-only marker `exposure: "eval"` on `createBashToolDefinition`; timeout validation; stream-callback error propagation; spill cleanup and `AggregateError` finalization; detached-group tracking (`noteDetachedChildExited`/`pruneTrackedDetachedChildren`, senpi#1697); PI_SESSION_CWD/PI_GOAL_STORE_FILE env; successful results keep the fork model-only truncation notice (`modelOnlyText`) as a separate content part.
- `packages/coding-agent/src/core/tools/output-accumulator.ts`: `core/tools/output-accumulator.ts`: `readFullOutput(maxBytes)` + `FullOutput` (head/tail around an omission marker, UTF-8 boundary safe). `output-accumulator.ts`: fork `TailWindow`, `appendText()` string chunks (now encoded for `readFullOutput`), spill-error handling and `removeTempFile()`.
- `packages/coding-agent/src/core/tools/read.ts`: `core/tools/read.ts`: `ReadToolOptions.resizeOptions` fallback and model `inputLimits.images.resize` passed to `processImage`. `read.ts`: structural folder options, local:// guard, filesystem policy checker, model-only continuation notices.
- `packages/coding-agent/src/core/tools/render-utils.ts`: `core/tools/render-utils.ts` (silent merge, reviewed): `formatToolCallWithArgs` generic header helper added beside the fork model-only `getTextOutput` filter.

### Why

Upstream v0.99.1 (6a4af07d6) changed these paths while the fork carries its own behavior; tools and shell utils adopt upstream bash/read fixes and keep fork output shapes and hooks (plan D-15).

### Why an extension could not handle it

Built-in tool execution and shell handling are core tool implementations that extensions call, not replace.

### Expected merge conflict zones

Every path listed above conflicts again where upstream edits the hunks named in its line; the fork-kept constructs named there are the anchors to preserve.

## Read paths wrapped in quotes resolve to the file (2026-09-27)

### What changed

- `packages/coding-agent/src/core/tools/path-utils.ts`: `resolveReadPath()` and `resolveReadPathAsync()` fall back to the path without one pair of surrounding `"` or `'` quotes (optionally after `@`) when the literal path does not exist.

### Why

Windows Explorer's "Copy as path" produces `"C:\Users\<user>\Pictures\Screenshots\aaa.png"`. A real `windows-latest` run for [#2170](https://github.com/code-yeongyu/senpi/issues/2170) showed that the read tool resolved it relative to the working directory (`<cwd>\"C:\...`) and failed with ENOENT. A file whose name really contains the quotes still wins, because the fallback only runs when the literal path is missing.

### Why an extension could not handle it

Path resolution happens inside the builtin read tool before any extension hook sees the file.

### Expected merge conflict zones

- LOW: the first fallback in `resolveReadPath()` / `resolveReadPathAsync()`, next to the macOS screenshot variants.

## Default reads consult the frozen fold engine for their language (2026-09-16)

### What changed

- `packages/coding-agent/src/core/tools/read.ts`: the default summary path awaits `prepareReadFolder` for the resolved absolute path before composing the summary, and re-checks the abort flag afterwards. Explicit offset/limit rereads, truncated reads and unselected languages are unaffected: the prepared folder is the injected folder itself unless the frozen selection binds that language to the grammar engine.

### Why

- #1685 freezes JavaScript structural reads on a grammar the engine loads lazily, on the first structural read for that language. The read tool is the only place that knows the path being read, so it is where the grammar load belongs; a missing or unusable grammar returns the same folder the tool already had.

### Why an extension could not handle it

- The builtin read tool composes its own output, and no extension hook runs between reading the file and composing the default summary.

### Expected merge conflict zones

- LOW: the `createDefaultReadSummary` call site inside `createReadToolDefinition` in `packages/coding-agent/src/core/tools/read.ts`, already fork-owned since the structural read delivery.

## Bash keeps its process group until the last descendant exits (2026-09-15)

### What changed

- `packages/coding-agent/src/core/tools/bash.ts` (`createLocalShellOperations`): the exec `finally` no longer untracks the shell pid the moment the shell is gone. Both branches now call `noteDetachedChildExited(pid)`, which keeps the entry tracked when the shell's process group still has members, and the block ends with `pruneTrackedDetachedChildren()` so drained groups cannot accumulate across a session.

### Why

- `packages/coding-agent/src/core/tools/bash.ts` spawns the shell `detached`, so a command that backgrounds work (`sleep 30 &`, `nohup server &`) leaves those descendants alive in the shell's group after the shell itself exits. Untracking on exit dropped shutdown's only handle on them, so SIGHUP/SIGTERM cleanup left them running ([#1697](https://github.com/code-yeongyu/senpi/issues/1697)).

### Why an extension could not handle it

- `packages/coding-agent/src/core/tools/bash.ts` owns the spawn/wait/cleanup seam of the builtin shell backend; no extension hook runs inside that `finally`, and extensions cannot register a process group with the host's shutdown cleanup.

### Expected merge conflict zones

- LOW: the exec `finally` block in `createLocalShellOperations` inside `packages/coding-agent/src/core/tools/bash.ts`, which the fork already diverges in for the abort/kill-grace tracking (2026-07-18 entry below).

## Structural default reads with exact range fallback (2026-09-13)

### What changed

- `packages/coding-agent/src/core/tools/read.ts`: adds optional folder injection and uses the agent-layer pure view only for supported, non-prose default reads accepted by the unchanged truncator. Explicit offset/limit rereads remain verbatim; aborted reads never enter the folder.
- `packages/coding-agent/src/core/tools/index.ts`: injects the frozen selected folder when constructing the session, coding and read-only tool sets, preserving image/policy options and explicit folder overrides.

### Why

- `packages/coding-agent/src/core/tools/read.ts`: structural defaults reduce code output without hiding exact source from edit consumers or changing continuation/large-line footers.
- `packages/coding-agent/src/core/tools/index.ts`: normal sessions already supply image and policy options, so composition must inject the same folder without overwriting those settings.

### Why an extension could not handle it

- `packages/coding-agent/src/core/tools/read.ts`: exact raw-range and truncation composition belongs inside the existing builtin; replacing it would diverge from the independent harness reader.
- `packages/coding-agent/src/core/tools/index.ts`: these factories own the built-in tool sets before extension execution.

### Expected merge conflict zones

- LOW: `packages/coding-agent/src/core/tools/read.ts` imports, options and text-output branch. Keep both truncate modules and existing edit matching unchanged.
- LOW: `packages/coding-agent/src/core/tools/index.ts` selected-folder import and read option construction in the three factories.

## Re-export the grep tool from its engine-backed module (2026-09-14)

### What changed

- `packages/coding-agent/src/core/tools/grep.ts`: reduced to `export * from "./grep/index.ts"`. The tool implementation now lives in the `grep/` directory (engine contract, native and ripgrep engines, pattern ladder, formatting, renderer), and this file stays as the import path every existing caller already uses.

### Why

- `packages/coding-agent/src/core/tools/grep.ts`: the engine-backed tool is several modules, not one file, and callers plus extension consumers import it by this path; keeping the module as a re-export moves the implementation without breaking those imports (Refs #1678).

### Why an extension could not handle it

- `packages/coding-agent/src/core/tools/grep.ts`: the builtin tool factory is constructed by core session setup, so its module boundary cannot be relocated from an extension.

### Expected merge conflict zones

- HIGH: `packages/coding-agent/src/core/tools/grep.ts` resolves to this re-export on sync; upstream edits to the old single-file implementation must be replayed inside `packages/coding-agent/src/core/tools/grep/` instead.

## Align Cursor grep output with the engine-backed renderer (2026-09-14)

- Cursor `pi_grep` calls now use the supported grep schema and the engine renderer's structured footer.

## Restore grep to the registered tool surface (2026-09-14)

### What changed

- `packages/coding-agent/src/core/tools/index.ts`: delete temporarilyDisabledToolNames and its temporary-withholding comment. Grep remains constructed as before; session defaults now activate it, and its declared eval exposure alone withholds it when eval is registered. Find and ls are unchanged.

### Why

- `packages/coding-agent/src/core/tools/index.ts`: the temporary export fed catalog and selection filters that hid grep from codemode discovery even though the executable registry still contained it.

### Why an extension could not handle it

- `packages/coding-agent/src/core/tools/index.ts`: an extension cannot remove a core export consumed by session registry construction; the temporary filter must be deleted at its source.

### Expected merge conflict zones

- `packages/coding-agent/src/core/tools/index.ts`: allToolNames / ToolsOptions boundary. Preserve upstream tool names; do not reintroduce the deleted temporary set.

## Declared eval exposure for builtin shells and grep (2026-09-14)

### What changed

- `packages/coding-agent/src/core/tools/bash.ts`, `packages/coding-agent/src/core/tools/grep.ts`, and `packages/coding-agent/src/core/tools/powershell.ts`: the preceding S1 policy change declares exposure: "eval" on each tool definition. PowerShell wraps the shared shell definition and overrides its exposure. This entry records that prerequisite for the grep surface restoration; no additional runtime change is made here.

### Why

- `packages/coding-agent/src/core/tools/bash.ts`, `packages/coding-agent/src/core/tools/grep.ts`, and `packages/coding-agent/src/core/tools/powershell.ts`: declarations let the session derive eval-only routing from registered definitions rather than a hardcoded builtin name set, while sessions without eval retain direct access.

### Why an extension could not handle it

- `packages/coding-agent/src/core/tools/bash.ts`, `packages/coding-agent/src/core/tools/grep.ts`, and `packages/coding-agent/src/core/tools/powershell.ts`: the core factories own their exposure metadata before the session constructs its catalog; a later extension cannot retroactively supply that declaration to every caller.

### Expected merge conflict zones

- `packages/coding-agent/src/core/tools/bash.ts` and `packages/coding-agent/src/core/tools/grep.ts`: returned definition metadata. `packages/coding-agent/src/core/tools/powershell.ts`: the createShellToolDefinition wrapper. Preserve exposure: "eval" alongside upstream factory changes.

## Session cwd and goal-store environment keys (2026-09-13)

### What changed

- `packages/coding-agent/src/core/tools/bash.ts` extends `resolveSpawnContext()` with `PI_SESSION_CWD` from `ctx.cwd` and optional `PI_GOAL_STORE_FILE` from `ctx.goalStoreFile`. Both inherited keys are deleted before active session values are applied, and injection still precedes `spawnHook`. With session exposure disabled or the optional goal path absent, stale inherited values remain unset.

### Why

- `packages/coding-agent/src/core/tools/bash.ts` must give shell children the active session's working directory and authoritative goal-store path rather than inherited parent-session values. The session cwd can differ from a spawn-hook override, and the goal path cannot be inferred reliably from the session JSONL path for overridden session directories or in-memory sessions.

### Why an extension could not handle it

- `packages/coding-agent/src/core/tools/bash.ts` owns the core shell spawn environment and its session-exposure opt-out. A consumer extension cannot enforce the delete-then-set contract for every core shell child or guarantee that custom spawn hooks receive the resolved values.

### Expected merge conflict zones

- LOW: the inherited-key deletion list and active-context assignment block in `resolveSpawnContext()` in `packages/coding-agent/src/core/tools/bash.ts`. Preserve injection before `spawnHook` and the `exposeSessionEnvironment` gate.

### Tests

- `packages/coding-agent/test/suite/bash-session-env.test.ts`: real registered shell children receive both values; opt-out and optional-getter omission clear inherited values.
- `packages/coding-agent/test/sdk-session-manager.test.ts`: SDK-created session metadata reaches the registered bash tool.
- `packages/coding-agent/test/agent-session-dynamic-tools.test.ts`: existing custom spawn-hook and session-exposure opt-out coverage.

## Compact memory read classifications with stable headlines (2026-09-09)

### What changed

- `packages/coding-agent/src/core/tools/read.ts`: consults registered classifiers after the SKILL.md check and before pi docs and AGENTS/CLAUDE resource classification. Memory reads render an accent headline and label with the existing line range and expand hint; docs/resource/skill formatting is unchanged.
- `packages/coding-agent/src/core/tools/read.ts`: caches classifications, including unclaimed paths, by raw path in each tool call's renderer state so redraws and expand/collapse do not choose another headline.
- `packages/coding-agent/src/core/tools/read-classifiers.ts` (new, fork-only): defines the shared classification types and a first-claim registry with idempotent unregister functions. Throwing classifiers are reported and skipped.

### Why

- `packages/coding-agent/src/core/tools/read.ts` needs to recognize extension-owned memory paths without hardcoding memory storage layouts, while keeping SKILL.md precedence and stable transcript headlines.

### Why an extension could not handle it

- `packages/coding-agent/src/core/tools/read.ts` owns built-in compact classification and per-call rendering state. An extension could replace the whole read renderer, but could not previously contribute a classification while retaining the host's existing formats and expansion behavior.

### Expected merge conflict zones

- MEDIUM: imports, `ReadRenderState`, `getCompactReadClassification`, `formatCompactReadCall`, and `createReadToolDefinition` in `packages/coding-agent/src/core/tools/read.ts`. Preserve classifier priority and per-call memoization when taking upstream renderer changes.
- LOW: `packages/coding-agent/src/core/tools/read-classifiers.ts` is a new fork-only module.

## Canonical identity is resolved, not guessed (2026-09-07)

### What changed

- `bounded-realpath.ts` (new) holds the shared pieces: `withResolutionDeadline` races a resolution against `RESOLUTION_DEADLINE_MS` (2s) and attaches a handler to the abandoned promise, `isMissingPathError`, and `foldPathForCaseInsensitiveFilesystem`.
- `filesystem-policy.ts` `canonicalizeFilesystemPath` goes back to the `realpath` walk-up it used before the same-day open-free change, now raced against that deadline; past the deadline `realpathWithoutOpenStrict` answers instead.
- `file-mutation-queue.ts` `getMutationQueueKey` likewise resolves with `realpath` under the deadline, keeps the ENOENT tolerance, falls back to the strict walker, and folds the key on filesystems that ignore case.

### Why

- The open-free walker cannot supply what these two callers need. It preserves the caller's spelling, so on a case-insensitive volume `Notes.txt` and `notes.txt` became two mutation-queue keys for one file and concurrent edits stopped being serialized. It also tolerated every error, so EACCES/EIO/ELOOP produced an unresolved path presented as canonical where `realpath` had failed closed. Only the kernel knows the on-disk spelling, so correctness has to come from `realpath` and boundedness from the deadline, not the reverse.
- The deadline keeps the wedged-mount fix: `realpath` never returns on a macOS autofs trigger, and these run before every read/ls/grep/find/edit/write, so the caller still gets an answer while the doomed I/O is what fails.

### Why an extension could not handle it

- Both functions are core tool infrastructure that the built-in file tools call before any extension hook runs; the canonical path they produce is the input to extension containment policies.

### Expected merge conflict zones

- `filesystem-policy.ts` import block and `canonicalizeFilesystemPath` (upstream keeps a plain realpath walk-up); `file-mutation-queue.ts` `getMutationQueueKey`; `bounded-realpath.ts` is fork-only.
- `test/canonical-path-identity.test.ts`, `test/bounded-realpath.test.ts` (new).

## Filesystem canonicalization never opens a path component (2026-09-07)

### What changed

- `filesystem-policy.ts` `canonicalizeFilesystemPath` is now `realpathWithoutOpen(resolve(filePath))` (shared walker in `src/utils/paths.ts`) instead of an `fs.promises.realpath` walk-up that climbed to the nearest existing ancestor, retrying `lstat`/`readlink` per level. The walker keeps the same contract — symlinks resolved, missing descendants appended verbatim — so the local `isMissingPathError` helper is gone.
- `file-mutation-queue.ts` `getMutationQueueKey` uses the same walker, so the queue key for a path that does not exist yet is still its resolved form.

### Why

- `canonicalizeFilesystemPath` runs before every `read`/`ls`/`grep`/`find`/`edit`/`write` and has no deadline of its own. Bun implements `fs.realpath*` by `open(2)`-ing every directory it resolves, so a path under a wedged mount (a macOS autofs trigger whose automounter never answers) stalled the tool call forever — measured on such a host: `canonicalizeFilesystemPath(<trigger>/probe.log)` was still pending after 4s with no error, while the `lstat` walker returns immediately. The same open-based resolution also fails with EACCES under an execute-only directory, which #1419 already fixed for the permission classifier.
- The mutation-queue key must be stable for the same file, so it needs the same resolver the policy layer uses.

### Why an extension could not handle it

- Both functions are core tool infrastructure invoked by the built-in file tools before any extension hook runs.

### Expected merge conflict zones

- `filesystem-policy.ts` import block and the `canonicalizeFilesystemPath` body (upstream keeps the realpath walk-up).
- `file-mutation-queue.ts` import block and `getMutationQueueKey`.
- `test/filesystem-policy-canonicalize.test.ts` (new: symlinked parent, missing descendants, no-realpath proof, execute-only directory).

## Adopt upstream ctx.cwd tool resolution without dropping fork tool surfaces (2026-09-03)

### What changed

- `read.ts`, `write.ts`, `edit.ts`, `grep.ts`, `find.ts`, `ls.ts`, and `bash.ts` resolve
  filesystem/spawn cwd as `ctx?.cwd || cwd` (upstream 62835ea81) while keeping fork additions:
  the read-tool `local://` URI guard, `FilesystemPolicyChecker` / permission hooks on
  read/write/edit/grep/find/ls, snake_case tool naming, eval-only routing hooks, and bash spawn
  context.
- `write.ts` success text is now `Successfully wrote to <path>` (upstream e583b290a) but still
  returns `details: createWriteDetails(path, content, baseline)` so TUI write-diff rendering
  survives.

### Why

- Upstream tests assert per-call `ExtensionContext.cwd` overrides. Taking only ours would fail
  those tests; taking only theirs would drop the local:// guard, filesystem policy, and write
  details that the fork's TUI and eval kernel depend on.

### Why an extension could not handle it

- Builtin tool execute paths and their result `details` shape are core wiring. Extensions cannot
  rewrite cwd resolution or restore write-diff details after the tool has already returned.

### Expected merge conflict zones

- Import blocks that add `ExtensionContext` next to `FilesystemPolicyChecker`.
- `write.ts` execute return (`content` text vs `details`).
- `grep.ts` `searchPath` (fork computes it before the policy check; upstream added a second
  assignment after `ensureTool`).

## grep is temporarily withheld from the model-facing tool surface (2026-08-29)

Historical entry, superseded by the 2026-09-14 restoration above. The temporary set is deleted, not retained empty; grep withholding now comes only from the eval-only policy.

### What changed

- `index.ts`: added `temporarilyDisabledToolNames`, currently holding `grep`. Tools named here are
  still constructed by `createAllToolDefinitions` and stay resolvable through
  `AgentSession.getRegisteredTool`, but are dropped from the prompt-bearing tool definitions and
  from the active tool names, so the model can neither see nor call them.

### Why

- Search routing is being re-evaluated and the model should not reach for `grep` in the meantime.
  This is a withholding, not a removal: every grep code path stays intact, and restoring the tool
  is deleting its entry from the set.

### Why an extension could not handle it

- The withheld set has to be applied where the session materializes its tool surface; an extension
  cannot remove a builtin from the prompt-bearing definitions or the active tool names.

### Expected merge conflict zones

- `index.ts`: the historical temporary export below `allToolNames` is now deleted. Keep upstream tool-name edits without restoring the set.

## Output spill streams capture early storage failures (2026-08-26)

### What changed

- `output-accumulator.ts`: attaches an `error` listener when its full-output `WriteStream` is
  created, records the first failure, and rejects `closeTempFile()` even when the failure happened
  before close began.
- `output-accumulator.ts`: waits for terminal `close` rather than `finish`, rejects premature close,
  and removes failed unreturnable spills while preserving successful paths.
- `bash.ts`: captures streaming/final update callback failures, always closes the active
  `OutputAccumulator`, and aggregates cleanup failures without masking the callback error.

### Why

- Bash output can cross the in-memory limit while `/tmp` is quota-exhausted. The stream previously
  had no listener until `closeTempFile()`, so an early `EDQUOT`/`ENOSPC` event reached
  `uncaughtException` and killed the TUI. The normal tool promise now owns that failure.

### Why an extension could not handle it

- The built-in shell tool writes the spill stream before extension result hooks run.

### Expected merge conflict zones

- LOW: `output-accumulator.ts` stream creation and close lifecycle.
- MEDIUM: `output-accumulator.ts` close/removal policy and `bash.ts` final update settlement.

## Tooling layer re-diverges from upstream dcd4619 (2026-08-25)

### What changed

- `packages/coding-agent/src/core/tools/bash.ts` keeps syntax-highlighted output, display-text
  normalization, and the process-tree kill abort controller that stops preserved output tails.
- `packages/coding-agent/src/core/tools/edit-diff.ts` keeps the extracted `unified-diff.ts` patch
  builder in place of upstream's direct `diff` usage.
- `packages/coding-agent/src/core/tools/edit.ts` keeps filesystem-policy checks and themed
  `renderToolDiff` rendering.
- `packages/coding-agent/src/core/tools/index.ts` keeps the single tool-factory path (upstream
  re-adds a parallel `createToolDefinition` switch).

### Why

These are fork-owned product surfaces (senpi branding, provider wire behavior, fork runtime features) that upstream does not carry; the sync must re-assert them on top of upstream's tree.

### Why this lives in the fork

The divergence lives in core wiring, package identity, or build plumbing that executes before any extension loads, so no extension hook can express it.

### Expected merge conflict zones

- Tool render/import blocks in `packages/coding-agent/src/core/tools/bash.ts` and
  `packages/coding-agent/src/core/tools/edit.ts`.

## Read tool rejects local:// URIs with actionable guidance (2026-08-24)

### What changed

- `packages/coding-agent/src/core/tools/read.ts`: the execute path now guards the `local://` URI scheme
  (`/^local:\/\//i`) before any path resolution and throws guidance naming the eval kernel `read()`/`write()`
  helpers and the plain-absolute-path alternative, instead of resolving the URI as a relative path and failing
  with `ENOENT <cwd>/local:/...`. Single-slash `local:/x` stays an ordinary relative path because a colon is legal
  in macOS filenames.

### Why

- A 2026-08-24 session replayed a detached-eval spill notice pointing at `local://detached-eval-eval_5.log`
  through the read tool; the scheme collapsed to a relative path and the tool returned a bare ENOENT with no
  recovery hint. Deployed bundles still emit `local://` spill URIs and the eval prompt documents the scheme for
  kernel helpers, so the read tool is a repeatable trap; the error itself now teaches the two working paths.

### Why an extension could not handle it

- The guard must run inside the built-in read tool's own execute path before `resolveReadPathAsync`; extension
  filesystem-policy hooks only see already-canonicalized paths, so the raw scheme string never reaches them.

### Expected merge conflict zones

- `packages/coding-agent/src/core/tools/read.ts` execute prologue and the module constants block.

## Edit tool keeps filesystem policy and themed diff rendering after the 59a71b23 pin (2026-08-19)

### What changed

- `packages/coding-agent/src/core/tools/edit.ts` stays divergent from upstream pin
  `59a71b235dadb4ad0d67557a8abb0aaa093e68b4`: `EditToolOptions` keeps `filesystemPolicy`, and the executor still
  consults the extension-registered checker (`operation: "write"`, canonical target from
  `canonicalizeFilesystemPath()`, `toolName: "edit"`) after path resolution and before any file access, throwing
  the policy reason as the tool error and re-checking abort afterwards.
- `edit.ts` keeps rendering through the fork's `renderToolDiff()` from `./diff-render.ts` (theme-aware, and passed
  the edited `file_path` in both the preview and result paths) instead of upstream's direct
  `renderDiff()` import from the interactive diff component, and keeps `component.detachAll()` in place of
  `component.clear()` for the call and result containers.

### Why

- Filesystem policy is a fork capability enforced inside each built-in executor so it cannot be bypassed by
  Unicode/symlink path variants or by permission approval, and the fork's tool diff renderer is theme-driven and
  lives in `core/tools` to keep the tool layer independent of interactive-mode components.

### Why an extension could not handle it

- `tool_call` observes user arguments before this executor canonicalizes the target, and it runs inside permission
  handling where unrestricted approval can allow the call; the enforcement point must stay in the executor. The
  render path is the built-in tool's own component construction.

### Expected merge conflict zones

- LOW-MEDIUM: the imports at the top of `edit.ts` (upstream pulls `renderDiff` from the interactive component) and
  the policy check block at the start of the execute function.

## Repository audit baseline for the core/tools tracker (2026-08-17)

### What changed

- This entry is the canonical inventory for the repository-wide changes.md audit (`scripts/audit-changes-md.mjs`, pin
  `914cf1472e715297caa30db4b9535d534a9eb718`). The audited production paths whose exact nearest tracker is this file:
  `packages/coding-agent/src/core/tools/bash.ts`, `packages/coding-agent/src/core/tools/edit.ts`,
  `packages/coding-agent/src/core/tools/edit-diff.ts`, `packages/coding-agent/src/core/tools/write.ts`,
  `packages/coding-agent/src/core/tools/read.ts`, `packages/coding-agent/src/core/tools/grep.ts`,
  `packages/coding-agent/src/core/tools/find.ts`, `packages/coding-agent/src/core/tools/ls.ts`,
  `packages/coding-agent/src/core/tools/index.ts`, `packages/coding-agent/src/core/tools/output-accumulator.ts`, and
  `packages/coding-agent/src/core/tools/tool-definition-wrapper.ts`.
- Per-file divergence history for the bash tool (prompt tuning, timeout validation, abort/timeout kill, elapsed and
  syntax-highlight rendering), the shared diff renderer, source-backed write results, Node 26 path typing, and the
  extension filesystem policy is preserved in the dated entries below.

### Why

- The audit requires every upstream-owned production divergence to be covered by one entry with all four canonical
  sections in its exact nearest tracker. Earlier entries in this file use a non-canonical conflict-zone heading and
  bare tool names, so paths they describe were reported uncovered; this inventory closes that gap without rewriting
  accurate history.

### Why an extension could not handle it

- Tracker coverage is repository policy enforced by repository scripts before any extension loader exists.

### Expected merge conflict zones

- NONE: this tracker merges to `ours`; the inventory names pin-relative paths so it survives edits below.

## Pruned tool factory surface and freeform passthrough (2026-08-17)

### What changed

- `index.ts`: removed the per-name factory helpers `createToolDefinition()`, `createTool()`,
  `createCodingToolDefinitions()`, `createReadOnlyToolDefinitions()`, and `createAllTools()`; callers use
  `createAllToolDefinitions()`, `createReadOnlyTools()`, or the per-tool `create*ToolDefinition()` factories
  directly.
- `tool-definition-wrapper.ts`: `wrapToolDefinition()` and `createToolDefinitionFromAgentTool()` forward the
  `freeform` flag from the underlying definition/tool, so wrapped tools keep their freeform-input contract.

### Why

- The switch-based helpers duplicated the explicit factory lists and drifted from them as tools were added; every
  consumer in the fork already resolved tools through the map or the per-tool factories. The `freeform` flag existed
  on tool definitions and agent tools but was silently dropped by wrapping, breaking freeform tools (patch-style
  text input) registered through the wrapper.

### Why an extension could not handle it

- These are the module's own export surface and the wrapper every built-in tool definition passes through; both sit
  beneath the extension registration API.

### Expected merge conflict zones

- MEDIUM: `index.ts` export list — upstream may add helpers back; keep the fork's explicit-list style.
- LOW: the `freeform` line in each wrapper spread.

## Bounded decoded tail window for streaming tool output (2026-08-17)

### What changed

- `output-accumulator.ts`: rolling-tail maintenance moved into fork-owned `tail-window.ts` (`TailWindow` with the
  same `maxBytes * 2` rolling bound, UTF-8 continuation-byte-safe trimming, and line-boundary tracking); snapshots
  read `tail.text()` and trim to the first newline when the window starts mid-line.
- `output-accumulator.ts`: new `appendText()` accepts already-decoded strings (text producers skip the TextDecoder);
  `append(Buffer)` decodes once and both paths feed one `appendDecodedText(text, bytes)` accounting point;
  `closeTempFile()` takes ownership of the temp-file stream before awaiting finish so a second close is a no-op.

### Why

- The inline tail trim kept a decoded string, a byte count, and a line-boundary flag in three places that could
  disagree after multi-byte splits; string producers (steered/exec bridges) had to round-trip through Buffer to
  accumulate output; and closing the temp file twice could double-settle the write promise.

### Why an extension could not handle it

- The accumulator is the output path of the built-in bash/exec tools; extensions receive already-truncated results
  and cannot bound the buffering that precedes them.

### Expected merge conflict zones

- LOW: `output-accumulator.ts` tail/snapshot methods; NONE: `tail-window.ts` is fork-owned.

## Node 26 path-type compatibility (2026-08-13)

### What changed

- `find.ts` types its injected path implementation as `typeof path.posix`, which remains compatible with the
  module, POSIX, and Win32 path implementations after `node:path.PlatformPath` was removed.

### Why extension hooks alone could not handle this

- The dependency-injection type is part of the built-in find tool's compile-time test seam.

### Expected merge conflict zones on next upstream sync

- LOW: `find.ts` injected dependency shape.

## extension filesystem policy enforcement (2026-08-09)

### What changed

- Added shared canonicalization and deny-wins composition helpers in `filesystem-policy.ts`.
- Built-in `read`, `write`, `edit`, `ls`, `find`, and `grep` consult an optional extension policy after canonical path
  resolution and immediately before target I/O. Read, enumerate, and write operations remain distinct.
- Existing targets resolve through `realpath`; missing targets resolve through the nearest existing real parent,
  including dangling symlink targets. A denial throws the policy reason as the normal tool error.
- With no registered policy, each executor retains its prior path and performs only one checker null test.

### Why extension hooks alone could not handle this

- `tool_call` sees user arguments before the built-in executor resolves Unicode/path variants, symlinks, and missing
  write parents. It also runs inside permission handling, where unrestricted approval can allow the call.
- The enforcement point must stay inside each built-in executor to precede actual filesystem operations.

### Expected merge conflict zones on next upstream sync

- MEDIUM: the execute paths in all six built-in file tools.
- LOW: additive `filesystem-policy.ts` and the optional policy fields on tool options.

## source-backed write result patches (2026-07-21)

### What changed

- `unified-diff.ts`: added the shared old-path/new-path unified patch generator used by file-mutation result contracts.
- `write.ts` and `write-result.ts`: local writes snapshot the prior file content and return an add/update unified patch;
  custom operation backends keep their existing behavior when no trustworthy baseline is available.
- `edit-diff.ts`: retains its public `generateUnifiedPatch()` API while delegating patch formatting to the shared seam.

### Why

- App-server `turn/diff/updated` notifications need the real write result to describe the source mutation. Successful
  writes previously returned no details, so clients could not display or accumulate them.

### Why extension system couldn't handle this

- The baseline must be captured inside the core write tool's serialized mutation window before the file is overwritten.

### Expected merge conflict zones on next upstream sync

- MEDIUM: `write.ts` execution result details.
- LOW: `edit-diff.ts` unified-patch wrapper and the fork-only result modules.

## bash timeout validation sync (2026-07-02)

### What changed

- `bash.ts`: accepted upstream validation that rejects non-positive and oversized bash tool timeouts with clear errors
  instead of silently clamping to surprising runtime behavior.

### Why

- Invalid timeout values should fail before command execution so agent/tool callers receive a deterministic validation
  error.

### Why extension system couldn't handle this

- Timeout parsing and validation are part of the built-in bash tool definition before extensions can observe a running
  command result.

### Expected merge conflict zones on next upstream sync

- LOW: timeout schema/parsing and validation branches in `bash.ts`.

## shared diff renderer for file mutation tools (2026-05-17)

### What changed

- `diff-render.ts` (fork-only): one rich diff renderer — row backgrounds, line numbers, syntax highlighting, inline
  change emphasis — shared by file-mutation tool previews.
- `edit.ts` / `write.ts`: `renderResult` previews route through the shared renderer; the gpt-apply-patch builtin
  consumes the same renderer (see `extensions/builtin/gpt-apply-patch/changes.md` 2026-05-17).

### Why

- edit, write, and apply_patch each rendered diffs differently, so identical changes looked different per tool.

### Why extension system couldn't handle this

- Built-in tool renderers live in `core/tools/`; a shared renderer for them must too.

### Expected merge conflict zones on next upstream sync

- MEDIUM: `edit.ts` / `write.ts` `renderResult` bodies.
- LOW: `diff-render.ts` (fork-only file).

## bash tool elapsed display (2026-05-15)

### What changed

- `bash.ts`: Bash tool result timing now renders as stable whole-second text (`<1s`, `1s`, `1m 8s`)
  instead of fractional seconds like `0.0s` or `68.1s`.

### Why

- The TUI invalidates running bash timing on a one-second cadence, so a decimal suffix implied precision the display
  does not maintain and made short or long-running commands look inconsistent.

### Why extension system couldn't handle this

- The elapsed/took line is produced by the built-in bash tool's `renderResult()` implementation. Extensions can wrap or
  replace the tool, but fixing the default bash widget for every session requires changing the core renderer.

### Expected merge conflict zones on next upstream sync

- LOW: `formatDuration()` and the elapsed/took line in `bash.ts`.

### Files modified

- `bash.ts`

## bash tool command syntax highlighting (2026-05-12)

### What changed

- `bash.ts`: The bash tool call header now renders the command body through the existing TUI `highlightCode(..., "bash")` path while keeping the `$ ` prompt in the tool title style.

### Why

- Codex highlights shell syntax in exec cells, which makes quoted strings, builtins, literals, and operators easier to scan during command-heavy turns. senpi already had syntax highlighting for read/write previews, but bash tool call headers were rendered as a single title-colored string.

### Why extension system couldn't handle this

- The bash tool call renderer is defined directly on `createBashToolDefinition`. Extensions can replace or wrap tools, but changing the built-in bash renderer for every default TUI session requires updating the core tool definition.

### Expected merge conflict zones on next upstream sync

- LOW: `formatBashCall()` and the bash tool renderer helpers near `createBashToolDefinition`. Re-apply the `highlightCode(..., "bash")` command rendering if upstream rewrites the bash render path.

### Files modified

- `bash.ts`

## bash promptSnippet codex-style command examples (2026-05-07)

### What changed

- `bash.ts`: Replaced the example command list inside `promptSnippet` from `"Execute bash commands (ls, grep, find, etc.)"` to `"Execute bash commands (ls, rg, find, etc.)"`.

### Why

- senpi already exposes a dedicated ripgrep-backed `grep` tool. Listing `grep` as an example command inside the bash tool's `promptSnippet` taught the model that bash-invoked `grep` was an idiomatic search path, contradicting the dedicated tool. Replacing it with `rg` matches codex's GPT-5.x system prompt convention (`codex-rs/core/gpt_5_2_prompt.md`: "When searching for text or files, prefer using `rg` ... because `rg` is much faster than alternatives like `grep`") and also stops nudging the model toward bypassing the `grep` tool.
- `find` remains in the example list because senpi exposes a `find` tool whose underlying mechanism mirrors the binary; the conflict only existed for `grep`/`rg`.

### Why extension system couldn't handle this

- `promptSnippet` is a baked-in field on the upstream `bash` tool definition produced by `createBashToolDefinition`. The extension API has no override for tool prompt snippets; rewriting one byte of `promptSnippet` in the upstream source is the smallest possible intervention.
- The codex-style File operations tuning block in the GPT-5.x prompt presets reinforces the same routing without touching upstream, but a stale `(ls, grep, find, etc.)` example inside the tool snippet would still leak into every prompt for every model (Claude, Kimi, etc.), so the source string itself has to be corrected.

### Expected merge conflict zones on next upstream sync

- LOW: a single string literal change inside `createBashToolDefinition`. Upstream `pi-mono` may keep `grep` in its example list; on resync, re-apply `grep` -> `rg` if the upstream change reverts it.

### Files modified

- `bash.ts`

## Bash abort releases the wait despite surviving descendants (2026-07-18)

### What changed

- `bash.ts` (`createLocalBashOperations`): abort and timeout kills now also abort an internal `killedController`
  whose signal is passed to `waitForChildProcess`. Once the tree has been killed, the wait stops preserving output
  tails and resolves within a bounded grace even when an escaped descendant keeps the inherited stdout/stderr pipe
  open (see `utils/changes.md` same date).

### Why

- ESC-abort (and timeout) killed the detached process group, but the tool only returns when
  `waitForChildProcess` resolves. Descendants in their own process group that survived `kill(-pid)` and kept
  chattering re-armed the idle grace forever: "Running bash" counted up for hours and repeated ESC was a no-op.

- When the grace releases the wait while the child is still alive (kill pending), the pid stays in the
  detached-children shutdown cleanup set until the child actually exits, and the child is `unref()`ed so an
  abandoned handle cannot pin the event loop.

### Why extension system couldn't handle this

- The hang is inside the core tool's own exec/wait loop; extensions cannot interpose on it.

### Expected merge conflict zones on next upstream sync

- LOW: the abort/timeout handler block inside `createLocalBashOperations`.

## Upstream sync (upstream/main@71dca871) integration repairs (2026-09-12)

### What changed

- `packages/coding-agent/src/core/tools/bash.ts`: upstream renderer split (`createShellRenderers`) and strict-prefer sampling, plus the fork execute-path hardening: `rg` in the prompt snippet, `killedController` so `waitForChildProcess` stops preserving tails after the tree kill, streaming-callback error capture that aborts the command and rethrows, and output-finalization error aggregation.
- `packages/coding-agent/src/core/tools/edit.ts`: fork `filesystemPolicy` check (`operation: "write"` on the canonicalized path) before any I/O; renderers come from `./renderers/edit.ts`.
- `packages/coding-agent/src/core/tools/find.ts`: `filesystemPolicy` (`enumerate`) check on the search path and the fork `pathModule: typeof path.posix` typing.
- `packages/coding-agent/src/core/tools/grep.ts`: `filesystemPolicy` (`enumerate`) check with a single `searchPath` declaration placed before the check.
- `packages/coding-agent/src/core/tools/ls.ts`: `filesystemPolicy` (`enumerate`) check on the listed directory.
- `packages/coding-agent/src/core/tools/read.ts`: `local://` URI guard with the eval-cell guidance, `filesystemPolicy` (`read`) check, and the definition keeps its third `ReadRenderState` type parameter.
- `packages/coding-agent/src/core/tools/write.ts`: `filesystemPolicy` (`write`) check, `readLocalWriteBaseline` and `details: createWriteDetails(path, content, baseline)` (the app-server diff/updated source) with the `WriteToolDetails | undefined` return type.
- `packages/coding-agent/src/core/tools/renderers/bash.ts`: upstream-new file carrying the fork presentation: whole-second `formatDuration` (`<1s`, `s`, `m`, `h`), `highlightBashCommand` with a bold `$ ` prompt ignoring the per-shell prompt, `detachAll()` instead of `clear()`, typed `getTextOutput`.
- `packages/coding-agent/src/core/tools/renderers/edit.ts`: call preview and result body rendered through the fork `renderToolDiff(diff, { filePath, theme })`; `detachAll()`.
- `packages/coding-agent/src/core/tools/renderers/read.ts`: `classifyRead` from the fork `read-classifiers.ts` registry (consulted after SKILL.md and before docs/resource), the `memory` headline branch, and per-call memoization of classifications in the exported `ReadRenderState`.
- `packages/coding-agent/src/core/tools/renderers/write.ts`: `WriteCallRenderOptions.argsComplete` switches the preview to a `+`-prefixed `generateAddedContentDiff` rendered by `renderToolDiff`; `formatWriteResult` imported from `../write-result.ts`; `detachAll()`.

### Why

- The fork enforces extension-registered filesystem policy on every built-in tool, guards eval-only URIs, reports write details to the app server, and renders tool cards with themed diffs, highlighted commands and whole-second timings; upstream's renderer split moved presentation into new files, so that presentation had to be ported there.

### Why an extension could not handle it

- Built-in tool execution and their renderer pairs are core definitions; an extension can register new tools but cannot patch the built-ins' policy checks or renderers.

### Expected merge conflict zones

- HIGH: `packages/coding-agent/src/core/tools/bash.ts` execute body; `packages/coding-agent/src/core/tools/renderers/bash.ts` `formatShellCall`/`formatDuration`.
- MEDIUM: policy blocks in `edit.ts`, `read.ts`, `write.ts`; `renderers/read.ts` classification; `renderers/write.ts` call preview.
- LOW: import hunks in `find.ts`, `grep.ts`, `ls.ts`; `renderers/edit.ts` diff calls.


## 2026-09-23 — Separate built-in notices from visible tool bodies

### What changed

`packages/coding-agent/src/core/tools/model-only-text.ts`, `packages/coding-agent/src/core/tools/read.ts`, `packages/coding-agent/src/core/tools/bash.ts`, `packages/coding-agent/src/core/tools/find.ts`, `packages/coding-agent/src/core/tools/ls.ts`, `packages/coding-agent/src/core/tools/grep/format.ts`, `packages/coding-agent/src/core/tools/grep/index.ts`, `packages/coding-agent/src/core/tools/render-utils.ts`: Emit continuation, output-location, limit, and grep statistics notices as appended model-only text parts; keep the body first and omit the empty body for an oversized first line. Retain separator bytes for joined model text. Filter marked parts in shared rendering.

### Why

Built-in bookkeeping appeared inside expanded tool cards even though it addresses the model.

### Why an extension could not handle it

An extension cannot change the built-in return contract or reliably distinguish ordinary body text from notices without prohibited text matching.

### Expected merge conflict zones

Built-in tool output assembly, grep formatting, and getTextOutput.

- Covered production paths: `packages/coding-agent/src/core/tools/model-only-text.ts`, `packages/coding-agent/src/core/tools/read.ts`, `packages/coding-agent/src/core/tools/bash.ts`, `packages/coding-agent/src/core/tools/find.ts`, `packages/coding-agent/src/core/tools/ls.ts`, `packages/coding-agent/src/core/tools/grep/format.ts`, `packages/coding-agent/src/core/tools/grep/index.ts`, `packages/coding-agent/src/core/tools/render-utils.ts`.

## Core bash exports the session's browser engine (2026-10-03)

### What changed

- `packages/coding-agent/src/core/tools/bash.ts`: `resolveSpawnContext` removes any inherited `OMO_BROWSER_ENGINE` and, when session exposure is on, sets it from `ctx.browserEngine`.

### Why

A shell child of a session that chose `connected`, `builtin` or `none` must see that choice, and a session that chose nothing must not inherit the host process's value (senpi#2611).

### Why an extension could not handle it

The bash tool's spawn environment is assembled in this function.

### Expected merge conflict zones

The `delete env.PI_*` block and the session-exposure block in `resolveSpawnContext`.

## 2026-10-03 - Edit card header shows the aggregate change count (senpi#2653)

### What changed

`packages/coding-agent/src/core/tools/diff-render.ts`: adds `countDiffChanges`, which returns net added/removed line counts for a unified diff (skipping `+++`/`---` headers and context). see `renderers/changes.md` for the edit-card header change.

### Why

The edit card showed the path but no aggregate change size at a glance.

### Why an extension could not handle it

The edit card header is produced inside the built-in edit renderer, below the extension API.

### Expected merge conflict zones

Upstream edits to `renderToolDiff`/`renderers/edit.ts` at the next sync.

## 2026-10-14 - Eval-only glob tool registered with the builtins (#3330)

### What changed

- `packages/coding-agent/src/core/tools/index.ts`: adds `glob` to `ToolName`, `allToolNames`, `ToolsOptions` and `createAllToolDefinitions`, and re-exports `createGlobTool` / `createGlobToolDefinition` from the fork-only `glob.ts`, which reuses the find search with `exposure: "eval"`.

### Why

- `packages/coding-agent/src/core/tools/index.ts`: models inside eval reach for `tool.glob`; it has to exist as a builtin that is only callable inside eval (senpi#3330).

### Why an extension could not handle it

- `packages/coding-agent/src/core/tools/index.ts`: the builtin tool set and its option types are assembled in this module.

### Expected merge conflict zones

- `packages/coding-agent/src/core/tools/index.ts`: the `ToolName` union, `allToolNames`, `ToolsOptions`, and `createAllToolDefinitions` at the next upstream sync.
