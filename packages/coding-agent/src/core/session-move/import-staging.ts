/**
 * Where one import attempt assembles the session it is about to land (senpi#4016): a folder of its own,
 * `<sessionDir>/.move-staging/<moveId>/attempt-<random>`. Staging runs outside the move's record lock, and imports of
 * one move overlap when a caller sends the import again while the first still runs; with one folder per move, the
 * second removed what the first was still copying and the first failed the whole move. So an attempt writes, commits
 * from and removes only its own folder, and never reuses what another attempt staged.
 */
import { copyFile, mkdir, mkdtemp, rm, rmdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { SessionManager } from "../session-manager.ts";
import { EXTENSION_STATE_PREFIX, MoveBundleInvalidError, type MoveManifest, sha256File } from "./bundle.ts";
import { EXTENSION_STATE_PAYLOAD } from "./extension-state.ts";
import { type MoveId, SESSION_MOVED_IN } from "./ownership.ts";
import { requeueInput } from "./requeue.ts";
import { STAGED_PAYLOADS, stagedName } from "./staged-layout.ts";

const moveStagingFolder = (sessionDir: string, moveId: MoveId): string =>
	join(sessionDir, ".move-staging", encodeURIComponent(moveId));

/** Staging is clutter once its attempt ended: a removal that fails never replaces what the import answers. */
const discard = (path: string): Promise<void> => rm(path, { recursive: true, force: true }).catch(() => undefined);

/** Makes this attempt's folder. The move's folder is removed whenever it empties, so it is made again when it is gone. */
async function makeAttemptFolder(moveFolder: string): Promise<string> {
	for (;;) {
		await mkdir(moveFolder, { recursive: true });
		try {
			return await mkdtemp(join(moveFolder, "attempt-"));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
}

/** Runs `use` on a staging folder made for this attempt alone, then removes it, and the move's folder once empty. */
export async function withStagingAttempt<T>(
	sessionDir: string,
	moveId: MoveId,
	use: (staging: string) => Promise<T>,
): Promise<T> {
	const moveFolder = moveStagingFolder(sessionDir, moveId);
	const staging = await makeAttemptFolder(moveFolder);
	try {
		return await use(staging);
	} finally {
		await discard(staging);
		await rmdir(moveFolder).catch(() => undefined);
	}
}

/**
 * Once this move landed nothing of its staging can land again: what attempts that died left is removed with it. An
 * attempt still staging loses its folder too, and answers the landed session (`importMovedSession`).
 */
export const discardMoveStaging = (sessionDir: string, moveId: MoveId): Promise<void> =>
	discard(moveStagingFolder(sessionDir, moveId));

/** Copies the payload files into staging and checks each copy, so nothing changed after `verifyBundle` is placed. */
async function stagePayloads(bundleDir: string, manifest: MoveManifest, staging: string): Promise<void> {
	for (const file of manifest.payloads.flatMap((payload) => payload.files)) {
		const to = join(staging, STAGED_PAYLOADS, file.path);
		await mkdir(dirname(to), { recursive: true });
		await copyFile(join(bundleDir, file.path), to);
		if ((await sha256File(to)) !== file.sha256) throw new MoveBundleInvalidError(`${file.path} changed in transit`);
	}
}

/**
 * Assembles the session in this attempt's `staging` as the session folder will hold it: the session file and its
 * sidecars, the payload files, then `session_moved_in` and the queued input. Returns the staged session file, which
 * the commit renames into place.
 */
export async function stageSession(
	bundleDir: string,
	manifest: MoveManifest,
	staging: string,
	from: string,
): Promise<string> {
	const file = join(staging, manifest.sessionFileName);
	const listed = [manifest.session, ...manifest.sidecars];
	const stagedAt = (item: (typeof listed)[number]) =>
		item === manifest.session ? file : join(staging, stagedName(manifest, item));
	for (const item of listed) {
		await mkdir(dirname(stagedAt(item)), { recursive: true });
		await copyFile(join(bundleDir, item.path), stagedAt(item));
	}
	await stagePayloads(bundleDir, manifest, staging);
	// The entry below names the listed session's hash and sidecars land with the session, so every staged copy of the
	// session file and of a sidecar is hashed first, once all are in place: neither the entry nor the landing carries
	// bytes that are not the listed ones (senpi#6575). Payload files are hashed as they are staged.
	for (const item of listed)
		if ((await sha256File(stagedAt(item))) !== item.sha256)
			throw new MoveBundleInvalidError(`${item.path} changed in transit`);
	(await SessionManager.openAsync(file, staging)).appendCustomEntry(SESSION_MOVED_IN, {
		move_id: manifest.moveId,
		session_id: manifest.sessionId,
		from,
		// The hash of the session's bytes as they were staged from the bundle. The landed file is not those bytes:
		// this entry and the queued input are appended to it. Nothing in this repository reads the field.
		bundle_sha256: manifest.session.sha256,
		moved_in_at: new Date().toISOString(),
	});
	await requeueInput(file, manifest.moveId, manifest.droppedUserMessages);
	return file;
}

const extensionStateFiles = (manifest: MoveManifest) =>
	manifest.payloads.filter((payload) => payload.kind === EXTENSION_STATE_PAYLOAD).flatMap((p) => p.files);

export async function placeExtensionState(
	staging: string,
	manifest: MoveManifest,
	dir: string,
	assertHeld: () => void,
): Promise<void> {
	const files = extensionStateFiles(manifest);
	if (files.length === 0) return;
	assertHeld();
	await rm(dir, { recursive: true, force: true });
	for (const file of files) {
		const to = join(dir, file.path.slice(EXTENSION_STATE_PREFIX.length));
		assertHeld();
		await mkdir(dirname(to), { recursive: true });
		assertHeld();
		await copyFile(join(staging, STAGED_PAYLOADS, file.path), to);
	}
}
