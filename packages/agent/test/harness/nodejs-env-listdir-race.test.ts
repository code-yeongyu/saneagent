import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "../../src/harness/context.ts";
import { NodeExecutionEnv } from "../../src/harness/env/nodejs.ts";
import { JsonlSessionRepo } from "../../src/harness/session/jsonl/index.ts";
import { getOrThrow } from "../../src/harness/types.ts";
import { createTempDir } from "./session-test-utils.ts";

/**
 * Lets a test remove a directory entry after `readdir` has listed it and before `listDir` stats it,
 * the window in which another process releases a lock directory or renames a staged file.
 */
const lstatHook = vi.hoisted(() => ({ before: undefined as ((path: string) => Promise<void>) | undefined }));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		lstat: async (...args: Parameters<typeof actual.lstat>) => {
			await lstatHook.before?.(String(args[0]));
			return actual.lstat(...args);
		},
	};
});

/** Removes `target` (with the real fs) the first time `listDir` stats any entry inside `listed`. */
function removeDirBeforeFirstStat(listed: string, target = listed): { readonly removed: () => boolean } {
	let removed = false;
	lstatHook.before = async (path) => {
		if (removed || !path.startsWith(`${listed}${sep}`)) return;
		removed = true;
		await rm(target, { recursive: true, force: true });
	};
	return { removed: () => removed };
}
/** Removes `target` (with the real fs) the first time `listDir` is about to stat it. */
function removeBeforeFirstStat(target: string): { readonly removed: () => boolean } {
	let removed = false;
	lstatHook.before = async (path) => {
		if (removed || path !== target) return;
		removed = true;
		await rm(target, { recursive: true, force: true });
	};
	return { removed: () => removed };
}

afterEach(() => {
	lstatHook.before = undefined;
});

describe("NodeExecutionEnv.listDir with entries removed while it lists", () => {
	it("omits an entry that disappears between readdir and lstat", async () => {
		const root = createTempDir();
		await writeFile(join(root, "kept.txt"), "kept");
		await writeFile(join(root, "gone.txt"), "gone");
		const env = new NodeExecutionEnv({ cwd: root });
		const hook = removeBeforeFirstStat(join(root, "gone.txt"));

		const entries = getOrThrow(await env.listDir(".", BACKGROUND_CONTEXT));

		expect(hook.removed()).toBe(true);
		expect(entries.map((entry) => entry.name)).toEqual(["kept.txt"]);
	});

	it("lists sessions while another owner releases a session lock directory", async () => {
		const fileSystem = new NodeExecutionEnv({ cwd: createTempDir() });
		const repo = new JsonlSessionRepo({ fileSystem, sessionsRoot: "sessions", now: () => 1_700_000_000_000 });
		const session = await repo.create({ id: "demo-1", cwd: "/workspace" }, BACKGROUND_CONTEXT);
		const metadata = session.metadata;
		await session.close(BACKGROUND_CONTEXT);
		// proper-lockfile holds a session as the directory `<session>.jsonl.lock` and removes it on release.
		const lockDirectory = `${metadata.path}.lock`;
		await mkdir(lockDirectory);
		const hook = removeBeforeFirstStat(lockDirectory);

		const listed = await repo.list(undefined, BACKGROUND_CONTEXT);

		expect(hook.removed()).toBe(true);
		expect(listed.map((entry) => entry.id)).toEqual(["demo-1"]);
	});

	// senpi#5621: when the listed directory itself disappears mid-call, every remaining
	// lstat reports ENOENT; the call must fail with not_found instead of silently
	// returning the partial list a readdir after the removal would never produce.
	it("fails with not_found when the listed directory itself disappears mid-call", async () => {
		const root = createTempDir();
		await writeFile(join(root, "kept.txt"), "kept");
		await writeFile(join(root, "gone.txt"), "gone");
		const env = new NodeExecutionEnv({ cwd: root });
		const hook = removeDirBeforeFirstStat(root);

		const result = await env.listDir(".", BACKGROUND_CONTEXT);

		expect(hook.removed()).toBe(true);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.code).toBe("not_found");
	});

	// senpi#5621 review: listing through a symlink, the link survives its directory's removal, so the
	// re-check must follow it as readdir did instead of reporting the dangling link as present.
	it("fails with not_found when a symlinked directory disappears mid-call", async () => {
		const root = createTempDir();
		const target = join(root, "real");
		await mkdir(target);
		await writeFile(join(target, "kept.txt"), "kept");
		await writeFile(join(target, "gone.txt"), "gone");
		const link = join(root, "link");
		await symlink(target, link, process.platform === "win32" ? "junction" : "dir");
		const env = new NodeExecutionEnv({ cwd: root });
		const hook = removeDirBeforeFirstStat(link, target);

		const result = await env.listDir("link", BACKGROUND_CONTEXT);

		expect(hook.removed()).toBe(true);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.code).toBe("not_found");
	});
});
