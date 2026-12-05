import { Buffer } from "node:buffer";
import process from "node:process";
import { loadNativePty, type NativePtyLoadResult, type NativePtyUnavailableDiagnostic } from "./native-loader.ts";
import { preferAsOomVictim } from "./oom-score.ts";
import { PipeFallbackSession, shouldUsePipeFallback } from "./pipe-fallback.ts";
import {
	type DescendantSnapshot,
	signalDescendants,
	signalSurvivingDescendants,
	snapshotDescendants,
} from "./process-descendants.ts";
import { stopLeftoverGroup } from "./process-tree.ts";
import { createBunTerminalSession, isBunTerminalEnabled } from "./session-bun.ts";
import {
	exitedOperation,
	normalizeGraceMs,
	normalizeOperationResult,
	normalizeTerminalExit,
	notStartedOperation,
	settledExitWithin,
} from "./session-exit.ts";
import { getNativeSessionFactory } from "./session-native.ts";
import { defaultCommand, normalizeRawTailBytes, toNativeOptions, toPipeFallbackOptions } from "./session-options.ts";
import { RawOutputTail } from "./session-raw-tail.ts";
import type {
	CreateNativeTerminalSession,
	TerminalSessionBackend,
	TerminalSessionDataHandler,
	TerminalSessionDependencies,
	TerminalSessionExit,
	TerminalSessionExitState,
	TerminalSessionHandle,
	TerminalSessionOperationResult,
	TerminalSessionOptions,
	TerminalSessionSignal,
	TerminalSessionTerminateOptions,
} from "./session-types.ts";

export type * from "./session-types.ts";

/** Default wait for a graceful exit before `terminate()` escalates to SIGKILL. */
const DEFAULT_TERMINATE_GRACE_MS = 5000;
/** Default wait for the exit after SIGKILL before `terminate()` reports failure. */
const DEFAULT_FORCED_GRACE_MS = 1000;
const FORCE_SIGNAL: TerminalSessionSignal = "SIGKILL";

export class TerminalSession {
	readonly options: TerminalSessionOptions;
	private readonly nativeLoadResult: NativePtyLoadResult;
	private readonly createNativeSessionDependency?: CreateNativeTerminalSession;
	private readonly env: Readonly<Record<string, string | undefined>>;
	private readonly runtimeVersions: import("./session-bun.ts").BunRuntimeVersions;
	private readonly bunRuntime: import("./session-bun.ts").BunRuntime | undefined;
	private readonly onTreeKillFallback: TerminalSessionDependencies["onTreeKillFallback"];
	private readonly rawOutput: RawOutputTail;
	private readonly dataHandlers = new Set<TerminalSessionDataHandler>();
	private readonly exitHandlers = new Set<() => void>();
	private backendHandle: TerminalSessionHandle | null = null;
	private backendValue: TerminalSessionBackend | null = null;
	private exitPromise: Promise<TerminalSessionExit> | null = null;
	private settledExit: TerminalSessionExit | null = null;
	// Last signal actually handed to the backend. Tracking the signal (instead of a
	// boolean) keeps repeated kills idempotent while still letting an escalation
	// (e.g. SIGKILL after an ignored SIGTERM) reach the process.
	private lastSignal: TerminalSessionSignal | null = null;
	/** The descendants the last tree kill signalled, kept so an escalation still reaches those that were reparented. */
	private signalledDescendants: DescendantSnapshot | undefined;
	private unsubscribeBackendData: (() => void) | null = null;

	constructor(options: TerminalSessionOptions = {}, dependencies: TerminalSessionDependencies = {}) {
		this.options = {
			...options,
			args: options.args ? [...options.args] : undefined,
			env: options.env ? { ...options.env } : undefined,
		};
		this.nativeLoadResult = dependencies.nativeLoadResult ?? loadNativePty();
		this.createNativeSessionDependency = dependencies.createNativeSession;
		this.env = dependencies.env ?? process.env;
		this.runtimeVersions =
			dependencies.runtimeVersions ?? (process.versions as import("./session-bun.ts").BunRuntimeVersions);
		this.bunRuntime = dependencies.bunRuntime;
		this.onTreeKillFallback = dependencies.onTreeKillFallback;
		this.rawOutput = new RawOutputTail(normalizeRawTailBytes(options.rawTailBytes));
	}

	get native(): NativePtyLoadResult {
		return this.nativeLoadResult;
	}

	get unavailableDiagnostic(): NativePtyUnavailableDiagnostic | null {
		if (this.nativeLoadResult.native !== null) return null;
		return this.nativeLoadResult.diagnostic;
	}

	get backend(): TerminalSessionBackend | null {
		return this.backendValue;
	}

	get pid(): number | undefined {
		return this.backendHandle?.pid;
	}

	get processGroupId(): number | undefined {
		return this.backendHandle?.processGroupId;
	}

	get command(): string {
		return this.options.command ?? defaultCommand();
	}

	get status(): "not_started" | "running" | "exited" {
		return this.exitState.status;
	}

	get exited(): boolean {
		return this.settledExit !== null;
	}

	get isExited(): boolean {
		return this.exited;
	}

	get exitResult(): TerminalSessionExit | null {
		return this.settledExit;
	}

	get rawTail(): Buffer {
		return this.rawOutput.bytes;
	}

	get rawOutputBytes(): number {
		return this.rawOutput.totalBytes;
	}

	get exitState(): TerminalSessionExitState {
		if (this.settledExit !== null) return { status: "exited", exit: this.settledExit };
		return { status: this.backendHandle === null ? "not_started" : "running", exit: null };
	}

	start(): this {
		if (this.settledExit !== null) throw new Error("Cannot restart exited terminal session");
		if (this.backendHandle !== null) throw new Error("Terminal session has already been started");

		if (isBunTerminalEnabled(this.env, this.runtimeVersions)) {
			this.backendValue = "bun";
			this.backendHandle = createBunTerminalSession(
				toNativeOptions(this.options),
				(chunk) => this.emitData(chunk),
				this.bunRuntime,
			);
		} else {
			const nativeFactory = this.createNativeSessionDependency ?? getNativeSessionFactory(this.nativeLoadResult);
			if (nativeFactory && !shouldUsePipeFallback(this.nativeLoadResult, this.env)) {
				this.backendValue = "native";
				this.backendHandle = nativeFactory(toNativeOptions(this.options), (chunk) => this.emitData(chunk));
			} else {
				this.backendValue = "pipe-fallback";
				const fallback = new PipeFallbackSession(toPipeFallbackOptions(this.options));
				this.backendHandle = fallback;
				this.unsubscribeBackendData = fallback.onData((chunk) => this.emitData(chunk));
				fallback.start();
			}
		}

		const backendHandle = this.backendHandle;
		const backendValue = this.backendValue;
		if (backendHandle === null || backendValue === null) {
			throw new Error("Terminal session backend did not initialize");
		}
		preferAsOomVictim(this.pid);

		if (backendValue === "native" && backendHandle.onData) {
			this.unsubscribeBackendData = backendHandle.onData((chunk) => this.emitData(chunk));
		}
		this.exitPromise = this.waitBackendExit(backendHandle, backendValue).then((exit) => this.settleExit(exit));
		return this;
	}

	onData(handler: TerminalSessionDataHandler): () => void {
		this.dataHandlers.add(handler);
		return () => this.dataHandlers.delete(handler);
	}

	onExit(handler: () => void): () => void {
		if (this.settledExit !== null) queueMicrotask(handler);
		else this.exitHandlers.add(handler);
		return () => this.exitHandlers.delete(handler);
	}

	write(data: string | Uint8Array): TerminalSessionOperationResult {
		const handle = this.backendHandle;
		if (this.settledExit !== null) return exitedOperation("write");
		if (handle === null) return notStartedOperation("write");
		return normalizeOperationResult(handle.write(data), "Wrote data to terminal session.");
	}

	resize(cols: number, rows: number): TerminalSessionOperationResult {
		const handle = this.backendHandle;
		if (this.settledExit !== null) return exitedOperation("resize");
		if (handle === null) return notStartedOperation("resize");
		return normalizeOperationResult(handle.resize(cols, rows), `Resized terminal session to ${cols}x${rows}.`);
	}

	kill(signal: TerminalSessionSignal = "SIGTERM"): TerminalSessionOperationResult {
		const handle = this.backendHandle;
		if (this.settledExit !== null) {
			// Settled is not stopped: what the command left in its process group stays reachable (senpi#6201).
			if (handle?.leftoverAlive?.() === true)
				return normalizeOperationResult(handle.kill(signal), `Sent ${signal}.`);
			return {
				ok: true,
				idempotent: true,
				note: "Terminal session has already exited.",
			};
		}
		if (this.lastSignal === signal) {
			return {
				ok: true,
				idempotent: true,
				note: "Terminal session kill was already requested.",
			};
		}
		if (handle === null) return notStartedOperation("kill");

		const previousSignal = this.lastSignal;
		this.lastSignal = signal;
		const result = normalizeOperationResult(handle.kill(signal), `Sent ${signal} to terminal session.`);
		if (!result.ok) this.lastSignal = previousSignal;
		return result;
	}

	stop(): Promise<TerminalSessionOperationResult> {
		return this.killTree();
	}

	/**
	 * kill() plus every descendant of the running command, found by the parent chain rather than the process
	 * group: a child that left the group (`timeout` calls setpgid, `setsid`, daemons) is signalled too (senpi#7863).
	 * The snapshot is taken right before the signals and bounded in time; when it cannot be read the group kill
	 * still goes out and the note says so. Pids from an earlier tree kill are signalled again only while they are
	 * provably the same processes. Windows keeps the backend's own `taskkill /T` tree kill.
	 */
	async killTree(signal: TerminalSessionSignal = "SIGTERM"): Promise<TerminalSessionOperationResult> {
		const pid = this.pid;
		if (process.platform === "win32" || pid === undefined) return this.kill(signal);
		// Only an unsettled root is still unreaped, so only then does its pid still name the command's shell.
		const rootLive = this.settledExit === null;
		const snapshot = rootLive ? await snapshotDescendants(pid) : undefined;
		const result = this.kill(signal);
		if (snapshot !== undefined) signalDescendants(snapshot, signal);
		const earlier = this.signalledDescendants;
		if (snapshot !== undefined) this.signalledDescendants = snapshot;
		if (earlier !== undefined && earlier !== snapshot) await signalSurvivingDescendants(earlier, signal);
		if (rootLive && snapshot === undefined) {
			this.onTreeKillFallback?.({ pid, signal });
			return {
				...result,
				note: `${result.note} Descendant snapshot unavailable; signalled the process group only.`,
			};
		}
		return result;
	}

	/**
	 * Stop the session for real: signal (SIGTERM by default), wait `graceMs` for
	 * the exit, then escalate to SIGKILL and wait `forcedGraceMs`. Resolves with
	 * the settled exit, or `null` when the process outlived both waits (or was
	 * never started).
	 */
	async terminate(options: TerminalSessionTerminateOptions = {}): Promise<TerminalSessionExit | null> {
		if (this.settledExit !== null) {
			await this.stopLeftover(options);
			return this.settledExit;
		}
		if (this.backendHandle === null) return null;

		await this.killTree(options.signal ?? "SIGTERM");
		const graceful = await this.exitWithin(normalizeGraceMs(options.graceMs, DEFAULT_TERMINATE_GRACE_MS));
		if (graceful !== null) {
			await this.stopLeftover(options);
			return graceful;
		}

		await this.killTree(FORCE_SIGNAL);
		return await this.exitWithin(normalizeGraceMs(options.forcedGraceMs, DEFAULT_FORCED_GRACE_MS));
	}

	/**
	 * TERM, grace, KILL for what a settled session left in its process group; a no-op while it runs, once the
	 * group is empty, and on backends that keep no leftover group (native, Bun).
	 */
	async stopLeftover(options: TerminalSessionTerminateOptions = {}): Promise<void> {
		const handle = this.backendHandle;
		if (this.settledExit === null || handle === null) return;
		const graceMs = normalizeGraceMs(options.graceMs, DEFAULT_TERMINATE_GRACE_MS);
		const forcedGraceMs = normalizeGraceMs(options.forcedGraceMs, DEFAULT_FORCED_GRACE_MS);
		await stopLeftoverGroup(handle, options.signal ?? "SIGTERM", graceMs, forcedGraceMs);
	}

	async waitExit(): Promise<TerminalSessionExit> {
		if (this.settledExit !== null) return this.settledExit;
		if (this.exitPromise === null) throw new Error("Cannot wait for terminal session exit before start");
		return await this.exitPromise;
	}

	private async waitBackendExit(
		handle: TerminalSessionHandle,
		backend: TerminalSessionBackend,
	): Promise<TerminalSessionExit> {
		const wait = handle.waitExit ?? handle.wait;
		if (!wait) throw new Error("Terminal session backend does not expose waitExit or wait");
		const exit = await wait.call(handle);
		return normalizeTerminalExit(exit, backend, this.lastSignal !== null);
	}

	private exitWithin(graceMs: number): Promise<TerminalSessionExit | null> {
		return this.settledExit !== null
			? Promise.resolve(this.settledExit)
			: settledExitWithin(this.exitPromise, graceMs);
	}

	private settleExit(exit: TerminalSessionExit): TerminalSessionExit {
		if (this.settledExit !== null) return this.settledExit;
		this.settledExit = exit;
		this.unsubscribeBackendData?.();
		this.unsubscribeBackendData = null;
		for (const handler of this.exitHandlers) handler();
		this.exitHandlers.clear();
		return exit;
	}

	private emitData(chunk: Buffer | Uint8Array | string): void {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		this.rawOutput.append(buffer);
		for (const handler of this.dataHandlers) handler(buffer);
	}
}

export function createTerminalSession(
	options: TerminalSessionOptions = {},
	dependencies: TerminalSessionDependencies = {},
): TerminalSession {
	return new TerminalSession(options, dependencies).start();
}
