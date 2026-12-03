import { spawn } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRgEngine, type RgEngineOptions } from "../../../src/core/tools/grep/rg-engine.ts";

// senpi#8024: every large file used to end the current run of small files, and every
// small-file run re-walked its directory root under an include-glob whitelist. The
// launch count grew with (large files) x (tree size). Enumerated candidates are now
// named as explicit paths in argv-budget batches, so the walk happens once.

const SMALL = 60;
const LARGE_AT = new Set([7, 23, 41]);
let root = "";

beforeAll(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), "grep-8024-")));
	for (let index = 0; index < SMALL + LARGE_AT.size; index++) {
		const dir = join(root, `d${index % 4}`, `n${String(index).padStart(3, "0")}`);
		await mkdir(dir, { recursive: true });
		const body = LARGE_AT.has(index)
			? Buffer.concat([Buffer.from(`needle ${index}\n`), Buffer.alloc(4 * 1024 * 1024 + 10, "a\n")])
			: `hay\nneedle ${index}\n`;
		await writeFile(join(dir, "f.txt"), body);
	}
	await mkdir(join(root, "noise"));
	for (let index = 0; index < 200; index++) await writeFile(join(root, "noise", `x${index}.md`), "hay\n");
});
afterAll(async () => {
	await rm(root, { recursive: true, force: true });
});

function tracked(options: Omit<RgEngineOptions, "spawn"> = {}) {
	const calls: string[][] = [];
	const launch: NonNullable<RgEngineOptions["spawn"]> = (command, args, spawnOptions) => {
		calls.push(args);
		return spawn(command, args, spawnOptions);
	};
	return { calls, engine: createRgEngine({ ...options, spawn: launch }) };
}

const named = (args: string[]) => args.slice(args.indexOf("--") + 2);

describe("#8024 rg engine searches enumerated candidates as explicit paths", () => {
	it("keeps the small files of an interleaved tree in one launch that never re-walks the root", async () => {
		const { calls, engine } = tracked();
		const result = await engine.search({ pattern: "needle", paths: [root], cwd: root, glob: ["*.txt"] });

		const searches = calls.filter((args) => args.includes("--json"));
		const batches = searches.filter((args) => named(args).length > 0);
		expect(batches).toHaveLength(1);
		expect(searches).toHaveLength(1 + LARGE_AT.size);
		expect(named(batches[0])).toHaveLength(SMALL);
		for (const args of searches) expect(args).not.toContain(root);
		expect(result.counts).toEqual({ matches: SMALL + LARGE_AT.size, files: SMALL + LARGE_AT.size, exact: true });
		expect(result.prefixSearched).toBe(LARGE_AT.size);
		expect(result.matches.map((row) => row.path)).toEqual(
			[...result.matches.map((row) => row.path)].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))),
		);
	});

	it("bounds the path batches by the argv budget, not by where large files fall", async () => {
		const { calls, engine } = tracked({ batchBudget: 4096 + 2_000 });
		const result = await engine.search({ pattern: "needle", paths: [root], cwd: root, glob: ["*.txt"] });

		const batches = calls.filter((args) => args.includes("--json") && named(args).length > 0);
		const perLaunch = Math.min(...batches.slice(0, -1).map((args) => named(args).length));
		expect(batches.length).toBe(Math.ceil(SMALL / perLaunch));
		expect(batches.flatMap(named)).toHaveLength(SMALL);
		expect(result.counts.files).toBe(SMALL + LARGE_AT.size);
	});
});
