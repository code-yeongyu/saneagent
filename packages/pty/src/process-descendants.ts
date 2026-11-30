import { spawn } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import process from "node:process";

/**
 * Upper bound on one process-table read. Past it the caller signals the process group alone, as before
 * senpi#7863: a stop must never wait on a slow `ps` or a huge /proc.
 */
export const DESCENDANT_SNAPSHOT_TIMEOUT_MS = 1500;

interface ProcessRow {
	readonly ppid: number;
	/** Start instant as the OS reports it (Linux clock ticks since boot, `ps` lstart elsewhere): pid + start is identity. */
	readonly start: string;
}

type ProcessTable = ReadonlyMap<number, ProcessRow>;

/**
 * Every process below `rootPid` at one instant, keyed by pid with its start instant. A descendant that left the
 * root's process group (`timeout` calls setpgid, `setsid`, daemons) is still in here, found by its parent chain.
 * It must be taken while the root is alive and unreaped: once a parent dies its children are reparented and the
 * chain is gone, and once the root is reaped its pid may name a stranger.
 */
export interface DescendantSnapshot {
	readonly pids: ReadonlyMap<number, string>;
}

async function readLinuxTable(): Promise<ProcessTable> {
	const table = new Map<number, ProcessRow>();
	const entries = await readdir("/proc");
	await Promise.all(
		entries.map(async (name) => {
			if (!/^\d+$/.test(name)) return;
			let stat: string;
			try {
				stat = await readFile(`/proc/${name}/stat`, "utf8");
			} catch {
				return; // exited between readdir and read
			}
			// comm (field 2) may hold spaces and parens; the fields after its closing paren start at state (field 3).
			const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
			const ppid = Number(fields[1]);
			const start = fields[19];
			if (Number.isInteger(ppid) && start !== undefined) table.set(Number(name), { ppid, start });
		}),
	);
	return table;
}

function readPsTable(signal: AbortSignal): Promise<ProcessTable> {
	return new Promise((resolve, reject) => {
		const child = spawn("ps", ["-A", "-o", "pid=,ppid=,lstart="], {
			stdio: ["ignore", "pipe", "ignore"],
			env: { ...process.env, LC_ALL: "C" },
			signal,
		});
		let output = "";
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			output += chunk;
		});
		child.once("error", reject);
		child.once("close", (code) => {
			if (code !== 0) return reject(new Error(`ps exited with ${code}`));
			const table = new Map<number, ProcessRow>();
			for (const line of output.split("\n")) {
				const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
				if (match?.[1] && match[2] && match[3])
					table.set(Number(match[1]), { ppid: Number(match[2]), start: match[3] });
			}
			resolve(table);
		});
	});
}

/** The whole process table, or undefined when it cannot be read within `timeoutMs`. */
async function readProcessTable(timeoutMs: number): Promise<ProcessTable | undefined> {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<undefined>((resolve) => {
		timer = setTimeout(() => {
			controller.abort();
			resolve(undefined);
		}, timeoutMs);
	});
	const read = process.platform === "linux" ? readLinuxTable() : readPsTable(controller.signal);
	try {
		return await Promise.race([read.catch(() => undefined), deadline]);
	} finally {
		clearTimeout(timer);
	}
}

/** Snapshot the descendants of a live `rootPid`; undefined when the table read failed or ran past `timeoutMs`. */
export async function snapshotDescendants(
	rootPid: number,
	timeoutMs: number = DESCENDANT_SNAPSHOT_TIMEOUT_MS,
): Promise<DescendantSnapshot | undefined> {
	const table = await readProcessTable(timeoutMs);
	if (table === undefined) return undefined;
	const children = new Map<number, number[]>();
	for (const [pid, row] of table) children.set(row.ppid, [...(children.get(row.ppid) ?? []), pid]);
	const pids = new Map<number, string>();
	const queue = [rootPid];
	for (let parent = queue.shift(); parent !== undefined; parent = queue.shift()) {
		for (const pid of children.get(parent) ?? []) {
			const row = table.get(pid);
			if (row === undefined || pids.has(pid) || pid === rootPid) continue;
			pids.set(pid, row.start);
			queue.push(pid);
		}
	}
	return { pids };
}

function signalPid(pid: number, signal: NodeJS.Signals): void {
	try {
		process.kill(pid, signal);
	} catch {
		// ESRCH: it exited since the snapshot.
	}
}

/** Signal every pid of a snapshot taken just now (no wait between the read and this call). */
export function signalDescendants(snapshot: DescendantSnapshot, signal: NodeJS.Signals): void {
	for (const pid of snapshot.pids.keys()) signalPid(pid, signal);
}

/**
 * Signal the pids of an OLDER snapshot that are still the same processes: a fresh table read must show each
 * pid with the start instant it had in the snapshot, so a reused pid is never hit. An unreadable table signals
 * nothing.
 */
export async function signalSurvivingDescendants(
	snapshot: DescendantSnapshot,
	signal: NodeJS.Signals,
	timeoutMs: number = DESCENDANT_SNAPSHOT_TIMEOUT_MS,
): Promise<void> {
	if (snapshot.pids.size === 0) return;
	const table = await readProcessTable(timeoutMs);
	if (table === undefined) return;
	for (const [pid, start] of snapshot.pids) if (table.get(pid)?.start === start) signalPid(pid, signal);
}
