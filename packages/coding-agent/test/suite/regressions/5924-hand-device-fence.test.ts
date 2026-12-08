// senpi#5924: the production `--hand` fences every frame by the device its carrier AUTHENTICATED with a signed device
// key, never by an identity a connection names. A forged identity (a roster device id, another device's key without
// its signature) is refused, a carrier that proves no device is refused fail-closed, and the legitimate device's calls
// run; after a move the new owner's floor fences the old device.
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { createReliableTransport, createRemoteToolHost, type TransportSide } from "@earendil-works/pi-agent-core";
import { afterEach, expect, it } from "vitest";
import { handSocketPath } from "../../../src/modes/hand/hand-entry.ts";
import { attachSocketCarrier } from "../../../src/modes/hand/socket-carrier.ts";
import { runTurn, toolCall, toolResultTexts } from "../../hand/remote-hand-fixture.ts";
import { scratch, spawnRpc, stopChild, waitForStderr } from "../../helpers/rpc-socket-host-support.ts";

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

const BOUND_MS = 20_000;
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function deviceKey(): KeyObject {
	return generateKeyPairSync("ed25519").privateKey;
}

function brainSide(): TransportSide {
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

async function dial(path: string): Promise<Socket> {
	const socket = createConnection(path);
	cleanups.push(() => void socket.destroy());
	await new Promise<void>((resolve, reject) => {
		socket.once("connect", resolve);
		socket.once("error", reject);
	});
	return socket;
}

function bounded<T>(promise: Promise<T>, what: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const expired = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`${what} did not settle within ${BOUND_MS} ms`)), BOUND_MS);
	});
	return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

function closed(socket: Socket): Promise<void> {
	return socket.destroyed ? Promise.resolve() : new Promise((resolve) => socket.once("close", () => resolve()));
}

function firstLine(socket: Socket): Promise<string> {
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

async function startHand(
	prefix: string,
): Promise<{ readonly endpoint: string; readonly cwd: string; readonly child: ChildProcessWithoutNullStreams }> {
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

async function markAs(
	hand: { readonly endpoint: string; readonly cwd: string },
	key: KeyObject | undefined,
	epoch: number,
	file: string,
): Promise<string[]> {
	const brain = brainSide();
	attachSocketCarrier(await dial(hand.endpoint), brain, () => {}, key);
	const toolHost = createRemoteToolHost({ transport: brain, placement: "split-local", epoch });
	const { agent } = await bounded(
		runTurn({ calls: [toolCall(`call-${file}`, "mark", { file })], toolHost, root: hand.cwd, scopeId: "scope-5924" }),
		`the turn marking ${file}`,
	);
	return toolResultTexts(agent);
}

it("the authenticated device runs its calls, and after a move the old device is fenced by the new owner's floor", async () => {
	const hand = await startHand("5924-fence");
	const deviceA = deviceKey();
	const deviceB = deviceKey();

	const first = await markAs(hand, deviceA, 1, "a-before.txt");
	const moved = await markAs(hand, deviceB, 2, "b.txt");
	const stale = await markAs(hand, deviceA, 1, "a-after.txt");

	expect([first, moved, stale]).toEqual([
		["marked a-before.txt"],
		["marked b.txt"],
		["The hand refused this session's epoch: epoch_superseded"],
	]);
	expect(["a-before.txt", "b.txt", "a-after.txt"].map((file) => existsSync(join(hand.cwd, file)))).toEqual([
		true,
		true,
		false,
	]);
}, 120_000);

it("a carrier that names a roster device id or another device's key without that key's signature is refused", async () => {
	const hand = await startHand("5924-forged");
	const victim = generateKeyPairSync("ed25519");
	const forger = deviceKey();
	const victimKey = victim.publicKey.export({ type: "spki", format: "der" }).subarray(12).toString("base64url");

	const proofs = [
		// A roster device id is an assertion: there is nothing to verify.
		(_nonce: Buffer) => ({ kind: "device_proof", v: 1, device: "hb-roster-device-of-the-victim" }),
		// The victim's key, signed by somebody else.
		(nonce: Buffer) => ({
			kind: "device_proof",
			v: 1,
			key: victimKey,
			sig: sign(null, Buffer.concat([Buffer.from("senpi-hand-carrier-v1\n"), nonce]), forger).toString("base64url"),
		}),
		// A valid proof of the forger's own key that also names the victim's roster id.
		(nonce: Buffer) => ({
			kind: "device_proof",
			v: 1,
			key: forger.export({ format: "jwk" }).x,
			sig: sign(null, Buffer.concat([Buffer.from("senpi-hand-carrier-v1\n"), nonce]), forger).toString("base64url"),
			device: "hb-roster-device-of-the-victim",
		}),
	];
	for (const proof of proofs) {
		const socket = await dial(hand.endpoint);
		const challenge: unknown = JSON.parse(await bounded(firstLine(socket), "the device challenge"));
		const nonce = Buffer.from(String(Reflect.get(Object(challenge), "nonce")), "base64url");
		const refused = waitForStderr(hand.child, "carrier refused: device proof invalid");
		socket.write(`${JSON.stringify(proof(nonce))}\n`);
		await bounded(Promise.all([closed(socket), refused]), "the refusal of a forged device proof");
	}
}, 120_000);

it("a carrier that proves no device is refused fail-closed: its call never runs", async () => {
	const hand = await startHand("5924-unauth");
	const brain = brainSide();
	const refused = waitForStderr(hand.child, "carrier refused: device proof invalid");
	const socket = await dial(hand.endpoint);
	attachSocketCarrier(socket, brain, () => {});
	const toolHost = createRemoteToolHost({ transport: brain, placement: "split-local", epoch: 1 });
	void runTurn({
		calls: [toolCall("call-unauth", "mark", { file: "unauth.txt" })],
		toolHost,
		root: hand.cwd,
		scopeId: "scope-5924",
	}).catch(() => undefined);

	await bounded(Promise.all([closed(socket), refused]), "the hand's refusal of an unauthenticated carrier");
	expect(existsSync(join(hand.cwd, "unauth.txt"))).toBe(false);
}, 120_000);
