import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PromptPreflight } from "../../../src/modes/rpc/prompt-preflights.ts";
import type { RpcCommand } from "../../../src/modes/rpc/rpc-types.ts";
import { opened } from "../rpc-inprocess-host-metrics.ts";
import { createInProcessRig } from "../rpc-inprocess-host-support.ts";

// senpi#8514: a generation past its handoff grace refuses a turn-starting input before anything of it is recorded and
// parks the idle session at once; a preflight still open is failed by its own age, never by the drain's.

const GRACE_MS = 1_000;
const REFUSED = "refused-after-grace-8514";

const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function scratch(): Promise<string> {
	// The rig keys each session's turn by the path its runtime resolved.
	const dir = await realpath(await mkdtemp(join(tmpdir(), "drain-late-input-")));
	dirs.push(dir);
	return dir;
}

function heldPreflights() {
	const open = new Set<PromptPreflight>();
	let abandoned = 0;
	return {
		list: () => [...open],
		add() {
			const preflight: PromptPreflight = {
				abandon: () => {
					if (open.delete(preflight)) abandoned++;
				},
			};
			open.add(preflight);
		},
		get abandoned() {
			return abandoned;
		},
	};
}

describe("senpi#8514 a draining generation past its handoff grace", () => {
	it.each([
		["prompt", { type: "prompt", message: REFUSED }],
		["follow_up whenIdle start", { type: "follow_up", message: REFUSED, whenIdle: "start" }],
	] as const)(
		"refuses a %s to an idle session before the session sees it, and parks that session",
		async (_label, input) => {
			// Given
			const dir = await scratch();
			const sessionPath = join(dir, "late.jsonl");
			let now = 0;
			const parked = Promise.withResolvers<void>();
			const received: RpcCommand[] = [];
			await using rig = createInProcessRig(
				dir,
				{ now: () => now, handoffGraceMs: GRACE_MS, onHandoffParked: async () => parked.resolve() },
				async (command) => {
					received.push(command);
				},
			);
			const { sessionId } = opened(await rig.open("client", { cwd: dir, sessionPath }), 0);
			const bystander = opened(await rig.open("client", { cwd: dir, sessionPath: join(dir, "bystander.jsonl") }), 1);
			const turn = rig.turns.get(sessionPath);
			if (turn === undefined) throw new Error("The rig created no turn for the session");
			// A running turn keeps the session on this generation past the grace, and an open in flight holds every other
			// park of the drain back (the holder the issue observed).
			turn.start();
			const host: { opensInFlight: number } = Reflect.get(rig.router, "context");
			host.opensInFlight++;
			await rig.router.beginDrain();
			now = GRACE_MS;

			// When: the turn ends, and the input arrives before any drain pass parks the now idle session.
			turn.finish();
			const response = await rig.send("client", { ...input, id: "late", sessionId } as RpcCommand & { id: string });
			await rig.router.beginDrain();

			// Then
			expect(response).toMatchObject({ success: false, errorCode: "handoff_preflight_expired" });
			expect(received.filter((command) => command.type === input.type)).toEqual([]);
			await parked.promise;
			const closed = rig.recordsFor("client").filter((record) => record.type === "session_closed");
			expect(closed).toEqual([expect.objectContaining({ sessionId, reason: "handoff_parked", sessionPath })]);
			expect(closed.some((record) => record.sessionId === bystander.sessionId)).toBe(false);
			host.opensInFlight--;
			expect(await readFile(sessionPath, "utf8")).not.toContain(REFUSED);
		},
	);

	it.each([
		["its own grace", 10_000, 2_500],
		["one grace before the retirement deadline", 3_000, 2_000],
	] as const)("abandons a preflight acknowledged after the grace only at %s", async (_label, retireMs, abandonAt) => {
		// Given
		const dir = await scratch();
		let now = 0;
		const preflights = heldPreflights();
		await using rig = createInProcessRig(
			dir,
			{ now: () => now, handoffGraceMs: GRACE_MS, handoffRetireMs: retireMs },
			async (command) => {
				if (command.type === "prompt") preflights.add();
			},
			{ openPreflights: preflights.list },
		);
		const sessionPath = join(dir, "busy.jsonl");
		const { sessionId } = opened(await rig.open("client", { cwd: dir, sessionPath }), 0);
		const turn = rig.turns.get(sessionPath);
		if (turn === undefined) throw new Error("The rig created no turn for the session");
		turn.start();
		await rig.router.beginDrain();

		// When: a prompt joins the running turn half a grace after the grace ended.
		now = GRACE_MS * 1.5;
		await rig.send("client", {
			type: "prompt",
			id: "fresh",
			sessionId,
			message: "fresh",
			streamingBehavior: "followUp",
		});
		await rig.router.beginDrain();

		// Then
		expect(preflights.abandoned).toBe(0);
		now = abandonAt - 1;
		await rig.router.beginDrain();
		expect(preflights.abandoned).toBe(0);
		now = abandonAt;
		await rig.router.beginDrain();
		expect(preflights.abandoned).toBe(1);
	});
});
