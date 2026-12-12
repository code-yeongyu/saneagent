/**
 * How a tool child starts the Windows `launch-shim` (senpi#3566 todo 4, senpi#4230): the command line the shim runs, the
 * re-entry command it is started with, and its job mode for synchronous launches.
 *
 * Job mode: the tool job lets every process its members start leave silently, and a synchronous launch's pid reaches
 * the worker only after the call returned - too late for the server to assign the command. So the launch runs the shim
 * instead. The shim opens the generation's job by name, starts the command suspended, assigns it to that job and to a
 * kill-on-close job of its own (a caller's `timeout` that ends the shim ends the command too), resumes it and exits with
 * its exit code. What it started, or why it started nothing, it writes to a report file read once the call returned.
 */
import type * as ChildProcessModule from "node:child_process";
import type { SpawnOptions, SpawnSyncOptions, SpawnSyncReturns } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TOOL_CHILD_ROLE_ENV } from "./channel.ts";
import {
	LAUNCH_SHIM_COMMAND_LINE_ENV,
	LAUNCH_SHIM_REPORT_ENV,
	TOOL_CHILD_JOB_ENV,
	TOOL_CHILD_REENTRY_ENV,
	withoutInternalEnv,
} from "./launch-env-names.ts";
import { quoteWindowsArgument, windowsCommandLine } from "./windows-command-line.ts";

/** What a job-mode shim reports: the command's pid, or the failure that kept it from running (`ENOENT`: no program). */
export type JobShimReport = { readonly pid: number } | { readonly code: string; readonly message: string };

/** What starting the shim needs: the engine's re-entry command and, for job mode, the generation's job name. */
export interface ShimConfig {
	readonly reentry: string | undefined;
	readonly jobName: string | undefined;
}

export class ShimLaunchError extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(`${code}: ${message}`);
		this.name = "ShimLaunchError";
		this.code = code;
	}
}

export function parseReentry(raw: string | undefined): { readonly command: string; readonly args: readonly string[] } {
	const parsed: unknown = raw === undefined ? undefined : JSON.parse(raw);
	if (
		typeof parsed !== "object" ||
		parsed === null ||
		typeof Reflect.get(parsed, "command") !== "string" ||
		!Array.isArray(Reflect.get(parsed, "args"))
	)
		throw new ShimLaunchError("tool_child_breakaway_failed", `${TOOL_CHILD_REENTRY_ENV} is missing or malformed`);
	const args: unknown = Reflect.get(parsed, "args");
	return {
		command: String(Reflect.get(parsed, "command")),
		args: Array.isArray(args) ? Array.from(args, String) : [],
	};
}

/**
 * The command line the shim starts, by Node's own rules for `shell` on Windows: a shell named `cmd` or `cmd.exe` gets
 * `/d /s /c "<command>"` with the command passed through verbatim (cmd.exe does not understand the C runtime's `\"`
 * escaping); any other shell gets `-c <command>` with normal quoting. `shell: true` means `%ComSpec%`, else cmd.exe.
 */
export function breakawayCommandLine(
	command: string,
	args: readonly string[],
	shell: SpawnOptions["shell"],
	env: NodeJS.ProcessEnv = process.env,
): string {
	if (!shell) return windowsCommandLine([command, ...args]);
	const program = typeof shell === "string" ? shell : (env.ComSpec ?? "cmd.exe");
	const line = [command, ...args].join(" ");
	if (/^(?:.*\\)?cmd(?:\.exe)?$/i.test(program)) return `${quoteWindowsArgument(program)} /d /s /c "${line}"`;
	return windowsCommandLine([program, "-c", line]);
}

export interface JobShimLaunch {
	readonly command: string;
	readonly args: readonly string[];
	readonly env: NodeJS.ProcessEnv;
	/** The shim's report; undefined when it ended before writing one (a caller's timeout). */
	report(): JobShimReport | undefined;
	dispose(): void;
}

/** The shim process for one synchronous launch: run `command`/`args` with `env`, then read `report()` and `dispose()`. */
export function prepareJobShim(config: ShimConfig, commandLine: string, env: NodeJS.ProcessEnv): JobShimLaunch {
	if (config.jobName === undefined)
		throw new ShimLaunchError("tool_child_job_assign_failed", `${TOOL_CHILD_JOB_ENV} is missing`);
	const reentry = parseReentry(config.reentry);
	const dir = mkdtempSync(join(tmpdir(), "senpi-shim-"));
	const reportPath = join(dir, "report.json");
	return {
		command: reentry.command,
		args: reentry.args,
		env: {
			...withoutInternalEnv(env),
			[TOOL_CHILD_ROLE_ENV]: "launch-shim",
			[LAUNCH_SHIM_COMMAND_LINE_ENV]: commandLine,
			[TOOL_CHILD_JOB_ENV]: config.jobName,
			[LAUNCH_SHIM_REPORT_ENV]: reportPath,
		},
		report: () => (existsSync(reportPath) ? parseJobShimReport(readFileSync(reportPath, "utf8")) : undefined),
		dispose: () => rmSync(dir, { recursive: true, force: true }),
	};
}

function parseJobShimReport(text: string): JobShimReport {
	const value: unknown = JSON.parse(text);
	const field = (name: string): unknown =>
		typeof value === "object" && value !== null ? Reflect.get(value, name) : undefined;
	const pid = field("pid");
	if (typeof pid === "number" && Number.isSafeInteger(pid)) return { pid };
	const code = field("code");
	const message = field("message");
	if (typeof code === "string" && typeof message === "string") return { code, message };
	throw new ShimLaunchError("tool_child_launch_shim_failed", `unreadable report ${JSON.stringify(text)}`);
}

/** The error a failed report stands for: Node's own `ENOENT` for a missing program, the shim's refusal otherwise. */
function shimFailure(report: { readonly code: string; readonly message: string }, command: string, args: string[]) {
	if (report.code !== "ENOENT") return Object.assign(new Error(report.message), { code: report.code });
	return Object.assign(new Error(`spawnSync ${command} ENOENT`), {
		errno: -4058,
		code: "ENOENT",
		syscall: `spawnSync ${command}`,
		path: command,
		spawnargs: args,
	});
}

type SyncResult = SpawnSyncReturns<string | Buffer>;

/** `spawnSync` through the job shim: Node's result, with the command's pid, or the shim's failure as `error`. */
export function jobSpawnSync(
	real: typeof ChildProcessModule,
	config: ShimConfig,
	command: string,
	args: readonly string[],
	options: SpawnSyncOptions,
): SyncResult {
	const env = options.env ?? process.env;
	const launch = prepareJobShim(config, breakawayCommandLine(command, args, options.shell, env), env);
	try {
		const result = real.spawnSync(launch.command, [...launch.args], {
			...options,
			shell: false,
			env: launch.env,
			windowsHide: true,
		});
		const report = result.error === undefined ? launch.report() : undefined;
		if (report === undefined) return result;
		if ("pid" in report) return { ...result, pid: report.pid };
		return { ...result, pid: 0, status: null, error: shimFailure(report, command, [...args]) };
	} finally {
		launch.dispose();
	}
}

/**
 * `execFileSync` / `execSync` over `jobSpawnSync`, by Node's rules: stderr goes to this process's stderr unless the
 * caller chose `stdio`; a launch error or a non-zero status throws with the result's fields; otherwise stdout.
 */
export function jobExecSync(
	real: typeof ChildProcessModule,
	config: ShimConfig,
	command: string,
	args: readonly string[],
	options: SpawnSyncOptions,
	display: string,
): string | Buffer {
	const result = jobSpawnSync(real, config, command, args, options);
	const stderr = result.stderr;
	if (options.stdio === undefined && stderr !== null && stderr.length > 0) process.stderr.write(stderr);
	if (result.error !== undefined) throw Object.assign(result.error, result);
	if (result.status !== 0) {
		const detail = stderr !== null && stderr.length > 0 ? `\n${stderr.toString()}` : "";
		throw Object.assign(new Error(`Command failed: ${display}${detail}`), result);
	}
	return result.stdout;
}
