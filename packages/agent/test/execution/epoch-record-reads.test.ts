// senpi#6040 and the security read of senpi#6030: follow-ups to the hand's owner-record reads (senpi#5860). A failed
// read is retried with backoff and then answers the floor instead of leaving the session's gate waiting for a resend; an
// attempt is bounded in time and a synchronous throw is a failed attempt; a sender never holds more than one read in
// flight; a read that found no record for a scope the hand knows no owner of is not kept, and a kept read naming a bare
// principal survives a copy that names an epoch.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ScopeOwner } from "../../src/index.ts";
import { createAdmissionLine } from "../../src/durable/store-admission.ts";
import { createMemoryStoreMedium, openMemoryStore } from "../../src/durable/store-memory.ts";
import {
	createHandEpochFence,
	HAND_SELF_SENDER,
	OWNER_RECORD_READ_ATTEMPTS,
	OWNER_RECORD_READ_BACKOFF_MS,
	OWNER_RECORD_READ_TIMEOUT_MS,
	OwnerRecordReadError,
} from "../../src/execution/remote-epoch.ts";
import { createEpochGate } from "../../src/execution/remote-epoch-gate.ts";
import { createRemoteExecutor } from "../../src/execution/remote-executor.ts";
import { fakeHandLink } from "./fake-hand-link.ts";

const refused = { kind: "refused", reason: "peer_unauthorized" } as const;

/** A `refreshOwner` whose `n`th call (from 1) answers `attempt(n)`; `called(count)` settles once it was called that often. */
function countedReads(attempt: (call: number, signal: AbortSignal) => Promise<ScopeOwner | undefined>) {
	let calls = 0;
	const waiters: { readonly count: number; readonly resolve: () => void }[] = [];
	const refreshOwner = (_scope: string, signal: AbortSignal): Promise<ScopeOwner | undefined> => {
		calls += 1;
		for (const waiter of waiters) if (calls >= waiter.count) waiter.resolve();
		return attempt(calls, signal);
	};
	const called = (count: number): Promise<void> => {
		const { promise, resolve } = Promise.withResolvers<void>();
		waiters.push({ count, resolve });
		if (calls >= count) resolve();
		return promise;
	};
	return { refreshOwner, called, calls: () => calls };
}

/** The wait before attempt `attempt` (from 2). */
const backoffBefore = (attempt: number): number => OWNER_RECORD_READ_BACKOFF_MS * 2 ** (attempt - 2);

afterEach(() => {
	vi.useRealTimers();
});

describe("owner-record read retries (senpi#6030 security reads D1, N1, N3, R1)", () => {
	it("a read that fails, then throws synchronously, then answers is retried with backoff and the owner is acked", async () => {
		vi.useFakeTimers();
		const reads = countedReads((call) => {
			if (call === 1) return Promise.reject(new Error("record store busy"));
			if (call === 2) throw new Error("record client not connected");
			return Promise.resolve({ principal: "b", epoch: 2 });
		});
		const fence = createHandEpochFence({
			ownerOf: () => ({ principal: "a", epoch: 1 }),
			refreshOwner: reads.refreshOwner,
		});
		const byB = fence.raise("s", 2, "b");
		await reads.called(1);
		await vi.advanceTimersByTimeAsync(backoffBefore(2));
		await reads.called(2);
		await vi.advanceTimersByTimeAsync(backoffBefore(3));

		expect(await byB).toEqual({ kind: "acked", floor: 2 });
		expect(reads.calls()).toBe(3);
	});

	it("an attempt that never settles is aborted and fails at the timeout, and the next attempt decides (R1)", async () => {
		vi.useFakeTimers();
		const signals: AbortSignal[] = [];
		const reads = countedReads((call, signal) => {
			signals.push(signal);
			return call === 1 ? new Promise<never>(() => {}) : Promise.resolve({ principal: "b", epoch: 2 });
		});
		const fence = createHandEpochFence({
			ownerOf: () => ({ principal: "a", epoch: 1 }),
			refreshOwner: reads.refreshOwner,
		});
		const byB = fence.raise("s", 2, "b");
		await reads.called(1);
		await vi.advanceTimersByTimeAsync(OWNER_RECORD_READ_TIMEOUT_MS - 1);
		expect([reads.calls(), signals[0]?.aborted]).toEqual([1, false]);
		await vi.advanceTimersByTimeAsync(1);
		expect(signals[0]?.aborted).toBe(true);
		await vi.advanceTimersByTimeAsync(backoffBefore(2));

		expect(await byB).toEqual({ kind: "acked", floor: 2 });
		expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
	});

	it("only after every attempt fails is the raise refused with an OwnerRecordReadError", async () => {
		vi.useFakeTimers();
		const last = new Error("record store down");
		const reads = countedReads((call) => {
			if (call < OWNER_RECORD_READ_ATTEMPTS) throw new Error(`attempt ${call}`);
			return Promise.reject(last);
		});
		const fence = createHandEpochFence({
			ownerOf: () => ({ principal: "a", epoch: 1 }),
			refreshOwner: reads.refreshOwner,
		});
		const byB = fence.raise("s", 2, "b").catch((error: unknown) => error);
		for (let attempt = 2; attempt <= OWNER_RECORD_READ_ATTEMPTS; attempt++) {
			await reads.called(attempt - 1);
			await vi.advanceTimersByTimeAsync(backoffBefore(attempt));
		}

		expect(await byB).toBeInstanceOf(OwnerRecordReadError);
		expect(await byB).toHaveProperty("cause", last);
		expect(reads.calls()).toBe(OWNER_RECORD_READ_ATTEMPTS);
	});
});

describe("owner-record reads (senpi#6040)", () => {
	it("a read that fails every attempt, even by throwing synchronously, refuses the floor, so the gate settles without a resend", async () => {
		vi.useFakeTimers();
		const unreachable = new Error("record store unreachable");
		const reads = countedReads(() => {
			throw unreachable;
		});
		const faults: unknown[] = [];
		const link = fakeHandLink();
		const executor = createRemoteExecutor({
			authority: { kind: "self" },
			transport: link.transport,
			fence: createHandEpochFence({
				ownerOf: () => ({ principal: HAND_SELF_SENDER, epoch: 1 }),
				refreshOwner: reads.refreshOwner,
			}),
			openScope: async () => {
				throw new Error("no call runs in this test");
			},
			onFault: (error) => faults.push(error),
		});
		await executor.ready;
		const gate = createEpochGate(
			() => 2,
			async (lane, floor) => {
				await link.deliver(floor, lane);
				const answer = link.sent.at(-1);
				if (answer?.kind !== "floor_ack" && answer?.kind !== "floor_refused")
					throw new Error(`the hand answered no floor (last frame: ${answer?.kind})`);
				gate.answer(lane, answer);
			},
		);

		const verdict = gate.open("s");
		for (let attempt = 2; attempt <= OWNER_RECORD_READ_ATTEMPTS; attempt++) {
			await reads.called(attempt - 1);
			await vi.advanceTimersByTimeAsync(backoffBefore(attempt));
		}

		expect(await verdict).toEqual(refused);
		expect(reads.calls()).toBe(OWNER_RECORD_READ_ATTEMPTS);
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

	it("a read naming a bare principal is kept while the copy names an epoch (senpi#6030 security read N2)", async () => {
		const store = openMemoryStore(createMemoryStoreMedium());
		await store.claim(0, 1);
		const line = createAdmissionLine();
		let joins = 0;
		const joinedB = Promise.withResolvers<void>();
		const joinedX = Promise.withResolvers<void>();
		const fence = createHandEpochFence({
			ownerOf: () => ({ principal: "a", epoch: 1 }),
			refreshOwner: async () => "b",
			durable: {
				store,
				epoch: 1,
				admission: {
					admit(mutation) {
						joins += 1;
						if (joins === 2) joinedB.resolve();
						if (joins === 3) joinedX.resolve();
						return line.admit(mutation);
					},
				},
			},
		});
		expect(await fence.raise("s", 1, "a")).toEqual({ kind: "acked", floor: 1 });
		const step = Promise.withResolvers<void>();
		const held = line.admit(() => step.promise);
		const byB = fence.raise("s", 2, "b");
		await joinedB.promise;
		const byX = fence.raise("s", 1, "x");
		await joinedX.promise;
		step.resolve();
		await held;

		expect(await byB).toEqual({ kind: "acked", floor: 2 });
		expect(await byX).toEqual(refused);
	});

	it("a copy naming another principal at the read's epoch does not replace the read (senpi#6030 security read R2)", async () => {
		let copy: ScopeOwner = { principal: "a", epoch: 1 };
		const reads = countedReads(async () => ({ principal: "b", epoch: 3 }));
		const fence = createHandEpochFence({ ownerOf: () => copy, refreshOwner: reads.refreshOwner });
		expect(await fence.raise("s", 3, "x")).toEqual(refused);
		copy = { principal: "c", epoch: 3 };

		expect(await fence.raise("s", 3, "c")).toEqual(refused);
		expect(reads.calls()).toBe(2);
		expect(await fence.raise("s", 3, "b")).toEqual({ kind: "acked", floor: 3 });
	});
});
