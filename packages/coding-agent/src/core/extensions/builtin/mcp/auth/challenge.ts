import { fingerprintSecret } from "../log.ts";
import { loadMcpSdkAuth } from "../sdk.lazy.ts";
import { OAuthFlowError } from "./oauth-errors.ts";
import type { McpRefreshManager } from "./oauth-refresh.ts";
import { scopeUnion } from "./scope.ts";
import type { McpTokenStore } from "./token-store.ts";

/** A Bearer challenge (RFC 6750 section 3, RFC 9728 section 5.1) from a 401 or 403 answer. */
export interface McpAuthChallenge {
	readonly status: 401 | 403;
	readonly resourceMetadataUrl?: string;
	readonly scope?: string;
	readonly error?: string;
}

/** What the caller does with the request that met the challenge. */
export type McpAuthChallengeOutcome = "retry" | "refreshed" | "not-auth";

const STEP_UP_WINDOW_MS = 10 * 60 * 1000;

// Async because the SDK parser sits behind the lazy boundary (senpi#1781); every caller holds a response already.
export async function parseMcpAuthChallenge(response: Response): Promise<McpAuthChallenge | undefined> {
	const status = response.status;
	if (status !== 401 && status !== 403) return undefined;
	const header = response.headers.get("www-authenticate");
	if (header === null || !/^bearer(?:\s|$)/i.test(header.trim())) return undefined;
	const { extractWWWAuthenticateParams } = await loadMcpSdkAuth();
	const { resourceMetadataUrl, scope, error } = extractWWWAuthenticateParams(response);
	return {
		status,
		...(resourceMetadataUrl === undefined ? {} : { resourceMetadataUrl: resourceMetadataUrl.href }),
		...(scope === undefined ? {} : { scope }),
		...(error === undefined ? {} : { error }),
	};
}

/**
 * The last challenge one MCP server sent, plus the step-up scopes it asked for. The challenge lives in memory; the
 * step-up scopes are persisted so a later `/mcp auth` (another process included) requests them.
 */
export class McpChallengeLedger {
	readonly #store: McpTokenStore;
	#last: McpAuthChallenge | undefined;
	readonly #stepUpOffers = new Map<string, number>();

	constructor(store: McpTokenStore) {
		this.#store = store;
	}

	record(challenge: McpAuthChallenge): void {
		this.#last = challenge;
	}

	last(): McpAuthChallenge | undefined {
		return this.#last;
	}

	forget(): void {
		this.#last = undefined;
	}

	stepUpScope(): string | undefined {
		return this.#store.read()?.stepUpScope;
	}

	async addStepUpScope(scope: string): Promise<void> {
		await this.#store.update((current) => ({
			...(current ?? {}),
			stepUpScope: scopeUnion(current?.stepUpScope, scope),
		}));
	}

	// Spec retry limit: one step-up offer per operation per window; a repeat inside it is not offered again.
	offerStepUp(operation: string): boolean {
		const now = Date.now();
		const offered = this.#stepUpOffers.get(operation);
		if (offered !== undefined && now - offered < STEP_UP_WINDOW_MS) return false;
		this.#stepUpOffers.set(operation, now);
		return true;
	}
}

export interface McpAuthChallengeContext {
	readonly serverName: string;
	readonly store: McpTokenStore;
	readonly challenges: McpChallengeLedger;
}

export interface RespondToAuthChallengeOptions {
	readonly provider: McpAuthChallengeContext;
	readonly refresh: McpRefreshManager;
	readonly response: Response;
	/** `false` once the operation cannot be resent (a modern operation past an `input_required` answer). */
	readonly replayable: boolean;
	/** This request is already the resend after a successful refresh. */
	readonly retried?: boolean;
	/** `(method, name)` of the operation, the key of the step-up retry limit. */
	readonly operation: string;
	/** The access token the refused request carried; the refresh is skipped when another holder already replaced it. */
	readonly rejectedAccessToken?: string;
}

/** The one place that decides what a 401 or 403 answer means for an OAuth server. */
export async function respondToAuthChallenge(options: RespondToAuthChallengeOptions): Promise<McpAuthChallengeOutcome> {
	const { provider, response } = options;
	const challenge = await parseMcpAuthChallenge(response);
	if (response.status === 403) {
		if (challenge?.error !== "insufficient_scope") return "not-auth";
		provider.challenges.record(challenge);
		return stepUp(provider, challenge, options.operation);
	}
	if (response.status !== 401) return "not-auth";
	if (challenge !== undefined) provider.challenges.record(challenge);
	const stored = await provider.store.readAsync();
	if (options.retried === true || stored?.refreshToken === undefined) throw needsSignIn(provider.serverName);
	const rejected = options.rejectedAccessToken ?? stored.accessToken;
	const tokens = await options.refresh.refresh(
		rejected === undefined ? {} : { rejectedTokenFingerprint: fingerprintSecret(rejected) },
	);
	if (tokens.access_token === rejected) throw needsSignIn(provider.serverName);
	return options.replayable ? "retry" : "refreshed";
}

async function stepUp(
	provider: McpAuthChallengeContext,
	challenge: McpAuthChallenge,
	operation: string,
): Promise<never> {
	const serverName = provider.serverName;
	const scope = challenge.scope ?? "";
	if (!provider.challenges.offerStepUp(operation)) {
		throw new OAuthFlowError(
			"step_up_exhausted",
			`MCP server ${serverName} refused ${operation} for scope (${scope || "unnamed"}) again after a step-up was offered.`,
			{ serverName },
		);
	}
	if (scope.length > 0) await provider.challenges.addStepUpScope(scope);
	throw new OAuthFlowError(
		"insufficient_scope",
		`MCP server ${serverName} needs additional scope (${scope || "unnamed"}); run /mcp auth ${serverName} to grant it.`,
		{ serverName },
	);
}

function needsSignIn(serverName: string): OAuthFlowError {
	return new OAuthFlowError(
		"needs_auth",
		`MCP server ${serverName} needs authentication; run /mcp auth ${serverName}.`,
		{
			serverName,
		},
	);
}
