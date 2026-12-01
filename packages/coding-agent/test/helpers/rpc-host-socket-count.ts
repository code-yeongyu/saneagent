/**
 * Unix sockets a host process holds, for the suites that prove a host releases what it accepted
 * (oh-my-openagent#14725). A socket is named by its kernel identity (the inode on Linux, the socket
 * address on macOS), so a release is proven by identity: every socket the process holds that was not in a
 * baseline it took before the test's peers connected must be gone. A count cannot prove that: a socket that
 * was open at the baseline and closes later (a readiness connection, the supervisor's child probe, a
 * startup connection) lowers the count and hides a leak or fails a clean run (senpi#7897).
 *
 * A socket table read across a process boundary publishes no event, so `openedSince` re-reads it until no
 * unexplained socket opened since the baseline is left or the deadline passes, and returns what is left.
 */
import { execFileSync } from "node:child_process";
import { readdirSync, readlinkSync } from "node:fs";

export function unixSockets(pid: number): ReadonlySet<string> {
	if (process.platform === "linux") {
		const sockets = new Set<string>();
		for (const fd of readdirSync(`/proc/${pid}/fd`)) {
			try {
				const target = readlinkSync(`/proc/${pid}/fd/${fd}`);
				if (target.startsWith("socket:")) sockets.add(target);
			} catch {
				// The descriptor closed between the listing and the read: it is not held.
			}
		}
		return sockets;
	}
	const listing = execFileSync("lsof", ["-n", "-P", "-a", "-U", "-p", String(pid), "-F", "d"], {
		encoding: "utf8",
	});
	return new Set(listing.split("\n").filter((line) => line.startsWith("d")));
}

/**
 * The sockets `pid` holds that it did not hold at `baseline`, once at most `kept` are left or the deadline passed;
 * `[]` when no more than `kept` are. `kept` is what the process legitimately re-opens on its own: a supervisor keeps
 * one spare engine hop and re-arms it after every client takes it (`host-spare-hop.ts`, senpi#7055), so it and its
 * child each hold one socket newer than any baseline. A leaked connection adds its own socket on top of that.
 */
export async function openedSince(
	pid: number,
	baseline: ReadonlySet<string>,
	kept = 0,
	deadlineMs = 10_000,
): Promise<readonly string[]> {
	const deadline = performance.now() + deadlineMs;
	const fresh = () => [...unixSockets(pid)].filter((socket) => !baseline.has(socket));
	let left = fresh();
	while (left.length > kept && performance.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 100));
		left = fresh();
	}
	return left.length > kept ? left : [];
}

/** The host child a supervisor runs: its one child process. */
export function hostChildOf(supervisor: number): number {
	const pid = Number(execFileSync("pgrep", ["-P", String(supervisor)], { encoding: "utf8" }).split("\n")[0]);
	if (!Number.isInteger(pid) || pid <= 0) throw new Error(`supervisor ${supervisor} has no child`);
	return pid;
}
