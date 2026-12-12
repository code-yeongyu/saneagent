import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readdirSync, unlinkSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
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
// The barrier patches the builtin itself, whose ESM bindings the module under test reads, so no module mock replaces
// the real file system.
const writeFileOriginal = fsPromises.writeFile;
function pausePublicationOf(record: string): { readonly reached: Promise<void>; resume(): void } {
	const reached = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const paused: typeof writeFileOriginal = async (path, ...rest) => {
		if (String(path).startsWith(`${record}.`)) {
			reached.resolve();
			await resume.promise;
		}
		return writeFileOriginal(path, ...rest);
	};
	fsPromises.writeFile = paused;
	syncBuiltinESMExports();
	return { reached: reached.promise, resume: () => resume.resolve() };
}
beforeEach(isolateAgentDir);
afterEach(() => {
	fsPromises.writeFile = writeFileOriginal;
	syncBuiltinESMExports();
	cleanupIssue2184();
});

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
		const publication = pausePublicationOf(record);
		const repair = republishLostHolderRecords();
		await publication.reached;

		takeover.stdin.write("go\n");
		expect(await nextLine(takeover.stdout)).toBe("HOLDERS []");
		expect(readSessionFence(sessionFile)).not.toBe(fenceBefore);
		publication.resume();

		expect(await repair).toBe(0);
		expect(existsSync(record)).toBe(false);
		expect(await liveSessionHolders(sessionFile, SESSION_ID)).toEqual([]);
	} finally {
		takeover.kill();
		await exited;
		hold.release();
	}
});
