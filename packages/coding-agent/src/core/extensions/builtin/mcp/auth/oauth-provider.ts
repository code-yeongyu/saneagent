import { randomBytes } from "node:crypto";
import { oauthBrandName } from "@earendil-works/pi-ai/utils/oauth-page";
import type { OAuthClientProvider, OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js";
import type {
	OAuthClientInformationFull,
	OAuthClientInformationMixed,
	OAuthClientMetadata,
	OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { McpLogger } from "../log.ts";
import { fingerprintSecret } from "../log.ts";
import { type McpAuthChallenge, McpChallengeLedger } from "./challenge.ts";
import { selectClient } from "./client-selection.ts";
import { OAuthFlowError } from "./oauth-errors.ts";
import {
	freezeGrantAttribution,
	grantBinding,
	type McpGrantContext,
	mergeOAuthTokenResponse,
	storedAuthToTokens,
	storedGrantIssuer,
	withoutGrantTokens,
} from "./oauth-grant.ts";
import {
	canonicalAuthorizationServerIssuer,
	credentialsMatchIssuer,
	discoveryNamesItsServer,
	validatedAuthorizationServerIssuer,
} from "./oauth-issuer.ts";
import { serverResource } from "./resource.ts";
import {
	grantForFlow,
	registrationForFlow,
	usesStagedRegistration,
	withoutStagedFlowCredentials,
	withPromotedRegistration,
	withRegistration,
} from "./registered-redirect.ts";
import type { McpAuthorizationFlow, McpClientRegistration, McpStoredAuth, McpTokenStore } from "./token-store.ts";

export interface McpOAuthProviderOptions {
	serverName: string;
	serverUrl: string;
	store: McpTokenStore;
	redirectUrl?: string | URL;
	/** This flow sends an authorize request: reuse only a stored registration naming `redirectUrl` (senpi#6327). */
	requireRegisteredRedirect?: boolean;
	/**
	 * Background connects and health refresh (audit D-11): the provider only refreshes an existing grant. It never
	 * registers a client, prepares an authorization or requests a token without a refresh token.
	 */
	refreshOnly?: boolean;
	scopes?: string[];
	/** `oauth.flow` is client_credentials: a step-up re-runs the grant instead of asking for a sign-in. */
	clientCredentials?: boolean;
	clientId?: string;
	/** Resolved `oauth.clientSecret`: sent to the token endpoint, never stored. */
	clientSecret?: string;
	clientMetadataUrl?: string;
	/** `oauth.authServerMetadataUrl`: the authorization server metadata document, used instead of discovery (D-13). */
	authServerMetadataUrl?: string;
	/** `oauth.clientRegistration`: which kinds of client a flow may use when no `clientId` is configured. */
	clientRegistration?: "auto" | "cimd" | "dcr";
	/** `oauth.clientName`: the `client_name` sent on dynamic registration instead of the brand name. */
	clientName?: string;
	logger?: McpLogger;
	onRedirect?: (url: URL) => void | Promise<void>;
}

// Implements the SDK OAuthClientProvider backed by the URL-bound token store.
// All persistence goes through the store so tokens survive process restarts and
// stay lockable across processes.
export class McpOAuthProvider implements OAuthClientProvider {
	readonly #options: McpOAuthProviderOptions;
	readonly challenges: McpChallengeLedger;
	#expectedState: string | undefined;
	#lastAuthorizationUrl: URL | undefined;
	#freshAuthorization = false;
	#withholdGrant = false;
	#presentedGrant: McpStoredAuth | undefined;
	#selectedClient: McpClientRegistration | undefined;
	#codeVerifier: string | undefined;
	#flow: McpAuthorizationFlow | undefined;

	constructor(options: McpOAuthProviderOptions) {
		this.#options = options;
		this.challenges = new McpChallengeLedger(options.store);
	}

	recordChallenge(challenge: McpAuthChallenge): void {
		this.challenges.record(challenge);
	}

	lastChallenge(): McpAuthChallenge | undefined {
		return this.challenges.last();
	}

	get lastAuthorizationUrl(): URL | undefined {
		return this.#lastAuthorizationUrl;
	}

	get redirectUrl(): string | URL | undefined {
		return this.#options.redirectUrl;
	}

	// Read by the SDK, which uses it only when the authorization server advertises metadata-document support.
	get clientMetadataUrl(): string | undefined {
		return this.#options.clientRegistration === "dcr" ? undefined : this.#options.clientMetadataUrl;
	}

	get authServerMetadataUrl(): string | undefined {
		return this.#options.authServerMetadataUrl;
	}

	/** D-13: whether `record` was made under this config's `oauth.authServerMetadataUrl` (or both have none). */
	grantMatchesSetting(record: McpStoredAuth | undefined): boolean {
		return record === undefined || record.authServerMetadataUrl === this.#options.authServerMetadataUrl;
	}

	get clientMetadata(): OAuthClientMetadata & { application_type?: "native" | "web" } {
		const redirect = this.#options.redirectUrl;
		return {
			...(redirect === undefined
				? {}
				: {
						application_type:
							!["http:", "https:"].includes(new URL(redirect).protocol) ||
							["127.0.0.1", "localhost", "[::1]"].includes(new URL(redirect).hostname)
								? "native"
								: "web",
					}),
			redirect_uris: redirect === undefined ? [] : [String(redirect)],
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
			client_name: this.#options.clientName ?? oauthBrandName(),
			scope: this.#options.scopes?.join(" "),
		};
	}

	state(): string {
		this.#expectedState = randomBytes(16).toString("base64url");
		return this.#expectedState;
	}

	// Single-use CSRF check: the expected state is spent by the answer that carries it. Any other state is discarded
	// and leaves the sign-in waiting for its own answer (spec 2026-07-28 security considerations: open redirection).
	consumeState(candidate: string | undefined): boolean {
		const expected = this.#expectedState;
		if (expected === undefined || candidate !== expected) return false;
		this.#expectedState = undefined;
		return true;
	}

	clientInformation(): OAuthClientInformationMixed | undefined {
		// Without a refresh token the SDK would register a client or request a token; a refresh-only provider stops here.
		if (this.#options.refreshOnly === true && this.#store.read()?.refreshToken === undefined) {
			throw new OAuthFlowError(
				"needs_auth",
				`MCP server ${this.serverName} needs authentication; run /mcp auth ${this.serverName}.`,
				{
					serverName: this.serverName,
				},
			);
		}
		const selected = selectClient({
			...this.#options,
			serverName: this.serverName,
			metadata: this.discoveryState()?.authorizationServerMetadata,
			stored: registrationForFlow(this.#store.read(), this.#options),
			documentUrl: this.clientMetadataUrl,
		});
		if (selected.kind === "registration") this.#selectedClient = selected.client;
		return selected.client;
	}

	async saveClientInformation(full: OAuthClientInformationFull): Promise<void> {
		// The SDK re-saves a configured client stamped with its issuer; its secret stays in the config.
		const { client_secret: _secret, ...withoutSecret } = full;
		const info = this.#options.clientSecret === undefined ? full : withoutSecret;
		const discovery = this.discoveryState();
		const issuer =
			discovery === undefined
				? info.issuer && canonicalAuthorizationServerIssuer(info.issuer)
				: validatedAuthorizationServerIssuer(discovery, this.serverName);
		const saved = await this.#store.update((current) => {
			const next = withRegistration(current, { ...info, issuer }, this.#options);
			return current !== undefined &&
				JSON.stringify(grantBinding(current, this.grantContext)) !==
					JSON.stringify(grantBinding(next, this.grantContext))
				? { ...next, scope: undefined, refreshScope: undefined, authorization: undefined }
				: next;
		});
		this.#selectedClient = registrationForFlow(saved, this.#options);
	}

	async saveDiscoveryState(state: OAuthDiscoveryState): Promise<void> {
		const issuer = validatedAuthorizationServerIssuer(state, this.serverName);
		const discoveryState = { ...state, authorizationServerUrl: issuer };
		await this.#store.update((current) => {
			const attributed = freezeGrantAttribution(current);
			const setting = this.#options.authServerMetadataUrl;
			// D-13: a record made under another configured metadata document starts over, like one from another issuer.
			if (!credentialsMatchIssuer(attributed, issuer) || !this.grantMatchesSetting(attributed)) {
				return { discoveryState, authServerMetadataUrl: setting };
			}
			const clientIssuer = attributed.clientInfo?.issuer ?? storedGrantIssuer(attributed);
			return {
				...attributed,
				// Unattributed legacy registrations cannot be sent to the server discovered now.
				clientInfo:
					clientIssuer === undefined || attributed.clientInfo === undefined
						? undefined
						: { ...attributed.clientInfo, issuer },
				discoveryState,
				authServerMetadataUrl: setting,
			};
		});
	}

	discoveryState(): OAuthDiscoveryState | undefined {
		const current = this.#store.read();
		if (!this.grantMatchesSetting(current)) return undefined;
		const state = current?.discoveryState;
		// senpi#4924: a record that does not show where its authorization server came from is never handed out.
		// The SDK would fetch metadata from the stored URL and post the saved grant there before anything checks
		// that the MCP server names that server; callers discover from the MCP server instead.
		if (state !== undefined && !discoveryNamesItsServer(state, this.serverUrl)) return undefined;
		if (state !== undefined) {
			try {
				const issuer = validatedAuthorizationServerIssuer(state, this.serverName);
				if (!credentialsMatchIssuer(current, issuer)) return undefined;
			} catch (error) {
				if (error instanceof OAuthFlowError) return undefined;
				throw error;
			}
		}
		return state;
	}

	tokens(): OAuthTokens | undefined {
		if (this.#withholdGrant || !this.grantMatchesSetting(this.#store.read())) return undefined;
		const grant = grantForFlow(this.#store.read(), this.#options);
		this.#presentedGrant = withPromotedRegistration(grant, this.#options);
		return storedAuthToTokens(grant);
	}

	// A step-up sign-in must reach the authorization endpoint: refreshing the stored grant keeps its old scope.
	async withoutStoredGrant<T>(run: () => Promise<T>): Promise<T> {
		this.#withholdGrant = true;
		try {
			return await run();
		} finally {
			this.#withholdGrant = false;
		}
	}

	async withFreshAuthorization<T>(exchange: () => Promise<T>): Promise<T> {
		const previous = this.#freshAuthorization;
		this.#freshAuthorization = true;
		try {
			return await exchange();
		} finally {
			this.#freshAuthorization = previous;
		}
	}

	async saveTokens(tokens: OAuthTokens): Promise<void> {
		const discovery = this.discoveryState();
		// SDK results carry the exchange's issuer. Never restamp a late response from a newer file snapshot.
		const issuer =
			tokens.issuer !== undefined
				? canonicalAuthorizationServerIssuer(tokens.issuer)
				: this.#freshAuthorization && discovery !== undefined
					? validatedAuthorizationServerIssuer(discovery, this.serverName)
					: storedGrantIssuer(this.#presentedGrant);
		// A flow's staged registration replaces the signed-in client in the same write as its tokens (senpi#6327).
		const fresh = this.#freshAuthorization;
		const response = {
			tokens: { ...tokens, issuer },
			// The flow's own resource first: a concurrent sign-in may have replaced the stored discovery since.
			resource:
				this.authorizationFlow()?.resource ??
				discovery?.resourceMetadata?.resource ??
				serverResource(this.serverUrl),
			fresh,
			presented: this.#presentedGrant,
			clientInfo: this.#selectedClient ?? this.#presentedGrant?.clientInfo,
		};
		this.#presentedGrant = await this.#store.update((current) => {
			const merged = mergeOAuthTokenResponse(current ?? {}, this.grantContext, response);
			// A new authorization granted what the step-up asked for.
			return fresh ? { ...merged, stepUpScope: undefined } : merged;
		});
		this.#logFingerprint("saveTokens", tokens.access_token);
	}

	// The verifier belongs to the flow that sent the authorize request (senpi#7827). Every connect that meets a
	// token-less 401 starts an authorization too, so a shared slot was overwritten under an in-flight sign-in; only a
	// flow that can redeem a code records its verifier, and it redeems with its own.
	// The authorization server this flow redirects to is recorded with its verifier, before the redirect (D-22): the
	// answer is validated against it and its code redeemed there, whatever the store's discovery says by then.
	async saveCodeVerifier(codeVerifier: string): Promise<void> {
		const discovery = this.discoveryState();
		if (discovery === undefined) {
			throw new OAuthFlowError(
				"needs_auth",
				`MCP server ${this.serverName} has no trusted authorization discovery for this sign-in; restart with /mcp auth-start ${this.serverName}.`,
				{ serverName: this.serverName },
			);
		}
		const metadata = discovery.authorizationServerMetadata;
		const flow: McpAuthorizationFlow = {
			issuer: validatedAuthorizationServerIssuer(discovery, this.serverName),
			authorizationServerUrl: String(discovery.authorizationServerUrl),
			authorizationServerMetadata: metadata,
			// The SDK keeps unknown metadata fields (loose schema) but does not type this RFC 9207 one.
			issParameterSupported:
				metadata !== undefined &&
				"authorization_response_iss_parameter_supported" in metadata &&
				metadata.authorization_response_iss_parameter_supported === true,
			resource: discovery.resourceMetadata?.resource ?? serverResource(this.serverUrl),
			clientId: this.clientInformation()?.client_id,
			redirectUri: this.#options.redirectUrl === undefined ? undefined : String(this.#options.redirectUrl),
		};
		this.#codeVerifier = codeVerifier;
		this.#flow = flow;
		if (this.#options.requireRegisteredRedirect !== true) return;
		await this.#store.update((current) => ({ ...(current ?? {}), codeVerifier, authorizationFlow: flow }));
	}

	authorizationFlow(): McpAuthorizationFlow | undefined {
		return this.#flow ?? this.#store.read()?.authorizationFlow;
	}

	codeVerifier(): string {
		const verifier = this.#codeVerifier ?? this.#store.read()?.codeVerifier;
		if (verifier === undefined || verifier.length === 0) {
			throw new OAuthFlowError("no_verifier", `Missing PKCE code verifier for MCP server ${this.serverName}`, {
				serverName: this.serverName,
			});
		}
		return verifier;
	}

	async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
		this.#lastAuthorizationUrl = authorizationUrl;
		await this.#options.onRedirect?.(authorizationUrl);
	}

	// RFC 8707 with metadata: no hook, so the SDK checks the metadata's resource against the server URL and sends it
	// verbatim (D-01, D-04). Without metadata the SDK would send no resource at all, which the MCP spec requires.
	get validateResourceURL(): ((serverUrl: string | URL) => Promise<URL | undefined>) | undefined {
		if (this.#store.read()?.discoveryState?.resourceMetadata !== undefined) return undefined;
		return (serverUrl) => Promise.resolve(new URL(serverResource(String(serverUrl))));
	}

	async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): Promise<void> {
		if (scope === "all" || scope === "verifier") {
			this.#codeVerifier = undefined;
			this.#flow = undefined;
		}
		if (
			(scope === "all" || scope === "client" || scope === "tokens") &&
			usesStagedRegistration(this.#store.read(), this.#options)
		) {
			await this.#store.update((current) => withoutStagedFlowCredentials(current, scope));
			return;
		}
		if (scope === "all") {
			await this.#store.clear();
			return;
		}
		await this.#store.update((current) => {
			if (current === undefined) return current;
			if (scope === "tokens") return withoutGrantTokens(current);
			const next: McpStoredAuth = { ...current };
			if (scope === "client") {
				return {
					...next,
					scope: undefined,
					refreshScope: undefined,
					authorization: undefined,
					clientInfo: undefined,
				};
			}
			if (scope === "verifier") {
				next.codeVerifier = undefined;
				next.authorizationFlow = undefined;
			}
			if (scope === "discovery") next.discoveryState = undefined;
			return next;
		});
	}

	get serverName(): string {
		return this.#options.serverName;
	}
	get serverUrl(): string {
		return this.#options.serverUrl;
	}
	get store(): McpTokenStore {
		return this.#options.store;
	}
	get scopes(): string[] | undefined {
		return this.#options.scopes;
	}
	get clientCredentials(): boolean {
		return this.#options.clientCredentials === true;
	}
	get grantContext(): McpGrantContext {
		return {
			serverName: this.serverName,
			serverUrl: this.serverUrl,
			agentDir: this.store.agentDir,
			clientId: this.#options.clientId,
			clientMetadataUrl: this.#options.clientMetadataUrl,
		};
	}

	get #store(): McpTokenStore {
		return this.#options.store;
	}

	#logFingerprint(event: string, secret: string): void {
		this.#options.logger?.info(`oauth ${event}`, { token_fp: fingerprintSecret(secret) });
	}
}
