import type { OAuthServerInfo } from "@modelcontextprotocol/sdk/client/auth.js";
import type { AuthorizationServerMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { loadMcpSdkAuth } from "../sdk.lazy.ts";
import { safeDelay } from "../wrap.ts";
import { fingerprintSecret } from "../log.ts";
import { discoverMcpAuthorization, type McpAuthorizationDiscovery, toDiscoveryState } from "./discovery.ts";
import { boundedOAuthText, classifyTokenEndpointFailure, OAuthFlowError, oauthErrorCode } from "./oauth-errors.ts";
import { oauthFetch } from "./oauth-fetch.ts";
import {
	canonicalAuthorizationServerIssuer,
	credentialsMatchIssuer,
	validatedAuthorizationServerIssuer,
} from "./oauth-issuer.ts";
import {
	mergeTokensIntoStoredAuth,
	storedAuthToTokens,
	storedGrantIssuer,
	validGrantProof,
	withGrantAuthorization,
	withoutGrantTokens,
} from "./oauth-grant.ts";
import type { McpOAuthProvider } from "./oauth-provider.ts";
import { selectMcpResource, serverResource } from "./resource.ts";
import type { McpStoredAuth } from "./token-store.ts";

// A token is refreshed shortly before it expires: a tenth of its lifetime, at most a minute, so a freshly issued
// short-lived token is never stale. A record from before obtainedAt was stored gets 30 s.
const MAX_REFRESH_LEEWAY_MS = 60_000;
const UNKNOWN_LIFETIME_LEEWAY_MS = 30_000;

export interface RefreshManagerOptions {
	fetchFn?: FetchLike;
	maxRetries?: number;
	retryDelayMs?: number;
	discover?: (serverUrl: string) => Promise<OAuthServerInfo>;
	now?: () => number;
}

export interface RefreshRequest {
	/** fingerprintSecret() of the access token a server just refused: refresh unless the store already holds another. */
	rejectedTokenFingerprint?: string;
}

function refreshLeewayMs(record: McpStoredAuth): number {
	if (record.expiresAt === undefined || record.obtainedAt === undefined) return UNKNOWN_LIFETIME_LEEWAY_MS;
	return Math.min(MAX_REFRESH_LEEWAY_MS, 0.1 * (record.expiresAt - record.obtainedAt));
}

function isTokenStale(record: McpStoredAuth | undefined, now: number): boolean {
	const token = record?.accessToken;
	if (record === undefined || token === undefined || token.length === 0) return true;
	if (record.expiresAt === undefined) return false;
	return record.expiresAt - now <= refreshLeewayMs(record);
}

// Inside the lock: the request's reason to refresh is gone when another holder already replaced the token.
function alreadyReplaced(current: McpStoredAuth | undefined, request: RefreshRequest, now: number): boolean {
	if (current?.accessToken === undefined) return false;
	if (request.rejectedTokenFingerprint === undefined) return !isTokenStale(current, now);
	return fingerprintSecret(current.accessToken) !== request.rejectedTokenFingerprint;
}

type RefreshDiscovery = McpAuthorizationDiscovery | { kind: "cached"; info: McpAuthorizationDiscovery["info"] };

// Only a lookup where every metadata URL answered 404 leaves the authorization server unknown.
function lacksMetadata(discovery: RefreshDiscovery): boolean {
	switch (discovery.kind) {
		case "absent":
			return true;
		case "found":
		case "configured":
		case "cached":
			return false;
		default: {
			const unhandled: never = discovery;
			return unhandled;
		}
	}
}

export function assertS256Supported(metadata: AuthorizationServerMetadata | undefined, serverName: string): void {
	const methods = metadata?.code_challenge_methods_supported;
	if (methods === undefined || !methods.includes("S256")) {
		throw new OAuthFlowError(
			"s256_unsupported",
			`MCP server ${serverName} authorization server does not advertise PKCE S256 (code_challenge_methods_supported); refusing to authorize without proof-key protection.`,
			{ serverName },
		);
	}
}

// Coalesces refresh across in-process callers (single promise) and across processes (token-store lock). It is the
// only sender of grant_type=refresh_token: the preemptive refresh before expiry and the refresh after a 401 both run here.
export class McpRefreshManager {
	readonly #provider: McpOAuthProvider;
	readonly #options: RefreshManagerOptions;
	#inflight: Promise<OAuthTokens> | undefined;

	constructor(provider: McpOAuthProvider, options: RefreshManagerOptions = {}) {
		this.#provider = provider;
		this.#options = options;
	}

	async ensureFresh(): Promise<OAuthTokens | undefined> {
		const record = await this.#provider.store.readAsync();
		if (record?.accessToken === undefined) return undefined;
		if (!isTokenStale(record, this.#now())) return storedAuthToTokens(record);
		return this.refresh();
	}

	refresh(request: RefreshRequest = {}): Promise<OAuthTokens> {
		if (this.#inflight !== undefined) return this.#inflight;
		const run = this.#refreshLocked(request).finally(() => {
			this.#inflight = undefined;
		});
		this.#inflight = run;
		return run;
	}

	#now(): number {
		return (this.#options.now ?? Date.now)();
	}

	#refreshLocked(request: RefreshRequest): Promise<OAuthTokens> {
		return this.#provider.store.withLock(async () => {
			const current = this.#provider.store.readUnlocked();
			// D-13: a grant made under another configured metadata document is dropped, never refreshed or reused.
			if (current !== undefined && !this.#provider.grantMatchesSetting(current)) {
				this.#provider.store.writeUnlocked(withoutGrantTokens(current));
				throw new OAuthFlowError(
					"needs_auth",
					`MCP server ${this.#provider.serverName} changed oauth.authServerMetadataUrl; run /mcp auth ${this.#provider.serverName}.`,
					{ serverName: this.#provider.serverName },
				);
			}
			if (alreadyReplaced(current, request, this.#now())) {
				const tokens = storedAuthToTokens(current);
				if (tokens !== undefined) return tokens;
			}
			const refreshToken = current?.refreshToken;
			if (current === undefined || refreshToken === undefined) {
				throw new OAuthFlowError("needs_auth", `MCP server ${this.#provider.serverName} has no refresh token`, {
					serverName: this.#provider.serverName,
				});
			}
			return this.#doRefresh(current, refreshToken);
		});
	}

	async #doRefresh(current: McpStoredAuth, refreshToken: string): Promise<OAuthTokens> {
		// An unreachable metadata URL throws a retriable error here, before anything is written (D-02).
		const discovery = await this.#discover();
		const info = discovery.info;
		const serverName = this.#provider.serverName;
		const grantIssuer = storedGrantIssuer(current);
		if (lacksMetadata(discovery) && grantIssuer !== undefined && !this.#issuedByServerOrigin(grantIssuer)) {
			// No metadata is no evidence that the grant is foreign: keep it, but its authorization server is unknown now.
			throw new OAuthFlowError(
				"needs_auth",
				`MCP server ${serverName} no longer publishes where to authorize (no protected resource metadata); run /mcp auth ${serverName}.`,
				{ serverName },
			);
		}
		// senpi#2940: a refresh token is presented only to the authorization server that issued it. A grant bound
		// elsewhere, or one that cannot be attributed at all, is a continuity break: drop it and require a fresh
		// sign-in rather than refreshing silently against whatever server discovery now names.
		const issuer = storedGrantIssuer(current);
		const authorizationServer = validatedAuthorizationServerIssuer(info, this.#provider.serverName);
		if (issuer === undefined || !credentialsMatchIssuer(current, authorizationServer)) {
			this.#provider.store.writeUnlocked(undefined);
			throw new OAuthFlowError(
				"needs_auth",
				issuer === undefined
					? `MCP server ${this.#provider.serverName} has a saved sign-in with no record of the authorization server that issued it; credentials cleared, re-authentication required.`
					: `MCP server ${this.#provider.serverName} now uses authorization server ${authorizationServer}, but its saved sign-in was issued by ${issuer}; credentials cleared, re-authentication required.`,
				{ serverName: this.#provider.serverName },
			);
		}
		const clientInformation = this.#provider.clientInformation();
		if (clientInformation === undefined) {
			throw new OAuthFlowError("needs_auth", `MCP server ${this.#provider.serverName} is not registered`, {
				serverName: this.#provider.serverName,
			});
		}
		// RFC 8707: the metadata's resource string, verbatim (D-04); a slash-spelled stored value is rewritten below.
		const resource =
			info.resourceMetadata === undefined
				? (current.resource ?? serverResource(this.#provider.serverUrl))
				: await selectMcpResource(this.#provider.serverUrl, info.resourceMetadata, serverName);
		const proof = validGrantProof(current, this.#provider.grantContext);
		const { refreshAuthorization } = await loadMcpSdkAuth();
		const maxRetries = this.#options.maxRetries ?? 2;
		for (let attempt = 0; ; attempt++) {
			try {
				const tokens = await refreshAuthorization(info.authorizationServerUrl, {
					metadata: info.authorizationServerMetadata,
					clientInformation,
					refreshToken,
					resource,
					fetchFn: oauthFetch(this.#options.fetchFn),
				});
				if (
					tokens.issuer !== undefined &&
					canonicalAuthorizationServerIssuer(tokens.issuer) !==
						canonicalAuthorizationServerIssuer(authorizationServer)
				) {
					this.#provider.store.writeUnlocked(undefined);
					throw new OAuthFlowError("needs_auth", "MCP refresh response names a different issuer.", {
						serverName: this.#provider.serverName,
					});
				}
				const next = mergeTokensIntoStoredAuth(
					{
						...current,
						issuer: authorizationServer,
						resource,
						refreshScope: proof?.refreshScope,
						discoveryState: { ...toDiscoveryState(info), authorizationServerUrl: authorizationServer },
					},
					{
						...tokens,
						issuer: authorizationServer,
						scope: tokens.scope === undefined ? proof?.refreshScope : tokens.scope,
					},
				);
				const committed = withGrantAuthorization(next, this.#provider.grantContext, current);
				this.#provider.store.writeUnlocked(committed);
				const result = storedAuthToTokens(committed);
				if (result === undefined) throw new OAuthFlowError("needs_auth", "MCP refresh returned no access token.");
				return result;
			} catch (error) {
				if (error instanceof OAuthFlowError) throw error;
				const failure = classifyTokenEndpointFailure(error);
				if (failure === "transient" && attempt < maxRetries) {
					await safeDelay(this.#options.retryDelayMs ?? 50);
					continue;
				}
				if (failure !== "transient") return this.#refused(failure, error, refreshToken);
				// Transient but exhausted: surface without clearing credentials (needs_auth NOT set).
				throw new OAuthFlowError(
					"transient",
					`MCP server ${this.#provider.serverName} token refresh failed transiently; will retry on next use.`,
					{
						cause: error,
						retriable: true,
						serverName: this.#provider.serverName,
					},
				);
			}
		}
	}

	// A refusal decides what is dropped (RFC 6749 section 5.2): a spent grant loses its tokens and keeps the client; a
	// refused client loses both; any other refusal keeps the record and asks for a new sign-in.
	#refused(
		failure: "grant_rejected" | "client_rejected" | "refused",
		error: unknown,
		refreshToken: string,
	): OAuthTokens {
		const serverName = this.#provider.serverName;
		const latest = this.#provider.store.readUnlocked();
		// A refresh that lost a race: another holder (one that does not take this lock) already stored the next grant.
		if (failure === "grant_rejected" && latest?.refreshToken !== undefined && latest.refreshToken !== refreshToken) {
			const tokens = storedAuthToTokens(latest);
			if (tokens !== undefined) return tokens;
		}
		const code = oauthErrorCode(error) ?? "invalid_request";
		const description = boundedOAuthText(error instanceof Error ? error.message : String(error));
		const detail = { cause: error, serverName, oauthError: code, oauthErrorDescription: description };
		if (failure === "grant_rejected") {
			if (latest !== undefined) this.#provider.store.writeUnlocked(withoutGrantTokens(latest));
			throw new OAuthFlowError(
				"invalid_grant",
				`MCP server ${serverName} refresh rejected (${code}); sign-in cleared, re-authentication required.`,
				detail,
			);
		}
		if (failure === "client_rejected") {
			if (latest !== undefined) {
				const next = withoutGrantTokens(latest);
				delete next.clientInfo;
				this.#provider.store.writeUnlocked(next);
			}
			throw new OAuthFlowError(
				"needs_auth",
				this.#provider.grantContext.clientId === undefined
					? `MCP server ${serverName} refused its registered client (${code}); sign-in and client registration cleared, re-authentication required.`
					: `MCP server ${serverName} refused the configured client ${this.#provider.grantContext.clientId} (${code}); check oauth.clientId, then sign in again.`,
				detail,
			);
		}
		throw new OAuthFlowError(
			"needs_auth",
			`MCP server ${serverName} refresh refused (${code}${description.length === 0 ? "" : `: ${description}`}); re-authentication required.`,
			detail,
		);
	}

	#issuedByServerOrigin(issuer: string): boolean {
		return canonicalAuthorizationServerIssuer(issuer) === new URL(this.#provider.serverUrl).origin;
	}

	// The sign-in's validated discovery record first; only without one does a refresh look the server up (D-02).
	async #discover(): Promise<RefreshDiscovery> {
		const cached = this.#provider.discoveryState();
		if (cached !== undefined) return { kind: "cached", info: cached };
		if (this.#options.discover !== undefined) {
			return { kind: "found", info: await this.#options.discover(this.#provider.serverUrl) };
		}
		return discoverMcpAuthorization(this.#provider.serverUrl, {
			resourceMetadataUrl: this.#provider.store.readUnlocked()?.discoveryState?.resourceMetadataUrl,
			authServerMetadataUrl: this.#provider.authServerMetadataUrl,
			fetchFn: oauthFetch(this.#options.fetchFn),
		});
	}
}

const managers = new WeakMap<McpOAuthProvider, McpRefreshManager>();

/** The one refresh manager of a provider, so every caller in this process coalesces on the same refresh. */
export function refreshManagerFor(provider: McpOAuthProvider): McpRefreshManager {
	let manager = managers.get(provider);
	if (manager === undefined) {
		manager = new McpRefreshManager(provider);
		managers.set(provider, manager);
	}
	return manager;
}
