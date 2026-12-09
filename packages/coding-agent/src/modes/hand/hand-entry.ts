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
 * longer reach the hand, and the floors the new owner raises refuse the old device's epochs if it comes back. The old
 * device's transport stays held for that return (`hand-device-links.ts`), so a brain resuming its own end of it is
 * answered at once.
 */
import { createServer } from "node:net";
import { posix, win32 } from "node:path";
import { createAdmissionLine, createHandEpochFence } from "@earendil-works/pi-agent-core";
import type { InlineExtension } from "../../core/extensions/types.ts";
import type { CliRuntimeConfiguration } from "../../main.ts";
import { closeServer, prepareSocketPath } from "../rpc/host-lifecycle-proxy.ts";
import { listen } from "../rpc/host-socket-bind.ts";
import { createLooplessHand, type HandWakes } from "../rpc/remote-executor-scope.ts";
import { shieldSocketDuringClose, unlinkOwnedSocket } from "../rpc/socket-ownership.ts";
import { ensureSocketSecret, resolveSocketTransportAddress, socketSecretPath } from "../rpc/socket-transport.ts";
import { claimStateStore, openStateFileStore } from "../rpc/state-file-store.ts";
import { createHandDeviceLinks } from "./hand-device-links.ts";
import { handWakesOver, openHandWakeOutbox } from "./hand-wakes.ts";
import { serveSocketCarrier } from "./socket-carrier.ts";

export function handSocketPath(agentDir: string, platform: NodeJS.Platform = process.platform): string {
	return (platform === "win32" ? win32 : posix).join(agentDir, "rpc", "hand.sock");
}

/** The hand's durable wake outbox, beside its socket: one live hand per agent dir writes it. */
export function handWakeStorePath(agentDir: string, platform: NodeJS.Platform = process.platform): string {
	return (platform === "win32" ? win32 : posix).join(agentDir, "rpc", "hand-wakes.json");
}

/** The hand's epoch floors (S35, senpi#5924), beside its socket: one live hand per agent dir writes them. */
function handEpochStorePath(agentDir: string, platform: NodeJS.Platform = process.platform): string {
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
	let links: ReturnType<typeof createHandDeviceLinks> | undefined;
	const fence = createHandEpochFence({
		ownerOf: () => links?.serving()?.device,
		durable: { store: floors, epoch: await claimStateStore(floors), admission: createAdmissionLine() },
	});
	await fence.ready;
	// Wakes go out on the link of the device the hand serves now; before any device attached they wait in the outbox,
	// which every new link re-offers.
	const wakeFault = (error: unknown): void => report(`wake fault: ${String(error)}`);
	const wakes: HandWakes = {
		offer: (scope, wake) => {
			const serving = links?.serving();
			if (serving === undefined) void outbox.offer({ scope, ...wake }).catch(wakeFault);
			else handWakesOver(serving.wakeLink).offer(scope, wake);
		},
		closeScope: (scope) => {
			const serving = links?.serving();
			if (serving === undefined) void outbox.closeScope(scope).catch(wakeFault);
			else handWakesOver(serving.wakeLink).closeScope(scope);
		},
	};
	// The loop runs elsewhere (a hosted loop), so this machine is its extensions' home: their loop hooks run here (S33).
	const hand = createLooplessHand(options.configuration, {
		twoSidedHome: "hand",
		...(options.extensionFactories === undefined ? {} : { extensionFactories: options.extensionFactories }),
		wakes,
	});
	const deviceLinks = createHandDeviceLinks({ fence, outbox, hand, report });
	links = deviceLinks;

	const secret = await handEndpointSecret(socketPath);
	const server = createServer();
	serveSocketCarrier(server, deviceLinks.bind, secret, report);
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
			await deviceLinks.close(step);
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
