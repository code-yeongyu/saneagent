import { execFile } from "node:child_process";
import { readProcessStartMs } from "../../core/extensions/builtin/terminal/process-start-probe.ts";
import { foreignSessionHolders } from "../../core/foreign-session-holders.ts";
import { processStartTimeMs } from "../../utils/process-identity.ts";
import { holderGenerationEnded } from "./host-stalled-evidence.ts";
import type { RpcInboundRecord } from "./rpc-types.ts";
import { RPC_ERROR_SESSION_HELD } from "./rpc-types.ts";
import type { RpcSessionBinding } from "./session-binding.ts";
import { type RpcSessionEntry, RpcSessionRegistryError } from "./session-registry-types.ts";

// Admission is conservative: a new command must pass the guard unless it is explicitly
// a read or a control needed to finish/cancel an already-admitted turn.
const READ_ONLY_OR_CONTROL = new Set<RpcInboundRecord["type"]>([
	"get_state",
	"get_snapshot",
	"get_effect_status",
	"get_pending_inputs",
	"get_steering_messages",
	"get_follow_up_messages",
	"get_available_models",
	"get_available_thinking_levels",
	"get_model_thinking_level",
	"get_fast_mode",
	"get_session_stats",
	"resolve_path",
	"get_fork_messages",
	"get_entries",
	"read_extension_state",
	"get_tree",
	"get_last_assistant_text",
	"get_messages",
	"get_media",
	"get_commands",
	"get_loaded_surfaces",
	"get_auth_providers",
	"get_provider_accounts",
	"memory_report",
	"eval_cells.list",
	"eval_cells.peek",
	"eval_cells.stop",
	"export_html",
	"export_jsonl",
	"abort",
	"interrupt",
	"abort_compaction",
	"abort_branch_summary",
	"abort_retry",
	"abort_bash",
	"clear_queue",
	"check_reload_veto",
	"cleanup_bash_output",
	"set_client_info",
	"extension_ui_response",
	"extension_ui_progress",
	"host_response",
]);

/** Runs one snapshot command; undefined when it fails. */
export type SnapshotRunner = (
	command: string,
	args: readonly string[],
	options: { readonly timeout: number; readonly env?: NodeJS.ProcessEnv },
) => Promise<string | undefined>;

const runSnapshot: SnapshotRunner = (command, args, options) =>
	new Promise((resolve) => {
		execFile(command, [...args], { ...options, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (error, stdout) =>
			resolve(error ? undefined : stdout),
		);
	});

/** One bounded identity snapshot for all foreign PIDs, never one subprocess per lease. */
export async function readProcessStarts(
	run: SnapshotRunner = runSnapshot,
): Promise<ReadonlyMap<number, number> | undefined> {
	const windows = process.platform === "win32";
	const command = windows ? "powershell.exe" : "ps";
	const args = windows
		? [
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				'Get-CimInstance Win32_Process -ErrorAction Stop | ForEach-Object { if ($null -ne $_.CreationDate) { "{0} {1}" -f $_.ProcessId, $_.CreationDate.ToUniversalTime().ToString("o") } }',
			]
		: ["-axo", "pid=,lstart="];
	const stdout = await run(command, args, {
		timeout: windows ? 5_000 : 1_000,
		// lstart is rendered and read in UTC: a local rendering names two instants in a fall-back hour (omo#12108).
		...(windows ? {} : { env: { ...process.env, LC_ALL: "C", LANG: "C", TZ: "UTC" } }),
	});
	if (stdout === undefined) return undefined;
	const starts = new Map<number, number>();
	for (const line of stdout.split("\n")) {
		const row = /^\s*(\d+)\s+(.+)$/.exec(line);
		if (!row) continue;
		const start = processStartTimeMs(windows ? row[2] : `${row[2]} UTC`);
		if (start !== undefined) starts.set(Number(row[1]), start);
	}
	return starts;
}

/** Fresh leases at each boundary; daemon identity resolution is lazy and scoped to one command. */
export function sessionHeldCheck(
	resolveDaemonPids?: (observedStarts: ReadonlyMap<number, number | undefined>) => Promise<readonly number[]>,
): (sessionFile: string | undefined, sessionId?: string) => Promise<void> {
	let daemonPids: Promise<readonly number[]> | undefined;
	let processStarts: Promise<ReadonlyMap<number, number> | undefined> | undefined;
	const pidStarts = new Map<number, Promise<number | undefined>>();
	const observedStarts = new Map<number, number | undefined>();
	return async (sessionFile, sessionId) => {
		const holders = await foreignSessionHolders(sessionFile, sessionId, {
			holderEnded: (generation) => holderGenerationEnded(generation),
			readProcessStartMs: (pid) => {
				let probe = pidStarts.get(pid);
				if (!probe) {
					probe = (async () => {
						if (process.platform !== "linux") processStarts ??= readProcessStarts();
						const starts = await processStarts;
						const start = starts?.get(pid) ?? (await readProcessStartMs(pid));
						observedStarts.set(pid, start);
						return start;
					})();
					pidStarts.set(pid, probe);
				}
				return probe;
			},
		});
		if (holders.length === 0) return;
		daemonPids ??= resolveDaemonPids?.(observedStarts) ?? Promise.resolve([]);
		const family = await daemonPids;
		const foreign = holders.filter((holder) => !family.includes(holder.pid));
		if (foreign.length > 0)
			throw new RpcSessionRegistryError(RPC_ERROR_SESSION_HELD, undefined, {
				holders: foreign.map(({ pid, cwd, host_socket, host_instance }) => ({
					pid,
					...(cwd === undefined ? {} : { cwd }),
					...(host_socket === undefined ? {} : { host_socket }),
					...(host_instance === undefined ? {} : { host_instance }),
				})),
			});
	};
}

/**
 * Whether a live standalone process - one that runs the session itself, like a TUI, not a session of another host -
 * holds it: the holders `sessionHeldCheck` refuses an open for, without a host endpoint. Such a session is that
 * process's, so this host must not record, keep or restore a park of it, or every later start of this endpoint adopts
 * it again (oh-my-openagent#16533). A session another host holds is left to the paths that wait for that host.
 */
export async function heldByStandaloneProcess(
	sessionFile: string,
	sessionId: string | undefined,
	resolveDaemonPids?: (observedStarts: ReadonlyMap<number, number | undefined>) => Promise<readonly number[]>,
): Promise<boolean> {
	try {
		await sessionHeldCheck(resolveDaemonPids)(sessionFile, sessionId);
		return false;
	} catch (cause) {
		if (!(cause instanceof RpcSessionRegistryError) || cause.code !== RPC_ERROR_SESSION_HELD) throw cause;
		const holders = cause.detail?.holders;
		return (
			Array.isArray(holders) &&
			holders.some((holder) => typeof holder === "object" && holder !== null && !("host_instance" in holder))
		);
	}
}

/** The session-command admission boundary shared by in-process and worker hosts. */
export async function dispatchSessionBinding(
	command: RpcInboundRecord,
	entry: RpcSessionEntry,
	binding: RpcSessionBinding | undefined,
	acknowledgePrompt: () => void,
	daemonPids?: (observedStarts: ReadonlyMap<number, number | undefined>) => Promise<readonly number[]>,
): Promise<void> {
	if (!binding) throw new RpcSessionRegistryError("unknown_session");
	if (!READ_ONLY_OR_CONTROL.has(command.type)) {
		const assertSessionNotHeld = sessionHeldCheck(daemonPids);
		const state = entry.worker?.snapshot?.state;
		await assertSessionNotHeld(
			entry.runtime?.session.sessionFile ?? state?.sessionFile ?? entry.sessionPath,
			entry.runtime?.session.sessionId ?? state?.sessionId ?? entry.durableSessionId,
		);
		if ("sessionPath" in command) await assertSessionNotHeld(command.sessionPath);
	}
	if (command.type === "prompt") acknowledgePrompt();
	await binding.handle(command);
}
