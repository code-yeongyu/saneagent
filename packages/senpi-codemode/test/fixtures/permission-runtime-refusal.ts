import { existsSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { JavaScriptKernel } from "../../src/kernels/js/context-manager.ts";
import { JavaScriptEnforcementRuntimeError } from "../../src/kernels/js/enforcement-runtime.ts";
import type { ResultMessage } from "../../src/kernels/js/kernel-contract.ts";

export type RefusalMode = "worker" | "inline" | "process";

export interface RefusalOutcome {
	/** "ran"; the cell's error code when an operation was denied; or "<code>:<kernel>" when the kernel was refused. */
	readonly enforcing: string;
	readonly cellRan: boolean;
	readonly unenforced: string;
}

// The cell copies a file it is denied into "ran": on Bun through the real Bun object, reached by a computed name
// (senpi#8174); on Node through node:fs.
const CELL = `const real = Reflect.get(globalThis, "Bu" + "n");
const target = process.cwd() + "/ran";
const denied = process.cwd() + "/denied";
if (real) await real.write(target, await (await real.fetch("file://" + denied)).text());
else { const fs = require("node:fs"); fs.writeFileSync(target, fs.readFileSync(denied, "utf8")); }
return "done";`;

function openKernel(root: string, mode: RefusalMode, active: () => boolean): JavaScriptKernel {
	return new JavaScriptKernel({
		sessionId: crypto.randomUUID(),
		cwd: root,
		parallelPoolWidth: 2,
		...(mode === "process" ? { isolation: "process" as const } : {}),
		...(mode === "inline" ? { workerEntryUrl: pathToFileURL(join(root, "absent.js")) } : {}),
		permissions: {
			checkDeadlineMs: 60_000,
			state: () => ({
				epoch: 1,
				active: active(),
				rules: [{ permission: "read", pattern: "denied", layer: "user" }],
			}),
			decide: (_token, call) =>
				JSON.stringify(call).includes("denied")
					? { action: "deny", rule: { permission: call.tool, pattern: "denied", layer: "user" } }
					: { action: "pass" },
		},
	});
}

function outcomeOf(run: Promise<ResultMessage>): Promise<string> {
	return run.then(
		(result) => (result.ok ? "ran" : (result.error.code ?? `error: ${result.error.message}`)),
		(error: unknown) =>
			error instanceof JavaScriptEnforcementRuntimeError ? `${error.code}:${error.kernel}` : String(error),
	);
}

async function withRoot<T>(body: (root: string) => Promise<T>): Promise<T> {
	const root = await mkdtemp(join(tmpdir(), "runtime-refusal-"));
	try {
		writeFileSync(join(root, "denied"), "SECRET");
		return await body(root);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

export function refusalOutcome(mode: RefusalMode): Promise<RefusalOutcome> {
	return withRoot(async (root) => {
		const run = async (active: boolean): Promise<string> => {
			const kernel = openKernel(root, mode, () => active);
			try {
				return await outcomeOf(kernel.run({ cellId: crypto.randomUUID(), code: CELL, timeoutMs: 30_000 }));
			} finally {
				await kernel.close();
			}
		};
		const enforcing = await run(true);
		const cellRan = existsSync(join(root, "ran"));
		await rm(join(root, "ran"), { force: true });
		return { enforcing, cellRan, unenforced: await run(false) };
	});
}

/** A sandbox cell (a host executor in the kernel's queue) in an enforcing session: its outcome and whether it ran. */
export function sandboxOutcome(
	mode: RefusalMode,
): Promise<{ readonly enforcing: string; readonly executorRan: boolean }> {
	return withRoot(async (root) => {
		let executorRan = false;
		const kernel = openKernel(root, mode, () => true);
		try {
			const enforcing = await outcomeOf(
				kernel.run({
					cellId: crypto.randomUUID(),
					code: "",
					host: async () => {
						executorRan = true;
						return { ok: true, valueRepr: '"sandbox"' };
					},
				}),
			);
			return { enforcing, executorRan };
		} finally {
			await kernel.close();
		}
	});
}

/**
 * A cell queued while the session has no active rules, started after they turn on without the host revoking the
 * kernel: the first cell holds the queue until the rules are on, then the queued one reaches its start.
 */
export function queuedAfterRulesTurnOn(
	mode: RefusalMode,
): Promise<{ readonly first: string; readonly queued: string }> {
	return withRoot(async (root) => {
		let active = false;
		const go = join(root, "go");
		const kernel = openKernel(root, mode, () => active);
		try {
			const { promise: started, resolve: markStarted } = Promise.withResolvers<void>();
			const first = outcomeOf(
				kernel.run({
					cellId: crypto.randomUUID(),
					code: `const fs = require("node:fs"); while (!fs.existsSync(${JSON.stringify(go)})) await new Promise((done) => setTimeout(done, 10)); return 1;`,
					timeoutMs: 30_000,
					onStarted: () => markStarted(),
				}),
			);
			const queued = outcomeOf(kernel.run({ cellId: crypto.randomUUID(), code: "return 2", timeoutMs: 30_000 }));
			await started;
			active = true;
			writeFileSync(go, "go");
			return { first: await first, queued: await queued };
		} finally {
			await kernel.close();
		}
	});
}
