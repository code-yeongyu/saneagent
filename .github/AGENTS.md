# .github/

CI, release, and issue automation for the senpi fork, plus the committed agent guidance
the merge/release workflows execute. Score 12: 25 files, distinct automation domain —
prescriptive rules here are load-bearing for agents running in Actions.

## STRUCTURE

```text
workflows/     13 workflows (CI, build-binaries, native-prebuilds, publish-npm,
               publish-model-catalog, changelog-gate, releasability, npm-audit,
               perf-trend, issue-analysis, issue-triage-labels, remove-inprogress-on-close)
agent/         Merge/release agent drivers, /cl command, committed skills
ISSUE_TEMPLATE/ bug.yml, contribution.yml, package-report.yml
upstream.json  Accepted upstream baseline recorded by merges (read by scripts)
```

## WHERE TO LOOK

| Task | Path |
|---|---|
| CI parity for local checks | `workflows/ci.yml` (Node 24, `npm ci --ignore-scripts`, bun 1.4.4 pinned through `oven-sh/setup-bun` in the jobs that run bun, fan-in job named exactly `Check and test`) |
| npm publish path | `workflows/publish-npm.yml` (the ONLY publisher; triggered after release tag) |
| Roll back or move an npm dist-tag | `workflows/npm-dist-tag.yml` (`scripts/npm-dist-tag.mjs`; `latest` needs confirm, reason, main, admin/maintain; writes use the `NPM_TOKEN` secret) |
| Binary/native builds | `workflows/build-binaries.yml`, `workflows/native-prebuilds.yml` |
| PR changelog gate | `workflows/changelog-gate.yml` (drives `scripts/check-pr-changelog.mjs`) |
| macOS/Windows coverage | The CI event decides the set (`scripts/ci-platform-scope.mjs`): a pull request runs the light Linux checks; a push to `main`, a release call or a dispatch runs the full set with the macOS/Windows legs. No label changes it. A newer push replaces a main run still queued (senpi#7910), so a red run covers every commit since the last green one. |
| Red `main` after a merge | `workflows/auto-revert.yml` (`scripts/auto-revert.mjs`): a failed `CI` push run on `main` opens one revert PR of the culprit merge (the only PR merge since the last green run, else the newest), comments on the original PR and auto-merges the revert when its CI is green. It never reverts a revert and never opens a second revert for the same merge. |
| Merge agent procedure | `agent/README.md`, `agent/merge-driver.md`, `agent/skills/merge-upstream/` |
| Release audit agent | `agent/release-driver.md`, `agent/skills/release-publish/` |
| Changelog audit command | `agent/commands/cl.md` |

## CONVENTIONS

- GitHub Actions are pinned by full commit SHA (e.g. `actions/checkout@df4cb1c0...`); never reference floating tags.
- Workflows install with `npm ci --ignore-scripts` and run the root scripts through npm (`npm run check`, `npm run build`, `npm run test:scripts`); `test-scripts` also runs `bun run test:scripts` under pinned bun 1.4.4 to prove the bun path of the root scripts; the `test-workspaces` matrix runs the workspace suites through `scripts/run-workspaces.mjs`, one group per runner, and `scripts/ci-workspace-coverage.test.mjs` checks every workspace `test` script runs in exactly one job; the Windows-only suites run on two shared-setup runners, `windows-combined` (no build) and `windows-combined-build` (after `npm run build`), each former job keeping its own temp snapshot/check pair.
- The release driver emits a final stdout status line: `RELEASE_DECISION: RELEASE | SKIP | FAILED`.
  The merge agent emits `MERGE_RESULT: CLEAN_PR_READY | NO_RELEASE_NEEDED | CONFLICTS | QA_FAILED | AGENT_FAILED`.
- Release runs only after the upstream PR is merge-committed into `main`, a fresh `/cl`
  audit passes on that tip, and `scripts/upstream-release-worthy.mjs` finds package entries
  in `[Unreleased]` or pending fragments (a read-only compile preview).

## FULL RUNS WITHOUT HOSTED DISPATCH (senpi#8348)

The hosted runner pool is shared with other repositories and is full most of the day. In one measured day, `CI`
dispatched on pull-request branches that already had PR CI was 43% of this repository's runner minutes and 38% of the
waiting queue, so a pull request's own CI waited a median 18 min (p90 59 min). A lane that wants more than PR CI runs it
off the hosted pool:

- **Linux legs (full EQ, Node smoke, the whole suite, static checks):** run them at the exact head on E2B, one sandbox
  per shard, deleted after the run, with the unibox `whole-run.ts` script (from the unibox agent skill; the commit
  is fetched with your own git access and the boxes get no credential). The EQ shard below is the CI
  `Fused equivalence` job's own commands; E29 reports `SKIPPED(host-capability)` there unless the box has QEMU and a
  gondolin image store:

  ```bash
  bun ~/.agents/skills/unibox/scripts/whole-run.ts --repo code-yeongyu/senpi --ref "$(git rev-parse HEAD)" \
    --shard "eq=bun run build && node .agents/skills/senpi-qa/scripts/scenarios/fused-equivalence-qa.mjs --compare --placement fused --evidence eq-box && node .agents/skills/senpi-qa/scripts/scenarios/node-smoke-qa.mjs --compare --runtimes node,bun --evidence node-smoke"
  ```

  Every further Linux leg is one more `--shard <name>=<command>` carrying that `ci.yml` job's own commands; the box
  runs `bun install --frozen-lockfile` before each shard (its bun may be newer than CI's pinned 1.4.4). Exit 0 means
  every shard passed; 1 a shard failed; 78 the run was refused before any box started (read its line).
  The same EQ command runs on any Linux machine of your own; the harness builds its own sandbox and fake model server
  (`.agents/skills/senpi-qa`).
- **macOS and Windows legs:** do not dispatch them for a pull request. They run on the push to `main` after the merge,
  and `auto-revert.yml` reverts the culprit when that run is red. A platform-specific change is checked on a machine of
  that platform with the job's own commands.
- **A rerun of a red hosted job:** rerun only the failed jobs of the PR's own run (`gh run rerun <id> --failed`), never a
  new dispatch of the whole workflow.

A `workflow_dispatch` of `CI` on a branch other than `main` is for diagnosing CI itself. A newer dispatch on the same
branch cancels the older one (senpi#8348).

## ANTI-PATTERNS

- NEVER rebase, force-push, or rewrite history; never bypass hooks (`--no-verify`).
- NEVER publish npm packages from the binary workflow — npm publishing belongs to `publish-npm.yml` only.
- NEVER edit already-released changelog sections; released sections are immutable.
- NEVER rerun a release after a tag exists; verify npm versions after a PUT 404 before
  retrying or declaring failure.
- Credentials stay local to the runner; never copy them into reports, PRs, or committed files.

---
Generated: 2026-08-24 | Commit `baf15a54d`
