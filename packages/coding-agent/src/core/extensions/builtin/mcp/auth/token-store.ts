import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js";
import type { AuthorizationServerMetadata, OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import { getAgentDir } from "../../../../../config.ts";
import { type HeldFileLock, lockWithLossHandling } from "../../../../file-lock.ts";
import { adoptLegacyRecord, type LegacyMigration, readRecordAsync } from "./legacy-migration.ts";

// OAuth credential record of one server, persisted at
// <agentDir>/mcp-auth/<sha256(serverName \0 serverUrl)>/tokens.json (dir 0700, file 0600).
// Records an older senpi stored by URL alone (<sha256(serverUrl)>) move to the first server that reads them.
// A dynamic registration, with the redirect URIs this client sent when it registered (senpi#6327).
export type McpClientRegistration = OAuthClientInformationFull & { redirectUrisSent?: string[] };

export interface McpAuthorizationProof {
	readonly credentialIdentity: string;
	readonly previousCredentialIdentity?: string;
	readonly issuer: string;
	readonly resource: string;
	readonly clientIdentity: string;
	readonly scope: string;
	readonly refreshScope?: string;
}

export interface McpAuthorization {
	readonly version: 1;
	readonly id: string;
	readonly proof?: McpAuthorizationProof;
}

/**
 * What one authorization flow redirected the user with, recorded before the redirect next to its PKCE verifier
 * (RFC 9207, spec 2026-07-28 Authorization Response Validation): the response is checked against, and its code
 * redeemed at, this authorization server only, whatever discovery record the store holds when the answer arrives.
 */
export interface McpAuthorizationFlow {
	readonly issuer: string;
	readonly authorizationServerUrl: string;
	readonly authorizationServerMetadata?: AuthorizationServerMetadata;
	readonly issParameterSupported: boolean;
	readonly resource: string;
	readonly clientId?: string;
	readonly redirectUri?: string;
}

export interface McpStoredAuth {
	readonly scope?: string;
	readonly refreshScope?: string;
	readonly authorization?: McpAuthorization;
	accessToken?: string;
	refreshToken?: string;
	clientInfo?: McpClientRegistration;
	// Registered by an authorization flow that has not completed; replaces clientInfo, and the refresh token issued
	// to it, only when that flow's code exchange succeeds (senpi#6327).
	pendingClientInfo?: McpClientRegistration;
	codeVerifier?: string;
	// The flow record written with codeVerifier by a flow that persists its verifier.
	authorizationFlow?: McpAuthorizationFlow;
	discoveryState?: OAuthDiscoveryState;
	resource?: string;
	// Absolute expiry (epoch ms) derived from tokens.expires_in at save time.
	expiresAt?: number;
	// When the token response that set expiresAt arrived (epoch ms): expiresAt - obtainedAt is the token lifetime.
	obtainedAt?: number;
	// Authorization server that issued accessToken/refreshToken (senpi#2940). The refresh token is only ever
	// presented to this server; a record without it binds to discoveryState.authorizationServerUrl.
	issuer?: string;
	// Scopes a 403 insufficient_scope challenge asked for (space-separated); the next sign-in requests them with the
	// granted scope, and a successful authorization clears them.
	stepUpScope?: string;
	// `oauth.authServerMetadataUrl` this record's discovery and grant were made under (D-13); absent when none was set.
	// A config with another setting (or none) never presents or refreshes this grant.
	authServerMetadataUrl?: string;
}

export interface TokenStoreLockOptions {
	retries?: number;
	stale?: number;
}

export interface TokenStoreOptions {
	serverName: string;
	serverUrl: string;
	agentDir?: string;
	lock?: TokenStoreLockOptions;
	// Test-only escape hatch: skip the cross-process lock so the refresh-race
	// control case can demonstrate the token-family invalidation it prevents.
	disableLock?: boolean;
}

const AUTH_ROOT = "mcp-auth";
const TOKENS_FILE = "tokens.json";
const INDEX_FILE = "index.json";
const DEFAULT_LOCK: Required<TokenStoreLockOptions> = { retries: 50, stale: 30_000 };

export class LockAcquireError extends Error {
	readonly lockPath: string;
	constructor(lockPath: string, cause: unknown) {
		super(
			`Could not acquire MCP auth lock at ${lockPath}: ${cause instanceof Error ? cause.message : String(cause)}`,
		);
		this.name = "LockAcquireError";
		this.lockPath = lockPath;
	}
}

export function hashServerUrl(serverUrl: string): string {
	return createHash("sha256").update(serverUrl).digest("hex");
}

export function hashServerKey(serverName: string, serverUrl: string): string {
	return createHash("sha256").update(`${serverName}\0${serverUrl}`).digest("hex");
}

export class McpTokenStore<TRecord extends McpStoredAuth = McpStoredAuth> {
	readonly serverName: string;
	readonly serverUrl: string;
	readonly #agentDir: string;
	readonly #hash: string;
	readonly #legacyHash: string;
	readonly #lock: Required<TokenStoreLockOptions>;
	readonly #disableLock: boolean;
	#held: Pick<HeldFileLock, "release" | "assertHeld"> | undefined;

	constructor(options: TokenStoreOptions) {
		this.serverName = options.serverName;
		this.serverUrl = options.serverUrl;
		this.#agentDir = options.agentDir ?? getAgentDir();
		this.#hash = hashServerKey(options.serverName, options.serverUrl);
		this.#legacyHash = hashServerUrl(options.serverUrl);
		this.#lock = { ...DEFAULT_LOCK, ...options.lock };
		this.#disableLock = options.disableLock ?? false;
	}

	get rootDir(): string {
		return join(this.#agentDir, AUTH_ROOT);
	}
	get agentDir(): string {
		return this.#agentDir;
	}
	get dir(): string {
		return join(this.rootDir, this.#hash);
	}
	get tokensPath(): string {
		return join(this.dir, TOKENS_FILE);
	}
	get lockPath(): string {
		return join(this.dir, `${TOKENS_FILE}.lock`);
	}

	get legacyDir(): string {
		return join(this.rootDir, this.#legacyHash);
	}

	get #legacyLockFile(): string {
		return join(this.rootDir, `${this.#legacyHash}.migrate.lock`);
	}

	read(): TRecord | undefined {
		const record = readJsonFile<TRecord>(this.tokensPath);
		if (record !== undefined) return record;
		return adoptLegacyRecord(this.#migration());
	}

	async readAsync(): Promise<TRecord | undefined> {
		return readRecordAsync(this.#migration());
	}

	#migration(): LegacyMigration<TRecord> {
		return {
			rootDir: this.rootDir,
			lockPath: this.#legacyLockFile,
			legacyTokens: join(this.legacyDir, TOKENS_FILE),
			tokensPath: this.tokensPath,
			stale: this.#lock.stale,
			disableLock: this.#disableLock,
			read: readJsonFile<TRecord>,
			write: (record) => this.writeUnlocked(record),
			lockError: (cause) => new LockAcquireError(this.#legacyLockFile, cause),
		};
	}

	async update(mutate: (current: TRecord | undefined) => TRecord | undefined): Promise<TRecord | undefined> {
		const held = await this.#acquire();
		this.#held = held;
		try {
			const next = mutate(this.read());
			if (next === undefined) {
				this.#removeRecord();
			} else {
				this.#writeAtomic(next);
				this.#writeIndex();
			}
			return next;
		} finally {
			this.#held = undefined;
			await held.release();
		}
	}

	async write(record: TRecord): Promise<void> {
		await this.update(() => record);
	}

	// Run an async critical section under the cross-process lock. The callback
	// must use readUnlocked/writeUnlocked (never update/write) to avoid
	// re-entrant lock acquisition, which proper-lockfile rejects immediately.
	async withLock<T>(fn: () => Promise<T> | T): Promise<T> {
		const held = await this.#acquire();
		this.#held = held;
		try {
			return await fn();
		} finally {
			this.#held = undefined;
			await held.release();
		}
	}

	readUnlocked(): TRecord | undefined {
		return this.read();
	}

	// Inside withLock this is the commit step of a read-refresh-write (the OAuth refresh spends a
	// rotating refresh token over the network first): each write below refuses once the lock was lost.
	writeUnlocked(record: TRecord | undefined): void {
		if (record === undefined) {
			this.#removeRecord();
			return;
		}
		this.#writeAtomic(record);
		this.#writeIndex();
	}

	async clear(): Promise<void> {
		const { release, assertHeld } = await this.#acquire();
		try {
			assertHeld();
			rmSync(this.dir, { force: true, recursive: true });
			rmSync(join(this.legacyDir, TOKENS_FILE), { force: true });
		} finally {
			await release().catch(() => undefined);
		}
		removeIndexEntry(this.rootDir, this.serverName, this.#hash);
	}

	#ensureDir(): void {
		mkdirSync(this.dir, { mode: 0o700, recursive: true });
		chmodSync(this.dir, 0o700);
	}

	async #acquire(): Promise<Pick<HeldFileLock, "release" | "assertHeld">> {
		this.#ensureDir();
		if (this.#disableLock) return { release: () => Promise.resolve(), assertHeld: () => {} };
		try {
			return await lockWithLossHandling(this.dir, {
				lockfilePath: this.lockPath,
				realpath: false,
				retries: { retries: this.#lock.retries, factor: 1.2, minTimeout: 20, maxTimeout: 200 },
				stale: this.#lock.stale,
			});
		} catch (cause) {
			throw new LockAcquireError(this.lockPath, cause);
		}
	}

	#writeAtomic(record: TRecord): void {
		this.#ensureDir();
		const tmp = join(this.dir, `${TOKENS_FILE}.${randomBytes(6).toString("hex")}.tmp`);
		writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
		chmodSync(tmp, 0o600);
		try {
			this.#held?.assertHeld();
		} catch (error) {
			rmSync(tmp, { force: true });
			throw error;
		}
		renameSync(tmp, this.tokensPath);
		chmodSync(this.tokensPath, 0o600);
	}

	#removeTokens(): void {
		rmSync(this.tokensPath, { force: true });
	}

	#removeRecord(): void {
		this.#held?.assertHeld();
		this.#removeTokens();
		removeIndexEntry(this.rootDir, this.serverName, this.#hash);
	}

	#writeIndex(): void {
		this.#held?.assertHeld();
		writeIndexEntry(this.rootDir, this.serverName, this.#hash);
	}
}

function readJsonFile<T>(path: string): T | undefined {
	if (!existsSync(path)) return undefined;
	const raw = readFileSync(path, "utf-8").trim();
	if (raw.length === 0) return undefined;
	return JSON.parse(raw) as T;
}

function indexPath(rootDir: string): string {
	return join(rootDir, INDEX_FILE);
}

function readIndex(rootDir: string): Record<string, string> {
	return readJsonFile<Record<string, string>>(indexPath(rootDir)) ?? {};
}

function writeIndexEntry(rootDir: string, name: string, hash: string): void {
	mkdirSync(rootDir, { mode: 0o700, recursive: true });
	const index = readIndex(rootDir);
	if (index[name] === hash) return;
	index[name] = hash;
	writeIndexAtomic(rootDir, index);
}

function removeIndexEntry(rootDir: string, name: string, hash: string): void {
	if (!existsSync(indexPath(rootDir))) return;
	const index = readIndex(rootDir);
	if (index[name] !== hash && index[name] !== undefined) return;
	delete index[name];
	writeIndexAtomic(rootDir, index);
}

function writeIndexAtomic(rootDir: string, index: Record<string, string>): void {
	const tmp = join(rootDir, `${INDEX_FILE}.${randomBytes(6).toString("hex")}.tmp`);
	writeFileSync(tmp, `${JSON.stringify(index, null, 2)}\n`, { mode: 0o600 });
	chmodSync(tmp, 0o600);
	renameSync(tmp, indexPath(rootDir));
	chmodSync(indexPath(rootDir), 0o600);
}
