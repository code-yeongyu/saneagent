import type { HostGenerationRow } from "./host-generations.ts";
import { lsofSocketHolders, type SocketHolders, statSocketIdentity } from "./socket-ownership.ts";

/**
 * How `host status` proved which process owns the endpoint (oh-my-openagent#14725):
 *
 * - `answered`: the socket named its instance, and the pid is that generation's.
 * - `socket_holder`: the socket did not answer, and the pid holds the socket entry open.
 * - `pointer`: the socket did not answer and its holders could not be read: the pointer's generation, unproven.
 * - `none`: nothing owns the endpoint (no socket entry, or one nobody holds), or an answering host no registration names.
 */
export type HostOwnerSource = "answered" | "socket_holder" | "pointer" | "none";

export interface HostOwner {
	readonly pid: number | null;
	readonly instanceId: string | null;
	readonly row: HostGenerationRow | undefined;
	readonly source: HostOwnerSource;
}

/**
 * The endpoint's owner, never a registration the socket contradicts: a pointer left on an older generation that
 * still runs (superseded, or the socket taken over) is not the process serving the socket.
 */
export async function resolveHostOwner(
	socket: string,
	answeredInstanceId: string | undefined,
	generations: readonly HostGenerationRow[],
	holders: SocketHolders = lsofSocketHolders,
): Promise<HostOwner> {
	const alive = generations.filter((row) => row.alive);
	if (answeredInstanceId !== undefined) {
		const row = alive.find((candidate) => candidate.instanceId === answeredInstanceId);
		return { pid: row?.pid ?? null, instanceId: answeredInstanceId, row, source: row ? "answered" : "none" };
	}
	const pointer = alive.find((row) => row.current);
	const unproven: HostOwner = {
		pid: pointer?.pid ?? null,
		instanceId: pointer?.instanceId ?? null,
		row: pointer,
		source: "pointer",
	};
	if (process.platform === "win32" || socket.startsWith("\0")) return unproven;
	const entry = await statSocketIdentity(socket).catch(() => null);
	if (entry === null) return unproven;
	if (entry === undefined) return { pid: null, instanceId: null, row: undefined, source: "none" };
	const pids = await holders(socket);
	if (pids === undefined) return unproven;
	const row = alive.find((candidate) => pids.includes(candidate.pid));
	if (row) return { pid: row.pid, instanceId: row.instanceId, row, source: "socket_holder" };
	const [pid] = pids;
	return { pid: pid ?? null, instanceId: null, row: undefined, source: pid === undefined ? "none" : "socket_holder" };
}
