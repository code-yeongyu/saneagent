import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { opened } from "../rpc-inprocess-host-metrics.ts";
import { createInProcessRig } from "../rpc-inprocess-host-support.ts";

// senpi#6244: the host stop ends each running turn with `abortForHostShutdown()` (senpi#6190), but the fake sessions
// the in-process rig and the other router tests build had no such method. Every stop then failed that abort with a
// TypeError (logged as "host shutdown abort ... failed") and ran its teardown with the turn still streaming, a path
// production never takes.

const scratches: string[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(scratches.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

it("a host stop ends a streaming session's turn through the session's host-shutdown abort", async () => {
	const dir = await mkdtemp(join(tmpdir(), "senpi-6244-"));
	scratches.push(dir);
	const rig = createInProcessRig(dir);
	const session = opened(await rig.open("conn-a", { cwd: dir, sessionPath: join(dir, "streaming.jsonl") }), 0);
	const turn = rig.turns.get(session.state.sessionFile);
	if (!turn) throw new Error("No turn control for the opened session");
	turn.start();
	const stderr: string[] = [];
	vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
		stderr.push(String(chunk));
		return true;
	});

	await rig.router.dispose();

	expect(stderr.filter((line) => line.includes("host shutdown abort"))).toEqual([]);
	expect(turn.aborted).toBe(true);
});
