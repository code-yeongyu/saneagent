import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PYTHON_RETIRE_IDLE_MINUTES, parkWhenIdle } from "../src/extension/idle-parking-kernel.ts";
import { ReplaceableKernel } from "../src/extension/kernel-replacement.ts";
import { createInterpreterDetector } from "../src/interpreters/detect.ts";
import { PythonKernel } from "../src/kernels/py/kernel.ts";
import type { EvalKernel, EvalKernelResult, EvalKernelRunInput } from "../src/tool/types.ts";

const MINUTE = 60_000;
const MIB = 1024 * 1024;
const detected = await createInterpreterDetector().detect("py");

const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
	vi.useRealTimers();
	await Promise.allSettled(cleanups.splice(0).map((fn) => fn()));
});

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function offeringFake(
	id: number,
): EvalKernel & { readonly retireIfIdle: ReturnType<typeof vi.fn<() => Promise<boolean>>> } {
	return {
		run: async (input: EvalKernelRunInput): Promise<EvalKernelResult> => ({
			type: "result",
			cellId: input.cellId,
			ok: true,
			valueRepr: String(id),
			durationMs: 1,
		}),
		cancelQueued: () => false,
		interrupt: async () => ({ stateRetained: Promise.resolve(true) }),
		queueSnapshot: () => ({ activeCellId: null, queuedCellIds: [] }),
		deliverToolReply: () => {},
		reset: async () => {},
		close: async () => {},
		retireIfIdle: vi.fn<() => Promise<boolean>>(async () => false),
	};
}

async function startRealPython(
	options: { readonly gcWatermarkBytes?: number; readonly noticeBytes?: number } = {},
): Promise<PythonKernel> {
	if (!detected.ok) throw new Error("python unavailable");
	const kernel = await PythonKernel.start({
		interpreterPath: detected.path,
		sessionId: `py-idle-retire-${crypto.randomUUID()}`,
		cwd: process.cwd(),
		connection: { port: 1, token: "unused" },
		...(options.noticeBytes === undefined
			? {}
			: {
					memory: {
						gcWatermarkBytes: options.gcWatermarkBytes ?? 0,
						noticeBytes: options.noticeBytes,
						ceilingBytes: 0,
					},
				}),
	});
	cleanups.push(() => kernel.close());
	return kernel;
}

describe("Python idle kernel retirement and GC/trim (K1, #8072)", () => {
	it("offers idle retirement after 10 minutes for Python by default while keeping 30 minutes for JS", async () => {
		vi.useFakeTimers();
		expect(DEFAULT_PYTHON_RETIRE_IDLE_MINUTES).toBe(10);

		const pyKernel = offeringFake(1);
		const jsKernel = offeringFake(2);
		const wrappedPy = parkWhenIdle("py", undefined, pyKernel, async () => offeringFake(3));
		const wrappedJs = parkWhenIdle("js", undefined, jsKernel, async () => offeringFake(4));
		cleanups.push(
			() => wrappedPy.close(),
			() => wrappedJs.close(),
		);

		await vi.advanceTimersByTimeAsync(10 * MINUTE - 1);
		expect(pyKernel.retireIfIdle).not.toHaveBeenCalled();
		expect(jsKernel.retireIfIdle).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(1);
		expect(pyKernel.retireIfIdle).toHaveBeenCalledTimes(1);
		expect(jsKernel.retireIfIdle).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(20 * MINUTE);
		expect(jsKernel.retireIfIdle).toHaveBeenCalledTimes(1);
	});

	it.runIf(detected.ok)(
		"retires an idle Python subprocess with 0 user globals and nothing live after 10 minutes, leaving no process behind",
		async () => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const startPy = async (lifecycle: Parameters<Parameters<typeof ReplaceableKernel.create>[1]>[0]) => {
				if (!detected.ok) throw new Error("python unavailable");
				return await PythonKernel.start({
					interpreterPath: detected.path,
					sessionId: `py-idle-empty-${crypto.randomUUID()}`,
					cwd: process.cwd(),
					connection: { port: 1, token: "unused" },
					...lifecycle,
				});
			};
			const first = await ReplaceableKernel.create("py", startPy);
			const parked = parkWhenIdle("py", undefined, first, async () => await ReplaceableKernel.create("py", startPy));
			cleanups.push(() => parked.close());

			const pidRes = await parked.run({ cellId: "pid-1", code: "__import__('os').getpid()" });
			expect(pidRes.ok).toBe(true);
			if (!pidRes.ok) throw new Error(pidRes.error.message);
			expect(pidRes.globalCount).toBe(0);
			const pidBefore = Number(pidRes.valueRepr);
			expect(Number.isInteger(pidBefore)).toBe(true);
			expect(isPidAlive(pidBefore)).toBe(true);

			await vi.advanceTimersByTimeAsync(10 * MINUTE);
			await vi.waitFor(() => {
				expect(isPidAlive(pidBefore)).toBe(false);
			});

			const nextRes = await parked.run({ cellId: "pid-2", code: "__import__('os').getpid()" });
			expect(nextRes.ok).toBe(true);
			if (!nextRes.ok) throw new Error(nextRes.error.message);
			expect(nextRes.kernelState).toBe("restarted");
			const pidAfter = Number(nextRes.valueRepr);
			expect(pidAfter).not.toBe(pidBefore);
			expect(isPidAlive(pidAfter)).toBe(true);
		},
	);

	it.runIf(detected.ok)(
		"keeps a Python subprocess alive when user globals exist, and retires once those globals are deleted",
		async () => {
			const kernel = await startRealPython();
			const first = await kernel.run({ cellId: "set", code: "x = 42; __import__('os').getpid()" });
			expect(first.ok).toBe(true);
			if (!first.ok) throw new Error(first.error.message);
			expect(first.globalCount).toBe(1);
			const pid = Number(first.valueRepr);

			expect(await kernel.retireIfIdle()).toBe(false);
			expect(isPidAlive(pid)).toBe(true);

			const kept = await kernel.run({ cellId: "read", code: "x" });
			expect(kept).toMatchObject({ ok: true, valueRepr: "42" });

			await kernel.run({ cellId: "drop", code: "del x" });
			expect(await kernel.retireIfIdle()).toBe(true);
			expect(isPidAlive(pid)).toBe(false);
		},
	);

	it.runIf(detected.ok)(
		"declines Python retirement while a live background thread exists even with 0 user globals",
		async () => {
			const kernel = await startRealPython();
			const started = await kernel.run({
				cellId: "bg-thread",
				code: [
					"(lambda t, e:",
					"  (setattr(t, '_k1_ev', e),",
					"   t.Thread(target=e.wait, daemon=True).start(),",
					"   __import__('os').getpid())[-1]",
					")(__import__('threading'), __import__('threading').Event())",
				].join("\n"),
			});
			expect(started.ok).toBe(true);
			if (!started.ok) throw new Error(started.error.message);
			expect(started.globalCount).toBe(0);
			const pid = Number(started.valueRepr);

			expect(await kernel.retireIfIdle()).toBe(false);
			expect(isPidAlive(pid)).toBe(true);

			await kernel.run({
				cellId: "stop-thread",
				code: "(__import__('threading')._k1_ev.set(), [t.join(2) for t in __import__('threading').enumerate() if t.name.startswith('Thread-')]) and None",
			});
			expect(await kernel.retireIfIdle()).toBe(true);
			expect(isPidAlive(pid)).toBe(false);
		},
	);

	it.runIf(detected.ok)(
		"runs GC and malloc_trim before emitting a Python memory notice so reclaimable garbage suppresses false notices",
		async () => {
			const kernel = await startRealPython({ gcWatermarkBytes: 0, noticeBytes: 48 * MIB });
			const cell = await kernel.run({
				cellId: "cyclic-garbage",
				code: [
					"def _burst():",
					"    chunk = []",
					"    for _ in range(300):",
					"        a = [bytearray(256 * 1024)]",
					"        a.append(a)",
					"        chunk.append(a)",
					"_burst()",
					"del _burst",
					"'done'",
				].join("\n"),
			});

			expect(cell).toMatchObject({ ok: true, valueRepr: "'done'" });
			expect(cell.memory?.gcRan).toBe(true);
			expect(cell.memory?.notice).toBeUndefined();
			expect(cell.memory?.liveBytes ?? 0).toBeLessThan(48 * MIB);
		},
	);

	it.runIf(detected.ok)(
		"runs trim_idle (GC) when a retire-offer is declined due to user globals, and declines on asyncio tasks, child processes, and @tool",
		async () => {
			const kernel = await startRealPython();
			const setup = await kernel.run({
				cellId: "cyclic-ref",
				code: [
					"import weakref, gc",
					"class _Box:",
					"    pass",
					"def _make_cycle():",
					"    a = _Box()",
					"    a.self = a",
					"    return weakref.ref(a)",
					"gc.disable()",
					"ref = _make_cycle()",
					"del _make_cycle, _Box",
					"ref() is not None",
				].join("\n"),
			});
			expect(setup).toMatchObject({ ok: true, valueRepr: "True" });

			expect(await kernel.retireIfIdle()).toBe(false);
			const afterTrim = await kernel.run({ cellId: "check-gc", code: "gc.enable(); ref() is None" });
			expect(afterTrim).toMatchObject({ ok: true, valueRepr: "True" });

			const toolKernel = await startRealPython();
			const definedTool = await toolKernel.run({
				cellId: "def-tool",
				code: "@tool\ndef ping() -> str:\n    return 'pong'\ndel ping",
			});
			expect(definedTool.ok).toBe(true);
			expect(await toolKernel.retireIfIdle()).toBe(false);

			const asyncKernel = await startRealPython();
			await asyncKernel.run({
				cellId: "start-asyncio",
				code: "(__import__('asyncio').get_running_loop().call_later(60, lambda: None)) and None",
			});
			expect(await asyncKernel.retireIfIdle()).toBe(false);

			const childKernel = await startRealPython();
			const spawnChild = await childKernel.run({
				cellId: "spawn-child",
				code: "__import__('subprocess').Popen([__import__('sys').executable, '-c', 'import time; time.sleep(10)']) and None",
			});
			expect(spawnChild.ok).toBe(true);
			expect(spawnChild.globalCount).toBe(0);
			expect(await childKernel.retireIfIdle()).toBe(false);
		},
	);
});
