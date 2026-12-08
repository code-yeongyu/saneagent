import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type CodemodeSettings, defaultCodemodeSettings } from "../src/config/settings.ts";
import { type CodemodeSessionManager, createCodemodeSessionManager } from "../src/extension/session-manager.ts";
import type { InterpreterAvailability } from "../src/interpreters/detect.ts";
import { JavaScriptKernel } from "../src/kernels/js/context-manager.ts";
import { NAMED_LOST_GLOBALS, replacedKernelNotice, restartNotice } from "../src/kernels/shared/kernel-death.ts";
import { CellResultBuilder, type CellState } from "../src/tool/cell-runtime.ts";

const jsOnlyAvailability: InterpreterAvailability = {
	js: { enabled: true, detected: { ok: true, path: "node", version: "24" } },
	py: { enabled: false, detected: { ok: false } },
	rb: { enabled: false, detected: { ok: false } },
	jl: { enabled: false, detected: { ok: false } },
};

const kernels: JavaScriptKernel[] = [];
const managers: CodemodeSessionManager[] = [];
const dirs: string[] = [];

afterEach(async () => {
	vi.useRealTimers();
	await Promise.allSettled(kernels.splice(0).map((kernel) => kernel.close()));
	await Promise.allSettled(managers.splice(0).map((manager) => manager.dispose()));
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "codemode-js-globals-ledger-"));
	dirs.push(dir);
	return dir;
}

function makeKernel(
	cwd: string,
	options: { readonly artifactsDir?: string; readonly fastInterrupt?: boolean; readonly isolation?: "process" } = {},
): JavaScriptKernel {
	const kernel = new JavaScriptKernel({
		sessionId: "js-globals-ledger",
		cwd,
		parallelPoolWidth: 1,
		...(options.artifactsDir === undefined ? {} : { artifactsDir: options.artifactsDir }),
		...(options.isolation === undefined ? {} : { isolation: options.isolation }),
		...(options.fastInterrupt === true
			? { interruptBounds: { ackMs: 50, graceMs: 50, terminateDeadlineMs: 2_000 } }
			: {}),
	});
	kernels.push(kernel);
	return kernel;
}

async function makeSession(
	artifactsDir: string,
	settings: CodemodeSettings = defaultCodemodeSettings,
): Promise<CodemodeSessionManager> {
	const manager = await createCodemodeSessionManager({
		sessionId: "js-globals-ledger-session",
		cwd: artifactsDir,
		artifactsDir,
		settings,
		availability: jsOnlyAvailability,
		executeTool: async () => ({ content: [{ type: "text", text: "" }], details: {} }),
		complete: async () => {
			throw new Error("completion is not exercised here");
		},
	});
	managers.push(manager);
	return manager;
}

function cellBuilder(): CellResultBuilder {
	const state: CellState = {
		input: { language: "js", code: "1", summary: "probe" },
		startedAt: Date.now(),
		signal: new AbortController().signal,
		onUpdate: undefined,
		toolCalls: [],
		toolCallMetrics: [],
		pendingBridgeCalls: [],
		statusEvents: [],
		active: true,
		output: "",
		phase: undefined,
		error: undefined,
		durationMs: 0,
		status: "running",
	};
	return new CellResultBuilder({ headBytes: 1024, maxColumns: 1000, model: undefined, state });
}

describe("JS globals ledger and restart notices (K2, #8072)", () => {
	it("reports user globals (including shadowed bindings) without runtime or __senpi internals", async () => {
		const kernel = makeKernel(makeDir());

		const result = await kernel.run({
			cellId: "define-three",
			code: "const alpha = 1; let beta = 2; const gamma = () => 3; const log = []; globalThis.delta = 4;",
		});

		expect(result.ok).toBe(true);
		expect(result.globalNames).toEqual(["alpha", "beta", "delta", "gamma", "log"]);
		expect(result.globalCount).toBe(5);
	});

	it("skips empty-string global names so process-mode result frames stay schema-valid", async () => {
		const kernel = makeKernel(makeDir(), { isolation: "process" });

		const result = await kernel.run({
			cellId: "empty-global-name",
			code: 'globalThis[""] = 1; const named = 2; return 42;',
			timeoutMs: 10_000,
		});

		expect(result).toMatchObject({
			ok: true,
			valueRepr: "42",
			globalNames: ["named"],
			globalCount: 1,
		});
	});

	it("names lost globals after a worker-mode crash when globals were defined", async () => {
		const kernel = makeKernel(makeDir());
		await kernel.run({ cellId: "define", code: "const alpha = 1; const beta = 2; const gamma = 3;" });

		await kernel.run({
			cellId: "crash",
			code: 'setTimeout(() => { throw new Error("worker boom"); }, 0); await new Promise(() => {})',
			timeoutMs: 15_000,
		});
		const after = await kernel.run({ cellId: "after", code: "return typeof alpha" });
		const later = await kernel.run({ cellId: "later", code: "return 1" });

		expect(after).toMatchObject({
			ok: true,
			valueRepr: '"undefined"',
			kernelState: "restarted",
			lostGlobals: ["alpha", "beta", "gamma"],
		});
		expect(after.notice).toContain("js kernel was restarted");
		expect(after.notice).toContain("Lost: alpha, beta, gamma");
		expect(later.notice).toBeUndefined();
		expect(later.kernelState).toBeUndefined();
	});

	it("names lost globals after a process-mode crash when globals were defined", async () => {
		const kernel = makeKernel(makeDir(), { isolation: "process" });
		await kernel.run({ cellId: "define", code: "const alpha = 1; const beta = 2; const gamma = 3;" });

		await kernel.run({
			cellId: "crash",
			code: 'setTimeout(() => { throw new Error("process boom"); }, 0); await new Promise(() => {})',
			timeoutMs: 15_000,
		});
		const after = await kernel.run({ cellId: "after", code: "return typeof alpha" });

		expect(after).toMatchObject({
			ok: true,
			valueRepr: '"undefined"',
			kernelState: "restarted",
			lostGlobals: ["alpha", "beta", "gamma"],
		});
		expect(after.notice).toContain("js kernel was restarted");
		expect(after.notice).toContain("Lost: alpha, beta, gamma");
	});

	it("names all 3 defined globals on the first result after a forced restart and clears on the next", async () => {
		const kernel = makeKernel(makeDir(), { fastInterrupt: true });
		await kernel.run({ cellId: "define", code: "const alpha = 1; const beta = 2; const gamma = 3;" });

		const timedOut = await kernel.run({ cellId: "hang", code: "while (true) {}", timeoutMs: 40 });
		expect(timedOut.ok).toBe(false);

		const after = await kernel.run({ cellId: "after", code: "return typeof alpha" });
		const later = await kernel.run({ cellId: "later", code: "return 1" });

		expect(after).toMatchObject({
			ok: true,
			valueRepr: '"undefined"',
			kernelState: "restarted",
			lostGlobals: ["alpha", "beta", "gamma"],
		});
		expect(after.notice).toContain("js kernel was restarted");
		expect(after.notice).toContain("Lost: alpha, beta, gamma");
		expect(later.notice).toBeUndefined();
		expect(later.kernelState).toBeUndefined();
		expect(later.lostGlobals).toBeUndefined();
	});

	it("caps named lost globals at 50 and reports both remaining and total counts when more than 50 are lost", async () => {
		expect(NAMED_LOST_GLOBALS).toBe(50);
		const names = Array.from({ length: 64 }, (_, i) => `g${String(i).padStart(2, "0")}`);
		const notice = restartNotice("js", "forced restart", { names, count: 70 });
		const replaced = replacedKernelNotice("js", { names, count: 70 });

		for (const text of [notice, replaced]) {
			expect(text).toContain("g00");
			expect(text).toContain("g49");
			expect(text).not.toContain("g50");
			expect(text).toContain("and 20 more (70 total)");
		}

		const kernel = makeKernel(makeDir(), { fastInterrupt: true });
		await kernel.run({
			cellId: "define-many",
			code: "for (let i = 0; i < 60; i++) globalThis['v' + String(i).padStart(2, '0')] = i;",
		});
		await kernel.run({ cellId: "hang", code: "while (true) {}", timeoutMs: 40 });
		const after = await kernel.run({ cellId: "after", code: "return 1" });

		expect(after.kernelState).toBe("restarted");
		expect(after.lostGlobals).toHaveLength(50);
		expect(after.lostGlobals?.[0]).toBe("v00");
		expect(after.lostGlobals?.[49]).toBe("v49");
		expect(after.notice).toContain("v49");
		expect(after.notice).not.toContain("v50");
		expect(after.notice).toContain("and 10 more (60 total)");
	});

	it("names lost JS globals once after session reload, host restart, or resume, and stays silent after explicit reset", async () => {
		const artifactsDir = makeDir();
		const first = await makeSession(artifactsDir);
		const firstKernel = await first.getKernel("js", () => undefined);
		await firstKernel.run({ cellId: "define", code: "const alpha = 1; const beta = 2; const gamma = 3;" });
		await first.dispose();

		const second = await makeSession(artifactsDir);
		const secondKernel = await second.getKernel("js", () => undefined);
		const fresh = await secondKernel.run({ cellId: "fresh", code: "return 1" });
		const later = await secondKernel.run({ cellId: "later", code: "return 2" });

		expect(fresh).toMatchObject({
			ok: true,
			kernelState: "restarted",
			lostGlobals: ["alpha", "beta", "gamma"],
		});
		expect(fresh.notice).toBe(
			"[js kernel is new: this session's previous js kernel ended (session reload, host restart, or resume), so every global it held is gone. Lost: alpha, beta, gamma]",
		);
		expect(later.notice).toBeUndefined();
		expect(later.kernelState).toBeUndefined();

		await secondKernel.run({ cellId: "define-again", code: "const temp = 9;" });
		await secondKernel.reset();
		await second.dispose();

		const third = await makeSession(artifactsDir);
		const thirdKernel = await third.getKernel("js", () => undefined);
		const afterReset = await thirdKernel.run({ cellId: "after-reset", code: "return 3" });
		expect(afterReset.notice).toBeUndefined();
		expect(afterReset.kernelState).toBeUndefined();
	});

	it("announces lost JS globals once (never twice) when IdleParkingKernel restarts a parked kernel with artifactsDir", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const artifactsDir = makeDir();
		const settings: CodemodeSettings = {
			...defaultCodemodeSettings,
			memory: { ...defaultCodemodeSettings.memory, idleParkMinutes: 1 },
		};
		const session = await makeSession(artifactsDir, settings);
		const kernel = await session.getKernel("js", () => undefined);
		await kernel.run({ cellId: "define", code: "const alpha = 1; const beta = 2; const gamma = 3;" });

		await vi.advanceTimersByTimeAsync(60_000);
		const after = await kernel.run({ cellId: "after-park", code: "return typeof alpha" });
		const later = await kernel.run({ cellId: "later", code: "return 1" });

		expect(after).toMatchObject({
			ok: true,
			valueRepr: '"undefined"',
			kernelState: "restarted",
			lostGlobals: ["alpha", "beta", "gamma"],
		});
		expect(after.notice).toBe(
			"[js kernel was restarted after being idle for 1 minute with nothing running in it (memory.idleParkMinutes); every global is lost. Lost: alpha, beta, gamma]",
		);
		expect(after.notice).not.toContain("session reload, host restart, or resume");
		expect(later.notice).toBeUndefined();
		expect(later.kernelState).toBeUndefined();
	});

	it("clears persisted js-globals.json when reset() runs while idle-parked so the next cell stays silent", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const artifactsDir = makeDir();
		const settings: CodemodeSettings = {
			...defaultCodemodeSettings,
			memory: { ...defaultCodemodeSettings.memory, idleParkMinutes: 1 },
		};
		const session = await makeSession(artifactsDir, settings);
		const kernel = await session.getKernel("js", () => undefined);
		await kernel.run({ cellId: "define", code: "const alpha = 1; const beta = 2;" });

		await vi.advanceTimersByTimeAsync(60_000);
		await kernel.reset();

		const after = await kernel.run({ cellId: "after-reset", code: "return typeof alpha" });
		expect(after).toMatchObject({ ok: true, valueRepr: '"undefined"' });
		expect(after.notice).toBeUndefined();
		expect(after.kernelState).toBeUndefined();
		expect(after.lostGlobals).toBeUndefined();
		await session.dispose();

		const nextSession = await makeSession(artifactsDir, settings);
		const nextKernel = await nextSession.getKernel("js", () => undefined);
		const nextResult = await nextKernel.run({ cellId: "next-gen", code: "return 1" });
		expect(nextResult.notice).toBeUndefined();
		expect(nextResult.kernelState).toBeUndefined();
	});

	it("populates EvalToolDetails.kernel in CellResultBuilder when a kernel restarts and omits it on normal cells", async () => {
		const normal = await cellBuilder().finalize({ type: "result", cellId: "c1", ok: true, durationMs: 1 });
		expect(normal.details).not.toHaveProperty("kernel");

		const restarted = await cellBuilder().finalize({
			type: "result",
			cellId: "c2",
			ok: true,
			durationMs: 1,
			kernelState: "restarted",
			lostGlobals: ["alpha", "beta", "gamma"],
			notice: "[js kernel was restarted after forced restart; every global is lost. Lost: alpha, beta, gamma]",
		});
		expect(restarted.details.kernel).toEqual({ restarted: true, lostGlobals: ["alpha", "beta", "gamma"] });
		expect(restarted.details.kernelState).toBe("restarted");

		const lost = await cellBuilder().finalize({
			type: "result",
			cellId: "c3",
			ok: false,
			error: { message: "died" },
			durationMs: 1,
			kernelState: "lost",
		});
		expect(lost.details.kernel).toEqual({ restarted: false, lostGlobals: [] });
	});
});
