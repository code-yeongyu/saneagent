/**
 * In-process MCP protected resource plus its authorization server on another origin, answered through an injected
 * fetch so OAuth discovery, challenges and token requests are observable and faults are injected per request: no
 * sockets, no timers. The MCP endpoint challenges like an RFC 9728 / RFC 6750 resource server: 401 with
 * `resource_metadata` (and `scope`) without a token, 403 `insufficient_scope` when the token lacks a required scope.
 */
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";

export const MCP_URL = "https://mcp.example.com/mcp";
export const AS_ISSUER = "https://as.example.com";
/** A second authorization server with its own metadata, for a resource server that moved. */
export const NEW_AS_ISSUER = "https://new-as.example";
/** Where a challenge-only server publishes its protected resource metadata (no well-known document). */
export const CHALLENGE_PRM_URL = "https://mcp.example.com/meta/protected-resource";
const WELL_KNOWN_PRM_URL = "https://mcp.example.com/.well-known/oauth-protected-resource/mcp";

export interface ProtectedResourceState {
	/** The `resource` the protected resource metadata names. */
	prmResource: string;
	/** `challenge-only`: both well-known PRM URLs answer 404; only the challenge names the metadata URL. */
	prmLocation: "well-known" | "challenge-only";
	/** The authorization server the protected resource metadata names. */
	prmIssuer: string;
	/** Injected failure of every protected resource metadata request. */
	prmFault: "network" | 503 | undefined;
	scopesSupported: string[] | undefined;
	/** `scope` of the 401 challenge. */
	challengeScope: string | undefined;
	/** Scope `tools/call` requires; a token without it is answered 403 insufficient_scope. */
	requiredScope: string | undefined;
	/** Scope the authorization server grants on code exchange and refresh. */
	grantedScope: string;
}

export interface RecordedRequest {
	method: string;
	url: URL;
	form: URLSearchParams;
}

export interface ProtectedResource {
	state: ProtectedResourceState;
	requests: RecordedRequest[];
	fetchFn: FetchLike;
	tokenRequests(grantType: string): URLSearchParams[];
}

const asMetadata = (issuer: string) => ({
	issuer,
	authorization_endpoint: `${issuer}/authorize`,
	token_endpoint: `${issuer}/token`,
	registration_endpoint: `${issuer}/register`,
	response_types_supported: ["code"],
	code_challenge_methods_supported: ["S256"],
});

function bodyText(body: RequestInit["body"]): string {
	if (typeof body === "string") return body;
	if (body instanceof URLSearchParams) return body.toString();
	return "";
}

export function protectedResource(overrides: Partial<ProtectedResourceState> = {}): ProtectedResource {
	const state: ProtectedResourceState = {
		prmResource: MCP_URL,
		prmLocation: "well-known",
		prmIssuer: AS_ISSUER,
		prmFault: undefined,
		scopesSupported: undefined,
		challengeScope: undefined,
		requiredScope: undefined,
		grantedScope: "read",
		...overrides,
	};
	const requests: RecordedRequest[] = [];
	const tokenScopes = new Map<string, string>();
	let issued = 0;

	const metadataUrl = (): string => (state.prmLocation === "challenge-only" ? CHALLENGE_PRM_URL : WELL_KNOWN_PRM_URL);
	const prm = (): Response => {
		if (state.prmFault === "network") throw new TypeError("fetch failed");
		if (state.prmFault === 503) return new Response("unavailable", { status: 503 });
		return Response.json({
			resource: state.prmResource,
			authorization_servers: [state.prmIssuer],
			...(state.scopesSupported === undefined ? {} : { scopes_supported: state.scopesSupported }),
		});
	};
	const issue = (): Response => {
		issued++;
		const accessToken = `AT_${issued}`;
		tokenScopes.set(accessToken, state.grantedScope);
		return Response.json({
			access_token: accessToken,
			refresh_token: `RT_${issued}`,
			token_type: "Bearer",
			expires_in: 3600,
			scope: state.grantedScope,
		});
	};
	const mcp = (init: RequestInit | undefined): Response => {
		const token = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "");
		const granted = token === undefined ? undefined : tokenScopes.get(token);
		if (granted === undefined) {
			const scope = state.challengeScope === undefined ? "" : `, scope="${state.challengeScope}"`;
			return new Response(null, {
				status: 401,
				headers: { "WWW-Authenticate": `Bearer resource_metadata="${metadataUrl()}"${scope}` },
			});
		}
		const message = JSON.parse(bodyText(init?.body)) as { id?: number; method: string };
		if (message.id === undefined) return new Response(null, { status: 202 });
		if (message.method === "tools/call" && state.requiredScope !== undefined) {
			if (!granted.split(" ").includes(state.requiredScope)) {
				const challenge = `Bearer error="insufficient_scope", scope="${state.requiredScope}", resource_metadata="${metadataUrl()}"`;
				return new Response(null, { status: 403, headers: { "WWW-Authenticate": challenge } });
			}
		}
		return Response.json({ jsonrpc: "2.0", id: message.id, result: { content: [] } });
	};

	const fetchFn: FetchLike = async (input, init) => {
		const url = new URL(String(input));
		requests.push({ method: init?.method ?? "GET", url, form: new URLSearchParams(bodyText(init?.body)) });
		if (url.href === CHALLENGE_PRM_URL) return prm();
		if (url.origin === new URL(MCP_URL).origin) {
			if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
				return state.prmLocation === "challenge-only" ? new Response(null, { status: 404 }) : prm();
			}
			if (url.href === MCP_URL && init?.method === "POST") return mcp(init);
			return new Response(null, { status: 404 });
		}
		if (url.origin === AS_ISSUER || url.origin === NEW_AS_ISSUER) {
			if (url.pathname.startsWith("/.well-known/")) return Response.json(asMetadata(url.origin));
			if (url.pathname === "/token") return issue();
			if (url.pathname === "/register") return Response.json({ client_id: "registered", redirect_uris: [] });
		}
		return new Response(null, { status: 404 });
	};

	return {
		state,
		requests,
		fetchFn,
		tokenRequests: (grantType) =>
			requests
				.filter((entry) => entry.url.href === `${AS_ISSUER}/token` && entry.form.get("grant_type") === grantType)
				.map((entry) => entry.form),
	};
}
