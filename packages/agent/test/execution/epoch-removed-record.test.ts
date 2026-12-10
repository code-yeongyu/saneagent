// senpi#6040 (invariant I5 of #6030): once the embedder removes a scope's owner record, the owner the hand last read
// is no longer the owner; its raise is refused, as before record reads existed, until a fresh read names an owner again.
import { describe, expect, it } from "vitest";
import { type AdmissionLine, createAdmissionLine } from "../../src/durable/store-admission.ts";
import { createMemoryStoreMedium, openMemoryStore } from "../../src/durable/store-memory.ts";
import { createHandEpochFence, type ScopeOwner } from "../../src/execution/remote-epoch.ts";

/**
 * A durable fence whose reads answer `reads` in order. `hold` holds its admission line with one ledger step until the
 * returned release; `joined(count)` settles once `count` raises have joined the line (each after its record read).
 */
async function durableFence(ownerOf: () => ScopeOwner | undefined, reads: (ScopeOwner | undefined)[]) {
	const store = openMemoryStore(createMemoryStoreMedium());
	await store.claim(0, 1);
	const line = createAdmissionLine();
	let joins = 0;
	const waiters: { readonly count: number; readonly resolve: () => void }[] = [];
	const admission: AdmissionLine = {
		admit(mutation) {
			joins += 1;
			for (const waiter of waiters) if (joins >= waiter.count) waiter.resolve();
			return line.admit(mutation);
		},
	};
	const fence = createHandEpochFence({
		ownerOf,
		refreshOwner: async () => reads.shift(),
		durable: { store, epoch: 1, admission },
	});
	await fence.ready;
	const joined = (count: number): Promise<void> => {
		const { promise, resolve } = Promise.withResolvers<void>();
		waiters.push({ count, resolve });
		if (joins >= count) resolve();
		return promise;
	};
	const hold = (): (() => Promise<void>) => {
		const step = Promise.withResolvers<void>();
		const held = line.admit(() => step.promise);
		return async () => {
			step.resolve();
			await held;
		};
	};
	return { fence, joined, hold };
}

const refused = { kind: "refused", reason: "peer_unauthorized" } as const;

describe("a removed owner record (senpi#6040)", () => {
	it("refuses the last-read owner once the record is gone", async () => {
		let record: ScopeOwner | undefined = { principal: "b", epoch: 2 };
		let copy: ScopeOwner | undefined = { principal: "a", epoch: 1 };
		const fence = createHandEpochFence({ ownerOf: () => copy, refreshOwner: async () => record });
		expect(await fence.raise("s", 2, "b")).toEqual({ kind: "acked", floor: 2 });
		record = undefined;
		copy = undefined;

		expect(await fence.raise("s", 2, "b")).toEqual(refused);
		record = { principal: "a", epoch: 1 };
		copy = { principal: "a", epoch: 1 };
		expect(await fence.raise("s", 2, "b")).toEqual(refused);
	});

	it("a raise is decided on the newest record read at its turn, not its own older one", async () => {
		let copy: ScopeOwner | undefined = { principal: "a", epoch: 1 };
		const h = await durableFence(
			() => copy,
			[
				{ principal: "b", epoch: 3 },
				{ principal: "c", epoch: 4 },
			],
		);
		const release = h.hold();
		const byB = h.fence.raise("s", 3, "b");
		await h.joined(1);
		const byC = h.fence.raise("s", 4, "c");
		await h.joined(2);
		copy = undefined;
		await release();

		expect(await byB).toEqual(refused);
		expect(await byC).toEqual({ kind: "acked", floor: 4 });
	});

	it("a newer read finding the record removed refuses a raise that read it earlier", async () => {
		const h = await durableFence(() => ({ principal: "a", epoch: 1 }), [{ principal: "b", epoch: 3 }, undefined]);
		const release = h.hold();
		const byB = h.fence.raise("s", 3, "b");
		await h.joined(1);
		const byX = h.fence.raise("s", 5, "x");
		await h.joined(2);
		await release();

		expect(await byB).toEqual(refused);
		expect(await byX).toEqual(refused);
		expect(h.fence.admits("s", 3, "b")).toBe(true);
	});

	it("a read that found the record removed outranks a copy still naming its owner, until a fresh read names one", async () => {
		const reads: (ScopeOwner | undefined)[] = [undefined, undefined, { principal: "b", epoch: 2 }];
		const fence = createHandEpochFence({
			ownerOf: () => ({ principal: "b", epoch: 2 }),
			refreshOwner: async () => reads.shift(),
		});
		expect(await fence.raise("s", 3, "x")).toEqual(refused);

		expect(await fence.raise("s", 2, "b")).toEqual(refused);
		expect(await fence.raise("s", 2, "b")).toEqual({ kind: "acked", floor: 2 });
	});

	it("a copy missing for a moment is not a removal: an older copy coming back never outranks the last read", async () => {
		let copy: ScopeOwner | undefined = { principal: "a", epoch: 1 };
		const h = await durableFence(() => copy, [{ principal: "b", epoch: 3 }]);
		expect(await h.fence.raise("s", 3, "x")).toEqual(refused);
		const release = h.hold();
		const byB = h.fence.raise("s", 2, "b");
		await h.joined(2);
		copy = undefined;
		await release();
		expect(await byB).toEqual(refused);
		copy = { principal: "a", epoch: 2 };

		expect(await h.fence.raise("s", 2, "a")).toEqual(refused);
		expect(h.fence.admits("s", 2, "a")).toBe(true);
		expect(await h.fence.raise("s", 3, "b")).toEqual({ kind: "acked", floor: 3 });
		expect(h.fence.admits("s", 2, "a")).toBe(false);
	});
});
