import { describe, expect, it } from "vitest";
import type { AgentSession } from "../../../src/core/agent-session.ts";
import type { SessionEntry } from "../../../src/core/session-manager.ts";
import { answerGetEntries } from "../../../src/modes/rpc/get-entries-command.ts";

// `get_entries` must report a `leafId` the client can trust against the entries it just read: the leaf as of the
// START of the read. The history snapshot is taken when the walk begins, so an entry appended while the page
// streams is in no page of this read; a `leafId` sampled after the walk would name that newer entry and point
// outside `data.entries`. A client walking leaf ancestry (rewind detection, branch summaries) would read the
// missing leaf as a rewind and discard live turns. The leaf is sampled before the walk, which single-threaded
// JavaScript makes atomic with the snapshot.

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

/** A session whose leaf moves once the walk starts: an append races the streamed page. */
function racingAppendSession() {
	const walk = { pulled: 0, closed: false };
	let appended = false;
	const sessionManager = {
		entries(): AsyncIterableIterator<SessionEntry> {
			let next = 0;
			const iterator: AsyncIterableIterator<SessionEntry> = {
				next: async () => {
					if (next >= ENTRY_COUNT) return { done: true, value: undefined };
					walk.pulled++;
					// One entry lands as soon as the stream begins; getLeafId would see it from here on.
					appended = true;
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
		getLeafId: () => (appended ? `e${ENTRY_COUNT}` : `e${ENTRY_COUNT - 1}`),
	};
	const session = { sessionManager, releaseFullHistoryView: () => {} } as unknown as AgentSession;
	return { session, walk };
}

describe("get_entries reports the leaf as of the start of the read", () => {
	it("keeps leafId inside the entries of an unpaged read", async () => {
		const { session } = racingAppendSession();

		const answer = await answerGetEntries(session, { type: "get_entries" });

		expect(answer).toMatchObject({ success: true, data: { leafId: `e${ENTRY_COUNT - 1}` } });
		const data = answer.command === "get_entries" && answer.success ? answer.data : undefined;
		const ids = data ? data.entries.map((entry) => entry.id) : [];
		expect(ids).toContain(`e${ENTRY_COUNT - 1}`);
		expect(ids).not.toContain(`e${ENTRY_COUNT}`);
	});

	it("keeps leafId inside the entries of a since window", async () => {
		const { session } = racingAppendSession();

		const answer = await answerGetEntries(session, { type: "get_entries", since: `e${ENTRY_COUNT - 3}` });

		expect(answer).toMatchObject({
			success: true,
			data: {
				leafId: `e${ENTRY_COUNT - 1}`,
				entries: [{ id: `e${ENTRY_COUNT - 2}` }, { id: `e${ENTRY_COUNT - 1}` }],
			},
		});
	});

	it("keeps leafId stable for a forward page whose window ends before the leaf", async () => {
		const { session, walk } = racingAppendSession();

		const answer = await answerGetEntries(session, { type: "get_entries", limit: 2 });

		expect(answer).toMatchObject({ success: true, data: { leafId: `e${ENTRY_COUNT - 1}` } });
		expect(walk).toEqual({ pulled: 3, closed: true });
	});

	it("keeps leafId stable for a tail page", async () => {
		const { session } = racingAppendSession();

		const answer = await answerGetEntries(session, { type: "get_entries", tail: 2 });

		expect(answer).toMatchObject({ success: true, data: { leafId: `e${ENTRY_COUNT - 1}` } });
		const data = answer.command === "get_entries" && answer.success ? answer.data : undefined;
		const ids = data ? data.entries.map((entry) => entry.id) : [];
		expect(ids).toEqual([`e${ENTRY_COUNT - 2}`, `e${ENTRY_COUNT - 1}`]);
	});
});
