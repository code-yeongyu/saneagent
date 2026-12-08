import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
	type AgentToolResult,
	type ExtensionContext,
	type ExtensionKernelTools,
	kernelToolsStorage,
} from "@code-yeongyu/senpi";
import type { KernelToHostMessage } from "../bridge/protocol.ts";
import { resolveJsCells, resolveSandbox } from "../config/feature-settings.ts";
import { DEFAULT_FOREGROUND_WINDOW_SECONDS, defaultCodemodeSettings } from "../config/settings.ts";
import type { JsEnvironments } from "../environments/js-environments.ts";
import type { PackagesInstallEnvironments } from "../environments/packages-install.ts";
import { KERNEL_TOOLS_CAPABILITIES, type KernelToolsCapability } from "../kernels/js/kernel-tools-types.ts";
import { sandboxCellExecutor, sandboxRuntimeInfo } from "../kernels/sandbox/sandbox-cell.ts";
import { TIMEOUT_PAUSE_OP, TIMEOUT_RESUME_OP } from "../timeouts/bridge-timeout.ts";
import { cellMayWrite } from "../written-files/cell-may-write.ts";
import { withWrittenFiles } from "../written-files/report.ts";
import { settleWrittenFiles } from "../written-files/written-files.ts";
import { bindBridgeCell } from "./bridge-cell-binding.ts";
import { abortError, CellExecution, defaultTimeoutFactory } from "./cell-execution.ts";
import { CellHandler, type CellState } from "./cell-handler.ts";
import type { EvalDetachedCellManager } from "./detached-cell-manager.ts";
import { EvalBackgroundCapacityError, resultAfterDetach, resultForDetachedState } from "./detached-eval-result.ts";
import { buildEvalExecutionEventPayload, type EvalExecutionSettleOutcome } from "./eval-execution-event.ts";
import { EvalKernelResetRefusedError } from "./eval-kernel-reset-refused-error.ts";
import { holdCellWait, releaseCellWait } from "./held-cell-waits.ts";
import { evalTimeoutBehavior } from "./eval-request.ts";
import { jsCellParseMessage } from "./js-cell-parse-message.ts";
import type { CreateEvalToolOptions, EvalCellInvocation } from "./eval-tool-options.ts";
import { describeTimeoutState } from "./interrupt-note.ts";
import { loadCell } from "./load-cell.ts";
import { planMagicCell } from "./magic-cell-host.ts";
import type { EvalKernel, EvalToolDetails } from "./types.ts";

export async function runEvalCell(
	options: CreateEvalToolOptions,
	cellManager: EvalDetachedCellManager,
	invocation: EvalCellInvocation,
): Promise<AgentToolResult<EvalToolDetails>> {
	if (invocation.signal.aborted) throw abortError(invocation.signal.reason);
	const detaches = evalTimeoutBehavior(invocation.input, invocation.ctx) === "detach";
	// The per-call `timeout` is the cell's run budget (owned by the cell manager's deadlines); how long
	// an interactive call blocks the turn is the idle detach budget, capped at the foreground window
	// — including the grace a bridge-parked cell gets — so `timeout` never delays the detach.
	const foregroundWindowMs = (options.foregroundWindowSeconds ?? DEFAULT_FOREGROUND_WINDOW_SECONDS) * 1_000;
	const detachAfterMs = Math.min(Math.floor(options.cellTimeoutSeconds * 1_000), foregroundWindowMs);
	const bridgeAbortController = new AbortController();
	const cellSignal = AbortSignal.any([invocation.signal, bridgeAbortController.signal]);
	const bridgeContext: ExtensionContext = { ...invocation.ctx, signal: cellSignal };
	const runtime =
		invocation.input.isolate === true ? sandboxRuntimeInfo() : options.runtimes?.[invocation.input.language];
	const state: CellState = {
		input: invocation.input,
		...(runtime === undefined ? {} : { runtime }),
		startedAt: Date.now(),
		signal: cellSignal,
		onUpdate: invocation.onUpdate,
		toolCalls: [],
		toolCallMetrics: [],
		pendingBridgeCalls: [],
		statusEvents: [],
		active: true,
		output: "",
		phase: undefined,
		error: undefined,
		durationMs: 0,
		status: "queued",
	};
	let detached = false;
	let execution: CellExecution;
	const cell = cellManager.create(invocation.cellId, invocation.input, (error) => execution.cancel(error));
	const detach = (): boolean => {
		if (!cellManager.detach(cell)) return false;
		detached = true;
		execution.detach();
		return true;
	};
	const cancelAtCapacity = (idleError: Error): void => {
		const liveCells = cellManager.liveCells(undefined, { except: invocation.cellId });
		if (
			!cell.canDetach &&
			liveCells.filter((live) => live.state === "detached").length < cellManager.maxDetachedCells
		) {
			execution.cancel(idleError);
			return;
		}
		execution.cancel(
			new EvalBackgroundCapacityError(
				cellManager.maxDetachedCells,
				invocation.cellId,
				Date.now() - state.startedAt,
				liveCells.map((live) => live.cellId),
			),
		);
	};
	execution = new CellExecution({
		callerSignal: invocation.signal,
		cellId: invocation.cellId,
		...(detaches
			? {
					idle: {
						timeoutMs: detachAfterMs,
						maxPauseGraceMs: foregroundWindowMs,
						onTimeout: (error: Error) => {
							if (detach()) return;
							const remainingMs = foregroundWindowMs - (Date.now() - state.startedAt);
							if (remainingMs <= 0) cancelAtCapacity(error);
							else
								execution.rearmIdle(remainingMs, () => {
									if (!detach()) cancelAtCapacity(error);
								});
						},
					},
				}
			: {}),
		timeoutFactory: options.timeoutFactory ?? defaultTimeoutFactory,
		onAbort: (error) => {
			state.active = false;
			bridgeAbortController.abort(error);
		},
	});
	const steeringSignal =
		detaches && invocation.ctx.mode !== "print" && invocation.ctx.mode !== "json"
			? invocation.ctx.steeringSignal
			: undefined;
	const onSteering = (): void => {
		if (!steeringSignal?.aborted || detached || !state.active || invocation.signal.aborted) return;
		// Losing the slot keeps this call foreground; only the existing deadlines/caller may cancel it.
		detach();
	};
	steeringSignal?.addEventListener("abort", onSteering, { once: true });
	const running = executeCell(
		options.executeToolFor ? { ...options, executeTool: options.executeToolFor(invocation.ctx) } : options,
		invocation,
		cellManager,
		cell,
		state,
		execution,
		bridgeContext,
		bridgeAbortController,
		onSteering,
	);
	let settleEventEmitted = false;
	const emitSettled = (outcome: EvalExecutionSettleOutcome): void => {
		if (settleEventEmitted) return;
		settleEventEmitted = true;
		options.onCellSettled?.(
			buildEvalExecutionEventPayload({
				cellId: invocation.cellId,
				state,
				outcome,
				completedAt: Date.now(),
				queuedMs: Math.max(0, (cell.runStartedAtMs ?? Date.now()) - cell.startedAtMs),
				detached,
			}),
		);
	};
	const finalized = running.then(
		(result) => {
			cellManager.complete(cell, result);
			emitSettled({ result });
			return result;
		},
		(error: unknown) => {
			cellManager.fail(cell, error instanceof Error ? error : new Error(String(error)));
			emitSettled({ error });
			throw error;
		},
	);
	try {
		const outcome = await Promise.race([
			finalized.then((result) => ({ kind: "result" as const, result })),
			execution.detached.then(() => ({ kind: "detached" as const })),
		]);
		if (outcome.kind === "detached")
			return resultAfterDetach(
				cellManager.peek(invocation.cellId),
				invocation.input,
				cellManager.liveCells(undefined, { except: invocation.cellId }).length,
			);
		return outcome.result;
	} finally {
		steeringSignal?.removeEventListener("abort", onSteering);
	}
}

async function executeCell(
	options: CreateEvalToolOptions,
	invocation: EvalCellInvocation,
	cellManager: EvalDetachedCellManager,
	cell: Parameters<EvalDetachedCellManager["markRunning"]>[0],
	state: CellState,
	execution: CellExecution,
	bridgeContext: ExtensionContext,
	bridgeAbortController: AbortController,
	onReady: () => void,
): Promise<AgentToolResult<EvalToolDetails>> {
	let handler: CellHandler | undefined;
	const onMessage = (message: KernelToHostMessage): void => {
		if (!state.active || handler === undefined) return;
		if (message.type === "status") {
			if (message.event.op === TIMEOUT_PAUSE_OP) {
				execution.pause();
				cellManager.pause(cell);
				return;
			}
			if (message.event.op === TIMEOUT_RESUME_OP) {
				execution.resume();
				cellManager.resume(cell);
				return;
			}
			if (message.event.op === "write" && typeof message.event.path === "string") {
				written?.recordWrite(message.event.path);
			}
		}
		const pending = handler.handle(message);
		void pending.catch((error: unknown) => execution.cancel(error));
	};
	let releaseCellKernelTools: (() => void) | undefined;
	const mayWrite = cellMayWrite(invocation.input.language, invocation.input.code, invocation.input.isolate === true);
	const written = options.writtenFiles?.open(invocation.ctx, { mayWrite });
	try {
		const kernel = await execution.wait(options.kernelManager.getKernel(invocation.input.language, onMessage));
		if (invocation.input.isolate !== true) {
			const resolvedRuntime = options.runtimes?.[invocation.input.language];
			if (resolvedRuntime !== undefined) state.runtime = resolvedRuntime;
		}
		// Computed before the handler so its construction-time snapshot captures this cell's capability.
		// Worker messages later restore that snapshot before calling host tools (#1754, #2512).
		const kernelTools = kernelToolsFor(kernel);
		const bridgeCell = bindBridgeCell(options.kernelManager, invocation.input.language, kernelTools, {
			executeTool: options.executeTool,
			nestedToolUpdate: (callId, partial) => handler?.toolUpdates.nestedToolUpdate(callId, partial),
			nestedToolSettled: (callId) => handler?.toolUpdates.nestedToolSettled(callId),
		});
		const bridgeCellToken = bridgeCell.token;
		releaseCellKernelTools = bridgeCell.release;
		const runBound = async (): Promise<AgentToolResult<EvalToolDetails>> => {
			const queue = kernel.queueSnapshot();
			state.queuedBehind = [...(queue.activeCellId === null ? [] : [queue.activeCellId]), ...queue.queuedCellIds];
			const activeHandler = new CellHandler(kernel, state, {
				executeTool: options.executeTool,
				...(options.listTools === undefined ? {} : { listTools: options.listTools }),
				settings: options.settings ?? defaultCodemodeSettings,
				...(options.complete === undefined ? {} : { complete: options.complete }),
				ctx: bridgeContext,
				...(options.artifactsDir === undefined
					? {}
					: { artifactPath: join(options.artifactsDir, `eval-${randomUUID()}.log`) }),
				...(options.imageResizer === undefined ? {} : { imageResizer: options.imageResizer }),
				...(kernelTools === undefined ? {} : { kernelTools }),
				...(options.handles === undefined ? {} : { handles: options.handles }),
				hardDeadlineMs: cell.startedAtMs + cell.hardLimitSeconds * 1_000,
				...cellEnvironments(invocation.input.language, options),
			});
			handler = activeHandler;
			cellManager.bindKernel(
				cell,
				kernel,
				() => activeHandler.liveResult(),
				(error) => execution.cancel(error),
			);
			if (invocation.input.reset) {
				const liveCells = cellManager.liveCells(invocation.input.language, { except: invocation.cellId });
				if (liveCells.length > 0)
					throw new EvalKernelResetRefusedError(
						invocation.input.language,
						liveCells.map((live) => live.cellId),
					);
			}
			// Includes a steer already queued at execute start or received while acquiring the kernel.
			onReady();
			if ("setContext" in options.kernelManager && typeof options.kernelManager.setContext === "function") {
				options.kernelManager.setContext(bridgeContext);
			}
			if (invocation.input.reset) await execution.wait(kernel.reset());
			execution.setKernel(kernel);
			const magic = planMagicCell(
				invocation.input.language,
				invocation.input.code,
				options.pythonEnvironments,
				options.jsEnvironments,
			);
			// Resolved when the cell's turn comes in the kernel's queue: a %load reads the file the cells ahead of it
			// wrote, and a refusal settles in queue order like any cell.
			const loadOptions = { cwd: invocation.ctx.cwd, artifactsDir: options.artifactsDir };
			// An isolated cell never runs a file outside its sandbox: %load there is refused.
			const isolatedLoad = invocation.input.isolate === true && magic.kind === "load";
			const resolveAtStart = isolatedLoad
				? () => ({
						ok: false as const,
						message:
							"isolate: true cannot run a %load cell: an isolated cell sees no host files, and loading one would break that isolation. Run %load in a normal cell, or paste the code into the isolated cell.",
					})
				: magic.kind === "load"
					? () => loadCell(magic.target, loadOptions)
					: magic.kind === "refused"
						? () => ({ ok: false as const, message: magic.message })
						: undefined;
			const isolated =
				invocation.input.isolate === true && resolveAtStart === undefined
					? sandboxCellExecutor(invocation.input.code, {
							sandbox: resolveSandbox(options.settings ?? {}),
							executeTool: options.executeTool,
							toolNames: () => (options.listTools?.() ?? []).map((tool) => tool.name),
							describeTool: (name) => options.listTools?.().find((tool) => tool.name === name)?.description,
						})
					: undefined;
			const environments = invocation.input.language === "py" ? options.pythonEnvironments : undefined;
			const envRoot = environments === undefined ? undefined : () => environments.activeRoot ?? "";
			const jsEnvironments = invocation.input.language === "js" ? options.jsEnvironments : undefined;
			const packageRoot = jsEnvironments === undefined ? undefined : () => jsEnvironments.packageRoot;
			if (written !== undefined && mayWrite) {
				state.waitingFor = "workspace";
				cell.waitingFor = "workspace";
				holdCellWait(invocation.cellId, "workspace");
				try {
					await execution.wait(written.ready);
				} finally {
					state.waitingFor = undefined;
					cell.waitingFor = undefined;
					releaseCellWait(invocation.cellId);
				}
			}
			const result = await execution.wait(
				kernel.run({
					cellId: invocation.cellId,
					code: invocation.input.code,
					...(resolveAtStart === undefined ? {} : { resolveAtStart }),
					...(magic.kind === "load" && !isolatedLoad ? { loadedPath: magic.target } : {}),
					...(magic.kind === "host" ? { host: magic.executor } : {}),
					...(isolated === undefined ? {} : { host: isolated }),
					...(envRoot === undefined ? {} : { envRoot }),
					...(packageRoot === undefined ? {} : { packageRoot }),
					...(bridgeCellToken === undefined ? {} : { bridgeCellToken }),
					kernelPreludes: options.kernelPreludes?.(),
					onMessage,
					onStarted: () => {
						cellManager.markRunning(cell);
						state.runStartedAt = cell.runStartedAtMs;
						state.status = "running";
						state.queuedBehind = undefined;
						state.onUpdate?.(activeHandler.liveResult());
					},
				}),
			);
			if (result.ok && state.pendingBridgeCalls.length > 0)
				await execution.wait(Promise.all(state.pendingBridgeCalls));
			const finished = await handler.finalize(
				!result.ok &&
					result.error.code === "js_cell_parse_error" &&
					invocation.input.language === "js" &&
					magic.kind === "ordinary"
					? {
							...result,
							error: {
								...result.error,
								message: jsCellParseMessage(
									invocation.input.code,
									result.error.message,
									resolveJsCells(options.settings ?? {}).typescript,
								),
							},
						}
					: result,
			);
			// The cell's code ended, so its state is final now: the written files settle after it as host work. A stop, list or
			// wake count never waits on the write hooks, and a stop cannot cancel hooks for code that already ended; the
			// settled result (with its file list) still becomes the cell's result and notification (senpi#7232).
			const settled = execution
				.wait(settleWrittenFiles(written, state.signal, [execution, cell.deadlines]))
				.then((writtenFiles) => withWrittenFiles(finished, writtenFiles));
			cellManager.complete(cell, finished, settled);
			return await settled;
		};
		return kernelTools ? await kernelToolsStorage.run(kernelTools, runBound) : await runBound();
	} catch (error) {
		if (error instanceof EvalBackgroundCapacityError) {
			const final = handler
				? await handler.finalizeCancellation(error)
				: {
						content: [{ type: "text" as const, text: error.message }],
						details: cellManager.peek(invocation.cellId).result.details,
					};
			const result = resultForDetachedState(final, "cancelled", state.durationMs);
			return { ...result, details: { ...result.details, isError: true, code: error.code } };
		}
		if (handler && error instanceof Error && error.name === "CodemodeSessionDisposedError")
			return await handler.finalizeCancellation(error);
		if (error instanceof Error && error.name === "TimeoutError") throw await describeTimeoutState(error, execution);
		throw error;
	} finally {
		// First, so nothing below can skip it: from here on a host call carrying this run's secret gets no kernel tools.
		releaseCellKernelTools?.();
		written?.close();
		state.active = false;
		bridgeAbortController.abort();
		execution.finish();
		if (handler) {
			await handler.stopScopedWatches();
			await handler.flushOutput();
		}
		// The cell settled: stop the kernel dispatcher from holding this cell's listener (#2260).
		options.kernelManager.releaseKernelListener?.(invocation.input.language, onMessage);
	}
}

function kernelToolsFor(kernel: EvalKernel): KernelToolsCapability | undefined {
	if (typeof kernel.describeKernelTools !== "function" || typeof kernel.invokeKernelTool !== "function")
		return undefined;
	const describeKernelTools = kernel.describeKernelTools.bind(kernel);
	const invokeKernelTool = kernel.invokeKernelTool.bind(kernel);
	return {
		capabilities: KERNEL_TOOLS_CAPABILITIES,
		describe: describeKernelTools,
		invoke: invokeKernelTool,
	} satisfies ExtensionKernelTools;
}

// Only JS cells call tools in-process; a Python cell reaches packages.install() over the bridge, whose session manager
// holds the same Python environment its magics use.
function cellEnvironments(
	language: string,
	options: { readonly jsEnvironments?: JsEnvironments },
): { readonly environments?: PackagesInstallEnvironments } {
	if (language === "js" && options.jsEnvironments !== undefined)
		return { environments: { js: options.jsEnvironments } };
	return {};
}
