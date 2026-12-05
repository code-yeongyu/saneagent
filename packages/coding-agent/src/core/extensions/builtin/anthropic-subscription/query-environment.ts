import type { Api, Model } from "@earendil-works/pi-ai";
import { CLAUDE_SDK_OAUTH_API_ID } from "./api-id.ts";
import { claudeCodeMaxContextTokens, plannedContextWindow } from "./context-window.ts";
import type { Options } from "./sdk-boundary.ts";

const MCP_DESCRIPTION_LENGTH_VARIABLE = "CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH";
const MCP_DESCRIPTION_LENGTH = "16384";

export function claudeCodeInlineSettings(
	senpiOwnsCompaction: boolean,
	claudeAiConnectorsEnabled = false,
): NonNullable<Options["settings"]> {
	return {
		autoCompactEnabled: !senpiOwnsCompaction,
		...(claudeAiConnectorsEnabled ? {} : { disableClaudeAiConnectors: true }),
	};
}

export function claudeCodeQueryEnvironment(
	model: Model<Api>,
	senpiOwnsCompaction: boolean,
	hostEnvironment: NodeJS.ProcessEnv = process.env,
	claudeAiConnectorsEnabled = false,
): Record<string, string> {
	const environment: Record<string, string> = {};
	if (hostEnvironment[MCP_DESCRIPTION_LENGTH_VARIABLE] === undefined) {
		environment[MCP_DESCRIPTION_LENGTH_VARIABLE] = MCP_DESCRIPTION_LENGTH;
	}
	if (!claudeAiConnectorsEnabled) {
		environment.ENABLE_CLAUDEAI_MCP_SERVERS = "false";
	}
	if (senpiOwnsCompaction) {
		environment.CLAUDE_CODE_TOTAL_TOKENS_REMINDER = "off";
		environment.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(claudeCodeMaxContextTokens(plannedContextWindow(model)));
		environment.DISABLE_COMPACT = "1";
	}
	if (model.baseUrl !== CLAUDE_SDK_OAUTH_API_ID) environment.ANTHROPIC_BASE_URL = model.baseUrl;
	return environment;
}
