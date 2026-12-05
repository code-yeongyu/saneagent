// An embedding app hands the engine names only the engine may use (SENPI_ENGINE_ONLY_ENV). The kernels the eval
// extension starts, and every child they start, must not inherit them; the engine's own process.env keeps them.
// The list is read once when the engine loads, so this file sets it before any import.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createRuntime } from "../src/extension/runtime-factory.ts";
import type { CodemodeSessionManager } from "../src/extension/session-manager.ts";
import { resolveJsIsolation } from "../src/config/feature-settings.ts";
import { defaultCodemodeSettings } from "../src/config/settings.ts";
import { createCodemodeSessionManager } from "../src/extension/session-manager.ts";
import type { InterpreterAvailability } from "../src/interpreters/detect.ts";
import { type InheritedEnvironment, inheritedEnvironmentDelta } from "../src/kernels/session-env.ts";
import { fakeExtensionContext } from "./eval/fakes.ts";
import { hasPython3, liveKernel, runCell } from "./py-kernel/fixtures.ts";

const SECRET = vi.hoisted(() => {
	const value = "/synthetic/engine-only.sock";
	process.env.SENPI_ENGINE_ONLY_ENV = " X_SECRET_SOCKET ,not-a-name";
	process.env.X_SECRET_SOCKET = value;
	process.env.ENGINE_ONLY_KEEP = "keep";
	return value;
});

const JS_ONLY: InterpreterAvailability = {
	js: { enabled: true, detected: { ok: true, path: "node", version: "v24" } },
	py: { enabled: false, detected: { ok: false } },
	rb: { enabled: false, detected: { ok: false } },
	jl: { enabled: false, detected: { ok: false } },
};

const directories: string[] = [];

afterAll(async () => {
	await Promise.all(directories.map((directory) => rm(directory, { recursive: true, force: true })));
	delete process.env.SENPI_ENGINE_ONLY_ENV;
	delete process.env.X_SECRET_SOCKET;
	delete process.env.ENGINE_ONLY_KEEP;
});

const inertManager: CodemodeSessionManager = {
	getKernel: async () => {
		throw new Error("no kernel in this test");
	},
	dispose: async () => {},
	complete: async () => ({ text: "", details: { model: "fake/fake", structured: false } }),
};

async function runtimeInheritedEnv(): Promise<InheritedEnvironment> {
	let inherited: InheritedEnvironment | undefined;
	const directory = await mkdtemp(join(tmpdir(), "senpi-engine-only-env-"));
	directories.push(directory);
	const base = fakeExtensionContext();
	await createRuntime(
		{
			getActiveTools: () => ["eval"],
			getAllTools: () => [{ name: "eval" }],
			executeTool: async () => {
				throw new Error("no tools in this test");
			},
		},
		{
			...base,
			cwd: directory,
			agentDir: directory,
			sessionManager: {
				...base.sessionManager,
				getSessionId: () => "engine-only-env",
				getSessionFile: () => undefined,
			},
		},
		{ sessionId: "engine-only-env" },
		async () => ({ text: "", details: { model: "fake/fake", structured: false } }),
		{
			createSessionManager: (options) => {
				inherited = options.inheritedEnv;
				return inertManager;
			},
		},
	);
	if (inherited === undefined) throw new Error("the runtime handed its kernels no inherited environment");
	return inherited;
}

const READ_ENV = [
	"const cp = process.getBuiltinModule('node:child_process');",
	"const names = ['X_SECRET_SOCKET', 'SENPI_ENGINE_ONLY_ENV', 'ENGINE_ONLY_KEEP'];",
	"const child = cp.execFileSync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(' + JSON.stringify(names) + '.map((n) => process.env[n] ?? null)))'], { encoding: 'utf8' });",
	"const fs = process.getBuiltinModule('node:fs');",
	"const launchEnviron = process.platform === 'linux' ? fs.readFileSync('/proc/self/environ', 'utf8').split('\\0').some((entry) => entry.startsWith('X_SECRET_SOCKET=')) : 'n/a';",
	`return { separateProcess: process.pid !== ${process.pid}, launchEnviron, cell: names.map((n) => process.env[n] ?? null), child: JSON.parse(child) };`,
].join("\n");
const WITHHELD_VIEW = [null, null, "keep"];

describe("engine-only environment names never reach eval kernels", () => {
	it("withholds the listed name and the list variable, keeps the rest, and leaves the engine's env alone", async () => {
		const env = (await runtimeInheritedEnv())();

		expect(env.X_SECRET_SOCKET).toBeUndefined();
		expect(env.SENPI_ENGINE_ONLY_ENV).toBeUndefined();
		expect(env.ENGINE_ONLY_KEEP).toBe("keep");
		expect(process.env.X_SECRET_SOCKET).toBe(SECRET);
		expect(inheritedEnvironmentDelta(process.env, env).removedEnv).toEqual(
			expect.arrayContaining(["X_SECRET_SOCKET", "SENPI_ENGINE_ONLY_ENV"]),
		);
	});

	// A worker or inline kernel shares the engine's process, whose launch environment (/proc/self/environ) still holds
	// the names whatever its process.env view says, so an engine-only list forces process isolation.
	it("forces process isolation over a worker setting and a worker env flag", () => {
		const workerSettings = { ...defaultCodemodeSettings, isolation: { js: "worker" as const } };

		expect(resolveJsIsolation(workerSettings, { SENPI_CODEMODE_JS_ISOLATION: "worker" })).toBe("process");
		expect(
			resolveJsIsolation(
				workerSettings,
				{ SENPI_CODEMODE_JS_ISOLATION: "worker" },
				{ executable: "bun", platform: "linux" },
			),
		).toBe("worker");
	});

	it("a worker-configured session runs JS cells in their own process, where no channel reads them", async () => {
		vi.stubEnv("SENPI_CODEMODE_JS_ISOLATION", "worker");
		const manager = await createCodemodeSessionManager({
			sessionId: `engine-only-${crypto.randomUUID()}`,
			cwd: process.cwd(),
			settings: { ...defaultCodemodeSettings, isolation: { js: "worker" } },
			availability: JS_ONLY,
			inheritedEnv: await runtimeInheritedEnv(),
			executeTool: async () => ({ content: [{ type: "text", text: "" }], details: {} }),
			complete: async () => {
				throw new Error("completion is not exercised in this test");
			},
		});
		try {
			const kernel = await manager.getKernel("js", () => {});
			const result = await kernel.run({ cellId: `cell-${crypto.randomUUID()}`, code: READ_ENV, timeoutMs: 25_000 });

			expect(result.ok).toBe(true);
			const seen: unknown = JSON.parse(result.ok ? (result.valueRepr ?? "null") : "null");
			expect(seen).toEqual({
				separateProcess: true,
				launchEnviron: process.platform === "linux" ? false : "n/a",
				cell: WITHHELD_VIEW,
				child: WITHHELD_VIEW,
			});
		} finally {
			await manager.dispose();
		}
	});

	it("a Python cell cannot read them", async (context) => {
		if (!(await hasPython3())) context.skip("python3 is not installed");
		const kernel = await liveKernel({ inheritedEnv: await runtimeInheritedEnv() });
		try {
			const result = await runCell(
				kernel,
				"import os\n'|'.join(os.environ.get(n, 'unset') for n in ('X_SECRET_SOCKET', 'SENPI_ENGINE_ONLY_ENV', 'ENGINE_ONLY_KEEP'))",
			);
			expect(result.ok).toBe(true);
			expect(result.ok ? result.valueRepr : "").toContain("unset|unset|keep");
		} finally {
			await kernel.close();
		}
	});
});
