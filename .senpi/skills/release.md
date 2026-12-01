---
name: release
description: Prepare, publish, verify, and recover senpi releases. Use for release preparation, local release smoke tests, publishing, and failed release CI.
---

# Releasing senpi

Run repository commands from the repo root (two directories above this skill).

**CalVer lockstep**: every release workspace shares one CalVer version (`YYYY.M.D` or `YYYY.M.D-N` for a same-day re-release) and all packages move together. There is no patch/minor distinction and never a SemVer bump. Never run `npm run release:patch` or `npm run release:minor`; those upstream scripts don't exist here.

Releases are two-phase and run in GitHub Actions through `.github/workflows/publish-npm.yml`:

1. **Prepare** (`gh workflow run publish-npm.yml`, optionally `-f version=<CalVer>`): the job runs `scripts/release.mjs`, which writes the version into every release workspace, syncs inter-package deps, regenerates the lock and release artifacts, compiles pending fragments on the release tree, stamps `[Unreleased]` as `[<version>] - <date>`, runs check, build and test, commits, tags, re-inserts a fresh `[Unreleased]` block, and pushes `main` plus the tag. It ships the model catalog the release commit carries and never regenerates it: catalog changes reach `main` only through the refresh workflows' own PRs (`model-catalog-refresh.yml`, `opengateway-catalog-refresh.yml`), whose CI tests them.
2. **Publish-only** (`gh workflow run publish-npm.yml -f version=<CalVer> -f publish-only=true`): publishes the already prepared version through npm trusted publishing (GitHub OIDC). No local `npm publish`, OTP, or `npm whoami`.

**CI evidence under a stream of merges (senpi#7914)**: main push runs share one CI group, so a newer merge replaces a main run still waiting for a runner, and `ci.yml` runs a checkpoint run on the latest main commit every 30 minutes in its own `main-checkpoint` group that pushes never replace. The release (and any watcher) takes the latest main commit that contains the PRs it ships and whose "Check and test" is green, from a push run or a checkpoint run alike. A replaced run is never evidence. Pausing main merges right before a cut is rarely needed; do it only when the cut commit has no settled run and no checkpoint is due (dispatch `ci.yml` on main to start one at once).

Every prepare dispatch starts with the `Release preflight` job (`scripts/release-preflight.mjs`, under a minute): it refuses a non-main live ref, a missing push token, a malformed, already tagged or already published version, a `sha` that is not one of main's own commits, a publish-set name npm does not know, a red macOS/Windows job on main, and a red "Check and test" on the release commit, all at once, before anything is installed, built or tested.

Pass `-f dry_run=true` to either phase to preview without pushing or publishing.

Before preparing, audit the changelogs and pending fragments on `main` using `.github/agent/commands/cl.md` and `.github/agent/release-driver.md`. `scripts/upstream-release-worthy.mjs` checks a read-only compile preview. Only the prepare cut compiles and deletes fragments; with `--sha`, only fragments at that commit ship. Never edit released sections.

For a local smoke test, build an unpublished release and exercise it from outside the repo so it can't resolve workspace files:

```bash
npm run release:local -- --out /tmp/senpi-local-release --force
cd /tmp
/tmp/senpi-local-release/node/senpi --version
/tmp/senpi-local-release/node/senpi -p "Say exactly: ok"
/tmp/senpi-local-release/bun/senpi --version
/tmp/senpi-local-release/bun/senpi -p "Say exactly: ok"
```

Start each binary interactively as well; load [interactive-testing.md](interactive-testing.md) for the tmux workflow and launch from `/tmp`, not the repo root. Startup alone isn't a passing smoke test: submit a prompt and wait for the model reply.

If the publish job fails, inspect it and rerun only the publish-only phase for the same version after fixing the cause. Don't rerun the prepare phase once a tag has been pushed.

## Hotfix (emergency route, senpi#7839)

Use it when the published `latest` is broken for users and the fix is already merged to `main`. It releases **the last published tag plus the merged fix PRs**, so a red, flaky or moving `main` does not hold it. Admin or maintain only.

```bash
node scripts/hotfix-release.mjs --prs 7836 --reason "crash at start on Windows" --incident https://github.com/code-yeongyu/senpi/issues/7830
# several PRs: --prs 7836,7840; another base: --base v2026.11.29-4; preview only: --dry-run
```

It checks the PRs, reason, incident and base locally, then runs the equivalent of:

```bash
gh workflow run publish-npm.yml --repo code-yeongyu/senpi --ref main \
  -f hotfix_prs=7836 -f hotfix_reason="crash at start on Windows" \
  -f hotfix_incident=https://github.com/code-yeongyu/senpi/issues/7830   # optional: -f hotfix_base=v2026.11.30
```

What the run does:

1. `Release preflight` admits it: the actor and triggering actor hold admin or maintain, the reason and incident are set, the base tag (default: npm `latest`) is published, every PR is merged into `main` and its merge commit is on `main`. It refuses `sha`, `ci_basis_receipt`, `force_tests` and `publish-only` alongside the hotfix inputs. main's macOS/Windows legs and CI evidence are not checked.
2. `scripts/release.mjs` checks out the base tag, cherry-picks each merge commit (`-m 1`, in merge order), takes the release tooling (the release workflows and every script they reach) from `main`, rebuilds, stamps the version and changelogs, runs `npm run check` and the build, scans `base..HEAD` with gitleaks, and pushes only `hotfix/v<version>` and the tag. `main` is untouched.
3. The tag push runs Build Binaries and the publish-only run as for any release: build, smoke on Linux, macOS and Windows, npm publish with provenance, registry read-back, GitHub Release.
4. After the push, CI runs the full matrix on `hotfix/v<version>`. A red run files a `Hotfix <version>: post-publish ... is red` issue (`platform-red.yml`); judge it there.

A pick that does not apply to the base stops the run before anything is pushed. Then add the merged PRs the fix builds on to `--prs`, or cut a normal release (`sha` plus `ci_basis_receipt` releases a main commit without waiting for its CI). The fix's changelog fragments stay pending on `main` and ship again with the next normal release.
