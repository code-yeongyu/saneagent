## 2026-12-10 - The install lock's protobufjs override matches the root pin (senpi#8492)

### What changed

- `packages/coding-agent/package.json` `overrides`: `protobufjs` 7.6.5 -> 7.6.6, the same version as the root override; `packages/coding-agent/install-lock/package.json` follows and `packages/coding-agent/install-lock/package-lock.json` is regenerated to match.

### Why

- The engine tarball installs one copy of protobufjs (through `@google/genai`); 7.6.5 is affected by GHSA-vr58-973w-rrxh and GHSA-85hq-9rm8-3w8q (senpi#8491).

### Why an extension could not handle it

- The install lock and its manifest are not extension surfaces.

### Expected merge conflict zones

- LOW: the `protobufjs` line in the `overrides` block of `packages/coding-agent/package.json`.

## 2026-12-10 - Two-line footer extension example (senpi#468, by @stevenahhh)

### What changed

- `examples/extensions/two-line-footer/`: a public-API-only example with compact path, token, cache, context, model, and generic extension-status rendering. Extension statuses are kept verbatim, sorted by key, and reserved at the right edge before left-side metrics are truncated; long paths are head-elided before session metadata is dropped.
- `examples/extensions/README.md`: one catalog row. `test/examples/two-line-footer.test.ts`: the example's own tests.

### Why

- Users can opt into a denser two-row footer without core behavior changes or coupling status-producing extensions to one footer implementation.

### Why an extension could not handle it

- It is an extension: it uses `ctx.ui.setFooter()` and `footerData.getExtensionStatuses()` only; no core footer source changes.

### Expected merge conflict zones

- LOW: an isolated example directory, one test, one catalog row, and this record.

## 2026-12-08 - A heavy-run worker budget lowers the Vitest worker bound, never raises it (senpi#8011)

### What changed

- `packages/coding-agent/vitest.config.ts`: `maxWorkers` comes from `vitestMaxWorkers()` (`scripts/heavy-run-workers.mjs`): the config's own bound (2 under CI) lowered to `HEAVY_RUN_WORKERS` when that is set, else unchanged.

### Why

- `scripts/run-tests.mjs` used to pass the budget as `--maxWorkers`, which replaces a config's own bound; an 8-worker budget turned the CI bound of 2 into 8 forks and starved the subprocess-heavy suites (coding-agent shard 2/13 RPC deadline timeouts on E2B whole runs). The budget now applies in the config, where the minimum of both is known.

### Why an extension could not handle it

- Test-runner configuration; no extension surface reaches it.

### Expected merge conflict zones

- LOW: the `maxWorkers` line of the test config; upstream sets no worker bound there.

## 2026-12-05 - The presenter-authority package entry exports registration only (senpi#5901)

### What changed

- `packages/coding-agent/package.json`: the `./presenter-authority` export's `types` (and so its bundle entry) points at the new `dist/presenter-authority.d.ts` (`src/presenter-authority.ts`), which re-exports only `registerPresenterAccountAuthority` and its refusal type. `takePresenterAccountAuthority` stays in the internal `presenter-authority-slot.ts`, which `main()` imports directly.

### Why

- The entry also exported `takePresenterAccountAuthority`, so any code in the host process (an extension included) could read the sealed authority back. Only registration is a public operation.

### Why an extension could not handle it

- The package's export map decides what every consumer, extensions included, can import; no extension hook changes it.

### Expected merge conflict zones

- LOW: the `./presenter-authority` entry in the `exports` map of `packages/coding-agent/package.json`.

## 2026-12-01 - cross-spawn 7.0.6 -> 7.1.2 for GHSA-ghv9-86vm-4v8m (senpi#7948)

### What changed

- `packages/coding-agent/package.json`: the exact `cross-spawn` pin moves 7.0.6 -> 7.1.2. `packages/coding-agent/install-lock/package-lock.json` is regenerated to match.

### Why

- `@modelcontextprotocol/sdk` (`cross-spawn ^7.0.5`, a production dependency) dedupes onto this pinned copy, so `npm audit --omit=dev` flagged GHSA-ghv9-86vm-4v8m (critical, Windows batch-file command injection, fixed in 7.1.0) and `scripts/npm-audit-gate.mjs` failed on main. 7.1.x keeps the 7.x API that `src/utils/child-process.ts` uses (`crossSpawn`, `crossSpawn.sync`). The one behaviour change: on Windows, batch-file arguments are double-quoted, `%` is neutralized, and line breaks are rejected with a `TypeError`.

### Why an extension could not handle it

- Package dependencies and the install lock are not extension surfaces.

### Expected merge conflict zones

- LOW: the `cross-spawn` line in `packages/coding-agent/package.json` devDependencies.

## 2026-12-05 - Bundled Claude Agent SDK 0.3.337 and the next-line copy-code URL (senpi#3789, PR #8141)

### What changed

- `packages/coding-agent/package.json`: `@anthropic-ai/claude-agent-sdk` 0.3.321 -> 0.3.337. `bun.lock`, `package-lock.json` and `install-lock/` move the SDK and its 8 platform packages in place.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-cli-auth.ts`: `MANUAL_URL_LINE` accepts a line break between `visit:` and the copy-code URL.

### Why

- The CLI bundled by SDK 0.3.337 prints the copy-code URL on the line after `If the browser didn't open, visit:`. The same-line pattern never matched, so the copy-code sign-in URL was never shown (senpi#7173), which held the pin at 0.3.321 and kept the SDK currency check red (senpi#3789).

### Why an extension could not handle it

- The SDK pin is a package dependency, and the parser lives in the builtin anthropic-subscription extension that owns the `claude auth login` flow.

### Expected merge conflict zones

- LOW: the `@anthropic-ai/claude-agent-sdk` line in `packages/coding-agent/package.json` if upstream bumps the same package.

## 2026-11-22 - The bash empty-output placeholder is a named model-only part (senpi#7209)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/bash.ts` and `packages/coding-agent/src/core/tools/shell-output.ts`: a run with no output returns `emptyOutputPlaceholder()`, a model-only `(no output)` part, instead of visible text.
- `packages/coding-agent/src/core/tools/model-only-text.ts`: `emptyOutputPlaceholder` and the predicate `isEmptyOutputPlaceholder`.

### Why

- The placeholder exists because providers need a non-empty block; it is not output, and programmatic callers (eval's `tool.bash`) must see empty text without dropping other model-only parts.

### Why an extension could not handle it

- Both bash tools build their own result content; the placeholder is identified where it is created.

### Expected merge conflict zones

- LOW: the success return of the PTY bash foreground run and `formatOutput` in shell-output.

## 2026-12-03 - The published package ships the native grep prebuilds (senpi#3513)

### What changed

- `packages/coding-agent/package.json`: `files` adds `native/prebuilds/*/senpi_grep.*.node`, so the tarball (and the runtime snapshot, which copies by `files`) carries the grep addons the publish-only job stages under `native/prebuilds/<target>/`.

### Why

- `packages/coding-agent/package.json`: the grep loader probes `<package>/native/prebuilds/<host>/senpi_grep.<host>.node`, but `files` never listed it, so no installed runtime had the addon and every grep ran the rg fallback.

### Why an extension could not handle it

- `packages/coding-agent/package.json`: the published file list is package metadata, not runtime extension surface.

### Expected merge conflict zones

- LOW: the `files` array of `packages/coding-agent/package.json`.

## 2026-11-16 - Document and prove conditional drain admission (senpi#6819)

### What changed

- RPC documentation specifies conditional drain JSON, exit codes, atomic admission, instance ownership, Windows authentication, positive exit evidence, and the fail-closed worker limitation.
- The inbound sample generator and its generated method fixture include the new connection-local command; the delegation corpus checks its host-admin refusal.
- Regression tests exercise real authenticated sockets, real session activity and bash, pending questions, in-flight requests and opens, attach and automatic-turn ordering, and the source CLI with its supervisor. CLI, generation, and shared test-quarantine sandboxes create their key directories with owner-only permissions on systems with a permissive umask.

### Why

- A successful conditional drain is irreversible. Refused work must remain admitted, and tests must distinguish feature failures from an unsafe fixture directory.

### Why an extension could not handle it

- These are host lifecycle and CLI process contracts, tested at their production boundaries.

### Expected merge conflict zones

- LOW: additive regression files, the CLI sandbox directory mode, and the named-drain documentation section.

## 2026-11-30 - the path identity worker is an exported entry (senpi#7817)

### What changed

- `packages/coding-agent/package.json`: exports `./path-identity-worker` (`dist/bundle/path-identity-worker.js`), a main bundle entry built from the permission system's resolver worker.

### Why

- A binary that embeds this engine compiles the worker in as an explicit entry and names it in `SENPI_PATH_IDENTITY_WORKER_ENTRY`; without an exported subpath it could not resolve the worker, the worker failed to start, and path rules matched by spelling only.

### Why an extension could not handle it

- The package's export map is the engine's own manifest.

### Expected merge conflict zones

- LOW: the `exports` map of `packages/coding-agent/package.json`.

## 2026-11-30 - Public host shutdown reason entry (senpi#7806)

### What changed

- `packages/coding-agent/package.json`: one more `exports` entry, a bundle entry with declarations and served to extensions from the running engine: `./host-shutdown-reason` (`hostShutdownReason`, `type HostShutdownReason`, `type HostShutdownKind`).

### Why

- oh-my-openagent's host exit record must name why the supervisor in its process ended a generation (idle, owner_gone, handoff, stop_request); every planned end otherwise reads as exit code 0 (senpi#7806).

### Why an extension could not handle it

- The package's export map is its public contract.

### Expected merge conflict zones

- LOW: the `exports` map in `package.json`, beside `./host-launch`.

## 2026-11-29 - Public CLI routing and host launch identity entries (senpi#7691 follow-up)

### What changed

- `packages/coding-agent/package.json`: two more `exports` entries, each a bundle entry with declarations and served to extensions from the running engine: `./cli-routing` (`CONFIG_COMMAND_ARGV`, `HOST_COMMAND_ARGV`, `SCHEDULE_COMMAND_ARGV`, `isPackageCommandArgv`, `PACKAGE_COMMANDS`, `PACKAGE_COMMAND_ALIAS`, `isModelsDiscoverCommand`, `isAuthCommandHelp`, `ENTRY_DISPATCH_ARGV` and each pre-boot command's prefix, `type PackageCommand`) and `./host-launch` (`loadHostLaunchSpec`, `DEFAULT_HOST_LAUNCH_SPEC`, `hostLaunchProfile`, `socketHostLaunchProfile`, `computeRuntimeBuildId`, `resolveHostChildLaunch`).
- `src/cli/entry-dispatch-argv.ts`: the prefixes `cli.ts` dispatches before boot (`__kill-guard`, `config agent-dir`, `session-of-pid`), now the one definition each command module matches against. `PACKAGE_COMMANDS` is the `PackageCommand` union as data.

### Why

- oh-my-openagent's launcher must hand every one-shot engine verb to the engine verb-first, and its compiled host must compute the engine's launch identity; it read both from per-file modules that no longer ship (senpi#7659).

### Why an extension could not handle it

- The package's export map is its public contract.

## 2026-11-29 - Extensions are served the embedder contract entries from the running engine (senpi#7692 follow-up)

### What changed

- `packages/coding-agent/src/core/extensions/senpi-subpath-modules.ts`: the seven entries #7692 added (`./credential-accounts`, `./extension-host`, `./hook-state`, `./mcp`, `./model-config`, `./redaction`, `./rpc-protocol`) join `SENPI_SUBPATH_MODULES`, so an extension importing one inside a bundled or compiled senpi gets the host's own module instance.

### Why

- Without the entry, `scripts/node-bundle-smoke.test.ts` ("serves it the bundle's own library subpaths") failed on main after #7692: an extension importing every library subpath could not load. Rebuilt bundle: `node-bundle-smoke` and `node-bundle-provider-isolation` 17 pass, 0 fail.

### Why an extension could not handle it

- The loader's virtual-module table is engine code.

## 2026-11-29 - Public entries for the engine contracts embedders depend on (senpi#7692)

### What changed

- `packages/coding-agent/package.json`: seven new `exports` entries, each a bundle entry with its declarations: `./mcp` (`validateMcpServerDeclaration`, `loadMcpConfig`, `getMcpService`), `./extension-host` (`loadExtensionFromFactory`, `EXTENSION_EVENTS_PLANE`, `serveExtensionEvents`, `createLooplessHandScopes`, `BUILTIN_SLASH_COMMANDS`, `BUILTIN_EXTENSION_COMMAND_NAMES`, `ToolSearchService`, `ToolInfo`, `createAskUserTool`), `./redaction` (`redactSensitiveOutput`, `redactSensitiveTokenValues`), `./rpc-protocol` (`RPC_METHOD_CLASS`, `describeRpcMethodClasses`, `connectAuthenticatedRpcSocket`, `ClientOccupancy`, `toJsonEvent`, and the host stop budget: `STOP_WAIT_BUDGET_MS`, `DEFAULT_STOP_TIMEOUT_MS`, `SIGKILL_GRACE_MS`, `CHILD_STOP_TIMEOUT_MS`, `CHILD_KILL_EXIT_TIMEOUT_MS`, `childStalledStopMaxMs`), `./hook-state` (`FileHookStateStorage`) `./model-config` (`ModelConfig`, `composeModelProvider`) and `./credential-accounts` (`getCredentialAccounts`, `CredentialSlotRepository`). Each re-exports the existing implementation from `src/contracts/`; no behaviour changes.
- `packages/ai/package.json`: `./oauth/load` (`loadChatGptSubscriptionOAuth`) and `./oauth/chatgpt-subscription` (`chatgptSubscriptionOAuth`), the compiled modules as they are; the subscription module stays lazily loaded by the engine.
- `src/core/extensions/builtin/command-names.ts`: `BUILTIN_EXTENSION_COMMAND_NAMES`, every slash command the builtin extensions register (MCP prompt commands excluded).
- `test/embedder-contracts.test.ts` fails when an entry stops being published or stops exporting a documented contract; `test/builtin-extension-command-names.test.ts` runs every builtin factory and fails when the command list drifts.
- `docs/sdk.md` documents the entries.

### Why

- Since senpi#7659 the package ships only the bundle, so an embedder reaches only what an entry exports. omo depended on these behaviours through per-file modules that no longer ship (code-yeongyu/oh-my-openagent#15498), which blocked its senpi pin.

### Why an extension could not handle it

- The package's export map is its public contract; only the package can widen it.

### Expected merge conflict zones

- LOW: `exports` in `packages/coding-agent/package.json` (senpi#7445 also edits the entry).

## 2026-11-28 - Every export loads the bundle; the per-file JavaScript and the inlined-only dependencies leave the package (senpi#7659)

### What changed

- `packages/coding-agent/package.json`: every `exports` module entry's `import` condition names the bundle's own entry for it (`./dist/bundle/<subpath>.js`, `.` as `index.js`), and `main` is `./dist/bundle/index.js`. Each entry keeps its `types` on the compiled declaration (`./rpc-entry`, `./cli`, `./valid-cwd`, `./private-fd-startup-release` and `./session-worker` gain one). `files` lists what ships positively: `dist/bundle`, `dist/**/*.d.ts`, and the assets the bundle reads from `dist/` at runtime (theme JSON, the interactive PNG, the HTML export's template and vendored scripts, the imagegen skill). The per-file JavaScript and `dist/senpi` are no longer shipped. The 17 dependencies the bundle inlines and nothing loads or declares at runtime move to `devDependencies`: `chalk`, `cross-spawn`, `diff`, `es-module-lexer`, `grok-mermaid`, `highlight.js`, `hosted-git-info`, `minimatch`, `re2js`, `semver`, `yaml`, `@mozilla/readability`, `linkedom`, `marked`, `picomatch`, `signal-exit`, `turndown`.
- `packages/coding-agent/test/package-distribution.test.ts`: each export's `import` must be its bundle entry, and its `types` a declaration compiled from a source file.

### Why

- Stage S2c of one payload copy per install. The bundle already served every subpath (senpi#7657). Shipping the per-file tree beside it duplicated the engine, and each inlined dependency was installed a second time for nothing.
- A dependency stays when the bundle keeps it external (`@earendil-works/chord`, `@silvia-odwyer/photon-node`, `@earendil-works/pi-pty`), when something loads it from disk (`jiti` through a variable-specifier import, `@anthropic-ai/claude-agent-sdk` by path, `@code-yeongyu/senpi-codemode` as a package), or when a shipped declaration imports it, so consumers' types still resolve (`pi-ai`, `pi-agent-core`, `pi-tui`, `typebox`, `zod`, `ajv`, `ignore`, `proper-lockfile`, `undici` (imported by `@anthropic-ai/sdk`'s shipped `internal/types.d.ts`), `@anthropic-ai/sdk`, `@modelcontextprotocol/sdk`, the vendored client, protocol and machine-ops). `@earendil-works/pi-realm-registry` stays a runtime dependency by repository rule.

### Why an extension could not handle it

- The package's export map, file list and dependency list are its distribution contract.

### Expected merge conflict zones

- MEDIUM: `exports`, `files` and `dependencies` in `package.json`.

## 2026-11-28 - The npm tarball ships the engine-socket goldens again (senpi#7660)

### What changed

- `packages/coding-agent/package.json`: `files` no longer excludes `docs/engine-socket/fixtures`; `docs/images` stays excluded.

### Why

- Those goldens are the shared engine and desktop conformance fixtures (senpi#4272): the desktop decoder and parity tests outside the engine read them from the installed package, and two package-contract tests that assert they ship had failed on `main` since senpi#7652.

### Why an extension could not handle it

- The published file list is package metadata; no runtime surface controls it.

### Expected merge conflict zones

- LOW: the `files` array in `packages/coding-agent/package.json`.

## 2026-11-28 - Export every engine path an embedding launcher reaches, plus the bundle's runtime manifest (senpi#7657)

### What changed

- `packages/coding-agent/package.json`: adds the exports `./cli`, `./valid-cwd`, `./private-fd-startup-release`, `./session-worker` (programs and launcher entries, `import` only) and `./kill-guard-command`, `./kill-guard`, `./host-probe`, `./supervisor-route`, `./config`, `./model-coverage` (with their `.d.ts`), each at the compiled file an embedder used to import by path. `./runtime-manifest.json` names `dist/bundle/runtime-manifest.json` under the `default` condition.
- `packages/coding-agent/src/model-coverage.ts` (new): re-exports what a launcher needs to check model coverage without booting the engine: `builtinProviders`, `ModelRuntime`, `AuthStorage`, `ReadOnlyAuthStorage`, `InMemoryCodingAgentModelsStore`, `SettingsManager`, `registerAnthropicSubscriptionExtension`, `loadAnthropicSubscriptionProviderSettings`.
- `packages/coding-agent/test/package-distribution.test.ts`: a data export must name a JSON file inside `dist/bundle/`; every other export keeps the compiled-source-with-types rule.

### Why

- oh-my-openagent imports `dist/cli.js`, `dist/modes/rpc/host-probe.js`, `dist/cli/kill-guard-command.js`, `dist/modes/rpc/supervisor-route.js`, `dist/config.js`, `dist/valid-cwd.js`, `dist/private-fd-startup-release.js`, `dist/private-fds.js`, `dist/core/{model-runtime,auth-storage,models-store,settings-manager}.js`, `dist/core/extensions/virtual-modules.js` and the anthropic-subscription modules by relative path, compiles `dist/modes/rpc/session-worker.js` and `dist/core/kill-guard/index.js` into its binary, and checks `dist/core/brand.js` to detect a partial install. Every one of those is per-file output that the next stage stops shipping; exported subpaths keep the same targets now and can move to the bundle later without another launcher change. `runtime-manifest.json` sits in `dist/bundle/` in both layouts, so its presence and the `cli.js` beside it stay a stable launcher check.

### Why an extension could not handle it

- The package's export map is its distribution contract.

### Expected merge conflict zones

- LOW: the end of the `exports` map in `package.json`.

## 2026-11-28 - The npm tarball no longer ships README images or test goldens (senpi#7652)

### What changed

- `packages/coding-agent/package.json`: `files` excludes `docs/images` and `docs/engine-socket/fixtures`. Every other docs page still ships.

### Why

- No installed runtime reads either path: the images are README art, and the fixtures are goldens for tests and regeneration scripts. The package is the largest we publish (72.3 MB), and npm's slow processing step hits large packages (code-yeongyu/oh-my-openagent#15400).

### Why an extension could not handle it

- The published file list is package metadata; no runtime surface controls it.

### Expected merge conflict zones

- LOW: the `files` array in `packages/coding-agent/package.json`.

## 2026-11-27 - Publish the OSC 7577 hand-off entry for embedders (senpi#7537)

### What changed

- `packages/coding-agent/package.json`: adds the export `./program-resume-startup` (`./dist/program-resume-startup.js` and its `.d.ts`), the side-effect module that runs the OSC 7577 token hand-off (senpi#7494).

### Why

- The hand-off re-execs the process with its current argv. An embedding program that rewrites argv or the environment before it imports `dist/cli.js` would run that work twice. Importing this entry first, before anything else, keeps the re-exec at the launch the program was given.

### Why an extension could not handle it

- The hand-off has to run before any extension or the CLI loads, at the very start of the process; only a package export lets an embedding program import it first.

### Expected merge conflict zones

- LOW: the `exports` map in `packages/coding-agent/package.json` (one entry after `./private-fds`).

## 2026-11-25 - Typed engine functions export (senpi#7450)

### What changed

- `packages/coding-agent/package.json`: a `./engine` entry in `exports` (`dist/engine/index.js` and its types), the entry the typed engine functions and `ENGINE_COMMANDS` ship from.

### Why

- The omo SDK needs an importable call for every engine command its launcher forwards as argv (oh-my-openagent#14943, slice E1a), so it never starts the CLI as a child for them.

### Why an extension could not handle it

- A package `exports` entry is package metadata; an extension cannot add one.

### Expected merge conflict zones

- LOW: the `exports` map, one added key.

## 2026-11-20 - `todo.firstTurnPlan` documents its per-preset default (#7110, senpi#7101)

### What changed

- `packages/coding-agent/docs/settings.md`: the `todo.firstTurnPlan` row gives the default as `"force"`, and `"off"` under a GPT prompt preset.

### Why

- The default changed for GPT presets (senpi#7101).

### Why an extension could not handle it

- Documentation of a core setting.

### Expected merge conflict zones

- LOW: one table row.

## 2026-11-15 - New worker-safe tools-core entry (senpi#6740)

### What changed

- `packages/coding-agent/package.json`: new `./tools-core` export (`src/tools-core.ts`): the core bash/read/write/edit factories, `createCoreCodingTools`, `createToolMachine`, `ToolMachine` and the MachineOps types.

### Why

- A host that runs the built-in tools in a Worker / non-Node host through an injected ToolMachine (senpi#6739) must offer the model the same bash, read, write and edit tools as a local session; their modules reached Node builtins (tools-manager, photon, the TUI renderers, cross-spawn, the temp-file spill), so they could not be bundled for such a host.

### Why an extension could not handle it

- Package exports are not an extension surface.

### Expected merge conflict zones

- LOW: one added entry in the `exports` map.

## 2026-11-13 - The install lock's @hono/node-server override matches the root pin (senpi#6624)

### What changed

- `packages/coding-agent/package.json` `overrides`: `@hono/node-server` 2.1.1 -> 2.1.8, the same version as the root override; `packages/coding-agent/install-lock/package.json` follows. `packages/coding-agent/install-lock/package-lock.json` is regenerated to match.

### Why

- The engine tarball installs one copy of `@hono/node-server`; a pin older than the root's re-introduced the vulnerable 2.1.x range the audit flags (GHSA-qv5m-9pm6-hqp3, GHSA-jpvv-r467-5p4w). hono itself only enters through `@modelcontextprotocol/sdk`; no first-party source imports hono APIs, so nothing can depend on an API the bump removes.

### Why an extension could not handle it

- The install lock and its manifest are not extension surfaces.

### Expected merge conflict zones

- LOW: the `@hono/node-server` line in the `overrides` block of `packages/coding-agent/package.json`.

## 2026-11-11 - coding-agent depends on the realm-registry helper (omo#12965)

### What changed

- `packages/coding-agent/package.json`: adds the `@earendil-works/pi-realm-registry` workspace dependency.
- `packages/coding-agent/tsconfig.build.json`: maps that package to its built declarations.

### Why

- The tables one engine copy writes and another reads (`core/permission-decision.ts`, `core/turn-origin.ts`, `core/kill-guard/runtime.ts`, `core/session-write-reservation.ts`, `core/extensions/kernel-tools-context.ts`, `core/config-reference-redaction.ts`) are built through the shared helper.

### Why an extension could not handle it

- Package manifests and build configuration are not extension surfaces.

### Expected merge conflict zones

- LOW: the dependency list in `package.json` and the `paths` map in `tsconfig.build.json`.

## 2026-11-11 - zod 4.6.7 (senpi#6402)

### What changed

- `packages/coding-agent/package.json`: zod 4.6.5 -> 4.6.7.

### Why

- zod <4.6.6 can exhaust memory while validating oversized constrained collections (GHSA-mrhx-c7xc-m3w5); 4.6.7 is the newest patch past the fix.

### Why an extension could not handle it

- zod is a direct dependency of the engine.

### Expected merge conflict zones

- LOW: the zod line in `packages/coding-agent/package.json`.

## 2026-11-11 - minimatch 11.0.5 (senpi#6397)

### What changed

- `packages/coding-agent/package.json`: minimatch 10.2.6 -> 11.0.5. `package-lock.json`, `bun.lock` and `packages/coding-agent/install-lock` are regenerated to match.

### Why

- minimatch >=7.0.0 <11.0.1 is open to a denial of service through globparts amplification (GHSA-g3hv-75wg-m249), which fails the `npm audit` workflow. No 10.x release has the fix. 11.0.5 is the newest 11.x older than the repo's `min-release-age=2`.

### Why an extension could not handle it

- minimatch is a direct dependency of the engine (`core/model-resolver.ts`, `core/package-manager.ts`).

### Expected merge conflict zones

- LOW: the minimatch line in `packages/coding-agent/package.json`; the lockfiles regenerate on any conflict.

## 2026-11-11 - undici 8.12.4 and re2js 2.8.8 (senpi#6395)

### What changed

- `packages/coding-agent/package.json`: undici 8.10.2 -> 8.12.4 and re2js 2.8.6 -> 2.8.8.

### Why

- undici 8.0.0-8.12.1 carries eight advisories (fixed in 8.12.2) and re2js <2.8.7 carries GHSA-gg6h-894w-4m9c; both failed the `npm audit` workflow. Both stay inside their current minor or patch line.

### Why an extension could not handle it

- These are the engine's own direct dependencies.

### Expected merge conflict zones

- LOW: the two dependency lines in `packages/coding-agent/package.json`.

## 2026-11-10 - Bundled Claude Agent SDK 0.3.321 (senpi#3893)

### What changed

- `packages/coding-agent/package.json`: `@anthropic-ai/claude-agent-sdk` 0.3.306 -> 0.3.321. `bun.lock`, `package-lock.json`, `install-lock/` and the SDK platform lock are regenerated with the repository scripts.

### Why

- Claude Code 2.1.321, bundled by SDK 0.3.321, is the first build whose model table knows `claude-fable-5-2` / `claude-mythos-5-2`. The omo#8700 regression requires the bundled Claude Code to embed every Claude model senpi promotes.

### Why an extension could not handle it

- The SDK is a pinned dependency of the coding-agent package.

### Expected merge conflict zones

- The single dependency line in `packages/coding-agent/package.json`, `bun.lock`, `package-lock.json` and `install-lock/package-lock.json`.

## 2026-11-09 - A terminal-held session admits a relayed peer-agent message (senpi#6294)

### What changed

- `src/modes/interactive/session-control-peer-commands.ts` (new): `set_client_info` on a terminal's control endpoint now records the remote device a connection speaks for (`remoteOrigin`, validated and fixed once declared, exactly as on the RPC host) beside its roles; `admit_external_message` runs the RPC host's `admitExternalMessage` on the terminal's session, taking the device from the connection and never from the record.
- `src/modes/interactive/session-control-rpc-commands.ts`: lists `admit_external_message` (so `get_protocol_info.commands` includes it), checks the record with the RPC host's `admitExternalMessageFieldError`, and routes it and `set_client_info` to the new file. Before this a terminal answered `unsupported`, so an agent on another device could reach a session only when it ran under the RPC host.
- `test/suite/regressions/6294-tui-admit-external-message.test.ts`: on the terminal endpoint, a remote delivery carries the device in `details.remote_origin` only; a repeated id is `already_admitted`; a remote `command_line` sender, a record naming its own origin, and a chain over the limit are refused with the RPC host's codes (the chain guard first); a local delivery has no remote origin.

## 2026-11-08 - Inbound sample for `admit_external_message` (senpi#6233)

### What changed

- `packages/coding-agent/scripts/rpc-inbound-samples.ts`: one sample record for the new method; the shared fixture is regenerated.

### Why

The sample table is exhaustive over the inbound record types (#6233).

### Why an extension could not handle it

The sample table is the engine's own method list.

### Expected merge conflict zones

- LOW: one table entry.

## 2026-11-07 - Presenter tests count EPIPE as the host closing the channel (senpi#6161)

### What changed

- `packages/coding-agent/test/suite/host-cli-presenter-support.ts`: `hostCloses` accepts `EPIPE` as well as `ECONNRESET` before the close event; `host-cli-presenter-waits.test.ts` covers both, and still rejects any other errno.

### Why

- A forced release run failed `immediate handoff preserves enforcement and requires fresh enrollment (explicit true)` with `the stale management channel failed before the host closed it: write EPIPE`. Under load the client's write raced the host's close, so the same close surfaced as `EPIPE`.

### Why an extension could not handle it

- It is a test helper in this repository.

### Expected merge conflict zones

- LOW: none.

## 2026-11-07 - The Windows stale-table test retries removing its just-run executable (senpi#6142)

### What changed

- `packages/coding-agent/test/suite/host-private-fds-proof-gate.test.ts`: the test's `finally` cleanup removes its temporary directory with `maxRetries: 10, retryDelay: 100`, as the sibling pair test already does.

### Why

- On Windows, a compiled executable that has just exited can stay locked for a moment. A single `unlink` then threw `EBUSY` and failed a test whose assertions had all passed (main red at 3c237e1a48). The child is awaited before the cleanup, so the retry is a bounded backstop.

### Why an extension could not handle it

- It is a test cleanup in this repository.

### Expected merge conflict zones

- LOW: none.

## 2026-11-06 - The runtime inventory snapshot hook is bounded by copy progress (senpi#6091, fixes #5816)

### What changed

- `packages/coding-agent/test/runtime-snapshot/inventory.test.ts`: the `beforeAll` that materializes the snapshot has no wall-clock deadline. It copies through a counting copier, and a watchdog fails the hook when no copy finishes for 30 s. The `afterAll` removal has no deadline either. Assertions and the per-runtime budget are unchanged. Tests only.

### Why

- The snapshot is the whole dependency closure (14,676 files in 286 packages), and its wall time follows host load: 3-4 s idle, 26 s under a 4% CPU quota. The fixed 60 s hook budget failed whole-suite receipts on loaded hosts with no failing assertion. Its planning and removal are synchronous, so a vitest deadline on them could never catch a hang.

### Why an extension could not handle it

- This is the package's own test.

### Expected merge conflict zones

- LOW: the constants and hooks at the top of `inventory.test.ts`.

## 2026-11-05 - build:binary keeps linkedom's optional canvas external (senpi#6045)

### What changed

- `packages/coding-agent/package.json`: the `build:binary` `bun build --compile` passes `--external canvas`.

### Why

- Matches the release compile in `scripts/build-binaries.sh` (senpi#6045): the compile must not need canvas's native binding, and linkedom falls back to its JS canvas shim.

### Why an extension could not handle it

- Package build script, outside any extension.

### Expected merge conflict zones

- LOW: one flag in the `build:binary` script string.

## 2026-11-05 - The `./presenter-authority` package entry (D11 M-1, senpi#4249)

### What changed

- `packages/coding-agent/package.json`: `exports["./presenter-authority"]` -> `dist/presenter-authority-slot.js`, a side-effect-free entry, so a distribution registers its authority without evaluating the engine before cli.js's pre-main phase.

### Why

- Importing the package index would evaluate the engine graph before the CLI's own startup ordering (cli.ts keeps cli-main a dynamic import for this reason).

### Why an extension could not handle it

- Package exports are not an extension surface.

### Expected merge conflict zones

- LOW: one new key in `exports`.

## 2026-10-30 - Experimental subscription egress SDK entry (senpi#5039)

### What changed

- `packages/coding-agent/package.json`: exports `./subscription-egress`, with strict versioned model-call schemas and an off-by-default hand executor.

### Why

- `packages/coding-agent/package.json`: gives attachment owners a public entry for executing subscription model calls locally without forwarding credentials or enabling hosted selection.

### Why an extension could not handle it

- `packages/coding-agent/package.json`: package exports must exist before an attachment owner imports the SDK.

### Expected merge conflict zones

- LOW: the exports map in `packages/coding-agent/package.json`.

## 2026-11-03 - coding-agent depends on @code-yeongyu/senpi-machine-ops (senpi#5592)

### What changed

- `packages/coding-agent/package.json`: new dependency `@code-yeongyu/senpi-machine-ops`; `build:binary` builds it before coding-agent.
- `packages/coding-agent/tsconfig.build.json`: paths for `@code-yeongyu/senpi-machine-ops` and its `in-process-holder` subpath to the package's `dist`.

### Why

- A remote machine executor and the agent's own tools must share one implementation of file and process operations, their limits and their permission checks. The shared layer is the new engine-free workspace package `packages/machine-ops` (`@code-yeongyu/senpi-machine-ops`), which imports nothing from `packages/agent` or `packages/coding-agent`.

### Why an extension could not handle it

- A package dependency and build paths are manifest changes, not extension surface.

### Expected merge conflict zones

- LOW: the dependency list and `build:binary` in `package.json`; the `paths` block in `tsconfig.build.json`.

## 2026-10-26 - The senpi package ships the Windows socket-secret bridge (senpi#4312)

### What changed

- `packages/coding-agent/package.json`: `files` includes `native/socket-secret`, where the publish job stages `prebuilds/win32-x64/` and `prebuilds/win32-arm64/senpi_socket_secret.<host>.node`.

### Why

- sisyphuslabs/omo-desktop-app#4199: the Windows public socket secret is published and repaired through a native bridge with no fallback, so the installed package must carry it for both Windows architectures.

### Why an extension could not handle it

- Package contents are decided by the manifest, before any extension runs.

### Expected merge conflict zones

- LOW: the `files` array in `packages/coding-agent/package.json`.

## 2026-11-03 - Loopless worker entry in the compiled binary (senpi#5438)

### What changed

- `packages/coding-agent/package.json` (`build:binary`): `./src/modes/rpc/loopless-worker.ts` joins the `bun build --compile` entry list, next to `./src/modes/rpc/session-worker.ts`, so the compiled binary can start a loopless worker isolate.

### Why

- A loopless worker runs in its own isolate (senpi#5413, brain/hand split); a compiled binary starts isolates only from entries compiled into it.

### Why an extension could not handle it

- The compiled entry list is the build script itself.

### Expected merge conflict zones

- LOW: the `build:binary` entry list, which other worker entries also extend.

## 2026-11-01 - Kill guard judge embedded in the compiled binary (senpi#5349, PR #5354)

### What changed

- `packages/coding-agent/package.json`: `build:binary` adds `./src/core/kill-guard/index.ts` as an explicit `bun build --compile` entry.

### Why

- Codemode workers import the kill guard's judge by URL; in the compiled binary that module has to be an embedded entry under its source path.

### Why an extension could not handle it

- The compile entry list is the package's own build script.

### Expected merge conflict zones

- LOW: the `bun build --compile` entry list in `build:binary`.

## 2026-11-01 - Credential-shaped test fixtures are built from parts at runtime (senpi#5310)

### What changed

- Nine `packages/coding-agent/test/` files (hooks redaction/safety, hidden stdout log, stderr guard, job-widget author/view redaction, regressions 3537 and 3674, the Anthropic warning test): the `sk-ant-`, `ghp_`, `github_pat_`, `sk-proj-` and `AKIA` fixtures are joined from a prefix and a body at runtime. The values are byte-identical; tests only.

### Why

- GitGuardian flags credential-shaped literals in a PR's commit range (senpi#5308); building them at runtime closes the class without touching scanner configuration.

### Why an extension could not handle it

- Test sources only; nothing an extension loads.

### Expected merge conflict zones

- LOW: the fixture constants at the top of each test file.

## 2026-10-30 - Shared fixture digests use the production codec (RULING-98, part of #4272)

### What changed

- `packages/coding-agent/package.json`: remove the old local SF1 import's redundant fixture glob; the existing `docs` entry already includes the shared fixtures.
- `packages/coding-agent/scripts/fragment-record-source.ts`: Generate shared fixture digests through the production catalog codec.
- `packages/coding-agent/scripts/fragment-record-fixtures.ts`: Generate shared fixture digests through the production catalog codec.
- `packages/coding-agent/scripts/fragment-record-index.ts`: Generate shared fixture digests through the production catalog codec.

### Why

- `packages/coding-agent/package.json`: remove the old local SF1 import's redundant fixture glob; the existing `docs` entry already includes the shared fixtures.
- `packages/coding-agent/scripts/fragment-record-source.ts`: Resolve the pending S09-Q1 digest decision without changing fixture bytes, boundaries or fault cases.
- `packages/coding-agent/scripts/fragment-record-fixtures.ts`: Resolve the pending S09-Q1 digest decision without changing fixture bytes, boundaries or fault cases.
- `packages/coding-agent/scripts/fragment-record-index.ts`: Resolve the pending S09-Q1 digest decision without changing fixture bytes, boundaries or fault cases.

### Why an extension could not handle it

- `packages/coding-agent/package.json`: remove the old local SF1 import's redundant fixture glob; the existing `docs` entry already includes the shared fixtures.
- `packages/coding-agent/scripts/fragment-record-source.ts`: Package-owned shared protocol fixtures and their generator run outside extensions.
- `packages/coding-agent/scripts/fragment-record-fixtures.ts`: Package-owned shared protocol fixtures and their generator run outside extensions.
- `packages/coding-agent/scripts/fragment-record-index.ts`: Package-owned shared protocol fixtures and their generator run outside extensions.

### Expected merge conflict zones

- `packages/coding-agent/package.json`: remove the old local SF1 import's redundant fixture glob; the existing `docs` entry already includes the shared fixtures.
- `packages/coding-agent/scripts/fragment-record-source.ts`: Fixture generator digest calls and shared index assembly.
- `packages/coding-agent/scripts/fragment-record-fixtures.ts`: Fixture generator digest calls and shared index assembly.
- `packages/coding-agent/scripts/fragment-record-index.ts`: Fixture generator digest calls and shared index assembly.

## 2026-10-30 - First-class private secret input (senpi#5108)

### What changed

- Document guarded private input with a usage example, real CLI QA scenario, and regression coverage for ownership, login, deadlines, teardown and leaks.

### Why

- Extension input previously exposed credentials through ordinary dialogs and RPC answer paths.

### Why an extension could not handle it

- Connection authorization, transport publication, host lifecycle and terminal focus are owned by the engine.

### Expected merge conflict zones

- MEDIUM: extension UI contracts, RPC binding/worker dispatch and interactive dialog lifecycle.

## 2026-10-29 - Regenerate the private-descriptor bootstrap launcher (#4859)

### What changed

- `packages/coding-agent/dist/cli.js`: regenerate the tracked launcher through `bun run build`, including the existing source private-descriptor capture and forwarding imports.

### Why

- The tracked launcher must match its compiled source for the committed-dist CI gate.

### Why an extension could not handle it

- The launcher is a generated bootstrap artifact.

### Expected merge conflict zones

- Generated launcher imports and re-execution blocks.

## 2026-10-28 - The coding-agent test run owns a shared source compile cache (senpi#4614)

### What changed

- `packages/coding-agent/vitest.config.ts`: adds `globalSetup: ["./test/helpers/source-compile-cache-global-setup.ts"]`, which creates one run-scoped directory, exports it as `SENPI_SOURCE_COMPILE_CACHE` to the workers and the source processes they launch, and removes it at teardown. `NODE_DISABLE_COMPILE_CACHE=1` turns the cache off for a run.

### Why

- senpi#4614: gives the source-loader children of one test run a cache directory that belongs to that run only, so two checkouts running the suite at once never share entries.

### Why an extension could not handle it

- Test-runner configuration; no extension surface exists for it.

### Expected merge conflict zones

- LOW: the `test` block of `packages/coding-agent/vitest.config.ts`.

## 2026-10-29 - Public session-worker-data subpath (senpi#4728, #4775)

### What changed

- `packages/coding-agent/package.json`: export `./session-worker-data` (`dist/modes/rpc/session-worker-data.{js,d.ts}`) so an extension host can provide per-session-Worker data.

### Why

- An extension host needs a private, per-session-Worker channel that it provides before the first session Worker spawns; the API lives in the RPC host, so it needs its own package entry.

### Why an extension could not handle it

- Session Workers are spawned by the host's `SessionWorkerClient`; an extension cannot add data or transfers to their `workerData`.

### Expected merge conflict zones

- LOW: the `exports` map in `packages/coding-agent/package.json`.

## 2026-10-29 - Public `private-fds` subpath (senpi#4771)

### What changed

- `packages/coding-agent/package.json`: exports `./private-fds` (`dist/private-fds.js` and its types), the receiver API for named private descriptors.

### Why

- Extensions that receive a launcher's private channel import `takeInheritedPrivateChannel` and `privateChannelDeclared` from a stable public path instead of an internal module (#4749).

### Why an extension could not handle it

- The export map is package metadata; an extension cannot add an export to the engine package.

### Expected merge conflict zones

- The `exports` map in `packages/coding-agent/package.json`, next to `./pending-input-public`.

## 2026-10-28 - re2js runtime dependency for job widgets (P1b)

### What changed

- `packages/coding-agent/package.json`: new runtime dependency `re2js`, pinned exactly at `2.8.6` (registry integrity `sha512-xLgQil4kIUCrAzVk9fRSkxkFNwmygLFjVxXrLc65aE1F0+Zsb8rxumFBy4XKyvgMCTL6kilDq3EZ0piE2dP/Dg==`), recorded in `bun.lock`, `package-lock.json` and `install-lock/`. It is pure JavaScript with no install scripts and no runtime dependencies, so once the matcher is wired the Node bundle inlines it (checked with the bundle's own esbuild options and `validateExternalImports`: no externals) and the Bun binary compiles it in; no external-package list changes.

### Why

- The job-widgets line matcher needs a linear-time regex engine. The package passed a read-only safety review (MIT, no lifecycle scripts, no network/exec/env access in the shipped build, registry integrity recomputed); 2.8.6 is the newest release with months of exposure, and moves up only through a reviewed bump.

### Why an extension could not handle it

- A builtin's runtime dependency must be declared in the package manifest that ships it.

### Expected merge conflict zones

- LOW: the `dependencies` map in `packages/coding-agent/package.json`.

## 2026-10-27 - Public engine trust launch contract export (senpi#4525)

### What changed

- `packages/coding-agent/package.json`: new `./engine-trust` export (`dist/engine-trust/index.js`): marker version 1 parse and serialize, `classifyTrustArrival`, `buildTrustLaunchEnvironment`, `applyEngineTrustRestore`, and the adopted-generation record with its daemon hand-off.

### Why

- omo#10762: omo's compiled launcher, senpi's spawners and the desktop app all write the engine trust marker, so its format and the one launch-environment builder live in one exported module (design r13 5.4).

### Why an extension could not handle it

- The writers are separate packages and processes; the contract has to be importable from the senpi package itself.

### Expected merge conflict zones

- LOW: the `exports` map in `packages/coding-agent/package.json`.

## 2026-10-28 - Compile the path identity worker into the binary build (senpi#4391)

### What changed

- `packages/coding-agent/package.json` (`build:binary`): passes `src/core/extensions/builtin/permission-system/path-identity-worker.ts` as an explicit compile entry beside `image-resize-worker.ts`, so the permission system's resolver worker is embedded in the compiled binary at its source path.

### Why

- The permission system starts its path identity resolver from a worker file beside its host module; a binary compiled without that entry has no worker to start.

### Why an extension could not handle it

- The binary compile entry list is package build tooling.

### Expected merge conflict zones

- LOW: the `build:binary` script line in `packages/coding-agent/package.json`.

## 2026-10-26 - Remove the internal-events test alias (senpi#4349, part of #4272)

### What changed

- `packages/coding-agent/vitest.config.ts`: removes the internal-events source alias with the deleted subpath import.

### Why

- `packages/coding-agent/vitest.config.ts`: the session now imports the construction capability from the main entry,
  so no alias may hide a package-resolution failure.

### Why an extension could not handle it

- `packages/coding-agent/vitest.config.ts`: test resolution is configured before runtime extensions load.

### Expected merge conflict zones

- LOW: `packages/coding-agent/vitest.config.ts` alias list.

## 2026-10-25 - Validate modern MCP schemas with the declared dialect (senpi#4191)

### What changed

- `packages/coding-agent/package.json`: declares the existing pinned AJV 8.20.0 dependency directly for its draft 2020-12 entry point.

### Why

- `packages/coding-agent/package.json`: the SDK's draft-07 validator cannot validate modern MCP output schemas.

### Why an extension could not handle it

- `packages/coding-agent/package.json`: the builtin MCP implementation needs this validator in the installed runtime.

### Expected merge conflict zones

- LOW: `packages/coding-agent/package.json` dependency declarations and generated lock metadata.

## 2026-10-22 - The package manifest declares reference-object support (senpi#3858)

### What changed

- `packages/coding-agent/package.json`: a top-level `senpiCapabilities` object with `configReferenceObjects: 1`, present in every engine that resolves `$file`, `$env` and `$concat` reference objects.

### Why

- Setup tools must write reference objects only for an engine that reads them, because an older engine can pass an object through without validating it. They already read the installed engine's `package.json` for its version; a declared capability opens their gate exactly for engines that contain the resolver, without guessing a release number before it exists.

### Why an extension could not handle it

- The signal must be readable from the installed package without starting the engine or loading any extension.

### Expected merge conflict zones

- LOW: the top-level keys after `piConfig` in `packages/coding-agent/package.json`.

## 2026-10-20 - Share the MCP environment grants store (senpi#3796)

### What changed

- `packages/coding-agent/package.json`: exports `./mcp-env-grants`, a self-contained atomic grants writer, snapshot reader and observer. The module documents the schema and exports the configured-directory resolver and declaration digest.

### Why

Native and legacy engines must read and revoke the same names-only grants with the same canonical identity hash.

### Why an extension could not handle it

The shared module must ship as a public engine package entry without importing the native runtime.

### Expected merge conflict zones

- `packages/coding-agent/package.json`: the exports map.

## 2026-10-21 - Coding-agent unit tests quarantine the agent dir in their Vitest config (senpi#3869)

### What changed

- `packages/coding-agent/vitest.config.ts`: calls `quarantineVitestAgentDir()` (fork-only `scripts/vitest-agent-dir-quarantine.mjs`) before building the config, so a Vitest run not started by `scripts/run-tests.mjs` still gives every worker and spawned child a temp `SENPI_CODING_AGENT_DIR` and arms `SENPI_TEST_AGENT_DIR_GUARD=1`.

### Why

- senpi#3867/#3869: the guard refuses the real agent dir in senpi test runs. The quarantine lives in the unit config, not the shared `vitest.base.ts`, which the evals configs import and which the evals Docker image ships alone.

### Why an extension could not handle it

- Test-process environment is fixed before any agent code or extension loads.

### Expected merge conflict zones

- LOW: the import block and the line before `export default mergeConfig(`.

## 2026-10-18 - The workspace build never emits test files (senpi#3576)

### What changed

- `tsconfig.build.json` now excludes `**/*.test.ts`: the tool-child runtime is the first code with tests inside `src/`, and the emitted `dist/**/*.test.js` made every CI shard sweep and fail the compiled copies.

### Why

- CI builds the workspace before the test shards and vitest's default exclude does not skip `dist/`, so any test compiled into `dist` runs as a duplicate and fails (its spawned children cannot bootstrap from dist). Main never hit this because no tests lived under `src/` before.

### Why an extension could not handle it

- Build configuration of the package itself; extensions cannot change what tsc emits.

### Expected merge conflict zones

- `packages/coding-agent/tsconfig.build.json` (the exclude list) only.

## 2026-10-21 - Bundled Claude Agent SDK 0.3.306 (senpi#3854)

### What changed

- `packages/coding-agent/package.json`: `@anthropic-ai/claude-agent-sdk` 0.3.296 -> 0.3.306; `bun.lock` and `install-lock/` regenerated (`node scripts/generate-coding-agent-install-lock.mjs`), and the advertised [CC] floor in `packages/ai/src/api/anthropic-messages.ts` follows to 2.1.306.

### Why

- The Releasability gate's SDK currency check fails on main as soon as a newer SDK is published; the anthropic-subscription lane needs the current SDK to use new Claude models.

### Why an extension could not handle it

- The SDK is a pinned dependency of the coding-agent package.

### Expected merge conflict zones

- The single dependency line in `packages/coding-agent/package.json`, `bun.lock`, and `install-lock/package-lock.json`.

## What changed

`tsconfig.build.json` excludes `**/*.test.ts`. The tool-child runtime is the first code with tests inside `src/`, and the emitted `dist/**/*.test.js` made every CI shard sweep and fail the compiled copies (their spawned children cannot bootstrap from dist), so CI failed all three test shards.

### Why

CI builds the workspace before the test shards, and vitest's default exclude does not skip `dist/`; any test compiled into `dist` is executed as a duplicate and fails. Main never hit this because no tests lived under `src/` before the tool-child runtime added them.

### Why an extension could not handle it

Build configuration of the package itself; extensions cannot change what tsc emits.

### Expected merge conflict zones

`packages/coding-agent/tsconfig.build.json` (the exclude list) only.

## 2026-10-18 - The pending-input module is a public subpath (senpi#3549)

### What changed

- `packages/coding-agent/package.json`: a new `./pending-input` export pointing at `dist/core/pending-input-public.{js,d.ts}`, a re-export-only barrel of the pending-input reducer, projection, types and store.

### Why

- `packages/coding-agent/package.json`: the desktop server and the omo child queue must embed the exact lifecycle module instead of reimplementing it (desktop #2838 plan).

### Why an extension could not handle it

- `packages/coding-agent/package.json`: package exports are part of the package manifest.

### Expected merge conflict zones

- LOW: `packages/coding-agent/package.json`, the `exports` map next to `./prompt-presets`.

## 2026-10-15 - A removed custom provider stops being served after logout (senpi#3339)

### What changed

Regression tests only. `test/model-registry.test.ts` removes a custom provider id with a stored key and expects it gone from `getAll()` and `getAvailable()` after `refresh()`. `test/suite/rpc-auth-and-connection-handler.test.ts` runs the desktop's removal sequence over RPC (delete the models.json block, then `logout`) for a key-bearing and a keyless custom provider and expects `get_available_models` to drop it without a restart. `test/suite/rpc-connection-harness.ts` takes an optional `modelsJsonPath`, because the default passes the temp directory as the models path.

### Why

Desktop sisyphuslabs/omo-desktop-app#1812 kept its Remove action off because a removed server's models stayed listed. Current `logout` + unscoped `refresh()` rebuilds providers from `models.json`, and socket hosts share one `ModelRuntime`; nothing pinned that.

### Why an extension could not handle it

Tests of core RPC and model-runtime behavior.

### Expected merge conflict zones

- LOW: the `describe` blocks these tests join, when upstream adds neighbors there.

## 2026-10-13 - Claude Agent SDK 0.3.296 (senpi#3258)

### What changed

- `packages/coding-agent/package.json`: `@anthropic-ai/claude-agent-sdk` pin moves 0.3.292 -> 0.3.296; `bun.lock` refreshes the pin and its 8 platform optionalDependencies.
- The root `package-lock.json` (the 8 platform packages relocked) and `packages/coding-agent/install-lock/package-lock.json` follow the same pin; CI's `npm ci` jobs and the install-lock gate read those two.

### Why

- The releasability gate's "Claude Agent SDK currency" job fails while the pin trails the latest published release, blocking the 2026.10.12 release; the bump keeps new Claude models usable on anthropic-subscription.

### Why an extension could not handle it

- The SDK pin and its platform binaries are build-time dependency resolution, not runtime extension surface.

### Expected merge conflict zones

- The dependency pin line in `packages/coding-agent/package.json` and the matching `bun.lock` entries.
- The SDK entries in the root `package-lock.json` and `packages/coding-agent/install-lock/package-lock.json` at the next dependency sync.

## 2026-10-13 - Cover retired commands after leading options (senpi#3167)

### What changed

Extend `test/suite/regressions/3167-retired-app-server.test.ts` with leading boolean and valued options, early rejection before model-runtime creation, and positive controls for explicit modes, print values, delimiter-separated text, ordinary prompts and option values.

### Why

The first retirement guard missed legacy commands when a recognized option came first.

### Why an extension could not handle it

These tests verify CLI parsing before extensions or a model runtime are initialized.

### Expected merge conflict zones

The invocation tables and main-entry assertion in the retirement regression.

## 2026-10-13 - Keep shared TPS regressions on supported modes (senpi#3167)

### What changed

Remove the retired app-server value from the context fixture and negative-mode cases in `test/suite/regressions/3236-tps-notify-tui-only.test.ts`, introduced by the main merge. Preserve the TUI notice and zero-output/elapsed assertions, and the RPC, JSON and print no-notice cases.

### Why

The retired protocol has no runnable mode; the shared TPS regression must continue covering every surviving mode.

### Why an extension could not handle it

This updates a repository test fixture, not runtime behavior.

### Expected merge conflict zones

The context mode union and `it.each` mode array in the TPS regression.

## 2026-10-12 - Retire Codex app-server compatibility (senpi#3167)

### What changed

Remove the dedicated app-server QA command, direct ws and @types/ws dependencies, and the deleted generated-tree build exclusion. Keep Native RPC QA on qa-shared, with a protocol-neutral fake API key.

- `packages/coding-agent/package.json`
- `packages/coding-agent/scripts/qa-rpc-socket/ensure-host.mjs`
- `packages/coding-agent/scripts/qa-rpc-socket/host-lifecycle.mjs`
- `packages/coding-agent/scripts/qa-rpc-socket/load-1000.mjs`
- `packages/coding-agent/scripts/qa-shared/lib/env.mjs`
- `packages/coding-agent/tsconfig.build.json`
- `packages/coding-agent/vitest.config.ts`
- `packages/coding-agent/test/compile-cache-invocation.test.ts`: retain session-cache coverage with JSON print mode instead of the retired command; preserve the legacy OpenAI provider argument cases.

### Why

The executable Codex compatibility layer is being removed. Shared Native runtime behavior and historical records must remain independent of that layer.

### Why an extension could not handle it

These host contracts, import paths and build or verification targets belong to the repository; an extension cannot retire them.

### Expected merge conflict zones

The listed paths, especially command dispatch, mode unions and process identity imports. Keep the supported runtime branches and the shared utility behavior.

## 2026-10-12 - Native RPC QA owns neutral helper imports (Refs senpi#3167)

### What changed

- Moved scratch environment, process cleanup, the HTTP model fixture, and cleanup regression coverage to `scripts/qa-shared/lib`.
- Extracted the shared PASS/FAIL reporter from the Codex JSON-RPC client.
- Native RPC QA now imports the neutral modules. The existing app-server environment and cleanup entry points forward to the same module instances until the protocol removal lands, preserving external OmO QA consumers.
- Added regression coverage for package-root resolution, environment isolation, shared scratch ownership, and a real HTTP fixture request.

### Why

- Native RPC and OmO QA reuse these helpers but do not speak the Codex app-server protocol. They must remain available when that protocol is removed.

### Why an extension could not handle it

- These scripts own test-process setup and teardown before runtime extensions load.

### Expected merge conflict zones

- `scripts/qa-app-server/lib` is removed by the following retirement PR. Preserve the neutral modules and their shared behavior tests.

## 2026-10-12 - Document config/state separation (senpi#3178)

### What changed

- `packages/coding-agent/docs/settings.md` removes bookkeeping from settings tables and the config example, describes `state.json` migration and downgrade behavior, and adds git configuration guidance.
- Settings and model-memory tests now inspect the separate state file; config-default assertions still inspect settings.
- `packages/coding-agent/CHANGELOG.md` records the user-visible config stability change under Unreleased.

### Why

- Users need to know which files are portable configuration and which files to ignore.

### Why an extension could not handle it

- Documentation, regression fixtures and the release changelog belong to the package.

### Expected merge conflict zones

- Settings tables/examples, settings persistence assertions and the Unreleased Changed section.

## 2026-10-12 - Host CLI fixtures own their spawned processes (Refs senpi#3064)

### What changed

- Windows fixture teardown records the PID from a successful `ensure --json`, opens supervisor/descendant handles before signalling that owned PID, and awaits their exits without relying on a CIM registration identity.
- POSIX teardown retains the sandbox argv/descendant reaper after registration-based stop.
- Each sandbox and direct fixture child is cleaned independently; teardown failures are aggregated after all remaining entries are attempted.
- The Windows tests assert their start receipt is tracked, the owned PID is no longer alive, and the sandbox root is gone after teardown.
- Scrubbed session-holder/logger and live-spike child environments retain owned TMPDIR/TEMP/TMP. The real tsx holder asserts that its compiler cache is created inside the fixture root.

### Why

- An unknown process-start identity made the prior Windows watcher path unreachable and the fallback stop refused, leaving a host alive. Production identity observation is investigated separately in senpi#3141.

### Why an extension could not handle it

- Test fixtures own subprocess lifetime before any runtime extension can affect cleanup.

### Expected merge conflict zones

- `test/suite/host-cli-support.ts` ownership receipts and cleanup ordering; keep POSIX and Windows stop paths distinct.

## 2026-10-10 - Test-run temporary storage has an owner (senpi#3064)

### What changed

- `packages/coding-agent/package.json`: test invocations use scripts/run-tests.mjs so TMPDIR/TEMP/TMP are scoped before the test runtime starts and cleaned after exit.
- `packages/coding-agent/vitest.config.ts`: register automatic fixture teardown in setup, not in a harness also imported by plain subprocess workers.

### Why

- Vitest SSR copies and interrupted fixture writes must not accumulate in the OS temp directory.

### Why an extension could not handle it

- Test-process bootstrap is repository tooling, before runtime extensions load.

### Expected merge conflict zones

- Test command arguments and runtime selection; preserve existing reporters, shards and test filters.

## 2026-10-11 - Source-only eval RPC regression wiring (senpi#3072)

### What changed

- `packages/coding-agent/vitest.config.ts` resolves `@code-yeongyu/senpi` to its workspace source entry for the codemode/RPC integration regression, matching the codemode package's existing source-only test convention.

### Why

The regression must run the real codemode extension inside the coding-agent session without requiring a build or another lane's install.

### Why an extension could not handle it

The alias belongs to the package test runner's module resolution configuration.

### Expected merge conflict zones

- The additive `resolve.alias` entry in `packages/coding-agent/vitest.config.ts`.

## 2026-10-11 - Public prompt generation facade (senpi#3104)

### What changed

- `packages/coding-agent/package.json`: `./prompt-presets` now targets the generation facade, retaining every existing contract export and adding Native's preset/default builders and their types.

### Why

- Downstream hosts must generate the same model core rather than copy Native prompt bodies. Requested by @devxoul.

### Why an extension could not handle it

- `packages/coding-agent/package.json` owns public package exports; an extension cannot establish the supported import boundary.

### Expected merge conflict zones

- `packages/coding-agent/package.json`: the `exports["./prompt-presets"]` target.

## 2026-10-10 - Runtime auto-routing delegates to the shared contract (omo #9851)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/prompt-preset/presets.ts`: after the settings and `model.promptPreset` branches, `resolvePresetName` returns `resolveContractPresetName({ providerID, modelID, name })` instead of re-walking its own copy of the 22-branch precedence chain.
- `packages/coding-agent/src/core/extensions/builtin/prompt-preset/contract.ts`: dropped the unused `PROMPT_PRESET_NAMES` export (duplicated `VALID_PRESETS` minus `auto`) and the redundant `as const` on readonly-annotated arrays.
- `packages/coding-agent/test/suite/prompt-presets-contract.test.ts`: the whole `models.generated.ts` catalog resolves through both the runtime resolver and the contract and must match exactly, plus probe ids that fail when routing changes in only one resolver.

### Why

The matchers were single-source but the precedence order was duplicated between `presets.ts` and `contract.ts`, so a routing change made in only one of them (the past dotted-before-generic and snapshot-before-alias bugs) shipped silently. One resolver now owns the order.

### Why an extension could not handle it

The precedence lives inside the builtin prompt-preset extension's own dispatch; an external extension can only re-implement it, which is the drift this removes.

### Expected merge conflict zones

`presets.ts` `resolvePresetName` at the next upstream sync that touches prompt-preset routing.

## 2026-10-10 - Public prompt-presets contract export (omo #9851)

### What changed

- `packages/coding-agent/package.json`: new public `./prompt-presets` export subpath serving the shared preset-resolution contract (`resolvePresetName`, `PROMPT_PRESET_MODEL_CASES`, `AUTO_RESOLVED_PRESET_NAMES`).

### Why

Downstream per-model prompt routing (oh-my-openagent #9856) needs to resolve model ids to the same presets as the runtime; the resolution logic was internal and unexported.

### Why an extension could not handle it

The export surface lives in the package manifest; a separate extension cannot add a public subpath.

### Expected merge conflict zones

The `exports` map in `packages/coding-agent/package.json` at the next upstream manifest sync.

## 2026-10-07 - Claude Agent SDK 0.3.292 (senpi#2545)

### What changed

- `packages/coding-agent/package.json`: `@anthropic-ai/claude-agent-sdk` 0.3.289 -> 0.3.292; `bun.lock`, the root `package-lock.json` (with the 8 platform packages relocked) and `packages/coding-agent/install-lock` follow.

### Why

The nightly Releasability gate (senpi#2545) fails its SDK currency check while a newer SDK is published; 0.3.292 bundles Claude Code 2.1.292.

### Why an extension could not handle it

The SDK pin and the advertised Claude Code version are fixed at build time in the package manifest and the provider module.

### Expected merge conflict zones

The SDK pin line and the lockfiles at the next upstream dependency sync.

## 2026-10-06 - Deterministic cross-generation close reproduction (#2729)

### What changed

- Added regressions that hold real claim deletion or an in-flight attachment rename, covering close completion, failed-start retry and preservation of successor ownership.

### Why

The reported handoff failure needs a deterministic product reproduction before changing teardown or the existing integration test.

### Why an extension could not handle it

Cross-generation reservation release and close completion belong to the RPC host lifecycle.

### Expected merge conflict zones

The RPC teardown, reservation implementation and this changelog.

## 2026-10-04 - Claude Agent SDK 0.3.289

### What changed

- `packages/coding-agent/package.json`: `@anthropic-ai/claude-agent-sdk` 0.3.288 -> 0.3.289; `bun.lock`, the root `package-lock.json` (with the 8 platform packages relocked) and `packages/coding-agent/install-lock` follow.

### Why

The Releasability gate's SDK currency check fails while a newer SDK is published; 0.3.289 bundles Claude Code 2.1.289.

### Why an extension could not handle it

The SDK pin and the advertised Claude Code version are fixed at build time in the package manifest and the provider module.

### Expected merge conflict zones

The SDK pin line and the lockfiles at the next upstream dependency sync.

## 2026-10-03 - `check:provider-defaults` script for the release (senpi#2645)

### What changed

- `packages/coding-agent/package.json`: new script `check:provider-defaults` runs the "default model selection" tests of `test/model-resolver.test.ts`.

### Why

- `packages/coding-agent/package.json`: the release runs it right after regenerating the model catalog (`scripts/release.mjs`, `scripts/local-release.mjs`), so a regeneration that drops a bundled provider's default model stops the release instead of shipping it (v2026.10.4 shipped such an `nvidia` default).

### Why an extension could not handle it

- `packages/coding-agent/package.json`: package scripts are release tooling, not something an extension can add to.

### Expected merge conflict zones

- `packages/coding-agent/package.json`: the `scripts` block.

## 2026-10-02 - Per-session heap split and render-cache accounting on the memory surfaces (senpi#1960)

### What changed

- `packages/coding-agent/src/modes/rpc/rpc-types.ts`: `RpcHostMemoryPressureEvent` gains optional `main: { heapBytes }` and `kernels: { sessionId, language, liveBytes, measure }[]`; new `RpcHostKernelMemory` names the per-kernel row.
- `packages/coding-agent/src/modes/interactive/components/tool-execution.ts`: a finished tool card's retained `result` is measured once at finalize (`serializedToolResultBytes` from `tool-execution-cache.ts`) and recorded on its render cache.

### Why

- senpi#1960 asks where a session's memory lives. The pressure event and `list_sessions` now carry the main-thread heap and each session's kernel heaps, so an operator sees the split without an external probe. The render cache is made measurable (exact cached-line bytes per card, finished-card result bytes, and the TUI's frame-line bytes) so a later bound is designed from the measurement rather than guessed.

### Why an extension could not handle it

- The pressure event and the session listing are RPC wire contracts owned by the host; the render cache and the finalize path are tool-card internals. Neither is reachable through the extension API.

### Expected merge conflict zones

- LOW: additive optional fields on the event and the session row; the cache counters and the finalize call are new lines beside existing cache writes.

## 2026-10-03 - claude-agent-sdk 0.3.288 (senpi#2545)

### What changed

- `packages/coding-agent/package.json`: `@anthropic-ai/claude-agent-sdk` 0.3.286 -> 0.3.288 (Claude Code 2.1.286 -> 2.1.288). `bun.lock`, `package-lock.json` and `install-lock/package-lock.json` regenerated with `bun run refresh-lock`; the eight platform packages are relocked with `scripts/generate-claude-agent-sdk-platform-lock.mjs`.
- The engine's Claude Code fingerprint floor moves with it (`packages/ai/src/changes.md`), which regression #2033 requires.

### Why

- The nightly Releasability gate's `Claude Agent SDK currency` job fails while the pin trails npm latest (0.3.288).

### Why an extension could not handle it

- The pin and its locks are package metadata; no extension hook changes which SDK the package installs.

### Expected merge conflict zones

- LOW: the SDK pin line in `package.json` and the generated lock files (regenerate, never hand-merge).

## 2026-10-01 - claude-agent-sdk 0.3.286 (senpi#2481)

### What changed

- `packages/coding-agent/package.json`: `@anthropic-ai/claude-agent-sdk` 0.3.285 -> 0.3.286 (Claude Code 2.1.285 -> 2.1.286). `bun.lock`, `package-lock.json` and `install-lock/package-lock.json` regenerated with `bun run refresh-lock`; the eight platform packages were relocked with `scripts/generate-claude-agent-sdk-platform-lock.mjs`.
- The engine's Claude Code fingerprint floor moves with it (`packages/ai/src/changes.md`), which regression #2033 requires.

### Why

- The nightly Releasability gate's `Claude Agent SDK currency` job fails while the pin trails npm latest (0.3.286, published 2026-09-30). The patch is safe for `anthropic-subscription`: senpi explicitly passes `permissionMode: "dontAsk"`, so the new omitted-permission-mode default cannot change approvals; its SDK MCP tool schemas are valid, and the invalid-schema handling now omits only the bad tool instead of hiding every tool; senpi does not call `toggleMcpServer()` or send priority `now` messages; and it does not expose Claude Code's task-tracking tools or foreground subagents. The initialize response only gains optional SDK MCP manifest status/capability fields, while transcript/resume shapes, model ids and CLI flags are unchanged.

### Why an extension could not handle it

- Dependency pin and the bundled executable/fingerprint version.

### Expected merge conflict zones

- LOW: the pin line, Claude Code fingerprint floor and lock files.

## 2026-10-01 - Stage binary manifest after guarded sidecar copying (senpi#2452)

### What changed

- `packages/coding-agent/package.json`: `copy-binary-assets` removes the previous build-owned `dist/package.json` before sidecar staging and copies the manifest afterward.

### Why

- The sidecar copier refuses output roots containing a package manifest to protect real installs. Build outputs need the manifest restored after staging, including repeated builds.

### Why an extension could not handle it

- Build-time asset ordering.

### Expected merge conflict zones

- The `copy-binary-assets` script.

## 2026-09-30 - claude-agent-sdk 0.3.285 (senpi#752)

### What changed

- `packages/coding-agent/package.json`: `@anthropic-ai/claude-agent-sdk` 0.3.284 -> 0.3.285 (Claude Code 2.1.284 -> 2.1.285). `bun.lock`, `package-lock.json` and `install-lock/package-lock.json` regenerated with `bun run refresh-lock`; the platform packages relocked with `scripts/generate-claude-agent-sdk-platform-lock.mjs`.
- The engine's Claude Code fingerprint floor moves with it (`packages/ai/src/changes.md`), which regression #2033 requires.
- `test/steering-tool-context.test.ts` and `test/suite/regressions/7084-stored-credential-revision.test.ts`: no bracket string-literal member access (`lint/complexity/useLiteralKeys`). The private `AgentSession` members the steering test drives go through a typed `SteeringInternals` view, as other suite tests reach private members; `state.default` replaces `state["default"]`.

### Why

- The nightly Releasability gate's `Claude Agent SDK currency` job fails while the pin trails npm latest (0.3.285, published 2026-09-29). None of the 0.3.285 changes reaches a surface the subscription lane relies on: senpi passes `tools: []` (the Bash timeout, Artifact and fork-subagent changes are for built-in tools), and it does not call `toggleMcpServer`, `rewind_conversation` or `getSubagentMessages`. `getSessionMessages()` now also returns a user message sent before a process stopped with no reply, which is the orphan tail `verifyRestoredTranscript` already fails closed on (senpi#1973).

### Why an extension could not handle it

- Dependency pin; test-only lint.

### Expected merge conflict zones

- LOW: the pin line and the lock files.

## 2026-09-30 - Keep test/manual-qa out of the default vitest run (senpi#2447)

### What changed

- `packages/coding-agent/vitest.config.ts`: `exclude` adds `test/manual-qa/**` unless `SENPI_MANUAL_QA` is set. The vitest defaults are kept via `configDefaults.exclude`.
- The two `*.test.ts` drivers in `test/manual-qa/` and `test/AGENTS.md` give the opt-in run command: `SENPI_MANUAL_QA=1 npx vitest run test/manual-qa/<file>`.

### Why

- `test/AGENTS.md` says manual-qa is "not part of default suite", but vitest collected `goal-blocked-resume-restart.test.ts` and `persistent-monitor-restart.test.ts` in every `npm test` and CI run. Both are real-surface QA drivers, and the second spawns real PTYs and file watchers.

### Why an extension could not handle it

- Test runner configuration.

### Expected merge conflict zones

- LOW: the `test` block of `packages/coding-agent/vitest.config.ts`.

## 2026-09-30 - Sync with upstream v0.99.1 (6a4af07d6): retired Kimi deferred-tools example

### What changed

- `packages/coding-agent/examples/extensions/kimi-deferred-tools.ts` stays deleted by upstream transcript tool-change commit `9e05370b29`. The fork's retained `addedToolNames` behavior is covered in `packages/ai/test/chatgpt-subscription-deferred-tools.test.ts` and `packages/ai/test/anthropic-deferred-tools.test.ts` instead of shipping the obsolete example.

### Why

Upstream replaced the example's starting-condition rewrite with transcript-carried tool changes. Restoring the old example would teach the pre-transcript API even though the fork preserves only the provider compatibility behavior.

### Why an extension could not handle it

This records removal of a repository example; no runtime hook can reconcile obsolete sample code.

### Expected merge conflict zones

- LOW: the retired example path if upstream reintroduces it; keep current transcript examples and focused provider tests.

## 2026-09-30 - Sync with upstream v0.99.1 (6a4af07d6): manifests, build and check scripts

### What changed

- `packages/coding-agent/package.json`: Root `package.json`: fork scripts kept (`build-all.mjs` build, the fork `check` chain with conflict-marker/bun-lock/install-lock/claude-sdk-platform-lock gates, `run-workspaces.mjs` launchers, `refresh-lock`, `preinstall`); devDependencies kept (biome 2.5.14, @types/node 26.6.2, typescript 7.0.2, @typescript/typescript6, tsx 4.23.13, vitest + @vitest/coverage-v8 5.0.1). Adopted from upstream: `generate:models` runs generate-models only (the `generate-image-models` chain dropped for the D-3 image-model unification), and `test:scripts` also runs the adopted upstream `scripts/model-catalog-protocol.test.ts`. Not adopted: codemode/mcp/durable build phases, the tsx removal. `packages/coding-agent/package.json`: `@earendil-works/chord` exact 0.99.1 (D-12); no `@earendil-works/pi-codemode` / `pi-mcp` and no `quickjs-wasi` (upstream codemode runtime, D-2); fork build/binary/copy-assets scripts kept (no codemode worker entry).

### Why

- The fork builds through `scripts/build-all.mjs` and runs sources with tsx (D-11); upstream's plain-node source execution and TypeScript-7 script rewrites are mechanism changes the fork already covers.
- Upstream codemode, MCP, tool-search and durable are excluded (D-2, D-7), so their workspace packages, dependencies, build phases, tsconfig/vitest aliases and smoke checks stay out.
- The `openai` 6.26.0 hold had no failing check behind it and the adopted upstream OpenAI adapters target 7.19.0 (D-10).
- chord follows upstream 0.99.1 with exact pins (D-12, check:pinned-deps).

### Why an extension could not handle it

Workspace manifests, tsconfig and build/check scripts are repository build infrastructure, outside any runtime extension.

### Expected merge conflict zones

Every path listed above conflicts again where upstream edits the hunks named in its line; the fork-kept constructs named there are the anchors to preserve.

## 2026-09-29 - Drop unused declarations and published sourcemaps (senpi#2362)

### What changed

- `packages/coding-agent/package.json`: `glob`, `@opentelemetry/api` and `proxy-from-env` are no longer declared (no import anywhere in senpi or its shipped `.js`/`.d.ts`, and no peer requirement); `files` excludes `dist/**/*.map`. Locks regenerated with `bun run refresh-lock`.

### Why

- Smaller install and tarball with no behavior change; see `scripts/changes.md`.

### Why an extension could not handle it

- Package manifest and publish metadata.

### Expected merge conflict zones

- LOW: the `dependencies` block and `files` list in `packages/coding-agent/package.json`.

## 2026-09-29 - Publish the real dependency manifest (senpi#2360)

### What changed

- `packages/coding-agent/package.json`: no `bundleDependencies`/`bundledDependencies`; the `shrinkwrap` script is removed and `prepublishOnly` no longer runs it. Dropped the declarations that only mirrored `senpi-ai`/`senpi-agent-core`/`senpi-tui` dependencies while those were bundled and have no import in senpi's own shipped code: `openai`, `@aws-sdk/client-bedrock-runtime`, `@bufbuild/protobuf`, `@smithy/node-http-handler`, `@smithy/types`, `http-proxy-agent`, `https-proxy-agent`, `partial-json`, `get-east-asian-width`, `web-tree-sitter` (`@anthropic-ai/sdk` stays: shipped `.d.ts` files use its types). `publish-deps.lock.json` is deleted; `bun.lock`, `package-lock.json` and `install-lock/` regenerated with `bun run refresh-lock`.

### Why

- The published package now installs its dependencies from the registry like any other package; see `scripts/changes.md`.

### Why an extension could not handle it

- Package manifest and publish metadata.

### Expected merge conflict zones

- LOW: the `dependencies` block and `scripts` of `packages/coding-agent/package.json`.

## 2026-09-29 - claude-agent-sdk 0.3.284 (senpi#2321)

### What changed

- `packages/coding-agent/package.json`: `@anthropic-ai/claude-agent-sdk` 0.3.280 -> 0.3.284 (Claude Code 2.1.280 -> 2.1.284). `bun.lock`, `package-lock.json`, `install-lock/package-lock.json` and `publish-deps.lock.json` regenerated with `bun run refresh-lock`; the platform packages relocked with `scripts/generate-claude-agent-sdk-platform-lock.mjs`.
- `packages/coding-agent/docs/environment-variables.md`: `PI_CLAUDE_CODE_VERSION`. `docs/settings.md`: `promptPreset` lists `claude-sonnet-5-5`.
- `test/suite/regressions/2033-claude-code-version-currency.test.ts`: the currency invariant keeps reading the `claudeCodeVersion` declaration in `packages/ai/src/api/anthropic-messages.ts` (now the floor of the advertised version) and requires it to equal the installed SDK's `claudeCodeVersion`.

### Why

- Claude Code 2.1.284 is the first release whose binary knows `claude-sonnet-5-5`; the subscription lane runs the bundled binary.

### Why an extension could not handle it

- Dependency pin.

### Expected merge conflict zones

- LOW: the pin line and the lock files.

## 2026-09-26 - Run on Bun when installed and tell Node.js users once how to switch (senpi#2157)

### What changed

- `packages/coding-agent/vitest.config.ts`: the test env adds `PI_SKIP_RUNTIME_NOTICE: "1"` next to `PI_OFFLINE`.

### Why

- Vitest runs on Node.js, so every in-process interactive test would otherwise render the new one-time runtime notice and write its state file; notice tests unstub it explicitly.

### Why an extension could not handle it

- Test-runner configuration.

### Expected merge conflict zones

- LOW: the `env` object in `vitest.config.ts`.

# Local fork changes

## 2026-09-23 - claude-agent-sdk 0.3.280 (senpi#2033)

### What changed

- `packages/coding-agent/package.json`: `@anthropic-ai/claude-agent-sdk` 0.3.278 -> 0.3.280 (Claude Code 2.1.278 -> 2.1.280). `bun.lock`, `package-lock.json`, `install-lock/package-lock.json` and `publish-deps.lock.json` are regenerated with `bun run refresh-lock`, and the eight platform packages are relocked with `scripts/generate-claude-agent-sdk-platform-lock.mjs` (npm's lock-only pass dropped them).

### Why

- Claude Opus 5.5 needs Claude Code 2.1.280 or newer, and the bundled binary is what `claude-sdk-oauth` spawns unless a newer `claude` is on PATH.

### Why an extension could not handle it

- The published tarball's dependency closure is resolved by the package manager and the publish pipeline, never by the runtime extension system.

### Expected merge conflict zones

- The `@anthropic-ai/claude-agent-sdk` pin in `packages/coding-agent/package.json` and the lockfiles.

## 2026-09-22 - Grok 4.7 preset + xAI default (#1990)

### What changed

- `packages/coding-agent/src/core/model-resolver.ts`: `defaultModelPerProvider.xai` moves `grok-4.5` -> `grok-4.7` (port of upstream 1a584a7a56); nearest-tracker detail in `src/core/changes.md`.
- `packages/coding-agent/test/model-resolver.test.ts`: the xai-default assertion and the initial-selection fixture (`custom` xai model + `defaultModelId`) realign to `grok-4.7` — the provider-default branch resolves `defaultModelPerProvider.xai`, so a `grok-4.5` fixture fell through to first-available.

### Why

- The catalog gained `xai/grok-4.7`; the default tracks the current model.

### Why an extension could not handle it

- The provider default is core model-resolution state, not extension-visible.

### Expected merge conflict zones

- LOW: `model-resolver.ts` provider-default map on upstream syncs.


## 2026-09-22 - modelOverrides tests fail loudly when a fixture model is missing (senpi#1993)

### What changed

- `packages/coding-agent/test/model-registry.test.ts`: the three `modelOverrides` cases that used `anthropic/claude-opus-4` now inject `fixture/override-target` and `fixture/sibling-model` (same approach as `41c7e6cd58`) and call `requireModel` before any override assertion, so a missing id names that id instead of `expected undefined to be ...`.

### Why

- Catalog regeneration `9f11abadfb` dropped `claude-opus-4`. Optional chaining on the lookup then yielded `undefined`, so the assertions reported a missing override rather than a missing fixture. That silent miss went red on `main` and blocked unrelated PRs (#1991, #1992).

### Why an extension could not handle it

- These are package tests of `ModelRegistry` composition. No extension hook observes or repairs the fixture catalog.

### Expected merge conflict zones

- `packages/coding-agent/test/model-registry.test.ts`: the `modelOverrides (per-model customization)` describe, especially `supportsFinishReason`, `multiple model overrides on same provider`, and `model override combined with baseUrl override`.

## 2026-09-21 - Take es-module-lexer 3 (senpi#1895)

### What changed

- `packages/coding-agent/package.json`: `es-module-lexer` 2.1.0 -> 3.0.2, with `package-lock.json`, `bun.lock`, the coding-agent install-lock and `publish-deps.lock.json` regenerated the repository way.

### Why

- 3.x is the maintained line (Node 18+, SIMD scanning, eval-free string decoding so the Wasm builds run under `--disallow-code-generation-from-strings`, TypeScript type-only edge lexing). The importer adaptation lives in `src/core/extensions/changes.md`.

### Why an extension could not handle it

- Dependency pins are resolved by the package manager and the publish pipeline, never by the runtime extension system.

### Expected merge conflict zones

- LOW: the dependency version block.

## 2026-09-21 - Migrate the test runner to Vitest 5 (senpi#1895)

### What changed

- `packages/coding-agent/package.json`: Updated the test runner to Vitest 5.0.1.

### Why

- Run this workspace on the pinned Vitest 5 release.

### Why an extension could not handle it

- The package manager resolves development tools before extensions load.

### Expected merge conflict zones

- The development dependency pins in `packages/coding-agent/package.json`.

## 2026-09-21 - Refresh the CLI dependency pins (senpi#1895)

### What changed

- `packages/coding-agent/package.json`: `@anthropic-ai/sdk` 0.123.0 -> 0.127.0, `@anthropic-ai/claude-agent-sdk` 0.3.259 -> 0.3.278, `@aws-sdk/client-bedrock-runtime` 3.1127.0 -> 3.1136.0, `@bufbuild/protobuf` 2.14.0 -> 2.15.0, `@smithy/types` 4.17.2 -> 4.18.0, `zod` 4.4.3 -> 4.6.5, `typebox` 1.3.27 -> 1.3.34, `ignore` 7.0.8 -> 7.0.9, `linkedom` 0.18.12 -> 0.18.13, `marked` 18.0.11 -> 18.0.13, `picomatch` 4.0.5 -> 4.0.7, `yaml` 2.9.0 -> 2.9.1, `get-east-asian-width` 1.6.0 -> 1.7.0 and `@types/node` 26.2.0 -> 26.6.2.

### Why

- These are the fork's exact runtime pins for the published CLI, refreshed to the newest release in the same minor that satisfies `min-release-age=2`. The eight `@anthropic-ai/claude-agent-sdk` platform packages are relocked with it, so `scripts/generate-claude-agent-sdk-platform-lock.mjs --check` still passes.

### Why an extension could not handle it

- The published tarball's dependency closure is resolved by the package manager and the publish pipeline, never by the runtime extension system.

### Expected merge conflict zones

- LOW: the dependency version block, on every upstream release bump.

## 2026-09-20 - Boot the senpi command from the bundled entry (senpi#1868)

### What changed

- `packages/coding-agent/package.json`: `bin.senpi` now resolves to `dist/bundle/cli.js`, the same pre-linked tree `bin.pi` already resolved to. The unbundled `dist/` tree is still built and still published.
- `packages/coding-agent/test/package-distribution.test.ts`: states the contract for every declared executable rather than one assertion per name, and updates the `bin.senpi` pin that held the old target.
- `scripts/qa/fork-preservation-check.mjs`: the published-identity check expects the new target, so the fork's own bin stays pinned against an upstream merge.

### Why

- The bundle landed with `bin.pi` pointed at it; `senpi`, the name this fork installs and the one its users type, kept evaluating the module graph the bundle exists to replace. Measured on the installed package with a PTY harness whose ready mark is the editor echoing a typed probe: ready 6298 +/- 1192 ms on the unbundled entry against 1151 +/- 422 ms on the bundled one, with `processStart->main` 5284 +/- 1023 ms against 289 +/- 103 ms (n=10 interleaved per arm, every run exit code 0).
- The two entries are interchangeable at the surface: `--version` matches and `--help` is byte-identical under both Node and Bun, and the bundled entry carries the same launcher work (Bun re-exec, startup compile cache, self-update bootstrap).

### Why an extension could not handle it

- Which file a declared executable resolves to is decided by the package manifest at install time, before any runtime or extension host exists.

### Expected merge conflict zones

- LOW: the `bin` block in `packages/coding-agent/package.json` if upstream renames or adds an executable; the executable assertions in `test/package-distribution.test.ts`; the identity block in `scripts/qa/fork-preservation-check.mjs`, which is fork-only.

## 2026-09-18 - One reusable live-QA run for the in-process daemon, on real compiled binaries (#1782)

### What changed

- `packages/coding-agent/scripts/qa-rpc-socket/inprocess-daemon-qa.mjs` (new): the whole shared-daemon matrix as ONE runnable driver, printing one JSON line per step with a synchronous `writeFileSync(1, ...)` so a step that hangs has still printed everything before it. The cells, in order: two compiled generations whose `SENPI_BUILD_EPOCH` differ; `pi host ensure --json --launch-spec` into a throwaway agent directory; two `kind: "worker"` sessions with different `context`, each probed through its OWN extension instance (`probe.identity`); `list_sessions` with and without `include_workers`; fifty sessions with the daemon's thread count before and after; a retained session dropped at the socket and reopened (`attached: true`); two hundred `bash true` calls followed by the host's own `status --json` Z-count after a settle; and a generation handoff driven by the newer binary while a client is still connected - old connection still answering, session paths equal, transcripts monotonic, one socket inode change, and an ensure from the OLDER binary afterwards answering `reuse`. The LAST line is always the cleanup receipt (hosts stopped, hosts still alive, `pgrep -f rpc-host-fixture.mjs`, anything still naming the sandbox, sandbox removed), and a surviving host makes the run exit non-zero.
- `packages/coding-agent/scripts/qa-rpc-socket/lib/compiled-generations.mjs` (new): the two binaries. `bun build --compile --define SENPI_BUILD_EPOCH=... --define SENPI_BUILD_SHA7=...` twice over the built bundle, one day apart, plus the `package.json` and `theme/*.json` a standalone resolves beside itself and the darwin ad-hoc re-sign - the same staging `scripts/build-binaries.sh` performs. `--older`/`--newer` accept two prebuilt binaries instead.
- `packages/coding-agent/scripts/qa-rpc-socket/lib/daemon-sandbox.mjs` (new): the throwaway world one daemon is driven in - a real (symlink-resolved) short root so `<socket>.next-<generation>` fits `sun_path` and the host's own reported session paths compare equal, the launch spec with its probe extension, and the `pi host ...` spawn that answers one JSON line with an explicitly built environment.
- `packages/coding-agent/scripts/qa-rpc-socket/lib/daemon-sessions.mjs` (new): the session vocabulary those cells drive over real socket connections - open (and an admission result that does not throw, so a cap stays a measurement), the per-session extension probe, `list_sessions`, one real turn awaited on the host's `agent_idle`, and the detach observation a retained session is re-opened after.

### Why

- The matrix had been run ad hoc, so its numbers could not be re-measured: a later change to the daemon would have needed the same hours of hand-driving to know whether context isolation, worker visibility, retention, child reaping or the handoff still held. It is now one command against two binaries a release would ship.
- It runs on COMPILED binaries because the surfaces it measures only exist there: a standalone re-enters itself through `--internal-rpc-host-supervisor` rather than a script path, and the build epoch a generation handoff is decided on is a compile-time define that a source run does not carry.
- The receipt is part of the contract rather than a convenience. A shared host outlives the client that started it, so a QA run that fails in the middle leaves a daemon serving a deleted sandbox; this driver stops every host it started, escalates to `SIGKILL` for one that will not stop, and reports what is left running.

### Why an extension could not handle it

- The subject is the engine's process lifecycle - which binary owns the socket, which generation serves it, which processes survive a run. None of it is reachable from inside an extension, which by then is already loaded into the very host under test.

### Expected merge conflict zones

- LOW: four new files under `packages/coding-agent/scripts/qa-rpc-socket/`. Nothing existing is edited; a conflict is possible only if upstream adds a file at one of those paths.

## 2026-09-17 - Build the bundled CLI the package declares as bin.pi, and skip completed scan migrations (senpi#1781)

### What changed

- `packages/coding-agent/package.json`: adds `build:bundle` (`node ../../scripts/build-coding-agent-bundle.mjs`) and chains it as the last step of `build`, so `dist/bundle/` is produced by every build of this package - root `bun run build:bun`, root `npm run build` (the release/publish path), `build:binary`, and this package's `prepublishOnly`. `build:unbundled` stays the bundle-free fast path.
- `packages/coding-agent/test/package-distribution.test.ts`: pins that contract - `build:bundle` invokes the bundler script, `build` chains it, and `files` still ships `dist`.
- `packages/coding-agent/src/migrations-state.ts` (new) plus `packages/coding-agent/src/migrations.ts`: a per-agent-directory `migrations-state.json` (schema version 1, fail-open read, atomic tmp+rename write) records the completed directory-scan migrations so later boots skip them.

### Why

- `bin.pi` points at `dist/bundle/cli.js` and nothing in the release build produced that tree: the bundler ran only inside `scripts/node-bundle-smoke.test.ts`, so a published tarball carried a `pi` bin with no target. `prepublishOnly` starts with `clean`, so producing the bundle anywhere other than this package's own `build` script would let a publish wipe it.
- A profiled boot spent `runMigrations` on `migrateSessionsFromAgentRoot` (`readdirSync`) and `migrateLegacySenpiDirs` every start, including boots where those one-time layouts were already gone.

### Why an extension could not handle it

- Which files a build emits and a tarball packs is decided before any runtime exists, and `runMigrations` runs in `main.ts` before the extension host exists.

### Expected merge conflict zones

- LOW: the `scripts.build` string in `packages/coding-agent/package.json`; the body of `runMigrations`; `test/package-distribution.test.ts` if the bin layout changes upstream.

## 2026-09-16 - Declare the grammar runtime the bundled agent needs (senpi#1685)

### What changed

- `packages/coding-agent/package.json`: declares the pinned `web-tree-sitter` dependency at the same exact version `packages/agent/package.json` requires.

### Why

- The agent workspace is bundled into the published package, so every external dependency it needs at runtime has to be declared here too, or an npm install resolves the bundled copy against nothing. The structural read's grammar engine loads that runtime on the first JavaScript read; without the declared edge the published CLI would silently fall back to the heuristic scan. `packages/coding-agent/test/workspace-dependencies.test.ts` is the policy that requires it.

### Why an extension could not handle it

- Published dependency edges are resolved at install time, before any extension exists.

### Expected merge conflict zones

- LOW: the `dependencies` block in `packages/coding-agent/package.json`.

## 2026-09-16 - Transient kernelTools on ExtensionContext (#1647)

### What changed

- packages/coding-agent/src/index.ts exports kernelToolsStorage and ExtensionKernelTools.
- packages/coding-agent/src/core/extensions/types.ts adds optional ExtensionContext.kernelTools.
- packages/coding-agent/src/core/extensions/runner.ts createContext reads the AsyncLocalStorage binder.
- packages/coding-agent/src/core/extensions/kernel-tools-context.ts holds that binder.

### Why

- In-process task children need the parent kernel-tool capability on the host-tool execution context.

### Why an extension could not handle it

- ExtensionContext and the runner createContext path are owned by coding-agent.

### Expected merge conflict zones

- LOW: `src/core/extensions/types.ts` optional field after `steeringSignal`; `src/core/extensions/runner.ts` createContext getters.

## 2026-09-14 - Align Cursor grep frames with the engine contract (#1678)

### What changed

- Cursor `pi_grep` frames now forward only the supported grep schema fields and debug-log unknown flags.
- The built-in tools documentation describes the grep text grammar, footer, `details` v1, engines, and environment overrides.
- `GrepOperations` is documented as deprecated and removed from `GrepToolOptions`.

### Why

- Cursor calls must validate against the rebuilt engine-backed grep schema while preserving the existing protocol types.

## 2026-09-14 - Document eval-only grep and declared exposure (#1678)

### What changed

- `packages/coding-agent/docs/settings.md` adds grep to the eval-only tools, its `tool.grep` example, declarative exposure, schema discovery, direct-call hints and no-eval fallback.
- `packages/coding-agent/docs/windows.md` documents the same shell and grep policy on Windows.
- `packages/coding-agent/docs/extensions.md` documents all three ToolDefinition exposure values, including `"eval"` and SDK override precedence.
- `packages/coding-agent/CHANGELOG.md` records restored default grep and `exposure: "eval"` under Unreleased.

### Why

- These settings, platform, extension and release surfaces must describe the restored grep catalog and the declared eval-only policy rather than a fixed four-tool policy.

### Why an extension could not handle it

- The shipped documentation and release notes are static package assets; extension registration cannot update them.

### Expected merge conflict zones

- The Eval-only tools section in `packages/coding-agent/docs/settings.md`, shell guidance in `packages/coding-agent/docs/windows.md`, Declarative Fields in `packages/coding-agent/docs/extensions.md`, and Unreleased entries in `packages/coding-agent/CHANGELOG.md`.

## 2026-09-14 - Parse native extension import expressions

### What changed

- `packages/coding-agent/package.json` promotes the already-locked `es-module-lexer` 2.1.0 to an exact runtime dependency. Generated root, publish and installer locks reflect that edge; jiti remains a Node runtime dependency.

### Why

- `packages/coding-agent/package.json` supplies a small synchronous import lexer for the Bun-only transformer. Computed imports must be redirected structurally, including nested expressions and import attributes, without embedding jiti or a full JavaScript compiler.

### Why an extension could not handle it

- `packages/coding-agent/package.json` declares the host importer's dependencies before extension source is loaded.

### Expected merge conflict zones

- The runtime dependency list in `packages/coding-agent/package.json`; regenerate locks rather than hand-merging them.

## 2026-09-13 - Retire the heavyweight webfetch DOM dependency

### What changed

- `packages/coding-agent/package.json` replaces jsdom and its types with exact-pinned linkedom 0.18.12, removes the XHR worker compile entry, and stops copying css-tree, mdn-data, and source-map-js sidecars. Imagegen and documentation assets remain shipped.

### Why

- `packages/coding-agent/package.json` no longer needs browser emulation or CSS dictionaries for inert HTML conversion (Refs #1656).

### Why an extension could not handle it

- `packages/coding-agent/package.json` controls installed dependencies and compiled entries before extensions execute.

### Expected merge conflict zones

- Dependency pins, `build:binary`, and `copy-binary-assets` in `packages/coding-agent/package.json`.

## 2026-09-13 - Align standalone compile entries and splitting

### What changed

- `packages/coding-agent/package.json` adds `--splitting` and the missing RPC session-worker entry to `build:binary`, keeping the existing minify, keep-names and autoload flags. The RPC documentation describes splitting support without changing the build-time worker-entry define.

### Why

- `packages/coding-agent/package.json` must embed the same four entries as the release script, sharing the duplicated graph while retaining multi-session workers (Refs #1656).

### Why an extension could not handle it

- `packages/coding-agent/package.json` supplies compiler argv before any extension can load.

### Expected merge conflict zones

- The `build:binary` script in `packages/coding-agent/package.json`.

## 2026-09-13 - Public Bun runtime registration entry

### What changed

- `packages/coding-agent/package.json` exports `./bun-runtime` with JavaScript and declaration entries under `dist/bun/runtime-modules`.

### Why

- Compiled consumers must register static provider implementations once per isolate using a published, opt-in entry; ordinary Node and browser roots stay unchanged.

### Why an extension could not handle it

- `packages/coding-agent/package.json` defines the package-resolution boundary before extension loading.

### Expected merge conflict zones

- `packages/coding-agent/package.json` exports block; binary build scripts are deliberately unchanged.

## 2026-09-12 - Pin the chord dependency to upstream's published version

### What changed

- packages/coding-agent/package.json: `@earendil-works/chord` is pinned to the exact upstream `0.85.1` it resolves to, instead of a fork CalVer range.

### Why

- chord is bundled into the senpi tarball but kept on upstream's own release identity (issue #1632): the fork does not publish it, so a CalVer range was unresolvable on the registry and broke `bun add @code-yeongyu/senpi`. Pinning the exact published `0.85.1` keeps the declared edge resolvable while the bundled copy shadows it at runtime.

### Why an extension could not handle it

- packages/coding-agent/package.json is static manifest data consumed by the package manager and the release/publish pipeline, never reachable from the runtime extension system.

### Expected merge conflict zones

- The `@earendil-works/chord` dependency range in packages/coding-agent/package.json.

## 2026-09-11 - Make file reload detection independent of mtime granularity

### What changed

- `src/utils/paths.ts` adds a SHA-256 file-content revision helper.
- `src/core/auth-storage.ts` uses content revisions for shared auth reload coalescing.
- The Cursor CLI OAuth and Claude SDK OAuth settings caches use content revisions instead of `mtimeMs:size`.
- The package changelog records the runtime fix.

### Why

- Two rapid rewrites can share an mtime on Linux, causing auth readers or cached provider settings to retain stale data. Content revisions preserve the cache optimization while making change detection deterministic.

### Why this lives in the fork

- These are Senpi's auth and provider settings runtime paths and their fork-specific reload behavior.

### Expected merge conflict zones

- MEDIUM: `src/utils/paths.ts`, `src/core/auth-storage.ts`, and the two provider settings loaders.

## 2026-09-10 - Use native TypeScript builds for omob performance

### What changed

- packages/coding-agent/package.json: build uses tsgo for the emitted workspace build.

### Why

- The native compiler reduces omob build time without changing runtime JavaScript.

### Why this lives in the fork

- The package build manifest owns the compiler used by the fork's release pipeline.

### Expected merge conflict zones

- The `build` script in packages/coding-agent/package.json.

## 2026-09-04 - Restore the @anthropic-ai/sdk 0.123.0 pin the R4b merge dropped

### What changed

- `packages/coding-agent/package.json`: `@anthropic-ai/sdk` 0.120.0 -> 0.123.0, restoring the declaration the 2026-09-03 upstream sync carried before the R4b re-integration reverted it; `09e23825a` resyncs the root lockfile and the generated publish/install locks to the restored pin.

### Why

- The synced lockfiles and the `.npmrc` `min-release-age-exclude[]=@anthropic-ai/sdk` entry assume 0.123.0, so the reverted manifest left `npm ci` resolving a manifest/lockfile mismatch.

### Why an extension could not handle it

- Dependency resolution happens from the package manifest during install, before any runtime or extension code loads.

### Expected merge conflict zones

- LOW: the `@anthropic-ai/sdk` line in `packages/coding-agent/package.json` and the generated `publish-deps.lock.json` / `install-lock` entries.

## 2026-09-03 - Bump @anthropic-ai/claude-agent-sdk to 0.3.259

### What changed

- `packages/coding-agent/package.json`: `@anthropic-ai/claude-agent-sdk` 0.3.241 -> 0.3.259. Regenerated the coding-agent publish dependency closure, install lock, Claude Agent SDK platform lock, and root lockfiles from the refreshed pin.
- `bun.lock`: besides the SDK entries, `bun install` also catches the workspace package versions up from `2026.9.2-4` to `2026.9.3`. The release commit `240fff144` bumped every workspace `package.json` and the npm locks but never regenerated `bun.lock`, so the tracked Bun lockfile was already stale on main; this PR records the state `bun install` produces from the current manifests and adds no dependency beyond the SDK's own optional platform packages.

### Why

- SDK 0.3.241 bundles Claude Code 2.1.241, which the API rejects for `claude-fable-5-1` (`version 2.1.251 or newer is required`). 0.3.259 bundles Claude Code 2.1.259 and satisfies that floor.

### Why an extension could not handle it

- The bundled Claude Code binary is selected by the package pin and install graph before any extension loads. `CLAUDE_CODE_EXECUTABLE` is only a session-local workaround.

### Expected merge conflict zones

- HIGH: `packages/coding-agent/package.json` and the generated publish/install/platform locks.

## 2026-09-02 - RPC host lifecycle teardown treats a timed-out probe as unknown, not alive

- `test/rpc-host-lifecycle.test.ts` decides Windows process liveness with the production `processIsLive(pid)` (`kill(pid, 0)`) instead of trusting the PowerShell CIM probe's `timedOut` flag. A loaded `windows-latest` runner could time the 10s CIM probe out for a supervisor that had genuinely idle-exited; `terminateSupervisor()` then rethrew the `Stop-Process` failure (`starts a fresh host transparently on the next ensure after an idle exit`), and `waitForHostExit()` spun to its deadline and threw `did not exit within Nms`. A timed-out probe means the state is unknown, so it is re-decided by `kill(pid, 0)` (`ESRCH` -> gone, `EPERM` -> alive); a process that is really still alive still rethrows / still keeps waiting.

## 2026-09-01 - Acknowledge RPC abort before quiesce

- The RPC `abort` command now acknowledges immediately after dispatching the abort signal, while observing quiesce failures through the existing `rpc_error` event path.

- `abort_bash` and `abort_retry` remain unchanged because they synchronously dispatch their abort actions and do not await session quiescence.


## 2026-08-30 - Make interactive-host entry-parity tests rules-hermetic

- The spawned RPC host in `test/interactive-host-runtime.test.ts` now sets `PI_RULES_DISABLED=1`, so the rules extension's asynchronous `pi-rules.scan` custom entry can no longer race the host-vs-local entry parity assertions (flaky `transports setup mutations to the authoritative host before rebind` on CI shard 1/3).
- The tree-navigation regression now asserts navigation through its real contract: `SessionManager.branch()` is a memory-only leaf-pointer move, so the test proves the host applied it by checking that the next host append (`session_info`) lands as a root entry. The old persisted-leaf-changed assertion only ever passed when the rules extension's async scan entry happened to append after the branch, which was the flake.

## 2026-08-29 - GLM-5.3 default and prompt preset

- Use GLM-5.3 as the Z.AI global and China default, with the matching built-in prompt preset from current main.

## Cursor CLI OAuth tool-frame suppression boundary (2026-08-29)

- Suppress Cursor CLI tool protocol frames without creating assistant text, while still closing the preceding text segment and resetting cumulative-snapshot tracking so post-tool prose is not lost.
## Credential rotation and fallback parity fixes (2026-08-28)

- Preserve dotted bare model IDs in fallback tombstone matching, admit policy-only credential slots, avoid consuming half-open leases during runtime preflight, and isolate service-created credential pool state under the requested agent directory.


## Shared RPC attachment lifecycle (2026-08-28)

- Socket RPC dispatch remains re-entrant so extension UI responses can resolve in-flight commands.
- Shared-path session attachments retain one runtime binding and only emit terminal closure on the final attachment.
- Per-connection attachment ownership now preserves duplicate-open counts and waits for in-flight opens before disconnect cleanup.
- The exported open-session response and protocol table expose `attached`, and synchronous prompt transport failures report failed preflight.


## Bun-compiled runtime assets (2026-08-27)

### What changed

- Bun-compiled coding-agent binaries now embed the imagegen bundled skill through the builtin's file-asset import; Node distributions continue to use the copied `dist` asset.

### Why

- Copying the skill into `dist` does not add it to Bun's compile graph, so compiled binaries lost the skill while emitting a missing-skill diagnostic.

### Why an extension could not handle it

- The compiled asset graph and builtin resource path are established by the package build and extension implementation before an extension can provide resources.

### Expected merge conflict zones

- LOW: `packages/coding-agent/src/core/extensions/builtin/imagegen/index.ts` and its asset declaration.


## @anthropic-ai/sdk peer alignment (2026-08-26)

### What changed

- `packages/coding-agent/package.json` bumps `@anthropic-ai/sdk` `0.91.1` -> `0.120.0` so the pin satisfies the `@anthropic-ai/claude-agent-sdk@0.3.241` peer range (`>=0.93.0`).

### Why

- Eliminates the install-time `incorrect peer dependency` warning users reported; audited additive-only API surface changes.

### Why this lives in the fork

- The exact-version pin set is fork-owned dependency policy.

### Expected merge conflict zones

- LOW: `packages/coding-agent/package.json` dependency pins during upstream syncs.

## Package identity re-diverges from upstream dcd4619 (2026-08-25)

### What changed

- `packages/coding-agent/package.json` keeps the senpi identity: `@code-yeongyu/senpi`, calver
  `2026.8.24`, `.senpi` configDir, the `senpi` bin alongside `pi`, and the fork rpc-entry export path.
- `packages/coding-agent/install-lock/package.json` keeps `@code-yeongyu/senpi-install`, the senpi
  dependency pin, `rimraf` 6.1.3, and `@hono/node-server`.

### Why

These are fork-owned product surfaces (senpi branding, provider wire behavior, fork runtime features) that upstream does not carry; the sync must re-assert them on top of upstream's tree.

### Why this lives in the fork

The divergence lives in core wiring, package identity, or build plumbing that executes before any extension loads, so no extension hook can express it.

### Expected merge conflict zones

- Name/version/bin/exports blocks of both manifests on every upstream release.

## Release dependency refresh and lock regeneration (2026-08-24)

### What changed

- `packages/coding-agent/package.json`: `@anthropic-ai/claude-agent-sdk` 0.3.238 -> 0.3.241, `@aws-sdk/client-bedrock-runtime` 3.1115.0 -> 3.1116.0, and `typebox` 1.3.16 -> 1.3.18.
- The coding-agent publish dependency closure, install lock, and Claude Agent SDK platform lock were regenerated from the refreshed exact pins.

### Why

- These are the compatible dependency updates selected for the 2026.8.24 release. The generated locks are part of the published package contract and must match the manifest exactly.
- The Discord-reported Bun 1.4 redirect cleanup failure is already fixed in the same release line by feature-detecting `body.dump()` and falling back to argument-free stream destruction.

### Why an extension could not handle it

- Package resolution and the redirect response-body cleanup helper both execute below the extension interception surface.

### Expected merge conflict zones

- HIGH: `package.json` and the generated publish/install/platform locks.
- LOW: the redirect response-body compatibility helper and its regression test.

## 2026-08-25 — Attach compatible shared RPC hosts

`ensureHost` now attaches to any compatible RPC socket, including a host started by another client surface, while retaining typed refusal for incompatible unmanaged owners. Hosts senpi starts continue to use canonical `host.pid` and `settings.json` state; attached hosts are not lifecycle-managed.

## models.json schema accepts the video input modality (2026-08-23)

### What changed

- `packages/coding-agent/src/core/model-config-schema.ts`: the `input` unions of `ModelDefinitionSchema` and `ModelOverrideSchema` now accept `video` in addition to `text` and `image`.
- `packages/coding-agent/test/suite/regressions/0002-models-json-video-input.test.ts`: failing-first regression covering `models[]` acceptance, `modelOverrides` acceptance, and continued `audio` rejection (`audio` exists nowhere in the runtime type).
- `packages/coding-agent/CHANGELOG.md`: [Unreleased] entry referencing PR #1087.

### Why

- The fork types `Model.input` as `("text" | "image" | "video")[]` (`packages/ai/src/model.ts`) and ships builtin `kimi-coding` k3 declaring `["text","image","video"]`, but the user-facing models.json schema was never extended when video support landed. Any user provider declaring video failed validation, and `ModelConfig.loadSync` rejects the entire file on any schema error — unregistering every user-defined provider and surfacing only a misleading fallback-chain "roles are unsupported" warning downstream. Upstream pi-mono is consistently `text|image` in both the type and the schema, so this gap is fork-introduced; this change closes it on the schema side only. The all-or-nothing rejection semantics and the fallback-warning wording are deliberately untouched (separate design concerns).

### Why an extension could not handle it

- The schema is the load-time gate for every user provider; extensions run after `ModelConfig` has already accepted or rejected the file.

### Expected merge conflict zones

- LOW: two single-line unions in `model-config-schema.ts`; upstream has not touched this schema since the fork split it from `model-config.ts`.

## Coding-agent dependency refresh and generated install-lock update (2026-08-20)

### What changed

- `packages/coding-agent/package.json`: `@anthropic-ai/claude-agent-sdk` 0.3.220 -> 0.3.238, `@aws-sdk/client-bedrock-runtime` 3.1112.0 -> 3.1115.0, `@smithy/node-http-handler` 4.11.2 -> 4.11.3, `grok-mermaid` 0.2.2 -> 0.2.3, `highlight.js` 11.11.1 -> 11.12.0, `marked` 18.0.7 -> 18.0.10, `minimatch` 10.2.5 -> 10.2.6, `undici` 8.9.0 -> 8.10.0, `ws` 8.21.1 -> 8.21.3, `typebox` 1.3.8 -> 1.3.16, and `jsdom` 29.1.1 -> 30.0.1 with `@types/jsdom` 28.0.3 -> 30.0.0; the overrides block follows the root on `@hono/node-server` 2.1.1 and `rimraf` 6.1.3. Removed the unused `@mistralai/mistralai` dependency and the unused `@types/ms` devDependency. `@anthropic-ai/sdk` stays at 0.91.1, and `openai` stays at 6.26.0 and `signal-exit` at 3.0.7 as deliberate pins.
- `packages/coding-agent/install-lock/package.json` and `packages/coding-agent/install-lock/package-lock.json`: regenerated from the refreshed root lock.
- `packages/coding-agent/publish-deps.lock.json`: regenerated shrinkwrap for the same tree.
- `packages/coding-agent/test/mermaid.test.ts`: the two tests covering the partial-render warning path now use input that still warns under grok-mermaid 0.2.3, which learned to render the `:::className` node syntax the old fixtures relied on failing.
- `packages/coding-agent/test/suite/anthropic-subscription-naming.test.ts`: asserts the upstream package name without pinning its version, since the naming boundary is the subject of the test.

### Why

- jsdom 30 ships no bundled types, so `@types/jsdom` stays and moves in lockstep; the bun-compile asset patch in `scripts/prepare-bun-compile-assets.mjs` still matches both jsdom internals it rewrites, and the `build:binary` `xhr-sync-worker.js` entry still resolves. `@mistralai/mistralai` and `@types/ms` had zero source references here, and the remaining import-less dependencies stay declared because pi-ai and pi-tui are bundled into this package and their runtime dependencies must resolve from it. The two test edits track real upstream behavior changes rather than relaxing an assertion: both still exercise the same production branches.

### Why an extension could not handle it

- The dependency set, the generated install-lock, and the published shrinkwrap are resolved by npm and by repository tooling before the extension runtime loads, and the bundled-dependency contract is a packaging property of this package.

### Expected merge conflict zones

- HIGH: the `dependencies` block in `packages/coding-agent/package.json` and the two generated lock artifacts, which upstream regenerates on every release.
- LOW: the two test fixtures, which only move when the corresponding upstream package changes behavior.

## Repository-wide changes.md audit backfill for package manifests and configs (2026-08-17)

### What changed

- Backfill from the repository-wide changes.md audit (pin 914cf147, tag v0.84.2): records the package-root manifest and config deltas. Runtime deltas under `src/` are tracked by their nearest nested changes.md files, and the TypeScript toolchain migration rationale is in the 2026-08-02 entry.
- `packages/coding-agent/package.json`: fork identity - renamed to `@code-yeongyu/senpi` with `private: true`, CalVer versioning, `piConfig` name `senpi` with config dir `.senpi`, the `senpi` bin, the fork repository URL, and Node `>=24`. Build scripts run `tsc` (TypeScript 7.0.2) and emit `dist/senpi`; `build:binary` builds the `../pty` workspace first, runs `prepare-bun-compile-assets.mjs`, and compiles with Bun `--compile-autoload-package-json --minify --keep-names` plus the embedded jsdom worker. Asset staging copies css-tree, mdn-data, and source-map-js into `dist/node_modules`, stages the codemode sidecar, TUI native prebuilds, PTY natives, and the imagegen skill, and adds the `qa:app-server` runner. Dependencies are the exact-pinned fork runtime set (Claude/Anthropic/Bedrock/Mistral/OpenAI SDKs, MCP, jsdom, marked, turndown, readability, proxy agents, OpenTelemetry, zod, and more) plus the five-workspace `bundledDependencies` list, the `@hono/node-server` override, and `npm-shrinkwrap.json` removed from `files`.
- `packages/coding-agent/install-lock/package.json`: renamed to `@code-yeongyu/senpi-install`, versioned in CalVer, depends on the matching `@code-yeongyu/senpi` version, adds the `@hono/node-server` override, and requires Node `>=24`.
- `packages/coding-agent/tsconfig.build.json`: added `@earendil-works/pi-pty` and `pi-pty/*` path mappings to the PTY workspace's `dist` declarations, and excluded `src/modes/app-server/protocol/generated/**` so the vendored Codex protocol types stay out of the build program and dist output.
- `packages/coding-agent/tsconfig.examples.json`: examples resolve the SDK through the fork identity - the `@earendil-works/pi-coding-agent` and `/hooks` aliases were replaced by `@code-yeongyu/senpi` pointing at `./src/index.ts`.
- `packages/coding-agent/vitest.config.ts`: a global `./test/setup.ts` setup file quarantines `SENPI_CODING_AGENT_DIR` (and clears `PI_RULES_*` variables) so suites never write faux-provider session JSONLs into the developer's real agent directory; when `CI` or `GITHUB_ACTIONS` is set, the forks pool is capped at two workers with a 20-second teardown so subprocess-heavy MCP, PTY, and app-server suites do not oversubscribe 4-vCPU runners or hang pool shutdown (measured 1364s single-fork, dominated by per-file import cost); resolve aliases map `@earendil-works/pi-ai/node/provider-scope` and `@earendil-works/pi-pty` to the sibling workspace sources.

### Why

- These are the package-root halves of fork changes whose runtime halves are recorded under `src/`. Without this record, a naive upstream merge would restore the upstream package identity, `tsgo` scripts, caret-pinned upstream workspace ranges, an untyped CI vitest pool, and example aliases that no longer resolve.
- The vitest setup and pool cap encode two measured failures: leaked session writes permanently polluting real transcript directories, and unreaped subprocess children hanging the whole test step on constrained runners.

### Why an extension could not handle it

- Package manifests, TypeScript project configurations, and the Vitest harness are build and test infrastructure loaded before the coding-agent runtime or any extension exists.

### Expected merge conflict zones

- HIGH: `packages/coding-agent/package.json` scripts, dependencies, and bundling whenever upstream re-versions or reshapes packaging.
- MEDIUM: `packages/coding-agent/vitest.config.ts` pool, setup, and alias sections, and `packages/coding-agent/tsconfig.build.json` path and exclude lists.
- LOW: `packages/coding-agent/tsconfig.examples.json` alias map and `packages/coding-agent/install-lock/package.json` identity and engines lines.

## 2026-08-17 — Dollar invocation and RPC contract regression suites ([PR #909](https://github.com/code-yeongyu/senpi/pull/909))

### What changed

- Added focused RPC suites for ordered `commands_changed` snapshots, actual post-interception
  `command_invocation` events, bounded prompt/steer/follow-up text, and `skill_invocation`
  delivery without MCP inventory drift.
- Added classic and multi-session malformed-command regressions plus JSONL record-cap,
  discard-through-LF resynchronization, and worst-case escaped-message coverage.
- Expanded the #308 skill-composition suite to cover dollar/slash ordering, unknown and
  duplicate tokens, ordinary dollar text, indentation preservation, token-discovery bounds,
  the five-skill expansion cap, and queued steering/follow-up behavior.
- Added TUI autocomplete/editor regressions for mixed dollar candidates and real trigger input.

### Why this lives in the fork

Senpi owns the dollar composer syntax, typed JSONL event contract, and OmO Desktop compatibility
surface. Upstream does not expose these exact candidate or invocation events, so a naive merge
would otherwise drop the only regression coverage for the fork contract.

### Expected merge-conflict zones

- `test/rpc-command-invocation.test.ts`, `test/rpc-commands-changed.test.ts`,
  `test/rpc-input-validation.test.ts`, `test/rpc-jsonl.test.ts`, `test/rpc-multi-session-input.test.ts`,
  `test/rpc-loaded-surfaces.test.ts`, and `test/suite/regressions/5868-rpc-unknown-command-id.test.ts`
  resolve to `ours`; port upstream additions into the retained suites.
- `test/suite/regressions/308-skill-composition.test.ts` resolves case by case while preserving
  every dollar/slash, indentation, cap, and queueing assertion.
- TUI dollar autocomplete tests resolve to `ours` unless upstream adds equivalent `$` behavior.

## 2026-08-16 — Dual JSONC/JSON settings coverage

### What changed

- Added deterministic settings-manager coverage for JSONC comments/trailing commas, JSONC-over-JSON precedence, JSON-only compatibility, write-target preservation, and reload reselection.
- Added real connection-handler coverage for the `settings_source_selected` RPC record, focused interactive notice coverage, and config-reload coverage for valid JSONC edits.

### Why this lives in the fork

- The fork owns the source-selection event and interactive/config-reload integration around the upstream-derived settings manager.

### Why an extension could not do this

- The tests pin pre-extension settings parsing, persistence, host event delivery, and built-in reload behavior.

### Expected merge-conflict zones

- `test/settings-manager.test.ts`, `test/suite/harness.ts`, and `test/suite/config-reload-extension.test.ts`; the two focused source-event tests are additive files.

## 2026-08-14 — RPC stream regression suites for multi-session compaction

### What changed

- `test/rpc-multi-session-events.test.ts` gained the coverage for the multi-session
  event writer's per-session compaction and single-flight drain: a 1000-update
  stalled-writer load case that asserts no assistant transition is lost and the
  retained bytes stay far below the sum of the cumulative records, latest-wins
  coalescing keyed by `toolCallId` in occurrence order, barrier isolation, and
  the seal/late-enqueue contract.
- `test/rpc-event-coalescing.test.ts` gained two characterization pins for the
  CLASSIC single-session path: every delta survives same-tick batching into one
  raw write, and immediate barriers keep event/UI-request/response ordering.
  Both were proven to bite under their own targeted mutation.
- The behavior these suites cover is described in `src/modes/rpc/changes.md`
  (2026-08-14 entry); this entry exists so the package-level log records the
  test surface that guards it.

### Why this lives in the fork

The compaction and single-flight drain are fork-specific: upstream writes every
record straight through, so these suites have no upstream counterpart and would
be dropped by a naive merge resolution.

### Expected merge-conflict zones

`test/rpc-multi-session-events.test.ts` and `test/rpc-event-coalescing.test.ts`
resolve to `ours`. If upstream adds cases to either file, port them INTO these
suites rather than replacing them - deleting the compaction or classic-pin cases
silently removes the only guard against reintroducing the O(n^2) wire
amplification or dropping classic per-event backpressure.

## 2026-08-12 — Distinguish external-editor launch failures

### What changed

- Prompt editing now reports `launch-failed` when the configured external
  editor process never starts, instead of returning the same `failed` status
  used when an editor actually launches and exits nonzero or by signal.
- Added a deterministic regression that invokes the real prompt-editor code
  with a guaranteed-missing executable and proves the operating system's
  process-launch failure remains distinct from an editor exit.
- Added a bounded stress harness that runs the prompt/file external-editor
  suites 25 times sequentially and four times concurrently, while asserting
  every child exit and exact before/after temporary-directory residue.

### Why this lives in the fork

- Senpi's interactive composer owns the external-editor handoff and its
  temporary prompt file. The return status determines whether callers may
  assume the editor ran and could have produced side effects.
- Full-suite subprocess pressure can make `spawn()` fail before launch. Folding
  that condition into a normal editor failure made tests and callers reason
  from side effects that never happened.

### Why this cannot be expressed externally

- Extensions receive control after the built-in composer and process lifecycle
  contract have already been selected. They cannot distinguish a swallowed
  host `spawn` error from a real editor exit.

### Expected merge conflict zones

- `src/modes/interactive/external-editor.ts` around prompt-editor child-process
  outcome handling.
- `test/external-editor.test.ts` around real-child lifecycle coverage.

## 2026-08-11 — Ship codemode with standalone binaries

### What changed

- Added one manifest-driven copier for the source-only codemode runtime payload.
- Both `npm run build:binary` and the six-platform release archive build now
  stage codemode under the executable's adjacent
  `node_modules/@code-yeongyu/senpi-codemode` path.
- A clean package-level `build:binary` now builds the PTY workspace before
  coding-agent so its declarations are present without relying on stale root
  build output.
- Package-level binary compilation now embeds `css-tree`, matching the
  six-platform release build instead of externalizing a dependency that Bun's
  `$bunfs` resolver cannot load from an adjacent `node_modules`.
- The copier replaces stale output and excludes package tests, development
  dependencies, and repository-only files.

### Why this lives in the fork

- Codemode is a fork-owned default-on extension distributed with Senpi.
  npm's `bundleDependencies` controls npm tarballs but does not embed or copy
  dynamically resolved source packages into Bun standalone archives.

### Why this cannot be expressed externally

- The archive layout and Bun sidecars are constructed before user extensions
  load, so an extension cannot add its own missing package to the executable
  distribution.

### Expected merge conflict zones

- `packages/coding-agent/package.json` around `copy-binary-assets`.
- `scripts/build-binaries.sh` around shared platform sidecars.
- `scripts/copy-codemode-sidecar.mjs` and its contract test.

## 2026-08-09 — General extension filesystem policy API

### What changed

- Documented `pi.registerFilesystemPolicy()` as a factory-time API for canonical read, enumerate, and write decisions.
- Added deterministic coverage for registration, deny-wins composition, real/missing/symlink path canonicalization, all
  six built-in file tools, denied-root metadata, approval-hook non-bypassability, and a general extension that limits
  writes to its own workspace root.

### Why this lives in the fork

- The public extension contract and built-in executor tests are package-level surfaces. A consumer extension can use the
  policy after it exists but cannot add or verify the host hook itself.

### Expected merge conflict zones

- LOW: `docs/extensions.md`, `test/filesystem-policy.test.ts`, and package type-export lists.

## 2026-08-03 — Keep Bun off unpublished workspace identities

### What changed

- Moved the built client and protocol payloads from the package-manager-owned `node_modules` bundle into flat `vendor/pi-client` and `vendor/pi-protocol` trees.
- Rewrote coding-agent declaration/runtime imports and the vendored client package's protocol imports to relative paths inside that vendor tree.
- Removed client/protocol registry edges from the published Senpi manifest while preserving their runtime and declaration surface in the tarball.
- Pinned fork-owned registry aliases and the codemode Senpi peer to the exact CalVer revision instead of caret ranges that can select an older stable release over a `-N` revision.
- Made the staging contract explicit: local publish validation rewrites emitted `dist` imports and must rebuild coding-agent after restoring the checked manifest.
- Removed the uncreatable `@code-yeongyu/senpi-client` and `@code-yeongyu/senpi-protocol` entries from the publish matrix.
- Added release-script coverage for exact resolver targets, the publish matrix, vendored package identities, peer pinning, and rewritten declarations.

### Why this lives in the fork

- Bun resolves npm registry metadata before consuming bundled dependencies, so unpublished workspace identities cannot remain in the effective package-manager graph even when their files are embedded in the tarball.
- CalVer revisions such as `2026.8.3-2` are SemVer prereleases; a caret range can legally resolve to the older stable `2026.8.3`, reintroducing that release's broken dependency graph.
- npm trusted publishing is configured per existing package and cannot bootstrap a new package name, so adding standalone client/protocol aliases made the release workflow fail before the Senpi package could publish.

### Why this cannot be expressed externally

- The resolver aliases, exact version pins, vendored declaration paths, bundle manifest, and package publication order are generated inside the repository release scripts; an extension cannot change npm metadata or the contents of the published tarball.

### Expected merge conflict zones

- `scripts/prepare-senpi-publish-manifest.mjs` registry alias and exact-version mapping.
- `scripts/prepare-senpi-bundled-workspaces.mjs` bundled/vendored workspace staging and declaration rewriting.
- `scripts/publish-manifest.mjs` codemode peer pinning.
- `scripts/publish.mjs` package publication list.
- `scripts/prepare-senpi-bundled-workspaces.prepare.test.mjs`, `scripts/prepare-senpi-publish-optionals.test.mjs`, `scripts/publish-manifest.test.mjs`, and `scripts/publish-registry-dependencies.test.mjs` release coverage.

## 2026-08-03 — Make the editor prompt marker visually explicit

### What changed

- Reserved a two-column prompt gutter in the coding-agent `CustomEditor`.
- Rendered an accent-styled `❯` on the first editable row and aligned wrapped rows beneath the text column.
- Preserved that gutter when session/settings reloads reapply an `editorPaddingX` value below two.
- Kept `getPaddingX()` reporting the configured value so existing editor construction and extension handoff contracts remain stable.
- Hid the marker when the editor is vertically scrolled so it never appears beside a continuation row.
- Kept sub-five-column rendering on the previous no-marker fallback to avoid narrow-terminal overflow.

### Why this lives in the fork

- The marker is part of the coding-agent interactive composer layout, including width reservation, wrapping, cursor placement, and autocomplete alignment.
- Extensions can replace the editor but cannot decorate the built-in editor's private render loop without reimplementing its editing behavior.

### Expected upstream merge-conflict zones

- `packages/coding-agent/src/modes/interactive/components/custom-editor.ts` around `CustomEditor` construction and rendering.
- `packages/coding-agent/test/custom-editor-prompt.test.ts` around built-in composer rendering assertions.

## 2026-08-01 — Reconcile fork runtime contracts after the upstream merge

### What changed

- Updated Grok themes for the merged scrollbar color contract while preserving their non-palette inheritance.
- Kept implicit legacy `SYSTEM.md` and `APPEND_SYSTEM.md` files excluded from both prompt content and source metadata.
- Restored source-runtime extension aliases, Alt Screen help grouping, and package-declared hook discovery.
- Added the merged protocol and client workspaces to the root build graph in dependency order so clean CI runners produce their declarations before dependent packages compile.
- Updated deterministic test hosts for merged session abort, Markdown transformer, UI mode, fullscreen scrollbar, and offline-network contracts.
- Made the `/btw` concurrent snapshot test wait for the exact side-provider entry signal instead of relying on provider-call timing.

### Why

- Upstream added runtime capabilities and lifecycle requirements on surfaces that also carry fork-only behavior. The merge preserved most production code but omitted three fork integration fields and left several fork tests modeling the pre-merge runtime shape.
- The resulting full package suite had 25 coding-agent failures despite narrower focused suites being green, and clean CI builds could not resolve the newly merged client and protocol workspaces because local validation had pre-existing `dist` artifacts.

### Why this cannot be expressed externally

- These behaviors span package loading, built-in help, manifest parsing, session lifecycle, interactive rendering, and the repository's deterministic faux-provider tests before extension-level customization can repair them.

### Expected merge conflict zones

- `scripts/build-all.mjs`, `src/core/extensions/loader.ts`, `src/core/pi-manifest.ts`, `src/core/resource-loader.ts`, `src/modes/interactive/help-content.ts`, Grok theme JSON, `interactive-mode.ts` test hosts, session-runtime tests, model-network policy tests, and `/btw` concurrency coverage.

## 2026-08-01 — Preserve the no-shipped-shrinkwrap install contract

### What changed

- Removed the upstream `packages/coding-agent/npm-shrinkwrap.json` that was reintroduced by the merge.
- Updated the root supply-chain documentation to identify `publish-deps.lock.json` as the staging-only generated manifest and to state that `npm-shrinkwrap.json` must not ship.

### Why

- The fork deliberately removed the npm shrinkwrap because npm force-packs that filename and treats it as the complete locked bundled tree, skipping non-bundled direct dependencies and leaving installed CLIs broken with `ERR_MODULE_NOT_FOUND`.
- Keeping the reintroduced file or the stale README claim would contradict the existing pack guard and misdirect the next release or upstream merge.

### Why this cannot be expressed externally

- Package tarball contents, publish staging metadata, and repository release documentation are owned before the Senpi runtime and extension system start.

### Expected merge conflict zones

- `packages/coding-agent/npm-shrinkwrap.json`, root `README.md` supply-chain documentation, `scripts/generate-coding-agent-shrinkwrap.mjs`, and publish pack guards.

## 2026-08-01 — Backfill local release and publish hardening

### What changed

- Local release tests build packages first and run smoke tests serially.
- Release output prints the exact npm publish command and permits authenticated local publishing.
- Provenance metadata, publish roots, and publish directories now match the fork's declared package layout.

### Why

- Local release evidence must exercise built artifacts and produce commands that work from the actual fork package roots.

### Why this cannot be expressed externally

- The behavior is owned by repository release, publish, provenance, and smoke-test scripts.

### Expected merge conflict zones

- `scripts/local-release.mjs`, `scripts/publish.mjs`, release smoke helpers, and package publish metadata.

## 2026-07-31 — Claude SDK OAuth provider identity

- Changed: renamed Senpi's SDK-backed Claude subscription provider and every active internal surface from `claude-agent-sdk` to `claude-sdk-oauth`, including auth storage, settings, commands, RPC/app-server account routing, tests, docs, and QA scenarios.
- Preserved: Anthropic's upstream package and platform sidecar names remain `@anthropic-ai/claude-agent-sdk`.
- Coverage: three captured RED→GREEN contracts pin registry/login/path behavior; focused provider tests and real CLI/TUI QA cover the renamed surface.
- Merge-conflict risk: high in the provider directory and its tests; medium in builtin registration and account protocol imports.

## 2026-07-30 — CalVer-aware update ordering

- Changed: package update checks now compare Senpi's `YYYY.M.D-N` same-day revisions using the release contract, where the bare date is revision 1 and `-2`, `-3`, and later suffixes are newer releases.
- Why: npm semver treats `2026.7.30-2` as a prerelease older than `2026.7.30`, so a client on the second same-day release could incorrectly "update" back to the first release.
- Coverage: `test/version-check.test.ts` proves same-day revision ordering, cross-day ordering, and both update-detection directions while preserving normal semver comparisons.
- Merge-conflict risk: low. The change is isolated to the shared package-version comparator and its focused tests.

## 2026-07-30 — Root-owned consumer sidecar installation (#446)

- Changed: publish staging now removes promoted platform optional-dependency edges from the bundled portable package manifest after copying the complete family to Senpi's root optional dependencies.
- Why: npm 11 placed `claude-agent-sdk-darwin-arm64` for the root and bundled SDK edges but never fetched its tarball, leaving an invalid empty directory. A fresh `2026.7.29-5` install therefore still failed native resolution even though the universal tarball contained zero platform sidecar files.
- What changed: the literal issue-446 test proves the root retains all eight Claude platform optionals while the staged bundled SDK owns none, so npm has one consumer-resolved edge and downloads the real Darwin executable.
- Why the extension system could not handle this: npm synthesizes the invalid empty dependency directory before Senpi or its provider runtime starts.
- Merge-conflict risk: low. Expected conflict zones are publish-manifest staging and the focused issue-446 packaging test.

## 2026-07-30 — Strip publisher-native packages before npm pack (#446)

- Changed: after promoting complete platform optional-dependency families into the root manifest, publish staging now removes every platform-constrained package directory before npm traverses bundled dependency graphs.
- Why: excluding the Linux sidecar from `bundleDependencies` was not sufficient. npm still followed the bundled portable Claude SDK's installed optional dependency and physically embedded the publisher's `claude-agent-sdk-linux-x64` files in the universal tarball.
- What changed: the literal issue-446 test now runs real `npm pack --dry-run` and asserts the Linux sidecar path is absent, while the consumer optional contract remains intact for darwin-arm64 installation.
- Why the extension system could not handle this: the publisher-native files were already baked into the npm artifact before install or runtime extension loading.
- Merge-conflict risk: low. Expected conflict zones are publish-manifest staging and the focused issue-446 packaging test.

## 2026-07-30 — Publish gate honors consumer-resolved platform optionals (#446)

- Changed: `assertSenpiPackedWorkspaceFiles()` now validates the staged `bundleDependencies` contract when it is available, while retaining the legacy all-runtime fallback for callers without a staged manifest.
- Why: issue #446 intentionally promotes complete native optional-dependency families into the published root manifest so npm can select the consumer platform. The publish-only workflow still treated those non-bundled optionals as missing vendored files and stopped before npm publication.
- What changed: `publish.mjs` passes the staged bundle list into the pack assertion, and focused RED→GREEN coverage proves a bundled portable Claude SDK may omit the consumer-resolved `darwin-arm64` package from the universal tarball.
- Why the extension system could not handle this: the failure occurs in npm tarball validation before package publication or runtime extension loading.
- Merge-conflict risk: low. Expected conflict zones are the publish pack assertion, `publish.mjs`, and the focused packaging test.

## 2026-07-29 — Consumer-resolved Claude Agent SDK sidecars (#446)

- Changed: publish-manifest staging now promotes a bundled package's complete platform-specific optional dependency family into the root `@code-yeongyu/senpi` manifest while continuing to exclude the publish runner's materialized native package from `bundleDependencies`.
- Why: the universal npm tarball bundled `@anthropic-ai/claude-agent-sdk-linux-x64` from the Linux publish runner. npm did not re-resolve the bundled SDK's nested optional dependencies on install, so Apple Silicon consumers received no `darwin-arm64` Claude executable and the provider failed before authentication.
- What changed: extracted publish-manifest construction into `scripts/prepare-senpi-publish-manifest.mjs`, kept workspace staging and pack checks in `prepare-senpi-bundled-workspaces.mjs`, split the oversized packaging test suite by responsibility, and added issue #446 plus unreadable-manifest RED→GREEN coverage. A real local release installed only `claude-agent-sdk-darwin-arm64` on this Mac and resolved its `claude` binary with `CLAUDE_CODE_EXECUTABLE` unset.
- Why the extension system could not handle this: npm dependency bundling and consumer-side optional dependency resolution happen before the Senpi runtime and extension loader start.
- Merge-conflict risk: low. Expected conflict zones are publish-manifest staging and the colocated packaging tests; runtime provider code is unchanged.

## 2026-07-29 — OpenAI Codex usage extension example

- Changed: added a standalone `examples/extensions/chatgpt-subscription-usage/` example that resolves Senpi-managed Codex OAuth, fetches the remaining five-hour and weekly limits, and publishes them through `ctx.ui.setStatus()`. Missing windows render as unavailable; sanitized HTTP/network/parse failures replace stale values with an unavailable status. The poller is single-flight, abortable, and cleared on model changes, shutdown, or `/usage`.
- Why: users can see provider limits with the built-in footer or any custom footer that consumes extension statuses, without coupling usage retrieval to one footer implementation or presenting unknown/stale percentages as current.
- Extension boundary: the example uses public model-registry, lifecycle, command, and status APIs; no core footer or authentication source changes are required. Deterministic fake-API and fake-timer tests cover toggle, model-change, abort, scheduled polling, and shutdown cleanup.
- Merge-conflict risk: low. The change adds an isolated example directory, one test, one catalog row, documentation, and this record.

## 2026-07-28 — Billing-class provider errors always pin the session model swap

- Changed: billing-class failures (credit balance, insufficient quota) engage the fallback chain with the pinned `"billing"` reason unconditionally — the candidate becomes the session model for the rest of the session and never auto-reverts. Files: `src/core/retry-fallback/billing.ts` (classifier), `src/core/retry-fallback/controller.ts` (billing reason pins and notes the cooldown), `src/core/agent-session.ts` (classifies hard-error-eligible failures). Non-billing hard errors keep the temporary, revertable switch. Supersedes the opt-in `retry.billingErrorPolicy` variant of the same change; the setting no longer exists.
- Why: a credit-exhausted account never recovers within a session, but the ordinary hard-error fallback reverted to the dead model after the 30-minute billing cooldown, killing later turns. Observed in a real session (anthropic-api claude-fable-5, 2026-07-28): the turn died with a 400 "credit balance is too low".
- Coverage: `test/suite/retry-fallback-billing-swap.test.ts` (billing errors pin and hold past the cooldown with default settings, non-billing hard errors stay temporary, classifier table) and `test/suite/retry-fallback-hard-error.test.ts` (insufficient-quota fixture now reports the billing reason).
- Merge-conflict risk: low. Additive union members and one engagement branch; the controller's reason handling is the expected conflict zone.

## 2026-07-26 — Resolve Bun dependencies through fork-owned aliases (#230)

- Changed: `scripts/publish.mjs` stages the four upstream-named private source
  packages as `@code-yeongyu/senpi-ai`, `@code-yeongyu/senpi-agent-core`,
  `@code-yeongyu/senpi-tui`, and `@code-yeongyu/senpi-pty`, alongside
  `@code-yeongyu/senpi-codemode` and `@code-yeongyu/senpi`. The source package
  manifests retain `private: true` and their `@earendil-works/*` names.
- Why: Bun resolves declared dependencies from npm and ignores npm's
  `bundleDependencies`, while the upstream-owned `@earendil-works` namespace
  neither grants this fork publish access nor contains the fork's lockstep
  versions. Removing those dependency keys makes npm omit their bundled copies.
- What changed: the staged senpi manifest preserves each original dependency
  key so npm packs it at the source import path, but rewrites its spec to an
  npm alias targeting the matching `@code-yeongyu/senpi-*` package. Bun fetches
  only the owned alias; npm retains and resolves the bundled original package.
  The code source imports stay unchanged, and `@code-yeongyu/senpi-server`
  remains private.
- Merge-conflict risk: low. `scripts/publish.mjs` temporary manifest staging
  and `stagePublishManifest()` alias rewriting are the expected conflict zones.

## 2026-08-12 — app-server extension RPC coverage and documentation

- Changed: added focused app-server suites for extension event audience/one-frame delivery and request round-trips with
  unknown and duplicate handler errors; documented the additive method and notification wire shapes.
- Why: app-server had no executable contract for the existing extension-owned RPC channel, even though classic RPC did.
- What changed: `test/suite/app-server-extension-events.test.ts`,
  `test/suite/app-server-extension-requests.test.ts`, `docs/app-server.md`, and the package `CHANGELOG.md` now cover the
  real runtime surface and release note with isolated temporary extension directories and no network or credentials.
- Why the extension system could not handle this: tests and public protocol documentation describe the host connection
  boundary; an extension cannot install or verify those repository-level contracts.
- Merge-conflict risk: low. The focused test files are new; the supported-method and notification sections in
  `docs/app-server.md` are the only shared conflict zones.

## 2026-07-22 — app-server runtime import test without npm subprocess

- Changed: `test/suite/app-server-protocol.test.ts` now executes its runtime `.js` import probe with
  `node --import tsx --eval` instead of `npx tsx -e`.
- Why: npm configuration warnings are unrelated to the protocol import contract but are emitted on the spawned
  subprocess stderr in CI, making the otherwise-successful test fail.
- What changed: test runner invocation only; the imported module, assertions, and runtime behavior are unchanged.
- Why the extension system could not handle this: this is hermetic package test infrastructure, not runtime extension
  behavior.
- Merge-conflict risk: low. The only conflict zone is the subprocess invocation in the focused protocol metadata test.

## 2026-07-22 — Fully self-contained publish tarball (npm packaging MODULE_NOT_FOUND fix)

- Changed:
  - `scripts/prepare-senpi-bundled-workspaces.mjs`
  - `scripts/prepare-senpi-bundled-workspaces.test.mjs`
  - `scripts/prepare-senpi-bundled-workspaces.prepare.test.mjs`
  - `scripts/publish.mjs`
  - `scripts/AGENTS.md`
- Why: fresh `npm i -g @code-yeongyu/senpi` (both 2026.7.20-2 and 2026.7.22) nondeterministically
  dropped registry runtime deps (cross-spawn, which, @modelcontextprotocol/sdk), leaving the CLI
  dead with ERR_MODULE_NOT_FOUND. The publish tarball vendored only the 5 bundled workspace
  packages + their closure; npm arborist, forced to fetch the remaining 39 runtime deps from the
  registry, could hit ETARGET on the registry-absent `^2026.x` workspace specs and abort reify
  mid-flight, leaving a half-installed tree.
- What changed: staging now vendors the ENTIRE runtime closure (all registry deps + transitives
  from `publish-deps.lock.json`, as before via `copyPublishDependencies`) and
  `stagePublishManifest` rewrites the publish manifest at staging time so `bundleDependencies`
  (and the `bundledDependencies` alias) lists every staged package. All `dependencies` edges —
  including the 5 `^2026.x` workspace specs — are preserved; with the complete bundle npm needs
  no registry fetch at install time. `stagePublishManifest` also rejects `file:`/`link:`/
  `workspace:` specs and any declared runtime dep missing from the staged node_modules.
  `assertSenpiPackedWorkspaceFiles` gained a `runtimeDependencies` pack check (wired in
  `scripts/publish.mjs`) so a tarball missing any vendored runtime dep fails before publish.
  `publish-deps.lock.json` remains staging-only and is never shipped; no new lifecycle-script
  dependencies were added.
- Merge-conflict risk: low. Release tooling only; no runtime source touched.

## 2026-07-21 — Codex HEAD app-server parity documentation refresh

- Changed:
  - `docs/app-server.md`, `src/modes/app-server/AGENTS.md`, and the package changelog: documented the final
    capability-mapped Codex HEAD surface, protocol provenance, intentionally unsupported requests, and the
    source-oracle differential harness.
- Why: integrations need an accurate compatibility boundary. The prior inventory still described implemented
  parity methods as unavailable and did not explain deliberate differences such as restart-time history
  reconstruction, aggregated diffs, the settings subset, or honest account reads.
- What changed: documentation and its hermetic documentation checker only; no app-server runtime behavior changed.
- Why the extension system could not handle this: protocol compatibility, runtime invariants, and QA-harness
  operation are package-level contracts rather than extension behavior.
- Merge-conflict risk: low. The primary conflict zone is the app-server capability table when the Codex protocol
  pin changes again.

## 2026-07-20 — Codex HEAD app-server facade and contract fixtures

- Changed:
  - `src/modes/app-server/protocol/` and related app-server runtime seams: added the handwritten Node-compatible facade,
    HEAD method/experimental-notification catalogs, populated notification envelopes, deferred post-response actions,
    and the canonical terminal error/completion pair.
  - `test/fixtures/app-server-methods-codex-head.json`, app-server facade/error/notification/dispatch/terminal suites, and
    the QA capability manifest: pin the source-derived catalogs and the intended wire behavior without importing the
    generated tree at runtime. The source-driven QA probes also assert that notification timestamps survive transport
    serialization while approval server requests remain unstamped.
- Why: Codex's generated TypeScript exporter intentionally excludes experimental request roots, while Senpi still needs
  a complete typed contract for the capability-mapped parity work and evidence that catalog or envelope drift fails
  loudly.
- What changed: protocol/runtime/test surface only; the generated Codex fixture remains byte-identical and the existing
  remote-control response is intentionally left for its later implementation task.
- Why the extension system could not handle this: app-server method registration, transport envelopes, and JSON-RPC
  frame ordering happen below the extension API.
- Merge-conflict risk: low. The app-server tree and HEAD fixture are fork-only; on a future Codex pin, regenerate evidence
  first and then re-derive the handwritten facade.

## 2026-07-21 — config-reload settings-manager seam

- Changed: `src/core/settings-manager.ts` tracks recent process-written settings content hashes by absolute path, with bounded, expiring, consume-on-match entries shared across settings-manager and storage instances.
- Why: the default-on config-reload builtin must ignore its own settings writes without suppressing a later identical external edit or losing rapid consecutive writes.
- What changed: the exported `wasSelfWrite()` query and path helpers are fork-specific storage seams; the `configReload` setting augmentation remains owned by the builtin so core settings semantics stay unchanged when the builtin is unused.
- Why the extension system could not handle this: the persistence write path is owned by `FileSettingsStorage` and `InMemorySettingsStorage`, outside extension lifecycle hooks.
- Merge-conflict risk: medium around settings storage writes and exported settings-manager helpers.

## 2026-07-20 — paced streaming tool argument preview coverage

- Changed:
  - `test/tool-args-reveal.test.ts`: deterministic fake-timer coverage for initial visibility, monotonic catch-up,
    64-unit parse batching, surrogate-safe slicing, exact per-call/all-call flushes, disabled-setting cancellation, and
    live FPS refreshes.
  - `test/suite/regressions/4167-thinking-toggle-pending-tool-render.test.ts`: extends the prototype harness with the
    tool-argument reveal flush seam used when pending components are rebuilt.
  - `test/interactive-mode-status.test.ts`: extends the active-tool lifecycle fixture with the tool-argument reveal
    flush/finish seams and direct exact-argument update surface.
- Why: streamed tool arguments need the same stable cadence as assistant text without exposing malformed Unicode or
  allowing a stale timer to overwrite exact execution arguments.
- What changed: focused package test coverage; runtime changes are tracked in the nearest `src/**/changes.md` files.
- Why the extension system could not handle this: the tests pin private interactive pending-tool and timer lifecycles.
- Merge-conflict risk: low. The suite and controller are fork-only; runtime wiring risk is documented under `src/`.

## 2026-07-20 — smooth streaming reveal test coverage

- Changed:
  - `test/streaming-reveal.test.ts`: deterministic coverage for incremental grapheme counting and slicing, display
    message construction, fps-invariant reveal timing, and controller lifecycle behavior.
  - `test/settings-manager.test.ts`: defaults, clamping, and persistence coverage for smooth-streaming settings.
  - `test/interactive-mode-compaction-queue-session-rebind.test.ts`: session-rebind test doubles now include the reveal
    controller `stop` seam so the full CI suite exercises the updated `InteractiveMode` shape.
- Why: the interactive reveal must remain Unicode-safe and time-based across 30–120fps, including live setting and
  visibility changes.
- What changed: test-only package surface; runtime changes are tracked in the nearest `src/**/changes.md` files.
- Why the extension system could not handle this: the tests exercise private built-in TUI lifecycle and settings state.
- Merge-conflict risk: low. Both suites are focused additions to the package test surface.

## 2026-07-07 — pi-pty workspace dependency groundwork

- Changed:
  - `package.json` (+ `npm-shrinkwrap.json`, `install-lock/package-lock.json`): added the fork's
    `@earendil-works/pi-pty` workspace package to `dependencies` and `bundledDependencies`.
- Why: groundwork for the persistent-terminal tool; the native PTY runtime (`packages/pty`, `crates/senpi-pty`) is
  fork-native and ships bundled like the other workspace packages.
- What changed: dependency wiring only; no coding-agent runtime files consume it yet.
- Why the extension system could not handle this: bundled workspace dependencies are package-level release surface.
- Merge-conflict risk: low. `dependencies` / `bundledDependencies` lists in `package.json`.

## 2026-07-07 — MCP W1 package surface (dependency, tests, fixtures)

- Changed:
  - `package.json` (+ `npm-shrinkwrap.json`, `install-lock/package-lock.json`): exact-pinned
    `@modelcontextprotocol/sdk` dependency.
  - `test/mcp/**`: MCP test fixtures with chaos knobs (`stdio-server.ts`, `http-server.ts`, `sdk-server.ts`,
    `spawn-fixture.ts`, schema goldens) and suites covering config/security, transport, connection, service
    lifecycle, registration/call semantics, exposure policy, `/mcp` commands, instructions injection, log redaction,
    and async wrap behavior.
- Why: the MCP W1 builtin (see `src/core/extensions/builtin/mcp/changes.md`) needs deterministic, token-free
  end-to-end coverage against real stdio/http servers, including failure injection.
- What changed: fork-only test/fixture surface plus the pinned SDK dependency; no runtime files outside
  `builtin/mcp/` and `builtin/index.ts`.
- Why the extension system could not handle this: package dependencies and the test harness are package-level
  surfaces.
- Merge-conflict risk: low. `test/mcp/` does not exist upstream; the dependency pin only conflicts if upstream ever
  adopts the MCP SDK.

## 2026-07-06 — app-server and neo docs/test surface

- Changed:
  - `docs/app-server.md`, `docs/neo.md`: protocol/activation documentation for the fork's app-server mode and the neo
    daemon (process-isolation rationale included).
  - App-server test suites (transports, thread lifecycle, approvals, projection, daemon supervision) and neo test
    suites (`neo-daemon-mode`, `neo-auth-rpc`, `neo-args-parse`, `neo-argv`, registry self-heal, spawn-race
    convergence).
- Why: both features are fork-native modes (see `src/changes.md`, `src/modes/rpc/changes.md`); docs and tests pin
  their wire contracts and daemon semantics.
- What changed: documentation and test additions only at the package root; runtime changes are tracked in the
  per-directory changes.md files.
- Why the extension system could not handle this: package docs and the test harness are package-level surfaces.
- Merge-conflict risk: low. The docs and suites are fork-only files.

## 2026-07-02 — upstream extension renderer docs and regression sync

- Changed:
  - `docs/extensions.md`
  - `docs/sdk.md`
  - `docs/session-format.md`
  - `examples/extensions/README.md`
  - `examples/extensions/entry-renderer.ts`
  - `test/auth-storage.test.ts`
  - `test/extensions-discovery.test.ts`
  - `test/extensions-runner.test.ts`
  - `test/model-resolver.test.ts`
  - `test/session-manager/build-context.test.ts`
  - `test/suite/regressions/4167-thinking-toggle-pending-tool-render.test.ts`
- Why: The upstream sync adds extension entry renderers, public model-resolution helpers, auth-save failure reporting,
  split-turn compaction serialization, and bash timeout validation. The docs, example extension, and tests document and
  pin those user-visible behaviors for the fork.
- What changed: Accepted upstream docs/examples/tests for the synced behaviors while preserving fork-specific runtime
  expectations such as compaction detail propagation and model-resolution warning behavior.
- Why the extension system could not handle this: these are documentation, example, and regression-test updates for the
  package API and runtime behavior; extensions can consume the API, but they cannot document or verify package-level
  contracts.
- Merge-conflict risk: low to medium. Expected conflict zones are the extension renderer docs/example, model-resolution
  SDK docs, and focused regression assertions if upstream revises these APIs again.

## 2026-05-15 — stop rebuilding linked `senpi` on launch

- Changed:
  - `scripts/build-all.mjs`
  - `scripts/create-root-senpi-wrapper.mjs`
  - `scripts/create-root-senpi-wrapper.test.mjs`
- Why: The PATH-visible `senpi` command should not pay a build cost every time it starts. Build/link should create or refresh the shim, and regular launches should only execute the already-built CLI.
- What changed: Removed the git HEAD stamp, source mtime scan, dist marker check, and launch-time `scripts/build-all.mjs` call from the generated root wrapper. The build helper now also deletes the legacy `.senpi-build-head` marker when refreshing `dist/senpi`.
- Why the extension system could not handle this: this happens in the PATH shim before the coding-agent runtime or extension loader starts.
- Merge-conflict risk: low. The expected conflict zone is `scripts/create-root-senpi-wrapper.mjs` if upstream changes local build/link behavior.

## 2026-05-15 — rebuild stale linked CLI before launching `senpi`

- Changed:
  - `scripts/build-all.mjs`
  - `scripts/create-root-senpi-wrapper.mjs`
  - `scripts/create-root-senpi-wrapper.test.mjs`
- Why: The PATH-visible `senpi` shim runs the root `dist/senpi` wrapper. If source changes were committed but the workspace dist artifacts were not rebuilt, the linked command could still execute stale `packages/*/dist` code and reproduce fixed bugs.
- What changed: The root build writes the git HEAD it built into `dist/.senpi-build-head`. The generated root wrapper now rebuilds when that stamp is missing or stale, when required dist markers are missing, or when relevant workspace source/package/script mtimes are newer than the build stamp. In a git checkout, if any check says the linked build is stale, it runs `scripts/build-all.mjs` before launching `packages/coding-agent/dist/senpi`.
- Why the extension system could not handle this: stale dist is a build/link packaging problem that occurs before the runtime extension system starts.
- Merge-conflict risk: low. The expected conflict zone is `scripts/create-root-senpi-wrapper.mjs` if upstream changes the local build/link shim.

## 2026-05-13 — copy all non-TypeScript resources into dist via copy-assets

- Changed: `packages/coding-agent/package.json`
- Why: `tsgo` does not copy non-`.ts` assets into `dist/`, but `scripts/build-binaries.sh` expects interactive theme JSON files, PNG assets, and export-html templates to exist there when packaging release binaries. The previous fix only copied theme JSON, so CI still failed on missing `dist/modes/interactive/assets/*` and `dist/core/export-html/`.
- What changed: Replaced the inline theme-only copy in the `build` script with `npm run copy-assets`, which already covers theme JSON, PNG assets, and export-html templates + vendor JS in one step.
- Merge-conflict risk: low. The expected conflict zone is the `build` script in `packages/coding-agent/package.json` if upstream changes packaging flow.

## 2026-05-12 — add pi-todotools to builtin sync

- Changed:
  - `packages/coding-agent/scripts/sync-builtin-extensions.mjs`
  - `packages/coding-agent/src/core/extensions/builtin/external-versions.json`
  - `README.md`
- Why: The todo tools now live in the public sibling `../pi-extensions/pi-todotools` repository, but senpi should continue to ship them as a builtin.
- What changed: Added sync mappings and documentation for the vendored `todowrite` builtin source.
- Merge-conflict risk: low. Expected conflict zones are the builtin sync file list, external version manifest, and README builtin tables.

## 2026-04-05 — add `senpi` CLI alias

- Changed: `packages/coding-agent/package.json`
- Why: The user wants the built CLI to be directly runnable via `senpi`. This cannot be implemented through the extension system because shell command exposure is controlled by the package `bin` map, not runtime extension hooks.
- What changed: Added a second CLI bin alias, `senpi`, pointing at the existing `dist/cli.js` entrypoint alongside `pi`.
- Merge-conflict risk: low. The only expected conflict zone is the `bin` field in `packages/coding-agent/package.json` if upstream changes CLI entrypoint names or packaging layout.

## 2026-04-09 — fix stale coding-agent baseline test expectations

- Changed:
  - `packages/coding-agent/test/resource-loader.test.ts`
  - two legacy permission suite files
- Why: upstream and prior fork work changed the builtin extension set, removed `SYSTEM.md` / `APPEND_SYSTEM.md` discovery, and split tool-call permission blocking into `permission-system`. The pre-existing tests were asserting the old behavior and kept the coding-agent Vitest suite red.
- What changed:
  - Updated `resource-loader.test.ts` to account for the current builtin extension identifiers, builtin `/tui` command presence, always-loaded builtin extensions during command-collision scenarios, and the intentional absence of `SYSTEM.md` / `APPEND_SYSTEM.md` loading.
  - Updated the legacy integration coverage to assert that denied tool calls are no longer blocked directly outside `permission-system`.
  - Updated the legacy permission coverage to exercise the current `permission-system` extension behavior for deny, allow, ask-without-UI, and `Allow always` flows.
- Why the extension system could not handle this: these failures were stale assertions in test files. No runtime extension could correct incorrect test expectations without changing the tests themselves.
- Merge-conflict risk: medium. The likely conflict zones are the affected assertion blocks in those three test files if upstream changes resource loading, builtin registration, or permission-system behavior again.

## 2026-04-12 — emit a callable `senpi` artifact from the standard build

- Changed:
  - `packages/coding-agent/package.json`
  - `package.json`
  - `scripts/create-root-senpi-wrapper.mjs`
- Why: The user wants root-level `npm run build` to be sufficient in the same practical sense that `senpi` was: after building, there should be a directly callable `senpi` command, not just an internal package artifact. A plain copied file in root `dist/` was not enough for `which senpi`; the build also needed to refresh a PATH-visible shim.
- What changed:
  - Updated the coding-agent `build` script to emit `dist/senpi` alongside `dist/cli.js`.
  - Updated the root `build` script to generate a root `dist/senpi` wrapper that delegates to `packages/coding-agent/dist/cli.js`.
  - Added a small build helper at `scripts/create-root-senpi-wrapper.mjs` to write that root wrapper.
  - Updated the root build helper to also write a small `senpi` shim into npm's global `bin/` directory, so `which senpi` resolves after a successful root build.
- Why the extension system could not handle this: root build orchestration, emitted files, and PATH-visible shim installation are packaging concerns controlled by package scripts, not runtime extensions.
- Merge-conflict risk: low to medium. The likely conflict zones are the root `scripts.build` line, the coding-agent `scripts.build` line, the build helper script, and this fork note if upstream changes packaging flow or build helpers.

## 2026-04-17 — drop external `uuid` dep by inlining UUIDv7 generation

- Changed:
  - `packages/coding-agent/src/core/session-manager.ts`
  - `packages/coding-agent/package.json`
- Why: Upstream (commit 018b40c3) switched session id generation to `uuidv7()` from the `uuid` npm package and added `"uuid": "^11.1.0"` to `dependencies`. Downstream consumers of `@code-yeongyu/senpi` (including Sionic Storm's carrier-ordersheet tooling) were hitting runtime failures in `subscription-control.test.ts` and `headless-runtime.test.ts` because `dist/core/session-manager.js` could not resolve `"uuid"` when the consumer's install did not hoist the transitive dep. This bricks any consumer that bundles only the built `dist/` tree or uses a package-lock that predates the `uuid` addition.
- What changed:
  - Replaced the `import { v7 as uuidv7 } from "uuid"` call with a ~15-line inline UUIDv7 generator built on Node's stock `crypto.randomBytes`. Format conforms to RFC 9562 (version nibble `0x7`, variant bits `10`), preserves millisecond-granularity time ordering (still honors the original intent from upstream #3018: session id routing affinity), and uses no external packages.
  - Removed `"uuid": "^11.1.0"` from `dependencies`, eliminating the transitive requirement entirely.
- Why the extension system could not handle this: session id generation runs inside core `SessionManager` before any extension context exists. Extensions cannot patch an `import` in `dist/`, and consumers hit the failure before any extension hook fires.
- Merge-conflict risk: medium. The expected conflict zones are `packages/coding-agent/src/core/session-manager.ts` lines ~1-45 (imports + inline `uuidv7` helper) and `packages/coding-agent/package.json` `dependencies` block if upstream changes the `uuid` version or adds a different session id generator. On the next upstream sync, the resolution is: keep this fork's inline implementation; do NOT re-add `"uuid"` to dependencies.

## 2026-04-17 — make monorepo build cleanly under npm, bun, and pnpm (consolidated)

- Changed:
  - `package.json` (root)
  - `packages/agent/package.json`
  - `packages/ai/package.json`
  - `packages/coding-agent/package.json`
  - `packages/web-ui/package.json`
  - `pnpm-workspace.yaml` (new)
  - `scripts/build-all.mjs` (new)
  - `scripts/run-web-ui-check.mjs` (new)
  - `.npmrc` temporarily added then removed in favor of `pnpm-workspace.yaml` camelCase keys
- Why: The original layout relied exclusively on npm's flat/hoisted install to satisfy cross-workspace transitive imports, and the root `build` / `check` scripts hardcoded `npm run X` while cd-ing through packages. That meant:
  - bun and pnpm both refused to install because several workspaces imported modules they did not declare as direct deps, and the root `package.json` still carried a stale `"@code-yeongyu/senpi": "^0.30.2"` dependency from the rename from `@mariozechner/pi-coding-agent`.
  - Under pnpm/bun, every nested `npm run X` inside a root build spewed `npm warn Unknown env config ...` for each pnpm-only `npm_config_*` env var (`node_linker`, `link_workspace_packages`, etc.) that pnpm/bun exposed to child processes.
  - bun's default install blocked postinstalls for native addons (`@parcel/watcher`, `koffi`, `protobufjs`), and pnpm 10 blocked the same plus `canvas` and `esbuild`, printing approval prompts on every install.
- What changed:
  - Root `package.json`: removed orphaned `"@code-yeongyu/senpi": "^0.30.2"` from `dependencies` (forcing bun to 404 against the public npm registry before workspace resolution ever ran). Replaced the hardcoded `"build": "cd packages/tui && npm run build && ..."` with `"build": "node scripts/build-all.mjs"`, and replaced `"check": "... && npm run check:browser-smoke && cd packages/web-ui && npm run check"` with a `node`-based invocation plus `node scripts/run-web-ui-check.mjs`. Added `trustedDependencies` (for bun) and `pnpm.onlyBuiltDependencies` (for pnpm) to preapprove the postinstall scripts bun and pnpm would otherwise block.
  - Added missing direct dependencies that are used in `src/`:
    - `packages/agent/package.json`: `@sinclair/typebox` (used in `src/types.ts`).
    - `packages/ai/package.json`: `@smithy/node-http-handler`, `@smithy/types` (used in `src/providers/amazon-bedrock.ts`), and `yaml` (used in `src/tool-call-middleware/protocols/yaml-xml.ts`, which is a fork-only file). Also replaced the nested `"build": "npm run generate-models && tsgo ..."` with `"prebuild": "tsx scripts/generate-models.ts"` + `"build": "tsgo -p tsconfig.build.json"` so the parent PM — not an npm subprocess — runs the pre hook.
    - `packages/coding-agent/package.json`: `@sinclair/typebox` (used throughout `src/core/tools/*`). Split the asset-copy step out of `build` into a `postbuild` hook and removed the redundant `copy-assets` script (it was unused after the split). Collapsed `build:binary` down to a bun-only sequence and removed its `npm --prefix` recursion so it runs without npm warnings when the user is on bun.
    - `packages/web-ui/package.json`: `@mariozechner/pi-agent-core`, `@sinclair/typebox`, `highlight.js` (used in the artifact renderers), and `tailwindcss` as a devDep (pulled in transitively by `@tailwindcss/cli` under npm hoisting, invisible under bun/pnpm isolation).
  - Added `pnpm-workspace.yaml` with the exact workspace list plus pnpm 10 camelCase behavior keys: `nodeLinker: hoisted` (mirrors npm's flat install so transitive imports keep resolving across workspaces without a broader direct-dep audit), `linkWorkspacePackages: deep` + `preferWorkspacePackages: true` (pnpm 10 otherwise tries to fetch `@code-yeongyu/senpi` from the public npm registry), and `onlyBuiltDependencies` (pre-approves the five native-addon postinstalls pnpm would otherwise skip). Keeping the pnpm config in `pnpm-workspace.yaml` instead of `.npmrc` avoids leaking pnpm-only keys into npm as env vars that npm then warns about.
  - Added `scripts/build-all.mjs`: PM-agnostic orchestrator that detects the parent package manager via `$npm_execpath` / `$npm_config_user_agent`, strips the known pnpm-only `npm_config_*` env keys before spawning children, and runs `<pm> run build` in each workspace in dependency order. The companion `scripts/run-web-ui-check.mjs` does the same for `packages/web-ui`'s `check`.
- Why the extension system could not handle this: package-manager compatibility, install layout, root build orchestration, and postinstall approval lists are all controlled by package/workspace config files and spawn-time env, none of which a runtime extension can intercept.
- Merge-conflict risk: low to medium per file. Expected conflict zones are the `dependencies`/`scripts` blocks of the five modified `package.json` files, the new settings and `packages` list in `pnpm-workspace.yaml`, and the orchestrator scripts. On the next upstream sync: (1) keep the fork's `scripts/build-all.mjs` and `scripts/run-web-ui-check.mjs`; (2) keep the `trustedDependencies` / `pnpm.onlyBuiltDependencies` entries in root `package.json`; (3) merge additional workspace packages upstream adds into `pnpm-workspace.yaml`; (4) keep the added direct deps in the five package.json files unless upstream inlines equivalent deps.

## 2026-07-22 — RPC supported-thinking-level contract tests

- Changed: added hermetic RPC coverage for synthetic reasoning, non-reasoning, and explicit `xhigh: null` model fixtures.
- Why: RPC clients need a stable model-level capability contract before rendering thinking-level controls.
- What changed: test-only package coverage; runtime seams are documented in the matching core and RPC change logs.
- Why the extension system could not handle this: the RPC process, wire response, and model registry are package-owned surfaces.
- Merge-conflict risk: low. The test file is fork-only.

## 2026-08-02 — TypeScript native tsc migration

### What changed

- Replaced `tsgo` with `tsc` in the `dev` and `build` scripts; flags and arguments remain unchanged.
- Bumped the root `typescript` pin from `6.0.3` to `7.0.2`.
- Dropped the `@typescript/native-preview` toolchain dependency.
- Added `@typescript/typescript6@6.0.2` (Microsoft's official TypeScript-6 API bridge) so `scripts/check-ts-relative-imports.mjs` keeps working: TypeScript 7 removed the classic programmatic JS API it imported.
- Added `@typescript/native: npm:typescript@7.0.2` as a scoped alias. The `typescript6` package publicly depends on `@typescript/old` (typescript 6.x), and npm hoists it; alphabetically `@typescript/old` beats `typescript` for the `node_modules/.bin/tsc` link, which would make every bare `tsc` invocation (root check and all package builds) silently run the TypeScript 6 compiler. The alias sorts after `@typescript/old`, so it deterministically wins the `.bin/tsc` link to the 7.0.2 native compiler. It is a bin-ownership pin, not an import target.

### Why

- Adopt a stable-first toolchain policy: use the released `typescript@7.0.2` native compiler for package builds and typechecks instead of the experimental `tsgo` dev build.
- The `native-preview` compiler has been retired upstream in favor of `typescript@next`.

### Why this cannot be expressed externally

- Build scripts and `devDependencies` are package infrastructure, not runtime behavior; extensions cannot rewrite another package's manifest scripts or compiler selection.

### Expected merge conflict zones

- `package.json` `scripts` and `devDependencies` versus upstream `tsgo` usage.

## 2026-09-12 - Upstream sync (upstream/main@71dca871) integration repairs

### What changed

- `packages/coding-agent/package.json`: stays `@code-yeongyu/senpi` `2026.9.12` (`piConfig.configDir: .senpi`, `bin.senpi: dist/cli.js` beside `bin.pi`), `./rpc-entry` -> `dist/rpc-entry.js`, a dist-based `./client` export and no `./experimental/plugin` export, `files` without `!dist/client`/`npm-shrinkwrap.json`, the fork `build`/`build:binary`/`copy-assets`/`copy-binary-assets` scripts (pty build, Bun compile assets, codemode sidecar, native prebuilds), the runtime dependency set the fork bundles (`@anthropic-ai/claude-agent-sdk`, `@code-yeongyu/senpi-codemode`, `@earendil-works/pi-pty`, `@earendil-works/pi-client`/`pi-protocol` as runtime deps, MCP SDK, jsdom, held `openai 6.26.0`/`@anthropic-ai/sdk 0.123.0`/`signal-exit 3.0.7`), `bundledDependencies`/`bundleDependencies` incl. `@earendil-works/chord`, `private: true`, Node `>=24.0.0`, `typescript 7.0.2`, `vitest 4.1.11`; upstream's Chord dependency and D-Q bumps (`diff 9.0.0`, `highlight.js 11.12.0`, `hosted-git-info 10.1.1`, `marked 18.0.11`, `grok-mermaid 0.2.3`) were adopted.
- `packages/coding-agent/install-lock/package.json`: generated installer manifest named `@code-yeongyu/senpi-install` `2026.9.12` depending on `@code-yeongyu/senpi 2026.9.12`, with the fork overrides (`protobufjs 7.6.5`, `rimraf 6.1.3`, `gaxios.rimraf`, `@hono/node-server 2.1.1`) and Node `>=24.0.0`.
- `packages/coding-agent/tsconfig.build.json`: adds `@earendil-works/pi-client`, `pi-protocol` and `pi-pty` dist type paths and excludes the generated app-server protocol sources, while keeping `src/experimental` and `src/cli/experimental` out of the stable build (Q-C).
- `packages/coding-agent/vitest.config.ts`: fork `setupFiles`, CI-only `forks` pool with two workers and a 20 s teardown, and source aliases for `pi-ai/node/provider-scope`, `pi-pty`, `pi-client` and `pi-protocol`.

### Why

- The published product is `senpi`, a self-contained tarball with bundled workspaces and held SDK pins; the build config keeps experimental source out of `dist`, and the vitest config must resolve the fork's extra workspaces from source and stay stable on CI runners.

### Why an extension could not handle it

- Package identity, bundling, compiler excludes and test-runner pools are build-time configuration; nothing at runtime can alter them.

### Expected merge conflict zones

- HIGH: `packages/coding-agent/package.json` `scripts`, `exports`, `dependencies` and `files` on every upstream release.
- MEDIUM: `tsconfig.build.json` `paths`/`exclude` and `vitest.config.ts` `alias` when upstream adds workspaces.
- LOW: `install-lock/package.json` (regenerated, never hand-edited).


## 2026-10-08 - MCP SDK 1.32.1 for the OAuth issuer advisory (senpi#2940)

### What changed

- `packages/coding-agent/package.json`: `@modelcontextprotocol/sdk` pin 1.30.0 -> 1.32.1 (GHSA-6qxp-vccf-f47h). The lockfiles also resolve `proxy-addr` 2.0.8 (GHSA-jqcg-44mw-7w3h) inside the existing range. The issuer binding and redirect handling that go with it are recorded in `src/core/extensions/builtin/mcp/changes.md`.

### Why

- 1.30.0 can send saved OAuth credentials to an authorization server the MCP server chooses; the shipped-dependency audit flags it high.

### Why an extension could not handle it

- The SDK version is a package dependency pin; nothing at runtime can change it.

### Expected merge conflict zones

- MEDIUM: `packages/coding-agent/package.json` `dependencies` when upstream moves the MCP SDK pin.
