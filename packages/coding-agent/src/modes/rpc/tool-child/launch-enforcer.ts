/**
 * Server-side execution barrier (senpi#3566, plan todo 4). For every `launch` the server records the containment handle
 * durably, then acknowledges. The child must then deliver `launch_proof` with `ackTick < invokeTick` from its shared
 * clock within `proofMs` of the ack. A missing proof, a null `ackTick` or an unordered pair is a
 * `tool_child_barrier_violation`. `launch_done` has no deadline: a correctly gated command may run as long as it likes.
 */
import { proofIsOrdered } from "./barrier-clock.ts";
import type { DescendantEntry, DescendantsLedger, LaunchLog } from "./descendants.ts";
import type { ToolChildMessageOf } from "./protocol.ts";

const LAUNCH_PROOF_MS = 5_000;

export interface BarrierViolation {
	readonly launchId: string;
	readonly jobId: string | undefined;
	readonly reason:
		| "proof_missing"
		| "proof_unacked"
		| "proof_unordered"
		| "proof_unknown_launch"
		| "ledger_unwritable"
		| "breakaway_contradicts_containment"
		| "membership_unproven";
	/** `tool_child_containment_violation` when the started command is not where its launch said it would be. */
	readonly code: "tool_child_barrier_violation" | "tool_child_containment_violation";
}

export interface LaunchEnforcerOptions {
	readonly generation: number;
	readonly ledger: DescendantsLedger;
	readonly log: LaunchLog;
	readonly sendAck: (launchId: string) => void;
	readonly onViolation: (violation: BarrierViolation) => void;
	readonly leaderStart: (pid: number) => Promise<string | undefined>;
	/** Test-only gate: resolves when the test releases this launch's ack (`HOLD_LAUNCH_ACK`). */
	readonly holdAck?: (launchId: string) => Promise<void>;
	readonly setTimer?: (fn: () => void, ms: number) => () => void;
	readonly proofMs?: number;
	/**
	 * Windows: assigns a recorded process to the generation's job. The job lets processes its members start leave
	 * silently (senpi#4230), so a recorded command is a member only once it is assigned here. `exited` for a confirmed
	 * exit only; throws when a process that may still run cannot be assigned.
	 */
	readonly adoptMember?: (pid: number) => "assigned" | "exited";
}

interface Inflight {
	readonly jobId: string;
	readonly containment: DescendantEntry["containment"];
	acked: boolean;
	cancelTimer: (() => void) | undefined;
	proven: boolean;
}

export class LaunchEnforcer {
	readonly #options: LaunchEnforcerOptions;
	readonly #inflight = new Map<string, Inflight>();
	readonly #recordings = new Set<Promise<void>>();
	#violated = false;

	constructor(options: LaunchEnforcerOptions) {
		this.#options = options;
	}

	async onLaunch(frame: ToolChildMessageOf<"launch">): Promise<void> {
		const inflight: Inflight = {
			jobId: frame.jobId,
			containment: frame.containment,
			acked: false,
			cancelTimer: undefined,
			proven: false,
		};
		this.#inflight.set(frame.launchId, inflight);
		const recording = this.#record(frame);
		this.#recordings.add(recording);
		try {
			await recording;
		} catch {
			// No ledger entry means no containment record: the launch is never acked, and the child cannot be trusted
			// to stay inside the barrier, so it ends like any other violation (never an unhandled rejection).
			this.#violate(frame.launchId, "ledger_unwritable");
			return;
		} finally {
			this.#recordings.delete(recording);
		}
		// A launch that names its process before it runs (a held PTY shim) joins the job before the ack releases it; one
		// that cannot join is never released.
		if (frame.pid !== undefined && frame.containment !== "breakaway" && !this.#adopt(frame.launchId, frame.pid))
			return;
		await this.#options.holdAck?.(frame.launchId);
		if (this.#violated || inflight.proven) return;
		inflight.acked = true;
		this.#options.sendAck(frame.launchId);
		// Armed before any await: the proof can arrive while the ack is being logged, and a timer armed after that would
		// still fire (proof_missing) for a launch already proven.
		if (!inflight.proven) {
			const setTimer = this.#options.setTimer ?? defaultTimer;
			inflight.cancelTimer = setTimer(
				() => this.#violate(frame.launchId, "proof_missing"),
				this.#options.proofMs ?? LAUNCH_PROOF_MS,
			);
		}
		await this.#options.log.record({ type: "launch_ack", launchId: frame.launchId });
	}

	/**
	 * Resolves once every launch received so far is in the ledger. Teardown reads the ledger after this: a launch whose
	 * entry was still being written when the child was killed (a violation kills at once) is swept like any other.
	 */
	async recorded(): Promise<void> {
		await Promise.allSettled([...this.#recordings]);
	}

	async #record(frame: ToolChildMessageOf<"launch">): Promise<void> {
		const leaderStart =
			frame.pgid === undefined ? undefined : await this.#options.leaderStart(frame.pgid).catch(() => undefined);
		const entry: DescendantEntry = {
			launchId: frame.launchId,
			generation: this.#options.generation,
			origin: frame.origin,
			api: frame.api,
			containment: frame.containment,
			lifetime: frame.lifetime,
			...(frame.pid === undefined ? {} : { pid: frame.pid }),
			...(frame.pgid === undefined ? {} : { pgid: frame.pgid }),
			...(leaderStart === undefined ? {} : { leaderStart }),
			atMs: Date.now(),
		};
		// The ledger is the containment record and gates the ack; the diagnostic log is written beside it, off that path.
		void this.#options.log.record({ ...frame });
		await this.#options.ledger.append(entry);
	}

	onProof(frame: ToolChildMessageOf<"launch_proof">): void {
		void this.#options.log.record({ ...frame });
		const inflight = this.#inflight.get(frame.launchId);
		if (inflight === undefined) {
			this.#violate(frame.launchId, "proof_unknown_launch");
			return;
		}
		inflight.proven = true;
		inflight.cancelTimer?.();
		if (frame.ackTick === null || !inflight.acked) this.#violate(frame.launchId, "proof_unacked");
		else if (!proofIsOrdered({ ackTick: frame.ackTick, invokeTick: frame.invokeTick }))
			this.#violate(frame.launchId, "proof_unordered");
	}

	/**
	 * Windows: a started command is assigned to the job unless it broke away; nothing it starts itself is (senpi#4230).
	 * A `breakaway` that contradicts the ledgered containment means the command is not where the server recorded it, so
	 * the generation is ended as a containment violation.
	 */
	onCommandStarted(frame: ToolChildMessageOf<"command_started">): void {
		void this.#options.log.record({ ...frame });
		const inflight = this.#inflight.get(frame.launchId);
		if (inflight === undefined) return;
		if (frame.breakaway !== (inflight.containment === "breakaway")) {
			this.#violate(frame.launchId, "breakaway_contradicts_containment", "tool_child_containment_violation");
			return;
		}
		if (frame.breakaway) {
			void this.#options.log.record({
				type: "job_membership",
				launchId: frame.launchId,
				pid: frame.pid,
				member: false,
				evidence: "breakaway",
			});
			return;
		}
		this.#adopt(frame.launchId, frame.pid);
	}

	/**
	 * Assigns the process and records the outcome. A command that already exited is recorded and tolerated (a short one
	 * routinely ends before its `command_started` arrives); any other failure leaves a process that may still run outside
	 * the job, so the generation ends as a containment violation. Returns whether the launch may proceed.
	 */
	#adopt(launchId: string, pid: number): boolean {
		const adopt = this.#options.adoptMember;
		if (adopt === undefined) return true;
		const record = { type: "job_membership", launchId, pid, evidence: "assigned" } as const;
		let outcome: "assigned" | "exited";
		try {
			outcome = adopt(pid);
		} catch (error) {
			void this.#options.log.record({
				...record,
				member: false,
				error: error instanceof Error ? error.message : String(error),
			});
			this.#violate(launchId, "membership_unproven", "tool_child_containment_violation");
			return false;
		}
		void this.#options.log.record(
			outcome === "assigned" ? { ...record, member: true } : { ...record, member: false, exited: true },
		);
		return true;
	}

	onDone(frame: ToolChildMessageOf<"launch_done">): void {
		void this.#options.log.record({ ...frame });
	}

	dispose(): void {
		for (const inflight of this.#inflight.values()) inflight.cancelTimer?.();
		this.#inflight.clear();
	}

	#violate(
		launchId: string,
		reason: BarrierViolation["reason"],
		code: BarrierViolation["code"] = "tool_child_barrier_violation",
	): void {
		const jobId = this.#inflight.get(launchId)?.jobId;
		void this.#options.log.record({ type: "violation", code, launchId, reason });
		if (this.#violated) return;
		this.#violated = true;
		this.dispose();
		this.#options.onViolation({ launchId, jobId, reason, code });
	}
}

function defaultTimer(fn: () => void, ms: number): () => void {
	const timer = setTimeout(fn, ms);
	timer.unref?.();
	return () => clearTimeout(timer);
}
