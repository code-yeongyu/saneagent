#!/usr/bin/env node

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { ALL_EQ_CASES, PROMPT_EQ_SOURCES, selectPromptEqCases } from "./ci-prompt-eq-scope.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const script = fileURLToPath(new URL("./ci-prompt-eq-scope.mjs", import.meta.url));
const eqDir = join(repoRoot, ".agents/skills/senpi-qa/scenarios/fused-equivalence");
const { jobs } = parse(readFileSync(join(repoRoot, ".github/workflows/ci.yml"), "utf8"));

// The paths 12756ec45b ("GPT presets read a file wide once and batch known independent calls") changed. It reworded
// the GPT eval-routing sentence E27's goldens capture and merged with no EQ run, which turned main red (senpi#8311).
const COMMIT_12756EC45B = [
	"packages/coding-agent/src/core/extensions/builtin/prompt-preset/gpt-6-astra.ts",
	"packages/coding-agent/src/core/extensions/builtin/prompt-preset/gpt-eval-routing.ts",
	"packages/coding-agent/test/suite/prompt-presets-gpt-6-astra.test.ts",
	"packages/coding-agent/test/suite/prompt-presets-native-baseline.json",
	"packages/coding-agent/test/suite/prompt-presets-shared-sections.test.ts",
];

// The file that defines each built-in tool the goldens record in a request body's tool list (senpi#8311 review).
const BUILTIN_TOOL_SOURCES = {
	read: "packages/coding-agent/src/core/tools/read-core.ts",
	write: "packages/coding-agent/src/core/tools/write-core.ts",
	edit: "packages/coding-agent/src/core/tools/edit-core.ts",
	bash: "packages/coding-agent/src/core/tools/bash-schema.ts",
	find: "packages/coding-agent/src/core/tools/find.ts",
	grep: "packages/coding-agent/src/core/tools/grep/index.ts",
	ls: "packages/coding-agent/src/core/tools/ls.ts",
	eval: "packages/senpi-codemode/src/tool/eval-tool.ts",
	ask_user_question: "packages/coding-agent/src/core/extensions/builtin/ask-user/family.ts",
	create_goal: "packages/coding-agent/src/core/extensions/builtin/goal/tool-registration.ts",
	update_goal: "packages/coding-agent/src/core/extensions/builtin/goal/tool-registration.ts",
	mcp_list_resources: "packages/coding-agent/src/core/extensions/builtin/mcp/resources.ts",
	mcp_read_resource: "packages/coding-agent/src/core/extensions/builtin/mcp/resources.ts",
	bash_output: "packages/coding-agent/src/core/extensions/builtin/terminal/tools/bash-output.ts",
	kill_bash: "packages/coding-agent/src/core/extensions/builtin/terminal/tools/kill-bash.ts",
	todo: "packages/coding-agent/src/core/extensions/builtin/todotools/tools/todo.ts",
	tool_search: "packages/coding-agent/src/core/extensions/builtin/tool-search/tool.ts",
	webfetch: "packages/coding-agent/src/core/extensions/builtin/webfetch/webfetch/tool.ts",
	web_search: "packages/coding-agent/src/core/extensions/builtin/websearch/websearch/tool.ts",
};

// Tools the case fixtures register (fixtures/, examples/extensions/with-deps, the fixture MCP servers), not built-ins.
const FIXTURE_TOOL = /^(?:eq_\w+|qa|task|parse_duration|mcp_fx\w+)$/;

/** Every tool name in a recorded request body's tool list, across all goldens. */
function goldenToolNames() {
	const names = new Set();
	for (const platform of ["linux-x64", "darwin-arm64"]) {
		const dir = join(eqDir, "golden", platform);
		for (const file of readdirSync(dir).filter((name) => name.endsWith(".json"))) {
			const { observations = {} } = JSON.parse(readFileSync(join(dir, file), "utf8"));
			for (const records of Object.values(observations)) {
				for (const record of Array.isArray(records) ? records : [records]) {
					for (const tool of record?.body?.tools ?? []) names.add(tool.name ?? tool.function?.name);
				}
			}
		}
	}
	return names;
}

function select(stdin) {
	const dir = mkdtempSync(join(tmpdir(), "ci-prompt-eq-scope-"));
	try {
		const output = join(dir, "output");
		writeFileSync(output, "");
		const run = spawnSync(process.execPath, [script, "select"], {
			encoding: "utf8",
			input: stdin,
			env: { ...process.env, GITHUB_OUTPUT: output },
		});
		assert.equal(run.status, 0, run.stderr);
		return readFileSync(output, "utf8");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

describe("prompt EQ case selection (senpi#8311)", () => {
	it("selects E27 for 12756ec45b's diff", () => {
		assert.equal(selectPromptEqCases(COMMIT_12756EC45B), "E27");
		assert.equal(select(`${COMMIT_12756EC45B.join("\n")}\n`), "cases=E27\n");
	});

	it("runs every case for a system-prompt builder or eval tool guideline change, which every golden captures", () => {
		for (const path of [
			"packages/coding-agent/src/core/system-prompt.ts",
			"packages/coding-agent/src/core/dynamic-prompt/tool-section.ts",
			"packages/senpi-codemode/src/prompt/eval-prompt-template.ts",
		]) {
			assert.equal(selectPromptEqCases([path]), ALL_EQ_CASES, path);
			assert.equal(selectPromptEqCases([COMMIT_12756EC45B[1], path]), ALL_EQ_CASES, path);
		}
	});

	it("runs every case for a change to a built-in tool's definition, which every request body's tool list carries", () => {
		for (const [tool, path] of Object.entries(BUILTIN_TOOL_SOURCES)) {
			assert.ok(readFileSync(join(repoRoot, path), "utf8").includes(`"${tool}"`), `${tool} is named in ${path}`);
			assert.equal(selectPromptEqCases([path]), ALL_EQ_CASES, path);
		}
		assert.equal(select("packages/coding-agent/src/core/tools/read-core.ts\n"), "cases=*\n");
	});

	it("maps every built-in tool a golden records to its defining source", () => {
		const names = goldenToolNames();
		assert.ok(names.has("read"));
		for (const name of names) {
			if (FIXTURE_TOOL.test(name)) continue;
			assert.ok(Object.hasOwn(BUILTIN_TOOL_SOURCES, name), `golden tool ${name} has no mapped source`);
		}
	});

	it("selects nothing for paths that feed no prompt text", () => {
		for (const path of [
			".github/workflows/ci.yml",
			"packages/coding-agent/src/core/agent-session.ts",
			"packages/coding-agent/src/core/extensions/builtin/prompt-preset/AGENTS.md",
			"packages/coding-agent/src/core/extensions/builtin/prompt-preset/changes.md",
			"packages/coding-agent/test/suite/prompt-presets-shared-sections.test.ts",
		]) {
			assert.equal(selectPromptEqCases([path]), "", path);
		}
		assert.equal(select(""), "cases=\n");
	});

	it("maps only to prompt sources that exist and cases recorded on both golden platforms", () => {
		for (const { prefix, cases } of PROMPT_EQ_SOURCES) {
			assert.ok(existsSync(join(repoRoot, prefix)), prefix);
			if (cases === ALL_EQ_CASES) continue;
			for (const id of cases) {
				for (const platform of ["linux-x64", "darwin-arm64"]) {
					assert.ok(existsSync(join(eqDir, "golden", platform, `${id}.json`)), `${id} ${platform}`);
				}
			}
		}
	});
});

describe("ci.yml wiring of the prompt EQ cases", () => {
	it("selects from the pull request merge commit's diff, outside the platform scope", () => {
		const scope = jobs["prompt-eq-scope"];
		assert.equal(scope.outputs.cases, "${{ steps.select.outputs.cases }}");
		const checkout = scope.steps.find((step) => String(step.uses).startsWith("actions/checkout@"));
		assert.equal(checkout.with["fetch-depth"], 2);
		const step = scope.steps.find((candidate) => candidate.id === "select");
		assert.match(step.run, /git diff --no-renames --name-only HEAD\^1 HEAD \| node scripts\/ci-prompt-eq-scope\.mjs select/);
	});

	it("runs the selected cases on a pull request and every case on a heavy run", () => {
		const eq = jobs["fused-equivalence"];
		assert.deepEqual(eq.needs, ["platform-scope", "prompt-eq-scope"]);
		assert.equal(eq.if, "needs.platform-scope.outputs.heavy == 'true' || needs.prompt-eq-scope.outputs.cases != ''");
		assert.equal(
			eq.env.EQ_CASES,
			"${{ needs.platform-scope.outputs.heavy != 'true' && needs.prompt-eq-scope.outputs.cases != '*' && needs.prompt-eq-scope.outputs.cases || '' }}",
		);
		const compare = eq.steps.find((step) => step.run?.includes("fused-equivalence-qa.mjs --compare"));
		assert.match(compare.run, /\$\{EQ_CASES:\+--cases "\$EQ_CASES"\}/);
	});

	it("makes the fan-in refuse a skipped EQ run once cases were selected", () => {
		const fanIn = jobs["check-and-test"];
		assert.ok(fanIn.needs.includes("prompt-eq-scope"));
		const verify = fanIn.steps.find((step) => step.run?.includes("ci-platform-scope.mjs verify"));
		assert.match(verify.run, /--eq-cases "\$\{\{ needs\.prompt-eq-scope\.outputs\.cases \}\}"/);
	});
});
