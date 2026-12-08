import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startBridgeServer } from "../src/bridge/http-server.ts";
import { defaultCodemodeSettings } from "../src/config/settings.ts";
import { LazyBridge } from "../src/extension/lazy-bridge.ts";
import { createCodemodeSessionManager } from "../src/extension/session-manager.ts";
import type { InterpreterAvailability } from "../src/interpreters/detect.ts";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const jsOnlyAvailability: InterpreterAvailability = {
	js: { enabled: true, detected: { ok: true, path: "node", version: "24.0.0" } },
	py: { enabled: false, detected: { ok: false } },
	rb: { enabled: false, detected: { ok: false } },
	jl: { enabled: false, detected: { ok: false } },
};

describe("L11 lazy bridge HTTP server (senpi#8072)", () => {
	it("opens zero listening bridge sockets during a JS-only session", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "senpi-l11-js-"));
		tempDirs.push(cwd);
		let bridgeStarts = 0;

		const manager = await createCodemodeSessionManager({
			sessionId: "l11-js-only",
			cwd,
			settings: defaultCodemodeSettings,
			availability: jsOnlyAvailability,
			executeTool: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
			complete: async () => {
				throw new Error("unused");
			},
			startBridge: async (options) => {
				bridgeStarts += 1;
				return await startBridgeServer(options);
			},
		});

		try {
			expect(bridgeStarts).toBe(0);
			expect(manager.bridgeEndpoint?.()).toBeUndefined();
			const jsKernel = await manager.getKernel("js", () => {});
			const run = await jsKernel.run({ cellId: "c1", code: "1 + 1" });
			expect(run.ok).toBe(true);
			expect(bridgeStarts).toBe(0);
			expect(manager.bridgeEndpoint?.()).toBeUndefined();
		} finally {
			await manager.dispose();
		}
	});

	it("starts the bridge HTTP server lazily once when ensureBridgeEndpoint is requested", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "senpi-l11-lazy-"));
		tempDirs.push(cwd);
		let bridgeStarts = 0;

		const manager = await createCodemodeSessionManager({
			sessionId: "l11-lazy",
			cwd,
			settings: defaultCodemodeSettings,
			availability: jsOnlyAvailability,
			executeTool: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
			complete: async () => {
				throw new Error("unused");
			},
			startBridge: async (options) => {
				bridgeStarts += 1;
				return await startBridgeServer(options);
			},
		});

		try {
			expect(bridgeStarts).toBe(0);
			const ep1 = await manager.ensureBridgeEndpoint?.();
			const ep2 = await manager.ensureBridgeEndpoint?.();
			expect(bridgeStarts).toBe(1);
			expect(ep1?.port).toBeGreaterThan(0);
			expect(ep2).toEqual(ep1);
		} finally {
			await manager.dispose();
		}
	});

	it("propagates handle.close() rejection when close() races an in-flight ensure()", async () => {
		let resolveStart!: (handle: { port: number; token: string; close: () => Promise<void> }) => void;
		const bridge = new LazyBridge(
			() => ({
				onCall: async () => undefined,
				onEmit: async () => undefined,
				onCompletion: async () => ({ content: "" }),
			}),
			() =>
				new Promise((resolve) => {
					resolveStart = resolve;
				}),
		);

		const ensurePromise = bridge.ensure();
		const closePromise = bridge.close();
		resolveStart({
			port: 12345,
			token: "tok",
			close: async () => {
				throw new Error("bridge-close-failed");
			},
		});

		await expect(ensurePromise).rejects.toThrow("bridge-close-failed");
		await expect(closePromise).rejects.toThrow("bridge-close-failed");
	});
});
