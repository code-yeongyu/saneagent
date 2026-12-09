import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Model,
	type SimpleStreamOptions,
	type TranscriptContext,
	createAssistantMessageEventStream,
	getCurrentSystemPrompt,
} from "@earendil-works/pi-ai";
import { existsSync } from "node:fs";
import { getAgentDir } from "../../../../config.ts";
import { type AcpConfigOption, runAcpTask } from "../acp/runner.ts";
import { type AcpSettlementFault, AcpTimeoutError, hasUnconfirmedAcpChild } from "../acp/protocol.ts";
import { acpClock, type AcpClock } from "../acp/settlement-clock.ts";
import { collectAttempt } from "./collector.ts";
import { activeTools, buildTask, renderConversation } from "./prompt.ts";
import { correctionFor, type ReplyDecision } from "./protocol.ts";
import { credentialMask } from "./redaction.ts";
import { type SettlementCause, SettlementFailure, sealSettlement } from "./seal.ts";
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
	readonly clock?: AcpClock;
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

function stopFailure(stop: string): SettlementCause {
	if (stop === "cancelled" || stop === "max_tokens" || stop === "max_turn_requests") return stop;
	return stop === "refusal" ? "peer_refusal" : "unknown_stop";
}

export function streamMistralSub(
	model: Model<Api>,
	context: TranscriptContext,
	options?: SimpleStreamOptions,
	budget: MistralSubBudget = DEFAULT_MISTRAL_SUB_BUDGET,
): AssistantMessageEventStream {
	const clock = budget.clock ?? acpClock;
	const requestCutoff = clock.now() + budget.turnBudgetMs;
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
		const mask = credentialMask(credential);
		const signal = options?.signal;
		const checkAbort = (): void => {
			if (signal?.aborted) throw new SettlementFailure("cancelled");
		};
		const admit = (): void => {
			checkAbort();
			if (hasUnconfirmedAcpChild()) throw new SettlementFailure("cleanup_unconfirmed");
			if (requestCutoff - clock.now() < budget.minAttemptMs) throw new SettlementFailure("budget");
		};
		try {
			stream.push({ type: "start", partial: structuredClone(output) });
			admit();
			const { server } = await resolveMistralSubAgent(model.id, (name) =>
				name === "MISTRAL_API_KEY" ? credential : process.env[name],
			);
			const servers = [server];
			const tools = activeTools(context);
			const rendered = renderConversation(context.messages);
			const task = buildTask(getCurrentSystemPrompt(context.messages), rendered, tools);
			const configOptions = configOptionsFor(model.id);
			const names = new Set(tools.map((tool) => tool.name));
			const runSlot = async (prompt: string, slot: number): Promise<{ decision: ReplyDecision; cutoff: number }> => {
				for (let attempt = 1; ; attempt++) {
					admit();
					const start = clock.now();
					const cutoff = Math.min(requestCutoff, start + budget.attemptDeadlineMs);
					const collector = collectAttempt(names);
					let stop: string | undefined;
					let fault: AcpSettlementFault | undefined;
					let noExit = false;
					let malformed = false;
					let transport: unknown;
					try {
						await runAcpTask(
							{ prompt, server: server.name, configOptions, timeout_ms: cutoff - start },
							{ cwd: process.cwd() },
							servers,
							signal,
							undefined,
							undefined,
							{
								clock,
								cutoff,
								signal,
								collectGeneric: false,
								beforeSpawn: () => {
									admit();
									if (clock.now() >= cutoff) throw new SettlementFailure("budget");
								},
								onSpawn: () => {
									options?.onTransportActivity?.();
									const content = mask.mask(`Vibe request ${slot}.${attempt}`);
									const contentIndex = output.content.push({ type: "thinking", thinking: content }) - 1;
									stream.push({ type: "thinking_start", contentIndex, partial: structuredClone(output) });
									stream.push({
										type: "thinking_end",
										contentIndex,
										content,
										partial: structuredClone(output),
									});
								},
								onMatchingUpdate: (update) => {
									options?.onTransportActivity?.();
									collector.update(update);
								},
								onPromptResult: (value) => {
									stop = value;
								},
								onFault: (value) => {
									if (value === "cleanup_unconfirmed") noExit = true;
									else if (value === "malformed_rpc_response") malformed = true;
									else fault ??= value;
									collector.discard();
								},
							},
						);
					} catch (error) {
						transport = error;
					}
					output.usage.input += collector.usage.input;
					output.usage.output += collector.usage.output;
					output.usage.totalTokens = output.usage.input + output.usage.output;
					checkAbort();
					if (stop !== undefined && stop !== "end_turn") throw new SettlementFailure(stopFailure(stop));
					if (malformed) throw new SettlementFailure("malformed_rpc_response");
					if (fault !== undefined) throw new SettlementFailure(fault);
					if (collector.overflow) throw new SettlementFailure("overflow");
					if (noExit) throw new SettlementFailure("cleanup_unconfirmed");
					if (transport !== undefined && !(transport instanceof AcpTimeoutError)) throw transport;
					if (transport instanceof AcpTimeoutError || clock.now() >= cutoff) {
						if (attempt === 1) continue;
						throw transport ?? new AcpTimeoutError("ACP task", cutoff - start);
					}
					if (stop !== "end_turn") throw new SettlementFailure("unknown_stop");
					return { decision: collector.settle(mask.maskArguments), cutoff };
				}
			};
			let { decision, cutoff } = await runSlot(task, 1);
			if (decision.kind === "reject") {
				if (tools.length === 0) throw new SettlementFailure("empty_no_tools");
				({ decision, cutoff } = await runSlot(task + correctionFor(decision.reason), 2));
				if (decision.kind === "reject") throw new SettlementFailure("invalid_reply");
			}
			const firstBlock = output.content.length;
			if (decision.kind === "answer") {
				output.content.push({ type: "text", text: mask.mask(decision.body) });
				output.stopReason = "stop";
			} else {
				for (const call of decision.calls) {
					output.content.push({ type: "toolCall", id: `call-${crypto.randomUUID()}`, ...call });
				}
				output.stopReason = "toolUse";
			}
			checkAbort();
			if (clock.now() >= cutoff) {
				output.content.length = firstBlock;
				throw new SettlementFailure("budget");
			}
			sealSettlement(output, { clock, cutoff });
			if (decision.kind === "answer") {
				const text = mask.mask(decision.body);
				const contentIndex = firstBlock;
				stream.push({ type: "text_start", contentIndex, partial: structuredClone(output) });
				stream.push({ type: "text_delta", contentIndex, delta: text, partial: structuredClone(output) });
				stream.push({ type: "text_end", contentIndex, content: text, partial: structuredClone(output) });
			}
			for (let contentIndex = firstBlock; contentIndex < output.content.length; contentIndex++) {
				const toolCall = output.content[contentIndex];
				if (toolCall?.type !== "toolCall") continue;
				stream.push({ type: "toolcall_start", contentIndex, partial: structuredClone(output) });
				stream.push({
					type: "toolcall_delta",
					contentIndex,
					delta: JSON.stringify(toolCall.arguments),
					partial: structuredClone(output),
				});
				stream.push({
					type: "toolcall_end",
					contentIndex,
					toolCall: structuredClone(toolCall),
					partial: structuredClone(output),
				});
			}
			stream.push({ type: "done", reason: output.stopReason, message: output });
			stream.end();
		} catch (error) {
			const failure = signal?.aborted ? new SettlementFailure("cancelled") : error;
			output.content = output.content.filter((block) => block.type === "thinking");
			output.stopReason =
				failure instanceof SettlementFailure && failure.cause === "cancelled" ? "aborted" : "error";
			if (failure instanceof SettlementFailure) output.failureSource = "local";
			output.errorMessage = mask.mask(failure instanceof Error ? failure.message : "ACP transport failure");
			stream.push({ type: "error", reason: output.stopReason, error: output });
			stream.end();
		}
	})();
	return stream;
}
