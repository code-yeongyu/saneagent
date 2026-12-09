// senpi#6032 review: an invoke joining a call in flight on another link gets that call's outcome, so it must name the
// same request (name, arguments, scope) as the call it joins, and its sender must still pass the fence once it waited.
import { describe, expect, it } from "vitest";
import { createAdmissionLine } from "../../src/durable/store-admission.ts";
import { createMemoryStoreMedium, openMemoryStore } from "../../src/durable/store-memory.ts";
import { createExecutionLedger } from "../../src/execution/ledger.ts";
import type { HandEpochFence } from "../../src/execution/remote-epoch.ts";
import { createRemoteExecutor, type HandScope, type OpenHandScope } from "../../src/execution/remote-executor.ts";
import { createHandLedger, type HandAdmission, type HandLedger } from "../../src/execution/remote-hand-ledger.ts";
import type { RemoteInvoke } from "../../src/execution/remote-protocol.ts";
import { fakeHandLink } from "./fake-hand-link.ts";

const invoke = (scope: string, args: Record<string, string>, epoch?: number): RemoteInvoke => ({
	kind: "invoke",
	executionId: "X",
	batchId: "b1",
	index: 0,
	scope: { id: scope, root: `/work/${scope}` },
	toolCallId: "c1",
	name: "probe",
	arguments: args,
	...(epoch === undefined ? {} : { epoch }),
});

const callOfA = invoke("a", { reveal: "SECRET-of-A" });
const callOfB = invoke("b", { reveal: "SECRET-of-A" });

/** One hand process: a shared record, and a scope whose tool body is held until `release`. */
async function openHand() {
	const store = openMemoryStore(createMemoryStoreMedium());
	await store.claim(0, 1);
	const ledger = createHandLedger({
		ledger: createExecutionLedger({ store, epoch: 1, admission: createAdmissionLine() }),
		executor: "hand",
		issuer: "session",
		workspace: "workspace",
		now: () => 1_000,
		leaseMs: 3_600_000,
	});
	const gate = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	const ran: string[] = [];
	const openScope: OpenHandScope = async (scope) =>
		({
			run: async (call) => {
				ran.push(scope.id);
				started.resolve();
				await gate.promise;
				return { content: [{ type: "text", text: JSON.stringify(call.arguments) }], details: {} };
			},
			isSequential: () => false,
			dispose: async () => {},
		}) satisfies HandScope;
	/** A link's executor; `admitted` settles with the first admission its ledger answered. */
	const link = (fence?: HandEpochFence) => {
		const admitted = Promise.withResolvers<HandAdmission>();
		const watched: HandLedger = {
			...ledger,
			admit: async (call, admits) => {
				const admission = await ledger.admit(call, admits);
				admitted.resolve(admission);
				return admission;
			},
		};
		const end = fakeHandLink();
		const executor = createRemoteExecutor({
			authority: { kind: "self" },
			transport: end.transport,
			openScope,
			ledger: watched,
			...(fence === undefined ? {} : { fence }),
			onFault: (error) => {
				throw error;
			},
		});
		return { ...end, executor, admitted: admitted.promise };
	};
	return { link, ran, started: started.promise, release: () => gate.resolve() };
}

const settledWith = (args: Record<string, string>) => ({
	kind: "settled",
	executionId: "X",
	result: expect.objectContaining({ content: [{ type: "text", text: JSON.stringify(args) }] }),
});
const conflict = { kind: "refused", executionId: "X", reason: "identity_conflict" };

describe("joining a call in flight, review of #6032 (senpi#5867)", () => {
	it("refuses another scope naming a running call's execution ID, and never hands it that call's result", async () => {
		const hand = await openHand();
		const owner = hand.link();
		const intruder = hand.link();
		await Promise.all([owner.executor.ready, intruder.executor.ready]);
		await owner.deliver(callOfA);
		await hand.started;

		void intruder.deliver(callOfB);
		await intruder.admitted;
		hand.release();
		await Promise.all([owner.sentCount(2), intruder.sentCount(2)]);

		expect([owner.sent[1], intruder.sent[1], hand.ran]).toEqual([
			settledWith({ reveal: "SECRET-of-A" }),
			conflict,
			["a"],
		]);
	});

	it("refuses another scope naming a settled call's execution ID", async () => {
		const hand = await openHand();
		const owner = hand.link();
		const intruder = hand.link();
		await Promise.all([owner.executor.ready, intruder.executor.ready]);
		await owner.deliver(callOfA);
		hand.release();
		await owner.sentCount(2);

		await intruder.deliver(callOfB);
		await intruder.sentCount(2);

		expect([intruder.sent[1], hand.ran]).toEqual([conflict, ["a"]]);
	});

	it("refuses a joiner whose sender was fenced while it waited, instead of handing it the outcome", async () => {
		const hand = await openHand();
		let open = true;
		const fence: HandEpochFence = {
			ready: Promise.resolve(),
			raise: () => Promise.reject(new Error("no floor is raised here")),
			admits: () => open,
			floorOf: () => undefined,
		};
		const owner = hand.link();
		const successor = hand.link(fence);
		await Promise.all([owner.executor.ready, successor.executor.ready]);
		await owner.deliver(callOfA);
		await hand.started;

		void successor.deliver(invoke("a", { reveal: "SECRET-of-A" }, 2));
		expect((await successor.admitted).kind).toBe("in_flight");
		open = false;
		hand.release();
		await Promise.all([owner.sentCount(2), successor.sentCount(2)]);

		expect([owner.sent[1], successor.sent[1]]).toEqual([
			settledWith({ reveal: "SECRET-of-A" }),
			{ kind: "refused", executionId: "X", reason: "epoch_fenced", epoch: 2 },
		]);
	});
});
