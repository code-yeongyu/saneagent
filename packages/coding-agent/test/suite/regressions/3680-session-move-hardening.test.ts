/**
 * senpi#3680: follow-up hardening of the session move. A commit reads the record through its ready window, and a
 * bundle for a move this device never readied is declined as `chunk_without_ready` whatever the bundle or the folder
 * would have answered.
 */
import { appendFileSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { importMovedSession } from "../../../src/core/session-move/import.ts";
import { MoveFencedError, MoveLedger, READY_TTL_MS } from "../../../src/core/session-move/move-ledger.ts";
import type { MoveId } from "../../../src/core/session-move/ownership.ts";
import { MOVE, OTHER, setup } from "../session-move-fixture.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function payloadFile(bundleDir: string): string {
	const file = readdirSync(bundleDir, { recursive: true, withFileTypes: true }).find(
		(entry) => entry.isFile() && entry.name !== "manifest.json",
	);
	if (!file) throw new Error("bundle has no payload file");
	return join(file.parentPath, file.name);
}

describe("senpi#3680 session move hardening", () => {
	it("#given a ready move whose window passed #when a commit runs #then the move is first declined as expired", async () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "senpi-3680-commit-")));
		dirs.push(dir);
		const clock = { now: 1_000_000 };
		const ledger = new MoveLedger(dir, { now: () => clock.now });
		const move = "move-3680" as MoveId;
		await ledger.prepare(move);
		clock.now += READY_TTL_MS;

		const refusal = await ledger.commit(move, "/sessions/landing.jsonl", () => undefined).catch((error) => error);

		expect(refusal).toBeInstanceOf(MoveFencedError);
		expect((refusal as MoveFencedError).record).toEqual({ state: "declined", reason: "expired" });
	});

	it("#given a never-readied move whose bundle does not verify #then it is declined chunk_without_ready", async () => {
		const { cwdB, bundleDir, ledger, readIdentity } = await setup(undefined, undefined, { ready: false });
		appendFileSync(payloadFile(bundleDir), "tampered");

		await expect(importMovedSession({ bundleDir, targetCwd: cwdB, ledger, readIdentity })).rejects.toBeInstanceOf(
			MoveFencedError,
		);
		expect(await ledger.answerStatus(MOVE, { movedIn: false })).toEqual({
			state: "declined",
			reason: "chunk_without_ready",
		});
	});

	it("#given a never-readied move into another repository #then it is declined chunk_without_ready", async () => {
		const { cwdB, bundleDir, ledger, readIdentity } = await setup(OTHER, undefined, { ready: false });

		await expect(importMovedSession({ bundleDir, targetCwd: cwdB, ledger, readIdentity })).rejects.toBeInstanceOf(
			MoveFencedError,
		);
		expect(await ledger.answerStatus(MOVE, { movedIn: false })).toEqual({
			state: "declined",
			reason: "chunk_without_ready",
		});
	});
});
