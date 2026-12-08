import { realpath } from "node:fs/promises";
import { FileLockLostError, lockWithLossHandling } from "../../../file-lock.ts";
import {
	CredentialStoreBusyError,
	FILE_STORAGE_LOCK_OPTIONS,
	FILE_STORAGE_LOCK_RETRY_MAX_DELAY_MS,
	FILE_STORAGE_LOCK_RETRY_MIN_DELAY_MS,
	isLockError,
} from "../../../lockfile-policy.ts";
import { serializeByKey } from "../../../session-sidecar-store.ts";
import type { ClaudeCliLoginRead } from "./claude-cli-account-dir.ts";

/**
 * How long one refresh run may hold the lock. The claude CLI renews within seconds; a run still going is waiting on
 * something nobody answers (on macOS, a Keychain access prompt), and holding the lock longer only stalls every turn.
 */
export const OWNER_REFRESH_TIMEOUT_MS = 45_000;
/** Longer than a refresh at its deadline (`OWNER_REFRESH_TIMEOUT_MS`), so a contender waits out a live refresh. */
const OWNER_REFRESH_LOCK_WAIT_BUDGET_MS = 60_000;

/** The wait between tries at the lock; the default is a plain timer. */
export type LockRetryWait = (ms: number, signal?: AbortSignal) => Promise<void>;

export type LoginRefreshLockWait = {
	readonly signal?: AbortSignal | undefined;
	readonly wait?: LockRetryWait | undefined;
};

export type OwnerLoginRefresh<T extends ClaudeCliLoginRead> = LoginRefreshLockWait & {
	readonly ownerAccountDir: string;
	readonly read: () => Promise<T>;
	/** Runs the refresh; `signal` aborts at the deadline or when the caller aborts. */
	readonly refresh: (signal: AbortSignal) => Promise<void>;
	readonly timeoutMs: number;
};

/** A refresh run that did not finish within its deadline: it was aborted and the lock released. */
export class OwnerLoginRefreshTimeout extends Error {
	readonly timeoutMs: number;

	constructor(timeoutMs: number) {
		super(`owner_login_refresh_timeout: the claude CLI did not finish renewing the login within ${timeoutMs} ms`);
		this.name = "OwnerLoginRefreshTimeout";
		this.timeoutMs = timeoutMs;
	}
}

/**
 * Beside the account dir, never inside it: the claude CLI takes its own refresh lock inside its config dir, and the
 * refresh this lock guards runs that CLI. Named from the dir's resolved path, so the owner's engine and a linked one
 * reaching the dir through a linked agent dir (senpi#7968) take the same lock.
 */
export async function loginRefreshLockPath(accountDir: string): Promise<string> {
	return `${await realpath(accountDir)}.refresh-lock`;
}

const timerWait: LockRetryWait = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** `onLost` runs when another holder takes the lock while it is held; the holder must stop its work under the lock. */
async function acquireLoginRefreshLock(
	lockfilePath: string,
	{ signal, wait = timerWait }: LoginRefreshLockWait,
	onLost: (error: Error) => void,
) {
	const startedAt = Date.now();
	for (let attempt = 0; ; attempt += 1) {
		signal?.throwIfAborted();
		try {
			return await lockWithLossHandling(lockfilePath, { ...FILE_STORAGE_LOCK_OPTIONS, lockfilePath, onLost });
		} catch (error) {
			if (!isLockError(error)) throw error;
			const waitedMs = Date.now() - startedAt;
			if (waitedMs >= OWNER_REFRESH_LOCK_WAIT_BUDGET_MS)
				throw new CredentialStoreBusyError(lockfilePath, waitedMs, error);
			await wait(
				Math.min(
					FILE_STORAGE_LOCK_RETRY_MIN_DELAY_MS * 2 ** attempt,
					FILE_STORAGE_LOCK_RETRY_MAX_DELAY_MS,
					OWNER_REFRESH_LOCK_WAIT_BUDGET_MS - waitedMs,
				),
				signal,
			);
		}
	}
}

/**
 * Runs `refresh` until it settles, the deadline passes or the caller aborts, whichever comes first; the last two abort
 * its signal and reject at once, so the lock is released even when the run ignores the abort.
 */
async function refreshWithin(
	refresh: (signal: AbortSignal) => Promise<void>,
	timeoutMs: number,
	signal: AbortSignal | undefined,
): Promise<void> {
	signal?.throwIfAborted();
	const deadline = new AbortController();
	const timer = setTimeout(() => deadline.abort(new OwnerLoginRefreshTimeout(timeoutMs)), timeoutMs);
	const forward = (): void => deadline.abort(signal?.reason);
	signal?.addEventListener("abort", forward, { once: true });
	const stopped = new Promise<never>((_, reject) => {
		deadline.signal.addEventListener("abort", () => reject(deadline.signal.reason), { once: true });
	});
	const refreshing = refresh(deadline.signal);
	try {
		await Promise.race([refreshing, stopped]);
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", forward);
		// A run that ignored the abort settles after the turn was answered; its outcome no longer decides anything.
		refreshing.catch(() => undefined);
		stopped.catch(() => undefined);
	}
}

/**
 * Renews a stale owner login once, however many engines find it stale at the same time (senpi#8193). Refreshes are
 * serialized per owner account dir, in this process and across processes, and the login is read again once the lock
 * is held: a login another holder already renewed is used as it is, so the owner's refresh token is never sent twice.
 * Answers the login as it stands after the refresh; a login that is not stale under the lock is never refreshed. A
 * refresh past `timeoutMs` is aborted and throws `OwnerLoginRefreshTimeout` once the lock is released. A lock lost
 * while held aborts the refresh and throws `FileLockLostError`: the new holder may be renewing the same login, and two
 * runs must never send the owner's refresh token at once.
 */
export async function refreshOwnerLogin<T extends ClaudeCliLoginRead>(input: OwnerLoginRefresh<T>): Promise<T> {
	const lockfilePath = await loginRefreshLockPath(input.ownerAccountDir);
	return serializeByKey(lockfilePath, async () => {
		const lost = new AbortController();
		const held = await acquireLoginRefreshLock(lockfilePath, input, (error) =>
			lost.abort(new FileLockLostError(lockfilePath, error)),
		);
		try {
			const current = await input.read();
			if (current.kind !== "stale") return current;
			held.assertHeld();
			const stop = input.signal ? AbortSignal.any([input.signal, lost.signal]) : lost.signal;
			await refreshWithin(input.refresh, input.timeoutMs, stop);
			return await input.read();
		} finally {
			await held.release();
		}
	});
}

/**
 * Waits out a refresh another engine holds for this account dir's login, so a turn on the account's own store never
 * starts while its refresh token is being rotated. The lock is released before the turn: the claude CLI serializes its
 * own refreshes inside the config dir.
 */
export async function awaitLoginRefresh(accountDir: string, wait: LoginRefreshLockWait = {}): Promise<void> {
	const lockfilePath = await loginRefreshLockPath(accountDir);
	await serializeByKey(lockfilePath, async () => {
		// Released at once with no work under it, so a loss in between has nothing to stop.
		await (await acquireLoginRefreshLock(lockfilePath, wait, () => {})).release();
	});
}
