/**
 * The links a `--hand` serves its authenticated devices on (senpi#5924). The hand serves ONE device at a time: the
 * remote executor, the loop hooks and the wake link of that device run over its reliable transport. A carrier of
 * another device moves the hand: the old device's connection is dropped and its running calls are aborted, but its
 * transport is KEPT (parked) with its per-lane sequence state, because the brain keeps its end across connections. When
 * that device comes back on the same brain transport (the same link id in its proof), the hand serves it again on the
 * parked transport, so the frames line up and the new owner's floor refuses the old epoch at once; a new link id is a
 * new brain transport, served on a fresh one from sequence 1.
 */
import {
	createHandWakeLink,
	createReliableTransport,
	createRemoteExecutor,
	HAND_WAKE_LANE,
	type HandEpochFence,
	type HandWakeLink,
	type RemoteExecutor,
	serveLoopHooks,
	type Transport,
	type TransportSide,
	type WakeOutbox,
} from "@earendil-works/pi-agent-core";
import type { createLooplessHand } from "../rpc/remote-executor-scope.ts";
import type { HandCarrierIdentity, HandDevice } from "./hand-device-auth.ts";
import type { CarrierBinding, CarrierSide } from "./socket-carrier.ts";

type FrameHandler = Parameters<Transport["onFrame"]>[0];
type CarrierConnection = Parameters<TransportSide["attached"]>[0];

/** The lane the loop hooks of a hand's scopes travel on; every other lane is the remote executor's. */
const HAND_LOOP_HOOK_LANE = "loop-hooks";

export interface HandDeviceLinkParts {
	readonly fence: HandEpochFence;
	readonly outbox: WakeOutbox;
	readonly hand: ReturnType<typeof createLooplessHand>;
	readonly report: (message: string) => void;
}

export interface ServingDevice {
	readonly device: HandDevice;
	readonly wakeLink: HandWakeLink;
}

export interface HandDeviceLinks {
	readonly serving: () => ServingDevice | undefined;
	readonly bind: CarrierBinding;
	close(step: (name: string, run: () => unknown) => Promise<void>): Promise<void>;
}

interface HeldTransport {
	readonly device: HandDevice;
	readonly link: string;
	readonly transport: TransportSide;
	readonly carrier: CarrierSide;
	readonly drop: () => void;
}

interface Served extends ServingDevice {
	readonly held: HeldTransport;
	readonly executor: RemoteExecutor;
	readonly loopHooks: { close(): unknown };
}

function holdTransport({ device, link }: HandCarrierIdentity, report: (message: string) => void): HeldTransport {
	const transport = createReliableTransport({
		clock: {
			now: () => Date.now(),
			setTimer: (callback, ms) => {
				const timer = setTimeout(callback, ms);
				return () => clearTimeout(timer);
			},
		},
		onHandlerError: (error) => report(`frame handler failed: ${String(error)}`),
	});
	let connection: CarrierConnection | undefined;
	const carrier: CarrierSide = {
		attached: (next) => {
			connection = next;
			transport.attached(next);
		},
		message: (message) => transport.message(message),
		writable: () => transport.writable(),
		detached: () => {
			connection = undefined;
			transport.detached();
		},
	};
	return { device, link, transport, carrier, drop: () => connection?.close() };
}

/**
 * One transport seen as several: frames on each named lane go to that lane's view, every other frame to `rest`. A
 * view's `close` only stops its own frames; the transport outlives the services served on it.
 */
function splitLanes<Lane extends string>(
	transport: Transport,
	lanes: readonly Lane[],
): { readonly lane: (name: Lane) => Transport; readonly rest: Transport } {
	const handlers = new Map<string, FrameHandler>();
	const named = new Set<string>(lanes);
	const REST = "";
	transport.onFrame((frame) => handlers.get(named.has(frame.lane) ? frame.lane : REST)?.(frame));
	const view = (key: string): Transport => ({
		send: (to, payload) => transport.send(to, payload),
		onFrame: (handler) => void handlers.set(key, handler),
		inFlight: (to) => transport.inFlight(to),
		close: () => void handlers.delete(key),
	});
	return { lane: view, rest: view(REST) };
}

function serve(held: HeldTransport, parts: HandDeviceLinkParts): Served {
	const { fence, outbox, hand, report } = parts;
	const lanes = splitLanes(held.transport, [HAND_LOOP_HOOK_LANE, HAND_WAKE_LANE]);
	const wakeLink = createHandWakeLink({
		transport: lanes.lane(HAND_WAKE_LANE),
		outbox,
		onFault: (error) => report(`wake fault: ${String(error)}`),
	});
	const executor = createRemoteExecutor({
		authority: { kind: "device", device: held.device },
		fence,
		fileChannel: true,
		transport: lanes.rest,
		openScope: hand.openScope,
		onFault: (error) => report(`call fault: ${String(error)}`),
	});
	const loopHooks = serveLoopHooks({
		transport: lanes.lane(HAND_LOOP_HOOK_LANE),
		lane: HAND_LOOP_HOOK_LANE,
		run: hand.loopHooks,
		onFault: (error) => report(`loop hook fault: ${String(error)}`),
	});
	return { device: held.device, wakeLink, held, executor, loopHooks };
}

/** Stops a served device: its frames first, then its running calls are aborted and its scopes disposed. */
async function stopServing(served: Served, step: (name: string, run: () => unknown) => Promise<void>): Promise<void> {
	await step("loop hooks", () => served.loopHooks.close());
	await step("wake link", () => served.wakeLink.close());
	await step("executor", () => served.executor.close());
}

export function createHandDeviceLinks(parts: HandDeviceLinkParts): HandDeviceLinks {
	const { report } = parts;
	const held = new Map<HandDevice, HeldTransport>();
	let current: Served | undefined;
	const reportStep = async (name: string, run: () => unknown): Promise<void> => {
		try {
			await run();
		} catch (error) {
			report(`${name} failed while ending a device link: ${String(error)}`);
		}
	};
	const retire = (served: Served | undefined, transport: TransportSide | undefined): void => {
		void (async () => {
			if (served !== undefined) await stopServing(served, reportStep);
			transport?.close();
		})();
	};

	const bind = (identity: HandCarrierIdentity): CarrierSide => {
		let entry = held.get(identity.device);
		if (entry !== undefined && entry.link !== identity.link) {
			// The device's brain started a new transport: the one held for it can never be resumed.
			const ended = current?.held === entry ? current : undefined;
			if (ended !== undefined) current = undefined;
			held.delete(identity.device);
			retire(ended, entry.transport);
			entry = undefined;
		}
		if (entry === undefined) {
			entry = holdTransport(identity, report);
			held.set(identity.device, entry);
		}
		if (current?.held === entry) return entry.carrier;
		const previous = current;
		current = serve(entry, parts);
		if (previous !== undefined) {
			report(`device ${identity.device} replaced device ${previous.device}`);
			previous.held.drop();
			retire(previous, undefined);
		}
		return entry.carrier;
	};

	return {
		serving: () => current,
		bind,
		async close(step) {
			const last = current;
			current = undefined;
			if (last !== undefined) await stopServing(last, step);
			for (const entry of held.values()) await step("transport", () => entry.transport.close());
			held.clear();
		},
	};
}
