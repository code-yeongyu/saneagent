#!/usr/bin/env node
// senpi#7839: the hotfix route ships a published tag plus merged PRs. Release contract: only merged PRs on main ship,
// the tree is the base tag plus those picks plus today's release tooling, and a pick that does not apply stops the run
// with the fallback named. The tree tests drive a real temporary git repository.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { runPreflight } from "./release-preflight.mjs";
import { admitHotfix, buildHotfixTree, formatPicks, hotfixToolingPaths, parseHotfixPrs, parsePicks } from "./release-hotfix.mjs";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const merged = (sha, mergedAt, baseRefName = "main") => ({ state: "MERGED", baseRefName, mergeCommit: { oid: sha }, mergedAt });

/** A hotfix every admission check accepts; each case overrides only what it is about. */
const admissible = (overrides = {}) => ({
	base: "v2026.11.30",
	prs: "7836",
	latestPublished: () => "2026.11.30",
	published: () => true,
	tagCommit: () => SHA_A,
	pullRequest: () => merged(SHA_B, "2026-11-30T09:00:00Z"),
	onMain: () => true,
	...overrides,
});

describe("parseHotfixPrs", () => {
	it("reads numbers separated by commas or spaces, with or without #, once each", () => {
		assert.deepEqual(parseHotfixPrs("7836, #7840 7836"), [7836, 7840]);
	});
	it("refuses an empty list, a non-number and more than 20 PRs", () => {
		assert.throws(() => parseHotfixPrs(" "), /hotfix_prs is empty/);
		assert.throws(() => parseHotfixPrs("7836,abc"), /not a number: abc/);
		assert.throws(() => parseHotfixPrs(Array.from({ length: 21 }, (_, i) => i + 1).join(",")), /at most 20/);
	});
});

describe("admitHotfix", () => {
	it("defaults the base to npm latest and resolves each PR to its merge commit", () => {
		assert.deepEqual(admitHotfix(admissible({ base: "" })), { base: "v2026.11.30", baseSha: SHA_A, picks: [{ number: 7836, sha: SHA_B }], refusals: [] });
	});

	it("orders the picks as main merged them", () => {
		const prs = { 2: merged(SHA_A, "2026-11-30T10:00:00Z"), 1: merged(SHA_B, "2026-11-30T09:00:00Z") };
		const { picks } = admitHotfix(admissible({ prs: "2,1", pullRequest: (n) => prs[n] }));
		assert.deepEqual(picks.map(({ number }) => number), [1, 2]);
	});

	it("refuses everything that would ship what users do not run or main does not have, all at once", () => {
		const { refusals } = admitHotfix(
			admissible({
				prs: "1,2,3",
				published: () => false,
				pullRequest: (n) => [null, { state: "OPEN", baseRefName: "main", mergeCommit: null }, merged(SHA_B, "", "dev"), merged(SHA_A, "")][n],
				onMain: () => false,
			}),
		);
		assert.deepEqual(refusals, [
			"hotfix_base v2026.11.30 is not published on npm; a hotfix starts from a release users already run",
			"#1 is open, not merged; a hotfix ships only pull requests main already has",
			"#2 was merged into dev, not main",
			`#3's merge commit ${SHA_A.slice(0, 12)} is not on origin/main`,
		]);
	});

	it("refuses a base that is not a release tag or does not exist", () => {
		assert.match(admitHotfix(admissible({ base: "main" })).refusals[0], /not a release tag/);
		assert.match(admitHotfix(admissible({ tagCommit: () => null })).refusals[0], /does not exist on origin/);
	});
});

describe("picks between preflight and the release job", () => {
	it("round-trips and refuses a malformed entry", () => {
		const picks = [{ number: 7836, sha: SHA_A }, { number: 7840, sha: SHA_B }];
		assert.deepEqual(parsePicks(formatPicks(picks)), picks);
		assert.throws(() => parsePicks("7836=abc"), /not <pr>=<40-hex sha>/);
	});
});

describe("runPreflight in hotfix mode", () => {
	const deps = (overrides = {}) => ({
		version: "2026.11.30-2",
		forceTests: false,
		headSha: () => SHA_A,
		assertOnMain: () => {},
		nextVersion: () => assert.fail("explicit version"),
		tagExists: () => false,
		published: () => false,
		assertPublishSetKnown: () => {},
		platformBlockers: () => assert.fail("a hotfix does not read main's platform legs"),
		checkRuns: () => assert.fail("a hotfix does not read main's CI"),
		hotfix: admissible(),
		...overrides,
	});

	it("admits the hotfix without main's gates and returns its base and picks", () => {
		const result = runPreflight(deps());
		assert.deepEqual(result.refusals, []);
		assert.deepEqual(result.hotfix, { base: "v2026.11.30", picks: [{ number: 7836, sha: SHA_B }] });
	});

	it("refuses sha and force_tests alongside a hotfix", () => {
		const { refusals } = runPreflight(deps({ sha: SHA_A, forceTests: true }));
		assert.ok(refusals.some((line) => line.includes("cannot be combined with sha")));
		assert.ok(refusals.some((line) => line.includes("cannot be combined with force_tests")));
	});
});

describe("hotfixToolingPaths", () => {
	it("follows the release workflows to their scripts and the scripts' relative imports, never tests", () => {
		const files = {
			".github/workflows/publish-npm.yml": "run: node scripts/release.mjs && node scripts/publish.mjs",
			".github/workflows/build-binaries.yml": "run: bash scripts/release-draft-cleanup.sh",
			"scripts/release.mjs": 'import { a } from "./release-a.mjs";\nimport "./release.test.mjs";',
			"scripts/release-a.mjs": 'const b = await import("./lib/b.mjs");',
			"scripts/lib/b.mjs": 'export { c } from "../release-c.mjs";',
			"scripts/release-c.mjs": "",
			"scripts/publish.mjs": "",
			"scripts/release-draft-cleanup.sh": "",
			"scripts/release.test.mjs": "",
		};
		const paths = hotfixToolingPaths({ ref: "x", show: (_ref, path) => files[path] ?? null });
		assert.deepEqual(paths, [
			".github/workflows/build-binaries.yml",
			".github/workflows/publish-npm.yml",
			"scripts/lib/b.mjs",
			"scripts/publish.mjs",
			"scripts/release-a.mjs",
			"scripts/release-c.mjs",
			"scripts/release-draft-cleanup.sh",
			"scripts/release.mjs",
		]);
	});
});

describe("buildHotfixTree on a real repository", () => {
	let repo;
	const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	const write = (path, text) => {
		mkdirSync(dirname(join(repo, path)), { recursive: true });
		writeFileSync(join(repo, path), text);
	};
	const commit = (message) => {
		git("add", "-A");
		git("commit", "-q", "-m", message);
		return git("rev-parse", "HEAD").trim();
	};
	const run = (bin, args) => execFileSync(bin, ["-C", repo, ...args], { stdio: "pipe" });
	const capture = (bin, args) => execFileSync(bin, ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	let fix;
	let conflicting;
	let dispatch;

	before(() => {
		repo = mkdtempSync(join(tmpdir(), "senpi-hotfix-test-"));
		git("init", "-q", "-b", "main");
		git("config", "user.email", "t@example.com");
		git("config", "user.name", "t");
		write(".github/workflows/publish-npm.yml", "run: node scripts/release.mjs\n");
		write("scripts/release.mjs", 'import "./release-a.mjs";\n');
		write("scripts/release-a.mjs", "export {};\n");
		write("app.txt", "v1\n");
		commit("base");
		git("tag", "v2026.1.1");
		git("checkout", "-q", "-b", "fix");
		write("fix.txt", "fixed\n");
		commit("the fix");
		git("checkout", "-q", "main");
		write("unrelated.txt", "not shipped\n");
		commit("unrelated main work");
		git("merge", "-q", "--no-ff", "-m", "Merge pull request #1", "fix");
		fix = git("rev-parse", "HEAD").trim();
		write("app.txt", "v2\n");
		commit("main moves app");
		git("checkout", "-q", "-b", "clash");
		write("app.txt", "v3\n");
		commit("clashing fix");
		git("checkout", "-q", "main");
		git("merge", "-q", "--no-ff", "-m", "Merge pull request #2", "clash");
		conflicting = git("rev-parse", "HEAD").trim();
		write("scripts/release-a.mjs", 'import "./release-b.mjs";\n');
		write("scripts/release-b.mjs", "export {};\n");
		write("scripts/release-b.test.mjs", "test only\n");
		dispatch = commit("newer release tooling");
	});
	after(() => rmSync(repo, { recursive: true, force: true }));

	it("ships the base plus the picked merge, with today's release tooling, and nothing else from main", () => {
		const changed = buildHotfixTree({ base: "v2026.1.1", picks: [{ number: 1, sha: fix }], dispatchSha: dispatch, branch: "hotfix/v2026.1.2", run, capture, log: () => {} });
		assert.deepEqual(changed, ["scripts/release-a.mjs", "scripts/release-b.mjs"]);
		assert.equal(git("branch", "--show-current").trim(), "hotfix/v2026.1.2");
		assert.equal(readFileSync(join(repo, "fix.txt"), "utf8"), "fixed\n");
		assert.equal(readFileSync(join(repo, "app.txt"), "utf8"), "v1\n");
		for (const absent of ["unrelated.txt", "scripts/release-b.test.mjs"]) assert.equal(existsSync(join(repo, absent)), false, absent);
		assert.equal(git("status", "--porcelain").trim(), "");
	});

	it("stops on a pick that does not apply, names the fallback and leaves no cherry-pick in progress", () => {
		assert.throws(
			() => buildHotfixTree({ base: "v2026.1.1", picks: [{ number: 2, sha: conflicting }], dispatchSha: dispatch, branch: "hotfix/v2026.1.3", run, capture, log: () => {} }),
			/#2 .* does not apply cleanly to v2026\.1\.1\. Add the merged PRs it builds on/,
		);
		assert.equal(existsSync(join(repo, ".git", "CHERRY_PICK_HEAD")), false);
		assert.equal(git("status", "--porcelain").trim(), "");
	});
});
