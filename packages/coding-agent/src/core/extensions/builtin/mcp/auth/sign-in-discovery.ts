import type { OAuthServerInfo } from "@modelcontextprotocol/sdk/client/auth.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { loadMcpSdkResourceDiscovery, loadMcpSdkTypes } from "../sdk.lazy.ts";
import { type McpAuthChallenge, parseMcpAuthChallenge } from "./challenge.ts";
import {
	discoverMcpAuthorization,
	type McpAuthorizationDiscovery,
	type McpAuthorizationInfo,
	toDiscoveryState,
} from "./discovery.ts";
import { OAuthFlowError } from "./oauth-errors.ts";
import { oauthFetch } from "./oauth-fetch.ts";
import type { McpOAuthProvider } from "./oauth-provider.ts";
import { selectMcpResource } from "./resource.ts";

export interface SignInDiscoveryOptions {
	readonly fetchFn?: FetchLike;
	readonly discover?: (serverUrl: string) => Promise<OAuthServerInfo>;
	/** Interactive sign-in only: send one unauthenticated request to learn the server's challenge. */
	readonly probe?: boolean;
}

export interface SignInDiscovery {
	readonly info: McpAuthorizationInfo;
	readonly challenge: McpAuthChallenge | undefined;
}

const PROBE_TIMEOUT_MS = 15_000;

/**
 * Discovery for a sign-in (MCP spec 2026-07-28 authorization server discovery): the metadata URL comes from the
 * challenge recorded on the connect path, else the one an earlier discovery used, else one unauthenticated probe;
 * well-known URLs are the fallback. The selected resource is checked before anything is stored (D-01).
 */
export async function discoverForSignIn(
	provider: McpOAuthProvider,
	options: SignInDiscoveryOptions,
): Promise<SignInDiscovery> {
	let challenge = provider.lastChallenge();
	const cached = provider.discoveryState();
	if (cached !== undefined && challenge?.resourceMetadataUrl === undefined) {
		await selectMcpResource(provider.serverUrl, cached.resourceMetadata, provider.serverName);
		return { info: cached, challenge };
	}
	let metadataUrl = challenge?.resourceMetadataUrl ?? provider.store.read()?.discoveryState?.resourceMetadataUrl;
	let probed = false;
	// A configured authorization server metadata document (D-13) replaces every lookup, so nothing is probed.
	if (metadataUrl === undefined && options.probe === true && provider.authServerMetadataUrl === undefined) {
		challenge = await probeChallenge(provider, options.fetchFn);
		probed = true;
		metadataUrl = challenge?.resourceMetadataUrl;
	}
	let result = await lookup(provider, options, metadataUrl);
	if (result.kind === "absent" && metadataUrl !== undefined && !probed && options.probe === true) {
		// An old challenge URL that answers 404 is discarded; the server is asked once for its current one.
		provider.challenges.forget();
		challenge = await probeChallenge(provider, options.fetchFn);
		const fresh = challenge?.resourceMetadataUrl;
		if (fresh !== undefined && fresh !== metadataUrl) result = await lookup(provider, options, fresh);
	}
	await selectMcpResource(provider.serverUrl, result.info.resourceMetadata, provider.serverName);
	await provider.saveDiscoveryState(toDiscoveryState(result.info));
	return { info: result.info, challenge };
}

async function lookup(
	provider: McpOAuthProvider,
	options: SignInDiscoveryOptions,
	resourceMetadataUrl: string | undefined,
): Promise<McpAuthorizationDiscovery> {
	if (options.discover !== undefined) return { kind: "found", info: await options.discover(provider.serverUrl) };
	return discoverMcpAuthorization(provider.serverUrl, {
		resourceMetadataUrl,
		authServerMetadataUrl: provider.authServerMetadataUrl,
		fetchFn: oauthFetch(options.fetchFn),
	});
}

// The request an authorization gate answers before reading it: no Authorization header, same-origin redirects only.
async function probeChallenge(
	provider: McpOAuthProvider,
	fetchFn: FetchLike | undefined,
): Promise<McpAuthChallenge | undefined> {
	const [{ fetchWithinOrigin }, { LATEST_PROTOCOL_VERSION }] = await Promise.all([
		loadMcpSdkResourceDiscovery(),
		loadMcpSdkTypes(),
	]);
	let response: Response;
	try {
		response = await fetchWithinOrigin(fetchFn)(provider.serverUrl, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				"MCP-Protocol-Version": LATEST_PROTOCOL_VERSION,
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: "senpi-auth-probe", method: "server/discover", params: {} }),
			signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
		});
	} catch (error) {
		throw new OAuthFlowError(
			"transient",
			`MCP server ${provider.serverName} could not be reached to read its authorization challenge.`,
			{ cause: error, retriable: true, serverName: provider.serverName },
		);
	}
	await response.body?.cancel();
	if (response.status !== 401) return undefined;
	const challenge = await parseMcpAuthChallenge(response);
	if (challenge !== undefined) provider.recordChallenge(challenge);
	return challenge;
}
