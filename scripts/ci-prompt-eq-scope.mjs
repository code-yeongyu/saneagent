#!/usr/bin/env node

// Picks the fused-equivalence (EQ) cases a pull request must run because it changes prompt text their goldens capture
// (senpi#8311). A pull request runs the light checks only (ci.yml platform-scope `heavy`), so a prompt wording change
// with no golden re-record merged green and turned main red: 12756ec45b reworded the GPT eval-routing sentence E27
// records. The fused-equivalence job runs the selected cases on such a pull request, and the `Check and test` fan-in
// refuses a skipped EQ run once cases were selected (ci-platform-scope.mjs `verifyNeeds`).
//
//   git diff --no-renames --name-only <base> <head> | node scripts/ci-prompt-eq-scope.mjs select
//
// writes `cases=` (nothing selected), `cases=*` (every case) or `cases=E27` to GITHUB_OUTPUT.

import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** Every recorded case: fused-equivalence-qa.mjs runs them all when `--cases` is absent. */
export const ALL_EQ_CASES = "*";

/** Prompt sources by repo-relative path prefix, each with the EQ cases whose goldens capture its text. */
export const PROMPT_EQ_SOURCES = [
	// Model presets, the GPT eval routing among them, reach only a case whose model a preset matches: E27 runs
	// gpt-5.5 through the gitlab-duo example; every other case runs a model no preset claims.
	{ prefix: "packages/coding-agent/src/core/extensions/builtin/prompt-preset/", cases: ["E27"] },
	// The system prompt builders and the eval tool guidelines reach every request body.
	{ prefix: "packages/coding-agent/src/core/system-prompt.ts", cases: ALL_EQ_CASES },
	{ prefix: "packages/coding-agent/src/core/dynamic-prompt/", cases: ALL_EQ_CASES },
	{ prefix: "packages/senpi-codemode/src/prompt/", cases: ALL_EQ_CASES },
	// Built-in tools: each one's description, parameter schema and prompt guidelines sit in the request body's tool list,
	// which every golden captures (read-core.ts holds read's description and guidelines, bash-schema.ts bash's).
	{ prefix: "packages/coding-agent/src/core/tools/", cases: ALL_EQ_CASES },
	{ prefix: "packages/senpi-codemode/src/tool/", cases: ALL_EQ_CASES },
	{ prefix: "packages/coding-agent/src/core/extensions/builtin/ask-user/", cases: ALL_EQ_CASES },
	{ prefix: "packages/coding-agent/src/core/extensions/builtin/goal/", cases: ALL_EQ_CASES },
	{ prefix: "packages/coding-agent/src/core/extensions/builtin/mcp/", cases: ALL_EQ_CASES },
	{ prefix: "packages/coding-agent/src/core/extensions/builtin/terminal/tools/", cases: ALL_EQ_CASES },
	{ prefix: "packages/coding-agent/src/core/extensions/builtin/todotools/", cases: ALL_EQ_CASES },
	{ prefix: "packages/coding-agent/src/core/extensions/builtin/tool-search/", cases: ALL_EQ_CASES },
	{ prefix: "packages/coding-agent/src/core/extensions/builtin/webfetch/", cases: ALL_EQ_CASES },
	{ prefix: "packages/coding-agent/src/core/extensions/builtin/websearch/", cases: ALL_EQ_CASES },
];

const PROMPT_SOURCE_FILE = /\.(?:ts|mts|js|mjs)$/;
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]s$/;

/**
 * @param {readonly string[]} paths  repo-relative paths a pull request changes
 * @returns {string}  "" for no case, "*" for every case, else a sorted comma-separated case list
 */
export function selectPromptEqCases(paths) {
	const selected = new Set();
	for (const path of paths) {
		if (!PROMPT_SOURCE_FILE.test(path) || TEST_FILE.test(path)) continue;
		for (const { prefix, cases } of PROMPT_EQ_SOURCES) {
			if (!path.startsWith(prefix)) continue;
			if (cases === ALL_EQ_CASES) return ALL_EQ_CASES;
			for (const id of cases) selected.add(id);
		}
	}
	return [...selected].sort().join(",");
}

function main(argv) {
	const [command] = argv;
	if (command !== "select") throw new Error(`unknown command: ${command}`);
	const paths = readFileSync(0, "utf8")
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	const cases = selectPromptEqCases(paths);
	console.log(`prompt EQ cases: ${cases === "" ? "none" : cases} (${paths.length} changed paths)`);
	if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `cases=${cases}\n`);
	return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	process.exitCode = main(process.argv.slice(2));
}
