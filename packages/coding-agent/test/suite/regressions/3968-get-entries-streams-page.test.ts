import { describe, expect, it } from "vitest";
import type { AgentSession } from "../../../src/core/agent-session.ts";
import type { SessionEntry } from "../../../src/core/session-manager.ts";
import { answerGetEntries } from "../../../src/modes/rpc/get-entries-command.ts";
import { DEFAULT_ENTRY_PAGE_BYTES, TailEntryPageWindow } from "../../../src/modes/rpc/get-entries-page.ts";

// senpi#3968: get_entries walks the history once through `entries()` and holds only the requested page, never the
// whole history. Guards the bounded-memory contract of the RPC history read.

const ENTRY_COUNT = 1000;

function entry(index: number): SessionEntry {
	return {
		type: "custom",
		customType: "probe",
		id: `e${index}`,
		parentId: index === 0 ? null : `e${index - 1}`,
		timestamp: new Date(0).toISOString(),
		data: { index },
	};
}

/** A session whose history only streams: each entry is built when pulled, and a whole-history read fails the test. */
function streamingSession() {
	const walk = { pulled: 0, closed: false };
	const sessionManager = {
		entries(): AsyncIterableIterator<SessionEntry> {
			let next = 0;
			const iterator: AsyncIterableIterator<SessionEntry> = {
				next: async () => {
					if (next >= ENTRY_COUNT) return { done: true, value: undefined };
					walk.pulled++;
					return { done: false, value: entry(next++) };
				},
				return: async () => {
					walk.closed = true;
					return { done: true, value: undefined };
				},
				[Symbol.asyncIterator]: () => iterator,
			};
			return iterator;
		},
		getEntries: () => {
			throw new Error("get_entries read the whole history");
		},
		getLeafId: () => `e${ENTRY_COUNT - 1}`,
	};
	const session = { sessionManager, releaseFullHistoryView: () => {} } as unknown as AgentSession;
	return { session, walk };
}

describe("senpi#3968 get_entries streams the requested page", () => {
	it("reads a forward page and stops one entry past it", async () => {
		const { session, walk } = streamingSession();

		const answer = await answerGetEntries(session, { type: "get_entries", limit: 3 });

		expect(answer).toMatchObject({ success: true, data: { hasMore: true, nextSince: "e2" } });
		expect(walk).toEqual({ pulled: 4, closed: true });
	});

	it("starts a page after since without keeping the entries before it", async () => {
		const { session, walk } = streamingSession();

		const answer = await answerGetEntries(session, { type: "get_entries", since: "e500", limit: 2 });

		expect(answer).toMatchObject({ success: true, data: { entries: [{ id: "e501" }, { id: "e502" }] } });
		expect(walk).toEqual({ pulled: 504, closed: true });
	});

	it("never holds more than the tail page while the history streams past", () => {
		const tail = 5;
		const page = new TailEntryPageWindow((value: SessionEntry) => value, {
			tail,
			maxBytes: DEFAULT_ENTRY_PAGE_BYTES,
		});
		let largest = 0;
		for (let index = 0; index < ENTRY_COUNT; index++) {
			page.add(entry(index));
			largest = Math.max(largest, page.result().entries.length);
		}

		expect(largest).toBe(tail);
		expect(page.result()).toMatchObject({ hasMore: true, nextBefore: `e${ENTRY_COUNT - tail}` });
	});
});
