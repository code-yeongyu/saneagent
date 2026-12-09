import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GenerationScratch } from "../../helpers/rpc-generation-support.ts";
import { OverlapLane } from "./8345-drain-overlap-support.ts";

/**
 * senpi#8454 review: keeping a failed case's scratch is best-effort. A failed copy is logged with the scratch path,
 * every scratch is still deleted, and the case's own failure stays the reported one.
 */
const exists = (path: string): Promise<boolean> =>
	access(path).then(
		() => true,
		() => false,
	);

describe("senpi#8454: OverlapLane.cleanup keeps scratch best-effort", () => {
	let parent: string;
	afterEach(async () => {
		vi.restoreAllMocks();
		if (parent) await rm(parent, { recursive: true, force: true });
	});

	async function scratch(name: string): Promise<GenerationScratch> {
		const root = join(parent, name);
		await mkdir(root, { recursive: true });
		await writeFile(join(root, "host.log"), "held turn still running\n");
		return { root, agentDir: root, sessionDir: root, cwd: root, socket: join(root, "rpc.sock") };
	}

	async function laneWithFailingKeep(): Promise<{ lane: OverlapLane; roots: string[]; logged: string[] }> {
		parent = await mkdtemp(join(tmpdir(), "senpi-8454-keep-"));
		const keepFailure = Object.assign(new Error("ENOSPC: no space left on device, copyfile"), { code: "ENOSPC" });
		const lane = new OverlapLane(() => Promise.reject(keepFailure));
		const roots: string[] = [];
		for (const name of ["first", "second", "third"]) {
			const qa = await scratch(name);
			lane.adopt(qa);
			roots.push(qa.root);
		}
		const logged: string[] = [];
		vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
			logged.push(args.map(String).join(" "));
		});
		return { lane, roots, logged };
	}

	it("deletes every scratch and logs the scratch path when keeping one fails", async () => {
		const { lane, roots, logged } = await laneWithFailingKeep();

		await expect(lane.cleanup({ keepScratch: true })).resolves.toBeUndefined();

		for (const root of roots) expect(await exists(root), root).toBe(false);
		for (const root of roots)
			expect(logged.some((line) => line.includes(root) && line.includes("ENOSPC"))).toBe(true);
	});

	it("leaves the case's own failure as the reported one", async () => {
		const { lane, roots } = await laneWithFailingKeep();

		const failure = await (async () => {
			try {
				expect("predecessor still running", "the case's own assertion").toBe("predecessor gone");
			} finally {
				await lane.cleanup({ keepScratch: true });
			}
		})().then(
			() => undefined,
			(error: unknown) => error,
		);

		expect(String(failure)).toContain("the case's own assertion");
		expect(String(failure)).not.toContain("ENOSPC");
		for (const root of roots) expect(await exists(root), root).toBe(false);
	});
});
