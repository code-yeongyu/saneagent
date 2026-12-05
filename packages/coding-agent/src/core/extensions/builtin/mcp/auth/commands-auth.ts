import type { McpServerDeclaredConfig } from "../config-schema.ts";
import type { McpLogger } from "../log.ts";
import { resolveMcpConfigGeneration } from "../config-generation.ts";
import { closeListener, forgetListener, listenerOptions, trackListener } from "./auth-start-listener.ts";
import { type CallbackChannel, openCallbackChannel } from "./callback.ts";
import { resolveServerAuth } from "./context.ts";
import type { OAuthFlowOptions } from "./oauth.ts";
import {
	assertAuthorizationResponseIssuer,
	beginAuthorization,
	clientCredentialsGrant,
	completeAuthorization,
	finishAuthorization,
	logout,
} from "./oauth.ts";
import { OAuthFlowError } from "./oauth-errors.ts";
import type { McpOAuthProvider } from "./oauth-provider.ts";

type Notify = (message: string, type?: "info" | "warning" | "error") => void;

export interface AuthCommandDeps<Config extends McpServerDeclaredConfig = McpServerDeclaredConfig> {
	serverName: string;
	config: Config;
	agentDir?: string;
	env?: Record<string, string | undefined>;
	logger?: McpLogger;
	hasUI: boolean;
	notify: Notify;
	// settings.oauthCallbackUrl override: when set, no local listener is opened.
	callbackUrl?: string;
	openBrowser?: (url: URL) => void | Promise<void>;
	onReconnect: () => Promise<void>;
	// Persists the provider between auth-start and auth-complete so the in-memory
	// CSRF state survives across two command invocations in one session.
	pending: Map<string, McpOAuthProvider>;
	/** Per-service guard: the same server may authenticate in another session. */
	interactiveGuard?: { begin(serverName: string): boolean; end(serverName: string): void };
	flow?: OAuthFlowOptions;
}

const activeInteractiveAuthServers = new Set<string>();
// D-03: an interactive sign-in asks the server for its challenge, unless the config already authenticates requests.
function signInFlow(deps: AuthCommandDeps): OAuthFlowOptions {
	const headers = Object.keys(deps.config.headers ?? {}).map((name) => name.toLowerCase());
	const probe = deps.config.bearerTokenEnv === undefined && !headers.includes("authorization");
	return { ...deps.flow, probe };
}

function ensureOAuth(deps: AuthCommandDeps): void {
	if (deps.config.auth === false || deps.config.type !== "http" || deps.config.url === undefined) {
		throw new OAuthFlowError("headless", `MCP server ${deps.serverName} is not an OAuth HTTP server.`, {
			serverName: deps.serverName,
		});
	}
}

async function buildProvider(
	deps: AuthCommandDeps,
	redirectUrl?: string,
	onRedirect?: (url: URL) => void | Promise<void>,
): Promise<McpOAuthProvider> {
	// A referenced client secret is read the way a connection generation reads it, at the moment it is used.
	const config =
		typeof deps.config.oauth?.clientSecret === "object"
			? (
					await resolveMcpConfigGeneration({
						serverName: deps.serverName,
						declared: deps.config,
						env: deps.env,
						agentDir: deps.agentDir,
					})
				).config
			: deps.config;
	const plan = resolveServerAuth({
		agentDir: deps.agentDir,
		config: { ...config, auth: "oauth" },
		env: deps.env,
		logger: deps.logger,
		onRedirect,
		redirectUrl,
		serverName: deps.serverName,
		signIn: true,
	});
	if (plan.provider === undefined) {
		throw new OAuthFlowError("headless", `MCP server ${deps.serverName} could not build an OAuth provider.`, {
			serverName: deps.serverName,
		});
	}
	return plan.provider;
}

// `/mcp auth <server>`: client_credentials M2M, or interactive loopback flow.
// Non-UI callers fail fast with an actionable headless hint (no browser).
export async function runAuth(deps: AuthCommandDeps): Promise<void> {
	ensureOAuth(deps);
	if (deps.config.oauth?.flow === "client_credentials") {
		// No authorize request, so no redirect: any stored registration may serve the grant (senpi#6327).
		const provider = await buildProvider(deps);
		await clientCredentialsGrant(provider, deps.flow);
		await deps.onReconnect();
		deps.notify(`MCP server ${deps.serverName} authenticated (client_credentials)`);
		return;
	}
	if (!deps.hasUI) {
		deps.notify(
			`MCP server ${deps.serverName} needs interactive OAuth. Run senpi in a terminal, then: /mcp auth-start ${deps.serverName}  and  /mcp auth-complete ${deps.serverName} <redirect-url>`,
			"error",
		);
		return;
	}
	await runInteractive(deps);
}

async function runInteractive(deps: AuthCommandDeps): Promise<void> {
	const beginInteractiveAuth =
		deps.interactiveGuard?.begin(deps.serverName) ?? !activeInteractiveAuthServers.has(deps.serverName);
	if (!beginInteractiveAuth) {
		throw new OAuthFlowError(
			"needs_auth",
			`MCP server ${deps.serverName} authorization is already in progress; complete the existing browser flow or retry after it finishes.`,
			{ serverName: deps.serverName },
		);
	}
	if (deps.interactiveGuard === undefined) activeInteractiveAuthServers.add(deps.serverName);
	let provider: McpOAuthProvider | undefined;
	let channel: Awaited<ReturnType<typeof openCallbackChannel>> | undefined;
	try {
		channel = await openCallbackChannel({
			overrideUrl: deps.callbackUrl,
			...listenerOptions(deps.serverName, deps.config.oauth),
			serverName: deps.serverName,
			validateState: (state) => provider?.consumeState(state) ?? false,
			checkIssuer: (iss) => {
				if (provider !== undefined) assertAuthorizationResponseIssuer(provider, iss);
			},
		});
		const loopbackResult = channel.usesLoopback ? channel.waitForCode() : undefined;
		const usesLoopback = channel.usesLoopback;
		provider = await buildProvider(deps, channel.redirectUrl, async (url) => {
			const instruction = usesLoopback
				? ""
				: `\nThen run /mcp auth-complete ${deps.serverName} <redirect-url> with the final redirect URL.`;
			const announcement = `Open this URL to authorize ${deps.serverName}:\n${url.toString()}${instruction}`;
			deps.notify(announcement);
			try {
				await deps.openBrowser?.(url);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				deps.notify(`Browser launch failed: ${message}\n${announcement}`, "warning");
			}
		});
		const begin = await beginAuthorization(provider, signInFlow(deps));
		if (!channel.usesLoopback) {
			deps.pending.set(deps.serverName, provider);
			if (begin.authorizationUrl === undefined) {
				throw new OAuthFlowError(
					"needs_auth",
					`MCP server ${deps.serverName} did not produce an authorization URL.`,
					{
						serverName: deps.serverName,
					},
				);
			}
			return;
		}
		const { code, iss } = await (loopbackResult ?? channel.waitForCode());
		await finishAuthorization(provider, code, deps.flow, iss);
		await deps.onReconnect();
		deps.notify(`MCP server ${deps.serverName} authorized`);
	} finally {
		if (deps.interactiveGuard) deps.interactiveGuard.end(deps.serverName);
		else activeInteractiveAuthServers.delete(deps.serverName);
		await channel?.close();
	}
}

// `/mcp auth-start <server>`: print the authorize URL. The redirect URI is a real loopback listener (or the
// `settings.oauthCallbackUrl` override); the flow completes through it or through `/mcp auth-complete`.
export async function runAuthStart(deps: AuthCommandDeps): Promise<string> {
	ensureOAuth(deps);
	let provider: McpOAuthProvider | undefined;
	const channel = await openCallbackChannel({
		overrideUrl: deps.callbackUrl,
		...listenerOptions(deps.serverName, deps.config.oauth),
		serverName: deps.serverName,
		validateState: (state) => provider?.consumeState(state) ?? false,
	});
	try {
		provider = await buildProvider(deps, channel.redirectUrl);
		const url = (await beginAuthorization(provider, signInFlow(deps))).authorizationUrl;
		if (url === undefined) {
			throw new OAuthFlowError("needs_auth", `MCP server ${deps.serverName} did not produce an authorization URL.`, {
				serverName: deps.serverName,
			});
		}
		await closeListener(deps.pending.get(deps.serverName));
		deps.pending.set(deps.serverName, provider);
		if (channel.usesLoopback) {
			trackListener(provider, channel);
			void completeFromListener(deps, provider, channel);
		}
		deps.notify(
			`Open this URL, approve, then run /mcp auth-complete ${deps.serverName} <redirect-url>:\n${url.toString()}`,
		);
		return url.toString();
	} catch (error) {
		await channel.close();
		throw error;
	}
}

async function completeFromListener(
	deps: AuthCommandDeps,
	provider: McpOAuthProvider,
	channel: CallbackChannel,
): Promise<void> {
	const current = (): boolean => deps.pending.get(deps.serverName) === provider;
	try {
		const { code, iss } = await channel.waitForCode();
		if (!current()) return;
		deps.pending.delete(deps.serverName);
		forgetListener(provider);
		await finishAuthorization(provider, code, deps.flow, iss);
		await deps.onReconnect();
		deps.notify(`MCP server ${deps.serverName} authorized`);
	} catch (error) {
		if (current()) {
			deps.pending.delete(deps.serverName);
			forgetListener(provider);
		}
		const message = error instanceof Error ? error.message : String(error);
		deps.notify(`MCP server ${deps.serverName} authorization failed: ${message}`, "error");
	}
}

// `/mcp auth-complete <server> <redirect-url>`: finish the paste flow; the pending listener is no longer needed.
export async function runAuthComplete(deps: AuthCommandDeps, redirectUrl: string): Promise<void> {
	ensureOAuth(deps);
	const pending = deps.pending.get(deps.serverName);
	await closeListener(pending);
	const provider = pending ?? (await buildProvider(deps));
	await completeAuthorization(provider, redirectUrl, deps.flow);
	deps.pending.delete(deps.serverName);
	await deps.onReconnect();
	deps.notify(`MCP server ${deps.serverName} authorized`);
}

// `/mcp logout <server>`: clear stored credentials.
export async function runLogout(deps: AuthCommandDeps): Promise<void> {
	const pending = deps.pending.get(deps.serverName);
	await closeListener(pending);
	await logout(await buildProvider(deps));
	deps.pending.delete(deps.serverName);
	await deps.onReconnect();
	deps.notify(`MCP server ${deps.serverName} logged out`);
}
