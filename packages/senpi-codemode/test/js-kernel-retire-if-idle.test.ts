import type { EventEmitter } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { JavaScriptKernel, JavaScriptKernelClosedError } from "../src/kernels/js/context-manager.ts";
import { resolveJavaScriptProcessCommand, runtimeNameOf } from "../src/kernels/js/process-worker.ts";
import { kernels } from "./js-process-fixtures.ts";

/** The product runs process-mode kernels under bun, so these do too. */
const bunChild = (() => {
	try {
		const command = resolveJavaScriptProcessCommand(undefined, process.platform, "bun", "");
		return runtimeNameOf(command) === "bun" ? command : undefined;
	} catch {
		return undefined;
	}
})();

type Isolation = "worker" | "process";

function kernelFor(isolation: Isolation): JavaScriptKernel {
	if (isolation === "process" && bunChild === undefined) throw new Error("process-mode tests need bun on PATH");
	const kernel = new JavaScriptKernel({
		sessionId: `retire-${isolation}-${crypto.randomUUID()}`,
		cwd: process.cwd(),
		parallelPoolWidth: 1,
		...(isolation === "process" && bunChild !== undefined
			? { isolation: "process" as const, processExecPath: bunChild }
			: {}),
	});
	kernels.add(kernel);
	return kernel;
}

/** Resolves when the kernel's worker thread exits; the gate's resource observer is the only handle on it. */
function nextWorkerExit(): Promise<void> {
	return new Promise((resolve) => {
		globalThis.__senpiCodemodeGateObserveResource = (kind: string, resource: EventEmitter) => {
			if (kind !== "workers") return;
			globalThis.__senpiCodemodeGateObserveResource = undefined;
			resource.once("exit", () => resolve());
		};
	});
}

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function value(kernel: JavaScriptKernel, cellId: string, code: string): Promise<unknown> {
	const result = await kernel.run({ cellId, code });
	if (!result.ok) throw new Error(`cell ${cellId} failed: ${result.error.message}`);
	return result.valueRepr === undefined ? undefined : JSON.parse(result.valueRepr);
}

const leftAlive: Record<string, string> = {
	server:
		"globalThis.server = require('node:http').createServer((_req, res) => res.end('alive')); await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve)); server.address().port",
	timer: "globalThis.ticker = setInterval(() => {}, 60_000); 0",
	// `sleep` stands in for a child a cell left running; win32 has no such command.
	...(process.platform === "win32"
		? {}
		: {
				"child process":
					"globalThis.child = require('node:child_process').spawn('sleep', ['300'], { detached: true, stdio: 'ignore' }); child.pid",
			}),
};

// Process isolation is the product's choice only on macOS and Linux under bun, so it is exercised only there.
const isolations: Isolation[] =
	process.platform !== "win32" && bunChild !== undefined ? ["worker", "process"] : ["worker"];

/** Ends a child a cell left behind; one that already ended (the test's own stop cell kills it) is not an error. */
function endStray(pid: number): void {
	try {
		process.kill(pid, "SIGKILL");
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
	}
}

const strays = new Set<number>();
afterEach(() => {
	globalThis.__senpiCodemodeGateObserveResource = undefined;
	for (const pid of strays) {
		endStray(pid);
		strays.delete(pid);
	}
});

describe.each<Isolation>(isolations)("JavaScript kernel retireIfIdle (%s isolation)", (isolation) => {
	it("Given a kernel whose cells left nothing alive when it is offered retirement then it ends itself and is closed", async () => {
		const exited = isolation === "worker" ? nextWorkerExit() : undefined;
		const kernel = kernelFor(isolation);
		expect(await value(kernel, "set", "globalThis.x = 1; globalThis.x")).toBe(1);
		const pid = kernel.processPid;

		await expect(kernel.retireIfIdle()).resolves.toBe(true);

		if (exited !== undefined) await exited;
		if (isolation === "process") {
			expect(pid).toBeTypeOf("number");
			if (pid !== undefined) expect(pidAlive(pid)).toBe(false);
		}
		await expect(kernel.run({ cellId: "after", code: "x" })).rejects.toBeInstanceOf(JavaScriptKernelClosedError);
	});

	it.each(Object.keys(leftAlive))(
		"Given a cell that left a %s running when the kernel is offered retirement then it declines and keeps its state",
		async (what) => {
			const kernel = kernelFor(isolation);
			await value(kernel, "set", "globalThis.x = 1");
			const left = await value(kernel, "leave", leftAlive[what] ?? "");
			if (what === "child process" && typeof left === "number") strays.add(left);
			const pid = kernel.processPid;

			await expect(kernel.retireIfIdle()).resolves.toBe(false);

			expect(await value(kernel, "read", "x")).toBe(1);
			if (isolation === "process" && pid !== undefined) expect(kernel.processPid).toBe(pid);
			if (what === "server") {
				const response = await fetch(`http://127.0.0.1:${String(left)}/`);
				expect(await response.text()).toBe("alive");
			}
			if (what === "child process" && typeof left === "number") expect(pidAlive(left)).toBe(true);
			await value(
				kernel,
				"stop",
				"globalThis.server?.close(); clearInterval(globalThis.ticker); globalThis.child?.kill('SIGKILL'); 0",
			);
		},
	);

	it("Given a cell still running when the kernel is offered retirement then it declines without asking the runtime", async () => {
		const kernel = kernelFor(isolation);
		await value(kernel, "warm", "1");
		const gate = kernel.run({
			cellId: "slow",
			code: "await new Promise((resolve) => { globalThis.finish = resolve; }); 2",
		});

		await expect(kernel.retireIfIdle()).resolves.toBe(false);
		expect(kernel.queueSnapshot().activeCellId).toBe("slow");
		kernel.interrupt("test done");
		await gate;
	});
});
