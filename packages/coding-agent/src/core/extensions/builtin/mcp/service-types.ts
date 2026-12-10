import type { ExtensionContext, ExtensionUIContext, SessionShutdownEvent, SessionStartEvent } from "../../types.ts";
import type { ServerAuthPlan } from "./auth/context.ts";
import type { McpCachedServerCatalog } from "./catalog-cache.ts";
import type { ResolvedMcpServer } from "./config-schema.ts";
import type { ServerConnection, ServerConnectionState } from "./connection.ts";
import type { McpOutputArtifacts } from "./guard/output-guard.ts";
import type { HostMcpRegistry } from "./host-registry.ts";
import type { McpLogger } from "./log.ts";

export type McpDisposeReason = Extract<SessionShutdownEvent["reason"], "quit" | "reload">;

export type McpWireJsonValue =
	| null
	| boolean
	| number
	| string
	| readonly McpWireJsonValue[]
	| { readonly [key: string]: McpWireJsonValue | undefined };

export type McpWireAuthStatus = "unsupported" | "notLoggedIn" | "bearerToken" | "oAuth";
export type McpWireServerStatus = ServerConnectionState | ResolvedMcpServer["state"];

export type McpWireServerInfo = {
	readonly name: string;
	readonly title: string | null;
	readonly version: string;
	readonly description: string | null;
	readonly icons: readonly McpWireJsonValue[] | null;
	readonly websiteUrl: string | null;
};

export type McpWireTool = {
	readonly name: string;
	readonly title?: string;
	readonly description?: string;
	readonly inputSchema: McpWireJsonValue;
	readonly outputSchema?: McpWireJsonValue;
	readonly annotations?: McpWireJsonValue;
	readonly icons?: readonly McpWireJsonValue[];
	readonly _meta?: McpWireJsonValue;
};

export type McpWireResource = {
	readonly annotations?: McpWireJsonValue;
	readonly description?: string;
	readonly mimeType?: string;
	readonly name: string;
	readonly size?: number;
	readonly title?: string;
	readonly uri: string;
	readonly icons?: readonly McpWireJsonValue[];
	readonly _meta?: McpWireJsonValue;
};

export type McpWireResourceTemplate = {
	readonly annotations?: McpWireJsonValue;
	readonly uriTemplate: string;
	readonly name: string;
	readonly title?: string;
	readonly description?: string;
	readonly mimeType?: string;
	readonly icons?: readonly McpWireJsonValue[];
	readonly _meta?: McpWireJsonValue;
};

export type McpWireStatusServer = {
	readonly name: string;
	readonly serverInfo: McpWireServerInfo | null;
	readonly tools: readonly McpWireTool[];
	readonly resources: readonly McpWireResource[];
	readonly resourceTemplates: readonly McpWireResourceTemplate[];
	readonly authStatus: McpWireAuthStatus;
	readonly status?: McpWireServerStatus;
	readonly lastError?: string;
};

export type McpWireStatusSnapshot = {
	readonly servers: readonly McpWireStatusServer[];
};

export type McpSessionContext = Pick<ExtensionContext, "cwd" | "isProjectTrusted" | "refreshProjectTrust"> & {
	ui?: ExtensionUIContext;
	/** False on a context whose host offers no UI: its `ui` never collects a form (print mode, headless hosts). */
	hasUI?: boolean;
	mode?: ExtensionContext["mode"];
	/**
	 * Session history access, present on the real ExtensionContext. Only
	 * getEntries is required; the real session's reduceHistory lets promotion replay reuse its marker index instead
	 * of rereading the history. Keeping the requirement narrow lets tests pass a two-line fake.
	 */
	sessionManager?: Pick<ExtensionContext["sessionManager"], "getEntries"> &
		Partial<Pick<ExtensionContext["sessionManager"], "getSessionId" | "reduceHistory">>;
	/**
	 * Extension-declared MCP servers. Read on every attach so reattach/reload
	 * paths pick up the current declarations without caching them in the MCP
	 * builtin.
	 */
	getRegisteredMcpServers?: () => readonly {
		name: string;
		config: Record<string, unknown>;
		extensionPath: string;
		registrationCwd: string;
	}[];
	/** Whether a loaded extension handles `mcp_servers_change` and connects the registered servers instead. */
	extensionConnectsMcpServers?: () => boolean;
};

export interface McpSessionOptions {
	readonly mcpRegistry?: HostMcpRegistry;
	readonly agentDir?: string;
	readonly env?: Record<string, string | undefined>;
	readonly logDir?: string;
	readonly projectTrusted?: boolean;
}

export interface McpServiceSnapshot {
	disposed: boolean;
	disposeCount: number;
	lastDisposeReason: McpDisposeReason | null;
	sessionStartCount: number;
	lastSessionStartReason: SessionStartEvent["reason"] | null;
	hasSessionContext: boolean;
	connectionCount: number;
}

export interface McpServerSnapshot {
	name: string;
	configState: ResolvedMcpServer["state"] | "removed";
	configHash: string | null;
	source: ResolvedMcpServer["source"] | null;
	sourcePath: string | null;
	lifecycleState: ServerConnectionState | "cached" | "not_spawned";
	generation: number | null;
	pid: number | null;
	lastError: string | null;
	/** Why an `invalid` entry never connects (X-7); null otherwise. */
	problem: string | null;
	/** Tools the server lists that the latest catalog leaves out because their schema cannot be offered. */
	skippedTools: string[];
	uptimeMs: number | null;
	counters: McpServerCounters;
}

export interface McpServerCounters {
	callCount: number;
	errorCount: number;
	totalLatencyMs: number;
	reconnectCount: number;
}

/**
 * Held by a startup connect from its start until it hands the server's catalog
 * to a registration pass. While it owns registration, other passes register the
 * catalog known when the connect began, never the in-flight one, so the catalog
 * lands exactly once (#2177).
 */
export interface McpStartupCatalogClaim {
	readonly cachedCatalog: McpCachedServerCatalog | undefined;
	readonly ownsRegistration: () => boolean;
	readonly settled: () => Promise<void>;
}

export interface McpConnectionEntry {
	readonly key: string;
	readonly name: string;
	readonly configHash: string;
	/** The admitted generation's identity; equals `configHash` for a server that declares no reference (senpi#3858). */
	readonly generationHash?: string;
	/** Present when the server declares references: whether a fresh snapshot no longer matches the admitted one. */
	readonly generationChanged?: () => Promise<boolean>;
	readonly connection: ServerConnection;
	readonly logger: McpLogger;
	readonly createdAtMs: number;
	readonly counters: McpServerCounters;
	readonly agentDir?: string;
	/** The env the connection spawned with; with `agentDir`, its credentials resolve against it (senpi#2986). */
	readonly env?: Record<string, string | undefined>;
	readonly artifacts?: McpOutputArtifacts;
	readonly authPlan?: ServerAuthPlan;
	readonly isCurrent?: () => boolean;
	readonly credentialIdentity?: string;
	readonly credentialsCurrent?: () => boolean;
	readonly onCredentialsChanged?: () => Promise<void>;
	cachedCatalog?: McpCachedServerCatalog;
	cacheRefreshedAfterConnect: boolean;
	catalogGeneration?: number;
	startupCatalogClaim?: McpStartupCatalogClaim;
	/** Full mcp tool names last registered for this server (list_changed diffing). */
	knownToolNames?: string[];
	/** Latest `/mcp status` list_changed delta line, e.g. "2 added (inactive), 1 removed". */
	lastListChangedDelta?: string;
	/** Teardown for the list_changed coalescer + subscription. */
	disposeListChanged?: () => void;
	/** Teardown for the control-inventory connection-state subscription. */
	disposeWireStatus?: () => void;
}
