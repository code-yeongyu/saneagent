/**
 * Agent loop that works with AgentMessage throughout.
 * Transforms to Message[] only at the LLM call boundary.
 */

import { AssistantCommitError } from "./step-commit.ts";
import {
	type AssistantMessage,
	type AssistantMessageEventStream,
	type AssistantProgress,
	type AssistantRecord,
	assistantRecords,
	carryAssistantCapture,
	clampThinkingLevel,
	getAssistantCapture,
	type Context,
	type CursorExecResolvedCarrier,
	createInitialSystemMessage,
	EventStream,
	getCurrentTools,
	getToolStateChanges,
	isCursorExecResolved,
	isAssistantProgress,
	normalizeContext,
	sendsTransportKeepAlives,
	type SystemMessage,
	supportsAllowedToolChoice,
	type Tool,
	type ToolResultMessage,
	type ToolStateChanges,
	type TranscriptContext,
	usageAtPush,
	validateToolArguments,
} from "@earendil-works/pi-ai";
import {
	createTerminalFailureAssistantMessage,
	isStreamIdleTimeoutError,
	normalizeTerminalAssistantMessage,
	settleStopReason,
	shouldFinalizeIdleAsStop,
	shouldTerminateAssistantTurn,
} from "./assistant-terminal-state.ts";
import { createResponseTimingRecorder } from "./response-timing.ts";
import { type InternalLoopConfig, internalProgressSink } from "./internal-events.ts";
import { getDefaultStreamFn, withEmptyAssistantRecovery } from "./stream-fn.ts";
import { createTransportLiveness, StreamKeepAliveTimeoutError, type TransportLiveness } from "./stream-keepalive.ts";
import { prepareAgentToolCallArguments } from "./tool-arguments.ts";
import { StreamTransportSilentError, type TransportSilenceWatch, watchTransportSilence } from "./transport-silence.ts";
import { withToolNameCorrection } from "./tool-name-alias.ts";
import { createPreparedToolHost } from "./execution/prepared/pipeline-prepared.ts";
import { BatchStoreMissingError, PreflightCarryMissingError, type ToolHost } from "./execution/tool-host.ts";
import {
	createErrorToolResult,
	createToolResultMessage,
	emitToolExecutionEnd,
	emitToolResultMessage,
} from "./execution/tool-outcome-events.ts";
import type {
	AgentContext,
	AgentEvent,
	AgentLoopConfig,
	AgentLoopTurnUpdate,
	AgentMessage,
	AgentRequestUpdate,
	AgentTool,
	AgentToolCall,
	AgentToolCallOutcome,
	AgentToolResult,
	PrepareNextTurnContext,
	StreamFn,
} from "./types.ts";

export type AgentEventSink = (event: AgentEvent) => Promise<void> | void;

/**
 * Start an agent loop with a new prompt message.
 * The prompt is added to the context and events are emitted for it.
 */
export function agentLoop(
	prompts: AgentMessage[],
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): EventStream<AgentEvent, AgentMessage[]> {
	const stream = createAgentStream();

	void runAgentLoop(
		prompts,
		context,
		config,
		async (event) => {
			stream.push(event);
		},
		signal,
		streamFn,
	).then((messages) => {
		stream.end(messages);
	});

	return stream;
}

/**
 * Continue an agent loop from the current context without adding a new message.
 * Used for retries - context already has user message or tool results.
 *
 * **Important:** The last message in context must convert to a `user` or `toolResult` message
 * via `convertToLlm`. If it doesn't, the LLM provider will reject the request.
 * This cannot be validated here since `convertToLlm` is only called once per turn.
 */
export function agentLoopContinue(
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): EventStream<AgentEvent, AgentMessage[]> {
	if (context.messages.length === 0) {
		throw new Error("Cannot continue: no messages in context");
	}

	if (context.messages[context.messages.length - 1].role === "assistant") {
		throw new Error("Cannot continue from message role: assistant");
	}

	const stream = createAgentStream();

	void runAgentLoopContinue(
		context,
		config,
		async (event) => {
			stream.push(event);
		},
		signal,
		streamFn,
	).then((messages) => {
		stream.end(messages);
	});

	return stream;
}

export async function runAgentLoop(
	prompts: AgentMessage[],
	context: AgentContext,
	config: AgentLoopConfig,
	emit: AgentEventSink,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): Promise<AgentMessage[]> {
	const initialMessages = declareToolChanges(context, prompts, config.model);
	const newMessages: AgentMessage[] = [...initialMessages];
	const currentContext: AgentContext = {
		...context,
		messages: [...context.messages, ...initialMessages],
	};

	await emit({ type: "agent_start" });
	await emit({ type: "turn_start" });
	for (const message of initialMessages) {
		await emit({ type: "message_start", message });
		await emit({ type: "message_end", message });
	}

	await runLoop(currentContext, newMessages, config, signal, emit, streamFn ?? getDefaultStreamFn());
	return newMessages;
}

export async function runAgentLoopContinue(
	context: AgentContext,
	config: AgentLoopConfig,
	emit: AgentEventSink,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): Promise<AgentMessage[]> {
	if (context.messages.length === 0) {
		throw new Error("Cannot continue: no messages in context");
	}

	if (context.messages[context.messages.length - 1].role === "assistant") {
		throw new Error("Cannot continue from message role: assistant");
	}

	const newMessages: AgentMessage[] = [];
	const currentContext: AgentContext = { ...context };

	await emit({ type: "agent_start" });
	await emit({ type: "turn_start" });

	await runLoop(currentContext, newMessages, config, signal, emit, streamFn ?? getDefaultStreamFn());
	return newMessages;
}

function createAgentStream(): EventStream<AgentEvent, AgentMessage[]> {
	return new EventStream<AgentEvent, AgentMessage[]>(
		(event: AgentEvent) => event.type === "agent_end",
		(event: AgentEvent) => (event.type === "agent_end" ? event.messages : []),
	);
}

class StreamIdleTimeoutError extends Error {
	constructor(timeoutMs: number) {
		super(`Idle timeout waiting for provider stream after ${timeoutMs}ms`);
		this.name = "StreamIdleTimeoutError";
	}
}

// The wording must keep matching the retryable-error classifier
// ("timed out" in packages/ai/src/utils/retry.ts) so a dead stream start is
// retried instead of dead-ending the session.
export class StreamStartTimeoutError extends Error {
	constructor(timeoutMs: number) {
		super(
			`Provider stream start timed out after ${timeoutMs}ms (raise streamStartTimeoutMs: retry.provider.streamStartTimeoutMs in senpi settings; 0 disables)`,
		);
		this.name = "StreamStartTimeoutError";
	}
}

/**
 * Main loop logic shared by agentLoop and agentLoopContinue.
 */
async function runLoop(
	initialContext: AgentContext,
	newMessages: AgentMessage[],
	initialConfig: InternalLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
	streamFunction: StreamFn,
): Promise<void> {
	let currentContext = initialContext;
	let config: InternalLoopConfig = {
		...initialConfig,
		executionScope: initialConfig.executionScope ?? { id: crypto.randomUUID(), root: "" },
	};
	let firstTurn = true;
	let firstProviderRequest = true;
	let drainedTerminatingQueue: "steering" | "followUp" | undefined;
	let turnStartAlreadyEmitted = false;
	// Set by a `finishTurn` `{ action: "continue" }`; cleared once a natural request is scheduled.
	let explicitContinuation = false;
	// Messages from `prepareNextTurn`, appended before the next provider request.
	let preparedMessages: AgentMessage[] = [];
	// Which queue the current pendingMessages were drained from, so consumption is committed against it.
	let pendingSource: "steering" | "followUp" = "steering";
	const drainSteering = async (): Promise<AgentMessage[]> => {
		pendingSource = "steering";
		return (await config.getSteeringMessages?.()) || [];
	};
	const drainFollowUp = async (): Promise<AgentMessage[]> => {
		pendingSource = "followUp";
		return (await config.getFollowUpMessages?.()) || [];
	};
	const refreshTerminatingQueueDrain = async (): Promise<void> => {
		if (!drainedTerminatingQueue || !config.restorePendingMessages) return;
		await config.restorePendingMessages(drainedTerminatingQueue, pendingMessages);
		pendingMessages = await drainSteering();
		drainedTerminatingQueue = pendingMessages.length > 0 ? "steering" : undefined;
		if (pendingMessages.length === 0) {
			pendingMessages = await drainFollowUp();
			drainedTerminatingQueue = pendingMessages.length > 0 ? "followUp" : undefined;
		}
	};
	// Check for steering messages at start (user may have typed while waiting)
	let pendingMessages: AgentMessage[] = await drainSteering();
	// Follow-ups an error-ended run parked are taken here, so this run writes them even if its request fails.
	if (pendingMessages.length === 0 && config.takeFollowUpsAtStart) pendingMessages = await drainFollowUp();

	// Outer loop: continues when queued follow-up messages arrive after agent would stop
	while (true) {
		let hasMoreToolCalls = true;

		// Inner loop: process tool calls and steering messages
		while (hasMoreToolCalls || pendingMessages.length > 0) {
			if (turnStartAlreadyEmitted) {
				turnStartAlreadyEmitted = false;
			} else if (!firstTurn) {
				await emit({ type: "turn_start" });
			} else {
				firstTurn = false;
			}
			if (drainedTerminatingQueue) {
				await refreshTerminatingQueueDrain();
				if (pendingMessages.length === 0 && !explicitContinuation) {
					await emit({ type: "agent_end", messages: newMessages });
					return;
				}
				drainedTerminatingQueue = undefined;
			}

			// Commit the queued messages' consumption before any of them reaches the context or a provider;
			// a rejected commit restores them and fails this attempt.
			if (pendingMessages.length > 0 && config.commitQueuedConsumption) {
				try {
					await config.commitQueuedConsumption(pendingSource, pendingMessages);
				} catch (error) {
					await config.restorePendingMessages?.(pendingSource, pendingMessages);
					throw error;
				}
			}

			// Process prepared and queued messages before the next assistant response.
			for (const message of declareToolChanges(
				currentContext,
				[...preparedMessages, ...pendingMessages],
				config.model,
			)) {
				await emit({ type: "message_start", message });
				await emit({ type: "message_end", message });
				currentContext.messages.push(message);
				newMessages.push(message);
			}
			preparedMessages = [];
			pendingMessages = [];

			const requestUpdate = await config.prepareRequest?.(
				{
					context: currentContext,
					model: config.model,
					thinkingLevel: config.reasoning ?? "off",
				},
				signal,
			);
			if (requestUpdate) {
				currentContext = requestUpdate.context ?? currentContext;
				config = applyLoopUpdate(config, requestUpdate);
			}

			// Stream assistant response
			const isInitialProviderRequest = firstProviderRequest;
			firstProviderRequest = false;
			const requestConfig = isInitialProviderRequest
				? {
						...config,
						timeoutMs: config.initialRequestTimeoutMs ?? config.timeoutMs,
						streamStartTimeoutMs: config.initialRequestStreamStartTimeoutMs ?? config.streamStartTimeoutMs,
					}
				: config;
			const streamed = await streamAssistantResponse(
				currentContext,
				requestConfig,
				signal,
				emit,
				withEmptyAssistantRecovery(requestConfig.model, streamFunction),
				isInitialProviderRequest ? config.timeoutMs : requestConfig.timeoutMs,
			);
			const message = streamed.message;
			const providerToolResults = streamed.providerToolResults;
			newMessages.push(message);
			const toolResults: ToolResultMessage[] = [];
			for (const result of providerToolResults) {
				await emit({ type: "message_start", message: result });
				await emit({ type: "message_end", message: result });
				currentContext.messages.push(result);
				newMessages.push(result);
				toolResults.push(result);
			}
			if (config.commitStep) await config.commitStep({ message, providerToolResults });

			if (shouldTerminateAssistantTurn(message)) {
				// Hard exit: the decision is ignored, but the hook still sees the finished turn before turn_end.
				await config.finishTurn?.({ message, toolResults, context: currentContext, newMessages }, signal);
				await emit({ type: "turn_end", message, toolResults });
				await emit({ type: "agent_end", messages: newMessages });
				return;
			}

			// Check for tool calls
			const toolCalls = message.content.filter(
				(c): c is AgentToolCall => c.type === "toolCall" && !isCursorExecResolved(c as CursorExecResolvedCarrier),
			);

			hasMoreToolCalls = false;
			let toolBatchTerminated = false;
			const settlement = config.assistantSettlement;
			const protectedBatch = toolCalls.length > 0 && settlement?.protects(message.provider);
			if (toolCalls.length > 0) {
				let toolMessage = message;
				if (protectedBatch && settlement) {
					try {
						toolMessage = settlement.takeAction(message);
					} catch (error) {
						throw new AssistantCommitError(error);
					}
				}
				// A "length" stop means the output was cut off by the token limit, so
				// every tool call in the message may carry truncated arguments. Fail
				// them all instead of executing potentially borked calls.
				const executedToolBatch =
					message.stopReason === "length"
						? await failToolCallsFromTruncatedMessage(toolCalls, emit)
						: await executeToolCalls(
								currentContext,
								toolMessage,
								config,
								signal,
								protectedBatch && settlement ? settleResults(settlement, emit) : emit,
							);
				toolResults.push(...executedToolBatch.messages);
				toolBatchTerminated = executedToolBatch.terminate;
				hasMoreToolCalls = !executedToolBatch.terminate;

				for (const result of executedToolBatch.messages) {
					currentContext.messages.push(result);
					newMessages.push(result);
				}
			}

			const nextTurnContext: PrepareNextTurnContext = {
				message,
				toolResults,
				context: currentContext,
				newMessages,
			};
			const decision = await config.finishTurn?.(nextTurnContext, signal);
			const batchTerminal = async (ending: boolean): Promise<AssistantMessage | undefined> => {
				if (!protectedBatch) return undefined;
				try {
					return await settlement?.completeBatch(nextTurnContext, ending, signal);
				} catch (error) {
					throw new AssistantCommitError(error);
				}
			};
			const finishWithLocalTerminal = async (terminal: AssistantMessage): Promise<void> => {
				await emit({ type: "turn_start" });
				const committed =
					(await settlement?.commit(terminal, signal).catch((error: unknown) => {
						throw new AssistantCommitError(error);
					})) ?? terminal;
				await emit({ type: "message_start", message: committed });
				currentContext.messages.push(committed);
				newMessages.push(committed);
				await emit({ type: "message_end", message: committed });
				if (config.commitStep) await config.commitStep({ message: committed, providerToolResults: [] });
				await config.finishTurn?.(
					{ message: committed, toolResults: [], context: currentContext, newMessages },
					signal,
				);
				await emit({ type: "turn_end", message: committed, toolResults: [] });
				await emit({ type: "agent_end", messages: newMessages });
			};
			const terminal = await batchTerminal(
				toolBatchTerminated || decision?.action === "end" || signal?.aborted === true,
			);
			await emit({ type: "turn_end", message, toolResults });
			if (terminal !== undefined) {
				await finishWithLocalTerminal(terminal);
				return;
			}
			if (signal?.aborted) {
				await emit({ type: "agent_end", messages: newMessages });
				return;
			}

			if (decision?.action === "end") {
				await emit({ type: "agent_end", messages: newMessages });
				return;
			}
			explicitContinuation = decision?.action === "continue";
			if (toolBatchTerminated) {
				pendingMessages = await drainSteering();
				if (pendingMessages.length > 0) drainedTerminatingQueue = "steering";
				if (pendingMessages.length === 0) {
					pendingMessages = await drainFollowUp();
					if (pendingMessages.length > 0) drainedTerminatingQueue = "followUp";
				}
				if (pendingMessages.length === 0 && !explicitContinuation) {
					await emit({ type: "agent_end", messages: newMessages });
					return;
				}
				if (pendingMessages.length > 0) {
					// Give queue owners a boundary before preparation refreshes the drained
					// snapshot, so a clear or replacement wins before admission.
					await emit({ type: "turn_start" });
					turnStartAlreadyEmitted = true;
				}
			}

			let nextTurnSnapshot: AgentLoopTurnUpdate | undefined;
			try {
				nextTurnSnapshot = await config.prepareNextTurn?.(nextTurnContext);
			} catch (error) {
				if (drainedTerminatingQueue)
					await config.restorePendingMessages?.(drainedTerminatingQueue, pendingMessages);
				throw error;
			}
			if (nextTurnSnapshot) {
				currentContext = nextTurnSnapshot.context ?? currentContext;
				preparedMessages = nextTurnSnapshot.messages ?? [];
				config = applyLoopUpdate(config, nextTurnSnapshot);
			}
			if (signal?.aborted) {
				if (drainedTerminatingQueue)
					await config.restorePendingMessages?.(drainedTerminatingQueue, pendingMessages);
				const final = await batchTerminal(true);
				if (final !== undefined) await finishWithLocalTerminal(final);
				else await emit({ type: "agent_end", messages: newMessages });
				return;
			}
			if (drainedTerminatingQueue) {
				await refreshTerminatingQueueDrain();
				if (pendingMessages.length === 0 && !explicitContinuation) {
					await emit({ type: "agent_end", messages: newMessages });
					return;
				}
				drainedTerminatingQueue = undefined;
			}
			if (!toolBatchTerminated) {
				pendingMessages = await drainSteering();
			}
			if (hasMoreToolCalls || pendingMessages.length > 0) {
				explicitContinuation = false;
			}
		}

		// Agent would stop here. Check for follow-up messages.
		const followUpMessages = await drainFollowUp();
		if (followUpMessages.length > 0) {
			// Set as pending so inner loop processes them
			explicitContinuation = false;
			pendingMessages = followUpMessages;
			continue;
		}

		// No natural request was selected, so fulfill the continuation decision with one context-only turn.
		if (explicitContinuation) {
			explicitContinuation = false;
			continue;
		}

		// No more messages, exit
		break;
	}

	await emit({ type: "agent_end", messages: newMessages });
}

/**
 * The level a request is sent at. Thinking-off reaches a model whose ladder has no `off` (a thinking-only
 * model such as Kimi K3.1 Pro) when a level is carried over from another model; that model rejects the
 * request, so it is raised to the model's lowest supported level instead (omo#12316).
 */
function sendableReasoning(
	model: AgentLoopConfig["model"],
	reasoning: AgentLoopConfig["reasoning"],
): AgentLoopConfig["reasoning"] {
	if (reasoning !== undefined || !model.reasoning) return reasoning;
	const level = clampThinkingLevel(model, "off");
	return level === "off" ? undefined : level;
}

/** Apply a `prepareNextTurn` or `prepareRequest` update to the loop config for this and later requests. */
function applyLoopUpdate(config: AgentLoopConfig, update: AgentRequestUpdate): AgentLoopConfig {
	return {
		...config,
		model: update.model ?? config.model,
		reasoning:
			update.thinkingLevel === undefined
				? config.reasoning
				: update.thinkingLevel === "off"
					? undefined
					: update.thinkingLevel,
		thinkingSelection:
			update.thinkingSelection === undefined ? config.thinkingSelection : (update.thinkingSelection ?? undefined),
		abortServerSideFallback: update.abortServerSideFallback ?? config.abortServerSideFallback,
	};
}

/**
 * Declare tool loadout changes to the model.
 *
 * The provider tools (senpi#2095 `providerTools`) are what the model may call; the transcript's system
 * messages declare them. Before each request the difference becomes `toolsAdded` and `toolsRemoved` on a
 * system message. When a pending system message exists, its tool fields are treated as intent and replaced
 * with the delta between the committed transcript and the provider tools, so replay always yields exactly
 * those tools. Otherwise a new system message is inserted before the first non-system pending message.
 *
 * Fork: `buildProviderContext` folds `context.systemPrompt` and the provider tools into the leading system
 * message through `normalizeContext()`, so that shorthand declaration counts as committed. A context that
 * carries its tools only through that shorthand therefore never gains a duplicate declaration.
 */
function declareToolChanges(
	context: AgentContext,
	pendingMessages: AgentMessage[],
	model: AgentLoopConfig["model"] | undefined,
): AgentMessage[] {
	let systemIndex = -1;
	for (let i = pendingMessages.length - 1; i >= 0; i--) {
		if (pendingMessages[i].role === "system") {
			systemIndex = i;
			break;
		}
	}
	const pending = pendingMessages[systemIndex] as SystemMessage | undefined;
	const baseline = pending
		? pendingMessages.map((message, index) =>
				index === systemIndex ? withToolChanges(pending, NO_CHANGES) : message,
			)
		: pendingMessages;
	const declared = (providerTools(context, model).tools ?? []).map(toProviderToolDeclaration);
	const shorthand = createInitialSystemMessage(context.systemPrompt, declared);
	const committed = shorthand ? [shorthand, ...context.messages, ...baseline] : [...context.messages, ...baseline];
	const delta = getToolStateChanges(getCurrentTools(committed), declared);
	// `getToolStateChanges` compares through upstream `toToolDeclaration`, which drops the fork `freeform` field;
	// announce the fork declaration itself so a delta-added tool keeps its full provider shape.
	const declaredByName = new Map(declared.map((tool) => [tool.name, tool]));
	const changes: ToolStateChanges = {
		toolsAdded: delta.toolsAdded.map((tool) => declaredByName.get(tool.name) ?? tool),
		toolsRemoved: delta.toolsRemoved,
	};
	const unchanged = changes.toolsAdded.length === 0 && changes.toolsRemoved.length === 0;

	if (pending) {
		// Keep the caller's message object when it already declares no tool changes.
		if (unchanged && !pending.toolsAdded?.length && !pending.toolsRemoved?.length) return pendingMessages;
		return baseline.map((message, index) => (index === systemIndex ? withToolChanges(pending, changes) : message));
	}
	if (unchanged) return pendingMessages;
	const update = withToolChanges({ role: "system", content: "", timestamp: Date.now() }, changes);
	const insertIndex = pendingMessages.findIndex((message) => message.role !== "system");
	const index = insertIndex === -1 ? pendingMessages.length : insertIndex;
	return [...pendingMessages.slice(0, index), update, ...pendingMessages.slice(index)];
}

const NO_CHANGES: ToolStateChanges = { toolsAdded: [], toolsRemoved: [] };

/**
 * The provider-facing declaration of a tool: every `Tool` field (fork `freeform` included) and nothing executable,
 * so transcripts stay cloneable and serializable. Upstream `toToolDeclaration` would drop `freeform`.
 */
function toProviderToolDeclaration(tool: Tool): Tool {
	return {
		name: tool.name,
		description: tool.description,
		parameters: tool.parameters,
		...(tool.freeform === undefined ? {} : { freeform: tool.freeform }),
		...(tool.constrainedSampling === undefined ? {} : { constrainedSampling: tool.constrainedSampling }),
	};
}

/** Copy a system message with its tool fields replaced by `changes`; empty lists omit the field. */
function withToolChanges(message: SystemMessage, { toolsAdded, toolsRemoved }: ToolStateChanges): SystemMessage {
	const { toolsAdded: _added, toolsRemoved: _removed, ...rest } = message;
	return {
		...rest,
		...(toolsAdded.length > 0 ? { toolsAdded } : {}),
		...(toolsRemoved.length > 0 ? { toolsRemoved } : {}),
	};
}

/**
 * senpi#2095: a model that accepts an allowed-tools restriction receives every declared tool plus the
 * callable subset by name; any other model receives the callable tools alone, as before. Admission estimates
 * read the same selection so they count exactly the schemas the request sends (senpi#3159).
 */
export function providerTools(
	context: Pick<AgentContext, "tools" | "declaredTools">,
	model: AgentLoopConfig["model"] | undefined,
): Pick<Context, "tools" | "activeToolNames"> {
	const declaredTools = context.declaredTools;
	if (declaredTools === undefined || model === undefined || !supportsAllowedToolChoice(model)) {
		return { tools: context.tools };
	}
	const activeTools = context.tools ?? [];
	const declaredNames = new Set(declaredTools.map((tool) => tool.name));
	return {
		tools: [...declaredTools, ...activeTools.filter((tool) => !declaredNames.has(tool.name))],
		activeToolNames: activeTools.map((tool) => tool.name),
	};
}

/** Build the provider context using the same transform and conversion pipeline as an agent request. */
export async function buildProviderContext(
	context: AgentContext,
	config: Pick<AgentLoopConfig, "convertToLlm" | "transformContext"> & Partial<Pick<AgentLoopConfig, "model">>,
	signal?: AbortSignal,
): Promise<TranscriptContext> {
	let messages = context.messages;
	if (config.transformContext) messages = await config.transformContext(messages, signal);
	const { tools, activeToolNames } = providerTools(context, config.model);
	return normalizeContext({
		systemPrompt: context.systemPrompt,
		...(context.systemPromptStablePrefix === undefined
			? {}
			: { systemPromptStablePrefix: context.systemPromptStablePrefix }),
		messages: await config.convertToLlm(messages),
		...(tools === undefined ? {} : { tools: tools.map(toProviderToolDeclaration) }),
		...(activeToolNames === undefined ? {} : { activeToolNames }),
	});
}

/**
 * Stream an assistant response from the LLM.
 * This is where AgentMessage[] gets transformed to Message[] for the LLM.
 */
/** The partial as its event saw it: the provider keeps writing usage while subscribers run (senpi#8230). */
function snapshotAtPush(event: object, partial: AssistantMessage): AssistantMessage {
	const usage = usageAtPush(event);
	return usage ? { ...partial, usage } : { ...partial };
}

async function streamAssistantResponse(
	context: AgentContext,
	config: InternalLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
	streamFunction: StreamFn,
	streamIdleTimeoutMs: number | undefined,
): Promise<{
	message: AssistantMessage;
	providerToolResults: ToolResultMessage[];
}> {
	let partialMessage: AssistantMessage | null = null;
	let addedPartial = false;
	// Tool results delivered by a provider that executes tools mid-stream
	// (Cursor's exec channel). Buffered here and appended by the caller right
	// after the assistant message so pairs stay adjacent in the transcript.
	const providerToolResults: ToolResultMessage[] = [];
	const thinkingTiming = new Map<number, { startedAt: number; endedAt?: number }>();
	const responseTiming = createResponseTimingRecorder();
	const settlement = config.assistantSettlement?.protects(config.model.provider)
		? config.assistantSettlement
		: undefined;
	const commit = async (message: AssistantMessage): Promise<AssistantMessage> => {
		try {
			return (await settlement?.commit(message, signal)) ?? message;
		} catch (error) {
			throw new AssistantCommitError(error);
		}
	};

	function stampTiming(finalMessage: AssistantMessage): void {
		responseTiming.stamp(finalMessage);
		for (const timing of thinkingTiming.values()) {
			if (timing.endedAt === undefined) timing.endedAt = Date.now();
		}
		for (const [contentIndex, timing] of thinkingTiming) {
			const block = finalMessage.content[contentIndex];
			if (block?.type !== "thinking") continue;
			block.startedAt = timing.startedAt;
			block.endedAt = timing.endedAt;
		}
	}

	// Dedicated controller for the provider request so the loop can tear the
	// request down itself (idle timeout), not only when the caller aborts.
	const requestAbortController = new AbortController();
	const liveness = createTransportLiveness(normalizeTimeoutMs(config.streamKeepAliveTimeoutMs));
	let silence: TransportSilenceWatch | undefined;
	let detachCallerAbort: (() => void) | undefined;
	if (signal !== undefined) {
		if (signal.aborted) {
			requestAbortController.abort(signal.reason);
		} else {
			const onCallerAbort = () => requestAbortController.abort(signal.reason);
			signal.addEventListener("abort", onCallerAbort, { once: true });
			detachCallerAbort = () => signal.removeEventListener("abort", onCallerAbort);
		}
	}

	try {
		try {
			settlement?.admit();
		} catch (error) {
			throw new AssistantCommitError(error);
		}
		// The start bound (or, without one, the idle bound) runs from here, not from the first stream read: the
		// context transform, the key lookup and the stream function can each hang, and a hung step must end the
		// turn with a provider failure like a provider that never answers (senpi#3471).
		const preStream = createPreStreamBound(
			normalizeTimeoutMs(config.streamStartTimeoutMs),
			normalizeTimeoutMs(streamIdleTimeoutMs),
			requestAbortController,
		);
		const llmContext = await preStream.run(buildProviderContext(context, config, requestAbortController.signal));

		// Resolve API key (important for expiring tokens)
		const resolvedApiKey =
			(config.getApiKey ? await preStream.run(config.getApiKey(config.model.provider)) : undefined) || config.apiKey;

		const reasoning = sendableReasoning(config.model, config.reasoning);
		const requestSilence = watchTransportSilence({
			timeoutMs: sendsTransportKeepAlives(config.model)
				? normalizeTimeoutMs(config.transportSilenceTimeoutMs)
				: undefined,
			onExpire: (error) => requestAbortController.abort(error),
			onStatus: config.onTransportSilence,
		});
		silence = requestSilence;
		responseTiming.requested();
		const response = await preStream.run(
			streamFunction(config.model, llmContext, {
				...config,
				reasoning,
				streamKind: "main",
				apiKey: resolvedApiKey,
				signal: requestAbortController.signal,
				onTransportActivity: () => {
					requestSilence.activity();
					liveness.noteActivity();
					config.onTransportActivity?.();
				},
				// Cursor exec bridging (ignored by every other provider): handlers
				// execute mid-stream; their paired results buffer here.
				...(config.cursorExecHandlers
					? {
							execHandlers:
								typeof config.cursorExecHandlers === "function"
									? config.cursorExecHandlers(signal ?? requestAbortController.signal)
									: config.cursorExecHandlers,
							onToolResult: (result: ToolResultMessage) => {
								providerToolResults.push(result);
							},
						}
					: {}),
			}),
			// A stream that arrives after the bound ended the turn is closed here, not left to the provider.
			// A custom stream function may resolve to something that is not a stream; there is nothing to close then.
			(late) => {
				if (typeof late?.[Symbol.asyncIterator] === "function")
					closeAssistantIterator(late[Symbol.asyncIterator]());
			},
		);
		// Record the requested level, whichever stream function answered.
		const result = async () => Object.assign(await response.result(), { thinkingLevel: reasoning ?? "off" });

		// Without an internal listener the loop reads the public stream exactly as before: no records, no carriers.
		const sink = config[internalProgressSink];
		const records: AsyncIterable<AssistantRecord> = sink ? assistantRecords(response) : response;
		const iterator = records[Symbol.asyncIterator]();
		const eventReader = createAssistantEventReader(
			iterator,
			streamIdleTimeoutMs,
			requestAbortController.signal,
			(error) => requestAbortController.abort(error),
			preStream.remainingStartMs(),
			response,
			normalizeTimeoutMs(config.streamStartTimeoutMs),
			liveness,
		);
		try {
			while (true) {
				const next = await eventReader.next();
				if (next.done) break;
				requestSilence.activity();
				const event = next.value;
				if (isAssistantProgress(event)) {
					await sink?.(event);
					continue;
				}
				switch (event.type) {
					case "start":
						responseTiming.started();
						partialMessage = event.partial;
						context.messages.push(partialMessage);
						addedPartial = true;
						await emit(
							carryAssistantCapture(event, {
								type: "message_start",
								message: snapshotAtPush(event, partialMessage),
								streaming: true,
							}),
						);
						break;

					case "text_start":
					case "text_delta":
					case "text_end":
					case "thinking_start":
					case "thinking_delta":
					case "thinking_end":
					case "toolcall_start":
					case "toolcall_delta":
					case "toolcall_end":
						if (partialMessage) {
							partialMessage = event.partial;
							responseTiming.observe(event);
							let timingProgress: AssistantProgress | undefined;
							if (
								event.type === "thinking_start" ||
								event.type === "thinking_delta" ||
								event.type === "thinking_end"
							) {
								let timing = thinkingTiming.get(event.contentIndex);
								if (event.type === "thinking_start" && timing === undefined) {
									timing = { startedAt: Date.now() };
									thinkingTiming.set(event.contentIndex, timing);
								}
								if (event.type === "thinking_end" && timing !== undefined) timing.endedAt = Date.now();
								const block = partialMessage.content[event.contentIndex];
								if (block?.type === "thinking" && timing !== undefined) {
									block.startedAt = timing.startedAt;
									if (timing.endedAt !== undefined) block.endedAt = timing.endedAt;
									// Stamped after provider capture: it amends this event's seed or end block, so it follows it.
									if (getAssistantCapture(event) && event.type !== "thinking_delta")
										timingProgress = Object.freeze({
											type: "message_block_metadata",
											contentIndex: event.contentIndex,
											...timing,
										});
								}
							}
							if (settlement === undefined) context.messages[context.messages.length - 1] = partialMessage;
							// A settled answer cannot be speculative text or public before its transcript ACK.
							if (
								settlement !== undefined &&
								(event.type === "text_start" || event.type === "text_delta" || event.type === "text_end")
							)
								break;
							await emit(
								carryAssistantCapture(event, {
									type: "message_update",
									assistantMessageEvent: event,
									message: snapshotAtPush(event, partialMessage),
								}),
							);
							if (timingProgress) await sink?.(timingProgress);
						}
						break;

					case "done":
					case "error": {
						const candidate = settleStopReason(normalizeTerminalAssistantMessage(await result(), event));
						stampTiming(candidate);
						const finalMessage = settlement === undefined ? candidate : await commit(candidate);
						if (addedPartial) {
							context.messages[context.messages.length - 1] = finalMessage;
						} else {
							context.messages.push(finalMessage);
						}
						if (!addedPartial) {
							await emit(
								carryAssistantCapture(
									event,
									{
										type: "message_start",
										message: { ...finalMessage },
									},
									finalMessage,
								),
							);
						}
						await emit(
							carryAssistantCapture(event, { type: "message_end", message: finalMessage }, finalMessage),
						);
						return { message: finalMessage, providerToolResults };
					}
				}
			}
		} finally {
			eventReader.dispose();
		}

		const candidate = settleStopReason(await result());
		stampTiming(candidate);
		const finalMessage = settlement === undefined ? candidate : await commit(candidate);
		if (addedPartial) {
			context.messages[context.messages.length - 1] = finalMessage;
		} else {
			context.messages.push(finalMessage);
			await emit({ type: "message_start", message: { ...finalMessage } });
		}
		await emit({ type: "message_end", message: finalMessage });
		return { message: finalMessage, providerToolResults };
	} catch (error) {
		if (error instanceof AssistantCommitError) throw error;
		if (
			settlement === undefined &&
			isStreamIdleTimeoutError(error) &&
			shouldFinalizeIdleAsStop(partialMessage, providerToolResults)
		) {
			const finalMessage = settleStopReason({
				role: "assistant",
				content: partialMessage?.content ?? [{ type: "text", text: "" }],
				api: partialMessage?.api ?? config.model.api,
				provider: partialMessage?.provider ?? config.model.provider,
				model: partialMessage?.model ?? config.model.id,
				responseModel: partialMessage?.responseModel,
				responseId: partialMessage?.responseId,
				diagnostics: partialMessage?.diagnostics,
				usage: partialMessage?.usage ?? {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: partialMessage?.timestamp ?? Date.now(),
			});
			stampTiming(finalMessage);
			if (addedPartial) {
				context.messages[context.messages.length - 1] = finalMessage;
			} else {
				context.messages.push(finalMessage);
				await emit({ type: "message_start", message: { ...finalMessage } });
			}
			await emit({ type: "message_end", message: finalMessage });
			return { message: finalMessage, providerToolResults };
		}
		// A caller abort is the reason a turn ended even when the bound fired first on a step that never finished:
		// the user gets the abort's own message, not a timeout and advice to raise it (#3481).
		// A step that rethrows the caller's own reason (`throwIfAborted()`, a fetch rejected with it) shows that reason
		// through the same shaping and cap (#3510).
		const callerAbortedPastBound =
			signal?.aborted === true &&
			(error instanceof StreamStartTimeoutError ||
				error instanceof StreamKeepAliveTimeoutError ||
				error instanceof StreamTransportSilentError ||
				isStreamIdleTimeoutError(error) ||
				error === signal.reason);
		const candidate = createTerminalFailureAssistantMessage(
			config.model,
			signal?.aborted ? "aborted" : "error",
			callerAbortedPastBound ? abortError(signal.reason) : error,
			partialMessage,
		);
		stampTiming(candidate);
		const finalMessage = settlement === undefined ? candidate : await commit(candidate);
		if (addedPartial) {
			context.messages[context.messages.length - 1] = finalMessage;
		} else {
			context.messages.push(finalMessage);
			await emit({ type: "message_start", message: { ...finalMessage } });
		}
		await emit({ type: "message_end", message: finalMessage });
		return { message: finalMessage, providerToolResults };
	} finally {
		silence?.dispose();
		requestAbortController.abort();
		detachCallerAbort?.();
	}
}

const ABORTED = Symbol("aborted");

type AssistantEventReader = {
	next(): Promise<IteratorResult<AssistantRecord>>;
	dispose(): void;
};

const MAX_ABORT_REASON_CHARS = 500;

function abortError(reason: unknown): Error {
	if (reason instanceof Error) return reason;
	// A caller's own words are its abort reason: a plain string, or an object carrying a `message` (#3510).
	const text = abortReasonText(reason);
	if (text === undefined) return new Error("Request was aborted");
	const characters = Array.from(text);
	return new Error(
		characters.length > MAX_ABORT_REASON_CHARS ? `${characters.slice(0, MAX_ABORT_REASON_CHARS).join("")}…` : text,
	);
}

function abortReasonText(reason: unknown): string | undefined {
	const text =
		typeof reason === "string"
			? reason
			: typeof reason === "object" && reason !== null && "message" in reason && typeof reason.message === "string"
				? reason.message
				: undefined;
	return text !== undefined && text.trim() !== "" ? text : undefined;
}

function closeAssistantIterator(iterator: AsyncIterator<AssistantRecord>): void {
	void Promise.resolve(iterator.return?.()).catch(() => undefined);
}

/**
 * The bound on everything before a provider stream's first event. With a start bound the budget is shared:
 * whatever the steps before the stream used, the first read only gets the rest. Without one the idle bound
 * covers each step, as it covers each wait between events.
 */
function createPreStreamBound(
	startTimeoutMs: number | undefined,
	idleTimeoutMs: number | undefined,
	request: AbortController,
): {
	run<T>(work: T | Promise<T>, discardLate?: (value: T) => void): Promise<T>;
	remainingStartMs(): number | undefined;
} {
	const startedAt = Date.now();
	const remaining = (): number | undefined =>
		startTimeoutMs === undefined ? idleTimeoutMs : Math.max(0, startTimeoutMs - (Date.now() - startedAt));
	const timeoutError = (): Error =>
		startTimeoutMs === undefined
			? new StreamIdleTimeoutError(idleTimeoutMs ?? 0)
			: new StreamStartTimeoutError(startTimeoutMs);
	return {
		run<T>(work: T | Promise<T>, discardLate?: (value: T) => void): Promise<T> {
			const budget = remaining();
			// Only the bound ends a step here. A caller abort is not raced: the step sees it through the request
			// signal and ends the way it did before this bound existed (the turn then reads aborted), so an abort
			// and a timeout never compete for the same step.
			if (budget === undefined) return Promise.resolve(work);
			return new Promise<T>((resolve, reject) => {
				let timer: ReturnType<typeof setTimeout> | undefined;
				let settled = false;
				const finish = (complete: () => void): void => {
					if (settled) return;
					settled = true;
					if (timer !== undefined) clearTimeout(timer);
					complete();
				};
				// Handle the work's outcome first, so work that settles after the turn ended neither goes unhandled
				// nor leaks: a late value is handed to discardLate, a late rejection is dropped.
				Promise.resolve(work).then(
					(value) => {
						if (settled) {
							// The turn already ended; the value is only cleaned up. A cleanup that throws must not
							// become an unhandled rejection of a request nobody waits for any more.
							try {
								discardLate?.(value);
							} catch {}
							return;
						}
						finish(() => resolve(value));
					},
					(error: unknown) => finish(() => reject(error)),
				);
				timer = setTimeout(() => {
					const error = timeoutError();
					finish(() => reject(error));
					// Abort after rejecting so the failure reads as the timeout, and the hung step is told to stop.
					request.abort(error);
				}, budget);
			});
		},
		// A start bound already spent before the stream answered still ends the first read at once.
		remainingStartMs: () => (startTimeoutMs === undefined ? undefined : Math.max(1, remaining() ?? 1)),
	};
}

function normalizeTimeoutMs(timeoutMs: number | undefined): number | undefined {
	return typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : undefined;
}

function createAssistantEventReader(
	iterator: AsyncIterator<AssistantRecord>,
	timeoutMs: number | undefined,
	signal: AbortSignal | undefined,
	onIdleTimeout?: (error: Error) => void,
	streamStartTimeoutMs?: number,
	stream?: Pick<AssistantMessageEventStream, "hasPendingLocalWork">,
	// The bound the error names, when the timer only gets what is left of it (the steps before the stream used
	// the rest); the error must name the configured bound, which users raise.
	configuredStartTimeoutMs?: number,
	liveness?: TransportLiveness,
): AssistantEventReader {
	const idleTimeoutMs = normalizeTimeoutMs(timeoutMs);
	const startTimeoutMs = normalizeTimeoutMs(streamStartTimeoutMs);
	const reportedStartTimeoutMs = configuredStartTimeoutMs ?? startTimeoutMs;
	let sawFirstEvent = false;
	// Provider silence since the last public event: internal progress records re-arm neither bound.
	let silentMs = 0;
	let removeAbortListener: (() => void) | undefined;
	let abortPromise: Promise<typeof ABORTED> | undefined;

	if (signal !== undefined) {
		if (signal.aborted) {
			abortPromise = Promise.resolve(ABORTED);
		} else {
			abortPromise = new Promise<typeof ABORTED>((resolve) => {
				const abortHandler = () => resolve(ABORTED);
				signal.addEventListener("abort", abortHandler, { once: true });
				removeAbortListener = () => signal.removeEventListener("abort", abortHandler);
			});
		}
	}

	return {
		next: async () => {
			if (signal?.aborted) {
				closeAssistantIterator(iterator);
				return Promise.reject(abortError(signal.reason));
			}
			// The start bound applies only until the provider proves the request is
			// alive with its first event; afterwards the idle bound governs as before.
			const useStartBound = !sawFirstEvent && startTimeoutMs !== undefined;
			const readTimeoutMs = useStartBound ? startTimeoutMs : idleTimeoutMs;
			const makeTimeoutError = useStartBound
				? (ms: number) => new StreamStartTimeoutError(reportedStartTimeoutMs ?? ms)
				: (ms: number) => new StreamIdleTimeoutError(idleTimeoutMs ?? ms);
			const readStartedAt = Date.now();
			// Keep-alives are judged against the whole configured bound, not the share of it left for this read.
			const windowMs = useStartBound ? (reportedStartTimeoutMs ?? startTimeoutMs) : idleTimeoutMs;
			const result = await readNextAssistantEvent(
				iterator,
				readTimeoutMs === undefined ? undefined : Math.max(1, readTimeoutMs - silentMs),
				makeTimeoutError,
				abortPromise,
				onIdleTimeout,
				stream,
				signal,
				liveness && windowMs !== undefined ? { liveness, windowMs } : undefined,
			);
			if (!result.done && isAssistantProgress(result.value)) silentMs += Date.now() - readStartedAt;
			else {
				silentMs = 0;
				if (!result.done) {
					sawFirstEvent = true;
					liveness?.contentArrived();
				}
			}
			return result;
		},
		dispose: () => removeAbortListener?.(),
	};
}

async function readNextAssistantEvent(
	iterator: AsyncIterator<AssistantRecord>,
	idleTimeoutMs: number | undefined,
	makeTimeoutError: (timeoutMs: number) => Error,
	abortPromise: Promise<typeof ABORTED> | undefined,
	onIdleTimeout?: (error: Error) => void,
	stream?: Pick<AssistantMessageEventStream, "hasPendingLocalWork">,
	signal?: AbortSignal,
	keepAlive?: { liveness: TransportLiveness; windowMs: number },
): Promise<IteratorResult<AssistantRecord>> {
	if (idleTimeoutMs === undefined && abortPromise === undefined) {
		return iterator.next();
	}

	let timeout: ReturnType<typeof setTimeout> | undefined;
	let settled = false;

	return new Promise<IteratorResult<AssistantRecord>>((resolve, reject) => {
		const settle = (complete: () => void): void => {
			if (settled) return;
			settled = true;
			if (timeout !== undefined) {
				clearTimeout(timeout);
			}
			complete();
		};

		if (idleTimeoutMs !== undefined) {
			const onIdleDeadline = () => {
				// A provider executing a server-requested tool locally (Cursor's
				// exec channel) legitimately emits no events while the tool runs.
				// That silence is tracked as local work on the stream; re-arm the
				// idle bound instead of killing a healthy request.
				if (stream?.hasPendingLocalWork?.()) {
					timeout = setTimeout(onIdleDeadline, idleTimeoutMs);
					return;
				}
				// A provider that accepted the request and is still sending keep-alive bytes is working, not dead.
				const verdict = keepAlive?.liveness.onSilenceDeadline(keepAlive.windowMs);
				if (verdict?.kind === "extend") {
					timeout = setTimeout(onIdleDeadline, verdict.delayMs);
					return;
				}
				const error = verdict?.kind === "keep-alive-exhausted" ? verdict.error : makeTimeoutError(idleTimeoutMs);
				closeAssistantIterator(iterator);
				settle(() => reject(error));
				// Abort after settling so the failure surfaces as an idle timeout,
				// not as a generic abort, while the dead request still gets torn down.
				onIdleTimeout?.(error);
			};
			timeout = setTimeout(onIdleDeadline, idleTimeoutMs);
		}

		const next = abortPromise ? Promise.race([iterator.next(), abortPromise]) : iterator.next();
		void next.then(
			(result) => {
				if (result === ABORTED) {
					closeAssistantIterator(iterator);
					settle(() => reject(abortError(signal?.reason)));
					return;
				}
				settle(() => resolve(result));
			},
			(error: unknown) => settle(() => reject(error)),
		);
	});
}

function createIncompleteToolCallErrorMessage(toolName: string, errorMessage?: string): string {
	if (errorMessage !== undefined) {
		return `${errorMessage}${errorMessage.endsWith(".") ? "" : "."} Re-issue the tool call with complete arguments.`;
	}
	return `Tool call "${toolName}" was not executed: the response ended before the tool call was complete because it hit the output token limit. Re-issue the tool call with complete arguments.`;
}

/**
 * Fail all tool calls from an assistant message that was truncated by the
 * output token limit. Streamed tool-call arguments are finalized with a
 * best-effort JSON salvage parser, so a truncated message can yield tool calls
 * whose arguments parse and validate but are silently incomplete. None of them
 * are safe to execute; report each as an error so the model can re-issue them.
 */
async function failToolCallsFromTruncatedMessage(
	toolCalls: AgentToolCall[],
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const messages: ToolResultMessage[] = [];
	for (const toolCall of toolCalls) {
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});
		const finalized: FinalizedToolCallOutcome = {
			toolCall,
			result: createErrorToolResult(createIncompleteToolCallErrorMessage(toolCall.name)),
			isError: true,
		};
		await emitToolExecutionEnd(finalized, emit);
		const toolResultMessage = createToolResultMessage(finalized);
		await emitToolResultMessage(toolResultMessage, emit);
		messages.push(toolResultMessage);
	}
	return { messages, terminate: false };
}

/**
 * Execute tool calls from an assistant message.
 */
async function executeToolCalls(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	// Same filter as the loop's collection site (defense in depth): a block
	// stamped `kCursorExecResolved` was already executed by Cursor's exec
	// channel and its result buffered; running it again would duplicate a
	// side-effecting tool.
	const toolCalls = assistantMessage.content.filter(
		(c): c is AgentToolCall => c.type === "toolCall" && !isCursorExecResolved(c as CursorExecResolvedCarrier),
	);
	const host: ToolHost = config.toolHost ?? defaultToolHost();
	return host.execute(
		{
			scope: config.executionScope ?? { id: crypto.randomUUID(), root: "" },
			calls: toolCalls,
			mode: config.toolExecution ?? "parallel",
			turn: `${assistantMessage.timestamp}:${assistantMessage.responseId ?? ""}`,
		},
		{
			signal,
			emit,
			recordWitness: config.onExecutionPipeline,
			local: { context: currentContext, assistantMessage },
			...(config.messageRecorded === undefined ? {} : { recorded: config.messageRecorded }),
		},
	);

	function defaultToolHost(): ToolHost {
		if (config.batchStoreFactory === undefined) throw new BatchStoreMissingError();
		const afterToolFreeze = config.afterToolFreeze;
		if (afterToolFreeze === undefined) throw new PreflightCarryMissingError();
		return createPreparedToolHost({ ...config, afterToolFreeze }, config.batchStoreFactory);
	}
}

type ExecutedToolCallBatch = {
	messages: ToolResultMessage[];
	terminate: boolean;
};

/**
 * A protected host result reaches history only after the selected transcript authority acknowledges it: the commit
 * runs before the result's message events, so no reader of agent state sees a result the authority has not accepted.
 * Execution stays observable through the tool lifecycle events, which pass through untouched.
 */
function settleResults(
	settlement: NonNullable<AgentLoopConfig["assistantSettlement"]>,
	emit: AgentEventSink,
): AgentEventSink {
	const acknowledged = new WeakSet<ToolResultMessage>();
	return async (event) => {
		if (event.type === "message_start" || event.type === "message_end") {
			const message = event.message;
			if (message.role === "toolResult" && !acknowledged.has(message) && settlement.protectsResult(message)) {
				acknowledged.add(message);
				try {
					await settlement.commitResult(message);
				} catch (error) {
					throw new AssistantCommitError(error);
				}
			}
		}
		await emit(event);
	};
}

type PreparedToolCall = {
	kind: "prepared";
	toolCall: AgentToolCall;
	tool: AgentTool;
	args: unknown;
	requestedName?: string;
};

type ImmediateToolCallOutcome = {
	kind: "immediate";
	toolCall: AgentToolCall;
	result: AgentToolResult<unknown>;
	isError: boolean;
};

type ExecutedToolCallOutcome = {
	result: AgentToolResult<unknown>;
	isError: boolean;
};

type FinalizedToolCallOutcome = AgentToolCallOutcome;

/** The `beforeToolCall` and `afterToolCall` hooks of {@link AgentLoopConfig}. */
export type ToolCallHooks = Pick<AgentLoopConfig, "beforeToolCall" | "afterToolCall">;

/** Hooks plus the fork's removed-tool migration hints, which unknown-tool preparation reads. */
type ToolPreparationConfig = ToolCallHooks & Pick<AgentLoopConfig, "removedToolHints">;

type ToolUpdateSink = (partialResult: AgentToolResult<any>) => Promise<void> | void;

export interface PreparedAgentToolCall {
	toolCall: AgentToolCall;
	tool: AgentTool;
	args: unknown;
}

export { prepareAgentToolCallArguments };

export function prepareAgentToolCall(tool: AgentTool, toolCall: AgentToolCall): PreparedAgentToolCall {
	const preparedToolCall = prepareAgentToolCallArguments(tool, toolCall);
	return {
		toolCall: preparedToolCall,
		tool,
		args: validateToolArguments(tool, preparedToolCall),
	};
}

async function prepareToolCall(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	toolCall: AgentToolCall,
	tool: AgentTool | undefined,
	config: ToolPreparationConfig,
	signal: AbortSignal | undefined,
): Promise<PreparedToolCall | ImmediateToolCallOutcome> {
	if (toolCall.incomplete === true) {
		return {
			kind: "immediate",
			toolCall,
			result: createErrorToolResult(createIncompleteToolCallErrorMessage(toolCall.name, toolCall.errorMessage)),
			isError: true,
		};
	}

	if (!tool) {
		const hint = config.removedToolHints?.[toolCall.name];
		return {
			kind: "immediate",
			toolCall,
			result: createErrorToolResult(
				hint === undefined ? `Tool ${toolCall.name} not found` : `Tool ${toolCall.name} not found. ${hint}`,
			),
			isError: true,
		};
	}
	if (tool.name !== toolCall.name) {
		const requestedName = toolCall.name;
		const outcome = await prepareResolvedToolCall(
			currentContext,
			assistantMessage,
			{ ...toolCall, name: tool.name },
			tool,
			config,
			signal,
		);
		if (outcome.kind === "prepared") return { ...outcome, requestedName };
		return { ...outcome, result: withToolNameCorrection(outcome.result, requestedName, tool.name) };
	}
	return prepareResolvedToolCall(currentContext, assistantMessage, toolCall, tool, config, signal);
}

async function prepareResolvedToolCall(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	toolCall: AgentToolCall,
	tool: AgentTool,
	config: ToolCallHooks,
	signal: AbortSignal | undefined,
): Promise<PreparedToolCall | ImmediateToolCallOutcome> {
	try {
		const preparedToolCall = prepareAgentToolCall(tool, toolCall);
		const validatedArgs = preparedToolCall.args;
		if (config.beforeToolCall) {
			const beforeResult = await config.beforeToolCall(
				{
					assistantMessage,
					toolCall: preparedToolCall.toolCall,
					args: validatedArgs,
					context: currentContext,
				},
				signal,
			);
			if (signal?.aborted) {
				return {
					kind: "immediate",
					toolCall,
					result: createErrorToolResult("Operation aborted"),
					isError: true,
				};
			}
			if (beforeResult?.block) {
				const result = createErrorToolResult(beforeResult.reason || "Tool execution was blocked");
				if (beforeResult.terminate === true) {
					result.terminate = true;
				}
				return {
					kind: "immediate",
					toolCall,
					result,
					isError: true,
				};
			}
		}
		if (signal?.aborted) {
			return {
				kind: "immediate",
				toolCall,
				result: createErrorToolResult("Operation aborted"),
				isError: true,
			};
		}
		return {
			kind: "prepared",
			toolCall: preparedToolCall.toolCall,
			tool,
			args: validatedArgs,
		};
	} catch (error) {
		return {
			kind: "immediate",
			toolCall,
			result: createErrorToolResult(error instanceof Error ? error.message : String(error)),
			isError: true,
		};
	}
}

/**
 * Resolves as soon as `signal` aborts, so a tool that never settles and never
 * observes its signal cannot pin the run forever. Without this the abort has no
 * wakeup once `execute()` is entered: no `agent_end`, the session never goes
 * idle, and every queued prompt parks behind the session work barrier while the
 * TUI shows "Running <tool>" with a dead ESC.
 */
function abortReleasePromise(signal: AbortSignal | undefined): Promise<typeof ABORTED> | undefined {
	if (signal === undefined) return undefined;
	if (signal.aborted) return Promise.resolve(ABORTED);
	return new Promise<typeof ABORTED>((resolve) => {
		signal.addEventListener("abort", () => resolve(ABORTED), { once: true });
	});
}

/** Options for {@link runToolCall}. */
export interface RunToolCallOptions extends ToolCallHooks {
	/** Boundaries for callers recording nested-call stage timings. Immediate outcomes stay in preflight. */
	onStage?: (stage: "execute" | "after") => void;
	/** Tools the call resolves against. */
	tools: readonly AgentTool<any>[];
	/** Passed to the hooks as the message that issued the call. */
	assistantMessage: AssistantMessage;
	/** Passed to the hooks as the current agent context. */
	context: AgentContext;
	signal?: AbortSignal;
	onUpdate?: ToolUpdateSink;
}

/**
 * Run one tool call through the same steps as a model-issued call: argument preparation, schema
 * validation, `beforeToolCall`, execution, and `afterToolCall`. Emits no events and adds no
 * messages. Tools that call other tools use this so the hooks (for example permission checks)
 * apply to those calls too.
 *
 * Never rejects for tool failures: unknown tools, validation errors, blocked calls, and thrown
 * errors come back as `isError: true`.
 */
export async function runToolCall(toolCall: AgentToolCall, options: RunToolCallOptions): Promise<AgentToolCallOutcome> {
	const { assistantMessage, context, signal } = options;
	const tool = options.tools.find((candidate) => candidate.name === toolCall.name);
	const preparation = await prepareToolCall(context, assistantMessage, toolCall, tool, options, signal);
	if (preparation.kind === "immediate") {
		return { toolCall, result: preparation.result, isError: preparation.isError };
	}
	options.onStage?.("execute");
	const executed = await executePreparedToolCall(preparation, signal, options.onUpdate ?? (() => {}));
	options.onStage?.("after");
	return finalizeExecutedToolCall(context, assistantMessage, preparation, executed, options, signal);
}

async function executePreparedToolCall(
	prepared: PreparedToolCall,
	signal: AbortSignal | undefined,
	onUpdate: ToolUpdateSink,
): Promise<ExecutedToolCallOutcome> {
	const updateEvents: Promise<void>[] = [];
	let acceptingUpdates = true;

	try {
		const execution = prepared.tool.execute(prepared.toolCall.id, prepared.args as never, signal, (partialResult) => {
			if (!acceptingUpdates) return;
			updateEvents.push(Promise.resolve(onUpdate(partialResult)));
		});
		const abortRelease = abortReleasePromise(signal);
		const settled = abortRelease ? await Promise.race([execution, abortRelease]) : await execution;
		if (settled === ABORTED) {
			void Promise.resolve(execution).catch(() => undefined);
			acceptingUpdates = false;
			await Promise.all(updateEvents);
			return { result: createErrorToolResult("Tool execution aborted"), isError: true };
		}
		acceptingUpdates = false;
		await Promise.all(updateEvents);
		return { result: settled, isError: settled.isError === true };
	} catch (error) {
		acceptingUpdates = false;
		await Promise.all(updateEvents);
		return {
			result: createErrorToolResult(error instanceof Error ? error.message : String(error)),
			isError: true,
		};
	} finally {
		acceptingUpdates = false;
	}
}

async function finalizeExecutedToolCall(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	prepared: PreparedToolCall,
	executed: ExecutedToolCallOutcome,
	config: ToolCallHooks,
	signal: AbortSignal | undefined,
): Promise<FinalizedToolCallOutcome> {
	let result = executed.result;
	let isError = executed.isError;

	if (config.afterToolCall) {
		try {
			const afterResult = await config.afterToolCall(
				{
					assistantMessage,
					toolCall: prepared.toolCall,
					args: prepared.args,
					result,
					isError,
					context: currentContext,
				},
				signal,
			);
			if (afterResult) {
				// Structured content not replaced along with the content may no longer match it.
				const structuredContent =
					afterResult.structuredContent ?? (afterResult.content ? undefined : result.structuredContent);
				result = {
					...result,
					content: afterResult.content ?? result.content,
					details: afterResult.details ?? result.details,
					usage: afterResult.usage ?? result.usage,
					terminate: afterResult.terminate ?? result.terminate,
				};
				if (structuredContent === undefined) delete result.structuredContent;
				else result.structuredContent = structuredContent;
				isError = afterResult.isError ?? isError;
			}
		} catch (error) {
			result = createErrorToolResult(error instanceof Error ? error.message : String(error));
			isError = true;
		}
	}
	if (prepared.requestedName !== undefined) {
		result = withToolNameCorrection(result, prepared.requestedName, prepared.toolCall.name);
	}

	return {
		toolCall: prepared.toolCall,
		result,
		isError,
	};
}
