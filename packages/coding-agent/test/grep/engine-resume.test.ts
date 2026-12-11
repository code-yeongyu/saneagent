import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GrepEngine } from "../../src/core/tools/grep/engine.ts";
import { getNativeGrepCandidatePaths } from "../../src/core/tools/grep/native-loader.ts";
import { createRgEngine } from "../../src/core/tools/grep/rg-engine.ts";
import { resolveGrepEngine } from "../../src/core/tools/grep/select-engine.ts";

// #7252: the resume cursor is part of the frozen engine contract, so every engine must honor it identically.
const hasAddon = Boolean(process.env.SENPI_GREP_NATIVE_PATH) || getNativeGrepCandidatePaths().some(existsSync);
const engines: Array<[string, () => Promise<GrepEngine> | GrepEngine]> = [["rg", createRgEngine]];
if (hasAddon)
	engines.push(["native", () => resolveGrepEngine({ env: { ...process.env, SENPI_GREP_ENGINE: "native" } })]);

const roots: string[] = [];
afterEach(async () => {
	vi.useRealTimers();
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function tree(files: Record<string, string>): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "grep-resume-"));
	roots.push(root);
	for (const [path, content] of Object.entries(files)) {
		await mkdir(join(root, path, ".."), { recursive: true });
		await writeFile(join(root, path), content);
	}
	return root;
}

describe.each(engines)("%s engine resume cursor", (_name, makeEngine) => {
	it("continues the ordered walk after the cursor while counts describe the whole walk", async () => {
		const root = await tree({ "a.ts": "needle\n", "b/c.ts": "needle\n", "b.ts": "needle\n", "d.ts": "needle\n" });
		const engine = await makeEngine();
		const first = await engine.search({ pattern: "needle", paths: [root], cwd: root, maxCount: 1 });
		expect([first.filesSearched, first.filesTotal, first.resumeAfter]).toEqual([1, 4, "a.ts"]);
		const rest = await engine.search({ pattern: "needle", paths: [root], cwd: root, resumeAfter: "a.ts" });
		expect(rest.matches.map((row) => row.path)).toEqual(["b.ts", "b/c.ts", "d.ts"]);
		expect([rest.filesSearched, rest.filesTotal, rest.resumeAfter]).toEqual([4, 4, null]);
		const past = await engine.search({ pattern: "needle", paths: [root], cwd: root, resumeAfter: "z" });
		expect([past.matches, past.filesSearched, past.resumeAfter]).toEqual([[], 4, null]);
	});
});

describe("rg engine timeout cursor", () => {
	it("a timed-out walk reports its position and resuming from it reaches every remaining file", async () => {
		const names = Array.from({ length: 401 }, (_, i) => `${String(i).padStart(3, "0")}.ts`);
		const root = await tree(Object.fromEntries(names.map((name) => [name, "needle\n"])));
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		let clock = 0;
		let segments = 0;
		// The second 200-file segment observes the deadline: only the first segment is a committed prefix.
		const engine = createRgEngine({
			now: () => clock,
			spawn: (command, args, options) => {
				const child = spawn(command, args, options);
				if (args.includes("--json") && ++segments === 2)
					child.stdout.once("data", () => {
						clock = 101;
					});
				return child;
			},
		});
		const request = { pattern: "needle", paths: [root], cwd: root, timeoutMs: 100, maxCount: 1000 };
		const first = await engine.search(request);
		expect(first.timedOut).toBe(true);
		expect([first.filesSearched, first.filesTotal, first.resumeAfter]).toEqual([200, 401, "199.ts"]);
		vi.useRealTimers();
		const rest = await createRgEngine().search({ ...request, timeoutMs: 30_000, resumeAfter: "199.ts" });
		expect(rest.matches.map((row) => row.path)).toEqual(names.slice(200));
		expect([rest.timedOut, rest.filesSearched, rest.filesTotal, rest.resumeAfter]).toEqual([false, 401, 401, null]);
	});
});
