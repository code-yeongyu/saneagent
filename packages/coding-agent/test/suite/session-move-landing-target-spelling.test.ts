/**
 * senpi#4016 (L2): a move's record keeps the session file it lands as, and every later import of the move is compared
 * to it. Compared as text, a retry into the same session folder spelled another way (through a symbolic link, or in
 * another letter case on a file system that folds case) was refused `move_fenced`, though it names the same file.
 */
import { realpathSync, symlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";
import { getDefaultSessionDir } from "../../src/core/session-manager.ts";
import { importMovedSession } from "../../src/core/session-move/import.ts";
import { MoveLedger } from "../../src/core/session-move/move-ledger.ts";
import { MOVE, setup } from "./session-move-fixture.ts";

type World = Awaited<ReturnType<typeof setup>>;

const importInto = (world: World, sessionDir: string) =>
	importMovedSession({
		bundleDir: world.bundleDir,
		targetCwd: world.cwdB,
		ledger: world.ledger,
		readIdentity: world.readIdentity,
		sessionDir,
	}).then(
		({ sessionFile }) => ({ landedAt: realpathSync(sessionFile) }),
		(error: unknown) => ({
			refused: typeof error === "object" && error !== null && "code" in error ? String(error.code) : String(error),
		}),
	);

function folderAndLink(world: World) {
	const folder = getDefaultSessionDir(world.cwdB);
	const link = join(world.base, "sessions-link");
	symlinkSync(folder, link, "dir");
	return { folder, link, landing: join(folder, basename(world.source)) };
}

describe("a retry into the same session folder spelled through a symbolic link (senpi#4016)", () => {
	it("#given the move landed through the folder's own path #when it is imported again through a link to it #then it answers the landed session", async () => {
		const world = await setup();
		const { folder, link, landing } = folderAndLink(world);
		await importInto(world, folder);

		expect(await importInto(world, link)).toEqual({ landedAt: landing });
		expect(await world.ledger.answerStatus(MOVE, { movedIn: false })).toEqual({ state: "accepted" });
	});

	it("#given an import that started receiving through the folder's own path and stopped #when the import is sent again through a link to it #then it lands there", async () => {
		const world = await setup();
		const { link, landing } = folderAndLink(world);
		await world.ledger.beginReceive(MOVE, landing, { cwd: world.cwdB });

		expect(await importInto(world, link)).toEqual({ landedAt: landing });
		expect(await world.ledger.answerStatus(MOVE, { movedIn: false })).toEqual({ state: "accepted" });
	});
});

describe("a landing target spelled in another letter case (senpi#4016)", () => {
	it.each([
		["folds case", "accepted", true],
		["keeps case apart", "move_fenced", false],
	])(
		"#given a session folder whose file system %s #when the landed file is confirmed in another case #then it is %s",
		async (_case, outcome, folds) => {
			const world = await setup();
			const ledger = new MoveLedger(world.ledger.dir, {
				probeNameFolding: async () => ({ letterCase: folds, unicodeForm: folds }),
			});
			await ledger.beginReceive(MOVE, join(world.base, "Sessions", "landed.jsonl"));

			const confirmed = ledger.confirmLanded(MOVE, join(world.base, "sessions", "landed.jsonl"), false).then(
				() => "accepted",
				(error: unknown) => (typeof error === "object" && error !== null && "code" in error ? error.code : error),
			);

			expect(await confirmed).toBe(outcome);
		},
	);
});
