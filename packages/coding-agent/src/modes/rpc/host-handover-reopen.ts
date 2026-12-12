import { existsSync } from "node:fs";
import { automountTriggerPathSync } from "@code-yeongyu/senpi-machine-ops";
import { sessionIdFromFile } from "../../core/foreign-session-holders.ts";
import { describeRetirementFailure, readSessionRetirement, RetirementFault } from "../../core/session-retirement.ts";
import { readdir } from "node:fs/promises";
import { processIsLive } from "../../utils/process-identity.ts";
import { createHostDaemonPaths, generationPaths, type HostDaemonPaths } from "./host-daemon-paths.ts";
import { parseJson, readFileOrUndefined } from "./host-daemon-state.ts";
import {
	clearHandoverParkedSession,
	clearInheritedParkedSession,
	dropHandoverParkedSessionIfFileGone,
	type HandoverParkedEntry,
	parkWithoutWork,
	readHandoverParkedSessions,
} from "./host-handover-parked.ts";
import { type ParkClassification, parkClassifier } from "./host-handover-resume-fact.ts";
import { type ResidentWriter, residentWriterProbe } from "./host-handover-resident-writer.ts";
import { hostChildAlive } from "./host-stalled-evidence.ts";
import { heldByStandaloneProcess } from "./session-held.ts";
import { RpcSessionRegistryError } from "./session-registry.ts";

/**
 * Opens one parked session on this host, throwing an RpcSessionRegistryError on a refusal. The host
 * supplies one that runs the same open as an `open_session` (senpi#3368), so a reopened session is
 * set up exactly like any other.
 */
export type ParkedSessionOpener = (entry: HandoverParkedEntry) => Promise<void>;

// The watch budget must outlast a heavily loaded drain: a predecessor whose event loop is blocked
// (parallel hosts, a busy turn settling) can take tens of seconds to write its park after this
// generation binds. The record persists until a successful reopen consumes it, so a generous
// budget is safe: the watch is a background task that never blocks readiness, and it returns early
// once the record has been drained and stayed empty for the quiet streak.
const HANDOVER_PARKED_REOPEN_BUDGET_MS = 120_000;
const HANDOVER_PARKED_REOPEN_POLL_MS = 250;
const HANDOVER_PARKED_REOPEN_MAX_ATTEMPTS = 8;
const HANDOVER_PARKED_REOPEN_QUIET_STREAK = 8;
// Past the quiet streak or the budget the watch only waits on a predecessor that is still draining (senpi#6988): a
// busy turn can hold its park for minutes, and a slower poll keeps that wait cheap (senpi#3515).
const HANDOVER_PARKED_PREDECESSOR_POLL_MS = 2_000;

/**
 * The host the watch reopens into. `shouldReopen` returns false once that host is draining for a
 * handoff: a predecessor's own watch must never consume a park it wrote for its successor.
 */
export interface ReopenHolder {
	readonly hostInstance: string;
	readonly hostSocket?: string;
	readonly shouldReopen?: () => boolean;
	/**
	 * senpi#7020: what this host is still taking over after each pass (the parks not yet reopened, a predecessor still
	 * draining), and `undefined` once nothing is, so `list_sessions` can say its answer is not the whole set yet.
	 */
	readonly onProgress?: (state: InheritedHandover | undefined) => void;
}

/** A takeover in progress: inherited parks not yet reopened, and whether a predecessor generation still runs. */
export interface InheritedHandover {
	readonly pending: number;
	readonly predecessorDraining: boolean;
}

/**
 * senpi#3282: a successor host reopens exactly the set its predecessor held resident and parked
 * with `handoff_parked`, restoring it with the same durable id and `retain_on_disconnect`. An
 * entry is removed from the record only after a successful reopen (crash-safe, at most once); an
 * entry whose session file is gone is logged and dropped. Runs once at host startup.
 *
 * senpi#7426: only a park that was live when its host ended (`live`, senpi#7020) is reopened here. A session the
 * predecessor had already put away (an idle-sweep park, an unload) stays parked in the record, as it was on the
 * predecessor: it reopens when a client opens or prompts it, so a restart never loads the whole parked set. The
 * record's cleanup (a terminal task, a file that is gone, a retired session) still applies to every inherited park.
 *
 * senpi#7609: a live park is reopened only when its records on disk show work to resume, or cannot prove there is
 * none (`host-handover-resume-fact.ts`). Any other one is rewritten as a plain park, as if its host had idle-swept
 * it: it stays parked for this generation and every later one, and a client's attach or open loads it.
 */
export async function reopenHandoverParkedSessions(
	open: ParkedSessionOpener,
	agentDir: string,
	socket: string,
	holder?: ReopenHolder,
): Promise<void> {
	const paths = createHostDaemonPaths({ socket, agentDir });
	const daemonDir = paths.dir;
	// The predecessor parks its retained sessions AFTER this generation binds the public socket (its
	// drain fires on detecting supersession), so the record is not necessarily present at startup,
	// and a session still busy at the drain start parks only after its turn settles. Returning on the
	// first empty read would drop those. Keep watching until the record has stayed empty for a
	// sustained streak - the drain has finished writing by then - bounded by the window. Entries are
	// removed only after a successful reopen (crash-safe, at most once, never lost).
	//
	// The empty-streak early-exit only applies once a park has actually been seen: under load the
	// predecessor's drain can be delayed past the whole quiet streak while it has not written a
	// single entry yet, and returning then would skip a park that lands late (senpi#3282 review).
	// Before the first entry arrives, only the budget ends the watch. The record persists until a
	// successful reopen consumes it, so the watch can afford a generous budget: a predecessor whose
	// event loop is starved by parallel hosts still parks eventually, and the entry is waiting when
	// it does. Once a park has been seen and the record has stayed empty for the quiet streak, the
	// drain is finished and the watch returns early.
	const deadline = Date.now() + HANDOVER_PARKED_REOPEN_BUDGET_MS;
	const reopenAttempts = new Map<string, number>();
	const heldPolls = new Map<string, number>();
	const unreadable = new Set<string>();
	const writerAlive = residentWriterProbe();
	// What a listing reads meanwhile (senpi#7020): the parks still to reopen and whether a predecessor still runs.
	const report = async (pending: number): Promise<void> => {
		if (holder?.onProgress === undefined) return;
		const predecessorDraining = await predecessorAlive(paths, holder.hostInstance);
		holder.onProgress(pending > 0 || predecessorDraining ? { pending, predecessorDraining } : undefined);
	};
	const tally: ReopenTally = { forWork: 0, parked: 0, unclassified: 0 };
	// An inherited park has no live writer, so its verdict holds for the whole watch: a park whose open keeps waiting on
	// the holder of its path is not read again on every poll. A park rewritten for the same path is a new identity.
	const verdicts = new Map<string, ParkClassification>();
	const done = (): void => {
		if (tally.parked > 0 || tally.unclassified > 0 || tally.firstError !== undefined)
			process.stderr.write(
				`senpi rpc successor restored inherited resident sessions: ${tally.forWork} reopened for work, ${tally.parked} left parked, ${tally.unclassified} reopened because they could not be classified${tally.firstError === undefined ? "" : ` (first: ${tally.firstError})`}\n`,
			);
		holder?.onProgress?.(undefined);
	};
	let emptyStreak = 0;
	let sawAnyPark = false;
	let waitedOnPredecessor = false;
	let finalPass = false;
	for (;;) {
		// A draining predecessor must not reopen into its own registry a session it just parked for
		// its successor: stop consuming the record and leave every entry for the next generation
		// (senpi#3282). The watch returns, the record persists, and the successor's own watch reopens
		// it by path with the same durable id.
		if (holder?.shouldReopen !== undefined && !holder.shouldReopen()) return done();
		const parked = await inheritedParks(daemonDir, holder, writerAlive);
		await report(parked.filter(servedWhenHostEnded).length);
		const resumes = parkClassifier(agentDir);
		for (const entry of parked) {
			sawAnyPark = true;
			let id: string | undefined;
			try {
				id = (await sessionIdFromFile(entry.sessionPath)) ?? entry.durableSessionId;
				if (id && (await readSessionRetirement(agentDir, id))) {
					await clearInheritedParkedSession(daemonDir, entry.sessionPath, holder?.hostInstance);
					continue;
				}
			} catch (cause) {
				if (!(cause instanceof RetirementFault)) throw cause;
				const why = describeRetirementFailure(cause).hostLog;
				if (cause.code === "retirement_store_unavailable") {
					process.stderr.write(`senpi rpc successor stopped reopening parked sessions: ${why}\n`);
					return done();
				}
				// Only this identity is refused (a damaged marker, or a header id that names none): its park is kept, never
				// reopened unproven, and the others are still reopened (senpi#7622). Logged once per watch, not per poll.
				if (!unreadable.has(entry.sessionPath))
					process.stderr.write(`senpi rpc successor kept parked session ${entry.sessionPath} closed: ${why}\n`);
				unreadable.add(entry.sessionPath);
				continue;
			}
			const classify = async (): Promise<ParkClassification> => {
				const key = parkIdentity(entry);
				const known = verdicts.get(key);
				if (known !== undefined) return known;
				const verdict = await resumes(entry.sessionPath, id);
				verdicts.set(key, verdict);
				return verdict;
			};
			await reopenOne(daemonDir, open, entry, { attempts: reopenAttempts, heldPolls, tally, classify }, holder);
		}
		const remaining = (await inheritedParks(daemonDir, holder, writerAlive)).filter(servedWhenHostEnded).length;
		await report(remaining);
		if (holder?.shouldReopen !== undefined && !holder.shouldReopen()) return done();
		emptyStreak = remaining === 0 ? emptyStreak + 1 : 0;
		const settled = (sawAnyPark && emptyStreak >= HANDOVER_PARKED_REOPEN_QUIET_STREAK) || Date.now() >= deadline;
		if (!settled) {
			await new Promise((resolve) => setTimeout(resolve, HANDOVER_PARKED_REOPEN_POLL_MS));
			continue;
		}
		// A session still mid-turn when the drain began parks only once its turn settles, which can be long after the
		// record went quiet and after the budget (senpi#6988): neither may end the watch while the predecessor runs.
		if (await predecessorAlive(paths, holder?.hostInstance)) {
			waitedOnPredecessor = true;
			await new Promise((resolve) => setTimeout(resolve, HANDOVER_PARKED_PREDECESSOR_POLL_MS));
			continue;
		}
		// The predecessor writes its last park before it exits: one more pass after it is gone picks that up.
		if (waitedOnPredecessor && !finalPass) {
			finalPass = true;
			continue;
		}
		return done();
	}
}

/** The watch's one summary: inherited live parks reopened for work, left parked, and reopened unclassified. */
interface ReopenTally {
	forWork: number;
	parked: number;
	unclassified: number;
	firstError?: string;
}

/** What one watch keeps across passes for `reopenOne`, and the work classification of the park at hand. */
interface ReopenState {
	readonly attempts: Map<string, number>;
	readonly heldPolls: Map<string, number>;
	readonly tally: ReopenTally;
	readonly classify: () => Promise<ParkClassification>;
}

/** A park the restore reopens by itself: the session was loaded when its host ended (senpi#7020, senpi#7426). */
function servedWhenHostEnded(entry: HandoverParkedEntry): boolean {
	return entry.live === true;
}

/** Whether another generation of this endpoint (a draining predecessor) still has a live supervisor or host child. */
async function predecessorAlive(paths: HostDaemonPaths, self: string | undefined): Promise<boolean> {
	for (const instanceId of await readdir(paths.generationsDir).catch(() => [] as string[])) {
		if (instanceId === self) continue;
		const generation = generationPaths(paths, instanceId);
		const record = parseJson(await readFileOrUndefined(generation.pidFile).catch(() => undefined));
		if (typeof record?.pid === "number" && processIsLive(record.pid)) return true;
		if ((await hostChildAlive(generation)) === true) return true;
	}
	return false;
}

/**
 * The parks a PREVIOUS generation left for this one. A park this host wrote itself (its idle sweep
 * parks retained sessions into the same record) is for its successor: reopening it here would put a
 * second open of the path in flight against the client reopening it (senpi#3485).
 */
async function inheritedParks(
	daemonDir: string,
	holder: ReopenHolder | undefined,
	writerAlive: (writer: ResidentWriter) => Promise<boolean>,
): Promise<readonly HandoverParkedEntry[]> {
	const parked = await readHandoverParkedSessions(daemonDir);
	const inherited: HandoverParkedEntry[] = [];
	for (const entry of parked) {
		if (entry.parkedBy !== undefined && entry.parkedBy === holder?.hostInstance) continue;
		// A session still resident in its live writer (a handoff's draining predecessor) is that process's to park,
		// and its unstamped park is what this host reopens; only a writer that is gone leaves it here to restore.
		if (entry.residentWriter !== undefined && (await writerAlive(entry.residentWriter))) continue;
		inherited.push(entry);
	}
	return inherited;
}

async function reopenOne(
	daemonDir: string,
	open: ParkedSessionOpener,
	entry: HandoverParkedEntry,
	{ attempts, heldPolls, tally, classify }: ReopenState,
	holder?: ReopenHolder,
): Promise<void> {
	const taskStatus =
		entry.contextOverlay && Object.hasOwn(entry.contextOverlay, "task_status")
			? entry.contextOverlay.task_status
			: entry.sessionContext?.task_status;
	if (
		typeof taskStatus === "string" &&
		["completed", "cancelled", "error", "failed", "lost", "interrupted"].includes(taskStatus)
	) {
		await clearHandoverParkedSession(daemonDir, entry.sessionPath);
		process.stderr.write(
			`senpi rpc successor dropped a terminal parked session (${taskStatus}): ${entry.sessionPath}\n`,
		);
		return;
	}
	await dropHandoverParkedSessionIfFileGone(daemonDir, entry.sessionPath);
	if (automountTriggerPathSync(entry.sessionPath) !== undefined || !existsSync(entry.sessionPath)) {
		process.stderr.write(`senpi rpc successor dropped a parked session whose file is gone: ${entry.sessionPath}\n`);
		return;
	}
	// An explicit close_session clears the park (before it finalizes) without telling this watch: a park gone since the
	// pass read the record was closed, never reopened from that stale read (senpi#4791). A park written again for the
	// same path since (this host's own idle sweep, a writer still running) is a different park: it is not reopened
	// from what this pass read either.
	const current = await readHandoverParkedSessions(daemonDir);
	if (!current.some((park) => isSamePark(park, entry))) return;
	// A live standalone process (a TUI) runs this session: it is that process's, not this host's to restore, and a park
	// kept for it would be offered to every later start again (oh-my-openagent#16533).
	if (await heldByStandaloneProcess(entry.sessionPath, entry.durableSessionId)) {
		await clearHandoverParkedSession(daemonDir, entry.sessionPath);
		process.stderr.write(
			`senpi rpc successor dropped parked session ${entry.sessionPath}: a live standalone process holds it\n`,
		);
		return;
	}
	// A session its host had put away stays parked until a client opens it (senpi#7426).
	if (!servedWhenHostEnded(entry)) return;
	const verdict = await classify();
	if (verdict.kind === "no_work") {
		if (await parkWithoutWork(daemonDir, entry)) tally.parked++;
		return;
	}
	if (verdict.kind === "unclassified") tally.firstError ??= verdict.error;
	try {
		await open(entry);
		if (verdict.kind === "work") tally.forWork++;
		else tally.unclassified++;
		// The host started draining while this reopen was in flight: the session landed in a registry
		// that is handing off, and the drain parks it again. Keep the record so the successor still
		// reopens it; clearing it here would lose the session when the drain closes it (senpi#3282).
		if (holder?.shouldReopen !== undefined && !holder.shouldReopen()) return;
		await clearInheritedParkedSession(daemonDir, entry.sessionPath, holder?.hostInstance);
	} catch (cause) {
		// A `session_path_in_use` refusal means the predecessor still holds the path's cross-generation
		// claim (its drain has not released it yet): the holder is alive, so the park is not failing -
		// it is waiting. It is retried on the next poll, bounded only by the watch budget, and it is
		// NOT counted toward the attempt cap. Only a genuine failure consumes an attempt: if held
		// refusals also counted, ~2s of holding would push the count past the cap, and the first real
		// failure after the predecessor releases the path would drop the entry at once (M1).
		const heldByPredecessor = cause instanceof RpcSessionRegistryError && cause.code === "session_path_in_use";
		if (heldByPredecessor) {
			// Throttle the hold log: a slow drain can hold the path for the whole budget, and a line
			// every 250 ms is ~480 lines of noise. Log the first hold, then about once every 10 s.
			const polls = (heldPolls.get(entry.sessionPath) ?? 0) + 1;
			heldPolls.set(entry.sessionPath, polls);
			if (polls === 1 || polls % 40 === 0)
				process.stderr.write(
					`senpi rpc successor reopen parked session ${entry.sessionPath} waiting on the holder: ${String(cause)}\n`,
				);
			return;
		}
		const tried = (attempts.get(entry.sessionPath) ?? 0) + 1;
		attempts.set(entry.sessionPath, tried);
		if (tried >= HANDOVER_PARKED_REOPEN_MAX_ATTEMPTS) {
			process.stderr.write(
				`senpi rpc successor gave up reopening parked session ${entry.sessionPath} after ${tried} attempts: ${String(cause)}\n`,
			);
			await clearHandoverParkedSession(daemonDir, entry.sessionPath);
			return;
		}
		process.stderr.write(`senpi rpc successor reopen parked session ${entry.sessionPath} failed: ${String(cause)}\n`);
	}
}

/** The park this pass read, still in place: same path, same writer and holder, same durable session. */
function isSamePark(park: HandoverParkedEntry, read: HandoverParkedEntry): boolean {
	return parkIdentity(park) === parkIdentity(read);
}

function parkIdentity(park: HandoverParkedEntry): string {
	return JSON.stringify([
		park.sessionPath,
		park.parkedBy ?? null,
		park.durableSessionId ?? null,
		park.residentWriter ?? null,
	]);
}
