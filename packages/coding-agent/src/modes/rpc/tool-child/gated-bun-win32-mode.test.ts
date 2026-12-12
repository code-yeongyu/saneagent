// senpi#8555 review P1: on Windows the gated Bun launch globals keep every command senpi records inside the tool job.
// A synchronous launch runs through the job shim; `Bun.$` starts commands no one can name, so it is refused. Runs on
// every OS with the platform injected and a recording stand-in for Bun.
import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BarrierClock } from "./barrier-clock.ts";
import { type BunLaunchGlobals, installGatedBun } from "./gated-bun.ts";
import { LAUNCH_SHIM_COMMAND_LINE_ENV, LAUNCH_SHIM_REPORT_ENV, TOOL_CHILD_JOB_ENV } from "./launch-env-names.ts";
import { WorkerLaunchClient, type WorkerLaunchMessage } from "./worker-launch.ts";

const JOB = "Local\\senpi-tool-child-test";
const REENTRY = JSON.stringify({ command: "senpi.exe", args: ["--entry"] });

function rig(report: object) {
	const messages: WorkerLaunchMessage[] = [];
	const client = new WorkerLaunchClient({
		clockBuffer: BarrierClock.create().buffer,
		post: (message) => messages.push(message),
		jobId: () => "job-1",
		skipAckWait: true,
	});
	const started: Array<{ readonly cmd: readonly string[]; readonly env: Record<string, unknown> }> = [];
	const bun: BunLaunchGlobals = {
		spawn: () => {
			throw new Error("not under test");
		},
		spawnSync: (commandOrOptions, options) => {
			const cmd = Array.isArray(commandOrOptions) ? commandOrOptions : [];
			const env = Object(options?.env);
			started.push({ cmd, env });
			writeFileSync(String(env[LAUNCH_SHIM_REPORT_ENV]), JSON.stringify(report));
			return { exitCode: 5 };
		},
		$: () => {
			throw new Error("the real Bun.$ must not run");
		},
	};
	installGatedBun(bun, client, { platform: "win32", reentry: REENTRY, jobName: JOB });
	return { bun, messages, started };
}

describe("gated Bun globals in win32 mode", () => {
	it("runs Bun.spawnSync through the job shim and records it as a job launch", () => {
		const { bun, messages, started } = rig({ pid: 4321 });
		expect(bun.spawnSync(["x.exe", "a b"]).exitCode).toBe(5);
		expect(started).toHaveLength(1);
		expect(started[0]?.cmd).toEqual(["senpi.exe", "--entry"]);
		expect(started[0]?.env).toMatchObject({
			SENPI_INTERNAL_ROLE: "launch-shim",
			[TOOL_CHILD_JOB_ENV]: JOB,
			[LAUNCH_SHIM_COMMAND_LINE_ENV]: 'x.exe "a b"',
		});
		expect(messages.find((message) => message.kind === "launch")).toMatchObject({
			request: { api: "bun.spawnSync", containment: "job" },
		});
		expect(messages.at(-1)).toMatchObject({ kind: "done", exitCode: 5 });
	});

	it("throws ENOENT for a program the shim could not find, and the shim's refusal otherwise", () => {
		const missing = rig({ code: "ENOENT", message: "CreateProcessW failed (win32 error 2)" });
		expect(() => missing.bun.spawnSync(["missing.exe"])).toThrow(expect.objectContaining({ code: "ENOENT" }));
		const refused = rig({ code: "tool_child_job_assign_failed", message: "tool_child_job_assign_failed: no job" });
		expect(() => refused.bun.spawnSync(["x.exe"])).toThrow(/^tool_child_job_assign_failed: no job$/);
		expect(refused.messages.at(-1)).toMatchObject({ kind: "done", exitCode: 1 });
	});

	it("refuses Bun.$ before anything starts", () => {
		const { bun, messages } = rig({ pid: 1 });
		const strings = Object.assign(["echo hi"], { raw: ["echo hi"] });
		expect(() => bun.$(strings)).toThrow(/^tool_child_launch_unsupported: /);
		expect(messages).toEqual([]);
	});
});
