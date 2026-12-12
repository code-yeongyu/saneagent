import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readLifecycleRecord } from "../../src/core/lifecycle-record.ts";
import {
	lifecycleNeedsResume,
	parkClassifier,
	RESUME_FACT_WINDOW_BYTES,
	type ResumeFacts,
	readTailFacts,
} from "../../src/modes/rpc/host-handover-resume-fact.ts";
import {
	type CustomRecord,
	customLine,
	holdAdded,
	holdReleased,
	humanWait,
	lifecycle,
	notice,
	noticesConsumed,
	writeSessionFile,
	writeWaitingLoop,
} from "./regressions/7609-park-work-support.ts";

const ID = "76090000-0000-4000-8000-0000000000aa";
const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function scratch(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "senpi-7609-"));
	dirs.push(dir);
	return dir;
}

function facts(over: Record<string, unknown> | undefined, rest: Partial<ResumeFacts> = {}): ResumeFacts {
	return {
		record: over === undefined ? undefined : readLifecycleRecord(lifecycle(ID, 2, over).data),
		holds: new Map(),
		unconsumedNotices: 0,
		loopActive: false,
		promptScheduled: false,
		...rest,
	};
}

const waits = (over: Record<string, unknown>) => ({ waitingOn: { children: 0, background: [], human: [], ...over } });
const unattended = new Map([["unattended", "unattended"]]);

// One case per row of the senpi#7609 table, in its order, then the rows that stay parked.
const ROWS: ReadonlyArray<readonly [string, ResumeFacts, boolean]> = [
	["no lifecycle record", facts(undefined), true],
	["a run active in an unsealed epoch", facts({ state: "done", runActive: true, epochSealed: false }), true],
	["an interrupted record", facts({ interrupted: true }), true],
	[
		"a cut run waiting for its person",
		facts({ state: "waiting_human", ...waits({ human: [humanWait(ID, "interrupted_run")] }) }),
		true,
	],
	["a child wait", facts({ state: "done", ...waits({ children: 1 }) }), true],
	[
		"a held record that carries a background wait",
		facts(
			{ state: "held", ...waits({ background: [{ source: "monitor", activeCount: 1 }] }) },
			{ holds: unattended },
		),
		true,
	],
	["state running", facts({ state: "running" }), true],
	["state waiting_children", facts({ state: "waiting_children" }), true],
	["state waiting_background", facts({ state: "waiting_background" }), true],
	["a notice not consumed", facts({ state: "held" }, { holds: unattended, unconsumedNotices: 1 }), true],
	["a held record no hold explains", facts({ state: "held" }), true],
	["a loop not ended", facts({ state: "done" }, { loopActive: true }), true],
	["a pending scheduled prompt", facts({ state: "done" }, { promptScheduled: true }), true],
	["held by an unattended open", facts({ state: "held" }, { holds: unattended }), false],
	["held by a close", facts({ state: "held" }, { holds: new Map([["closing", "unattended"]]) }), false],
	// senpi#8551: a handoff drain holds every open session, idle ones too.
	["held by a handoff drain", facts({ state: "held" }, { holds: new Map([["host-drain", "unattended"]]) }), false],
	[
		"waiting on a question only",
		facts({ state: "waiting_human", ...waits({ human: [humanWait(ID, "question")] }) }),
		false,
	],
	["paused", facts({ state: "paused" }), false],
	["done", facts({ state: "done" }), false],
	["failed", facts({ state: "failed" }), false],
	["cancelled", facts({ state: "cancelled" }), false],
];

describe("what counts as work (senpi#7609)", () => {
	it.each(ROWS)("%s -> resume %s", (_name, rowFacts, resume) => {
		expect(lifecycleNeedsResume(rowFacts)).toBe(resume);
	});
});

describe("the session file's tail", () => {
	it("takes the newest record, folds holds and notices, and ignores other sessions", async () => {
		const path = join(await scratch(), "s.jsonl");
		await writeSessionFile(path, ID, "/", [
			lifecycle(ID, 3, { state: "held" }),
			lifecycle(ID, 2, { state: "running" }),
			lifecycle("another-session", 9, { state: "running" }),
			holdAdded("host-drain"),
			holdReleased("host-drain"),
			holdAdded("unattended"),
			notice("n-1"),
			notice("n-2"),
			noticesConsumed(["n-1", "n-2"]),
		]);
		const tail = await readTailFacts(path, ID);
		expect(tail.record?.seq).toBe(3);
		expect([...tail.holds]).toEqual([["unattended", "unattended"]]);
		expect(tail.unconsumedNotices).toBe(0);
	});

	it("does not see a record just outside the window, so the session resumes", async () => {
		const path = join(await scratch(), "s.jsonl");
		const filler: CustomRecord = { customType: "filler", data: "x".repeat(RESUME_FACT_WINDOW_BYTES) };
		await writeSessionFile(path, ID, "/", [lifecycle(ID, 2), filler]);
		const tail = await readTailFacts(path, ID);
		expect(tail.record).toBeUndefined();
		expect(lifecycleNeedsResume({ ...tail, loopActive: false, promptScheduled: false })).toBe(true);
	});

	it("drops the line the window starts inside and keeps every whole line after it", async () => {
		const path = join(await scratch(), "s.jsonl");
		const cut = lifecycle(ID, 5, { state: "running", pad: "y".repeat(10_000) });
		const last = customLine(lifecycle(ID, 2), 2);
		const fillerBase = customLine({ customType: "filler", data: "" }, 1).length;
		// The window starts 1,000 bytes before the end of the cut record's line.
		const fillerLength = RESUME_FACT_WINDOW_BYTES - 1_000 - last.length - fillerBase;
		await writeSessionFile(path, ID, "/", [
			cut,
			{ customType: "filler", data: "x".repeat(fillerLength) },
			lifecycle(ID, 2),
		]);
		const tail = await readTailFacts(path, ID);
		expect(tail.record?.seq).toBe(2);
		expect(tail.record?.state).toBe("done");
	});

	it("treats a lifecycle record of the session it cannot read as no record", async () => {
		const path = join(await scratch(), "s.jsonl");
		await writeSessionFile(path, ID, "/", [
			lifecycle(ID, 2),
			{ customType: "session-lifecycle", data: { sessionId: ID } },
		]);
		expect((await readTailFacts(path, ID)).record).toBeUndefined();
	});
});

describe("a watch pass's classifier", () => {
	it("resumes a session whose file it cannot read, or whose id it does not know", async () => {
		const dir = await scratch();
		const resumes = parkClassifier(dir);
		expect(await resumes(join(dir, "missing.jsonl"), ID)).toMatchObject({ kind: "unclassified" });
		const path = join(dir, "s.jsonl");
		await writeSessionFile(path, ID, dir, [lifecycle(ID, 2)]);
		expect(await resumes(path, undefined)).toMatchObject({ kind: "unclassified" });
		expect(await resumes(path, ID)).toEqual({ kind: "no_work" });
	});

	it("leaves a session whose loop ended parked, and resumes one whose loop sidecar it cannot read", async () => {
		const dir = await scratch();
		const ended = join(dir, "ended.jsonl");
		await writeSessionFile(ended, ID, dir, [lifecycle(ID, 2)]);
		await writeWaitingLoop(ended, ID, "ended");
		expect(await parkClassifier(dir)(ended, ID)).toEqual({ kind: "no_work" });
		await mkdir(join(dir, "extensions", "loop"), { recursive: true });
		await writeFile(join(dir, "extensions", "loop", `${encodeURIComponent(ID)}.json`), "{not json", "utf8");
		expect(await parkClassifier(dir)(ended, ID)).toMatchObject({ kind: "unclassified" });
	});

	it("resumes every session while the scheduled-prompt store holds a record it cannot read", async () => {
		const dir = await scratch();
		const path = join(dir, "s.jsonl");
		await writeSessionFile(path, ID, dir, [lifecycle(ID, 2)]);
		await mkdir(join(dir, "schedule", "pending"), { recursive: true });
		await writeFile(join(dir, "schedule", "pending", "sch_000000000000.json"), "{not json", "utf8");
		expect(await parkClassifier(dir)(path, ID)).toMatchObject({ kind: "unclassified" });
	});
});
