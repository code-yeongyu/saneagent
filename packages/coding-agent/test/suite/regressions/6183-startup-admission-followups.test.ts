import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseArgs } from "../../../src/cli/args.ts";
import type { DeliveryResult } from "../../../src/cli/schedule-delivery.ts";
import { runDueJobs } from "../../../src/cli/schedule-runner.ts";
import { createScheduledJob, listScheduledJobs } from "../../../src/core/extensions/builtin/schedule/store.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { createSessionManager } from "../../../src/main.ts";

// senpi#6183: follow-ups from the review of #5970 (startup admission of a session another live process holds).

const startup = vi.hoisted(() => ({
	admitted: [] as string[],
	duringAdmission: undefined as (() => Promise<void>) | undefined,
}));
vi.mock("../../../src/cli/session-opening.ts", async (original) => ({
	...(await original<typeof import("../../../src/cli/session-opening.ts")>()),
	admitStartupSession: async (sessionFile: string) => {
		startup.admitted.push(sessionFile);
		await startup.duringAdmission?.();
		return "open";
	},
}));

const occurrences = vi.hoisted(() => ({ failRearmCall: 0, rearmCalls: 0 }));
vi.mock("../../../src/core/extensions/builtin/schedule/occurrences.ts", async (original) => {
	const actual = await original<typeof import("../../../src/core/extensions/builtin/schedule/occurrences.ts")>();
	return {
		...actual,
		rearmRecurringJob: async (...args: Parameters<typeof actual.rearmRecurringJob>) => {
			occurrences.rearmCalls += 1;
			if (occurrences.rearmCalls === occurrences.failRearmCall) throw new Error("EIO: re-arm write failed");
			return actual.rearmRecurringJob(...args);
		},
	};
});

let root: string;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "senpi-6183-"));
	startup.admitted.length = 0;
	startup.duringAdmission = undefined;
	occurrences.failRearmCall = 0;
	occurrences.rearmCalls = 0;
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

async function writeSession(file: string, mtime: Date): Promise<void> {
	const header = { type: "session", version: 3, id: randomUUID(), cwd: root, timestamp: mtime.toISOString() };
	await writeFile(file, `${JSON.stringify(header)}\n`);
	await utimes(file, mtime, mtime);
}

it("--continue opens the session file it admitted, not one another process wrote meanwhile", async () => {
	const admittedFile = join(root, "recent.jsonl");
	const lateFile = join(root, "written-during-admission.jsonl");
	await writeSession(admittedFile, new Date("2026-01-01T00:00:00Z"));
	// Another live process creates a newer session while the startup is being admitted.
	startup.duringAdmission = () => writeSession(lateFile, new Date("2026-01-02T00:00:00Z"));

	const manager = await createSessionManager(
		parseArgs(["--continue"]),
		root,
		root,
		SettingsManager.inMemory(),
		"print",
	);

	expect(startup.admitted).toEqual([admittedFile]);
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
	// Call 1 re-arms before delivery; call 2 is the held branch's undo of that re-arm.
	occurrences.failRearmCall = 2;
	const held: DeliveryResult = { ok: false, error: "session is open elsewhere", sessionHeld: true };

	const result = await runDueJobs({
		dir,
		now: () => t0 + 1_000,
		deliver: async () => held,
		owner: { pid: 101, processStartedAtMs: 1_000 },
		runners: async () => [],
	});

	expect(result.events).toEqual([expect.objectContaining({ event: "error", id: job.id })]);
	expect(await readdir(join(dir, "firing"))).toEqual([]);
	const { jobs } = await listScheduledJobs(dir);
	expect(jobs.map(({ state }) => state)).toEqual(["pending"]);
});
