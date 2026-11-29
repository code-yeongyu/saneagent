// What one host process and the processes below it hold, read from Linux /proc: anonymous RSS, threads by
// name, descriptors by target, and every descendant with its command line. The idle-session benchmark
// (4239-host-idle-sessions.ts) diffs these between session counts, because most of a session's cost on a
// shared host sits in worker threads and helper processes that a heap snapshot does not show.
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, readlinkSync } from "node:fs";

export interface HostReading {
	readonly rssAnonMb: number;
	readonly rssMb: number;
	readonly threads: number;
	readonly fds: number;
	readonly descendants: number;
	readonly descendantsRssAnonMb: number;
}

export interface HostInventory {
	readonly threads: Readonly<Record<string, number>>;
	readonly fds: Readonly<Record<string, number>>;
	readonly descendants: Readonly<Record<string, number>>;
}

function statusField(pid: number, key: string): number {
	try {
		const match = new RegExp(`^${key}:\\s+(\\d+)`, "m").exec(readFileSync(`/proc/${pid}/status`, "utf8"));
		return match === null ? Number.NaN : Number(match[1]);
	} catch {
		return Number.NaN;
	}
}

/** Every process below `root`, at any depth: a supervisor's engine is a grandchild. */
export function descendantPids(root: number): number[] {
	const children = new Map<number, number[]>();
	const listing = spawnSync("ps", ["-eo", "pid=,ppid="], { encoding: "utf8" }).stdout;
	for (const line of listing.trim().split("\n")) {
		const [pid, ppid] = line.trim().split(/\s+/).map(Number);
		if (pid === undefined || ppid === undefined) continue;
		children.set(ppid, [...(children.get(ppid) ?? []), pid]);
	}
	const found: number[] = [];
	for (const queue = [root]; queue.length > 0;) {
		for (const child of children.get(queue.pop() ?? -1) ?? []) {
			found.push(child);
			queue.push(child);
		}
	}
	return found;
}

export function readHost(pid: number): HostReading {
	const below = descendantPids(pid);
	const belowAnonKb = below.reduce((sum, child) => sum + (statusField(child, "RssAnon") || 0), 0);
	return {
		rssAnonMb: Math.round(statusField(pid, "RssAnon") / 1024),
		rssMb: Math.round(statusField(pid, "VmRSS") / 1024),
		threads: statusField(pid, "Threads"),
		fds: readdirSync(`/proc/${pid}/fd`).length,
		descendants: below.length,
		descendantsRssAnonMb: Math.round(belowAnonKb / 1024),
	};
}

function tally(items: readonly string[]): Record<string, number> {
	const counts: Record<string, number> = {};
	for (const item of items) counts[item] = (counts[item] ?? 0) + 1;
	return Object.fromEntries(Object.entries(counts).sort((left, right) => right[1] - left[1]));
}

/** Names with run-specific parts (the temp root, ids, sockets) replaced, so two runs tally alike. */
export function inventory(pid: number, runRoot: string): HostInventory {
	const generic = (text: string): string =>
		text
			.replaceAll(runRoot, "<root>")
			.replace(/\[\d+\]/g, "[]")
			.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<uuid>")
			.replace(/p-[0-9a-f]{16}\.sock/g, "p-<shard>.sock")
			.replace(/host-internal-[0-9a-f]+/g, "host-internal-<id>");
	const threads = readdirSync(`/proc/${pid}/task`).map((task) => {
		try {
			return readFileSync(`/proc/${pid}/task/${task}/comm`, "utf8").trim();
		} catch {
			return "(exited)";
		}
	});
	const fds = readdirSync(`/proc/${pid}/fd`).map((fd) => {
		try {
			return generic(readlinkSync(`/proc/${pid}/fd/${fd}`));
		} catch {
			return "(closed)";
		}
	});
	const descendants = descendantPids(pid).map((child) => {
		try {
			const anonMb = Math.round(statusField(child, "RssAnon") / 1024 / 10) * 10;
			const command = readFileSync(`/proc/${child}/cmdline`, "utf8").split("\0").join(" ").trim();
			return `[${anonMb} MB anon] ${generic(command).slice(0, 240)}`;
		} catch {
			return "(exited)";
		}
	});
	return { threads: tally(threads), fds: tally(fds), descendants: tally(descendants) };
}
