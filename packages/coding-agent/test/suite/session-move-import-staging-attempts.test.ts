/**
 * senpi#4016 (L3): an import assembles the session it lands in a staging folder, outside the move's record lock, and a
 * caller that sends the import again while the first still runs gets two imports of one move into one folder. With one
 * staging folder per move, an import that found no finished staged file removed the folder and staged again while the
 * other was still assembling in it, so the two wrote into one file: here both appended their `session_moved_in`, and
 * the session landed recording the move twice. Each attempt stages in a folder of its own: one import lands, the
 * other answers the landed session, and the move is accepted.
 */
import { existsSync } from "node:fs";
import { basename, join, sep } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getDefaultSessionDir, SessionManager } from "../../src/core/session-manager.ts";
import { importMovedSession } from "../../src/core/session-move/import.ts";
import { MoveLedger } from "../../src/core/session-move/move-ledger.ts";
import type { MoveId } from "../../src/core/session-move/ownership.ts";
import { customTypes, MOVE, setup } from "./session-move-fixture.ts";

type World = Awaited<ReturnType<typeof setup>>;

afterEach(() => {
	vi.restoreAllMocks();
});

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
	let resolve = () => {};
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

/** Waits at the door of its commit: it staged, the record is receiving, nothing is stamped and the lock is free. */
class WaitsBeforeCommit extends MoveLedger {
	readonly reached = deferred();
	readonly gate = deferred();

	override async commit<T>(
		moveId: MoveId,
		target: string,
		rename: (stampStands: () => Promise<void>) => T | Promise<T>,
		prepare?: () => void | Promise<void>,
	): Promise<T> {
		this.reached.resolve();
		await this.gate.promise;
		return super.commit(moveId, target, rename, prepare);
	}
}

const stagingOf = (world: World) => join(getDefaultSessionDir(world.cwdB), ".move-staging");

/**
 * Holds the first import that opens its staged session file to append `session_moved_in`: it copied and hashed the
 * session and its sidecars, and has not written the entry yet.
 */
function holdFirstMovedInEntry(world: World) {
	const reached = deferred();
	const gate = deferred();
	const open = SessionManager.openAsync.bind(SessionManager);
	let held = false;
	vi.spyOn(SessionManager, "openAsync").mockImplementation(async (...args) => {
		if (!held && String(args[0]).startsWith(`${stagingOf(world)}${sep}`)) {
			held = true;
			reached.resolve();
			await gate.promise;
		}
		return open(...args);
	});
	return { reached: reached.promise, resume: gate.resolve };
}

const importWith = (world: World, ledger: MoveLedger) =>
	importMovedSession({
		bundleDir: world.bundleDir,
		targetCwd: world.cwdB,
		ledger,
		readIdentity: world.readIdentity,
	}).then(
		(value) => ({ value }),
		(error: unknown) => ({
			refused: typeof error === "object" && error !== null && "code" in error ? String(error.code) : String(error),
		}),
	);

describe("two imports of one move into one folder at once (senpi#4016)", () => {
	it("#given the second stages while the first is about to write its moved-in entry #when both finish #then one lands, the other answers it, and the move is accepted", async () => {
		const world = await setup();
		const first = holdFirstMovedInEntry(world);
		const second = new WaitsBeforeCommit(world.ledger.dir);

		const importFirst = importWith(world, world.ledger);
		await first.reached;
		const importSecond = importWith(world, second);
		await second.reached.promise;
		first.resume();
		const firstAnswer = await importFirst;
		second.gate.resolve();
		const secondAnswer = await importSecond;

		const landing = join(getDefaultSessionDir(world.cwdB), basename(world.source));
		expect({
			first: firstAnswer,
			second: secondAnswer,
			record: await world.ledger.answerStatus(MOVE, { movedIn: false }),
			landed: existsSync(landing) ? customTypes(landing) : [],
			staging: existsSync(join(stagingOf(world), encodeURIComponent(MOVE))),
		}).toEqual({
			first: { value: { sessionFile: landing } },
			second: { value: { sessionFile: landing } },
			record: { state: "accepted" },
			landed: ["session_released", "session_moved_in"],
			staging: false,
		});
	});
});
