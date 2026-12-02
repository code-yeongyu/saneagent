import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { McpOAuthProvider } from "./auth/oauth-provider.ts";
import type { McpServerConfig } from "./config-schema.ts";
import type { McpElicitationUiProvider } from "./elicitation.ts";
import { ConnectError, TimeoutError } from "./errors.ts";
import type { McpLogger } from "./log.ts";
import { collectProcessTree, delay, reapProcessTree } from "./process-tree.ts";
import type { ProjectMcpMaterialization } from "./project-skill-policy.ts";
import { McpEraMemory, type McpEraSelection } from "./modern/era-memory.ts";
import type { McpMaterializedTransport, McpTransportSpec } from "./transport-sdk.ts";
import { errorMessage, mcpTransportSpec } from "./transport-spec.ts";
import { type McpAsyncErrorSink, safeInterval, safeTimer } from "./wrap.ts";

export type McpTransportConnection = {
	readonly serverName: string;
	readonly client: Client;
	readonly transport: Transport;
	readonly transportKind: "stdio" | "http";
	/** The configured HTTP endpoint; undefined for stdio. */
	readonly endpointUrl?: URL;
	readonly connectTimeoutMs: number;
	readonly asyncErrorSink: McpAsyncErrorSink;
	/**
	 * Loads the SDK and builds the transport + client. Idempotent and
	 * single-flight; `client`/`transport` throw until it has resolved.
	 */
	materialize(): Promise<void>;
	captureRootPid?(): void;
	getRootPid(): number | null;
	closeTransport(): Promise<void>;
};

export type CreateMcpTransportOptions = {
	readonly projectPolicy?: boolean;
	readonly resolveProjectPolicy?: () => Promise<ProjectMcpMaterialization>;
	readonly serverName: string;
	readonly config: McpServerConfig;
	readonly logger: McpLogger;
	readonly env?: Record<string, string | undefined>;
	readonly elicitationUiProvider?: McpElicitationUiProvider;
	readonly elicitationEnabled?: boolean;
	// Present only when OAuth is the resolved auth mode for this server.
	readonly authProvider?: McpOAuthProvider;
	/** Re-reads a declaring server's references for this transport (senpi#3858). */
	readonly resolveConfig?: () => Promise<McpServerConfig>;
	/** The owner's remembered era (D-36); a transport without an owner starts from nothing. */
	readonly eraMemory?: McpEraMemory;
};

/** `exit` is only for senpi's own process exit; every other shutdown lets the server finish first. */
export type McpShutdownMode = "graceful" | "exit";

// stdin closed -> wait for exit -> SIGTERM the tree -> wait -> SIGKILL the tree -> wait (spec stdio Shutdown).
const SHUTDOWN_STAGES: Record<McpShutdownMode, { exitWaitMs: number; termWaitMs: number; killWaitMs: number }> = {
	graceful: { exitWaitMs: 2_000, termWaitMs: 2_000, killWaitMs: 500 },
	exit: { exitWaitMs: 100, termWaitMs: 400, killWaitMs: 500 },
};
const SHUTDOWN_CLOSE_WAIT_MS = 400;

export function createMcpTransport(options: CreateMcpTransportOptions): McpTransportConnection {
	const spec = mcpTransportSpec(options);
	return createConnection(options, spec, options.config.connectTimeoutMs);
}

export async function connectMcpTransport(connection: McpTransportConnection): Promise<void> {
	let timedOut = false;
	const controller = new AbortController();
	const captureInterval = safeInterval(
		"transport.captureRootPid",
		25,
		() => connection.captureRootPid?.(),
		connection.asyncErrorSink,
	);
	const timeout = safeTimer(
		"transport.connectTimeout",
		connection.connectTimeoutMs,
		() => {
			timedOut = true;
			connection.captureRootPid?.();
			controller.abort();
		},
		connection.asyncErrorSink,
	);
	try {
		await connection.materialize();
		await connection.client.connect(connection.transport, {
			signal: controller.signal,
			timeout: connection.connectTimeoutMs,
		});
	} catch (error) {
		await shutdownMcpTransport(connection).catch(() => undefined);
		if (error instanceof ConnectError && error.phase === "modern-stdio") throw error;
		if (timedOut) {
			throw new TimeoutError(
				`MCP server ${connection.serverName} timed out during connect after ${connection.connectTimeoutMs}ms`,
				{ cause: error, phase: "connect", retriable: true, serverName: connection.serverName },
			);
		}
		const reason = crossOriginRedirectReason(error, connection.endpointUrl) ?? errorMessage(error);
		throw new ConnectError(`MCP server ${connection.serverName} failed during connect: ${reason}`, {
			cause: error,
			phase: "connect",
			retriable: true,
			serverName: connection.serverName,
		});
	} finally {
		clearInterval(captureInterval);
		clearTimeout(timeout);
	}
}

export async function shutdownMcpTransport(
	connection: McpTransportConnection,
	{ mode = "graceful" }: { readonly mode?: McpShutdownMode } = {},
): Promise<void> {
	const stages = SHUTDOWN_STAGES[mode];
	const rootPid = connection.getRootPid();
	// Found while the root still parents them: a root that exits on its own orphans its descendants.
	const knownPids = rootPid === null ? [] : await collectProcessTree(rootPid);
	const closePromise = connection.closeTransport();
	if (rootPid !== null) {
		// Closing the transport ends the child's stdin; its close event ends this wait early.
		await Promise.race([closePromise, delay(stages.exitWaitMs)]);
		await reapProcessTree(rootPid, {
			knownPids,
			killWaitMs: stages.killWaitMs,
			logger: connection.asyncErrorSink.logger,
			termWaitMs: stages.termWaitMs,
		});
	}
	await Promise.race([closePromise, delay(SHUTDOWN_CLOSE_WAIT_MS)]);
}

function createConnection(
	options: CreateMcpTransportOptions,
	spec: McpTransportSpec,
	connectTimeoutMs: number,
): McpTransportConnection {
	const asyncErrorSink: McpAsyncErrorSink = { logger: options.logger };
	let materialized: McpMaterializedTransport | undefined;
	let pending: Promise<McpMaterializedTransport> | undefined;
	const abort = new AbortController();
	const era: McpEraSelection = {
		protocol: options.config.protocol ?? "auto",
		memory: options.eraMemory ?? new McpEraMemory(),
	};
	let lastRootPid: number | null = null;
	const captureRootPid = (): void => {
		lastRootPid = materialized?.readPid() ?? lastRootPid;
	};
	const built = (): McpMaterializedTransport => {
		if (materialized === undefined) {
			throw new ConnectError(`MCP server ${options.serverName} transport is not started`, {
				phase: "create",
				serverName: options.serverName,
			});
		}
		return materialized;
	};
	return {
		asyncErrorSink,
		captureRootPid,
		get client(): Client {
			return built().client;
		},
		closeTransport: async (): Promise<void> => {
			abort.abort();
			await materialized?.close();
		},
		connectTimeoutMs,
		getRootPid: (): number | null => {
			captureRootPid();
			return materialized?.readPid() ?? lastRootPid;
		},
		materialize: async (): Promise<void> => {
			const materializeWith = (current: McpTransportSpec, logLevel: string | undefined) =>
				import("./modern/dispatch.ts").then(({ materializeNegotiatedTransport }) =>
					materializeNegotiatedTransport(
						{
							elicitationUiProvider: options.elicitationUiProvider,
							elicitationEnabled: options.elicitationEnabled,
							logger: options.logger,
							logLevel,
							onStart: captureRootPid,
							serverName: options.serverName,
							sink: asyncErrorSink,
							spec: current,
						},
						options.serverName,
						connectTimeoutMs,
						abort.signal,
						era,
					),
				);
			const { resolveConfig } = options;
			pending ??=
				resolveConfig === undefined
					? materializeWith(spec, options.config.logLevel)
					: resolveConfig().then((config) =>
							materializeWith(mcpTransportSpec({ ...options, config }), config.logLevel),
						);
			materialized = await pending;
			if (abort.signal.aborted) {
				await materialized.close();
				abort.signal.throwIfAborted();
			}
		},
		serverName: options.serverName,
		get transport(): Transport {
			return built().transport;
		},
		transportKind: spec.kind,
		...(spec.kind === "http" ? { endpointUrl: spec.url } : {}),
	};
}

// The SDK (1.32+) refuses a redirect to another origin and reports `Redirect to <target> not followed` with a
// 3xx code. senpi keeps that default (senpi#2940); this names both origins and the rule so the user can fix the URL.
const UNFOLLOWED_REDIRECT = /Redirect to (\S+) not followed/;
function crossOriginRedirectReason(error: unknown, endpoint: URL | undefined): string | undefined {
	if (endpoint === undefined || !(error instanceof Error)) return undefined;
	const code = (error as { code?: unknown }).code;
	if (typeof code !== "number" || code < 300 || code >= 400) return undefined;
	const target = UNFOLLOWED_REDIRECT.exec(error.message)?.[1];
	if (target === undefined) return undefined;
	let targetOrigin: string;
	try {
		targetOrigin = new URL(target).origin;
	} catch (parseError) {
		if (parseError instanceof TypeError) return undefined;
		throw parseError;
	}
	// The SDK refuses some same-origin redirects too (a POST answered with 301-303, added userinfo); keep its text.
	if (targetOrigin === endpoint.origin) return undefined;
	return `the endpoint at ${endpoint.origin} redirected to ${targetOrigin}, and senpi only follows redirects within the same origin, so credentials and requests never move to another server without your say-so. Point the server's url at ${target} if that is where it now lives.`;
}
