// senpi#5924: a device that comes back after a move is answered on the transport it comes back with. A brain keeps its
// reliable transport (and its per-lane sequence numbers) across carrier connections, so device A returning after B took
// the hand on its ORIGINAL transport must get the new owner's floor refusal at once, never a hang on mismatched
// sequence state; a fresh transport of A is served from sequence 1.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createRemoteToolHost, type ToolHost, type TransportSide } from "@earendil-works/pi-agent-core";
import type { KeyObject } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { attachSocketCarrier } from "../../../src/modes/hand/socket-carrier.ts";
import {
	bounded,
	brainSide,
	deviceKey,
	dial,
	releaseHandDevices,
	type SpawnedHand,
	startHand,
} from "../../hand/hand-device-fixture.ts";
import { runTurn, toolCall, toolResultTexts } from "../../hand/remote-hand-fixture.ts";

afterEach(releaseHandDevices);

interface Brain {
	readonly transport: TransportSide;
	readonly toolHost: ToolHost;
	readonly key: KeyObject;
}

function brainOf(key: KeyObject, epoch: number): Brain {
	const transport = brainSide();
	return {
		transport,
		key,
		toolHost: createRemoteToolHost({ transport, placement: "split-local", epoch: () => epoch }),
	};
}

async function mark(hand: SpawnedHand, brain: Brain, file: string): Promise<string[]> {
	attachSocketCarrier(await dial(hand.endpoint), brain.transport, () => {}, brain.key);
	const { agent } = await bounded(
		runTurn({
			calls: [toolCall(`call-${file}`, "mark", { file })],
			toolHost: brain.toolHost,
			root: hand.cwd,
			scopeId: "scope-5924",
		}),
		`the turn marking ${file}`,
	);
	return toolResultTexts(agent);
}

it("device A returning on its original transport after a move to B is refused by B's floor at once", async () => {
	const hand = await startHand("5924-return");
	const deviceA = brainOf(deviceKey(), 1);
	const deviceB = brainOf(deviceKey(), 2);

	const first = await mark(hand, deviceA, "a-before.txt");
	const moved = await mark(hand, deviceB, "b.txt");
	const returned = await mark(hand, deviceA, "a-after.txt");

	expect([first, moved]).toEqual([["marked a-before.txt"], ["marked b.txt"]]);
	// A's lane gate is already open at epoch 1: an invoke A sends before the hand's new hello is fenced by B's floor; one
	// sent after it re-raises the floor first and is superseded. Either way the hand refuses A at once.
	expect(returned).toHaveLength(1);
	expect([
		"The hand refused this tool call: epoch_fenced",
		"The hand refused this session's epoch: epoch_superseded",
	]).toContain(returned[0]);
	expect(existsSync(join(hand.cwd, "a-after.txt"))).toBe(false);
});

it("device A coming back on a fresh transport at a newer epoch runs its call", async () => {
	const hand = await startHand("5924-move-back");
	const key = deviceKey();
	const deviceA = brainOf(key, 1);

	const first = await mark(hand, deviceA, "a-before.txt");
	const moved = await mark(hand, brainOf(deviceKey(), 2), "b.txt");
	const back = await mark(hand, brainOf(key, 3), "a-back.txt");

	expect([first, moved, back]).toEqual([["marked a-before.txt"], ["marked b.txt"], ["marked a-back.txt"]]);
});
