import { getEventListeners } from "node:events";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { createLiveDigestBoard } from "../../src/core/egress/device-proxy-waits.ts";
import type { ProviderCallChannel } from "../../src/core/egress/wire.ts";
import { storeFixture } from "./device-proxy-doubles.ts";
import { fauxModel, handOf, rig, transcript } from "./device-proxy-fixture.ts";

/**
 * senpi#8522: a long device-proxied call must not keep every frame it read, and a digest wait must not leave its abort
 * listener behind once the digest changed. Both owners (the call's signal, the board's signal) outlive the work.
 */

function collectGarbage(): void {
	const bun = Reflect.get(globalThis, "Bun");
	if (typeof bun === "object" && bun !== null) {
		Reflect.get(bun, "gc").call(bun, true);
		return;
	}
	setFlagsFromString("--expose-gc");
	runInNewContext("gc")();
}

describe("device-proxy egress retention (senpi#8522)", () => {
	it("releases each frame read while the call keeps streaming", async () => {
		const store = await (await storeFixture()).open();
		const faux = fauxModel();
		faux.reply("word ".repeat(400));
		const r = await rig({ store, respond: faux.respond });
		const hand = handOf(r);
		const held = 120;
		const reads: WeakRef<object>[] = [];
		const enough = Promise.withResolvers<void>();
		const open: ProviderCallChannel["events"] = hand.events.bind(hand);
		Object.assign(hand, {
			events: (callId: string, fromSeq: number) => {
				const iterator = open(callId, fromSeq)[Symbol.asyncIterator]();
				return {
					[Symbol.asyncIterator]: () => ({
						next: async () => {
							const result = await iterator.next();
							reads.push(new WeakRef(result));
							if (reads.length === held) enough.resolve();
							return result;
						},
						return: async () => (await iterator.return?.()) ?? { done: true, value: undefined },
					}),
				};
			},
		});
		hand.fault({ kind: "hang-after-events", events: held });
		const controller = new AbortController();
		const stream = await r.egress.stream(faux.model, transcript(), { signal: controller.signal });
		const draining = (async () => {
			for await (const _event of stream);
		})();
		await enough.promise;
		await new Promise((resolve) => setImmediate(resolve));
		collectGarbage();
		collectGarbage();
		const retained = reads.slice(0, held - 1).filter((ref) => ref.deref() !== undefined).length;
		controller.abort();
		await draining.catch(() => undefined);
		expect(retained).toBe(0);
	});

	it("removes a digest wait's abort listener once the digest changed", async () => {
		const board = createLiveDigestBoard();
		const controller = new AbortController();
		const before = getEventListeners(controller.signal, "abort").length;
		for (let wait = 0; wait < 50; wait++) {
			const woken = board.changed("laptop", "p", controller.signal);
			board.report({ deviceId: "laptop", online: true, capabilities: [], liveDigests: { p: `digest-${wait}` } });
			await woken;
		}
		// The board's abort registry keeps at most one listener per signal; the settled waits keep none.
		expect(getEventListeners(controller.signal, "abort").length - before).toBeLessThanOrEqual(1);
	});
});
