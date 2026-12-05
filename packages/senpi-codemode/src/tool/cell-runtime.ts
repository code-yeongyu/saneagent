import type { AgentToolResult, AgentToolUpdateCallback, ExtensionContext } from "@code-yeongyu/senpi";
import type { KernelMemoryReport } from "../bridge/memory-protocol.ts";
import type { KernelToHostMessage } from "../bridge/protocol.ts";
import { formatModelTruncationNotice, type TruncationMeta } from "../output/output-meta.ts";
import {
	DEFAULT_EVAL_TAIL_BYTES,
	DEFAULT_MAX_BYTES,
	TailLineRing,
	truncateHeadBytes,
	truncateTailBytes,
} from "../output/streaming-output.ts";
import type { EvalToolCallMetric } from "./call-capture.ts";
import { type EvalImageResizer, EvalOutputCollector, type EvalOutputResult } from "./image.ts";
import { type CellToolUpdateSink, NestedToolOutput } from "./nested-tool-output.ts";
import { type QueuedWait, queuedWaitPhrase } from "./queued-wait.ts";
import type {
	EvalKernelState,
	EvalMemoryDetails,
	EvalRuntimeInfo,
	EvalStatusEvent,
	EvalToolDetails,
	EvalToolInput,
} from "./types.ts";

const LIVE_UPDATE_LINES = 8;
/** Same cadence as the core bash tool's streaming updates (BASH_UPDATE_THROTTLE_MS). */
const LIVE_OUTPUT_UPDATE_THROTTLE_MS = 100;

type KernelResult = Extract<KernelToHostMessage, { type: "result" }>;
type DisplayMessage = Extract<KernelToHostMessage, { type: "display" }>;
type ToolCall = EvalToolDetails["toolCalls"] extends readonly (infer Item)[] ? Item : never;

export interface CellState {
	readonly input: EvalToolInput;
	readonly runtime?: EvalRuntimeInfo;
	readonly startedAt: number;
	runStartedAt?: number | undefined;
	queuedBehind?: readonly string[] | undefined;
	waitingFor?: QueuedWait | undefined;
	readonly signal: AbortSignal;
	readonly onUpdate: AgentToolUpdateCallback<EvalToolDetails> | undefined;
	readonly toolCalls: ToolCall[];
	readonly toolCallMetrics: EvalToolCallMetric[];
	readonly pendingBridgeCalls: Promise<void>[];
	readonly statusEvents: EvalStatusEvent[];
	active: boolean;
	output: string;
	phase: string | undefined;
	error: string | undefined;
	durationMs: number;
	status: "pending" | "queued" | "running" | "complete" | "error";
}

export interface CellResultBuilderOptions {
	readonly artifactPath?: string;
	readonly headBytes: number;
	readonly tailBytes?: number;
	readonly imageResizer?: EvalImageResizer;
	readonly maxColumns: number;
	readonly model: ExtensionContext["model"];
	readonly state: CellState;
}

export class CellResultBuilder implements CellToolUpdateSink {
	readonly #output: EvalOutputCollector;
	readonly #nestedTools = new NestedToolOutput();
	readonly #inlineCapBytes: number;
	#finished = false;
	readonly #state: CellState;
	#memory: KernelMemoryReport | undefined;
	#restartNotice: string | undefined;
	#kernelState: EvalKernelState | undefined;
	#lostGlobals: readonly string[] = [];
	readonly #liveLines = new TailLineRing({ maxBytes: DEFAULT_MAX_BYTES * 2, maxLines: LIVE_UPDATE_LINES });
	#lastOutputUpdateAt = 0;
	#outputUpdateTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(options: CellResultBuilderOptions) {
		this.#state = options.state;
		const tailBytes = Math.max(0, Math.floor(options.tailBytes ?? DEFAULT_EVAL_TAIL_BYTES));
		this.#inlineCapBytes = Math.max(0, Math.floor(options.headBytes)) + tailBytes;
		this.#output = new EvalOutputCollector({
			headBytes: options.headBytes,
			tailBytes,
			maxColumns: options.maxColumns,
			model: options.model,
			...(options.artifactPath === undefined ? {} : { artifactPath: options.artifactPath }),
			...(options.imageResizer === undefined ? {} : { imageResizer: options.imageResizer }),
			onChunk: (chunk) => {
				this.#nestedTools.releaseSettled();
				this.#liveLines.append(chunk);
				this.#scheduleOutputUpdate();
			},
		});
		if (options.state.status !== "queued") options.state.status = "running";
		this.emitUpdate(false);
	}

	push(text: string): void {
		this.#output.push(text);
	}

	display(message: DisplayMessage): void {
		this.#output.display(message);
	}

	setPhase(title: string): void {
		this.#state.phase = title;
		this.emitUpdate(false);
	}

	async finalize(result: KernelResult): Promise<AgentToolResult<EvalToolDetails>> {
		this.#state.durationMs = result.durationMs;
		this.#memory = result.memory;
		this.#restartNotice = result.notice;
		this.#kernelState = result.kernelState;
		this.#lostGlobals = result.lostGlobals ?? [];
		if (result.ok) {
			if (result.valueRepr) this.#output.pushValue(`${result.valueRepr}\n`);
			this.#state.status = "complete";
		} else {
			this.#state.error = result.error.message;
			this.#output.push(`${result.error.message}\n`);
			this.#state.status = "error";
		}
		return await this.#finish(!result.ok);
	}

	async finalizeCancellation(error: Error): Promise<AgentToolResult<EvalToolDetails>> {
		this.#state.error = error.message;
		this.#output.push(`${error.message}\n`);
		this.#state.status = "error";
		return await this.#finish(true);
	}

	async flushOutput(): Promise<void> {
		await this.#output.flush();
	}

	/** A nested tool's partial result streams through the same throttled live update as the cell's own output (#6167). */
	nestedToolUpdate(callId: string, partial: AgentToolResult<unknown>): void {
		if (this.#finished || !this.#nestedTools.update(callId, partial)) return;
		this.#scheduleOutputUpdate();
	}

	/** Settling changes nothing on screen (the call's lines stay until the cell replaces them), so it emits nothing. */
	nestedToolSettled(callId: string): void {
		this.dropNestedTool(callId);
	}

	/**
	 * Marks a call settled without emitting: its lines stay in the live view until the cell's own next output or its
	 * completion replaces them (#6257).
	 */
	dropNestedTool(callId: string): boolean {
		if (!this.#nestedTools.drop(callId)) return false;
		this.#state.output = this.#liveCellOutput();
		return true;
	}

	liveResult(): AgentToolResult<EvalToolDetails> {
		this.#state.output = this.#liveCellOutput();
		return {
			content: [{ type: "text", text: this.#liveUpdateText() }],
			details: this.#details(undefined, this.#state.status === "error"),
		};
	}

	emitUpdate(isError: boolean): void {
		if (!this.#state.active) return;
		this.#state.onUpdate?.({
			content: [{ type: "text", text: this.#liveUpdateText() }],
			details: this.#details(undefined, isError),
		});
	}

	#scheduleOutputUpdate(): void {
		const delay = LIVE_OUTPUT_UPDATE_THROTTLE_MS - (Date.now() - this.#lastOutputUpdateAt);
		if (delay <= 0) {
			this.#clearOutputUpdateTimer();
			this.#emitOutputUpdate();
			return;
		}
		this.#outputUpdateTimer ??= setTimeout(() => {
			this.#outputUpdateTimer = undefined;
			this.#emitOutputUpdate();
		}, delay);
	}

	#emitOutputUpdate(): void {
		this.#lastOutputUpdateAt = Date.now();
		this.#state.output = this.#liveCellOutput();
		this.emitUpdate(false);
	}

	#liveCellOutput(): string {
		return this.#nestedTools.appendTo(this.#output.cellTailText());
	}

	#clearOutputUpdateTimer(): void {
		if (this.#outputUpdateTimer === undefined) return;
		clearTimeout(this.#outputUpdateTimer);
		this.#outputUpdateTimer = undefined;
	}

	async #finish(isError: boolean): Promise<AgentToolResult<EvalToolDetails>> {
		this.#finished = true;
		this.#nestedTools.clear();
		this.#clearOutputUpdateTimer();
		const rawOutput = await this.#output.finish();
		const effectiveError = isError || rawOutput.displayError !== undefined;
		if (!isError && rawOutput.displayError !== undefined) {
			this.#state.error = rawOutput.displayError;
			this.#state.status = "error";
		}
		const { output, text } = fitInlineResult(rawOutput, this.#inlineCapBytes);
		this.#state.output = output.output;
		const details = this.#details(output, effectiveError);
		this.emitUpdate(effectiveError);
		const noticeParts = [this.#restartNotice, this.#memory?.notice].flatMap((notice) =>
			notice === undefined ? [] : [{ type: "text" as const, text: notice }],
		);
		return { content: [{ type: "text", text }, ...noticeParts, ...output.images], details };
	}

	#details(output: EvalOutputResult | undefined, isError: boolean): EvalToolDetails {
		const statusEvents = this.#state.statusEvents.length > 0 ? [...this.#state.statusEvents] : undefined;
		return {
			language: this.#state.input.language,
			languages: [this.#state.input.language],
			...(this.#state.runtime === undefined ? {} : { runtime: this.#state.runtime }),
			...(this.#state.input.summary === undefined ? {} : { summary: this.#state.input.summary }),
			durationMs: this.#state.durationMs,
			wallDurationMs: Math.max(0, Date.now() - this.#state.startedAt),
			toolCallCount: this.#state.toolCallMetrics.length,
			toolCalls: [...this.#state.toolCalls],
			truncated: output?.truncated ?? false,
			...(isError ? { isError: true } : {}),
			...(this.#state.phase === undefined ? {} : { phase: this.#state.phase }),
			cells: [
				{
					index: 0,
					...(this.#state.input.summary === undefined ? {} : { summary: this.#state.input.summary }),
					code: this.#state.input.code,
					language: this.#state.input.language,
					...(this.#state.runtime === undefined ? {} : { runtime: this.#state.runtime }),
					output: this.#state.output,
					status: this.#state.status,
					durationMs: this.#state.durationMs,
					...(this.#state.status === "queued"
						? {}
						: { startedAt: this.#state.runStartedAt ?? this.#state.startedAt }),
					...(this.#state.queuedBehind === undefined ? {} : { queuedBehind: this.#state.queuedBehind }),
					...(this.#state.waitingFor === undefined ? {} : { waitingFor: this.#state.waitingFor }),
					...(statusEvents === undefined ? {} : { statusEvents }),
					...(output?.hasMarkdown ? { hasMarkdown: true } : {}),
				},
			],
			...(statusEvents === undefined ? {} : { statusEvents }),
			...(output === undefined || output.jsonOutputs.length === 0 ? {} : { jsonOutputs: output.jsonOutputs }),
			...(output?.notice === undefined ? {} : { notice: output.notice }),
			...(output?.meta === undefined
				? {}
				: {
						meta: output.meta,
						truncation: {
							keptBytes: output.meta.outputBytes,
							totalBytes: output.meta.totalBytes,
							...(output.meta.artifactId === undefined ? {} : { artifactPath: output.meta.artifactId }),
						},
					}),
			...(output === undefined || this.#memory === undefined ? {} : { memory: memoryDetails(this.#memory) }),
			...(output === undefined || this.#kernelState === undefined
				? {}
				: { kernel: { restarted: this.#kernelState === "restarted", lostGlobals: [...this.#lostGlobals] } }),
			...(this.#kernelState === undefined ? {} : { kernelState: this.#kernelState }),
		};
	}

	#liveUpdateText(): string {
		if (this.#state.status === "queued" && this.#state.queuedBehind !== undefined) {
			return this.#state.queuedBehind.length === 0
				? queuedWaitPhrase(this.#state.input.language, this.#state.waitingFor)
				: `queued behind ${this.#state.queuedBehind.join(", ")} in the ${this.#state.input.language} kernel`;
		}
		const summary = this.#state.input.summary === undefined ? "" : ` ${this.#state.input.summary}`;
		const output = this.#nestedTools.appendLines(this.#liveLines.text(), LIVE_UPDATE_LINES);
		return `1/1 cells ${this.#state.status}\n[1] ${this.#state.input.language}${summary} ${this.#state.status}${output.length === 0 ? "" : `\n${output}`}`;
	}
}

function fitInlineResult(
	output: EvalOutputResult,
	inlineCapBytes: number,
): { readonly output: EvalOutputResult; readonly text: string } {
	const shown =
		output.output ||
		(output.images.length > 0
			? `(displayed ${output.images.length} image${output.images.length === 1 ? "" : "s"}; no text output)`
			: "(no output)");
	if (output.meta === undefined) return { output, text: shown };
	const initialNotice = formatModelTruncationNotice(output.meta);
	const initialText = `${shown}\n${initialNotice}`;
	if (inlineCapBytes <= 0 || Buffer.byteLength(initialText, "utf8") <= inlineCapBytes) {
		return { output, text: initialText };
	}
	const noticeBytes = Buffer.byteLength(initialNotice, "utf8") + 1;
	let maxBodyBytes = Math.max(0, inlineCapBytes - noticeBytes);
	let trimmedBody = trimInlineBody(shown, maxBodyBytes);
	let trimmedBytes = Buffer.byteLength(trimmedBody, "utf8");
	let updatedMeta: TruncationMeta = { ...output.meta, outputBytes: trimmedBytes };
	let finalNotice = formatModelTruncationNotice(updatedMeta);
	const finalTotal = Buffer.byteLength(`${trimmedBody}\n${finalNotice}`, "utf8");
	if (finalTotal > inlineCapBytes) {
		maxBodyBytes = Math.max(0, maxBodyBytes - (finalTotal - inlineCapBytes));
		trimmedBody = trimInlineBody(shown, maxBodyBytes);
		trimmedBytes = Buffer.byteLength(trimmedBody, "utf8");
		updatedMeta = { ...output.meta, outputBytes: trimmedBytes };
		finalNotice = formatModelTruncationNotice(updatedMeta);
	}
	return {
		output: { ...output, output: trimmedBody, meta: updatedMeta },
		text: `${trimmedBody}\n${finalNotice}`,
	};
}

function trimInlineBody(body: string, maxBytes: number): string {
	const markerMatch = /\n\[…[^\n]+elided…\](?:\n|$)/u.exec(body);
	if (markerMatch !== null) {
		const head = body.slice(0, markerMatch.index);
		const marker = markerMatch[0];
		const tail = body.slice(markerMatch.index + marker.length);
		const prefixBytes = Buffer.byteLength(head + marker, "utf8");
		if (prefixBytes <= maxBytes) {
			const keptTail = truncateTailBytes(tail, maxBytes - prefixBytes).text;
			return `${head}${marker}${keptTail}`;
		}
		const markerBytes = Buffer.byteLength(marker, "utf8");
		if (markerBytes <= maxBytes) {
			const headSlice = truncateHeadBytes(head, maxBytes - markerBytes).text;
			return `${headSlice}${marker}`;
		}
	}
	return truncateTailBytes(body, maxBytes).text;
}

function memoryDetails(report: KernelMemoryReport): EvalMemoryDetails {
	const { notice: _notice, ...details } = report;
	return details;
}
