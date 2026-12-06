/**
 * CredentialStore implementation backed by auth.json.
 * Provider auth orchestration belongs to ModelRuntime and pi-ai Models.
 */

import type {
	ApiKeyCredential,
	AuthEvent,
	AuthInteraction,
	AuthOperationOptions,
	AuthPrompt,
	Credential,
	CredentialInfo,
	CredentialStore,
	LoginOptions,
	OAuthAuth,
	OAuthCredential,
	OAuthLoginCallbacks,
} from "@earendil-works/pi-ai";
import {
	clearTokens,
	findEnvKeys,
	getEnvApiKey,
	legacyProviderIdsFor,
	normalizeProviderId,
	readByProviderId,
	refreshOAuthCredential,
} from "@earendil-works/pi-ai";
import { type CredentialKind, slotKind, unusedSlotKinds } from "@earendil-works/pi-ai/auth/pool/kinds";
import { stampLogin } from "@earendil-works/pi-ai/auth/pool/login-id";
import {
	appendLoginSlot,
	type CredentialSlot,
	isSignedOutRegistration,
	listSlots,
	type PooledCredential,
	projectSlot,
	removeSlot,
	repairManagedSentinelSlots,
	upsertSlot,
} from "@earendil-works/pi-ai/auth/pool/slots";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { realmRegistry } from "@earendil-works/pi-realm-registry";
import { readFile } from "fs/promises";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve, win32 } from "path";
import lockfile from "proper-lockfile";
import { getAgentDir } from "../config.ts";
import { raceWithAbortSignal } from "../utils/abort.ts";
import { getFileContentRevision, normalizePath } from "../utils/paths.ts";
import { stripBom } from "../utils/text.ts";
import { signOutLegacyClaudeLogins } from "./anthropic-legacy-sign-out.ts";
import {
	backfillAccountLinks,
	relinkAfterStaleWrite,
} from "./extensions/builtin/anthropic-subscription/claude-cli-account-link.ts";
import {
	resolveReadOnlyCredential,
	resolveStoredCredential,
	resolveStoredSlot,
	validateReadOnlyAuthData,
} from "./auth-credential-values.ts";
import { migrateLegacyProviderKeys } from "./auth-provider-key-migration.ts";
import {
	type AuthStoreLoadError,
	describeAuthStoreLoadFailure,
	failureAfterRead,
	parseAuthDocument,
} from "./auth-store-load-error.ts";
import { ANTHROPIC_SUBSCRIPTION_PROVIDER_ID } from "./extensions/builtin/anthropic-subscription/provider-id.ts";
import type { AnthropicSubscriptionCredential } from "./extensions/builtin/anthropic-subscription/accounts.ts";
import {
	signInRequiredAccounts,
	signInRequiredMessage,
} from "./extensions/builtin/anthropic-subscription/sign-in-again.ts";
import { lockWithLossHandling } from "./file-lock.ts";
import { isLinkedSignInStore, LinkedSignInError } from "./linked-sign-in.ts";
import {
	CredentialStoreBusyError,
	FILE_STORAGE_LOCK_OPTIONS,
	FILE_STORAGE_LOCK_RETRY_BUDGET_MS,
	FILE_STORAGE_LOCK_RETRY_MAX_DELAY_MS,
	FILE_STORAGE_LOCK_RETRY_MIN_DELAY_MS,
	FILE_STORAGE_SYNC_LOCK_BUDGET_MS,
	isLockError,
	LocalCredentialStoreBusyError,
} from "./lockfile-policy.ts";

type AuthStorageData = Record<string, Credential>;

/**
 * Every stored spelling of a provider id: the canonical key and the legacy spellings that normalize
 * to it. Reads already fall back to the legacy spelling (senpi#1989); removal and lookup reach it
 * too, so a readable credential can never survive removal (senpi#6644).
 */
function providerKeySpellings(provider: string): string[] {
	const canonical = normalizeProviderId(provider);
	return [canonical, ...legacyProviderIdsFor(canonical)];
}

/**
 * A shadowed duplicate under another spelling of a provider id, after a sign-out of `signedOutAccounts` (all of it
 * when undefined): cleared exactly as the sign-out clears the stored credential, or dropped when it is not OAuth.
 */
function signedOutDuplicate(
	credential: Credential,
	signedOutAccounts: ReadonlySet<string> | undefined,
): Credential | undefined {
	if (credential.type !== "oauth") return signedOutAccounts === undefined ? undefined : credential;
	const accounts = Array.isArray(credential.accounts)
		? credential.accounts.map((account) =>
				signedOutAccounts === undefined || signedOutAccounts.has(account.name) ? clearTokens(account) : account,
			)
		: undefined;
	const base = signedOutAccounts === undefined ? clearTokens(credential) : credential;
	return accounts ? { ...base, accounts } : base;
}

/** The pooled accounts a write signed out: present in `next` signed out, and not signed out before it. */
function newlySignedOutAccounts(current: Credential | undefined, next: Credential): Set<string> {
	if (next.type !== "oauth" || !Array.isArray(next.accounts)) return new Set();
	const before = new Map(
		current?.type === "oauth" && Array.isArray(current.accounts)
			? current.accounts.map((account) => [account.name, account.signedOut === true])
			: [],
	);
	return new Set(
		next.accounts
			.filter((account) => account.signedOut === true && before.get(account.name) !== true)
			.map((a) => a.name),
	);
}

/** The key a provider's credential is stored under: canonical first, then legacy spellings. */
function storedProviderKey(data: AuthStorageData, provider: string): string | undefined {
	for (const key of providerKeySpellings(provider)) {
		if (data[key] !== undefined) return key;
	}
	return undefined;
}

/**
 * Heals pools poisoned by a shipped build that stored a provider-owned pool's
 * flat sentinel as a generated `login-N` slot. Such a slot resolves to sentinel
 * material, fails the provider's auth `check`, and hard-errors every request
 * whose affinity picks it - deterministically, for the lifetime of the entry -
 * so it is dropped the moment auth.json is read and the repair is written back
 * once by the mutable store.
 */
function repairPoisonedPoolSlots(data: AuthStorageData): { data: AuthStorageData; repaired: boolean } {
	let repaired: AuthStorageData | undefined;
	for (const [providerId, credential] of Object.entries(data)) {
		if (typeof credential !== "object" || credential === null) continue;
		const healed = repairManagedSentinelSlots(providerId, credential);
		if (!healed) continue;
		repaired ??= { ...data };
		repaired[providerId] = healed;
	}
	return repaired ? { data: repaired, repaired: true } : { data, repaired: false };
}

const KIND_LABEL: Readonly<Record<CredentialKind, string>> = { oauth: "OAuth login", api_key: "API key" };

/** A credential problem the user should see once per change: `id` changes when the problem does. */
export type AuthNotice = {
	readonly id: string;
	readonly provider: string;
	readonly message: string;
	/** Shown at every start while the problem lasts, instead of once per change. */
	readonly repeats?: boolean;
};

/**
 * One notice per provider whose stored credential holds slots its type cannot use (senpi#3448).
 * Nothing is changed: which credential pays stays the user's choice, so the notice names the
 * unused login, where it still is, and the action that switches to it.
 */
/** The identity of a failed load, so one failure both a sync and an async read hit is recorded once (senpi#5594). */
function loadFailureKey(error: unknown): string | undefined {
	if (error instanceof CredentialStoreBusyError) return "busy";
	const loadError = describeAuthStoreLoadFailure(error);
	return loadError === undefined ? undefined : `${loadError.kind}:${loadError.reason}`;
}

/** A store whose Claude CLI account records the next async load settles (senpi#5594). */
function hasClaudeCliAccounts(data: AuthStorageData): boolean {
	const subscription = data[ANTHROPIC_SUBSCRIPTION_PROVIDER_ID] as AnthropicSubscriptionCredential | undefined;
	return subscription?.accounts?.some((slot) => slot.store === "claude-cli") === true;
}

function unusedLoginNotices(data: AuthStorageData): AuthNotice[] {
	const notices: AuthNotice[] = [];
	for (const [provider, credential] of Object.entries(data)) {
		if (typeof credential !== "object" || credential === null) continue;
		for (const kind of unusedSlotKinds(credential)) {
			const slots = listSlots(credential).filter((slot) => slotKind(slot) === kind);
			const inUse = KIND_LABEL[credential.type];
			const names = slots.map((slot) => slot.name);
			notices.push({
				// Slot names, never key material: a new unused login gets a new id and is shown again.
				id: `${provider}:${kind}:${names.join(",")}`,
				provider,
				message: `${provider}: an ${KIND_LABEL[kind]} saved earlier is stored next to your ${inUse} but is never used; the ${inUse} stays in use. It is still in auth.json (${slots.map((slot) => slot.name).join(", ")}); to switch to it, save it again with /login (the ${inUse} is backed up first).`,
			});
		}
	}
	return notices;
}

/**
 * One notice, at every start, while Claude subscription accounts from the retired sign-in still need a sign-in again
 * (senpi#4436); it repeats until they are signed in again or removed, so it is never marked seen.
 */
function signInRequiredNotices(data: AuthStorageData): AuthNotice[] {
	const subscription = data[ANTHROPIC_SUBSCRIPTION_PROVIDER_ID] as AnthropicSubscriptionCredential | undefined;
	const accounts = Array.isArray(subscription?.accounts) ? subscription.accounts : [];
	const required = signInRequiredAccounts(accounts);
	const names = required.map((entry) => entry.name);
	if (names.length === 0) return [];
	return [
		{
			id: `${ANTHROPIC_SUBSCRIPTION_PROVIDER_ID}:sign-in-required:${names.join(",")}`,
			provider: ANTHROPIC_SUBSCRIPTION_PROVIDER_ID,
			message: signInRequiredMessage(required),
			repeats: true,
		},
	];
}

export type CredentialReplacement = { readonly replaced: CredentialKind; readonly backupPath?: string };

/** What a login that replaced a credential of the other kind tells the user (senpi#3448, #3486). */
export function describeCredentialReplacement(provider: string, replacement: CredentialReplacement): string {
	const where = replacement.backupPath ? ` It is saved in ${replacement.backupPath}` : " It was not backed up";
	return `Your ${KIND_LABEL[replacement.replaced]} for ${provider} was replaced by this login.${where}; to switch back, log in with it again.`;
}

export type AuthCredential = Credential;
export type { ApiKeyCredential, OAuthCredential };
export type AuthStatus = {
	configured: boolean;
	source?: "stored" | "runtime" | "environment" | "fallback" | "models_json_key" | "models_json_command";
	label?: string;
};

export interface GetApiKeyOptions {
	includeFallback?: boolean;
}

type LockResult<T> = {
	result: T;
	next?: string;
};

// Every write stages a fresh 0o600 file and renames it over the store, so the
// credential file is never briefly world-readable and never half-written; the
// restrictive mode also wins over any wider mode an earlier direct write left.
const AUTH_FILE_WRITE_OPTIONS = { encoding: "utf-8", mode: 0o600 } as const;

type AuthFileReload = {
	controller: AbortController;
	promise: Promise<AuthStorageData>;
	readers: number;
};

type AuthFileReadState = {
	data: AuthStorageData;
	/** Set once a read succeeds; until then `data` is an empty placeholder, not the store. */
	loaded?: boolean;
	revision?: string;
	reload?: AuthFileReload;
};

let sharedAuthFileReadState: { authPath: string; readState: AuthFileReadState } | undefined;

// The lock library uses resolved paths without following symlinks (realpath: false).
const localAsyncAuthLocks = realmRegistry(
	"@code-yeongyu/senpi/local-async-auth-locks/v1",
	() => new Map<string, symbol>(),
	(value): value is Map<string, symbol> => value instanceof Map,
);

/**
 * Outcome of a synchronous store read. `busy` means the lock stayed held past the sync
 * budget, so the in-memory credentials are a fallback rather than the store's contents;
 * `failed` is any other read error (the last valid snapshot is kept, as before).
 */
export type AuthReloadResult = "loaded" | "busy" | "failed";

export interface AuthStorageBackend extends Pick<CredentialStore, "withRefreshLock"> {
	withLock<T>(fn: (current: string | undefined) => LockResult<T>): T;
	withLockAsync<T>(
		fn: (current: string | undefined) => Promise<LockResult<T>>,
		options?: AuthOperationOptions,
	): Promise<T>;
}

/**
 * Whether a failed rename's `dest` is this store's auth.json as Windows reads paths: a relative store path, either
 * separator, letter case and the `\\?\` long-path prefix all name the same file (senpi#6860).
 */
function isAuthFileRenameTarget(dest: string, authPath: string): boolean {
	const spelling = (path: string) => win32.resolve(path.replace(/^\\\\\?\\/, "")).toLowerCase();
	return spelling(dest) === spelling(authPath);
}

/** The sync twin of `isLinkedSignInStore` for the sync lock path, which already reads and writes synchronously. */
function isLinkedSignInStoreSync(authPath: string): boolean {
	try {
		return lstatSync(authPath).isSymbolicLink();
	} catch {
		return false;
	}
}

export class FileAuthStorageBackend implements AuthStorageBackend {
	private authPath: string;

	constructor(authPath: string = join(getAgentDir(), "auth.json")) {
		this.authPath = normalizePath(authPath);
	}

	private ensureParentDir(): void {
		const dir = dirname(this.authPath);
		if (!existsSync(dir)) {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
		}
	}

	private ensureFileExists(): void {
		if (!existsSync(this.authPath)) {
			writeFileSync(this.authPath, "{}", AUTH_FILE_WRITE_OPTIONS);
		}
	}

	/**
	 * Atomic credential write: stage a 0o600 temp file beside the store and
	 * rename it over the target. An existing store may carry an
	 * administrator-set mode; it is copied onto the temp before the rename, so
	 * preservation matches the previous in-place write (whose mode applied only
	 * on creation) and the staged bytes are never wider than the file already
	 * was. Cross-process writers are serialized by the proper-lockfile lock the
	 * caller already holds, so the pid-suffixed temp cannot collide; a crashed
	 * write leaves at worst a 0o600 temp behind.
	 */
	private writeAuthFile(content: string): void {
		const temporary = `${this.authPath}.${process.pid}.tmp`;
		try {
			writeFileSync(temporary, content, AUTH_FILE_WRITE_OPTIONS);
			if (existsSync(this.authPath)) {
				chmodSync(temporary, statSync(this.authPath).mode & 0o777);
			}
			renameSync(temporary, this.authPath);
		} catch (error) {
			try {
				rmSync(temporary, { force: true });
			} catch {
				// Best effort; a stale temp is already 0o600.
			}
			throw error;
		}
	}

	private acquireLockSyncWithRetry(path: string): () => void {
		const startedAt = Date.now();
		let attempt = 0;
		while (true) {
			try {
				return lockfile.lockSync(path, { ...FILE_STORAGE_LOCK_OPTIONS, retries: 0 });
			} catch (error) {
				if (!isLockError(error)) throw error;
				if (localAsyncAuthLocks.has(resolve(path))) throw new LocalCredentialStoreBusyError(path, error);
				const waitedMs = Date.now() - startedAt;
				if (waitedMs >= FILE_STORAGE_SYNC_LOCK_BUDGET_MS) {
					throw new CredentialStoreBusyError(path, waitedMs, error);
				}
				const delayMs = Math.min(
					FILE_STORAGE_LOCK_RETRY_MIN_DELAY_MS * 2 ** attempt,
					FILE_STORAGE_LOCK_RETRY_MAX_DELAY_MS,
					FILE_STORAGE_SYNC_LOCK_BUDGET_MS - waitedMs,
				);
				attempt++;
				const sleeper = new Int32Array(new SharedArrayBuffer(4));
				Atomics.wait(sleeper, 0, 0, delayMs);
			}
		}
	}

	withLock<T>(fn: (current: string | undefined) => LockResult<T>): T {
		this.ensureParentDir();
		this.ensureFileExists();

		let release: (() => void) | undefined;
		try {
			release = this.acquireLockSyncWithRetry(this.authPath);
			const current = existsSync(this.authPath) ? readFileSync(this.authPath, "utf-8") : undefined;
			const { result, next } = fn(current);
			if (next !== undefined) {
				// A store linked from another agent dir is never written: the rename would replace the link with a copy of
				// another account's sign-in (senpi#7815). The async paths check the same before their lock.
				if (isLinkedSignInStoreSync(this.authPath)) throw new LinkedSignInError(this.authPath);
				try {
					this.writeAuthFile(next);
				} catch (error) {
					// Sync callers cannot wait for an open handle. Do not mislabel a failure to stage the file.
					if (
						process.platform === "win32" &&
						error instanceof Error &&
						"syscall" in error &&
						error.syscall === "rename" &&
						"dest" in error &&
						typeof error.dest === "string" &&
						isAuthFileRenameTarget(error.dest, this.authPath) &&
						"code" in error &&
						(error.code === "EPERM" || error.code === "EACCES" || error.code === "EBUSY")
					) {
						throw Object.assign(
							new Error(
								"Could not replace auth.json: it may be in use, so this change was not saved. Retry after closing the file; if the error persists, check write permissions.",
								{ cause: error },
							),
							{ code: error.code },
						);
					}
					throw error;
				}
			}
			return result;
		} finally {
			if (release) {
				release();
			}
		}
	}

	private async acquireLockAsync(
		signal: AbortSignal | undefined,
		onCompromised: (error: Error) => void,
		path = this.authPath,
		budgetMs = FILE_STORAGE_LOCK_RETRY_BUDGET_MS,
	): Promise<() => Promise<void>> {
		signal?.throwIfAborted();
		const startedAt = Date.now();
		let attempt = 0;
		// The retry loop stays here rather than delegating to proper-lockfile's own
		// `retries`, so an abort is observed between attempts instead of after the
		// whole budget, and `onCompromised` is rebound per attempt.
		while (true) {
			try {
				const { release } = await lockWithLossHandling(path, {
					...FILE_STORAGE_LOCK_OPTIONS,
					retries: 0,
					onLost: onCompromised,
				});
				if (signal?.aborted) {
					await release();
					signal.throwIfAborted();
				}
				return release;
			} catch (error) {
				signal?.throwIfAborted();
				if (!isLockError(error)) throw error;
				const waitedMs = Date.now() - startedAt;
				if (waitedMs >= budgetMs) {
					throw new CredentialStoreBusyError(path, waitedMs, error);
				}
				const delayMs = Math.min(
					FILE_STORAGE_LOCK_RETRY_MIN_DELAY_MS * 2 ** attempt,
					FILE_STORAGE_LOCK_RETRY_MAX_DELAY_MS,
					budgetMs - waitedMs,
				);
				attempt++;
				await raceWithAbortSignal(new Promise<void>((resolve) => setTimeout(resolve, delayMs)), signal);
			}
		}
	}

	async withRefreshLock<T>(
		providerId: string,
		slotName: string,
		fn: (signal: AbortSignal) => Promise<T>,
		options?: AuthOperationOptions,
	): Promise<T> {
		// Before the lock and the exchange: a refresh on a linked store would rotate the owner's refresh token.
		if (await isLinkedSignInStore(this.authPath)) throw new LinkedSignInError(this.authPath);
		this.ensureParentDir();
		const identity = createHash("sha256")
			.update(JSON.stringify([providerId, slotName]))
			.digest("hex");
		const path = `${this.authPath}.refresh-${identity}`;
		const lost = new AbortController();
		const signal = options?.signal ? AbortSignal.any([options.signal, lost.signal]) : lost.signal;
		// The normal 5.5s write-lock budget is shorter than a token exchange.
		// This independent lock may wait for the full 15s exchange plus persistence.
		const release = await this.acquireLockAsync(signal, (error) => lost.abort(error), path, 30_000);
		try {
			signal.throwIfAborted();
			const result = await fn(signal);
			lost.signal.throwIfAborted();
			return result;
		} finally {
			await release();
		}
	}

	/**
	 * `writeAuthFile` for an async writer: on Windows a rename over a file another process holds open
	 * fails with EPERM, EACCES or EBUSY until that handle closes, so wait it out between attempts,
	 * within the async lock budget (#6849 review L4). Other errors, and every error elsewhere, throw.
	 */
	private async writeAuthFileWhenFree(content: string, checkLock: () => void, signal?: AbortSignal): Promise<void> {
		// A store linked from another agent dir is never written: the rename would replace the link with a fork.
		if (await isLinkedSignInStore(this.authPath)) throw new LinkedSignInError(this.authPath);
		const startedAt = Date.now();
		for (let attempt = 0; ; attempt++) {
			// Every attempt is made under the lock: one lost during a wait writes nothing (#6849 review L5).
			checkLock();
			try {
				this.writeAuthFile(content);
				return;
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				const held = process.platform === "win32" && (code === "EPERM" || code === "EACCES" || code === "EBUSY");
				const waitedMs = Date.now() - startedAt;
				if (!held || waitedMs >= FILE_STORAGE_LOCK_RETRY_BUDGET_MS) throw error;
				signal?.throwIfAborted();
				const delayMs = Math.min(
					FILE_STORAGE_LOCK_RETRY_MIN_DELAY_MS * 2 ** attempt,
					FILE_STORAGE_LOCK_RETRY_MAX_DELAY_MS,
					FILE_STORAGE_LOCK_RETRY_BUDGET_MS - waitedMs,
				);
				await new Promise((resolve) => setTimeout(resolve, delayMs));
			}
		}
	}

	async withLockAsync<T>(
		fn: (current: string | undefined) => Promise<LockResult<T>>,
		options?: AuthOperationOptions,
	): Promise<T> {
		options?.signal?.throwIfAborted();
		this.ensureParentDir();
		this.ensureFileExists();

		let release: (() => Promise<void>) | undefined;
		let lockCompromised = false;
		let lockCompromisedError: Error | undefined;
		const lockPath = resolve(this.authPath);
		const owner = Symbol();
		const forgetOwner = () => {
			if (localAsyncAuthLocks.get(lockPath) === owner) localAsyncAuthLocks.delete(lockPath);
		};
		const throwIfCompromised = () => {
			if (lockCompromised) {
				throw lockCompromisedError ?? new Error("Auth storage lock was compromised");
			}
		};

		try {
			release = await this.acquireLockAsync(options?.signal, (error) => {
				lockCompromised = true;
				lockCompromisedError = error;
				forgetOwner();
			});

			throwIfCompromised();
			localAsyncAuthLocks.set(lockPath, owner);
			options?.signal?.throwIfAborted();
			const current = existsSync(this.authPath) ? readFileSync(this.authPath, "utf-8") : undefined;
			const { result, next } = await fn(current);
			throwIfCompromised();
			options?.signal?.throwIfAborted();
			if (next !== undefined) {
				await this.writeAuthFileWhenFree(next, throwIfCompromised, options?.signal);
			}
			throwIfCompromised();
			return result;
		} finally {
			if (release) {
				try {
					await release();
				} catch {
					// Ignore unlock errors when lock is compromised.
				} finally {
					forgetOwner();
				}
			}
		}
	}
}

export class ReadOnlyAuthStorage implements CredentialStore {
	private readonly authPath: string;
	private data: AuthStorageData | undefined;

	constructor(authPath: string = join(getAgentDir(), "auth.json")) {
		this.authPath = normalizePath(authPath);
	}

	private load(): AuthStorageData {
		if (this.data) return this.data;

		let parsed: unknown;
		try {
			parsed = JSON.parse(stripBom(readFileSync(this.authPath, "utf-8")));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				this.data = {};
				return this.data;
			}
			throw new Error(`Failed to read auth.json: ${error instanceof Error ? error.message : String(error)}`);
		}

		validateReadOnlyAuthData(parsed);

		this.data = repairPoisonedPoolSlots(parsed as AuthStorageData).data;
		return this.data;
	}

	async read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
		options?.signal?.throwIfAborted();
		// Read boundary (senpi#1989): an auth.json written by an earlier version is
		// keyed by the legacy provider id. Try the canonical key first, then the
		// legacy spelling, so a credential is never reported missing after the
		// rename. Nothing is rewritten here.
		const credential = readByProviderId(this.load(), providerId);
		options?.signal?.throwIfAborted();
		return resolveReadOnlyCredential(credential, providerId, this.authPath);
	}

	async readSlot(
		providerId: string,
		slotName: string,
		options?: AuthOperationOptions,
	): Promise<Credential | undefined> {
		options?.signal?.throwIfAborted();
		const credential = readByProviderId(this.load(), providerId);
		options?.signal?.throwIfAborted();
		return resolveStoredSlot(credential, { providerId, slotName, authPath: this.authPath }, (flat) =>
			resolveReadOnlyCredential(flat, providerId, this.authPath),
		);
	}

	async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
		options?.signal?.throwIfAborted();
		const credentials = Object.entries(this.load())
			.filter(([, credential]) => !isSignedOutRegistration(credential))
			.map(([providerId, credential]) => ({ providerId, type: credential.type }));
		options?.signal?.throwIfAborted();
		return credentials;
	}

	async modify(
		_providerId: string,
		_fn: (current: Credential | undefined) => Promise<Credential | undefined>,
		_options?: AuthOperationOptions,
	): Promise<Credential | undefined> {
		throw new Error("Read-only credential storage cannot modify auth.json");
	}

	async delete(_providerId: string, _options?: AuthOperationOptions): Promise<void> {
		throw new Error("Read-only credential storage cannot modify auth.json");
	}
}

export class InMemoryAuthStorageBackend implements AuthStorageBackend {
	private value: string | undefined;
	private asyncChain: Promise<unknown> = Promise.resolve();

	withLock<T>(fn: (current: string | undefined) => LockResult<T>): T {
		const { result, next } = fn(this.value);
		if (next !== undefined) {
			this.value = next;
		}
		return result;
	}

	withLockAsync<T>(
		fn: (current: string | undefined) => Promise<LockResult<T>>,
		options?: AuthOperationOptions,
	): Promise<T> {
		const previous = this.asyncChain;
		const operation = (async () => {
			await previous.catch(() => {});
			options?.signal?.throwIfAborted();
			const { result, next } = await fn(this.value);
			options?.signal?.throwIfAborted();
			if (next !== undefined) {
				this.value = next;
			}
			return result;
		})();
		this.asyncChain = operation.catch(() => {});
		return raceWithAbortSignal(operation, options?.signal);
	}
}

/**
 * Credential storage backed by a JSON file.
 */
export class AuthStorage implements CredentialStore {
	readonly withRefreshLock?: CredentialStore["withRefreshLock"];
	private data: AuthStorageData = {};
	private readonly runtimeOverrides = new Map<string, string>();
	private readonly extensionOAuthProviders = new Map<string, OAuthAuth>();
	private errors: Error[] = [];
	private readonly reportedMigrationSkips = new Set<string>();
	private notices: AuthNotice[] = [];
	private readonly seenInMemory = new Set<string>();
	private readonly takenNotices = new Set<string>();
	private readonly replacements = new Map<string, CredentialReplacement>();
	private storage: AuthStorageBackend;
	private authPath: string | undefined;
	private readState: AuthFileReadState;
	private busyReads = 0;
	private dataLoaded = false;
	private dataFromBusyRead = false;
	private loadError: AuthStoreLoadError | undefined;
	private recordedLoadFailure: string | undefined;

	private constructor(storage: AuthStorageBackend, authPath?: string) {
		this.storage = storage;
		this.authPath = authPath;
		const refreshLock = storage.withRefreshLock?.bind(storage);
		if (refreshLock) {
			this.withRefreshLock = (providerId, slotName, fn, options) =>
				refreshLock(
					providerId,
					slotName,
					async (signal) => {
						// A best-effort cached read is not safe after a rotating-token
						// waiter acquires its lock: reload strictly or fail before exchange.
						await this.reloadFromStorageAsync({ signal });
						return fn(signal);
					},
					options,
				);
		}
		this.readState =
			authPath && sharedAuthFileReadState?.authPath === authPath ? sharedAuthFileReadState.readState : { data: {} };
		if (authPath && !sharedAuthFileReadState) {
			sharedAuthFileReadState = { authPath, readState: this.readState };
		}
		if (authPath && this.readState.loaded) {
			// Another instance already loaded this store: start from its credentials, not an
			// empty snapshot, so a busy read below keeps them. A repaired or migrated load
			// leaves the revision unset, so only an exact revision match skips the re-read.
			this.data = this.readState.data;
			this.dataLoaded = true;
			const revision = getFileContentRevision(authPath);
			if (revision !== undefined && revision === this.readState.revision) return;
		}
		this.reload();
	}

	static create(authPath: string = join(getAgentDir(), "auth.json")): AuthStorage {
		const normalizedAuthPath = normalizePath(authPath);
		return new AuthStorage(new FileAuthStorageBackend(normalizedAuthPath), normalizedAuthPath);
	}

	getStoragePath(): string | undefined {
		return this.authPath;
	}

	static fromStorage(storage: AuthStorageBackend): AuthStorage {
		return new AuthStorage(storage);
	}

	static inMemory(data: AuthStorageData = {}): AuthStorage {
		const storage = new InMemoryAuthStorageBackend();
		storage.withLock(() => ({ result: undefined, next: JSON.stringify(data, null, 2) }));
		return AuthStorage.fromStorage(storage);
	}

	private parseStorageData(content: string | undefined): AuthStorageData {
		if (!content) return {};
		// Mutation paths keep the stored keys as-is: the key migration (and its
		// pre-write backup) belongs to the load seam, so a write can never drop a
		// legacy entry without the backup that preserves it.
		return repairPoisonedPoolSlots(parseAuthDocument(content) as AuthStorageData).data;
	}

	/**
	 * Reports whether the parse healed poisoned pool slots or moved legacy
	 * provider keys, so a load can write the result back exactly once. Repair
	 * runs FIRST, while the entry still sits under its legacy key, so poisoned
	 * sentinel slots heal with old-key derivation semantics; the sentinel
	 * matcher accepts legacy materials too, so a later load of an already
	 * migrated credential heals the same way.
	 */
	private parseStorageContent(content: string | undefined): {
		data: AuthStorageData;
		repaired: boolean;
		migrated: boolean;
	} {
		if (!content) {
			return { data: {}, repaired: false, migrated: false };
		}
		const repaired = repairPoisonedPoolSlots(parseAuthDocument(content) as AuthStorageData);
		const migrated = migrateLegacyProviderKeys(repaired.data);
		const moved = signOutLegacyClaudeLogins(migrated.data);
		if (moved.skipped && !this.reportedMigrationSkips.has(moved.skipped)) {
			this.reportedMigrationSkips.add(moved.skipped);
			this.recordError(
				new Error(
					`A Claude login in auth.json was left unchanged because ${moved.skipped}. Claude logins from the old sign-in are no longer used; sign in again with Claude: run /login anthropic-subscription.`,
				),
			);
		}
		this.notices = [...unusedLoginNotices(moved.data), ...signInRequiredNotices(moved.data)];
		return {
			data: moved.data,
			repaired: repaired.repaired,
			migrated: migrated.migrated || moved.migrated,
		};
	}

	/**
	 * The Claude CLI account dir records (senpi#5594), read and written asynchronously inside the held store lock of an
	 * async load: accounts a stale writer dropped take their recorded dirs back, and every signed-in account without a
	 * record gets one. Returns `data` itself when no slot changed, so the load writes nothing.
	 */
	private async settleAccountLinks(data: AuthStorageData): Promise<AuthStorageData> {
		const subscription = data[ANTHROPIC_SUBSCRIPTION_PROVIDER_ID] as AnthropicSubscriptionCredential | undefined;
		if (!this.authPath || subscription?.accounts === undefined) return data;
		const agentDir = dirname(this.authPath);
		const accounts = await relinkAfterStaleWrite(agentDir, subscription.accounts);
		const unrecorded = await backfillAccountLinks(agentDir, accounts);
		const unrecordedReason = `Claude account dir records could not be written for: ${unrecorded.join(", ")}`;
		if (unrecorded.length > 0 && !this.reportedMigrationSkips.has(unrecordedReason)) {
			this.reportedMigrationSkips.add(unrecordedReason);
			this.recordError(
				new Error(
					`${unrecordedReason}. If another OmO session running an older version rewrites auth.json, these accounts may need to sign in again; check that their account dirs under anthropic-subscription-claude are writable.`,
				),
			);
		}
		if (accounts === subscription.accounts) return data;
		const next: AuthStorageData = { ...data, [ANTHROPIC_SUBSCRIPTION_PROVIDER_ID]: { ...subscription, accounts } };
		this.notices = [...unusedLoginNotices(next), ...signInRequiredNotices(next)];
		return next;
	}

	private recordError(error: unknown): void {
		this.errors.push(error instanceof Error ? error : new Error(String(error)));
	}

	/**
	 * Timestamped 0o600 copy of the pre-migration bytes, written inside the
	 * held store lock before the migrated document replaces them. A migration
	 * re-run after a crash between backup and rewrite writes another backup;
	 * the loop suffix keeps same-millisecond names from overwriting each other.
	 */
	private backupAuthFile(content: string | undefined): string | undefined {
		if (!this.authPath || content === undefined) return undefined;
		const stamp = new Date().toISOString().replace(/[:.]/g, "-");
		let backupPath = `${this.authPath}.backup-${stamp}`;
		for (let attempt = 1; existsSync(backupPath); attempt++) {
			backupPath = `${this.authPath}.backup-${stamp}-${attempt}`;
		}
		writeFileSync(backupPath, content, AUTH_FILE_WRITE_OPTIONS);
		return backupPath;
	}

	private updateReadState(data: AuthStorageData, revision?: string): void {
		this.data = data;
		this.dataLoaded = true;
		this.dataFromBusyRead = false;
		this.loadError = undefined;
		this.readState.data = data;
		this.readState.loaded = true;
		this.readState.revision = revision;
	}

	/** The shared read state holds the store's current contents: this instance answers from it again. */
	private adoptReadState(data: AuthStorageData): AuthStorageData {
		this.data = data;
		this.dataLoaded = true;
		this.dataFromBusyRead = false;
		this.loadError = undefined;
		return data;
	}

	/** A sync write that parsed and saved the locked store proves it loads again. */
	private writeLocked<T>(fn: (current: string | undefined) => LockResult<T>): T {
		const result = this.storage.withLock(fn);
		this.loadError = undefined;
		return result;
	}

	/**
	 * Reload credentials from storage.
	 */
	reload(): AuthReloadResult {
		let data: AuthStorageData = {};
		let revision: string | undefined;
		const load = { parsed: false, writeBack: false };
		try {
			this.storage.withLock((current) => {
				const parsed = this.parseStorageContent(current);
				load.parsed = true;
				load.writeBack = parsed.repaired || parsed.migrated;
				data = parsed.data;
				// A written repair or migration invalidates the revision read before
				// it; leaving it unset makes the next reader re-read instead of
				// trusting a stale stamp.
				// Claude CLI account records are settled by the next async load (senpi#5594): leave the revision unset for it.
				revision =
					parsed.repaired || parsed.migrated || !this.authPath || hasClaudeCliAccounts(parsed.data)
						? undefined
						: getFileContentRevision(this.authPath);
				if (parsed.migrated) this.backupAuthFile(current);
				return parsed.repaired || parsed.migrated
					? { result: undefined, next: JSON.stringify(parsed.data, null, 2) }
					: { result: undefined };
			});
			this.updateReadState(data, revision);
			this.recordedLoadFailure = undefined;
			return "loaded";
		} catch (rawError) {
			const error = failureAfterRead(rawError, load);
			const recorded = this.noteLoadFailure(error);
			// auth.json parsed and only a later step failed (a write-back or a lost lock): its parsed
			// credentials stand, as on the async path. A failure before the parse keeps the last snapshot.
			if (load.parsed) {
				this.updateReadState(data, revision);
				this.loadError = describeAuthStoreLoadFailure(error);
			}
			if (!recorded) return "failed";
			if (!(error instanceof CredentialStoreBusyError)) return "failed";
			if (!this.dataLoaded) {
				this.busyReads++;
				this.dataFromBusyRead = true;
			}
			return "busy";
		}
	}

	/**
	 * True while the store has never loaded because every read found it locked, so the
	 * in-memory credentials are not the store's: empty, or auth.json as `readWhileBusy()` read it
	 * without the lock; `reload()` retries. A readable empty store, or a busy read after a
	 * successful load, is not busy.
	 */
	isCredentialStoreBusy(): boolean {
		return this.dataFromBusyRead;
	}

	/**
	 * Why the store could not be loaded on its last read, or undefined once any read or write of this
	 * instance finds it good again (senpi#4413). While set, the in-memory credentials are not the store's
	 * contents; a store that cannot be read or parsed also refuses every write.
	 */
	getLoadError(): AuthStoreLoadError | undefined {
		return this.loadError;
	}

	/**
	 * Records a failed read; returns false when it repeats the load error already reported, so a store
	 * that stays broken is not re-recorded on every status read that retries it.
	 */
	private noteLoadFailure(error: unknown): boolean {
		const loadError = describeAuthStoreLoadFailure(error);
		const repeated =
			loadError !== undefined &&
			this.loadError?.kind === loadError.kind &&
			this.loadError.reason === loadError.reason;
		if (loadError) this.loadError = loadError;
		if (repeated) return false;
		this.recordError(error);
		this.recordedLoadFailure = loadFailureKey(error);
		return true;
	}

	/** An async read's failure, unless the same failure is already recorded since the store last loaded. */
	private recordAsyncLoadFailure(error: unknown): void {
		const key = loadFailureKey(error);
		if (key !== undefined && key === this.recordedLoadFailure) return;
		this.recordedLoadFailure = key;
		this.recordError(error);
	}

	/**
	 * Monotonic count of reads (sync or async) that found the store locked before it ever
	 * loaded and answered from credentials that are not the store's (empty, or read without the
	 * lock). A change across an operation means its credentials may not reflect the store.
	 */
	getBusyReadCount(): number {
		return this.busyReads;
	}

	/**
	 * While another process holds auth.json's lock and this store has never loaded, fills its credentials
	 * from the file read without the lock, asynchronously and within the sync lock budget (#6841). Writes
	 * replace the file by rename, so this sees a whole old or new store; it is never written back, and the
	 * store stays busy, so the next read still takes the lock. A file that cannot be read in time, or does
	 * not parse, leaves the credentials as they were. Like a locked read, the parse also refreshes the
	 * store's notices and records a migration it had to skip.
	 */
	async readWhileBusy(): Promise<void> {
		if (!this.dataFromBusyRead || this.dataLoaded || !this.authPath) return;
		try {
			const content = await readFile(this.authPath, {
				encoding: "utf8",
				signal: AbortSignal.timeout(FILE_STORAGE_SYNC_LOCK_BUDGET_MS),
			});
			if (this.dataFromBusyRead && !this.dataLoaded) this.data = this.parseStorageContent(content).data;
		} catch {
			// Unreadable, too slow or unparsable: keep what the store had.
		}
	}

	private noteBusyFallback(error: unknown): void {
		if (error instanceof CredentialStoreBusyError && !this.readState.loaded) this.busyReads++;
	}

	/** Set a non-persistent API key used ahead of stored credentials. */
	setRuntimeApiKey(provider: string, apiKey: string): void {
		this.runtimeOverrides.set(provider, apiKey);
	}

	removeRuntimeApiKey(provider: string): void {
		this.runtimeOverrides.delete(provider);
	}

	get(provider: string): Credential | undefined {
		return readByProviderId(this.data, provider);
	}

	getProviderEnv(provider: string): Record<string, string> | undefined {
		const credential = readByProviderId(this.data, provider);
		return credential?.type === "api_key" && credential.env ? { ...credential.env } : undefined;
	}

	/**
	 * Stores a login. A login of the other kind replaces the provider's credential (senpi#3448); the
	 * previous bytes are backed up first, and the replacement is returned and kept for
	 * `takeReplacement`, so no credential disappears without the user being told where it went.
	 */
	set(provider: string, credential: Credential): CredentialReplacement | undefined {
		return this.writeLocked((content) => {
			const currentData = this.parseStorageData(content);
			const replacement = this.noteReplacement(provider, currentData[provider], credential, content);
			const next = stampLogin(
				appendLoginSlot(currentData[provider], credential, undefined, {
					accountIdentity: this.oauthAuth(provider)?.accountIdentity,
				}),
			);
			const nextData = { ...currentData, [provider]: next };
			this.data = nextData;
			return { result: replacement, next: JSON.stringify(nextData, null, 2) };
		});
	}

	/** The last replacement a login made for this provider, once; the caller shows it to the user. */
	takeReplacement(provider: string): CredentialReplacement | undefined {
		const replacement = this.replacements.get(provider);
		this.replacements.delete(provider);
		return replacement;
	}

	/** Credential notices not yet marked seen; a changed problem gets a new id and shows again. */
	pendingNotices(): ReadonlyArray<AuthNotice> {
		const seen = this.seenNoticeIds();
		return this.notices.filter((notice) => notice.repeats === true || !seen.has(notice.id));
	}

	/**
	 * Hands out each pending notice once per process, so a run that reports auth problems at several
	 * points shows it once (senpi#3486). With `persistSeen`, the notices are also recorded as seen, so
	 * the next launch stays quiet until the problem changes; a run nobody reads (RPC) leaves them pending.
	 */
	/**
	 * Finishes what only an async load can do before the notices are read: the first load is synchronous, and the
	 * Claude CLI account records it cannot touch are settled by the next async read (senpi#5594), which may re-link an
	 * account the synchronous load still lists as signed out. A read that fails is recorded as on every other read.
	 */
	async settleLoad(): Promise<void> {
		// A store that never loaded has nothing to settle, and waiting out a held lock would stall startup.
		if (this.loadError !== undefined || this.dataFromBusyRead) return;
		await this.readLatestData();
	}

	takePendingNotices(options: { persistSeen: boolean }): ReadonlyArray<AuthNotice> {
		const taken = this.pendingNotices().filter((notice) => !this.takenNotices.has(notice.id));
		for (const notice of taken) this.takenNotices.add(notice.id);
		if (options.persistSeen) this.markNoticesSeen(taken.map((notice) => notice.id));
		return taken;
	}

	/**
	 * Records notices as shown, so the next launch stays quiet until the problem changes. Ids of
	 * problems that no longer exist are dropped. A failed write never aborts startup: it is reported,
	 * and the notice may be shown once more.
	 */
	markNoticesSeen(ids: readonly string[]): void {
		if (ids.length === 0) return;
		const path = this.seenNoticesPath();
		if (!path) {
			for (const id of ids) this.seenInMemory.add(id);
			return;
		}
		const current = new Set(this.notices.map((notice) => notice.id));
		const seen = [...new Set([...this.seenNoticeIds(), ...ids])].filter((id) => current.has(id));
		try {
			writeFileSync(path, JSON.stringify(seen, null, 2), AUTH_FILE_WRITE_OPTIONS);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			this.recordError(
				new Error(
					`Could not record which credential notices were shown (${path}): ${reason}. They may be shown again on the next start; check that the file is writable.`,
				),
			);
		}
	}

	private seenNoticesPath(): string | undefined {
		return this.authPath ? join(dirname(this.authPath), "auth-notices-seen.json") : undefined;
	}

	private seenNoticeIds(): Set<string> {
		const path = this.seenNoticesPath();
		if (!path) return new Set(this.seenInMemory);
		try {
			const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
			return new Set(Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : []);
		} catch {
			return new Set();
		}
	}

	private noteReplacement(
		provider: string,
		previous: Credential | undefined,
		next: Credential,
		content: string | undefined,
	): CredentialReplacement | undefined {
		if (previous === undefined || previous.type === next.type) return undefined;
		const backupPath = this.backupAuthFile(content);
		const replacement: CredentialReplacement = backupPath
			? { replaced: previous.type, backupPath }
			: { replaced: previous.type };
		this.replacements.set(provider, replacement);
		return replacement;
	}

	remove(provider: string): void {
		this.writeLocked((content) => {
			const nextData = { ...this.parseStorageData(content) };
			for (const key of providerKeySpellings(provider)) delete nextData[key];
			this.data = nextData;
			return { result: undefined, next: JSON.stringify(nextData, null, 2) };
		});
	}

	listSlots(provider: string): CredentialSlot[] {
		return listSlots(readByProviderId(this.data, provider) as PooledCredential | undefined);
	}

	/** Adding a new slot is a sign-in and stamps a fresh `loginId`; updating an existing slot keeps it (senpi#4099). */
	setSlot(provider: string, slot: CredentialSlot): void {
		this.writeLocked((content) => {
			const currentData = this.parseStorageData(content);
			const current = currentData[provider] as PooledCredential | undefined;
			const upserted = upsertSlot(current, slot);
			const adds = !listSlots(current).some((existing) => existing.name === slot.name);
			const next = adds ? stampLogin(upserted) : upserted;
			const nextData = { ...currentData, [provider]: next };
			this.data = nextData;
			return { result: undefined, next: JSON.stringify(nextData, null, 2) };
		});
	}

	removeSlot(provider: string, name: string): void {
		this.writeLocked((content) => {
			const currentData = this.parseStorageData(content);
			const key = storedProviderKey(currentData, provider);
			const next = key === undefined ? undefined : removeSlot(currentData[key], name);
			const nextData = { ...currentData };
			if (next === undefined) {
				for (const spelling of providerKeySpellings(provider)) delete nextData[spelling];
			} else if (key !== undefined) {
				nextData[key] = next;
			}
			this.data = nextData;
			return { result: undefined, next: JSON.stringify(nextData, null, 2) };
		});
	}

	/** A signed-out registration stays stored for re-login but is not a credential the provider has (senpi#6884). */
	has(provider: string): boolean {
		const credential = readByProviderId(this.data, provider);
		return credential !== undefined && !isSignedOutRegistration(credential);
	}

	hasAuth(provider: string): boolean {
		return this.runtimeOverrides.has(provider) || this.has(provider) || getEnvApiKey(provider) !== undefined;
	}

	getAuthStatus(provider: string): AuthStatus {
		if (this.has(provider)) return { configured: true, source: "stored" };
		if (this.runtimeOverrides.has(provider)) return { configured: true, source: "runtime", label: "--api-key" };
		const envName = findEnvKeys(provider)?.[0];
		if (envName && process.env[envName]) return { configured: true, source: "environment", label: envName };
		return { configured: false };
	}

	getAll(): AuthStorageData {
		return { ...this.data };
	}

	drainErrors(): Error[] {
		const errors = this.errors;
		this.errors = [];
		return errors;
	}

	private async reloadFromStorageAsync(options?: AuthOperationOptions): Promise<AuthStorageData> {
		try {
			const data = await this.reloadLockedAsync(options);
			this.recordedLoadFailure = undefined;
			return data;
		} catch (error) {
			if (!options?.signal?.aborted) this.loadError = describeAuthStoreLoadFailure(error) ?? this.loadError;
			throw error;
		}
	}

	private async reloadLockedAsync(options?: AuthOperationOptions): Promise<AuthStorageData> {
		const load = { parsed: false, writeBack: false };
		try {
			return await this.storage.withLockAsync(async (content) => {
				const parsed = this.parseStorageContent(content);
				load.parsed = true;
				const data = await this.settleAccountLinks(parsed.data);
				const migrated = parsed.migrated || data !== parsed.data;
				load.writeBack = parsed.repaired || migrated;
				const revision =
					parsed.repaired || migrated || !this.authPath ? undefined : getFileContentRevision(this.authPath);
				this.updateReadState(data, revision);
				if (migrated) this.backupAuthFile(content);
				return parsed.repaired || migrated
					? { result: data, next: JSON.stringify(data, null, 2) }
					: { result: data };
			}, options);
		} catch (error) {
			throw failureAfterRead(error, load);
		}
	}

	private async readLatestData(options?: AuthOperationOptions): Promise<AuthStorageData> {
		options?.signal?.throwIfAborted();
		if (!this.authPath) {
			try {
				return await this.reloadFromStorageAsync(options);
			} catch (error) {
				options?.signal?.throwIfAborted();
				this.recordAsyncLoadFailure(error);
				this.noteBusyFallback(error);
				return this.readState.data;
			}
		}
		const revision = getFileContentRevision(this.authPath);
		if (revision !== undefined && revision === this.readState.revision)
			return this.adoptReadState(this.readState.data);
		if (!this.readState.reload) {
			const controller = new AbortController();
			const reload: AuthFileReload = {
				controller,
				promise: this.reloadFromStorageAsync({ signal: controller.signal }),
				readers: 0,
			};
			this.readState.reload = reload;
			void reload.promise.then(
				() => {
					if (this.readState.reload === reload) this.readState.reload = undefined;
				},
				(error: unknown) => {
					if (!controller.signal.aborted) this.recordAsyncLoadFailure(error);
					if (this.readState.reload === reload) this.readState.reload = undefined;
				},
			);
		}

		const reload = this.readState.reload;
		reload.readers++;
		try {
			try {
				return this.adoptReadState(await raceWithAbortSignal(reload.promise, options?.signal));
			} catch (error) {
				options?.signal?.throwIfAborted();
				this.loadError = describeAuthStoreLoadFailure(error) ?? this.loadError;
				this.noteBusyFallback(error);
				return this.readState.data;
			}
		} finally {
			reload.readers--;
			if (reload.readers === 0 && this.readState.reload === reload) {
				this.readState.reload = undefined;
				reload.controller.abort();
			}
		}
	}

	async read(provider: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
		options?.signal?.throwIfAborted();
		const runtimeKey = this.runtimeOverrides.get(provider);
		if (runtimeKey) return { type: "api_key", key: runtimeKey };
		const credential = (await this.readLatestData(options))[provider];
		options?.signal?.throwIfAborted();
		return resolveStoredCredential(credential, provider, this.authPath);
	}

	async readSlot(provider: string, slotName: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
		options?.signal?.throwIfAborted();
		const runtimeKey = this.runtimeOverrides.get(provider);
		if (runtimeKey) return projectSlot({ type: "api_key", key: runtimeKey }, slotName);
		const credential = (await this.readLatestData(options))[provider];
		options?.signal?.throwIfAborted();
		return resolveStoredSlot(credential, { providerId: provider, slotName, authPath: this.authPath }, (flat) =>
			resolveStoredCredential(flat, provider, this.authPath),
		);
	}

	async modify(
		provider: string,
		fn: (current: Credential | undefined) => Promise<Credential | undefined>,
		options?: AuthOperationOptions,
	): Promise<Credential | undefined> {
		let latestData = this.readState.data;
		let revision: string | undefined;
		const result = await this.storage.withLockAsync(async (content) => {
			const currentData = this.parseStorageData(content);
			// Read through the same spelling fallback as reads (senpi#6644): a credential an older build stored under a
			// legacy id is the one this write acts on, and it is written back under the key it was found under, so the
			// load seam's key migration and its backup stay the only place a legacy key moves.
			const key = storedProviderKey(currentData, provider) ?? provider;
			const current = currentData[key];
			const next = await fn(current);
			if (next === undefined) {
				latestData = currentData;
				revision = this.authPath ? getFileContentRevision(this.authPath) : undefined;
				return { result: current };
			}

			this.noteReplacement(provider, current, next, content);
			const merged: AuthStorageData = { ...currentData, [key]: next };
			// A sign-out also signs out a shadowed duplicate under another spelling, so no live session token stays on
			// disk behind it: all of it after a full sign-out, the same accounts after a one-account sign-out.
			const fullSignOut = isSignedOutRegistration(next);
			const accounts = fullSignOut ? undefined : newlySignedOutAccounts(current, next);
			if (fullSignOut || (accounts !== undefined && accounts.size > 0)) {
				for (const spelling of providerKeySpellings(provider)) {
					const shadow = merged[spelling];
					if (spelling === key || shadow === undefined) continue;
					const cleared = signedOutDuplicate(shadow, accounts);
					if (cleared === undefined) delete merged[spelling];
					else merged[spelling] = cleared;
				}
			}
			latestData = merged;
			return { result: next, next: JSON.stringify(merged, null, 2) };
		}, options);
		this.updateReadState(latestData, revision);
		return result;
	}

	async delete(provider: string, options?: AuthOperationOptions): Promise<void> {
		options?.signal?.throwIfAborted();
		this.runtimeOverrides.delete(provider);
		let latestData = this.readState.data;
		await this.storage.withLockAsync(async (content) => {
			const currentData = this.parseStorageData(content);
			for (const key of providerKeySpellings(provider)) delete currentData[key];
			latestData = currentData;
			return { result: undefined, next: JSON.stringify(currentData, null, 2) };
		}, options);
		this.updateReadState(latestData);
	}

	async deleteLogin(provider: string, loginId: string, options?: AuthOperationOptions): Promise<boolean> {
		options?.signal?.throwIfAborted();
		let latestData = this.readState.data;
		const deleted = await this.storage.withLockAsync(async (content) => {
			const currentData = this.parseStorageData(content);
			latestData = currentData;
			const key = storedProviderKey(currentData, provider);
			if (key === undefined || currentData[key]?.loginId !== loginId) return { result: false };
			for (const spelling of providerKeySpellings(provider)) delete currentData[spelling];
			return { result: true, next: JSON.stringify(currentData, null, 2) };
		}, options);
		if (deleted) this.runtimeOverrides.delete(provider);
		this.updateReadState(latestData);
		return deleted;
	}

	/** List credential metadata without resolving configured key values. */
	async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
		const entries = new Map(
			Object.entries(await this.readLatestData(options))
				.filter(([, credential]) => !isSignedOutRegistration(credential))
				.map(([providerId, credential]) => [providerId, { providerId, type: credential.type }]),
		);
		options?.signal?.throwIfAborted();
		for (const providerId of this.runtimeOverrides.keys()) {
			entries.set(providerId, { providerId, type: "api_key" });
		}
		return [...entries.values()];
	}

	async getApiKey(providerId: string, options: GetApiKeyOptions = {}): Promise<string | undefined> {
		const runtimeKey = this.runtimeOverrides.get(providerId);
		if (runtimeKey) return runtimeKey;
		const credential = await this.read(providerId);
		if (credential?.type === "api_key") return credential.key;
		if (credential?.type === "oauth") {
			const oauth = builtinProviders().find((provider) => provider.id === providerId)?.auth.oauth;
			if (!oauth) return undefined;
			let current = credential;
			if (Date.now() >= current.expires) {
				const refreshed = await this.refreshOAuthCredential(providerId, oauth);
				if (refreshed === undefined) return undefined;
				current = refreshed;
			}
			return (await oauth.toAuth(current)).apiKey;
		}
		if (options.includeFallback === false) return undefined;
		return getEnvApiKey(providerId);
	}

	/**
	 * Refreshes the stored OAuth credential when it has expired. It delegates to pi-ai's `refreshOAuthCredential`,
	 * the path request-time resolution uses: the exchange runs under this store's per-account refresh lock and the
	 * expiry is checked again once that lock is held, so callers in any process share one token exchange.
	 */
	async refreshOAuthCredential(
		providerId: string,
		oauth: OAuthAuth,
		signal: AbortSignal = new AbortController().signal,
	): Promise<OAuthCredential | undefined> {
		const stored = await this.read(providerId, { signal });
		if (stored?.type !== "oauth") return undefined;
		const isStale = (credential: OAuthCredential) => Date.now() >= credential.expires;
		if (!isStale(stored)) return stored;
		const refreshed = await refreshOAuthCredential({
			credentials: this,
			providerId,
			oauth,
			stale: stored,
			isStale,
			signal,
			owning: true,
		});
		return refreshed?.type === "oauth" ? refreshed : undefined;
	}

	registerOAuthProvider(providerId: string, oauth: OAuthAuth): void {
		this.extensionOAuthProviders.set(providerId, oauth);
	}

	unregisterOAuthProvider(providerId: string): void {
		this.extensionOAuthProviders.delete(providerId);
	}

	getOAuthProviders(): Array<{ id: string; name: string }> {
		const dynamic = [...this.extensionOAuthProviders.entries()].map(([id, oauth]) => ({
			id,
			name: oauth.name,
		}));
		const builtin = builtinProviders().flatMap((provider) =>
			provider.auth.oauth && !this.extensionOAuthProviders.has(provider.id)
				? [{ id: provider.id, name: provider.auth.oauth.name }]
				: [],
		);
		return [...dynamic, ...builtin];
	}

	private oauthAuth(providerId: string): OAuthAuth | undefined {
		return (
			this.extensionOAuthProviders.get(providerId) ??
			builtinProviders().find((provider) => provider.id === providerId)?.auth.oauth
		);
	}

	/** `options` reach the provider's login as they do through the runtime login (device id, app name). */
	async login(providerId: string, callbacks: OAuthLoginCallbacks, options?: LoginOptions): Promise<void> {
		const oauth = this.oauthAuth(providerId);
		if (!oauth) throw new Error(`Unknown OAuth provider: ${providerId}`);
		const signal = callbacks.signal ?? new AbortController().signal;
		const interaction: AuthInteraction & { signal: AbortSignal } = {
			signal,
			prompt: (prompt) => this.handleLegacyPrompt(prompt, callbacks),
			notify: (event) => this.handleLegacyEvent(event, callbacks),
		};
		const before = this.get(providerId);
		const credential = await oauth.login(interaction, options);
		this.set(providerId, credential);
		if (this.authPath === undefined) return;
		// Lazy like ModelRuntime.loadCredentialPool: the pool store pulls zod, which must stay out of the
		// model-runtime import graph that every auth-storage importer shares.
		const { retireLoginSlotHealth } = await import("./credential-pool/login-health.ts");
		await retireLoginSlotHealth(
			join(dirname(this.authPath), "credential-pool-state.json"),
			providerId,
			before,
			this.get(providerId),
		);
	}

	logout(provider: string): void {
		this.removeRuntimeApiKey(provider);
		this.remove(provider);
	}

	private handleLegacyPrompt(prompt: AuthPrompt, callbacks: OAuthLoginCallbacks): Promise<string> {
		switch (prompt.type) {
			case "manual_code":
				return callbacks.onManualCodeInput?.() ?? callbacks.onPrompt(prompt);
			case "select":
				return callbacks.onSelect(prompt).then((value) => {
					if (value === undefined) throw new Error("Login cancelled");
					return value;
				});
			case "secret":
			case "text":
				return callbacks.onPrompt(prompt);
		}
	}

	private handleLegacyEvent(event: AuthEvent, callbacks: OAuthLoginCallbacks): void {
		switch (event.type) {
			case "auth_url":
				callbacks.onAuth(event);
				break;
			case "device_code":
				callbacks.onDeviceCode(event);
				break;
			case "info":
				callbacks.onProgress?.(event.message);
				break;
			case "progress":
				callbacks.onProgress?.(event.message);
				break;
		}
	}
}

/**
 * One-off synchronous read of a stored credential from an auth.json file,
 * without instantiating a store or resolving configured key values.
 */
export function readStoredCredential(
	providerId: string,
	authPath: string = join(getAgentDir(), "auth.json"),
): Credential | undefined {
	try {
		const data = JSON.parse(stripBom(readFileSync(normalizePath(authPath), "utf-8"))) as AuthStorageData;
		// Read boundary (senpi#1989): try canonical, then the legacy spelling.
		return readByProviderId(data, providerId);
	} catch {
		return undefined;
	}
}
