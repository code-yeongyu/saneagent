import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { liveSessionHolders } from "../../../src/core/session-holders.ts";
import { encodedSessionId } from "../../../src/core/session-sidecar-store.ts";
import { readSessionFence } from "../../../src/core/session-write-fence.ts";

// oh-my-openagent#16533 put-back (senpi#8510) vs senpi#3658/#3659 fenced takeover: a live holder whose identity cannot be
// proven and whose generation ended is reclaimed behind an advanced write fence. Its own put-back must not restore the
// revoked record, or every later holder read names the old host again (review of senpi#8499 at 48206b2626, P1).
const id = "16533000-0000-4000-8000-00000000fe0c";
const fixture = new URL("./issue-16533-fenced-holder-fixture.mjs", import.meta.url);
let root: string;
let file: string;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "fenced-holder-"));
	file = join(root, "session.jsonl");
	await writeFile(file, `${JSON.stringify({ type: "session", version: 3, id, cwd: root })}\n`);
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

function nextLine(stream: NodeJS.ReadableStream): Promise<string> {
	return once(stream, "data", { signal: AbortSignal.timeout(10_000) }).then(([chunk]) => String(chunk).trim());
}

it("keeps a fenced-out holder's record absent after its own put-back runs", async () => {
	const child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(fixture), file, id, root], {
		cwd: fileURLToPath(new URL("../../../", import.meta.url)),
		stdio: ["pipe", "pipe", "inherit"],
	});
	const exited = once(child, "exit");
	try {
		expect(await nextLine(child.stdout)).toBe("HELD");
		const record = join(dirname(file), "session-holders", encodedSessionId(id), `${child.pid}.json`);
		const fenceBefore = readSessionFence(file);
		expect(
			await liveSessionHolders(file, id, {
				readProcessStartMs: async () => undefined,
				holderEnded: async () => true,
			}),
		).toEqual([]);
		expect(readSessionFence(file)).not.toBe(fenceBefore);
		await expect(readFile(record, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
		child.stdin.write("republish\n");
		expect(await nextLine(child.stdout)).toBe("RESTORED 0");
		await expect(readFile(record, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
		expect(await liveSessionHolders(file, id)).toEqual([]);
	} finally {
		child.kill();
		await exited;
	}
});
