import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Model,
	type SimpleStreamOptions,
	type ToolCall,
	type TranscriptContext,
	createAssistantMessageEventStream,
	getCurrentSystemPrompt,
} from "@earendil-works/pi-ai";
import { existsSync } from "node:fs";
import { getAgentDir } from "../../../../config.ts";
import { type AcpConfigOption, runAcpTask, type AcpTaskResult } from "../acp/runner.ts";
import { AcpTimeoutError } from "../acp/protocol.ts";
import { createLiveView } from "./live-view.ts";
import { activeTools, buildTask, renderConversation } from "./prompt.ts";
import {
	ATTEMPT_TIMEOUT_CORRECTION,
	firstCorrection,
	isWastedReply,
	parseToolReply,
	TOOL_PROTOCOL_CORRECTIONS,
} from "./protocol.ts";
import {
	ensureVibeHome,
	isExecutableFile,
	resolveVibeAcp,
	VibeAcpNotInstalledError,
	vibeConfigToml,
	vibeCredentialStore,
	vibeHomeFor,
	vibeServer,
} from "./vibe.ts";

/**
 * The lane's time bounds. One attempt is one ACP session and prompt: healthy attempts on
 * 2026-12-05 never exceeded 90 s in any lane, while everything at or above ~120 s was a stalled
 * model stream or thrash on refused tools, so an attempt is cancelled and reaped at its deadline
 * and retried once. The turn budget caps the whole host turn (first reply, corrections, and each
 * one's retry): uncapped, the worst case was 5 replies x 2 attempts x the deadline.
 */
export interface MistralSubBudget {
	/** Deadline for one attempt. */
	readonly attemptDeadlineMs: number;
	/** Cap on one whole host turn. */
	readonly turnBudgetMs: number;
	/** An attempt that could not finish in the budget left is not started. */
	readonly minAttemptMs: number;
}

export const DEFAULT_MISTRAL_SUB_BUDGET: MistralSubBudget = {
	attemptDeadlineMs: 120_000,
	turnBudgetMs: 300_000,
	minAttemptMs: 20_000,
};

/**
 * Caps the agent's own model/tool iterations for one prompt. A healthy turn is one reply with
 * TOOL_CALL lines (tools run on the host); eight leaves room for the agent's housekeeping
 * iterations while cutting off one that thrashes on its refused built-ins (observed: 154 denied
 * bash calls in one 420 s turn).
 */
export const MAX_AGENT_TURNS = 8;

/** Pins the session's model, so an unknown id is refused by the agent instead of silently swapped, and caps its iterations. */
function configOptionsFor(modelId: string): AcpConfigOption[] {
	return [
		{ configId: "model", value: modelId },
		{ configId: "max_turns", value: String(MAX_AGENT_TURNS) },
	];
}

function nonEmpty(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
}

/** Everything a turn needs that is resolved once per request: the agent binary, the model's home, and the server to spawn. */
export interface MistralSubAgent {
	readonly bin: string;
	readonly home: string;
	readonly server: ReturnType<typeof vibeServer>;
}

/**
 * Resolves the lane's agent for one model: `vibe-acp` (override or PATH), the model's home under
 * the agent dir (created on demand), and the login the home links to. Fails with a readable
 * error when the binary is missing; Vibe resolves its own login after spawning.
 */
export async function resolveMistralSubAgent(
	modelId: string,
	env: (name: string) => string | undefined = (name) => process.env[name],
	agentDir: string = getAgentDir(),
): Promise<MistralSubAgent> {
	const bin = await resolveVibeAcp({ env, isExecutableFile });
	if (bin === undefined) throw new VibeAcpNotInstalledError();
	const store = vibeCredentialStore(env);
	const apiKey = nonEmpty(env("MISTRAL_API_KEY"));
	const storeExists = existsSync(store);
	const home = vibeHomeFor(agentDir, modelId);
	ensureVibeHome(home, vibeConfigToml(modelId), storeExists ? store : undefined);
	return { bin, home, server: vibeServer({ bin, home, modelId, apiKey }, env) };
}

/** A turn that settled without tool calls is a completed answer: the abort path goes through the error event instead. */
function mapStopReason(stopReason: string): "stop" | "length" {
	return stopReason === "max_tokens" ? "length" : "stop";
}

/**
 * One host turn on the Mistral Vibe harness: the transcript becomes one prompt (system prompt,
 * tool list, replayed conversation), the agent replies with TOOL_CALL lines the host runs, and
 * every `session/update` streams into a thinking block as it arrives. A reply the host can act
 * on neither as a call nor as an answer is corrected, a timed-out attempt is retried once, and
 * the whole turn is bounded by `budget`.
 */
export function streamMistralSub(
	model: Model<Api>,
	context: TranscriptContext,
	options?: SimpleStreamOptions,
	budget: MistralSubBudget = DEFAULT_MISTRAL_SUB_BUDGET,
): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	void (async () => {
		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "pending",
			timestamp: Date.now(),
		};
		const credential = process.env.MISTRAL_API_KEY;
		const view = createLiveView(stream, output, {
			credential,
			onTransportActivity: options?.onTransportActivity,
		});
		try {
			stream.push({ type: "start", partial: output });
			const { server } = await resolveMistralSubAgent(model.id, (name) =>
				name === "MISTRAL_API_KEY" ? credential : process.env[name],
			);
			const servers = [server];
			const tools = activeTools(context);
			const rendered = renderConversation(context.messages);
			const task = buildTask(getCurrentSystemPrompt(context.messages), rendered, tools);
			const configOptions = configOptionsFor(model.id);
			const turnStartedAt = Date.now();
			const turnBudgetLeft = (): number => budget.turnBudgetMs - (Date.now() - turnStartedAt);
			const runTurn = async (prompt: string): Promise<AcpTaskResult> => {
				// A timed-out attempt is cancelled and reaped inside runAcpTask; it gets one fresh
				// process with the same prompt plus a note about the cut-off, announced only once the
				// budget check above lets it start. A host abort is not a timeout and propagates at once.
				let previousTimeout: AcpTimeoutError | undefined;
				for (;;) {
					options?.onTransportActivity?.();
					const left = turnBudgetLeft();
					if (left < budget.minAttemptMs) {
						throw new Error(
							`mistral-sub: the ${String(budget.turnBudgetMs / 1000)} s turn budget is spent (vibe kept stalling or replying without a usable TOOL_CALL line)`,
						);
					}
					if (previousTimeout !== undefined) {
						const detail =
							previousTimeout.operation === "ACP task"
								? `no reply within ${String(previousTimeout.timeoutMs / 1000)} s`
								: previousTimeout.message;
						view.note(`\n\n[lane] ${detail}; retrying once with a fresh vibe process`);
					}
					view.beginAttempt();
					try {
						const attemptPrompt = previousTimeout === undefined ? prompt : prompt + ATTEMPT_TIMEOUT_CORRECTION;
						const result = await runAcpTask(
							{
								prompt: attemptPrompt,
								server: server.name,
								configOptions,
								timeout_ms: Math.min(budget.attemptDeadlineMs, left),
							},
							{ cwd: process.cwd() },
							servers,
							options?.signal,
							undefined,
							view.onUpdate,
						);
						return result;
					} catch (error) {
						if (previousTimeout !== undefined || !(error instanceof AcpTimeoutError) || options?.signal?.aborted)
							throw error;
						previousTimeout = error;
					}
				}
			};
			let result = await runTurn(task);
			let parsed = parseToolReply(result.text, tools, view.maskArguments);
			// A wasted reply gets corrective retries, each blunter than the last, so the turn is
			// not lost. A reply that carries a parsed call is never discarded, whatever else it says.
			const wasted = (): boolean =>
				isWastedReply(parsed, { tools, lastRole: rendered.lastRole, agentToolCalls: view.agentToolCalls });
			let corrections = 0;
			for (const correction of tools.length === 0 ? [] : TOOL_PROTOCOL_CORRECTIONS) {
				if (!wasted()) break;
				if (turnBudgetLeft() < budget.minAttemptMs) break;
				// The first correction names the defect the reply had; the rest escalate generically.
				const fix = corrections === 0 ? firstCorrection(parsed) : correction;
				corrections++;
				view.note(`\n\n[lane] reply had no usable TOOL_CALL line; correction ${String(corrections)}`);
				result = await runTurn(task + fix);
				parsed = parseToolReply(result.text, tools, view.maskArguments);
			}
			// Still nothing the host can act on after every correction: end the turn loudly
			// instead of settling an empty or unparsable reply.
			if (wasted()) {
				if (tools.length === 0)
					throw new Error("mistral-sub: the model returned an empty reply with tools disabled");
				throw new Error(
					`mistral-sub: the model replied ${String(corrections + 1)} times without a usable TOOL_CALL line or an answer (last reply: ${JSON.stringify(view.mask(result.text).trim().slice(0, 200))})`,
				);
			}

			view.close();
			const { calls: toolCalls, text: prose } = parsed;
			const text = view.mask(prose);
			if (text.length > 0) {
				output.content.push({ type: "text", text });
				const contentIndex = output.content.length - 1;
				stream.push({ type: "text_start", contentIndex, partial: output });
				stream.push({ type: "text_delta", contentIndex, delta: text, partial: output });
				stream.push({ type: "text_end", contentIndex, content: text, partial: output });
			}
			for (const call of toolCalls) {
				const toolCall: ToolCall = { type: "toolCall", id: call.id, name: call.name, arguments: call.arguments };
				output.content.push(toolCall);
				const contentIndex = output.content.length - 1;
				stream.push({ type: "toolcall_start", contentIndex, partial: output });
				stream.push({
					type: "toolcall_delta",
					contentIndex,
					delta: JSON.stringify(call.arguments),
					partial: output,
				});
				stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: output });
			}
			const inputTokens = result.promptTokens ?? 0;
			const outputTokens = result.completionTokens ?? 0;
			output.usage = {
				input: inputTokens,
				output: outputTokens,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: inputTokens + outputTokens,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			};
			output.stopReason = toolCalls.length > 0 ? "toolUse" : mapStopReason(result.stopReason);
			stream.push({ type: "done", reason: output.stopReason, message: output });
			stream.end();
		} catch (error) {
			// The agent's own error text is kept verbatim (quota and rate-limit messages
			// included) so the retry-fallback classifier can read it.
			view.close();
			output.stopReason = options?.signal?.aborted ? "aborted" : "error";
			output.errorMessage = view.mask(error instanceof Error ? error.message : JSON.stringify(error));
			stream.push({ type: "error", reason: output.stopReason, error: output });
			stream.end();
		}
	})();
	return stream;
}
