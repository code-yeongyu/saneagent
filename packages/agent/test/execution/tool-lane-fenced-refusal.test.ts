// senpi#6034: a hand's epoch_fenced refusal on a tool lane echoes the refused invoke's epoch and the floor, so a brain
// that owns the scope at a newer epoch can tell a stale re-delivery from a real refusal; the refusal is never recorded.
import { describe, expect, it } from "vitest";
import { createAdmissionLine } from "../../src/durable/store-admission.ts";
import { createMemoryStoreMedium, openMemoryStore } from "../../src/durable/store-memory.ts";
import { createExecutionLedger } from "../../src/execution/ledger.ts";
import { createHandEpochFence, HAND_SELF_SENDER } from "../../src/execution/remote-epoch.ts";
import { createRemoteExecutor } from "../../src/execution/remote-executor.ts";
import { createHandLedger } from "../../src/execution/remote-hand-ledger.ts";
import {
	decodeRemoteMessage,
	encodeRemoteMessage,
	type RemoteHandMessage,
} from "../../src/execution/remote-protocol.ts";
import { fakeHandLink } from "./fake-hand-link.ts";

const SCOPE = { id: "s", root: "/work/s" };

describe("the hand's epoch_fenced refusal on a tool lane (senpi#6034)", () => {
	it("echoes the invoke's epoch and the floor, and records nothing", async () => {
		const store = openMemoryStore(createMemoryStoreMedium());
		await store.claim(0, 1);
		const admission = createAdmissionLine();
		const ledger = createExecutionLedger({ store, epoch: 1, admission });
		const fence = createHandEpochFence({ ownerOf: () => HAND_SELF_SENDER, durable: { store, epoch: 1, admission } });
		const link = fakeHandLink();
		const executor = createRemoteExecutor({
			authority: { kind: "self" },
			transport: link.transport,
			fence,
			ledger: createHandLedger({
				ledger,
				executor: "hand",
				issuer: "session",
				workspace: "workspace",
				now: () => 1_000,
				leaseMs: 3_600_000,
			}),
			openScope: async () => {
				throw new Error("a fenced invoke never opens its scope");
			},
			onFault: (error) => {
				throw error;
			},
		});
		await executor.ready;
		await link.deliver({ kind: "floor", epoch: 1 }, SCOPE.id);
		await link.deliver({ kind: "floor", epoch: 2 }, SCOPE.id);
		await link.deliver({
			kind: "invoke",
			epoch: 1,
			executionId: "e1",
			batchId: "b",
			index: 0,
			scope: SCOPE,
			toolCallId: "c1",
			name: "probe",
			arguments: {},
		});
		expect([link.sent.at(-1), await ledger.scan()]).toEqual([
			{ kind: "refused", executionId: "e1", reason: "epoch_fenced", epoch: 1, floor: 2 },
			[],
		]);
	});

	it("round-trips the echo on the wire and refuses a malformed floor", () => {
		const echoed: RemoteHandMessage = {
			kind: "refused",
			executionId: "e",
			reason: "epoch_fenced",
			epoch: 1,
			floor: 2,
		};
		expect(decodeRemoteMessage(encodeRemoteMessage(echoed))).toEqual(echoed);
		const bad = new TextEncoder().encode(
			JSON.stringify({ kind: "refused", executionId: "e", reason: "epoch_fenced", epoch: 1, floor: 0 }),
		);
		expect(() => decodeRemoteMessage(bad)).toThrow("malformed refusal");
	});
});
