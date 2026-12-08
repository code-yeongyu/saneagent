/**
 * Session files as a killed host leaves them, for senpi#7609: a header and the bookkeeping entries a restored session
 * is classified by (`session-lifecycle`, `session-hold`, `session-notice`, `session-notices-consumed`), written by
 * hand, plus the two stores outside the transcript (a loop sidecar and a scheduled prompt).
 */
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writeLoopState } from "../../../src/core/extensions/builtin/loop/store.ts";
import { type FixedCronEntry, LOOP_STATE_VERSION } from "../../../src/core/extensions/builtin/loop/types.ts";
import { createScheduledJob, scheduleDir } from "../../../src/core/extensions/builtin/schedule/store.ts";

export interface CustomRecord {
	readonly customType: string;
	readonly data: unknown;
}

/** A `session-lifecycle` record of a root session; `over` replaces any field. */
export function lifecycle(sessionId: string, seq: number, over: Record<string, unknown> = {}): CustomRecord {
	return {
		customType: "session-lifecycle",
		data: {
			sessionId,
			state: "done",
			seq,
			epoch: 1,
			epochOrigin: "human",
			humanInputRevision: 1,
			selfSettleEligible: true,
			runPaused: false,
			since: "2026-11-29T00:00:00.000Z",
			role: "root",
			rootSessionId: sessionId,
			persisted: true,
			runActive: false,
			epochSealed: true,
			waitingOn: { children: 0, background: [], human: [] },
			...over,
		},
	};
}

/** A human wait of `kind`, as a lifecycle record's `waitingOn.human` holds it. */
export function humanWait(sessionId: string, kind: string): Record<string, unknown> {
	return { kind, originSessionId: sessionId, requestId: `${kind}-1`, revision: 1, since: "2026-11-29T00:00:00.000Z" };
}

export function holdAdded(key: string, kind = "unattended"): CustomRecord {
	return { customType: "session-hold", data: { op: "add", kind, key, pauseSeq: 1, at: "2026-11-29T00:00:00.000Z" } };
}

export function holdReleased(key: string): CustomRecord {
	return {
		customType: "session-hold",
		data: { op: "release", keys: [key], observedSeq: 1, cause: "input", at: "2026-11-29T00:00:01.000Z" },
	};
}

export function notice(noticeId: string): CustomRecord {
	return {
		customType: "session-notice",
		data: {
			noticeId,
			producer: "monitor",
			pauseSeq: 1,
			at: "2026-11-29T00:00:00.000Z",
			heldCount: 1,
			text: "held",
			action: "resume_session",
		},
	};
}

export function noticesConsumed(noticeIds: readonly string[]): CustomRecord {
	return { customType: "session-notices-consumed", data: { noticeIds, pauseSeq: 1 } };
}

export function customLine(record: CustomRecord, index: number): string {
	return `${JSON.stringify({
		type: "custom",
		customType: record.customType,
		data: record.data,
		id: `e${index.toString(16).padStart(7, "0")}`,
		parentId: index === 0 ? null : `e${(index - 1).toString(16).padStart(7, "0")}`,
		timestamp: "2026-11-29T00:00:00.000Z",
	})}\n`;
}

export async function writeSessionFile(
	path: string,
	sessionId: string,
	cwd: string,
	records: readonly CustomRecord[],
): Promise<void> {
	const header = `${JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: new Date(0).toISOString(), cwd })}\n`;
	await writeFile(path, header + records.map(customLine).join(""), "utf8");
}

/** A `/loop` the session left waiting for its next tick, in the sidecar beside its session file. */
export async function writeWaitingLoop(sessionPath: string, sessionId: string, phase = "waiting"): Promise<void> {
	const entry = {
		id: "loop-fixed-1",
		kind: "fixed",
		phase,
		originalArgs: "5m /babysit-prs",
		reentryPrompt: "/loop 5m /babysit-prs",
		payload: { type: "prompt", prompt: "/babysit-prs" },
		createdAt: 1_755_000_000_000,
		lastFiredAt: null,
		expiresAt: 1_755_604_800_000,
		lastScheduledForAt: null,
		coalescedFirePending: false,
		queuedForAt: null,
		noopStreak: 0,
		tickCount: 0,
		sentinelDelivery: { autonomousPreambleDelivered: false, lastLoopFileDelivered: null, forceFullDelivery: false },
		wakeSources: [],
		requestedInterval: { value: 5, unit: "m", raw: "5m" },
		effectiveInterval: { value: 5, unit: "m", human: "every 5 minutes", rounded: false },
		cronExpression: "*/5 * * * *",
		nextFireAt: 1_755_000_300_000,
		intervalMs: 300_000,
		...(phase === "ended" ? { endedAt: 1_755_000_100_000, endReason: "stopped" } : {}),
	} as unknown as FixedCronEntry;
	await writeLoopState(
		{ baseDir: join(dirname(sessionPath), "extensions", "loop"), sessionId },
		{
			version: LOOP_STATE_VERSION,
			sessionId,
			entries: { [entry.id]: entry },
			activeDynamicId: null,
			updatedAt: 1_755_000_000_000,
		},
	);
}

/** A scheduled prompt still pending for the session, in the agent dir's schedule store. */
export async function writePendingPrompt(agentDir: string, sessionPath: string, sessionId: string): Promise<void> {
	await createScheduledJob(
		scheduleDir(agentDir),
		{
			sessionId,
			sessionFile: sessionPath,
			cwd: dirname(sessionPath),
			prompt: "check the deploy",
			dueAt: 1_900_000_000_000,
			everyMs: null,
		},
		1_800_000_000_000,
	);
}
