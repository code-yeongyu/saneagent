import type { OAuthDiscoveryState, OAuthServerInfo } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthProtectedResourceMetadata } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { loadMcpSdkAuth, loadMcpSdkResourceDiscovery, loadMcpSdkTypes } from "../sdk.lazy.ts";
import { isLoopbackHost } from "./auth-start-listener.ts";
import { OAuthFlowError } from "./oauth-errors.ts";

export interface McpAuthorizationInfo extends OAuthServerInfo {
	/** The protected resource metadata URL that answered; absent when no document was found. */
	readonly resourceMetadataUrl?: string;
}

/**
 * `found`: a protected resource metadata document was fetched and parsed. `absent`: every candidate URL answered
 * 404 (or another refusal below 500), and the authorization server is the MCP server's origin (legacy fallback).
 */
export type McpAuthorizationDiscovery =
	| { readonly kind: "found"; readonly info: McpAuthorizationInfo }
	| { readonly kind: "absent"; readonly info: McpAuthorizationInfo }
	/** `oauth.authServerMetadataUrl` named the authorization server metadata; no lookup ran (audit D-13). */
	| { readonly kind: "configured"; readonly info: McpAuthorizationInfo };

export interface DiscoverMcpAuthorizationOptions {
	/** `resource_metadata` of the server's 401 challenge, or the URL an earlier discovery used. */
	readonly resourceMetadataUrl?: string;
	/** `oauth.authServerMetadataUrl`: the authorization server metadata document, trusted as configured. */
	readonly authServerMetadataUrl?: string;
	readonly fetchFn?: FetchLike;
}

/** The stored discovery record for `info`, keeping the metadata URL that answered. */
export function toDiscoveryState(info: McpAuthorizationInfo): OAuthDiscoveryState {
	return {
		authorizationServerUrl: info.authorizationServerUrl,
		authorizationServerMetadata: info.authorizationServerMetadata,
		resourceMetadata: info.resourceMetadata,
		...(info.resourceMetadataUrl === undefined ? {} : { resourceMetadataUrl: info.resourceMetadataUrl }),
	};
}

const TRANSIENT_STATUS = (status: number): boolean => status === 408 || status === 429 || status >= 500;

/**
 * The one discovery path for sign-in and refresh (RFC 9728 section 3, MCP authorization server discovery). Unlike
 * SDK 1.32.1 `discoverOAuthServerInfo`, a metadata URL that cannot be reached is a transient failure, never
 * "the server publishes no metadata".
 */
export async function discoverMcpAuthorization(
	serverUrl: string,
	options: DiscoverMcpAuthorizationOptions = {},
): Promise<McpAuthorizationDiscovery> {
	if (options.authServerMetadataUrl !== undefined) {
		return {
			kind: "configured",
			info: await configuredAuthorizationServer(serverUrl, options.authServerMetadataUrl, options),
		};
	}
	const found = await fetchProtectedResourceMetadata(serverUrl, options);
	const authorizationServerUrl = found?.metadata.authorization_servers?.[0] ?? new URL("/", serverUrl).href;
	const { discoverAuthorizationServerMetadata } = await loadMcpSdkAuth();
	const authorizationServerMetadata = await discoverAuthorizationServerMetadata(authorizationServerUrl, {
		fetchFn: options.fetchFn,
	});
	const info: McpAuthorizationInfo = {
		authorizationServerUrl,
		authorizationServerMetadata,
		resourceMetadata: found?.metadata,
		...(found === undefined ? {} : { resourceMetadataUrl: found.url }),
	};
	return found === undefined ? { kind: "absent", info } : { kind: "found", info };
}

// Lookup order (MCP spec MUST): the challenge's URL, then the path-inserted well-known URL, then the root one.
// The path-inserted URL keeps the server URL's query, as the SDK's discovery does: the document it answers names
// that exact resource.
function candidateUrls(serverUrl: string, resourceMetadataUrl: string | undefined): string[] {
	const server = new URL(serverUrl);
	const pathInserted = new URL(`/.well-known/oauth-protected-resource${server.pathname.replace(/\/$/, "")}`, server);
	pathInserted.search = server.search;
	const wellKnown = [pathInserted.href, new URL("/.well-known/oauth-protected-resource", server).href];
	return [...new Set([...(resourceMetadataUrl === undefined ? [] : [resourceMetadataUrl]), ...wellKnown])];
}

async function fetchProtectedResourceMetadata(
	serverUrl: string,
	options: DiscoverMcpAuthorizationOptions,
): Promise<{ url: string; metadata: OAuthProtectedResourceMetadata } | undefined> {
	const [{ OAuthProtectedResourceMetadataSchema, fetchWithinOrigin }, { LATEST_PROTOCOL_VERSION }] = await Promise.all(
		[loadMcpSdkResourceDiscovery(), loadMcpSdkTypes()],
	);
	const fetch = fetchWithinOrigin(options.fetchFn);
	for (const url of candidateUrls(serverUrl, options.resourceMetadataUrl)) {
		let response: Response;
		try {
			response = await fetch(url, { headers: { "MCP-Protocol-Version": LATEST_PROTOCOL_VERSION } });
		} catch (error) {
			throw unreachable(url, String(error), error);
		}
		if (TRANSIENT_STATUS(response.status)) {
			await response.body?.cancel();
			throw unreachable(url, `HTTP ${response.status}`);
		}
		if (!response.ok) {
			await response.body?.cancel();
			continue;
		}
		const parsed = OAuthProtectedResourceMetadataSchema.safeParse(await response.json().catch(() => undefined));
		if (!parsed.success) {
			throw new OAuthFlowError("needs_auth", `MCP protected resource metadata at ${url} is not a valid document.`);
		}
		return { url, metadata: parsed.data };
	}
	return undefined;
}

function unreachable(url: string, reason: string, cause?: unknown): OAuthFlowError {
	return new OAuthFlowError("transient", `MCP protected resource metadata at ${url} could not be read (${reason}).`, {
		cause,
		retriable: true,
	});
}

/**
 * https, or http on a loopback host: the document is trusted as configured, so it must not travel in the clear.
 * The config loader uses the same check to mark an entry invalid before any flow starts.
 */
export function trustedMetadataUrl(value: string): boolean {
	const url = URL.canParse(value) ? new URL(value) : undefined;
	return (
		url !== undefined && (url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHost(url.hostname)))
	);
}

// The configured document replaces protected-resource and well-known discovery. Its issuer becomes the grant's
// issuer, so it is held to the same transport rule as the document's own URL.
async function configuredAuthorizationServer(
	serverUrl: string,
	metadataUrl: string,
	options: DiscoverMcpAuthorizationOptions,
): Promise<McpAuthorizationInfo> {
	if (!trustedMetadataUrl(metadataUrl)) {
		throw new OAuthFlowError(
			"needs_auth",
			`oauth.authServerMetadataUrl must be https, or http on a loopback host: ${metadataUrl}`,
		);
	}
	const { OAuthMetadataSchema } = await loadMcpSdkResourceDiscovery();
	let response: Response;
	try {
		response = await (options.fetchFn ?? fetch)(metadataUrl);
	} catch (error) {
		throw configuredUnreachable(metadataUrl, String(error), error);
	}
	if (TRANSIENT_STATUS(response.status)) {
		await response.body?.cancel();
		throw configuredUnreachable(metadataUrl, `HTTP ${response.status}`);
	}
	const parsed = response.ok ? OAuthMetadataSchema.safeParse(await response.json().catch(() => undefined)) : undefined;
	if (parsed === undefined || !parsed.success || !trustedMetadataUrl(parsed.data.issuer)) {
		await response.body?.cancel().catch(() => undefined);
		throw new OAuthFlowError(
			"needs_auth",
			`oauth.authServerMetadataUrl ${metadataUrl} is not a valid authorization server metadata document with an https (or loopback) issuer.`,
		);
	}
	// D-13: the resource is the server URL without its fragment, recorded as the protected resource the configured
	// server names, so no protected-resource lookup runs later (the SDK fetches one whenever none is recorded).
	const resource = new URL(serverUrl);
	resource.hash = "";
	return {
		authorizationServerUrl: parsed.data.issuer,
		authorizationServerMetadata: parsed.data,
		resourceMetadata: { resource: resource.href, authorization_servers: [parsed.data.issuer] },
	};
}

function configuredUnreachable(url: string, reason: string, cause?: unknown): OAuthFlowError {
	return new OAuthFlowError("transient", `Authorization server metadata at ${url} could not be read (${reason}).`, {
		cause,
		retriable: true,
	});
}
