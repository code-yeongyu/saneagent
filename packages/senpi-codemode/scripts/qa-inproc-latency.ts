import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { loadavg, tmpdir } from "node:os";
import { join } from "node:path";

export async function sampleLatency(call: () => Promise<unknown>, now = () => performance.now()) {
	for (let n = 0; n < 20; n++) await call();
	const times: number[] = [];
	for (let n = 0; n < 200; n++) {
		const start = now();
		await call();
		times.push(now() - start);
	}
	times.sort((a, b) => a - b);
	return { samples: times.length, minMs: times[0], p50Ms: times[99], p95Ms: times[189] };
}

interface ProbeTools {
	[name: string]: (args: Record<string, unknown>) => Promise<{ text: string; hasError?: boolean }>;
}

export type ProbeRow = "bridge" | "todo" | "read" | "read-missing" | "grep" | "glob" | "bash" | "write";

/** Run one row per installed JS eval cell, so the 220 calls fit in the parent record (limit 256).
 * Pass the cell's real `tool` and `tool_schema` bindings; no model, mock tools or source checkout is required. */
export async function probeInProcess(row: ProbeRow, tool: ProbeTools, schema: (name: string) => Promise<unknown>, version: string) {
	const dir = await mkdtemp(join(tmpdir(), "codemode-probe-"));
	try {
		const file = join(dir, "three.txt");
		await writeFile(file, "first\nneedle\nlast\n");
		const checked = async (name: string, args: Record<string, unknown>, needle?: string, expectError = false) => {
			const result = await tool[name](args);
			if ((result.hasError === true) !== expectError || (needle && !result.text.includes(needle)) ||
				(expectError && !/ENOENT|not found|no such file|does not exist/i.test(result.text)))
				throw new Error(`Unexpected ${row} result; refusing to time the wrong path`);
		};
		const calls = {
			bridge: () => schema("read"),
			todo: () => checked("todo", { op: "view" }),
			read: () => checked("read", { path: file }, "needle"),
			"read-missing": () => checked("read", { path: join(dir, "absent.txt") }, "absent.txt", true),
			grep: () => checked("grep", { path: dir, pattern: "needle" }, "three.txt"),
			glob: () => checked("glob", { path: dir, pattern: "*.txt" }, "three.txt"),
			bash: () => checked("bash", { command: "true" }),
			write: () => checked("write", { path: join(dir, "output.txt"), content: "probe\n" }),
		};
		const startLoad = loadavg()[0];
		const summary = await sampleLatency(calls[row]);
		return { row, version, runtime: process.versions.bun ?? process.version, startLoad, endLoad: loadavg()[0], ...summary };
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}
