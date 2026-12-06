/**
 * Whether a session its host held resident when it ended has work to resume (senpi#7609), decided from the records
 * already on disk without opening the session: the tail of its session file, its loop sidecar and the scheduled
 * prompts. Whatever those records cannot prove idle is reopened: the failure direction is a wasted open, never a
 * lost turn.
 */
import { open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { readLoopState } from "../../core/extensions/builtin/loop/store.ts";
import { listScheduledJobs, scheduleDir } from "../../core/extensions/builtin/schedule/store.ts";
import { HOST_DRAIN_HOLD_KEY } from "../../core/host-restart-continuation.ts";
import { type LifecycleRecord, readLifecycleRecord } from "../../core/lifecycle-record.ts";
import { PENDING_INPUT_TRANSITION } from "../../core/pending-input-store.ts";
import { parseSessionEntryLine } from "../../core/session-entry-file.ts";
import { isRecord } from "../../core/work-custody-record.ts";
import { CLIENT_ADMISSION_ENTRY } from "./client-admission-record.ts";

/** How much of a session file's end the classification reads; a record older than this is not seen. */
export const RESUME_FACT_WINDOW_BYTES = 4 * 1024 * 1024;

export interface ResumeFacts {
	/** The newest readable `session-lifecycle` record of the session in the window; undefined when there is none. */
	readonly record: LifecycleRecord | undefined;
	/** The `session-hold` keys the window adds and does not release, with their kind. */
	readonly holds: ReadonlyMap<string, string>;
	/** `session-notice` ids the window holds and does not consume. */
	readonly unconsumedNotices: number;
	/** Pending inputs still queued in the journal or client admission ledger (omo#10091 R1). */
	readonly queuedInputs?: number;
	readonly loopActive: boolean;
	readonly promptScheduled: boolean;
}

const RESUMING_STATES: ReadonlySet<LifecycleRecord["state"]> = new Set([
	"running",
	"waiting_children",
	"waiting_background",
]);

/** The table of senpi#7609 "What counts as work", first match deciding; anything it does not claim stays parked. */
export function lifecycleNeedsResume(facts: ResumeFacts): boolean {
	const { record } = facts;
	if (record === undefined) return true;
	if ((record.runActive && !record.epochSealed) || record.interrupted) return true;
	const waits = record.waitingOn;
	if (waits?.human.some((wait) => wait.kind === "interrupted_run")) return true;
	if (
		waits !== undefined &&
		(waits.children > 0 ||
			waits.background.length > 0 ||
			(waits.childSources?.length ?? 0) > 0 ||
			(waits.childReports?.length ?? 0) > 0)
	)
		return true;
	if (RESUMING_STATES.has(record.state)) return true;
	if (facts.holds.has(HOST_DRAIN_HOLD_KEY) || facts.unconsumedNotices > 0 || (facts.queuedInputs ?? 0) > 0)
		return true;
	// The window can miss an older hold: a `held` it does not explain is doubt. Every unattended-kind key but the
	// drain's (an unattended open, a close) explains it.
	if (record.state === "held" && ![...facts.holds.values()].some((kind) => kind === "unattended")) return true;
	return facts.loopActive || facts.promptScheduled;
}

/** The facts of the session file's last `RESUME_FACT_WINDOW_BYTES`, read with asynchronous I/O only. */
export async function readTailFacts(
	sessionPath: string,
	sessionId: string,
): Promise<Pick<ResumeFacts, "record" | "holds" | "unconsumedNotices" | "queuedInputs">> {
	let unreadableRecord = false;
	let record: LifecycleRecord | undefined;
	const holds = new Map<string, string>();
	const notices = new Set<string>();
	const queuedAdmissions = new Set<string>();
	const queuedPending = new Set<string>();
	for (const line of await tailLines(sessionPath)) {
		const entry = parseSessionEntryLine(line);
		if (entry?.type !== "custom") continue;
		const data: unknown = entry.data;
		if (entry.customType === "session-lifecycle") {
			const parsed = readLifecycleRecord(data);
			if (parsed === undefined) {
				const owner = isRecord(data) ? data.sessionId : undefined;
				if (typeof owner !== "string" || owner === sessionId) unreadableRecord = true;
			} else if (parsed.sessionId === sessionId && (record === undefined || parsed.seq > record.seq))
				record = parsed;
		} else if (entry.customType === "session-hold" && isRecord(data)) {
			if (data.op === "add" && typeof data.key === "string") holds.set(data.key, String(data.kind));
			if (data.op === "release" && Array.isArray(data.keys)) for (const key of data.keys) holds.delete(String(key));
		} else if (entry.customType === "session-notice" && isRecord(data)) {
			for (const held of Array.isArray(data.notices) ? data.notices : [data])
				if (isRecord(held) && typeof held.noticeId === "string") notices.add(held.noticeId);
		} else if (entry.customType === "session-notices-consumed" && isRecord(data) && Array.isArray(data.noticeIds)) {
			for (const id of data.noticeIds) notices.delete(String(id));
		} else if (entry.customType === CLIENT_ADMISSION_ENTRY && isRecord(data)) {
			if (data.durableSessionId === sessionId && typeof data.clientMessageId === "string") {
				if (data.state === "queued") queuedAdmissions.add(data.clientMessageId);
				else queuedAdmissions.delete(data.clientMessageId);
			}
		} else if (entry.customType === PENDING_INPUT_TRANSITION && isRecord(data)) {
			const items = [data.input, ...(Array.isArray(data.batch) ? data.batch : [])];
			for (const item of items) {
				if (!isRecord(item) || typeof item.clientMessageId !== "string") continue;
				if (item.phase === "queued" || item.phase === "sending") queuedPending.add(item.clientMessageId);
				else queuedPending.delete(item.clientMessageId);
			}
		}
	}
	return {
		record: unreadableRecord ? undefined : record,
		holds,
		unconsumedNotices: notices.size,
		queuedInputs: queuedAdmissions.size + queuedPending.size,
	};
}

/** The complete lines of the file's window: a line cut by the window's start is dropped, never parsed. */
async function tailLines(sessionPath: string): Promise<string[]> {
	const handle = await open(sessionPath, "r");
	try {
		const { size } = await handle.stat();
		const start = Math.max(0, size - RESUME_FACT_WINDOW_BYTES);
		const buffer = Buffer.alloc(size - start);
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
		const window = buffer.subarray(0, bytesRead);
		// A newline byte never sits inside a UTF-8 sequence, so cutting after one never splits a character.
		const first = start === 0 ? 0 : window.indexOf(10) + 1;
		return first === 0 && start > 0 ? [] : window.subarray(first).toString("utf8").split("\n");
	} finally {
		await handle.close();
	}
}

/** Whether a `/loop` of the session has not ended; an unreadable or unsupported sidecar throws. */
async function loopActive(sessionPath: string, sessionId: string): Promise<boolean> {
	const state = await readLoopState({ baseDir: join(dirname(sessionPath), "extensions", "loop"), sessionId });
	return Object.values(state?.entries ?? {}).some((entry) => entry.phase !== "ended");
}

/** What the classifier made of one park; a park it could not classify resumes, and `error` says why. */
export type ParkClassification =
	| { readonly kind: "work" }
	| { readonly kind: "no_work" }
	| { readonly kind: "unclassified"; readonly error: string };

/**
 * One watch pass's classifier: the scheduled-prompt store is listed once, by the first park the pass classifies.
 * A store with a record it cannot read cannot prove any session has none, so every park then resumes.
 */
export function parkClassifier(
	agentDir: string,
): (sessionPath: string, sessionId: string | undefined) => Promise<ParkClassification> {
	let scheduled: Promise<ReadonlySet<string>> | undefined;
	const pendingSessions = async (): Promise<ReadonlySet<string>> => {
		const listing = await listScheduledJobs(scheduleDir(agentDir));
		const [invalid] = listing.invalid;
		if (invalid !== undefined) throw new Error(`unreadable scheduled prompt ${invalid.file}: ${invalid.error}`);
		return new Set(listing.jobs.flatMap(({ state, job }) => (state === "pending" ? [job.sessionId] : [])));
	};
	return async (sessionPath, sessionId) => {
		if (sessionId === undefined) return { kind: "unclassified", error: `no session id for ${sessionPath}` };
		try {
			scheduled ??= pendingSessions();
			const pending = await scheduled;
			const work = lifecycleNeedsResume({
				...(await readTailFacts(sessionPath, sessionId)),
				loopActive: await loopActive(sessionPath, sessionId),
				promptScheduled: pending.has(sessionId),
			});
			return { kind: work ? "work" : "no_work" };
		} catch (cause) {
			return { kind: "unclassified", error: cause instanceof Error ? cause.message : String(cause) };
		}
	};
}
