/**
 * The engine as a hand (`--hand`, senpi#5840): loopless runtimes per execution scope (`createLooplessHand`) serving the
 * remote executor, its device file channel and the scopes' loop hooks on one local endpoint, through the reference
 * transport over {@link serveSocketCarrier}. What a scope's work sends the loop after its call ended travels on the wake
 * lane from the hand's durable outbox (H3). It never runs a loop and opens no transcript; the process lives until it is
 * signalled.
 *
 * Every carrier first proves a device key (senpi#5924, `hand-device-auth.ts`), and the hand serves ONE authenticated
 * device at a time on its own link. The hand's single durable epoch fence keys every frame by that verified device,
 * never by anything a frame or the connection names; the scope owner it consults is the device the hand serves now.
 * A carrier of another device replaces the link (a move): the old link's calls are aborted and its frames can no
 * longer reach the hand, and the floors the new owner raises refuse the old device's epochs if it comes back.
 */
import { createServer } from "node:net";
import { posix, win32 } from "node:path";
import {
	createAdmissionLine,
	createHandEpochFence,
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
import type { InlineExtension } from "../../core/extensions/types.ts";
import type { CliRuntimeConfiguration } from "../../main.ts";
import { closeServer, prepareSocketPath } from "../rpc/host-lifecycle-proxy.ts";
import { listen } from "../rpc/host-socket-bind.ts";
import { createLooplessHand, type HandWakes } from "../rpc/remote-executor-scope.ts";
import { shieldSocketDuringClose, unlinkOwnedSocket } from "../rpc/socket-ownership.ts";
import { ensureSocketSecret, resolveSocketTransportAddress, socketSecretPath } from "../rpc/socket-transport.ts";
import { claimStateStore, openStateFileStore } from "../rpc/state-file-store.ts";
import type { HandDevice } from "./hand-device-auth.ts";
import { handWakesOver, openHandWakeOutbox } from "./hand-wakes.ts";
import { serveSocketCarrier } from "./socket-carrier.ts";

type FrameHandler = Parameters<Transport["onFrame"]>[0];

/** The lane the loop hooks of a hand's scopes travel on; every other lane is the remote executor's. */
const HAND_LOOP_HOOK_LANE = "loop-hooks";

export function handSocketPath(agentDir: string, platform: NodeJS.Platform = process.platform): string {
	return (platform === "win32" ? win32 : posix).join(agentDir, "rpc", "hand.sock");
}

/** The hand's durable wake outbox, beside its socket: one live hand per agent dir writes it. */
export function handWakeStorePath(agentDir: string, platform: NodeJS.Platform = process.platform): string {
	return (platform === "win32" ? win32 : posix).join(agentDir, "rpc", "hand-wakes.json");
}

/** The hand's epoch floors (S35, senpi#5924), beside its socket: one live hand per agent dir writes them. */
export function handEpochStorePath(agentDir: string, platform: NodeJS.Platform = process.platform): string {
	return (platform === "win32" ? win32 : posix).join(agentDir, "rpc", "hand-epochs.json");
}

/** The address a carrier dials: the socket path on POSIX, its named pipe (named with the secret) on Windows. */
function handEndpoint(agentDir: string, platform: NodeJS.Platform, secret: Uint8Array | undefined): string {
	return resolveSocketTransportAddress(handSocketPath(agentDir, platform), platform, secret);
}

/**
 * The hand endpoint's secret: on Windows (a named pipe has no owner-only file mode) the shared RPC host's mechanism,
 * an owner-only `<hand.sock>.secret` file whose bytes a carrier sends first; on POSIX the 0600 socket in its 0700
 * directory is the boundary and there is none. Never read from the host's secret-file override variable.
 */
export function handEndpointSecret(
	socketPath: string,
	platform: NodeJS.Platform = process.platform,
): Promise<Uint8Array | undefined> {
	return platform === "win32" ? ensureSocketSecret(socketSecretPath(socketPath)) : Promise.resolve(undefined);
}

/** One transport seen as several: frames on each named lane go to that lane's view, every other frame to `rest`. */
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
		close: () => transport.close(),
	});
	return { lane: view, rest: view(REST) };
}

/** One authenticated device's link to the hand: its transport and everything served on it. */
interface DeviceLink {
	readonly device: HandDevice;
	readonly transport: TransportSide;
	readonly executor: RemoteExecutor;
	readonly loopHooks: { close(): unknown };
	readonly wakeLink: HandWakeLink;
}

interface DeviceLinkParts {
	readonly fence: HandEpochFence;
	readonly outbox: WakeOutbox;
	readonly hand: ReturnType<typeof createLooplessHand>;
	readonly report: (message: string) => void;
}

function openDeviceLink(device: HandDevice, parts: DeviceLinkParts): DeviceLink {
	const { fence, outbox, hand, report } = parts;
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
	const lanes = splitLanes(transport, [HAND_LOOP_HOOK_LANE, HAND_WAKE_LANE]);
	const wakeLink = createHandWakeLink({
		transport: lanes.lane(HAND_WAKE_LANE),
		outbox,
		onFault: (error) => report(`wake fault: ${String(error)}`),
	});
	const executor = createRemoteExecutor({
		authority: { kind: "device", device },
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
	return { device, transport, executor, loopHooks, wakeLink };
}

/** Ends a link: its frames stop first, then its running calls are aborted and its scopes disposed. */
async function closeDeviceLink(
	link: DeviceLink,
	step: (name: string, run: () => unknown) => Promise<void>,
): Promise<void> {
	await step("loop hooks", () => link.loopHooks.close());
	await step("wake link", () => link.wakeLink.close());
	await step("transport", () => link.transport.close());
	await step("executor", () => link.executor.close());
}

export interface HandEntryOptions {
	readonly configuration: CliRuntimeConfiguration;
	readonly extensionFactories?: InlineExtension[];
}

export async function runHand(options: HandEntryOptions): Promise<never> {
	const { agentDir } = options.configuration;
	const report = (message: string): void => void process.stderr.write(`senpi hand: ${message}\n`);
	const socketPath = handSocketPath(agentDir);
	// Refuses an entry a live hand still serves; only a dead (stale) entry is removed. The wake outbox and the floor
	// store it opens next each claim their file's next epoch, so an older hand still shutting down can no longer write them.
	await prepareSocketPath(socketPath);
	const outbox = await openHandWakeOutbox(handWakeStorePath(agentDir), {
		onFault: (error) => report(`wake fault: ${error.message}`),
	});
	const floors = openStateFileStore(handEpochStorePath(agentDir));
	let link: DeviceLink | undefined;
	const fence = createHandEpochFence({
		ownerOf: () => link?.device,
		durable: { store: floors, epoch: await claimStateStore(floors), admission: createAdmissionLine() },
	});
	await fence.ready;
	// Wakes go out on the link of the device the hand serves now; before any device attached they wait in the outbox,
	// which every new link re-offers.
	const wakeFault = (error: unknown): void => report(`wake fault: ${String(error)}`);
	const wakes: HandWakes = {
		offer: (scope, wake) => {
			if (link === undefined) void outbox.offer({ scope, ...wake }).catch(wakeFault);
			else handWakesOver(link.wakeLink).offer(scope, wake);
		},
		closeScope: (scope) => {
			if (link === undefined) void outbox.closeScope(scope).catch(wakeFault);
			else handWakesOver(link.wakeLink).closeScope(scope);
		},
	};
	// The loop runs elsewhere (a hosted loop), so this machine is its extensions' home: their loop hooks run here (S33).
	const hand = createLooplessHand(options.configuration, {
		twoSidedHome: "hand",
		...(options.extensionFactories === undefined ? {} : { extensionFactories: options.extensionFactories }),
		wakes,
	});
	const reportStep = async (name: string, run: () => unknown): Promise<void> => {
		try {
			await run();
		} catch (error) {
			report(`${name} failed while ending a device link: ${String(error)}`);
		}
	};
	const bind = (device: HandDevice): TransportSide => {
		if (link?.device === device) return link.transport;
		const previous = link;
		link = openDeviceLink(device, { fence, outbox, hand, report });
		if (previous !== undefined) {
			report(`device ${device} replaced device ${previous.device}`);
			void closeDeviceLink(previous, reportStep);
		}
		return link.transport;
	};

	const secret = await handEndpointSecret(socketPath);
	const server = createServer();
	serveSocketCarrier(server, bind, secret, report);
	const boundIdentity = await listen(server, socketPath, secret);
	report(`listening on ${handEndpoint(agentDir, process.platform, secret)}`);

	return new Promise<never>(() => {
		const stop = async (): Promise<void> => {
			let exitCode = 0;
			const step = async (name: string, run: () => unknown): Promise<void> => {
				try {
					await run();
				} catch (error) {
					exitCode = 1;
					report(`${name} failed during shutdown: ${String(error)}`);
				}
			};
			// The link goes first: closing its transport destroys the carrier connection, and the listener's close waits
			// for every open connection, so a carrier still attached would hold the shutdown (and the shielded entry) open.
			const last = link;
			link = undefined;
			if (last !== undefined) await closeDeviceLink(last, step);
			// libuv unlinks the bound name on close, which would delete a newer hand's entry: shield it for the close,
			// then remove only the entry this process bound.
			await step("listener close", () => shieldSocketDuringClose(socketPath, () => closeServer(server)));
			await step("hand runtimes", () => hand.close());
			await step("socket removal", () => unlinkOwnedSocket(socketPath, boundIdentity, report));
			process.exit(exitCode);
		};
		process.once("SIGTERM", () => void stop());
		process.once("SIGINT", () => void stop());
	});
}
