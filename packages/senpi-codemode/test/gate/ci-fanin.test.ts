import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { expect, it } from "vitest";
import { HEAVY_JOBS, PLATFORM_JOBS } from "../../../../scripts/ci-platform-scope.mjs";
import { runProcess } from "../../scripts/gate-process.ts";

const root = fileURLToPath(new URL("../../../..", import.meta.url));
const jobSchema = Type.Object({
	if: Type.Literal("always()"),
	needs: Type.Array(Type.String()),
	steps: Type.Array(Type.Object({ run: Type.Optional(Type.String()) })),
});

it.skipIf(process.platform === "win32").each(["success", "failure", "cancelled"])(
	"the required fan-in observes codemode-gate %s",
	async (result) => {
		// Given: the real workflow, with every other required job successful.
		const parsed = await runProcess(
			[
				"bun",
				"-e",
				'console.log(JSON.stringify(Bun.YAML.parse(await Bun.file(process.argv[1]).text()).jobs["check-and-test"]))',
				resolve(root, ".github/workflows/ci.yml"),
			],
			root,
		);
		expect(parsed.exitCode, parsed.stderr).toBe(0);
		const job: unknown = JSON.parse(parsed.stdout);
		if (!Check(jobSchema, job)) throw new TypeError("Invalid fan-in job");
		// The gate verifies the needs context through scripts/ci-platform-scope.mjs (senpi#3957).
		const step = job.steps.find((candidate) => candidate.run?.includes("ci-platform-scope.mjs verify"));
		if (!step?.run) throw new TypeError("Missing executable fan-in step");
		const needs = Object.fromEntries(
			job.needs.map((name) => [name, { result: name === "codemode-gate" ? result : "success" }]),
		);
		// A full run (every main push) is the strictest case: no job may be skipped.
		// full and heavy both "true": the strictest run, where no job may be skipped (senpi#7904 added heavy).
		const script = step.run.replace(/\$\{\{\s*needs\.platform-scope\.outputs\.(full|heavy)\s*\}\}/gu, "true");
		// When: the workflow runner executes the actual gate with that needs context.
		const run = await runProcess(["env", `NEEDS_JSON=${JSON.stringify(needs)}`, "bash", "-c", script], root);
		// Then: failure and cancellation cannot produce the required green merge status.
		expect(run.exitCode).toBe(result === "success" ? 0 : 1);
	},
);

// senpi#7904: a pull request runs the light set (full=false, heavy=false); the gate accepts exactly those skips.
it.skipIf(process.platform === "win32")(
	"the required fan-in passes a light pull request run with the heavy and platform jobs skipped",
	async () => {
		const parsed = await runProcess(
			[
				"bun",
				"-e",
				'console.log(JSON.stringify(Bun.YAML.parse(await Bun.file(process.argv[1]).text()).jobs["check-and-test"]))',
				resolve(root, ".github/workflows/ci.yml"),
			],
			root,
		);
		expect(parsed.exitCode, parsed.stderr).toBe(0);
		const job: unknown = JSON.parse(parsed.stdout);
		if (!Check(jobSchema, job)) throw new TypeError("Invalid fan-in job");
		const step = job.steps.find((candidate) => candidate.run?.includes("ci-platform-scope.mjs verify"));
		if (!step?.run) throw new TypeError("Missing executable fan-in step");
		const skipped = new Set<string>([...HEAVY_JOBS, ...PLATFORM_JOBS]);
		const needs = Object.fromEntries(
			job.needs.map((name) => [name, { result: skipped.has(name) ? "skipped" : "success" }]),
		);
		const script = step.run.replace(/\$\{\{\s*needs\.platform-scope\.outputs\.(full|heavy)\s*\}\}/gu, "false");
		const run = await runProcess(["env", `NEEDS_JSON=${JSON.stringify(needs)}`, "bash", "-c", script], root);
		expect(run.exitCode).toBe(0);
	},
);
