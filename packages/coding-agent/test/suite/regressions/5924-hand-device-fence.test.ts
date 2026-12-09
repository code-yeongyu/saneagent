// senpi#5924: the production `--hand` fences every frame by the device its carrier AUTHENTICATED with a signed device
// key, never by an identity a connection names. A forged identity (a roster device id, another device's key without
// its signature) is refused, a carrier that proves no device is refused fail-closed, and the legitimate device's calls
// run; after a move the new owner's floor fences the old device.
import { generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createRemoteToolHost } from "@earendil-works/pi-agent-core";
import { afterEach, expect, it } from "vitest";
import { answerHandChallenge, createHandLinkId } from "../../../src/modes/hand/hand-device-auth.ts";
import { attachSocketCarrier } from "../../../src/modes/hand/socket-carrier.ts";
import {
	bounded,
	brainSide,
	closed,
	deviceKey,
	dial,
	nextLine,
	releaseHandDevices,
	type SpawnedHand,
	startHand,
} from "../../hand/hand-device-fixture.ts";
import { runTurn, toolCall, toolResultTexts } from "../../hand/remote-hand-fixture.ts";
import { waitForStderr } from "../../helpers/rpc-socket-host-support.ts";

afterEach(releaseHandDevices);

async function markAs(hand: SpawnedHand, key: KeyObject | undefined, epoch: number, file: string): Promise<string[]> {
	const brain = brainSide();
	attachSocketCarrier(await dial(hand.endpoint), brain, () => {}, key);
	const toolHost = createRemoteToolHost({ transport: brain, placement: "split-local", epoch: () => epoch });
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
});

it("a forged roster device id, or another device's key without that key's signature, is refused", async () => {
	const hand = await startHand("5924-forged");
	const victim = generateKeyPairSync("ed25519");
	const forger = deviceKey();
	const victimKey = victim.publicKey.export({ type: "spki", format: "der" }).subarray(12).toString("base64url");

	const proofs = [
		// A roster device id is an assertion: there is nothing to verify.
		(_nonce: Buffer) => ({ kind: "device_proof", v: 1, device: "hb-roster-device-of-the-victim" }),
		// The victim's key, signed by somebody else.
		(nonce: Buffer) => {
			const link = createHandLinkId();
			const transcript = Buffer.concat([
				Buffer.from("senpi-hand-carrier-v1\n"),
				nonce,
				Buffer.from(link, "base64url"),
			]);
			return {
				kind: "device_proof",
				v: 1,
				key: victimKey,
				link,
				sig: sign(null, transcript, forger).toString("base64url"),
			};
		},
		// A valid proof of the forger's own key that also names the victim's roster id.
		(_nonce: Buffer, challenge: string) => ({
			...JSON.parse(answerHandChallenge(challenge, forger, createHandLinkId()) ?? "{}"),
			device: "hb-roster-device-of-the-victim",
		}),
	];
	for (const proof of proofs) {
		const socket = await dial(hand.endpoint);
		const challengeLine = await bounded(nextLine(socket), "the device challenge");
		const challenge: unknown = JSON.parse(challengeLine);
		const nonce = Buffer.from(String(Reflect.get(Object(challenge), "nonce")), "base64url");
		const refused = waitForStderr(hand.child, "carrier refused: device proof invalid");
		socket.write(`${JSON.stringify(proof(nonce, challengeLine))}\n`);
		await bounded(Promise.all([closed(socket), refused]), "the refusal of a forged device proof");
	}
});

it("a carrier that proves no device is refused fail-closed: its call never runs", async () => {
	const hand = await startHand("5924-unauth");
	const brain = brainSide();
	const refused = waitForStderr(hand.child, "carrier refused: device proof invalid");
	const socket = await dial(hand.endpoint);
	attachSocketCarrier(socket, brain, () => {});
	const toolHost = createRemoteToolHost({ transport: brain, placement: "split-local", epoch: () => 1 });
	void runTurn({
		calls: [toolCall("call-unauth", "mark", { file: "unauth.txt" })],
		toolHost,
		root: hand.cwd,
		scopeId: "scope-5924",
	}).catch(() => undefined);

	await bounded(Promise.all([closed(socket), refused]), "the hand's refusal of an unauthenticated carrier");
	expect(existsSync(join(hand.cwd, "unauth.txt"))).toBe(false);
});
