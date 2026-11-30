import type { OAuthProtectedResourceMetadata } from "@modelcontextprotocol/sdk/shared/auth.js";
import { loadMcpSdkResourceDiscovery } from "../sdk.lazy.ts";
import { OAuthFlowError } from "./oauth-errors.ts";

/** The server URL without its fragment (RFC 8707 section 2): the resource when no metadata names one. */
export function serverResource(serverUrl: string): string {
	const url = new URL(serverUrl);
	url.hash = "";
	return url.href;
}

/**
 * The RFC 8707 resource indicator for one MCP server, sent byte for byte on every authorization, code exchange and
 * refresh. Metadata naming another origin, or a path that is not a prefix of the server's, is refused (RFC 9728
 * section 3.3): a token for that audience would be sent to this server.
 */
export async function selectMcpResource(
	serverUrl: string,
	resourceMetadata: OAuthProtectedResourceMetadata | undefined,
	serverName: string,
): Promise<string> {
	if (resourceMetadata === undefined) return serverResource(serverUrl);
	const { checkResourceAllowed } = await loadMcpSdkResourceDiscovery();
	if (!checkResourceAllowed({ requestedResource: serverUrl, configuredResource: resourceMetadata.resource })) {
		throw new OAuthFlowError(
			"resource_mismatch",
			`MCP server ${serverName} (${serverUrl}) publishes protected resource metadata for ${resourceMetadata.resource}; refusing to request a token for another resource.`,
			{ serverName },
		);
	}
	return resourceMetadata.resource;
}
