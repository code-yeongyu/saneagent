/**
 * `node:child_process` behind the execution barrier, for code running in a tool-child worker (senpi#3566, plan
 * todo 4; the per-API table in DESIGN PART 1). Synchronous and `exec*` launches stay in the child's own (ledgered)
 * group and run only after the ack. `spawn` without `detached` and with `detached: true` leads its own group through
 * the POSIX shim, so the handle is on record before the program runs; `detached: true` is ledgered as detached and
 * never swept. `fork` keeps its IPC channel, so it stays in the child's group (ack-gated). The worker blocks until the
 * ack in every case, so a caller can never write to a shim's stdin before its go-line. On Windows a synchronous launch
 * runs through the job-mode launch shim (`shim-launch.ts`), which places the command in the job before it runs.
 */
import type * as ChildProcessModule from "node:child_process";
import type { ChildProcess, IOType, SpawnOptions, SpawnSyncOptions, StdioOptions } from "node:child_process";
import { Socket } from "node:net";
import { TOOL_CHILD_ROLE_ENV } from "./channel.ts";
import { controlFd, enoentError, goShimScript, shimTarget, withControlPipe } from "./go-shim.ts";
import {
	LAUNCH_SHIM_COMMAND_LINE_ENV,
	toolChildJob,
	toolChildReentry,
	withoutInternalEnv,
} from "./launch-env-names.ts";
import { withPromisified } from "./promisified-exec.ts";
import type { LaunchApi } from "./protocol.ts";
import { breakawayCommandLine, jobExecSync, jobSpawnSync, parseReentry, type ShimConfig } from "./shim-launch.ts";
import type { WorkerLaunchClient } from "./worker-launch.ts";

type ChildProcessApi = typeof ChildProcessModule;
/** One entry of a spawn `stdio` array. */
type StdioEntry = Exclude<StdioOptions, IOType>[number];

function isArgList<O>(value: readonly string[] | O | undefined): value is readonly string[] {
	return Array.isArray(value);
}

/** Reports the launch done exactly once: on exit, or on a spawn error (which may precede the shim's own exit). */
function trackExit(
	client: WorkerLaunchClient,
	launchId: string,
	child: ChildProcess,
	reportStart = false,
): ChildProcess {
	if (reportStart && child.pid !== undefined) client.started(launchId, child.pid);
	let reported = false;
	const report = (outcome: { readonly exitCode: number | null; readonly signal?: NodeJS.Signals | null }) => {
		if (reported) return;
		reported = true;
		client.done(launchId, outcome);
	};
	child.once("exit", (exitCode, signal) => report({ exitCode, signal }));
	child.once("error", () => report({ exitCode: 1 }));
	return child;
}

/** A synchronous launch: inherited on POSIX; on Windows a `job` launch the caller runs through the job shim. */
function runSync<T>(
	client: WorkerLaunchClient,
	api: LaunchApi,
	call: () => T,
	statusOf: (value: T) => number | null,
	containment: "inherited" | "job",
): T {
	const launchId = client.acquire({ origin: "kernel", api, containment, lifetime: "owned" });
	client.invoke(launchId);
	try {
		const value = call();
		client.done(launchId, { exitCode: statusOf(value) });
		return value;
	} catch (error) {
		const status = error instanceof Error && "status" in error && typeof error.status === "number" ? error.status : 1;
		client.done(launchId, { exitCode: status });
		throw error;
	}
}

function ownGroupSpawn(
	real: ChildProcessApi,
	client: WorkerLaunchClient,
	command: string,
	args: readonly string[],
	options: SpawnOptions,
	lifetime: "owned" | "detached",
): ChildProcess {
	const callerStdio: StdioEntry[] = Array.isArray(options.stdio)
		? [...options.stdio]
		: [options.stdio ?? "pipe", options.stdio ?? "pipe", options.stdio ?? "pipe"];
	const fd = controlFd(callerStdio);
	const target = shimTarget(command, args, options.shell);
	const shim = real.spawn("/bin/sh", ["-c", goShimScript(fd), target.program, ...target.args], {
		...options,
		shell: false,
		detached: true,
		stdio: withControlPipe<StdioEntry>(callerStdio, fd, "ignore", "pipe"),
	});
	if (shim.pid === undefined) return shim;
	const launchId = client.acquire({
		origin: "kernel",
		api: "cp.spawn",
		containment: "own-group",
		lifetime,
		pid: shim.pid,
		pgid: shim.pid,
	});
	trackExit(client, launchId, shim);
	client.invoke(launchId);
	const control: unknown = shim.stdio[fd];
	if (control instanceof Socket) {
		let reply = "";
		control.on("data", (chunk: Buffer) => {
			reply += chunk.toString("utf8");
			if (reply.startsWith("ENOENT")) shim.emit("error", enoentError(command, args));
		});
		// The command closed its copy at exec; the parent's end is only for the go line and the ENOENT reply.
		control.on("error", () => {});
		shim.once("exit", () => control.destroy());
		control.unref();
		control.write("go\n");
	}
	return shim;
}

/**
 * Windows `detached: true`: the command must outlive the tool child, so it starts outside the child's Job Object
 * through the `launch-shim` role (re-entering this engine exactly as the child was started). The shim reports the
 * command's pid on fd 3 and exits with its exit code; the caller gets the shim's handle.
 */
function breakawaySpawn(
	real: ChildProcessApi,
	client: WorkerLaunchClient,
	command: string,
	args: readonly string[],
	options: SpawnOptions,
	reentryRaw: string | undefined,
): ChildProcess {
	const reentry = parseReentry(reentryRaw);
	const launchId = client.acquire({
		origin: "kernel",
		api: "cp.spawn",
		containment: "breakaway",
		lifetime: "detached",
	});
	client.invoke(launchId);
	const stdio = Array.isArray(options.stdio)
		? options.stdio
		: [options.stdio ?? "ignore", options.stdio ?? "ignore", options.stdio ?? "ignore"];
	const shim = real.spawn(reentry.command, [...reentry.args], {
		...options,
		shell: false,
		detached: false,
		env: {
			...withoutInternalEnv(options.env ?? process.env),
			[TOOL_CHILD_ROLE_ENV]: "launch-shim",
			[LAUNCH_SHIM_COMMAND_LINE_ENV]: breakawayCommandLine(command, args, options.shell, options.env ?? process.env),
		},
		stdio: [stdio[0] ?? "ignore", stdio[1] ?? "ignore", stdio[2] ?? "ignore", "pipe"],
		windowsHide: true,
	});
	const pidPipe = shim.stdio[3];
	if (pidPipe !== null && pidPipe !== undefined && "on" in pidPipe) {
		let buffered = "";
		pidPipe.on("data", (chunk: Buffer) => {
			buffered += chunk.toString("utf8");
			const line = buffered.split("\n")[0];
			if (line === undefined || !buffered.includes("\n")) return;
			const pid = Number((JSON.parse(line) as { pid?: unknown }).pid);
			if (Number.isSafeInteger(pid)) client.started(launchId, pid, true);
		});
	}
	return trackExit(client, launchId, shim);
}

/** A `node:child_process` module object whose launch APIs pass the execution barrier. Non-launch exports pass through. */
export function createGatedChildProcess(
	module: ChildProcessApi,
	client: WorkerLaunchClient,
	platform: NodeJS.Platform = process.platform,
	reentry: string | undefined = toolChildReentry(),
	jobName: string | undefined = toolChildJob(),
): ChildProcessApi {
	// Captured before anyone patches `module` in place: the gated functions must call the originals, never themselves.
	const real: ChildProcessApi = {
		...module,
		spawn: module.spawn,
		spawnSync: module.spawnSync,
		exec: module.exec,
		execSync: module.execSync,
		execFile: module.execFile,
		execFileSync: module.execFileSync,
		fork: module.fork,
	};
	const posix = platform !== "win32";
	// Windows: the containment is the job; the server assigns each command whose pid `started` reports, and the job shim
	// each synchronous one (senpi#4230).
	const inherited = posix ? "inherited" : "job";
	const shim: ShimConfig = { reentry, jobName };
	const syncArgs = (
		argsOrOptions: readonly string[] | SpawnSyncOptions | undefined,
		maybeOptions: SpawnSyncOptions | undefined,
	): { readonly args: readonly string[]; readonly options: SpawnSyncOptions } =>
		isArgList(argsOrOptions)
			? { args: argsOrOptions, options: maybeOptions ?? {} }
			: { args: [], options: argsOrOptions ?? {} };
	const spawn = (
		command: string,
		argsOrOptions?: readonly string[] | SpawnOptions,
		maybeOptions?: SpawnOptions,
	): ChildProcess => {
		const args = isArgList(argsOrOptions) ? argsOrOptions : [];
		const options: SpawnOptions = (isArgList(argsOrOptions) ? maybeOptions : argsOrOptions) ?? {};
		if (!posix && options.detached === true) return breakawaySpawn(real, client, command, args, options, reentry);
		if (posix && options.detached !== false)
			return ownGroupSpawn(real, client, command, args, options, options.detached === true ? "detached" : "owned");
		const launchId = client.acquire({
			origin: "kernel",
			api: "cp.spawn",
			containment: inherited,
			lifetime: "owned",
		});
		client.invoke(launchId);
		return trackExit(client, launchId, real.spawn(command, [...args], options), !posix);
	};
	const asyncInherited =
		<F extends (...args: never[]) => ChildProcess>(api: LaunchApi, original: F) =>
		(...args: Parameters<F>): ChildProcess => {
			const launchId = client.acquire({ origin: "kernel", api, containment: inherited, lifetime: "owned" });
			client.invoke(launchId);
			return trackExit(client, launchId, original(...args), !posix);
		};
	const gated: Record<string, unknown> = {
		...real,
		spawn,
		exec: withPromisified(asyncInherited("cp.spawn", real.exec)),
		execFile: withPromisified(asyncInherited("cp.spawn", real.execFile)),
		fork: asyncInherited("cp.spawn", real.fork),
		spawnSync: (
			command: string,
			argsOrOptions?: readonly string[] | SpawnSyncOptions,
			maybeOptions?: SpawnSyncOptions,
		) =>
			runSync(
				client,
				"cp.spawnSync",
				() => {
					const { args, options } = syncArgs(argsOrOptions, maybeOptions);
					return posix
						? real.spawnSync(command, [...args], options)
						: jobSpawnSync(real, shim, command, args, options);
				},
				(result) => result.status,
				inherited,
			),
		execSync: (...args: Parameters<ChildProcessApi["execSync"]>) =>
			runSync(
				client,
				"cp.execFileSync",
				() => {
					if (posix) return real.execSync(...args);
					const [command, options = {}] = args;
					const shell = typeof options.shell === "string" ? options.shell : true;
					return jobExecSync(real, shim, command, [], { ...options, shell }, command);
				},
				() => 0,
				inherited,
			),
		execFileSync: (
			file: string,
			argsOrOptions?: readonly string[] | SpawnSyncOptions,
			maybeOptions?: SpawnSyncOptions,
		) =>
			runSync(
				client,
				"cp.execFileSync",
				() => {
					const { args, options } = syncArgs(argsOrOptions, maybeOptions);
					if (posix) return real.execFileSync(file, [...args], options);
					return jobExecSync(real, shim, file, args, options, [file, ...args].join(" "));
				},
				() => 0,
				inherited,
			),
	};
	gated.default = gated;
	return gated as unknown as ChildProcessApi;
}
