/**
 * `release_session` on the in-process runtime: the real router, registry and writer over a real
 * `SessionManager`, with turns the test drives. A released session is gone from the host and its file
 * opens standalone exactly as `senpi --session <path>` opens it; every refusal leaves the host owning
 * the session unchanged.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SessionMovedAwayError } from "../../src/core/session-move/ownership.ts";
import type { RpcCommand } from "../../src/modes/rpc/rpc-types.ts";
import { SESSION_RELEASED_ENTRY_TYPE } from "../../src/modes/rpc/session-release.ts";
import { opened } from "./rpc-inprocess-host-metrics.ts";
import { createInProcessRig, type FakeTurn } from "./rpc-inprocess-host-support.ts";

const scratches: string[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(scratches.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function rigDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "senpi-release-"));
	scratches.push(dir);
	return dir;
}

type Rig = ReturnType<typeof createInProcessRig>;

/** One retained session with a settled exchange on disk, opened by `conn-a`. */
async function openExchange(rig: Rig, dir: string, name: string) {
	const session = opened(
		await rig.open("conn-a", { cwd: dir, sessionPath: join(dir, `${name}.jsonl`), retain_on_disconnect: true }),
		0,
	);
	const turn: FakeTurn | undefined = rig.turns.get(session.state.sessionFile);
	if (!turn) throw new Error("no turn control for the opened session");
	turn.start();
	turn.finish();
	return { sessionId: session.sessionId, sessionPath: session.state.sessionFile, turn };
}

async function release(
	rig: Rig,
	sessionId: string,
	fields: Partial<Extract<RpcCommand, { type: "release_session" }>> = {},
): Promise<Record<string, unknown>> {
	const response = await rig.router.handle({
		type: "release_session",
		id: "rel",
		sessionId,
		reason: "takeover",
		...fields,
	});
	await rig.settle();
	if (response === undefined) throw new Error("release_session answered nothing");
	return { ...response };
}

function standaloneEntries(sessionPath: string) {
	return SessionManager.open(sessionPath).getEntries();
}

describe("release_session", () => {
	it("#given reason move with a move id #then the release records move_id and target and the file refuses further writes", async () => {
		const dir = await rigDir();
		await using rig = createInProcessRig(dir);
		const { sessionId, sessionPath } = await openExchange(rig, dir, "moving");
		await rig.drop("conn-a");

		const reply = await release(rig, sessionId, { reason: "move", moveId: "move-7", target: "laptop" });

		expect(reply).toMatchObject({ success: true, data: { released: true, session_path: sessionPath } });
		const released = (await standaloneEntries(sessionPath)).filter(
			(entry) => entry.type === "custom" && entry.customType === SESSION_RELEASED_ENTRY_TYPE,
		);
		expect(released).toEqual([
			expect.objectContaining({
				data: expect.objectContaining({ reason: "move", move_id: "move-7", target: "laptop" }),
			}),
		]);
		expect(() =>
			SessionManager.open(sessionPath).appendMessage({ role: "user", content: "late", timestamp: 1 }),
		).toThrow(SessionMovedAwayError);
	});

	it("#given reason move without a move id #then the release is refused and the session stays", async () => {
		const dir = await rigDir();
		await using rig = createInProcessRig(dir);
		const { sessionId } = await openExchange(rig, dir, "no-id");
		await rig.drop("conn-a");

		const reply = await release(rig, sessionId, { reason: "move" });

		expect(reply).toMatchObject({ success: false, error: "invalid_release_reason" });
		expect((await rig.list()).map((row) => row.sessionId)).toContain(sessionId);
	});
	it("#given reason move with a move id that is not a plain id #then the release is refused and nothing seals the file (senpi#3662)", async () => {
		const dir = await rigDir();
		await using rig = createInProcessRig(dir);
		const { sessionId, sessionPath } = await openExchange(rig, dir, "bad-move-id");
		await rig.drop("conn-a");

		for (const moveId of ["../x", "..", ".", "a/b", "a\\b", "x".repeat(200)]) {
			const reply = await release(rig, sessionId, { reason: "move", moveId, target: "laptop" });
			expect(reply).toMatchObject({ success: false, error: "invalid_release_reason" });
		}

		expect((await rig.list()).map((row) => row.sessionId)).toContain(sessionId);
		expect(
			(await standaloneEntries(sessionPath)).some(
				(entry) => entry.type === "custom" && entry.customType === SESSION_RELEASED_ENTRY_TYPE,
			),
		).toBe(false);
	});

	it("#given a session whose own id is not a plain id #when it is released for a move #then the release is refused and nothing seals the file (senpi#3662)", async () => {
		const dir = await rigDir();
		await using rig = createInProcessRig(dir);
		const sessionPath = join(dir, "crafted.jsonl");
		const header = {
			type: "session",
			version: 3,
			id: "a".repeat(129),
			timestamp: "2026-10-19T00:00:00.000Z",
			cwd: dir,
		};
		await writeFile(sessionPath, `${JSON.stringify(header)}\n`);
		const session = opened(await rig.open("conn-a", { cwd: dir, sessionPath, retain_on_disconnect: true }), 0);
		await rig.drop("conn-a");

		const reply = await release(rig, session.sessionId, { reason: "move", moveId: "move-8", target: "laptop" });

		expect(reply).toMatchObject({
			success: false,
			error: "release_unsupported",
			errorData: { detail: "session_id_not_plain" },
		});
		expect((await rig.list()).map((row) => row.sessionId)).toContain(session.sessionId);
		expect(
			(await standaloneEntries(sessionPath)).some(
				(entry) => entry.type === "custom" && entry.customType === SESSION_RELEASED_ENTRY_TYPE,
			),
		).toBe(false);
	});

	// senpi#3680: the seal names the session id read after the interrupt's awaits, so that is the one checked.
	it("#given a move release that interrupts #when the session id stops being plain during the interrupt #then nothing seals the file", async () => {
		const dir = await rigDir();
		await using rig = createInProcessRig(dir);
		const { sessionId, sessionPath, turn } = await openExchange(rig, dir, "id-change");
		await rig.drop("conn-a");
		turn.start();
		const manager = rig.registry.peek(sessionId)?.runtime?.session.sessionManager;
		if (!manager) throw new Error("no session manager for the opened session");

		const settling = rig.teardown.hold();
		const replying = release(rig, sessionId, { reason: "move", moveId: "move-9", target: "laptop", interrupt: true });
		await settling;
		vi.spyOn(manager, "getSessionId").mockReturnValue("a".repeat(129));
		rig.teardown.release();
		const reply = await replying;

		expect(reply).toMatchObject({
			success: false,
			error: "release_unsupported",
			errorData: { detail: "session_id_not_plain", interrupted: true },
		});
		expect(
			(await standaloneEntries(sessionPath)).some(
				(entry) => entry.type === "custom" && entry.customType === SESSION_RELEASED_ENTRY_TYPE,
			),
		).toBe(false);
	});

	it("hands an idle, detached session over: the host drops it and its file opens standalone", async () => {
		// Given: a retained session with one exchange, whose only client detached.
		const dir = await rigDir();
		await using rig = createInProcessRig(dir);
		const { sessionId, sessionPath } = await openExchange(rig, dir, "idle");
		await rig.drop("conn-a");
		await rig.open("conn-b", { cwd: dir });

		// When: the session is released for a takeover.
		const reply = await release(rig, sessionId);

		// Then: the host answers with the file, lists the session no more, and says why it went away.
		expect(reply).toMatchObject({
			success: true,
			command: "release_session",
			data: { released: true, session_path: sessionPath, attachments: 0 },
		});
		expect((await rig.list()).map((row) => row.sessionPath)).not.toContain(sessionPath);
		expect(rig.recordsFor("conn-b")).toContainEqual({
			type: "session_closed",
			sessionId,
			reason: "released",
			sessionPath,
		});
		// And: the same JSONL opens standalone, holding the exchange and the release bookkeeping entry.
		const entries = await standaloneEntries(sessionPath);
		expect(entries.some((entry) => entry.type === "message" && entry.message.role === "assistant")).toBe(true);
		const released = entries.filter(
			(entry) => entry.type === "custom" && entry.customType === SESSION_RELEASED_ENTRY_TYPE,
		);
		expect(released).toEqual([
			expect.objectContaining({
				data: expect.objectContaining({ reason: "takeover", interrupted: false, attachments: 0 }),
			}),
		]);
	});

	it("refuses mid-turn with turn_active, lets the turn finish, and keeps the session on the host", async () => {
		// Given: a detached session running a turn.
		const dir = await rigDir();
		await using rig = createInProcessRig(dir);
		const { sessionId, sessionPath, turn } = await openExchange(rig, dir, "busy");
		await rig.drop("conn-a");
		turn.start();

		// When: a release arrives while the turn streams.
		const reply = await release(rig, sessionId);

		// Then: refused, nothing aborted, and the turn completes on the host that still owns the path.
		expect(reply).toMatchObject({ success: false, error: "turn_active" });
		expect(turn.aborted).toBe(false);
		turn.finish();
		await rig.settle();
		expect(await rig.list()).toEqual([expect.objectContaining({ sessionId, sessionPath, status: "open" })]);
		expect(
			(await standaloneEntries(sessionPath)).filter(
				(entry) => entry.type === "message" && entry.message.role === "assistant",
			),
		).toHaveLength(2);
		expect(
			(await standaloneEntries(sessionPath)).some(
				(entry) => entry.type === "custom" && entry.customType === SESSION_RELEASED_ENTRY_TYPE,
			),
		).toBe(false);
	});

	it("aborts the turn first and then releases when interrupt is set", async () => {
		// Given: a detached session running a turn.
		const dir = await rigDir();
		await using rig = createInProcessRig(dir);
		const { sessionId, sessionPath, turn } = await openExchange(rig, dir, "interrupt");
		await rig.drop("conn-a");
		turn.start();

		// When: the release asks for an interrupt.
		const reply = await release(rig, sessionId, { interrupt: true });

		// Then: the run was aborted, the session released, and the bookkeeping entry says it was interrupted.
		expect(turn.aborted).toBe(true);
		expect(reply).toMatchObject({ success: true, data: { released: true, session_path: sessionPath } });
		expect(await rig.list()).toEqual([]);
		expect(
			(await standaloneEntries(sessionPath)).filter(
				(entry) => entry.type === "custom" && entry.customType === SESSION_RELEASED_ENTRY_TYPE,
			),
		).toEqual([expect.objectContaining({ data: expect.objectContaining({ interrupted: true }) })]);
	});

	it("refuses while a client is attached unless force, and force tells that client it was released", async () => {
		// Given: a session its opener is still attached to.
		const dir = await rigDir();
		await using rig = createInProcessRig(dir);
		const { sessionId, sessionPath } = await openExchange(rig, dir, "attached");

		// When / Then: a plain release names the attachment count and changes nothing.
		expect(await release(rig, sessionId)).toMatchObject({
			success: false,
			error: "attached",
			errorData: { attachments: 1 },
		});
		expect(await rig.list()).toEqual([expect.objectContaining({ sessionId, attachments: 1 })]);

		// When / Then: a forced release goes through and the attached client learns not to reopen it here.
		expect(await release(rig, sessionId, { force: true })).toMatchObject({
			success: true,
			data: { released: true, session_path: sessionPath, attachments: 1 },
		});
		expect(rig.recordsFor("conn-a")).toContainEqual({
			type: "session_closed",
			sessionId,
			reason: "released",
			sessionPath,
		});
		expect(await rig.list()).toEqual([]);
	});

	it("answers unknown_session for a second release and invalid_release_reason for another reason", async () => {
		// Given: a session released once.
		const dir = await rigDir();
		await using rig = createInProcessRig(dir);
		const first = await openExchange(rig, dir, "twice");
		const other = await openExchange(rig, dir, "reason");
		await rig.drop("conn-a");
		expect(await release(rig, first.sessionId)).toMatchObject({ success: true });

		// When / Then: the handle no longer resolves, and a reason other than takeover is refused untouched.
		expect(await release(rig, first.sessionId)).toMatchObject({ success: false, error: "unknown_session" });
		const wrongReason = { reason: "evict" } as unknown as Partial<Extract<RpcCommand, { type: "release_session" }>>;
		expect(await release(rig, other.sessionId, wrongReason)).toMatchObject({
			success: false,
			error: "invalid_release_reason",
		});
		expect(await rig.list()).toEqual([expect.objectContaining({ sessionId: other.sessionId, status: "open" })]);
	});
});
