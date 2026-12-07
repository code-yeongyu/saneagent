import { randomUUID } from "node:crypto";
import { utimesSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseArgs } from "../../../src/cli/args.ts";
import type { DeliveryResult } from "../../../src/core/extensions/builtin/schedule/delivery-contract.ts";
import { runDueJobs } from "../../../src/core/extensions/builtin/schedule/runner.ts";
import { createScheduledJob } from "../../../src/core/extensions/builtin/schedule/store.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { createSessionManager } from "../../../src/main.ts";

// senpi#6183: follow-ups from the review of #5970 (startup admission of a session another live process holds).

let root: string;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "senpi-6183-"));
});

afterEach(async () => {
	vi.restoreAllMocks();
	await rm(root, { recursive: true, force: true });
});

function sessionHeader(mtime: Date): string {
	return `${JSON.stringify({ type: "session", version: 3, id: randomUUID(), cwd: root, timestamp: mtime.toISOString() })}\n`;
}

it("--continue opens the session file it admitted, not one another process wrote after the lookup", async () => {
	const admittedFile = join(root, "recent.jsonl");
	const lateFile = join(root, "written-after-lookup.jsonl");
	const older = new Date("2026-01-01T00:00:00Z");
	await writeFile(admittedFile, sessionHeader(older));
	await utimes(admittedFile, older, older);
	// Right after the startup's lookup returns, another live process creates a newer session in the same folder.
	const lookup = SessionManager.recentSessionFile.bind(SessionManager);
	let lookups = 0;
	vi.spyOn(SessionManager, "recentSessionFile").mockImplementation((cwd, sessionDir) => {
		const found = lookup(cwd, sessionDir);
		if (++lookups === 1) {
			const newer = new Date("2026-01-02T00:00:00Z");
			writeFileSync(lateFile, sessionHeader(newer));
			utimesSync(lateFile, newer, newer);
		}
		return found;
	});

	const manager = await createSessionManager(
		parseArgs(["--continue"]),
		root,
		root,
		SettingsManager.inMemory(),
		"print",
	);

	expect(manager.getSessionFile()).toBe(admittedFile);
});

it("a held deferral whose re-arm undo fails still puts the claimed occurrence back out of firing/", async () => {
	const dir = join(root, "schedule");
	const t0 = Date.parse("2026-09-27T12:00:00Z");
	const job = await createScheduledJob(
		dir,
		{
			sessionId: randomUUID(),
			sessionFile: join(root, "s.jsonl"),
			cwd: root,
			prompt: "p",
			dueAt: t0,
			everyMs: 60_000,
		},
		t0,
	);
	const pending = join(dir, "pending", `${job.id}.json`);
	// While the delivery runs, the re-armed generation's path becomes a directory: the held branch's undo of the
	// re-arm (an atomic rename onto that path) then fails with a filesystem error.
	const deliver = async (): Promise<DeliveryResult> => {
		await rm(pending, { force: true });
		await mkdir(pending);
		return { ok: false, error: "session is open elsewhere", sessionHeld: true };
	};

	const result = await runDueJobs({
		dir,
		now: () => t0 + 1_000,
		deliver,
		owner: { pid: 101, processStartedAtMs: 1_000 },
		runners: async () => [],
	});

	expect(result.events).toEqual([expect.objectContaining({ event: "error", id: job.id })]);
	expect(await readdir(join(dir, "firing"))).toEqual([]);
});
