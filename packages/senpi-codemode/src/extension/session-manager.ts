import { join } from "node:path";
import type { ExtensionContext } from "@code-yeongyu/senpi";
import {
	attestSessionSpawn,
	decideKillGuardRequest,
	KILL_GUARD_MODULE_URL,
	killGuardProtectedPids,
	readProcessFootprint,
} from "@code-yeongyu/senpi";
import type { KernelToHostMessage } from "../bridge/protocol.ts";
import type { CompletionRequest, CompletionResult } from "../completion/handler.ts";
import { resolveJsCells, resolveJsIsolation, resolveKernelToolsEnabled } from "../config/feature-settings.ts";
import { resolveKernelMemoryThresholds } from "../config/memory-settings.ts";
import { collectOrphanedChildren } from "../host-sdk.ts";
import type { InterpreterDetected } from "../interpreters/detect.ts";
import { JavaScriptKernel } from "../kernels/js/context-manager.ts";
import type { KernelToolsCapability, KernelToolsDescribeResult } from "../kernels/js/kernel-tools-types.ts";
import type { SessionEnvironment } from "../kernels/session-env.ts";
import type { KernelLifecycle } from "../kernels/shared/kernel-death.ts";
import type { CellToolUpdateSink } from "../tool/nested-tool-output.ts";
import type { EvalKernel, EvalLanguage } from "../tool/types.ts";
import { type BridgeDispatchContext, dispatchBridgeCompletion } from "./bridge-dispatch.ts";
import { type BridgeToolCallRequest, routeBridgeToolCall } from "./bridge-tool-call.ts";
import { CellKernelTools } from "./cell-kernel-tools.ts";
import { CellToolUpdates } from "./cell-tool-updates.ts";
import { parkWhenIdle } from "./idle-parking-kernel.ts";
import { KernelGlobalsLedger } from "./kernel-globals-ledger.ts";
import {
	javaScriptKernelMemory,
	SessionKernelRegistrations,
	type StartedKernel,
	startSubprocessKernel,
} from "./kernel-registration.ts";
import type { RegisteredKernelSource } from "./kernel-registry.ts";
import { ReplaceableKernel } from "./kernel-replacement.ts";
import { LazyBridge } from "./lazy-bridge.ts";
import { assertSessionCwdAvailable, assertSessionCwdAvailableSync } from "./session-cwd.ts";
import type {
	BridgeEndpoint,
	CodemodeSessionManager,
	CreateCodemodeSessionManagerOptions,
} from "./session-manager-contract.ts";

export type {
	BridgeEndpoint,
	CodemodeSessionManager,
	CreateCodemodeSessionManagerOptions,
	EvalExecutionTracker,
} from "./session-manager-contract.ts";

export async function createCodemodeSessionManager(
	options: CreateCodemodeSessionManagerOptions,
): Promise<CodemodeSessionManager> {
	return new DefaultCodemodeSessionManager(options);
}

export class CodemodeSessionDisposedError extends Error {
	readonly name = "CodemodeSessionDisposedError";

	constructor() {
		super("codemode session manager is disposed");
	}
}

class CodemodeContextUnavailableError extends Error {
	readonly name = "CodemodeContextUnavailableError";

	constructor() {
		super("codemode completion context is unavailable");
	}
}

class DefaultCodemodeSessionManager implements CodemodeSessionManager {
	readonly #options: CreateCodemodeSessionManagerOptions;
	readonly #bridge: LazyBridge;
	#kernels = new Map<EvalLanguage, EvalKernel>();
	readonly #resolvedInterpreters = new Map<Exclude<EvalLanguage, "js">, InterpreterDetected>();
	readonly #registrations: SessionKernelRegistrations;
	#kernelCreations = new Map<EvalLanguage, Promise<EvalKernel>>();
	#onMessageRefs = new Map<EvalLanguage, (message: KernelToHostMessage) => void>();
	/** One per language for the manager's life, so an idle-park restart never re-announces an earlier generation. */
	readonly #ledgers = new Map<EvalLanguage, Promise<KernelGlobalsLedger>>();
	readonly #cellKernelTools = new CellKernelTools();
	readonly #cellToolUpdates = new CellToolUpdates();
	#context: ExtensionContext | undefined;
	#generation = 0;
	#disposePromise: Promise<void> | undefined;

	constructor(options: CreateCodemodeSessionManagerOptions) {
		this.#options = options;
		this.#registrations = new SessionKernelRegistrations(options.ownerSessionId ?? options.sessionId);
		const manager = this;
		const dispatch: BridgeDispatchContext = {
			get context() {
				return manager.#context;
			},
			contextFor: (signal) => this.#contextFor(signal),
			requireContext: () => this.#requireContext(),
		};
		this.#bridge = new LazyBridge(
			() => ({
				onCall: async (request) => await this.#call(request),
				onEmit: async () => undefined,
				onCompletion: async (request) => await dispatchBridgeCompletion(this.#options, request, dispatch),
				...(this.#options.killGuard === true
					? {
							onKillGuardCheck: (request: unknown) =>
								decideKillGuardRequest(request, { agentPid: process.pid, agentPpid: process.ppid }),
						}
					: {}),
			}),
			options.startBridge,
		);
	}

	async #call(request: BridgeToolCallRequest): Promise<unknown> {
		return await this.#cellKernelTools.run(request.cellToken, () =>
			routeBridgeToolCall(
				this.#options,
				request,
				this.#context?.evalHandleHost,
				this.#cellToolUpdates.sinkFor(request.cellToken),
			),
		);
	}

	bindCellKernelTools(token: string, capability: KernelToolsCapability): () => void {
		return this.#cellKernelTools.bind(token, capability);
	}

	bindCellToolUpdates(token: string, sink: CellToolUpdateSink): () => void {
		return this.#cellToolUpdates.bind(token, sink);
	}

	async getKernel(language: EvalLanguage, onMessage: (message: KernelToHostMessage) => void): Promise<EvalKernel> {
		if (this.#disposePromise) throw new CodemodeSessionDisposedError();
		// Persistent kernels are reused across cells, but each cell needs its OWN
		// onMessage (bound to that cell's streaming state). Rebind on every call via
		// a stable dispatcher so the 2nd+ cell's text/display/log output is attributed
		// to the current cell, not the one that first created the kernel.
		this.#onMessageRefs.set(language, onMessage);
		const existing = this.#kernels.get(language);
		if (existing) {
			assertSessionCwdAvailableSync(this.#options.cwd);
			return existing;
		}
		const pending = this.#kernelCreations.get(language);
		if (pending) return await pending;
		// A bound method, never a closure in this frame: the dispatcher outlives every
		// cell, and a closure here would capture this call's lexical environment — under
		// JSC that keeps the creating cell's onMessage (CellHandler, output buffers,
		// display images) alive for the whole kernel generation (#2260).
		const dispatch = this.#dispatchTo.bind(this, language);
		const generation = this.#generation;
		const creation = this.#createAndStoreKernel(language, dispatch, generation);
		this.#kernelCreations.set(language, creation);
		try {
			return await creation;
		} finally {
			if (this.#kernelCreations.get(language) === creation) this.#kernelCreations.delete(language);
		}
	}

	releaseKernelListener(language: EvalLanguage, onMessage: (message: KernelToHostMessage) => void): void {
		// Identity-checked: a cell settling late must not unbind a newer cell that already re-registered.
		if (this.#onMessageRefs.get(language) === onMessage) this.#onMessageRefs.delete(language);
	}

	#dispatchTo(language: EvalLanguage, message: KernelToHostMessage): void {
		this.#onMessageRefs.get(language)?.(message);
	}

	async complete(request: CompletionRequest, ctx: ExtensionContext): Promise<CompletionResult> {
		return await this.#options.complete(request, ctx);
	}

	bridgeEndpoint(): BridgeEndpoint | undefined {
		return this.#bridge.current();
	}

	async ensureBridgeEndpoint(): Promise<BridgeEndpoint> {
		const handle = await this.#bridge.ensure();
		return { port: handle.port, token: handle.token };
	}

	setContext(ctx: ExtensionContext): void {
		this.#context = ctx;
	}

	dispose(): Promise<void> {
		if (this.#disposePromise) return this.#disposePromise;
		this.#generation++;
		this.#disposePromise = this.#disposeGeneration();
		return this.#disposePromise;
	}

	async #disposeGeneration(): Promise<void> {
		await Promise.allSettled(this.#kernelCreations.values());
		const kernels = [...this.#kernels.values()];
		this.#kernels.clear();
		this.#registrations.clear();
		this.#onMessageRefs.clear();
		this.#context = undefined;
		const failures: unknown[] = [];
		for (const outcome of await Promise.allSettled(kernels.map((kernel) => kernel.close()))) {
			if (outcome.status === "rejected") failures.push(outcome.reason);
		}
		const [bridgeOutcome] = await Promise.allSettled([this.#bridge.close()]);
		if (bridgeOutcome?.status === "rejected") failures.push(bridgeOutcome.reason);
		if (failures.length > 0) {
			throw new AggregateError(failures, "Failed to dispose codemode session manager");
		}
	}

	async #createAndStoreKernel(
		language: EvalLanguage,
		onMessage: (message: KernelToHostMessage) => void,
		generation: number,
	): Promise<EvalKernel> {
		await assertSessionCwdAvailable(this.#options.cwd);
		const started = await this.#startLanguageKernel(language, onMessage);
		const resolvedKernel = parkWhenIdle(
			language,
			this.#options.settings.memory?.idleParkMinutes,
			started.kernel,
			async () => {
				const restarted = await this.#startLanguageKernel(language, onMessage);
				if (generation !== this.#generation) {
					await restarted.kernel.close();
					throw new CodemodeSessionDisposedError();
				}
				this.#registrations.register(language, restarted.memory);
				return restarted.kernel;
			},
			() => this.#registrations.unregister(language),
		);
		if (generation !== this.#generation) {
			await resolvedKernel.close();
			throw new CodemodeSessionDisposedError();
		}
		this.#kernels.set(language, resolvedKernel);
		this.#registrations.register(language, started.memory);
		// The directory can vanish while the interpreter starts; every caller sharing this creation
		// must see that, not only the next one. The kernel stays stored and dispose still closes it.
		await assertSessionCwdAvailable(this.#options.cwd);
		// A dispose that started during the check above already owns this stored kernel.
		if (generation !== this.#generation) throw new CodemodeSessionDisposedError();
		return resolvedKernel;
	}

	// py/rb/jl instances can die; the session holds one replaceable kernel per language so every
	// cell that kept a reference to it survives the death (JS heals its own worker).
	async #startLanguageKernel(
		language: EvalLanguage,
		onMessage: (message: KernelToHostMessage) => void,
	): Promise<{ readonly kernel: EvalKernel; readonly memory: RegisteredKernelSource | undefined }> {
		if (language === "js") return await this.#createKernel(language, onMessage);
		let memory: RegisteredKernelSource | undefined;
		let ledger = this.#ledgers.get(language);
		if (ledger === undefined) {
			ledger = KernelGlobalsLedger.open(this.#options.artifactsDir, language);
			this.#ledgers.set(language, ledger);
		}
		const options = { ledger: await ledger };
		const kernel = await ReplaceableKernel.create(
			language,
			async (lifecycle) => {
				const created = await this.#createKernel(language, onMessage, lifecycle);
				memory ??= created.memory;
				return created.kernel;
			},
			options,
		);
		return { kernel, memory };
	}

	async #createKernel(
		language: EvalLanguage,
		onMessage: (message: KernelToHostMessage) => void,
		lifecycle: KernelLifecycle = {},
	): Promise<StartedKernel> {
		const configuredPoolWidth = this.#options.settings.parallelPoolWidth;
		const parallelPoolWidth = Number.isFinite(configuredPoolWidth) ? Math.max(1, Math.trunc(configuredPoolWidth)) : 1;
		// localRoots must be computed BEFORE the js branch: the JS kernel resolves local://
		// from its worker init connection exactly like the subprocess kernels resolve it from
		// theirs. Computing it after the early return left js cells with no local root at all.
		const localRoots =
			this.#options.localRoots ??
			(this.#options.artifactsDir ? { local: join(this.#options.artifactsDir, "local") } : undefined);
		// senpi#6972: the kernels attest their processes to the session id the host gave them, never one a cell sets.
		const attestedSessionId = this.#options.sessionEnv?.PI_SESSION_ID;
		const attestation =
			attestedSessionId === undefined
				? {}
				: { attestSpawn: (pid: number) => attestSessionSpawn(attestedSessionId, pid) };
		if (language === "js") {
			const memoryThresholds = resolveKernelMemoryThresholds(this.#options.settings.memory);
			const processIsolation = resolveJsIsolation(this.#options.settings) === "process";
			const jsCells = resolveJsCells(this.#options.settings);
			const kernel = new JavaScriptKernel({
				sessionId: this.#options.sessionId,
				cwd: this.#options.cwd,
				parallelPoolWidth,
				onMessage,
				hostToolNames: () => this.#options.listTools?.().map((tool) => tool.name) ?? [],
				foreignLanguageNames: () => this.#foreignKernelToolNames(),
				memory: memoryThresholds,
				collectOrphanedChildren,
				...attestation,
				...(processIsolation ? { isolation: "process" as const } : {}),
				...(processIsolation && memoryThresholds !== undefined
					? { processMemory: { thresholds: memoryThresholds, readFootprint: readProcessFootprint } }
					: {}),
				...(resolveKernelToolsEnabled(this.#options.settings) ? {} : { kernelToolsEnabled: false }),
				...(jsCells.typescript ? { typescriptCells: true } : {}),
				...(jsCells.scope ? { scopeHelper: true } : {}),
				...(this.#options.sessionEnv ? { sessionEnv: this.#options.sessionEnv } : {}),
				...(this.#options.inheritedEnv ? { inheritedEnv: this.#options.inheritedEnv } : {}),
				...(this.#options.killGuard === true
					? { killGuard: { moduleUrl: KILL_GUARD_MODULE_URL, agentPid: process.pid } }
					: {}),
				...(localRoots ? { localRoots: { ...localRoots } } : {}),
				...(this.#options.artifactsDir ? { artifactsDir: this.#options.artifactsDir } : {}),
			});
			return { kernel, memory: javaScriptKernelMemory(kernel) };
		}
		const detected = await this.#resolveSubprocessInterpreter(language);
		if (!detected.ok) throw new Error(detected.reason ?? `No ${language} interpreter is available`);
		const bridge = await this.#bridge.ensure();
		const connection = {
			port: bridge.port,
			token: bridge.token,
			parallelPoolWidth,
			...(localRoots ? { localRoots: { ...localRoots } } : {}),
			...(this.#options.artifactsDir ? { artifactsDir: this.#options.artifactsDir } : {}),
		};
		// The Python prelude reads this when a cell defines an @tool; only a disabled setting adds it.
		const sessionEnv: SessionEnvironment | undefined = resolveKernelToolsEnabled(this.#options.settings)
			? this.#options.sessionEnv
			: { ...this.#options.sessionEnv, SENPI_CODEMODE_KERNEL_TOOLS: "0" };
		const shared = {
			sessionId: this.#options.sessionId,
			cwd: this.#options.cwd,
			...(sessionEnv ? { sessionEnv } : {}),
			...attestation,
			...(this.#options.inheritedEnv ? { inheritedEnv: this.#options.inheritedEnv } : {}),
			...(this.#options.killGuard === true ? { killGuard: { protectedPids: killGuardProtectedPids() } } : {}),
			connection,
			onMessage,
			...lifecycle,
		};
		const memory = resolveKernelMemoryThresholds(this.#options.settings.memory);
		return await startSubprocessKernel({
			language,
			interpreterPath: detected.path,
			memory,
			shared,
			peerKernelToolsDescribe: (names) => this.#javaScriptKernelToolsDescribe(names),
		});
	}

	async #resolveSubprocessInterpreter(language: Exclude<EvalLanguage, "js">) {
		const cached = this.#resolvedInterpreters.get(language);
		if (cached !== undefined) return cached;
		const available = this.#options.availability[language].detected;
		if (!available.ok) return available;
		const detector = this.#options.detector;
		if (detector === undefined || available.version !== "") return available;
		const configured = language === "py" ? this.#options.settings.languages.pyInterpreter : undefined;
		const resolved =
			configured !== undefined ? await detector.detectExplicit(configured) : await detector.detect(language);
		if (resolved.ok) {
			this.#resolvedInterpreters.set(language, resolved);
			this.#options.onInterpreterResolved?.(language, resolved);
		}
		return resolved;
	}

	/** Only an already running JavaScript kernel can define a colliding name; none is started for this. */
	#javaScriptKernelToolsDescribe(names: readonly string[]): Promise<KernelToolsDescribeResult> | undefined {
		const js = this.#kernels.get("js");
		if (!js || typeof js.describeKernelTools !== "function") return undefined;
		return js.describeKernelTools(names);
	}

	#foreignKernelToolNames(): string[] {
		const names: string[] = [];
		for (const [language, kernel] of this.#kernels) {
			if (language === "js") continue;
			names.push(...(kernel.listKernelToolNames?.() ?? []));
		}
		return names;
	}

	#requireContext(): ExtensionContext {
		const ctx = this.#context;
		if (!ctx) throw new CodemodeContextUnavailableError();
		return ctx;
	}

	#contextFor(signal: AbortSignal): ExtensionContext {
		const ctx = this.#requireContext();
		return { ...ctx, signal: ctx.signal ? AbortSignal.any([ctx.signal, signal]) : signal };
	}
}
