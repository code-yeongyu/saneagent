import {
	type ImageContent,
	type Message,
	type Model,
	type ProviderDiagnostic,
	readProviderDiagnostic,
	type SimpleStreamOptions,
	sanitizeProviderDiagnostic,
	sanitizeProviderErrorMessage,
	type TextContent,
	type ThinkingBudgets,
	type TranscriptContext,
	type Transport,
} from "@earendil-works/pi-ai";
import {
	buildProviderContext as buildProviderContextFromAgentContext,
	runAgentLoop,
	runAgentLoopContinue,
} from "./agent-loop.ts";
import { ownedAbortSource } from "./assistant-terminal-state.ts";
import {
	dispatchInternalAgent,
	type InternalAgentChannel,
	type InternalLoopConfig,
	internalLoopSink,
} from "./internal-events.ts";
import { isLocalFailure, localFailurePort, markLocalFailure } from "./local-failure.ts";
import { getDefaultStreamFn } from "./stream-fn.ts";
import type { TransportSilenceStatus } from "./transport-silence.ts";
import type {
	AfterToolCallContext,
	AfterToolCallResult,
	AgentContext,
	AgentEvent,
	AgentLoopConfig,
	AgentLoopTurnUpdate,
	AgentMessage,
	AgentState,
	AgentTool,
	AgentTurnDecision,
	BeforeToolCallContext,
	BeforeToolCallResult,
	FinishTurn,
	PrepareNextTurnContext,
	PrepareRequest,
	QueueMode,
	StreamFn,
	ThinkingLevel,
	ToolExecutionMode,
} from "./types.ts";

export type { QueueMode } from "./types.ts";

function defaultConvertToLlm(messages: AgentMessage[]): Message[] {
	return messages.filter(
		(message) =>
			message.role === "system" ||
			message.role === "user" ||
			message.role === "assistant" ||
			message.role === "toolResult",
	);
}

const EMPTY_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const DEFAULT_MODEL = {
	id: "unknown",
	name: "unknown",
	api: "unknown",
	provider: "unknown",
	baseUrl: "",
	reasoning: false,
	input: [],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 0,
	maxTokens: 0,
} satisfies Model<any>;

type MutableAgentState = Omit<
	AgentState,
	"isStreaming" | "streamingMessage" | "pendingToolCalls" | "errorMessage" | "providerDiagnostic"
> & {
	isStreaming: boolean;
	streamingMessage?: AgentMessage;
	pendingToolCalls: Set<string>;
	errorMessage?: string;
	providerDiagnostic?: ProviderDiagnostic;
};

/**
 * Initial state for {@link Agent}. Fork: `systemPrompt` and `tools` stay the agent's own state and are folded
 * into the leading system message per request by `buildProviderContext`; they are not copied into `messages`.
 */
export type AgentInitialState = Partial<
	Omit<AgentState, "pendingToolCalls" | "isStreaming" | "streamingMessage" | "errorMessage" | "providerDiagnostic">
>;

function createMutableAgentState(initialState?: AgentInitialState): MutableAgentState {
	let tools = initialState?.tools?.slice() ?? [];
	let messages = initialState?.messages?.slice() ?? [];

	return {
		systemPrompt: initialState?.systemPrompt ?? "",
		systemPromptStablePrefix: initialState?.systemPromptStablePrefix,
		model: initialState?.model ?? DEFAULT_MODEL,
		thinkingLevel: initialState?.thinkingLevel ?? "off",
		reasoningBaseline: initialState?.reasoningBaseline,
		get tools() {
			return tools;
		},
		set tools(nextTools: AgentTool<any>[]) {
			tools = nextTools.slice();
		},
		get messages() {
			return messages;
		},
		set messages(nextMessages: AgentMessage[]) {
			messages = nextMessages.slice();
		},
		declaredTools: initialState?.declaredTools?.slice(),
		isStreaming: false,
		streamingMessage: undefined,
		pendingToolCalls: new Set<string>(),
		errorMessage: undefined,
		providerDiagnostic: undefined,
	};
}

/** Options for constructing an {@link Agent}. */
export interface AgentOptions {
	/** @internal Construction-time channel for senpi's session layer only. */
	internalChannel?: InternalAgentChannel;
	initialState?: AgentInitialState;
	convertToLlm?: (messages: AgentMessage[]) => Message[] | Promise<Message[]>;
	transformContext?: (messages: AgentMessage[], signal?: AbortSignal) => Promise<AgentMessage[]>;
	streamFn: StreamFn;
	getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;
	onPayload?: SimpleStreamOptions["onPayload"];
	onResponse?: SimpleStreamOptions["onResponse"];
	onProviderStreamEvent?: SimpleStreamOptions["onProviderStreamEvent"];
	beforeToolCall?: (context: BeforeToolCallContext, signal?: AbortSignal) => Promise<BeforeToolCallResult | undefined>;
	afterToolCall?: (context: AfterToolCallContext, signal?: AbortSignal) => Promise<AfterToolCallResult | undefined>;
	finishTurn?: FinishTurn;
	prepareRequest?: PrepareRequest;
	prepareNextTurn?: (
		signal?: AbortSignal,
	) => Promise<AgentLoopTurnUpdate | undefined> | AgentLoopTurnUpdate | undefined;
	prepareNextTurnWithContext?: (
		context: PrepareNextTurnContext,
		signal?: AbortSignal,
	) => Promise<AgentLoopTurnUpdate | undefined> | AgentLoopTurnUpdate | undefined;
	steeringMode?: QueueMode;
	followUpMode?: QueueMode;
	/** Lets the owner of queued input commit its consumption before the loop sends it (senpi#3549). */
	queuedInputPort?: QueuedInputPort;
	sessionId?: string;
	thinkingBudgets?: ThinkingBudgets;
	transport?: Transport;
	timeoutMs?: number;
	streamStartTimeoutMs?: number;
	/** Maximum time to await each raw subscriber; defaults to 60 seconds. */
	listenerTimeoutMs?: number;
	streamKeepAliveTimeoutMs?: number;
	transportSilenceTimeoutMs?: number;
	maxRetryDelayMs?: number;
	toolExecution?: ToolExecutionMode;
	toolHost?: AgentLoopConfig["toolHost"];
	batchStoreFactory?: AgentLoopConfig["batchStoreFactory"];
	afterToolFreeze?: AgentLoopConfig["afterToolFreeze"];
	executionScope?: AgentLoopConfig["executionScope"];
	/** Makes each finished model step durable before the loop acts on it (hosted custody, C6 C.P3); unset on fused and split-local. */
	commitStep?: AgentLoopConfig["commitStep"];
	onExecutionPipeline?: AgentLoopConfig["onExecutionPipeline"];
	removedToolHints?: Record<string, string>;
	unknownToolHint?: AgentLoopConfig["unknownToolHint"];
	resolveUnknownToolCall?: AgentLoopConfig["resolveUnknownToolCall"];
	abortServerSideFallback?: boolean;
	/** Cursor exec-channel tool handlers; see {@link AgentLoopConfig.cursorExecHandlers}. */
	cursorExecHandlers?: AgentLoopConfig["cursorExecHandlers"];
}

/**
 * Claimed messages going back to their queue. Both answers are false once a clear landed after the claim:
 * `restorable` asks before anything is recorded, `restore` puts the messages back only while that still holds.
 */
export interface QueuedGiveBack {
	restorable(): boolean;
	restore(): boolean;
}

/** The owner side of the steering and follow-up queues; every drain, restore and consumption goes through it. */
export interface QueuedInputPort {
	/** Runs `drain` (the native queue's drain) under the owner's gate and returns what it may hand to a turn. */
	claim(queue: "steering" | "followUp", drain: () => AgentMessage[]): Promise<AgentMessage[]>;
	/** Gives claimed messages back under the owner's gate; a clear that landed after the claim wins. */
	release(queue: "steering" | "followUp", messages: AgentMessage[], giveBack: QueuedGiveBack): Promise<void>;
	/**
	 * Called with drained queued messages before any of them enters the context or a provider request.
	 * Resolve once their consumption is durable; a rejection restores them and fails this attempt.
	 */
	commitConsumption(queue: "steering" | "followUp", messages: AgentMessage[]): Promise<void>;
}

export interface AgentContinuationOptions {
	/** Keep queued steering and follow-up input out of the continuation's first provider request only. */
	deferQueuedMessages?: boolean;
	/** Override the provider stream idle timeout for the continuation's first provider request only. */
	timeoutMs?: number;
	/** Override the provider stream-start timeout for the continuation's first provider request only. */
	streamStartTimeoutMs?: number;
}

const LLM_ROLES: ReadonlySet<string> = new Set(["user", "assistant", "toolResult", "system"]);

/** A queued message with an app-defined role (monitor, task or background-command notices). */
function isBackgroundNotice(message: AgentMessage): boolean {
	return !LLM_ROLES.has(message.role);
}

class PendingMessageQueue {
	private messages: AgentMessage[] = [];
	private clearGeneration = 0;
	public mode: QueueMode;

	constructor(mode: QueueMode) {
		this.mode = mode;
	}

	enqueue(message: AgentMessage): void {
		this.messages.push(message);
	}

	hasItems(): boolean {
		return this.messages.length > 0;
	}

	getClearGeneration(): number {
		return this.clearGeneration;
	}

	/**
	 * `one-at-a-time` gives each queued LLM message (user, assistant, tool result, system) its own
	 * drain. Background notices (custom roles, such as monitor or task events) queued back to back
	 * are one batch: a burst of events is answered by one turn instead of one turn per event.
	 */
	peek(): AgentMessage[] {
		if (this.mode === "all") return this.messages.slice();
		const first = this.messages[0];
		if (!first) return [];
		if (!isBackgroundNotice(first)) return [first];
		let end = 1;
		while (end < this.messages.length && isBackgroundNotice(this.messages[end]!)) end++;
		return this.messages.slice(0, end);
	}

	/** Every queued message, whatever the drain mode. */
	all(): AgentMessage[] {
		return this.messages.slice();
	}

	drain(): AgentMessage[] {
		const drained = this.peek();
		this.messages = this.messages.slice(drained.length);
		return drained;
	}

	prepend(messages: AgentMessage[]): void {
		this.messages = [...messages, ...this.messages];
	}

	/** Remove this exact message object; false when it is no longer queued (already drained). */
	remove(message: AgentMessage): boolean {
		const index = this.messages.indexOf(message);
		if (index === -1) return false;
		this.messages.splice(index, 1);
		return true;
	}

	/** Swap this exact message object for another in place; false when it is no longer queued. */
	replace(message: AgentMessage, next: AgentMessage): boolean {
		const index = this.messages.indexOf(message);
		if (index === -1) return false;
		this.messages[index] = next;
		return true;
	}

	clear(): void {
		this.messages = [];
		this.clearGeneration++;
	}
}

type AgentListener = (event: AgentEvent, signal: AbortSignal) => Promise<void> | void;

type ActiveRun = {
	promise: Promise<void>;
	resolve: () => void;
	abortController: AbortController;
	suppressQueuedMessageDrain: boolean;
	listenerWaits: Set<() => void>;
	retiredListeners: Set<AgentListener>;
	listenerFailure?: Error;
};

/**
 * Stateful wrapper around the low-level agent loop.
 *
 * `Agent` owns the current transcript, emits lifecycle events, executes tools,
 * and exposes queueing APIs for steering and follow-up messages.
 */
export class Agent {
	readonly #internalChannel: InternalAgentChannel | undefined;
	private _state: MutableAgentState;
	private readonly listeners = new Set<AgentListener>();
	private readonly listenerIds = new WeakMap<AgentListener, number>();
	private nextListenerId = 0;
	private readonly steeringQueue: PendingMessageQueue;
	private readonly followUpQueue: PendingMessageQueue;
	/** The last run ended in a provider error with follow-ups queued: the next run takes them at its first turn. */
	private followUpsParked = false;

	public convertToLlm: (messages: AgentMessage[]) => Message[] | Promise<Message[]>;
	public transformContext?: (messages: AgentMessage[], signal?: AbortSignal) => Promise<AgentMessage[]>;
	public streamFunction: StreamFn;
	public getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;
	public onPayload?: SimpleStreamOptions["onPayload"];
	public onResponse?: SimpleStreamOptions["onResponse"];
	public onProviderStreamEvent?: SimpleStreamOptions["onProviderStreamEvent"];
	public beforeToolCall?: (
		context: BeforeToolCallContext,
		signal?: AbortSignal,
	) => Promise<BeforeToolCallResult | undefined>;
	public afterToolCall?: (
		context: AfterToolCallContext,
		signal?: AbortSignal,
	) => Promise<AfterToolCallResult | undefined>;
	public finishTurn?: FinishTurn;
	public queuedInputPort?: QueuedInputPort;
	public prepareRequest?: PrepareRequest;
	public prepareNextTurn?: (
		signal?: AbortSignal,
	) => Promise<AgentLoopTurnUpdate | undefined> | AgentLoopTurnUpdate | undefined;
	public prepareNextTurnWithContext?: (
		context: PrepareNextTurnContext,
		signal?: AbortSignal,
	) => Promise<AgentLoopTurnUpdate | undefined> | AgentLoopTurnUpdate | undefined;
	private activeRun?: ActiveRun;
	/** Session identifier forwarded to providers for cache-aware backends. */
	public sessionId?: string;
	/** Optional per-level thinking token budgets forwarded to the stream function. */
	public thinkingBudgets?: ThinkingBudgets;
	/** Preferred transport forwarded to the stream function. */
	public transport: Transport;
	public timeoutMs?: number;
	/** Optional bound on the wait for the first provider stream event. */
	public streamStartTimeoutMs?: number;
	public readonly listenerTimeoutMs: number;
	/** Optional bound on how long keep-alives alone may hold a provider request without content. */
	public streamKeepAliveTimeoutMs?: number;
	/** Optional bound on a provider request that receives no bytes at all, on routes that send keep-alives. */
	public transportSilenceTimeoutMs?: number;
	private readonly transportActivityListeners = new Set<() => void>();
	private readonly transportSilenceListeners = new Set<(status: TransportSilenceStatus) => void>();
	/** Optional cap for provider-requested retry delays. */
	public maxRetryDelayMs?: number;
	/** Tool execution strategy for assistant messages that contain multiple tool calls. */
	public toolExecution: ToolExecutionMode;
	public toolHost?: AgentLoopConfig["toolHost"];
	public batchStoreFactory?: AgentLoopConfig["batchStoreFactory"];
	public afterToolFreeze?: AgentLoopConfig["afterToolFreeze"];
	public executionScope: NonNullable<AgentLoopConfig["executionScope"]>;
	private readonly commitStep?: AgentLoopConfig["commitStep"];
	public getExecutionScope?: () => NonNullable<AgentLoopConfig["executionScope"]>;
	public onExecutionPipeline?: AgentLoopConfig["onExecutionPipeline"];
	/** See `AgentLoopConfig.messageRecorded`; a session sets it to its durable transcript write. */
	public messageRecorded?: AgentLoopConfig["messageRecorded"];
	/** Migration guidance returned when a removed tool name is called. */
	public removedToolHints: Record<string, string>;
	/** Guidance for an unknown tool name that no removed-tool hint covers. */
	public unknownToolHint?: AgentLoopConfig["unknownToolHint"];
	/** Optional call-time resolver for tools absent from the request context. */
	public resolveUnknownToolCall?: AgentLoopConfig["resolveUnknownToolCall"];
	/** Forwarded to the stream function; providers without server-side fallback ignore it. */
	public abortServerSideFallback?: boolean;
	/** Cursor exec-channel tool handlers; see {@link AgentLoopConfig.cursorExecHandlers}. */
	public cursorExecHandlers?: AgentLoopConfig["cursorExecHandlers"];

	async buildProviderContext(context: AgentContext, signal?: AbortSignal): Promise<TranscriptContext> {
		return buildProviderContextFromAgentContext(
			context,
			{ convertToLlm: this.convertToLlm, transformContext: this.transformContext, model: this._state.model },
			signal,
		);
	}

	constructor(options: AgentOptions) {
		// Older compiled consumers may omit options or streamFn even though the current API requires them.
		const runtimeOptions: Partial<AgentOptions> = options ?? {};
		this.#internalChannel = runtimeOptions.internalChannel;
		this._state = createMutableAgentState(runtimeOptions.initialState);
		this.convertToLlm = runtimeOptions.convertToLlm ?? defaultConvertToLlm;
		this.transformContext = runtimeOptions.transformContext;
		this.streamFunction = runtimeOptions.streamFn ?? getDefaultStreamFn();
		this.getApiKey = runtimeOptions.getApiKey;
		this.onPayload = runtimeOptions.onPayload;
		this.onResponse = runtimeOptions.onResponse;
		this.onProviderStreamEvent = runtimeOptions.onProviderStreamEvent;
		this.beforeToolCall = runtimeOptions.beforeToolCall;
		this.afterToolCall = runtimeOptions.afterToolCall;
		this.finishTurn = runtimeOptions.finishTurn;
		this.queuedInputPort = runtimeOptions.queuedInputPort;
		this.prepareRequest = runtimeOptions.prepareRequest;
		this.prepareNextTurn = runtimeOptions.prepareNextTurn;
		this.prepareNextTurnWithContext = runtimeOptions.prepareNextTurnWithContext;
		this.steeringQueue = new PendingMessageQueue(runtimeOptions.steeringMode ?? "one-at-a-time");
		this.followUpQueue = new PendingMessageQueue(runtimeOptions.followUpMode ?? "one-at-a-time");
		this.sessionId = runtimeOptions.sessionId;
		this.thinkingBudgets = runtimeOptions.thinkingBudgets;
		this.transport = runtimeOptions.transport ?? "auto";
		this.timeoutMs = runtimeOptions.timeoutMs;
		this.streamStartTimeoutMs = runtimeOptions.streamStartTimeoutMs;
		this.listenerTimeoutMs = runtimeOptions.listenerTimeoutMs ?? 60_000;
		if (!Number.isFinite(this.listenerTimeoutMs) || this.listenerTimeoutMs <= 0) {
			throw new RangeError("listenerTimeoutMs must be positive and finite");
		}
		this.streamKeepAliveTimeoutMs = runtimeOptions.streamKeepAliveTimeoutMs;
		this.transportSilenceTimeoutMs = runtimeOptions.transportSilenceTimeoutMs;
		this.maxRetryDelayMs = runtimeOptions.maxRetryDelayMs;
		this.toolExecution = runtimeOptions.toolExecution ?? "parallel";
		this.toolHost = runtimeOptions.toolHost;
		this.batchStoreFactory = runtimeOptions.batchStoreFactory;
		this.afterToolFreeze = runtimeOptions.afterToolFreeze;
		this.executionScope = runtimeOptions.executionScope ?? { id: crypto.randomUUID(), root: "" };
		this.commitStep = runtimeOptions.commitStep;
		this.onExecutionPipeline = runtimeOptions.onExecutionPipeline;
		this.removedToolHints = runtimeOptions.removedToolHints ?? {};
		this.unknownToolHint = runtimeOptions.unknownToolHint;
		this.resolveUnknownToolCall = runtimeOptions.resolveUnknownToolCall;
		this.abortServerSideFallback = runtimeOptions.abortServerSideFallback;
		this.cursorExecHandlers = runtimeOptions.cursorExecHandlers;
	}

	/**
	 * Subscribe to agent lifecycle events.
	 *
	 * Listener promises are awaited in subscription order, within listenerTimeoutMs,
	 * and are included in settlement. Abort releases outstanding waits; listeners
	 * receive the run's abort signal and must stop their own asynchronous work.
	 *
	 * `agent_end` is the final emitted event for a run, but the agent does not
	 * become idle until all awaited listeners for that event have settled.
	 */
	/**
	 * Bytes the provider reports for the active request (SSE pings, keep-alive comments), before or between assistant
	 * events. A caller that bounds a request's wait (the session retry watchdog) reads these as liveness. Returns the
	 * unsubscribe.
	 */
	onTransportActivity(listener: () => void): () => void {
		this.transportActivityListeners.add(listener);
		return () => this.transportActivityListeners.delete(listener);
	}

	/** The provider-wait status of the active request (senpi#4608). Returns the unsubscribe. */
	onTransportSilence(listener: (status: TransportSilenceStatus) => void): () => void {
		this.transportSilenceListeners.add(listener);
		return () => this.transportSilenceListeners.delete(listener);
	}

	subscribe(listener: (event: AgentEvent, signal: AbortSignal) => Promise<void> | void): () => void {
		if (!this.listenerIds.has(listener)) this.listenerIds.set(listener, ++this.nextListenerId);
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/**
	 * Current agent state.
	 *
	 * Assigning `state.tools` or `state.messages` copies the provided top-level array.
	 */
	get state(): AgentState {
		return this._state;
	}

	/** Controls how queued steering messages are drained. */
	set steeringMode(mode: QueueMode) {
		this.steeringQueue.mode = mode;
	}

	get steeringMode(): QueueMode {
		return this.steeringQueue.mode;
	}

	/** Controls how queued follow-up messages are drained. */
	set followUpMode(mode: QueueMode) {
		this.followUpQueue.mode = mode;
	}

	get followUpMode(): QueueMode {
		return this.followUpQueue.mode;
	}

	/**
	 * Queue a message to be injected after the current assistant turn finishes. `ahead` puts it before
	 * the messages already queued (an answer the agent asked for, senpi#3785).
	 */
	steer(message: AgentMessage, options?: { readonly ahead?: boolean }): void {
		if (options?.ahead) this.steeringQueue.prepend([message]);
		else this.steeringQueue.enqueue(message);
	}

	/** Queue a message to run only after the agent would otherwise stop; `ahead` as for `steer`. */
	followUp(message: AgentMessage, options?: { readonly ahead?: boolean }): void {
		if (options?.ahead) this.followUpQueue.prepend([message]);
		else this.followUpQueue.enqueue(message);
	}

	/**
	 * Remove one queued steering or follow-up message by identity; false once it was drained into a turn.
	 * Naming a queue removes only from that queue.
	 */
	removeQueuedMessage(message: AgentMessage, queue?: "steer" | "followUp"): boolean {
		if (queue === "steer") return this.steeringQueue.remove(message);
		if (queue === "followUp") return this.followUpQueue.remove(message);
		return this.steeringQueue.remove(message) || this.followUpQueue.remove(message);
	}

	/** Replace one queued message by identity, keeping its place; false once it was drained into a turn. */
	replaceQueuedMessage(message: AgentMessage, next: AgentMessage): boolean {
		return this.steeringQueue.replace(message, next) || this.followUpQueue.replace(message, next);
	}

	/** Remove all queued steering messages. */
	clearSteeringQueue(): void {
		this.steeringQueue.clear();
	}

	/** Remove all queued follow-up messages. */
	clearFollowUpQueue(): void {
		this.followUpQueue.clear();
	}

	/** Remove all queued steering and follow-up messages. */
	clearAllQueues(): void {
		this.clearSteeringQueue();
		this.clearFollowUpQueue();
	}

	/** Returns true when either queue still contains pending messages. */
	hasQueuedMessages(): boolean {
		return this.steeringQueue.hasItems() || this.followUpQueue.hasItems();
	}

	/** Preview next-turn messages, or both queues with { all: true }, without consuming them. */
	peekQueuedMessages(options?: { all?: boolean }): AgentMessage[] {
		// `all` is every queued message: in `one-at-a-time` mode a queue's next drain is only its head (omo#14428).
		if (options?.all) return [...this.steeringQueue.all(), ...this.followUpQueue.all()];
		const steering = this.steeringQueue.peek();
		return steering.length > 0 ? steering : this.followUpQueue.peek();
	}

	/** Active abort signal for the current run, if any. */
	get signal(): AbortSignal | undefined {
		return this.activeRun?.abortController.signal;
	}

	/** Abort the current run, if one is active. */
	abort(reason?: unknown): void {
		this.activeRun?.abortController.abort(reason);
	}

	/** Release observer waits owned by the current run without retiring their subscriptions. */
	releaseHeldListeners(): number {
		const waiting = [...(this.activeRun?.listenerWaits ?? [])];
		for (const release of waiting) release();
		return waiting.length;
	}

	/** An independent settlement guard must allow each ordered subscriber its own budget. */
	get listenerSettlementTimeoutMs(): number {
		return this.listenerTimeoutMs * Math.max(1, this.listeners.size);
	}

	/**
	 * Keep queued steering and follow-up messages for an external owner after
	 * this run reaches agent_end, without changing the active abort signal.
	 * This is ownership suppression for one active run; terminal error/abort
	 * parking is a separate stop-reason policy enforced by the run lifecycle.
	 */
	suppressQueuedMessageDrain(): void {
		if (this.activeRun) {
			this.activeRun.suppressQueuedMessageDrain = true;
		}
	}

	/**
	 * Resolve when the current run and all awaited event listeners have finished.
	 *
	 * This resolves after `agent_end` listeners settle.
	 */
	waitForIdle(): Promise<void> {
		return this.activeRun?.promise ?? Promise.resolve();
	}

	/**
	 * Clear transcript state, runtime state, and queued messages. Fork: the prompt/tool baseline is agent state
	 * (`systemPrompt`, `tools`), so transcript system messages are conversation content and are cleared too.
	 */
	reset(): void {
		if (this.activeRun) {
			throw new Error("Agent is already processing. Wait for completion before resetting.");
		}

		this._state.messages = [];
		this._state.isStreaming = false;
		this._state.streamingMessage = undefined;
		this._state.pendingToolCalls = new Set<string>();
		this._state.errorMessage = undefined;
		this._state.providerDiagnostic = undefined;
		this.clearFollowUpQueue();
		this.clearSteeringQueue();
	}

	/** Start a new prompt from text, a single message, or a batch of messages. */
	async prompt(message: AgentMessage | AgentMessage[]): Promise<void>;
	async prompt(input: string, images?: ImageContent[]): Promise<void>;
	async prompt(input: string | AgentMessage | AgentMessage[], images?: ImageContent[]): Promise<void> {
		if (this.activeRun) {
			throw new Error(
				"Agent is already processing a prompt. Use steer() or followUp() to queue messages, or wait for completion.",
			);
		}
		const messages = this.normalizePromptInput(input, images);
		await this.runPromptMessages(messages);
	}

	/**
	 * Continue by delivering queued input first when a compaction leaves custom context at the tail.
	 * Queue-first recovery takes precedence over `deferQueuedMessages`: the selected queued message is
	 * the continuation input, while timeout overrides still apply to its first provider request.
	 */
	async continueWithQueuedMessages(options: AgentContinuationOptions = {}): Promise<void> {
		if (this.activeRun) {
			throw new Error("Agent is already processing. Wait for completion before continuing.");
		}

		if (this._state.messages[this._state.messages.length - 1]?.role === "assistant") {
			await this.continue(options);
			return;
		}

		if (this.steeringQueue.hasItems()) {
			await this.runQueuedMessages("steering", {
				skipInitialSteeringPoll: true,
				initialRequestTimeoutMs: options.timeoutMs,
				initialRequestStreamStartTimeoutMs: options.streamStartTimeoutMs,
			});
			return;
		}

		if (this.followUpQueue.hasItems()) {
			await this.runQueuedMessages("followUp", {
				initialRequestTimeoutMs: options.timeoutMs,
				initialRequestStreamStartTimeoutMs: options.streamStartTimeoutMs,
			});
			return;
		}

		await this.continue(options);
	}

	/**
	 * Continue from the current transcript. The last message must be a user or tool-result message.
	 * Queue deferral and timeout overrides apply only to the first provider request; later requests in
	 * the same run and later runs use the configured Agent defaults.
	 */
	async continue(options: AgentContinuationOptions = {}): Promise<void> {
		if (this.activeRun) {
			throw new Error("Agent is already processing. Wait for completion before continuing.");
		}

		const lastMessage = this._state.messages[this._state.messages.length - 1];
		if (!lastMessage || this._state.messages.every((message) => message.role === "system")) {
			throw new Error("No messages to continue from");
		}

		if (lastMessage.role === "assistant") {
			if (this.steeringQueue.hasItems()) {
				await this.runQueuedMessages("steering", {
					skipInitialSteeringPoll: true,
					initialRequestTimeoutMs: options.timeoutMs,
					initialRequestStreamStartTimeoutMs: options.streamStartTimeoutMs,
				});
				return;
			}

			if (this.followUpQueue.hasItems()) {
				await this.runQueuedMessages("followUp", {
					initialRequestTimeoutMs: options.timeoutMs,
					initialRequestStreamStartTimeoutMs: options.streamStartTimeoutMs,
				});
				return;
			}

			throw new Error("Cannot continue from message role: assistant");
		}

		await this.runContinuation(options);
	}

	private normalizePromptInput(
		input: string | AgentMessage | AgentMessage[],
		images?: ImageContent[],
	): AgentMessage[] {
		if (Array.isArray(input)) {
			return input;
		}

		if (typeof input !== "string") {
			return [input];
		}

		const content: Array<TextContent | ImageContent> = [{ type: "text", text: input }];
		if (images && images.length > 0) {
			content.push(...images);
		}
		return [{ role: "user", content, timestamp: Date.now() }];
	}

	private async runPromptMessages(
		messages: AgentMessage[],
		options: {
			skipInitialSteeringPoll?: boolean;
			initialRequestTimeoutMs?: number;
			initialRequestStreamStartTimeoutMs?: number;
		} = {},
	): Promise<void> {
		await this.runWithLifecycle(async (signal) => {
			await runAgentLoop(
				messages,
				this.createContextSnapshot(),
				// A run started from new input takes follow-ups an error-ended run parked; a retry or other continuation
				// leaves them for that run (omo#14428).
				this.createLoopConfig({ ...options, takeParkedFollowUps: true }),
				(event) => this.processEvents(event),
				signal,
				this.streamFunction,
			);
		});
	}

	/**
	 * Starts a run from one queue. Without a port the queue is drained now, as before; with one, the drain is
	 * claimed and its consumption committed inside the run, before any of it reaches the context.
	 */
	private async runQueuedMessages(
		queue: "steering" | "followUp",
		options: Parameters<Agent["runPromptMessages"]>[1],
	): Promise<void> {
		const pendingQueue = queue === "steering" ? this.steeringQueue : this.followUpQueue;
		const port = this.queuedInputPort;
		// This run starts from the queue itself, so it takes the parked input in the queue's own drain order.
		this.followUpsParked = false;
		if (!port) {
			await this.runPromptMessages(pendingQueue.drain(), options);
			return;
		}
		await this.runWithLifecycle(async (signal) => {
			const messages = await this.takeQueuedMessages(queue);
			if (messages.length === 0) return;
			await runAgentLoop(
				messages,
				this.createContextSnapshot(),
				this.createLoopConfig(options),
				(event) => this.processEvents(event),
				signal,
				this.streamFunction,
			);
		});
	}

	/**
	 * Takes one queue's messages for a run: a plain drain without a port; with one, a claim whose consumption is
	 * committed before the caller puts anything into the context, released again if that commit fails.
	 */
	private async takeQueuedMessages(queue: "steering" | "followUp"): Promise<AgentMessage[]> {
		const pendingQueue = queue === "steering" ? this.steeringQueue : this.followUpQueue;
		const port = this.queuedInputPort && localFailurePort(this.queuedInputPort);
		if (!port) return pendingQueue.drain();
		let generation = pendingQueue.getClearGeneration();
		const messages = await port.claim(queue, () => {
			generation = pendingQueue.getClearGeneration();
			return pendingQueue.drain();
		});
		if (messages.length === 0) return messages;
		try {
			await port.commitConsumption(queue, messages);
		} catch (error) {
			await port.release(queue, messages, this.giveBack(queue, messages, generation));
			throw error;
		}
		return messages;
	}

	/** The one give-back every queue exit uses: a clear since `generation` (read at the claim) wins. */
	private giveBack(queue: "steering" | "followUp", messages: AgentMessage[], generation: number): QueuedGiveBack {
		const pendingQueue = queue === "steering" ? this.steeringQueue : this.followUpQueue;
		const restorable = () => pendingQueue.getClearGeneration() === generation;
		return {
			restorable,
			restore: () => {
				if (!restorable()) return false;
				pendingQueue.prepend(messages);
				return true;
			},
		};
	}

	private async runContinuation(options: AgentContinuationOptions = {}): Promise<void> {
		await this.runWithLifecycle(async (signal) => {
			await runAgentLoopContinue(
				this.createContextSnapshot(),
				this.createLoopConfig({
					skipInitialSteeringPoll: options.deferQueuedMessages,
					initialRequestTimeoutMs: options.timeoutMs,
					initialRequestStreamStartTimeoutMs: options.streamStartTimeoutMs,
				}),
				(event) => this.processEvents(event),
				signal,
				this.streamFunction,
			);
		});
	}

	private createContextSnapshot(): AgentContext {
		return {
			systemPrompt: this._state.systemPrompt,
			...(this._state.systemPromptStablePrefix === undefined
				? {}
				: { systemPromptStablePrefix: this._state.systemPromptStablePrefix }),
			messages: this._state.messages.slice(),
			tools: this._state.tools.slice(),
			...(this._state.declaredTools ? { declaredTools: this._state.declaredTools.slice() } : {}),
		};
	}

	private createLoopConfig(
		options: {
			skipInitialSteeringPoll?: boolean;
			initialRequestTimeoutMs?: number;
			initialRequestStreamStartTimeoutMs?: number;
			takeParkedFollowUps?: boolean;
		} = {},
	): InternalLoopConfig {
		let skipInitialSteeringPoll = options.skipInitialSteeringPoll === true;
		const takeFollowUpsAtStart = options.takeParkedFollowUps === true && this.followUpsParked;
		if (takeFollowUpsAtStart) this.followUpsParked = false;
		let steeringQueueGeneration = this.steeringQueue.getClearGeneration();
		let followUpQueueGeneration = this.followUpQueue.getClearGeneration();
		const finishTurn = this.finishTurn;
		const queuedInputPort = this.queuedInputPort && localFailurePort(this.queuedInputPort);
		const giveBack = (queue: "steering" | "followUp", messages: AgentMessage[]): QueuedGiveBack =>
			this.giveBack(queue, messages, queue === "steering" ? steeringQueueGeneration : followUpQueueGeneration);
		const reasoning = (this._state.reasoningBaseline as ThinkingLevel | undefined) ?? this._state.thinkingLevel;
		return {
			...internalLoopSink(this.#internalChannel),
			model: this._state.model,
			reasoning: reasoning === "off" ? undefined : reasoning,
			thinkingSelection: this._state.thinkingSelection,
			sessionId: this.sessionId,
			onPayload: this.onPayload,
			onResponse: this.onResponse,
			onProviderStreamEvent: this.onProviderStreamEvent,
			transport: this.transport,
			thinkingBudgets: this.thinkingBudgets,
			timeoutMs: this.timeoutMs,
			streamStartTimeoutMs: this.streamStartTimeoutMs,
			streamKeepAliveTimeoutMs: this.streamKeepAliveTimeoutMs,
			onTransportActivity: () => {
				for (const listener of this.transportActivityListeners) listener();
			},
			transportSilenceTimeoutMs: this.transportSilenceTimeoutMs,
			onTransportSilence: (status) => {
				for (const listener of this.transportSilenceListeners) listener(status);
			},
			initialRequestTimeoutMs: options.initialRequestTimeoutMs,
			initialRequestStreamStartTimeoutMs: options.initialRequestStreamStartTimeoutMs,
			maxRetryDelayMs: this.maxRetryDelayMs,
			abortServerSideFallback: this.abortServerSideFallback,
			cursorExecHandlers: this.cursorExecHandlers,
			toolExecution: this.toolExecution,
			toolHost: this.toolHost,
			batchStoreFactory: this.batchStoreFactory,
			afterToolFreeze: this.afterToolFreeze,
			executionScope: this.getExecutionScope?.() ?? this.executionScope,
			...(this.commitStep ? { commitStep: this.commitStep } : {}),
			onExecutionPipeline: this.onExecutionPipeline,
			messageRecorded: this.messageRecorded,
			removedToolHints: this.removedToolHints,
			unknownToolHint: this.unknownToolHint,
			resolveUnknownToolCall: this.resolveUnknownToolCall,
			beforeToolCall: this.beforeToolCall,
			afterToolCall: this.afterToolCall,
			// `{ action: "end" }` ends the run without polling queues, so the fork's post-run queue drain is
			// suppressed for this run as well: queued input stays for its owner.
			finishTurn: finishTurn
				? async (turn, signal): Promise<AgentTurnDecision | undefined> => {
						const decision = (await finishTurn(turn, signal)) ?? undefined;
						if (decision?.action === "end") this.suppressQueuedMessageDrain();
						return decision;
					}
				: undefined,
			prepareRequest: this.prepareRequest,
			prepareNextTurn:
				this.prepareNextTurnWithContext || this.prepareNextTurn
					? async (context) => {
							if (this.prepareNextTurnWithContext) {
								return await this.prepareNextTurnWithContext(context, this.signal);
							}
							return await this.prepareNextTurn?.(this.signal);
						}
					: undefined,
			convertToLlm: this.convertToLlm,
			transformContext: this.transformContext,
			getApiKey: this.getApiKey,
			getSteeringMessages: async () => {
				if (skipInitialSteeringPoll) {
					skipInitialSteeringPoll = false;
					return [];
				}
				const drain = () => {
					steeringQueueGeneration = this.steeringQueue.getClearGeneration();
					return this.steeringQueue.drain();
				};
				return queuedInputPort ? queuedInputPort.claim("steering", drain) : drain();
			},
			takeFollowUpsAtStart,
			getFollowUpMessages: async () => {
				const drain = () => {
					followUpQueueGeneration = this.followUpQueue.getClearGeneration();
					return this.followUpQueue.drain();
				};
				return queuedInputPort ? queuedInputPort.claim("followUp", drain) : drain();
			},
			commitQueuedConsumption: queuedInputPort
				? (queue, messages) => queuedInputPort.commitConsumption(queue, messages)
				: undefined,
			restorePendingMessages: async (queue, messages) => {
				if (queuedInputPort) await queuedInputPort.release(queue, messages, giveBack(queue, messages));
				else giveBack(queue, messages).restore();
			},
		};
	}

	private async runWithLifecycle(executor: (signal: AbortSignal) => Promise<void>): Promise<void> {
		if (this.activeRun) {
			throw new Error("Agent is already processing.");
		}

		const abortController = new AbortController();
		let resolvePromise = () => {};
		const promise = new Promise<void>((resolve) => {
			resolvePromise = resolve;
		});
		const run: ActiveRun = {
			promise,
			resolve: resolvePromise,
			abortController,
			suppressQueuedMessageDrain: false,
			listenerWaits: new Set(),
			retiredListeners: new Set(),
		};
		this.activeRun = run;

		this._state.isStreaming = true;
		this._state.streamingMessage = undefined;
		this._state.errorMessage = undefined;
		this._state.providerDiagnostic = undefined;

		try {
			await executor(abortController.signal);
			// A provider-returned terminal error/abort has no safe implicit owner for
			// queued work. Park it until an external retry/compaction owner continues,
			// or until a later admitted prompt drains it through the normal queue poll.
			while (
				!abortController.signal.aborted &&
				!this.activeRun?.suppressQueuedMessageDrain &&
				this.canDrainQueuedMessagesAfterRun() &&
				this.hasQueuedMessages()
			) {
				await this.runQueuedMessagesAfterAgentEnd(abortController.signal);
			}
			// Follow-ups an error-ended run parked join the next run's first turn boundary, so their entries are
			// written even when that run's provider request fails too (omo#14428). A suppressed drain only hands this
			// run's post-run decision to its owner (a retry, a compaction, agent_before_settle); the mark affects only
			// the next run, so it holds either way.
			this.followUpsParked =
				!abortController.signal.aborted &&
				this.followUpQueue.hasItems() &&
				this.lastAssistantStopReason() === "error";
		} catch (error) {
			await this.handleRunFailure(error, abortController.signal.aborted && error !== run.listenerFailure);
		} finally {
			this.finishRun();
		}
	}

	private lastAssistantStopReason(): string | undefined {
		const lastMessage = this._state.messages.at(-1);
		return lastMessage?.role === "assistant" ? lastMessage.stopReason : undefined;
	}

	private canDrainQueuedMessagesAfterRun(): boolean {
		const lastMessage = this._state.messages[this._state.messages.length - 1];
		return (
			lastMessage?.role !== "assistant" ||
			(lastMessage.stopReason !== "error" && lastMessage.stopReason !== "aborted")
		);
	}

	private async runQueuedMessagesAfterAgentEnd(signal: AbortSignal): Promise<void> {
		const queuedSteering = this.steeringQueue.hasItems() ? await this.takeQueuedMessages("steering") : [];
		if (queuedSteering.length > 0) {
			await runAgentLoop(
				queuedSteering,
				this.createContextSnapshot(),
				this.createLoopConfig({ skipInitialSteeringPoll: true }),
				(event) => this.processEvents(event),
				signal,
				this.streamFunction,
			);
			return;
		}

		const queuedFollowUps = this.followUpQueue.hasItems() ? await this.takeQueuedMessages("followUp") : [];
		if (queuedFollowUps.length === 0) {
			return;
		}

		await runAgentLoop(
			queuedFollowUps,
			this.createContextSnapshot(),
			this.createLoopConfig(),
			(event) => this.processEvents(event),
			signal,
			this.streamFunction,
		);
	}

	private async handleRunFailure(error: unknown, aborted: boolean): Promise<void> {
		const providerDiagnostic = aborted ? undefined : readProviderDiagnostic(error);
		const failureMessage = {
			role: "assistant",
			content: [{ type: "text", text: "" }],
			api: this._state.model.api,
			provider: this._state.model.provider,
			model: this._state.model.id,
			usage: EMPTY_USAGE,
			stopReason: aborted ? "aborted" : "error",
			errorMessage: error instanceof Error ? error.message : String(error),
			...(providerDiagnostic === undefined ? {} : { providerDiagnostic }),
			...ownedAbortSource(error),
			...(!aborted && isLocalFailure(error) ? { failureSource: "local" as const } : {}),
			timestamp: Date.now(),
		} satisfies AgentMessage;
		// A thrown provider error never passed the stream boundary: classify and redact it the same way (senpi#4282).
		sanitizeProviderErrorMessage(failureMessage);
		await this.processEvents({ type: "message_start", message: failureMessage });
		await this.processEvents({ type: "message_end", message: failureMessage });
		await this.processEvents({ type: "turn_end", message: failureMessage, toolResults: [] });
		await this.processEvents({ type: "agent_end", messages: [failureMessage] });
	}

	private finishRun(): void {
		this._state.isStreaming = false;
		this._state.streamingMessage = undefined;
		this._state.pendingToolCalls = new Set<string>();
		this.activeRun?.resolve();
		this.activeRun = undefined;
	}

	/**
	 * Reduce internal state for a loop event, then await listeners.
	 *
	 * `agent_end` only means no further loop events will be emitted. The run is
	 * considered idle later, after all awaited listeners for `agent_end` finish
	 * and `finishRun()` clears runtime-owned state.
	 */
	private async processEvents(event: AgentEvent): Promise<void> {
		switch (event.type) {
			case "message_start":
				this._state.streamingMessage = event.message;
				break;

			case "message_update":
				this._state.streamingMessage = event.message;
				break;

			case "message_end":
				this._state.streamingMessage = undefined;
				this._state.messages.push(event.message);
				break;

			case "tool_execution_start": {
				const pendingToolCalls = new Set(this._state.pendingToolCalls);
				pendingToolCalls.add(event.toolCallId);
				this._state.pendingToolCalls = pendingToolCalls;
				break;
			}

			case "tool_execution_end": {
				const pendingToolCalls = new Set(this._state.pendingToolCalls);
				pendingToolCalls.delete(event.toolCallId);
				this._state.pendingToolCalls = pendingToolCalls;
				break;
			}

			case "turn_end":
				if (event.message.role === "assistant" && event.message.errorMessage) {
					this._state.errorMessage = event.message.errorMessage;
					this._state.providerDiagnostic = sanitizeProviderDiagnostic(event.message.providerDiagnostic);
				}
				break;

			case "agent_end":
				this._state.streamingMessage = undefined;
				break;
		}

		const run = this.activeRun;
		if (!run) {
			throw new Error("Agent listener invoked outside active run");
		}
		const internal = dispatchInternalAgent(this.#internalChannel, { event });
		if (internal) await internal;
		for (const listener of this.listeners) {
			await this.awaitListener(listener, event, run);
		}
	}

	private async awaitListener(listener: AgentListener, event: AgentEvent, run: ActiveRun): Promise<void> {
		if (run.retiredListeners.has(listener)) return;
		const signal = run.abortController.signal;
		const result = listener(event, signal);
		if (result === undefined) return;
		const interrupted = Promise.withResolvers<"abort" | "timeout">();
		const release = () => {
			if (!run.listenerWaits.delete(release)) return;
			run.retiredListeners.add(listener);
			interrupted.resolve("abort");
		};
		run.listenerWaits.add(release);
		signal.addEventListener("abort", release, { once: true });
		const timer = setTimeout(() => interrupted.resolve("timeout"), this.listenerTimeoutMs);
		if (signal.aborted) release();
		try {
			const outcome = await Promise.race([result.then(() => "done" as const), interrupted.promise]);
			if (outcome !== "timeout") return;
			run.retiredListeners.add(listener);
			const name = listener.name || `subscriber #${this.listenerIds.get(listener)}`;
			const error = markLocalFailure(
				new Error(`Agent subscriber ${name} timed out during ${event.type} after ${this.listenerTimeoutMs}ms`),
			);
			console.warn("Agent subscriber timeout", {
				listener: name,
				event: event.type,
				timeoutMs: this.listenerTimeoutMs,
			});
			run.listenerFailure = error;
			run.abortController.abort(error);
			throw error;
		} finally {
			clearTimeout(timer);
			signal.removeEventListener("abort", release);
			run.listenerWaits.delete(release);
		}
	}

	/**
	 * Emit a host-generated event through the normal listener pipeline.
	 *
	 * Used by the Cursor exec bridge: bridge-run tools execute inside the
	 * provider stream, outside the loop's executor, so their
	 * `tool_execution_start`/`tool_execution_end` lifecycle must be injected
	 * here or the live tool card for a synthesized call never resolves.
	 * A bridge execution may settle after an aborted run has already ended; its
	 * late lifecycle event belongs to that finished run and must be discarded.
	 */
	async emitExternalEvent(event: AgentEvent, runSignal?: AbortSignal): Promise<void> {
		const activeSignal = this.activeRun?.abortController.signal;
		if (!activeSignal || (runSignal && runSignal !== activeSignal)) return;
		await this.processEvents(event);
	}
}
