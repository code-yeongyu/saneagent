import { processStartTimeMs, readProcessStartTime } from "../../utils/process-identity.ts";
import { parseJson, readFileOrUndefined } from "./host-daemon-state.ts";

/**
 * Whether this platform can record a process start time at registration. On Windows the CIM probe often
 * outlives its 1 s budget while a host starts, so engine hosts record `processStartTime: null` (measured
 * on a Windows runner) and a generation-bound stop cannot compare start times (omo-desktop-app#3561).
 */
export function processStartTimeIsUnreadable(): boolean {
	return process.platform === "win32";
}

/** A stop is an operator action: give the start-time probe the budget a loaded Windows host needs. */
const STOP_START_TIME_BUDGET_MS = 10_000;

/** The live start time of `pid` now, or undefined when the process is gone. Throws when unreadable. */
function readLiveStartTime(pid: number): Promise<string | undefined> {
	return readProcessStartTime(pid, process.platform, STOP_START_TIME_BUDGET_MS);
}

/**
 * Proves, without a recorded start time, that `pid` is still the process `registrationFile` registered: that
 * process started before its generation was first registered (`registered_at`). The file's own times are no
 * cutoff: each write replaces it by rename, so they move with every promotion. A record without the instant
 * (written by an older engine) is not proof.
 */
export async function startedBeforeRegistration(pid: number, registrationFile: string): Promise<boolean> {
	const live = await readLiveStartTime(pid).catch(() => undefined);
	const startedMs = live === undefined ? undefined : processStartTimeMs(live);
	if (startedMs === undefined) return false;
	const registeredAt = parseJson(await readFileOrUndefined(registrationFile).catch(() => undefined))?.registered_at;
	return typeof registeredAt === "number" && startedMs <= registeredAt;
}
