import type { ServerConnection } from "./connection.ts";
import {
	AuthError,
	ConnectError,
	isMcpRequestTimeout,
	isMcpSessionExpiredError,
	isRetriableMcpError,
	SessionExpiredError,
} from "./errors.ts";
import { OAuthFlowError } from "./auth/oauth-errors.ts";
import { probeMcpLiveness } from "./liveness.ts";
import { isMcpNeedsAuthError } from "./needs-auth.ts";
import { reconnectMcpNow } from "./reconnect.ts";
import { McpMrtrError } from "./modern/errors.ts";
import { isModernMcpClient } from "./modern/request.ts";

const MCP_PING_STALE_MS = 30_000;
const MCP_PING_TIMEOUT_MS = 2_000;

interface McpHealthState {
	lastSuccessfulPingAtMs: number | undefined;
	pendingValidation: Promise<void> | undefined;
	requestsInFlight: number;
}

const healthByConnection = new WeakMap<ServerConnection, McpHealthState>();

export type McpEnsureFreshAuth = () => Promise<unknown>;

export async function ensureMcpToolCallConnection(
	connection: ServerConnection,
	ensureFresh?: McpEnsureFreshAuth,
): Promise<void> {
	await ensureFreshAuth(connection, ensureFresh);
	const health = healthStateFor(connection);
	if (connection.state !== "connected") {
		if (connection.state === "idle" || connection.state === "connecting") {
			try {
				await connection.connect();
			} catch (error) {
				if (isMcpNeedsAuthError(error)) throw headlessAuthError(connection, error);
				throw error;
			}
		} else if (connection.state === "needs_auth") {
			throw headlessAuthError(connection);
		} else {
			await renewConnection(connection, health);
			return;
		}
	}
	// A modern connection has no session to validate; a failed request reports a dead server by itself.
	if (isModernMcpClient(connection.client)) return;
	// A request on the wire is itself the liveness evidence; a single-threaded server could not answer a probe now.
	if (health.requestsInFlight > 0) return;
	const lastSuccessfulPingAtMs = health.lastSuccessfulPingAtMs;
	if (lastSuccessfulPingAtMs !== undefined && Date.now() - lastSuccessfulPingAtMs <= MCP_PING_STALE_MS) {
		return;
	}
	if (health.pendingValidation !== undefined) {
		await health.pendingValidation;
		return;
	}
	const pendingValidation = pingOrRenew(connection, health).finally(() => {
		if (health.pendingValidation === pendingValidation) health.pendingValidation = undefined;
	});
	health.pendingValidation = pendingValidation;
	await pendingValidation;
}

/** Runs one request on the connection: while it is on the wire no probe is sent, and its answer counts as one. */
export async function trackMcpRequest<T>(connection: ServerConnection, request: () => Promise<T>): Promise<T> {
	const health = healthStateFor(connection);
	health.requestsInFlight++;
	try {
		const result = await request();
		health.lastSuccessfulPingAtMs = Date.now();
		return result;
	} finally {
		health.requestsInFlight--;
	}
}

export async function withMcpSessionExpiryRetry<T>(
	connection: ServerConnection,
	operation: () => Promise<T>,
): Promise<T> {
	try {
		return await operation();
	} catch (error) {
		if (error instanceof McpMrtrError) throw error;
		// D-25: a modern call whose 401 ends as needs-auth (no refresh token, or 401 again after the refresh) leaves the
		// connection needs_auth instead of connected.
		if (connection.state === "connected" && isModernMcpClient(connection.client)) {
			const authError = markMcpConnectionNeedsAuth(connection, error);
			if (authError !== undefined) throw authError;
		}
		if (!isMcpSessionExpiredError(error)) throw error;
		connection.markDegraded(sessionExpiredError(connection, error, true));
		await reconnectMcpNow(connection);
		try {
			return await operation();
		} catch (retryError) {
			if (!isMcpSessionExpiredError(retryError)) throw retryError;
			const expired = sessionExpiredError(connection, retryError, false);
			connection.markSuspended(expired);
			throw expired;
		}
	}
}

export async function withMcpRetriableFailedSendRetry<T>(
	connection: ServerConnection,
	operation: () => Promise<T>,
): Promise<T> {
	try {
		return await operation();
	} catch (error) {
		if (error instanceof McpMrtrError) throw error;
		if (!isRetriableFailedSendError(error)) throw error;
		connection.markDegraded(failedSendError(connection, error, true));
		await connection.renew();
		try {
			return await operation();
		} catch (retryError) {
			if (isRetriableFailedSendError(retryError)) {
				connection.markDegraded(failedSendError(connection, retryError, false));
			}
			throw retryError;
		}
	}
}

function healthStateFor(connection: ServerConnection): McpHealthState {
	let health = healthByConnection.get(connection);
	if (health === undefined) {
		health = { lastSuccessfulPingAtMs: undefined, pendingValidation: undefined, requestsInFlight: 0 };
		healthByConnection.set(connection, health);
	}
	return health;
}

async function pingOrRenew(connection: ServerConnection, health: McpHealthState): Promise<void> {
	try {
		await probeMcpLiveness(connection, { timeoutMs: MCP_PING_TIMEOUT_MS });
		health.lastSuccessfulPingAtMs = Date.now();
	} catch (error) {
		// An unanswered probe proves nothing while the transport is open: the server may be slow or busy.
		// Renewing then would abort every request on the connection, so the call goes ahead instead.
		if (isMcpRequestTimeout(error) && connection.state === "connected") return;
		if (health.requestsInFlight > 0) return;
		connection.markDegraded(error instanceof Error ? error : new Error(String(error)));
		await renewConnection(connection, health);
	}
}

async function renewConnection(connection: ServerConnection, health: McpHealthState): Promise<void> {
	try {
		await connection.renew();
	} catch (error) {
		if (isMcpNeedsAuthError(error)) throw headlessAuthError(connection, error);
		throw error;
	}
	health.lastSuccessfulPingAtMs = Date.now();
}

async function ensureFreshAuth(
	connection: ServerConnection,
	ensureFresh: McpEnsureFreshAuth | undefined,
): Promise<void> {
	if (ensureFresh === undefined) return;
	try {
		await ensureFresh();
	} catch (error) {
		const authError = markMcpConnectionNeedsAuth(connection, error);
		if (authError !== undefined) throw authError;
		throw error;
	}
}

export function markMcpConnectionNeedsAuth(connection: ServerConnection, error: unknown): AuthError | undefined {
	if (!isMcpNeedsAuthError(error)) return undefined;
	const authError = headlessAuthError(connection, error);
	connection.markNeedsAuth(authError);
	return authError;
}

function isRetriableFailedSendError(error: unknown): boolean {
	return isRetriableMcpError(error) && !isMcpSessionExpiredError(error);
}

function failedSendError(connection: ServerConnection, cause: unknown, retriable: boolean): ConnectError {
	const suffix = retriable
		? "reconnecting once before retry"
		: `post-reconnect retry also failed; run /mcp reconnect ${connection.serverName}`;
	return new ConnectError(`MCP server ${connection.serverName} failed to send tool call; ${suffix}`, {
		cause,
		phase: "call",
		retriable,
		serverName: connection.serverName,
	});
}

function sessionExpiredError(connection: ServerConnection, cause: unknown, retriable: boolean): SessionExpiredError {
	const suffix = retriable
		? "reinitializing once"
		: `reinitialize retry also expired; run /mcp reconnect ${connection.serverName}`;
	return new SessionExpiredError(`MCP server ${connection.serverName} session expired; ${suffix}`, {
		cause,
		phase: "session",
		retriable,
		serverName: connection.serverName,
	});
}

function stepUpMessage(error: unknown, depth = 0): string | undefined {
	if (error instanceof OAuthFlowError && error.oauthKind === "insufficient_scope") return error.message;
	if (depth >= 5 || typeof error !== "object" || error === null || !("cause" in error)) return undefined;
	return stepUpMessage(error.cause, depth + 1);
}

function headlessAuthError(connection: ServerConnection, cause?: unknown): AuthError {
	// A step-up names the scope the server asked for; the generic hint would not say why signing in again helps.
	const stepUp = stepUpMessage(cause);
	return new AuthError(
		stepUp ??
			`MCP server ${connection.serverName} needs OAuth. Run senpi interactive, then /mcp auth-start ${connection.serverName} and /mcp auth-complete ${connection.serverName} <redirect-url>.`,
		{ cause, phase: "auth", serverName: connection.serverName },
	);
}
