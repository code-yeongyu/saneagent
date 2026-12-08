/**
 * The conditional idle handover, as the RUNNING host performs it.
 *
 * `senpi host handoff --when idle` names the generation it means (`ifInstanceId`, `ifGeneration`),
 * the runtime it wants serving (`targetRuntimeBuildId`) and one `operationId`. The host owns the
 * operation from then on, because only it can see its own turns and only it outlives the CLI call:
 *
 *   1. it checks, synchronously and before anything else, that it IS the named generation, and
 *      refuses `stale_generation` otherwise;
 *   2. it stops admitting new input (`admits`): prompts, steering, follow-ups, user bash,
 *      compaction, edits and wake deliveries are answered with a `handover_pending` error, while
 *      every turn already running keeps running and keeps its control traffic;
 *   3. it waits for its next safe idle point - no open session busy, no request in flight. An idle
 *      session that is merely retained is not work. A long turn delays the handover, it is never
 *      aborted for it; but the wait is bounded (`IDLE_HANDOVER_WAIT_LIMIT_MS`, senpi#7427): a host
 *      that is not idle by then abandons the operation as `handover_blocked { reason:
 *      "idle_wait_expired" }` and admits input again, so work that never stops cannot keep the host
 *      refusing everything;
 *   4. it starts the successor through the ordinary generation handoff (successor proven on the
 *      public socket, then this generation drains and parks its idle sessions for the successor to
 *      reopen by path). A successor that does not come up leaves this generation serving and admits
 *      input again (`handover_blocked { reason }`).
 *
 * A repeated `operationId` with the same terms answers with the operation that already exists,
 * whatever its state, so a caller that lost a reply can ask again without starting a second one; the
 * same id with other terms is refused (`operation_conflict`). Another id for the same target joins
 * the pending operation and is answered with ITS id; another target is refused
 * (`handover_in_progress`) until the pending operation ends.
 */
import { type EngineBuildIdentity, olderEngineDetail } from "../../core/engine-build-identity.ts";
import { installGoneReplaces } from "./host-install-rule.ts";
import { rpcMethodEffect } from "./method-effects.ts";
import type { HostLifecyclePolicyInput } from "./host-lifecycle.ts";

/**
 * Set on a successor launched by an idle handover: the runtime it must report. A successor that
 * computes another id exits before it listens, so the socket never moves to the wrong runtime.
 */
export const EXPECTED_RUNTIME_BUILD_ID_ENV = "SENPI_RPC_HOST_EXPECTED_RUNTIME_BUILD_ID";

export type HandoverState = "handover_pending" | "handover_switching" | "handover_completed" | "handover_blocked";

export interface HandoverLaunch {
	readonly command: string;
	readonly args: readonly string[];
	/** The requester's supervisor reports its startup phases, so the successor runs the bounded phase policy. */
	readonly reportsStartup?: boolean;
}

export interface IdleHandoverRequest {
	/** Successor deployment policy only; never enrollment authority. */
	readonly mcpPresenterEnforcement?: boolean;
	readonly operationId: string;
	readonly ifInstanceId: string;
	readonly ifGeneration: number;
	readonly targetRuntimeBuildId: string;
	/** How the CLI that asked re-enters its own runtime as a supervisor: the successor runs THAT runtime. */
	readonly launch: HandoverLaunch;
	readonly hostArgs: readonly string[];
	/** The complete, already allowlisted daemon environment of the CLI that asked. */
	readonly env: Readonly<Record<string, string>>;
	readonly policy?: HostLifecyclePolicyInput;
	/** The agent dir of the CLI that asked; absent from CLIs before #3560. Another dir than the host's is refused. */
	readonly agentDir?: string;
	/**
	 * The engine of the CLI that asked, which is the engine the successor runs. Absent from CLIs before senpi#7018:
	 * such a CLI predates the downgrade guard, so its engine is older than any host that enforces it.
	 */
	readonly targetEngine?: EngineBuildIdentity;
	/** The requester's explicit consent to hand this host down to an older engine. */
	readonly allowDowngrade?: boolean;
}

export interface HandoverSuccessor {
	readonly pid: number;
	readonly instanceId: string;
	readonly generation: number;
	readonly runtimeBuildId: string | null;
}

export interface HandoverView {
	readonly operationId: string;
	readonly state: HandoverState;
	readonly targetRuntimeBuildId: string;
	readonly reason?: string;
	readonly successor?: HandoverSuccessor;
	/** While pending: when the wait limit abandons the operation and this host admits new work again (epoch ms). */
	readonly admitsAgainAt?: number;
}

export type HandoverAnswer =
	| { readonly kind: "operation"; readonly view: HandoverView }
	| { readonly kind: "refused"; readonly reason: string; readonly detail?: string };

export type HandoverOutcome =
	| { readonly ok: true; readonly successor: HandoverSuccessor }
	| { readonly ok: false; readonly reason: string };

export interface HostIdentityView {
	readonly instanceId: string;
	readonly generation: number;
	readonly runtimeBuildId: string | undefined;
	/** This host's own engine; a request for an older one is refused `older_engine` (senpi#7018). */
	readonly engine?: EngineBuildIdentity;
	/** Whether the runtime this host runs is still on disk; a request for its own build replaces it only when not (senpi#7086). */
	readonly installPresent?: boolean;
}

export interface HostIdleHandoverOptions {
	readonly identity: () => HostIdentityView;
	readonly isIdle: () => boolean;
	readonly perform: (request: IdleHandoverRequest) => Promise<HandoverOutcome>;
	/**
	 * Called in the same synchronous step as the idle check that starts the switch, before anything is awaited, so work
	 * the idle check does not see (machine ops, senpi#6752) cannot start between that check and the end of this host;
	 * `releaseNewWork` reopens it when the handover is blocked and this host keeps serving.
	 */
	readonly holdNewWork?: () => void;
	readonly releaseNewWork?: () => void;
	/** How often a pending operation re-checks for idle between request settlements. */
	readonly pollMs?: number;
	/** How long a pending operation waits for idle before it is abandoned; `IDLE_HANDOVER_WAIT_LIMIT_MS` when absent. */
	readonly waitLimitMs?: number;
	readonly log?: (line: string) => void;
}

const DEFAULT_POLL_MS = 200;
/** senpi#7427: a pending handover that has not found an idle point by then is abandoned and admits work again. */
export const IDLE_HANDOVER_WAIT_LIMIT_MS = 10 * 60_000;

interface Operation {
	readonly request: IdleHandoverRequest;
	view: HandoverView;
}

export class HostIdleHandover {
	private readonly options: HostIdleHandoverOptions;
	private operation: Operation | undefined;
	private timer: ReturnType<typeof setInterval> | undefined;
	private deadline: ReturnType<typeof setTimeout> | undefined;

	constructor(options: HostIdleHandoverOptions) {
		this.options = options;
	}

	/** The operation this host holds, for `get_protocol_info` and therefore `host status`. */
	view(): HandoverView | undefined {
		return this.operation?.view;
	}

	/** False while a handover holds new work back; a blocked one admits again. */
	admits(commandType: string): boolean {
		const state = this.operation?.view.state;
		return state === undefined || state === "handover_blocked" || rpcMethodEffect(commandType) !== "new_work";
	}

	async begin(request: IdleHandoverRequest): Promise<HandoverAnswer> {
		const current = this.operation;
		if (current !== undefined && current.view.operationId === request.operationId) {
			return sameTerms(current.request, request)
				? answer(current)
				: { kind: "refused", reason: "operation_conflict", detail: "this operation id names other terms" };
		}
		if (current !== undefined && current.view.state !== "handover_blocked") {
			return current.request.targetRuntimeBuildId === request.targetRuntimeBuildId &&
				Boolean(current.request.mcpPresenterEnforcement) === Boolean(request.mcpPresenterEnforcement)
				? answer(current)
				: { kind: "refused", reason: "handover_in_progress", detail: current.view.operationId };
		}
		const self = this.options.identity();
		if (self.instanceId !== request.ifInstanceId || self.generation !== request.ifGeneration) {
			return {
				kind: "refused",
				reason: "stale_generation",
				detail: `this host is ${self.instanceId} generation ${self.generation}`,
			};
		}
		if (self.runtimeBuildId === request.targetRuntimeBuildId && !installGoneReplaces(self.installPresent)) {
			return { kind: "refused", reason: "already_current", detail: self.runtimeBuildId };
		}
		const downgrade = downgradeDetail(request, self.engine);
		if (downgrade !== undefined) return { kind: "refused", reason: "older_engine", detail: downgrade };
		const limit = this.options.waitLimitMs ?? IDLE_HANDOVER_WAIT_LIMIT_MS;
		const operation: Operation = {
			request,
			view: {
				operationId: request.operationId,
				state: "handover_pending",
				targetRuntimeBuildId: request.targetRuntimeBuildId,
				admitsAgainAt: Date.now() + limit,
			},
		};
		this.operation = operation;
		this.options.log?.(`handover ${request.operationId} pending: no new work is admitted`);
		if (this.idleNow()) {
			await this.switchOver(operation);
			return answer(operation);
		}
		this.timer = setInterval(() => this.observe(), this.options.pollMs ?? DEFAULT_POLL_MS);
		this.timer.unref?.();
		this.deadline = setTimeout(() => this.abandon(operation, limit), limit);
		this.deadline.unref?.();
		return answer(operation);
	}

	/** Re-checks a pending operation; the host calls it whenever a request settles. */
	observe(): void {
		const operation = this.operation;
		if (operation?.view.state === "handover_pending" && this.idleNow()) void this.switchOver(operation);
	}

	dispose(): void {
		this.stopTimer();
	}

	private idleNow(): boolean {
		try {
			return this.options.isIdle();
		} catch (cause) {
			this.options.log?.(`handover idle check failed, waiting: ${String(cause)}`);
			return false;
		}
	}

	private async switchOver(operation: Operation): Promise<void> {
		if (operation.view.state !== "handover_pending") return;
		this.stopTimer();
		operation.view = { ...settledView(operation.view), state: "handover_switching" };
		this.options.holdNewWork?.();
		const outcome = await this.options
			.perform(operation.request)
			.catch(
				(cause: unknown): HandoverOutcome => ({ ok: false, reason: `successor_unavailable: ${String(cause)}` }),
			);
		operation.view = outcome.ok
			? { ...operation.view, state: "handover_completed", successor: outcome.successor }
			: { ...operation.view, state: "handover_blocked", reason: outcome.reason };
		if (!outcome.ok) this.options.releaseNewWork?.();
		this.options.log?.(`handover ${operation.view.operationId} ${operation.view.state}`);
	}

	/** Nothing was handed over and nothing was held by the switch, so the host only admits work again. */
	private abandon(operation: Operation, limitMs: number): void {
		if (operation.view.state !== "handover_pending") return;
		this.stopTimer();
		operation.view = {
			...settledView(operation.view),
			state: "handover_blocked",
			reason: `idle_wait_expired: the host found no idle point within ${limitMs} ms; it keeps serving and admits new work`,
		};
		this.options.log?.(`handover ${operation.view.operationId} ${operation.view.state}: idle_wait_expired`);
	}

	private stopTimer(): void {
		if (this.timer !== undefined) clearInterval(this.timer);
		if (this.deadline !== undefined) clearTimeout(this.deadline);
		this.timer = undefined;
		this.deadline = undefined;
	}
}

function sameTerms(a: IdleHandoverRequest, b: IdleHandoverRequest): boolean {
	return (
		a.targetRuntimeBuildId === b.targetRuntimeBuildId &&
		Boolean(a.mcpPresenterEnforcement) === Boolean(b.mcpPresenterEnforcement) &&
		a.ifInstanceId === b.ifInstanceId &&
		a.ifGeneration === b.ifGeneration
	);
}

function downgradeDetail(request: IdleHandoverRequest, engine: EngineBuildIdentity | undefined): string | undefined {
	if (request.allowDowngrade === true || engine === undefined) return undefined;
	if (request.targetEngine === undefined) {
		return `the requesting CLI did not state its engine, so it predates the downgrade guard and is older than this host's ${engine.text}`;
	}
	return olderEngineDetail(request.targetEngine, engine);
}

/** The view once the pending wait is over: its admission deadline no longer applies. */
function settledView(view: HandoverView): HandoverView {
	return {
		operationId: view.operationId,
		state: view.state,
		targetRuntimeBuildId: view.targetRuntimeBuildId,
		...(view.reason !== undefined && { reason: view.reason }),
		...(view.successor !== undefined && { successor: view.successor }),
	};
}

function answer(operation: Operation): HandoverAnswer {
	return { kind: "operation", view: operation.view };
}
