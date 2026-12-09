/**
 * senpi#5369 / #7311: the shared kill-guard registry an OLDER engine copy pinned has no `held()`, so it cannot say which
 * layer a holder holds for an agent dir. A kernel's environment then takes this copy's own record for that dir, and
 * refuses with a logged reason when this copy holds none; it never takes another session's (the active) layer instead.
 * The older registry must be pinned before any copy of runtime.ts loads, so it lives in its own file (own realm slot).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

type RuntimeModule = typeof import("../../src/core/kill-guard/runtime.ts");

const roots: string[] = [];
afterAll(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	roots.push(dir);
	return dir;
}

/** The v1 registry as a copy before senpi#5369 built it: `activate`, `release`, `active`, and no `held`. */
function pinOlderRegistry(): void {
	const installed = new Map<string, unknown>();
	const holders = new Map<object, unknown>();
	const older = Object.freeze({
		activate: (holder: object, agentDir: string, make: (first: unknown) => unknown) => {
			let runtime = installed.get(agentDir);
			if (runtime === undefined) {
				runtime = make([...installed.values()][0]);
				installed.set(agentDir, runtime);
			}
			holders.delete(holder);
			holders.set(holder, runtime);
			return runtime;
		},
		release: (holder: object) => {
			holders.delete(holder);
		},
		active: () => {
			let active: unknown;
			for (const runtime of holders.values()) active = runtime;
			return active;
		},
	});
	Object.defineProperty(globalThis, Symbol.for("@code-yeongyu/senpi/kill-guard/v1"), {
		value: older,
		writable: false,
		configurable: false,
		enumerable: false,
	});
}

const load = async (): Promise<RuntimeModule> => import("../../src/core/kill-guard/runtime.ts");
const protectedPids = () => [process.pid];

describe.skipIf(process.platform === "win32")("kill-guard layer under an older copy's registry (senpi#7311)", () => {
	let a: RuntimeModule;
	let b: RuntimeModule;
	beforeAll(async () => {
		pinOlderRegistry();
		a = await load();
		vi.resetModules();
		b = await load();
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("loads two copies that both adopted the older registry", () => {
		expect(a.activeKillGuardEnvironment).not.toBe(b.activeKillGuardEnvironment);
	});

	it("refuses, and says why, when this copy holds no layer for the agent dir and another dir's layer is active", () => {
		const first = tempDir("x7311-old-1-");
		const second = tempDir("x7311-old-2-");
		const [h1, h2] = [{}, {}];
		a.activateKillGuardRuntime({ holder: h1, agentDir: first, protectedPids });
		const r2 = a.activateKillGuardRuntime({ holder: h2, agentDir: second, protectedPids });
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

		expect(() => b.activeKillGuardEnvironment({ PATH: "" }, first)).toThrow(
			/refusing the runtime layer for .*x7311-old-1-/,
		);
		expect(stderr).toHaveBeenCalledWith(expect.stringContaining("the shared registry predates held()"));
		expect(b.activeKillGuardEnvironment({ PATH: "" }).BASH_ENV).toBe(r2?.bashEnv);
		a.releaseKillGuardRuntime(h1);
		a.releaseKillGuardRuntime(h2);
	});

	it("takes this copy's own record for the agent dir, and refuses once this copy releases it", () => {
		const first = tempDir("x7311-own-1-");
		const second = tempDir("x7311-own-2-");
		const [h1, h2] = [{}, {}];
		const r1 = b.activateKillGuardRuntime({ holder: h1, agentDir: first, protectedPids });
		const r2 = a.activateKillGuardRuntime({ holder: h2, agentDir: second, protectedPids });
		vi.spyOn(process.stderr, "write").mockImplementation(() => true);

		expect(b.activeKillGuardEnvironment({ PATH: "" }, first).BASH_ENV).toBe(r1?.bashEnv);
		expect(a.activeKillGuardEnvironment({ PATH: "" }, second).BASH_ENV).toBe(r2?.bashEnv);
		expect(() => b.activeKillGuardEnvironment({ PATH: "" }, second)).toThrow(/refusing the runtime layer/);
		b.releaseKillGuardRuntime(h1);
		expect(() => b.activeKillGuardEnvironment({ PATH: "" }, first)).toThrow(/refusing the runtime layer/);
		a.releaseKillGuardRuntime(h2);
	});
});
