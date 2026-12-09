function isClaudeOauthTokenName(name: string): boolean {
	return name === "CLAUDE_CODE_OAUTH_TOKEN" || /^CLAUDE_CODE_OAUTH_TOKEN_\d+$/.test(name);
}

const BARE_MODE = "CLAUDE_CODE_SIMPLE";

/**
 * Claude Code's bare mode (`claude --bare` sets it): Claude Code then authenticates only with `ANTHROPIC_API_KEY` or an
 * `apiKeyHelper` and never reads the OAuth login, so an inherited value silently takes the subscription away from every
 * lane (senpi#5132). Matched case-insensitively because Windows environment names are.
 */
export function withoutBareMode<Environment extends Record<string, string | undefined>>(
	parent: Environment,
): Environment {
	const environment = { ...parent };
	for (const name of Object.keys(environment)) {
		if (name.toUpperCase() === BARE_MODE) delete environment[name];
	}
	return environment;
}

/** Host API and gateway auth the ambient lane never hands Claude Code (senpi#1195), and bare mode (senpi#5132). */
const AMBIENT_STRIPPED = new Set([
	BARE_MODE,
	"ANTHROPIC_API_KEY",
	"ANTHROPIC_AUTH_TOKEN",
	"ANTHROPIC_BASE_URL",
	"ANTHROPIC_CUSTOM_HEADERS",
	"CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
	"CLAUDE_CODE_USE_GATEWAY",
]);

/** Host logins and cloud switches the managed lanes drop on top of the ambient strip. */
const MANAGED_STRIPPED = new Set(["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_USE_VERTEX"]);

/**
 * A copy of `parent` without the names `drop` matches. Names compare upper-cased: Windows environment names are
 * case-insensitive, so Claude Code there reads `anthropic_api_key` as `ANTHROPIC_API_KEY`, and a spread of
 * `process.env` no longer folds case for us.
 */
function withoutNames(parent: NodeJS.ProcessEnv, drop: (upperName: string) => boolean): NodeJS.ProcessEnv {
	const environment: NodeJS.ProcessEnv = {};
	for (const [name, value] of Object.entries(parent)) {
		if (!drop(name.toUpperCase())) environment[name] = value;
	}
	return environment;
}

export function hasRequestOauthToken(requestEnvironment: Record<string, string> | undefined): boolean {
	return Object.entries(requestEnvironment ?? {}).some(
		([name, value]) => isClaudeOauthTokenName(name) && Boolean(value),
	);
}

export function mergeRequestAuthEnvironment(
	hostEnvironment: NodeJS.ProcessEnv,
	requestEnvironment: Record<string, string> | undefined,
): NodeJS.ProcessEnv {
	const environment = { ...hostEnvironment };
	const requestTokens = Object.entries(requestEnvironment ?? {}).filter(([name]) => isClaudeOauthTokenName(name));
	if (requestTokens.length === 0) return environment;
	for (const name of Object.keys(environment)) {
		if (isClaudeOauthTokenName(name.toUpperCase())) delete environment[name];
	}
	for (const [name, value] of requestTokens) environment[name] = value;
	return environment;
}

/**
 * The ambient lane's child environment: the host's own Claude Code setup (its login, `CLAUDE_CODE_OAUTH_TOKEN`, the
 * Bedrock/Vertex/Foundry switches) minus the SENPI_* namespace and the host's API and gateway auth (an API-key descriptor and the gateway switch included). Claude Code prefers
 * an `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` over the claude.ai login, so a stale host key billed the key on
 * every subscription turn (senpi#1195). A host gateway URL and its headers go with them: kept without their
 * credential, the gateway would receive the claude.ai bearer. A models.json `baseUrl` is layered back by the lane's
 * own `options.env` (senpi#4765).
 */
export function stripAmbientAuthEnvironment(parent: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return withoutNames(parent, (name) => AMBIENT_STRIPPED.has(name) || name.startsWith("SENPI_"));
}

/** The managed lanes' child environment: the ambient strip, minus every host login and cloud switch as well. */
export function stripManagedAuthEnvironment(parent: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return withoutNames(
		stripAmbientAuthEnvironment(parent),
		(name) => MANAGED_STRIPPED.has(name) || isClaudeOauthTokenName(name),
	);
}
