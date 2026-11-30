import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { fetchWithinOrigin } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { respondToAuthChallenge } from "../auth/challenge.ts";
import { retryingMcpFetch } from "../http-retry.ts";
import { clientCredentialsGrant } from "../auth/oauth.ts";
import { refreshManagerFor } from "../auth/oauth-refresh.ts";
import type { McpHttpTransportSpec } from "../transport-sdk.ts";
import { McpMrtrError } from "./errors.ts";
import { modernDispatchGuard, type ModernDispatchGuard } from "./request.ts";
import { clearMcpParameterHeaders } from "./parameter-headers.ts";

export const modernCredentialSnapshot = (tokens: OAuthTokens | undefined): string | undefined =>
	tokens === undefined ? undefined : JSON.stringify([tokens.access_token, tokens.refresh_token]);

interface ModernRequestShape {
	readonly operation: string;
	/** False once the operation carries continuation state: its answers are bound to the credential that sent them. */
	readonly replayable: boolean;
}

function requestShape(body: RequestInit["body"]): ModernRequestShape {
	if (typeof body !== "string") return { operation: "unknown", replayable: true };
	const parsed: unknown = JSON.parse(body);
	if (typeof parsed !== "object" || parsed === null) return { operation: "unknown", replayable: true };
	const { method, params } = parsed as { method?: unknown; params?: Record<string, unknown> };
	const name = params?.name ?? params?.uri ?? "";
	return {
		operation: `${String(method)} ${String(name)}`,
		replayable: params?.requestState === undefined && params?.inputResponses === undefined,
	};
}

/**
 * The existing OAuth provider owns credentials; the SDK owns origin-safe redirects. A 401 or 403 is answered only by
 * `respondToAuthChallenge` (locked refresh, step-up), in the era probe and the working transport alike.
 */
export function modernHttpFetch(spec: McpHttpTransportSpec, signal: AbortSignal): FetchLike {
	const fetch = fetchWithinOrigin();
	// Transient failures before the server ran the request are resent here; a 401/403 is never retried, so the
	// challenge path below still sees it.
	const request = retryingMcpFetch(fetch);
	return async (url, init) => {
		const requestSignal = init?.signal ? AbortSignal.any([signal, init.signal]) : signal;
		const guard = (init as RequestInit & { [modernDispatchGuard]?: ModernDispatchGuard })?.[modernDispatchGuard];
		const send = (refreshed?: { readonly from: string | undefined; readonly to: string | undefined }) => {
			const headers = new Headers();
			const tokens = spec.authProvider?.tokens();
			guard?.(modernCredentialSnapshot(tokens), refreshed);
			if (tokens) headers.set("Authorization", `Bearer ${tokens.access_token}`);
			new Headers(spec.requestInit?.headers).forEach((value, key) => {
				headers.set(key, value);
			});
			for (const key of ["Mcp-Session-Id", "Mcp-Name", "Mcp-Method", "MCP-Protocol-Version"]) headers.delete(key);
			clearMcpParameterHeaders(headers);
			new Headers(init?.headers).forEach((value, key) => {
				headers.set(key, value);
			});
			headers.delete("Mcp-Session-Id");
			return { tokens, response: request(url, { ...spec.requestInit, ...init, headers, signal: requestSignal }) };
		};
		const first = send();
		const response = await first.response;
		const provider = spec.authProvider;
		if (provider === undefined || (response.status !== 401 && response.status !== 403)) return response;
		const shape = requestShape(init?.body);
		const outcome = await respondToAuthChallenge({
			provider,
			refresh: refreshManagerFor(provider),
			response,
			replayable: shape.replayable,
			operation: shape.operation,
			rejectedAccessToken: first.tokens?.access_token,
			// A client_credentials server re-runs its grant with the step-up scope instead of asking for a sign-in (D-06).
			regrant: provider.clientCredentials ? () => clientCredentialsGrant(provider) : undefined,
		});
		if (outcome === "not-auth") return response;
		await response.body?.cancel();
		// The refresh ran under the lock; a continuation bound to the old credential is never resent.
		if (outcome === "refreshed") throw new McpMrtrError("MCP_MRTR_CONTEXT_CHANGED");
		const retried = send({
			from: modernCredentialSnapshot(first.tokens),
			to: modernCredentialSnapshot(provider.tokens()),
		});
		const resent = await retried.response;
		if (resent.status !== 401) return resent;
		await respondToAuthChallenge({
			provider,
			refresh: refreshManagerFor(provider),
			response: resent,
			replayable: false,
			retried: true,
			operation: shape.operation,
			rejectedAccessToken: retried.tokens?.access_token,
		});
		return resent;
	};
}
