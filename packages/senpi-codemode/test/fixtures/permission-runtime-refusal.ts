import { existsSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { JavaScriptKernel } from "../../src/kernels/js/context-manager.ts";

export type RefusalMode = "worker" | "inline" | "process";

export interface RefusalOutcome {
	/** The rejection's code when the run was refused, else "ran". */
	readonly enforcing: string;
	/** Whether the cell's own effect happened in the enforcing session. */
	readonly cellRan: boolean;
	/** The same cell's value in a session with no active rules. */
	readonly unenforced: string;
}

// The cell reaches the real Bun object by a computed name (senpi#8174) and copies a file it is denied into "ran"; on
// Node it writes "ran" directly.
const CELL = `const real = Reflect.get(globalThis, "Bu" + "n");
const target = process.cwd() + "/ran";
if (real) await real.write(target, await (await real.fetch("file://" + process.cwd() + "/denied")).text());
else require("node:fs").writeFileSync(target, "ran");
return "done";`;

/** Runs CELL in an enforcing session and in one with no active rules, for one kernel mode. */
export async function refusalOutcome(mode: RefusalMode): Promise<RefusalOutcome> {
	const root = await mkdtemp(join(tmpdir(), "runtime-refusal-"));
	const run = async (active: boolean): Promise<string> => {
		writeFileSync(join(root, "denied"), "SECRET");
		const kernel = new JavaScriptKernel({
			sessionId: crypto.randomUUID(),
			cwd: root,
			parallelPoolWidth: 2,
			...(mode === "process" ? { isolation: "process" as const } : {}),
			...(mode === "inline" ? { workerEntryUrl: pathToFileURL(join(root, "absent.js")) } : {}),
			permissions: {
				checkDeadlineMs: 60_000,
				state: () => ({ epoch: 1, active, rules: [{ permission: "read", pattern: "denied", layer: "user" }] }),
				decide: (_token, call) =>
					JSON.stringify(call).includes("denied")
						? { action: "deny", rule: { permission: call.tool, pattern: "denied", layer: "user" } }
						: { action: "pass" },
			},
		});
		try {
			const result = await kernel.run({ cellId: crypto.randomUUID(), code: CELL, timeoutMs: 30_000 });
			return result.ok ? "ran" : `error: ${result.error?.message ?? ""}`;
		} catch (error) {
			return error instanceof Error && "code" in error && typeof error.code === "string"
				? error.code
				: String(error);
		} finally {
			await kernel.close();
		}
	};
	try {
		const enforcing = await run(true);
		const cellRan = existsSync(join(root, "ran"));
		await rm(join(root, "ran"), { force: true });
		return { enforcing, cellRan, unenforced: await run(false) };
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}
