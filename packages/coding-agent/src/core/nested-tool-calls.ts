/**
 * Tool calls that a tool makes while it runs (`ctx.executeTool()`), for example from codemode
 * scripts. The agent loop does not know about them: the session runs each one through the agent's
 * tool pipeline (`runToolCall`) with its own hooks, emits `tool_execution_*` events with
 * `parentToolCallId`, and records the calls and their usage on the model-issued call's tool result
 * message.
 *
 * Nothing here runs until a tool calls `ctx.executeTool()`.
 */

import type {
	AgentTool,
	AgentToolCall,
	AgentToolCallOutcome,
	AgentToolResult,
	AgentToolUpdateCallback,
} from "@earendil-works/pi-agent-core";
import type {
	AssistantMessage,
	JsonObject,
	NestedToolCallRecord,
	NestedToolCalls,
	TextContent,
	Usage,
} from "@earendil-works/pi-ai";
import type { ExtensionToolHookLifecycleEvent } from "./extensions/runner.ts";
import { combineUsage } from "./usage-totals.ts";

/**
 * Limits of the nested-call record on a tool result: arguments
 * over the per-call or total size are omitted, calls beyond the count are dropped, and the record
 * is marked incomplete when any of that happens.
 */
export const NESTED_CALL_LIMITS = {
	maxCalls: 256,
	maxArgumentBytesPerCall: 8 * 1024,
	maxArgumentBytesTotal: 32 * 1024,
	maxErrorChars: 500,
} as const;

const encoder = new TextEncoder();

/** What the nested calls of one model-issued tool call leave on its tool result message. */
export interface NestedCallSummary {
	/** Becomes `nestedCalls`. Undefined when no nested call was made. */
	calls: NestedToolCalls | undefined;
	/** Summed `usage` of the nested results, added to the message's `usage`. */
	usage: Usage | undefined;
}

/**
 * Collects the nested calls of one model-issued tool call, including calls made by nested tools.
 * The snapshot becomes `nestedCalls` on the tool result message.
 */
export class NestedCallRecorder {
	private readonly calls: NestedToolCallRecord[] = [];
	private readonly active = new Map<NestedToolCallRecord, { start: number; execute?: number; after?: number }>();
	private complete = true;
	private argumentBytes = 0;
	/** Summed usage of every nested result, including calls dropped from the record. */
	private usage: Usage | undefined;

	/** Record a call as it starts. Returns undefined when the call is dropped. */
	start(toolCall: AgentToolCall): NestedToolCallRecord | undefined {
		if (this.calls.length >= NESTED_CALL_LIMITS.maxCalls) {
			this.complete = false;
			return undefined;
		}
		const record: NestedToolCallRecord = {
			id: toolCall.id,
			name: toolCall.name,
			status: "unfinished",
			slowestHandlers: [],
		};
		const json = JSON.stringify(toolCall.arguments ?? {});
		const bytes = encoder.encode(json).length;
		if (
			bytes > NESTED_CALL_LIMITS.maxArgumentBytesPerCall ||
			this.argumentBytes + bytes > NESTED_CALL_LIMITS.maxArgumentBytesTotal
		) {
			record.argumentsBytes = bytes;
			this.complete = false;
		} else {
			record.arguments = JSON.parse(json) as JsonObject;
			this.argumentBytes += bytes;
		}
		this.calls.push(record);
		this.active.set(record, { start: performance.now() });
		return record;
	}

	enter(record: NestedToolCallRecord, stage: "execute" | "after"): void {
		const timing = this.active.get(record);
		if (timing) timing[stage] = performance.now();
	}

	private durations(record: NestedToolCallRecord, now: number) {
		const timing = this.active.get(record);
		if (!timing) return;
		const durationMs = Math.round(now - timing.start);
		const preflightMs = Math.round((timing.execute ?? now) - timing.start);
		const beforeAfter = Math.round((timing.after ?? now) - timing.start);
		return { durationMs, preflightMs, executeMs: beforeAfter - preflightMs, afterMs: durationMs - beforeAfter };
	}

	finish(record: NestedToolCallRecord | undefined, isError: boolean, errorText: string): void {
		if (!record) return;
		record.status = isError ? "error" : "ok";
		Object.assign(record, this.durations(record, performance.now()));
		this.active.delete(record);
		if (isError && errorText) record.error = errorText.slice(0, NESTED_CALL_LIMITS.maxErrorChars);
	}

	addUsage(usage: Usage): void {
		this.usage = this.usage ? combineUsage(this.usage, usage) : usage;
	}

	get totalUsage(): Usage | undefined {
		return this.usage;
	}

	/** Copy of the record so far, or undefined when no nested call was made. */
	snapshot(): NestedToolCalls | undefined {
		if (this.calls.length === 0 && this.complete) return undefined;
		const calls = this.calls.map((call) =>
			call.status === "unfinished"
				? { ...call, ...this.durations(call, performance.now()), slowestHandlers: call.slowestHandlers?.slice() }
				: { ...call },
		);
		return { calls, complete: this.complete && calls.every((call) => call.status !== "unfinished") };
	}
}

export interface NestedToolCallOptions {
	/** Defaults to the calling tool's signal. */
	signal?: AbortSignal;
	/** Receives partial results of the nested tool, in addition to `tool_execution_update` events. */
	onUpdate?: AgentToolUpdateCallback;
}

/** `tool_execution_*` events of nested calls. */
export type NestedToolExecutionEvent =
	| { type: "tool_execution_start"; toolCallId: string; toolName: string; args: unknown; parentToolCallId: string }
	| {
			type: "tool_execution_update";
			toolCallId: string;
			toolName: string;
			args: unknown;
			partialResult: AgentToolResult<unknown>;
			parentToolCallId: string;
	  }
	| {
			type: "tool_execution_end";
			toolCallId: string;
			toolName: string;
			result: AgentToolResult<unknown>;
			isError: boolean;
			parentToolCallId: string;
	  };

export interface NestedToolCallHost {
	/** Tools nested calls resolve against. */
	getTools(): readonly AgentTool[];
	/** Whether every nested call runs exclusively, as when the agent executes tool calls sequentially. */
	isSequential(): boolean;
	/** The assistant message that issued the model-issued call `rootToolCallId`, while that call runs. */
	issuerOf?(rootToolCallId: string): AssistantMessage | undefined;
	/**
	 * Run the call through the tool pipeline, with hooks that report `parentToolCallId`. `issuedBy` is the issuing
	 * message of the model-issued call the nested call descends from, when the host recorded one (senpi#5234).
	 */
	runToolCall(
		toolCall: AgentToolCall,
		parentToolCallId: string,
		signal: AbortSignal | undefined,
		onUpdate: (partialResult: AgentToolResult<unknown>) => Promise<void>,
		issuedBy: AssistantMessage | undefined,
		onStage?: (stage: "execute" | "after") => void,
	): Promise<AgentToolCallOutcome>;
	emit(event: NestedToolExecutionEvent): Promise<void>;
}

/** Calls below one model-issued call share its recorder. */
interface CallScope {
	recorder: NestedCallRecorder;
	record?: NestedToolCallRecord;
	/** Set inside a call that holds the exclusive queue, so its own nested calls do not wait on it. */
	holdsQueue: boolean;
}

/** The model-issued call a nested call descends from: nested IDs are `<callerId>/<n>`. */
export function rootToolCallId(toolCallId: string): string {
	const separator = toolCallId.indexOf("/");
	return separator === -1 ? toolCallId : toolCallId.slice(0, separator);
}

function textOf(result: AgentToolResult<unknown>): string {
	return (result.content ?? [])
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

export class NestedToolCallRunner {
	private readonly host: NestedToolCallHost;
	/** Scopes by the id of the calling tool call. */
	private readonly scopes = new Map<string, CallScope>();
	/**
	 * Last id handed out per caller. Kept after the caller's scope is taken or deleted, because a
	 * caller's work can outlive its result message: a late nested call must not reuse an id that
	 * callers keyed state by. Reset with the scopes in clear().
	 */
	private readonly lastIds = new Map<string, number>();
	/** Serializes nested calls that must not run concurrently. */
	private queueTail: Promise<void> = Promise.resolve();

	constructor(host: NestedToolCallHost) {
		this.host = host;
	}

	/** `<callerId>/<n>` unique for the runner's lifetime, whatever happens to the caller's scope. */
	private nextNestedId(callerId: string): string {
		const last = (this.lastIds.get(callerId) ?? 0) + 1;
		this.lastIds.set(callerId, last);
		return `${callerId}/${last}`;
	}

	private scopeFor(callerId: string): CallScope {
		let scope = this.scopes.get(callerId);
		if (!scope) {
			scope = { recorder: new NestedCallRecorder(), holdsQueue: false };
			this.scopes.set(callerId, scope);
		}
		return scope;
	}

	/** Observe an already hosted call; never dispatch it again or change its arguments, hook events or return contract. */
	async observeSessionCall<T>(
		callerId: string,
		call: AgentToolCall,
		run: (stage: (phase: "execute" | "after") => void) => Promise<AgentToolResult<T>>,
	): Promise<AgentToolResult<T>> {
		const parent = this.scopeFor(callerId);
		const record = parent.recorder.start(call);
		this.scopes.set(call.id, { recorder: parent.recorder, record, holdsQueue: parent.holdsQueue });
		try {
			const result = await run((stage) => {
				if (record) parent.recorder.enter(record, stage);
			});
			const isError =
				result.isError === true ||
				(typeof result.details === "object" &&
					result.details !== null &&
					"isError" in result.details &&
					result.details.isError === true);
			parent.recorder.finish(record, isError, isError ? textOf(result) : "");
			return result;
		} catch (error) {
			parent.recorder.finish(record, true, error instanceof Error ? error.message : String(error));
			throw error;
		} finally {
			this.scopes.delete(call.id);
		}
	}

	/**
	 * Run `name` on behalf of the call `callerId`. The nested call gets the id `<callerId>/<n>`.
	 * Never rejects for tool failures: they come back as `isError: true`.
	 */
	async execute(
		callerId: string,
		name: string,
		args: unknown,
		options: NestedToolCallOptions = {},
	): Promise<AgentToolCallOutcome> {
		const scope = this.scopeFor(callerId);
		const toolCall: AgentToolCall = {
			type: "toolCall",
			id: this.nextNestedId(callerId),
			name,
			arguments: (args ?? {}) as AgentToolCall["arguments"],
		};
		const record = scope.recorder.start(toolCall);
		await this.host.emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: name,
			args: toolCall.arguments,
			parentToolCallId: callerId,
		});

		const exclusive =
			!scope.holdsQueue &&
			(this.host.isSequential() ||
				this.host.getTools().find((tool) => tool.name === name)?.executionMode === "sequential");
		let release: (() => void) | undefined;
		if (exclusive) {
			const previous = this.queueTail;
			this.queueTail = new Promise((resolve) => {
				release = resolve;
			});
			await previous;
		}
		this.scopes.set(toolCall.id, {
			recorder: scope.recorder,
			record,
			holdsQueue: scope.holdsQueue || exclusive,
		});
		let outcome: AgentToolCallOutcome;
		try {
			outcome = await this.host.runToolCall(
				toolCall,
				callerId,
				options.signal,
				async (partialResult) => {
					options.onUpdate?.(partialResult);
					await this.host.emit({
						type: "tool_execution_update",
						toolCallId: toolCall.id,
						toolName: name,
						args: toolCall.arguments,
						partialResult,
						parentToolCallId: callerId,
					});
				},
				this.host.issuerOf?.(rootToolCallId(callerId)),
				record ? (stage) => scope.recorder.enter(record, stage) : undefined,
			);
		} finally {
			this.scopes.delete(toolCall.id);
			release?.();
		}

		scope.recorder.finish(record, outcome.isError, textOf(outcome.result));
		// Nested results are not persisted, so their usage is only counted through the recorder.
		if (outcome.result.usage) scope.recorder.addUsage(outcome.result.usage);
		await this.host.emit({
			type: "tool_execution_end",
			toolCallId: toolCall.id,
			toolName: name,
			result: outcome.result,
			isError: outcome.isError,
			parentToolCallId: callerId,
		});
		return outcome;
	}

	recordHook(event: Extract<ExtensionToolHookLifecycleEvent, { phase: "end" }>): void {
		const top = this.scopes.get(event.toolCallId)?.record?.slowestHandlers;
		if (!top) return;
		const durationMs = Math.max(0, event.completedAt - event.startedAt);
		if (top.length === 5 && durationMs <= top[4].durationMs) return;
		top.push({ hookName: event.hookName, extensionPath: event.extensionPath, durationMs });
		top.sort((a, b) => b.durationMs - a.durationMs);
		if (top.length > 5) top.pop();
	}

	/** Remove and return the record of the nested calls a model-issued call made. */
	takeRecord(toolCallId: string): NestedCallSummary | undefined {
		const scope = this.scopes.get(toolCallId);
		this.scopes.delete(toolCallId);
		if (!scope) return undefined;
		return { calls: scope.recorder.snapshot(), usage: scope.recorder.totalUsage };
	}

	clear(): void {
		this.scopes.clear();
		this.lastIds.clear();
	}
}
