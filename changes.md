# changes — senpi-monorepo root

## 2026-12-10 - The protobufjs override moves to 7.6.6 (senpi#8492)

### What changed

- `package.json`: the `protobufjs` override moves from 7.6.5 to 7.6.6. `package-lock.json` and `bun.lock` change only the protobufjs entry.

### Why

- protobufjs 7.6.5 is affected by GHSA-vr58-973w-rrxh and GHSA-85hq-9rm8-3w8q, published 2026-12-09, which turned the scheduled npm audit on `main` red (senpi#8491). 7.6.6 is the patched release, so no audit exception is needed.

### Why an extension could not handle it

- Dependency overrides and lockfiles are not extension surfaces.

### Expected merge conflict zones

- LOW: the `protobufjs` line in the root `overrides` block and its lockfile entries.

## 2026-12-07 - EQ record guard counts a failed golden once and takes --leave-unrecorded rest (senpi#8235)

### What changed

- `.agents/skills/senpi-qa/scripts/lib/equivalence-deferred.mjs`: `summarizeRun` counts a golden left unrecorded because its own case failed as that one failure, and fails a run in which no selected case executed. `unrecordedGoldens` honours `LEAVE_UNSELECTED` (`--leave-unrecorded rest`), leaving every golden the run did not select.
- `.agents/skills/senpi-qa/scripts/scenarios/fused-equivalence-qa.mjs`: the header documents `--leave-unrecorded rest`.

### Why

- The record-guard review found a double count in the summary line, a run with every case deferred or skipped passing, and a single-case re-record having to list every other golden (#5215).

### Why an extension could not handle it

- The fused-equivalence QA harness is repository tooling, not runtime behavior.

### Expected merge conflict zones

- LOW: `unrecordedGoldens` and `summarizeRun` in `equivalence-deferred.mjs`.

## 2026-12-06 - Patch ws and node-forge overrides (senpi#8210)

### What changed

- `package.json`: pin the `ws` override to 8.23.1 and both scoped `node-forge` overrides to 1.4.4. Regenerate `package-lock.json`, `bun.lock`, and the coding-agent installer lock.

### Why

- `package.json`: the previous pins were affected by GHSA-37g9-w4hg-h9qr and GHSA-w73w-hhm4-q25p (senpi#8209). Both dependencies have published patches, so no audit exception is needed.

### Why an extension could not handle it

- `package.json`: the root manifest controls dependency resolution before extensions load.

### Expected merge conflict zones

- LOW: `package.json` `overrides`; regenerate the lockfiles after resolving any conflict.

## 2026-12-01 - execa's cross-spawn copy moves past GHSA-ghv9-86vm-4v8m (senpi#7948)

### What changed

- `package.json` `overrides`: new scoped entry `execa > cross-spawn` 6.0.7. The lockfiles (`package-lock.json`, `bun.lock`) are regenerated to match.

### Why

- GHSA-ghv9-86vm-4v8m (critical): cross-spawn <6.0.7 and >=7.0.0 <7.1.0 allow command injection on Windows when spawning batch files. The dev-only `shelljs -> execa@1.0.0` chain requires `cross-spawn ^6.0.0` and resolved 6.0.6; no execa 1.x release moves it, so the override pins the patched 6.x release inside the range execa declares.

### Why an extension could not handle it

- Dependency resolution for the monorepo is set by the root manifest.

### Expected merge conflict zones

- LOW: the `execa` block in the root `overrides`; the lockfiles regenerate on any conflict.

## 2026-12-06 - ws and node-forge overrides move to their patched releases (senpi#8209)

### What changed

- `package.json` `overrides`: `ws` 8.21.3 -> 8.23.1, and the scoped `node-forge` pins under `@anthropic-ai/sandbox-runtime` and `@earendil-works/gondolin` 1.4.3 -> 1.4.4. `package-lock.json`, `bun.lock` and `packages/coding-agent/install-lock/package-lock.json` are regenerated to match; only the `ws` and `node-forge` entries change.

### Why

- GHSA-37g9-w4hg-h9qr (high) covers ws `>=8.0.0 <8.23.0`, and the root override held the copy that `openai` and `@google/genai` resolve (`^8.18.0`) at 8.21.3. GHSA-w73w-hhm4-q25p covers node-forge `<=1.4.3`; it failed `scripts/npm-audit-gate.mjs` through the `@anthropic-ai/sandbox-runtime` finding, where only the zod advisory is excepted. Both have published fixes inside their dependents' ranges, so no audit exception is added.

### Why an extension could not handle it

- Dependency resolution for the monorepo is set by the root manifest.

### Expected merge conflict zones

- LOW: the `ws` line and the two `node-forge` lines in the root `overrides`; the lockfiles regenerate on any conflict.

## 2026-11-22 - The root type check refuses an older Bun instead of recursing (senpi#4783)

### What changed

- `package.json`: the `check` script type-checks through `node scripts/bun-check.mjs` instead of bare `bun check --no-script`.
- `scripts/bun-builtin.mjs`: one Bun >= 1.4.4 probe and runner for the `bun fmt` and `bun check` builtins; `scripts/bun-fmt.mjs` and the new `scripts/bun-check.mjs` wrap it.

### Why

- A Bun older than 1.4.4 resolves `bun check` to the package's own `check` script, which re-enters itself forever.

### Why an extension could not handle it

- Root package scripts and repository tooling are outside the extension surface.

### Expected merge conflict zones

- LOW: the root `check` script in `package.json`.

## 2026-12-01 - CI blocks a direct PostHog sink (senpi#7932)

### What changed

- `package.json`: `check:posthog` runs `scripts/check-posthog-sinks.mjs` and its test, and `npm run check` runs it. The check fails on a PostHog SDK import, ingest host or endpoint, or project key in tracked source; its allowlist is empty.

### Why

- Product events reach PostHog only through the omo collector (code-yeongyu/oh-my-openagent#15976). Senpi has no PostHog sink today; the check keeps it that way.

### Why an extension could not handle it

- It is a repository CI check, not runtime behaviour.

### Expected merge conflict zones

- LOW: `package.json` `scripts.check`.

## 2026-11-30 - The native PTY adapter hands an unset env name to the addon as `null` (senpi#7901)

### What changed

- `packages/pty/src/session-native.ts`: `getNativeSessionFactory` passes the addon an env whose `undefined` entries are `null`, since napi skips an `undefined` property and the name would never reach `env_remove`.
- The checked-in `packages/pty/native/prebuilds/darwin-arm64/senpi_pty.darwin-arm64.node` is NOT changed here: only CI-built prebuilds may land, so until that binary is refreshed from this crate source a darwin-arm64 checkout (and the standalone darwin-arm64 archive, which `scripts/build-binaries.sh` builds from it) still ignores the `null`; npm releases stage CI-built prebuilds and carry the fix.

### Why

- Without both, the native PTY backend cannot withhold a name the engine process inherited, so engine-only names reached native PTY bash sessions.

### Why an extension could not handle it

- The PTY facade and its native addon are packages, not extension surfaces.

### Expected merge conflict zones

- LOW: `packages/pty/src/session-native.ts` (the two factory returns in `getNativeSessionFactory`).

## 2026-11-29 - The root workspace declares zod for its script tests (senpi#7792)

### What changed

- `package.json` `devDependencies`: adds `zod` 4.6.7, the version the lockfiles already resolve. `package-lock.json` and `bun.lock` gain only that root entry.
- `knip.jsonc`: the eight root-workspace ignores for script files that import undeclared `zod` are removed.

### Why

- `scripts/` belongs to the root workspace, and ten script files import `zod` there. Two of them, added with the global default extension tests, had no ignore, so `npm run knip:check` failed on `main` (senpi#7792). Declaring the dependency fixes all ten instead of adding two more ignores.

### Why an extension could not handle it

- This is the repository's own manifest and static check configuration.

### Expected merge conflict zones

- LOW: the last lines of the root `package.json` `devDependencies` block; the lockfiles regenerate on any conflict.

## 2026-11-13 - The root test script runs coding-agent alongside the other workspaces (senpi#6649)

### What changed

- `package.json`: root `test` is `npm run test:scripts && node scripts/run-workspaces.mjs --if-present --alongside packages/coding-agent test`; the new `test:serial` keeps the previous strictly sequential command (`... run-workspaces.mjs --if-present test`) as the reference run.

### Why

- A local whole-suite run took about 59 minutes on 8 cores, and the other workspaces' roughly 500 s ran while no coding-agent test ran. Running them next to coding-agent uses the cores coding-agent's own pool leaves idle (senpi#6646).

### Why an extension could not handle it

- The root `test` script is repository tooling, not runtime behavior; no extension hook runs the test suite.

### Expected merge conflict zones

- LOW: the `test` / `test:serial` lines of the root `package.json` `scripts` block.

## 2026-11-15 - Vitest resolves the pi-agent-core read-folders subpath from source (senpi#6740)

### What changed

- `vitest.base.ts`: `agentReadFolders` source path and the `@earendil-works/pi-agent-core/read-folders` alias.

### Why

- The new subpath is imported by coding-agent source that tests load.

### Why an extension could not handle it

- Root test resolution is repository infrastructure.

### Expected merge conflict zones

- LOW: the `workspaceSourcePaths` list and the alias list.

## 2026-11-13 - The hono and @hono/node-server overrides move past their npm audit advisories (senpi#6624)

### What changed

- `package.json` `overrides`: `hono` 4.13.11 -> 4.13.18 and `@hono/node-server` 2.1.3 -> 2.1.8. The lockfiles (`package-lock.json`, `bun.lock`) are regenerated to match.

### Why

- hono <=4.13.15 carries GHSA-4m76-xfj5-7975, GHSA-h7mg-cq63-vhpq, GHSA-3gg2-335m-rxc6 (low), GHSA-46wx-v44x-9hh2 and GHSA-4h7h-rv7c-7m2v (first fixes in 4.13.16). 4.13.17 additionally sits inside four medium advisories published in the hono repository's own security advisories on 2026-11-11 and named in the v4.13.18 release notes: GHSA-h25j-2p75-qj33 (>=4.13.16 <=4.13.17; mount forwards a wrong path with a custom getPath), GHSA-74fm-fwc7-3fwp (>=4.13.11 <=4.13.17; serveStatic with allowPercentInPath decodes twice), GHSA-39q9-qp46-w8xg (>=4.12.16 <=4.13.17; bodyLimit keeps every transfer chunk) and GHSA-92p4-j3wq-jmqx (>=4.5.1 <=4.13.17; validator skips on Content-Type parameter formatting). All four are patched in 4.13.18, which is past `min-release-age=2` (published 2026-11-11T08:54:02Z). These ids are not yet in the GitHub global advisory database, so `npm audit` is silent on 4.13.17 today; the same database lag turned GHSA-4m76-xfj5-7975 red 11 days after its repo publication, so the scheduled audit would flag 4.13.17 within days. `@hono/node-server` <2.1.6 carries GHSA-qv5m-9pm6-hqp3 and GHSA-jpvv-r467-5p4w (fixed in 2.1.6), and >=2.1.3 <2.1.7 carries GHSA-fj57-4f93-cfw6 (serveStatic with allowPercentInPath decodes the path twice; published in the node-server repository's advisories on 2026-11-11), so the floor is 2.1.7+ and the override takes 2.1.8. Both were flagged by the scheduled npm audit workflow; the overrides pinned the vulnerable versions exactly, so `npm audit fix` could not move them.

### Why an extension could not handle it

- Dependency resolution for the monorepo is set by the root manifest.

### Expected merge conflict zones

- LOW: the two override lines in `package.json`; the lockfiles regenerate on any conflict.

## 2026-11-12 - Root overrides pin the MCP SDK's zod to 4.6.7 in every lockfile (senpi#6497)

### What changed

- Root `package.json` `overrides`: `@modelcontextprotocol/sdk` takes `zod` 4.6.7. `package-lock.json` is refreshed under that override (`npm update zod --package-lock-only`, which `npm install --package-lock-only` alone did not apply to an existing lockfile): zod 4.6.7 is the hoisted root copy, `@anthropic-ai/sandbox-runtime` keeps its 3.25.76 nested, and the knip and coding-agent nested copies dedupe into the root. `bun.lock` already had this layout; `packages/coding-agent/install-lock/package-lock.json` is regenerated from the root lockfile.

### Why

- `npm ci` (CI shards, the standalone binaries' `scripts/build-binaries.sh`) and the npm release install resolve the MCP SDK's `zod/v4` through this lockfile; with the root copy at 3.25.76 every one of them reached a 4.0.0 core. The refreshed lockfile gives npm and bun installs the same zod for the MCP SDK, so the esbuild bundle, the `bun build --compile` binaries and a developer's `npm ci` tree all carry one 4.6.7.

### Why an extension could not handle it

- Install resolution is repo-level.

### Expected merge conflict zones

- LOW: the root `overrides` block; the `node_modules/zod` entries in `package-lock.json`.

## 2026-11-11 - Workspace wiring for the realm-registry helper and the realm census check (omo#12965)

### What changed

- `package.json`: adds `check:realm-census` and runs it at the end of `check`.
- `tsconfig.json`, `vitest.base.ts`: map `@earendil-works/pi-realm-registry` to its source for type checks and tests.
- `packages/realm-registry/tsconfig.build.json` (new): the build configuration of the helper package, the same shape as the other leaf packages'.

### Why

- The helper is a new workspace package every engine package imports, and the census has to run wherever `bun run check` runs.

### Why an extension could not handle it

- Root build and check configuration is not an extension surface.

### Expected merge conflict zones

- LOW: the `check` script chain in `package.json` and the alias lists.

## 2026-11-11 - The node-forge override moves to 1.4.3 (senpi#6402)

### What changed

- `package.json` `overrides`: node-forge 1.4.2 -> 1.4.3 for both `@earendil-works/gondolin` and `@anthropic-ai/sandbox-runtime`. The lockfiles are regenerated to match.

### Why

- node-forge <=1.4.2 carries GHSA-6889-vf6x-f3g5, GHSA-w4xr-hqv8-ch44, GHSA-6cv4-p8m7-4r25 and GHSA-j8rw-jp99-435v, all patched in 1.4.3 (published 2026-11-04, past `min-release-age=2`). npm reported no fix only because the override pinned 1.4.2 exactly.

### Why an extension could not handle it

- Dependency resolution for the monorepo is set by the root manifest.

### Expected merge conflict zones

- LOW: the two node-forge lines in the `overrides` block; the lockfiles regenerate on any conflict.

## 2026-11-11 - Root overrides move to the patched qs, fast-uri, ip-address, express-rate-limit and body-parser (senpi#6395)

### What changed

- `package.json` `overrides`: qs 6.16.0 -> 6.16.2, fast-uri 3.1.8 -> 3.1.9, ip-address 10.7.2 -> 10.7.6, express-rate-limit 8.7.0 -> 8.7.3, and a new body-parser 2.4.0 override. `package-lock.json`, `bun.lock` and `packages/coding-agent/install-lock` are regenerated to match.

### Why

- `npm audit --omit=dev --audit-level=moderate` failed on main (GHSA-27r3-jxmh-p828, GHSA-6pq8-jhm2-2vcw, four fast-uri advisories, GHSA-rxp7-6hxx-x8q5). The overrides pinned the vulnerable versions exactly, so `npm audit fix` could not move them. Each target is the smallest fixed version inside its current major that the repo's `min-release-age=2` allows (express-rate-limit 8.7.4 is too new; 8.7.3 is enough, because it was flagged only via ip-address).

### Why an extension could not handle it

- Dependency resolution for the whole monorepo is set by the root manifest and its lockfiles.

### Expected merge conflict zones

- LOW: the `overrides` block in `package.json`; the lockfiles regenerate on any conflict.

## 2026-11-09 - The sqlite-bun package carries the complete bun:sqlite declaration (senpi#6255)

### What changed

- `packages/session-backends/sqlite-bun/src/bun-sqlite.d.ts`: the `bun:sqlite` `Database` class is now declared here, exactly once, with the full surface the workspace uses (constructor, `exec`/`close`, `prepare`, `query`, `transaction`); the file previously only merged in the query/transaction members. `prepare` is carried over from the declaration this move replaces, which upstream's endpoint-reservation store uses.
- `packages/session-backends/sqlite-bun/src/index.ts`: references `./bun-sqlite.d.ts` so the ambient declaration ships with the package entry point and a standalone consumer type-checks an import of the package.

### Why

- The class lived in `packages/coding-agent/src/modes/rpc/bun-sqlite.d.ts`, which is not part of the published tarball, so a temp project installing only the packed tarball (+ TypeScript) failed with `TS2307: Cannot find module 'bun:sqlite'` from the package's own sources (senpi#5996).

### Why an extension could not handle it

- The declaration is a compile-time property of the published package's own sources; no extension event sees it.

### Expected merge conflict zones

- LOW: `bun-sqlite.d.ts` (the single `bun:sqlite` declaration) and the `/// <reference>` line in `src/index.ts`.

## 2026-11-10 - Remove stale OAuth export audit entries (senpi#2861)

### What changed

- `knip.jsonc`: remove the obsolete `oauth-provider.ts` mapping for `freezeGrantAttribution` and `tokenExpiresAt`, together with its associated comment.

### Why

- `knip.jsonc`: the OAuth helper extraction removed these exports from the provider, so retaining their old unused-export entries fails the existing audit.

### Why an extension could not handle it

- `knip.jsonc`: the export audit is repository tooling outside the extension runtime.

### Expected merge conflict zones

- LOW: the removed OAuth provider mapping and its comment in `knip.jsonc`.

## 2026-11-03 - Type checking and vitest resolve the machine-ops workspace from source (senpi#5592)

### What changed

- `tsconfig.json`: paths for `@code-yeongyu/senpi-machine-ops`, `/in-process-holder` and `/conformance` to the package sources.
- `vitest.base.ts`: the same three aliases, so every package's tests load the sources.

### Why

- A remote machine executor and the agent's own tools must share one implementation of file and process operations, their limits and their permission checks. The shared layer is the new engine-free workspace package `packages/machine-ops` (`@code-yeongyu/senpi-machine-ops`), which imports nothing from `packages/agent` or `packages/coding-agent`.

### Why an extension could not handle it

- Root type-check and test resolution are repository infrastructure.

### Expected merge conflict zones

- LOW: the `paths` block in `tsconfig.json`; `workspaceSourcePaths` and the alias list in `vitest.base.ts`.

## 2026-11-01 - Fixed node-forge and undici in the sandbox and gondolin example extensions (part of senpi#4820)

### What changed

- `package.json` `overrides`: `@earendil-works/gondolin` now pins `node-forge` 1.4.2 beside `undici` 6.29.1 (was 6.28.1), and a new `@anthropic-ai/sandbox-runtime` entry pins `node-forge` 1.4.2. `package-lock.json`, `bun.lock` and the two examples' own `package-lock.json` files resolve node-forge 1.4.2 and gondolin's undici 6.29.1.

### Why

- The private `pi-extension-sandbox` and `pi-extension-gondolin` workspaces pulled node-forge 1.4.0 (GHSA-86w9-cpqp-85rv and eleven more) and undici 6.28.1 (eight advisories), which the root `npm audit --omit=dev` counts in the scheduled audit job. Both parents accept the fixed releases (node-forge `^1.4.0` / `^1.3.3`, undici `^6.21.0`).

### Why an extension could not handle it

- Dependency overrides are root workspace configuration outside the extension runtime.

### Expected merge conflict zones

- LOW: the `@earendil-works/gondolin` and `@anthropic-ai/sandbox-runtime` entries in the root `overrides` block, and the lockfile hunks for node-forge and gondolin's nested undici.

## 2026-11-03 - Format with bun fmt instead of oxfmt (senpi#5573)

### What changed

- `package.json`: `fmt` and `fmt:check` run `node scripts/bun-fmt.mjs` (`bun fmt --no-script`, with `--check` for the gate) in place of `oxfmt`; the `oxfmt` devDependency is removed.

### Why

- Bun 1.4.4, already pinned in CI, formats with the same `.oxfmtrc.json` and produced byte-identical output on all 7,965 files, 2.4x faster (senpi#5572).

### Why an extension could not handle it

- Repository scripts and dev dependencies are not extension surfaces.

### Expected merge conflict zones

- LOW: the `fmt` / `fmt:check` script lines and the devDependencies block of the root `package.json`.

## 2026-10-31 - Drop findSlot from knip's pre-existing unused exports (part of senpi#4600)

### What changed

- `knip.jsonc`: `findSlot` leaves the `preprocessorOptions.preExistingExports` entry for `packages/ai/src/auth/pool/slots.ts` and its comment; the other four names stay.

### Why

- Since senpi#4603, `packages/coding-agent/src/core/credential-account-unblock.ts` imports `findSlot`, so knip no longer reports it and `scripts/knip-preexisting-exports.test.mjs` failed on main.

### Why an extension could not handle it

- The knip configuration is repository tooling outside the extension runtime.

### Expected merge conflict zones

- LOW: the `packages/ai/src/auth/pool/slots.ts` line and its comment in `knip.jsonc`.

## 2026-10-29 - Use Bun for no-emit type checking (senpi#4770)

### What changed

- The root `check` script runs `bun check --no-script --all -p` for `tsconfig.json` and `scripts/tsconfig.json`.

### Why

- Use the pinned Bun checker while preserving the checked projects and type-error failures. `--no-script` prevents dispatching the root `check` script recursively.

### Why an extension could not handle it

- Repository validation runs outside the extension runtime.

### Expected merge conflict zones

- LOW: the two type-check commands in the root `package.json` `check` script.

## 2026-10-27 - knip dead-code check (senpi#4421)

### What changed

- `package.json`: a new `knip:check` script runs `knip`, and `knip` is pinned exactly at 6.43.0 in `devDependencies`. `package-lock.json` and `bun.lock` were refreshed through `bun run refresh-lock`.
- `knip.jsonc`: new config. The `types`/`nsTypes` rules are off. Run-by-path scripts get an explicit `entry`, including every `.agents/skills/senpi-qa/scripts/**` driver, and each workspace has its own config. Findings already on main are scoped ignores, each with a `pre-existing at origin main aceb1cc1d9` reason.
- `knip.jsonc` with `scripts/knip-preexisting-exports.ts`: no unused export is ignored file-wide on our own files. The 1262 pre-existing unused exports in 717 files are listed by (file, export) under `preprocessorOptions.preExistingExports`, each with its reason, and the `preprocessor` drops only those pairs, so a new unused export in the same file still fails `knip:check`. File-wide `"exports"` remains only for the generated protobuf-es files, with a comment saying so; the vendored pi-codemode `runtime/prelude-source.ts` carries senpi changes and no byte pin, so its two exports are named like any other file's. The preprocessor is a byte-identical copy of sisyphuslabs/omo-relay-daemon's (daemon main 757e46e0b6, from daemon#123); `scripts/knip-preexisting-exports.test.mjs` pins its sha256, unit-tests it, and fails when a listed export is no longer reported.
- `knip.jsonc`: knip export-checks an entry only when it comes from a workspace's `entry` list in a workspace with `includeEntryExports`; a file it resolves only from a package.json script, a CI workflow `run:` line or a tool config stays unchecked. All 11 workspaces with an `entry` list now set `includeEntryExports`, the files knip resolves that no `entry` glob covered (vitest setup and reporter files, the tui `--import` setup) are listed by name, and named lines a glob in the same list already matched are gone (knip's resolved entry set is identical without them). Existing exports this surfaces are listed by name like every other pre-existing unused export (below);
- `scripts/knip-entry-exports.test.mjs` with `scripts/knip-entry-table.test-support.mjs` and `scripts/knip-probe.test-support.mjs`: the probe table is knip's own resolved entry list (one programmatic knip run that records every file knip adds as an entry and how), not a parser of our own. A coarse scan of package.json scripts and workflow lines can only add: a file it sees run by path that knip does not list as an entry fails the test by name. The test then appends one unused export to every table file in a temp copy (used only through its real path, since macOS `tmpdir()` is a symlink), runs knip once with the exact `knip.jsonc` CI runs, and fails when any probe goes unreported outside the files knip's own ignore matcher covers.
- `scripts/check-knip-export-coverage.mjs`: knip export coverage never shrinks. It probes every source file in a temp copy, runs knip with this tree's `knip.jsonc` and with the base branch's (or the branch's first `knip.jsonc` when the base has none), and fails naming every file the base export-checked that this config does not.

### Why

- oxlint catches unused variables inside a file. It cannot see a file nothing imports, an export nobody consumes, or a dependency nothing uses (senpi#4419).

### Why an extension could not handle it

- Repository tooling that runs before any agent code exists.

### Expected merge conflict zones

- LOW: the root `scripts` and `devDependencies` blocks in `package.json`. Upstream pi-mono has no knip, so on a sync keep `knip:check` and the pin.

## 2026-10-22 - Replace Biome with oxlint and oxfmt (senpi#3976)

### What changed

- `biome.json`: removed. `.oxlintrc.json` and `.oxfmtrc.json` take over, scoped to the same 6,393 files through negated ignore patterns; the tab/3/120 layout carries over through `oxfmt --migrate=biome`.
- `package.json`: `check` runs `npm run lint` (`oxlint --deny-warnings`), `npm run fmt:check` (`oxfmt --check`) and `npm run lint:ratchet` in place of `biome check --error-on-warnings .`; `check:fix` runs `npm run fmt` and `oxlint --fix` first. `@biomejs/biome` is replaced by exact pins of `oxlint` 1.89.0, `oxfmt` 0.74.0 and `oxc-parser` 0.148.0. Every type-aware rule is set off in `.oxlintrc.json` (lint runs without `--type-aware`, so an enabled one would be skipped silently).

### Why

- Sisyphus Labs moved every repository to the oxc toolchain (approved 2026-10-20). The per-file ratchet stops new `any`, `@ts-` comments and non-null assertions while the existing ones are rewritten later.

### Why an extension could not handle it

- The lint and format toolchain runs before any agent code exists.

### Expected merge conflict zones

- The `check` script chain and root `devDependencies` in `package.json`. Upstream pi-mono still uses Biome: on a sync, keep this repository's oxc scripts and pins and do not restore `biome.json`.


## 2026-10-22 - hono and @hono/node-server overrides for GHSA-5r4p-p66f-jhc7 and GHSA-rmxm-3fg6-px4f

### What changed

- `package.json`: the root `overrides` block moves `hono` from 4.13.8 to 4.13.11 and `@hono/node-server` from 2.1.1 to 2.1.3; `package-lock.json`, `bun.lock` and the coding-agent install lock resolve both versions.

### Why

- GHSA-5r4p-p66f-jhc7 (`hono`) and GHSA-rmxm-3fg6-px4f (`@hono/node-server`), both moderate: `serveStatic` decoded the request path twice, so middleware guarding static paths could be bypassed. `hono` and `@hono/node-server` each ship a `serveStatic`, and both arrive through the `@modelcontextprotocol/sdk` subtree the fork does not declare, so both pins move.

### Why an extension could not handle it

- Dependency resolution is read by the package manager before any extension is loaded.

### Expected merge conflict zones

- The root `overrides` block in `package.json` and the matching lockfile entries, if another override bump lands first.

## 2026-10-21 - Quarantine the agent dir for every test process (senpi#3867)

### What changed

- `packages/coding-agent/vitest.config.ts`, `packages/senpi-codemode/vitest.config.ts`: each calls `quarantineVitestAgentDir()` (fork-only `scripts/vitest-agent-dir-quarantine.mjs`) before its config is built. A Vitest run that `scripts/run-tests.mjs` did not already quarantine (the codemode gate calls Vitest directly) gets a temp `SENPI_CODING_AGENT_DIR` under `tmpdir()`. Every inherited `*_CODING_AGENT_DIR` lane is dropped, `SENPI_TEST_AGENT_DIR_GUARD=1` arms the guard for that process tree, and the dir is removed on exit. `scripts/run-tests.mjs` applies the same helper (fork-only `scripts/test-agent-dir.mjs`) to each run's owned temp root. The shared `vitest.base.ts` is untouched, because the evals configs import it and must read the real agent dir.

### Why

- senpi#3867: `getAgentDir()` throws in a senpi test run when it resolves the real agent dir. Kernels, compiled binaries and other children that tests spawn inherited no quarantined dir, so they resolved, and could write, the real one.

### Why an extension could not handle it

- Test-process environment is fixed before any agent code or extension loads.

### Expected merge conflict zones

- The import block and the line before `export default mergeConfig(` in both `vitest.config.ts` files.

## 2026-10-17 - Pin TypeScript type roots to the repository (senpi#3482)

### What changed

- `tsconfig.base.json`: `typeRoots` is pinned to the repository's own `node_modules/@types` and `node_modules`, next to the existing `types: ["node"]`.

### Why

- With only `types`, TypeScript also looks for `@types` packages in every ancestor directory, so a checkout below a folder with its own `node_modules/@types/node` (for example `~/node_modules`) could typecheck against that copy instead of the repository's. The type roots resolve relative to this file, so every package config that extends it reads types only from the checkout.

### Why an extension could not handle it

- The TypeScript project configuration is read by the compiler before any agent code exists.

### Expected merge conflict zones

- The `compilerOptions` block of `tsconfig.base.json`. Keep `typeRoots` next to `types` when upstream changes either.

## 2026-10-10 - Isolate test-process temp directories (senpi#3064)

### What changed

- `package.json`: script tests run under the temp-owning test launcher.
- `packages/agent/package.json`, `packages/ai/package.json`, `packages/chord/package.json`, `packages/client/package.json`, `packages/coding-agent/package.json`, `packages/evals/package.json`, `packages/protocol/package.json`, `packages/pty/package.json`, `packages/senpi-codemode/package.json`, `packages/server/package.json`, `packages/session-backends/sqlite-node/package.json`, `packages/telemetry/package.json`, `packages/tui/package.json`: package test commands retain their arguments while launching under private temporary storage.
- `.github/workflows/ci.yml`, `.github/workflows/releasability.yml`: direct Vitest/Bun test invocations use the same launcher and enable its post-exit temp leak guard.

### Why

- The launcher must set TMPDIR before Vitest constructs its core transform-copy cache, and CI must exercise the same cleanup contract as local package tests.

### Why an extension could not handle it

- Package scripts and CI workflows execute before any agent extension is loaded.

### Expected merge conflict zones

- Test scripts and CI commands. Preserve the selected runtime, reporters, shards and forwarded arguments when merging.

## 2026-10-04 - Biome skips the vendored pi codemode runtime (codemode plan node 18, part 1)

### What changed

- `biome.json`: `packages/senpi-codemode/src/kernels/sandbox/vendor/**` and `packages/senpi-codemode/test/sandbox/vendor/**` are excluded from formatting and lint.

### Why

- Those files are upstream's source and test, kept byte-identical (apart from an attribution header) so their provenance stays checkable against the release and a future sync re-applies only the marked local blocks. Formatting them would rewrite every line.

### Why an extension could not handle it

- This is repository tooling configuration.

### Expected merge conflict zones

- LOW: the `files.includes` list in `biome.json`.

## 2026-09-30 - Sync with upstream v0.99.1 (6a4af07d6): paths divergent from the new pin

### What changed

- `packages/pty/tsconfig.build.json`: the fork's own build config for `packages/pty` (present since before the previous pin, not in the pinned upstream tree). Git rename detection pairs it with upstream's `packages/codemode/tsconfig.build.json`, which this sync does not add (Exclusion list), because the two files are byte-identical.

### Why

`packages/pty` is a fork-only package; its build config matches the generic package template upstream also uses. The rename pairing is a content match, not an upstream ownership.

### Why an extension could not handle it

Workspace build configuration is read by `scripts/build-all.mjs` before any runtime or extension loads.

### Expected merge conflict zones

- NONE for this path; a future upstream change to `packages/codemode/tsconfig.build.json` stays excluded by `.github/agent/upstream-exclusions.txt`.

## 2026-09-30 - Sync with upstream v0.99.1 (6a4af07d6): manifests, build and check scripts

### What changed

- `biome.json`: `biome.json`: adopted the model-catalog-protocol includes and the `scripts/biome/model-type-comparison.grit` plugin; `packages/agent/examples/**` include not added.
- `package.json`: Root `package.json`: fork scripts kept (`build-all.mjs` build, the fork `check` chain with conflict-marker/bun-lock/install-lock/claude-sdk-platform-lock gates, `run-workspaces.mjs` launchers, `refresh-lock`, `preinstall`); devDependencies kept (biome 2.5.14, @types/node 26.6.2, typescript 7.0.2, @typescript/typescript6, tsx 4.23.13, vitest + @vitest/coverage-v8 5.0.1). Adopted from upstream: `generate:models` runs generate-models only (the `generate-image-models` chain dropped for the D-3 image-model unification), and `test:scripts` also runs the adopted upstream `scripts/model-catalog-protocol.test.ts`. Not adopted: codemode/mcp/durable build phases, the tsx removal. `packages/ai/package.json`: `openai` 6.26.0 -> 7.19.0 (hold lifted, D-10); `generate-image-models` script and its `prepublishOnly` step removed (D-3 ADOPT form; task 28 restores both from OURS if the D-3 fallback is taken). Version, internal ranges, fork scripts and deps unchanged. `packages/agent/package.json`: `@earendil-works/chord` exact 0.85.1 -> 0.99.1 (D-12, chord moves to upstream 0.99.1); adopted upstream `./experimental/pico3` export and `build: tsc`; bench scripts keep tsx. `packages/coding-agent/package.json`: `@earendil-works/chord` exact 0.99.1 (D-12); no `@earendil-works/pi-codemode` / `pi-mcp` and no `quickjs-wasi` (upstream codemode runtime, D-2); fork build/binary/copy-assets scripts kept (no codemode worker entry). `packages/tui/package.json`: version OURS; adopted `build: tsc`.
- `pi-test.ps1`: `pi-test.sh`, `pi-test.ps1`: fork tsx launcher kept (D-11).
- `pi-test.sh`: `pi-test.sh`, `pi-test.ps1`: fork tsx launcher kept (D-11).
- `tsconfig.base.json`: `tsconfig.base.json`: OURS (no `verbatimModuleSyntax`, decorator options kept).
- `tsconfig.json`: `tsconfig.json`: fork paths kept, no codemode/mcp/durable paths; adopted the `@earendil-works/pi-agent-core/experimental/pico3` path and `scripts/model-catalog-protocol{,.test}.ts` in `include`. `packages/agent/examples/**` not added (its only content is the excluded mcp-codemode example).
- `vitest.base.ts`: `vitest.base.ts`: adopted the `@earendil-works/pi-ai/api/*` alias; codemode/mcp aliases not added.

### Why

- The fork builds through `scripts/build-all.mjs` and runs sources with tsx (D-11); upstream's plain-node source execution and TypeScript-7 script rewrites are mechanism changes the fork already covers.
- Upstream codemode, MCP, tool-search and durable are excluded (D-2, D-7), so their workspace packages, dependencies, build phases, tsconfig/vitest aliases and smoke checks stay out.
- The `openai` 6.26.0 hold had no failing check behind it and the adopted upstream OpenAI adapters target 7.19.0 (D-10).
- chord follows upstream 0.99.1 with exact pins (D-12, check:pinned-deps).

### Why an extension could not handle it

Workspace manifests, tsconfig and build/check scripts are repository build infrastructure, outside any runtime extension.

### Expected merge conflict zones

Every path listed above conflicts again where upstream edits the hunks named in its line; the fork-kept constructs named there are the anchors to preserve.

## 2026-09-30 - Sync with upstream v0.99.1 (6a4af07d6): upstream features excluded on record

### What changed

Upstream paths below are not added (or stay deleted) in this sync; `.github/agent/upstream-exclusions.txt` lists them for mechanical re-exclusion after every upstream merge.

- `packages/coding-agent/examples/sdk/14-codemode-mcp.ts` (not added / kept deleted)
- `packages/codemode/package.json` (not added / kept deleted)
- `packages/codemode/src/declarations.ts` (not added / kept deleted)
- `packages/codemode/src/identifier.ts` (not added / kept deleted)
- `packages/codemode/src/index.ts` (not added / kept deleted)
- `packages/codemode/src/runtime/host.ts` (not added / kept deleted)
- `packages/codemode/src/runtime/prelude-source.ts` (not added / kept deleted)
- `packages/codemode/src/runtime/protocol.ts` (not added / kept deleted)
- `packages/codemode/src/runtime/worker.ts` (not added / kept deleted)
- `packages/codemode/src/source.ts` (not added / kept deleted)
- `packages/codemode/src/types.ts` (not added / kept deleted)
- `packages/codemode/src/wasm.ts` (not added / kept deleted)
- `packages/codemode/tsconfig.build.json` (not added / kept deleted)
- `packages/codemode/vitest.config.ts` (not added / kept deleted)
- `packages/durable/package.json` (not added / kept deleted)
- `packages/durable/src/documents.ts` (not added / kept deleted)
- `packages/durable/src/entries.ts` (not added / kept deleted)
- `packages/durable/src/env/index.ts` (not added / kept deleted)
- `packages/durable/src/env/node.ts` (not added / kept deleted)
- `packages/durable/src/env/utils/adaptive-publisher.ts` (not added / kept deleted)
- `packages/durable/src/env/utils/output-capture.ts` (not added / kept deleted)
- `packages/durable/src/env/utils/truncate.ts` (not added / kept deleted)
- `packages/durable/src/errors.ts` (not added / kept deleted)
- `packages/durable/src/harness/config.ts` (not added / kept deleted)
- `packages/durable/src/harness/context.ts` (not added / kept deleted)
- `packages/durable/src/harness/generation.ts` (not added / kept deleted)
- `packages/durable/src/harness/harness.ts` (not added / kept deleted)
- `packages/durable/src/harness/live.ts` (not added / kept deleted)
- `packages/durable/src/harness/prompt.ts` (not added / kept deleted)
- `packages/durable/src/harness/registry.ts` (not added / kept deleted)
- `packages/durable/src/harness/scheduler.ts` (not added / kept deleted)
- `packages/durable/src/harness/submissions.ts` (not added / kept deleted)
- `packages/durable/src/harness/types.ts` (not added / kept deleted)
- `packages/durable/src/harness/util.ts` (not added / kept deleted)
- `packages/durable/src/ids.ts` (not added / kept deleted)
- `packages/durable/src/index.ts` (not added / kept deleted)
- `packages/durable/src/session/forks.ts` (not added / kept deleted)
- `packages/durable/src/session/observation.ts` (not added / kept deleted)
- `packages/durable/src/session/session.ts` (not added / kept deleted)
- `packages/durable/src/session/transaction.ts` (not added / kept deleted)
- `packages/durable/src/storage/jsonl/index.ts` (not added / kept deleted)
- `packages/durable/src/storage/jsonl/node.ts` (not added / kept deleted)
- `packages/durable/src/storage/jsonl/storage.ts` (not added / kept deleted)
- `packages/durable/src/storage/memory.ts` (not added / kept deleted)
- `packages/durable/src/storage/sqlite/database.ts` (not added / kept deleted)
- `packages/durable/src/storage/sqlite/index.ts` (not added / kept deleted)
- `packages/durable/src/storage/sqlite/migrations.ts` (not added / kept deleted)
- `packages/durable/src/storage/sqlite/node.ts` (not added / kept deleted)
- `packages/durable/src/storage/sqlite/storage.ts` (not added / kept deleted)
- `packages/durable/src/tasks.ts` (not added / kept deleted)
- `packages/durable/src/testing/assertions.ts` (not added / kept deleted)
- `packages/durable/src/testing/index.ts` (not added / kept deleted)
- `packages/durable/src/testing/runner.ts` (not added / kept deleted)
- `packages/durable/src/testing/storage-benchmark.ts` (not added / kept deleted)
- `packages/durable/src/testing/storage-conformance.ts` (not added / kept deleted)
- `packages/durable/src/testing/types.ts` (not added / kept deleted)
- `packages/durable/src/types.ts` (not added / kept deleted)
- `packages/durable/tsconfig.build.json` (not added / kept deleted)
- `packages/durable/vitest.benchmark.config.ts` (not added / kept deleted)
- `packages/durable/vitest.config.ts` (not added / kept deleted)
- `packages/mcp/LICENSES/modelcontextprotocol-typescript-sdk.txt` (not added / kept deleted)
- `packages/mcp/package.json` (not added / kept deleted)
- `packages/mcp/src/auth-provider.ts` (not added / kept deleted)
- `packages/mcp/src/client.ts` (not added / kept deleted)
- `packages/mcp/src/index.ts` (not added / kept deleted)
- `packages/mcp/src/oauth/callback.ts` (not added / kept deleted)
- `packages/mcp/src/oauth/discovery.ts` (not added / kept deleted)
- `packages/mcp/src/oauth/errors.ts` (not added / kept deleted)
- `packages/mcp/src/oauth/flow.ts` (not added / kept deleted)
- `packages/mcp/src/oauth/index.ts` (not added / kept deleted)
- `packages/mcp/src/oauth/provider.ts` (not added / kept deleted)
- `packages/mcp/src/oauth/types.ts` (not added / kept deleted)
- `packages/mcp/src/protocol/content.ts` (not added / kept deleted)
- `packages/mcp/src/protocol/jsonrpc.ts` (not added / kept deleted)
- `packages/mcp/src/protocol/types.ts` (not added / kept deleted)
- `packages/mcp/src/testing/index.ts` (not added / kept deleted)
- `packages/mcp/src/transports/in-memory.ts` (not added / kept deleted)
- `packages/mcp/src/transports/stdio.ts` (not added / kept deleted)
- `packages/mcp/src/transports/streamable-http.ts` (not added / kept deleted)
- `packages/mcp/src/transports/transport.ts` (not added / kept deleted)
- `packages/mcp/tsconfig.build.json` (not added / kept deleted)
- `packages/mcp/vitest.config.ts` (not added / kept deleted)

### Why

The fork keeps one implementation per capability: its own builtin mcp, tool-search and senpi-codemode instead of upstream's codemode/MCP/tool-search built-ins and packages (plan D-2, owner default Q1); builtin cache-keepalive instead of upstream cache warming, whose default spends paid refreshes (D-5, Q3); report-bug skills instead of `/bug` uploads to Radius (D-6, Q4); no `packages/durable`, which nothing in the fork imports (D-7). Paths the fork had already deleted (core/index.ts, core/radius.ts, session-share.ts, tui latex.ts, providers/openai-codex.ts, npm-shrinkwrap.json) stay deleted.

### Why an extension could not handle it

Exclusion is a repository-level decision about which upstream files exist at all; an extension can add behavior but cannot remove files an upstream merge adds.

### Expected merge conflict zones

Every upstream release that touches these paths re-adds or modifies them: re-run `git rm -rqf --ignore-unmatch $(cat .github/agent/upstream-exclusions.txt)` after the merge and extend the list (with a dated block here) when upstream adds a new file to an excluded feature.

## Publish the real @code-yeongyu/senpi manifest, senpi#2360 (2026-09-29)

### What changed

- `package.json`: `check` no longer runs `check:shrinkwrap`; the `check:shrinkwrap` and `shrinkwrap:coding-agent` scripts are removed and `refresh-lock` no longer regenerates `publish-deps.lock.json`.

### Why

- The published senpi package declares its real dependencies now, so the publish-staging manifest that the shrinkwrap generator produced has no consumer (see `scripts/changes.md`).

### Why an extension could not handle it

- Repository scripts.

### Expected merge conflict zones

- LOW: the `check` chain and `refresh-lock` in the root `package.json` `scripts` block.

## bun.lock workspace ranges follow the manifests after a release, senpi#2352 (2026-09-29)

### What changed

- `package.json`: `check` runs the new `check:bun-lock` (`node scripts/regenerate-bun-lock-isolated.mjs --check`), and `version:patch`, `version:minor` and `version:major` refresh bun.lock through `scripts/regenerate-bun-lock-isolated.mjs` instead of an in-place `bun install --lockfile-only`.
- `bun.lock`: regenerated once; twenty stale workspace dependency ranges (`^2026.9.28-7`, and `^2026.9.28-3` in the leaf `evals`, `server` and `sqlite-node` workspaces) now match their manifests.

### Why

- Bun 1.4.2 does not reach a fixed point in one seeded `--lockfile-only` pass after a version bump: it rewrites each workspace `version` but keeps the old ranges the workspaces declare on each other. Release v2026.9.29 shipped that lock and a fresh `bun install` rewrote it. Nothing in `check` or CI ran the existing `--check` mode, so the drift was invisible.

### Why an extension could not handle it

- Repository lockfile maintenance and validation scripts.

### Expected merge conflict zones

- LOW: the `check` chain and the `version:*` lines in the root `package.json` `scripts` block.

## Remove the desktop computer-use stack, now owned by omo (2026-09-28)

### What changed

- `Cargo.toml`: the workspace keeps `crates/senpi-pty` and `crates/senpi-grep`; the ten `crates/senpi-desktop-*` members and the desktop-only dependency pins are gone, and `Cargo.lock` loses only the packages they alone pulled in.
- `tsconfig.json`: the `@code-yeongyu/senpi-desktop-{engine,prelude,protocol,service,tool}` path mappings are removed with the packages.
- `bun.lock`, `package-lock.json`: the five `packages/desktop-*` workspaces drop out.

### Why

- Computer use ships from omo (code-yeongyu/oh-my-openagent#8893). senpi keeps only the generic hooks (tool kernel preludes, tool-owned permission parsers, the `tool_search` activation event; #2178). Wave 0 (#2129) had left the engine crates, packages and CI here (senpi#2128).

### Why an extension could not handle it

- Workspace layout and toolchain configuration.

### Expected merge conflict zones

- LOW: the `members` list and `[workspace.dependencies]` in `Cargo.toml`; the `paths` block in `tsconfig.json`.

## Reject committed merge-conflict markers (2026-09-27)

### What changed

- `package.json`: `check` runs the new `check:conflict-markers` (`scripts/check-conflict-markers.mjs`), which fails on any tracked text line that opens (`<<<<<<< `), bases (`||||||| `) or closes (`>>>>>>> `) a conflict.

### Why

- Merge resolutions kept committing diff3 leftovers into trackers and changelogs (#963, #1189, and #2087's leftover in `core/changes.md`, senpi#2173).

### Why an extension could not handle it

- Repository validation gate.

### Expected merge conflict zones

- LOW: the `check` script chain in the root `package.json`.

## Resolve the desktop packages from source in the root type check (2026-09-24)

### What changed

- `tsconfig.json` `paths` maps `@code-yeongyu/senpi-desktop-{engine,prelude,protocol,service,tool}` to each package's `src/index.ts`, beside the existing workspace entries.

### Why

- The root `tsc --noEmit` in `bun run check` has to resolve the desktop packages (senpi#2128) from source, like every other workspace package. Without the mapping it reads `dist/*.d.ts`, which is missing in a fresh checkout and stale after a source edit.

### Why an extension could not handle it

- The root type check runs on the repository before any senpi extension loads.

### Expected merge conflict zones

- LOW: the `paths` block of `tsconfig.json`, where upstream adds its own workspace entries.

## Add senpi-desktop crate workspace skeletons (2026-09-25)

### What changed

- `Cargo.toml` workspace `members` now includes the ten `crates/senpi-desktop-*` computer-use crates: core, safety, session, backend-fake, backend-atspi, backend-macos, backend-x11, backend-wayland, backend-win32, and engine.
- `[workspace.dependencies]` pins the desktop native stack copied from oh-my-pi `crates/pi-natives` (image with `bmp`, png, flume, parking_lot, xcap, core-graphics, objc2*, foreign-types, tempfile, libc, x11rb, atspi, ashpd, reis, zbus, xkeysym, windows-sys, enigo, uiautomation) plus serde/serde_json/schemars/thiserror/tokio/clap/ulid/sha2 and a proptest dev pin.

### Why

- Wave 0 freezes the crate graph and exact dependency versions so later computer-use lanes compile against a locked workspace without napi or pipewire.

### Why an extension could not handle it

- Cargo workspace membership and `[workspace.dependencies]` are resolved by the Rust toolchain before any senpi extension loads.

### Expected merge conflict zones

- Root `Cargo.toml` `members` list and the `[workspace.dependencies]` table against any upstream native-crate pin bump.

## Harness state leaves the tree and cannot be tracked again (2026-09-23)

### What changed

- 541 tracked files are removed from the index and working tree: `.omo/evidence/` (478), `local-ignore/qa-evidence/` (39), `.omo/plans/` (13), `.omo/run-continuation/` (5), `.omo/ultragoal/` (3) and a root-level `.qa-evidence/` (3, from senpi#1980). `.omo/init-deep.json` stays. History is untouched.
- `.gitignore` replaces the directory rule `.omo/` with `.omo/*` plus `!.omo/init-deep.json`, so the one tracked file is no longer a tracked-but-ignored inconsistency, and adds `.qa-evidence/` and `qa-evidence/` at any depth.
- `scripts/tracked-harness-artifacts-audit.test.mjs` (root `test:scripts`) reads `git ls-files` and fails when any tracked path lives under `.omo/` (minus the allowlist), `packages/*/.omo/`, `local-ignore/`, `.qa-evidence/` or `qa-evidence/`; RED on the previous `main` tree (541), GREEN here.
- `AGENTS.md`: `local-ignore/` is described as never tracked, and the QA-receipts rule says receipts stay local and are summarized in the PR body.

### Why

- Every one of those files was added past an ignore rule that already existed; nothing in CI noticed. The sibling repository made the same decision (code-yeongyu/oh-my-openagent#8703): QA evidence is written locally and summarized in the PR, never committed.

### Why an extension could not handle it

- Repository hygiene: `.gitignore`, a scripts-level audit, and the index. No runtime is involved.

### Expected merge conflict zones

- `.gitignore` tail (the `.omo/` block) against any upstream ignore additions; `AGENTS.md` STRUCTURE table and QUALITY GATES bullet.

## Unify the shared and evals Vitest runners (2026-09-21)

### What changed

- `package.json` pins the root development runner and its V8 coverage provider to 5.0.1 so the hoisted runner can load coverage.
- `.gitignore` excludes the `.vitest/` artifact directory.
- `package-lock.json` and `bun.lock` resolve Vitest and V8 coverage 5.0.1 across every workspace, including evals.
- `package.json` overrides vitest-evals 0.17.0's Vitest peer edge to 5.0.1.
- `bun.lock` retains configuration version 0 and the existing hoisted install layout.

### Why

- PTY and codemode invoke the hoisted runner without declaring it. A root pin makes their shared runner version explicit under both npm and Bun.
- vitest-evals 0.17.0 declares Vitest `>=4 <5`. Its npm peer override makes the single-major installation explicit; runtime tests and TypeScript checks verify compatibility instead of preserving a split runner graph.
- Bun hoists the harness beside the root runner even when a lock entry requests workspace nesting. Keeping every runner on 5.0.1 avoids mixed TaskMeta types without changing the native workflows' root dependency paths.

### Why an extension could not handle it

- Package managers select test runners and resolve peer dependencies before extensions load.

### Expected merge conflict zones

- The root development dependencies and generated dependency locks.

## Run the two dev lanes through run-workspaces --parallel and drop concurrently (2026-09-21)

### What changed

- `package.json`: the root `dev` script is `node scripts/run-workspaces.mjs --parallel --workspace packages/ai --workspace packages/coding-agent dev`; the `concurrently` devDependency is removed and `shell-quote` 1.10.0 is declared as a root devDependency — three repository scripts import it directly but it only reached `node_modules` as `concurrently`'s transitive dependency (its version was already pinned by the root override). `package-lock.json` / `bun.lock` are regenerated the repository way (`bun.lock` stays `configVersion: 0`).

### Why

- `concurrently` was the last root script that bypassed the package-manager-agnostic runner from #1447; `npm run dev`, `bun run dev` and `pnpm run dev` now all start both lanes through the same driver, with prefixed output and one Ctrl-C reaching every lane (senpi#1895).

### Why an extension could not handle it

- Root scripts and the dependency closure are resolved by the package manager before any extension loads.

### Expected merge conflict zones

- The root `scripts.dev` line and the root devDependency block, on every upstream tooling bump.

## Refresh the dependency pins and pin past the reachable advisories (2026-09-21)

### What changed

- `package.json`: the root `overrides` block moves `fast-uri` to 3.1.8, `brace-expansion` to 5.0.12 and `@anthropic-ai/sdk` to 0.127.0, and gains `express-rate-limit` 8.7.0, `hono` 4.13.8, `ip-address` 10.7.2, `qs` 6.16.0 and a nested `@earendil-works/gondolin` > `undici` 6.28.1. `@types/node` moves to 26.6.2, `@biomejs/biome` to 2.5.14 and `tsx` to 4.23.13.
- `biome.json`: the `$schema` URL follows the Biome pin to 2.5.14.
- `packages/telemetry/package.json`: `@types/node` moves to 26.6.2.

### Why

- Every advisory `npm audit` and `bun audit` could reach came in through a transitive edge the fork does not declare: `fast-uri` and `ajv`, and the `@modelcontextprotocol/sdk` subtree that carries `hono`, `qs` and `express-rate-limit` > `ip-address`. `scripts/regenerate-bun-lock-isolated.mjs` seeds its island with the committed `bun.lock`, so re-resolving only the npm lock left Bun on the vulnerable copies; declaring the versions as overrides moves both lockfiles together without drifting the 56 unrelated transitives a from-scratch Bun resolution touched.
- `tsx` stops at 4.23.13 because 4.23.14 and 4.23.15 were both published 2026-09-20, inside the `.npmrc` `min-release-age=2` window npm enforces.

### Why an extension could not handle it

- Dependency resolution and formatter configuration are read by the package manager and the toolchain before any extension is loaded.

### Expected merge conflict zones

- LOW: the `overrides` block and the devDependency versions, on every upstream manifest bump.

## Make B.AI credentials available to development environments (2026-09-18)

### What changed

- `.devcontainer/devcontainer.json` exposes an optional B.AI secret alongside the other provider keys.
- `pi-test.sh`, `pi-test.ps1`, `test.sh`, and
  `packages/coding-agent/scripts/qa-app-server/lib/env.mjs` scrub `BAI_API_KEY` from hermetic test processes.

### Why

- The native B.AI provider should work consistently in local checkouts and dev containers without storing
  credentials in tracked files.

### Why an extension could not handle it

- Development environment bootstrapping and container secret declarations run before Senpi or its extensions.

### Expected merge conflict zones

- LOW: the provider-key arrays in the setup script and devcontainer secret block.

## Root check verifies formatting instead of rewriting it (2026-09-17)

### What changed

- `package.json`: the root `check` script now runs `biome check --error-on-warnings .` (read-only) instead of `biome check --write --error-on-warnings .`, so format drift fails the script rather than being silently repaired. A new `check:fix` script keeps the autofix form (`biome check --write --error-on-warnings . && npm run check`) for local use.
- `.husky/pre-commit`: runs `npm run check:fix`, preserving the hook's existing autofix-then-verify behavior now that `check` no longer writes.
- `.github/workflows/releasability.yml`: drops the hand-inlined read-only biome step plus its verbatim copy of the remaining check sub-scripts and calls `npm run check` directly; that workaround existed only because `check` autofixed, and its copy had already drifted from the real chain (missing `check:entry-graphs` and `check:claude-sdk-platform-lock`).

### Why

- #1443: the CI `Static checks` job runs `npm run check`, whose leading `biome check --write` reformats offending files inside the runner and exits 0. The rewrite is discarded when the runner exits, so a formatting regression could never fail CI while drift accumulated on main. Root `AGENTS.md` also requires the local check and CI to stay in sync; with autofix in the shared script they disagreed by construction.

### Why an extension could not handle it

- The root `package.json` script chain, the Husky hook, and the workflow step are build-time and repository-policy gates that execute before any Senpi runtime loads; no runtime extension participates in them.

### Expected merge conflict zones

- LOW: the `check` script string in root `package.json` and the adjacent `check:fix` entry.
- LOW: the check invocation line in `.husky/pre-commit`.

## claude-sdk-oauth re-login refreshes the slot; stored pool blocks bind to credential revisions (2026-09-17)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/accounts.ts`: new `upsertAccount()` — a same-name slot is replaced in place (fresh token material, block stamps cleared, `displayName` preserved); unknown names still append.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/oauth-login.ts`: a re-login now targets an existing slot instead of minting `account-N+1` — a lone slot or the pool's one `auth_error`-blocked slot is refreshed in place; anything else stays append-only unless the user types an existing name, so a blank or headless re-login never overwrites the newest working slot in a multi-account pool. The Anthropic import is now a move: accepting it removes the grant from the `anthropic` provider so two stores never refresh one single-use token.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/index.ts`: wires `removeAnthropicCredential` through the locked auth.json backend.
- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/{affinity,guidance,stream-guidance}.ts`: `AllAccountsBlockedError` carries the dominant block reason and the all-blocked guidance names an authentication failure explicitly, so the outer credential-pool classifier maps it to `auth_error` instead of laundering it into a rate-limit cooldown via the generic "(rate limit or auth errors)" wording.
- `packages/coding-agent/src/core/credential-pool/{state-store,rotation-stream}.ts` and `packages/coding-agent/src/core/credential-accounts.ts`: stored-lane sidecar health is bound to a credential revision (HMAC over the installation key and slot material, never raw material) — the stored-lane twin of the env revision rule — so a re-login or token refresh retires the block the old material earned. Legacy rows without a revision are retired on first read.
- Tests: new `test/claude-sdk-oauth-login-refresh.test.ts` (refresh matrix, import move, dominant reason) and `test/credential-pool-stored-revision.test.ts` (legacy/foreign/current revision, revision stamping); `test/credential-error-taxonomy.test.ts` gains the guidance→classifier composition cases; `test/credential-accounts.test.ts` and `test/model-runtime-credential-rotation.test.ts` fixtures now stamp the matching revision for blocks that must apply.

### Why

- omo#7084 (two fresh field reports on 2026.9.16-3): `/login claude-sdk-oauth` never refreshed the existing slot — it appended `account-N+1` or threw on a duplicate name — while `auth_error` blocks were permanent by design ("until login refreshes the slot"), so the documented recovery could never fire and the pool dead-ended at "blocked until re-login". The import path also copied the Anthropic grant into a second store, guaranteeing a later `invalid_grant`.
- omo#8383: the lane's generic all-blocked wording let the outer classifier string-match "rate limit" and stamp a cooldown for what was a 401 revocation, and the stored lane's sidecar had no credential-replacement signal at all, so blocks outlived the credential that earned them.

### Why an extension could not handle it

- The slot store, the OAuth login flow, the failover block policy, and the credential-pool sidecar are engine internals; the recovery contract spans the lane's auth.json stamps and the generic pool's sidecar, which no extension surface reaches.

### Expected merge conflict zones

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/oauth-login.ts` (login naming and the import branch).
- `packages/coding-agent/src/core/credential-pool/rotation-stream.ts` (stored-lane listing and `persistBlock`).

## Type-check the qa scripts (2026-09-16)

### What changed

- `tsconfig.json` includes `scripts/qa/**/*.ts` so root `tsc --noEmit` type-checks the qa runners.
- `package.json`: `npm run check` also runs `tsc --noEmit -p scripts/tsconfig.json` after the root program.

### Why

- `scripts/qa/*.ts` sat outside every tsconfig, so implicit-any import errors there never failed CI.

### Why an extension could not handle it

- Root `tsconfig.json` include globs and the `package.json` `check` script are compile-time gates; no runtime extension can add files to `tsc`.

### Expected merge conflict zones

- LOW: the `include` array in root `tsconfig.json` and the `check` script string in root `package.json`.

## Re-wire check:entry-graphs into the root check chain (2026-09-13)

### What changed

- `package.json`: `npm run check` runs `check:entry-graphs` after `check:ts-imports`, matching the original 5507d76ee gate. `scripts/check-entry-graphs.mjs` prints each entry's file count on success so a green run still reports the harness/session size.
- `packages/agent/src/harness/messages.ts`: session no longer value-imports the AI barrel; see `packages/agent/src/changes.md`.

### Why

- The session subpath is a cost contract (budget 25, no `packages/ai/src/index.ts`). The script existed but was not in `check`, so the barrel regression stayed red until someone ran it by hand.

### Why an extension could not handle it

- Root `package.json` scripts and the source import graph are build-time inputs; no runtime extension can restore either.

### Expected merge conflict zones

- LOW: the `check` script string in root `package.json`.

## Pin the bundled chord workspace to upstream's published version (2026-09-12)

### What changed

- `packages/chord/package.json` returns to upstream's own `0.85.1` version instead of the fork CalVer stamp, so the bundled workspace keeps `@earendil-works/chord`'s published release identity.

### Why

- chord is bundled into the senpi tarball but the fork does not publish it. CalVer-stamping it made the packaged manifests declare `@earendil-works/chord@^<CalVer>`, which no registry version answers, so `bun add @code-yeongyu/senpi` failed (issue #1632). Keeping chord on upstream's `0.85.1` — which exists on the registry and is byte-for-byte our bundled copy apart from packaging metadata — makes every declared edge resolvable while the bundled copy shadows it at runtime.

### Why an extension could not handle it

- `packages/chord/package.json` is static manifest data consumed by the package manager and the release/publish pipeline, never reachable from the runtime extension system.

### Expected merge conflict zones

- The `version` field in `packages/chord/package.json`.

## Scrub VENICE_API_KEY in the hermetic test environments (2026-09-10)

### What changed

- `pi-test.sh` and `pi-test.ps1` add `VENICE_API_KEY` to the provider credentials cleared before the suite runs, alongside the existing `CEREBRAS_API_KEY`/`XAI_API_KEY` entries. `test.sh` and `packages/coding-agent/scripts/qa-app-server/lib/env.mjs` gained the same entry.

### Why

- Venice is now a built-in provider, and several suites key opt-in live behavior off the mere presence of a provider API key. Leaving `VENICE_API_KEY` in the inherited environment would let a developer's real credential change test behavior or reach the network.

### Why an extension could not handle it

- These are the shell entry points that build the test environment before any senpi process starts.

### Expected merge conflict zones

- LOW: the `unset`/credential-name lists in `pi-test.sh` and `pi-test.ps1` when upstream adds providers.

## Root scripts reach workspaces only through scripts/run-workspaces.mjs (2026-09-07)

### What changed

- `package.json`: `test`, `clean`, `eval`, `dev`, `dev:tsc`, `generate:models`, `generate:model-catalog`, `hydrate:model-data`, and `check:model-data` delegate into workspaces through `node scripts/run-workspaces.mjs [--if-present] [--workspace <path>] <script>` instead of `npm run --workspaces --if-present <script>`, `npm --workspace=<name> run`, `npm --prefix <dir> run`, or `cd <dir> && npm run` lanes inside concurrently. `dev` keeps only the `packages/ai` and `packages/coding-agent` lanes, the two workspaces that define a `dev` script. `version:*` keep `npm version --workspaces` (npm's version bookkeeping, not a script delegation); `refresh-lock`, `publish*`, and `release*` are untouched.

### Why

- Under bun the old shapes worked only where bun happened to rewrite `npm run` to `bun run`, and bun's `--workspaces` fans out in parallel while npm runs sequentially; `--prefix`, `--workspace=`, and `cd <dir> && npm run` never reach bun or pnpm and always execute real npm, against the `scripts/AGENTS.md` rule of not hardcoding the child package manager. The runner executes every workspace script with the manager that launched the root script, sequentially and in path order, with one PASS / SKIP / FAIL summary, so `bun run test`, `npm run test`, and `pnpm run test` behave identically. The `packages/agent` and `packages/tui` dev lanes pointed at scripts that do not exist.

### Why an extension could not handle it

- Root manifest scripts run before any Senpi runtime starts; the package manager is the only surface above them.

### Expected merge conflict zones

- LOW: the nine script lines in the root `package.json` `scripts` block. Upstream still spells these in npm's dialect; keep the runner form on sync.

## bun.lock refreshed wherever package-lock.json is refreshed (2026-09-04)

### What changed

- `package.json`: `version:patch`, `version:minor` and `version:major` append `bun install --lockfile-only` after `npm install --package-lock-only --ignore-scripts`.
- `package.json`: `refresh-lock` does the same, so the manual lockfile-refresh path and the release path agree.

### Why

- `bun install --frozen-lockfile` broke on main twice in one day: release `v2026.9.4-2` (`a79aa2080`) rewrote `package-lock.json` while `bun.lock` kept 2026.9.3 workspace versions, and `d052dbb6b` added the `@anthropic-ai/sdk` override without regenerating it (fixed as a one-off in #1364).
- Both incidents share one cause: every script that refreshes a lockfile refreshes only the npm one, and CI installs with `npm ci`, so the drift recurs at each bump with nothing observing it. #1364 cleared the symptom; this closes the source.

### Why an extension could not handle it

- These are the repo's own release and lockfile-maintenance scripts; nothing outside `package.json` decides which lockfiles a version bump rewrites.

### Expected merge conflict zones

- `package.json` `scripts` — the `version:*` and `refresh-lock` lines.


## @anthropic-ai/sdk 0.123.0 pin for the v0.84.4 upstream sync (2026-09-04)

### What changed

- `package.json` pins `@anthropic-ai/sdk` at 0.123.0 (was 0.120.0), the version the 2026-09-03 upstream sync of badlogic/pi-mono v0.84.4 resolved against.
- `.npmrc` adds `min-release-age-exclude[]=@anthropic-ai/sdk` next to the existing excludes, with an in-file note to remove it after 2026-09-05.

### Why

- The fork's `min-release-age=2` supply-chain gate refuses packages younger than two days, so the freshly published 0.123.0 pin would fail installs until 2026-09-05. The exclude is time-boxed by its removal note instead of weakening the policy for every package.

### Why an extension could not handle it

- Root manifest pins and npm install policy execute before any package code, let alone an extension, runs.

### Expected merge conflict zones

- LOW: the `package.json` root dependency overrides block and the `.npmrc` exclude list on future upstream syncs and release bumps.

## Root workspace fan-out scripts no longer recurse under bun (2026-09-02)

### What changed

- `package.json`: the three root scripts that fan out to workspaces stop passing workspace flags after the script name. `test` and `clean` move the flags before the script name (`npm run --workspaces --if-present <script>`), and `eval` moves its flag before `run` (`npm --workspace=@code-yeongyu/senpi-evals run eval --`). npm behavior is unchanged in all three cases.
- `scripts/root-workspace-scripts.test.mjs` (new): parses the root manifest and fails a root script for either recursion-prone shape — a workspace flag after the script name, or a singular `--workspace` on an `npm run` call (which bun ignores, re-entering the root script). Both shipped shapes are covered; a mutation check confirms reverting `eval` to `npm run --workspace=<name> eval` fails the guard.

### Why

- Bun rewrites `npm run <name>` to `bun run <name>` inside script text, and bun appends flags placed after the script name to the script itself instead of parsing them. `npm run test --workspaces --if-present` therefore re-invoked the ROOT script with an ever-growing flag suffix (`bun run test --workspaces --if-present --workspaces --if-present ...`) and spun forever instead of running the workspace suites — it never failed, so it read as a slow suite. `clean` and `eval` had the same defect. Verified in a throwaway fixture: the flag-before form fans out under both npm and bun, while the singular `--workspace=<name>` form still recurses under bun (bun does not recognize it), which is why `eval` needs the flag before `run` so no `npm run` substring remains to rewrite.

### Why an extension could not handle it

- These are root package manifest scripts consumed by the release gate (`scripts/release.mjs`, `scripts/local-release.mjs` run `CI=1 npm test`) and by contributors directly; no extension surface exists above the package manager.

### Expected merge conflict zones

- LOW: the `test`, `clean`, and `eval` lines in the root `package.json` scripts block.

## Shared-host rendering isolation (2026-08-30)

Shared socket clients now register `rendered_components` through additive `set_client_info` capabilities. Factory-rendered component records are filtered per connection, including capability-aware snapshot replay. Capabilities remain connection-wide across sessions and are cleared only on socket release; explicit close removes only the closing width. Shared bindings retain factories while disposing live renderers and footer providers when no capable connection remains, recreating them for later capable joiners.

Root tracker for repository-level divergence from upstream `badlogic/pi-mono`.
Owns every audited production path whose nearest tracker is the repository root.

## CodeGraph reference cleanup (2026-09-02)

### What changed

- `biome.json` drops the `!!**/.codegraph` ignore entry.

### Why

- The omo product removed its CodeGraph integration, so nothing writes a `.codegraph` directory anymore. An ignore entry for a directory that is never created is dead configuration that implies the integration still exists.
- The matching `EXCLUDED_ROOT_PATHS` change in `packages/coding-agent/src/beta/omo-local-update-fingerprint.ts` is recorded in `packages/coding-agent/src/changes.md`, that path's nearest ancestor tracker.

### Why this lives in the fork

- The biome ignore list is fork-owned: it is an omo-specific surface that upstream `badlogic/pi-mono` does not carry.

### Expected merge conflict zones

- LOW: `biome.json` ignore list ordering during upstream syncs.

## @anthropic-ai/sdk peer alignment (2026-08-26)

### What changed

- `package.json` bumps the pinned `@anthropic-ai/sdk` from `0.91.1` to `0.120.0` so the pin satisfies `@anthropic-ai/claude-agent-sdk@0.3.241`'s `>=0.93.0` peer range.

### Why

- Every bun install printed `warn: incorrect peer dependency "@anthropic-ai/sdk@0.91.1"`; the SDK floor moved to 0.93.0 when the agent SDK gained its credentials subsystem.

### Why this lives in the fork

- The root pin set is fork-owned dependency policy; upstream does not pin these packages together.

### Expected merge conflict zones

- LOW: `package.json` root dependency pins during upstream syncs.

## Root config and package identities re-diverge from upstream dcd4619 (2026-08-25)

### What changed

- `biome.json` keeps the fork lint surface: schema `2.5.10`, `preset: "recommended"` syntax, and the
  `**/api/cursor-agent/gen` and `**/.codegraph` exclusions.
- `packages/agent/package.json` keeps the senpi calver (`2026.8.24`), `tsc` build (upstream uses
  `tsgo`), and the fork dependency set (`diff` 9, `typebox` 1.3.18, calver workspace ranges).
- `packages/session-backends/sqlite-node/package.json` keeps the fork package name
  `@earendil-works/pi-storage-sqlite-node`, `tsc` build, and vitest `4.1.11`.
- `packages/telemetry/package.json` keeps calver, `@types/node` 26, vitest `4.1.11`, and `private: true`.
- `packages/tui/package.json` keeps calver, `tsc` build, the `--import tsx` + multiplexer-env test
  loader, node `>=24`, `marked` 18.0.10, and the `bench:frame-cost` script.

### Why

These are fork-owned product surfaces (senpi branding, provider wire behavior, fork runtime features) that upstream does not carry; the sync must re-assert them on top of upstream's tree.

### Why this lives in the fork

The divergence lives in core wiring, package identity, or build plumbing that executes before any extension loads, so no extension hook can express it.

### Expected merge conflict zones

- Version/name/scripts blocks of every listed `package.json` on each upstream release bump; `biome.json`
  whenever upstream migrates Biome versions.

## Vitest source alias for ai auth subpaths (2026-08-25)

### What changed

- `vitest.base.ts`: added a resolve alias mapping `@earendil-works/pi-ai/auth/*` to `packages/ai/src/auth/*.ts` so vitest resolves the new `auth/pool/slots` subpath to source during tests.

### Why

- Workspace tests import `@earendil-works/pi-ai/auth/pool/slots`; without a source alias vitest resolves to the built `dist`, which does not exist for the new module, breaking test runs.

### Why an extension could not handle it

- Test runner aliasing is repository-level tooling configuration.

### Expected merge conflict zones

- LOW: single additive alias line in `vitest.base.ts`.

## Release dependency refresh (2026-08-24)

### What changed

- `package.json`: `@biomejs/biome` 2.5.9 -> 2.5.10.
- `packages/agent/package.json`: `typebox` 1.3.16 -> 1.3.18.
- `packages/ai/package.json`: `typebox` 1.3.16 -> 1.3.18.
- `packages/coding-agent/package.json`: `typebox` 1.3.16 -> 1.3.18.
- `packages/protocol/package.json`: `typebox` 1.3.16 -> 1.3.18.
- `packages/senpi-codemode/package.json`: `typebox` 1.3.16 -> 1.3.18.
- `packages/{ai,coding-agent}/package.json`: `@aws-sdk/client-bedrock-runtime` 3.1115.0 -> 3.1116.0.
- `packages/coding-agent/package.json`: `@anthropic-ai/claude-agent-sdk` 0.3.238 -> 0.3.241.
- Root and generated release locks were regenerated from those exact pins.

### Why

- These are the repository-audited patch-level or same-line upgrades available for the 2026.8.24 release. TypeBox must remain single-instanced across the shared protocol/runtime packages, and the Bedrock pin must remain identical in `ai` and `coding-agent`. The Claude Agent SDK update also requires regenerating its platform lock and the published/install dependency closures.
- `@anthropic-ai/sdk` remains at 0.91.1 because the minimum peer-compatible 0.93.0 still introduces browser-breaking credential-chain imports, while 0.120.0 is likewise unsafe. Deliberate breaking holds remain unchanged for `openai` 6.26.0 and `signal-exit` 3.0.7.

### Why an extension could not handle it

- Dependency resolution, exact pins, generated release locks, and platform-package selection happen before the runtime and extension system load.

### Expected merge conflict zones

- HIGH: root and coding-agent dependency blocks and generated lock artifacts.
- MEDIUM: the shared TypeBox pins across five package manifests.

## Dependency pin refresh, unused-dependency removal, and lock regeneration (2026-08-20)

### What changed

- `package.json`: root devDependencies bumped `esbuild` 0.28.1 -> 0.28.2 and `tsx` 4.23.1 -> 4.23.12; declared `concurrently` 10.0.5 (the root `dev` script invoked it while it was undeclared and absent from the lock); dropped the unused `@anthropic-ai/sandbox-runtime` and `jiti` devDependencies and the unused `get-east-asian-width` dependency. Overrides bumped `@hono/node-server` 2.0.10 -> 2.1.1, `postcss` 8.5.18 -> 8.5.26, `brace-expansion` 5.0.8 -> 5.0.9, `esbuild` 0.28.1 -> 0.28.2, `rimraf` 6.1.2 -> 6.1.3 (including the nested `gaxios.rimraf` pin), `shell-quote` 1.9.0 -> 1.10.0, `vite` 8.0.16 -> 8.2.2, and `ws` 8.21.1 -> 8.21.3, while `fast-uri` stays on 3.x and `protobufjs` on 7.x and `@anthropic-ai/sdk` stays pinned at 0.91.1.
- `.npmrc`: rewrote the `min-release-age` exemption list as package-name patterns (`@hono/node-server`, `@anthropic-ai/claude-agent-sdk`, `@aws-sdk/*`, `@google/genai`, `@smithy/*`, `typebox`, `vite`) so the freshly published target versions resolve under the repository's two-day supply-chain window.
- `packages/agent/package.json`, `packages/protocol/package.json`: `typebox` moved to 1.3.16 (from 1.3.8 and from the inconsistent 1.3.7).
- `packages/telemetry/package.json`: `@types/node` 24.12.4 -> 26.2.0, matching the rest of the repository.
- `packages/tui/package.json`: `marked` 18.0.7 -> 18.0.10.
- `crates/senpi-pty/Cargo.toml`, `crates/senpi-pty/package.json`, and the workspace `Cargo.toml` pins: `libc` =0.2.174 -> =0.2.189, `napi` =3.10.3 -> =3.12.1, `napi-derive` =3.5.9 -> =3.6.3, `napi-build` =2.3.2 -> =2.4.1, `@napi-rs/cli` 3.7.2 -> 3.8.6.
- `scripts/rolldown-platform-lock.test.mjs`: the asserted Rolldown binding version tracks 1.0.3 -> 1.2.4, which is what `vite` 8.2.2 resolves.

### Why

- These pins had drifted behind their current releases while the repository enforces exact pins through `npm run check:pinned-deps`, so refreshing them in one pass keeps every workspace on one resolved version and keeps the shared `typebox` identity single-instanced. The removals delete manifest entries with zero source references, and declaring `concurrently` makes the root manifest truthful about what `npm run dev` actually needs. `@anthropic-ai/sdk` is deliberately held at 0.91.1 because 0.120.0 adds credential-chain modules whose `node:fs` and `node:path` imports break the browser-bundle invariant enforced by `scripts/check-browser-smoke.mjs`. The `.npmrc` rewrite fixes an exemption list that could never match: npm compares these patterns against the package name only, so the previous `name@version` string was inert.

### Why an extension could not handle it

- Dependency resolution, override pinning, the supply-chain age gate, and Cargo pin selection are all performed by the package managers before any runtime exists, so no extension can influence which versions get installed or locked.

### Expected merge conflict zones

- HIGH: the `overrides` and `devDependencies` blocks in `package.json`, which upstream edits on nearly every release.
- MEDIUM: the per-package `typebox`/`@types/node` pins and the workspace `Cargo.toml` dependency table.
- LOW: `.npmrc` and the Rolldown binding version constant.

## Repository-wide upstream divergence audit (2026-08-17)

### What changed

Canonical backfill seeded from the pre-backfill audit report under
`local-ignore/qa-evidence/20260817-changes-md-audit/pre-backfill-audit.json`
(upstream pin `badlogic/pi-mono` `v0.84.2`, `914cf1472e715297caa30db4b9535d534a9eb718`).
Every remaining audited production path with no nearer tracker than the root:

- `.npmrc`: adds `min-release-age-exclude=@hono/node-server@2.0.10` on top of the upstream
  min-release-age supply-chain policy.
- `biome.json`: biome schema `2.3.5` -> `2.5.5`, `recommended: true` migrated to
  `preset: "recommended"`, and extended ignore sets for generated and tool-owned trees
  (`!**/api/cursor-agent/gen`, `!!**/.codegraph`).
- `package.json`: monorepo renamed `pi-monorepo` -> `senpi-monorepo`, `packages/pty` joined the
  workspace, chained-`cd` build scripts replaced by `scripts/build-all.mjs` with
  `build:npm`/`build:bun`/`build:pnpm` entry points, root `check` swapped `tsgo --noEmit` for
  `tsc --noEmit` and added `check:claude-sdk-platform-lock` plus script-based browser smoke, and
  fork-only `verify:pms` orchestration was added.
- `pnpm-workspace.yaml`: mirrors the root npm workspace's nested
  `packages/session-backends/*` glob so the pnpm parity build installs and links the sqlite
  session backend's workspace dependencies before `scripts/build-all.mjs` builds it.
- `tsconfig.base.json`: `target`/`lib` raised from `ES2022` to `ES2024`.
- `tsconfig.json`: reformatted to the fork's biome multi-line layout; workspace path mappings are
  semantically unchanged.
- `vitest.base.ts`: added the workspace source alias mapping `@earendil-works/pi-ai/utils/*` to
  `packages/ai/src/utils/*` so shared test configs resolve utils from source.
- `packages/agent/package.json`: private CalVer `2026.8.16`, `tsgo` -> `tsc` build/typecheck,
  fork dependency pins (`@earendil-works/pi-ai`/`pi-telemetry` `^2026.8.16`, `diff` `9.0.0`,
  `ignore` `7.0.6`).
- `packages/client/package.json`: CalVer `2026.8.16`, `tsgo` -> `tsc`,
  `@earendil-works/pi-protocol` pinned exactly to `2026.8.16`.
- `packages/client/src/unix.ts`: typed the socket `data` callback chunk as `Buffer`.
- `packages/protocol/package.json`: CalVer `2026.8.16`, `tsgo` -> `tsc`.
- `packages/session-backends/sqlite-node/package.json`: renamed
  `@earendil-works/pi-session-backend-sqlite-node` ->
  `@earendil-works/pi-storage-sqlite-node`, made private and independently versioned at
  `0.83.0`, `tsgo` -> `tsc`, and keeps its runtime `pi-agent-core` / `pi-ai` dependencies on
  lockstep semver ranges so npm, Bun, and pnpm all link the live workspace packages.
- `packages/session-backends/sqlite-node/src/sqlite/repo.ts`: optional-chaining refactor of the
  message-target guard.
- `packages/telemetry/package.json`: private CalVer `2026.8.16`.
- `packages/telemetry/src/index.ts`: type-layout reformat under the fork's biome/TypeScript
  settings; no contract change.
- `packages/tui/package.json`: private CalVer `2026.8.16`, `tsgo` -> `tsc`, tests run under
  `tsx` with `test/setup-multiplexer-env.mjs`, added `bench:frame-cost`, Node engine
  `>=24.0.0`, pinned bumps (`marked` `18.0.7`).
- `.pi/extensions/prompt-url-widget.ts`: deleted; relocated into global builtins (see the
  focused section below).
- `.pi/extensions/tps.ts`: deleted; relocated into global builtins (see the focused section
  below).

### Why

- Senpi is a fork with its own identity, CalVer release trains, and an npm/bun/pnpm install
  matrix; root manifests, compiler settings, and lint configuration carry that policy, so they
  intentionally diverge from the upstream npm-only `0.x` layout.
- Non-published support packages (`agent`, `telemetry`, `tui`, sqlite storage backend) are
  private and lockstep-versioned or independently pinned per AGENTS dependency policy, which
  shows up as manifest-level divergence with no deeper tracker of its own.
- The two deleted `.pi/extensions/*` files were repository-local development extensions that
  the fork promoted into shipped product behavior; the deletion itself is the audited
  divergence and is recorded here because `.pi/` has no tracker of its own.

### Why an extension could not handle it

- Every path in this section is repository, build, toolchain, or non-coding-agent package
  metadata that executes before any Senpi session, extension loader, or runtime exists.
  Extensions load inside a coding-agent session and cannot rename a monorepo, retarget
  compilers, reshape git hooks, reversion packages, or alter dependency policy.

### Expected merge conflict zones

- HIGH: root `package.json` scripts/workspaces and `packages/*/package.json` version blocks on
  every upstream sync; upstream `0.x` bumps must be reconciled into CalVer deliberately.
- MEDIUM: `biome.json`, `tsconfig.base.json`, `tsconfig.json`, and `vitest.base.ts` whenever
  upstream bumps toolchain majors or adds workspaces.
- MEDIUM: `.pi/extensions/prompt-url-widget.ts` and `.pi/extensions/tps.ts` — upstream still
  owns these files, so syncs will propose edits to deleted paths; resolve to the deletion and
  re-port any upstream improvement into the builtin copies.

## Deleted repo-local .pi extensions, relocated into global builtins (2026-04-27)

### What changed

- Deleted `.pi/extensions/prompt-url-widget.ts` and `.pi/extensions/tps.ts`, which the upstream
  pin still ships as repository-local dev extensions.
- Relocated their functionality into always-on global builtins at
  `packages/coding-agent/src/core/extensions/builtin/prompt-url-widget.ts` and
  `packages/coding-agent/src/core/extensions/builtin/tps.ts`, registered with the other fork
  builtins and covered by `packages/coding-agent/src/core/extensions/builtin/changes.md`.
- Subsequent fork releases hardened the TPS builtin (monotonic timing in `7f6097bf3`, cache-hit
  notice in `c7874fda3`) with regression coverage in
  `packages/coding-agent/test/suite/tps-extension.test.ts`.
- Context: sibling `.pi/extensions/import-repro.ts` and `.pi/extensions/redraws.ts` moved the
  same way and are rename-tracked under the builtin tracker, so they do not appear in the
  canonical audit list above.

### Why

- Repository-local `.pi/extensions` only load for sessions started inside this clone and
  require per-repo wiring. Senpi ships the URL prompt widget and tokens-per-second notice as
  product affordances for every user and session, versioned, registered, and tested together
  with the coding agent instead of living in an unaudied dot-directory.

### Why an extension could not handle it

- Remaining a repo-local extension is exactly what this change removed: an extension cannot
  distribute itself to other clones or sessions. Promoting the behavior into the builtin set
  is the mechanism; there is no extension-side equivalent of "ship enabled-by-default for all
  users".

### Expected merge conflict zones

- Upstream-side edits to the deleted `.pi/extensions/prompt-url-widget.ts` and
  `.pi/extensions/tps.ts` on every sync (resolve to deletion, re-port improvements).
- Builtin registration and widget internals under
  `packages/coding-agent/src/core/extensions/builtin/` if upstream reworks extension loading
  or adds overlapping notices.

## Pnpm parity for the nested SQLite session backend (2026-08-19)

### What changed

- `pnpm-workspace.yaml` now includes `packages/session-backends/*`, matching the root npm
  workspace and the package set explicitly built by `scripts/build-all.mjs`.
- `packages/session-backends/sqlite-node/package.json` declares its shipped
  `pi-agent-core` / `pi-ai` imports as lockstep runtime dependencies instead of packed
  `file:` dev dependencies.
- `scripts/sync-versions.js` keeps the backend's own `0.83.0` version independent while
  synchronizing those lockstep dependency ranges during Senpi releases.

### Why

- The release pre-commit gate verifies npm, Bun, and pnpm. Pnpm previously excluded the
  nested backend from its workspace and then, once included, packed its `file:` dependencies
  before their declarations were built. The ordered build therefore reached the backend with
  unresolved `pi-agent-core` / `pi-ai` types even though npm and Bun passed.

### Why an extension could not handle it

- This is package-manager workspace topology and release-version synchronization. Runtime
  extensions load only after packages install and build, so they cannot repair missing
  workspace membership, dependency links, or manifest pins.

### Expected merge conflict zones

- Upstream changes to the SQLite backend's dependency placement or independent-version policy.
- Future workspace additions under nested `packages/*/*` paths, which must remain aligned
  across root npm workspaces, `pnpm-workspace.yaml`, and `scripts/build-all.mjs`.

## Upstream sync (upstream/main@71dca871) integration repairs (2026-09-12)

### What changed

- `package.json`: the root manifest stays the fork's `senpi-monorepo` (Node >= 24, `packages/pty` workspace, `build`/`clean`/`test` routed through `scripts/build-all.mjs` and `scripts/run-workspaces.mjs`, the fork `check` chain with `check:claude-sdk-platform-lock` and `tsc --noEmit`, `refresh-lock`, `preinstall` bin stubs, Bun/pnpm `trustedDependencies`/`onlyBuiltDependencies`, and the held overrides such as `protobufjs 7.6.5`, `@anthropic-ai/sdk 0.123.0`, `esbuild 0.28.2`); upstream's `check:runtime-deps`/`check:entry-graphs`/`check:package-install` scripts exist but are not wired into `check`.
- `packages/chord/package.json`: differs from the pin only by version fields: the fork CalVer `2026.9.12` instead of `0.85.1`, `vitest 4.1.11` instead of `4.1.9` so the held pin stays single-instanced, and `private: true` because chord is bundled into the senpi tarball rather than published.
- `packages/chord/src/types.ts`: the same declarations as upstream; the only difference is biome 2.5.10 formatting of the nested conditional types (`JsonRepresentation`, `InvalidJsonPart`, `InvalidRemoteMember`), which the fork's `--error-on-warnings` check rewrites.
- `packages/telemetry/package.json`: version fields only: CalVer `2026.9.12`, `@types/node 26.2.0`, `vitest 4.1.11`, `private: true`.
- `tsconfig.json`: keeps the fork path map (`@code-yeongyu/senpi`, `@code-yeongyu/senpi/hooks`, `@code-yeongyu/senpi-server`, `@earendil-works/pi-pty`, `@earendil-works/pi-agent-core/session/testing`) unioned with upstream's Chord root and subpath entries; the file is expanded one-entry-per-line by the fork formatter.
- `vitest.base.ts`: unions upstream's `aiUtils` alias with the fork `aiAuthPool` alias (`@earendil-works/pi-ai/auth/*` -> `packages/ai/src/auth/*`) beside the Chord aliases upstream added.

### Why

- The fork ships under its own package names, CalVer lockstep, Node 24 floor, mixed npm/Bun/pnpm build orchestration and held dependency pins; the root manifest, TypeScript path map and vitest aliases are where those choices are declared, so the sync cannot take upstream's versions of them verbatim.

### Why an extension could not handle it

- Workspace manifests, compiler path maps and test-runner aliases are build-time inputs read before any runtime code loads; no extension hook can rename packages, change the engine floor or register a module alias.

### Expected merge conflict zones

- HIGH: root `package.json` `scripts`, `devDependencies`, `overrides` and `engines` whenever upstream bumps tooling or adds a `check:*` step.
- MEDIUM: `tsconfig.json` `paths` when upstream adds a workspace or subpath export; `vitest.base.ts` alias list for the same reason.
- LOW: `packages/chord/package.json` and `packages/telemetry/package.json` version lines on every upstream release; `packages/chord/src/types.ts` re-wraps whenever upstream edits those conditional types.

## 2026-10-02 - Upstream durable package not taken (upstream v1.0.0 sync)

### What changed

- `packages/durable/src/harness/agent.ts`
- `packages/durable/src/harness/compaction.ts`
- `packages/durable/src/harness/define.ts`
- `packages/durable/src/harness/events.ts`
- `packages/durable/src/harness/inbox.ts`
- `packages/durable/src/harness/json.ts`
- `packages/durable/src/harness/output.ts`
- `packages/durable/src/harness/task-graph.ts`
- `packages/durable/src/harness/tool.ts`
- `packages/durable/src/harness/usage.ts`
- `packages/durable/src/harness/view.ts`
- `packages/durable/src/tools/bash.ts`
- `packages/durable/src/tools/edit.ts`
- `packages/durable/src/tools/env.ts`
- `packages/durable/src/tools/file-mutation-queue.ts`
- `packages/durable/src/tools/image.ts`
- `packages/durable/src/tools/index.ts`
- `packages/durable/src/tools/read.ts`
- `packages/durable/src/tools/write.ts`
- `packages/durable/src/truncate.ts`

None of these upstream paths exist in the fork. Upstream moved the agent harness out of `packages/agent` into a new `packages/durable` package (7fd478a2e); git records these files as rename destinations of the harness the fork keeps. The fork keeps its harness in `packages/agent/src/harness/**` byte-identical to the previous fork state, and `packages/durable` stays on `.github/agent/upstream-exclusions.txt`.

### Why

The fork's session runtime, compaction, task and eval surfaces are built on its own harness; adopting the durable package would rewrite those surfaces and remove fork behaviour. Real fixes upstream makes in these files are ported into the kept harness instead (see the fork-owned trees rule in `.github/agent/merge-driver.md`).

### Why an extension could not handle it

This is a package-level choice about which source tree ships; extensions cannot replace the agent harness.

### Expected merge conflict zones

Every upstream change under `packages/durable/src/**` appears as a deleted-by-us path; resolve by keeping it absent and porting real fixes into `packages/agent/src/harness/**`.
