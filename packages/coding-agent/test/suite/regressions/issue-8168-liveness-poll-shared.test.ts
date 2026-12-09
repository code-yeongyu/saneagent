import { mkdirSync, mkdtempSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withSharedListing } from "../../../src/core/extensions/builtin/session-liveness/child-tasks.ts";
import { connectSessionLiveness } from "../../../src/core/extensions/builtin/session-liveness/connect.ts";
import {
	createSessionLivenessWatcher,
	type SessionLivenessDependencies,
} from "../../../src/core/extensions/builtin/session-liveness/watcher.ts";
import type { ExtensionAPI, ExtensionContext } from "../../../src/core/extensions/types.ts";

// senpi#8168: a host holding ~200 restored idle sessions pegged a core because every session listed and parsed every
// child-task record on its own 4 s poll. One period must list a directory once for all sessions, an unchanged record
// is never parsed again, and the default poll is one timer for the whole process.

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
const roots: string[] = [];
/** Whole seconds, so putting a record's mtime back is exact (a Date carries no sub-millisecond part). */
const RECORD_TIME = 1_800_000_000;

afterEach(() => {
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function taskDirectory(records: number): { cwd: string; tasks: string } {
	const cwd = mkdtempSync(join(tmpdir(), "s8168-liveness-"));
	roots.push(cwd);
	const tasks = join(cwd, ".omo", "senpi-task", "tasks");
	mkdirSync(tasks, { recursive: true });
	for (let index = 0; index < records; index++) {
		const record = { status: index === 0 ? "running" : "completed", root_session_id: index === 0 ? "s0" : "other" };
		writeFileSync(join(tasks, `st_${index}.json`), JSON.stringify(record));
		utimesSync(join(tasks, `st_${index}.json`), RECORD_TIME, RECORD_TIME);
	}
	return { cwd, tasks };
}

async function subscribedSession(cwd: string, sessionId: string, deps: SessionLivenessDependencies) {
	const handlers = new Map<string, Handler[]>();
	const bus = new Map<string, Set<(data: unknown) => unknown>>();
	const pi = {
		on: (name: string, handler: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
		events: {
			on: (name: string, handler: (data: unknown) => unknown) => {
				const set = bus.get(name) ?? new Set();
				set.add(handler);
				bus.set(name, set);
				return () => set.delete(handler);
			},
			emit: (name: string, data: unknown) => {
				for (const handler of bus.get(name) ?? []) handler(data);
			},
		},
	} as unknown as ExtensionAPI;
	createSessionLivenessWatcher(pi, deps);
	const ctx = {
		cwd,
		isIdle: () => true,
		sessionManager: { getSessionId: () => sessionId },
	} as unknown as ExtensionContext;
	for (const handler of handlers.get("session_start") ?? []) await handler({ type: "session_start" }, ctx);
	const liveness = connectSessionLiveness(pi.events);
	const unsubscribe = liveness?.subscribe(() => {});
	return { liveness, unsubscribe };
}

/** Rewrites a record with invalid JSON of the same size and puts its mtime back: only a re-parse can notice. */
function corruptUnchanged(path: string): void {
	writeFileSync(path, "!".repeat(statSync(path).size));
	utimesSync(path, RECORD_TIME, RECORD_TIME);
}

describe("senpi#8168 shared child-task poll", () => {
	it("lists a directory once per poll period for every session and never parses an unchanged record again", async () => {
		const { cwd, tasks } = taskDirectory(50);
		const ticks: Array<() => void> = [];
		const debug = vi.fn<(message: string) => void>();
		const deps: SessionLivenessDependencies = {
			debug,
			schedulePoll: (tick) => {
				ticks.push(tick);
				return () => {};
			},
		};
		const sessions = [];
		for (let index = 0; index < 20; index++) sessions.push(await subscribedSession(cwd, `s${index}`, deps));
		const period = () => withSharedListing(() => ticks.forEach((tick) => tick()));
		expect(sessions[0]?.liveness?.state().childCount).toBe(1);

		corruptUnchanged(join(tasks, "st_0.json"));
		period();
		expect(debug).not.toHaveBeenCalled();
		expect(sessions[0]?.liveness?.state().childCount).toBe(1);

		renameSync(tasks, `${tasks}.moved`);
		writeFileSync(tasks, "not a directory");
		period();
		expect(debug.mock.calls.filter(([message]) => message === "Child-task directory unavailable")).toHaveLength(1);
	});

	it("parses a record again once it changes", async () => {
		const { cwd, tasks } = taskDirectory(3);
		const deps: SessionLivenessDependencies = { schedulePoll: () => () => {} };
		const first = await subscribedSession(cwd, "s1", deps);
		expect(first.liveness?.state().childCount).toBe(0);

		writeFileSync(join(tasks, "st_2.json"), JSON.stringify({ status: "running", parent_session_id: "s1" }));
		const second = await subscribedSession(cwd, "s1", deps);
		expect(second.liveness?.state().childCount).toBe(1);
	});

	it("runs one process timer for every subscribed session and clears it after the last one leaves", async () => {
		const { cwd } = taskDirectory(1);
		const setInterval = vi.spyOn(globalThis, "setInterval");
		const clearInterval = vi.spyOn(globalThis, "clearInterval");
		const sessions = [];
		for (let index = 0; index < 5; index++) sessions.push(await subscribedSession(cwd, `t${index}`, {}));
		expect(setInterval).toHaveBeenCalledTimes(1);
		for (const session of sessions) session.unsubscribe?.();
		expect(clearInterval).toHaveBeenCalledTimes(1);
	});
});
