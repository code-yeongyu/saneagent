#!/usr/bin/env node

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { classify, DOCS_ONLY_JOBS, HEAVY_JOBS, isDocsOnly, PLATFORM_JOBS, verifyNeeds } from "./ci-platform-scope.mjs";

const workflowDir = new URL("../.github/workflows/", import.meta.url);
const workflow = (file) => parse(readFileSync(new URL(file, workflowDir), "utf8"));
const script = fileURLToPath(new URL("./ci-platform-scope.mjs", import.meta.url));
const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const FULL_IF = "needs.platform-scope.outputs.full == 'true'";
const CLASSIFY = "ci-platform-scope.mjs classify";
// The workflows with macOS/Windows legs, by file and workflow name.
const PLATFORM_WORKFLOWS = {
	"ci.yml": "CI",
	"native-prebuilds.yml": "Native Prebuilds",
	"read-summary-binary-parity.yml": "Read summary binary parity",
	"session-worker-compile.yml": "Compiled session worker",
};
const LINUX_MATRIX = (job) => Array.isArray(job.strategy?.matrix?.os) && job.strategy.matrix.os.every((label) => /^ubuntu-/.test(label));

// Runs a workflow's own classify step (its run text and env expressions) the way the runner would, for one event.
function decide(file, jobName, { event }) {
	const step = workflow(file).jobs[jobName].steps.find((candidate) => candidate.run?.includes(CLASSIFY));
	assert.ok(step, `${file}: ${jobName} has no classify step`);
	const dir = mkdtempSync(join(tmpdir(), "ci-platform-scope-"));
	try {
		const output = join(dir, "output");
		writeFileSync(output, "");
		const env = { ...process.env, GITHUB_OUTPUT: output, EVENT_NAME: event };
		for (const [name, value] of Object.entries(step.env ?? {})) {
			if (name !== "EVENT_NAME") env[name] = String(value);
		}
		const run = spawnSync("bash", ["-c", step.run], { cwd: repoRoot, encoding: "utf8", env });
		assert.equal(run.status, 0, `${file}: ${run.stderr}`);
		return readFileSync(output, "utf8");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

describe("platform scope classifier (senpi#6834)", () => {
	// senpi#7969: the event alone decides; no label turns the platform set on for a pull request.
	it("keeps every pull request on Linux and runs the full set for every other event", () => {
		for (const event of ["pull_request", "pull_request_target", "merge_group"]) assert.equal(classify({ event }).full, false, event);
		for (const event of ["push", "workflow_dispatch", "schedule"]) assert.equal(classify({ event }).full, true, event);
	});

	it("writes the decision to GITHUB_OUTPUT from the CLI", () => {
		const dir = mkdtempSync(join(tmpdir(), "ci-platform-scope-"));
		try {
			const output = join(dir, "output");
			writeFileSync(output, "");
			for (const event of ["pull_request", "push"]) {
				const result = spawnSync(process.execPath, [script, "classify", "--event", event],
					{ encoding: "utf8", env: { ...process.env, GITHUB_OUTPUT: output } });
				assert.equal(result.status, 0, result.stderr);
			}
			assert.equal(readFileSync(output, "utf8"), "full=false\nfull=true\n");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

// senpi#8348: a pull request of prose outside the package, crate, skill and automation trees skips the docs-only jobs.
describe("docs-only classifier", () => {
	it("is docs-only only when every path is Markdown outside packages/, crates/, .agents/ and .github/", () => {
		assert.equal(isDocsOnly(["README.md", "docs/guide.mdx", "changes/unreleased/1.md"]), true);
		for (const path of ["packages/coding-agent/docs/x.md", "packages/ai/src/p.md", "crates/senpi-pty/README.md", ".agents/skills/senpi-qa/SKILL.md", ".github/agent/README.md", "scripts/x.mjs", "package.json"])
			assert.equal(isDocsOnly(["README.md", path]), false, path);
		assert.equal(isDocsOnly([]), false);
		assert.equal(isDocsOnly(undefined), false);
	});

	it("never changes the platform set, and is never docs-only outside a pull request", () => {
		assert.deepEqual(classify({ event: "pull_request", changedPaths: ["README.md"] }).full, false);
		assert.equal(classify({ event: "pull_request", changedPaths: ["README.md"] }).docsOnly, true);
		assert.equal(classify({ event: "pull_request", changedPaths: ["README.md", "packages/ai/src/a.ts"] }).docsOnly, false);
		assert.equal(classify({ event: "pull_request" }).docsOnly, false);
		for (const event of ["push", "workflow_dispatch", "schedule"]) {
			const decision = classify({ event, changedPaths: ["README.md"] });
			assert.deepEqual([decision.full, decision.docsOnly], [true, false], event);
		}
	});

	it("writes docs_only from the CLI only when given a changed-file list", () => {
		const dir = mkdtempSync(join(tmpdir(), "ci-platform-scope-"));
		try {
			const output = join(dir, "output");
			const list = join(dir, "files");
			writeFileSync(output, "");
			const run = (files) => {
				writeFileSync(list, files);
				const result = spawnSync(process.execPath, [script, "classify", "--event", "pull_request", "--changed-files", list],
					{ encoding: "utf8", env: { ...process.env, GITHUB_OUTPUT: output } });
				assert.equal(result.status, 0, result.stderr);
			};
			run("README.md\ndocs/a.md\n");
			run("README.md\npackages/ai/src/a.ts\n");
			assert.equal(readFileSync(output, "utf8"), "full=false\ndocs_only=true\nfull=false\ndocs_only=false\n");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("pull request runners across every workflow (senpi#6834)", () => {
	const PR_EVENTS = ["pull_request", "pull_request_target", "merge_group"];
	const files = readdirSync(workflowDir).filter((file) => /\.ya?ml$/.test(file));
	const triggers = (on) => typeof on === "string" ? [on] : Array.isArray(on) ? on : Object.keys(on ?? {});
	const prTriggered = files.filter((file) => triggers(workflow(file).on).some((event) => PR_EVENTS.includes(event)));
	// A workflow a PR-triggered workflow calls runs with that pull request's event too.
	const called = prTriggered.flatMap((file) => Object.values(workflow(file).jobs).flatMap((job) =>
		job.uses?.startsWith("./.github/workflows/") ? [job.uses.slice("./.github/workflows/".length)] : []));
	const reachable = [...new Set([...prTriggered, ...called])].sort();
	const LINUX = /^ubuntu-/;

	it("PLATFORM_WORKFLOWS names exactly the pull request workflows that can reach a macOS/Windows runner", () => {
		const platform = reachable.filter((file) => Object.values(workflow(file).jobs).some((job) => !job.uses && !/^ubuntu-/.test(String(job["runs-on"])) && !LINUX_MATRIX(job)));
		assert.deepEqual(platform, Object.keys(PLATFORM_WORKFLOWS).sort());
		for (const [file, name] of Object.entries(PLATFORM_WORKFLOWS)) assert.equal(workflow(file).name, name, file);
	});

	for (const file of reachable) {
		it(`${file} schedules macOS/Windows on a pull request only through the platform scope`, () => {
			const { jobs } = workflow(file);
			for (const [name, job] of Object.entries(jobs)) {
				if (job.uses) continue;
				const runsOn = String(job["runs-on"]);
				if (LINUX.test(runsOn)) continue;
				const where = `${file}: ${name} (runs-on ${runsOn})`;
				if (/macos|windows/.test(runsOn)) {
					assert.equal(job.if, FULL_IF, where);
					assert.ok([job.needs].flat().includes("platform-scope"), where);
				} else if (runsOn === "${{ matrix.os }}") {
					const os = job.strategy.matrix.os;
					if (Array.isArray(os)) assert.ok(os.every((label) => LINUX.test(label)), where);
					else {
						assert.match(os, /^\$\{\{ fromJSON\(needs\.platform-scope\.outputs\.full == 'true' && '\[.*\]' \|\| '\["ubuntu-latest"\]'\) \}\}$/, where);
						assert.ok([job.needs].flat().includes("platform-scope"), where);
					}
				} else if (runsOn === "${{ matrix.runner }}") {
					// The matrix comes from a planning job, which must narrow it by the scope decision.
					const planner = String(job.strategy.matrix).match(/needs\.([\w-]+)\.outputs\./)?.[1];
					assert.ok(planner, where);
					const steps = jobs[planner].steps;
					const scope = steps.find((step) => step.run?.includes(CLASSIFY));
					assert.ok(scope?.id, `${where}: ${planner} classifies`);
					assert.ok(steps.some((step) => String(step.env?.FULL).includes(`steps.${scope.id}.outputs.full`)), `${where}: ${planner} passes the decision on`);
				} else {
					assert.fail(`${where}: unrecognised runner`);
				}
			}
		});
	}

	it("decides from the event alone in every workflow that classifies", () => {
		const scoped = [["ci.yml", "platform-scope"], ["read-summary-binary-parity.yml", "platform-scope"], ["session-worker-compile.yml", "platform-scope"], ["native-prebuilds.yml", "plan"]];
		for (const [file, job] of scoped) {
			assert.equal(decide(file, job, { event: "pull_request" }), "full=false\n", file);
			const steps = workflow(file).jobs[job].steps;
			// senpi#8348: ci.yml lists a pull request's files for the docs-only decision alone; `full` never reads them.
			const diffReaders = steps.filter((step) => /pulls\/.*\/files/.test(step.run ?? "")).map((step) => step.name);
			assert.deepEqual(diffReaders, file === "ci.yml" ? ["List changed files"] : [], `${file} reads no diff for the platform set`);
			assert.ok(!steps.some((step) => /labels/.test(JSON.stringify(step.env ?? {}))), `${file} reads no label`);
		}
		for (const [file, job] of scoped.slice(0, 3)) assert.equal(decide(file, job, { event: "push" }), "full=true\n", file);
	});
});

describe("Check and test fan-in", () => {
	const needs = (override) => Object.fromEntries(
		["check", "platform-scope", ...PLATFORM_JOBS, ...HEAVY_JOBS].map((name) => [name, { result: override[name] ?? "success" }]));

	it("accepts skipped platform jobs only when the run was decided not full", () => {
		const skipped = Object.fromEntries(PLATFORM_JOBS.map((name) => [name, "skipped"]));
		assert.deepEqual(verifyNeeds(needs(skipped), "false"), []);
		assert.equal(verifyNeeds(needs(skipped), "true").length, PLATFORM_JOBS.length);
		// platform-scope failed: no output, so nothing may be skipped.
		assert.equal(verifyNeeds(needs({ ...skipped, "platform-scope": "failure" }), "").length, PLATFORM_JOBS.length + 1);
	});

	// senpi#7904: a pull request skips the heavy Linux jobs; every other event must run them.
	it("accepts skipped heavy Linux jobs only when the run was decided light", () => {
		const skipped = Object.fromEntries(HEAVY_JOBS.map((name) => [name, "skipped"]));
		assert.deepEqual(verifyNeeds(needs(skipped), "true", "false"), []);
		assert.equal(verifyNeeds(needs(skipped), "true", "true").length, HEAVY_JOBS.length);
		assert.equal(verifyNeeds(needs(skipped), "true").length, HEAVY_JOBS.length);
		assert.equal(verifyNeeds(needs({ ...skipped, "test-coding-agent": "failure" }), "true", "false").length, 1);
	});

	// senpi#8348: a docs-only pull request skips the docs-only jobs; any other run must run them.
	it("accepts skipped docs-only jobs only when the run was decided docs-only", () => {
		const all = (override) => ({ ...needs(override), ...Object.fromEntries(DOCS_ONLY_JOBS.map((name) => [name, { result: override[name] ?? "success" }])) });
		const skipped = Object.fromEntries(DOCS_ONLY_JOBS.map((name) => [name, "skipped"]));
		assert.deepEqual(verifyNeeds(all(skipped), "false", "false", "true"), []);
		assert.equal(verifyNeeds(all(skipped), "false", "false", "false").length, DOCS_ONLY_JOBS.length);
		assert.equal(verifyNeeds(all(skipped), "false", "false", "").length, DOCS_ONLY_JOBS.length);
		assert.equal(verifyNeeds(all(skipped), "false", "false").length, DOCS_ONLY_JOBS.length);
		assert.deepEqual(verifyNeeds(all({ ...skipped, check: "skipped" }), "false", "false", "true"), ["check finished with result 'skipped'"]);
	});

	it("rejects a skipped non-platform job and any failed or cancelled job", () => {
		assert.deepEqual(verifyNeeds(needs({ check: "skipped" }), "false"), ["check finished with result 'skipped'"]);
		for (const result of ["failure", "cancelled"]) {
			assert.equal(verifyNeeds(needs({ "macos-combined": result }), "false").length, 1, result);
		}
	});

	it("exits non-zero from the CLI when a job failed", () => {
		const run = (override) => spawnSync(process.execPath, [script, "verify", "--full", "false"],
			{ encoding: "utf8", env: { ...process.env, NEEDS_JSON: JSON.stringify(needs(override)) } });
		assert.equal(run({ "macos-combined": "skipped" }).status, 0);
		assert.equal(run({ "macos-combined": "failure" }).status, 1);
		assert.equal(run({ "test-coding-agent": "skipped" }).status, 1);
		const light = spawnSync(process.execPath, [script, "verify", "--full", "false", "--heavy", "false"],
			{ encoding: "utf8", env: { ...process.env, NEEDS_JSON: JSON.stringify(needs({ "test-coding-agent": "skipped" })) } });
		assert.equal(light.status, 0);
	});
});

describe("ci.yml wiring", () => {
	const { jobs, on } = workflow("ci.yml");

	it("gates exactly the macOS/Windows-only jobs on the platform scope", () => {
		const platformOnly = Object.keys(jobs).filter((name) => /macos|windows/.test(String(jobs[name]["runs-on"])));
		assert.deepEqual(platformOnly.sort(), [...PLATFORM_JOBS].sort());
		for (const [name, job] of Object.entries(jobs)) {
			if (!PLATFORM_JOBS.includes(name)) assert.notEqual(job.if, FULL_IF, name);
		}
	});

	it("feeds every gated job and the scope itself into the fan-in through the verifier", () => {
		const fanIn = jobs["check-and-test"];
		for (const name of ["platform-scope", ...PLATFORM_JOBS]) assert.ok(fanIn.needs.includes(name), name);
		const verify = fanIn.steps.find((step) => step.run?.includes("ci-platform-scope.mjs verify"));
		assert.ok(verify);
		assert.equal(verify.env.NEEDS_JSON, "${{ toJSON(needs) }}");
		assert.match(verify.run, /--full "\$\{\{ needs\.platform-scope\.outputs\.full \}\}"/);
		assert.match(verify.run, /--heavy "\$\{\{ needs\.platform-scope\.outputs\.heavy \}\}"/);
		assert.match(verify.run, /--docs-only "\$\{\{ needs\.platform-scope\.outputs\.docs_only \}\}"/);
	});

	it("skips exactly the docs-only jobs on a docs-only pull request and feeds them into the fan-in (senpi#8348)", () => {
		const docsIf = "needs.platform-scope.outputs.docs_only != 'true'";
		assert.deepEqual(Object.keys(jobs).filter((name) => jobs[name].if === docsIf).sort(), [...DOCS_ONLY_JOBS].sort());
		for (const name of DOCS_ONLY_JOBS) {
			assert.ok([jobs[name].needs].flat().includes("platform-scope"), name);
			assert.ok(jobs["check-and-test"].needs.includes(name), name);
		}
		assert.equal(jobs.check.if, undefined);
		assert.equal(jobs["platform-scope"].outputs.docs_only, "${{ steps.classify.outputs.docs_only }}");
	});

	it("runs the heavy Linux jobs on every event but a pull request, and on catalog refresh pull requests (senpi#7904, senpi#8035)", () => {
		assert.equal(jobs["platform-scope"].outputs.heavy, "${{ github.event_name != 'pull_request' || startsWith(github.head_ref, 'automation/') }}");
		for (const name of ["build-coding-agent", "codemode-tests", "fused-equivalence"]) {
			assert.equal(jobs[name].if, "needs.platform-scope.outputs.heavy == 'true'", name);
		}
		for (const name of ["test-coding-agent", "test-workspaces"]) assert.deepEqual([jobs[name].needs].flat(), ["build-coding-agent"], name);
		for (const name of HEAVY_JOBS) assert.ok(jobs["check-and-test"].needs.includes(name), name);
	});

	it("still runs on main pushes and through the pull request workflow", () => {
		// senpi#7839: a hotfix branch push runs the full matrix after the hotfix is published.
		assert.deepEqual(on.push, { branches: ["main", "hotfix/v*"] });
		assert.ok("workflow_call" in on);
	});
});

// senpi#7969: the required "ci / Check and test" reports on every pull request through ci-pr.yml's `ci` job.
describe("pull request workflow", () => {
	const pr = workflow("ci-pr.yml");

	it("calls ci.yml from a job named ci on every pull request push, with no label condition", () => {
		assert.deepEqual(pr.on.pull_request.types, ["opened", "synchronize", "reopened"]);
		assert.deepEqual(Object.keys(pr.jobs), ["ci"]);
		assert.equal(pr.jobs.ci.uses, "./.github/workflows/ci.yml");
		assert.equal(pr.jobs.ci.if, undefined);
	});
});

describe("workflows with macOS/Windows legs", () => {
	it("each of them runs its full set on every push to main", () => {
		for (const file of Object.keys(PLATFORM_WORKFLOWS)) assert.ok(workflow(file).on.push.branches.includes("main"), file);
	});

	describe("concurrency", () => {
		// Evaluates the concurrency expressions these workflows use, for one run context.
		const evaluate = (value, run) => typeof value === "boolean" ? value : String(value).replace(/\$\{\{(.*?)\}\}/g, (_, expr) => {
			const js = expr
				.replace(/github\.event_name/g, "run.event").replace(/github\.workflow/g, "run.workflow")
				.replace(/github\.event\.pull_request\.number/g, "run.pr").replace(/github\.ref/g, "run.ref").replace(/github\.sha/g, "run.sha")
				.replace(/==/g, "===");
			assert.doesNotMatch(js, /github\./, `unsupported expression: ${expr}`);
			return String(Function("run", `return (${js});`)(run));
		});
		const files = Object.keys(PLATFORM_WORKFLOWS);
		const pr = (workflowName, sha = "s1") => ({ event: "pull_request", workflow: workflowName, ref: "refs/pull/7/merge", pr: 7, sha });
		const push = (workflowName, sha) => ({ event: "push", workflow: workflowName, ref: "refs/heads/main", pr: undefined, sha });
		// ci.yml shares one main group, so a newer push replaces a main run still queued (senpi#7910); the others keep a
		// group per commit. No workflow ever cancels a started main run.
		it("cancels a superseded PR run but never a started main run", () => {
			for (const file of files) {
				const { group, "cancel-in-progress": cancel } = workflow(file).concurrency;
				assert.equal(evaluate(group, pr("W", "a")), evaluate(group, pr("W", "b")), file);
				assert.equal(evaluate(cancel, pr("W")), "true", file);
				const sameMainGroup = evaluate(group, push("W", "c1")) === evaluate(group, push("W", "c2"));
				assert.equal(sameMainGroup, file === "ci.yml", file);
				assert.equal(evaluate(cancel, push("W", "c1")), "false", file);
			}
		});
	});
});
