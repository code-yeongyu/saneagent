import type { McpOAuthConfig } from "../config-schema.ts";
import type { CallbackChannel } from "./callback.ts";
import { OAuthFlowError } from "./oauth-errors.ts";
import type { McpOAuthProvider } from "./oauth-provider.ts";

// The listener of each pending `/mcp auth-start`: it completes the flow unless `/mcp auth-complete` does first.
const pendingListeners = new WeakMap<McpOAuthProvider, CallbackChannel>();
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export interface ListenerOptions {
	port?: number;
	host?: string;
	path?: string;
}

// `oauth.callbackUrl` (host, path, optional port) or `oauth.callbackPort`. A client metadata document fixes the
// redirect URIs instead (senpi#7827: the paste flow once ignored the port and always sent port 0).
export function listenerOptions(
	serverName: string,
	oauth: Pick<McpOAuthConfig, "callbackUrl" | "callbackPort" | "clientMetadataUrl"> | undefined,
): ListenerOptions {
	const configured = oauth?.callbackUrl === undefined ? undefined : loopbackCallback(serverName, oauth.callbackUrl);
	if (oauth?.clientMetadataUrl !== undefined) return {};
	return { port: configured?.port ?? oauth?.callbackPort, host: configured?.host, path: configured?.path };
}

/** The loopback host names senpi accepts for local http endpoints (RFC 8252 7.3). */
export function isLoopbackHost(hostname: string): boolean {
	return LOOPBACK_HOSTS.has(hostname);
}

/** RFC 8252 7.3: the callback must be a loopback http URI the local listener can serve. */
export function isLoopbackCallbackUrl(value: string): boolean {
	const url = URL.canParse(value) ? new URL(value) : undefined;
	return url !== undefined && url.protocol === "http:" && isLoopbackHost(url.hostname);
}

// Anything but a loopback callback is a configuration error (the loader already marks such entries invalid).
function loopbackCallback(serverName: string, value: string): ListenerOptions {
	if (!isLoopbackCallbackUrl(value)) {
		throw new OAuthFlowError(
			"needs_auth",
			`MCP server ${serverName} oauth.callbackUrl must be an http URI on localhost, 127.0.0.1 or [::1].`,
			{ serverName },
		);
	}
	const url = new URL(value);
	return { host: url.hostname, port: url.port === "" ? undefined : Number(url.port), path: url.pathname };
}

export function trackListener(provider: McpOAuthProvider, channel: CallbackChannel): void {
	pendingListeners.set(provider, channel);
}

export function forgetListener(provider: McpOAuthProvider): void {
	pendingListeners.delete(provider);
}

export async function closeListener(provider: McpOAuthProvider | undefined): Promise<void> {
	if (provider === undefined) return;
	const channel = pendingListeners.get(provider);
	pendingListeners.delete(provider);
	await channel?.close();
}

/** Ends every pending sign-in of a disposed service: its listeners close now, not at the 5-minute timeout. */
export async function closePendingAuth(pending: Map<string, McpOAuthProvider>): Promise<void> {
	const providers = [...pending.values()];
	pending.clear();
	await Promise.all(providers.map((provider) => closeListener(provider)));
}
