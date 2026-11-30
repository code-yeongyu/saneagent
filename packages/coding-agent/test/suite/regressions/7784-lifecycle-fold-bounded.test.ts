import { expect, it } from "vitest";
import { lifecycleHistory } from "../../../src/core/lifecycle-history.ts";
import { SessionLifecycleController } from "../../../src/core/session-lifecycle.ts";
import { type SessionEntry, SessionManager } from "../../../src/core/session-manager.ts";

// senpi#7784: the lifecycle fold kept a slot for every custody record a session ever wrote, so its state grew with the
// session's age. It now keeps only what is live (open custody, the newest lifecycle record, the child report each task
// keeps) plus each closed ticket as a hash. Restoration must answer exactly as it does from the whole journal.

const quietRuntime = () => ({
	activity: {
		isStreaming: false,
		isBashRunning: false,
		isCompacting: false,
		hasSessionWork: false,
		hasActiveWakeSource: false,
	},
	pendingMessages: 0,
	human: [],
	holds: [],
});

function custody(sessionId: string, name: string, state: string, ticket = true) {
	return {
		id: `custody-${name}`,
		key: `delivery:${name}`,
		kind: "background",
		state,
		...(ticket ? { ticketId: `ticket-${name}` } : {}),
		sessionId,
	};
}

function child(sessionId: string, taskId: string, runEpoch: number, generation: number, terminal?: string) {
	return {
		sessionId,
		taskId,
		childSessionId: `child-of-${taskId}`,
		runEpoch,
		generation,
		state: terminal === undefined ? "running" : "done",
		since: "2026-11-29T00:00:00.000Z",
		...(terminal === undefined ? {} : { terminal }),
	};
}

/** A journal whose custody opens, closes and reopens, with another session's records and child reports between. */
function journal(): SessionManager {
	const manager = SessionManager.inMemory();
	const own = manager.getSessionId();
	const write = (type: string, data: Record<string, unknown>) => manager.appendCustomEntry(type, data);
	write("work-custody", custody(own, "a", "queued"));
	write("work-custody", custody(own, "b", "open", false));
	write("work-custody", custody("another-session", "a", "settled"));
	write("work-custody", custody(own, "a", "settled"));
	write("work-custody", custody(own, "c", "queued"));
	write("work-custody", custody(own, "d", "cancelled"));
	write("work-custody", custody(own, "b", "passive", false));
	write("work-custody", custody(own, "c", "consumed"));
	write("work-custody", { ...custody(own, "reopened", "settled"), ticketId: "ticket-shared" });
	write("work-custody", { ...custody(own, "e", "queued"), ticketId: "ticket-shared" });
	write("child-lifecycle", child(own, "t1", 1, 1));
	write("child-lifecycle", child(own, "t1", 1, 2, "completed"));
	write("child-lifecycle", child(own, "t1", 1, 3));
	write("child-lifecycle", child(own, "t2", 1, 5));
	write("child-lifecycle", child(own, "t2", 2, 1));
	return manager;
}

function restored(
	manager: SessionManager,
	entries: readonly SessionEntry[],
	fold?: Awaited<ReturnType<typeof foldOf>>,
) {
	const sessionId = manager.getSessionId();
	return new SessionLifecycleController({
		sessionId,
		entries: entries.filter(
			(entry) =>
				entry.type !== "custom" ||
				(entry.customType !== "work-custody" && entry.customType !== "child-lifecycle") ||
				(typeof entry.data === "object" &&
					entry.data !== null &&
					Reflect.get(entry.data, "sessionId") === sessionId),
		),
		...(fold ? { closedTickets: fold.closedTickets(sessionId) } : {}),
		append: () => {},
		appendChild: () => {},
		appendCustody: () => {},
		emit: () => {},
		readRuntime: quietRuntime,
	});
}

const foldOf = (manager: SessionManager) => manager.reduceHistory(lifecycleHistory);

function answers(controller: SessionLifecycleController) {
	const tickets = ["a", "b", "c", "d", "e", "unknown", "shared"].map((name) => `ticket-${name}`);
	return {
		active: controller.obligations.active.map((record) => [record.id, record.state]),
		admission: Object.fromEntries(tickets.map((ticket) => [ticket, controller.obligations.admission(ticket)])),
		children: controller.children.reports.map((report) => [report.taskId, report.runEpoch, report.generation]),
		ledger: controller.ledger.snapshot.seq,
	};
}

it("restores the same custody, admission and children from the fold as from the whole journal", async () => {
	const manager = journal();
	const fold = await foldOf(manager);
	const fromJournal = answers(restored(manager, await manager.getEntries()));
	expect(fromJournal.admission).toMatchObject({
		"ticket-a": "closed",
		"ticket-d": "closed",
		"ticket-unknown": "unknown",
	});
	expect(answers(restored(manager, fold.entries, fold))).toEqual(fromJournal);
});

it("keeps only open custody of a session that closed many deliveries", async () => {
	const manager = SessionManager.inMemory();
	const own = manager.getSessionId();
	for (let index = 0; index < 500; index++) {
		manager.appendCustomEntry("work-custody", custody(own, String(index), "queued"));
		manager.appendCustomEntry("work-custody", custody(own, String(index), "settled"));
	}
	manager.appendCustomEntry("work-custody", custody(own, "live", "queued"));
	const fold = await foldOf(manager);
	expect(
		fold.entries.map((entry) => (entry.type === "custom" ? Reflect.get(Object(entry.data), "id") : undefined)),
	).toEqual(["custody-live"]);
	expect(fold.closedTickets(own).has("ticket-499")).toBe(true);
});
