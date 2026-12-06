import { type Static, Type } from "typebox";
import type { AgentToolUpdateCallback, ExtensionAPI, ExtensionContext } from "../../types.ts";
import { loadAcpConfig } from "./config.ts";
import { ACP_DESCRIPTION, ACP_PROMPT_SNIPPET } from "./prompts.ts";
import type { AcpSessionUpdate } from "./protocol.ts";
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

/**
 * What the `acp` tool reports: its progress while the turn runs, and the turn's
 * outcome once it settles.
 */
export type AcpToolDetails =
	| {
			/** The UI shows `activity` as the tool's working label. */
			readonly progress: { readonly activity: string; readonly startedAt: number };
	  }
	| {
			readonly server: string;
			readonly stopReason: string;
			/** ACP v1 `usage_update` fields. */
			readonly used?: number;
			readonly size?: number;
			/** `_meta` vendor token-count extension some agents send alongside the standard fields. */
			readonly promptTokens?: number;
			readonly completionTokens?: number;
			readonly totalTokens?: number;
	  };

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
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const result = await runAcpTaskWithConfig(params, ctx, signal, onUpdate);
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
	onUpdate: AgentToolUpdateCallback<AcpToolDetails> | undefined,
) {
	const config = loadAcpConfig({ agentDir: ctx.agentDir, cwd: ctx.cwd, projectTrusted: ctx.isProjectTrusted() });
	if (config.servers.length === 0) {
		const hint = config.problems.length > 0 ? ` Config problems: ${config.problems.join("; ")}` : "";
		throw new Error(`No ACP servers configured. Add an "acp" tool server to acp.json.${hint}`);
	}
	// The view is only worth building for a caller that reads the updates.
	return await runAcpTask(
		params,
		ctx,
		config.servers,
		signal,
		config.problems,
		onUpdate === undefined ? undefined : createLiveView(onUpdate),
	);
}

/**
 * Longest live view kept while the turn runs: the settled result carries the whole reply,
 * so the view only needs the agent's recent activity.
 */
const MAX_LIVE_VIEW_CHARS = 2_000;

/**
 * Turns the agent's `session/update` notifications into the tool's partial results: a
 * non-empty text chunk (the agent's thoughts or reply) and a tool call's start or
 * `completed`/`failed` status each add one. The view is the tail of what the agent produced,
 * at most `MAX_LIVE_VIEW_CHARS`: it grows until then, and the oldest text drops after.
 */
function createLiveView(
	onUpdate: AgentToolUpdateCallback<AcpToolDetails> | undefined,
): (update: AcpSessionUpdate) => void {
	const startedAt = Date.now();
	const toolTitles = new Map<string, string>();
	let text = "";
	return (update) => {
		let activity: string;
		const kind = update.sessionUpdate;
		if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
			const piece = update.content?.text;
			if (typeof piece !== "string" || piece.length === 0) return;
			text += piece;
			activity = kind === "agent_thought_chunk" ? "thinking" : "replying";
		} else if (kind === "tool_call" || kind === "tool_call_update") {
			const toolCallId = update.toolCallId ?? "";
			if (update.title !== undefined) toolTitles.set(toolCallId, update.title);
			const title = toolTitles.get(toolCallId) ?? toolCallId;
			// A call that has not settled yet adds nothing: its next line is the outcome.
			if (kind === "tool_call") text += ownLine(`[tool] ${title}`, text);
			else if (update.status === "completed" || update.status === "failed") {
				text += ownLine(`[tool] ${title} (${update.status})`, text);
				// Settled: the view must not keep one title per call a long turn ever made.
				toolTitles.delete(toolCallId);
			} else return;
			activity = title;
		} else return;
		if (text.length > MAX_LIVE_VIEW_CHARS) text = text.slice(-MAX_LIVE_VIEW_CHARS);
		onUpdate?.({ content: [{ type: "text", text }], details: { progress: { activity, startedAt } } });
	};
}

/** `line` on its own row at the end of `text`, which may stop mid-sentence. */
function ownLine(line: string, text: string): string {
	return `${text.length > 0 && !text.endsWith("\n") ? "\n" : ""}${line}\n`;
}
