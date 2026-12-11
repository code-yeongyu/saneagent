## 2026-12-11 - The config-dir guard tests run on the Windows and macOS runners (senpi#8526)

### What changed

- `.github/workflows/ci.yml`: `Windows combined` and `macOS combined` each run a `Test-run config-dir guard tests` step (`6246-project-settings-real-home.test.ts`, `4753-agent-directory-command.test.ts`). Each job cap grows by its step's cap (28 to 30, 104 to 109).

### Why

- The guard's case-variant and directory-link cases run only on a case-insensitive file system, and neither platform job ran those two files, so they never ran in CI.

### Why an extension could not handle it

- CI job layout is repository configuration.

### Expected merge conflict zones

- MEDIUM: the `.github/workflows/ci.yml` job graph whenever upstream restructures its CI.

## 2026-12-11 - Knip export coverage finds the merge base on a dispatch of a branch (senpi#8505)

### What changed

- `.github/workflows/ci.yml`: outside a pull request, the `Knip export coverage` step of the `check` job (`Static checks`) also fetches the checked-out commit at each depth of its fetch loop, and after depth 4096 it fetches with `--unshallow`. Pull request runs and pushes to `main` resolve their merge base as before. `scripts/ci-knip-coverage-fetch.test.mjs` runs the step's own fetch shell against a local repository for a dispatch of a branch forked 4200 generations back, a pull request, and a push to `main`.

### Why

- On a `workflow_dispatch` of a branch the loop deepened only `origin/main`, so HEAD stayed the single grafted commit of the shallow checkout and `git merge-base` never resolved. Every dispatched full CI run of a branch failed `Static checks`.

### Why an extension could not handle it

- CI workflow steps are repository infrastructure, not runtime behavior an extension can reach.

### Expected merge conflict zones

- LOW: the `Knip export coverage` step and its comment in `ci.yml`.

## 2026-12-10 - The release binary build runs on InstaBox CI (senpi#8490)

### What changed

- `.github/workflows/build-binaries.yml`: the `build` job runs on `instabox-large` (a fresh 8 vCPU / 16 GiB machine per job, deleted after it) instead of `ubuntu-latest`. The npm publish (`publish-npm.yml`), the native prebuilds and the smoke tests stay on GitHub's runners.

### Why

- A release's build waited in the account's shared hosted-runner pool behind PR CI (senpi#8489). Blacksmith serves GitHub organisations only, so it can't run this repository; InstaBox is allowed for this public repository's publish runs, and this workflow starts only from a tag push or a dispatch.

### Why an extension could not handle it

- Runner placement is a workflow setting; no extension point reaches GitHub Actions.

### Expected merge conflict zones

- LOW: the `build` job header of `.github/workflows/build-binaries.yml` (its `runs-on` line and the comment above it).

## 2026-12-09 - A failed coding-agent test shard uploads the scratch dirs its tests kept (senpi#8454)

### What changed

- `.github/workflows/ci.yml`: the coding-agent test shard jobs gain an `Upload kept test scratch` step that runs only on failure. It uploads `packages/coding-agent/test-artifacts/` with `actions/upload-artifact` (pinned to v7.0.1) as `coding-agent-test-artifacts-<shard>-attempt-<n>`, kept for 14 days; a shard whose failing tests kept nothing uploads nothing (`if-no-files-found: ignore`).

### Why

- The 8345 takeover regression flaked on CI (#8453), and its evidence was lost because the test deleted its scratch dir on the way out. The test now keeps that dir under `test-artifacts/` when it fails, and this step uploads it, so the next occurrence leaves the host logs and session files needed to turn the flake into a deterministic RED.

### Why an extension could not handle it

- CI workflow steps are repository infrastructure, not runtime behavior an extension can reach.

### Expected merge conflict zones

- LOW: the steps after the coverage upload in the coding-agent test shard job of `ci.yml`.

## 2026-12-08 - A dispatch rebuilds a pull request's darwin-arm64 PTY prebuild on hosted macOS (senpi#8418)

### What changed

- `.github/workflows/pty-prebuild-refresh.yml`: new `workflow_dispatch` workflow. Given an open pull request from this repository, a `macos-latest` job rebuilds `packages/pty/native/prebuilds/darwin-arm64/senpi_pty.darwin-arm64.node` from its head with `packages/pty/native/check-prebuild-fresh.mjs --update`. The job then rebuilds and byte-compares it, checks that it is a Mach-O arm64 binary, probes it and uploads it. A second job, which runs none of the pull request's code, commits it to the pull request's branch without force, naming the run.
- `scripts/pty-prebuild-place.sh` (with `scripts/pty-prebuild-place.test.mjs`): the second job's placement and commit, run from the workflow's own commit rather than the pull request's tree. The pull request controls both the checkout and the artifact, so the script accepts only a Mach-O 64-bit arm64 dylib of plausible size matching the build's sha256. It refuses a destination with a symlink, `..` or `.git` component anywhere in its path, or a non-regular tree entry, and writes through a temp file and rename(2). It compares and commits through the object database with no system or global git config, fsmonitor off and hooks at `/dev/null`, and refuses if `.git/config` changed since checkout. The push token lives only in a push-only step that re-checks that digest, computed inline so the step executes no file an artifact could overwrite (review on #8418: a tracked symlink to `.git/config` let a crafted artifact set `core.fsmonitor` and run PR code beside the token).

### Why

- A Rust change under `crates/senpi-pty` needs the checked-in darwin-arm64 prebuild rebuilt on a real Mac (#8417, the re-land of #5521; #8231 reverted #5521 partly because that prebuild was stale). A Linux cross build cannot reproduce the bytes, and a hand-built binary has no provenance.

### Why an extension could not handle it

- CI workflow configuration is repository tooling.

### Expected merge conflict zones

- None: a new file.

## 2026-12-08 - Knip export coverage holds a PR to its merge base, not main's tip (senpi#8360)

### What changed

- `.github/workflows/ci.yml`: the `Knip export coverage` step of the `check` job (`Static checks`) fetches the base branch and, for a pull request, the PR head at depths 1, 64, 256, 1024 and 4096 until `git merge-base` of the two resolves. A plain `--depth` replaces the `--shallow-exclude` fetch and its bounded-depth fallback (senpi#4714). `scripts/check-knip-export-coverage.mjs` now compares the tree's `knip.jsonc` against the one at that merge base instead of the base tip.

### Why

- A knip widening that landed on `main` after a PR branched (#8313) failed `Static checks` on every older open PR (#8322, #8327) although none dropped coverage. The invariant is that a PR does not shrink coverage relative to where it forked. Refetching a PR head that merged the base after a `--shallow-exclude` fetch dies with `error in object: unshallow`, so the merge base cannot be reached on top of that fetch.

### Why an extension could not handle it

- CI workflow steps are repository infrastructure, not runtime behavior an extension can reach.

### Expected merge conflict zones

- LOW: the `Knip export coverage` step and its comment in `ci.yml`.

## 2026-12-08 - Only a pull request run is ever cancelled, in every workflow (senpi#8348)

### What changed

- `.github/workflows/ci.yml`: document that its `cancel-in-progress: ${{ github.event_name == 'pull_request' }}` cancels only a pull request run; a push to main, the checkpoint schedule and a dispatch are never cancelled, and a newer dispatch on a branch still replaces an older queued one.
- `.github/workflows/publish-model-catalog.yml`: the `publish-model-catalog-r2` job no longer cancels an in-progress publish (`cancel-in-progress: false`); a newer publish waits for it.
- `.github/workflows/model-catalog-refresh.yml` and `.github/workflows/opengateway-catalog-refresh.yml`: a pull request dry run is replaced by its newer push; the scheduled, dispatched and main-push refresh never cancels.
- `.github/workflows/registry-packages-published.yml`: the group is per pull request number or per commit sha, and only a pull request run is cancelled, so a main push is never cancelled.
- `scripts/workflow-cancel-policy.test.mjs`: new policy test over every concurrency block, workflow-level and job-level, of every workflow file; `cancel-in-progress` must be absent/`false`, the pull-request-only expression, or `true` in a workflow only a pull request can start.
- `scripts/ci-concurrency.test.mjs`: assertions follow the new concurrency blocks.

### Why

- A cancelled push, publish, schedule or dispatch run leaves a commit or a release without a result while hosted capacity is short; cancelling is only safe for a pull request run that a newer push to the same pull request replaces.

### Why an extension could not handle it

- Workflow concurrency is repository CI configuration, outside runtime extension hooks.

### Expected merge conflict zones

- LOW: the `concurrency` blocks of the five workflows above, and `scripts/ci-concurrency.test.mjs`.

## 2026-12-08 - Pull requests that change prompt sources run the EQ cases whose goldens capture that text (senpi#8311)

### What changed

- `.github/workflows/ci.yml`: a new `prompt-eq-scope` job diffs the pull request merge commit against its base parent and selects EQ cases with `scripts/ci-prompt-eq-scope.mjs` (`prompt-preset/**` selects E27; `core/system-prompt.ts`, `core/dynamic-prompt/**`, `senpi-codemode/src/prompt/**` and the built-in tool definitions (`core/tools/**`, `senpi-codemode/src/tool/**`, and the `ask-user`, `goal`, `mcp`, `terminal/tools`, `todotools`, `tool-search`, `webfetch` and `websearch` builtin extensions) select every case, since each request body's tool list carries the tools' descriptions, schemas and prompt guidelines). `fused-equivalence` now also runs on a light pull request run when cases were selected, passing them through `EQ_CASES` to `--cases`; the gondolin provisioning steps run only for an all-case run and the Node smoke only on heavy runs. The `Check and test` fan-in passes `--eq-cases`, so a skipped `fused-equivalence` run fails the gate once cases were selected.

### Why

- A pull request runs the light checks only, so 12756ec45b reworded the GPT eval-routing sentence without re-recording E27's goldens, merged green, and turned main red. The selector recognizes that commit's paths and selects E27.

### Why an extension could not handle it

- This is the CI workflow. Extensions do not run in it.

### Expected merge conflict zones

- LOW: the `fused-equivalence` job's condition, env and step conditions, the new `prompt-eq-scope` job, and the `check-and-test` needs list, verify step and summary in `.github/workflows/ci.yml`.

## 2026-12-07 - Coding-agent CI uses thirteen shards with the same 900-second budget (senpi#8254)

### What changed

- `.github/workflows/ci.yml`: expand the shared planner count, test matrix, Vitest shard denominator, job name, budget label, and summary from ten to thirteen shards. Keep the 900-second budget, 25-minute test timeout, and 30-minute job timeout unchanged.
- `scripts/ci-coding-agent-shards.test.mjs`: refresh the sizing baseline from run 47791805896 and require the shared planner count to match the runner denominator.

### Why

- All ten test steps passed in run 47791805896, but the slowest took 963 seconds and failed the 900-second budget. The test steps totaled 7045 seconds. Thirteen is the smallest width preserving the existing 15% projected headroom rule with the observed slowest-to-mean ratio; actual hosted timing remains enforced by the budget step.

### Why an extension could not handle it

- CI sharding is repository workflow configuration, outside runtime extension hooks.

### Expected merge conflict zones

- LOW: the `build-coding-agent` shard-count environment and `test-coding-agent` matrix, names, and command in `.github/workflows/ci.yml`; the sizing baseline and workflow-contract assertions in `scripts/ci-coding-agent-shards.test.mjs`.

## 2026-12-07 - CI runs the EQ record-guard summary tests (senpi#8235)

### What changed

- `.github/workflows/ci.yml`: the `senpi-qa harness unit tests` step also runs `.agents/skills/senpi-qa/scripts/lib/equivalence-deferred.test.mjs`.

### Why

- The step lists its test files by name and never listed `equivalence-deferred.test.mjs`, so CI did not run the `summarizeRun`/`unrecordedGoldens` cases, including the #5215 fixes.

### Why an extension could not handle it

- CI workflow configuration is repository tooling.

### Expected merge conflict zones

- LOW: the `node --test` line of the `senpi-qa harness unit tests` step.

## 2026-12-06 - The zod 3.x npm-audit exception is renewed after a re-check (senpi#8208)

### What changed

- `.github/npm-audit-exceptions.json`: the GHSA-mrhx-c7xc-m3w5 entry for the zod 3.x copy that `@anthropic-ai/sandbox-runtime` requires now expires 2027-01-04 instead of 2026-12-10, and its reason records the 2026-12-06 re-check.

### Why

- The entry expired on 2026-12-10, and an expired exception fails the daily npm-audit gate by itself. The re-check found nothing that lets the copy move: the newest `@anthropic-ai/sandbox-runtime` (0.0.83) still requires `zod ^3.25.0`, and the advisory's first patched version is still 4.6.6. Tracked in #6399.

### Why an extension could not handle it

- The exception list is repository CI configuration read by `scripts/npm-audit-gate.mjs`; no extension runs there.

### Expected merge conflict zones

- LOW: the single entry in `.github/npm-audit-exceptions.json`, if another change renews or removes it.

## 2026-11-25 - The Windows Python kernel job keeps a stalled kernel's diagnostics (senpi#3600)

### What changed

- `.github/workflows/ci.yml`: the `python-kernel-windows` job installs `py-spy==0.4.4` before `Slow and hung bootstrap regressions`, and afterwards uploads `$RUNNER_TEMP/py-kernel-diagnostics` as the `py-kernel-stall-diagnostics` artifact (`if: always()`, `if-no-files-found: ignore`). The bundle is written by `packages/senpi-codemode/test/py-kernel/stall-diagnostics.ts` only when a live kernel makes no progress for 10 s.

### Why

- The job's cold-start stall (senpi#3600: no progress at `interpreter-launch` or `stdlib-imports`, or a 30 s test timeout) appears on main about once in a dozen runs and did not reproduce on demand. The next occurrence has to carry its own mechanism: the stage reached, the CPU samples, the thread wait reasons and `py-spy dump --native` stacks. The verdict and the timeouts are unchanged.

### Why an extension could not handle it

- This is the CI workflow. Extensions do not run in it.

### Expected merge conflict zones

- LOW: the steps of the `python-kernel-windows` job in `.github/workflows/ci.yml`.

## 2026-12-05 - The CI check step's heap-cap comment describes the current command (senpi#4783)

### What changed

- `.github/workflows/ci.yml`: the `Check` step's comment now says `NODE_OPTIONS` caps the heap of each Node process `npm run check` starts, and that the type check runs in `bun check`, outside that cap. The value itself is unchanged.

### Why

- The comment still said it capped "each sequential tsc heap", but the type check moved from Node `tsc` to `bun check` (#4770).

### Why an extension could not handle it

- CI workflow files are repository tooling, outside the extension surface.

### Expected merge conflict zones

- LOW: the `Check` step's `env` comment in `.github/workflows/ci.yml`.

## 2026-12-04 - Branch CI dispatches no longer share the main checkpoint's concurrency group (senpi#8047)

### What changed

- `.github/workflows/ci.yml`: the `main-checkpoint` concurrency group now holds the scheduled checkpoint and a `workflow_dispatch` on `main` only; a dispatch on any other ref runs in its own `dispatch-<ref>` group.

### Why

- A branch diagnostic dispatch and the 30-minute checkpoint replaced each other's queued run: on 2026-12-03 dispatches waited a mean 13.1 minutes behind a running checkpoint and three ended cancelled with no job run, and a checkpoint was cancelled by a dispatch.

### Why an extension could not handle it

- CI concurrency is workflow configuration; no runtime extension point reaches it.

### Expected merge conflict zones

- LOW: the `concurrency.group` expression in `.github/workflows/ci.yml`; upstream does not carry the checkpoint group.

## 2026-12-03 - Catalog refresh pull requests run the heavy Linux jobs before they auto-merge (senpi#8035)

### What changed

- `.github/workflows/ci.yml`: the `platform-scope` `heavy` output is also true for a pull request whose head branch starts with `automation/`, so the catalog refresh PRs (`automation/model-catalog-refresh`, `automation/opengateway-catalog-refresh`) run `test-workspaces`, `test-coding-agent`, `codemode-tests` and `fused-equivalence` before `ci / Check and test` passes.

### Why

- The refresh PRs enable auto-merge and have no lane run before merge, so after senpi#7904 nothing ran the `packages/ai` catalog tests on them. Three OpenGateway refreshes (#8020-#8022) dropped rows the ai tests pin, merged on the light checks, and main stayed red from 02:11Z on 2026-12-03 until #8036.

### Why an extension could not handle it

- CI workflow.

### Expected merge conflict zones

- LOW: the `platform-scope` job outputs in `ci.yml`.

## 2026-12-03 - macOS CI runs the host system PATH regression (senpi#8027)

### What changed

- `.github/workflows/ci.yml`: the `macos-combined` job runs `test/suite/regressions/8027-host-system-path.test.ts` in a step "Host system PATH regression" after the supervisor regressions, inside their temp snapshot and check.

### Why

- The darwin case of that test (a host launched with a launchd-style PATH resolves `sysctl` in `tool.bash`) runs only on macOS, and `macos-combined` runs only the test files it names.

### Why an extension could not handle it

- CI workflow configuration, not runtime behavior.

### Expected merge conflict zones

- LOW: the step list of `macos-combined` after "Supervisor owner, normal-stop and compiler regressions".

## 2026-12-01 - The WebView launch suite runs alone, after the other WebView files (senpi#7984)

### What changed

- `.github/workflows/ci.yml`: the `macos-combined` and `webview-kernel` jobs no longer list `test/js-kernel-webview-launch.test.ts` in their WebView suites step; a new step, "Run the WebView launch suite alone", identical in both jobs, runs that file by itself right after, writing `vitest-webview-launch.json`. The executed-suites check reads both reports and runs only after both steps passed. Job caps grow by the new step's 5 minutes (`macos-combined` 104, `webview-kernel` 10).

### Why

- The senpi#4174 test names the `code_sign_clone` its Chrome made as the one entry new in the host-wide clone folder across its launch; no process attribute ties a clone to its browser. Run beside the other WebView files, another file's Chrome launch landed in that window on all three attempts (main went red on #7986, reverted by #7991). Its launches need the host to themselves, so the file runs alone.

### Why an extension could not handle it

- CI workflow.

### Expected merge conflict zones

- LOW: the WebView steps of the `macos-combined` and `webview-kernel` jobs in `ci.yml`.

## 2026-12-01 - PR CI green merges; a red main run auto-reverts the culprit merge (senpi#7969)

### What changed

- `.github/workflows/ci.yml`: the `platform-scope` classify step passes only the event; the header comments name `ci-pr.yml` as the pull request caller and `auto-revert.yml` as the red-main follow-up.
- `.github/workflows/ci-pr.yml` (new): every pull request calls `ci.yml` from a job named `ci`, so the required `ci / Check and test` keeps its name. It replaces `ci-full-label.yml`.
- `.github/workflows/auto-revert.yml` (new): on a failed `CI` push run on `main` runs `scripts/auto-revert.mjs` with `UPSTREAM_AUTOMATION_TOKEN`.
- `.github/workflows/native-prebuilds.yml`: the `full_ci` `workflow_call` input is gone; a pull request classifies by its event only.
- `.github/workflows/read-summary-binary-parity.yml`, `.github/workflows/session-worker-compile.yml`: no `workflow_call` trigger and no label input to the classifier.
- `.github/workflows/publish-npm.yml`: the `ci_basis_receipt` and `ci_basis_head` inputs and the "Accept or refuse the CI-basis receipt" step are gone; the hotfix admission no longer reads them.
- Deleted: `review-claims.yml`, `automation-branch-guard.yml`, `ci-full-label.yml`, `platform-red.yml`, `cancel-closed-pr-runs.yml`.

### Why

- The merge rule is now PR CI green -> merge, with the full suite on main after the merge and an automatic revert when it is red. The review-claim gate, the run-full-ci label, platform-red tracking, the CI-basis receipt and the closed-PR run canceller only gated or reported around that rule.

### Why an extension could not handle it

- These are repository CI and release workflows; no extension runs in them.

### Expected merge conflict zones

- LOW: the `on:` and header comments of `ci.yml`, the classify steps of the three platform workflows, the dispatch inputs and release job of `publish-npm.yml`.

## 2026-12-01 - A release commit cut before senpi#7902 packages the way it shipped (senpi#7920)

### What changed

- `.github/workflows/build-binaries.yml`: the Build binaries step runs only when the checked-out source commit has `scripts/copy-native-pty-prebuilds.mjs`; otherwise a second step runs that commit's own `./scripts/build-binaries.sh` without `--native-prebuilds` and says so in the run summary.
- `.github/workflows/publish-npm.yml`: the same split for the "Stage PTY prebuilds into the pty package" step; without the script it runs the pre-senpi#7902 copy loop and writes one summary line.

### Why

- A publish-only release dispatched on main checks out the release commit; one cut before senpi#7902 has neither the staging script nor the flag, so the 2026.11.30-5 publish could not run.

### Why an extension could not handle it

- Release packaging runs in CI before any extension loads.

### Expected merge conflict zones

- LOW: the Build binaries step of `.github/workflows/build-binaries.yml` and the PTY staging step of `.github/workflows/publish-npm.yml`.

## 2026-11-30 - Build Binaries ships the CI-built native PTY prebuilds (senpi#7902)

### What changed

- `.github/workflows/build-binaries.yml`: a new `native-prebuilds` job calls `native-prebuilds.yml` for the source ref; `build` waits for its `ready` output (as `publish-npm.yml` does), downloads the merged `native-prebuild-*` artifacts into the runner temp, and passes them to `./scripts/build-binaries.sh --native-prebuilds`.
- `.github/workflows/publish-npm.yml`: the "Stage PTY prebuilds into the pty package" step runs `scripts/copy-native-pty-prebuilds.mjs` instead of its inline copy loop, so a missing required target fails at staging.

### Why

- The standalone archives copied the checked-in darwin-arm64 PTY addon while npm shipped the CI-built one, so an archive could carry an addon older than its Rust source.

### Why an extension could not handle it

- Release packaging runs in CI before any extension loads.

### Expected merge conflict zones

- LOW: `.github/workflows/build-binaries.yml` (head of `jobs`, the `build` job header and its Build binaries step).

## 2026-11-30 - Emergency hotfix route on the Release workflow (senpi#7839)

### What changed

- `.github/workflows/publish-npm.yml`: new inputs `hotfix_prs`, `hotfix_base`, `hotfix_reason`, `hotfix_incident`. The preflight job's new step "Admit the hotfix dispatch" refuses a hotfix unless the actor and triggering actor hold admin or maintain, a reason and an incident issue URL are set, and `sha`, `ci_basis_receipt` and `force_tests` are empty; publish-only refuses hotfix inputs. Preflight passes the admitted base and picks to the release job, which installs a checksum-pinned gitleaks and runs `release.mjs` in hotfix mode.
- `.github/workflows/ci.yml`: also runs on pushes of `hotfix/v*` branches, the full matrix of a published hotfix.
- `.github/workflows/platform-red.yml`: new `hotfix-report` job files or comments on one issue per hotfix version when its branch run is red; main's platform-red issue is untouched.

### Why

- A release certifies main's tip: it refused while any macOS/Windows job was red on main and waited for full CI, so an urgent fix to a broken published release could wait hours. A hotfix ships a release users already run plus PRs main already merged, and runs the matrix after the publish.

### Why an extension could not handle it

- Release automation lives in the workflows; npm trusted publishing is bound to `publish-npm.yml`, so the route must be inputs on that file.

### Expected merge conflict zones

- LOW: the `on.push.branches` line of `ci.yml`; the input list and preflight steps of `publish-npm.yml`.

## 2026-11-29 - CI runs the Windows suites on two shared-setup runners (senpi#7728, part of #7700)

### What changed

- `.github/workflows/ci.yml`: ten Windows-only jobs become two. `windows-combined` (no build) runs the former `hooks-trust-storage-windows`, `tui-mouse-windows`, `claude-executable-windows`, `bash-grandchild-console-windows` and `terminal-cross-os` suites. `windows-combined-build` runs the former `tool-child-windows`, `schedule-windows`, `compiled-extensions-windows`, `inspector-handoff` and `rpc-windows` suites after one `npm run build`, with RPC last. Each job checks out, sets up Node and Bun, and installs once. Every suite command, working directory, shell, env and executed check moves unchanged. Each former job keeps its own temp snapshot/check pair. Each suite step runs unless the install or its own snapshot failed or the run was cancelled, so one failing suite no longer skips the next. Each suite step's timeout is twice its slowest step time over the last 10 completed main CI runs of its former job, in whole minutes, with a 2-minute floor. Each job cap is the sum of its step caps plus 10 minutes (28 and 40). `socket-secret-native-windows` (Rust only) and `python-kernel-windows` (setup-python with a frozen bun install, no npm) keep their own runners. `webview-kernel` is unchanged. The `Check and test` fan-in and its summary list the new jobs.
- `scripts/ci-platform-scope.mjs`: `PLATFORM_JOBS` names the two new jobs instead of the ten removed ones.

### Why

- Each former job spent 40-110 s of its 57-410 s in checkout, Node/Bun setup, `npm ci` and `npm run build` on a scarce hosted Windows runner (senpi#7700). `macos-combined` already combines the macOS legs this way (senpi#3130, #7192).

### Why an extension could not handle it

- This is CI configuration; no extension runs in it.

### Expected merge conflict zones

- MEDIUM: the Windows job blocks of `ci.yml` between `grep-native-contract` and `socket-secret-native-windows`, the removed `rpc-windows` through `bash-grandchild-console-windows` blocks before `webview-kernel`, the removed `terminal-cross-os` and `inspector-handoff` blocks at the end of the file, and the `check-and-test` needs list and summary.
- LOW: `PLATFORM_JOBS` in `scripts/ci-platform-scope.mjs`.

## 2026-11-29 - The process-mode kernel guards run in codemode-tests (senpi#7705, part of #7700)

### What changed

- `.github/workflows/ci.yml`: the `process-kernel` job is removed. `codemode-tests`, which already runs `test/js-process-kernel.test.ts` with the rest of the codemode package suite, now writes a JSON report next to the config's CI reporters. Its suite step is followed by the job's former guards: the orphaned kernel child check, and a process-mode check that requires at least 30 passing tests, no failures and no skips in `test/js-process-kernel.test.ts`. The crash-handling diagnostic step moves too. `macos-combined` keeps its macOS copy of the suite and guards.

### Why

- On Linux the file ran twice in every CI run, and the separate job was not in the `Check and test` fan-in, so its guards never gated a result (senpi#7700).

### Why an extension could not handle it

- This is CI configuration; no extension runs in it.

### Expected merge conflict zones

- LOW: the `codemode-tests` steps in `ci.yml`, and the removed `process-kernel` block between `webview-kernel` and `python-kernel-windows`.

## 2026-11-29 - CI drops Linux legs that re-ran suites other jobs already run (senpi#7704, part of #7700, fixes #6637)

### What changed

- `.github/workflows/ci.yml`: the `rpc-owner-lifetime` job is removed. Its five owner-lifetime, owner-review, child-exit, process-exit-compiler and legacy-drain regressions are plain coding-agent Vitest files with no Linux skip, so the `test-coding-agent` shards run them on Linux. `macos-combined` keeps running them on macOS, and they skip on Windows.
- `.github/workflows/ci.yml`: `terminal-cross-os` and `inspector-handoff` run only on `windows-latest`, and only for a full run. Their Linux legs repeated the pty suite (`test-workspaces`) and coding-agent files that the shards already run. Like every other macOS/Windows-only job, both are in the `Check and test` fan-in. Before this change, nothing required their Windows result.
- `scripts/ci-platform-scope.mjs`: `PLATFORM_JOBS` lists `terminal-cross-os` and `inspector-handoff`, so a non-full run may skip them.

### Why

- Each main CI run spent about 4.6 job-minutes, on three runners, on tests another gating job ran on the same OS with the same runtime (28 main runs measured, senpi#7700).

### Why an extension could not handle it

- This is CI configuration; no extension runs in it.

### Expected merge conflict zones

- LOW: the `terminal-cross-os` and `inspector-handoff` job headers and the `check-and-test` needs list and summary in `ci.yml`; the end of `PLATFORM_JOBS` in `ci-platform-scope.mjs`.

## 2026-11-27 - CI runs the equivalence recorder's leak guard (senpi#7550)

### What changed

- `.github/workflows/ci.yml`: the senpi-qa harness unit-test step also runs `.agents/skills/senpi-qa/scripts/lib/equivalence-record-guard.test.mjs`.

### Why

- The fused-equivalence recorder now refuses a host or a golden that would put host-private text into a public golden (a project-rules block, a home path); its tests must run on every PR so the guard cannot silently stop working.

### Why an extension could not handle it

- This is the CI workflow. Extensions do not run in it.

### Expected merge conflict zones

- LOW: the `node --test` line of the senpi-qa harness unit-test step in `.github/workflows/ci.yml`.

## 2026-11-26 - A manual publish-only run is refused while another publisher handles the tag (senpi#7469)

### What changed

- `.github/workflows/publish-npm.yml`: the release job of a manual publish-only run (`build_run_id` empty, not a dry run) first refuses, before checkout and before any publish, while a Build Binaries run for `v<version>` is queued or running, or while another publish-only run of the version (not a dry run, not this run) is running or has published it, naming those runs. When Build Binaries succeeded but its publish-only run failed, it refuses and names the recovery: `gh run rerun <that run> --failed`. A manual run stays available when Build Binaries itself failed. The run title carries the version and marks publish-only and dry runs (`run-name: Release <version>[ publish-only][ dry-run]`), which the guard and the draft cleanup read.
- `.github/workflows/build-binaries.yml`: the run title carries the tag (`run-name: Build Binaries <tag or ref>`), so a dispatched recovery run, which runs on main, is still matched to its tag by the guard.

### Why

- Two publish-only runs of one tag raced in 2026.11.25, and the second run's finalize deleted the draft GitHub Release.

### Why an extension could not handle it

- This is a release workflow; no extension runs in it.

### Expected merge conflict zones

- LOW: the top of `publish-npm.yml` (the `run-name` line) and the first step of its release job; the top of `build-binaries.yml` (its new `run-name` line).

## 2026-11-27 - CI runs the equivalence status-settings guard (senpi#7536)

### What changed

- `.github/workflows/ci.yml`: the senpi-qa harness unit-test step also runs `.agents/skills/senpi-qa/scripts/lib/equivalence-codemode-settings.test.mjs`.

### Why

- The guard keeps every timer-driven codemode status setting off in the fused-equivalence cases (a per-second footer tick made E08's recorded event count depend on wall-clock time, senpi#7535); a guard CI never runs could not catch a new status setting.

### Why an extension could not handle it

- This is the CI workflow. Extensions do not run in it.

### Expected merge conflict zones

- LOW: the `node --test` line of the senpi-qa harness unit-test step in `.github/workflows/ci.yml`.

## 2026-11-25 - The Windows compiled-extensions job installs no archive tool (senpi#7473)

### What changed

- `.github/workflows/ci.yml`: the `compiled-extensions-windows` job loses its `Install archive tool` step (`choco install zip` with four attempts), because `scripts/build-binaries.sh` now writes the Windows zip with the system bsdtar.

### Why

- The step made the job depend on the Chocolatey community feed. A slow feed (504 after about 3.3 min per attempt) used up the job's 6-minute limit on main at 58c99669b0, and retrying (senpi#3088, #3162) could not remove that dependency.

### Why an extension could not handle it

- This is the CI workflow. Extensions do not run in it.

### Expected merge conflict zones

- LOW: the steps of the `compiled-extensions-windows` job in `.github/workflows/ci.yml`.

## 2026-11-21 - Pilot exact npm tree caching for Linux coding-agent CI (senpi#7193)

### What changed

- `.github/workflows/ci.yml`: use blobless checkout in the coding-agent build and shard jobs, and share an exact npm tree cache seeded by the build before it writes outputs.
- `.github/actions/install-ci-npm-tree/action.yml`: key the tree on the Linux runner image, architecture, Node, npm, Bun, npm configuration, and lock/workspace manifests. Run `npm ci --ignore-scripts` on a miss.

### Why

- The build and its shards independently materialize the same npm dependency tree. Measure whether the transfer and restore cost less than the install they replace.

### Why an extension could not handle it

- Dependency setup and checkout are controlled by the repository's hosted CI workflow.

### Expected merge conflict zones

- LOW: the checkout and dependency install steps in the coding-agent build and test jobs in `.github/workflows/ci.yml`.

## 2026-11-21 - CI job timeouts use measured runner duration (senpi#7191)

### What changed

- `.github/workflows/ci.yml`: set eligible job timeouts to twice the runner-duration p95 measured on 2026-11-21 across 51 CI runs, rounded up to whole minutes with a five-minute floor. Shared matrix caps use the slowest leg. Cap longer steps in `fused-equivalence`, `test-workspaces`, `webview-kernel`, and `process-kernel` at their new job limits.
- `.github/workflows/ci.yml`: `grep-native-contract`, `socket-secret-native-windows`, and `test-scripts` are held at 30 minutes: cold-build duration not measured. Hold `macos-combined` at 99 minutes (sum of suite caps plus 10 minutes for setup), with its suite caps unchanged pending #7192. The two coding-agent jobs remain out of scope.

### Why

- `.github/workflows/ci.yml`: slow or hung jobs should fail promptly without timing out short jobs on ordinary runner hiccups.

### Why an extension could not handle it

- `.github/workflows/ci.yml`: GitHub Actions enforces the runner budget at the job level.

### Expected merge conflict zones

- `.github/workflows/ci.yml`: job-level timeout declarations and the four step caps aligned to them, excluding `build-coding-agent` and `test-coding-agent`.

## 2026-11-21 - Balance coding-agent CI shards using recorded file timings (senpi#7183)

### What changed

- `.github/workflows/ci.yml`: the build job freezes a plan from Vitest discovery and the latest verified timing cache. The ten shard jobs use exact planned file identities, or the existing Vitest hash split without usable timings. `Check and test` verifies the finished file reports against discovery and saves new timings only after a green default-branch push.

### Why

- `.github/workflows/ci.yml` used file-count sharding, leaving the aggregate gate waiting for whichever shard drew the most expensive files. Planning against measured file cost reduces that imbalance without changing the shard count, runners, or test scope.

### Why an extension could not handle it

- `.github/workflows/ci.yml` schedules and verifies hosted CI jobs before any product extension runs.

### Expected merge conflict zones

- `.github/workflows/ci.yml`: coding-agent build and test shard steps and the `Check and test` fan-in.

## 2026-11-16 - Build Binaries no longer holds a runner while npm publishes (senpi#6851)

### What changed

- `.github/workflows/build-binaries.yml`: the `publish-npm` job only dispatches `publish-npm.yml` (now with `-f build_run_id=<this run>`) and finds the run. The "Await publish-npm.yml completion" step is gone, and the timeout drops from 360 to 15 minutes. `report-smoke-failure-after-npm`, `publish-github-release` and `cleanup-draft-github-release` are replaced by one `finalize-release` job. It needs `build`, `smoke-test-binaries`, `stage-github-release` and `publish-npm`, runs `if: always()` unless it is a dry run or nothing was dispatched, uses the concurrency group `release-finalize-<tag>` (never cancelled), and runs `scripts/release-finalize.mjs`. It is now the only job with `issues: write`.
- `.github/workflows/publish-npm.yml`: a new `build_run_id` input (default empty), and a new `finalize-github-release` job. The job needs `release` and runs only in a publish-only, non-dry run that names a Build Binaries run. It has job-level `actions: read`, `contents: write` and `issues: write` (so neither id-token nor the push token), shares the same concurrency group, and runs the same script.
- `.github/agent/skills/release-publish/SKILL.md`: the publish watch, the recovery command and the post-release checklist describe the two finalize jobs.

### Why

- The awaiting job idled on a hosted runner for a median 12.9 min and up to 54.1 min per release (24 of Build Binaries' 26.7 Linux runner-minutes). Each half now finishes the release when it ends, so the ordering does not change: the GitHub Release is public only after the full smoke, staging and npm all succeeded. The failure handling does not change either: the smoke rollback issue and the draft cleanup still run.

### Why an extension could not handle it

- These are the repository's own release workflows.

### Expected merge conflict zones

- MEDIUM: the jobs after `stage-github-release` in `build-binaries.yml`. LOW: the `workflow_dispatch` inputs of `publish-npm.yml`.

## 2026-11-18 - CI installs APT packages from a .deb set cached per runner image (senpi#4552)

### What changed

- `.github/workflows/ci.yml`: the five `Install system dependencies` steps use the new composite action `.github/actions/install-ci-system-deps` with their own package lists and keep the five-minute cap; linking `fdfind` to `fd` is its own `Link fd` step. The action computes a cache key from the runner image (`ImageOS`, `ImageVersion`), the architecture and the package list, restores that key with `actions/cache`, and runs `scripts/install-ci-system-deps.sh` with `APT_DEB_CACHE_DIR`, which keeps apt's package lists and downloaded .deb files there: a restored set installs with `apt-get --no-download install` (no mirror contact), a set that does not install is dropped after `dpkg --configure -a`, and a miss downloads into the cache directory. The mirror fallback now rewrites any regional `*.archive.ubuntu.com` host.

### Why

- On main runs 44193378988, 44198464791, 44201755928 and 44201998815 every failed `Test (coding-agent N/10)` job (13 jobs) exited 124 inside the APT step before a test ran. Hosted runners resolve through an EC2 region mirror that the Azure-only fallback did not rewrite, so the retry hit the same slow mirror; every shard also downloaded the same packages again.

### Why an extension could not handle it

- CI workflow configuration is repository infrastructure, not runtime behavior an extension can change.

### Expected merge conflict zones

- LOW: the `Install system dependencies` steps in `.github/workflows/ci.yml`.

## 2026-11-16 - A blank or space-padded CI-basis receipt is refused (senpi#6859 follow-up)

### What changed

- `.github/workflows/publish-npm.yml`: the "Accept or refuse the CI-basis receipt" step also refuses a `ci_basis_receipt` that is blank or has leading or trailing whitespace, with its own `::error::`. Before, a whitespace-only id passed the empty and printable checks and logged a waiver with no receipt in it.

### Why

- Review of senpi#6861 (LOW L1): the ruling's "receipt id non-empty" must hold for the id a reader sees, not only for its byte length.

### Why an extension could not handle it

- Release workflow steps are repository CI configuration; no runtime extension point reaches them.

### Expected merge conflict zones

- LOW: the receipt checks inside the "Accept or refuse the CI-basis receipt" step.

## 2026-11-16 - A pinned release can waive the hosted CI wait with an accepted CI-basis receipt (senpi#6859)

### What changed

- `.github/workflows/publish-npm.yml`: two new `workflow_dispatch` inputs, `ci_basis_receipt` and `ci_basis_head` (both default empty). A new release-job step, "Accept or refuse the CI-basis receipt", runs before Checkout only when `ci_basis_receipt` is non-empty. It accepts the receipt only when the `sha` input is set, `ci_basis_head` equals it as 40 lowercase hex, the triggering actor's repository role (`GET /repos/{repo}/collaborators/{actor}/permission`, `role_name`, with `GITHUB_TOKEN`) is `admin` or `maintain`, and the receipt id is printable ASCII of at most 200 characters; a `force_tests` or `publish-only` dispatch is refused because neither waits for hosted CI. Each refusal prints its own `::error::` and fails the job. An accepted receipt writes its id, head, actor and `hosted CI wait waived by ci_basis_receipt` to the log and the run summary, and `Run release` passes `--ci-basis-receipt` to `release.mjs`. An empty receipt skips the step and leaves the release arguments unchanged.

### Why

- senpi#6859: when hosted CI for a pinned release commit is backlogged, a maintainer holding an equivalent CI-basis receipt for that exact commit had no auditable way to skip the 40-minute wait other than re-running the whole suite with `force_tests`.

### Why an extension could not handle it

- Release workflow inputs and job steps are repository CI configuration; no runtime extension point reaches them.

### Expected merge conflict zones

- LOW: the `workflow_dispatch` inputs right after `sha`, the step after "Refuse a live release from any ref but main", and the env and argument lines of "Run release".

## 2026-11-16 - platform-red never drops or duplicates a report; only the label call builds macOS/Windows native targets (senpi#6847)

### What changed

- `.github/workflows/platform-red.yml`: no concurrency group at any level. The reporter (`scripts/ci-platform-red.mjs`) lists the open tracking issue by its `platform-red` label instead of the search index. A report that loses a race to open the issue comments on the oldest open one and closes its own as a duplicate.
- `.github/workflows/native-prebuilds.yml`: a new `full_ci` `workflow_call` input (default false). On a pull request the plan step passes the PR's labels to the classifier only when `full_ci` is set, so a labelled PR's own path-filtered run stays on Linux.
- `.github/workflows/ci-full-label.yml`: the `native-prebuilds` call passes `full_ci: true`.

### Why

- Review LOWs of senpi#6836. A job-level group cancels a pending report when a newer one queues (L1). The search index lags behind a just-created issue (L2). A labelled native PR built darwin/win32 twice per push (L4).

### Why an extension could not handle it

- Workflow configuration and its CI scripts; no runtime extension point reaches them.

### Expected merge conflict zones

- LOW: the `report` job of `platform-red.yml`, the `workflow_call` inputs and plan scope step of `native-prebuilds.yml`, and the `native-prebuilds` job of `ci-full-label.yml`.

## 2026-11-16 - Pull requests run Linux only; macOS/Windows run on main, in releases and with run-full-ci (senpi#6834)

### What changed

- `.github/workflows/ci.yml`, `.github/workflows/read-summary-binary-parity.yml`, `.github/workflows/session-worker-compile.yml`: the `platform-scope` job no longer lists the PR's changed files; it classifies from the event and the `run-full-ci` label only (`scripts/ci-platform-scope.mjs`), so an unlabelled pull request never schedules a macOS/Windows job or matrix leg. The job drops `pull-requests: read`.
- `.github/workflows/native-prebuilds.yml`: on a pull request the plan job runs the same classifier and `select` (`scripts/native-prebuild-reuse.mjs`, `FULL`) leaves the darwin/win32 targets out of the build matrix unless the PR is labelled; every other event builds all targets. Concurrency is per PR (cancelled by a newer head) and per commit elsewhere (never cancelled), so the next native push to main no longer cancels the previous main build. The record step declares and exports `RUSTC_VV` separately (SC2155).
- `.github/workflows/ci-full-label.yml`: the `run-full-ci` label also calls `native-prebuilds.yml`, so the label stays the one opt-in for every macOS/Windows leg.
- `.github/workflows/platform-red.yml` (new): on a failed main push run of CI, Native Prebuilds, Read summary binary parity or Compiled session worker, `scripts/ci-platform-red.mjs report` opens one tracking issue ("Default-branch macOS/Windows CI is red") naming the merged PR and each failed macOS/Windows job, or comments on it while it is open. Only the report job has a concurrency group (`platform-red-report`, never cancelled), so a later green completion can never replace a pending red report.

### Why

- senpi#6834: in one 2h10m window 49 of 55 PR runs started a macOS job while 10-16 macOS jobs sat queued and a release's macOS jobs waited 91-97 minutes. The path rule (senpi#3957) put most coding-agent PRs on macOS/Windows. Platform regressions now surface on main, so a red there files an issue and blocks the next release.

### Why an extension could not handle it

- Workflow triggers, job conditions and concurrency are repository CI configuration; no runtime extension point reaches them.

### Expected merge conflict zones

- MEDIUM: the `platform-scope` jobs of the three workflows, the `concurrency` block and plan job of `native-prebuilds.yml`, and the job list of `ci-full-label.yml`.

## 2026-11-13 - The workspace matrix comment names the job that owns the senpi-codemode suite (senpi#6631)

### What changed

- `.github/workflows/ci.yml`: the comment above `test-workspaces` says `codemode-tests` (not `codemode-gate`) runs the senpi-codemode `test` script, and that `scripts/ci-workspace-coverage.test.mjs` also fails when a workspace suite runs in two CI steps. Comment only; no job changes.

### Why

- senpi#6623 moved the codemode package suite from `codemode-gate` into `codemode-tests`, and the comment still named the old job. The coverage test now scans every step for every suite, so the comment states both of its failure modes.

### Why an extension could not handle it

- This is the repository's own CI workflow.

### Expected merge conflict zones

- LOW: the comment block above the `test-workspaces` job.

## 2026-11-13 - CI runs the workspace suites in parallel and the senpi-codemode suite once (senpi#6620)

### What changed

- `.github/workflows/ci.yml`: `test-workspaces` is a matrix of two groups, `ai` and `agent, tui and the rest`, each running `node scripts/run-workspaces.mjs --if-present <its --workspace flags> test`. Each leg needs `build-coding-agent` and restores its `workspace-dist` artifact first, because the workspace suites import packages through their built `dist` (the old job got it from its release-graph step). `scripts/ci-workspace-coverage.test.mjs` fails when a workspace test script runs in no CI job or in two, or when a suite-owning job is missing from `Check and test`'s `needs`. The script tests, release entry graphs and bundle smoke moved unchanged into the new `test-scripts` job ("Test (scripts)"). The codemode package tests moved out of `codemode-gate` into the new parallel `codemode-tests` job, and `packages/senpi-codemode` left the workspace list, so its suite runs once per run. `Check and test` needs both new jobs and lists them in its summary; its name is unchanged.

### Why

- In main run 43347262747 the workspace step ran ten suites one after another for 13.0 min, making `Test (workspaces + scripts)` the longest job (17.7 min), and 8 min of it repeated the senpi-codemode suite that `codemode-gate` also ran in full (339 files and 3079 tests in both steps). `codemode-gate` itself took 17.1 min with its eval gate and the package tests in series, although the tests read nothing the gate writes.

### Why an extension could not handle it

- This is the repository's own CI workflow.

### Expected merge conflict zones

- MEDIUM: the `test-workspaces` job, the `codemode-gate` job and the `needs` list and summary of `check-and-test`.

## 2026-11-13 - CI checks the publish set against the npm registry (senpi#6636)

### What changed

- `.github/workflows/registry-packages-published.yml` (new): on a PR that changes `scripts/registry-packages.mjs`, `scripts/npm-registry.mjs` or the workflow, and on main, runs `node scripts/npm-registry.mjs` and fails while a publish-set name is unknown to the npm registry.

### Why

- A PR that adds a package to the publish set should see the missing first publish at review time, not at the next release's publish step (senpi#6636).

### Why an extension could not handle it

- CI configuration is not an extension surface.

### Expected merge conflict zones

- None: the workflow is new.

## 2026-11-13 - The npm publish dispatch no longer waits for the binary smoke (senpi#6627)

### What changed

- `.github/workflows/build-binaries.yml`: the `publish-npm` job, which dispatches `publish-npm.yml` publish-only and awaits it, now needs `build` instead of `stage-github-release`. `stage-github-release` still needs the full `smoke-test-binaries` matrix, and `publish-github-release` still needs both `stage-github-release` and `publish-npm`.
- `.github/workflows/build-binaries.yml`: the "Delete draft GitHub Release after failure" step of `cleanup-draft-github-release` passes `STAGE_JOB_RESULT: ${{ needs.stage-github-release.result }}` to `scripts/release-draft-cleanup.sh`, which now advises publishing a kept draft only when staging succeeded and otherwise prints re-stage steps.
- `.github/workflows/build-binaries.yml`: a new job, `report-smoke-failure-after-npm`, needs `smoke-test-binaries` and `publish-npm` and runs only when the smoke failed after npm published and the run is not a dry run. It has only `actions: read` and `issues: write`, and nothing waits for it. It runs `scripts/release-smoke-failure-issue.mjs`, which opens an issue naming the version, each failing smoke OS, the run, and the rollback command `npm dist-tag add @code-yeongyu/senpi@<previous> latest`, and then exits non-zero so the run fails loudly. The previous version is read by npm publish time. No job moves a dist-tag.

### Why

- The smoke matrix checks the standalone binaries, which ship only as GitHub Release assets and never in the npm packages. Its macos-latest row queued 30.0 min in run 43048337284, and the npm publish waited behind it.
- That smoke was the only pre-npm check that starts the CLI on macOS and Windows. A startup bug that shows only there no longer holds npm, so its failure after npm is reported with the rollback command instead.

### Why an extension could not handle it

- Release workflow job ordering is repository CI configuration, not an extension surface.

### Expected merge conflict zones

- LOW: the `needs:` line and comment of the `publish-npm` job, and the env block of the cleanup step, in `build-binaries.yml`; the new `report-smoke-failure-after-npm` job sits between `publish-npm` and `publish-github-release`.

## 2026-11-11 - CI tests the realm-registry package (omo#12965)

### What changed

- `.github/workflows/ci.yml`: the workspace test step lists `packages/realm-registry`.

### Why

- The new helper package carries the adoption contract every registry relies on, so its tests run in CI.

### Why an extension could not handle it

- CI configuration is not an extension surface.

### Expected merge conflict zones

- LOW: the `--workspace` list of that step.

## 2026-11-11 - The npm audit workflow fails on any advisory that is not on a reviewed, expiring exception list (senpi#6402)

### What changed

- `.github/workflows/npm-audit.yml`: the audit step runs `node scripts/npm-audit-gate.mjs .github/npm-audit-exceptions.json` instead of `npm audit --omit=dev --audit-level=moderate`. The threshold stays at moderate.
- `scripts/npm-audit-gate.mjs` (new) follows each finding's `via` chain to its advisories, and passes a finding only when every advisory (id + package) is excepted. An exception that has expired, expires more than 30 days out, is missing a field, or matches no finding fails the gate.
- `.github/npm-audit-exceptions.json` (new): one entry, GHSA-mrhx-c7xc-m3w5 for the zod 3.x copy that `@anthropic-ai/sandbox-runtime` requires (#6399), expiring 2026-12-10. An expiry that is not a real calendar date fails the gate.

### Why

- The zod 3.x copy required by `@anthropic-ai/sandbox-runtime` cannot take the fix (only 4.6.6+ has it), so `npm audit --audit-level=moderate` could never pass, and a red that cannot clear hides new advisories. The one exception is scoped to that advisory and package, is reviewed and expires, so any new advisory still turns the job red. node-forge and the engine's own zod pin are fixed in this PR instead (below).

### Why an extension could not handle it

- This is the repository's own CI workflow.

### Expected merge conflict zones

- LOW: the audit step in `.github/workflows/npm-audit.yml`.

## 2026-11-06 - The forced release suite's budget comment describes the sharded run (senpi#6139)

### What changed

- `.github/workflows/publish-npm.yml`: the `release` job's comment says `force_tests` runs coding-agent as parallel vitest shards (~60 min, bounded at 110 min by `scripts/release-forced-test-suite.mjs`). `timeout-minutes` is unchanged.

### Why

- `.github/workflows/publish-npm.yml`: the old comment described a ~55-minute serial run, which had grown to over 110 min.

### Why an extension could not handle it

- `.github/workflows/publish-npm.yml`: workflow configuration is repository tooling.

### Expected merge conflict zones

- LOW: the comment above `timeout-minutes` in the `release` job.

## 2026-11-06 - The Windows tool-child job also runs the EcoQoS opt-out tests (senpi#6125)

### What changed

- `.github/workflows/ci.yml`: the `tool-child-windows` job runs `src/core/windows-power-throttling.test.ts` and `src/core/windows-power-throttling.win32.test.ts` under Bun, and its executed-tests step requires the win32 file to have passed tests.

### Why

- The opt-out is only observable against the real kernel32, so the assertion that this process and spawned children read `ControlMask=EXECUTION_SPEED, StateMask=0` needs a Windows runner, and a skipped file must fail the job.

### Why an extension could not handle it

- CI workflow configuration, not runtime behaviour.

### Expected merge conflict zones

- LOW: the `tool-child-windows` test command line and its file loop.

## 2026-11-05 - No canvas rebuild or prebuild fetch before compiles (senpi#6045)

### What changed

- `.github/workflows/ci.yml`: the "Fresh release entry graphs (codemode and exclusions)" step no longer runs `npm rebuild canvas --foreground-scripts`, and that job's system dependencies drop the cairo/pango/jpeg/gif/rsvg headers that only served the canvas build.
- `.github/workflows/read-summary-binary-parity.yml`: removed the "Fetch the existing locked canvas prebuild" step.

### Why

- Every compile now keeps canvas external (senpi#6045), so the native binding is never needed. The prebuild download was the step that failed `Read binary parity (windows-latest)`.

### Why an extension could not handle it

- CI workflow steps, outside any extension.

### Expected merge conflict zones

- LOW: one removed line and one shortened apt line in `ci.yml`, and one removed three-line step in the parity workflow.

## 2026-11-05 - CI runs the coding-agent tests on ten shards with a 15-minute per-shard budget (senpi#5910, senpi#5855)

### What changed

- `.github/workflows/ci.yml`: `test-coding-agent` runs ten shards (`N/10`) instead of four. Each shard records the time right before its tests (`Start the shard budget clock`, the step before `Test shard`, so a slow apt mirror or download cannot spend the budget). After `Test shard`, a new `Shard time budget` step runs `scripts/ci-shard-budget.mjs`, which fails the job once its tests ran past 900 s, naming the measured time. The `Test shard` step keeps its 25-minute timeout and the job keeps 30 minutes.

### Why

- Four shards ran 15-25 min on hosted main and reached the 25-minute step timeout with no failing test (senpi#5855). Main run 41947601029 spent 4905 s in its four test steps, the slowest 1.22x the mean, so ten shards project the slowest test step near 600 s (an estimate from the four-shard ratio; the budget step measures every run). The budget step turns future suite growth into a named red with a number, instead of a silent kill at the timeout.

### Why an extension could not handle it

- This is GitHub Actions workflow wiring; it has no runtime surface an extension could reach.

### Expected merge conflict zones

- LOW: `.github/workflows/ci.yml` around the `test-coding-agent` job's matrix, its first step and the step after `Test shard`.

## 2026-11-04 - The Fused EQ job runs the mutation library's tests (senpi#5772)

### What changed

- `.github/workflows/ci.yml`: the Fused equivalence job's "senpi-qa harness unit tests" step also runs `equivalence-mutations.test.mjs`.

### Why

- Its "every shipped patch applies to this tree" test went red on main unnoticed when #5648 and #5665 moved the code three mutation patches target: no CI job ran it.

### Why an extension could not handle it

- CI test selection is repository configuration.

### Expected merge conflict zones

- LOW: the Fused equivalence job's "senpi-qa harness unit tests" command line.

## 2026-11-04 - The Fused EQ job compares the one pipeline (senpi#5728)

### What changed

- `.github/workflows/ci.yml`: the Fused equivalence job's EQ compare no longer passes `--pipeline legacy`.

### Why

- S36 removes the agent loop's own scheduler and EQ's `--pipeline` option, so the harness refuses the flag and every run's witness must show the prepared pipeline.

### Why an extension could not handle it

- CI test selection is repository configuration.

### Expected merge conflict zones

- LOW: the Fused equivalence job's `EQ compare against the B0 goldens` command line.

## 2026-11-03 - CI runs the machine-ops workspace tests (senpi#5592)

### What changed

- `.github/workflows/ci.yml`: `--workspace packages/machine-ops` in the workspace test step, which runs the package's conformance suite (50 cases), its dependency-boundary test and its scope-registry tests.

### Why

- A remote machine executor and the agent's own tools must share one implementation of file and process operations, their limits and their permission checks. The shared layer is the new engine-free workspace package `packages/machine-ops` (`@code-yeongyu/senpi-machine-ops`), which imports nothing from `packages/agent` or `packages/coding-agent`.

### Why an extension could not handle it

- CI configuration is repository infrastructure.

### Expected merge conflict zones

- LOW: the workspace list of the "Workspace tests (all but coding-agent)" step.

## 2026-10-26 - Native prebuilds and the npm publish carry the socket-secret bridge (senpi#4312)

### What changed

- `.github/workflows/native-prebuilds.yml`: Windows rows build `crates/senpi-socket-secret`, the win32-x64 row loads it and checks its ABI sentinel, and "Stage artifact" stages it at `native/socket-secret/prebuilds/<host>/` (three addons expected on Windows).
- `.github/workflows/publish-npm.yml`: a publish-only step stages both Windows bridges into `packages/coding-agent` and fails when one is missing; the publish passes `--require-socket-secret-bridge=win32-x64,win32-arm64`.

### Why

- sisyphuslabs/omo-desktop-app#4199 section 7: native packaging failure of the bridge is a release blocker.

### Why an extension could not handle it

- CI and release workflows run outside the agent runtime.

### Expected merge conflict zones

- MEDIUM: the "Stage artifact" step of `native-prebuilds.yml` and the publish command line in `publish-npm.yml`.

## 2026-11-01 - Provision QEMU and a gondolin image store so EQ E29 runs in the Fused EQ job (senpi#5265)

### What changed

- `.github/workflows/ci.yml`: the Fused equivalence job enables KVM when the runner exposes `/dev/kvm`, installs QEMU, caches a gondolin image store, pulls `alpine-base:latest` into it with the repository's gondolin CLI, smoke-tests one micro-VM, and exports `EQ_GONDOLIN_IMAGE_STORE` before the EQ compare.

### Why

- E29 starts the unmodified gondolin example's micro-VM offline from a pre-pulled image store; without QEMU and the store the case could not run on CI, so main's Fused EQ job stayed red and the steps after it never ran.

### Why an extension could not handle it

- The runner's system packages and job environment are set up by the workflow before any senpi process or extension starts.

### Expected merge conflict zones

- LOW: the Fused equivalence job's steps before `EQ compare against the B0 goldens`.

## 2026-11-01 - Run the Windows pair inheritance proof (#5267)

### What changed

- `.github/workflows/ci.yml`: the Windows RPC job's pair-proof step also runs `host-private-fds-pair-inherit.test.ts`, which proves from inside an ordinary child that adopted pair handles are absent while an inheritable control is visible.

### Why

- The effect of clearing the inherit flag on adopted pipe-pair handles needs a real windows-latest kernel to observe.

### Why an extension could not handle it

- CI test selection is repository configuration.

### Expected merge conflict zones

- The Windows RPC job's test steps.

## 2026-10-31 - WebView suite skips are allowed by test name per platform (senpi#4917)

### What changed

- `.github/workflows/ci.yml`: both "Require the WebView suites to have executed" steps (the `webview-kernel` matrix and `macos-combined`) replace the numeric skip budget (`win32 ? 1 : 0`) with an allowlist of full test names per platform: off macOS, the two macOS-only WebKit backend tests; on Windows, also the hung-Chrome resilience test. Any skip not on the list fails the step and is printed as an error; `passed < 10` and `failed !== 0` still fail it.

### Why

- senpi#4917: main added a macOS-only `describe.skipIf` block with two tests to `js-kernel-webview.test.ts`, so the Linux job reported `passed=18 failed=0 skipped=2` and Windows `passed=17 failed=0 skipped=3` and both failed on the budget although every test passed. A count cannot tell an expected platform skip from a new one; names can.

### Why an extension could not handle it

- The check is a CI workflow step; no extension runs in it.

### Expected merge conflict zones

- LOW: the two "Require the WebView suites to have executed" steps in `.github/workflows/ci.yml`.

## 2026-10-31 - List stream-keepalive.ts in the loop-core closure (senpi#5259)

### What changed

- `packages/agent/src/conformance/loop-core-manifest.ts`: `stream-keepalive.ts` is listed in `LOOP_CORE_MODULES`.

### Why

- `agent-loop.ts` imports it (senpi#4608), and the S06 boundary test (senpi#5002) refuses an unlisted local dependency, so main was red. The module is portable, so it belongs inside the closure.

### Why an extension could not handle it

- The loop-core boundary is a build-time conformance check on the agent package, not runtime behavior.

## 2026-10-31 - The fused-equivalence job also runs the EQ.tui comparator unit test (senpi#5180)

### What changed

- `.github/workflows/ci.yml`: the `fused-equivalence` job's unit-test step (renamed `Normalizer and TUI comparator unit tests`) also runs `.agents/skills/senpi-qa/scripts/lib/equivalence-tui-compare.test.mjs`, the contract that the EQ.tui comparator masks only the TUI header's release version.

### Why

- EQ.tui failed 0/7 on darwin-arm64 at every release because the header version was compared verbatim, and no CI job ran anything on the TUI surface. The comparator now masks that one token. The unit test runs on every PR, so the mask cannot widen or disappear unnoticed.

### Why an extension could not handle it

- CI workflow configuration, not runtime behaviour.

### Expected merge conflict zones

- LOW: the `fused-equivalence` job in `.github/workflows/ci.yml` is fork-only; upstream has no such job.

## 2026-10-31 - Run the Windows pair release-proof cases (#4898)

### What changed

- `.github/workflows/ci.yml`: the Windows RPC job's pair-proof step also runs `host-private-fds-proof-gate.test.ts`, including the compiled-runtime stale-table case.

### Why

- The stale-table and release-gate cases must run on windows-latest under the pinned Bun.

### Why an extension could not handle it

- CI test selection is repository configuration.

### Expected merge conflict zones

- The Windows RPC job's test steps.

## 2026-10-30 - Include every Python startup sidecar asset (senpi#5048)

### What changed

- `.github/workflows/ci.yml`: copy all `src/kernels/py/*.py` siblings into the isolated Windows Python host.

### Why

- Copying only `prelude.py` omitted the permission bridge and its identity dependencies, failing the compiled host at startup.

### Why an extension could not handle it

- CI constructs the isolated runtime before any extension can execute.

### Expected merge conflict zones

- LOW: the Python cold-start job's sidecar copy command.

## 2026-10-30 - Run the TUI smoke regression test in CI (senpi#4989)

### What changed

- `.github/workflows/ci.yml`: the `fused-equivalence` job's normalizer step becomes `senpi-qa harness unit tests`. It installs tmux when the runner lacks it and runs `tui-smoke.test.mjs` next to `equivalence-normalize.test.mjs`.

### Why

- senpi#4986: the regression test proving the TUI smoke waits for a real render ran nowhere in CI.

### Why an extension could not handle it

- CI workflows run outside the agent runtime.

### Expected merge conflict zones

- LOW: the normalizer test step of `fused-equivalence` in `ci.yml`.

## 2026-10-29 - Run the compiled Windows pair and old-parser controls (#4859)

### What changed

- `.github/workflows/ci.yml`: runs `host-private-fds-pair.test.ts` and `host-private-fd-inherit.test.ts` in the existing Windows RPC job, including the compiled Bun round-trip, native failure guards and frozen old-parser compatibility control on the workflow's pinned runtime.

### Why

- A Bun bump invalidates the release proof and must re-run both controls before the proof can be re-enabled.

### Why an extension could not handle it

- CI test selection is repository configuration.

### Expected merge conflict zones

- The Windows RPC job's test steps.

## 2026-10-30 - Pull-request CI runs only for PRs labelled run-full-ci (senpi#4968)

### What changed

- `.github/workflows/ci.yml`: no `pull_request` trigger. `push` (main) and `workflow_call` are unchanged. On a pull request the workflow runs only when `ci-full-label.yml` calls it.

### Why

- senpi#4968: merges are decided on a local whole-suite receipt at the exact head plus a review, so a hosted run on every PR push only held the account's shared runners, and a release job waited over an hour for one. Without a job-level gate, the required `Check and test` context stays expected on an unlabelled PR instead of passing as skipped.

### Why an extension could not handle it

- CI workflows run outside the agent runtime.

### Expected merge conflict zones

- LOW: the `on:` block and the comment above `concurrency` in `ci.yml`.

## 2026-10-30 - Install Bun for the RPC supervisor exit job (senpi#4852, part of #4845)

### What changed

- `.github/workflows/ci.yml`: the `rpc-owner-lifetime` job installs the repository's pinned Bun (1.4.4) before running the owner-lifetime regressions.

### Why

- The owner-lifetime regression now covers a Bun owner killed with SIGKILL; it spawns `bun`, which the Node-only job did not provide.

### Why an extension could not handle it

- GitHub Actions provisions the runner before the agent runtime starts.

### Expected merge conflict zones

- LOW: the setup steps of the `rpc-owner-lifetime` job in `ci.yml`.

## 2026-10-29 - Exercise all four Bun-certified suites in CI (senpi#4763)

### What changed

- `.github/workflows/ci.yml`: add client, protocol and telemetry to the workspace test selection beside server. The job already installs Bun 1.4.4.

### Why

- Root test commands discover these packages, but CI's explicit selection previously omitted three of them.

### Why an extension could not handle it

- GitHub Actions selects workspace suites outside the extension runtime.

### Expected merge conflict zones

- `.github/workflows/ci.yml`: the `test-workspaces` job's workspace selection.

## 2026-10-29 - Use Bun in direct CI type checks (senpi#4770)

### What changed

- `.github/workflows/ci.yml` and `.github/workflows/read-summary-binary-parity.yml` use `bun check --no-script --all -p` with their existing gate-harness and root projects.

### Why

- CI and the root validation script should use the same checker without invoking package scripts.

### Why an extension could not handle it

- GitHub Actions runs these commands before the agent runtime starts.

### Expected merge conflict zones

- LOW: the direct type-check steps in `ci.yml` and `read-summary-binary-parity.yml`.

## 2026-10-28 - Knip export coverage falls back to a bounded fetch of the PR head (senpi#4714)

### What changed

- `.github/workflows/ci.yml`: in the `check` job (`Static checks`), the `Knip export coverage` step still fetches a pull request's own commits with `--shallow-exclude=refs/heads/<base>` first. When that fetch fails, it now logs the fallback and fetches `refs/pull/<n>/head` with `--depth=500` into the same `origin/pr-head` ref, so `KNIP_COVERAGE_HISTORY` stays `origin/pr-head`.

### Why

- For a stacked PR whose base PR has just merged into `main`, the server refuses the `--shallow-exclude` fetch (`fatal: error processing shallow info: 4`, exit 128). Static checks then failed with no code problem (senpi#4714).

### Why an extension could not handle it

- CI workflow configuration, not runtime behavior.

### Expected merge conflict zones

- LOW: the `Knip export coverage` step in `.github/workflows/ci.yml`. Upstream pi-mono has no knip step, so on a sync keep this one.

## 2026-10-28 - CI runs the fused-path equivalence harness (senpi#4639)

### What changed

- `.github/workflows/ci.yml`: a new `fused-equivalence` job (ubuntu-latest) runs the EQ normalizer unit tests, `fused-equivalence-qa.mjs --compare --pipeline legacy --placement fused` against the linux-x64 B0 goldens (cases E01-E20), and `node-smoke-qa.mjs --compare --runtimes node,bun`; the `Check and test` fan-in needs it and lists it in its summary.

### Why

- The planned execution-pipeline work must keep today's fused-path behavior: a change to what a provider, an RPC client or the session store observes has to fail the PR that makes it (senpi#4628).

### Why an extension could not handle it

- CI workflow configuration, not runtime behavior.

### Expected merge conflict zones

- LOW: the job list and the `check-and-test` `needs` list in `ci.yml`.

## 2026-10-28 - CI builds the workspace once for the four coding-agent shards (senpi#4612)

### What changed

- `.github/workflows/ci.yml`: added the `build-coding-agent` job, which runs `npm ci --ignore-scripts`
  and `npm run build` once and uploads every `packages/**/dist` directory as a single tarball artifact
  (`workspace-dist`). The four `test-coding-agent` shards now `needs:` that job, download and untar the
  artifact, and no longer run `npm run build` themselves. Their test command, shard count (`N/4`) and
  `timeout-minutes` values are unchanged, so the set of tests that run is identical.

### Why

- Each shard rebuilt the same workspace: four identical builds per run, measured at 33-37 s each on a
  recent `main` run, on a runner pool that is congested (senpi#4610). The build is a pure function of the
  checked-out tree, so producing it once and fanning it out removes ~105 s of duplicated work per run.

### Why an extension could not handle it

- This is GitHub Actions workflow wiring; it has no runtime surface an extension could reach.

### Expected merge conflict zones

- LOW: `.github/workflows/ci.yml` around the `test-coding-agent` job. Upstream edits to that job's step
  list (install, build, test shard) would collide with the removed build step and the added
  download/restore steps.

## 2026-10-28 - Superseded pull-request runs are cancelled in two workflows (senpi#4611)

### What changed

- `.github/workflows/automation-branch-guard.yml`: a workflow-level `concurrency` group keyed by the pull request number, with `cancel-in-progress: true`. `pull_request` is the only trigger, so a newer head always replaces the older verdict.
- `.github/workflows/publish-model-catalog.yml`: a workflow-level `concurrency` group of `pr-<number>` for `pull_request` events and `run-<run_id>` for every other event, with `cancel-in-progress` evaluating to true only for `pull_request`. `workflow_run`, `schedule` and `workflow_dispatch` runs therefore each get their own group and are never cancelled; the `publish` job keeps its own R2 group.

### Why

- Every push to a PR branch left the previous head's run of these workflows executing, holding runners for a result no merge decision can use while the newest head waited behind a long queue (senpi#4609).

### Why an extension could not handle it

- CI workflow configuration, not runtime behavior.

### Expected merge conflict zones

- LOW: the block between `on:` and `permissions:` in both workflow files.

## 2026-10-27 - Windows check that the bundled Claude CLI runs a .cmd BROWSER helper (senpi#4437)

### What changed

- `.github/workflows/ci.yml`: the `claude-executable-windows` job gains a step that runs `test/anthropic-subscription-claude-cli-auth-windows.test.ts` and fails when that test did not pass (a skip counts as failure).

### Why

- The senpi#4436 design leaves open whether the bundled CLI can run a `.cmd` helper given as `BROWSER` on Windows; only a real Windows runner can say, and the answer picks the Windows default sign-in method.

### Why an extension could not handle it

- CI workflows run outside the agent runtime.

### Expected merge conflict zones

- LOW: the step list of `claude-executable-windows` in `ci.yml`.

## 2026-10-27 - CI runs the knip dead-code check (senpi#4421)

### What changed

- `.github/workflows/ci.yml`: the `check` job (`Static checks`) runs `npm run knip:check` right after `npm run check`, then fetches the base branch (and, for a pull request, its own commits) and runs `scripts/check-knip-export-coverage.mjs`.

### Why

- New dead code should fail the PR that adds it (senpi#4419), and a config change must never quietly stop knip from checking a file it checked before.

### Why an extension could not handle it

- CI workflow configuration, not runtime behavior.

### Expected merge conflict zones

- LOW: the step list of the `check` job in `ci.yml`.

## 2026-10-25 - Exercise the attachment presentation on Windows (senpi#4269)

### What changed

- `.github/workflows/ci.yml`: runs `attach.test.ts` in the Windows RPC named-pipe job and requires its assertions to execute and pass.

### Why

- `.github/workflows/ci.yml`: local socket tests alone cannot prove the native Windows pipe transport.

### Why an extension could not handle it

- `.github/workflows/ci.yml`: runner selection and test-result verification belong to CI.

### Expected merge conflict zones

- `.github/workflows/ci.yml`: the terminal endpoint test command and executed-test guard.

## 2026-10-26 - Junction and ReFS receipts for the socket-secret adapter (senpi#4375)

### What changed

- `.github/workflows/ci.yml`: job `socket-secret-native-windows` also creates two NTFS directory junctions on the fixed volume (to the WinFsp `M:` volume and to the VHDX `V:` volume) and a ReFS-formatted VHDX (`R:`), and exports `RECEIPT_JUNCTION_WINFSP`, `RECEIPT_JUNCTION_VHDX` and `RECEIPT_REFS_VHDX`. If the image cannot format ReFS, the step exports `RECEIPT_REFS_UNAVAILABLE` with diskpart's exit instead of failing the job.

### Why

- senpi#4354: the classifying handle follows reparse points, but no native receipt proved it, and the ReFS-local rule had only fake coverage.

### Why an extension could not handle it

- CI workflows run outside the agent runtime.

### Expected merge conflict zones

- LOW: the `Mount receipt fixtures` step of `socket-secret-native-windows` in `ci.yml`, if another fixture lands beside it.

## 2026-10-26 - Windows native receipts for the socket-secret adapter (senpi#4302)

### What changed

- `.github/workflows/ci.yml`: new job `socket-secret-native-windows` on `windows-latest`, gated on the platform scope and added to the `Check and test` fan-in. It installs WinFsp 2.1 and Dokany 2.3.1 from their release assets, mounts a WinFsp disk volume reporting NTFS, a WinFsp network volume, a Dokany mirror, a local SMB share (mapped and UNC) and a VHDX-mounted NTFS volume, runs `cargo test -p senpi-socket-secret` and then the ignored native receipts, and writes every `RECEIPT_` line to the job summary.

### Why

- sisyphuslabs/omo-desktop-app#4199 design receipts 27 (PID-4 kernel-session identity) and 28 (`FileFsDriverPathInformation` locality) need a real Windows kernel; fakes cannot supply them, and no VM is used.

### Why an extension could not handle it

- CI workflows run outside the agent runtime.

### Expected merge conflict zones

- LOW: the job list and the `Check and test` needs list in `ci.yml`, if another Windows job lands beside it.

## 2026-10-26 - publish-model-catalog requires a same-repository push for workflow_run runs (senpi#4344)

### What changed

- `.github/workflows/publish-model-catalog.yml`: for the `workflow_run` trigger, the `generate` job now also requires `github.event.workflow_run.head_repository.full_name == github.repository` and `github.event.workflow_run.event == 'push'`, on top of `conclusion == 'success'` and `head_branch == 'main'`; the `publish` job's `workflow_run` path requires the same two checks.

### Why

- `generate` checks out `workflow_run.head_sha`, and the branch name alone does not say which repository the triggering run belongs to (senpi#4342).

### Why an extension could not handle it

- CI workflow configuration, not runtime behavior.

### Expected merge conflict zones

- LOW: the `if:` lines of the `generate` and `publish` jobs in `publish-model-catalog.yml`.

## 2026-10-25 - Build Binaries outwaits a queued publish-only run and keeps a draft npm already shipped (senpi#4244)

### What changed

- `.github/workflows/build-binaries.yml`: the `publish-npm` job waits for the dispatched `publish-npm.yml` run through `scripts/await-dispatched-run.sh` instead of `timeout 3600 gh run watch`. The job gets `timeout-minutes: 360`, `AWAIT_MAX_SECONDS: "19800"`, `contents: read` and a sparse checkout of `scripts/`. The wait keeps going while the child is queued or in progress, prints its status each poll, and fails only when the child completes with a non-success conclusion or the ceiling passes.
- `.github/workflows/build-binaries.yml`: `publish-npm` finds the dispatched run in its own step and exposes its id as the job output `run_id`. `cleanup-draft-github-release` gets `actions: read`, checks out `scripts/` and runs `scripts/release-draft-cleanup.sh` with that run id and the `publish-npm` job result. The script asks npm for `@code-yeongyu/senpi@<version>` and keeps the draft, prints the recovery commands and exits non-zero when npm has the version or cannot be asked. When npm does not have it (E404 or an empty `npm view` result), the script still keeps the draft while the dispatched publish run is queued or in progress, succeeded, or cannot be read; without a run id it keeps the draft while any `publish-npm.yml` dispatch run has not completed or the runs cannot be listed. It deletes the draft only when no publish run was dispatched or the publish run completed without success.

### Why

On 2026.10.24-1 the dispatched publish-only run sat queued for hosted runners past the 60 minute wait, then succeeded and put all seven packages on npm. The parent had already failed, so the release publish was skipped and the cleanup deleted the staged draft. The version was on npm with no GitHub release, and recovery needed a full rebuild (senpi#4173). A parent that gives up or is cancelled while the child is still queued must not delete the draft either, because the child can still publish.

### Why an extension could not handle it

Release orchestration is repository workflow configuration, not runtime behavior an extension can reach.

### Expected merge conflict zones

- LOW: the `publish-npm` and `cleanup-draft-github-release` jobs in `build-binaries.yml`, if upstream changes how its release workflow waits on npm publishing or cleans up drafts.

## 2026-10-25 - The Windows RPC job drives a terminal control endpoint over a pipe (senpi#4267)

### What changed

- `.github/workflows/ci.yml`: the `RPC named pipes (Windows)` job's TUI step now runs the terminal endpoint suite that registers, lists, attaches and drives a terminal over a named pipe, plus the terminal socket wrong-secret suite.

### Why

- Terminal control endpoints now register on win32; the job proves it end to end instead of proving the old refusal.

### Why an extension could not handle it

- CI workflow configuration, not runtime behavior.

### Expected merge conflict zones

- LOW: the `rpc-windows` job's TUI step and its comment.

## 2026-10-25 - CI and release workflows pin Bun 1.4.4 (senpi#4223)

### What changed

- `.github/workflows/build-binaries.yml`: the `oven-sh/setup-bun` step installs Bun `1.4.4` instead of `1.4.3`, so the shipped binaries compile on 1.4.4.
- `.github/workflows/ci.yml`, `publish-npm.yml`, `releasability.yml`, `read-summary-binary-parity.yml` and `session-worker-compile.yml`: every `oven-sh/setup-bun` step installs Bun `1.4.4` instead of `1.4.3`.

### Why

CI and the release binaries must build and test on the Bun release users get. The 1.4.4 patch release needs no runtime code change here; `MIN_BUN_VERSION` and the version-gated workarounds stay as they are. The source-install security tests explicitly plant stale links after a real install instead of depending on Bun's old per-file symlink behavior. Deleted-source coverage retains both the installer's own failure and our dangling-link refusal, with the previous revision unchanged in both cases.

### Why an extension could not handle it

The toolchain version CI installs is repository workflow configuration.

### Expected merge conflict zones

- LOW: the `bun-version` lines in the six workflows above, if upstream changes its Bun pin.

## 2026-10-23 - Four coding-agent CI shards leave timeout headroom (senpi#4131)

### What changed

- `.github/workflows/ci.yml`: schedule four coding-agent test shards and use `/4` in the Vitest command, job name, and summary. Keep the required `Check and test` fan-in and the existing job and test-step timeouts. Give all four system-dependency steps a five-minute cap and use `scripts/install-ci-system-deps.sh` to bound package transfers and retry once against a different mirror, rewriting both the mirror+file list and direct sources before the retry.

### Why

- `.github/workflows/ci.yml`: three-shard jobs reached 26-30 minutes against the 30-minute job limit. Five successful runs had up to 58.8 minutes of combined test-step time; four equal shares predict 14.7 minutes per shard before setup, rather than 19.6 minutes with three. This estimate assumes equal test cost; the PR's own CI validates actual wall times.
- `.github/workflows/ci.yml`: run 40020066230 spent about 13 minutes downloading system packages from a slow Azure Ubuntu mirror. A 60-second transfer attempt and one 150-second archive.ubuntu.com retry prevent setup from consuming most of the shard budget; installation runs offline after downloads finish so a transfer timeout cannot interrupt dpkg.

### Why an extension could not handle it

- `.github/workflows/ci.yml`: CI runner partitioning is workflow configuration, outside runtime extension points.

### Expected merge conflict zones

- `.github/workflows/ci.yml`: the coding-agent shard matrix, command, name, summary, and system-dependency steps.

## 2026-10-23 - The model catalog publish keeps the last good OpenGateway catalog (senpi#4067)

### What changed

- `.github/workflows/publish-model-catalog.yml`: the `Generate model catalog JSON` step forwards `--keep-last-good-opengateway` to `generate-model-catalog`.

### Why

- `.github/workflows/publish-model-catalog.yml`: a long OpenGateway outage would otherwise turn every publish red; the dedicated OpenGateway catalog refresh workflow is the one job that fails on it.

### Why an extension could not handle it

- `.github/workflows/publish-model-catalog.yml`: workflow configuration is outside runtime extension points.

### Expected merge conflict zones

- `.github/workflows/publish-model-catalog.yml`: the `Generate model catalog JSON` step.

## 2026-10-22 - Static checks have a bounded compiler heap (senpi#4022)

### What changed

- `.github/workflows/ci.yml`: only the `Static checks` job's `Check` step sets `NODE_OPTIONS=--max-old-space-size=10240`.

### Why

- The public GitHub-hosted `ubuntu-latest` runner has 16 GB RAM. A 10 GiB old-space cap leaves 6 GiB for the OS, runner and native allocations while allowing the root compiler to exceed its exhausted default heap. The two compiler commands run sequentially.

### Why an extension could not handle it

- Runner memory limits are workflow configuration, outside runtime extension points.

### Expected merge conflict zones

- `.github/workflows/ci.yml`: the `Static checks` job's `Check` step.

## 2026-10-22 - The release job builds the senpi-grep addon before its tests (senpi#3978 follow-up)

### What changed

- `.github/workflows/publish-npm.yml`: the `release` job runs the same `Setup Rust`, `Cache Rust` and `Build native grep addon` steps as `ci.yml`'s `test-workspaces`, before `Run release`. The addon path reaches the release's `npm test` through `SENPI_GREP_NATIVE_PATH` in `$GITHUB_ENV`. The steps are skipped in `publish-only` mode, which runs no tests.

### Why

- Since #3978, `scripts/probe-native-grep.test.mjs` refuses to build the addon inside a test hook when `CI` is set, and fails with a message naming the missing `Build native grep addon` step. `ci.yml` gained that step, but the release job did not. The 2026.10.21-3 release run (39840619411) therefore failed its `npm test` with six probe-native-grep failures before tagging anything.

### Why an extension could not handle it

- Workflow steps are repository CI configuration; no runtime extension point reaches them.

### Expected merge conflict zones

- The `release` job's step list in `publish-npm.yml`, around `Run release`.

## 2026-10-22 - macOS/Windows CI jobs run on pull requests only for platform-specific diffs (senpi#3957)

### What changed

- `.github/workflows/ci.yml`: a `platform-scope` job runs `scripts/ci-platform-scope.mjs` on the PR's changed files and labels. The macOS and Windows-only jobs need it and run only when it outputs `full=true`; the ubuntu+windows matrices keep their Linux leg and add Windows only then. `Check and test` verifies its needs through the same script, which accepts `skipped` only for those jobs and only when the scope said `full=false`. The workflow is also callable (`workflow_call`), and its concurrency group is a fixed per-file prefix plus the workflow name, so a called run never cancels the PR's own run or another called workflow.
- `.github/workflows/read-summary-binary-parity.yml`, `.github/workflows/session-worker-compile.yml`: the same scope job decides the macOS/Windows matrix legs; both also run on pushes to main with their PR paths, and are callable. Their concurrency groups use their own fixed prefix plus the workflow name; main pushes get one group per commit and are never cancelled.
- The classifier also counts `packages/coding-agent/src/modes/rpc/**` and every file a macOS/Windows job of the classified workflow names in its steps (the suites it runs), read from the workflow file itself, so editing a Windows-tested suite still runs Windows.
- `.github/workflows/session-worker-compile.yml` also gets a per-PR concurrency group (workflow + PR number, cancel in progress for PRs) so a new push cancels the superseded run.
- `.github/workflows/ci-full-label.yml`: the `run-full-ci` label calls the three workflows in full on the labelled PR.

### Why

- Hosted macOS and Windows runners have little concurrency, and every PR ran about a dozen jobs on them, so PRs queued behind each other on platform runners even when they changed no platform code. Pushes to main still run the full set, so a platform regression surfaces right after merge.

### Why an extension could not handle it

- Workflow triggers and job conditions are repository CI configuration; no runtime extension point reaches them.

### Expected merge conflict zones

- The `on:` and `concurrency:` blocks of `ci.yml`, the `needs`/`if` lines of its macOS/Windows jobs and matrices, and the `Check and test` verify step.

## 2026-10-21 - The combined macOS job keeps base per-step caps (senpi#3939)

### What changed

- `.github/workflows/ci.yml`: in `macos-combined`, the process-kernel and WebView suite steps go back to their base `timeout-minutes: 12` (from 20). The job cap drops from 115 to 99, the sum of the suite step caps plus 10 minutes of setup margin. The "Require the WebView suites to have executed" step runs only when the WebView suite step passed, as it did on base.

### Why

- `.github/workflows/ci.yml`: with 20-minute caps, a hung process-kernel suite held the scarce hosted macOS runner 8 minutes longer than before #3910. After a failed WebView suite, the executed check only added a second red step or a JSON read error.

### Why an extension could not handle it

- `.github/workflows/ci.yml`: step timeouts and conditions are repository CI configuration.

### Expected merge conflict zones

- `.github/workflows/ci.yml`: the `macos-combined` job's `timeout-minutes` lines and the WebView executed-check condition.

## 2026-10-22 - Script tests get the senpi-grep addon from one CI build step (senpi#3978)

### What changed

- `.github/workflows/ci.yml`: `test-workspaces` sets up Rust with the Rust cache and builds the senpi-grep N-API addon once ("Build native grep addon"), exporting `SENPI_GREP_NATIVE_PATH` through `$GITHUB_ENV` before both script-test steps.

### Why

- `.github/workflows/ci.yml`: the script tests built the addon inside a test hook (a cold release Rust build with a 300 s timeout) on every run. On a slow runner it timed out and turned main red at 69396c732a (`spawnSync npm ETIMEDOUT`).

### Why an extension could not handle it

- `.github/workflows/ci.yml`: CI steps are repository configuration.

### Expected merge conflict zones

- None expected: the change is local to this repository's CI and test scripts.

## 2026-10-21 - One macOS runner executes all five CI suites (senpi#3130)

### What changed

- `.github/workflows/ci.yml`: `macos-combined` replaces the macOS legs of WebView, process kernel, RPC supervisor exit, terminal tools and Inspector handoff. One pinned checkout/toolchain setup, install and workspace build serve independent suite steps with their own temp snapshots/checks, execution assertions, diagnostics and timeouts. The required `Check and test` fan-in includes the combined job; Linux and Windows matrix legs stay unchanged.

### Why

- `.github/workflows/ci.yml`: five macOS jobs per head saturate the hosted runner quota. Combining them reduces the CI workflow to one macOS job without skipping coverage. Process kernel, terminal tools and Inspector handoff on macOS intentionally become required through the combined job; their remaining matrix legs are not added to the fan-in. WebView runs last because stopped/killed Chrome tests can wedge hosted macOS runners (#2290).

### Why an extension could not handle it

- `.github/workflows/ci.yml`: runner allocation and required-status wiring are repository CI configuration.

### Expected merge conflict zones

- `.github/workflows/ci.yml`: the five OS matrices, combined job and `check-and-test` needs/summary lists.

## 2026-10-19 - CI runs the tool child's Job Object containment tests on Windows (senpi#3566)

### What changed

- `.github/workflows/ci.yml`: a `tool-child-windows` job (`Tool child Job Object (Windows)`, `windows-latest`, Bun `1.4.3`) runs the tool child's Windows containment tests (`windows-job.win32.test.ts`, `launch-barrier.win32.test.ts`, `child-containment.test.ts`, `windows-breakaway.test.ts`, `windows-command-line.test.ts`) under Bun between the OS-temp snapshot and check steps. A follow-up step fails the job unless both real-kernel files executed and every test in them passed, because a suite that skips itself exits 0. The job is listed in the `Check and test` fan-in.

### Why

- The tool child holds every command it launches in a Windows Job Object through `bun:ffi` calls into kernel32. Those tests skip themselves under Node and on other platforms, so no existing job ran them against the real kernel.

### Why an extension could not handle it

- CI jobs are repository workflow configuration.

### Expected merge conflict zones

- LOW: the new job block and the `Check and test` `needs` list.

## 2026-10-18 - CI runs the main-screen wheel and ask-user hint tests on Windows (senpi#3604)

### What changed

- `.github/workflows/ci.yml`: a `tui-mouse-windows` job (`TUI mouse wheel and hint (Windows)`, `windows-latest`) runs `packages/tui/test/tui-main-screen-mouse.test.ts` and `packages/coding-agent/test/suite/ask-user-widget-mouse.test.ts` between the OS-temp snapshot and check steps, and is listed in the `Check and test` fan-in.

### Why

- Main-screen mouse tracking is gated on `WT_SESSION` on win32, and the reporter of #3604 was on Windows Terminal. The wheel-yield state machine and the Shift selection hint need a Windows run, which no other job covered.

### Why an extension could not handle it

- CI jobs are repository workflow configuration.

### Expected merge conflict zones

- LOW: the new job block and the `Check and test` `needs` list.

## 2026-10-17 - CI and release workflows pin Bun 1.4.3

### What changed

- `.github/workflows/build-binaries.yml`: the `oven-sh/setup-bun` step installs Bun `1.4.3` instead of `1.4.2`.
- `.github/workflows/ci.yml`, `publish-npm.yml`, `releasability.yml`, `read-summary-binary-parity.yml` and `session-worker-compile.yml`: every `oven-sh/setup-bun` step installs Bun `1.4.3` instead of `1.4.2` (senpi#3078).

### Why

Bun 1.4.3 carries the idle-GC fixes oven-sh/bun#43681 and oven-sh/bun#43174: idle JS threads, Workers included, now run their own full collections. CI and the release binaries must build and test on the runtime users get. The codemode kernel's own idle collection (#2261) already gates itself to Bun `<1.4.3` and Node, so on 1.4.3 it no longer runs.

### Why an extension could not handle it

The toolchain version CI installs is repository workflow configuration.

### Expected merge conflict zones

- LOW: the `bun-version` lines in the six workflows above, if upstream changes its Bun pin.


## 2026-10-13 - Catalog refresh branches regenerate on main data changes and refuse hand commits (#3243)

### What changed

- `.github/workflows/opengateway-catalog-refresh.yml`: also runs on a push to `main` that touches `packages/ai/src/providers/data/**`, so the refresh branch is regenerated on top of the new main (or its PR closed when main already matches the gateway).
- `.github/workflows/automation-branch-guard.yml` (new): on a pull request from `automation/opengateway-catalog-refresh`, `scripts/check-bot-branch-commits.mjs` fails when any commit between base and head was not written by the bot (`actions@github.com`), including a hand merge of main.
- Review delta (Opus on a73f822521): the guard refuses a PR whose head repository is not this one (a fork can reuse the branch name), and runs the checker from the base commit, not the branch under review. The checker compares real file URLs to decide it was started directly, because a hand-built `file://` URL missed paths with spaces or symlinks and then exited 0 without checking. It requires both the author and committer email to be the bot's and passes `--end-of-options` before the range. `scripts/check-bot-branch-commits.test.mjs` adds two cases, a person-committed bot commit and a start through a symlinked path with a space, and both fail on the reviewed script.
- Delta review nits (Opus on 393e302e74): the workflow comments now say that running the checker from the base commit protects the script, not the workflow file. A pull request can still edit or delete the workflow, because GitHub reads it from the PR's merge ref, so the guard stops accidents, not forgery, and only a required check makes a missing guard fail.

### Why

- `.github/workflows/opengateway-catalog-refresh.yml`: #3243 was opened at 01:55Z; #3248 and #3256 then refreshed the catalog on main, and a hand merge of main into the bot branch kept the branch's older manifest and `opengateway.json` over the newer data. That left a manifest `check:model-data` rejects and put `maxTokens` 943718 back to 393216, under a title that still read as a routine refresh. Regenerating on main data changes keeps the branch current without hand edits; the guard keeps a hand-edited branch from merging.

### Why an extension could not handle it

- CI workflow configuration, not runtime behavior.

### Expected merge conflict zones

- The `on:` block of `.github/workflows/opengateway-catalog-refresh.yml`.

## 2026-10-13 - Catalog drift is advisory in the releasability gate

### What changed

- `.github/workflows/releasability.yml`: the `Model catalog regeneration` job reports generated drift as a warning (`Report generated drift`) instead of failing the job; the warning step prints the catalog diff (first 400 lines) and the step summary says the drift is advisory, with the changed files in a details block. Regeneration, the Claude-id check, static checks, build and both test suites against the regenerated catalog still fail the job.

### Why

- `.github/workflows/releasability.yml`: provider listings and prices move within hours, so the committed catalog went stale between the regeneration commit and the end of the gate's ~50 min test step repeatedly on 2026-10-13: three data-only PRs and two blocked release cuts, each needing another gate run. `scripts/release.mjs` already regenerates the catalog, commits any change to main and waits for that commit's green CI before tagging, so drift never ships; the gate only needs to prove the regenerated catalog builds and passes tests.

### Why an extension could not handle it

- CI workflow configuration, not runtime behavior.

### Expected merge conflict zones

- The drift steps of the `model-catalog-regen` job in `.github/workflows/releasability.yml`.

## 2026-10-12 - Retire Codex app-server compatibility (senpi#3167)

### What changed

Replace the retired app-server daemon job target with the shared process identity suite on Windows.

- `.github/workflows/ci.yml`

### Why

The executable Codex compatibility layer is being removed. Shared Native runtime behavior and historical records must remain independent of that layer.

### Why an extension could not handle it

These host contracts, import paths and build or verification targets belong to the repository; an extension cannot retire them.

### Expected merge conflict zones

The listed paths, especially command dispatch, mode unions and process identity imports. Keep the supported runtime branches and the shared utility behavior.

## 2026-10-12 - The Windows zip install fails in its own step when Chocolatey is down (senpi#3088)

### What changed

- `.github/workflows/ci.yml`: the `Install archive tool` step of the `Compiled extensions (Windows)` job retries `choco install zip` up to four times with a short backoff and fails the step unless `zip` is on PATH afterwards, naming the likely cause.

### Why

- `.github/workflows/ci.yml`: when the Chocolatey community feed returns 503, `choco install` reports "installed 0/0 packages" and exits 0, so the job continued until `scripts/build-binaries.sh` failed with `zip: command not found` (exit 127) inside an unrelated test, sending reviewers to the PR's code.

### Why an extension could not handle it

- `.github/workflows/ci.yml`: CI tool installation is repository configuration.

### Expected merge conflict zones

- `.github/workflows/ci.yml`: the `Install archive tool` step of the `compiled-extensions-windows` job.

## 2026-10-10 - Test-run temporary storage has an owner (senpi#3064)

### What changed

- `.github/workflows/ci.yml`, `.github/workflows/releasability.yml`: test invocations use scripts/run-tests.mjs so TMPDIR/TEMP/TMP are scoped before the test runtime starts and cleaned after exit.
- `.github/workflows/ci.yml`, `.github/workflows/releasability.yml`: every test job snapshots the OS temp directory before its first test step and runs final teardown/check with `always()` when that snapshot succeeded. Unowned leftovers fail the job and are named; snapshots live under gitignored local-ignore.
- `.github/workflows/ci.yml`, `.github/workflows/releasability.yml`: snapshot setup explicitly exports a creator-owned cleanup journal. Final teardown retires only recorded run roots before checking for unowned residue, including a run root recreated by late Windows child activity.
- `.github/workflows/ci.yml`, `.github/workflows/releasability.yml`: exported TMPDIR/TEMP/TMP make the job's count an exclusive measurement, not a count of unrelated host daemons. Final teardown removes its own job parent and restores the host temp environment before post-job actions.
- `.github/workflows/ci.yml`: the real CLI recovery self-test added on main also runs inside the temp owner, between snapshot setup and an always-run final count, before the workspace build.

### Why

- Vitest SSR copies and interrupted fixture writes must not accumulate in the OS temp directory.

### Why an extension could not handle it

- Test-process bootstrap is repository tooling, before runtime extensions load.

### Expected merge conflict zones

- Test command arguments and runtime selection; preserve existing reporters, shards and test filters.

## 2026-10-11 - Require the real CLI text-tool recovery self-test (senpi#3109)

### What changed

- `.github/workflows/ci.yml`: the Ubuntu `Static checks` job runs the 22-assertion Anthropic real-CLI mock-loop self-test with a five-minute timeout. The existing required `Check and test` fan-in includes this job; the step has no skip condition or failure tolerance.

### Why

- `.github/workflows/ci.yml`: the leaked-call scenario stopped declaring its scripted shell tool after eval-only routing became the default, but no CI step ran it. The scenario now selects the direct `bash` tool surface explicitly. This required self-test covers complete and truncated leaked calls, the Anthropic API round-trip, credential isolation, sandbox cleanup, and command dispatch.

### Why an extension could not handle it

- `.github/workflows/ci.yml`: required checks and their failure propagation are repository CI configuration.

### Expected merge conflict zones

- `.github/workflows/ci.yml`: the `check` job's steps between static validation and the workspace build.

## 2026-10-10 - A failing WebView suite prints its vitest output (senpi#3092)

### What changed

- `.github/workflows/ci.yml`: the `Run eval kernel WebView suites (Bun)` step captures the background suite's exit status with `wait "$suite" || status=$?` instead of a bare `wait` followed by `status=$?`, then prints the vitest output and exits with that status.

### Why

- `.github/workflows/ci.yml`: the step runs under `bash -eo pipefail` (GitHub `shell: bash` default), so a failing `wait` ended the step before `cat "$out"`. A failing suite showed no test output at all (seen on PR #3091), only the hang path printed it.

### Why an extension could not handle it

- `.github/workflows/ci.yml`: CI step scripting is repository configuration.

### Expected merge conflict zones

- `.github/workflows/ci.yml`: the WebView step's `run` script in the eval-kernel WebView job.

## 2026-10-10 - Bash-tool grandchildren stay console-free on Windows, and a known upstream window is documented (omo#7691)

### What changed

- `.github/workflows/ci.yml`: a new job, `bash-grandchild-console-windows` (`Bash grandchild consoles (Windows)`), runs `test/bash-grandchild-console-windows.test.ts` on `windows-latest` with the JSON reporter. A following step fails unless all 12 cases ran, and prints the raw console-probe measurements. The required `Check and test` fan-in includes the job.

### Why

- `.github/workflows/ci.yml`: omo#7691 reported focus-stealing console windows from bash-tool commands. The suite proves on a real Windows runner that a bash command's node and its children stay console-free in every common launch shape, with a no-windowsHide control that must show a window. It also documents firebase-tools' detached shell spawn (firebase/firebase-tools#11261), which opens a window that no flag on senpi's spawn can reach. Only a Windows runner can measure console windows.

### Why an extension could not handle it

- `.github/workflows/ci.yml`: runner selection and required-status fan-in are repository CI configuration.

### Expected merge conflict zones

- `.github/workflows/ci.yml`: job definitions, the `check-and-test.needs` array and its summary list.

## 2026-10-10 - POSIX supervisor exit tests run on Linux and macOS (senpi#3054)

### What changed

- `.github/workflows/ci.yml`: the `rpc-owner-lifetime` matrix runs the owner-lifetime, owner-review, child-exit, missing-compiler and legacy-drain regressions on `ubuntu-latest` and `macos-latest`. A compiler preflight fails explicitly when `cc` is absent; tests compile the native exit waiter on demand. The required `Check and test` fan-in includes this matrix. Windows is excluded from this POSIX job.

### Why

- `.github/workflows/ci.yml`: the normal coding-agent shards cover Linux only. The kqueue branch also needs macOS coverage, and a missing C compiler must fail rather than silently skipping exit observation.

### Why an extension could not handle it

- `.github/workflows/ci.yml`: runner selection, compiler availability and required-status fan-in are repository CI configuration.

### Expected merge conflict zones

- `.github/workflows/ci.yml`: job definitions, the `check-and-test.needs` array and its summary list.

## 2026-10-09 - The changelog gate audits the whole tree against the upstream pin (senpi#3006)

### What changed

- `.github/workflows/changelog-gate.yml`: a new step, "Audit changes.md coverage against the upstream pin", runs `node scripts/audit-changes-md.mjs` after the per-PR gate in the same job. The job already checks out the PR head with `fetch-depth: 0`, so the pinned upstream commit is present; the audit exits 1 when any upstream-owned production path is uncovered by its exact nearest changes.md tracker.

### Why

The per-PR gate (`scripts/check-pr-changelog.mjs`) sees only the PR's own diff, so it cannot catch a newly added nearest changes.md tracker that shadows coverage a parent tracker already provided — the senpi#2895 shape that left 43 paths uncovered (senpi#3006). The repository-wide audit sees exactly that state; running it on every pull request keeps the next shadowing tracker from merging.

### Why an extension could not handle it

CI job composition is repository workflow configuration.

### Expected merge conflict zones

- LOW: the changelog-gate steps list, if upstream ever grows an equivalent job.

## 2026-10-08 - Every main commit gets its own CI run, never cancelled or replaced by a later merge (senpi#2960)

### What changed

- `.github/workflows/ci.yml`: the concurrency group is `ci-${{ github.event_name == 'pull_request' && github.ref || github.sha }}` (was `ci-${{ github.ref }}`), and `cancel-in-progress` is `${{ github.event_name == 'pull_request' }}` (was `true`). A pull request keeps one group per ref, so a newer push or restack still cancels the run it supersedes. Each `main` push gets a group of its own, so its run starts at once and is never cancelled, queued or replaced by a later merge. `scripts/ci-concurrency.test.mjs` evaluates the group and the cancel flag for two `main` commits and two pushes to one pull request.

### Why

Since senpi#2945 the release's test evidence is the release commit's green "Check and test" run. With one group for `main`, a merge during a release cancelled that run, or, with cancel-in-progress off, left it waiting behind the previous run and let a later merge replace it before it started. Either way the release lost its evidence and timed out; two merges in one window made the release miss its 40-minute window twice.

### Why an extension could not handle it

The CI concurrency policy is repository workflow configuration.

### Expected merge conflict zones

- The `concurrency:` block at the top of `ci.yml`.

## 2026-10-05 - The process-mode kernel suite runs on Linux and macOS (codemode plan node 17)

### What changed

- `.github/workflows/ci.yml`: a new job, `process-kernel` (`Eval kernel process isolation (ubuntu-latest)` and `(macos-latest)`), runs `test/js-process-kernel.test.ts` with the JSON reporter on both platforms. A following step fails unless the suite ran (at least 30 passed, none failed, and on macOS only the Linux-only subreaper case skipped) and no `process-entry.js` child was left behind with ppid 1.

### Why

- Process mode could not start on Linux at all (a spawn's stdout is a socket there, and the entry reopened it by path), and no CI run caught it: the suite never ran on macOS, and the PR that added it was stacked, so it got no test workflow (#2759). A platform where the kernel child cannot start must fail a check instead of shipping.

### Why an extension could not handle it

- This is CI configuration.

### Expected merge conflict zones

- LOW: the job list in `ci.yml`, where the new job sits before `python-kernel-windows`.

## 2026-10-05 - CI runs on pull requests to any branch (senpi#2759)

### What changed

- `.github/workflows/ci.yml`: the `pull_request` trigger no longer filters on `branches: [main]`, so a pull request stacked on another feature branch runs the same CI as one that targets `main`. The existing concurrency group (`ci-${{ github.ref }}`, which is `refs/pull/<n>/merge` for a pull request) with `cancel-in-progress` keeps one run per pull request.

### Why

- A stacked pull request ran no test workflow, so its code could look reviewed while it had never run in CI. The process-mode kernel in #2706 could not start on Linux and nothing caught it.

### Why an extension could not handle it

- This is CI configuration.

### Expected merge conflict zones

- LOW: the `on:` block at the top of `ci.yml`.

## 2026-10-04 - The Windows Python job checks that environment installs stay inside the revision (codemode plan node 14)

### What changed

- `.github/workflows/ci.yml` (`python-kernel-windows`): a new step runs the environment tests for pip's config file and staged revisions with the JSON reporter, and fails unless the pip-config test actually ran and passed.

### Why

- pip skips every config file only when `PIP_CONFIG_FILE` equals Python's `os.devnull`, which is `nul` on Windows. A string check on another OS can't prove that, and a skipped test must not count as a pass.

### Why an extension could not handle it

- This is CI configuration.

### Expected merge conflict zones

- LOW: the `python-kernel-windows` job's step list.

## 2026-10-04 - The Windows Python job runs the kernel-tool suites (codemode plan node 11)

### What changed

- `.github/workflows/ci.yml` (`python-kernel-windows`): a new step runs `test/py-kernel-tools.test.ts`, `test/kernel-tools-registry.test.ts` and `test/kernel-tools-reentrancy.test.ts` with the JSON reporter, and the next step fails unless they all ran: no failures, no skips, and at least 15 Python kernel-tool cases passed.

### Why

- Python kernel tools serve callbacks on threads beside a runner whose interrupt is SIGTERM-only on Windows; the plan requires those suites to run on Windows, and a skipped suite must not count as a pass.

### Why an extension could not handle it

- This is CI configuration.

### Expected merge conflict zones

- LOW: the `python-kernel-windows` job's step list.

## 2026-10-03 - codemode-gate checks out full history to review baseline changes (senpi#2452)

### What changed

- `.github/workflows/ci.yml`: the `codemode-gate` job's checkout step sets `fetch-depth: 0`.

### Why

- The eval gate now reads `packages/senpi-codemode/test/gate/baseline.json` at the pull request's merge base and requires every baseline cell the PR edits or removes to be listed with a reason. A shallow checkout cannot resolve the merge base, and the gate fails closed when it cannot, so the job needs full history.

### Why an extension could not handle it

- Checkout depth is CI workflow configuration evaluated before any Senpi runtime or extension loader exists.

### Expected merge conflict zones

- LOW: the `codemode-gate` job's checkout step in `.github/workflows/ci.yml`.

## 2026-10-03 - The release body includes every published package's notes (senpi#2585)

### What changed

- `.github/workflows/build-binaries.yml`: the `release-notes.mjs extract` step passes `--published`, so `RELEASE_NOTES.md` holds the section of every published package (the workspace packages in `scripts/registry-packages.mjs`), coding-agent first, each under its published name (`scripts/changes.md` records the extractor change). A newly published package is included without editing the workflow.

### Why

- The step named no changelog, so the extractor's coding-agent default was the whole release body and the other packages' notes and contributor credits were dropped.

### Why an extension could not handle it

- The release body is produced by the tag workflow, outside any runtime.

### Expected merge conflict zones

- LOW: the `release-notes.mjs extract` command in the `build-binaries.yml` release-assets step.

## 2026-10-02 - The WebView job runs the readiness regression and prints the readiness log (senpi#2353)

### What changed

- `.github/workflows/ci.yml` (`webview-kernel`): the Vitest step adds `test/js-kernel-webview-readiness.test.ts` (a Chrome launch whose CDP attach never completes fails fast or is relaunched, with no Chrome left), sets `SENPI_WEBVIEW_READINESS_LOG`, runs it under a 9-minute watchdog inside the step (the suite's partial verbose output, the live Chrome/Bun process list and the readiness log are printed before the step fails) plus a 12-minute step timeout, with the `verbose` and `hanging-process` reporters; a new always-run step prints the readiness log, one line per Chrome launch with its attach time or the stalled phase.

### Why

- The intermittent Windows WebView failure was silent about where a launch stuck, and a hung suite ran into the job timeout, whose cancellation discards the job log; the job now fails the step instead, keeps its log, shows the readiness of every launch on every OS, and runs the regression for the stalled attach where a real Chrome is available.

### Why an extension could not handle it

- Which suites the WebView runners execute, and what they print, belong to the workflow.

### Expected merge conflict zones

- LOW: the `webview-kernel` Vitest file list and its step list.

## 2026-10-01 - Session gateway Windows parity suites run, by name, in `rpc-windows` (senpi#2328)

### What changed

- `.github/workflows/ci.yml` (`rpc-windows`): every vitest step runs with `--reporter=verbose`, and two steps are added: `test/suite/rpc-endpoint-registry.test.ts` (endpoint.json `registry_version`/`endpoint_kind` read back on Windows paths) and `test/suite/interactive-session-control-win32.test.ts` (an interactive TUI on win32 starts, its endpoint request answers `unsupported_platform`, and nothing is registered). The socket-transport and win32 TUI steps also write a JSON report, and a final step fails the job unless both files executed with every test passed, so the win32-only named-pipe wrong-secret case and the TUI suite cannot pass by being skipped.

### Why

- The session gateway is POSIX-only, so its Windows contract is refusal plus registry compatibility. Those suites never ran on Windows, and the default dot reporter printed only per-file counts, so a Windows-only case could not be shown to have run rather than been counted.

### Why an extension could not handle it

- Which suites the Windows runner executes, and how it reports them, belong to the workflow.

### Expected merge conflict zones

- LOW: the `rpc-windows` step list.

## 2026-10-01 - Windows Python bootstrap is a required CI gate (senpi#2452)

### What changed

- `.github/workflows/ci.yml` adds the `python-kernel-windows` job with slow/hung startup regressions and a compiled Python host exercising cold and warm cells on `windows-latest`. The `Check and test` fan-in requires that job and includes its result in the workflow summary.

### Why

- A healthy cold packaged interpreter can exceed the previous five-second readiness deadline. Linux-only runtime coverage cannot detect Windows bootstrap and sidecar failures.

### Why an extension could not handle it

- Required Windows runner coverage and the repository's CI fan-in belong to the workflow.

### Expected merge conflict zones

- LOW: the Python bootstrap job near `webview-kernel` and the `Check and test` needs list.

## 2026-10-01 - CI fails when the build rewrites a committed dist file (senpi#2484)

### What changed

- `.github/workflows/ci.yml` (Static checks): after `npm run build`, `git diff --exit-code` over every tracked `packages/*/dist/*` file.

### Why

- `packages/ai/dist/cli.js` and `packages/coding-agent/dist/cli.js` are committed bin stubs that the build overwrites. The upstream sync changed `packages/ai/src/cli.ts` without refreshing its stub, and the publish workflow's release step then aborted on the dirty tree. The new step reports that drift on the PR instead.

### Why an extension could not handle it

- CI workflow.

### Expected merge conflict zones

- LOW: the Static checks job steps after `Build workspace package entries`.

## 2026-09-30 - Drop the duplicate Rust manual PTY QA step (senpi#2447)

### What changed

- `.github/workflows/native-prebuilds.yml`: the "Rust manual PTY QA" step is removed.

### Why

- The preceding `cargo test -p senpi-pty --locked` step already runs `crates/senpi-pty/tests/manual_qa.rs`, because it is an integration test of the crate, so CI ran it twice.
- The file stays as the manual QA harness `crates/senpi-pty/AGENTS.md` names.

### Why an extension could not handle it

- Repository scripts, CI and native crate test code.

### Expected merge conflict zones

- LOW: the senpi-pty steps of `native-prebuilds.yml`.

# changes

## 2026-09-30 - Nightly Check job installs Bun for check:bun-lock (senpi#752)

### What changed

- `.github/workflows/releasability.yml`: the `Check (main, no autofix)` job gains the `Setup Bun` step (bun 1.4.2, the SHA-pinned `oven-sh/setup-bun` ci.yml uses) between `Install dependencies` and `Check`.

### Why

- `npm run check` runs `check:bun-lock` since senpi#2352, which needs bun to regenerate `bun.lock`; ci.yml's `Static checks` installs Bun, the nightly job did not, so it failed with `bun is required to regenerate bun.lock: spawnSync bun ENOENT` on every run from 2026-09-30.

## 2026-09-30 - Node bundle CI step runs the Bun provider-coverage and compiled provider-probe files (senpi#2447)

### What changed

- `.github/workflows/ci.yml`: the `Node bundle isolation and RPC smoke` step also runs `scripts/bun-bundle-provider-coverage.test.ts` and `scripts/compiled-provider-probe.test.ts`.

### Why

- Both files carry real provider-reachability and compiled-binary auth assertions, but no job, package script or doc ran them: they are Bun `.ts` files outside the `scripts/*.test.mjs` glob behind `npm run test:scripts`. The coverage file needs the canvas rebuild that this job already does before the step.

### Why an extension could not handle it

- CI workflow.

### Expected merge conflict zones

- LOW: the steps between `Install dependencies` and `Check` in `releasability.yml`.

- LOW: the `Node bundle isolation and RPC smoke` step in `ci.yml`.

## 2026-09-30 - Sync with upstream v0.99.1 (6a4af07d6): manifests, build and check scripts

### What changed

- `.github/workflows/publish-model-catalog.yml`: `.github/workflows/publish-model-catalog.yml`: adopted the `scripts/model-catalog-protocol.ts` path trigger.

### Why

- The fork builds through `scripts/build-all.mjs` and runs sources with tsx (D-11); upstream's plain-node source execution and TypeScript-7 script rewrites are mechanism changes the fork already covers.
- Upstream codemode, MCP, tool-search and durable are excluded (D-2, D-7), so their workspace packages, dependencies, build phases, tsconfig/vitest aliases and smoke checks stay out.
- The `openai` 6.26.0 hold had no failing check behind it and the adopted upstream OpenAI adapters target 7.19.0 (D-10).
- chord follows upstream 0.99.1 with exact pins (D-12, check:pinned-deps).

### Why an extension could not handle it

Workspace manifests, tsconfig and build/check scripts are repository build infrastructure, outside any runtime extension.

### Expected merge conflict zones

Every path listed above conflicts again where upstream edits the hunks named in its line; the fork-kept constructs named there are the anchors to preserve.

## 2026-09-30 - Codemode behavior regression gate (senpi#2452)

### What changed

- `.github/workflows/ci.yml`: add the `codemode-gate` job with all five required runtime legs, a frozen behavior baseline, package contracts, harness typechecking, and a JSON report artifact. Its build wrapper records input hashes, including the source file set, so a deleted source cannot be measured against stale workspace output.

### Why

- Codemode changes need exact checks for legacy prompt, schema, helper, lifecycle, and import behavior without relying on wall-clock timings. The import census is scoped through measured parent edges and the loader's virtual module tables; host-only imports do not turn the codemode job red.

### Why an extension could not handle it

- CI workflow.

### Expected merge conflict zones

- LOW: the new `codemode-gate` job in `ci.yml`.

## 2026-09-29 - Model catalog publish runs only in the upstream repository (senpi#1522)

### What changed

- `.github/workflows/publish-model-catalog.yml`: the `publish` job runs only when `github.repository` is `badlogic/pi-mono`, and a new `Check R2 credentials` step skips the R2 upload with a notice when the access key or secret is empty. The `generate` job still builds and validates the catalog in every repository.

### Why

- The upload targets the upstream pi-artifacts R2 bucket, and this fork has no credentials for it, so every scheduled run inside the publication window failed at `aws s3 cp` with `Unable to locate credentials`.

### Why an extension could not handle it

- CI workflow.

### Expected merge conflict zones

- LOW: the `publish` job `if:` line and the steps before `Publish model catalog to R2` in `publish-model-catalog.yml`.

## 2026-09-29 - Node bundle CI step runs the reinstall regression file (senpi#2358)

### What changed

- `.github/workflows/ci.yml`: the `Node bundle isolation and RPC smoke` step also runs `scripts/node-bundle-reinstall.test.ts`, which replaces the installed package with a different build under a running RPC session and requires the next prompt to succeed under Node and Bun.

### Why

- A session started before a global reinstall died at its next lazy chunk import; the test keeps the runtime snapshot that prevents it from regressing.

### Why an extension could not handle it

- CI workflow.

### Expected merge conflict zones

- LOW: the `Node bundle isolation and RPC smoke` step in `ci.yml`.

## 2026-09-29 - Static checks install Bun for the bun.lock drift gate (senpi#2352)

### What changed

- `.github/workflows/ci.yml`: the `Static checks` job sets up Bun 1.4.2 before `npm run check`, which now runs `check:bun-lock`.

### Why

- `check:bun-lock` resolves bun.lock with Bun in an isolated island and fails when a fresh `bun install` would rewrite it; the job had no Bun.

### Why an extension could not handle it

- CI workflow.

### Expected merge conflict zones

- LOW: the `Static checks` job steps in `ci.yml`.

## 2026-09-29 - Node bundle CI step runs the Cursor exec regression file (senpi#2334)

### What changed

- `.github/workflows/ci.yml`: the `Node bundle isolation and RPC smoke` step also runs `scripts/node-bundle-cursor-exec.test.ts`, which drives the built CLI under Node and Bun with an exec-channel provider and checks the tool call runs once.

### Why

- The double execution only exists in the built bundle, where `chunks/cursor-agent.js` carries its own module copies; source-level tests cannot see it.

### Why an extension could not handle it

- CI workflow.

### Expected merge conflict zones

- LOW: the `Node bundle isolation and RPC smoke` step in `ci.yml`.

## 2026-09-28 - WebView CI step runs the orphaned-launch regression file (senpi#2272)

### What changed

- `.github/workflows/ci.yml`: the `webview-kernel` job's vitest command also lists `test/js-kernel-webview-launch.test.ts`, the real-Chrome regression for a launch whose kernel is released mid-launch.

### Why

- The test lives in its own file so it runs in a process no earlier test has stopped or killed Chrome in: inside the resilience file it wedged GitHub's macOS runners (bisected in #2272; root cause tracked in #2290). The executed-suites check still requires at least 10 passed tests.

### Why an extension could not handle it

- CI workflow.

### Expected merge conflict zones

- LOW: the `Run eval kernel WebView suites (Bun)` step in `ci.yml`.

## 2026-09-28 - Windows CI job for durable scheduled prompts (senpi#2216)

### What changed

- `.github/workflows/ci.yml`: a `schedule-windows` job builds the workspace entries and runs `test/suite/schedule-runner.test.ts`, `schedule-extension.test.ts` and `schedule-cli.test.ts` on windows-latest, and is added to the `Check and test` fan-in and its summary.

### Why

- The coding-agent test job is Linux-only and the POSIX CLI suite is skipped on Windows, so rename claims, runner leases, ungated delivery locks, `taskkill` timeouts and `cmd.exe` `--exec` hooks had no coverage on the platform where they behave differently (the quoted `--exec` bug was found by this job).

### Why an extension could not handle it

- CI workflow.

### Expected merge conflict zones

- LOW: the job list before `rpc-windows` and the `check-and-test` `needs` list and summary in `ci.yml`.

## 2026-09-28 - Cross-OS CI job for eval-kernel Bun.WebView (senpi#2248)

### What changed

- `.github/workflows/ci.yml`: a `webview-kernel` job runs the Bun-only `senpi-codemode` WebView suites (`js-kernel-webview*.test.ts`) under `bunx --bun vitest` on ubuntu-latest, windows-latest and macos-latest, fails when the JSON report shows they were skipped instead of executed (one Windows skip allowed: the `SIGSTOP` case), and is added to the `Check and test` fan-in.

### Why

- Chrome-backed WebViews from eval cells go through the main-thread service; only a Bun run with a real Chrome on each OS proves it, and Windows (the reported platform) has no other coverage.

### Why an extension could not handle it

- CI workflow.

### Expected merge conflict zones

- LOW: the job list before `test-workspaces` and the `check-and-test` `needs` list and summary in `ci.yml`.

## 2026-09-28 - Native prebuilds no longer build the desktop engine (senpi#2128)

### What changed

- `.github/workflows/native-prebuilds.yml`: the desktop engine build, staging assertion, `file_senpi_desktop_engine` manifest line, desktop crate tests, desktop lifecycle probe, Windows interactive-desktop smoke, and the `crates/senpi-desktop-*` / `packages/desktop-*` path filters are removed; the Rust cache key is `native-<target>`. The PTY and grep prebuilds are unchanged.

### Why

- The engine and its CI live in omo (`desktop-engine.yml`, code-yeongyu/oh-my-openagent#8893).

### Why an extension could not handle it

- CI workflow.

### Expected merge conflict zones

- LOW: the build and stage steps of `native-prebuilds.yml`.

## 2026-09-24 - Build and verify the senpi-desktop-engine binary in the native matrix (senpi#2128)

### What changed

- `.github/workflows/native-prebuilds.yml`: every row builds the `senpi-desktop-engine` binary (`cargo zigbuild` on the Linux rows, `cargo build --target` elsewhere) and stages it next to the `.node` files; the Stage step asserts exactly one `senpi-desktop-engine*` file and records `file_senpi_desktop_engine=` in `manifest.txt`; the non-cross rows run the desktop crate tests and a lifecycle probe (`scripts/ci/probe-desktop-engine.mjs`: `--selftest`, `capabilities` reports `fake` / `unavailable`); the win32-x64 row runs `scripts/ci/windows-interactive-desktop-smoke.ps1` (SendInput click + UI Automation read on a WinForms window). Path filters add `crates/senpi-desktop-*/**`, `packages/desktop-*/**`, and `scripts/ci/**`; `Swatinem/rust-cache` keyed per target; `timeout-minutes` 45 -> 75.

### Why

- The desktop engine ships as a per-platform binary; packaging must be exercised on all six targets before any native backend exists, and the Windows desktop QA job needs proof that the hosted runner has an interactive desktop.

### Why an extension could not handle it

- CI workflow configuration.

### Expected merge conflict zones

- LOW: fork-only workflow; the path filters, the build/stage steps, and `manifest.txt` fields of `native-prebuilds.yml`.

## 2026-09-23 - Windows Claude Code executable job and SDK currency gate (senpi#2053)

### What changed

- `.github/workflows/ci.yml`: new `claude-executable-windows` job (windows-latest, Node 24 + Bun 1.4.2) runs the Claude executable path-lookup tests and the real-file npm `claude.cmd` shim test under Node and Bun, then fails if the shim test was skipped instead of passing; it is part of the `Check and test` fan-in.
- `.github/workflows/releasability.yml`: `model-catalog-regen` runs `scripts/check-claude-code-model-support.mjs --strict` after regeneration; new nightly `claude-sdk-currency` job runs it `--sdk-currency` and reports through `report-failure`.

### Why

- The Windows shim resolution only exists on a real Windows host, and no existing Windows job ran the Claude executable tests (oh-my-openagent#8700). A pinned Claude Agent SDK behind the newest release is how new Claude models shipped unusable twice; the nightly gate turns that into a tracked issue without redding PR bases.

### Why an extension could not handle it

- CI workflow configuration.

### Expected merge conflict zones

- LOW: the job list and the `Check and test` needs/summary in `ci.yml`; the `report-failure` needs/env/results in `releasability.yml`.

## 2026-09-17 - Run the `senpi host` named-pipe cell on the Windows RPC job (senpi#1782)

### What changed

- `.github/workflows/ci.yml`: the `rpc-windows` job gains one step, `bunx vitest run test/suite/host-cli-win32.test.ts`, after the socket-transport step. It is the win32 cell of the `senpi host` contract: a second `ensure` reuses the daemon on the named pipe, and `handoff` refuses with `upgrade_unsupported`.

### Why

- Both properties are platform-specific and cannot be observed on POSIX: the endpoint is a pipe derived from the socket path, and a named pipe can be neither renamed nor drained, so the handoff must refuse rather than attempt one. The POSIX suites skip on win32 by construction, so without this step nothing would run that cell.

### Why an extension could not handle it

- CI job definition; it selects which suites run on which runner.

### Expected merge conflict zones

- LOW: the step list of the `rpc-windows` job.

## 2026-09-14 - Exercise Node worker bundles on Linux

### What changed

- `.github/workflows/ci.yml` runs Node bundle SDK isolation and real CLI/shared-session smoke tests serially after workspace build in the Ubuntu Node 24 job.

### Why

- `.github/workflows/ci.yml` previously never invoked the standalone Node bundle builder, leaving unsupported runtime imports and worker startup failures undetected (Refs #1656).

### Why an extension could not handle it

- `.github/workflows/ci.yml` defines test execution before any runtime extensions load.

### Expected merge conflict zones

- `.github/workflows/ci.yml`: workspace build and script-test steps.

## 2026-09-14 - Run the grep contract suite against the native engine on linux

### What changed

- `.github/workflows/ci.yml`: added the `grep-native-contract` job (ubuntu-latest). It reads the toolchain channel from `rust-toolchain.toml`, caches cargo state with `Swatinem/rust-cache`, builds `senpi-grep` with `cargo build --release --locked` plus a `napi build --platform --release` addon, resolves the generated `senpi_grep.*.node` by glob, and runs `test/grep` twice in the same job - once with `SENPI_GREP_ENGINE=native` against that addon and once with `SENPI_GREP_ENGINE=rg`. The native leg writes a vitest JSON report that is asserted to contain the native contract file with every case passed and none skipped. The job joins the `check-and-test` fan-in gate and its summary; the three coding-agent shards and the Windows jobs are unchanged.

### Why

- `.github/workflows/ci.yml`: the shards only ever exercise the ripgrep fallback, so the native engine could regress undetected. Building the addon inside CI and running the shared contract suite under both engines is the only gate that proves engine parity on a clean machine (Refs #1678).

### Why an extension could not handle it

- `.github/workflows/ci.yml`: runner selection, the Rust toolchain, native addon builds and job-level required-status wiring are CI configuration evaluated long before any Senpi runtime or extension loader exists.

### Expected merge conflict zones

- MEDIUM: the `jobs` map and the `check-and-test` `needs` list in `.github/workflows/ci.yml` whenever upstream restructures CI.

## 2026-09-14 - Enforce freshly staged release entry graphs

### What changed

- `.github/workflows/ci.yml` runs the codemode graph followed by the existing exclusions graph in the required workspaces/scripts job, before script suites invalidate generated output. It rebuilds the trusted canvas native binding after the lifecycle-disabled install; the codemode suite rebuilds workspace entries and compile assets itself.

### Why

- `.github/workflows/ci.yml` must execute the real contribution tests instead of leaving the root Bun `.ts` tests outside its Node `.mjs` glob. Native release prerequisites must be present for the graph build (Refs #1656).

### Why an extension could not handle it

- `.github/workflows/ci.yml` establishes build prerequisites and validation order before runtime extensions load.

### Expected merge conflict zones

- The `Fresh release entry graphs (codemode and exclusions)` step in `.github/workflows/ci.yml`.

## 2026-09-13 - Verify split workers with the release compiler

### What changed

- `.github/workflows/session-worker-compile.yml` pins Bun 1.4.2, runs the parsed-argv contracts and both relocation strategies, and watches release scripts, package metadata, Bun/RPC sources and dependency locks. Ubuntu, macOS and Windows remain mandatory matrix legs.

### Why

- `.github/workflows/session-worker-compile.yml` must exercise the compiler version and graph inputs used by standalone releases, including the Windows embedded-worker path contract (Refs #1656).

### Why an extension could not handle it

- `.github/workflows/session-worker-compile.yml` configures CI before any runtime extension exists.

### Expected merge conflict zones

- The path filters, Bun setup and test steps in `.github/workflows/session-worker-compile.yml`.

## Provision Bun for native extension importer tests (2026-09-13)

### What changed

- `.github/workflows/ci.yml` installs pinned Bun 1.4.2 before each coding-agent test shard while retaining Node as the Vitest runtime. A Windows job also executes native importer regressions and the relocated compiled extension suite, and participates in the required fan-in gate.

### Why

- `.github/workflows/ci.yml` must provide the real Bun subprocess used by native extension importer tests; Node-only runners fail with `spawnSync bun ENOENT` (Refs #1656). General Windows test jobs do not prove compiled extension loading, so this surface has an explicit Windows gate.

### Why an extension could not handle it

- `.github/workflows/ci.yml` provisions test dependencies before runtime extensions load.

### Expected merge conflict zones

- The coding-agent shard setup, compiled extension Windows job and required fan-in dependencies in `.github/workflows/ci.yml`.

## Pin Bun CI and release builds to 1.4.2 (2026-09-08)

### What changed

- Updated `.github/workflows/ci.yml`, `.github/workflows/build-binaries.yml`, and `.github/workflows/publish-npm.yml` to pin stable Bun 1.4.2, together with the workflow assertion and current CI guidance.

### Why

- Keep the build and test toolchain on the current stable release with published cross-compilation assets.

### Why an extension could not handle it

- GitHub Actions selects the toolchain before runtime extensions load.

### Expected merge conflict zones

- LOW: Bun setup steps in the three workflows and their version assertion.

## test-workspaces proves the bun path of the root scripts (2026-09-07)

### What changed

- `.github/workflows/ci.yml`: the `test-workspaces` job installs bun 1.4.0 through the same pinned `oven-sh/setup-bun` action as `rpc-windows`, runs `bun run test:scripts` next to `npm run test:scripts`, and runs the "all but coding-agent" workspace suites through `node scripts/run-workspaces.mjs --if-present --workspace ... test` instead of npm's own `--workspace` flags.

### Why

- `scripts/run-workspaces.test.mjs` drives the workspace runner with whichever package manager launched the test process, so the bun step is the CI proof that root `bun run <script>` fans out through bun while the npm step keeps proving npm. Routing the real workspace suites through the runner exercises the code path root `npm run test` and `bun run test` take.

### Why an extension could not handle it

- CI workflow wiring is repository build plumbing evaluated on GitHub's runners; no runtime extension surface can add a step to a GitHub Actions workflow.

### Expected merge conflict zones

- LOW: the `test-workspaces` step list in `.github/workflows/ci.yml` whenever upstream reshapes its test job.

## Windows RPC named-pipe suites gain a real Windows CI job (2026-09-01)

### What changed

- `.github/workflows/ci.yml` adds an `rpc-windows` job (`RPC named pipes (Windows)`, windows-latest, 20-minute timeout) that builds the workspace packages and runs `test/rpc-host-ensure.test.ts`, `test/rpc-host-lifecycle.test.ts`, `test/rpc-socket-transport.test.ts`, and `test/suite/app-server-daemon.test.ts` from `packages/coding-agent` on a real Windows runner.

### Why

- PR #1244 makes the shared RPC host work on Windows through named pipes with authenticated handshakes; the main coding-agent shards run on ubuntu only, so the win32-specific transport, lifecycle, and handshake behavior was untested in CI until this job.

### Why an extension could not handle it

- CI workflow wiring is repository build plumbing evaluated on GitHub's runners; no runtime extension surface can add a job to a GitHub Actions workflow.

### Expected merge conflict zones

- LOW: the job list at the end of `.github/workflows/ci.yml` and the `needs`/gate lists of `Check and test` whenever upstream adds or reorders CI jobs.

## Workflow summary step for the model catalog publisher (2026-09-01)

### What changed

- `.github/workflows/publish-model-catalog.yml` gains the mandatory `$GITHUB_STEP_SUMMARY` step reporting job status, ref, and commit at the end of its final job.

### Why

- Every workflow must render an at-a-glance result on the run page; this workflow was modernized earlier today but still lacked the summary step the repository standard requires.

### Why an extension could not handle it

- GitHub workflow files execute on GitHub's runners; no senpi extension surface can inject a job summary step into a workflow definition.

### Expected merge conflict zones

- `.github/workflows/publish-model-catalog.yml` tail of the final job (upstream has no such workflow; conflict risk is fork-local only).

## Shared GitHub Action pins move to current majors (2026-09-01)

### What changed

- `.github/workflows/ci.yml` and `.github/workflows/build-binaries.yml` and `.github/workflows/npm-audit.yml` and `.github/workflows/publish-model-catalog.yml` unify their shared action pins on the current releases.
- `actions/checkout` moves to `3d3c42e5aac5ba805825da76410c181273ba90b1` (v7.0.1) and `actions/setup-node` to `820762786026740c76f36085b0efc47a31fe5020` (v7.0.0), collapsing the two competing pins each carried.
- `actions/upload-artifact` moves to `043fb46d1a93c77aae656e7c1c64a875d1fc6a0a` (v7.0.1) and `actions/download-artifact` to `3e5f45b2cfb9172054b4087a40e8e0b5a5461e7c` (v8.0.1), off the retiring v4 line.
- Only `uses:` lines change. Every pin keeps the repository's full-commit-SHA style with a trailing version
  comment, and the two previously comment-less checkout and setup-node pins gain one.

### Why

- The tree carried two different `actions/checkout` pins and two different `actions/setup-node` pins across
  workflows, so the same step ran on different action majors depending on the file. The artifact actions were
  still on v4, which GitHub is retiring. Unifying on one verified SHA per action removes the drift and keeps
  the supply chain pinned to a reviewed commit rather than a mutable tag.

### Why an extension could not handle it

- Action resolution is GitHub Actions runner plumbing evaluated before any repository code, let alone the
  coding-agent extension loader, is fetched or executed.

### Expected merge conflict zones

- LOW: the `uses:` lines of the shared checkout, setup-node, upload-artifact, and download-artifact steps in `.github/workflows/ci.yml`, `.github/workflows/build-binaries.yml`, `.github/workflows/npm-audit.yml`, and `.github/workflows/publish-model-catalog.yml` whenever upstream bumps the same actions.

## Windows fs.watch regression joins the terminal cross-OS CI job (2026-08-31)

### What changed

- `.github/workflows/ci.yml` appends `test/suite/regressions/issue-1229-win-fswatch-noncanonical-abort.test.ts` to the `terminal-cross-os` job's Vitest invocation so the win32-only regression actually executes on the windows-latest runner.

### Why

- The main coding-agent test shards run on ubuntu only, where the win32-gated regression for the `/resume` fs.watch abort ([#1229](https://github.com/code-yeongyu/senpi/issues/1229)) always skips; the 3-OS terminal job is the only lane with a real Windows runner.

### Why an extension could not handle it

- CI workflow wiring is repository build plumbing; no runtime extension hook can add a test to a GitHub Actions job.

### Expected merge conflict zones

- The `Terminal extension + shell resolution tests` step's file list in `.github/workflows/ci.yml`.

## Hooks trust storage gains focused Windows CI coverage (2026-08-31)

### What changed

- `.github/workflows/ci.yml` adds a `windows-latest` job that installs dependencies and runs only
  `hooks-trust.test.ts`, `hooks-trust-storage-errors.test.ts`, `hooks-trust-storage-release-errors.test.ts`, and
  `hooks-trust-storage-aba.test.ts`; the required `Check and test` fan-in includes this job. The existing Ubuntu
  coding-agent shards continue to run the same tests on POSIX.

### Why

- Same-directory replacement for ordinary same-account application state has Windows-specific behavior, and the
  writer-excluding malformed-read recovery relies on the same exact lock semantics across platforms, but the general
  coding-agent shards run only on Ubuntu. A focused Windows job exercises those contracts without claiming custom DACL
  preservation or duplicating the unrelated coding-agent suite.

### Why an extension could not handle it

- Runner selection and test execution are repository CI policy evaluated before the coding-agent runtime or extension
  loader starts.

### Expected merge conflict zones

- LOW: `.github/workflows/ci.yml` around focused cross-platform regression jobs and the `Check and test` fan-in needs.

## Release workflow re-diverges from upstream dcd4619 (2026-08-25)

### What changed

- `.github/workflows/build-binaries.yml` keeps the fork release pipeline on top of upstream's: the
  `dry_run` input (build/validate without release upload or npm publish dispatch), the fork's
  pinned `actions/checkout` revision, the Bun `1.4.0` compiler pin with the canary-vs-target-artifact
  rationale, and the `Report Bun compiler version` diagnostic step.

### Why

These are fork-owned product surfaces (senpi branding, provider wire behavior, fork runtime features) that upstream does not carry; the sync must re-assert them on top of upstream's tree.

### Why this lives in the fork

The divergence lives in core wiring, package identity, or build plumbing that executes before any extension loads, so no extension hook can express it.

### Expected merge conflict zones

- Any upstream edit to `.github/workflows/build-binaries.yml` job steps or the Bun version pin.

## Changelog-gate labels and base SHA move to env (2026-08-17)

### What changed

- `.github/workflows/changelog-gate.yml` now sets `CHANGELOG_GATE_BASE` and `CHANGELOG_GATE_LABELS` from the pull-request event and invokes `node scripts/check-pr-changelog.mjs` with no interpolated argv. The CLI reads those env vars so label names never enter the shell command line.

### Why

- Interpolating `join(github.event.pull_request.labels.*.name, ',')` into a double-quoted shell argument lets a crafted label break out of the argv string. Env assignment keeps the untrusted label text out of the shell parser.

### Why an extension could not handle it

- GitHub Actions workflow argv construction is repository CI configuration evaluated before any Senpi runtime or extension loader exists.

### Expected merge conflict zones

- LOW: the changelog-gate run step in `.github/workflows/changelog-gate.yml` if upstream ever grows an equivalent job.


## Repository-wide changes.md audit backfill for issue templates and workflows (2026-08-17)

### What changed

- Backfill from the repository-wide changes.md audit (pin 914cf147, tag v0.84.2): records the fork deltas on every upstream-owned `.github` production path. Fork-only additions such as `changelog-gate.yml`, `publish-npm.yml`, `releasability.yml`, `perf-trend.yml`, and `native-prebuilds.yml` are exempt from the audit but share the same conflict zones.
- `.github/ISSUE_TEMPLATE/bug.yml` and `.github/ISSUE_TEMPLATE/contribution.yml`: repointed the CONTRIBUTING.md links from `earendil-works/pi` to `code-yeongyu/senpi` and replaced the upstream auto-close-by-default contributor policy text with the fork policy - issues stay open for maintainer review, and below-quality-bar reports may be closed without extended triage.
- `.github/ISSUE_TEMPLATE/config.yml`: added the senpi repository contact link and relabeled the upstream Discord link as the pi-mono community channel.
- Deleted `.github/workflows/approve-contributor.yml`, `.github/workflows/issue-gate.yml`, and `.github/workflows/pr-gate.yml`: the fork does not operate the upstream approved-contributor regime (lgtm/lgtmi comment approvals into `APPROVED_CONTRIBUTORS`, auto-gating issues and `pull_request_target` PRs from unapproved contributors) that these workflows drive; the fork's templates deliberately keep reports open for maintainer review instead.
- `.github/workflows/ci.yml`: split the single build-check-test job into parallel jobs - a static `check` job, a three-shard `test-coding-agent` vitest matrix, `test-workspaces` for script tests plus every workspace except coding-agent, a `check-and-test` fan-in gate that preserves the required "Check and test" status context, a three-OS `terminal-cross-os` job for the PTY package and terminal/shell suites, and a three-OS `inspector-handoff` job; Node 22 moved to 24, checkout/setup-node pins updated, apt made noninteractive, and per-job timeouts and step summaries added.
- `.github/workflows/build-binaries.yml`: added a `dry_run` input that skips release staging/upload and the npm dispatch; pinned Bun to the exact 1.3.14 release because canary can advance before cross-compilation target executables are published; Node 22 moved to 24; replaced the source-archive rebuild path with a direct `./scripts/build-binaries.sh` run and dropped the source tarball release asset; the `publish-npm` job now dispatches the fork-owned `publish-npm.yml` workflow in publish-only mode (npm trusted publishing is bound to that workflow identity) and awaits it with `gh run watch`; removed the R2-based `announce-pi-dev-release` job.
- `.github/workflows/issue-analysis.yml`: reduced to a read-only single-runner analysis - removed the `#run-on-*` runner selection and per-OS dependency steps, dropped the build step, replaced the `/is <issue-url>` agent invocation with a redacted `.issue-analysis-context.json` written 0600, runs `pi-test.sh` with a read-only permission preset, tools limited to read/grep/find/ls, bash/edit/external-directory denied, redacts token-shaped secrets from the exported session and output before creating the secret gist with `gh gist create`, and checks out with `persist-credentials: false`.
- `.github/workflows/npm-audit.yml` and `.github/workflows/publish-model-catalog.yml`: Node 22 moved to 24 on their setup steps; npm-audit also updates its pinned checkout/setup-node SHAs.

### Why

- The fork renamed the repository, keeps issues open instead of auto-closing new contributors, and publishes npm packages through its own provenance-bound workflow. Keeping upstream's automation would point contributors at the wrong repositories, gate issues and PRs through a contributor-approval regime the fork does not operate, and publish outside the trusted-publishing workflow identity.
- The parallel CI split keeps the required status context stable while cutting wall time on the sharded coding-agent suite, and the read-only issue-analysis rewrite treats untrusted issue text as data, denies mutation, and strips secrets before any artifact leaves the runner.

### Why an extension could not handle it

- Issue templates, workflow definitions, runner matrices, action pins, and trusted-publishing identity are repository and CI configuration evaluated before any Senpi runtime or extension loader exists.

### Expected merge conflict zones

- HIGH: `.github/workflows/ci.yml` and `.github/workflows/build-binaries.yml` job graphs whenever upstream restructures its CI or release pipeline.
- MEDIUM: `.github/workflows/issue-analysis.yml` authorization and analysis steps; the deletions of `.github/workflows/approve-contributor.yml`, `.github/workflows/issue-gate.yml`, and `.github/workflows/pr-gate.yml` resolve to `ours` (keep deleted) on sync.
- LOW: `.github/ISSUE_TEMPLATE/bug.yml`, `.github/ISSUE_TEMPLATE/config.yml`, `.github/ISSUE_TEMPLATE/contribution.yml`, `.github/workflows/npm-audit.yml`, and `.github/workflows/publish-model-catalog.yml` link, policy-text, and Node-version lines.

## Keep npm release installs independent of native build tooling (2026-08-13)

### What changed

- The npm release workflow now installs dependencies with `--ignore-scripts`.
- Added a workflow contract test for the no-script install command.

### Why

- The release workflow builds and tests TypeScript packages; it does not need
  Canvas or other native dependency lifecycle scripts.
- Canvas lacked a compatible prebuild on the current Linux runner and its
  source fallback required system `pangocairo` headers, failing before the
  repository's own build and test gates could run.
- Native artifacts are rebuilt explicitly in the separate binary release
  workflow where their system prerequisites are managed.

### Expected merge conflict zones

- LOW: the dependency-install step in `publish-npm.yml`.
