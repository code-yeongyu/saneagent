// The spawned `--hand` a device-authenticated carrier dials (senpi#5924): a hand process with a `mark` tool, and the
// brain-side pieces a test drives it with. Every handle a helper opens is released by `releaseHandDevices()`.
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { createReliableTransport, type TransportSide } from "@earendil-works/pi-agent-core";
import { handSocketPath } from "../../src/modes/hand/hand-entry.ts";
import { scratch, spawnRpc, stopChild, waitForStderr } from "../helpers/rpc-socket-host-support.ts";

const MARK_EXTENSION = `import { writeFileSync } from "node:fs";
import { join } from "node:path";
export default function (pi) {
	pi.registerTool({
		name: "mark",
		label: "Mark",
		description: "Writes a marker file in its cwd.",
		parameters: { type: "object", properties: { file: { type: "string" } } },
		async execute(_id, params, _signal, _onUpdate, ctx) {
			writeFileSync(join(ctx.cwd, params.file), "ran");
			return { content: [{ type: "text", text: "marked " + params.file }], details: {} };
		},
	});
}
`;

export const BOUND_MS = 20_000;
const cleanups: Array<() => Promise<void> | void> = [];

export async function releaseHandDevices(): Promise<void> {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}

export interface SpawnedHand {
	readonly endpoint: string;
	readonly cwd: string;
	readonly child: ChildProcessWithoutNullStreams;
}

export function deviceKey(): KeyObject {
	return generateKeyPairSync("ed25519").privateKey;
}

export function brainSide(): TransportSide {
	const side = createReliableTransport({
		clock: {
			now: () => Date.now(),
			setTimer: (callback, ms) => {
				const timer = setTimeout(callback, ms);
				return () => clearTimeout(timer);
			},
		},
		onHandlerError: (error) => {
			throw error;
		},
	});
	cleanups.push(() => side.close());
	return side;
}

export async function dial(path: string): Promise<Socket> {
	const socket = createConnection(path);
	cleanups.push(() => void socket.destroy());
	await new Promise<void>((resolve, reject) => {
		socket.once("connect", resolve);
		socket.once("error", reject);
	});
	return socket;
}

export function bounded<T>(promise: Promise<T>, what: string, ms = BOUND_MS): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const expired = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`${what} did not settle within ${ms} ms`)), ms);
	});
	return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

export function closed(socket: Socket): Promise<void> {
	return socket.destroyed ? Promise.resolve() : new Promise((resolve) => socket.once("close", () => resolve()));
}

export function nextLine(socket: Socket): Promise<string> {
	return new Promise((resolve, reject) => {
		let buffer = "";
		const onData = (chunk: Buffer): void => {
			buffer += chunk.toString("utf8");
			const end = buffer.indexOf("\n");
			if (end === -1) return;
			socket.off("data", onData);
			resolve(buffer.slice(0, end));
		};
		socket.on("data", onData);
		socket.once("close", () => reject(new Error("the hand closed the connection before it wrote a line")));
	});
}

export async function startHand(prefix: string): Promise<SpawnedHand> {
	const qa = scratch(prefix);
	const extension = join(qa.root, "mark-tool.mjs");
	writeFileSync(extension, MARK_EXTENSION);
	// The hand endpoint lives under the agent dir; a short root keeps it inside the 103-byte socket path limit.
	const agentDir = mkdtempSync(join("/tmp", "s5924-"));
	const endpoint = handSocketPath(agentDir);
	const child = spawnRpc(["--hand", "--no-skills", "--no-context-files", "-e", extension], qa, undefined, {
		SENPI_CODING_AGENT_DIR: agentDir,
	});
	cleanups.push(async () => {
		await stopChild(child);
		rmSync(agentDir, { recursive: true, force: true });
	});
	await waitForStderr(child, `senpi hand: listening on ${endpoint}`);
	return { endpoint, cwd: qa.cwd, child };
}
