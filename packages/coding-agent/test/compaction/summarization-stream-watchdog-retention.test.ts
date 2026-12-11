import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { consumeStreamWithIdleTimeout } from "../../src/core/compaction/stream-watchdog.ts";

/**
 * senpi#8522: a summarization event must be collectable once the watchdog consumed it, while the stream, its caller
 * signal and its wall-clock budget are still live. Racing every read against the per-stream abort and budget promises
 * left a reaction (and the event it resolved with) on each of them per event until the stream ended.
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

describe("summarization stream watchdog event retention (senpi#8522)", () => {
	it("releases consumed events while the stream stays open", async () => {
		const total = 200;
		const refs: WeakRef<object>[] = [];
		const gate = Promise.withResolvers<void>();
		const reachedGate = Promise.withResolvers<void>();
		async function* events() {
			for (let index = 0; index < total; index++) {
				const event = { index, payload: new Uint8Array(1024) };
				refs.push(new WeakRef(event));
				yield event;
			}
			reachedGate.resolve();
			await gate.promise;
		}
		const controller = new AbortController();
		const consuming = consumeStreamWithIdleTimeout(events(), {
			idleTimeoutMs: 600_000,
			maxDurationMs: 600_000,
			signal: controller.signal,
			abort: () => {},
		});
		await reachedGate.promise;
		// A WeakRef keeps its target alive until the job that created it ends.
		await new Promise((resolve) => setImmediate(resolve));
		collectGarbage();
		collectGarbage();
		const retained = refs.filter((ref) => ref.deref() !== undefined).length;
		gate.resolve();
		await consuming;
		expect(retained).toBeLessThanOrEqual(1);
	});
});
