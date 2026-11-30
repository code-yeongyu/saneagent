import { spawn } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import process from "node:process";

/**
 * Upper bound on one process-table read. Past it the caller signals the process group alone, as before
 * senpi#7863: a stop must never wait on a slow `ps` or a huge /proc.
 */
const DESCENDANT_SNAPSHOT_TIMEOUT_MS = 1500;

export interface ProcessRow {
	readonly ppid: number;
	/**
	 * Start instant as a comparable number (Linux: clock ticks since boot; elsewhere: `ps` lstart as epoch ms),
	 * undefined when it could not be read. pid + start is a process's identity; an unknown start never matches.
	 */
	readonly start: number | undefined;
}

export type ProcessTable = ReadonlyMap<number, ProcessRow>;
export type ProcessTableReader = (signal: AbortSignal) => Promise<ProcessTable>;

export interface ProcessTableOptions {
	readonly timeoutMs?: number;
	readonly readTable?: ProcessTableReader;
}

/**
 * Every process below `rootPid` at one instant, keyed by pid with its start instant. A descendant that left the
 * root's process group (`timeout` calls setpgid, `setsid`, daemons) is still in here, found by its parent chain.
 * It must be taken while the root is alive and unreaped: once a parent dies its children are reparented and the
 * chain is gone, and once the root is reaped its pid may name a stranger.
 */
export interface DescendantSnapshot {
	readonly pids: ReadonlyMap<number, number>;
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
			const start = Number(fields[19]);
			if (Number.isInteger(ppid))
				table.set(Number(name), { ppid, start: Number.isFinite(start) ? start : undefined });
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
				if (!match?.[1] || !match[2] || !match[3]) continue;
				const start = Date.parse(match[3]);
				table.set(Number(match[1]), { ppid: Number(match[2]), start: Number.isNaN(start) ? undefined : start });
			}
			resolve(table);
		});
	});
}

const readOsTable: ProcessTableReader = (signal) =>
	process.platform === "linux" ? readLinuxTable() : readPsTable(signal);

/** The whole process table, or undefined when it cannot be read within the deadline. */
async function readProcessTable(options: ProcessTableOptions): Promise<ProcessTable | undefined> {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<undefined>((resolve) => {
		timer = setTimeout(() => {
			controller.abort();
			resolve(undefined);
		}, options.timeoutMs ?? DESCENDANT_SNAPSHOT_TIMEOUT_MS);
	});
	try {
		const read = (options.readTable ?? readOsTable)(controller.signal);
		return await Promise.race([read.catch(() => undefined), deadline]);
	} finally {
		clearTimeout(timer);
	}
}

/** pid 1, this process and every ancestor of it: never a target, whatever ppid the table claims for them. */
function protectedPids(table: ProcessTable): Set<number> {
	const protectedSet = new Set([1, process.pid]);
	for (let pid = table.get(process.pid)?.ppid; pid !== undefined && !protectedSet.has(pid); pid = table.get(pid)?.ppid)
		protectedSet.add(pid);
	return protectedSet;
}

/**
 * Snapshot the descendants of a live `rootPid`; undefined when the table cannot be read in time or has no start
 * instant for the root. A row is a descendant only when it is not protected (pid 1, this process, its
 * ancestors) and started no earlier than the root: a "child" older than its root is a reused pid, and its
 * subtree is skipped with it. A row with an unknown start instant is skipped the same way.
 */
export async function snapshotDescendants(
	rootPid: number,
	options: ProcessTableOptions = {},
): Promise<DescendantSnapshot | undefined> {
	const table = await readProcessTable(options);
	const rootStart = table?.get(rootPid)?.start;
	if (table === undefined || rootStart === undefined) return undefined;
	const excluded = protectedPids(table);
	const children = new Map<number, number[]>();
	for (const [pid, row] of table) children.set(row.ppid, [...(children.get(row.ppid) ?? []), pid]);
	const pids = new Map<number, number>();
	const queue = [rootPid];
	for (let parent = queue.shift(); parent !== undefined; parent = queue.shift()) {
		for (const pid of children.get(parent) ?? []) {
			const start = table.get(pid)?.start;
			if (start === undefined || start < rootStart || excluded.has(pid) || pid === rootPid || pids.has(pid))
				continue;
			pids.set(pid, start);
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
	options: ProcessTableOptions = {},
): Promise<void> {
	if (snapshot.pids.size === 0) return;
	const table = await readProcessTable(options);
	if (table === undefined) return;
	for (const [pid, start] of snapshot.pids) if (table.get(pid)?.start === start) signalPid(pid, signal);
}
