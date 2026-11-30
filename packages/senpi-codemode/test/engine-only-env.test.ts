// An embedding app hands the engine names only the engine may use (SENPI_ENGINE_ONLY_ENV). The kernels the eval
// extension starts, and every child they start, must not inherit them; the engine's own process.env keeps them.
// The list is read once when the engine loads, so this file sets it before any import.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createRuntime } from "../src/extension/runtime-factory.ts";
import type { CodemodeSessionManager } from "../src/extension/session-manager.ts";
import { JavaScriptKernel } from "../src/kernels/js/context-manager.ts";
import { resolveJavaScriptProcessCommand, runtimeNameOf } from "../src/kernels/js/process-worker.ts";
import { type InheritedEnvironment, inheritedEnvironmentDelta } from "../src/kernels/session-env.ts";
import { fakeExtensionContext } from "./eval/fakes.ts";
import { NO_CELL_DEADLINE, parseJavaScriptResult, runJavaScriptCell } from "./eval/js-kernel-harness.ts";
import { closeProcessFixtures, kernels } from "./js-process-fixtures.ts";
import { hasPython3, liveKernel, runCell } from "./py-kernel/fixtures.ts";

const SECRET = vi.hoisted(() => {
	const value = "/synthetic/engine-only.sock";
	process.env.SENPI_ENGINE_ONLY_ENV = " X_SECRET_SOCKET ,not-a-name";
	process.env.X_SECRET_SOCKET = value;
	process.env.ENGINE_ONLY_KEEP = "keep";
	return value;
});

const bunChild = (() => {
	try {
		const command = resolveJavaScriptProcessCommand(undefined, process.platform, "bun", "");
		return runtimeNameOf(command) === "bun" ? command : undefined;
	} catch {
		return undefined;
	}
})();

const directories: string[] = [];

afterAll(async () => {
	await closeProcessFixtures();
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
	"return { cell: names.map((n) => process.env[n] ?? null), child: JSON.parse(child) };",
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

	it.each(["worker", "process"] as const)("a %s JS kernel's cell and its child cannot read them", async (mode) => {
		if (mode === "process" && bunChild === undefined) throw new Error("process-mode kernels need bun on PATH");
		const inheritedEnv = await runtimeInheritedEnv();
		const kernel = new JavaScriptKernel({
			sessionId: `engine-only-${mode}-${crypto.randomUUID()}`,
			cwd: process.cwd(),
			parallelPoolWidth: 1,
			inheritedEnv,
			...(mode === "process" && bunChild !== undefined ? { isolation: "process", processExecPath: bunChild } : {}),
		});
		kernels.add(kernel);

		const run = await runJavaScriptCell(kernel, READ_ENV, NO_CELL_DEADLINE);

		expect(kernel.mode).toBe(mode);
		expect(parseJavaScriptResult(run.result)).toEqual({ cell: WITHHELD_VIEW, child: WITHHELD_VIEW });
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
