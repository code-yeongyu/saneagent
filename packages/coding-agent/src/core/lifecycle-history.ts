import { readChildReport, replacesChildReport } from "./lifecycle-children.ts";
import { readLifecycleRecord } from "./lifecycle-record.ts";
import { EntryIdSet } from "./session-entry-id-set.ts";
import type { HistoryReducer } from "./session-history-reduce.ts";
import type { ChildLifecycleReport } from "./session-lifecycle-types.ts";
import type { SessionEntry } from "./session-manager.ts";
import { custodyIsHeldExternal, custodyIsOpen, isRecord, readWorkCustody } from "./work-custody-record.ts";

/**
 * What lifecycle restoration reads, not the journal it is read from (senpi#7596, senpi#7784), bounded by what is live:
 * - per session, the `session-lifecycle` record with the highest `seq` (the first of equal ones);
 * - per session and record id, the last `work-custody` record while that custody is open or holds an external delivery
 *   until a Resume (senpi#7513). A record that closes leaves
 *   the fold and, when it holds a ticket, its ticket joins the session's closed tickets, all admission reads of a closed
 *   record. A ticket a later record opens again leaves them. Open records keep the order their custody opened in, the
 *   order the custody registry lists them in;
 * - per session and task, the child report the children registry would keep (`replacesChildReport`);
 * - every `interrupted-run` entry as written.
 * Records restoration cannot parse are dropped: no reader takes them.
 */
export class LifecycleFold {
	private readonly lifecycle = new Map<string, { readonly entry: SessionEntry; readonly seq: number }>();
	private readonly custody = new Map<string, SessionEntry>();
	private readonly children = new Map<
		string,
		{ readonly entry: SessionEntry; readonly report: ChildLifecycleReport }
	>();
	private readonly interrupted: SessionEntry[] = [];
	private readonly closed = new Map<string, EntryIdSet>();

	/** The folded entries restoration reads. */
	get entries(): SessionEntry[] {
		return [
			...[...this.lifecycle.values()].map(({ entry }) => entry),
			...this.custody.values(),
			...[...this.children.values()].map(({ entry }) => entry),
			...this.interrupted,
		];
	}

	/** A copy of the tickets whose custody the session `sessionId` closed: the restored registry adds to its own. */
	closedTickets(sessionId: string): EntryIdSet {
		return this.closed.get(sessionId)?.copy() ?? new EntryIdSet();
	}

	add(entry: SessionEntry): void {
		if (entry.type !== "custom") return;
		const sessionId = isRecord(entry.data) && typeof entry.data.sessionId === "string" ? entry.data.sessionId : "";
		switch (entry.customType) {
			case "session-lifecycle":
				return this.addLifecycle(entry);
			case "work-custody":
				return this.addCustody(entry, sessionId);
			case "child-lifecycle":
				return this.addChild(entry, sessionId);
			case "interrupted-run":
				this.interrupted.push(entry);
				return;
			default:
				return;
		}
	}

	private addLifecycle(entry: SessionEntry): void {
		const record = readLifecycleRecord(entry.type === "custom" ? entry.data : undefined);
		if (record === undefined) return;
		const held = this.lifecycle.get(record.sessionId);
		if (held === undefined || record.seq > held.seq) this.lifecycle.set(record.sessionId, { entry, seq: record.seq });
	}

	private addCustody(entry: SessionEntry, sessionId: string): void {
		const record = readWorkCustody(entry.type === "custom" ? entry.data : undefined);
		if (record === undefined) return;
		const key = `${sessionId}:${record.id}`;
		const tickets = this.closedSet(sessionId);
		if (custodyIsOpen(record) || custodyIsHeldExternal(record)) {
			this.custody.set(key, entry);
			if (record.ticketId !== undefined) tickets.delete(record.ticketId);
			return;
		}
		this.custody.delete(key);
		if (record.ticketId !== undefined) tickets.add(record.ticketId);
	}

	private addChild(entry: SessionEntry, sessionId: string): void {
		const report = readChildReport(entry.type === "custom" ? entry.data : undefined);
		if (report === undefined) return;
		const key = `${sessionId}:${report.taskId}`;
		if (replacesChildReport(this.children.get(key)?.report, report)) this.children.set(key, { entry, report });
	}

	private closedSet(sessionId: string): EntryIdSet {
		let tickets = this.closed.get(sessionId);
		if (tickets === undefined) {
			tickets = new EntryIdSet();
			this.closed.set(sessionId, tickets);
		}
		return tickets;
	}
}

export const lifecycleHistory: HistoryReducer<LifecycleFold> = {
	initial: () => new LifecycleFold(),
	add: (fold, entry) => {
		fold.add(entry);
		return fold;
	},
};

/**
 * The latest run a lifecycle record opened, and whether the transcript holds that run's end (senpi#7016): its last
 * context entry is an assistant answer that asks for no tool call. The agent loop writes that answer before the
 * idle record that clears `runActive`, so a process killed in between (SIGKILL included) leaves the run recorded as
 * active although it ended. A tool call without its result, a tool result, or an input after the answer means work
 * was in flight.
 */
export const lastRunEnd: HistoryReducer<{ runId?: string; ended: boolean }> = {
	initial: () => ({ ended: false }),
	add: (state, entry) => {
		if (entry.type === "custom" && entry.customType === "session-lifecycle") {
			const data = entry.data;
			if (
				isRecord(data) &&
				data.runActive === true &&
				typeof data.runId === "string" &&
				data.runId !== state.runId
			) {
				state.runId = data.runId;
				state.ended = false;
			}
		} else if (entry.type === "message")
			state.ended = entry.message.role === "assistant" && entry.message.stopReason !== "toolUse";
		else if (entry.type === "custom_message") state.ended = false;
		return state;
	},
};
