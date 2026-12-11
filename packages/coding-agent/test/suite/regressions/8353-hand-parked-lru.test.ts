// senpi#8353: a `--hand` keeps a parked transport per device for its return (senpi#5924), but at most
// MAX_PARKED_HAND_DEVICES of them. Minting more device keys evicts the least recently served parked device: its transport
// is closed, and when it comes back on its ORIGINAL brain transport its carrier is refused at once, before any of its
// packets is read, so its call never runs (and never hangs on the sequence state the hand no longer holds). The device
// the hand serves now is never evicted, and the most recently parked devices still resume their parked transports.
import { existsSync } from "node:fs";
import type { KeyObject } from "node:crypto";
import type { Socket } from "node:net";
import { join } from "node:path";
import { createRemoteToolHost, type ToolHost, type TransportSide } from "@earendil-works/pi-agent-core";
import { afterEach, expect, it } from "vitest";
import { MAX_PARKED_HAND_DEVICES } from "../../../src/modes/hand/hand-device-links.ts";
import { attachSocketCarrier } from "../../../src/modes/hand/socket-carrier.ts";
import {
	bounded,
	brainSide,
	closed,
	deviceKey,
	dial,
	releaseHandDevices,
	type SpawnedHand,
	startHand,
} from "../../hand/hand-device-fixture.ts";
import { runTurn, toolCall, toolResultTexts } from "../../hand/remote-hand-fixture.ts";

afterEach(releaseHandDevices);

interface Brain {
	readonly name: string;
	readonly transport: TransportSide;
	readonly toolHost: ToolHost;
	readonly key: KeyObject;
}

function brainOf(name: string): Brain {
	const transport = brainSide();
	const toolHost = createRemoteToolHost({ transport, placement: "split-local", epoch: () => 1 });
	return { name, transport, key: deviceKey(), toolHost };
}

/** Everything the hand wrote to stderr since it started, so a line written before a wait began is still counted. */
function stderrOf(hand: SpawnedHand): (text: string, times?: number) => Promise<string> {
	let seen = "";
	const waiters = new Set<() => void>();
	hand.child.stderr.on("data", (chunk: Buffer) => {
		seen += chunk.toString("utf8");
		for (const waiter of waiters) waiter();
	});
	return (text, times = 1) =>
		bounded(
			new Promise<string>((resolve) => {
				const check = (): void => {
					if (seen.split(text).length - 1 < times) return;
					waiters.delete(check);
					resolve(seen);
				};
				waiters.add(check);
				check();
			}),
			`the hand reporting ${JSON.stringify(text)} ${times} time(s)`,
		);
}

async function mark(hand: SpawnedHand, brain: Brain, file: string): Promise<string[]> {
	attachSocketCarrier(await dial(hand.endpoint), brain.transport, () => {}, brain.key);
	const { agent } = await bounded(
		runTurn({
			calls: [toolCall(`call-${file}`, "mark", { file })],
			toolHost: brain.toolHost,
			root: hand.cwd,
			scopeId: `scope-${brain.name}`,
		}),
		`the turn marking ${file}`,
	);
	return toolResultTexts(agent);
}

it("keeps at most the cap of parked devices and refuses an evicted device's original transport at once", async () => {
	const hand = await startHand("8353-lru");
	const stderr = stderrOf(hand);
	// The cap parked, one served, and two more: the two least recently served devices are evicted.
	const brains = Array.from({ length: MAX_PARKED_HAND_DEVICES + 3 }, (_, index) => brainOf(`d${index}`));
	for (const brain of brains)
		expect(await mark(hand, brain, `${brain.name}.txt`)).toEqual([`marked ${brain.name}.txt`]);

	const [evicted, alsoEvicted] = brains;
	const owner = brains.at(-1);
	const lastParked = brains.at(-2);
	if (evicted === undefined || alsoEvicted === undefined || owner === undefined || lastParked === undefined)
		throw new Error("the test mints more devices than the cap");
	const reported = await stderr("evicted parked device", 2);
	expect(reported.match(/evicted parked device dk-\S+; \d+ parked/g)).toEqual([
		expect.stringMatching(new RegExp(`; ${MAX_PARKED_HAND_DEVICES} parked$`)),
		expect.stringMatching(new RegExp(`; ${MAX_PARKED_HAND_DEVICES} parked$`)),
	]);

	// The evicted device comes back on the brain transport it had: its carrier is refused before a packet is read.
	const socket: Socket = await dial(hand.endpoint);
	attachSocketCarrier(socket, evicted.transport, () => {}, evicted.key);
	const refused = runTurn({
		calls: [toolCall("call-d0-after", "mark", { file: "d0-after.txt" })],
		toolHost: evicted.toolHost,
		root: hand.cwd,
		scopeId: `scope-${evicted.name}`,
	});
	refused.catch(() => {});
	await bounded(closed(socket), "the evicted device's connection closing");
	await stderr("carrier refused: device evicted");

	// The served device is unaffected, and still the owner: the refusal moved nothing.
	expect(await mark(hand, owner, `${owner.name}-again.txt`)).toEqual([`marked ${owner.name}-again.txt`]);
	// The most recently parked device resumes its parked transport and runs its call.
	expect(await mark(hand, lastParked, `${lastParked.name}-back.txt`)).toEqual([`marked ${lastParked.name}-back.txt`]);
	expect(existsSync(join(hand.cwd, "d0-after.txt"))).toBe(false);
});
