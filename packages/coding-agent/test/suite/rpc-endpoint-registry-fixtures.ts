/**
 * Registry fixtures for the endpoint-registry suites: endpoints registered on disk exactly as a
 * registrant does it, and sockets the test owns - one that never answers, one that answers as a host.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import {
	createDaemonDirectories,
	createHostDaemonPaths,
	type EndpointKind,
	type HostDaemonPaths,
} from "../../src/modes/rpc/host-daemon-paths.ts";
import { thisProcessStartTime, writeHostRegistration } from "../../src/modes/rpc/host-daemon-registration.ts";
import { sweepEndpointScratches } from "../helpers/rpc-host-endpoint-scratch.ts";
import { closeServer } from "../helpers/rpc-host-gc-fixtures.ts";

const servers: Server[] = [];
const held: Socket[] = [];

async function listen(socket: string, onConnection: (connection: Socket) => void): Promise<void> {
	await mkdir(join(socket, ".."), { recursive: true });
	const server = createServer(onConnection);
	await new Promise<void>((listening, reject) => {
		server.once("error", reject);
		server.listen(socket, () => listening());
	});
	servers.push(server);
}

/** A connection a silent socket accepted, as its server sees it. */
export interface SilentConnection {
	/** Settles when the client hung up: its probe ended on its own budget. */
	readonly hungUp: Promise<void>;
	readonly open: () => boolean;
}

export interface SilentSocket {
	/** The first connection, observed from the moment it was accepted. */
	readonly accepted: Promise<SilentConnection>;
	/** From now on the endpoint hangs up on every connection, the open ones and any later one, without a byte. */
	readonly hangUp: () => void;
}

/**
 * Accepts every connection and never writes a byte: a suspended terminal, as a client sees it. `accepted` lets a
 * test order one probe's hang-up against another's without reading a clock (senpi#7923); `hangUp` ends the
 * silence so a caller holding a long budget returns.
 */
export async function silentSocket(socket: string): Promise<SilentSocket> {
	const accepted = Promise.withResolvers<SilentConnection>();
	const mine: Socket[] = [];
	let hangingUp = false;
	await listen(socket, (connection) => {
		if (hangingUp) {
			connection.destroy();
			return;
		}
		held.push(connection);
		mine.push(connection);
		// Read and drop what the client sends: a socket nobody reads never sees its peer's FIN, so the hang-up below
		// would only arrive when the fixture itself is torn down. Nothing is ever written back.
		connection.resume();
		let open = true;
		const hungUp = new Promise<void>((settle) =>
			connection.once("close", () => {
				open = false;
				settle();
			}),
		);
		accepted.resolve({ hungUp, open: () => open });
	});
	return {
		accepted: accepted.promise,
		hangUp: () => {
			hangingUp = true;
			for (const connection of mine.splice(0)) connection.destroy();
		},
	};
}

export function answeringSocket(socket: string, instanceId: string): Promise<void> {
	return listen(socket, (connection) => {
		held.push(connection);
		let buffered = "";
		connection.on("data", (chunk) => {
			buffered += chunk.toString("utf8");
			for (let newline = buffered.indexOf("\n"); newline !== -1; newline = buffered.indexOf("\n")) {
				const request: unknown = JSON.parse(buffered.slice(0, newline));
				buffered = buffered.slice(newline + 1);
				const id = typeof request === "object" && request !== null && "id" in request ? request.id : null;
				const data = { protocolVersion: 1, serverVersion: "fixture", capabilities: [], instanceId };
				connection.write(`${JSON.stringify({ id, type: "response", success: true, data })}\n`);
			}
		});
	});
}

/**
 * Answers `get_protocol_info` (naming `instanceId` only when given) and `list_sessions` (with `sessions`),
 * anything else with `unsupported`, and returns the list every received command type is pushed to.
 */
export async function scriptedSocket(
	socket: string,
	answers: { readonly instanceId: string | undefined; readonly sessions: readonly Record<string, unknown>[] },
): Promise<string[]> {
	const received: string[] = [];
	await listen(socket, (connection) => {
		held.push(connection);
		let buffered = "";
		connection.on("data", (chunk) => {
			buffered += chunk.toString("utf8");
			for (let newline = buffered.indexOf("\n"); newline !== -1; newline = buffered.indexOf("\n")) {
				const request: Record<string, unknown> = JSON.parse(buffered.slice(0, newline));
				buffered = buffered.slice(newline + 1);
				const type = String(request.type);
				received.push(type);
				const data =
					type === "get_protocol_info"
						? { protocolVersion: 1, serverVersion: "fixture", capabilities: [], instanceId: answers.instanceId }
						: { sessions: answers.sessions };
				const reply =
					type === "get_protocol_info" || type === "list_sessions"
						? { id: request.id, type: "response", command: type, success: true, data }
						: { id: request.id, type: "response", command: type, success: false, error: "unsupported" };
				connection.write(`${JSON.stringify(reply)}\n`);
			}
		});
	});
	return received;
}

export type Recorded = { readonly pid: number; readonly processStartTime: string };

export async function liveRecord(): Promise<Recorded> {
	const processStartTime = await thisProcessStartTime();
	if (processStartTime === null) throw new Error("this process's start time is unreadable");
	return { pid: process.pid, processStartTime };
}

export async function registered(
	agentDir: string,
	socket: string,
	kind: EndpointKind,
	record: Recorded,
	instanceId = "gen-a",
): Promise<HostDaemonPaths> {
	const paths = createHostDaemonPaths({ socket, agentDir });
	await createDaemonDirectories(paths, { kind });
	await writeHostRegistration(paths, { record, socket, instanceId, generation: 0, launchProfileId: "fixture" });
	return paths;
}

export async function legacyRecord(agentDir: string, socket: string): Promise<HostDaemonPaths> {
	const paths = createHostDaemonPaths({ socket, agentDir });
	await createDaemonDirectories(paths);
	await writeFile(
		paths.endpointFile,
		`${JSON.stringify({ layout: 2, socket, created_at: "2026-01-01T00:00:00.000Z" })}\n`,
	);
	return paths;
}

/** Closes every socket this module opened, then sweeps the scratch directories. For `afterEach`. */
export async function closeRegistryFixtures(): Promise<void> {
	for (const connection of held.splice(0)) connection.destroy();
	for (const server of servers.splice(0)) await closeServer(server);
	await sweepEndpointScratches();
}
