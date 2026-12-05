/**
 * senpi#4016 (L3): an import assembles the session it lands in a staging folder, outside the move's record lock, and a
 * caller that sends the import again while the first still runs gets two imports of one move into one folder. With one
 * staging folder per move, the second removed what the first was still copying, and the first then failed the whole
 * move (`import_failed`) though the second could still land it. Each attempt stages in a folder of its own: one import
 * lands, the other answers the landed session, and the move is accepted.
 */
import { existsSync } from "node:fs";
import { basename, join, sep } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getDefaultSessionDir } from "../../src/core/session-manager.ts";
import { importMovedSession } from "../../src/core/session-move/import.ts";
import { customTypes, MOVE, setup } from "./session-move-fixture.ts";

type World = Awaited<ReturnType<typeof setup>>;

const disk = vi.hoisted(() => ({
	beforeCopy: undefined as ((to: string) => Promise<void>) | undefined,
	afterCopy: undefined as ((to: string) => Promise<void>) | undefined,
}));

// A test holds an import right before or right after one copy into staging, where a slow disk would hold it.
vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		copyFile: async (...args: Parameters<typeof actual.copyFile>) => {
			await disk.beforeCopy?.(String(args[1]));
			await actual.copyFile(...args);
			await disk.afterCopy?.(String(args[1]));
		},
	};
});

afterEach(() => {
	disk.beforeCopy = undefined;
	disk.afterCopy = undefined;
});

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
	let resolve = () => {};
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

const stagingOf = (world: World) => join(getDefaultSessionDir(world.cwdB), ".move-staging");

const importOnce = (world: World) =>
	importMovedSession({
		bundleDir: world.bundleDir,
		targetCwd: world.cwdB,
		ledger: world.ledger,
		readIdentity: world.readIdentity,
	}).then(
		(value) => ({ value }),
		(error: unknown) => ({
			refused: typeof error === "object" && error !== null && "code" in error ? String(error.code) : String(error),
		}),
	);

/**
 * Holds the first import right after it copied the session file into staging (its sidecars, its hashes and its
 * moved-in entry still to come), and the second right before it copies the session file into staging.
 */
function holdBothStagedSessionCopies(world: World) {
	const first = { copied: deferred(), gate: deferred() };
	const second = { atCopy: deferred(), gate: deferred() };
	let copies = 0;
	const isStagedSession = (to: string) =>
		basename(to) === basename(world.source) && to.startsWith(`${stagingOf(world)}${sep}`);
	disk.beforeCopy = async (to) => {
		if (!isStagedSession(to) || ++copies !== 2) return;
		second.atCopy.resolve();
		await second.gate.promise;
	};
	disk.afterCopy = async (to) => {
		if (!isStagedSession(to) || copies !== 1) return;
		first.copied.resolve();
		await first.gate.promise;
	};
	return { first, second };
}

describe("two imports of one move into one folder at once (senpi#4016)", () => {
	it("#given the second starts staging while the first is mid-copy #when both finish #then one lands, the other answers it, and the move is accepted", async () => {
		const world = await setup();
		const { first, second } = holdBothStagedSessionCopies(world);

		const importFirst = importOnce(world);
		await first.copied.promise;
		const importSecond = importOnce(world);
		await second.atCopy.promise;
		first.gate.resolve();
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
