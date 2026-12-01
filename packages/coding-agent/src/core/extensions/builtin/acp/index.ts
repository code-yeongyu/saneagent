import { type Static, Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "../../types.ts";
import { loadAcpConfig } from "./config.ts";
import { ACP_DESCRIPTION, ACP_PROMPT_SNIPPET } from "./prompts.ts";
import { runAcpTask } from "./runner.ts";

const TOOL_NAME = "acp";

export const ACP_PARAMETERS = Type.Object({
	prompt: Type.String({
		description: "The complete, self-contained task for the agent, including any context it needs.",
	}),
	server: Type.Optional(
		Type.String({ description: "Name of the configured ACP server to use; defaults to the first enabled one." }),
	),
	timeout_ms: Type.Optional(
		Type.Number({
			minimum: 1,
			maximum: 2_147_483_647,
			description: "Per-call timeout in milliseconds; defaults to the server's timeoutMs.",
		}),
	),
});

/** What the `acp` tool reports about one completed turn. */
export interface AcpToolDetails {
	readonly server: string;
	readonly stopReason: string;
	/** ACP v1 `usage_update` fields. */
	readonly used?: number;
	readonly size?: number;
	/** `_meta` vendor token-count extension some agents send alongside the standard fields. */
	readonly promptTokens?: number;
	readonly completionTokens?: number;
	readonly totalTokens?: number;
}

/**
 * Registers the `acp` tool unconditionally, like the `mcp` builtin: extension factories must stay
 * pure, so server availability is resolved per call from `ctx` (agent dir, cwd, project trust),
 * and a call with no configured server fails with a readable error instead of a hidden tool.
 */
export default function acpExtension(pi: ExtensionAPI): void {
	pi.registerTool<typeof ACP_PARAMETERS, AcpToolDetails>({
		name: TOOL_NAME,
		label: "ACP Agent",
		description: ACP_DESCRIPTION,
		promptSnippet: ACP_PROMPT_SNIPPET,
		parameters: ACP_PARAMETERS,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const result = await runAcpTaskWithConfig(params, ctx, signal);
			return {
				content: [{ type: "text", text: result.text }],
				details: {
					server: result.server,
					stopReason: result.stopReason,
					used: result.used,
					size: result.size,
					promptTokens: result.promptTokens,
					completionTokens: result.completionTokens,
					totalTokens: result.totalTokens,
				},
			};
		},
	});
}

async function runAcpTaskWithConfig(
	params: Static<typeof ACP_PARAMETERS>,
	ctx: ExtensionContext,
	signal: AbortSignal | undefined,
) {
	const config = loadAcpConfig({ agentDir: ctx.agentDir, cwd: ctx.cwd, projectTrusted: ctx.isProjectTrusted() });
	if (config.servers.length === 0) {
		const hint = config.problems.length > 0 ? ` Config problems: ${config.problems.join("; ")}` : "";
		throw new Error(`No ACP servers configured. Add an "acp" tool server to acp.json.${hint}`);
	}
	return await runAcpTask(params, ctx, config.servers, signal, config.problems);
}
