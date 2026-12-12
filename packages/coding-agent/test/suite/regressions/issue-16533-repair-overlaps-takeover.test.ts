import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { republishLostHolderRecords } from "../../../src/core/session-holder-republish.ts";
import { holdSessionFile, liveSessionHolders } from "../../../src/core/session-holders.ts";
import { getDefaultSessionDir } from "../../../src/core/session-manager.ts";
import { readSessionFence } from "../../../src/core/session-write-fence.ts";
import {
	cleanupIssue2184,
	isolateAgentDir,
	RECORDED,
	SESSION_ID,
	tempDir,
	writeSession,
} from "./issue-2184-support.ts";

// oh-my-openagent#16533 put-back vs a takeover that runs while the put-back is in flight (review of senpi#8520 at
// dd9c9c96b2, P1): the put-back read the old fence, then the takeover advanced it and finished reclaiming, then the
// put-back's rename restored the revoked record. The put-back's temporary-record write pauses on a barrier so the
// takeover (another process: a holder never judges its own pid unproven) completes between its fence check and rename.
const publication = vi.hoisted(() => ({
	record: undefined as string | undefined,
	reached: Promise.withResolvers<void>(),
	resume: Promise.withResolvers<void>(),
}));
vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const writeFile: typeof actual.writeFile = async (path, ...rest) => {
		if (publication.record !== undefined && String(path).startsWith(`${publication.record}.`)) {
			publication.reached.resolve();
			await publication.resume.promise;
		}
		return actual.writeFile(path, ...rest);
	};
	return { ...actual, default: { ...actual, writeFile }, writeFile };
});

beforeEach(isolateAgentDir);
afterEach(cleanupIssue2184);

function nextLine(stream: NodeJS.ReadableStream): Promise<string> {
	return once(stream, "data", { signal: AbortSignal.timeout(10_000) }).then(([chunk]) => String(chunk).trim());
}

it("never restores a record a takeover revoked while the put-back was publishing it", async () => {
	const cwd = join(tempDir(), "repo");
	const sessionFile = writeSession(getDefaultSessionDir(cwd), cwd, { identity: RECORDED });
	const hold = await holdSessionFile(sessionFile, SESSION_ID, { cwd, expectExisting: true });
	const holdersRoot = join(dirname(sessionFile), "session-holders");
	const [sessionDir = ""] = readdirSync(holdersRoot);
	const record = join(holdersRoot, sessionDir, `${process.pid}.json`);
	const fenceBefore = readSessionFence(sessionFile);
	const takeover = spawn(
		process.execPath,
		[
			"--import",
			"tsx",
			fileURLToPath(new URL("./issue-16533-takeover-fixture.mjs", import.meta.url)),
			sessionFile,
			SESSION_ID,
		],
		{ cwd: fileURLToPath(new URL("../../../", import.meta.url)), stdio: ["pipe", "pipe", "inherit"] },
	);
	const exited = once(takeover, "exit");
	try {
		expect(await nextLine(takeover.stdout)).toBe("INSPECTED");
		unlinkSync(record);
		publication.record = record;
		const repair = republishLostHolderRecords();
		await publication.reached.promise;

		takeover.stdin.write("go\n");
		expect(await nextLine(takeover.stdout)).toBe("HOLDERS []");
		expect(readSessionFence(sessionFile)).not.toBe(fenceBefore);
		publication.resume.resolve();

		expect(await repair).toBe(0);
		expect(existsSync(record)).toBe(false);
		expect(await liveSessionHolders(sessionFile, SESSION_ID)).toEqual([]);
	} finally {
		publication.resume.resolve();
		takeover.kill();
		await exited;
		hold.release();
	}
});
