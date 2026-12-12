/**
 * The `launch-shim` role (senpi#3566, plan todo 4, Windows), started by a tool child for one command.
 *
 * Breakaway mode, for an explicit `detached: true` launch: it starts the command outside the child's Job Object, writes
 * `{"pid":N}` on fd 3 so the child can report `command_started{breakaway:true}`, waits, and exits with the command's exit
 * code. The shim, a plain child of the tool child, is outside the job as well (senpi#4230): it only waits on a command
 * that outlives the job by contract.
 *
 * Job mode (`SENPI_TOOL_CHILD_JOB` set), for a synchronous launch (senpi#4230): it starts the command suspended inside the
 * generation's job and a kill-on-close job of its own, resumes it, writes its report and exits with its exit code.
 */
import { writeFileSync, writeSync } from "node:fs";
import { optOutChildPowerThrottling } from "../../../core/windows-power-throttling.ts";
import { LAUNCH_SHIM_COMMAND_LINE_ENV, LAUNCH_SHIM_REPORT_ENV, TOOL_CHILD_JOB_ENV } from "./launch-env-names.ts";
import type { JobShimReport } from "./shim-launch.ts";
import {
	BreakawayError,
	type BreakawayProcess,
	loadKernel32Process,
	startBreakaway,
	startInJobs,
} from "./windows-breakaway.ts";
import { loadKernel32Job, WindowsJob, WindowsJobError } from "./windows-job.ts";

const PID_FD = 3;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_PATH_NOT_FOUND = 3;

export function runLaunchShimRole(env: NodeJS.ProcessEnv = process.env): never {
	const commandLine = env[LAUNCH_SHIM_COMMAND_LINE_ENV];
	const kernel = loadKernel32Process();
	if (commandLine === undefined || commandLine === "" || kernel === undefined) {
		process.stderr.write(
			`launch-shim: ${kernel === undefined ? "kernel32 unavailable" : "command line unavailable"}\n`,
		);
		process.exit(70);
	}
	const jobName = env[TOOL_CHILD_JOB_ENV];
	if (jobName !== undefined) runInJob(kernel, commandLine, jobName, env);
	// startBreakaway hands the command an environment without the shim's own role and command line.
	const command = startBreakaway(kernel, commandLine, env);
	// CreateProcessW is not a wrapped launcher, and the command leaves the job, so it needs its own EcoQoS opt-out (senpi#6125).
	optOutChildPowerThrottling(command.pid);
	writeSync(PID_FD, `${JSON.stringify({ pid: command.pid })}\n`);
	process.exit(command.wait());
}

function runInJob(
	kernel: NonNullable<ReturnType<typeof loadKernel32Process>>,
	commandLine: string,
	jobName: string,
	env: NodeJS.ProcessEnv,
): never {
	const reportPath = env[LAUNCH_SHIM_REPORT_ENV];
	const report = (value: JobShimReport) => {
		if (reportPath !== undefined) writeFileSync(reportPath, JSON.stringify(value));
	};
	const jobKernel = loadKernel32Job();
	if (jobKernel === undefined) {
		report({ code: "tool_child_job_assign_failed", message: "launch-shim: kernel32 unavailable" });
		process.exit(70);
	}
	let command: BreakawayProcess;
	try {
		const generation = WindowsJob.open(jobKernel, jobName);
		// Held only by this shim, kill-on-close: whatever ends the shim (a caller's timeout) ends the command with it.
		const own = WindowsJob.create(jobKernel);
		try {
			command = startInJobs(kernel, commandLine, env, [generation, own]);
		} finally {
			generation.close();
		}
	} catch (error) {
		report(failureReport(error));
		process.exit(70);
	}
	optOutChildPowerThrottling(command.pid);
	report({ pid: command.pid });
	process.exit(command.wait());
}

function failureReport(error: unknown): JobShimReport {
	const message = error instanceof Error ? error.message : String(error);
	if (
		error instanceof BreakawayError &&
		error.step === "CreateProcessW" &&
		(error.win32Error === ERROR_FILE_NOT_FOUND || error.win32Error === ERROR_PATH_NOT_FOUND)
	)
		return { code: "ENOENT", message };
	if (error instanceof WindowsJobError || error instanceof BreakawayError) return { code: error.code, message };
	return { code: "tool_child_job_assign_failed", message };
}
