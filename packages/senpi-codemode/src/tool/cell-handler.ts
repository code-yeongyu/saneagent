import { AsyncLocalStorage } from "node:async_hooks";
import { type AgentToolResult, type ExtensionContext, kernelToolsStorage } from "@code-yeongyu/senpi";
import type { KernelToHostMessage } from "../bridge/protocol.ts";
import { RESERVED_SCHEMA_TOOL } from "../bridge/reserved.ts";
import type { AgentExecuteTool } from "../bridges/agent-bridge.ts";
import { isReservedToolName, runReservedTool } from "../bridges/reserved-dispatch.ts";
import type { EvalSchemaToolInfo } from "../bridges/schema-bridge.ts";
import { appendSchemaHint } from "../bridges/schema-hint.ts";
import type { CompletionRequest, CompletionResult } from "../completion/handler.ts";
import { handleCompletionToolCall } from "../completion/tool-bridge.ts";
import type { ResolvedCodemodeSettings } from "../config/settings.ts";
import type { PackagesInstallEnvironments } from "../environments/packages-install.ts";
import type { HandleRegistry } from "../handles/handle-registry.ts";
import type { KernelToolsCapability } from "../kernels/js/kernel-tools-types.ts";
import {
	boundToolCallArgs,
	capCodePoints,
	createToolCallMetric,
	MAX_CAPTURED_IDENTIFIER_CODE_POINTS,
	recordToolCall,
	type ToolCallCapture,
} from "./call-capture.ts";
import { completionCallOptions, reservedDispatchContext } from "./cell-reserved-dispatch.ts";
import { CellResultBuilder, type CellState } from "./cell-runtime.ts";
import type { EvalImageResizer } from "./image.ts";
import { type ResolvedToolReply, runNestedTool } from "./nested-tool-call.ts";
import type { CellToolUpdateSink } from "./nested-tool-output.ts";
import { ScopedWatches } from "./scoped-watches.ts";
import { upsertStatusEvent } from "./status-events.ts";
import { isCoreWidgetName } from "./tool-widgets.ts";
import type { EvalKernel, EvalStatusEvent, EvalToolDetails } from "./types.ts";

export type { CellState } from "./cell-runtime.ts";

export interface CellBridgeRuntime {
	readonly executeTool: AgentExecuteTool;
	readonly listTools?: () => readonly EvalSchemaToolInfo[];
	readonly settings: ResolvedCodemodeSettings;
	readonly complete?: (request: CompletionRequest, ctx: ExtensionContext) => Promise<CompletionResult>;
	readonly ctx: ExtensionContext;
	readonly artifactPath?: string;
	readonly imageResizer?: EvalImageResizer;
	/** This cell's live kernel-tool capability; JS and Python kernels have one (#1754, #2731). */
	readonly kernelTools?: KernelToolsCapability;
	/** The session generation's handle registry behind `wait()` / `handle()` / completion handles. */
	readonly handles?: HandleRegistry;
	/** Absolute wall-clock deadline of this cell; a completion handle it creates is bounded by it. */
	readonly hardDeadlineMs?: number;
	/** A JS cell's session environment for `packages.install()`; Python cells reach theirs over the bridge. */
	readonly environments?: PackagesInstallEnvironments;
}

export class CellHandler {
	readonly #kernel: EvalKernel;
	readonly #state: CellState;
	readonly #runtime: CellBridgeRuntime;
	readonly #resultBuilder: CellResultBuilder;
	readonly #dispatchContext: ReturnType<typeof AsyncLocalStorage.snapshot>;
	readonly #scopedWatches = new ScopedWatches();
	#settledOk = false;

	constructor(kernel: EvalKernel, state: CellState, runtime: CellBridgeRuntime) {
		this.#kernel = kernel;
		this.#state = state;
		this.#runtime = runtime;
		// Construct in the submitting cell's host context; worker callbacks cannot supply it (#2512).
		// Bind this cell's capability once; undefined clears any enclosing JS grant for non-JS cells.
		this.#dispatchContext =
			runtime.kernelTools === undefined
				? kernelToolsStorage.exit(() => AsyncLocalStorage.snapshot())
				: kernelToolsStorage.run(runtime.kernelTools, () => AsyncLocalStorage.snapshot());
		const settings = runtime.settings.outputSink;
		this.#resultBuilder = new CellResultBuilder({
			state,
			headBytes: settings.headBytes,
			tailBytes: settings.tailBytes,
			maxColumns: settings.maxColumns,
			model: runtime.ctx.model,
			...(runtime.artifactPath === undefined ? {} : { artifactPath: runtime.artifactPath }),
			...(runtime.imageResizer === undefined ? {} : { imageResizer: runtime.imageResizer }),
		});
	}

	async handle(message: KernelToHostMessage): Promise<void> {
		if (!this.#state.active) return;
		switch (message.type) {
			case "text":
				this.#resultBuilder.push(message.data);
				return;
			case "phase":
				this.#resultBuilder.setPhase(message.title);
				return;
			case "status":
				if (!this.#scopedWatches.observe(message.event)) this.#recordStatus(message.event);
				return;
			case "log":
				this.#resultBuilder.push(`${message.message}\n`);
				return;
			case "display":
				this.#resultBuilder.display(message);
				return;
			case "tool-call": {
				// A retained worker carries its creation context, not this cell's RPC connection.
				const pending = this.#dispatchContext(() => this.#handleToolCall(message));
				this.#state.pendingBridgeCalls.push(pending);
				await pending;
				return;
			}
			case "ready":
			case "init-failed":
			case "result":
			case "closed":
			case "kernel-tool-describe-reply":
			case "kernel-tool-invoke-reply":
				return;
			default:
				throw new TypeError(`Unhandled kernel message: ${String(message)}`);
		}
	}

	async finalize(result: Extract<KernelToHostMessage, { type: "result" }>): Promise<AgentToolResult<EvalToolDetails>> {
		this.#settledOk = result.ok;
		await this.stopScopedWatches();
		return await this.#resultBuilder.finalize(result);
	}

	async finalizeCancellation(error: Error): Promise<AgentToolResult<EvalToolDetails>> {
		await this.stopScopedWatches();
		return await this.#resultBuilder.finalizeCancellation(error);
	}

	/**
	 * A cell that ends without an ok result (error, stop, timeout) cannot close its scoped watches itself, so the host
	 * does (senpi#7381). An ok cell already closed them, or moved them on deliberately. Stopping twice is a no-op.
	 */
	async stopScopedWatches(): Promise<void> {
		if (this.#settledOk) return;
		for (const failure of await this.#scopedWatches.stopHeld(this.#runtime.executeTool))
			this.#resultBuilder.push(`${failure}\n`);
	}

	async flushOutput(): Promise<void> {
		await this.#resultBuilder.flushOutput();
	}

	liveResult(): AgentToolResult<EvalToolDetails> {
		return this.#resultBuilder.liveResult();
	}

	/** Where the cell's bridge calls (py/rb/jl kernels) stream their nested tools' partial results. */
	get toolUpdates(): CellToolUpdateSink {
		return this.#resultBuilder;
	}

	async #handleToolCall(message: Extract<KernelToHostMessage, { type: "tool-call" }>): Promise<void> {
		const startedAt = Date.now();
		const metric = createToolCallMetric(message.toolName, startedAt);
		this.#state.toolCallMetrics.push(metric);
		const capturedArgs = boundToolCallArgs(message.args);
		const capture: ToolCallCapture = {
			callId: capCodePoints(message.callId, MAX_CAPTURED_IDENTIFIER_CODE_POINTS),
			args: capturedArgs.args,
			startedAt,
			metric,
			includeDetails: message.toolName !== RESERVED_SCHEMA_TOOL,
			...(capturedArgs.truncated ? { argsTruncated: true } : {}),
		};
		if (message.toolName === "eval") {
			const error = "recursive eval is not allowed";
			recordToolCall(this.#state.toolCalls, false, capture, undefined, error);
			this.#kernel.deliverToolReply({
				type: "tool-reply",
				callId: message.callId,
				ok: false,
				error: { message: error },
			});
			return;
		}
		if (isReservedToolName(message.toolName)) {
			await this.#deliverToolReply(
				message,
				async () => ({
					value: await runReservedTool(
						message.toolName,
						reservedDispatchContext(message, this.#runtime, this.#state.signal, (event) =>
							this.#recordStatus(event),
						),
					),
					toolCallOk: true,
				}),
				capture,
			);
			return;
		}
		if (message.toolName === "completion" && this.#runtime.complete) {
			const result = await handleCompletionToolCall(
				completionCallOptions(
					message,
					this.#kernel,
					this.#runtime,
					this.#runtime.complete,
					() => this.#state.active,
				),
			);
			if (!this.#state.active) return;
			recordToolCall(this.#state.toolCalls, result.ok, capture, undefined, result.ok ? undefined : result.error);
			this.#resultBuilder.emitUpdate(false);
			return;
		}
		await this.#deliverToolReply(
			message,
			() =>
				runNestedTool(
					this.#runtime.executeTool,
					message,
					this.#state.signal,
					this.#resultBuilder,
					this.#drawsOwnRow(message.toolName),
				),
			capture,
		);
	}

	async #deliverToolReply(
		message: Extract<KernelToHostMessage, { type: "tool-call" }>,
		resolve: () => Promise<ResolvedToolReply>,
		capture: ToolCallCapture,
	): Promise<void> {
		try {
			const reply = await resolve();
			if (!this.#state.active) return;
			recordToolCall(
				this.#state.toolCalls,
				reply.toolCallOk,
				capture,
				reply.resultPreview,
				reply.errorText,
				reply.details,
			);
			this.#kernel.deliverToolReply({ type: "tool-reply", callId: message.callId, ok: true, value: reply.value });
		} catch (error) {
			if (!this.#state.active) return;
			const code =
				error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
			const errorMessage = error instanceof Error ? error.message : String(error);
			// A blocked call (a permission denial or another hook's veto) is not an argument problem.
			const text =
				code === "blocked" || code === "nested_tool_timeout"
					? errorMessage
					: appendSchemaHint(errorMessage, message.toolName, this.#toolParameters(message.toolName));
			recordToolCall(this.#state.toolCalls, false, capture, undefined, text);
			this.#kernel.deliverToolReply({
				type: "tool-reply",
				callId: message.callId,
				ok: false,
				error: { message: text, ...(code === undefined ? {} : { code }) },
			});
		}
		this.#resultBuilder.emitUpdate(false);
	}

	#toolParameters(toolName: string): unknown {
		return this.#runtime.listTools?.().find((tool) => tool.name === toolName)?.parameters;
	}

	/** True when the tool draws its own result row, so its nested call keeps the details that row is drawn from. */
	#drawsOwnRow(toolName: string): boolean {
		// The six core tools are drawn by codemode's own widgets, which never read the kept details.
		if (isCoreWidgetName(toolName)) return false;
		return this.#runtime.listTools?.().find((tool) => tool.name === toolName)?.renderResult !== undefined;
	}

	#recordStatus(event: EvalStatusEvent): void {
		if (!this.#runtime.settings.statusEvents) return;
		upsertStatusEvent(this.#state.statusEvents, event);
		this.#resultBuilder.emitUpdate(false);
	}
}
