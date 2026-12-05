import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeBridgeFrame } from "../src/bridge/protocol.ts";
import { type CodemodeSettings, defaultCodemodeSettings } from "../src/config/settings.ts";
import { IdleParkingKernel } from "../src/extension/idle-parking-kernel.ts";
import { KernelGlobalsLedger } from "../src/extension/kernel-globals-ledger.ts";
import { ReplaceableKernel } from "../src/extension/kernel-replacement.ts";
import { type CodemodeSessionManager, createCodemodeSessionManager } from "../src/extension/session-manager.ts";
import type { InterpreterAvailability } from "../src/interpreters/detect.ts";
import { JavaScriptKernel } from "../src/kernels/js/context-manager.ts";
import { MAX_LOST_LOADED_PATHS, replacedKernelNotice, restartNotice } from "../src/kernels/shared/kernel-death.ts";
import { createEvalTool } from "../src/tool/eval-tool.ts";
import { fakeExtensionContext } from "./eval/fakes.ts";
import { FakeChild } from "./py-kernel/fixtures.ts";
import { PythonKernel } from "../src/kernels/py/kernel.ts";

const jsAvailability: InterpreterAvailability = {
	js: { enabled: true, detected: { ok: true, path: "node", version: "24" } },
	py: { enabled: false, detected: { ok: false } },
	rb: { enabled: false, detected: { ok: false } },
	jl: { enabled: false, detected: { ok: false } },
};

const jsOnlyEnabled = { js: true, py: false, rb: false, jl: false } as const;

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
	const dir = mkdtempSync(join(tmpdir(), "codemode-k3-load-paths-"));
	dirs.push(dir);
	return dir;
}

async function makeJsSession(
	artifactsDir: string,
	settings: CodemodeSettings = defaultCodemodeSettings,
): Promise<CodemodeSessionManager> {
	const manager = await createCodemodeSessionManager({
		sessionId: "k3-load-paths",
		cwd: artifactsDir,
		artifactsDir,
		settings,
		availability: jsAvailability,
		executeTool: async () => ({ content: [{ type: "text", text: "" }], details: {} }),
		complete: async () => {
			throw new Error("completion is not exercised here");
		},
	});
	managers.push(manager);
	return manager;
}

describe("kernel loss notices remember recent succeeded %load paths (K3, #8072)", () => {
	it("caps remembered %load paths at the 12 most recent in recency order, ignoring failed loads and ordinary cells", async () => {
		expect(MAX_LOST_LOADED_PATHS).toBe(12);
		const ledger = KernelGlobalsLedger.inMemory();

		for (let i = 1; i <= 15; i += 1) {
			const name = `script-${String(i).padStart(2, "0")}.js`;
			ledger.observe(
				{ type: "result", cellId: `ok-${i}`, ok: true, durationMs: 1, globalNames: [], globalCount: 0 },
				name,
			);
		}
		ledger.observe(
			{ type: "result", cellId: "fail", ok: false, error: { message: "boom" }, durationMs: 1 },
			"broken.js",
		);
		ledger.observe(
			{ type: "result", cellId: "repeat", ok: true, durationMs: 1, globalNames: ["alpha"], globalCount: 1 },
			"script-05.js",
		);
		ledger.observe({
			type: "result",
			cellId: "plain",
			ok: true,
			durationMs: 1,
			globalNames: ["alpha", "beta"],
			globalCount: 2,
		});

		const lost = ledger.takeLost();
		expect(lost.loadedPaths).toHaveLength(12);
		expect(lost.loadedPaths?.[0]).toBe("script-04.js");
		expect(lost.loadedPaths?.[11]).toBe("script-05.js");
		expect(lost.loadedPaths).not.toContain("script-01.js");
		expect(lost.loadedPaths).not.toContain("script-03.js");
		expect(lost.loadedPaths).not.toContain("broken.js");

		const notice = restartNotice("js", "forced restart", lost);
		const replaced = replacedKernelNotice("js", lost);
		for (const text of [notice, replaced]) {
			expect(text).toContain("Lost: alpha, beta");
			expect(text).toContain("Loaded: script-04.js");
			expect(text).toContain("script-15.js, script-05.js");
			expect(text).not.toContain("script-03.js");
			expect(text).not.toContain("broken.js");
		}
	});

	it("records succeeded %load paths through eval tool and names them once on restart, reload, and reset", async () => {
		const dir = makeDir();
		writeFileSync(join(dir, "setup.js"), "const loadedGlobal = 42;\n");
		writeFileSync(join(dir, "side-effect.js"), "1 + 1;\n");
		writeFileSync(join(dir, "throws.js"), 'throw new Error("bad load");\n');

		const manager1 = await makeJsSession(dir);
		const tool1 = createEvalTool({
			kernelManager: manager1,
			enabledLanguages: jsOnlyEnabled,
			cellTimeoutSeconds: 30,
			settings: defaultCodemodeSettings,
			artifactsDir: dir,
			executeTool: async () => ({ content: [{ type: "text", text: "" }], details: {} }),
		});
		const ctx = { ...fakeExtensionContext(), cwd: dir };

		const r1 = await tool1.execute(
			"c1",
			{ language: "js", code: "%load setup.js", summary: "load setup" },
			undefined,
			undefined,
			ctx,
		);
		expect(r1.details.isError).toBeUndefined();
		const r2 = await tool1.execute(
			"c2",
			{ language: "js", code: "%load throws.js", summary: "load broken" },
			undefined,
			undefined,
			ctx,
		);
		expect(r2.details.isError).toBe(true);
		const r3 = await tool1.execute(
			"c3",
			{ language: "js", code: "%load missing.js", summary: "load missing" },
			undefined,
			undefined,
			ctx,
		);
		expect(r3.details.isError).toBe(true);
		const r4 = await tool1.execute(
			"c4",
			{ language: "js", code: "%load side-effect.js", summary: "load side effect" },
			undefined,
			undefined,
			ctx,
		);
		expect(r4.details.isError).toBeUndefined();
		await manager1.dispose();

		const manager2 = await makeJsSession(dir);
		const tool2 = createEvalTool({
			kernelManager: manager2,
			enabledLanguages: jsOnlyEnabled,
			cellTimeoutSeconds: 30,
			settings: defaultCodemodeSettings,
			artifactsDir: dir,
			executeTool: async () => ({ content: [{ type: "text", text: "" }], details: {} }),
		});
		const afterReload = await tool2.execute(
			"c5",
			{ language: "js", code: "return 1", summary: "after reload" },
			undefined,
			undefined,
			ctx,
		);
		const textAfterReload = afterReload.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
		expect(textAfterReload).toContain("Lost: loadedGlobal");
		expect(textAfterReload).toContain("Loaded: setup.js, side-effect.js");
		expect(textAfterReload).not.toContain("throws.js");
		expect(textAfterReload).not.toContain("missing.js");

		const later = await tool2.execute(
			"c6",
			{ language: "js", code: "return 2", summary: "second cell" },
			undefined,
			undefined,
			ctx,
		);
		const textLater = later.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
		expect(textLater).not.toContain("Loaded:");

		await tool2.execute(
			"c7",
			{ language: "js", code: "%load side-effect.js", summary: "reload once" },
			undefined,
			undefined,
			ctx,
		);
		await tool2.execute(
			"c8",
			{ language: "js", code: "return 3", reset: true, summary: "explicit reset" },
			undefined,
			undefined,
			ctx,
		);
		await manager2.dispose();

		const manager3 = await makeJsSession(dir);
		const kernel3 = await manager3.getKernel("js", () => undefined);
		const afterReset = await kernel3.run({ cellId: "c9", code: "return 4" });
		expect(afterReset.notice).toBeUndefined();
	});

	it("names loaded %load paths even when 0 user globals were defined on forced JS restart and idle-park restart", async () => {
		const dir = makeDir();
		const kernel = new JavaScriptKernel({
			sessionId: "k3-forced",
			cwd: dir,
			parallelPoolWidth: 1,
			interruptBounds: { ackMs: 50, graceMs: 50, terminateDeadlineMs: 2_000 },
		});
		kernels.push(kernel);

		const loaded = await kernel.run({ cellId: "load", code: "1 + 1", loadedPath: "init-only.js" });
		expect(loaded.ok).toBe(true);
		expect(loaded.globalCount).toBe(0);

		const hung = await kernel.run({ cellId: "hang", code: "while (true) {}", timeoutMs: 40 });
		expect(hung.ok).toBe(false);

		const after = await kernel.run({ cellId: "after", code: "return 1" });
		expect(after.kernelState).toBe("restarted");
		expect(after.notice).toContain("Loaded: init-only.js");

		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const parkDir = makeDir();
		const settings: CodemodeSettings = {
			...defaultCodemodeSettings,
			memory: { ...defaultCodemodeSettings.memory, idleParkMinutes: 1 },
		};
		const session = await makeJsSession(parkDir, settings);
		const parkedKernel = await session.getKernel("js", () => undefined);
		await parkedKernel.run({ cellId: "p-load", code: "1 + 1", loadedPath: "parked-script.js" });

		await vi.advanceTimersByTimeAsync(60_000);
		const afterPark = await parkedKernel.run({ cellId: "p-after", code: "return 1" });
		expect(afterPark.kernelState).toBe("restarted");
		expect(afterPark.notice).toContain("Loaded: parked-script.js");
		expect(afterPark.notice).not.toContain("session reload, host restart, or resume");
	});

	it("names succeeded %load paths when a Python ReplaceableKernel dies and restarts", async () => {
		const dir = makeDir();
		const first = new FakeChild({ autoRun: true });
		const second = new FakeChild({ autoRun: true });
		const queue = [first, second];
		const ledger = await KernelGlobalsLedger.open(dir, "py");
		const kernel = await ReplaceableKernel.create(
			"py",
			async (lifecycle) => {
				const child = queue.shift();
				if (child === undefined) throw new Error("unexpected spawn");
				return await PythonKernel.start({
					interpreterPath: "python3",
					sessionId: "k3-py",
					cwd: dir,
					connection: { port: 1, token: "unused" },
					spawnProcess: () => child,
					killProcessGroup: () => {},
					...lifecycle,
				});
			},
			{ ledger },
		);
		try {
			const res = await kernel.run({ cellId: "py-load", code: "1 + 1", loadedPath: "helpers.py" });
			expect(res.ok).toBe(true);

			first.finish(null, "SIGKILL");
			const after = await kernel.run({ cellId: "py-after", code: "2 + 2" });
			expect(after.kernelState).toBe("restarted");
			expect(after.notice).toContain("Loaded: helpers.py");
		} finally {
			await kernel.close();
		}
	});

	it("clears IdleParkingKernel loaded paths when an inner kernel restarts on its own before the next idle park", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		let call = 0;
		const makeInner = (restartedOnSecond: boolean) => ({
			run: async (input: { readonly cellId: string }) => {
				call += 1;
				if (restartedOnSecond && call === 2) {
					return {
						type: "result" as const,
						cellId: input.cellId,
						ok: true as const,
						durationMs: 1,
						globalNames: [],
						globalCount: 0,
						kernelState: "restarted" as const,
						notice: "[js kernel was restarted after forced restart; every global is lost. Loaded: old.js]",
					};
				}
				return {
					type: "result" as const,
					cellId: input.cellId,
					ok: true as const,
					durationMs: 1,
					globalNames: [],
					globalCount: 0,
				};
			},
			cancelQueued: () => false,
			interrupt: async () => ({ stateRetained: Promise.resolve(true) }),
			queueSnapshot: () => ({ activeCellId: null, queuedCellIds: [] }),
			deliverToolReply: () => {},
			reset: async () => {},
			close: async () => {},
		});
		const parked = new IdleParkingKernel("js", 1, makeInner(true), async () => makeInner(false));
		try {
			await parked.run({ cellId: "c1", code: "1 + 1", loadedPath: "old.js" });

			const restarted = await parked.run({ cellId: "c2", code: "2 + 2", loadedPath: "new.js" });
			expect(restarted.kernelState).toBe("restarted");
			expect(restarted.notice).toContain("Loaded: old.js");

			await vi.advanceTimersByTimeAsync(60_000);
			const afterPark = await parked.run({ cellId: "c3", code: "return 3" });
			expect(afterPark.kernelState).toBe("restarted");
			expect(afterPark.notice).toContain("Loaded: new.js");
			expect(afterPark.notice).not.toContain("old.js");
		} finally {
			await parked.close();
		}
	});

	it("discards stale shared-ledger loadedPaths across IdleParkingKernel park/restart for subprocess kernels", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const dir = makeDir();
		const sharedLedger = await KernelGlobalsLedger.open(dir, "py");
		const spawnRetiringChild = () => {
			const child = new FakeChild({ autoRun: true });
			child.stdin.on("data", (chunk) => {
				for (const line of String(chunk).split("\n").filter(Boolean)) {
					const decoded = decodeBridgeFrame(`${line}\n`);
					if (decoded.ok && decoded.message.type === "retire-offer") {
						child.emitMessage({ type: "closed" });
						child.finish(0, null);
					}
				}
			});
			return child;
		};
		const startSubprocess = async () =>
			await ReplaceableKernel.create(
				"py",
				async (lifecycle) =>
					await PythonKernel.start({
						interpreterPath: "python3",
						sessionId: "k3-shared-ledger-park",
						cwd: dir,
						connection: { port: 1, token: "unused" },
						spawnProcess: spawnRetiringChild,
						killProcessGroup: () => {},
						...lifecycle,
					}),
				{ ledger: sharedLedger },
			);
		const parked = new IdleParkingKernel("py", 1, await startSubprocess(), startSubprocess);
		try {
			await parked.run({ cellId: "py-load", code: "1", loadedPath: "helpers.py" });
			await vi.advanceTimersByTimeAsync(60_000);

			const afterPark = await parked.run({ cellId: "py-after-park", code: "2" });
			expect(afterPark.kernelState).toBe("restarted");
			expect(afterPark.notice).toContain("Loaded: helpers.py");
		} finally {
			await parked.close();
		}

		const reloadedLedger = await KernelGlobalsLedger.open(dir, "py");
		expect(reloadedLedger.takeInherited().loadedPaths).toBeUndefined();
	});

	it("clears persisted loadedPaths on disk when takeInherited() runs after an observe() without globalNames", async () => {
		const dir = makeDir();
		const session1 = await KernelGlobalsLedger.open(dir, "rb");
		session1.observe({ type: "result", cellId: "r1", ok: true, durationMs: 1 }, "helper.rb");
		await session1.flush();

		const session2 = await KernelGlobalsLedger.open(dir, "rb");
		session2.observe({ type: "result", cellId: "r2", ok: true, durationMs: 1 });
		const inherited2 = session2.takeInherited();
		expect(inherited2.loadedPaths).toEqual(["helper.rb"]);
		await session2.flush();

		const session3 = await KernelGlobalsLedger.open(dir, "rb");
		const inherited3 = session3.takeInherited();
		expect(inherited3.loadedPaths).toBeUndefined();
		expect(inherited3.count).toBe(0);
	});
});
