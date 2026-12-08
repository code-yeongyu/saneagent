import type { SessionRegistry, SessionRegistryCapacityError, TerminalSession } from "@earendil-works/pi-pty";
import { processBootAtMs } from "./process-identity.ts";
import { loadedPty, loadPty } from "./pty.lazy.ts";
import type { TerminalRuntimeOptions, TerminalRuntimeSession } from "./runtime-session.ts";
import { DEFAULT_MAX_SESSIONS } from "./shared.ts";

export type { SessionRegistryCapacityError };

export interface TerminalManagerOptions {
	readonly maxSessions?: number;
	readonly scrollback?: number;
	/** Scopes this manager's session ids (`bash_<scope>_N`); a tool child's manager sets it so its ids never match the host's. */
	readonly idScope?: string;
	/** Reads the boot instant each spawned session is stamped with; defaults to {@link processBootAtMs}. */
	readonly readBootAtMs?: () => Promise<number>;
}

export interface CreatedTerminalSession {
	readonly id: string;
	readonly runtime: TerminalRuntimeSession;
}

/**
 * Owns the live terminal sessions for one agent session. Delegates id allocation,
 * capacity caps, LRU-exited pruning, and tree-kill teardown to the pi-pty
 * {@link SessionRegistry}, while keeping the richer {@link TerminalRuntimeSession}
 * wrappers (screen model + output buffer) in lock-step.
 */
export class TerminalManager {
	private registry: SessionRegistry<TerminalSession> | undefined;
	private readonly runtimes = new Map<string, TerminalRuntimeSession>();
	/** Stable "mon_" identities bound to runtime session ids; survives PTY exit, then drops on session prune or teardown. */
	private readonly monitorIds = new Map<string, string>();
	private readonly scrollback?: number;
	private readonly idScope?: string;
	private readonly maxSessions: number;
	private readonly readBootAtMs: () => Promise<number>;
	private readonly exited = new Set<string>();
	private reservations = 0;
	/** Spawns in flight: a teardown joins them, so one that registers during it is stopped with the rest. */
	private readonly creations = new Set<Promise<CreatedTerminalSession>>();
	/** Teardowns in progress: no spawn starts while one runs. */
	private closing = 0;
	/** Set by {@link close}: no spawn starts on this manager again. */
	private closed = false;

	constructor(options: TerminalManagerOptions = {}) {
		this.maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
		this.scrollback = options.scrollback;
		this.readBootAtMs = options.readBootAtMs ?? (() => processBootAtMs());
		if (options.idScope !== undefined) this.idScope = options.idScope;
	}

	get size(): number {
		return this.runtimes.size;
	}

	get activeSize(): number {
		this.reconcileRuntimes();
		return this.runtimes.size - this.exited.size + this.reservations;
	}

	reserve(): (() => void) | null {
		this.reconcileRuntimes();
		if (this.runtimes.size - this.exited.size + this.reservations >= this.maxSessions) return null;
		this.reservations += 1;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.reservations -= 1;
		};
	}

	/** Spawn a new terminal session and register it under an allocated `bash_N` id. */
	async create(command: string, options: TerminalRuntimeOptions): Promise<CreatedTerminalSession> {
		this.refuseWhileClosing();
		const creation = this.spawn(command, options);
		this.creations.add(creation);
		try {
			return await creation;
		} finally {
			this.creations.delete(creation);
		}
	}

	private async spawn(command: string, options: TerminalRuntimeOptions): Promise<CreatedTerminalSession> {
		const bootAtMs = await this.readBootAtMs();
		const pty = await loadPty();
		this.refuseWhileClosing();
		const release = this.reserve();
		if (!release) throw new pty.SessionRegistryCapacityError(this.maxSessions);
		this.registry ??= new pty.SessionRegistry<TerminalSession>({
			maxSessions: this.maxSessions,
			...(this.idScope === undefined ? {} : { idScope: this.idScope }),
		});
		const registry = this.registry;
		const runtimeOptions: TerminalRuntimeOptions = { ...options, scrollback: this.scrollback };
		const { TerminalRuntimeSession } = await import("./runtime-session.ts");
		if (this.closed || this.closing > 0) {
			release();
			this.refuseWhileClosing();
		}
		const runtime = new TerminalRuntimeSession(command, runtimeOptions, bootAtMs);
		let entry: { id: string };
		try {
			entry = await registry.create({ command, session: runtime.session });
		} catch (error) {
			release();
			runtime.dispose();
			runtime.session.kill();
			throw error;
		}
		this.runtimes.set(entry.id, runtime);
		runtime.session.onExit(() => {
			this.exited.add(entry.id);
		});
		release();
		this.reconcileRuntimes();
		return { id: entry.id, runtime };
	}

	/** Look up a live-or-exited session, refreshing its LRU timestamp. */
	get(id: string): TerminalRuntimeSession | null {
		const registry = this.registry;
		if (!registry) return null;
		const entry = registry.get(id);
		if (!entry) return null;
		return this.runtimes.get(id) ?? null;
	}

	/** Bind a stable "mon_" id to its runtime session id; a later restore re-binds the same id. */
	bindMonitorId(monitorId: string, sessionId: string): void {
		this.monitorIds.set(monitorId, sessionId);
	}

	/**
	 * Resolve a "mon_" monitor id to its current runtime "bash_N" (or "watch_N"), passing a
	 * runtime id through unchanged; undefined when neither resolves. Bindings intentionally
	 * outlive PTY exit for a final output read, then drop when the session is pruned or torn down.
	 */
	monitorIdOf(runtimeId: string): string | undefined {
		for (const [monitorId, sessionId] of this.monitorIds) if (sessionId === runtimeId) return monitorId;
		return undefined;
	}

	resolveId(idOrMonitorId: string): string | undefined {
		if (idOrMonitorId.startsWith("mon_")) return this.monitorIds.get(idOrMonitorId);
		const registry = this.registry;
		if (!registry) return undefined;
		return registry.get(idOrMonitorId) ? idOrMonitorId : undefined;
	}

	list(): { id: string; runtime: TerminalRuntimeSession }[] {
		const registry = this.registry;
		if (!registry) return [];
		const result: { id: string; runtime: TerminalRuntimeSession }[] = [];
		for (const entry of registry.list()) {
			const runtime = this.runtimes.get(entry.id);
			if (runtime) result.push({ id: entry.id, runtime });
		}
		return result;
	}

	/** Tree-kill one session; the exited entry is kept for a final output read until swept. */
	async stop(id: string): Promise<boolean> {
		const registry = this.registry;
		if (!registry) return false;
		const stopped = await registry.stop(id);
		this.reconcileRuntimes();
		return stopped;
	}

	/**
	 * Tree-kill every session and dispose all runtime wrappers. Spawns already in flight are joined first: one still
	 * starting is refused, and one that registers is torn down with the rest, so none outlives the teardown.
	 */
	async teardown(): Promise<void> {
		this.closing += 1;
		try {
			await Promise.allSettled([...this.creations]);
			const registry = this.registry;
			if (registry) await registry.teardown();
			this.registry = undefined;
			for (const runtime of this.runtimes.values()) runtime.dispose();
			this.runtimes.clear();
			this.exited.clear();
			this.monitorIds.clear();
		} finally {
			this.closing -= 1;
		}
	}

	/** Tear down for good: the owner is gone, so no session starts on this manager again. */
	async close(): Promise<void> {
		this.closed = true;
		await this.teardown();
	}

	private refuseWhileClosing(): void {
		if (this.closed || this.closing > 0)
			throw new Error("The terminal sessions here are being stopped, so no new session was started.");
	}

	/** Dispose runtime wrappers whose registry entry was pruned (capacity/LRU eviction). */
	private reconcileRuntimes(): void {
		const registry = this.registry;
		if (!registry) return;
		const liveIds = new Set(registry.list().map((entry) => entry.id));
		for (const [id, runtime] of this.runtimes) {
			if (liveIds.has(id)) continue;
			runtime.dispose();
			this.runtimes.delete(id);
			this.exited.delete(id);
			for (const [monitorId, sessionId] of this.monitorIds) {
				if (sessionId === id) this.monitorIds.delete(monitorId);
			}
		}
	}
}

export function isCapacityError(error: unknown): error is SessionRegistryCapacityError {
	const pty = loadedPty();
	if (pty) return error instanceof pty.SessionRegistryCapacityError;
	return error instanceof Error && error.name === "SessionRegistryCapacityError";
}
