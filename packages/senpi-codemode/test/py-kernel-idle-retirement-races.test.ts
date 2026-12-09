import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeBridgeFrame } from "../src/bridge/protocol.ts";
import { ReplaceableKernel } from "../src/extension/kernel-replacement.ts";
import { PythonKernel } from "../src/kernels/py/kernel.ts";
import { PythonKernelRetirementError } from "../src/kernels/py/process.ts";
import { FakeChild } from "./py-kernel/fixtures.ts";

class OfferControllableChild extends FakeChild {
	readonly onRetireOffer: () => void;

	constructor(onRetireOffer: () => void, options: { readonly remainAliveOnSigkill?: boolean } = {}) {
		super(options);
		this.onRetireOffer = onRetireOffer;
		this.stdin.on("data", (chunk) => {
			for (const line of String(chunk).split("\n").filter(Boolean)) {
				const decoded = decodeBridgeFrame(`${line}\n`);
				if (decoded.ok && decoded.message.type === "retire-offer") this.onRetireOffer();
			}
		});
	}
}

const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
	await Promise.allSettled(cleanups.splice(0).map((fn) => fn()));
});

describe("Python retire-offer transport and lifecycle races (K1, #8132)", () => {
	it("treats exit(0) before stdout drains closed as accepted retirement without crash respawn", async () => {
		let spawns = 0;
		const first = new OfferControllableChild(() => {
			first.finish(0, null);
		});
		const onDeath = vi.fn();
		const replaceable = await ReplaceableKernel.create("py", async (lifecycle) => {
			spawns += 1;
			return await PythonKernel.start({
				interpreterPath: "python3",
				sessionId: "k1-race-exit-first",
				cwd: process.cwd(),
				connection: { port: 1, token: "unused" },
				spawnProcess: () => first,
				killProcessGroup: () => {},
				onDeath: (reason) => {
					onDeath(reason);
					lifecycle.onDeath(reason);
				},
			});
		});
		cleanups.push(() => replaceable.close());

		const retired = await replaceable.retireIfIdle?.();
		expect(retired).toBe(true);
		expect(spawns).toBe(1);
		expect(onDeath).not.toHaveBeenCalled();
	});

	it("rejects offerRetire cleanly when hardKill fails after accepted closed frame without hanging", async () => {
		const stuck = new OfferControllableChild(
			() => {
				stuck.emitMessage({ type: "closed" });
			},
			{ remainAliveOnSigkill: true },
		);
		const kernel = await PythonKernel.start({
			interpreterPath: "python3",
			sessionId: "k1-race-hardkill-fail",
			cwd: process.cwd(),
			connection: { port: 1, token: "unused" },
			spawnProcess: () => stuck,
			killProcessGroup: () => {
				throw new Error("ESRCH");
			},
		});

		await expect(kernel.retireIfIdle()).rejects.toBeInstanceOf(PythonKernelRetirementError);
		stuck.finish(null, "SIGKILL");
		await kernel.close().catch(() => undefined);
	});

	it("settles cells queued during an accepted retireIfIdle and coordinates concurrent close cleanly", async () => {
		const child = new OfferControllableChild(() => {
			queueMicrotask(() => {
				child.emitMessage({ type: "closed" });
				child.finish(0, null);
			});
		});
		const killGroup = vi.fn();
		const kernel = await PythonKernel.start({
			interpreterPath: "python3",
			sessionId: "k1-race-queued-and-close",
			cwd: process.cwd(),
			connection: { port: 1, token: "unused" },
			spawnProcess: () => child,
			killProcessGroup: killGroup,
		});

		const retiring = kernel.retireIfIdle();
		const queued = kernel.run({ cellId: "queued-during-offer", code: "1" });
		const closing = kernel.close();

		const [retired, queuedResult] = await Promise.all([retiring, queued, closing]);
		expect(retired).toBe(true);
		expect(queuedResult.ok).toBe(false);
		expect(killGroup).toHaveBeenCalledTimes(1);
	});

	it("handles a late closed frame after retireOfferTimeoutMs as clean retirement without crash and respawns on next cell", async () => {
		let spawns = 0;
		const offerSeen = Promise.withResolvers<void>();
		const first = new OfferControllableChild(() => {
			offerSeen.resolve();
		});
		const second = new FakeChild();
		const queue = [first, second];
		const onDeath = vi.fn();

		const kernel = await PythonKernel.start({
			interpreterPath: "python3",
			sessionId: "k1-race-late-closed",
			cwd: process.cwd(),
			connection: { port: 1, token: "unused" },
			retireOfferTimeoutMs: 25,
			spawnProcess: () => {
				spawns += 1;
				const next = queue.shift();
				if (next === undefined) throw new Error("unexpected spawn");
				return next;
			},
			killProcessGroup: () => {},
			onDeath,
		});
		cleanups.push(() => kernel.close());

		const retired = await kernel.retireIfIdle();
		await offerSeen.promise;
		expect(retired).toBe(false);

		first.emitMessage({ type: "closed" });
		first.finish(0, null);
		await vi.waitFor(() => {
			expect(first.exitCode).toBe(0);
		});

		const nextCell = await kernel.run({ cellId: "after-late-retire", code: "2" });
		expect(nextCell).toMatchObject({ ok: true, valueRepr: "fake" });
		expect(spawns).toBe(2);
		expect(onDeath).not.toHaveBeenCalled();
	});

	it("re-queues an active cell when late closed arrives right after retireOfferTimeoutMs and transport.run()", async () => {
		let spawns = 0;
		const offerSeen = Promise.withResolvers<void>();
		const runSeen = Promise.withResolvers<void>();
		const quietFirst = new FakeChild({
			autoRun: false,
			onRun: () => {
				runSeen.resolve();
			},
		});
		quietFirst.stdin.on("data", (chunk) => {
			for (const line of String(chunk).split("\n").filter(Boolean)) {
				const decoded = decodeBridgeFrame(`${line}\n`);
				if (decoded.ok && decoded.message.type === "retire-offer") offerSeen.resolve();
			}
		});
		const second = new FakeChild();
		const queue = [quietFirst, second];
		const onDeath = vi.fn();

		const kernel = await PythonKernel.start({
			interpreterPath: "python3",
			sessionId: "k1-race-run-then-late-closed",
			cwd: process.cwd(),
			connection: { port: 1, token: "unused" },
			retireOfferTimeoutMs: 25,
			spawnProcess: () => {
				spawns += 1;
				const next = queue.shift();
				if (next === undefined) throw new Error("unexpected spawn");
				return next;
			},
			killProcessGroup: () => {},
			onDeath,
		});
		cleanups.push(() => kernel.close());

		expect(await kernel.retireIfIdle()).toBe(false);
		await offerSeen.promise;

		const runningCell = kernel.run({ cellId: "during-late-retire", code: "1 + 1" });
		await runSeen.promise;

		quietFirst.emitMessage({ type: "closed" });
		quietFirst.finish(0, null);

		const result = await runningCell;
		expect(result).toMatchObject({ ok: true, valueRepr: "fake" });
		expect(spawns).toBe(2);
		expect(onDeath).not.toHaveBeenCalled();
	});

	it("waits for #finishLateRetire cleanup before spawning replacement when a cell arrives mid-cleanup", async () => {
		let spawns = 0;
		const offerSeen = Promise.withResolvers<void>();
		const first = new OfferControllableChild(() => {
			offerSeen.resolve();
		});
		const second = new FakeChild();
		const queue = [first, second];
		const onDeath = vi.fn();

		const kernel = await PythonKernel.start({
			interpreterPath: "python3",
			sessionId: "k1-race-mid-late-cleanup",
			cwd: process.cwd(),
			connection: { port: 1, token: "unused" },
			retireOfferTimeoutMs: 25,
			spawnProcess: () => {
				spawns += 1;
				const next = queue.shift();
				if (next === undefined) throw new Error("unexpected spawn");
				return next;
			},
			killProcessGroup: () => {},
			onDeath,
		});
		cleanups.push(() => kernel.close());

		expect(await kernel.retireIfIdle()).toBe(false);
		await offerSeen.promise;

		first.emitMessage({ type: "closed" });
		const pendingCell = kernel.run({ cellId: "arrived-mid-cleanup", code: "3 + 3" });
		expect(spawns).toBe(1);

		first.finish(0, null);
		const result = await pendingCell;
		expect(result).toMatchObject({ ok: true, valueRepr: "fake" });
		expect(spawns).toBe(2);
		expect(onDeath).not.toHaveBeenCalled();
	});
});
