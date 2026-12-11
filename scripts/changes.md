## 2026-12-10 - The install-lock install-script allowlist names protobufjs 7.6.6 (senpi#8492)

### What changed

- `scripts/generate-coding-agent-install-lock.mjs`: the reviewed install-script entry moves from `protobufjs@7.6.5` to `protobufjs@7.6.6`.

### Why

- The generator allowlists install scripts by exact version. 7.6.6's `scripts/postinstall.js` is byte-identical to 7.6.5's (it only warns about version scheme mismatches), so the reviewed reason still holds.

### Why an extension could not handle it

- Release tooling, not runtime behavior.

### Expected merge conflict zones

- LOW: one entry in `allowedInstallScriptPackages`.

## 2026-12-09 - build-binaries.sh extracts the Windows zip without unzip (senpi#8474)

### What changed

- `scripts/build-binaries.sh`: the "Extracting archives for testing" loop extracts the Windows zip through a new `unzip_into_current_dir`, which uses Info-ZIP `unzip` where installed and otherwise `%SYSTEMROOT%\System32\tar.exe` (bsdtar), and stops with a clear error when neither exists. Linux and macOS keep `unzip -q`.

### Why

- `scripts/build-binaries.sh`: senpi#8474: the windows-latest image win25-vs2026/20261207.335 ships Git 2.56.1.windows.2, whose Git Bash no longer includes `unzip`, so `Windows combined (build)` failed with `unzip: command not found`. Git Bash's GNU tar cannot read zip; the bsdtar Windows ships can, the same fallback `zip_current_dir` uses for writing (senpi#7473).

### Why an extension could not handle it

- `scripts/build-binaries.sh` is the repository's binary build script, not runtime behavior.

### Expected merge conflict zones

- LOW: the helper functions above "# Create archives" and the Windows branch of the extraction loop in `scripts/build-binaries.sh`.

## 2026-12-08 - `./models` entry budget for the sign-out and refused-refresh leaves (senpi#8390)

### What changed

- `scripts/check-entry-graphs.mjs`: the `packages/ai` `./models` budget rises from 37 to 39 files for `auth/sign-out-gate.ts` and `auth/refused-refresh.ts`. Measured: 39 files.

### Why

- `scripts/check-entry-graphs.mjs`: senpi#5107: both leaves are reached by `models.ts`; `sign-out-gate.ts` has no imports and `refused-refresh.ts` imports only modules already in this graph.

### Why an extension could not handle it

- `scripts/check-entry-graphs.mjs` is the repository's entry-point budget gate.

### Expected merge conflict zones

- LOW: the `./models` budget comment and `maxFiles` in `scripts/check-entry-graphs.mjs`.

## 2026-12-08 - The pi-ai models entry graph gains the account-pool diagnostic leaf (senpi#8286)

### What changed

- `scripts/check-entry-graphs.mjs`: the `./models` budget of `packages/ai` goes from 36 to 37 files for `provider-diagnostic-account-pool.ts`, with a measured note.

### Why

- `provider-diagnostic.ts` validates an all-blocked pool's per-account list and next step with that new dependency-free leaf.

### Why an extension could not handle it

- The entry-graph budget is a repository gate, not runtime behaviour.

### Expected merge conflict zones

- LOW: the `./models` `maxFiles` note list in `check-entry-graphs.mjs`.

## 2026-12-07 - Raw TLS guard catches the other global spellings and assignment aliases (senpi#3116)

### What changed

- `scripts/no-raw-tls-client.test-support.mjs`: `self`, `window` and `global` resolve to the global object like `globalThis`; a plain `=` assignment of a tracked value binds an alias in the same fixed point as declarations; the call-text normalizer strips whitespace after `{` so printed text is symmetric.
- `scripts/no-raw-tls-client.test.mjs`: samples for each new shape; normalized-text expectations use the symmetric form.

### Why

- Follow-up hardening from the review of senpi#3106: these shapes reached `Bun.connect` without a hit, and the printed allowlist text was lopsided.

### Why an extension could not handle it

- This is a repository CI guard, not runtime behavior.

### Expected merge conflict zones

- LOW: the binding seed and alias fixed point in `findRawTlsClients`, and `normalized`; oh-my-openagent's `script/no-raw-tls-client.ts` port mirrors the same lines.

## 2026-12-07 - The realm census classifies the kill-guard unrestored-directory set (senpi#8238)

### What changed

- `scripts/realm-census.json`: classifies the kill guard's once-per-directory `unrestored` warning set and its per-directory in-flight `restoring` map.

### Why

- The census must classify every module-level binding; both only dedupe per copy (#5364).

### Why an extension could not handle it

- The census is repository tooling.

### Expected merge conflict zones

- LOW: the kill-guard runtime entries in `realm-census.json`.

## 2026-12-05 - Realm census: the imagegen native bypass is a per-session side table (senpi#5674)

### What changed

- `scripts/realm-census.json`: `imagegen/state.ts#nativeBypass` is replaced by `imagegen/state.ts#nativeBypassSessions`, classified `per-copy-safe` as a side table keyed by objects this copy creates and reads.

### Why

- senpi#5674: the bypass moved from a module-level flag to a `WeakSet` keyed by each session's `sessionManager`, and the census must name every module-scope binding.

### Why an extension could not handle it

- The census table is repository CI data, not runtime behaviour.

### Expected merge conflict zones

- LOW: the two imagegen `state.ts` rows in `scripts/realm-census.json`.

## 2026-12-08 - ./models entry graph takes the OAuth refresh continuity leaf (senpi#3407)

### What changed

- `scripts/check-entry-graphs.mjs`: the `packages/ai` `./models` budget takes one more file for `auth/oauth-refresh-continuity.ts` (40 with senpi#5107's two auth leaves), with its justification line beside the earlier ones.

### Why

- `scripts/check-entry-graphs.mjs`: `auth/oauth-refresh.ts` binds a completed refresh to its tokens and compares the accounts of two credentials through that dependency-free leaf, which `./models` reaches through `auth/resolve.ts`.

### Why an extension could not handle it

- `scripts/check-entry-graphs.mjs`: the entry-point budget is a repository build gate, not an extension surface.

### Expected merge conflict zones

- `scripts/check-entry-graphs.mjs` (LOW): the `./models` comment block and `maxFiles`; another PR adding a `./models` file raises the same number.

## 2026-11-13 - The Claude model support check refuses an empty catalog instead of passing vacuously (senpi#6586)

### What changed

- `scripts/check-claude-code-model-support.mjs`: `catalogClaudeIds` now reads the model id from each catalog row's `id` field and keeps only chat rows (rows with `type: "chat"` or a `chat:` key prefix), and the catalog/binary paths are overridable via `SENPI_CHECK_CATALOG_PATH` / `SENPI_CHECK_BINARY_PATH` test hooks.
- `scripts/check-claude-code-model-support.mjs`: `checkCatalog()` prints a clear error and returns non-zero when `catalogClaudeIds` returns an empty list, so a future catalog key-format change fails loudly instead of printing "knows all 0 catalog Claude ids" and passing (senpi#6310 follow-up).
- `scripts/check-claude-code-model-support.test.mjs`: new test — an empty `anthropic-messages` catalog plus a binary containing the control id exits 1 and names the empty catalog, in both `--strict` and report mode.

### Why

- The check still passed vacuously when it found no Claude ids at all: with the fixture hooks, an empty `anthropic-messages` catalog plus a binary containing the control id printed "knows all 0 catalog Claude ids" and exited 0. A future change to the key format would fail silently again instead of failing loudly.

### Why an extension could not handle it

- `scripts/check-claude-code-model-support.mjs`: release workflow tooling run by `.github/workflows/releasability.yml`.

### Expected merge conflict zones

- LOW: the `checkCatalog()` guard after `catalogClaudeIds` in `scripts/check-claude-code-model-support.mjs`, and the new test case in `scripts/check-claude-code-model-support.test.mjs`.

## 2026-12-06 - Avoid hardcoded retired Anthropic model ID in treeshake smoke entry (senpi#8189)

### What changed

- `scripts/agent-treeshake-smoke-entry.ts`: select the first Anthropic model from the catalog (`models.getModels("anthropic")[0]`) instead of hardcoding `"claude-sonnet-4-5"`, so catalog refreshes that retire that ID pass static checks and browser smoke.

### Why

- Model catalog refresh (#7800) dropped `"claude-sonnet-4-5"`, breaking `ci / Static checks` and `check-browser-smoke.mjs`.

### Why an extension could not handle it

- `scripts/agent-treeshake-smoke-entry.ts` is a repo-level build/smoke verification entry point executed directly by `scripts/check-browser-smoke.mjs` during CI, outside the runtime extension surface.

### Expected merge conflict zones

- `scripts/agent-treeshake-smoke-entry.ts`

## Release staging ships the imagegen skill beside the binary (2026-11-22)

### What changed

- `scripts/build-binaries.sh`: the per-platform staging block copies `dist/core/extensions/builtin/imagegen/skill/` to `skill/` beside each compiled binary, next to the theme and asset directories. `scripts/build-binaries-staging.test.mjs` runs the real staging block and asserts `skill/SKILL.md` lands in the archive.

### Why

- A compiled binary's embedded `type: "file"` import resolves to a Bun locator (`/$bunfs/…`, `B:\~BUN\…`) that no descriptor-based reader or external process can open (senpi#3799). The runtime resolves the skill from the shipped directory beside the executable, so the build must stage it there.

### Why an extension could not handle it

- Release staging is repository build tooling: it runs before any runtime extension loads, and an extension cannot add files to a compiled binary's archive.

### Expected merge conflict zones

- LOW: one staging line pair inside the `# Copy shared files` block, shared with any other lane adding staged assets.

## 2026-12-03 - Standalone archives stage the native grep addon (senpi#3527)

### What changed

- `scripts/copy-native-pty-prebuilds.mjs`: new `--addon pty|grep` (default `pty`); `grep` stages and verifies `native/prebuilds/<target>/senpi_grep.<target>.node` from the merged artifact root under the same required/best-effort rules.
- `scripts/build-binaries.sh`: each archive stages and, after extraction, verifies both the PTY and the grep addon.

### Why

- The archives carried no grep addon, so every standalone binary ran the rg fallback; the npm tarball was fixed by senpi#3513.

### Why an extension could not handle it

- Release packaging is repository build tooling.

### Expected merge conflict zones

- LOW: the PTY staging and `--verify` blocks of `build-binaries.sh`; argument parsing in `copy-native-pty-prebuilds.mjs`.

## 2026-12-03 - Publish requires the native grep prebuilds in the senpi tarball (senpi#3513)

### What changed

- `.github/workflows/native-prebuilds.yml`: Stage artifact copies the grep addon to `native/prebuilds/<host>/senpi_grep.<host>.node` beside the PTY addon instead of leaving it flat at the artifact root under its napi tag name.
- `.github/workflows/publish-npm.yml`: new publish-only step "Stage grep prebuilds into the coding-agent package" copies every downloaded target's grep addon into `packages/coding-agent/native/prebuilds/<target>/` and prints its sha256.
- `scripts/senpi-publish-pack-checks.mjs`: `assertSenpiPackedWorkspaceFiles` takes `requiredNativePrebuildTargets` and throws, naming each missing `native/prebuilds/<target>/senpi_grep.<target>.node`; both pack checks share one supported-target validation.
- `scripts/publish.mjs`: forwards `--require-native-prebuilds` to the senpi pack check too.
- `scripts/native-prebuild-staging.test-support.mjs` (new): the workflow-step runner and fixtures shared by `native-prebuild-staging.test.mjs` and the new `native-grep-prebuild-staging.test.mjs`.

### Why

- The release built the grep addon for every target, but nothing staged it into the senpi package and no check required it, so every installed runtime ran the rg fallback and no release failed.

### Why an extension could not handle it

- Release packaging and its gates are repository build tooling.

### Expected merge conflict zones

- LOW: `NATIVE_PREBUILD_FILE_NAMES` and the end of `assertSenpiPackedWorkspaceFiles` in `senpi-publish-pack-checks.mjs`; `validatePack` in `publish.mjs`; the Stage artifact step and the publish-only staging steps in the two workflows.

## 2026-12-01 - Release without the platform-red gate or CI-basis receipt; auto-revert tooling (senpi#7969)

### What changed

- `scripts/release.mjs`, `scripts/release-ci-evidence.mjs`, `scripts/release-preflight.mjs`: no `assertPlatformsGreen` / `platformBlockers`; `secureCiEvidence` takes no receipt and always waits for the commit's green "Check and test" unless `--force-tests`.
- `scripts/release-cli-args.mjs`: `--ci-basis-receipt` is gone.
- `scripts/ci-platform-scope.mjs`: `classify({ event })`; `FULL_CI_LABEL` and the `--labels` option are gone.
- `scripts/publish-catalog-refresh.mjs`: the refresh PR no longer gets the `run-full-ci` label before auto-merge.
- `scripts/auto-revert.mjs` (new): picks the merge that turned main red and opens its revert PR (idempotent, never a revert of a revert).
- `scripts/exact-revert.mjs` (new), `scripts/check-pr-changelog.mjs`: a PR that exactly reverts a commit on its base passes the changelog gate.
- Deleted: `scripts/ci-platform-red.mjs`, `scripts/cancel-closed-pr-runs.mjs`, `scripts/check-bot-branch-commits.mjs` and their tests.

### Why

- The release reads main's full CI result directly; the platform-red issue and the receipt waiver were parallel gates around it. An automatic revert must pass the changelog gate on its own or auto-merge would never land it.

### Why an extension could not handle it

- Release and CI tooling runs before any extension loads.

### Expected merge conflict zones

- LOW: the evidence block of `release.mjs`, `secureCiEvidence`, `runPreflight`, `parseArgs` in `release-cli-args.mjs`, and `main()` of `check-pr-changelog.mjs`.

## 2026-11-30 - Standalone archives take the PTY addon from the CI artifact (senpi#7902)

### What changed

- `scripts/build-binaries.sh`: new `--native-prebuilds <dir>`. Each archive's `native/prebuilds/<host>/senpi_pty.<host>.node` is staged from that merged artifact root by `scripts/copy-native-pty-prebuilds.mjs`, which prints its sha256 and fails on a missing required target; after the archives are extracted, `--verify` checks the archive's addon equals the artifact's bytes. The checked-in `packages/pty/native/prebuilds` file is no longer read; without the flag the archive ships no PTY addon (pipe fallback).

### Why

- The checked-in darwin-arm64 binary decided what the darwin-arm64 archive shipped, independent of the commit's Rust source.

### Why an extension could not handle it

- The archive layout is produced by the release build script.

### Expected merge conflict zones

- LOW: `scripts/build-binaries.sh` (option parsing, the PTY staging block, the archive extraction loop).

## 2026-11-30 - Hotfix release mode in the release scripts (senpi#7839)

### What changed

- `scripts/release.mjs`, `scripts/release-cli-args.mjs`: `--hotfix-base <tag> --hotfix-picks <pr>=<sha>,...` builds the hotfix tree before stamping, skips main's branch, CI-evidence and platform checks, and pushes only `hotfix/v<version>` and the tag.
- `scripts/release-preflight.mjs`: `--hotfix-prs`/`--hotfix-base` admit the hotfix (base published, each PR merged into main with its merge commit on main) and output `hotfix_base`/`hotfix_picks`.
- `scripts/release-hotfix.mjs`, `scripts/release-hotfix-run.mjs`: admission, the base-tag-plus-picks tree with the release tooling taken from the dispatch commit, the gitleaks scan of the delta, the run record.
- `scripts/hotfix-release.mjs`: the one command agents run; it checks locally and dispatches the workflow.

### Why

- See the `.github/changes.md` entry of senpi#7839.

### Why an extension could not handle it

- Release tooling, not runtime behavior.

### Expected merge conflict zones

- LOW: the evidence and push section of `release.mjs` `main()`; `runPreflight` in `release-preflight.mjs`.

## 2026-11-29 - Packed and compiled checks for the global default extensions (senpi#7782)

### What changed

- `scripts/packed-global-default-extensions.test.ts`: packs the package as npm publishes it, installs it into a temp root and asserts under node and bun that the resource loader registers all four defaults.
- `scripts/compiled-global-default-extensions.test.ts`: builds the host's release binary and asserts that it seeds all four default shims and lists the `/diff` and `/files` commands.

### Why

- senpi's own checks ran from a checkout, where the per-file builtins exist, so neither the npm package nor the compiled binary losing the defaults was visible.

### Why an extension could not handle it

- Release packaging is not reachable from an extension.

### Expected merge conflict zones

- LOW: new files only.

## 2026-11-28 - The bundle build reads each export's module from its declaration; the senpi pack ships one copy (senpi#7659)

### What changed

- `scripts/bundle-entry-points.mjs`: `compiledModuleOf()` maps an export to the compiled module it is built from (its `types` declaration's `.js` sibling), since `import` now names the bundle's output. `exportEntryPoints()` uses it.
- `scripts/check-entry-graphs.mjs`: an export served from the bundle is measured through the same declaration-to-module rule.
- `scripts/senpi-publish-pack-checks.mjs`: the senpi tarball must ship no compiled per-file JavaScript outside `dist/bundle/` (the HTML export's text assets excepted), and every file its `exports` map names.
- `scripts/coding-agent-consumer.mjs`: the install smoke runs the declared bin only; `dist/cli.js` is no longer shipped.
- `scripts/prepare-senpi-bundled-workspaces-pack.test.mjs`, `scripts/coding-agent-consumer.test.mjs`: fixtures without `dist/cli.js`, plus the two new pack rules.

### Why

- Without these, the build would read its own output as input, and a packed tarball could again carry the per-file tree or point an export at a missing file.

### Why an extension could not handle it

- Release and packaging tooling.

### Expected merge conflict zones

- LOW: `exportEntryPoints()`; the target lookup in `check-entry-graphs.mjs`; the top of `assertSenpiPackedWorkspaceFiles`.

## 2026-11-28 - readExtensionModules is module-private (senpi#7671)

### What changed

- `scripts/build-coding-agent-bundle.mjs`: `readExtensionModules()` is no longer exported; its only caller is `writeRuntimeManifest` in the same file.

### Why

- knip failed main's static checks with an unused export after senpi#7662 exported the function without an outside consumer.

### Why an extension could not handle it

- The function belongs to the bundle build script; nothing outside the script uses it.

### Expected merge conflict zones

- LOW: the `readExtensionModules` declaration line in `build-coding-agent-bundle.mjs`.

## 2026-11-28 - runtime-manifest.json lists the extension loader's served modules (senpi#7662)

### What changed

- `scripts/build-coding-agent-bundle.mjs`: `readExtensionModules()` imports the compiled `dist/core/extensions/loader.js` and returns the sorted keys of its `VIRTUAL_MODULES`; `writeRuntimeManifest` writes them as `extensionModules` beside `buildId` and `externals`.
- `scripts/build-coding-agent-bundle.test.mjs`: the built manifest's `extensionModules` must equal the compiled loader's table keys.

### Why

- oh-my-openagent parsed the installed `loader.js` for this set. That parse refuses the `...SENPI_SUBPATH_MODULES` spread added in senpi#7657, and the file goes away when the per-file tree stops shipping.

### Why an extension could not handle it

- The manifest is a build artifact.

### Expected merge conflict zones

- LOW: `writeRuntimeManifest` in `build-coding-agent-bundle.mjs`.

## 2026-11-28 - The release bundle emits an entry for every exports subpath (senpi#7657)

### What changed

- `scripts/bundle-entry-points.mjs`: `exportEntryPoints()` reads the coding-agent manifest's `exports` and returns one entry per subpath whose `import` condition names a compiled module, named for it (`.` is `index`). The `runtime-manifest.json` data export has no entry. `bundleRequiredInputs()` lists them in place of the hand-written `index`, `rpc-entry` and `client` inputs.
- `scripts/build-coding-agent-bundle.test.mjs`: the built bundle carries an entry for every exports subpath and the file each data export names.
- `scripts/build-coding-agent-bundle.mjs`: the main split build takes `cli` plus every export entry, so each subpath shares the CLI's module instances. The plugin that empties `bun/runtime-modules` for Node no longer applies to that module's own entry, so `dist/bundle/bun-runtime.js` keeps its real contents.
- `scripts/node-bundle-smoke.test.ts`: under Node and Bun, an extension importing every library subpath gets, export for export, the running bundle's own entry for it.

### Why

- First stage (S2a) of shipping one copy of the code: the bundle must serve every subpath before `exports` can point at it. `exports` and the per-file tree stay unchanged in this stage.

### Why an extension could not handle it

- The bundle layout is release build tooling.

### Expected merge conflict zones

- LOW: the main `build()` call's `entryPoints` and `bunRuntimeModulesPlugin` in `build-coding-agent-bundle.mjs`; `bundleRequiredInputs()`.

## 2026-11-26 - One publisher per release tag; the draft cleanup keeps a draft another run published (senpi#7469)

### What changed

- `scripts/release.mjs`: after preparing a version, the closing line says the tag's Build Binaries run publishes it (it dispatches `publish-npm.yml` publish-only itself). It no longer prints a `gh workflow run publish-npm.yml ... -f publish-only=true` command for a person to run. If that publish-only run fails, it says to re-run it (`gh run rerun <its run id> --failed`, which keeps `build_run_id` so finalize runs again) and to dispatch publish-only by hand only when Build Binaries itself failed.
- `scripts/release-draft-cleanup.sh`: before deleting a draft GitHub Release because npm lacks the version, it lists the `publish-npm.yml` dispatch runs. It keeps the draft (exit 1, with the recovery steps) while a run that really published the version succeeded: a dispatched run whose title has the version and `publish-only` and not `dry-run`. The stamp run and dry runs carry the version in their titles too and do not count. It also keeps the draft when the runs cannot be listed.

### Why

- For 2026.11.25 the printed hand dispatch and the tag's Build Binaries dispatch both published. The hand run published every package. Build Binaries' run met the registry's lag on the main package and failed, and its finalize deleted the draft even though npm had the release.

### Why an extension could not handle it

- This is release tooling, which runs in GitHub Actions; no extension runs there.

### Expected merge conflict zones

- LOW: the closing log line of `scripts/release.mjs`; the end of `scripts/release-draft-cleanup.sh`, before its final delete.

## 2026-11-25 - The Windows zip is written without Info-ZIP when it is absent (senpi#7473)

### What changed

- `scripts/build-binaries.sh`: `zip_current_dir` writes `pi-windows-*.zip`. Where `zip` is installed (the release runners) it still runs `zip -r <archive> .`. Without `zip` it uses the bsdtar Windows ships as `%SystemRoot%\System32\tar.exe` (`tar -a -c -f`), naming the entries so they carry no `./` prefix, and it fails with a named error when neither is present.

### Why

- On a Windows runner, the only way to get `zip` was to install it from the Chocolatey community feed. On main at 58c99669b0 the feed answered with 504s after about 3.3 min per attempt, and the `Compiled extensions (Windows)` job hit its time limit and was cancelled. bsdtar writes the same archive for its consumers: the same entries, including directory entries and dotfiles, and the same sizes and CRCs.

### Why an extension could not handle it

- This is release and CI build tooling. Extensions do not run while binaries are archived.

### Expected merge conflict zones

- LOW: the "Create archives" block of `scripts/build-binaries.sh`.

## 2026-11-21 - The release ships the committed model catalog and never regenerates it (senpi#2287)

### What changed

- `scripts/release.mjs`: the test-evidence step no longer regenerates the model catalog, re-checks the provider defaults or commits a release-only catalog commit; it waits for the release commit's green "Check and test" as before. `--tested-sha` is gone: `--sha <sha> --shard-results <dir>` releases the commit the forced-suite matrix jobs tested, which is now always the dispatched commit, and preflight requires HEAD reachable from origin/main with no catalog-child exception.
- `scripts/local-release.mjs`: the local release smoke no longer regenerates the catalog or runs `check:provider-defaults` before its check; it builds and packs the committed catalog, as the release does.

### Why

- The regeneration was the single root cause of four release failure modes measured 2026-11-07..21: the refusal that asked for `force_tests` (runs 44873606382, 44755112301), the 25-28 min forced cuts it forced, the pinned merge-back conflict on `providers/data/.manifest.json` and `openrouter.json` (run 44870406986, senpi#6119), and models a test pins dropped by an untested regeneration (senpi#2287, senpi#4127). Catalog changes reach main through the refresh workflows' own PRs, whose CI tests them.

### Why an extension could not handle it

- This is release tooling. Extensions do not run in the release workflow.

### Expected merge conflict zones

- LOW: the module docblock, `preflight` and `main()` of `scripts/release.mjs`; the check/test block of `scripts/local-release.mjs`.

## 2026-11-21 - Publish-only accepts a version already shipped by a concurrent run (senpi#1831)

### What changed

- `scripts/publish.mjs`: captures npm publish errors and uses the existing bounded registry retry to verify the exact `name@version` after a duplicate-version conflict. It continues only when the registry returns the requested version and never retries the publish.
- `scripts/publish-command.mjs`: distinguishes duplicate-version conflicts from other failures and preserves the original publish error when registry verification cannot confirm the version.

### Why

- A pre-publish registry lookup can miss a concurrent publication. The next PUT then conflicts even though another run already shipped the version.

### Why an extension could not handle it

- The release workflow calls the repository's publish script directly; no extension runs on that path.

### Expected merge conflict zones

- LOW: the publish loop in `scripts/publish.mjs`.

## 2026-11-16 - release-finalize.mjs joins the binary and npm halves of a release (senpi#6851)

### What changed

- `scripts/release-finalize.mjs` (new): reads the Build Binaries run's staging and smoke jobs and the publish run's `release` job, then does one of the following.
  - If either half is still running, it does nothing (exit 0).
  - Otherwise it publishes the draft (and does nothing more when the release is already public), or runs `release-smoke-failure-issue.mjs` when the smoke failed after npm, or runs `release-draft-cleanup.sh` when staging or npm failed. Each of these exits non-zero.
- `scripts/release-draft-cleanup.sh`: a new `PUBLISH_RELEASE_RESULT` env carries the publish run's `release` job result. When it is set, it decides instead of the run status, because the run stays in progress while its finalize job runs.
- `scripts/release-smoke-failure-issue.mjs`: opens no second issue when one with the same title exists.
- `scripts/await-dispatched-run.sh` and its test: removed; nothing polls the publish run any more.
- Tests:
  - `scripts/release-finalize.test.mjs` (new) covers the state readers, the decision table and the script against fake `gh`/`npm`.
  - `scripts/build-binaries-release-recovery.test.mjs`, `scripts/build-binaries-npm-dispatch.test.mjs`, `scripts/release-smoke-failure-issue.test.mjs` and `scripts/release-draft-cleanup.test.mjs` pin the new graph, the shared concurrency group and the new cases.

### Why

- A runner must not idle while the publish run works, and the release must still finish exactly as before.

### Why an extension could not handle it

- These are the repository's own release scripts.

### Expected merge conflict zones

- LOW: the publish-run branch of `scripts/release-draft-cleanup.sh`.

## 2026-11-16 - A dry run with a CI-basis receipt previews the refusal of a red hosted run (senpi#6859 follow-up)

### What changed

- `scripts/release-ci-evidence.mjs`: with `--dry-run --ci-basis-receipt`, when the previewed hosted "Check and test" run concluded red, the dry run logs `the live run would refuse: CI failed on <sha>: ...; a ci_basis_receipt waives only the wait for hosted CI, not a red result` instead of `no CI wait (...)`. The live refusal and the preview share one message (`receiptRefusal`).

### Why

- Review of senpi#6867 (LOW L1): the dry run said the release would go ahead while the live run stops on that red run.

### Why an extension could not handle it

- The release CLI is repository tooling, not agent runtime.

### Expected merge conflict zones

- LOW: the dry-run branch and the receipt branch of `secureCiEvidence`.

## 2026-11-16 - A CI-basis receipt waives the hosted CI wait, not a red hosted run (senpi#6859 follow-up)

### What changed

- `scripts/release-ci-evidence.mjs`: with `--ci-basis-receipt`, `secureCiEvidence` reads the pinned commit's "Check and test" runs once (no polling, no wait) and stops the release when that run concluded red; an unfinished, missing, superseded or unreadable run is waived as before.
- `scripts/release-cli-args.mjs`: `--ci-basis-receipt` refuses a blank or space-padded id.

### Why

- Review of senpi#6861 (LOWs L1, L2): the receipt waives the wait for hosted CI; it must not override a hosted result that is already known to be red, and the CLI must refuse the same blank ids the workflow refuses.

### Why an extension could not handle it

- The release CLI is repository tooling, not agent runtime.

### Expected merge conflict zones

- LOW: the receipt branch at the end of `secureCiEvidence` and the receipt checks in `parseArgs`.

## 2026-11-16 - release.mjs --ci-basis-receipt skips only the hosted CI wait (senpi#6859)

### What changed

- `scripts/release-cli-args.mjs`: new `--ci-basis-receipt <id>`; it needs `--sha` and refuses `--force-tests` and `--tested-sha`.
- `scripts/release-ci-evidence.mjs`, `scripts/release.mjs`: with a receipt, `secureCiEvidence` logs `test gate: hosted CI wait waived by ci_basis_receipt <id> for the pinned commit <sha>` and returns instead of calling `awaitCiEvidence`. The catalog regeneration and its force_tests rule, the pinned-commit checks and the platform gate still run.

### Why

- The release workflow's receipt step (senpi#6859) needs a way to tell the release CLI that the hosted CI wait was waived for the pinned commit.

### Why an extension could not handle it

- The release CLI is repository tooling, not agent runtime.

### Expected merge conflict zones

- LOW: the option table of `parseArgs` and the tail of `secureCiEvidence`.

## 2026-11-16 - The release refuses while a macOS/Windows job is red on main (senpi#6834)

### What changed

- `scripts/release.mjs`: after the test evidence (all three paths: CI evidence, `--force-tests`, `--tested-sha`), `assertPlatformsGreen` (`scripts/release-ci-evidence.mjs`) reads the latest settled main push run of each workflow with macOS/Windows legs (`scripts/ci-platform-red.mjs`) and refuses before the version commit when one has a failed macOS/Windows job or cannot be read. A dry run only reports it.

### Why

- Pull requests no longer run macOS/Windows (senpi#6834), so main is where those legs are tested; a release must not ship over a red one.

### Why an extension could not handle it

- The release CLI is repository tooling, not agent runtime.

### Expected merge conflict zones

- LOW: the line after the evidence block in `main()` of `release.mjs`.

## 2026-11-13 - run-workspaces --alongside runs one workspace next to the others (senpi#6649)

### What changed

- `scripts/run-workspaces.mjs`: `--alongside <workspace>` runs that workspace in its own lane while the other selected workspaces run one at a time in path order in a second lane; refused together with `--parallel`; a selection that leaves the workspace out runs as before.
- `scripts/run-workspaces-lanes.mjs` (new): the second lane starts only when `os.availableParallelism()` (or `RUN_WORKSPACES_PARALLELISM`) is at least 8, else the run stays sequential; both lanes share one signal fan-out and the second lane starts nothing after a signal.
- `scripts/package-manager.mjs`: `createSignalFanout()` exposes `signalled()`.

### Why

- Lets the root `test` script use idle cores without oversubscribing small machines (senpi#6646).

### Why an extension could not handle it

- These are root orchestration scripts; no extension hook runs workspace scripts.

### Expected merge conflict zones

- LOW: the argument parser and the dispatch block in `runWorkspaces` in `run-workspaces.mjs`; the fan-out object in `createSignalFanout`.

## 2026-11-15 - Entry-graph budget for the pi-agent-core read-folders subpath (senpi#6740)

### What changed

- `scripts/check-entry-graphs.mjs`: `./read-folders` of `packages/agent` is budgeted at 10 files and may not reach `packages/ai/`, the agent loop, the harness runtime or env.

### Why

- The subpath exists so a Worker bundle of the tools does not pull the AI package; the budget keeps it that way.

### Why an extension could not handle it

- Repository checks are not an extension surface.

### Expected merge conflict zones

- LOW: the `packages/agent` block of `BUDGETS`.

## 2026-11-15 - runRelease spawns its live run from main without a dead option (senpi#6691 review)

### What changed

- `scripts/registry-preflight.test.mjs`: `runRelease` loses the `{ ref }` option no caller passes since #6691's L1 fix removed the refusal case; it pins the live run to `refs/heads/main` inline, where the two preflight cases need it.

### Why

- senpi#6691's review left one LOW: the option was dead code, kept only for a future caller.

### Why an extension could not handle it

- Release tooling tests; extensions do not run in them.

### Expected merge conflict zones

- LOW: the `runRelease` helper in `scripts/registry-preflight.test.mjs`.

## 2026-11-14 - The registry preflight tests set their own ref (senpi#6690)

### What changed

- `scripts/registry-preflight.test.mjs`: the stub environment strips `GITHUB_ACTIONS` and `GITHUB_REF`, so no spawned `release.mjs`/`publish.mjs` inherits the runner's pair, and `runRelease` sets the pair per case (a live run from `refs/heads/main`, the state the registry preflight needs behind the live-run ref guard; the guard's own refusal cases stay in `release-ref-guard.test.mjs`). The `publish.mjs` case keeps the explicit pair it already set.

### Why

- The two `release.mjs registry preflight` cases inherited the CI job's `GITHUB_REF`, so on every pull-request run the senpi#6645 ref guard stopped `release.mjs` before the registry preflight the cases test (senpi#6690); main's own run was green only because its ref is `refs/heads/main`.

### Why an extension could not handle it

- Release tooling tests; extensions do not run in them.

### Expected merge conflict zones

- LOW: the `runRelease` helper and the `withStubs` env in `scripts/registry-preflight.test.mjs` (senpi#6662 touches neighboring release scripts, not this file).

## 2026-11-13 - The forced release suite runs as matrix jobs on the tested commit (senpi#6642)

### What changed

- `scripts/release.mjs`: a new `--tested-sha <sha>` option (with `--sha` and `--shard-results <dir>`) releases the commit the forced-suite matrix jobs of `publish-npm.yml` tested. It skips the catalog regeneration and the in-job suite. Before stamping it refuses unless HEAD is that commit, `--sha` is on main's first-parent history, the tested commit is `--sha` itself or one commit whose only parent is `--sha` and whose diff touches only `REGENERATED_CATALOG_PATHS`, and every matrix job's result file reports a pass with tests on it. `--tested-sha` refuses `--force-tests`. Usage and argument parsing moved to `release-cli-args.mjs`, logging and git calls to `release-commands.mjs`, and the CI and tested-commit evidence to `release-ci-evidence.mjs`. Every other path behaves as before.
- `scripts/release-pin.mjs`: `assertReleasableCommit`, the read-only checks of `pinReleaseCommit`, is exported for the tested-commit path.
- `scripts/release-test-gate.mjs`: `catalogCommitMessage` names the release-only catalog commit in both paths. `REGENERATED_CATALOG_PATHS` now selects only what `packages/ai/scripts/generate-models.ts` writes: `models.generated.ts`, `providers/data/` and `providers/*.models.ts`, instead of all of `providers/`, which also holds hand-written provider code. `isRegeneratedCatalogPath` counts a `*.models.ts` shard only when it carries the generator's header; fork-owned shards such as `kimi-coding.models.ts` are hand-written. `changedCatalogPaths` lists the changed generator files, and both catalog commits stage exactly those. `scripts/model-catalog-refresh.mjs` reads the same narrower pathspec.
- `scripts/release-forced-test-suite.mjs`: `FORCED_SHARD_JOBS` (6) is the matrix's coding-agent shard count, and `runForcedTestSuite` takes an `observe` line hook. The in-job `--force-tests` path keeps its 2 shards.
- `scripts/release-forced-prepare.mjs` (new): the prepare job. It pins `--sha`, regenerates and checks the catalog, commits a changed catalog on the release only, bundles that commit, and writes `base_sha`, `tested_sha`, `tested_tree`, `version` and `bundle`. When nothing changed, it outputs the dispatched commit and writes no bundle. The base commit is resolved once there and printed in full as a log line and the `base_sha` output. With `force_tests`, every later job and `release.mjs --sha` use that output, including when the dispatch named a sha.
- `scripts/release-forced-test-part.mjs` (new): one matrix job. It runs `rest` (scripts and every workspace but coding-agent) or coding-agent `--shard=i/6` on the tested commit only, and writes its result file.
- `scripts/release-forced-suite-results.mjs` (new): writes the per-part result files and checks all of them. `scripts/release-tested-lineage.mjs` (new): the lineage rule. It also provides `assertHeadOnOriginMain`, which `release.mjs` `preflight` now calls (senpi#6645): a release refuses unless HEAD is reachable from the freshly fetched origin/main, or is the single catalog-only child of a commit that is. A local branch named `main` no longer satisfies preflight on its own, because `git checkout -B main` can name any commit. `scripts/release-ref-guard.mjs` (new) adds `assertLiveRunOnMain`. Inside GitHub Actions (`GITHUB_ACTIONS=true`), `release.mjs` and `publish.mjs` refuse a run that is not a dry run unless `GITHUB_REF` is `refs/heads/main`; a missing `GITHUB_REF` also refuses. Local runs are unaffected. This lock is independent of the workflow's step conditions, which also give the release step an empty push token and an uncredentialed origin on any other ref. `changedCatalogPaths` parses `git status --porcelain -z`, so paths that git would quote, and staged renames, come back as stageable paths.

### Why

- A forced cut spent 74.6 of its 89.6 min running the suite in the one release job, with coding-agent in two shards on four vCPUs. Six shard jobs and one rest job each get their own runner, so the suite's wall time falls to about one shard. The release still tags only the tree those jobs tested.

### Why an extension could not handle it

- This is release tooling. Extensions do not run in the release workflow.

### Expected merge conflict zones

- MEDIUM: the imports and `main()` of `scripts/release.mjs`. Code that sat in the moved helpers now lives in `release-cli-args.mjs`, `release-commands.mjs` and `release-ci-evidence.mjs`.

## 2026-11-13 - A release refuses a publish-set package the npm registry does not know (senpi#6636)

### What changed

- `scripts/npm-registry.mjs`: `assertRegistryPackagesKnown(names, lookup)` asks the registry about every value of `registryPackageNames` (`npm view <name> name` by default) and throws one error that lists every unknown name and the two manual first-publish steps. A registry failure other than a 404 propagates unchanged, so it is never read as known or unknown. `queryWithRetry` retries a failure that is not a 404 a fixed number of times (3 attempts, a short fixed pause; a 404 is never retried) for the caller that passes it. Run directly (`node scripts/npm-registry.mjs`), the module performs that check and exits 1 on an unknown name.
- `scripts/release.mjs`: calls it first, before the pinned build, the catalog regeneration, the forced suite and any commit, tag or push; `--dry-run` runs it too.
- `scripts/publish.mjs`: calls it right after the publish arguments are resolved, before any package is staged, packed or published, with the retrying lookup: it runs after the tag is pushed, where one registry timeout would fail the publish and cost the version.

### Why

- npm trusted publishing cannot do a package's first publish. A release that reached `npm publish` with an unknown name published part of the set and stopped there, after the tag was pushed (senpi#6636, senpi#5784).

### Why an extension could not handle it

- Release and publish tooling is not an extension surface.

### Expected merge conflict zones

- LOW: the first lines of `main()` in `release.mjs`, the line after `publishArgs` in `publish.mjs`, and the end of `npm-registry.mjs`.

## 2026-11-12 - The bundle resolves the MCP SDK's zod imports to one pinned zod, whatever the install layout (senpi#6497)

### What changed

- `scripts/build-coding-agent-bundle.mjs`: the plugin list carries `zodSingleCopyPlugin` (`scripts/bundle-zod-single-copy-plugin.mjs`), which redirects every `zod`, `zod/v4`, `zod/v4-mini` and `zod/v3` import made by the MCP SDK's own modules to the zod that `packages/coding-agent` depends on (4.6.7); an import the pinned copy cannot serve fails the build instead of falling back to the hoisted copy, and a package nested under the SDK's own `node_modules` is not redirected. After emitting, the build runs `assertBundleZodCores` (`scripts/bundle-zod-core-guard.mjs`): every emitted file is scanned for zod cores older than 4.6.6, and the only allowed ones are pinned by file, version and count (one 4.6.2 in the Claude agent SDK's chunk, one in the session worker); a missing or empty bundle fails the scan.
- `scripts/build-coding-agent-bundle.test.mjs`, `scripts/bundle-zod-single-copy-plugin.test.mjs`, `scripts/bundle-zod-core-guard.test.mjs`, `scripts/mcp-sdk-zod-lock.test.mjs`: the plugin against an npm-style hoisted 4.0.0 `zod/v4` (redirect, fail-closed, nested package left alone), the guard against the bypass cases (missing bundle, no `.js`, a second 4.6.2, a 4.6.2 outside the pinned files), the built bundle, and both lockfiles' resolution of the SDK's zod.

### Why

- Release builds install with npm, whose lockfile hoisted zod 3.25.76 to the root; the MCP SDK's `zod/v4` then bundled a zod 4.0.0 core that parses remote MCP server responses. bun installs hid it.
- The standalone binaries (`npm ci` + `bun build --compile`) do not go through esbuild, so the plugin alone could not protect them; the lockfile refresh below does, and the guard fails any build that ships a new stale copy.
- The Claude agent SDK embeds its own minified zod (4.6.2) inside `sdk.mjs`; that copy is not an import and cannot be redirected, so it is pinned as the one allowed exposure.

### Why an extension could not handle it

- The bundle build is core.

### Expected merge conflict zones

- LOW: the import list and `commonBuildOptions` plugin list in `scripts/build-coding-agent-bundle.mjs`.

## 2026-11-11 - correction to the senpi#4312 publish.mjs entry (senpi#6434)

### What changed

- `scripts/senpi-publish-pack-checks.mjs`: no code change. The senpi#4312 entry lists `SOCKET_SECRET_BRIDGE_TARGETS` among the module's additions as if it were public. In fact the module exports only `socketSecretBridgeFile(target)`, which validates the target against a module-private list, plus the `options.requiredSocketSecretTargets` check that rejects a senpi tarball missing a named bridge.

### Why

- The senpi#4312 entry read as if `SOCKET_SECRET_BRIDGE_TARGETS` were an exported API (review follow-up, sisyphuslabs/omo-desktop-app#4199). Fragments never edit an existing tracker entry, so the correction is its own entry.

### Why an extension could not handle it

- Publishing runs in the release tooling, outside the agent runtime.

### Expected merge conflict zones

- None: tracker text only.

## 2026-11-11 - The realm-registry package joins the build, release and publish sets; realm census (omo#12965)

### What changed

- `scripts/release-packages.mjs`, `scripts/registry-packages.mjs`, `scripts/local-release.mjs`, `scripts/senpi-publish-pack-checks.mjs`, `scripts/build-all.mjs`: `packages/realm-registry` (`@earendil-works/pi-realm-registry`, published as `@code-yeongyu/senpi-realm-registry`) is versioned in lockstep, built in the first phase, packed, published and pack-checked like telemetry.
- `scripts/check-entry-graphs.mjs`: knows the package's source directory.
- `scripts/check-realm-census.mjs`, `scripts/realm-census-roots.mjs`, `scripts/realm-census-population.mjs`, `scripts/realm-census-initializers.mjs`, `scripts/realm-census-source.mjs`, `scripts/realm-census.json` (new): the realm census. Every workspace package whose code runs in the engine realm is a root, and every module-scope binding or static class field in a root that can hold state must be classified in the table. An unclassified, stale or reclassified entry, a root set that differs from the table, or an `AsyncLocalStorage` kept per copy without a recorded ground fails `bun run check`.

### Why

- pi-ai ships on its own and machine-ops is vendored into the engine tarball, so the helper they both import has to be a published package. The census makes a new cross-copy table an explicit review decision instead of something a review has to notice.

### Why an extension could not handle it

- Release and check tooling is not an extension surface.

### Expected merge conflict zones

- LOW: the package lists in the release scripts. MEDIUM: `scripts/realm-census.json`, which every PR that adds, renames or removes module-scope state in a root must update.

## 2026-11-10 - The bundle build refuses a redaction module copy without the shared registry (senpi#6334)

### What changed

- `scripts/bundle-redaction-registry-guard.mjs` (new): `assertRedactionRegistryCopies(bundleDir)` finds every emitted `.js` file that defines `rememberResolvedReferenceValue` and fails unless each one carries the registry slot key, or when no file defines it.
- `scripts/build-coding-agent-bundle.mjs`: `buildBundle` runs the guard after `validateExternalImports`.

### Why

- `scripts/bundle-redaction-registry-guard.mjs`: the bundle emits the redaction module more than once (shared chunk and the self-contained session-worker entry); a copy keeping a private set would not redact values another copy resolved (code-yeongyu/oh-my-openagent#12965).

### Why an extension could not handle it

- `scripts/build-coding-agent-bundle.mjs`: release bundle tooling.

### Expected merge conflict zones

- LOW: the guard import and the one call after `validateExternalImports(metafiles)` in `scripts/build-coding-agent-bundle.mjs`.

## 2026-11-06 - The forced release suite runs coding-agent as parallel shards (senpi#6139)

### What changed

- `scripts/release-forced-test-suite.mjs` (new): `planForcedTestSuite` and `runForcedTestSuite`. The forced suite runs `npm run test:scripts`, then each other workspace's `test` script one at a time (`run-workspaces.mjs --workspace <path> test`), then `packages/coding-agent` as `FORCED_CODING_AGENT_SHARDS` (2) parallel `test -- --shard=i/2` runs, so every test still runs once. Each step runs under `release-forced-test-supervisor.mjs` with one shared 110-minute budget. The log gets a wall line per step and a total wall line. A failed step fails the suite after every step ran. A timeout names each step still running and its elapsed minutes.
- `scripts/release.mjs`: `runForcedTests` and `main` are async and await `runForcedTestSuite` from the new module.
- `scripts/release-test-gate.mjs`: `runForcedTestSuite` and `FORCED_TEST_SUITE_TIMEOUT_MS` moved to `release-forced-test-suite.mjs`.
- `scripts/release-forced-test-supervisor.mjs`: header comment names its new caller.

### Why

- `scripts/release-forced-test-suite.mjs`: a forced release on 2026-11-06 (run 42284532624) spent 98.8 min in coding-agent alone and was stopped by the 110-minute cap with "the in-job suite hung", though nothing hung. Every release that regenerates the model catalog needs `force_tests`. With `CI` set, each coding-agent vitest run uses two fork workers, so two shards fill the 4-vCPU release runner without oversubscribing it. That brings the suite to about 60 min.

### Why an extension could not handle it

- `scripts/release-forced-test-suite.mjs`: the release orchestration and its test gate are repository build tooling.

### Expected merge conflict zones

- LOW: `scripts/release.mjs` `runForcedTests`, `main` and the forced-suite import; `scripts/release-test-gate.mjs` imports.

## 2026-11-05 - Standalone compiles keep linkedom's optional canvas external (senpi#6045)

### What changed

- `scripts/build-binaries.sh`: both release `bun build --compile` commands pass `--external canvas`; the "Building trusted native dependencies" step (`npm rebuild canvas --foreground-scripts`) is removed.
- `scripts/bun-release-externals.mjs` (new): `bunReleaseExternalFlags`, the one externals list every JS/TS Bun build of the release entry graph spreads (`compiled-extension-load.test.ts`, `bun-bundle-provider-coverage.test.ts`, both `release-graph-*.test.ts`, the QA `compiled-generations.mjs`). `build-binaries-flags.test.mjs` pins the shell and `build:binary` commands to it and fails any script that builds the release graph without spreading it.

### Why

- `bun build --compile` resolved canvas's `require('../build/Release/canvas.node')` even behind linkedom's optional `try/catch`, so the build rebuilt canvas first. On Windows a failed prebuilt download fell back to a node-gyp build that cannot find `cairo.h`, failing `Compiled extensions (Windows)` (senpi#6045). senpi never needs canvas: linkedom falls back to its JS shim, as the Node bundle already does.

### Why an extension could not handle it

- The release compile recipe is build tooling, outside any extension.

### Expected merge conflict zones

- LOW: one flag on each of the two compile lines, the removed two-line rebuild step, and one new module.

## 2026-11-04 - senpi vendors machine-ops instead of publishing it (senpi#5784)

### What changed

- `scripts/registry-packages.mjs`: `@code-yeongyu/senpi-machine-ops` leaves the npm publish set.
- `scripts/prepare-senpi-bundled-workspaces.mjs`: vendors `packages/machine-ops/dist/src` under `vendor/senpi-machine-ops/` in the senpi tarball and rewrites the emitted root and `/in-process-holder` imports to relative paths, the same way it already handles client/protocol. Each vendored workspace now names its manifest and its entry files, and the leak check matches only quoted specifiers, so a comment that names a vendored package no longer fails staging.
- `scripts/prepare-senpi-publish-manifest.mjs`: the staged senpi manifest drops the machine-ops dependency with client/protocol, so it no longer pins machine-ops to an exact version.
- `scripts/senpi-publish-pack-checks.mjs`: the senpi tarball must carry the vendored machine-ops entries, and the published-package file check no longer lists machine-ops.
- `scripts/publish-registry-dependencies.test.mjs`: every registry package source must have a `CHANGELOG.md` next to its `package.json`.

### Why

- #5603 added machine-ops to the publish set without `packages/machine-ops/CHANGELOG.md`, so the v2026.11.4-1 Build Binaries run failed at "Prepare GitHub release payload" (`release-notes.mjs extract --published`). The package was also never on npm, and npm trusted publishing cannot do a first publish. senpi's tools import it at runtime (`packages/coding-agent/src/core/tools/machine.ts`), so it ships inside the senpi tarball instead.

### Why an extension could not handle it

- Release and publish tooling is repository infrastructure.

### Expected merge conflict zones

- LOW: the package lists in `registry-packages.mjs`, `prepare-senpi-publish-manifest.mjs` and `senpi-publish-pack-checks.mjs`.

## 2026-11-03 - Release scripts carry the machine-ops workspace (senpi#5592)

### What changed

- `scripts/release-packages.mjs`: `packages/machine-ops/package.json` joins the lockstep CalVer set.
- `scripts/local-release.mjs`: local release builds and packs `@code-yeongyu/senpi-machine-ops`.
- `scripts/registry-packages.mjs`, `scripts/prepare-senpi-publish-manifest.mjs`, `scripts/senpi-publish-pack-checks.mjs`, `scripts/build-all.mjs`: the package is published under its own name with an exact version in the senpi manifest, its tarball must carry `dist/src/index.js` and the conformance entry, and it builds after pty.

### Why

- A remote machine executor and the agent's own tools must share one implementation of file and process operations, their limits and their permission checks. The shared layer is the new engine-free workspace package `packages/machine-ops` (`@code-yeongyu/senpi-machine-ops`), which imports nothing from `packages/agent` or `packages/coding-agent`.

### Why an extension could not handle it

- Release and build tooling is repository infrastructure.

### Expected merge conflict zones

- LOW: the package lists in `release-packages.mjs`, `local-release.mjs`, `registry-packages.mjs` and `build-all.mjs`.

## 2026-10-26 - publish.mjs requires the socket-secret bridge it is told to (senpi#4312)

### What changed

- `scripts/publish.mjs`: new `--require-socket-secret-bridge=win32-<arch>[,...]` flag, passed to `assertSenpiPackedWorkspaceFiles` for the senpi tarball.
- `scripts/senpi-publish-pack-checks.mjs`: `SOCKET_SECRET_BRIDGE_TARGETS`, `socketSecretBridgeFile(target)`, and an `options.requiredSocketSecretTargets` check that rejects a senpi tarball missing a named bridge.

### Why

- The bridge has no runtime fallback (sisyphuslabs/omo-desktop-app#4199), so unlike the PTY prebuild a missing target must block the publish, the best-effort arm64 build included.

### Why an extension could not handle it

- Publishing runs in the release tooling, outside the agent runtime.

### Expected merge conflict zones

- LOW: argument parsing at the top of `publish.mjs` and `validatePack`.

## 2026-11-03 - Loopless worker entry in the release binaries (senpi#5438)

### What changed

- `scripts/build-binaries.sh`: both `bun build --compile` lines (Windows and the other platforms) add `./src/modes/rpc/loopless-worker.ts` after `./src/modes/rpc/session-worker.ts`.

### Why

- Release binaries must contain every worker entry the runtime can start; the loopless worker isolate is new (senpi#5413).

### Why an extension could not handle it

- This is the release binary build itself.

### Expected merge conflict zones

- LOW: the two compile lines, which other worker entries also extend.

## 2026-10-30 - pi-ai ./models entry budget +3 (senpi#3975)

### What changed

- `scripts/check-entry-graphs.mjs`: `./models` budget 33 -> 36 for `provider-diagnostic.ts`, `utils/provider-diagnostic-vocabulary.ts` and `utils/provider-diagnostic-carrier.ts`, reached from `api/lazy.ts`.

### Why

- senpi#3975: `lazyStream` must keep a validated attached diagnostic.

### Why an extension could not handle it

- Repository tooling.

### Expected merge conflict zones

- LOW: the `./models` budget comment.

## 2026-10-27 - pi-ai models entry budget covers the login-id leaf (senpi#4099)

### What changed

- `check-entry-graphs.mjs`: the `@earendil-works/pi-ai/models` entry budget is 32 files: `auth/pool/login-id.ts`, the one-function leaf `models.ts` now imports so `Models.login` stamps a fresh `loginId` on the credential it commits.

### Why

- The lightweight models entry owns the login write path, so it carries the stamp a sign-in writes.

### Why an extension could not handle it

- The entry-graph budget is repository tooling.

### Expected merge conflict zones

- LOW: the `./models` budget comment and its `maxFiles` line.

## 2026-11-01 - Kill guard judge entry shipped in the npm bundle (senpi#5349, PR #5358)

### What changed

- `scripts/build-coding-agent-bundle.mjs`: a `kill-guard-check` lazy entry (in `scripts/bundle-entry-points.mjs`) emits `core/kill-guard/check-entry.js` as `kill-guard-check.js`. The build fails when `core/kill-guard/runtime.js` lands in a different directory, because that module resolves the entry by URL.

### Why

- On an npm install the runtime shims run the judge as the host's runtime plus this entry script.

### Why an extension could not handle it

- This is the release bundle build itself.

### Expected merge conflict zones

- LOW: `lazyEntryPoints` in `scripts/bundle-entry-points.mjs` next to the `kill-guard` entry, and the directory checks in `buildBundle`.

## 2026-11-01 - Kill guard judge shipped as its own module in every layout (senpi#5349, PR #5354)

### What changed

- `scripts/build-coding-agent-bundle.mjs`: the build fails when the judge (`kill-guard.js`, emitted by a new `kill-guard` lazy entry in `scripts/bundle-entry-points.mjs`) and the chunk `core/kill-guard/host.js` lands in are in different directories.
- `scripts/build-binaries.sh`: both release `bun build --compile` commands embed `./src/core/kill-guard/index.ts`.
- `scripts/create-source-archive.sh`: the source archive requires `packages/coding-agent/src/core/kill-guard/index.ts`.

### Why

- A codemode worker cannot resolve the `@code-yeongyu/senpi` peer specifier in every layout, so the host hands it a URL to the judge's own file, which must exist in the npm bundle, the compiled binary and the source archive.

### Why an extension could not handle it

- These are the release build scripts themselves.

### Expected merge conflict zones

- LOW: `lazyEntryPoints` in `scripts/bundle-entry-points.mjs`, the path-identity directory check in `buildBundle`, the two compile lines and the required-path list.

## 2026-11-02 - Refuse a release version the shipped update checker cannot order (#5406, PR #5411)

### What changed

- `scripts/release-version-guard.mjs`: new guard. It imports `comparePackageVersions` from the tree's own `packages/coding-agent/src/utils/version-check.ts` and refuses a version unless that checker orders it equal to itself and never before the bare release of its date. `node scripts/release-version-guard.mjs <version>` exits 1 with the reason.
- `scripts/release.mjs`: `main()` runs the guard as a subprocess right after the version is resolved, explicit or auto-computed, so a pinned `--sha` cut checks the pinned tree's checker.
- `.github/workflows/publish-npm.yml`: the release job runs the guard on an explicit version after installing dependencies, before any release or publish step; in publish-only that is the tag's tree.

### Why

- `2026.11.02-1` was cut while its own update checker could not parse it, so installs of that release never saw a newer version. The cut now asks the checker it ships instead of trusting a separate pattern.

### Why an extension could not handle it

- The release script and workflow are repository tooling outside the extension runtime.

### Expected merge conflict zones

- LOW: the imports and `main()` of `scripts/release.mjs`; the release job's steps after `Install dependencies` in `publish-npm.yml`.

## 2026-10-29 - Static check that every bundle and binary entry has a source file (senpi#4892)

### What changed

- `scripts/bundle-entry-points.mjs` (new): owns the bundle's required-inputs list (`bundleRequiredInputs`) and `lazyEntryPoints`, both moved unchanged out of `scripts/build-coding-agent-bundle.mjs`.
- `scripts/build-coding-agent-bundle.mjs`: `buildBundle()` reads its required inputs from `bundleRequiredInputs()` and its lazy entries from `lazyEntryPoints()` in the new module. Build output is unchanged.
- `scripts/bundle-entry-paths.test.mjs` (new): maps every required input, lazy entry, `packages/*/dist/*.js` output lookup in the bundle script, and every `bun build --compile` entrypoint in `scripts/build-binaries.sh` and the `build:binary` script back to its source file, and names each one that has none.

### Why

- A PR that deleted or renamed a listed module passed its focused tests and review, and only the full build failed (`Bundle input is missing: ...`). The static check fails at the PR's own script tests in milliseconds.

### Why an extension could not handle it

- The bundle and binary builds are repository build tooling.

### Expected merge conflict zones

- LOW: the required-inputs loop in `buildBundle()`; new lazy entries now go in `scripts/bundle-entry-points.mjs`.

## 2026-10-29 - Ratchet client response dispatch after removing its unchecked assertion (S15a-2, part of #4272)

### What changed

- `scripts/lint-ratchet.baseline.json`: Lower rpc-client.ts's non-null-assertion count from 2 to 1 after extracting checked response dispatch.

### Why

- `scripts/lint-ratchet.baseline.json`: The removed pending-request assertion must not be reintroduced.

### Why an extension could not handle it

- `scripts/lint-ratchet.baseline.json`: This is the repository's static lint budget.

### Expected merge conflict zones

- `scripts/lint-ratchet.baseline.json`: Preserve the lower rpc-client.ts assertion count when merging client changes.

## 2026-10-30 - The coding-agent bundle no longer requires the removed Anthropic OAuth flow (senpi#4436, S7)

### What changed

- `scripts/build-coding-agent-bundle.mjs`: `packages/ai/dist/auth/oauth/anthropic.js` is gone from the required bundle inputs and from `lazyEntryPoints`.

### Why

- senpi#4436 (R7) deleted `packages/ai/src/auth/oauth/anthropic.ts`, so `npm run build` failed with `Bundle input is missing: packages/ai/dist/auth/oauth/anthropic.js` and emitted no `dist/bundle`. `load.ts` no longer lazily imports `./anthropic.ts`, so the load.ts cross-check needs no lazy entry for it.

### Why an extension could not handle it

- The release bundle's input list is build tooling, not runtime behavior.

### Expected merge conflict zones

- LOW: the required-inputs list in `buildBundle` and the `lazyEntryPoints` map; an upstream re-add of an `anthropic` lazy entry lands on deleted source and must stay removed.

## 2026-10-28 - Ship the path identity worker in the bundle, the binaries and the source archive (senpi#4391)

### What changed

- `scripts/build-coding-agent-bundle.mjs` emits `path-identity-worker` as a lazy entry beside the permission host's chunk, checks that the two share a directory (as it does for the image-resize worker), and lists the built worker in its input check.
- `scripts/build-binaries.sh` (both platform branches) and `scripts/create-source-archive.sh` pass `src/core/extensions/builtin/permission-system/path-identity-worker.ts` as an explicit compile entry, mirroring `image-resize-worker`.

### Why

- The permission system resolves path identity in a worker started from a file beside its host module; without these entries the npm bundle and the compiled binaries would not contain the worker.

### Why an extension could not handle it

- The bundle, binary and source-archive builds are repository build tooling.

### Expected merge conflict zones

- LOW: the `lazyEntryPoints` list and the compile entry lists next to `image-resize-worker`.

## 2026-10-27 - Account for the capture responsibility split (part of #4272)

### What changed

- `scripts/check-entry-graphs.mjs` accounts for the two browser-safe capture leaves: `./models` reaches 33 files and `./utils/event-stream` reaches 8.

### Why

- `scripts/check-entry-graphs.mjs` measures module count; the mandatory 250-code-line split moves existing capture construction to one leaf and shares the frontier contract in another. No new external dependency, barrel reachability, wildcard budget increase, or forbid-rule change.

### Why an extension could not handle it

- `scripts/check-entry-graphs.mjs` is repository validation tooling.

### Expected merge conflict zones

- The two named budgets in `scripts/check-entry-graphs.mjs`.

## 2026-10-26 - pi-ai models entry budget covers the provider-error boundary (senpi#4282)

### What changed

- `check-entry-graphs.mjs`: the `@earendil-works/pi-ai/models` entry budget is 31 files: `utils/provider-error.ts`, which `event-stream.ts` now imports to redact every provider error at the stream boundary, and the token-wise redactor it runs, split by responsibility into `utils/secret-redaction.ts`, `utils/secret-classifier.ts` and `utils/secret-lexer.ts`, alongside main's `utils/assistant-capture.ts`. A wildcard budget may name one expanded export in `overrides`: `./utils/event-stream` reaches 6 files and `./utils/provider-error` 4, while every other `./utils/*` entry stays at 3.

### Why

- The lightweight models entry runs provider streams, so it carries the redaction those streams apply.

### Why an extension could not handle it

- The entry-graph budget is repository tooling.

### Expected merge conflict zones

- LOW: the `./models` and `./utils/*` budget blocks, and the two lines that read a budget's `maxFiles`.

## 2026-10-25 - The ./models entry budget admits the capture leaf (senpi#4277, part of #4272)

### What changed

- `scripts/check-entry-graphs.mjs`: the `packages/ai` `./models` budget rises from 26 to 27 files for
  `utils/assistant-capture.ts`, reached through `api/lazy.ts` -> `utils/event-stream.ts`.

### Why

- `utils/event-stream.ts` must import the capture module to freeze carriers at `push`; the module itself has only
  type imports, so the graph grows by exactly that one leaf.

### Why an extension could not handle it

- The budget is a repository gate that runs in `bun run check`, before any extension loads.

### Expected merge conflict zones

- LOW: the `./models` entry in `BUDGETS` (one comment line and `maxFiles`).

## 2026-10-22 - The pi-ai `./models` entry graph admits two reference leaves (senpi#3858)

### What changed

- `scripts/check-entry-graphs.mjs`: the `@earendil-works/pi-ai` `./models` budget is 26 files (was 24 after senpi#3378). The added files are `auth/credential-read.ts`, the credential-store read that `auth/resolve.ts` wraps in `ModelsError`, and `utils/config-reference-error.ts`, the typebox-free error a slot read raises for an unresolved reference; the reasons are recorded beside the budget and the forbid rules are unchanged.

### Why

- `scripts/check-entry-graphs.mjs`: a slot-scoped request must refuse a projected key that is still an unresolved reference with a typed error, and `./models` reaches `auth/resolve.ts`, so both leaves join its graph. Both stay inside the forbid rules: neither reaches `providers/`, `models.generated.ts` or the typebox helpers.

### Why an extension could not handle it

- `scripts/check-entry-graphs.mjs`: entry-graph budgets are repository build tooling.

### Expected merge conflict zones

- `scripts/check-entry-graphs.mjs`: the `./models` row, which senpi#3292 and senpi#3378 also raised.

## 2026-10-20 - Per-PR change fragments replace direct changes.md and [Unreleased] edits (senpi#3610)

### What changed

- `scripts/release.mjs`: calls `compileFragments` (from `scripts/sync-changes-fragments.mjs`) only at the release cut, right before `stampChangelogs`, on the pinned tree when `--sha` is set; `stageChangedFiles` already stages their deletion (`git ls-files -d`).
- `scripts/changes-fragments.mjs`, `scripts/changes-fragments-gate.mjs`, `scripts/sync-changes-fragments.mjs`, `scripts/check-pr-changelog-facts.mjs` (new, fork-only): fragment parsing and compile planning, gate facts, the `compile` / `from-diff` CLI, and the PR fact collection moved out of `check-pr-changelog.mjs`. `check-pr-changelog.mjs` counts a fragment's CHANGELOG block as that package's entry and its tracker blocks as coverage; once the base carries `changes/unreleased/README.md`, a PR that adds to an existing tracker or an `[Unreleased]` section fails. `audit-changes-md.mjs` counts entries still waiting in fragments. There is no standalone compile workflow; `from-diff` preserves added lines, including repeated headings and blanks.
- `scripts/upstream-release-worthy.mjs`: evaluates a read-only compile preview so pending package fragments can trigger a release without first being written into `[Unreleased]`.

### Why

- Every PR wrote to the same top lines of the same trackers and `[Unreleased]` sections, so each merge into `main` made the other open PRs conflict there, and a release cut could strand a bullet in a released section (senpi#3123).

### Why an extension could not handle it

- The release script and the PR gate are repository tooling, not runtime behavior.

### Expected merge conflict zones

- LOW: the `stampChangelogs` call site in `scripts/release.mjs`.

## 2026-10-23 - Windows signal forwarding does not block on CIM (senpi#4057)

### What changed

- `scripts/package-manager.mjs`, `scripts/windows-process-tree.mjs`: signal forwarding asynchronously queries CIM with a one-second timeout, then feeds the result through the existing creation-time-checked explicit-PID planner; failures still permit only the root.
- `scripts/run-tests.mjs`, `scripts/run-workspaces.mjs`: drain pending forwarding before re-raising a signal so early child exit cannot abandon cleanup.

### Why

- `scripts/package-manager.mjs`: synchronous five-second CIM probes serialized across children inside Ctrl-C handlers.

### Why an extension could not handle it

- `scripts/package-manager.mjs`: repository package-manager and test-runner signal handling.

### Expected merge conflict zones

- `scripts/package-manager.mjs`: signal forwarding and child close handling.

## 2026-10-23 - Local release regeneration keeps the last good OpenGateway catalog (senpi#4067)

### What changed

- `scripts/local-release.mjs`: its `generate-models` run passes `-- --keep-last-good-opengateway`, the same opt-in as the release's `runGenerateModels`.

### Why

- `scripts/local-release.mjs`: an OpenGateway feed break must not stop a release; the dedicated OpenGateway refresh workflow is what fails on it.

### Why an extension could not handle it

- `scripts/local-release.mjs`: release tooling runs outside the runtime.

### Expected merge conflict zones

- `scripts/local-release.mjs`: the `generate-models` call before `check:provider-defaults`.

## 2026-10-19 - The bundle ships the RPC host supervisor as its own program (senpi#3743)

### What changed

- `scripts/build-coding-agent-bundle.mjs`: a third esbuild pass emits `packages/coding-agent/dist/modes/rpc/host-supervisor-entry.js` self-contained (splitting off) as `dist/bundle/host-supervisor.js` beside `cli.js`; its metafile joins the external-import check, the runtime manifest hash and the size summary.

### Why

- `scripts/build-coding-agent-bundle.mjs`: a bundled supervisor started through `cli.js` kept the whole CLI graph resident (69-71 MB per supervisor against 8.5 MB for its own graph), and the desktop runs one per thread host (omo-desktop-app#3359).

### Why an extension could not handle it

- `scripts/build-coding-agent-bundle.mjs`: the bundle layout is repository build tooling.

### Expected merge conflict zones

- `scripts/build-coding-agent-bundle.mjs`: the input check list and the end of `buildBundle`.

## 2026-10-22 - Replace Biome with oxlint and oxfmt (senpi#3976)

### What changed

- `scripts/biome/model-type-comparison.grit`: removed. The same check runs as the oxlint JS plugin `scripts/oxlint/model-type-comparison.ts` (`senpi/model-type-comparison`); it reports exactly the shapes the Grit pattern reports. The pattern itself moves to `scripts/oxlint/parity/model-type-comparison.grit`, kept only so `node scripts/oxlint-biome-parity.mjs --update` can regenerate Biome's verdicts; `scripts/oxlint-biome-parity.test.mjs` fails when any ported rule (this one, `biome-port/no-implicit-any-let` or `biome-port/no-string-case-mismatch`) flags different corpus lines than Biome 2.5.14.

### Why

- Biome is no longer installed (senpi#3976), so the Grit plugin cannot run.

### Why an extension could not handle it

- Lint configuration and source comments are read by the linter before any agent code runs.

### Expected merge conflict zones

- None expected: the Grit file is fork-only and upstream does not carry it.


## 2026-10-22 - The native grep probe tests never build the addon inside a CI test hook (senpi#3978)

### What changed

- `scripts/native-grep-addon.mjs`: `resolveNativeGrepAddon` picks the exported path, then a local addon, and otherwise builds locally, but refuses in CI with a message naming the missing "Build native grep addon" step. `scripts/native-grep-addon.test.mjs` covers the four cases.
- `scripts/probe-native-grep.test.mjs`: the `before()` hook uses the resolver. A failed local build now reports how to build the addon or set `SENPI_GREP_NATIVE_PATH`.

### Why

- `scripts/probe-native-grep.test.mjs`: in CI the hook ran a cold release build with a 300 s timeout, so a slow runner failed all six tests with a bare `spawnSync npm ETIMEDOUT` that named no cause.

### Why an extension could not handle it

- `scripts/probe-native-grep.test.mjs`: repository test scripts.

### Expected merge conflict zones

- None expected: the change is local to this repository's CI and test scripts.

## 2026-10-19 - Release commands that read large output no longer fail with ENOBUFS

### What changed

- `scripts/release.mjs`: `captureCommand` and the CI check-run lookup read command output through `captureOutput` (`scripts/release-capture.mjs`), which raises `execFileSync`'s buffer from the 1 MiB default to 256 MiB.

### Why

- `scripts/release.mjs`: the pinned v2026.10.19-1 release (run 39296257099) passed its forced suite and checks, then died merging main back: `git show origin/main:packages/coding-agent/CHANGELOG.md` failed with `spawnSync git ENOBUFS` because that file is over 1 MiB. Nothing was pushed.

### Why an extension could not handle it

- `scripts/release.mjs`: release orchestration is repository build tooling.

### Expected merge conflict zones

- `scripts/release.mjs`: `captureCommand` and `lookupCiCheckRuns`.

## 2026-10-19 - A release never pushes a regenerated model catalog to main before testing it

### What changed

- `scripts/release.mjs`: when the catalog regeneration changes the catalog, the release commits it on the release only and requires `--force-tests` (the `force_tests` dispatch input); the forced suite and `npm run check` then run on that tree before anything is pushed, and `main` is pushed once, at the end. Without `--force-tests` such a release stops before it commits, tags or pushes. Before, the catalog commit was pushed to `main` first so CI would test it.

### Why

- `scripts/release.mjs`: the v2026.10.19-1 release pushed a regenerated catalog that no longer listed `deepseek/deepseek-r1`, which a test pinned, so `main` failed typecheck for every PR (#3734) before any check of the release had run.

### Why an extension could not handle it

- `scripts/release.mjs`: release orchestration is repository build tooling.

### Expected merge conflict zones

- `scripts/release.mjs`: `secureCiEvidence`.

## 2026-10-19 - A release can be cut from an exact commit, not only from main at dispatch (senpi#3609)

### What changed

- `scripts/release.mjs`: a new `--sha <sha>` option (the `sha` input of `publish-npm.yml`) releases that exact commit. `pinReleaseCommit` in `release-git.mjs` refuses anything but a full 40-character sha, checks that `origin/main` contains it, then checks it out as `main`. The release stamps, commits and tags on that tree; the existing `syncRemoteMainBeforePush` still merges the newer main only after the tag, so later merges never reach the tagged commit. In pinned mode a cancelled CI run on the commit stops the release instead of moving it to main's tip, and a regenerated model catalog is committed on the release only and requires `force_tests`. Without `--sha` nothing changes.
- `scripts/release-pin.mjs` (review of #3731): the pinned commit must be one of main's own first-parent commits (a merged PR's head is refused); the read-only checks also run in a dry run. When the pinned tree differs from the job's checkout, it is reinstalled and rebuilt before the forced suite. After the tag, `syncPinnedReleaseIntoMain` merges main with `--no-commit` and rebuilds each CHANGELOG.md (`release-pinned-changelog.mjs`): main's [Unreleased] keeps the entries merged after the pinned commit, and the version's section is the tag's own, so main never claims the release shipped them. The sha reaches the workflow shell through `env`.

### Why

- `scripts/release.mjs`: the release always took main's tip at dispatch, so a release could not ship the commit a full local suite had just verified once anything merged after it; the only way to keep the evidence valid was to freeze main, which is no longer allowed.

### Why an extension could not handle it

- `scripts/release.mjs`: release orchestration and its workflow are repository build tooling.

### Expected merge conflict zones

- `scripts/release.mjs`: `parseArgs`, `secureCiEvidence`, the top of `main()` and the final sync before the pushes; the `workflow_dispatch` inputs and the `Run release` step in `publish-npm.yml`.

## 2026-10-16 - A forced release tests its code before stamping the version and changelogs (senpi#3446)

### What changed

- `scripts/release.mjs`: with `--force-tests`, the suite (clean, build, then `CI=1 npm test`) runs right after the test-evidence step (catalog regeneration and its commit), before any version bump or CHANGELOG stamping. The release still cleans and builds again after stamping. Without `--force-tests` the order of commands is unchanged.

### Why

- `scripts/release.mjs`: the suite used to run after `stampChangelogs`, so any test that reads a real CHANGELOG.md saw no `[Unreleased]` section; the v2026.10.16 forced release (run 38824836070) failed on `scripts/model-catalog-refresh.test.mjs`. CI always tests the unstamped commit, so the forced path never matched it.

### Why an extension could not handle it

- `scripts/release.mjs`: release orchestration is repository build tooling.

### Expected merge conflict zones

- `scripts/release.mjs`: `main()`'s step list and `runForcedTests`.

## 2026-10-15 - The forced release test suite is bounded and dispatchable (senpi#3426, Refs senpi#2291)

### What changed

- `scripts/release.mjs`: `runForcedTests` (the `--force-tests` path) runs the suite through `runForcedTestSuite` from `release-test-gate.mjs` instead of `runCommand("npm", ["test"], { CI: "1" })`. The suite runs under a 110-minute budget as the leader of its own process group (`release-forced-test-supervisor.mjs`), and a timeout kills the whole group and fails with a named error. The default path, which waits for the release commit's green "Check and test" run, is unchanged.

### Why

- `scripts/release.mjs`: when GitHub-hosted macOS runners are backlogged, the release commit's "Check and test" never reports and the release fails after 40 minutes without publishing (two v2026.10.16 attempts on 2026-10-15). `--force-tests` is the existing fallback, but the workflow could not pass it, and the in-job suite once hung silently in packages/ai vitest until the job timeout killed it (senpi#2291). The budget is about twice the serial cost estimated from green main CI (the ubuntu Test jobs sum to 56.8-62.7 min).

### Why an extension could not handle it

- `scripts/release.mjs`: the release orchestration and its workflow are repository build tooling.

### Expected merge conflict zones

- `scripts/release.mjs`: `runForcedTests` and the `release-test-gate.mjs` import; the `release` job's `timeout-minutes` and inputs in `publish-npm.yml`.

## 2026-10-15 - The ./models entry graph reaches the cost-card leaf (senpi#3378)

### What changed

- `scripts/check-entry-graphs.mjs`: the `@earendil-works/pi-ai` `./models` budget is 24 files (was 23 after senpi#3292). The added file is `model-cost.ts`, the type-only leaf that picks the cost card in force; the reason is recorded beside the budget and the forbid rules are unchanged.

### Why

- senpi#3378: `calculateCost` in `models.ts` selects the dated card, which brings the leaf into the `./models` graph.

### Why an extension could not handle it

- The entry-graph budgets are a repository build check.

### Expected merge conflict zones

- The `./models` row in `check-entry-graphs.mjs`, which senpi#3292 also raised.

## 2026-10-12 - Retire Codex app-server compatibility (senpi#3167)

### What changed

Remove the retired generated protocol-tree example from the runtime dependency auditor comment; the audit rules are unchanged.

- `scripts/check-runtime-deps.mjs`

### Why

The executable Codex compatibility layer is being removed. Shared Native runtime behavior and historical records must remain independent of that layer.

### Why an extension could not handle it

These host contracts, import paths and build or verification targets belong to the repository; an extension cannot retire them.

### Expected merge conflict zones

The listed paths, especially command dispatch, mode unions and process identity imports. Keep the supported runtime branches and the shared utility behavior.

## 2026-10-12 - System-temp scan safeguards have mutation-tested contracts (Refs senpi#3064)

### What changed

- Add real snapshot/check contracts for a foreign job's preexisting `sj-*` directory and a new nonrepository system-temp name. Both remain intact and the guard passes.
- Removing the baseline filter or repository-name filter independently makes the corresponding contract fail.

### Why

- System scans must detect our new entries without failing on preexisting jobs or newly created unrelated names.

### Why an extension could not handle it

- The guard is CI/bootstrap tooling outside the extension runtime.

### Expected merge conflict zones

- `scripts/test-temp-system.test.mjs`: keep the controlled system-temp fixture scoped away from concurrent live jobs.

## 2026-10-12 - Temp guards report surviving owners and system escapes (Refs senpi#3064)

### What changed

- `scripts/test-temp-guard.mjs`: count before retiring recorded roots, print surviving root contents, fail when any root needed retirement, and scan both pre-export temp and POSIX `/tmp` for new repository-created names. Unknown system names are reported without failing; shared system entries are never removed.
- `scripts/test-temp-guard.mjs`: remove speculative scan/journal caps and the exact-single-entry scope check; retain prefix and baseline protection before deleting creator-owned roots.
- `scripts/run-tests.mjs`: allocate a short system-temp root when inherited TMPDIR leaves no room for the 103-byte fallback socket; report cleanup failure without skipping signal-handler removal or leftover reporting.
- `scripts/node-bundle-smoke.test.ts`: the grammar probe uses the existing hermetic environment, including owned temp variables.
- `scripts/ci-test-temp-workflow.test.mjs`: structurally require every CI test-runtime step to sit between snapshot setup and an always-run final count.

### Why

- `scripts/test-temp-guard.mjs`: retiring a late root into a green result hid leaked processes; checking only the exclusive scope missed callers that ignored TMPDIR. Remaining fixture migration is tracked in senpi#3138, so this PR references rather than closes #3064.

### Why an extension could not handle it

- `scripts/run-tests.mjs`, `scripts/test-temp-guard.mjs`: temporary ownership and CI checks run before agent extensions.

### Expected merge conflict zones

- `scripts/run-tests.mjs`, `scripts/test-temp-guard.mjs`: run-root allocation, snapshot fields, final count and cleanup ordering.

## 2026-10-10 - Test invocations own their temporary storage (senpi#3064)

### What changed

- `scripts/run-tests.mjs`: launch test processes with a private TMPDIR/TEMP/TMP before Vitest initializes, remove that root after child exit, and forward catchable interrupts to the child's process group before teardown. CI compares sorted top-level temp names after cleanup, bounded at 100000 entries, and fails with each leftover name.
- `scripts/vitest-temp.ts`: shared file-scoped fixture creation registers teardown even when an assertion fails.
- `scripts/vitest-temp-setup.ts`: register Vitest hooks only in framework setup; the fixture registry and harness also load in plain Bun subprocess workers without importing Vitest.
- `scripts/test-temp-guard.mjs`: the bounded top-level scanner is shared by the launcher and a snapshot/check CLI. A job-final check can report residue even if the launcher itself was killed.
- `scripts/test-temp-guard.mjs`, `scripts/run-tests.mjs`: snapshot setup creates an ownership journal exported explicitly to subsequent CI steps. Job teardown removes only roots recorded by their creator, including roots recreated after per-invocation teardown; unregistered entries still fail and are never removed.
- `scripts/test-temp-guard.mjs`: CI snapshot setup gives the job an exclusive, short temp parent instead of counting unrelated macOS daemon directories in the shared host temp tree. It reports remaining job entries, removes only that newly allocated job parent on success or failure, and restores the previous temp environment for post-job actions. No system-directory name exceptions or shared-temp sweeps are used.
- `scripts/test-temp-guard.mjs`: allocate npm's default Node compile cache inside the owned job parent at setup; it remains enabled during tests and is removed with that parent at teardown rather than becoming an unowned temp entry.
- `scripts/run-tests.mjs`, `scripts/node-bundle-cursor-exec.test.ts`, `scripts/node-bundle-smoke.test.ts`, `scripts/node-bundle-reinstall.test.ts`: keep jiti's pnpm cwd workaround from ignoring owned TMPDIR via JITI_RESPECT_TMPDIR_ENV; hermetic bundle and compiled-probe child environments preserve TMPDIR/TEMP/TMP on every OS.

### Why

- Vitest 5 forks write SSR transform copies into its core temp directory independently of cacheDir. Its core directory survives normal close; workers killed before project close also leave copies. Test fixtures without teardown add smaller directories.

### Why an extension could not handle it

- These are test-process bootstrap and fixture ownership rules, not agent runtime extension behavior.

### Expected merge conflict zones

- Test command wiring in package manifests and workflows; Vitest's temp-copy implementation should be rechecked after dependency upgrades.

## 2026-10-11 - Allow exact restoration of tagged released changelog sections (senpi#3126)

### What changed

- `scripts/check-pr-changelog.mjs`: collect tagged section slices for changed released sections using the same changelog path at `refs/tags/v<section name>`. Accept a differing section only when its name stays in place and its full slice equals the tagged bytes. Only plain CalVer section names qualify, and the tag must exist as that exact ref (`show-ref --verify`), so revision syntax such as `~1` never resolves another commit. Missing tags, and tags that lack the changelog, provide no exemption.
- `scripts/check-pr-changelog.test.mjs`: pure verdict cases and a real tagged CLI fixture cover restoration, non-tag edits, absent tags, whitespace differences, a revision-syntax name, a non-CalVer name with a matching tag, and a tag without the changelog file.

### Why

- The PR base can contain an entry added after a release shipped. Comparing only against that base rejected restoring the shipped section while moving the misplaced entry to Unreleased.

### Why an extension could not handle it

- The required PR changelog gate runs in repository tooling, outside the extension runtime.

### Expected merge conflict zones

- `scripts/check-pr-changelog.mjs`: section parsing, released-section verdict, and `collectPrFacts` changelog collection.
- `scripts/check-pr-changelog.test.mjs`: released-section unit cases and the #2609 CLI fixture.

## 2026-10-09 - The agent ./harness/env/nodejs entry graph allows one more file (senpi#2999)

### What changed

- `scripts/check-entry-graphs.mjs`: the `@earendil-works/pi-agent-core` `./harness/env/nodejs` budget is 6 files (was 5). The added file is `harness/env/windows-process-tree.ts`, the leaf that plans Windows process-tree kills from one process listing with creation-time-checked parentage, used instead of `taskkill /T`. It imports only `node:child_process`; the reason is recorded beside the budget and the forbid rules are unchanged.

### Why

`NodeExecutionEnv` kills command trees through it, so the entry graph grows by exactly that one module.

### Why an extension could not handle it

Entry-graph budgets are repository tooling.

### Expected merge conflict zones

- The `./harness/env/nodejs` row in `check-entry-graphs.mjs`.

## 2026-10-08 - The release reuses the release commit's sharded CI instead of re-running the suite (senpi#2943)

### What changed

- `scripts/release.mjs`: the release regenerates the model catalog and checks the provider defaults first. A manifest change that is only the `generatedAt` stamp is restored. If the catalog really changed, it is committed alone and pushed to `main`. The release then waits (`awaitCiEvidence`) for that commit's green "Check and test" run, CI's fan-in of every shard and required job, instead of running `CI=1 npm test` in the job:
  - red stops the release before it commits, tags or pushes;
  - a run cancelled by a newer `main` push follows `main` forward, but only when the new tip contains the commit;
  - no result within 40 minutes fails with the reason.
  A failed fan-in's workflow run is looked up (`lookupWorkflowRun`), so a cancellation is not mistaken for red CI. `CI=1 npm test` runs only with `--force-tests`.
- `scripts/release-test-gate.mjs` holds the pure decisions: `planCiEvidence`, `awaitCiEvidence`, `isTimestampOnlyManifestChange`, `discardTimestampOnlyCatalogChange`. `decideTestGate` and `isCiCheckGreen` are gone.
- `.github/workflows/publish-npm.yml`: `timeout-minutes` 90 to 60.

### Why

The catalog was regenerated inside the release job, after `main`'s CI, so a changed catalog was a tree CI never tested. Since senpi#2645 that forced a serial in-job suite, which outgrew 50 minutes. Every regeneration also re-stamped the manifest, so every release looked like catalog drift.

### Why an extension could not handle it

Release orchestration is repository tooling.

### Expected merge conflict zones

- `main()` and the test-gate section of `scripts/release.mjs`; the `release` job comment and timeout in `publish-npm.yml`.

## 2026-10-15 - The ./models entry graph reaches the generation-4 thinking leaf (senpi#3292)

### What changed

- `scripts/check-entry-graphs.mjs`: the `@earendil-works/pi-ai` `./models` budget is 23 files (was 22). The added file is `google-thinking-generation.ts`, a type-only leaf that gives a generation-4 row with no level map its low/medium/high levels; the reason is recorded beside the budget and the forbid rules are unchanged.

### Why

senpi#3292: generation-4 rows reject a thinking budget with HTTP 400, so `getSupportedThinkingLevels` in `models.ts` must know their levels even when the catalog row ships no map. That brings the leaf into the `./models` graph.

### Why an extension could not handle it

The entry-graph budgets are a repository build check.

### Expected merge conflict zones

- The `./models` row in `check-entry-graphs.mjs`.

## 2026-10-07 - The ./models entry graph allows one more file (senpi#2893)

### What changed

- `scripts/check-entry-graphs.mjs`: the `@earendil-works/pi-ai` `./models` budget is 22 files (was 21). The added file is `utils/oauth-refresh-error.ts`, the typed transient/permanent refresh classification that `auth/resolve.ts` raises; the reason is recorded beside the budget.

### Why

senpi#2893: a transient OAuth refresh failure must be typed where it happens. `resolve.ts` raises that type, so its module joins the `./models` graph.

### Why an extension could not handle it

The entry-graph budgets are a repository build check.

### Expected merge conflict zones

- The `./models` row in `check-entry-graphs.mjs`.

## 2026-10-03 - Publish-only releases ship the full native PTY prebuild matrix (senpi#1193)

### What changed

- `.github/workflows/native-prebuilds.yml`: the Stage step selects each addon by name (`senpi_pty.*` / `senpi_grep.*`) instead of copying the first sorted `.node` file, and stages the PTY addon at the loader-relative `native/prebuilds/<host>/senpi_pty.<host>.node` inside the artifact while the grep addon stays flat for its own consumers.
- `.github/workflows/publish-npm.yml`: the publish-only job downloads the same-commit native matrix into an untracked scratch root, then a new staging step copies every target's PTY addon into `packages/pty/native/prebuilds/<target>/` before packing, and passes `--require-native-prebuilds=darwin-arm64,darwin-x64,linux-x64,linux-arm64,win32-x64` to the publish script.
- `scripts/publish.mjs`: accepts `--require-native-prebuilds=<target>[,...]` and forwards the required set to the published-workspace pack check; unknown arguments are still rejected.
- `scripts/senpi-publish-pack-checks.mjs`: `assertPublishedWorkspacePackFiles` takes an optional `requiredNativePrebuildTargets` list and throws, naming the missing `native/prebuilds/<target>/senpi_pty.<target>.node`, when a required target is absent from the `@earendil-works/pi-pty` tarball. Targets outside the list keep the warn-only pipe-fallback behavior, so the best-effort win32-arm64 row never fails a publish.

### Why

- The native workflow built the six-target matrix, but the publish path never
  consumed it: `publish.mjs` only warned about the runner's own host target, so
  the published `@code-yeongyu/senpi-pty` tarball shipped a single committed
  darwin-arm64 prebuild and every Linux user silently fell back to the pipe
  backend (senpi#1193). The pack check must fail the publish when a required
  release-built target is missing instead of warning.

### Why an extension could not handle it

- Native compilation, GitHub Actions artifact staging, and npm tarball
  validation all run in release tooling before any Senpi runtime extension
  loads.

### Expected merge conflict zones

- `.github/workflows/native-prebuilds.yml`: the Stage artifact step.
- `.github/workflows/publish-npm.yml`: the download, staging, and publish steps
  of the publish-only job.
- `scripts/publish.mjs`: the argument parser and `validatePack`.
- `scripts/senpi-publish-pack-checks.mjs`:
  `assertPublishedWorkspacePackFiles` and the prebuild file maps.


## 2026-10-03 - A release stops when a catalog regeneration drops a provider default (senpi#2645)

### What changed

- `scripts/release-artifacts.mjs`: new `runProviderDefaultsCheck` runs `npm --prefix packages/coding-agent run check:provider-defaults` (the "default model selection" tests in `test/model-resolver.test.ts`, with `CI=1`).
- `scripts/release.mjs`: runs it right after `runGenerateModels`.
- `scripts/local-release.mjs`: runs the same check right after its own `generate-models`.
- `scripts/release-test-gate.mjs`: new `catalogChangedSinceHead(cwd)` (`git status` over `packages/ai/src/models.generated.ts` and `packages/ai/src/providers`, untracked files included). `decideTestGate` takes `catalogChanged` and never skips when it is true.
- `scripts/release.mjs`: reads `catalogChangedSinceHead` right after the regeneration, before anything is committed, and passes it to the test gate.

### Why

- `scripts/release.mjs`, `scripts/local-release.mjs`, `scripts/release-artifacts.mjs`: the release regenerates the model catalog from the network and then may skip its test gate because HEAD already has a green "Check and test" run, but that run tested the pre-regeneration catalog. v2026.10.4 shipped an `nvidia` default its new catalog no longer had, and `main` went red only after the release commit. The check runs on the regenerated catalog, before anything is committed or tagged. And whenever the regeneration changed the catalog, the test gate now runs the full suite instead of trusting HEAD's pre-regeneration CI, so every regeneration-induced failure, not just a dropped default, stops the release.

### Why an extension could not handle it

- `scripts/release.mjs`, `scripts/local-release.mjs`, `scripts/release-artifacts.mjs`: release tooling, not runtime behavior.

### Expected merge conflict zones

- `scripts/release.mjs`: the step list in `main()` around `runGenerateModels`, and `runTests`.
- `scripts/release-test-gate.mjs`: `decideTestGate`'s branch order.
- `scripts/local-release.mjs`: the `generate-models` block.

## 2026-10-03 - The changelog gate fails a PR that removes existing change-log lines (senpi#2609)

### What changed

- `scripts/check-pr-changelog.mjs`: for every `changes.md` tracker the PR changes, `collectPrFacts` counts the base file's non-blank lines that are missing from the head (by content, with multiplicity, so diff alignment around a prepend is not a removal), and a deleted tracker counts all of them. Any removal fails the gate, naming the file and the count. For a `CHANGELOG.md`, a base `[Unreleased]` bullet that no longer appears anywhere in the head fails the gate unless a new `[Unreleased]` bullet is recognizably its edited form, one for one: it cites every issue/PR the old bullet cited (a credit or a reword keeps those), or it starts with the old bullet's full text (a credit or link appended to a bullet that cited nothing). Release stamping (the bullets move into the new released section) and in-place credits and rewords pass; deleting a bullet fails, including deleting another PR's bullet while adding this PR's own. A bullet that cites nothing can be extended but not reworded. Released sections keep their existing check.
- `scripts/check-pr-changelog.test.mjs`: CLI cases for a tracker rewritten to only its new entry (#2598's shape), a deleted tracker, a deleted `[Unreleased]` bullet, another PR's bullet deleted while this PR adds its own, and the cases that must still pass: plain prepends, release stamping, a bullet credited or reworded in place, and a bullet that cited nothing gaining a credit.

### Why

- `scripts/check-pr-changelog.mjs`: the gate only read a tracker's added lines, so #2598 passed with `packages/ai/src/changes.md` cut from 5,756 lines to 18 and `packages/coding-agent/changes.md` from 1,516 to 19.

### Why an extension could not handle it

- Repository tooling; no extension surface reaches the PR gate.

### Expected merge conflict zones

- LOW: `scripts/check-pr-changelog.mjs`, `checkPrChangelog`'s violation chain, `collectPrFacts` and `main`'s facts plumbing.

## 2026-10-03 - Release notes cover every published package (senpi#2585)

### What changed

- `scripts/release-notes.mjs`: `extract` accepts `--changelog` more than once. With several changelogs, each package's non-empty section for the version is emitted in the given order under `## <published package name>` (the registry name from `registry-packages.mjs`, else the manifest name), and relative links resolve against that package's directory. A single `--changelog` (or the default) produces the same output as before, and a version with no section in any changelog still yields `Release <version>`. `--published` selects the changelog of every workspace package (`release-packages.mjs`) that `registry-packages.mjs` publishes, coding-agent first, so the release list has one source of truth.
- `scripts/release-notes.test.mjs`: fixture-monorepo tests for the single and combined output, and for `--published` including every published package's section while leaving an unpublished package out.

### Why

- `scripts/release-notes.mjs`: the GitHub release body held only the coding-agent section, so the other packages' notes and contributor credits for the same version were dropped (v2026.10.2 lost 24 bullets across ai, senpi-codemode, tui and agent).

### Why an extension could not handle it

- Release tooling, not runtime behavior; no extension surface reaches the tag pipeline.

### Expected merge conflict zones

- LOW: `scripts/release-notes.mjs`, `parseOptions` and `extractReleaseNotes`.

## 2026-10-01 - Changelog gate reads changelogs larger than one mebibyte

### What changed

- `scripts/changes-md-git.mjs`: `runGit` gives git an explicit 64 MiB output budget and names that budget if output ever exceeds it.

### Why

- The 2026.10.1-3 release grew `packages/coding-agent/CHANGELOG.md` past spawnSync's 1 MiB default buffer, so the PR gate's `git show HEAD:<changelog>` failed with ENOBUFS on every PR that touched that changelog.

### Why an extension could not handle it

- Repository tooling, not runtime behavior; no extension surface reaches the changelog gate.

### Expected merge conflict zones

- LOW: `scripts/changes-md-git.mjs`, `runGit`.

## 2026-10-01 - Preserve sidecar dependency resolution and staging ownership (senpi#2452)

### What changed

- `scripts/copy-codemode-sidecar.mjs` mirrors source package nesting, audits every staged dependency edge, follows present optional dependencies, and tracks staged package paths rather than clearing the entire output install. Before removing or writing anything it refuses a symlinked segment on any owned path (including `node_modules` itself), and it removes `node_modules/@code-yeongyu/senpi-codemode` only when the ownership journal lists it or, with no journal, when it is the earlier copier's layout (a codemode manifest with `@babel/parser` nested inside); any other existing codemode package is refused.
- `scripts/copy-codemode-sidecar.test.mjs` and `scripts/copy-codemode-sidecar-closure.test.mjs` cover nested shadowing, workspace resolution, selected-file links, diagnostics, optional payloads, owned cleanup, store-linked dependencies that the edge audit must reject, diamond graphs that share one staged package, host virtual packages reached transitively, and tampered ownership journals. `scripts/copy-codemode-sidecar-ownership.test.mjs` covers a symlinked output `node_modules`, an unowned codemode package with no journal, and replacement of the earlier journal-less layout.
- The ownership journal `.codemode-sidecar.json` (a JSON list of relative `node_modules` paths) is written next to the staged `node_modules`, so it now ships in `packages/coding-agent/dist` and in every release platform directory. This is intended: a rerun into the same output, including an extracted or reused release directory, removes only the paths it staged before and never touches packages it did not stage.
- `scripts/build-binaries.sh` copies the archive manifest after guarded sidecar staging. `scripts/build-binaries-staging.test.mjs` executes that staging block against an isolated filesystem fixture.

### Why

- Traversal-order hoisting could silently change a descendant's resolved version; whole-install cleanup could delete unrelated output packages.

### Why an extension could not handle it

- Release asset staging runs before runtime extensions load.

### Expected merge conflict zones

- The dependency traversal and sidecar cleanup in `scripts/copy-codemode-sidecar.mjs`.

## 2026-10-01 - Release path stops running the removed image-model generator (senpi#2484)

### What changed

- `scripts/release.mjs` and `scripts/release-artifacts.mjs`: `runGenerateImageModels` (`npm --prefix packages/ai run generate-image-models`) is removed from the release sequence.

### Why

- The upstream v0.99.1 sync folded image models into `generate-models` and removed the `generate-image-models` script and `image-models.generated.ts`, so the release would fail at that step; `generate-models` already regenerates the image models.

### Why an extension could not handle it

- Repository release scripts.

### Expected merge conflict zones

- LOW: the step list in `release.mjs` main and the `release-artifacts.mjs` exports.

## 2026-09-30 - Drop the dead deletions input and a test-only pack-check seam (senpi#2447)

### What changed

- `scripts/changes-md-git.mjs` `parseNameStatus` no longer returns `deletions`, and `check-pr-changelog.mjs` and `audit-changes-md.mjs` stop passing it. Deleted paths stay in `changedFiles`.
- `scripts/senpi-publish-pack-checks.mjs`: `assertPublishedWorkspacePackFiles` drops its `options.nativePrebuildTargets` argument, and `publishedWorkspacePackageChecks` its `nativeTargets` parameter. Neither is exported any more, and nor is `SUPPORTED_NATIVE_PREBUILD_TARGETS`.

### Why

- `normalizeTrackerPolicy` never read `deletions`, so it was dead data.
- The only production caller (`scripts/publish.mjs`) passes two arguments, so the all-OS target seam and both exports existed only for tests.
- Gate verdicts are unchanged.

### Why an extension could not handle it

- Repository scripts, CI and native crate test code.

### Expected merge conflict zones

- LOW: `parseNameStatus` in `changes-md-git.mjs` and the `publishedWorkspacePackageChecks` signature.

## 2026-09-30 - Sync with upstream v0.99.1 (6a4af07d6): manifests, build and check scripts

### What changed

- `scripts/build-binaries.sh`: `scripts/build-binaries.sh`: fork compile flags kept; no codemode worker entrypoint.
- `scripts/build-coding-agent-bundle.mjs`: `scripts/build-coding-agent-bundle.mjs`: fork `buildBundle()` kept; adopted the `meta` and `openai-chatgpt` lazy OAuth entries and the check that every `importOAuthModule()` flow in `packages/ai/src/auth/oauth/load.ts` has a lazy entry; no codemode worker; upstream compile-cache launcher not adopted.
- `scripts/check-browser-smoke.mjs`: `scripts/check-browser-smoke.mjs`, `scripts/check-entry-graphs.mjs`: OURS; upstream durable browser-bundle smoke and the durable/codemode/mcp workspace entries dropped (D-2, D-7).
- `scripts/check-entry-graphs.mjs`: `scripts/check-browser-smoke.mjs`, `scripts/check-entry-graphs.mjs`: OURS; upstream durable browser-bundle smoke and the durable/codemode/mcp workspace entries dropped (D-2, D-7).
- `scripts/check-runtime-deps.mjs`: `scripts/check-ts-relative-imports.mjs`, `scripts/check-runtime-deps.mjs`: OURS (classic TypeScript API via @typescript/typescript6).
- `scripts/check-ts-relative-imports.mjs`: `scripts/check-ts-relative-imports.mjs`, `scripts/check-runtime-deps.mjs`: OURS (classic TypeScript API via @typescript/typescript6).
- `scripts/local-release.mjs`: `scripts/local-release.mjs`: fork package list kept; no durable/codemode/mcp packages.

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

- `scripts/durable-browser-smoke-entry.ts` (not added / kept deleted)

### Why

The fork keeps one implementation per capability: its own builtin mcp, tool-search and senpi-codemode instead of upstream's codemode/MCP/tool-search built-ins and packages (plan D-2, owner default Q1); builtin cache-keepalive instead of upstream cache warming, whose default spends paid refreshes (D-5, Q3); report-bug skills instead of `/bug` uploads to Radius (D-6, Q4); no `packages/durable`, which nothing in the fork imports (D-7). Paths the fork had already deleted (core/index.ts, core/radius.ts, session-share.ts, tui latex.ts, providers/openai-codex.ts, npm-shrinkwrap.json) stay deleted.

### Why an extension could not handle it

Exclusion is a repository-level decision about which upstream files exist at all; an extension can add behavior but cannot remove files an upstream merge adds.

### Expected merge conflict zones

Every upstream release that touches these paths re-adds or modifies them: re-run `git rm -rqf --ignore-unmatch $(cat .github/agent/upstream-exclusions.txt)` after the merge and extend the list (with a dated block here) when upstream adds a new file to an excluded feature.

## 2026-09-29 - Published packages ship no sourcemaps (senpi#2362)

### What changed

- `scripts/senpi-publish-pack-checks.mjs`: the senpi pack gate and every published alias package check reject any `*.map` in the tarball.
- `scripts/prepare-senpi-bundled-workspaces.mjs`: the vendored client/protocol copy skips `*.map`.

### Why

- The maps reference workspace `src/` files that are never published, so they cannot resolve for consumers; they were 17.9 MiB of the senpi tarball alone.

### Why an extension could not handle it

- Publish tooling.

### Expected merge conflict zones

- LOW: `assertPublishedWorkspacePackFiles`, `assertSenpiPackedWorkspaceFiles`, `copyVendoredTypeWorkspaces`.

## 2026-09-29 - Publish the real @code-yeongyu/senpi dependency manifest instead of a flattened bundle (senpi#2360)

### What changed

- `scripts/prepare-senpi-publish-manifest.mjs`: `stagePublishManifest` writes the source dependency list (vendored `pi-client`/`pi-protocol` removed, fork workspaces rewritten to their exact `npm:@code-yeongyu/senpi-*` aliases), deletes `bundleDependencies`/`bundledDependencies`, and rejects local specs and unpublished fork packages. The staged-`node_modules` listing, platform-constrained filter and optional-family promotion are gone.
- `scripts/prepare-senpi-bundled-workspaces.mjs`: only vendors client/protocol under `vendor/` and stages the manifest; the workspace/runtime-closure copies into `packages/coding-agent/node_modules` are removed.
- `scripts/senpi-publish-pack-checks.mjs` (new): the senpi pack gate (no `node_modules`, no `npm-shrinkwrap.json`, no bundle fields, fork deps through aliases, vendored files present) and per-alias-package loader-file checks (agent-core tree-sitter assets, pty `native/index.js` and warned-optional prebuild, codemode sources) moved from the bundled copies to the packages that now ship them.
- `scripts/publish.mjs`: validates each package against those checks; `materializeMissingPublishRuntime` is no longer called.
- Removed: `scripts/prepare-senpi-publish-dependencies.mjs`, `scripts/prepare-senpi-publish-placements.mjs`, `scripts/materialize-publish-runtime.mjs`, `scripts/generate-coding-agent-shrinkwrap.mjs`, `scripts/unpublished-bundled-workspaces.mjs` (no-op since the desktop workspaces left the bundle) and their tests.
- `scripts/registry-packages.mjs`, `scripts/release-packages.mjs`, `scripts/local-release.mjs`: comments no longer describe the removed bundle; no behavior change.
- `scripts/check-lockfile-commit.mjs`: the lockfile-commit hint points at the coding-agent install-lock instead of the removed shrinkwrap.
- `scripts/release.mjs`, `scripts/release-artifacts.mjs`: no shrinkwrap step and no stale-bundle-overlay `npm ci`; root `package.json` drops `check:shrinkwrap`/`shrinkwrap:coding-agent` and the shrinkwrap step of `refresh-lock`.

### Why

- Every fork workspace is published under its own name at the lockstep version, so the bundle no longer protects installs from the old ETARGET on registry-absent workspace specs. It only cost space and time: bun installs every declared dependency from the registry and keeps the bundled copy too (700 MiB, 11.1 s cold), and npm unpacks a 27k-file tarball (137 s).

### Why an extension could not handle it

- Release and publish tooling.

### Expected merge conflict zones

- MEDIUM: `stagePublishManifest` and `prepareSenpiBundledWorkspaces`; `validatePack` in `publish.mjs`.

## 2026-09-29 - The bundle names its build for the runtime snapshot (#2358)

### What changed

- `scripts/build-coding-agent-bundle.mjs`: after both esbuild passes, writes `dist/bundle/runtime-manifest.json` with `buildId` (the first 16 hex digits of a SHA-256 over every emitted file's path and bytes) and `externals` (`collectExternalPackages`: the non-builtin package names the bundle imports at runtime).

### Why

- The CLI keys its runtime snapshot by build and verifies that the snapshot resolves the bundle's externals exactly as the install does (#2358).

### Why an extension could not handle it

- The manifest describes the build output itself.

### Expected merge conflict zones

- LOW: the end of `buildBundle()` after `validateExternalImports`.

## 2026-09-29 - bun.lock regeneration converges and matches every workspace manifest (senpi#2352)

### What changed

- `scripts/bun-lock-workspace-specifiers.mjs` (new): parses bun.lock, lists every workspace dependency specifier that differs from its manifest, and rewrites the stale ones that can only resolve to the local workspace.
- `scripts/regenerate-bun-lock-isolated.mjs`: repairs those specifiers in the seeded island lock before Bun runs, runs `bun install --lockfile-only` twice and fails unless the second pass changes nothing, then fails on any remaining manifest mismatch. `--check` names the stale specifiers.
- `scripts/release-artifacts.mjs`: `runPackageLockRefresh` refreshes bun.lock with `node scripts/regenerate-bun-lock-isolated.mjs` instead of an in-place `bun install --lockfile-only`.

### Why

- One seeded Bun 1.4.2 pass after a version bump keeps the previous workspace ranges; a second pass fixes only the workspaces something depends on, and leaf workspaces keep the stale range forever. Release v2026.9.29 committed such a lock, so a fresh clone's `bun install` dirtied it.

### Why an extension could not handle it

- Release and lockfile tooling.

### Expected merge conflict zones

- LOW: `runPackageLockRefresh` in `release-artifacts.mjs`; `regenerateBunLock` in `regenerate-bun-lock-isolated.mjs`.

## 2026-09-26 - Cover Node bundle tree-sitter grammar loading (senpi#2032)

### What changed

- `node-bundle-smoke.test.ts`: the isolated published-bundle smoke test now imports the emitted tree-sitter engine chunk under Node and Bun and requires the embedded JavaScript grammar to resolve on both runtimes.

### Why

- The Node npm bundle previously skipped its embedded grammar while Bun loaded it, so this runtime-specific regression could pass existing CLI smoke tests unnoticed.

### Why an extension could not handle it

- The regression is in the build artifact's embedded asset resolution and must be exercised by the bundle smoke harness itself.

### Expected merge conflict zones

- LOW: the runtime matrix in `node-bundle-smoke.test.ts`.

## 2026-09-28 - Drop the desktop packages from build, bundle and release tooling (senpi#2128)

### What changed

- `scripts/build-all.mjs`: the build phases no longer list the five `packages/desktop-*` workspaces.
- `scripts/build-coding-agent-bundle.mjs`: `@code-yeongyu/senpi-desktop-engine` is no longer an external of the release bundle.
- `scripts/check-entry-graphs.mjs`: the desktop workspace entries and their per-package budgets are removed.
- `scripts/generate-coding-agent-shrinkwrap.mjs`: the `@code-yeongyu/senpi-desktop-` internal prefix is removed.
- `scripts/local-release.mjs`, `scripts/release-packages.mjs`: the desktop workspaces leave the local-release and bundled-internal lists.
- `scripts/prepare-senpi-bundled-workspaces.mjs`: the desktop workspaces and the engine prebuild naming are removed; `@earendil-works/pi-pty` is the only native prebuild.
- `scripts/changes-md-policy.mjs`: `CRATES_SOURCE_PATTERN` returns to `crates/senpi-pty`.
- Removed with their subject: `scripts/build-desktop-engine-local.mjs`, `scripts/ci/probe-desktop-engine.mjs`, `scripts/ci/windows-interactive-desktop-smoke.ps1`, `scripts/desktop-package-boundaries.test.mjs`. The generic never-published-workspace tests keep their coverage with synthetic fixtures.

### Why

- The desktop stack moved to omo (code-yeongyu/oh-my-openagent#8893); these references would otherwise point at deleted workspaces.

### Why an extension could not handle it

- Release tooling.

### Expected merge conflict zones

- LOW: the list literals in each script above.

## 2026-09-26 - Run on Bun when installed and tell Node.js users once how to switch (senpi#2157)

### What changed

- `scripts/coding-agent-consumer.mjs`: the consumer smoke env pins `SENPI_RUNTIME: "node"`.

### Why

- An installed CLI now re-execs under any Bun 1.4.0+ on PATH, which would silently turn the Node lane of the smoke into a Bun run. Under a Bun runtime the pin is inert (`already-bun` wins).

### Why an extension could not handle it

- Release tooling.

### Expected merge conflict zones

- LOW: the `env` literal in `smokeTestCodingAgentConsumer`.

## 2026-09-25 - The published tarball leaves out never-published workspaces nothing shipped reaches (senpi#2141)

### What changed

- `scripts/registry-packages.mjs`: `isUnpublishedForkPackage(name)` is true for a `@code-yeongyu/` package outside `registryPackageNames` (the publish set), which the registry can never serve.
- `scripts/unpublished-bundled-workspaces.mjs` (new): `unpublishedBundledWorkspaces(repoRoot, workspaces)` returns those bundled workspaces, measured against the BUILT `packages/coding-agent/dist` (any quoted specifier of the package in a shipped `.js`/`.mjs`/`.cjs`) and against the manifests that ship (the CLI's and every published bundled workspace's `dependencies`/`optionalDependencies`/`peerDependencies`). If anything shipped reaches one, it throws and names the importer or declarer, so a release can never publish an uninstallable CLI.
- `scripts/prepare-senpi-bundled-workspaces.mjs`: `prepareSenpiBundledWorkspaces` skips those workspaces and removes any stale staged copy, so `stagePublishManifest` never declares them. `assertSenpiPackedWorkspaceFiles` skips their required-file checks and throws when the packed manifest's runtime or bundled dependencies name one.
- Tests: `unpublished-bundled-workspaces.test.mjs` (the rule, an import from `dist/bundle`, declarations by the CLI and by a published workspace); `prepare-senpi-bundled-workspaces-pack.test.mjs` replaces the "desktop engine loader required" case with the guard and the leave-out case. `prepare-senpi-bundled-workspaces.prepare.test.mjs` replaces "stages the desktop engine's host executable" with the leave-out case (a stale staged copy is removed, nothing desktop is declared) and a staging failure when the built dist imports the engine, and its manifest case no longer expects the desktop names.

### Why

`@code-yeongyu/senpi@2026.9.25` declared the five private desktop workspaces (`2026.9.24-2`) as dependencies because `stagePublishManifest` declares every bundled package. npm installs from the bundle, but bun resolves every declared dependency from the registry even when it is bundled (as in #1632), so `bun add` failed and omo could not adopt the release. Nothing in the shipped `dist/` imports them yet (#2128 PR-0 has no user-visible tool). When the chain ships the engine as an external native sidecar, it joins the publish set and this guard is what forces that step.

### Why an extension could not handle it

This is release tooling.

### Expected merge conflict zones

- The workspace loop of `prepareSenpiBundledWorkspaces` and the check loop of `assertSenpiPackedWorkspaceFiles`.
- `registryPackageNames` in `scripts/registry-packages.mjs`, when a desktop package joins the publish set.

## 2026-09-24 - The five desktop packages join every enumerating build and publish script (senpi#2128)

### What changed

- `scripts/build-all.mjs`: `BUILD_PHASES` builds `packages/desktop-protocol` and `-prelude` beside tui, `-engine` beside ai, `-service` beside agent, and `-tool` beside sqlite-node, all before coding-agent. `build-all.test.mjs` pins the order and proves each desktop package builds after the workspace packages it depends on.
- `scripts/prepare-senpi-bundled-workspaces.mjs`: the five desktop packages are bundled workspaces. `-engine` has `nativePrebuild: true`. `nativePrebuildFile(target, packageName)` takes a per-package file pattern (`senpi_pty.<target>.node` for pi-pty, `senpi-desktop-engine[.exe]` for the engine), and `bundledWorkspacePackageChecks` reports each package's own `prebuildFiles`. A missing host prebuild still only warns.
- `scripts/release-packages.mjs`: `BUNDLED_INTERNAL_WORKSPACES` lists the five desktop manifests. They are private, never published, and stay off the CalVer stamp. `scripts/registry-packages.mjs` is deliberately unchanged, because a registry entry would make `publish.mjs` publish them.
- `scripts/build-coding-agent-bundle.mjs`: `@code-yeongyu/senpi-desktop-engine` is external and allowed, like `@earendil-works/pi-pty`. `commonBuildOptions` and `validateExternalImports` are exported, and the build runs only when the file is executed directly, so `build-coding-agent-bundle.test.mjs` can bundle a probe with the real options.
- `scripts/check-entry-graphs.mjs`: the desktop packages are followed as workspace sources and each `.` entry has a budget that forbids agent, ai, tui, coding-agent, and codemode.
- `scripts/changes-md-policy.mjs`: `CRATES_SOURCE_PATTERN` matches `crates/senpi-desktop-*/` beside `crates/senpi-pty/`.
- `scripts/local-release.mjs`: builds and packs the desktop packages in dependency order. `scripts/generate-coding-agent-shrinkwrap.mjs`: `@code-yeongyu/senpi-desktop-` is an internal prefix.
- `scripts/desktop-package-boundaries.test.mjs` (new): enforces the import direction. Codemode imports no desktop package. Coding-agent imports only `-tool` and `-service`. `-engine` may import `-protocol`; `-service` may import `-protocol`, `-engine`, and `-prelude`; `-tool` may import those plus `-service`. `-protocol` and `-prelude` import no workspace package. No desktop package imports agent, ai, or tui, and exactly five desktop packages exist.

### Why

- Desktop computer use (senpi#2128) adds five flat TS packages. Every script that enumerates workspaces has to agree on them before any of them gains behavior, or publish staging and the bundle break late.

### Why an extension could not handle it

- Build, bundle, publish, and changelog tooling runs before any extension loads.

### Expected merge conflict zones

- MEDIUM: `BUILD_PHASES` in `build-all.mjs`, the `bundledWorkspaces` table and `nativePrebuildFile` in `prepare-senpi-bundled-workspaces.mjs`, the external lists and the new `buildBundle` wrapper in `build-coding-agent-bundle.mjs`, and the `packages` list in `local-release.mjs`.
- LOW: `WORKSPACE`/`BUDGETS` in `check-entry-graphs.mjs`, `BUNDLED_INTERNAL_WORKSPACES`, `CRATES_SOURCE_PATTERN`, and `internalPackagePrefixes`.

## 2026-09-23 - Claude Code model-support report in the release and nightly gates (senpi#2053)

### What changed

- `scripts/check-claude-code-model-support.mjs` (new): lists Anthropic catalog Claude ids the pinned bundled Claude Code binary does not embed (`--strict` exits 1); `--sdk-currency` exits 1 when `@anthropic-ai/claude-agent-sdk` trails the newest published release.
- `scripts/release-artifacts.mjs`: `runClaudeCodeModelSupportReport` runs the report (non-strict); `scripts/release.mjs` calls it right after `runGenerateModels`.
- `.github/workflows/releasability.yml`: `model-catalog-regen` runs the report `--strict` after regeneration; new `claude-sdk-currency` job, wired into `report-failure`. `.github/workflows/ci.yml`: new `claude-executable-windows` job in the `Check and test` fan-in.

### Why

- The release regenerates the catalog from the network after PR CI ran, so a new Claude id can enter there; the log and the nightly gate must say when the pinned Claude Code does not know it (oh-my-openagent#8700).

### Why an extension could not handle it

- Release and CI tooling, not runtime behavior.

### Expected merge conflict zones

- LOW: the import list and the artifact-step sequence in `scripts/release.mjs`; `scripts/release-artifacts.mjs` beside `runGenerateImageModels`; the job lists of `ci.yml` and `releasability.yml`.

## 2026-09-22 - point the bundle oauth module map at the renamed provider module (senpi#1989)

### What changed

- `scripts/build-coding-agent-bundle.mjs`: the bundled OAuth module map key and its dist path follow the provider rename (`openai-codex` -> `chatgpt-subscription`), matching the renamed `packages/ai/src/auth/oauth/chatgpt-subscription.ts`.

### Why

The bundle resolves OAuth modules by provider id. Leaving the map keyed by the old id while the module file moved would break OAuth module resolution in the bundled binary only - the workspace build would still pass, so the failure would surface after packaging rather than in CI.

### Why an extension could not handle it

The bundle script runs at build time, outside the extension runtime entirely.

### Expected merge conflict zones

- `scripts/build-coding-agent-bundle.mjs` oauth module map, against any other bundled OAuth provider.

# changes

## 2026-09-22 - Compiled loader probe pins one module generation per source version (senpi#1948)

### What changed

- `compiled-extension-fixtures.ts`: the compiled loader probe now asserts that two `loadExtensions` calls over unchanged source share one module generation (same `moduleToken`, `factoryRuns` [1, 2]), that a second session cwd does not fork it, and that editing an imported source recompiles it (new token, `factoryRuns` back to 1). It no longer calls `clearExtensionCache`, so the freshness leg proves automatic invalidation inside a shipped binary.

### Why

- The probe pinned the previous contract, where every `loadExtensions` call built a new generation. That is the defect senpi#1948 fixes: a module registry cannot evict, so a per-load generation leaked the whole extension graph per session on a shared host.

### Why an extension could not handle it

- The probe runs the compiled loader itself; no extension can observe the generation the host compiles it under.

### Expected merge conflict zones

- The assertion block at the end of `compiledLoaderProbeSource`, whenever upstream changes loader caching.

## 2026-09-21 - Reject changes to released changelog sections (#1884)

### What changed

- `scripts/check-pr-changelog.mjs` compares committed CHANGELOG sections against the PR merge base, rejecting released additions, edits and deletions with their path, line and section.

### Why

- `scripts/check-pr-changelog.mjs` previously accepted any changed changelog filename, including entries that could never appear in a future release. Only the existing Unreleased block's release stamp may introduce a new released section.

### Why an extension could not handle it

- `scripts/check-pr-changelog.mjs` runs in CI, outside the agent runtime.

### Expected merge conflict zones

- LOW: `scripts/check-pr-changelog.mjs` fact collection and verdict composition.

## 2026-09-21 - run-workspaces gains --parallel with prefixed lanes and shared signal forwarding (senpi#1895)

### What changed

- `scripts/run-workspaces.mjs`: parses `--parallel`; in that mode every selected workspace's script starts at once through `runInParallel`, results keep the selection order, and the exit code is still the first failing lane's.
- `scripts/package-manager.mjs`: `spawnPackageManager` accepts `prefix` (pipes stdout/stderr and tags every line `[<workspace dir>]`, flushing a trailing partial line) and `fanout`; `createSignalFanout` installs one handler set that forwards SIGINT/SIGTERM/SIGHUP to every attached child's process group and hands the signal back so the driver re-raises it only after every lane closed. Without either option the sequential path is unchanged.
- `scripts/run-workspaces.parallel.test.mjs`: overlap proven with a file rendezvous (each lane waits for the other's start marker), prefixed output, first-failure exit code, and a two-lane SIGTERM test; `scripts/run-workspaces.test.mjs` now uses `--sequential` as its unknown-flag sample and expects `parallel: false` from `parseArguments`.

### Why

- The root `dev` script used `concurrently`, the one root script that did not go through the package-manager-agnostic driver; running lanes inside the driver keeps `npm run dev` / `bun run dev` / `pnpm run dev` identical and lets the existing process-group signal forwarding cover both lanes (senpi#1895).

### Why an extension could not handle it

- Root scripts run before the engine or any extension is loaded.

### Expected merge conflict zones

- `parseArguments` and the run loop in `run-workspaces.mjs`; the `spawnPackageManager` signature in `package-manager.mjs`.

## 2026-09-21 - Real-session multi-job eval QA (senpi#1908)

### What changed

- `scripts/qa/eval-multi-job.ts` drives sequential eval calls through an AgentSession and real JS/Python kernels, using externally released files instead of timing barriers. It captures request/response pairs, completion notifications, typed reset refusal, queued cancellation and verified teardown.
- A read-only `--codemode-root` selects the pre-adoption implementation for the expected busy-error baseline; `--out` selects the evidence file.

### Why

- Unit admission tests cannot prove that queued cells, cross-language work and session notification wiring agree in a live kernel.

### Why an extension could not handle it

- This is repository-owned verification of the shipped extension.

### Expected merge conflict zones

- LOW: the new QA driver.

## 2026-09-21 - Queued eval admission QA (senpi#1908)

### What changed

- `scripts/qa/omp-item8.ts` asserts queued admission and targeted dequeue instead of the removed per-language busy error.
- `scripts/qa/omp-item8-fixture.ts` observes per-run callbacks and forwards cell ids when instrumenting interrupts. Its foreground bridge result assertion now narrows run details explicitly, since list controls return cross-language cell metadata instead.

### Why

- The steering QA must exercise the same queue and callback contract as the shipped eval tool.

### Why an extension could not handle it

- These are repository-owned executable QA scenarios, not extension behavior.

### Expected merge conflict zones

- LOW: the steering QA scenario and its fixture.

## 2026-09-21 - The lock generators allowlist the bumped @google/genai (senpi#1895)

### What changed

- `scripts/generate-coding-agent-shrinkwrap.mjs` and `scripts/generate-coding-agent-install-lock.mjs`: the install-script allowlist entry moves from `@google/genai@2.21.0` to `@google/genai@2.23.0`.

### Why

- Both generators refuse a release dependency whose install scripts are not reviewed, and the allowlist is keyed by exact `name@version`, so bumping the dependency without the allowlist entry fails `npm run check` at `check:shrinkwrap`. The reviewed fact is unchanged: the package's `preinstall` is a no-op in the published tarball.

### Why an extension could not handle it

- The allowlist gates what the publish pipeline is permitted to bundle; it runs long before any extension exists.

### Expected merge conflict zones

- LOW: the `allowedInstallScriptPackages` map in both generators, whenever a release dependency with install scripts is bumped.

## 2026-09-19 - A bundled build can start its host again

### What changed

- `scripts/build-coding-agent-bundle.mjs` adds `host-lifecycle` to the lazy entry list, so the
  bundle emits `chunks/host-lifecycle.js` - the name `supervisor-route`'s deferred import
  actually resolves.

### Why

- `session-worker` is bundled there with splitting off, and it transitively pulls
  `supervisor-route`, whose `import("./host-lifecycle.js")` therefore stays a relative
  specifier resolved beside the emitted file. Only the content-hashed copy existed, so a
  published install answered `Module not found .../chunks/host-lifecycle.js` and could not
  start a daemon at all.

### Why an extension could not handle it

- The bundle layout is produced by this script; nothing outside the build can decide which
  modules are emitted as their own entries.

### Expected merge conflict zones

- The `entryPoints` map of the second (`lazyResult`) build, whenever another
  variable-specifier module is added to it.

## 2026-09-18 - Seed B.AI credentials in development setup

### What changed

- `scripts/devenv-setup.mjs` recognizes `BAI_API_KEY` when seeding the local development environment.

### Why

- The native B.AI provider should work in a fresh development checkout without storing credentials in tracked
  files.

### Why an extension could not handle it

- Development environment bootstrapping runs before Senpi or its extensions.

### Expected merge conflict zones

- LOW: one entry in the provider-key array.

## 2026-09-18 - Emit the Devin and Cursor lazy modules beside the bundle (senpi#1810)

### What changed

- `build-coding-agent-bundle.mjs`: the second esbuild pass that writes one self-contained file per variable-specifier import now also emits `devin.js`, `cursor.js` (OAuth flows) and `devin-agent.js`, `cursor-agent.js` (provider streams).

### Why

- `packages/ai` reaches its Node-only modules through computed relative imports (`importOAuthModule("./devin.ts")`, `importNodeOnlyApi("./devin-agent.ts")`) so bundlers cannot follow them into browser-reachable code. The bundle compensates by emitting each target as a sibling file next to the chunk that imports it. Four targets were added to the loaders after that list was written, so `dist/bundle/chunks/devin.js` never existed and every Devin or Cursor login died with `Cannot find module`. The other seven OAuth flows and Bedrock were on the list and worked.

### Why an extension could not handle it

- The failure is inside the release bundler's own output layout; nothing at runtime can create a missing chunk.

### Expected merge conflict zones

- LOW: the `entryPoints` map of the `lazyResult` build in `build-coding-agent-bundle.mjs`.

## 2026-09-18 - Guard worker_threads.markAsUncloneable in the bundle prologue (senpi#1806)

### What changed

- `build-coding-agent-bundle.mjs`: the esbuild banner every emitted file starts with now reads `node:worker_threads` and installs a no-op `markAsUncloneable` when the runtime has none.

### Why

- `undici@8.10.2` instantiates `CacheStorage` at module init, and that constructor calls `webidl.util.markAsUncloneable(this)` — bound unconditionally from `worker_threads.markAsUncloneable`, a Node >= 23 API. Bun 1.3.x has no such export, so the first `require("undici")` threw and every published senpi from `2026.9.17-3` failed to boot there, TUI and headless alike. senpi never uses `caches`; the crash was undici's own init. The banner is the one place guaranteed to run before any bundled module in every chunk, including `session-worker.js`.

### Why an extension could not handle it

- Extensions load after the engine has already imported undici. Only the bundle prologue runs early enough.

### Expected merge conflict zones

- LOW: the `banner` constant in `build-coding-agent-bundle.mjs`.

## 2026-09-17 - Compiled binaries carry the build epoch and short sha (#1782)

### What changed

- `build-binaries.sh`: every `bun build --compile` invocation gets `--define SENPI_BUILD_EPOCH=<unix(commit date)>` and `--define SENPI_BUILD_SHA7=<sha[:7]>`, derived from the commit being built.

### Why

Two hosts that speak the same protocol still need a way to say which one is NEWER, and a CalVer string cannot separate two builds of the same day. The epoch is that ordinal: a successor hands off only when its epoch is strictly greater and the launch profile matches. A binary built without the defines reports no ordinal at all, which reads as "uncomparable" - it attaches, and it never initiates a handoff.

### Why an extension could not handle it

An extension runs inside a session; both of these are process-level surfaces that exist before any session does - the module barrel a client imports to decide what to do with a host it found, and the compile step that stamps the binary. Neither is reachable from extension code.

### Expected merge conflict zones

Upstream edits to the same export list, and upstream edits to the `bun build --compile` argument list in the release script.



### What changed

`scripts/build-binaries.sh` passes `--define SENPI_BUILD_EPOCH=<unix(commit date)>` and `--define SENPI_BUILD_SHA7=<sha[:7]>` to every `bun build --compile` invocation, derived from the commit being built.

### Why

Two hosts that speak the same protocol still need a way to say which is NEWER, and a CalVer version string cannot answer that for two builds of the same day. The epoch is that ordinal: a successor hands off only when its epoch is strictly greater and the launch profile matches. A binary built without the defines reports no ordinal at all, which reads as "uncomparable" - it attaches, and it never initiates a handoff.

## 2026-09-17 - Keep ws's native accelerators out of the bundle

### What changed

- `build-coding-agent-bundle.mjs`: `bufferutil` and `utf-8-validate` are esbuild externals and members of `allowedExternalPackages`.

### Why

- `ws` requires those two when they are present. Their loader is `node-gyp-build`, which resolves its binding through a computed require that esbuild cannot follow; the import survives as an external named `<runtime>` and `validateExternalImports` rejects the build. They are optional accelerators with a pure-JS fallback, so they belong outside the bundle next to the other native dependencies.

### Why an extension could not handle it

- This is the release bundler's own external policy. Nothing outside the build script decides which packages esbuild may leave unresolved.

### Expected merge conflict zones

- LOW: the `external` array and the `allowedExternalPackages` set in `build-coding-agent-bundle.mjs`.

## 2026-09-17 - Publish a bundled workspace's assets (senpi#1800)

### What changed

- `prepare-senpi-bundled-workspaces.mjs`: `shouldCopyWorkspaceFile` now copies `assets` and `assets/**` alongside `dist` and `native`; `@earendil-works/pi-agent-core` declares its two tree-sitter grammars in `requiredFiles`, so `assertSenpiPackedWorkspaceFiles` fails the release when they are missing.

### Why

- `pi-agent-core`'s `grammar-assets.js` embeds `import("../../../../../assets/tree-sitter/<name>.wasm", { with: { type: "file" } })`, which Bun's compiler must resolve at compile time. The staged copy omitted `assets/`, so the published tarball pointed outside itself and every `publish-platform` build in the consuming repo failed with `Could not resolve`.

### Expected merge conflict zones

- LOW: the `bundledWorkspaces` entry for pi-agent-core and the `shouldCopyWorkspaceFile` allowlist.

## 2026-09-17 - Keep the Bun-only reaper bindings out of the release bundle (senpi#1782)

### What changed

- `scripts/build-coding-agent-bundle.mjs`: `bun:ffi` joins `bun:sqlite` in `external` and in `allowedExternalPackages`, so esbuild leaves the specifier unresolved instead of failing the build, and the external-import audit still refuses any specifier that is not on that list.

### Why

- The socket host's child reaper loads its `waitid`/`waitpid` bindings through `await import("bun:ffi")` behind a runtime gate (`loadChildReaperSyscalls` returns undefined on Node and win32 before the specifier is reached). The bundler cannot resolve a Bun builtin, so the shipped bundle build failed the moment the reaper landed beside it; externalizing the specifier is the same treatment the runtime-guarded `bun:sqlite` lock adapter already gets.

### Why an extension could not handle it

- Bundling runs in the build, before any runtime or extension exists.

### Expected merge conflict zones

- LOW: the `allowedExternalPackages` set and the `external` array in `build-coding-agent-bundle.mjs`.

## 2026-09-17 - Smoke the bundled entry under custom exec arguments (senpi#1781)

### What changed

- `scripts/node-bundle-smoke.test.ts`: a scenario per runtime launches the bundle with a profiler flag and asserts the agent ran (it rejects the unknown model) instead of failing to resolve its own entry.

### Why

- The bundle inlines `cli-main`, so the sibling the respawn path used to resolve does not exist; nothing covered that path until it broke.

### Why an extension could not handle it

- Packaging and process-structure coverage runs before any runtime exists.

### Expected merge conflict zones

- LOW: the scenario list in `node-bundle-smoke.test.ts`.

## 2026-09-17 - Smoke the shipped bundle under both runtimes (senpi#1781)

### What changed

- `scripts/node-bundle-smoke.test.ts` runs as a runtime matrix (node and bun) over the bundle it builds: `--version` equals the package version, `--help` exits 0, an external TypeScript extension in a temp directory is loaded with `--extension` and its flag appears in help, and an RPC `--multi-session` host opens, reports state for, and closes a session.
- `scripts/AGENTS.md` documents `build-coding-agent-bundle.mjs` as a build entry point and its ordering rule.

### Why

- The bundle is now produced by the package build and shipped, so its runtime behavior needs coverage on both runtimes rather than a single node smoke.

### Why an extension could not handle it

- Build and packaging scripts run before any runtime or extension exists.

### Expected merge conflict zones

- LOW: the scenario list in `node-bundle-smoke.test.ts`.

## 2026-09-16 - Verify and externalize the grammar engine's assets (#1685)

### What changed

- `scripts/prepare-bun-compile-assets.mjs`: `verifyTreeSitterGrammarAssets` checks every artifact named by the vendored provenance file against its recorded SHA-256 and fails asset preparation with a machine code when one is missing or drifted; `main` runs it alongside the imagegen skill staging.
- `scripts/check-browser-smoke.mjs`: the browser bundles externalize the single lazy dynamic import of the Node-only grammar engine and fail if that module still enters the treeshake graph.
- `scripts/qa/omp-item1.ts`: the compiled-parity and packaging runners now require the gate receipt's WASM answer and its declared candidate dependencies to agree, instead of asserting the pre-decision heuristic-only selection.

### Why

- The compiled binary embeds the grammar through a file import, so a missing or drifted artifact must fail the build rather than ship a binary that silently falls back to the heuristic scan. The browser smoke would otherwise hard-error on the engine's `node:fs`/`node:module` reads, which no browser bundle ever executes.

### Why an extension could not handle it

- Asset preparation and bundle guards run in the build, before any runtime exists.

### Expected merge conflict zones

- LOW: `main()` in `scripts/prepare-bun-compile-assets.mjs` and the plugin list in `scripts/check-browser-smoke.mjs`.

## 2026-09-16 - Type-check the qa scripts

### What changed

- `scripts/tsconfig.json` extends the root config and includes `qa/**/*.ts` (plus `packages/**/*.d.ts` so ambient modules the qa import graph needs stay in program).
- `scripts/qa/read-summary-build.d.mts`, `scripts/qa/read-summary-packaging.d.mts`, `scripts/qa/read-summary-parity.d.mts`, and `scripts/qa/omp-item2-plugin.d.mts` type the local `.mjs` modules those runners import.

### Why

- Untyped `.mjs` imports were TS7016, and a scripts-only program dropped coding-agent ambient declarations (`*.md`, `bun:sqlite`, turndown), so qa type errors never failed `tsc`.

### Why an extension could not handle it

- Script tsconfig membership and `.d.mts` shims are compile-time inputs; extensions cannot enroll files in `tsc`.

### Expected merge conflict zones

- LOW: `scripts/tsconfig.json` include list; the four `scripts/qa/*.d.mts` shims if those `.mjs` export surfaces change.

## 2026-09-15 - Follow the current publishing compile recipe (#1639)

### What changed

- `scripts/read-summary-release-contract.test.mjs` still binds QA to the workflow's `build-binaries.sh` compile argv, including `--compile-autoload-package-json` now present on both publishing platforms after origin/main.

### Why

- The previous negative autoload assertion described an older publishing recipe. After merging origin/main the recipe includes that flag on both platforms; forbidding it made the contract test fail against its own authority.

### Why an extension could not handle it

- Compile argv is fixed before startup.

### Expected merge conflict zones

- LOW: `scripts/read-summary-release-contract.test.mjs` publishing argv equality. Keep the workflow shell recipe as the authority.

## 2026-09-15 - Do not fold fields-only class bodies (#1639)

### What changed

- The production brace scanner no longer folds a class body wholesale when the body contains only fields, static blocks or accessors; initializer and static-block interiors remain foldable.
- Adversarial grammar and the 143-line fields-only class regression cover that hole. Enumeration is 1440 programs with 0 counterexamples.

### Why

- Member declarations must stay visible. The project's own oracle does not certify `ClassBody` ranges, and widening the oracle would bless hiding fields.

### Why an extension could not handle it

- Fold ranges are produced below either reader and before any extension can rewrite output.

### Expected merge conflict zones

- LOW: tracker-only. Keep the class-body exclusion in the scanner; do not add `ClassBody` to the oracle whitelist.

## 2026-09-14 - Exercise the selected compiled parser failure (#1639)

### What changed

- `scripts/qa/read-summary-packaging.mjs` feeds malformed selected JSON through the actual relocated reader alongside the unsupported-language control, retaining the rebuilt missing-theme initialization failure.
- The redundant self-derived release-argv comparison is removed; the independent workflow/shell contract and quoted-argv fixture remain the release authority.

### Why

- An excluded JavaScript file cannot reach the shipped JSON parser and therefore cannot establish compiled parse-failure fallback.

### Why an extension could not handle it

- `scripts/qa/read-summary-packaging.mjs` tests the real compiled reader and initialization behavior, not an extension-provided replacement.

### Expected merge conflict zones

- LOW: `scripts/qa/read-summary-packaging.mjs` malformed-source fixture and raw-result assertions; preserve the missing-theme and byte-budget negatives.

## 2026-09-14 - Bind read QA to publishing compile behavior (#1639)

### What changed

- `scripts/qa/read-summary-build.mjs` parses both compile commands from `scripts/build-binaries.sh`, requires their platform-neutral flags and entries to agree, and relocates only target/output arguments.
- `scripts/qa/read-summary-{parity,smoke}.mjs` exercise the requalified JSON default and explicit JavaScript raw control through source and relocated executables.

### Why

- The publishing workflow invokes the shell recipe without runtime package.json autoload. QA must measure and execute those shipping flags rather than the separate package convenience recipe.

### Why an extension could not handle it

- Compile entrypoints and autoload flags are fixed before startup; runtime extensions cannot establish binary parity.

### Expected merge conflict zones

- MEDIUM: `scripts/qa/read-summary-build.mjs` release argv extraction. Keep `scripts/build-binaries.sh` as the authority reached by `.github/workflows/build-binaries.yml`.

## 2026-09-13 - Reconcile read QA with the release graph (#1639)

### What changed

- `scripts/prepare-bun-compile-assets.mjs` removes the self-declared empty read asset accessor/output; transitive feature bundle inputs now establish dependency isolation.
- `scripts/qa/read-summary-build.mjs` originally derived compile argv from the package convenience script; the 2026-09-14 correction above now consumes the publishing shell recipe.
- `scripts/qa/omp-item1.ts` runs the production folder/view bake-off, recording potential candidate output separately from the actual selected default-read output. The raw comparator explicitly omits a folder.
- `scripts/qa/read-summary-smoke.mjs` records final-HEAD JS/TS raw and JSON summary behavior on the source and relocated binary. The real rebuilt missing-theme binary remains the initialization-failure proof.
- `scripts/qa/read-summary-rpc.mjs` awaits the exact source-process exit with a 60-second kill fence, avoiding a timing-luck failure on loaded CI filesystems without polling.

### Why

- `scripts/prepare-bun-compile-assets.mjs` must not claim dependency isolation from a constant unrelated to the compiler's input graph. Release-graph parity must include every actual worker and flag.

### Why an extension could not handle it

- `scripts/prepare-bun-compile-assets.mjs` is build-time packaging; runtime extensions cannot select or verify the shipped entry graph.

### Expected merge conflict zones

- `scripts/prepare-bun-compile-assets.mjs`: removal of read-only reporting; existing asset preparation and binary budget validation remain intact.

## 2026-09-13 - Size-gated standalone read parity (#1639)

### What changed

- `scripts/prepare-bun-compile-assets.mjs` reports the immutable empty read-parser asset set and exposes the inclusive incremental-byte budget check. No parser assets or dependencies are installed.
- `scripts/qa/omp-item1.ts` adds compiled/source parity and missing-asset/budget cases. The read-summary QA modules compile identical-flags baseline/candidate binaries for all six release targets and use a provider-only extension to invoke the actual registered read tool over frozen corpus bytes.
- `scripts/qa/read-summary-smoke.mjs` supplies the same real-session check to the cross-platform PR workflow. Runtime directories carry only the relocated executable, existing package/theme data, fixture and corpus copies, never a workspace node_modules or grammar tree.

### Why

- `scripts/prepare-bun-compile-assets.mjs` makes the heuristic-only selection explicit rather than allowing an installed parser to change output.
- `scripts/qa/omp-item1.ts` verifies output bytes, folder identity, omitted coordinates and range rereads instead of counting help/version or metadata as read proof. It deliberately rebuilds a negative binary from a corrupted generated required-theme lookup, requires initialization failure, then distinguishes malformed source's normal raw fallback.

### Why an extension could not handle it

- `scripts/prepare-bun-compile-assets.mjs` and `scripts/qa/omp-item1.ts` own build-time packaging and artifact validation. The QA extension supplies deterministic provider events only; it neither implements nor replaces read.

### Expected merge conflict zones

- `scripts/prepare-bun-compile-assets.mjs`: compile preparation reporting. `scripts/qa/omp-item1.ts`: enumerated QA cases. Existing reader, truncation and native fallback implementations are untouched.

## 2026-09-13 - Read-summary measurement gate (#1639)

### What changed

- `scripts/qa/omp-item1.ts`: adds actual-read bake-off and invalid-measurement entry points backed by test-only adapters in `packages/agent/test/harness/fixtures/read-summary/`. Candidate-only reruns validate frozen raw/omp captures and oracle hashes, cite the OQ1 receipt, and report actual balanced-brace/indent folding separately from per-file fallbacks.

### Why

- `scripts/qa/omp-item1.ts` records source identity, independent boundary checks, exact token savings and prototype binary deltas before any production read-engine selection.

### Why an extension could not handle it

- `scripts/qa/omp-item1.ts` is offline QA orchestration, not a runtime feature. It deliberately makes no production reader or dependency changes.

### Expected merge conflict zones

- `scripts/qa/omp-item1.ts` is a new fork-only measurement script. Existing build and reader code is unchanged.

## 2026-09-15 - Retry the Windows release-directory rename on transient sharing violations

### What changed

- `scripts/rename-sync-retry.mjs` (new) owns `renameSyncRetry`: `renameSync` retried only on `EPERM`/`EBUSY`/`ENOTEMPTY` with capped exponential backoff until a hard deadline, then a loud `RenameSyncRetryError` carrying the original errno as `cause`/`code`. Clock, sleep and rename are injectable so the unit tests never wait on wall time.
- `scripts/compiled-extension-load.test.ts` renames the freshly built release directory through that helper and surfaces `spawnSync` launch errors instead of only the exit status.

### Why

- `Compiled extensions (Windows)` intermittently failed with `EPERM: operation not permitted, rename '...\release\windows-x64' -> '...\relocated # % binary'` right after the build finished, on `main` and on pure `main` merges alike: Windows still held a handle on the just-written tree for a short window, so the immediate `renameSync` raced the OS (Fixes #1725).

### Why an extension could not handle it

- The rename happens inside the repository's own release-relocation test harness before any extension loads.

### Expected merge conflict zones

- `scripts/compiled-extension-load.test.ts`: the `beforeAll` build-and-relocate block.

## 2026-09-14 - Restore the Node worker bundle builder

### What changed

- `scripts/build-coding-agent-bundle.mjs` externalizes runtime-guarded Bun SQLite, optional canvas, and the package-relative native PTY loader; an esbuild plugin emits file-attributed assets. The Bun runtime-module stub and lazy Node jiti boundary remain intact.
- Node bundle smoke coverage runs the CLI version command and a real shared-session worker lifecycle under Node.

### Why

- `scripts/build-coding-agent-bundle.mjs` could not reach the provider SDK isolation assertion because esbuild rejected Bun SQLite, file attributes, and native canvas. Bundling the PTY loader also relocated its manifest/prebuild lookup incorrectly (Refs #1656).

### Why an extension could not handle it

- `scripts/build-coding-agent-bundle.mjs` defines the distribution graph before runtime extensions load.

### Expected merge conflict zones

- `scripts/build-coding-agent-bundle.mjs`: external allowlist and common esbuild plugins.

## 2026-09-14 - Publish staging mirrors the dependency manifest exactly

### What changed

- `scripts/prepare-senpi-publish-placements.mjs` (new) owns `resolvePublishPlacements`: every `node_modules/...` entry of `publish-deps.lock.json`, top-level and nested, maps to its staged path; npm's workspace-local placements (`packages/coding-agent/node_modules/<pkg>`) are the staged tree's own `node_modules/<pkg>`, and when the root lock placed another version of the same package at the root, the workspace-local copy keeps the top-level slot while the root copy is re-nested under each staged dependent npm resolved to it (recursively), so npm's resolution survives the flattening without evaluating ranges.
- `scripts/prepare-senpi-publish-dependencies.mjs` (new) owns `stagePublishDependencies`: each placement is staged from a version-matched installed copy (same nesting under the root install, hoisted at the root, already staged in place, or nested under another dependent), copied without whatever the installer nested inside it, and staged packages the manifest does not place are pruned at every nesting level.
- `scripts/prepare-senpi-bundled-workspaces.mjs` `copyPublishDependencies` delegates to that module with the internal workspace set; the bundled and vendored workspace staging is unchanged.

### Why

- The manifest keeps the root lock's two-level placements while the staged tree has one level, and the developer's install may be bun-hoisted. The old top-level-only copy also let root placements overwrite npm's workspace-local ones, so the published 2026.9.13-2 tarball shipped `zod@3.25.76`, `https-proxy-agent@7.0.6` and `agent-base@7.1.4` next to a manifest declaring `zod@4.4.3` / `https-proxy-agent@9.1.0` and an `http-proxy-agent@9.1.0` that pins `agent-base@9.0.0`. After the linkedom migration the only `entities` entry is nested under `htmlparser2` (7.0.1); bun hoists it to the root, the old top-level-only copy never staged it, and a stale `entities@8`/`parse5` from the previous graph rode into the tarball, where `htmlparser2` resolved `entities/decode` without `fromCodePoint` and the packed engine failed to compile (#1677).

### Why an extension could not handle it

- `scripts/prepare-senpi-publish-placements.mjs`, `scripts/prepare-senpi-publish-dependencies.mjs` and `scripts/prepare-senpi-bundled-workspaces.mjs` build the tarball's dependency tree before any runtime extension loads.

### Expected merge conflict zones

- LOW: `copyPublishDependencies` in `scripts/prepare-senpi-bundled-workspaces.mjs` (now a one-line delegate) and its `scripts/prepare-senpi-bundled-workspaces-copy.test.mjs` nested-entry assertion.

## 2026-09-14 - Ship standalone codemode once

### What changed

- `scripts/copy-codemode-sidecar.mjs` carries codemode's JS parser dependency beside its source tree; host API dependencies remain supplied by the extension importer.
- `scripts/build-binaries.sh` enables package-json autoload in both release compile commands, matching the package's binary build so Bun can resolve the on-disk parser manifest. Dotenv and bunfig autoload remain disabled.
- `scripts/smoke-standalone-binary.mjs` bounds child processes and reports explicit codemode loading diagnostics before checking the exactly-one-enabled inventory contract.
- A sibling release-graph regression rejects positive codemode contributions, including workspace-relative metafile paths. It rebuilds workspace entries and compile assets on direct invocation, and CI runs it followed by the existing exclusions graph before script suites can invalidate `dist`.
- Workflow coverage checks sidecar staging precedes smoke in the release command list; bundle contents are tested through actual Bun metadata rather than removed source spellings. Copier and inventory tests cover required skill/parser files, stale payload replacement, duplicates, and disabled entries.

### Why

- `scripts/copy-codemode-sidecar.mjs` must make the on-disk extension runnable without the removed bundled factory. `scripts/smoke-standalone-binary.mjs` must distinguish missing payloads from successful relocation (Refs #1656).
- `scripts/build-binaries.sh` needs runtime package metadata for the native importer to resolve external dependencies; shipping their files alone is insufficient when package-json autoload is disabled.

### Why an extension could not handle it

- `scripts/copy-codemode-sidecar.mjs` stages release files before startup; `scripts/smoke-standalone-binary.mjs` verifies the standalone artifact externally. `scripts/build-binaries.sh` sets compiler options that loaded extensions cannot change.

### Expected merge conflict zones

- Payload copying in `scripts/copy-codemode-sidecar.mjs`, RPC validation in `scripts/smoke-standalone-binary.mjs`, and compile flags in `scripts/build-binaries.sh`.

## 2026-09-13 - Retire webfetch compile-asset workarounds

### What changed

- `scripts/build-binaries.sh` removes jsdom's XHR worker from both split compile commands and uses the retained image-resize worker for relocation smoke testing.
- `scripts/prepare-bun-compile-assets.mjs` retains imagegen skill staging and removes CSS dictionary inlining and jsdom stylesheet/XHR patching.
- `scripts/prepare-senpi-bundled-workspaces.mjs` copies runtime dependencies without the retired css-tree source rewrite.
- Release graph and worker tests reject retired DOM contributions while retaining provider, imagegen, and session-worker coverage.

### Why

- `scripts/build-binaries.sh`, `scripts/prepare-bun-compile-assets.mjs`, and `scripts/prepare-senpi-bundled-workspaces.mjs` must not reference or patch the dependencies removed by the linkedom migration (Refs #1656).

### Why an extension could not handle it

- `scripts/build-binaries.sh`, `scripts/prepare-bun-compile-assets.mjs`, and `scripts/prepare-senpi-bundled-workspaces.mjs` select and stage distribution assets before runtime extension loading.

### Expected merge conflict zones

- Compile and smoke argv in `scripts/build-binaries.sh`; asset staging in `scripts/prepare-bun-compile-assets.mjs`; dependency copying in `scripts/prepare-senpi-bundled-workspaces.mjs`.

## 2026-09-13 - Report entry-graph sizes on success

### What changed

- `scripts/check-entry-graphs.mjs` prints each declared entry's file count on success so a green run still reports the `./harness/session` size.

### Why

- The session budget is a cost contract. A silent pass hid the 132-file AI-barrel regression until the script was run by hand.

### Why an extension could not handle it

- Entry-graph walking is a commit-time source import check. Extensions cannot change which modules the checker walks.

### Expected merge conflict zones

- LOW: the success `console.log` in `scripts/check-entry-graphs.mjs`.

## 2026-09-13 - Share compiled standalone entry graphs

### What changed

- `scripts/build-binaries.sh` adds `--splitting` immediately after `--compile` in both platform branches, retaining minification, names, autoload isolation and all four explicit entries.
- `scripts/build-binaries-flags.test.mjs` checks parsed release/package argv. `scripts/session-worker-compile.test.ts` characterizes split and unsplit relocated production clients with two live workers, shared-memory acknowledgments and native exits.

### Why

- `scripts/build-binaries.sh` previously embedded duplicate copies of the shared session-worker graph. Splitting shares those bytes without changing the runtime worker-entry contract (Refs #1656).

### Why an extension could not handle it

- `scripts/build-binaries.sh` selects embedded entry graphs at compile time, before runtime extensions exist.

### Expected merge conflict zones

- The Windows and non-Windows compile argv in `scripts/build-binaries.sh`.

## 2026-09-13 - Keep jiti out of the native Bun extension graph

### What changed

- `scripts/build-coding-agent-bundle.mjs` removes the obsolete lazy-jiti transform plugin and its external allowlist entry; the loader itself now owns the variable-specifier Node-only import. The Bun runtime-module stub remains unchanged.
- `scripts/compiled-extension-load.test.ts` verifies relocated classic/shared-session extension loading after forced GC, helper reload, host identity, direct/per-cwd cached factory behavior and zero positive-output jiti inputs under the release graph flags. Windows uses legal special-character paths, `windows-*` build targets and `.exe` names through `scripts/compiled-extension-platform.ts`. The child summary reports only observed helper output, not prescribed counter constants.

### Why

- `scripts/build-coding-agent-bundle.mjs` no longer needs to replace a static jiti import. Native compiled extensions use Bun's module loader, while jiti remains an installed Node runtime dependency.

### Why an extension could not handle it

- `scripts/build-coding-agent-bundle.mjs` determines the distribution graph before an extension can run.

### Expected merge conflict zones

- `scripts/build-coding-agent-bundle.mjs`: plugin list and external package allowlist; preserve the separate Bun runtime-module stub.

## 2026-09-13 - Keep Bun provider registration outside Node bundles

### What changed

- `scripts/build-coding-agent-bundle.mjs` resolves literal `bun/runtime-modules` imports to an empty module only in its Node esbuild graph.
- Bundle coverage tests require positive implementation bytes reachable from both compiled entries; relocated binary probes consume terminal assistant errors in classic and shared RPC.

### Why

- esbuild follows literal imports even inside the worker's `isBunBinary` branch and would otherwise inline all three Node-only provider modules and the AWS SDK into its unsplit Node worker.

### Why an extension could not handle it

- `scripts/build-coding-agent-bundle.mjs` establishes distribution bundle membership at build time, before extension execution.

### Expected merge conflict zones

- `scripts/build-coding-agent-bundle.mjs` plugin list and Bun-only import resolver.

## 2026-09-12 - Chord keeps upstream's release identity instead of the fork CalVer

### What changed

- `scripts/registry-packages.mjs`: chord is deliberately absent from the owned-alias map, so the fork does not publish a `@code-yeongyu/senpi-chord` package and chord's declared edges resolve to upstream's published version.
- `scripts/release-packages.mjs`: `packages/chord` is removed from `WORKSPACE_PACKAGES` so the CalVer stamp no longer overwrites chord's version, and a new `BUNDLED_INTERNAL_WORKSPACES` export lists chord as a bundled runtime workspace that is internal to the install-lock but not lockstep-versioned.
- `scripts/generate-coding-agent-install-lock.mjs`: the install-lock classifies `WORKSPACE_PACKAGES` ∪ `BUNDLED_INTERNAL_WORKSPACES` as internal, so chord's closure resolves from the local workspace manifest (its `esbuild@0.28.2` dep) instead of fetching upstream `@earendil-works/chord@0.85.1` metadata (which pins `esbuild@0.28.1`). The lockstep CalVer version check still applies only to `WORKSPACE_PACKAGES`.
- `scripts/install-lock-validation.mjs`: the registry-metadata exemption now covers every internal name (not only the CalVer-locked ones), so a bundled-internal workspace staged with a registry tarball URL and no integrity is accepted.
- `packages/chord/package.json`: version returns to upstream's `0.85.1` (no CalVer stamp).
- `packages/{agent,client,coding-agent,protocol,server}/package.json`: the `@earendil-works/chord` dependency is pinned to the exact upstream `0.85.1` it resolves to.

### Why

- `@code-yeongyu/senpi@2026.9.12-3` could not be installed with bun: chord had been CalVer-stamped, so the packaged manifest and the published `@code-yeongyu/senpi-agent-core` manifest declared `@earendil-works/chord@^2026.9.12-3`, a version no registry package provides (only upstream's 0.85.x exists), and bun resolves those declared edges from the registry (issue #1632). npm's OIDC trusted publishing cannot create the first version of a brand-new package name, so publishing a `@code-yeongyu/senpi-chord` alias is not viable without a manual bootstrap; chord is byte-for-byte upstream apart from packaging metadata, so it keeps upstream's own `0.85.1` identity and its edges pin that exact published version. Keeping chord classified internal for the install-lock (`packages/chord/package.json`, `scripts/generate-coding-agent-install-lock.mjs`, `scripts/install-lock-validation.mjs`) keeps the installer closure resolving the bundled fork copy's `esbuild@0.28.2` rather than dragging upstream chord's `esbuild@0.28.1` into the lock. `scripts/release-packages.mjs` and `scripts/registry-packages.mjs` are where the fork records which workspaces ride the CalVer lockstep and which are published, so both had to drop chord from those roles.

### Why an extension could not handle it

- Version stamping, publish-target selection, registry-alias mapping and install-lock generation all run in the release scripts before publication, outside the runtime extension system: `scripts/registry-packages.mjs`, `scripts/release-packages.mjs`, `scripts/generate-coding-agent-install-lock.mjs` and `scripts/install-lock-validation.mjs` execute in the release pipeline, never inside a running agent session, and the `packages/*/package.json` edges are static manifest data.

### Expected merge conflict zones

- `scripts/registry-packages.mjs` owned-alias map; `scripts/release-packages.mjs` workspace lists; `scripts/generate-coding-agent-install-lock.mjs` internal-name construction; `scripts/install-lock-validation.mjs` exemption predicate; the `@earendil-works/chord` dependency range in `packages/{agent,chord,client,coding-agent,protocol,server}/package.json`.

## 2026-09-12 - Registry planning and concurrent-main release recovery

### What changed

- `scripts/publish.mjs` selects its ordered publish targets from the shared owned-registry mapping and uses `scripts/npm-registry.mjs` for registry lookups. `scripts/calver.mjs` uses the same names and treats first-publish 404 responses as an empty baseline. Private-only server, chord, and sqlite workspaces remain excluded; explicitly rewritten source-private packages retain their fork registry names.
- `scripts/release.mjs` throws command failures to its caller and handles fatal errors at the CLI boundary, allowing `syncRemoteMainBeforePush` to recover from a non-ancestor result instead of exiting before its merge.

### Why

- Release 34688541952 completed its tests but failed when main advanced during preparation: the ancestry probe exited before the existing merge recovery could run. The planner also queried private senpi-server and stale upstream names rather than the fork publish set.

### Why an extension could not handle it

- `scripts/publish.mjs` and `scripts/release.mjs` run before publication, outside the runtime extension system.

### Expected merge conflict zones

- `scripts/publish.mjs` package selection and registry query helper; `scripts/release.mjs` command error handling and CLI entry point.

## 2026-09-12 - Binary build script drops the `--min-release-age=0` native install clause

### What changed

- `scripts/build-binaries.sh`: the `--min-release-age=0` native install step listed in the 2026-08-25 entry below is gone; it guarded the cross-platform `@mariozechner/clipboard` install, which D-E/C25 delete along with `--skip-deps`. Every other fork-owned behavior in that entry (jsdom xhr sync worker embedding, codemode sidecar, PTY prebuilds, TUI native helpers, darwin codesign, host smoke test) still holds for the resolved script.

### Why

- The clipboard package the clause installed no longer exists in the fork; the native clipboard now ships as tui prebuilds.

### Why an extension could not handle it

- Release packaging is build tooling, not runtime.

### Expected merge conflict zones

- The dependency-install section of `scripts/build-binaries.sh`.

## 2026-09-10 - Publish a Bun-compile-safe css-tree

### What changed

- `scripts/prepare-bun-compile-assets.mjs` splits into a module plus CLI entry and exports the single portable inliner `inlineCssTreeCompileData(nodeModulesRoot)` next to `patchJsdomBinaryLookups` and `stageImageGenSkill`; the entry check compares real paths because macOS `TMPDIR` is a symlink.
- `scripts/prepare-senpi-bundled-workspaces.mjs`: `copyPublishDependencies` runs that inliner on the staged `packages/coding-agent/node_modules`, so `publish.mjs` and `local-release.mjs` share one compile-safe staging step and the installed source tree is never rewritten.

### Why

- css-tree resolves `data/patch.json`, the mdn-data dictionaries and its own `package.json` through `createRequire` at module scope, which Bun's compiled filesystem cannot serve, so any binary compiled from the published tarball died on the first webfetch HTML conversion. The inlining previously ran only in `build:binary`, and `publish.mjs` packs with `--ignore-scripts`, so the tarball shipped un-inlined. The jsdom rewrites stay binary-only: their worker path is correct only inside the standalone layout.

### Why an extension could not handle it

- Dependency bytes are fixed at publish time; no runtime extension can rewrite a module whose module-scope require already failed inside the compiled filesystem.

### Expected merge conflict zones

- LOW: `scripts/prepare-bun-compile-assets.mjs` asset lists and the `copyPublishDependencies` tail in `scripts/prepare-senpi-bundled-workspaces.mjs`.

## 2026-09-08 - Package the shared RPC session worker

### What changed

- `scripts/build-binaries.sh` includes the session worker as an explicit Bun compile entrypoint.
- `scripts/build-coding-agent-bundle.mjs` emits the Node session worker beside the lazy runtime chunks.

### Why

- Worker URLs alone are not followed by standalone bundlers. A host that can launch but cannot start its session worker is not a usable shared RPC binary.

### Why an extension could not handle it

- Binary entrypoint discovery and Node bundle layout in `scripts/build-binaries.sh` and `scripts/build-coding-agent-bundle.mjs` are packaging responsibilities before extensions run.

### Expected merge conflict zones

- LOW: `scripts/build-binaries.sh` compile argument lists and `scripts/build-coding-agent-bundle.mjs` lazy worker entrypoints.

## Root workspace fan-out moves into a package-manager-agnostic runner (2026-09-07)

### What changed

- `scripts/package-manager.mjs` (new): npm/bun/pnpm detection (user agent first, then the `npm_execpath` basename, so a pnpm installed under `~/.bun/bin` is pnpm), pnpm-only `npm_config_*` scrubbing, execpath-aware spawning that forwards SIGINT/SIGTERM/SIGHUP to the child and re-raises the signal once the child exits, and `runScriptArguments` (npm and bun take `-- <args>`; pnpm 10 forwards every token after the script name verbatim, separator included).
- `scripts/run-workspaces.mjs` (new): `node scripts/run-workspaces.mjs [--if-present] [--workspace <name|path>]... <script> [-- <args>]` resolves the root `workspaces` field (exact paths and `*` segments), runs `<pm> run <script>` per workspace sequentially in path order with the invoking manager, never re-enters the root, keeps going after a failure, prints a PASS / SKIP / FAIL summary, and exits with the first failing workspace's code (1 for a missing script without `--if-present`, 2 for usage errors).
- `scripts/build-all.mjs`: imports the shared helpers instead of inlining them.
- `scripts/root-workspace-scripts.test.mjs`: the guard forbids any package-manager workspace flag (`--workspaces`, `--workspace`, `--prefix`, `--filter`, `-r`, ...) or `cd` in a root script, quoted lanes included, instead of matching the two known recursion shapes.
- Tests: `scripts/run-workspaces.test.mjs`, `scripts/run-workspaces.signals.test.mjs` (shared fixture in `scripts/run-workspaces.test-support.mjs`), `scripts/package-manager.test.mjs`.

### Why

- The root manifest reached into workspaces in npm's dialect; under bun that worked only through bun's `npm run` rewrite (and `--workspaces` then fanned out in parallel), while `--prefix` / `--workspace=` / `cd` lanes always ran real npm. One runner that uses the invoking manager makes `bun run <script>`, `npm run <script>`, and `pnpm run <script>` behave the same, and a guard that enforces the invariant replaces one that only knew two bad shapes.

### Why an extension could not handle it

- These scripts run underneath the package manager, before any Senpi runtime or extension exists.

### Expected merge conflict zones

- LOW: none of the new files exist upstream; the import block of `scripts/build-all.mjs` on sync.

## Browser-smoke exempts @anthropic-ai/sdk-internal Node builtins (2026-08-26)

### What changed

- `scripts/check-browser-smoke.mjs` gains an esbuild plugin that marks `node:*` specifiers external ONLY when the importer path sits inside `node_modules/@anthropic-ai/sdk/`; senpi-owned browser code keeps failing loudly on Node builtins (mutation-verified).

### Why

- `@anthropic-ai/sdk>=0.93.0` (forced by the claude-agent-sdk peer floor) ships a credentials subsystem behind runtime-guarded dynamic `import('node:fs')` calls that never execute in browsers, but esbuild's browser platform hard-errors on the unresolvable specifiers.

### Why this lives in the fork

- The browser-smoke guardrail is a fork-only check with no upstream counterpart.

### Expected merge conflict zones

- LOW: `scripts/check-browser-smoke.mjs` plugin block during guardrail changes.

## Binary build script re-diverges from upstream dcd4619 (2026-08-25)

### What changed

- `scripts/build-binaries.sh` keeps the fork release build: trusted native-dep rebuilds
  (`npm rebuild canvas`), `prepare-bun-compile-assets.mjs`, minified `--keep-names` bun compiles with
  the jsdom xhr sync worker embedded, `--min-release-age=0` native installs, and darwin codesign
  stripping.

### Why

These are fork-owned product surfaces (senpi branding, provider wire behavior, fork runtime features) that upstream does not carry; the sync must re-assert them on top of upstream's tree.

### Why this lives in the fork

The divergence lives in core wiring, package identity, or build plumbing that executes before any extension loads, so no extension hook can express it.

### Expected merge conflict zones

- The per-platform `bun build --compile` invocation lines in `scripts/build-binaries.sh`.

## Install-script allowlist follows the @google/genai bump (2026-08-20)

### What changed

- `scripts/generate-coding-agent-shrinkwrap.mjs` and `scripts/generate-coding-agent-install-lock.mjs`: the allowed-install-script entry moved from `@google/genai@2.13.0` to `@google/genai@2.18.0`. The `protobufjs@7.6.5` entry is unchanged because the protobufjs major was not taken.

### Why

- Both generators refuse to emit a lock that contains an unreviewed lifecycle script, and the allowlist is keyed by exact `name@version`. Bumping `@google/genai` without moving the allowlist string would fail generation even though the package's `preinstall` is still the same no-op that was reviewed.

### Why an extension could not handle it

- These generators run as repository tooling to produce committed lock artifacts before anything is published or installed, so no extension participates in their execution.

### Expected merge conflict zones

- LOW: the `allowedInstallScriptPackages` map in each generator, which only changes when a lifecycle-script dependency is bumped.

## Reviewer-cited tracker parser, collector, and CI hardening (2026-08-17)

### What changed

- `scripts/changes-md-policy.mjs` now parses date-first `## YYYY-MM-DD` headings as well as `## Title (YYYY-MM-DD)`, maps established Why / extension-why / conflict heading dialects onto the four canonical sections, excludes every `*.generated.ts` (and `.mts`/`.cts`/`.js`) catalog-style source from production and CHANGELOG runtime classification, and exports `restrictTrackerEntriesToAddedLines` so a PR only gets credit for bullets it actually added.
- Split git/filesystem collectors into `scripts/changes-md-git.mjs`. `listTrackerFiles` skips symlink `changes.md` files. `validateGitRevision` rejects option-like or metacharacter-bearing `--base` values before they reach git.
- `scripts/check-pr-changelog.mjs` uses the added-line restrictor instead of the stale `entryTouchesDiff` path-substring bypass, exports `parseArgs` so labels can come from `CHANGELOG_GATE_LABELS` / `CHANGELOG_GATE_BASE`, and validates `--base` through `validateGitRevision`.
- `.github/workflows/changelog-gate.yml` passes base SHA and labels through those env vars instead of interpolating label names into the shell command.
- Added `scripts/changes-md-reviewer-fixes.test.mjs` for the date-first, dialect, generated, symlink, added-line, revision, and env-label contracts.

### Why

- Review of the first implementation found that date-first trackers and established heading aliases were treated as uncovered, stale full-file entries could satisfy a PR, symlink trackers and `*.generated.ts` files were misclassified, and workflow label interpolation plus unvalidated `--base` were injection surfaces.

### Why an extension could not handle it

- These are repository CI and audit-script contracts. They run in the changelog-gate workflow and local Node CLIs before any Senpi runtime or extension loader exists.

### Expected merge conflict zones

- LOW: heading-split regex and `SECTION_ALIASES` in `scripts/changes-md-policy.mjs`.
- LOW: `parseArgs` / added-line collection in `scripts/check-pr-changelog.mjs`.
- NONE: `scripts/changes-md-git.mjs` and `scripts/changes-md-reviewer-fixes.test.mjs` are fork-owned additions.


## Repository-wide changes.md audit backfill for validation and transcript tooling (2026-08-17)

### What changed

- Backfill from the repository-wide changes.md audit (pin 914cf147, tag v0.84.2): records the fork deltas on upstream-owned utility scripts. The binary, release, pinning, and publish pipeline deltas remain recorded in the entries below.
- `scripts/check-pinned-deps.mjs`: `isInternalWorkspaceDependency()` now also recognizes `@code-yeongyu/*` names, so fork-scoped workspace and alias dependencies are exempt from the exact-version pinning rule exactly like `@earendil-works/pi-*`.
- `scripts/check-ts-relative-imports.mjs`: imports the TypeScript API from `@typescript/typescript6` because TypeScript 7 removed the classic programmatic JS API, and skips the generated `evidence/` and `local-ignore/` QA trees when collecting TypeScript files.
- `scripts/session-transcripts.ts`: the shebang is now `npx tsx` so the TypeScript source runs directly, and the `--analyze` subagent mode was removed with the delegated execution runtime - the pi JSON-event spawn machinery, readline parsing, truncation helpers, and the AGENTS.md pattern-mining prompt are gone; only cwd-scoped transcript extraction and context-sized splitting remain.
- `scripts/tool-stats.ts`: hardened tool-call accounting with an `isRecord` guard for bash arguments and destructured `id`/`name` string checks instead of `"name" in block` probes, keeping the script type-safe under the typed Message shape without `any`.

### Why

- Fork-scoped package identities, the TypeScript 7 toolchain split, the removal of the delegated execution runtime, and the typed message shape each changed an assumption these utility scripts were written against; an untracked divergence would hide the exact reason the fork cannot take upstream's version verbatim on the next sync.

### Why an extension could not handle it

- These are repository validation and analysis scripts executed outside any Senpi runtime or extension loader.

### Expected merge conflict zones

- LOW: the internal-name predicate in `scripts/check-pinned-deps.mjs`, the import and ignore list in `scripts/check-ts-relative-imports.mjs`, the shebang and mode surface of `scripts/session-transcripts.ts`, and the narrowing guards in `scripts/tool-stats.ts`.

## Changes.md tracker policy enforced by the changelog gate and a repository audit (2026-08-17)

### What changed

- `scripts/check-pr-changelog.mjs` (modified upstream file) now audits changes.md tracker coverage in addition to the release `CHANGELOG.md` requirement: every upstream-owned production change in a PR must be covered by an entry with all four canonical sections in its exact nearest `changes.md` tracker. The `no-changelog` label still bypasses only the `CHANGELOG.md` requirement, never the tracker policy.
- Added `scripts/changes-md-policy.mjs`, the shared policy module: production-path classification (docs, tests, fixtures, examples, generated catalogs, lockfiles, trackers, and `.github/upstream.json` are excluded), exact nearest-ancestor tracker resolution, canonical-section coverage checks, rename/delete auditing rules, and fail-closed upstream-pin validation plus the git/filesystem collectors both tools share.
- Added `scripts/audit-changes-md.mjs`, a repository-wide audit CLI (`--upstream <path>`, `--format json|markdown`, `--help`) that compares HEAD against the pinned upstream SHA, exempts fork-only paths absent from the pin tree, and reports covered/uncovered paths with their nearest tracker and a reason, exiting 1 when anything is uncovered.
- The PR CLI now parses rename-aware `git diff --name-status -M base...HEAD`, reads `.github/upstream.json`, verifies the pinned commit exists, distinguishes fork-only from upstream-owned paths via the pin tree, and audits only integration repairs (`divergentFiles`) on pin-changing syncs. `--help` was added to both CLIs.
- Added failing-first suites `scripts/check-pr-changes-md.test.mjs` and `scripts/audit-changes-md.test.mjs` that pin the seam contract (`trackerPolicy` input, ordered `uncovered` output).

### Why

- AGENTS.md already required every upstream-owned production edit to update the nearest `changes.md` in the same increment, but nothing verified it, so stale entries accumulated silently and misled the next upstream sync.
- The existing gate only checked for any `CHANGELOG.md` edit, which a package-unrelated changelog could satisfy; coverage must be exact-nearest-tracker and must name the audited path.

### Why an extension could not handle it

- The rule is repository and CI policy: it must run in the changelog-gate workflow and in local audit tooling before any Senpi runtime or extension loader exists, so only repository scripts under `scripts/` can enforce it.

### Expected merge conflict zones

- LOW: `scripts/check-pr-changelog.mjs` `checkPrChangelog` verdict wiring and CLI argument parsing; upstream may add gate flags.
- LOW: `scripts/changes-md-policy.mjs` classifier patterns and canonical-section aliases; upstream has no equivalent file.
- NONE: `scripts/audit-changes-md.mjs` and both test files are fork-owned additions.

## Require provenance-backed npm release publication (2026-08-13)

### What changed

- Release publication now refuses to build an npm publish command outside
  GitHub Actions.
- All seven registry package source manifests are private; the canonical
  publisher creates temporary public manifests only inside its validated
  release flow.
- Lockstep validation and release-announcement enumeration now use one explicit
  source-to-registry package map instead of inferring publication from
  `private`.
- Root `publish` and `publish:dry` scripts now route through the guarded
  publisher instead of calling npm workspaces directly.
- The trusted workflow continues to publish every package with
  `--provenance`; dry-run validation remains available locally because it
  exits before publication.
- Added regression coverage for both the rejected local release path and the
  attested GitHub Actions path.

### Why

- The first telemetry package creation required a one-time local recovery, and
  the remaining release packages were then published without npm provenance
  because the local command silently omitted `--provenance`.
- The root workspace publish command was a second bypass because forwarded npm
  arguments could override its literal provenance flag.
- The coding-agent and codemode source packages were also directly publishable
  through native npm workspace/package commands, bypassing both the provenance
  guard and canonical bundle validation.
- npm package versions are immutable, so the safe invariant is to reject future
  local release publication and require the trusted OIDC workflow.

### Why an extension could not handle it

- npm publication runs in repository release tooling before the Senpi runtime
  or extension loader exists.

### Expected merge conflict zones

- LOW: source package privacy, registry alias enumeration, root publish scripts,
  `buildPublishArgs` in `publish-command.mjs`, and their focused tests.

## Parse npm pack JSON after warning output (2026-08-13)

### What changed

- Added a parser that scans `npm pack --json` output for the final valid JSON
  array instead of parsing the entire stdout stream directly, including when npm
  emits warnings after the JSON payload.
- Added regression coverage using the workspace/config warnings emitted during
  the failed first Senpi telemetry publication.
- Publish staging now materializes any missing optional runtime package directly
  from the exact tarball URL and integrity recorded in the root lock before
  preparing the bundled Senpi package.
- Final tarball validation now requires the publish manifest's actual
  `bundleDependencies`, excluding platform-constrained optional packages that
  intentionally remain registry-resolved on the installing machine.
- Portable hoisted transitive packages are promoted to exact temporary
  dependencies in the staged publish manifest so npm includes every declared
  bundle member in the final Senpi tarball.

### Why

- npm can print warnings before its JSON payload. The publish workflow prepared
  the package successfully but failed before `npm publish` because the warning
  prefix made raw `JSON.parse` reject the output.
- Cross-platform native packages are intentionally present in the lock but npm
  installs only the current host variant. Senpi bundles those platform binaries,
  so publish staging must reify the missing locked variants without changing
  manifests or lockfiles.

### Why an extension could not handle it

- Package packing and npm publication run in release tooling before any Senpi
  runtime or extension is loaded.

### Expected merge conflict zones

- LOW: `validatePack` in `publish.mjs` and `parseNpmPackJson` in `npm-pack-json.mjs`.

## Merge concurrent main updates before release push (2026-08-13)

### What changed

- Release preparation now fetches `origin/main` after creating the verified
  release tag and next-cycle commit.
- If remote main advanced during the long release test transaction, the release
  branch creates a normal merge commit before pushing `main`.
- Added focused tests for advanced, already-contained, and dry-run paths.

### Why

- The release workflow can run for several minutes while other verified PRs
  merge. A non-fast-forward main push previously failed after all release build
  and test work had completed.
- The release tag remains anchored to the already verified release commit;
  only the post-release next-cycle branch absorbs concurrent main history.

### Why an extension could not handle it

- Git synchronization and tag/branch publication happen before any Senpi
  runtime or extension is loaded.

### Expected merge conflict zones

- MEDIUM: the final tag/next-cycle/push sequence in `release.mjs`.

## Lock every Rolldown platform binding (2026-08-13)

### What changed

- Added a root-lock regression that requires every native optional declared by
  Rolldown to carry its exact version, registry URL, integrity hash, and
  `optional` marker.
- Recorded the cross-platform lock restoration merged in PR #849.

### Why

- The upstream sync left only the host Darwin ARM64 binding in
  `package-lock.json`. Linux and Windows Vitest processes failed at startup
  before executing tests because their Rolldown native package was absent.

### Why an extension could not handle it

- Vitest loads Rolldown before tests or the Senpi runtime can start.

### Expected merge conflict zones

- MEDIUM: root `package-lock.json` optional dependency entries.

## Reconcile native optionals after release lock refresh (2026-08-13)

### What changed

- Release preparation now runs a no-script install immediately after the
  package-lock-only refresh.
- Added a release-artifact regression covering both executed and dry-run command
  sequences.

### Why

- npm refreshes optional dependencies for the current host in the lock, but a
  package-lock-only operation does not update `node_modules`. Linux release
  tests could therefore retain the old dependency tree and miss Rolldown's
  `@rolldown/binding-linux-x64-gnu` native package.
- Reconciliation is no-script and network-auditing disabled; it only makes the
  installed tree match the freshly generated host lock before clean/build/test.

### Why an extension could not handle it

- Native package installation and release lock refresh happen before the Senpi
  runtime or extension loader exists.

### Expected merge conflict zones

- LOW: `runPackageLockRefresh` in `release-artifacts.mjs`.

## Build telemetry before its consumers (2026-08-13)

### What changed

- Moved AI into the build phase after telemetry, and agent into the following
  phase after AI.
- Strengthened the build-order regression so direct workspace dependencies must
  be in strictly later phases instead of merely the same phase.
- Kept the flattened phase-order expectation synchronized with the executable
  phase list so the serial release test gate verifies the new order.

### Why

- Release preparation runs `npm run clean` before its second workspace build.
  With telemetry and AI in the same parallel phase, AI could resolve telemetry
  before `dist/index.d.ts` existed and fail deterministically on a clean runner.

### Why an extension could not handle it

- Workspace compilation order is release/build tooling that runs before the
  Senpi runtime or extension loader exists.

### Expected merge conflict zones

- LOW: `BUILD_PHASES` and its dependency-order assertions.

## Install the compiler used by workspace builds (2026-08-13)

### What changed

- Pointed the root `@typescript/native` alias at
  `@typescript/native-preview`, the package that actually provides the `tsgo`
  binary invoked by workspace build scripts.
- Added a dependency-contract test covering the manifest alias, lockfile
  package identity, pinned native compiler version, and installed `tsgo` bin.

### Why

- Clean release runners do not have a globally installed `tsgo`; telemetry must
  build before coding-agent can consume its generated declarations.

### Why an extension could not handle it

- Compiler installation and workspace build ordering happen before any Senpi
  runtime or extension is loaded.

### Expected merge conflict zones

- LOW: root development dependencies in `package.json` and `package-lock.json`.

## Registry-complete locks and owned telemetry publishing (2026-08-13)

### What changed

- Root-lock refresh now hydrates exact npm tarball URLs and integrity hashes before generating the coding-agent
  publish and installer locks; all external registry entries are validated for complete provenance.
- Publish-lock dependency traversal resolves from each source workspace and rebases nested packages into the
  staged bundle tree, so clean non-hoisted npm locks remain deterministic.
- Cross-platform optional packages absent from the host lock are resolved from exact registry versions for both
  publish and installer locks.
- Telemetry joined the fork-owned CalVer alias, release, and bundled-workspace sets as
  `@code-yeongyu/senpi-telemetry`; pack tests require its real package and runtime entrypoint.
- The SQLite backend remains private and independently versioned, with test-only local workspace dependencies so
  root installs never fetch upstream AI or agent artifacts.

### Why

- The upstream merge produced topology-valid but provenance-incomplete locks, which could not prove what npm
  tarballs a release would install and omitted non-host native optionals.
- Telemetry is imported at runtime by AI and agent packages. Leaving it outside the owned alias set split
  standalone installs from the bundled CLI and could copy a dangling workspace symlink into the publish tree.
- SQLite is not reachable from the shipped coding-agent graph, so publishing or lockstep-versioning it would add
  release surface without a consumer.

### Why an extension could not handle it

- Dependency locks, package aliases, workspace staging, and npm tarball composition are release-time behavior
  executed before the coding-agent runtime or extension loader exists.

### Expected merge conflict zones

- HIGH: `generate-coding-agent-shrinkwrap.mjs`, `generate-coding-agent-install-lock.mjs`, and
  `install-lock-validation.mjs` around source-path resolution and registry metadata validation.
- HIGH: `prepare-senpi-publish-manifest.mjs`, `prepare-senpi-bundled-workspaces.mjs`, and `publish.mjs` around
  owned aliases and bundled workspace inventories.
- MEDIUM: `release-packages.mjs`, `sync-versions.js`, and workspace package manifests around telemetry/SQLite
  version policy.

## Durable upstream merge guidance (2026-08-13)

### What changed

- Replaced stale references to a nonexistent upstream-merge workflow with the actual worktree-based two-parent
  merge process and `.github/upstream.json` baseline.
- Documented that released CalVer changelog sections are immutable, `[Unreleased]` must remain singular, upstream
  SemVer headings must be translated rather than copied, and generated lock provenance must be deterministic.

### Why

- Incorrect rebase/workflow guidance would erase upstream ancestry or send maintainers to automation that does
  not exist. The missing changelog and lock rules allowed this merge's two release-integrity regressions.

### Why an extension could not handle it

- These are repository maintenance and release invariants outside runtime behavior.

### Expected merge conflict zones

- LOW: `README.md` and `CONTRIBUTING.md` fork-sync wording.
- MEDIUM: `.github/agent/merge-driver.md` general conflict-resolution rules.

## Fork release and publish pipeline (2026-08-13)

### What changed

- Preserved CalVer release orchestration, nine-package lockstep versioning, and
  fork-scoped publish manifest rewriting.
- Installer-lock generation derives bundled internal workspaces from the
  release-managed package list, so telemetry follows the fork's CalVer alias
  policy while independently versioned sqlite remains registry-backed.
- Combined upstream native dependency isolation, baseline binary targets, and
  Bun bunfig-autoload protection with Senpi's binary assets and codesigning.
- Preserved local-release and publish behavior for fork package identities while
  adopting the session-backend directory rename and telemetry build order.

### Why

- Senpi publishes a different package set, version scheme, standalone binary,
  and bundled extension graph from upstream.
- Upstream build fixes remain necessary for deterministic cross-platform
  artifacts.

### Why an extension could not handle it

- Release, packaging, lock generation, and binary compilation happen outside
  the runtime extension system.

### Expected merge conflict zones

- HIGH: `release.mjs` and `release-packages.mjs`, around CalVer stamping and
  release-managed workspace lists.
- HIGH: `publish.mjs`, around manifest rewriting, source-only packages, and
  bundled workspace dependencies.
- MEDIUM: `local-release.mjs`, around package order and private package policy.
- HIGH: `build-binaries.sh`, around native dependency installation, Bun compile
  flags, embedded assets, target selection, and Darwin codesigning.
# Claude Agent SDK native platform lock coverage

## What changed

- Added `generate-claude-agent-sdk-platform-lock.mjs` to materialize every native optional package declared by
  the locked `@anthropic-ai/claude-agent-sdk` version into the root `package-lock.json`.
- Added a platform-matrix regression that derives the required package names and exact versions from the SDK's
  own lock entry instead of maintaining a second hard-coded list.
- Wired the generator's offline `--check` mode into the root static-validation command.

## Why

- CI installs dependencies on each runner platform with lifecycle scripts disabled. The root lock contained only
  the locally generated Darwin ARM64 SDK package, so Linux and Windows runners omitted the SDK's native Claude
  executable and six OAuth suites bypassed their injected query boundary with `Native CLI binary ... not found`.
- Keeping every SDK-declared optional in the lock lets npm select the matching binary on each runner without
  enabling arbitrary dependency lifecycle scripts.

## Why not an extension

- Dependency resolution happens before Senpi or any extension can start. Only the repository lock generator and
  CI validation can guarantee that npm has the platform package available during installation.

## Expected conflict zones

- `package-lock.json` entries for `@anthropic-ai/claude-agent-sdk-*`.
- Root `package.json` static-check scripts.
- Release/dependency lock tests under `scripts/`.

## Independent workspace dependency synchronization (2026-08-19)

### What changed

- `scripts/sync-versions.js` now visits independently versioned private workspaces when it
  synchronizes dependencies, while still excluding their own package versions from the Senpi
  CalVer lockstep invariant.
- `scripts/sync-versions.test.mjs` covers the SQLite backend retaining version `0.83.0` while
  its `pi-agent-core` and `pi-ai` dependency ranges advance to the current lockstep version.

### Why

- The nested SQLite backend ships imports from the lockstep agent and AI packages. Keeping its
  own upstream version independent must not leave those runtime dependency ranges stale during
  a Senpi release.

### Why an extension could not handle it

- Version synchronization mutates package manifests before build, commit, tag, and publication.
  Extensions run only after installation and cannot participate in release-time manifest
  generation.

### Expected conflict zones

- Future changes to the independent-package allowlist in `scripts/sync-versions.js`.
- Upstream changes that add more independently versioned workspaces with lockstep runtime
  dependencies.


## Upstream sync (upstream/main@71dca871) integration repairs (2026-09-12)

### What changed

- `scripts/build-coding-agent-bundle.mjs`: the fork bundle inputs add `dist/client/index.js` and the RPC `session-worker` entry to upstream's esbuild configuration.
- `scripts/check-pinned-deps.mjs`: internal-package detection also matches the `@code-yeongyu/` scope so fork workspaces are checked as lockstep packages.
- `scripts/generate-coding-agent-install-lock.mjs`: generates `@code-yeongyu/senpi-install`, derives lockstep internal names from `WORKSPACE_PACKAGES` (incl. chord), uses the shared `install-lock-validation.mjs`, `install-lock-utils.mjs` and `publish-lock-optional-registry.mjs` helpers instead of upstream's in-file copies.
- `scripts/generate-coding-agent-shrinkwrap.mjs`: writes `packages/coding-agent/publish-deps.lock.json` (never `npm-shrinkwrap.json`, which npm would force-pack and break bundled installs), treats `@earendil-works/chord`, `@earendil-works/pi-*` and `@code-yeongyu/senpi-codemode` as internal, and resolves optional registry packages.
- `scripts/local-release.mjs`: fork local release flow (`senpi` CLI shim, `prepareSenpiBundledWorkspaces` staging, `local-release-runner.mjs` helpers, npm 11.6+ pack output handling) in place of upstream's `coding-agent-consumer.mjs` driven flow.
- `scripts/release-packages.mjs`: exports `WORKSPACE_PACKAGES` (with `packages/chord` in the CalVer lockstep), `applyWorkspaceVersions` and `runSyncVersions`, and resolves registry packages through `registry-packages.mjs`.

### Why

- The fork releases a self-contained `senpi` tarball with bundled workspaces under CalVer, so lock generation, pin checking, bundling and local release must know the fork scopes, the chord workspace and the no-shrinkwrap contract.

### Why an extension could not handle it

- Release and lock tooling runs outside the product process.

### Expected merge conflict zones

- HIGH: `scripts/generate-coding-agent-install-lock.mjs` and `scripts/generate-coding-agent-shrinkwrap.mjs` whenever upstream changes lock generation; `scripts/local-release.mjs` flow.
- MEDIUM: `scripts/release-packages.mjs` workspace list.
- LOW: `scripts/check-pinned-deps.mjs` internal-name predicate; `scripts/build-coding-agent-bundle.mjs` entry list.

## 2026-09-12 - Sync CI repair: upstream release tooling against the fork manifest and typescript-Go layouts

### What changed

- `scripts/release-packages.mjs`: `getRuntimeDepsCheckPackages()` (new) returns the public-by-flag workspaces union the fork registry sources; `getPublicWorkspacePackages()` keeps its 7-package registry contract for publishing.
- `scripts/check-runtime-deps.mjs`: the classic TypeScript API is imported from `@typescript/typescript6` (root `typescript` is typescript-Go 7.0.2 with no classic entry), config reads fall back to plain fs, and a file excluded from a package build is only a violation when a runtime import edge from a build root reaches it (the fork's generated app-server protocol tree is excluded on purpose and is no longer flagged).
- `scripts/local-release.mjs` / `scripts/local-release.test.mjs`: the pty build/pack step resolves the fork's pi-pty packaging (native/index.js + platform prebuild), and the release-package list materializes the chord workspace; fixture arithmetic carries a provenance comment.

### Why

- Upstream's new release tooling assumed upstream's manifest layout (all pi-* public, registry-resolvable sources); the fork keeps pi-* private in source, publishes under @code-yeongyu, excludes generated trees from the build, and installs typescript-Go — so the tooling crashed or misflagged instead of checking.

### Why an extension could not handle it

- Manifest/private/publish naming and the toolchain layout are repo-wide invariants, not runtime behavior.

### Expected merge conflict zones

- LOW: the public-package lists and the classic-API import in these three scripts; upstream edits them only for new release tooling.

## fix(rpc): a bundled build can start its daemon again

### Why

A published install could not start a host at all. `senpi host ensure` answered
`RPC socket host exited with code 0 before answering get_protocol_info`, and the
daemon's stderr log was empty because it is truncated on each generation start.

### What

- `packages/coding-agent/src/modes/rpc/host-launch.ts`: bundled builds re-enter the CLI
  through `--internal-rpc-host-supervisor` instead of spawning the neighbour named
  host-lifecycle, which is an emitted chunk in that layout and returns without listening.
- `packages/coding-agent/src/modes/rpc/host-lifecycle.ts`: `resolveCliMainPath()` takes the
  entry from the package's declared `bin` rather than counting `..`, which reaches the
  package root once this module is bundled.
- `packages/coding-agent/test/rpc-host-ensure.test.ts`: regression covering the bundled
  layout; the pinned unbundled contract is unchanged.

### Verification

Unbundled 36/36. Bundled: ensure -> `start` (socket present), ensure -> `reuse` (same
pid), stop -> `stopped` (socket removed).

## fix(bundle): file-attribute imports resolve to absolute paths (senpi#2028)

### What changed

- `scripts/bundle-file-attribute-plugin.mjs` (new, moved out of `scripts/build-coding-agent-bundle.mjs`): each `import(..., { with: { type: "file" } })` becomes a wrapper module that imports the esbuild-emitted asset path and exports `fileURLToPath(new URL(emittedPath, import.meta.url))`.
- `scripts/bundle-file-attribute-plugin.test.mjs`: builds a fixture in both release layouts (split main bundle, unsplit sibling build) and runs it on Node and Bun from an unrelated cwd.
- `scripts/node-bundle-smoke.test.ts`: the bundled CLI lists the `gpt-image-gen` skill with an existing path and prints no missing-skill notice, and the bundle keeps exactly the two `claudeCodeVersion="X.Y.Z"` declarations (the `anthropic-messages-*` chunk and `session-worker.js`) that a downstream installer rewrites in place.

### Why

- esbuild's `file` loader inlines a path relative to the output file that contains it (`"../SKILL-<hash>.md"`), while Bun's native import returns an absolute path. Consumers `existsSync` the value, which resolved against `process.cwd()`, so every published install printed `[imagegen] bundled skill not found` and dropped the skill.

### Why an extension could not handle it

- Release bundling is build tooling, not runtime behavior.

### Expected merge conflict zones

- NONE: fork-only scripts.

## 2026-10-02 - Fork budget for the lightweight models entry (upstream v1.0.0 sync)

### What changed

- `scripts/check-entry-graphs.mjs`: the upstream `packages/ai` `./models` entry budget is kept with its forbid list, and its `maxFiles` is set to 21 instead of upstream's 15.

### Why

The fork's `packages/ai/src/models.ts` also carries credential-pool slots, the models store, the catalog max lookup and credential refresh, so the entry reaches 21 files. The forbid list still holds (no providers, generated catalog, index, validation or TypeBox helpers) and the lightweight entry still runs a faux completion without TypeBox, catalogs or SDKs. The budget stops further growth.

### Why an extension could not handle it

The entry-graph budgets are a repository check script, not runtime behaviour.

### Expected merge conflict zones

The `BUDGETS["packages/ai"]["./models"]` object when upstream retunes its budget.

## 2026-10-02 - Fork browser smoke entry kept; codemode binary smoke not taken (upstream v1.0.0 sync)

### What changed

- `scripts/browser-smoke-entry.ts`
- `scripts/smoke-test-codemode-binary.mjs`

`browser-smoke-entry.ts` stays as in the fork (upstream added durable entries to it). `smoke-test-codemode-binary.mjs` smoke-tests upstream's codemode package, which the fork excludes, and is not added.

### Why

The fork's browser smoke covers the fork's packages; upstream's codemode package is replaced by the fork's own eval extension.

### Why an extension could not handle it

These are repository check scripts, not runtime behaviour.

### Expected merge conflict zones

Upstream edits to the browser smoke entry list; keep the fork's entries.

## 2026-10-02 - Adopted upstream binary build script (upstream v1.0.0 sync)

### What changed

- `scripts/build-binaries.sh`

The upstream build script change is kept.

### Why

Repository build tooling from upstream; the fork does not modify it.

### Why an extension could not handle it

Build tooling is not an extension surface.

### Expected merge conflict zones

Upstream edits to scripts/build-binaries.sh at the next sync.

## 2026-10-11 - Changelog gate reports every violation (senpi#3055, senpi#3123)

### What changed

- `scripts/check-pr-changelog.mjs`: collect every changed released section across all changed changelogs, every tracker removal, and every Unreleased-removal violation. Return a `violations` array and retain the string `reason`, joined with "; ". The CLI preserves its first failure line and prints each violation on its own line before the existing remediation.
- `scripts/check-pr-changelog.test.mjs`: extend the #2609 CLI fixture with a simultaneous released-section edit and tracker removal, and verify aggregation across sections and files plus the returned reason contract.

### Why

- `scripts/check-pr-changelog.mjs`: #3055 both misplaced a changelog bullet in a released section and removed existing tracker lines. The first-only violation chain masked the tracker removal until the released-section problem was fixed, requiring another push. Reporting all existing checks changes no policy; per-PR fragments remain the longer-term work in #3123.

### Why an extension could not handle it

- `scripts/check-pr-changelog.mjs`: the PR gate runs as repository tooling, before runtime extensions load.

### Expected merge conflict zones

- `scripts/check-pr-changelog.mjs`: released-section detection, `checkPrChangelog` aggregation, and CLI failure output.
- `scripts/check-pr-changelog.test.mjs`: the #2609 CLI fixture and aggregation assertions.
