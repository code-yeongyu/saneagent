#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { realTempDir } from "./knip-probe.test-support.mjs";

// The `Knip export coverage` step of ci.yml fetches the base branch and the branch history down to their merge base
// before the coverage check runs (senpi#8360). Outside a pull request (a dispatch of a branch) the history is the
// checked-out commit, so it must deepen too, past the step's deepest --depth when the fork is older (senpi#8505).
// Each case runs the step's own shell, up to the coverage check, in a --depth=1 clone of a local repository.

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BEHIND = 4200;

/** The step's `run:` block without its last line (the coverage check), followed by the merge base it found. */
function fetchScript() {
	const lines = readFileSync(join(repo, ".github/workflows/ci.yml"), "utf8").split("\n");
	const step = lines.findIndex((line) => line.trim() === "- name: Knip export coverage");
	assert.ok(step >= 0, "ci.yml has a Knip export coverage step");
	const run = lines.findIndex((line, index) => index > step && line.trim() === "run: |");
	const indent = lines[run + 1].length - lines[run + 1].trimStart().length;
	const body = [];
	for (const line of lines.slice(run + 1)) {
		if (line.trim() !== "" && line.length - line.trimStart().length < indent) break;
		body.push(line.slice(indent));
	}
	const check = body.findLastIndex((line) => line.startsWith("KNIP_COVERAGE_BASE="));
	assert.ok(check >= 0, "the step ends with the coverage check");
	return `set -e\n${body.slice(0, check).join("\n")}\ngit merge-base "origin/\${BASE_REF}" "$history"\n`;
}

let root;
let origin;
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 << 20 }).trim();

before(() => {
	root = realTempDir("ci-knip-fetch-");
	origin = join(root, "origin.git");
	git(root, "init", "-q", "--bare", "-b", "main", origin);
	git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
	// main: a root commit (the fork point) then BEHIND linear commits; refs/heads/old forks from the root; PR 7 is a
	// branch one commit past main's tip. fast-import writes them in one pass.
	const stream = ["reset refs/heads/main"];
	const mark = (n, parent, message) => {
		stream.push(`commit refs/heads/main`, `mark :${n}`, `committer CI <ci@example.com> ${1_700_000_000 + n} +0000`);
		stream.push(`data ${message.length}`, message);
		if (parent) stream.push(`from :${parent}`);
		stream.push(`M 644 inline f`, `data ${String(n).length}`, String(n), "");
	};
	mark(1, 0, "fork");
	for (let n = 2; n <= BEHIND + 1; n++) mark(n, n - 1, `main ${n}`);
	stream.push("commit refs/heads/old", "mark :900001", "committer CI <ci@example.com> 1800000000 +0000", "data 3", "old", "from :1", "M 644 inline g", "data 3", "old", "");
	stream.push("commit refs/pull/7/head", "mark :900002", "committer CI <ci@example.com> 1800000001 +0000", "data 2", "pr", `from :${BEHIND + 1}`, "M 644 inline g", "data 2", "pr", "");
	const imported = spawnSync("git", ["fast-import", "--quiet"], { cwd: origin, input: `${stream.join("\n")}\n` });
	assert.equal(imported.status, 0, imported.stderr?.toString());
});

after(() => rmSync(root, { recursive: true, force: true }));

/** A --depth=1 checkout of `ref` like actions/checkout's, then the step's fetch under `env`. */
function runStep(name, ref, env) {
	const work = join(root, name);
	git(root, "init", "-q", work);
	git(work, "remote", "add", "origin", `file://${origin}`);
	git(work, "fetch", "-q", "--no-tags", "--depth=1", "origin", ref);
	git(work, "checkout", "-q", "FETCH_HEAD");
	const result = spawnSync("bash", ["-c", fetchScript()], { cwd: work, encoding: "utf8", env: { ...process.env, ...env } });
	return { ...result, work };
}

test("a dispatch of a branch forked more generations back than the deepest --depth finds its true merge base", () => {
	const fork = git(origin, "rev-parse", "refs/heads/old^");
	const { status, stdout, stderr } = runStep("dispatch", "refs/heads/old", { BASE_REF: "main", PR_NUMBER: "" });
	assert.equal(status, 0, stderr);
	assert.equal(stdout.trim().split("\n").at(-1), fork);
});

test("a pull request run still resolves its merge base through the PR head", () => {
	const { status, stdout, stderr } = runStep("pull", "refs/pull/7/head", { BASE_REF: "main", PR_NUMBER: "7" });
	assert.equal(status, 0, stderr);
	assert.equal(stdout.trim().split("\n").at(-1), git(origin, "rev-parse", "main"));
});

test("a push to main resolves at the first depth", () => {
	const { status, stdout, stderr } = runStep("push", "refs/heads/main", { BASE_REF: "main", PR_NUMBER: "" });
	assert.equal(status, 0, stderr);
	assert.equal(stdout.trim().split("\n").at(-1), git(origin, "rev-parse", "main"));
	assert.doesNotMatch(stdout, /fetching deeper/);
});
