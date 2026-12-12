/**
 * The retained-session record a host keeps for the NEXT start of its endpoint: one per-session
 * entry in the handover-parked record (`host-handover-parked.ts`), written when a session becomes
 * retained-and-resident here, moved when the session switches to another transcript, and rewritten
 * when it parks. A restart on the same socket and agent dir - after a handoff, a crash, or a kill
 * mid-turn - reopens every entry a previous process wrote by its session file, the way a TUI resumes
 * from its session file, so `list_sessions` (and the relay that mirrors it) lists the session again
 * without anyone re-opening it by hand.
 */
import { refusesApprovals, replacementLaunchProfile } from "../../core/opener-approvals.ts";
import { clearHandoverParkedSession, recordHandoverParkedSession } from "./host-handover-parked.ts";
import {
	completeParkedEntry,
	IncompleteParkRecordError,
	missingLaunchChoices,
} from "./host-handover-parked-complete.ts";
import { parkedEntryFromProfile } from "./host-handover-parked-open.ts";
import { currentResidentWriter } from "./host-handover-resident-writer.ts";
import { hostInstanceId } from "./protocol-identity.ts";
import type { RouterContext } from "./session-router-context.ts";
import type { RpcSessionEntry } from "./session-registry-types.ts";
import { heldByStandaloneProcess } from "./session-held.ts";
import { sessionFileFields } from "./session-status-source.ts";

const reportRecordFailure = (sessionId: string) => (cause: unknown) => {
	process.stderr.write(`senpi rpc retained session record ${sessionId} failed: ${String(cause)}\n`);
};

/**
 * Writes the record entry of a retained session under `sessionPath`, stamped with this host instance, and drops
 * the entry it was recorded under before when the session has since moved to another transcript (senpi#6190).
 * `resident` stamps the writing process: the session is open here. A park writes it unstamped. `live` records that the
 * session was loaded when this host let it go (senpi#7020): every resident stamp is, and so is a handoff or clean-stop
 * park; an idle-sweep park and an unload are not.
 */
export async function recordRetainedSession(
	host: RouterContext,
	retained: RpcSessionEntry,
	sessionPath: string,
	resident: boolean,
	live: boolean = resident,
): Promise<void> {
	const dir = host.handoverParkedDir;
	if (dir === undefined) return;
	const durableSessionId = retained.runtime?.session.sessionId ?? retained.durableSessionId;
	// A park of a session a live standalone process (a TUI) holds is that process's: it would make every later start of
	// this endpoint adopt the session again (oh-my-openagent#16533). Its entry goes, and nothing is written in its place.
	// Only a park asks: a resident write follows an open this host made, which the same holder check admitted, and it
	// runs inside the open's retirement lock, which a process listing must not hold longer.
	if (
		!resident &&
		(await heldByStandaloneProcess(
			sessionPath,
			durableSessionId,
			(observedStarts) => host.registry.holderPids?.(observedStarts) ?? Promise.resolve([]),
		))
	) {
		const keys = new Set([retained.recordedPath, sessionPath]);
		retained.recordedPath = undefined;
		for (const key of keys) if (key !== undefined) await clearHandoverParkedSession(dir, key);
		process.stderr.write(
			`senpi rpc retained session ${sessionPath} not recorded: a live standalone process holds it\n`,
		);
		return;
	}
	const choices = completeParkedEntry(
		parkedEntryFromProfile(
			{
				sessionPath,
				contextOverlay: retained.contextOverlay,
				...(durableSessionId !== undefined ? { durableSessionId } : {}),
			},
			recoveryProfile(retained),
			Object.keys(host.defaults.hostContext ?? {}),
		),
		retained,
	);
	const missing = missingLaunchChoices(choices, retained);
	if (missing.length > 0) throw new IncompleteParkRecordError(sessionPath, missing);
	const listing = sessionFileFields(retained);
	const previous = retained.recordedPath;
	retained.recordedPath = sessionPath;
	retained.recordedListing = JSON.stringify(listing);
	if (previous !== undefined && previous !== sessionPath) await clearHandoverParkedSession(dir, previous);
	await recordHandoverParkedSession(dir, {
		...choices,
		listing,
		parkedBy: host.defaults.hostContext?.host_instance ?? hostInstanceId(),
		...(resident ? { residentWriter: await currentResidentWriter() } : {}),
		...(live ? { live: true as const } : {}),
	});
}

/**
 * The profile a restart reopens the session from. The opener's approvals label belongs to the session it opened: once
 * the live runtime has replaced it (`new_session`, `switch_session`, `fork`, `clone`) the runtime's profile drops the
 * label, and so does the record, or a restart would label the replacement and make it refuse. A worker entry is
 * read from its snapshot, whose session id differs from the one the entry opened once the worker replaced it.
 */
function recoveryProfile(retained: RpcSessionEntry): RpcSessionEntry["profile"] {
	const replaced =
		retained.runtime !== undefined
			? !refusesApprovals(retained.runtime.launchProfile?.sessionContext)
			: // A worker's host-side entry keeps the id it opened; its snapshot names the session it runs now.
				retained.worker?.snapshot !== undefined &&
				retained.worker.snapshot.state.sessionId !== retained.durableSessionId;
	return replaced ? (replacementLaunchProfile(retained.profile) ?? retained.profile) : retained.profile;
}

/** The session path a live entry writes now; a replacement moves it before the registry's metadata catches up. */
const currentPath = (entry: RpcSessionEntry): string | undefined =>
	entry.runtime?.session.sessionFile ?? entry.sessionPath;

/**
 * Brings the record in line with a session this host just opened or attached: a retained session is
 * recorded as resident here, so a restart reopens it; a non-retained open by path supersedes any
 * earlier park of that path, whose entry is cleared so no later start reopens a second copy
 * (MEDIUM-1, senpi#3282 review). Runs only after the open succeeded, so a failed open keeps the entry.
 */
export async function syncRetainedRecord(
	host: RouterContext,
	sessionId: string,
	requestedPath: string | undefined,
): Promise<void> {
	const dir = host.handoverParkedDir;
	if (dir === undefined) return;
	const entry = host.registry.peek(sessionId);
	const sessionPath = entry === undefined ? undefined : currentPath(entry);
	if (entry?.retainOnDisconnect === true && sessionPath !== undefined) {
		await recordRetainedSession(host, entry, sessionPath, true).catch(reportRecordFailure(sessionId));
		if (requestedPath === undefined || requestedPath === sessionPath) return;
	}
	if (requestedPath !== undefined) await clearHandoverParkedSession(dir, requestedPath).catch(() => {});
}

/**
 * Called after every record a session publishes: a retained session whose transcript was switched (`new_session`,
 * `switch_session`, a fork) moves its record entry to the new file at once, so a crash restores the transcript the
 * session is on, never the one it left. Its name, archived and Done flags are kept current the same way, so the row
 * of a session parked by a kill shows what the file says (senpi#7609). String compares until something changed.
 */
export function followRetainedRecord(host: RouterContext, sessionId: string): void {
	if (host.handoverParkedDir === undefined) return;
	const entry = host.registry.peek(sessionId);
	if (entry?.retainOnDisconnect !== true || entry.recordedPath === undefined || entry.state !== "open") return;
	const sessionPath = currentPath(entry);
	if (sessionPath === undefined) return;
	if (sessionPath === entry.recordedPath && JSON.stringify(sessionFileFields(entry)) === entry.recordedListing) return;
	void recordRetainedSession(host, entry, sessionPath, true).catch(reportRecordFailure(sessionId));
}

/** An explicit close or reclaim ends the session for good: drop every key its record was written under. */
export async function clearRetainedRecord(host: RouterContext, entry: RpcSessionEntry | undefined): Promise<void> {
	const dir = host.handoverParkedDir;
	if (dir === undefined || entry === undefined) return;
	const keys = new Set([entry.recordedPath, entry.sessionPath, entry.runtime?.session.sessionFile]);
	entry.recordedPath = undefined;
	for (const key of keys) if (key !== undefined) await clearHandoverParkedSession(dir, key).catch(() => {});
}
