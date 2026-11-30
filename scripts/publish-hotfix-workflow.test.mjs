#!/usr/bin/env node
// senpi#7839: the hotfix inputs of publish-npm.yml. Release security contract: only admin or maintain starts a hotfix,
// it must carry a reason and an incident, it never mixes with the pinned, forced or publish-only paths, and the picks
// preflight admitted are what the release job builds. These tests run the steps' own scripts, never a copy of them.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { planHotfixDispatch } from "./hotfix-release.mjs";
import { evaluateExpression, jobStep, workflowJob } from "./workflow-text.test-support.mjs";

const workflow = readFileSync(new URL("../.github/workflows/publish-npm.yml", import.meta.url), "utf8");
const preflight = workflowJob(workflow, "preflight");
const release = workflowJob(workflow, "release");
const admission = jobStep(preflight, "Admit the hotfix dispatch");
const scriptOf = (step) => step.match(/run: \|\n([\s\S]*)/)?.[1].replace(/^ {10}/gm, "");
const INCIDENT = "https://github.com/code-yeongyu/senpi/issues/7839";

const root = mkdtempSync(join(tmpdir(), "hotfix-admission-"));
after(() => rmSync(root, { recursive: true, force: true }));
const bin = join(root, "bin");
mkdirSync(bin);
// The fake gh answers a collaborator-permission read with "write" for FAKE_WRITE_LOGIN and "maintain" for anyone else.
writeFileSync(join(bin, "gh"), `#!/bin/sh\ncase "$2" in *"/$FAKE_WRITE_LOGIN/"*) echo write ;; *) echo maintain ;; esac\n`);
chmodSync(join(bin, "gh"), 0o755);

function runAdmission(overrides = {}) {
	const env = {
		HOTFIX_PRS: "7836",
		HOTFIX_REASON: "crash at start",
		HOTFIX_INCIDENT: INCIDENT,
		RELEASE_SHA: "",
		CI_BASIS_RECEIPT: "",
		FORCE_TESTS: "false",
		ACTOR: "owner",
		TRIGGERING_ACTOR: "lane",
		GH_REPO: "o/r",
		GH_TOKEN: "t",
		FAKE_WRITE_LOGIN: "nobody",
		...overrides,
	};
	const result = spawnSync("bash", ["-c", scriptOf(admission)], {
		env: { PATH: `${bin}:${process.env.PATH}`, GITHUB_STEP_SUMMARY: join(root, "summary.md"), ...env },
		encoding: "utf8",
	});
	return { status: result.status, errors: result.stderr.split("\n").filter((line) => line.startsWith("::error::")) };
}

describe("hotfix admission step", () => {
	it("runs when any hotfix input is set, and reads its inputs through env only", () => {
		const condition = admission.match(/\n {8}if: (.*)/)?.[1];
		assert.equal(evaluateExpression(condition, { inputs: { hotfix_prs: "", hotfix_base: "", hotfix_reason: "", hotfix_incident: "" } }), false);
		assert.equal(evaluateExpression(condition, { inputs: { hotfix_prs: "", hotfix_base: "v1", hotfix_reason: "", hotfix_incident: "" } }), true);
		assert.doesNotMatch(scriptOf(admission), /\$\{\{/);
	});

	it("admits a maintainer's hotfix with a reason and an incident", () => {
		assert.deepEqual(runAdmission(), { status: 0, errors: [] });
	});

	it("refuses each defeat condition with its own error", () => {
		const cases = [
			[{ HOTFIX_PRS: "" }, "hotfix_prs is empty"],
			[{ HOTFIX_REASON: "  " }, "hotfix_reason is empty"],
			[{ HOTFIX_INCIDENT: "https://example.com/x" }, "hotfix_incident must be an issue URL"],
			[{ RELEASE_SHA: "a".repeat(40) }, "cannot be combined with sha"],
			[{ CI_BASIS_RECEIPT: "r" }, "cannot be combined with ci_basis_receipt"],
			[{ FORCE_TESTS: "true" }, "cannot be combined with force_tests"],
			[{ FAKE_WRITE_LOGIN: "lane" }, "lane has the 'write' role"],
			[{ ACTOR: "bad login!" }, "is missing or not a GitHub login"],
		];
		for (const [overrides, expected] of cases) {
			const { status, errors } = runAdmission(overrides);
			assert.equal(status, 1, expected);
			assert.equal(errors.length, 1, `${expected}: ${errors.join(" | ")}`);
			assert.ok(errors[0].includes(expected), `${expected}: ${errors[0]}`);
		}
	});
});

describe("hotfix wiring through preflight and the release job", () => {
	it("passes the admitted base and picks from preflight to release.mjs, and installs a checksummed gitleaks first", () => {
		assert.match(preflight, /hotfix_picks: \$\{\{ steps\.preflight\.outputs\.hotfix_picks \}\}/);
		assert.match(jobStep(preflight, "Run the first-minute checks"), /ARGS\+=\(--hotfix-prs "\$HOTFIX_PRS" --hotfix-base "\$HOTFIX_BASE"\)/);
		const run = jobStep(release, "Run release");
		assert.match(run, /HOTFIX_PICKS: \$\{\{ needs\.preflight\.outputs\.hotfix_picks \}\}/);
		assert.match(run, /ARGS\+=\(--hotfix-base "\$HOTFIX_BASE" --hotfix-picks "\$HOTFIX_PICKS"\)/);
		assert.match(jobStep(release, "Install gitleaks for the hotfix delta scan"), /sha256sum -c -/);
	});

	it("refuses hotfix inputs on a publish-only run", () => {
		assert.match(jobStep(workflowJob(workflow, "require-version"), "Require a version for publish-only"), /hotfix_prs starts a hotfix release/);
	});
});

describe("planHotfixDispatch (scripts/hotfix-release.mjs)", () => {
	const plan = (overrides = {}) =>
		planHotfixDispatch({
			prs: "7836",
			reason: "crash at start",
			incident: INCIDENT,
			dryRun: false,
			repo: "code-yeongyu/senpi",
			pullRequest: () => ({ state: "MERGED", baseRefName: "main" }),
			tagExists: () => true,
			...overrides,
		});

	it("builds the gh workflow run line on main with every hotfix input", () => {
		assert.deepEqual(plan({ base: "v2026.11.30", dryRun: true }), {
			refusals: [],
			args: [
				"workflow", "run", "publish-npm.yml", "--repo", "code-yeongyu/senpi", "--ref", "main",
				"-f", "hotfix_prs=7836", "-f", "hotfix_reason=crash at start", "-f", `hotfix_incident=${INCIDENT}`,
				"-f", "hotfix_base=v2026.11.30", "-f", "dry_run=true",
			],
		});
	});

	it("refuses locally what the workflow would refuse", () => {
		const { refusals } = plan({ reason: "", incident: "x", base: "v2026.11.31", tagExists: () => false, pullRequest: () => ({ state: "OPEN", baseRefName: "main" }) });
		assert.deepEqual(refusals, [
			"#7836 is open; merge it to main first",
			"--reason is required: one line on why this cannot wait for a normal release",
			"--incident must be an issue URL like https://github.com/code-yeongyu/senpi/issues/123",
			"--base v2026.11.31 does not exist on code-yeongyu/senpi",
		]);
	});
});
