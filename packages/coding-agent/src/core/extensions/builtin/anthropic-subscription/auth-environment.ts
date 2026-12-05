function isClaudeOauthTokenName(name: string): boolean {
	return name === "CLAUDE_CODE_OAUTH_TOKEN" || /^CLAUDE_CODE_OAUTH_TOKEN_\d+$/.test(name);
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
		if (isClaudeOauthTokenName(name)) delete environment[name];
	}
	for (const [name, value] of requestTokens) environment[name] = value;
	return environment;
}

/**
 * The ambient lane's child environment: the host's own Claude Code setup (its login, `CLAUDE_CODE_OAUTH_TOKEN`, the
 * Bedrock/Vertex/Foundry switches) minus the SENPI_* namespace and the host's API and gateway auth. Claude Code prefers
 * an `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` over the claude.ai login, so a stale host key billed the key on
 * every subscription turn (senpi#1195). A host gateway URL and its headers go with them: kept without their
 * credential, the gateway would receive the claude.ai bearer. A models.json `baseUrl` is layered back by the lane's
 * own `options.env` (senpi#4765).
 */
export function stripAmbientAuthEnvironment(parent: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const {
		ANTHROPIC_API_KEY: _apiKey,
		ANTHROPIC_AUTH_TOKEN: _authToken,
		ANTHROPIC_BASE_URL: _gateway,
		ANTHROPIC_CUSTOM_HEADERS: _customHeaders,
		...environment
	} = parent;
	for (const name of Object.keys(environment)) {
		if (name.startsWith("SENPI_")) delete environment[name];
	}
	return environment;
}

/** The managed lanes' child environment: the ambient strip, minus every host login and cloud switch as well. */
export function stripManagedAuthEnvironment(parent: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const {
		CLAUDE_CODE_OAUTH_TOKEN: _oauthToken,
		CLAUDE_CODE_USE_BEDROCK: _bedrock,
		CLAUDE_CODE_USE_FOUNDRY: _foundry,
		CLAUDE_CODE_USE_GATEWAY: _gatewayMode,
		CLAUDE_CODE_USE_VERTEX: _vertex,
		...environment
	} = stripAmbientAuthEnvironment(parent);
	for (const name of Object.keys(environment)) {
		if (/^CLAUDE_CODE_OAUTH_TOKEN_\d+$/.test(name)) delete environment[name];
	}
	return environment;
}
