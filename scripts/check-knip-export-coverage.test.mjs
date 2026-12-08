#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { realTempDir } from "./knip-probe.test-support.mjs";

// check-knip-export-coverage.mjs holds a branch to the export coverage of the knip.jsonc it forked from (senpi#8360):
// a knip widening that lands on main after the fork must not fail the branch, a narrowing the branch makes still must.
// Each case runs the real script the way CI does (node --test, KNIP_COVERAGE_BASE naming the base branch) inside a
// small git repository whose main widened coverage after the branches forked.

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const knipConfig = ({ entries = ["src/index.ts", "src/tool.ts"], ignoreExports = [] } = {}) =>
	`${JSON.stringify(
		{
			entry: entries,
			project: ["src/**/*.ts"],
			includeEntryExports: true,
			ignoreIssues: Object.fromEntries(ignoreExports.map((file) => [file, ["exports"]])),
		},
		null,
		2,
	)}\n`;

let fixture;
const git = (...args) => execFileSync("git", args, { cwd: fixture, encoding: "utf8" }).trim();
const write = (file, text) => {
	mkdirSync(dirname(join(fixture, file)), { recursive: true });
	writeFileSync(join(fixture, file), text);
};
const commit = (message) => {
	git("add", "-A");
	git("commit", "-q", "-m", message);
};
// A branch forked from `from` that commits `files` ({ path: text }).
const branch = (name, from, files) => {
	git("switch", "-q", "-c", name, from);
	for (const [file, text] of Object.entries(files)) write(file, text);
	commit(name);
};

before(() => {
	fixture = realTempDir("knip-coverage-base-");
	git("init", "-q", "-b", "main");
	git("config", "user.email", "fixture@example.com");
	git("config", "user.name", "fixture");
	git("config", "commit.gpgsign", "false");
	for (const file of ["check-knip-export-coverage.mjs", "knip-probe.test-support.mjs"]) {
		mkdirSync(join(fixture, "scripts"), { recursive: true });
		copyFileSync(join(repo, "scripts", file), join(fixture, "scripts", file));
	}
	symlinkSync(join(repo, "node_modules"), join(fixture, "node_modules"), "dir");
	write(".gitignore", "node_modules\n");
	write("package.json", `${JSON.stringify({ name: "knip-coverage-fixture", private: true, type: "module" })}\n`);
	write("src/index.ts", 'import { a } from "./a.ts";\nimport { b } from "./b.ts";\nconsole.log(a, b);\n');
	write("src/a.ts", "export const a = 1;\n");
	write("src/b.ts", "export const b = 2;\n");
	write("src/tool.ts", "console.log('tool');\n");
	// The fork point: src/b.ts is exempt from export checks.
	write("knip.jsonc", knipConfig({ ignoreExports: ["src/b.ts"] }));
	commit("fork point");
	git("tag", "fork");
	// main widens coverage after the branches forked: src/b.ts becomes export-checked.
	write("knip.jsonc", knipConfig());
	commit("main widens knip coverage");
});

after(() => rmSync(fixture, { recursive: true, force: true }));

// Runs the copied script on `name` against base `main`, as the Static checks step does.
function coverageCheck(name) {
	git("switch", "-q", name);
	const env = { ...process.env, KNIP_COVERAGE_BASE: "main", KNIP_COVERAGE_HISTORY: "HEAD" };
	delete env.NODE_TEST_CONTEXT;
	const run = spawnSync(process.execPath, ["--test", "scripts/check-knip-export-coverage.mjs"], { cwd: fixture, env, encoding: "utf8" });
	return { status: run.status, output: `${run.stdout}${run.stderr}` };
}

test("a branch that forked before a main-only knip widening is not flagged", () => {
	branch("predates-widening", "fork", { "src/a.ts": "export const a = 10;\n" });
	const { status, output } = coverageCheck("predates-widening");
	assert.equal(status, 0, output);
});

test("a branch behind main by an unrelated knip widening of its own passes", () => {
	branch("behind-main", "fork", {
		"src/extra.ts": "export const extra = 3;\n",
		"knip.jsonc": knipConfig({ entries: ["src/index.ts", "src/tool.ts", "src/extra.ts"], ignoreExports: ["src/b.ts"] }),
	});
	const { status, output } = coverageCheck("behind-main");
	assert.equal(status, 0, output);
});

test("a branch that adds an exports ignore is still flagged", () => {
	branch("adds-ignore", "fork", { "knip.jsonc": knipConfig({ ignoreExports: ["src/b.ts", "src/a.ts"] }) });
	const { status, output } = coverageCheck("adds-ignore");
	assert.notEqual(status, 0, output);
	assert.match(output, /'src\/a\.ts'/);
	assert.doesNotMatch(output, /'src\/b\.ts'/);
});

test("a branch that drops an entry is still flagged", () => {
	branch("drops-entry", "fork", { "knip.jsonc": knipConfig({ entries: ["src/index.ts"], ignoreExports: ["src/b.ts"] }) });
	const { status, output } = coverageCheck("drops-entry");
	assert.notEqual(status, 0, output);
	assert.match(output, /'src\/tool\.ts'/);
});

test("a branch that merged main is held to main's widening", () => {
	branch("merged-main", "fork", { "src/a.ts": "export const a = 11;\n" });
	git("merge", "-q", "--no-edit", "main");
	write("knip.jsonc", knipConfig({ ignoreExports: ["src/b.ts"] }));
	commit("re-exempts src/b.ts after merging main");
	const { status, output } = coverageCheck("merged-main");
	assert.notEqual(status, 0, output);
	assert.match(output, /'src\/b\.ts'/);
});
