#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { WORKSPACE_PACKAGES } from "./release-packages.mjs";
import { CHANGELOGS } from "./release-changelog.mjs";

// "superseded" is what CI reports when a newer push cancels the run: the always() fan-in fails, and its workflow run
// concludes cancelled.
const ciCheckRuns = (ci, head) =>
	JSON.stringify([
		{
			check_runs: [
				{
					id: 1,
					name: "Check and test",
					status: "completed",
					conclusion: ci === "superseded" ? "failure" : ci,
					head_sha: head,
					check_suite: { id: 7 },
				},
			],
		},
	]);

for (const { mergeStatus, ci, forceTests = false } of [
	{ mergeStatus: 0, ci: "success" },
	{ mergeStatus: 1, ci: "success" },
	{ mergeStatus: 0, ci: "failure" },
	{ mergeStatus: 0, ci: "superseded" },
	{ mergeStatus: 0, ci: "success", forceTests: true },
]) {
	it(`release CLI with CI ${ci}${forceTests ? " and --force-tests" : ""} recovers concurrent main advancement and respects merge exit ${mergeStatus}`, () => {
		const root = mkdtempSync(join(tmpdir(), "senpi-release-cli-"));
		const head = "fixture-sha";
		try {
			// The forced suite resolves the root "workspaces" and shards coding-agent's own `test` script (senpi#6139).
			writeFileSync(join(root, "package.json"), JSON.stringify({ workspaces: ["packages/*"] }));
			for (const file of WORKSPACE_PACKAGES) {
				mkdirSync(dirname(join(root, file)), { recursive: true });
				const scripts = file === "packages/coding-agent/package.json" ? { scripts: { test: "vitest --run" } } : {};
				writeFileSync(join(root, file), JSON.stringify({ version: "2026.9.12-2", ...scripts }));
			}
			for (const file of CHANGELOGS) {
				writeFileSync(join(root, file), "# Changelog\n\n## [Unreleased]\n\n### Fixed\n\n- Fixture.\n");
			}
			const bin = join(root, "bin");
			mkdirSync(bin);
			const calls = join(root, "commands.jsonl");
			for (const name of ["git", "npm", "node", "bun", "gh"]) {
				const body = `
import { appendFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(calls)}, JSON.stringify([${JSON.stringify(name)}, ...args]) + "\\n");
if (${JSON.stringify(name)} === "git") {
	if (args[0] === "branch") process.stdout.write("main\\n");
	if (args[0] === "rev-parse" && args[1] === "origin/main") { process.stdout.write("fixture-main\\n"); process.exit(0); }
	if (args[0] === "rev-parse") process.stdout.write("${head}\\n");
	// A pinned release's commit is one of main's own first-parent commits (release-pin.mjs).
	if (args[0] === "rev-list") process.stdout.write("${head}\\n");
	// The fixture's HEAD is a main commit: preflight's reachability check from origin/main passes (senpi#6645).
	if (args[0] === "merge-base" && args[2] === "${head}" && args[3] === "origin/main") process.exit(0);
	if (args[0] === "merge-base") process.exit(1);
	if (args[0] === "merge") process.exit(${mergeStatus});
}
// The registry preflight (senpi#6636): every publish-set name is known here.
if (${JSON.stringify(name)} === "npm" && args[0] === "view") process.stdout.write(JSON.stringify(args[1]) + "\\n");
if (${JSON.stringify(name)} === "npm" && args[0] === "run" && args[1] === "test:scripts") {
	const changelog = require("node:fs").readFileSync(${JSON.stringify(join(root, CHANGELOGS[0]))}, "utf8");
	writeFileSync(${JSON.stringify(join(root, "TEST_SAW_CHANGELOG"))}, changelog.includes("## [Unreleased]\\n\\n### Fixed\\n\\n- Fixture.") ? "unstamped" : "stamped");
}
if (${JSON.stringify(name)} === "gh") {
	process.stdout.write(String(args[1]).includes("actions/runs?check_suite_id=7")
		? ${JSON.stringify(JSON.stringify({ workflow_runs: [{ status: "completed", conclusion: ci === "superseded" ? "cancelled" : "failure" }] }))}
		: ${JSON.stringify(ciCheckRuns(ci, head))});
}
`;
				const runner = join(bin, `${name}.mjs`);
				writeFileSync(runner, body);
				if (process.platform === "win32") {
					writeFileSync(join(bin, `${name}.cmd`), `@"${process.execPath}" "${runner}" %*\r\n`);
				} else {
					writeFileSync(join(bin, name), `#!${process.execPath}\n${body}`);
					chmodSync(join(bin, name), 0o755);
				}
			}
			const result = spawnSync(process.execPath, [fileURLToPath(new URL("./release.mjs", import.meta.url)), "--version", "2026.9.12-3", ...(forceTests ? ["--force-tests"] : [])], {
				cwd: root,
				// Without npm_* (set when this runs under `npm run`), run-workspaces resolves the stubbed npm from PATH.
				env: {
					// GITHUB_ACTIONS/GITHUB_REF are dropped: under CI they would trip the main-only lock (release-ref-guard.mjs).
					...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(npm_|GITHUB_ACTIONS$|GITHUB_REF$)/i.test(key))),
					PATH: `${bin}${delimiter}${dirname(process.execPath)}`,
				},
				encoding: "utf8",
				// A hang guard, not a speed budget: every case spawns a dozen stub processes, and on a loaded host (load 65 on
				// 14 cores, senpi#6834 follow-up) 15 s killed releases that were still making progress.
				timeout: 60_000,
			});
			const commands = readFileSync(calls, "utf8").trim().split("\n").map(JSON.parse);
			// The forced suite's steps: `npm run test:scripts`, then the coding-agent shards through run-workspaces.
			const isScriptsStep = (args) => args[0] === "npm" && args[1] === "run" && args[2] === "test:scripts";
			const isShard = (n) => (args) => JSON.stringify(args) === JSON.stringify(["npm", "run", "test", "--", `--shard=${n}/2`]);
			const isForcedSuiteStep = (args) => isScriptsStep(args) || isShard(1)(args) || isShard(2)(args);
			if (forceTests) {
				// The forced suite tests the release's code before the version and changelog stamping: a test that reads a
				// real CHANGELOG.md must see its [Unreleased] section, as CI would (v2026.10.16 release run 38824836070).
				assert.equal(result.status, 0, result.stderr);
				const index = (predicate) => commands.findIndex(predicate);
				const test = index(isScriptsStep);
				const shards = [index(isShard(1)), index(isShard(2))];
				const firstClean = index((args) => args[0] === "npm" && args[1] === "run" && args[2] === "clean");
				const firstBuild = index((args) => args[0] === "npm" && args[1] === "run" && args[2] === "build");
				const releaseCommit = index((args) => args[1] === "commit" && /^release: v/.test(args.at(-1)));
				assert.ok(firstClean >= 0 && firstClean < firstBuild && firstBuild < test && test < releaseCommit, JSON.stringify(commands));
				assert.ok(shards.every((shard) => shard > test && shard < releaseCommit), JSON.stringify(commands));
				assert.equal(readFileSync(join(root, "TEST_SAW_CHANGELOG"), "utf8"), "unstamped");
				assert.equal(commands.some((args) => args[0] === "gh" && String(args[2]).includes("check-runs")), false, "a forced release does not wait for CI");
				return;
			}
			if (ci === "superseded") {
				// The workflow run's outcome is read, so the cancellation is recognised (not "CI failed"), and since
				// main moved to a tip that does not contain the commit, the release stops before tagging (senpi#2943).
				assert.equal(result.status, 1, result.stderr);
				assert.ok(commands.some((args) => args[0] === "gh" && String(args[2]).includes("actions/runs?check_suite_id=7")), JSON.stringify(commands));
				assert.match(result.stderr, /main moved to fixture-main, which does not contain fixture-sha/);
				assert.deepEqual(commands.filter((args) => args[1] === "push" || args[1] === "tag"), []);
				return;
			}
			if (ci !== "success") {
				// senpi#2943: red CI on the release commit stops the release before it commits, tags or pushes.
				assert.equal(result.status, 1, result.stderr);
				assert.match(result.stderr, /CI failed on fixture-sha/);
				assert.deepEqual(commands.filter((args) => args[1] === "push" || args[1] === "tag" || args[1] === "commit"), []);
				assert.equal(commands.some(isForcedSuiteStep), false);
				return;
			}
			assert.equal(commands.some(isForcedSuiteStep), false);
			// senpi#2287: the release ships the catalog main committed and CI tested; it never regenerates or re-checks it.
			assert.equal(commands.some((args) => args.includes("generate-models") || args.includes("check:provider-defaults")), false, JSON.stringify(commands));
			// senpi#2943: the tag and the next-cycle commit come before main is synchronized, so a late main merge never
			// reaches the tagged commit, and main is pushed only after that merge.
			const last = (predicate) => commands.findLastIndex(predicate);
			const tag = last((args) => args[0] === "git" && args[1] === "tag");
			const nextCycle = last((args) => args[0] === "git" && args[1] === "commit" && args.at(-1) === "Add [Unreleased] section for next cycle");
			const sync = last((args) => args[0] === "git" && args[1] === "merge" && args.at(-1) === "origin/main");
			const pushMain = last((args) => args[0] === "git" && args[1] === "push" && args[3] === "main");
			assert.ok(tag >= 0 && nextCycle >= 0 && tag < sync && nextCycle < sync, JSON.stringify(commands));
			if (mergeStatus === 0) assert.ok(sync < pushMain, JSON.stringify(commands));
			assert.equal(result.status, mergeStatus, result.stderr);
			assert.deepEqual(commands.filter((args) => args[1] === "push"), mergeStatus === 0 ? [
				["git", "push", "origin", "main"],
				["git", "push", "origin", "v2026.9.12-3"],
			] : []);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
}
