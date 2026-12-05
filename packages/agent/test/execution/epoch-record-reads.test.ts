// senpi#6040: follow-ups to the hand's owner-record reads (senpi#5860). A failed read answers the floor instead of
// leaving the session's gate waiting for a resend, a sender never holds more than one read in flight, and a read that
// found no record for a scope the hand knows no owner of is not kept.
import { describe, expect, it } from "vitest";
import type { ScopeOwner } from "../../src/index.ts";
import { createHandEpochFence, HAND_SELF_SENDER } from "../../src/execution/remote-epoch.ts";
import { createEpochGate } from "../../src/execution/remote-epoch-gate.ts";
import { createRemoteExecutor } from "../../src/execution/remote-executor.ts";
import { fakeHandLink } from "./fake-hand-link.ts";

const refused = { kind: "refused", reason: "peer_unauthorized" } as const;

describe("owner-record reads (senpi#6040)", () => {
	it("a failed read refuses the floor, so the session's gate settles without a resend", async () => {
		const unreachable = new Error("record store unreachable");
		const faults: unknown[] = [];
		const link = fakeHandLink();
		const executor = createRemoteExecutor({
			authority: { kind: "self" },
			transport: link.transport,
			fence: createHandEpochFence({
				ownerOf: () => ({ principal: HAND_SELF_SENDER, epoch: 1 }),
				refreshOwner: async () => {
					throw unreachable;
				},
			}),
			openScope: async () => {
				throw new Error("no call runs in this test");
			},
			onFault: (error) => faults.push(error),
		});
		await executor.ready;
		const gate = createEpochGate(2, async (lane, floor) => {
			await link.deliver(floor, lane);
			const answer = link.sent.at(-1);
			if (answer?.kind !== "floor_ack" && answer?.kind !== "floor_refused")
				throw new Error(`the hand answered no floor (last frame: ${answer?.kind})`);
			gate.answer(lane, answer);
		});

		expect(await gate.open("s")).toBe("peer_unauthorized");
		expect(faults).toEqual([expect.objectContaining({ name: "OwnerRecordReadError", cause: unreachable })]);
		await executor.close();
	});

	it("a sender holds at most one read in flight, and another sender's read is not held behind it", async () => {
		const pending: { readonly scope: string; readonly reply: PromiseWithResolvers<ScopeOwner> }[] = [];
		const waiters: { readonly count: number; readonly resolve: () => void }[] = [];
		const started = (count: number): Promise<void> => {
			const { promise, resolve } = Promise.withResolvers<void>();
			waiters.push({ count, resolve });
			if (pending.length >= count) resolve();
			return promise;
		};
		const fence = createHandEpochFence({
			ownerOf: () => ({ principal: "a", epoch: 1 }),
			refreshOwner: (scope) => {
				const reply = Promise.withResolvers<ScopeOwner>();
				pending.push({ scope, reply });
				for (const waiter of waiters) if (pending.length >= waiter.count) waiter.resolve();
				return reply.promise;
			},
		});
		const byX = ["s1", "s2", "s3"].map((scope) => fence.raise(scope, 5, "x"));
		const byB = fence.raise("t", 2, "b");
		await started(2);
		expect(pending.map((read) => read.scope)).toEqual(["s1", "t"]);

		pending[1]?.reply.resolve({ principal: "b", epoch: 2 });
		expect(await byB).toEqual({ kind: "acked", floor: 2 });
		const a: ScopeOwner = { principal: "a", epoch: 1 };
		pending[0]?.reply.resolve(a);
		await started(3);
		pending[2]?.reply.resolve(a);
		await started(4);
		pending[3]?.reply.resolve(a);
		expect(await Promise.all(byX)).toEqual([refused, refused, refused]);
		expect(pending.map((read) => read.scope)).toEqual(["s1", "t", "s2", "s3"]);
	});

	it("a read that found no record for a scope with no copy is not kept: a record that appears later decides unread", async () => {
		let copy: ScopeOwner | undefined;
		let record: ScopeOwner | undefined;
		let reads = 0;
		const fence = createHandEpochFence({
			ownerOf: () => copy,
			refreshOwner: async () => {
				reads += 1;
				return record;
			},
		});
		expect(await fence.raise("ghost", 1, "x")).toEqual(refused);
		expect(reads).toBe(1);
		record = { principal: "c", epoch: 1 };
		copy = record;

		expect(await fence.raise("ghost", 1, "c")).toEqual({ kind: "acked", floor: 1 });
		expect(reads).toBe(1);
	});
});
