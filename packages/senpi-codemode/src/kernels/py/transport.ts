import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { KernelMemoryThresholds } from "../../bridge/memory-protocol.ts";
import {
	type BridgeConnectionConfig,
	encodeBridgeFrame,
	type HostToKernelMessage,
	isKernelToHostMessage,
	type KernelToHostMessage,
	parseBridgeJsonLine,
	validateBridgeMessage,
} from "../../bridge/protocol.ts";
import { applySessionEnvironment, type InheritedEnvironment, type SessionEnvironment } from "../session-env.ts";
import type { KernelPreludePlan } from "../shared/kernel-prelude-plan.ts";
import { type AttestKernelSpawn, attestKernelChild } from "../shared/session-spawn-attestation.ts";
import { readKernelCpuTime } from "../shared/process-cpu.ts";
import { type CodemodeRuntimeAssetEnvironment, requireCodemodeRuntimeAsset } from "../shared/runtime-asset.ts";
import {
	defaultSpawn,
	hardKill,
	type KernelChild,
	type KernelSpawnOptions,
	type KernelSpawnProcess,
	type KillProcessGroup,
	numberOrNull,
	signalOrNull,
	splitCommand,
	sweepProcessGroup,
	waitForExit,
} from "./process.ts";
import { PythonStartup, type PythonStartupStage } from "./startup.ts";
import type { PythonPermissionHost } from "./permission-host.ts";

export type PythonTransportResult = Extract<KernelToHostMessage, { type: "result" }>;

export interface PythonTransportRunInput {
	readonly cellId: string;
	readonly code: string;
	readonly timeoutMs?: number;
	readonly preludePlan?: KernelPreludePlan;
	readonly envRoot?: () => string;
	readonly sourceFile?: string;
	readonly bridgeCellToken?: string;
}

export interface PythonTransportOptions {
	readonly permission?: PythonPermissionHost;
	readonly interpreterPath: string;
	readonly sessionId: string;
	readonly cwd: string;
	readonly connection: BridgeConnectionConfig;
	readonly env?: NodeJS.ProcessEnv;
	/** Per-session PI_* values merged into the interpreter environment at spawn. */
	readonly sessionEnv?: SessionEnvironment;
	/** Attests the interpreter process to the session it runs for (senpi#6972). */
	readonly attestSpawn?: AttestKernelSpawn;
	/** The host environment kernel children inherit, without the RPC host's supervisor hand-off (senpi#5635); defaults to process.env. */
	readonly inheritedEnv?: InheritedEnvironment;
	/** The kill guard (senpi#5349): the host's protected pids; absent = the guard is off for this kernel. */
	readonly killGuard?: { readonly protectedPids: readonly number[] };
	readonly startupTimeoutMs: number;
	readonly startupCeilingMs: number;
	readonly retireOfferTimeoutMs?: number;
	readonly readCpuTime?: (pid: number | undefined) => bigint | undefined;
	readonly killProcessGroup?: KillProcessGroup;
	readonly onStartupProgress?: (stage: PythonStartupStage) => void;
	readonly memory?: KernelMemoryThresholds;
	/** Kernel-tool descriptors carry this; a restarted interpreter gets a new one, so old descriptors go stale. */
	readonly kernelGeneration?: number;
	readonly onMessage?: (message: KernelToHostMessage) => void;
	readonly spawnProcess?: KernelSpawnProcess;
	readonly isOwned: () => boolean;
	readonly onRetirementFailure: (transport: PythonKernelTransport, error: Error) => void;
	readonly onLateRetire?: (transport: PythonKernelTransport, cleanup: Promise<void> | null) => void;
	readonly onResult: (transport: PythonKernelTransport, result: PythonTransportResult) => void;
	readonly onError: (transport: PythonKernelTransport, error: Error) => void;
	readonly onExit: (
		transport: PythonKernelTransport,
		error: Error,
		exit: { readonly code: number | null; readonly signal: string | null },
	) => void;
}

const hardKillWaitMs = 500;
/** How long a broken control pipe waits for the interpreter's exit, which carries the real cause of the death. */
const pipeErrorExitWaitMs = 1_000;
const retireOfferTimeoutMs = 5_000;

export interface PythonPreludePathOptions extends CodemodeRuntimeAssetEnvironment {
	readonly localPath?: string;
}

export function resolvePythonPreludePath(options: PythonPreludePathOptions = {}): string {
	return requireCodemodeRuntimeAsset(
		options.localPath ?? join(dirname(fileURLToPath(import.meta.url)), "prelude.py"),
		join("kernels", "py", "prelude.py"),
		options,
	);
}

export class PythonKernelTransport {
	readonly #options: PythonTransportOptions;
	readonly #child: KernelChild;
	#stdoutBuffer = "";
	#stderrTail = "";
	#startup: PythonStartup | null = null;
	#detachChildListeners: (() => void) | null = null;
	#active = true;
	#exited = false;
	#retirement: Promise<void> | null = null;
	#gone: Promise<void> | null = null;
	#isGone = false;
	#pipeErrorTimer: NodeJS.Timeout | null = null;
	#retireOffer: {
		readonly resolve: (retired: boolean) => void;
		readonly reject: (error: unknown) => void;
		readonly timer: NodeJS.Timeout;
		accepted: boolean;
		cleanup: Promise<void> | null;
	} | null = null;
	#lateRetirePending = false;
	#lateRetireCleanup: Promise<void> | null = null;

	private constructor(options: PythonTransportOptions, child: KernelChild) {
		this.#options = options;
		this.#child = child;
	}

	/**
	 * A retirement that timed out is confirmed only by this: the process really exited after all. The
	 * watch is attached on demand, so a transport nobody asks this of leaves no listener on its child.
	 */
	whenGone(): Promise<void> {
		if (this.#exited || this.#isGone) return Promise.resolve();
		this.#gone ??= new Promise<void>((resolve) => {
			this.#child.once("exit", () => {
				this.#isGone = true;
				resolve();
			});
		});
		return this.#gone;
	}

	static async start(options: PythonTransportOptions): Promise<PythonKernelTransport> {
		const scriptPath = resolvePythonPreludePath();
		const invocation = splitCommand(options.interpreterPath);
		const spawnOptions: KernelSpawnOptions = {
			command: invocation.command,
			args: [...invocation.args, "-u", scriptPath],
			cwd: options.cwd,
			env: {
				...applySessionEnvironment(options.inheritedEnv?.() ?? process.env, options.sessionEnv),
				...options.env,
				PYTHONUNBUFFERED: "1",
				PYTHONIOENCODING: "utf-8",
				// Present only while the guard is on: it switches the kernel's guard on and feeds its os.kill prefilter.
				SENPI_KILL_GUARD_PROTECTED:
					options.killGuard === undefined ? undefined : options.killGuard.protectedPids.join(","),
			},
		};
		const child = (options.spawnProcess ?? defaultSpawn)(spawnOptions);
		attestKernelChild(options.attestSpawn, child);
		const transport = new PythonKernelTransport(options, child);
		try {
			await transport.#initialize();
			if (!transport.#active) throw new Error("Python kernel exited during startup");
			if (!options.isOwned()) throw new Error("Python kernel startup was superseded");
		} catch (error) {
			try {
				await transport.retire();
			} catch (retirementError) {
				options.onRetirementFailure(
					transport,
					retirementError instanceof Error ? retirementError : new Error(String(retirementError)),
				);
			}
			throw error;
		}
		return transport;
	}

	/** Kernel-tool frames for the runner's control reader (served even while a cell runs). */
	post(message: HostToKernelMessage): void {
		if (this.#active && !this.#exited) this.#write(message);
	}

	run(input: PythonTransportRunInput): void {
		if (this.#lateRetireCleanup !== null || !this.#active) {
			throw new Error("Python kernel transport is retiring");
		}
		const preludes = input.preludePlan && {
			install: input.preludePlan.install.map(({ exports, python }) => ({ exports: [...exports], python })),
			remove: [...input.preludePlan.remove],
		};
		this.#write({
			type: "run",
			cellId: input.cellId,
			code: input.code,
			timeoutMs: input.timeoutMs,
			preludes,
			...(input.envRoot === undefined ? {} : { envRoot: input.envRoot() }),
			...(input.sourceFile === undefined ? {} : { sourceFile: input.sourceFile }),
			...(input.bridgeCellToken === undefined ? {} : { bridgeCellToken: input.bridgeCellToken }),
		});
	}

	interrupt(reason: string): void {
		try {
			this.#write({ type: "interrupt", reason });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.#stderrTail = `${this.#stderrTail}Python interrupt frame write failed: ${message}\n`.slice(-4_000);
		}
		// Only a started kernel reaches here; the guard keeps that invariant local (senpi#3706).
		if (this.#child.pid === undefined) return;
		if (process.platform === "win32") this.#child.kill();
		else this.#child.kill("SIGINT");
	}

	async close(): Promise<void> {
		this.#lateRetirePending = false;
		if (this.#lateRetireCleanup !== null) {
			await this.#lateRetireCleanup;
			return;
		}
		if (this.#retireOffer !== null) {
			if (this.#retireOffer.accepted) {
				await (this.#retireOffer.cleanup ?? Promise.resolve());
				return;
			}
			this.#resolveRetireOffer(this.#retireOffer, false);
		}
		if (this.#exited || this.#isGone) return;
		if (this.#retirement) {
			await this.#retirement;
			return;
		}
		if (!this.#active) {
			await hardKill(this.#child, hardKillWaitMs, this.#options.killProcessGroup);
			return;
		}
		this.#active = false;
		const exited = waitForExit(this.#child, hardKillWaitMs);
		try {
			this.#write({ type: "close" });
		} catch (error) {
			if (!(error instanceof Error)) throw error;
		}
		// hardKill kills the whole group; a graceful leader exit does not, so sweep it
		// to retire any subprocess the cell left running in the kernel's process group.
		if (await exited) sweepProcessGroup(this.#child, this.#options.killProcessGroup);
		else await hardKill(this.#child, hardKillWaitMs, this.#options.killProcessGroup);
	}

	retire(): Promise<void> {
		this.#lateRetirePending = false;
		if (this.#lateRetireCleanup !== null) return this.#lateRetireCleanup;
		if (this.#retireOffer !== null) {
			if (this.#retireOffer.accepted) return this.#retireOffer.cleanup ?? Promise.resolve();
			this.#resolveRetireOffer(this.#retireOffer, false);
		}
		if (this.#exited || this.#isGone) return Promise.resolve();
		if (this.#retirement) return this.#retirement;
		this.#active = false;
		const retirement = hardKill(this.#child, hardKillWaitMs, this.#options.killProcessGroup).finally(() => {
			this.#detachListeners();
			if (this.#retirement === retirement) this.#retirement = null;
		});
		this.#retirement = retirement;
		return retirement;
	}

	offerRetire(): Promise<boolean> {
		if (
			this.#exited ||
			this.#isGone ||
			!this.#active ||
			this.#retirement !== null ||
			this.#retireOffer !== null ||
			this.#lateRetirePending
		) {
			return Promise.resolve(false);
		}
		const pending = Promise.withResolvers<boolean>();
		const timeoutMs = this.#options.retireOfferTimeoutMs ?? retireOfferTimeoutMs;
		const offer = {
			resolve: pending.resolve,
			reject: pending.reject,
			timer: setTimeout(() => {
				if (this.#retireOffer !== offer || offer.accepted) return;
				this.#lateRetirePending = true;
				this.#resolveRetireOffer(offer, false);
			}, timeoutMs),
			accepted: false,
			cleanup: null as Promise<void> | null,
		};
		offer.timer.unref?.();
		this.#retireOffer = offer;
		try {
			this.#write({ type: "retire-offer" });
		} catch {
			this.#resolveRetireOffer(offer, false);
		}
		return pending.promise;
	}

	async #initialize(): Promise<void> {
		const pid = this.#child.pid;
		const startup = new PythonStartup({
			noProgressMs: this.#options.startupTimeoutMs,
			ceilingMs: this.#options.startupCeilingMs,
			failureDetail: () => this.#stderrTail,
			readCpuTime: () => {
				if (this.#options.readCpuTime) return this.#options.readCpuTime(pid);
				return pid === undefined ? undefined : readKernelCpuTime(pid);
			},
		});
		this.#startup = startup;
		const onStdout = (chunk: unknown) => this.#onStdout(String(chunk));
		const onStderr = (chunk: unknown) => this.#onStderr(String(chunk));
		const onError = (error: unknown) => this.#onError(error instanceof Error ? error : new Error(String(error)));
		const onExit = (code: unknown, signal: unknown) => this.#onExit(numberOrNull(code), signalOrNull(signal));
		this.#detachChildListeners = () => {
			this.#child.stdout.off("data", onStdout);
			this.#child.stderr.off("data", onStderr);
			this.#child.off("error", onError);
			this.#child.off("exit", onExit);
		};
		this.#child.stdout.on("data", onStdout);
		this.#child.stderr.on("data", onStderr);
		this.#child.on("error", onError);
		this.#child.on("exit", onExit);
		// senpi#3016: a frame written while the interpreter is dying fails on the stdin stream (EPIPE), not on the child.
		// The listener is never detached, so a late write failure is never unhandled. senpi#3612: that failure can be
		// processed before the child's exit; the exit then reports the death, with its signal.
		this.#child.stdin.on("error", (error: unknown) =>
			this.#onPipeError(error instanceof Error ? error : new Error(String(error))),
		);
		const { sessionId, connection, memory, kernelGeneration } = this.#options;
		this.#write(
			Object.assign(
				{
					type: "init",
					sessionId,
					connection,
					...(memory === undefined ? {} : { memory }),
					...(kernelGeneration === undefined ? {} : { kernelGeneration }),
				} as const,
				this.#options.permission ? { permission: this.#options.permission.bootstrap() } : {},
			),
		);
		await startup.ready;
	}

	#write(message: HostToKernelMessage): void {
		this.#child.stdin.write(encodeBridgeFrame(this.#options.permission?.frame(message) ?? message));
	}

	#onStdout(chunk: string): void {
		if (!this.#active) return;
		this.#stdoutBuffer += chunk;
		let newline = this.#stdoutBuffer.indexOf("\n");
		while (newline >= 0) {
			const line = this.#stdoutBuffer.slice(0, newline + 1);
			this.#stdoutBuffer = this.#stdoutBuffer.slice(newline + 1);
			this.#handleLine(line);
			newline = this.#stdoutBuffer.indexOf("\n");
		}
	}

	#onStderr(chunk: string): void {
		if (!this.#active) return;
		this.#startup?.activity();
		this.#stderrTail = `${this.#stderrTail}${chunk}`.slice(-4_000);
		this.#options.onMessage?.({ type: "text", stream: "stderr", data: chunk });
	}

	#handleLine(line: string): void {
		const parsed = parseBridgeJsonLine(line);
		if (!parsed.ok) {
			this.#options.onMessage?.({ type: "text", stream: "stderr", data: `${parsed.error.message}\n` });
			return;
		}
		const decoded = validateBridgeMessage(parsed.value);
		if (!decoded.ok) {
			this.#options.onMessage?.({ type: "text", stream: "stderr", data: `${decoded.error.message}\n` });
			const invalidResult = invalidResultFrame(parsed.value, decoded.error.message);
			if (invalidResult !== undefined) {
				this.#options.onResult(this, invalidResult);
				this.#options.onMessage?.(invalidResult);
			}
			return;
		}
		if (!isKernelToHostMessage(decoded.message)) return;
		const message = decoded.message;
		if (message.type === "status" && message.event.op === "kernel-startup") {
			const stage = this.#startup?.progress(message);
			if (stage !== undefined) this.#options.onStartupProgress?.(stage);
			return;
		}
		if (message.type === "retire-declined") {
			this.#lateRetirePending = false;
			if (this.#retireOffer !== null && !this.#retireOffer.accepted)
				this.#resolveRetireOffer(this.#retireOffer, false);
			return;
		}
		if (message.type === "closed" && this.#retireOffer !== null) {
			const offer = this.#retireOffer;
			if (offer.accepted) return;
			offer.accepted = true;
			clearTimeout(offer.timer);
			this.#active = false;
			offer.cleanup = this.#finishAcceptedRetire(offer);
			return;
		}
		if (message.type === "closed" && this.#lateRetirePending) {
			this.#lateRetirePending = false;
			this.#active = false;
			const cleanup = this.#finishLateRetire();
			this.#lateRetireCleanup = cleanup;
			this.#options.onLateRetire?.(this, cleanup);
			return;
		}
		if (message.type === "text") this.#startup?.activity();
		if (message.type === "ready") this.#settleStartup();
		else if (message.type === "init-failed") this.#settleStartup(new Error(message.error.message));
		else if (message.type === "result") {
			this.#lateRetirePending = false;
			this.#options.onResult(this, message);
		}
		this.#options.onMessage?.(message);
	}

	async #awaitRetiredChildExit(): Promise<void> {
		if (this.#exited || this.#isGone) {
			sweepProcessGroup(this.#child, this.#options.killProcessGroup);
			return;
		}
		const exited = await waitForExit(this.#child, hardKillWaitMs);
		if (exited) sweepProcessGroup(this.#child, this.#options.killProcessGroup);
		else await hardKill(this.#child, hardKillWaitMs, this.#options.killProcessGroup);
	}

	async #finishAcceptedRetire(offer: NonNullable<PythonKernelTransport["#retireOffer"]>): Promise<void> {
		try {
			await this.#awaitRetiredChildExit();
			this.#detachListeners();
			this.#resolveRetireOffer(offer, true);
		} catch (error) {
			this.#detachListeners();
			this.#rejectRetireOffer(offer, error);
		}
	}

	async #finishLateRetire(): Promise<void> {
		try {
			await this.#awaitRetiredChildExit();
		} catch (error) {
			this.#detachListeners();
			this.#options.onRetirementFailure(this, error instanceof Error ? error : new Error(String(error)));
			return;
		}
		this.#detachListeners();
	}

	#resolveRetireOffer(offer: NonNullable<PythonKernelTransport["#retireOffer"]>, retired: boolean): void {
		if (this.#retireOffer !== offer) return;
		this.#retireOffer = null;
		clearTimeout(offer.timer);
		offer.resolve(retired);
	}

	#rejectRetireOffer(offer: NonNullable<PythonKernelTransport["#retireOffer"]>, error: unknown): void {
		if (this.#retireOffer !== offer) return;
		this.#retireOffer = null;
		clearTimeout(offer.timer);
		offer.reject(error);
	}

	#onExit(code: number | null, signal: string | null): void {
		if (this.#exited) return;
		this.#exited = true;
		this.#clearPipeErrorTimer();
		const active = this.#active;
		this.#active = false;
		const error = new Error(this.#stderrTail.trim() || `Python kernel exited (${code ?? signal ?? "unknown"})`);
		this.#detachListeners();
		if (this.#retireOffer !== null) {
			const offer = this.#retireOffer;
			if (offer.accepted) return;
			if (code === 0 && signal === null) {
				offer.accepted = true;
				clearTimeout(offer.timer);
				sweepProcessGroup(this.#child, this.#options.killProcessGroup);
				this.#resolveRetireOffer(offer, true);
				return;
			}
			this.#resolveRetireOffer(offer, false);
		}
		if (this.#lateRetirePending) {
			this.#lateRetirePending = false;
			if (code === 0 && signal === null) {
				sweepProcessGroup(this.#child, this.#options.killProcessGroup);
				this.#options.onLateRetire?.(this, null);
				return;
			}
		}
		if (!active) return;
		if (!this.#settleStartup(error)) this.#options.onExit(this, error, { code, signal });
	}

	#onError(error: Error): void {
		if (this.#exited || !this.#active) return;
		this.#clearPipeErrorTimer();
		this.#active = false;
		this.#lateRetirePending = false;
		if (this.#retireOffer !== null && !this.#retireOffer.accepted) this.#resolveRetireOffer(this.#retireOffer, false);
		if (!this.#settleStartup(error)) this.#options.onError(this, error);
	}

	/** A broken control pipe means the interpreter is gone or going: its exit, not this error, reports the death. */
	#onPipeError(error: Error): void {
		if (this.#exited || !this.#active || this.#pipeErrorTimer !== null) return;
		this.#pipeErrorTimer = setTimeout(() => {
			this.#pipeErrorTimer = null;
			this.#onError(error);
		}, pipeErrorExitWaitMs);
		this.#pipeErrorTimer.unref?.();
	}

	#clearPipeErrorTimer(): void {
		if (this.#pipeErrorTimer === null) return;
		clearTimeout(this.#pipeErrorTimer);
		this.#pipeErrorTimer = null;
	}

	#detachListeners(): void {
		const detach = this.#detachChildListeners;
		if (!detach) return;
		this.#detachChildListeners = null;
		detach();
		this.#stdoutBuffer = "";
		this.#stderrTail = "";
	}

	#settleStartup(error?: Error): boolean {
		return this.#startup?.settle(error) ?? false;
	}
}

function invalidResultFrame(raw: unknown, detail: string): PythonTransportResult | undefined {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
	if (Reflect.get(raw, "type") !== "result") return undefined;
	const cellId = Reflect.get(raw, "cellId");
	if (typeof cellId !== "string" || cellId.length === 0) return undefined;
	return {
		type: "result",
		cellId,
		ok: false,
		error: { name: "BridgeProtocolError", code: "invalid_bridge_frame", message: detail },
		durationMs: 0,
	};
}

export function failedPythonResult(cellId: string, message: string, stack?: string): PythonTransportResult {
	return { type: "result", cellId, ok: false, error: stack ? { message, stack } : { message }, durationMs: 0 };
}
