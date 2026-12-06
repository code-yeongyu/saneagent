import { realpath } from "node:fs/promises";
import { lockWithLossHandling } from "../../../file-lock.ts";
import {
	CredentialStoreBusyError,
	FILE_STORAGE_LOCK_OPTIONS,
	FILE_STORAGE_LOCK_RETRY_MAX_DELAY_MS,
	FILE_STORAGE_LOCK_RETRY_MIN_DELAY_MS,
	isLockError,
} from "../../../lockfile-policy.ts";
import { serializeByKey } from "../../../session-sidecar-store.ts";
import type { ClaudeCliLoginRead } from "./claude-cli-account-dir.ts";

/** Longer than one refresh run, so a contender waits out a live refresh instead of failing. */
const OWNER_REFRESH_LOCK_WAIT_BUDGET_MS = 60_000;

export type OwnerLoginRefresh<T extends ClaudeCliLoginRead> = {
	readonly ownerAccountDir: string;
	readonly read: () => Promise<T>;
	readonly refresh: () => Promise<void>;
	readonly signal?: AbortSignal;
};

/**
 * Beside the account dir, never inside it: the claude CLI takes its own refresh lock inside its config dir, and the
 * refresh this lock guards runs that CLI. Named from the dir's resolved path, so the owner's engine and a linked one
 * reaching the dir through a linked agent dir (senpi#7968) take the same lock.
 */
export async function loginRefreshLockPath(accountDir: string): Promise<string> {
	return `${await realpath(accountDir)}.refresh-lock`;
}

async function acquireLoginRefreshLock(lockfilePath: string, signal: AbortSignal | undefined) {
	const startedAt = Date.now();
	for (let attempt = 0; ; attempt += 1) {
		signal?.throwIfAborted();
		try {
			return await lockWithLossHandling(lockfilePath, { ...FILE_STORAGE_LOCK_OPTIONS, lockfilePath });
		} catch (error) {
			if (!isLockError(error)) throw error;
			const waitedMs = Date.now() - startedAt;
			if (waitedMs >= OWNER_REFRESH_LOCK_WAIT_BUDGET_MS)
				throw new CredentialStoreBusyError(lockfilePath, waitedMs, error);
			const delayMs = Math.min(
				FILE_STORAGE_LOCK_RETRY_MIN_DELAY_MS * 2 ** attempt,
				FILE_STORAGE_LOCK_RETRY_MAX_DELAY_MS,
				OWNER_REFRESH_LOCK_WAIT_BUDGET_MS - waitedMs,
			);
			await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
		}
	}
}

/**
 * Renews a stale owner login once, however many engines find it stale at the same time (senpi#8193). Refreshes are
 * serialized per owner account dir, in this process and across processes, and the login is read again once the lock
 * is held: a login another holder already renewed is used as it is, so the owner's refresh token is never sent twice.
 * Answers the login as it stands after the refresh; a login that is not stale under the lock is never refreshed.
 */
export async function refreshOwnerLogin<T extends ClaudeCliLoginRead>(input: OwnerLoginRefresh<T>): Promise<T> {
	const lockfilePath = await loginRefreshLockPath(input.ownerAccountDir);
	return serializeByKey(lockfilePath, async () => {
		const held = await acquireLoginRefreshLock(lockfilePath, input.signal);
		try {
			const current = await input.read();
			if (current.kind !== "stale") return current;
			await input.refresh();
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
export async function awaitLoginRefresh(accountDir: string, signal?: AbortSignal): Promise<void> {
	const lockfilePath = await loginRefreshLockPath(accountDir);
	await serializeByKey(lockfilePath, async () => {
		await (await acquireLoginRefreshLock(lockfilePath, signal)).release();
	});
}
