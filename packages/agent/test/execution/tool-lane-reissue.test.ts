// senpi#6034: the tool lanes' twin of senpi#5916's hook-lane re-issue. An invoke the reliable transport re-delivers from
// its stored bytes after a same-instance reclaim carries the OLD epoch. The hand's refusal echoes that epoch and the
// floor; a brain that owns the scope at a newer epoch re-issues the same execution id there, once per epoch, and the
// hand never records the refusal.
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
	type RemoteInvoke,
} from "../../src/execution/remote-protocol.ts";
import { createRemoteToolHost } from "../../src/execution/remote-tool-host.ts";
import type { ToolHostCall, ToolHostResult } from "../../src/execution/tool-host.ts";
import type { FrameHandler, Transport, TransportFrame } from "../../src/transport/transport.ts";

const SCOPE = { id: "s", root: "/work/s" };
const batch = (id: string): ToolHostCall => ({
	scope: SCOPE,
	calls: [{ type: "toolCall", id, name: "probe", arguments: {} }],
	mode: "parallel",
	turn: "1:resp-1",
});
const texts = (result: ToolHostResult) =>
	result.messages.flatMap((message) => message.content.map((part) => (part.type === "text" ? part.text : "")));

/** The brain's and the hand's ends of one link. Invokes to the hand can be held, as frames left in the send window. */
function wire() {
	const toHand: TransportFrame[] = [];
	const toBrain: TransportFrame[] = [];
	const brainSent: RemoteHandMessage[] = [];
	const handSent: RemoteHandMessage[] = [];
	const held: TransportFrame[] = [];
	const handlers: { brain?: FrameHandler; hand?: FrameHandler } = {};
	let holding = false;
	const end = (self: "brain" | "hand", queue: TransportFrame[], log: RemoteHandMessage[]): Transport => ({
		send: async (lane, payload) => {
			log.push(decodeRemoteMessage(payload));
			queue.push({ lane, payload });
		},
		onFrame: (handler) => {
			handlers[self] = handler;
		},
		inFlight: () => 0,
		close: () => {},
	});
	const pump = async (): Promise<void> => {
		for (let turn = 0; turn < 512; turn++) {
			const fromHand = toBrain.shift();
			if (fromHand !== undefined) await handlers.brain?.(fromHand);
			const fromBrain = toHand.shift();
			if (fromBrain !== undefined) {
				if (holding && decodeRemoteMessage(fromBrain.payload).kind === "invoke") held.push(fromBrain);
				else await handlers.hand?.(fromBrain);
			}
			await Promise.resolve();
		}
	};
	return {
		brain: end("brain", toHand, brainSent),
		hand: end("hand", toBrain, handSent),
		brainSent,
		handSent,
		pump,
		hold: () => {
			holding = true;
		},
		/** The held invokes reach the hand now, as the transport's re-delivery from stored bytes. */
		redeliver: async (): Promise<void> => {
			holding = false;
			for (const frame of held.splice(0)) await handlers.hand?.(frame);
		},
	};
}

function captured<T>(promise: Promise<T>) {
	const state: { value?: T; error?: unknown } = {};
	promise.then(
		(value) => {
			state.value = value;
		},
		(error: unknown) => {
			state.error = error;
		},
	);
	return state;
}

async function brainAndHand() {
	const epoch = { current: 1 };
	const w = wire();
	const store = openMemoryStore(createMemoryStoreMedium());
	await store.claim(0, 1);
	const admission = createAdmissionLine();
	const ledger = createExecutionLedger({ store, epoch: 1, admission });
	const fence = createHandEpochFence({ ownerOf: () => HAND_SELF_SENDER, durable: { store, epoch: 1, admission } });
	const runs: string[] = [];
	const executor = createRemoteExecutor({
		authority: { kind: "self" },
		transport: w.hand,
		fence,
		ledger: createHandLedger({
			ledger,
			executor: "hand",
			issuer: "session",
			workspace: "workspace",
			now: () => 1_000,
			leaseMs: 3_600_000,
		}),
		openScope: async () => ({
			run: async (call) => {
				runs.push(call.toolCallId);
				return { content: [{ type: "text", text: `ran:${call.toolCallId}` }], details: {} };
			},
			isSequential: () => false,
			dispose: async () => {},
		}),
		onFault: (error) => {
			throw error;
		},
	});
	const host = createRemoteToolHost({ transport: w.brain, placement: "cross-machine", epoch: () => epoch.current });
	await executor.ready;
	await w.pump();
	/** A same-instance reclaim: the brain's epoch rises and it raises the hand's floor to it. */
	const reclaim = async (): Promise<unknown> => {
		epoch.current += 1;
		const opened = host.openScope(SCOPE.id);
		await w.pump();
		return opened;
	};
	const invokeEpochs = () =>
		w.brainSent.filter((message): message is RemoteInvoke => message.kind === "invoke").map((m) => m.epoch);
	const rows = async () =>
		(await ledger.scan()).map(({ progress }) =>
			progress.state === "settled" ? progress.outcome.reason : progress.state,
		);
	return { w, host, runs, reclaim, invokeEpochs, rows };
}

describe("a tool invoke re-delivered at an older epoch after a reclaim (senpi#6034)", () => {
	it("raise first: refused with the echo, re-issued at E+1 under the same execution id, and the tool runs once", async () => {
		const { w, host, runs, reclaim, invokeEpochs, rows } = await brainAndHand();
		w.hold();
		const state = captured(host.execute(batch("c1"), { emit: () => {} }));
		await w.pump();
		expect(await reclaim()).toEqual({ kind: "open" });
		await w.redeliver();
		await w.pump();

		const refusals = w.handSent.filter((message) => message.kind === "refused");
		const invokes = w.brainSent.filter((message): message is RemoteInvoke => message.kind === "invoke");
		expect({
			runs,
			epochs: invokeEpochs(),
			sameId: new Set(invokes.map((invoke) => invoke.executionId)).size,
			refusals: refusals.map((refusal) => ({ ...refusal, executionId: "-" })),
			texts: state.value === undefined ? state : texts(state.value),
			rows: await rows(),
		}).toEqual({
			runs: ["c1"],
			epochs: [1, 2],
			sameId: 1,
			refusals: [{ kind: "refused", executionId: "-", reason: "epoch_fenced", epoch: 1, floor: 2 }],
			texts: ["ran:c1"],
			rows: ["acked"],
		});
	});

	it("invoke first: the re-delivered invoke lands while the floor is still E, runs once, and is never re-issued", async () => {
		const { w, host, runs, reclaim, invokeEpochs, rows } = await brainAndHand();
		w.hold();
		const state = captured(host.execute(batch("c1"), { emit: () => {} }));
		await w.pump();
		await w.redeliver();
		expect(await reclaim()).toEqual({ kind: "open" });
		await w.pump();

		expect({
			runs,
			epochs: invokeEpochs(),
			refusals: w.handSent.filter((message) => message.kind === "refused"),
			texts: state.value === undefined ? state : texts(state.value),
			rows: await rows(),
		}).toEqual({ runs: ["c1"], epochs: [1], refusals: [], texts: ["ran:c1"], rows: ["acked"] });
	});
});

describe("the brain's answer to an echoed refusal (senpi#6034)", () => {
	const fakeHand = () => {
		const epoch = { current: 1 };
		const sent: RemoteHandMessage[] = [];
		let handler: FrameHandler | undefined;
		const transport: Transport = {
			send: async (_lane, payload) => void sent.push(decodeRemoteMessage(payload)),
			onFrame: (next) => {
				handler = next;
			},
			inFlight: () => 0,
			close: () => {},
		};
		const settle = async () => {
			for (let turn = 0; turn < 32; turn++) await Promise.resolve();
		};
		const answer = async (message: RemoteHandMessage) => {
			await handler?.({ lane: SCOPE.id, payload: encodeRemoteMessage(message) });
			await settle();
		};
		const host = createRemoteToolHost({ transport, placement: "cross-machine", epoch: () => epoch.current });
		const invokes = () => sent.filter((message): message is RemoteInvoke => message.kind === "invoke");
		return { epoch, sent, answer, settle, host, invokes };
	};

	it("ignores a second stale echo at the same epoch: exactly one frame at E+1, and the call stays open", async () => {
		const { epoch, answer, settle, host, invokes } = fakeHand();
		const state = captured(host.execute(batch("c1"), { emit: () => {} }));
		await settle();
		await answer({ kind: "floor_ack", floor: 1 });
		const [first] = invokes();
		if (first === undefined) throw new Error("no invoke was sent");
		epoch.current = 2;
		const stale: RemoteHandMessage = {
			kind: "refused",
			executionId: first.executionId,
			reason: "epoch_fenced",
			epoch: 1,
			floor: 2,
		};
		await answer(stale);
		await answer({ kind: "floor_ack", floor: 2 });
		await answer(stale);

		expect({
			epochs: invokes().map((invoke) => invoke.epoch),
			ids: invokes().map((invoke) => invoke.executionId === first.executionId),
			state,
		}).toEqual({ epochs: [1, 2], ids: [true, true], state: {} });
	});

	it("ends the call on a refusal echoing the current epoch, and on one that echoes no epoch", async () => {
		for (const echo of [{ epoch: 1, floor: 2 }, {}]) {
			const { answer, settle, host, invokes } = fakeHand();
			const result = host.execute(batch("c1"), { emit: () => {} });
			await settle();
			await answer({ kind: "floor_ack", floor: 1 });
			const [first] = invokes();
			if (first === undefined) throw new Error("no invoke was sent");
			await answer({ kind: "refused", executionId: first.executionId, reason: "epoch_fenced", ...echo });
			expect([texts(await result), invokes().length]).toEqual([
				["The hand refused this tool call: epoch_fenced"],
				1,
			]);
		}
	});
});
