import { type ConfigValue, ConfigValueSchema } from "@earendil-works/pi-ai/utils/config-reference";
import { type Static, Type } from "typebox";
import { Compile } from "typebox/compile";

const LogLevelSchema = Type.Union([
	Type.Literal("debug"),
	Type.Literal("info"),
	Type.Literal("notice"),
	Type.Literal("warning"),
	Type.Literal("error"),
	Type.Literal("critical"),
	Type.Literal("alert"),
	Type.Literal("emergency"),
]);

const OAuthSchema = Type.Object(
	{
		clientId: Type.Optional(Type.String()),
		clientSecret: Type.Optional(ConfigValueSchema),
		clientRegistration: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("cimd"), Type.Literal("dcr")])),
		callbackUrl: Type.Optional(Type.String()),
		clientName: Type.Optional(Type.String()),
		callbackPort: Type.Optional(Type.Integer({ minimum: 0, maximum: 65_535 })),
		scopes: Type.Optional(Type.Array(Type.String())),
		clientMetadataUrl: Type.Optional(Type.String()),
		authServerMetadataUrl: Type.Optional(Type.String()),
		flow: Type.Optional(Type.Union([Type.Literal("code"), Type.Literal("client_credentials")])),
	},
	{ additionalProperties: false },
);

const ServerSchema = Type.Object(
	{
		// `sse` (deprecated HTTP+SSE) is accepted so one such entry does not fail the file; it resolves to `invalid`.
		type: Type.Optional(Type.Union([Type.Literal("stdio"), Type.Literal("http"), Type.Literal("sse")])),
		protocol: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("legacy"), Type.Literal("2026-07-28")])),
		url: Type.Optional(Type.String()),
		command: Type.Optional(Type.String()),
		description: Type.Optional(Type.String()),
		args: Type.Optional(Type.Array(ConfigValueSchema)),
		env: Type.Optional(Type.Record(Type.String(), ConfigValueSchema)),
		cwd: Type.Optional(Type.String()),
		headers: Type.Optional(Type.Record(Type.String(), ConfigValueSchema)),
		auth: Type.Optional(Type.Union([Type.Literal("bearer"), Type.Literal("oauth"), Type.Literal(false)])),
		bearerTokenEnv: Type.Optional(Type.String()),
		oauth: Type.Optional(OAuthSchema),
		enabled: Type.Optional(Type.Boolean()),
		lifecycle: Type.Optional(Type.Union([Type.Literal("lazy"), Type.Literal("eager"), Type.Literal("keep-alive")])),
		idleTimeoutMin: Type.Optional(Type.Number()),
		requestTimeoutMs: Type.Optional(Type.Number()),
		connectTimeoutMs: Type.Optional(Type.Number()),
		startupTimeoutMs: Type.Optional(Type.Number()),
		includeTools: Type.Optional(Type.Array(Type.String())),
		excludeTools: Type.Optional(Type.Array(Type.String())),
		directTools: Type.Optional(Type.Union([Type.Boolean(), Type.Array(Type.String())])),
		exposure: Type.Optional(
			Type.Union([Type.Literal("auto"), Type.Literal("direct"), Type.Literal("search"), Type.Literal("proxy")]),
		),
		logLevel: Type.Optional(LogLevelSchema),
	},
	{ additionalProperties: false },
);

const SettingsSchema = Type.Object(
	{
		toolPrefix: Type.Optional(Type.String()),
		searchThreshold: Type.Optional(Type.Number()),
		outputGuard: Type.Optional(
			Type.Object(
				{
					maxBytes: Type.Optional(Type.Number()),
					maxLines: Type.Optional(Type.Number()),
					maxTokens: Type.Optional(Type.Number()),
				},
				{ additionalProperties: false },
			),
		),
		importConfigs: Type.Optional(Type.Array(Type.Literal("claude"))),
		oauthCallbackUrl: Type.Optional(Type.String()),
		stubSwap: Type.Optional(Type.Boolean()),
		nativeToolSearch: Type.Optional(Type.Union([Type.Literal("auto"), Type.Boolean()])),
	},
	{ additionalProperties: false },
);

const ConfigSchema = Type.Object(
	{
		settings: Type.Optional(SettingsSchema),
		mcpServers: Type.Optional(Type.Record(Type.String(), ServerSchema)),
	},
	{ additionalProperties: false },
);

export type RawConfig = Static<typeof ConfigSchema>;
/** A server as declared: its `headers.*`, `env.*` and `args[]` may hold reference objects. */
export type McpServerDeclaredConfig = Omit<Static<typeof ServerSchema>, "type"> & {
	type: "stdio" | "http";
	args: ConfigValue[];
	enabled: boolean;
	lifecycle: "lazy" | "eager" | "keep-alive";
	connectTimeoutMs: number;
	requestTimeoutMs: number;
	startupTimeoutMs: number;
	idleTimeoutMin: number;
	exposure: "auto" | "direct" | "search" | "proxy";
	logLevel: Static<typeof LogLevelSchema>;
};
/** One connection generation's snapshot: every reference replaced by the text it resolved to. */
export type McpServerConfig = Omit<McpServerDeclaredConfig, "args" | "env" | "headers" | "oauth"> & {
	args: string[];
	env?: Record<string, string>;
	headers?: Record<string, string>;
	oauth?: McpOAuthConfig;
};
/** The `oauth` block with `clientSecret` resolved to its text. */
export type McpOAuthConfig = Omit<Static<typeof OAuthSchema>, "clientSecret"> & { clientSecret?: string };
/** Public raw type for extension-declared MCP servers. */
export type McpServerDeclaration = Static<typeof ServerSchema>;
export type McpSettings = Required<Pick<Static<typeof SettingsSchema>, "toolPrefix">> &
	Omit<Static<typeof SettingsSchema>, "toolPrefix">;
export type McpServerSource = "global" | "claude" | "project" | "skill" | "extension";
export type McpServerState = "enabled" | "disabled" | "untrusted" | "invalid";
/** Which protocol revision a server is spoken to with; `auto` probes `server/discover` first. */
export type McpProtocolSetting = NonNullable<Static<typeof ServerSchema>["protocol"]>;

/** Why an entry of type `sse` never connects (X-7 problem text). */
export const MCP_SSE_UNSUPPORTED_PROBLEM =
	"type sse (HTTP+SSE) is not supported; most servers also serve Streamable HTTP, usually on the same host at path /mcp: set type http and that url";

export interface ResolvedMcpServer {
	name: string;
	source: McpServerSource;
	sourcePath: string;
	state: McpServerState;
	/** A trusted project or import file whose override entry changed this server's exposure fields (D-56). */
	overridePath?: string;
	/** Set when `state` is `invalid`: why the entry is never connected. */
	problem?: string;
	transport?: "stdio" | "http";
	configHash?: string;
	config?: McpServerDeclaredConfig;
}

export interface ResolvedMcpConfig {
	settings: McpSettings;
	servers: Record<string, ResolvedMcpServer>;
	diagnostics: string[];
}

export interface LoadMcpConfigOptions {
	cwd: string;
	agentDir?: string;
	env?: Record<string, string | undefined>;
	projectTrusted: boolean;
}

export function getServerEndpointValidationError(config: RawConfig): string | undefined {
	for (const [name, server] of Object.entries(config.mcpServers ?? {})) {
		if (server.enabled === false || server.type === "sse") continue;
		const type = server.type ?? (server.url ? "http" : "stdio");
		if (type === "stdio" && (server.command === undefined || server.command.trim().length === 0)) {
			return `mcpServers.${name}.command: Required for enabled stdio server`;
		}
		if (type === "http" && (server.url === undefined || server.url.trim().length === 0)) {
			return `mcpServers.${name}.url: Required for enabled http server`;
		}
	}
	return undefined;
}

export const validateServer = Compile(ServerSchema);

export const MCP_SERVER_KEYS: ReadonlySet<string> = new Set(Object.keys(ServerSchema.properties));
export const MCP_OAUTH_KEYS: ReadonlySet<string> = new Set(Object.keys(OAuthSchema.properties));
export const MCP_SETTINGS_KEYS: ReadonlySet<string> = new Set(Object.keys(SettingsSchema.properties));
/** The fields a project entry without `command`, `url` and `type` may override on a server defined above it. */
export const MCP_OVERRIDE_KEYS: ReadonlySet<string> = new Set([
	"enabled",
	"exposure",
	"directTools",
	"includeTools",
	"excludeTools",
]);

const settingValidators = new Map(
	Object.entries(SettingsSchema.properties).map(([key, schema]) => [key, Compile(Type.Object({ value: schema }))]),
);

/** Why one `settings` value is invalid, or undefined when it is valid. */
export function getSettingValidationError(key: string, value: unknown): string | undefined {
	const validator = settingValidators.get(key);
	if (validator === undefined || validator.Check({ value })) return undefined;
	return Array.from(validator.Errors({ value }))[0]?.message ?? "invalid value";
}

/**
 * Validate a single extension-declared MCP server.
 * Returns a descriptive error string, or null when valid.
 */
export function validateMcpServerDeclaration(name: string, raw: unknown): string | null {
	if (!validateServer.Check(raw)) {
		const error = Array.from(validateServer.Errors(raw))[0];
		const path =
			error.instancePath
				.replace(/^\//, "")
				.split("/")
				.map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"))
				.join(".") || "$";
		const message = error.message === "must be array" ? "Expected array" : error.message;
		return `Invalid MCP server declaration "${name}": ${path}: ${message}`;
	}
	const server = raw as McpServerDeclaration;
	if (server.type === "sse") return `Invalid MCP server declaration "${name}": ${MCP_SSE_UNSUPPORTED_PROBLEM}`;
	const endpointError = getServerEndpointValidationError({ mcpServers: { [name]: server } });
	if (endpointError) {
		return `Invalid MCP server declaration "${name}": ${endpointError}`;
	}
	return null;
}

export const defaultSettings: McpSettings = {
	outputGuard: { maxBytes: 50 * 1024, maxLines: 2000 },
	searchThreshold: 10,
	toolPrefix: "mcp",
};
