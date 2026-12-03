import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ExtensionToolContext } from "../../../src/core/extensions/types.ts";
import type { GrepEngineRequest, GrepEngineResult } from "../../../src/core/tools/grep/engine.ts";
import * as selector from "../../../src/core/tools/grep/select-engine.ts";
import { createGrepToolDefinition, type GrepToolInput } from "../../../src/core/tools/grep.ts";

// #7252: a timed-out grep answered "No matches found in searched portion" although the matching file lay past the cut.
const names = Array.from({ length: 100 }, (_, i) => `${String(i).padStart(4, "0")}.txt`);
const CUT = "0049.txt";

describe("grep incomplete search (#7252)", () => {
	let root: string;
	beforeAll(async () => {
		root = await mkdtemp(join(tmpdir(), "grep-7252-"));
		await Promise.all(names.map((name) => writeFile(join(root, name), name === "0072.txt" ? "needle\n" : "hay\n")));
	});
	afterAll(async () => rm(root, { recursive: true, force: true }));
	const run = (input: GrepToolInput) =>
		createGrepToolDefinition(root).execute("7252", input, undefined, undefined, {
			cwd: root,
		} as ExtensionToolContext);

	/** The engine's own timeout contract, applied at a fixed walk position so the cut is deterministic. */
	async function timeoutAfterCut(
		next: (request: GrepEngineRequest) => boolean,
		cut: (result: GrepEngineResult, request: GrepEngineRequest) => GrepEngineResult,
	) {
		const engine = await selector.resolveGrepEngine();
		const original = engine.search.bind(engine);
		return vi.spyOn(engine, "search").mockImplementation(async (request, signal) => {
			const result = await original(request, signal);
			return next(request) ? cut(result, request) : result;
		});
	}

	it("a walk that timed out before the match leads with INCOMPLETE, counts and a cursor that resume continues", async () => {
		const spy = await timeoutAfterCut(
			(request) => request.mode === "files" && request.resumeAfter === undefined,
			(result) => ({
				...result,
				fileCounts: result.fileCounts.filter((file) => file.path <= CUT),
				counts: { matches: null, files: 0, exact: false },
				timedOut: true,
				filesSearched: 50,
				resumeAfter: CUT,
			}),
		);
		try {
			const cut = await run({ pattern: "needle" });
			const text = cut.content[0].type === "text" ? cut.content[0].text : "";
			expect(text.split("\n")[0]).toBe(
				`INCOMPLETE (timed out after 30000 ms): searched 50 of 100 candidate files; continue with resume: "${CUT}".`,
			);
			expect(text).not.toContain("No matches");
			expect(cut.details).toMatchObject({ status: "partial", complete: false, resume: CUT, fileCount: 0 });
			expect(cut.details?.scan).toMatchObject({ filesSearched: 50, filesTotal: 100 });

			const rest = await run({ pattern: "needle", resume: cut.details!.resume! });
			expect(rest.details).toMatchObject({ status: "ok", complete: true, resume: null, resumedAfter: CUT });
			expect(rest.details?.matches.map((row) => [row.path, row.line])).toEqual([["0072.txt", 1]]);
			expect(rest.details?.scan).toMatchObject({ filesSearched: 100, filesTotal: 100 });
		} finally {
			spy.mockRestore();
		}
	});

	it("files the walk matched but a timed-out content phase never read are listed by path, not dropped", async () => {
		const spy = await timeoutAfterCut(
			(request) => request.mode === "content",
			(result) => ({ ...result, matches: [], timedOut: true, filesSearched: 0, resumeAfter: null }),
		);
		try {
			const result = await run({ pattern: "needle" });
			const text = result.content[0].type === "text" ? result.content[0].text : "";
			expect(text.split("\n")[0]).toBe(
				"INCOMPLETE (timed out after 30000 ms): searched 100 of 100 candidate files; grep the 1 file(s) listed without lines directly to read them.",
			);
			expect(text).toContain("\n0072.txt\n");
			expect(result.details).toMatchObject({ complete: false, resume: null });
			expect(result.details?.fileMatches).toEqual([{ path: "0072.txt", count: null }]);
		} finally {
			spy.mockRestore();
		}
	});

	it("a complete search keeps its unchanged output", async () => {
		const result = await run({ pattern: "absent" });
		expect(result.content[0]).toEqual({ type: "text", text: "No matches found\n" });
		expect(result.details).toMatchObject({ status: "noMatch", complete: true, resume: null });
	});
});
