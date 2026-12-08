// senpi#5924: a device proof answers ONE connection's challenge. A proof captured off a legitimate device's connection
// and replayed on a new connection is refused, so the challenge must be a fresh random nonce per connection that the
// proof is bound to. And a keyed carrier client reports a connection that fails before the challenge instead of
// crashing its process with an unhandled socket error.
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { attachSocketCarrier } from "../../../src/modes/hand/socket-carrier.ts";
import {
	bounded,
	brainSide,
	closed,
	deviceKey,
	dial,
	nextLine,
	releaseHandDevices,
	startHand,
} from "../../hand/hand-device-fixture.ts";
import { waitForStderr } from "../../helpers/rpc-socket-host-support.ts";

const scratchDirs: string[] = [];
afterEach(async () => {
	await releaseHandDevices();
	for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratchSocket(): string {
	const dir = mkdtempSync(join("/tmp", "s5924p-"));
	scratchDirs.push(dir);
	return join(dir, "relay.sock");
}

/** The proof a real keyed carrier client writes for `challenge`, read off the wire by a relay in the middle. */
async function captureProof(challenge: string): Promise<string> {
	const relay = createServer();
	const path = scratchSocket();
	await new Promise<void>((resolve) => relay.listen(path, resolve));
	const accepted = new Promise<Socket>((resolve) => relay.once("connection", resolve));
	const client = createConnection(path);
	attachSocketCarrier(client, brainSide(), () => {}, deviceKey());
	const inner = await bounded(accepted, "the relay's client connection");
	inner.write(`${challenge}\n`);
	const proof = await bounded(nextLine(inner), "the client's device proof");
	client.destroy();
	inner.destroy();
	await new Promise<void>((resolve) => relay.close(() => resolve()));
	return proof;
}

/** What the hand does with `proof` on `socket`: carries the connection (writes a packet line) or closes it. */
function outcome(socket: Socket, proof: string): Promise<"carried" | "closed"> {
	const shut = closed(socket).then(() => "closed" as const);
	const carried = nextLine(socket).then(
		() => "carried" as const,
		() => "closed" as const,
	);
	socket.write(`${proof}\n`);
	return bounded(Promise.race([shut, carried]), "the hand's answer to a device proof");
}

it("a device proof captured on one connection and replayed on a new connection is refused", async () => {
	const hand = await startHand("5924-replay");
	const original = await dial(hand.endpoint);
	const proof = await captureProof(await bounded(nextLine(original), "the first challenge"));
	expect(await outcome(original, proof)).toBe("carried");

	const replay = await dial(hand.endpoint);
	await bounded(nextLine(replay), "the second challenge");
	const refused = waitForStderr(hand.child, "carrier refused: device proof invalid");
	expect(await outcome(replay, proof)).toBe("closed");
	await bounded(refused, "the refusal of a replayed proof");
});

it("a keyed carrier client whose connection fails before the challenge reports it instead of throwing", async () => {
	const reported = new Promise<string>((resolve) => {
		attachSocketCarrier(createConnection(scratchSocket()), brainSide(), resolve, deviceKey());
	});
	expect(await bounded(reported, "the report of a failed connection")).toMatch(/^carrier socket error ENOENT: /);
});
