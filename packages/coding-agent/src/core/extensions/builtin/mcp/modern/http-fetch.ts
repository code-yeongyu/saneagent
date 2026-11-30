import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { fetchWithinOrigin } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { retryingMcpFetch } from "../http-retry.ts";
import { loadMcpSdkAuth } from "../sdk.lazy.ts";
import type { McpHttpTransportSpec } from "../transport-sdk.ts";
import { modernDispatchGuard } from "./request.ts";
import { clearMcpParameterHeaders } from "./parameter-headers.ts";

export const modernCredentialSnapshot = (tokens: OAuthTokens | undefined): string | undefined =>
	tokens === undefined ? undefined : JSON.stringify([tokens.access_token, tokens.refresh_token]);

/** The existing OAuth provider owns credentials; the SDK owns authorization and origin-safe redirects. */
export function modernHttpFetch(spec: McpHttpTransportSpec, signal: AbortSignal, authorizeResend = true): FetchLike {
	const fetch = fetchWithinOrigin();
	return async (url, init) => {
		const requestSignal = init?.signal ? AbortSignal.any([signal, init.signal]) : signal;
		// Each attempt re-reads the credential, so a request the retry policy resends is authorized afresh.
		const send = retryingMcpFetch((target, attempt) => {
			const headers = new Headers();
			const tokens = spec.authProvider?.tokens();
			const guard = (init as RequestInit & { [modernDispatchGuard]?: (credential?: string) => void })?.[
				modernDispatchGuard
			];
			guard?.(modernCredentialSnapshot(tokens));
			if (tokens) headers.set("Authorization", `Bearer ${tokens.access_token}`);
			new Headers(spec.requestInit?.headers).forEach((value, key) => {
				headers.set(key, value);
			});
			for (const key of ["Mcp-Session-Id", "Mcp-Name", "Mcp-Method", "MCP-Protocol-Version"]) headers.delete(key);
			clearMcpParameterHeaders(headers);
			new Headers(attempt?.headers).forEach((value, key) => {
				headers.set(key, value);
			});
			headers.delete("Mcp-Session-Id");
			return fetch(target, {
				...spec.requestInit,
				...attempt,
				headers,
				signal: requestSignal,
			});
		});
		const request = { ...init, signal: requestSignal };
		let response = await send(url, request);
		if (authorizeResend && spec.authProvider && (response.status === 401 || response.status === 403)) {
			const { auth, extractWWWAuthenticateParams, UnauthorizedError } = await loadMcpSdkAuth();
			const { resourceMetadataUrl, scope, error } = extractWWWAuthenticateParams(response);
			if (response.status === 401 || error === "insufficient_scope") {
				await response.body?.cancel();
				const result = await auth(spec.authProvider, {
					serverUrl: spec.url,
					resourceMetadataUrl,
					scope,
					fetchFn: (target, request) =>
						fetch(target, {
							...request,
							signal: request?.signal ? AbortSignal.any([requestSignal, request.signal]) : requestSignal,
						}),
				});
				if (result !== "AUTHORIZED") throw new UnauthorizedError();
				response = await send(url, request);
				if (response.status === 401) {
					await response.body?.cancel();
					throw new UnauthorizedError("Server returned 401 after successful authentication");
				}
			}
		}
		return response;
	};
}
