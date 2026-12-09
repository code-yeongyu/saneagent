// The brain's tool host over a scripted hand (senpi#6034): every frame it sends is kept, and each answer is delivered
// with no timers, so a test decides the order of floors, acks and refusals exactly.
import {
	decodeRemoteMessage,
	encodeRemoteMessage,
	type RemoteHandMessage,
	type RemoteInvoke,
} from "../../src/execution/remote-protocol.ts";
import { createRemoteToolHost } from "../../src/execution/remote-tool-host.ts";
import type { ToolHostCall } from "../../src/execution/tool-host.ts";
import type { FrameHandler, Transport } from "../../src/transport/transport.ts";

export const SCOPE = { id: "s", root: "/work/s" };
export const batch = (id: string): ToolHostCall => ({
	scope: SCOPE,
	calls: [{ type: "toolCall", id, name: "probe", arguments: {} }],
	mode: "parallel",
	turn: "1:resp-1",
});

export function captured<T>(promise: Promise<T>) {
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

/** A sent message as `kind@epoch` (`kind` alone when unstamped). */
export const frame = (message: RemoteHandMessage): string =>
	`${message.kind}${"epoch" in message && message.epoch !== undefined ? `@${message.epoch}` : ""}`;

export const fakeHand = () => {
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
