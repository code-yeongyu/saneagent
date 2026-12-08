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

type Outputs = Readonly<Record<string, Readonly<Record<string, string>>>>;

async function fanIn(): Promise<{ readonly needs: readonly string[]; readonly run: string }> {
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
	return { needs: job.needs, run: step.run };
}

/**
 * Runs the gate step as the runner would: every `${{ needs.<job>.outputs.<name> }}` takes its value from `outputs`.
 * An expression the model does not cover throws, so a new workflow input fails here by name, not as a bash error.
 */
async function runGate(run: string, needs: Record<string, { result: string }>, outputs: Outputs): Promise<number> {
	const script = run.replace(/\$\{\{\s*needs\.([\w-]+)\.outputs\.([\w-]+)\s*\}\}/gu, (expression, job, name) => {
		const value = outputs[job]?.[name];
		if (value === undefined) throw new TypeError(`The fan-in test does not model ${expression}`);
		return value;
	});
	if (script.includes("${{")) throw new TypeError(`The fan-in test does not model an expression in: ${script}`);
	const result = await runProcess(["env", `NEEDS_JSON=${JSON.stringify(needs)}`, "bash", "-c", script], root);
	return result.exitCode;
}

// A main push run: the platform and heavy sets are on, and prompt-eq-scope selects no cases (senpi#8311).
const fullRun: Outputs = {
	"platform-scope": { full: "true", heavy: "true" },
	"prompt-eq-scope": { cases: "" },
};
// A pull request run: the light set (senpi#7904), with or without prompt EQ cases selected.
const lightRun = (cases: string): Outputs => ({
	"platform-scope": { full: "false", heavy: "false" },
	"prompt-eq-scope": { cases },
});
const lightSkips = new Set<string>([...HEAVY_JOBS, ...PLATFORM_JOBS]);

it.skipIf(process.platform === "win32").each(["success", "failure", "cancelled"])(
	"the required fan-in observes codemode-gate %s",
	async (result) => {
		// Given: the real workflow on a full run, with every other required job successful.
		const job = await fanIn();
		const needs = Object.fromEntries(
			job.needs.map((name) => [name, { result: name === "codemode-gate" ? result : "success" }]),
		);
		// When: the workflow runner executes the actual gate with that needs context.
		const exitCode = await runGate(job.run, needs, fullRun);
		// Then: failure and cancellation cannot produce the required green merge status.
		expect(exitCode).toBe(result === "success" ? 0 : 1);
	},
);

// senpi#7904: a pull request runs the light set (full=false, heavy=false); the gate accepts exactly those skips.
it.skipIf(process.platform === "win32")(
	"the required fan-in passes a light pull request run with the heavy and platform jobs skipped",
	async () => {
		const job = await fanIn();
		const needs = Object.fromEntries(
			job.needs.map((name) => [name, { result: lightSkips.has(name) ? "skipped" : "success" }]),
		);
		expect(await runGate(job.run, needs, lightRun(""))).toBe(0);
	},
);

// senpi#8311: once prompt-eq-scope selects cases, a light run may no longer skip fused-equivalence.
it.skipIf(process.platform === "win32")(
	"the required fan-in refuses a light run that skipped the selected prompt EQ cases",
	async () => {
		const job = await fanIn();
		const needs = Object.fromEntries(
			job.needs.map((name) => [name, { result: lightSkips.has(name) ? "skipped" : "success" }]),
		);
		expect(await runGate(job.run, needs, lightRun("E27"))).toBe(1);
	},
);
