/**
 * The conditional idle handover, as the RUNNING host performs it.
 *
 * `senpi host handoff --when idle` names the generation it means (`ifInstanceId`, `ifGeneration`),
 * the runtime it wants serving (`targetRuntimeBuildId`) and one `operationId`. The host owns the
 * operation from then on, because only it can see its own turns and only it outlives the CLI call:
 *
 *   1. it checks, synchronously and before anything else, that it IS the named generation, and
 *      refuses `stale_generation` otherwise;
 *   2. it starts the successor at once (`handover_switching`) through the ordinary generation
 *      handoff, whatever its sessions are doing: the successor is proven on the public socket first,
 *      so every new connection, and with it every new session, lands on the successor from then on
 *      (omo#10091; the wait for an idle point this replaced froze all new work behind one long turn).
 *      No input is refused for it: a session this generation still runs keeps its prompts, steering,
 *      follow-ups and queued input until it settles. A successor that does not come up leaves this
 *      generation serving (`handover_blocked { reason }`);
 *   3. once the successor serves (`handover_completed`) this generation drains: each session parks
 *      as its turn settles, for its client (or, retained, for the successor) to reopen by path, and
 *      the host exits after its last one. A running turn or machine terminal is never ended for the
 *      handover; past the limit this host only stops taking new turns (`host-handover-drain-limit.ts`).
 *
 * A repeated `operationId` with the same terms answers with the operation that already exists,
 * whatever its state, so a caller that lost a reply can ask again without starting a second one; the
 * same id with other terms is refused (`operation_conflict`). Another id for the same target joins
 * the operation and is answered with ITS id; another target is refused (`handover_in_progress`)
 * unless the operation is blocked.
 */
import { type EngineBuildIdentity, olderEngineDetail } from "../../core/engine-build-identity.ts";
import type { HandoverLimitDecision } from "./host-handover-limit-rule.ts";
import { installGoneReplaces } from "./host-install-rule.ts";
import {
	HandoverDrainLimit,
	type HandoverDrainLimitOptions,
	IDLE_HANDOVER_WAIT_LIMIT_MS,
} from "./host-handover-drain-limit.ts";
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
	/** Once completed: how long this host takes new turns before they go to the successor alone. */
	readonly drainLimitMs?: number;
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
	readonly perform: (request: IdleHandoverRequest) => Promise<HandoverOutcome>;
	/**
	 * Called in the step that starts the switch, before anything is awaited, so work the drain does not park (machine
	 * ops, senpi#6752) cannot start on a host that is ending; `releaseNewWork` reopens it when the handover is blocked
	 * and this host keeps serving.
	 */
	readonly holdNewWork?: () => void;
	readonly releaseNewWork?: () => void;
	/** How long a handed-over host takes new turns; `IDLE_HANDOVER_WAIT_LIMIT_MS` when absent. */
	readonly waitLimitMs?: number;
	readonly liveWork?: HandoverDrainLimitOptions["liveWork"];
	readonly onDrainLimit?: HandoverDrainLimitOptions["onLimit"];
	readonly onStuck?: HandoverDrainLimitOptions["onStuck"];
	readonly log?: (line: string) => void;
}

interface Operation {
	readonly request: IdleHandoverRequest;
	view: HandoverView;
}

export class HostIdleHandover {
	private readonly options: HostIdleHandoverOptions;
	private operation: Operation | undefined;
	private readonly drain: HandoverDrainLimit;
	/** Set by `dispose`: a switch that settles after the host began shutting down arms and releases nothing. */
	private disposed = false;

	constructor(options: HostIdleHandoverOptions) {
		this.options = options;
		this.drain = new HandoverDrainLimit({
			limitMs: options.waitLimitMs ?? IDLE_HANDOVER_WAIT_LIMIT_MS,
			...(options.liveWork && { liveWork: options.liveWork }),
			...(options.onDrainLimit && { onLimit: options.onDrainLimit }),
			...(options.onStuck && { onStuck: options.onStuck }),
			...(options.log && { log: options.log }),
		});
	}

	/** Whether the handed-over host has passed its drain limit. */
	isLimitClosed(): boolean {
		return this.drain.isClosed();
	}

	/** Handover-limit decision for a command: always `"admit"` before the limit, exhaustive table past it. */
	limitDecision(command: unknown): HandoverLimitDecision {
		return this.drain.decision(command);
	}

	/** The operation this host holds, for `get_protocol_info` and therefore `host status`. */
	view(): HandoverView | undefined {
		return this.operation?.view;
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
		const operation: Operation = {
			request,
			view: {
				operationId: request.operationId,
				state: "handover_switching",
				targetRuntimeBuildId: request.targetRuntimeBuildId,
			},
		};
		this.operation = operation;
		this.options.holdNewWork?.();
		this.options.log?.(`handover ${request.operationId} switching: starting the successor while this host serves`);
		const outcome = await this.options
			.perform(request)
			.catch(
				(cause: unknown): HandoverOutcome => ({ ok: false, reason: `successor_unavailable: ${String(cause)}` }),
			);
		operation.view = outcome.ok
			? {
					...operation.view,
					state: "handover_completed",
					successor: outcome.successor,
					drainLimitMs: this.options.waitLimitMs ?? IDLE_HANDOVER_WAIT_LIMIT_MS,
				}
			: { ...operation.view, state: "handover_blocked", reason: outcome.reason };
		if (this.disposed) return answer(operation);
		this.options.log?.(`handover ${request.operationId} ${operation.view.state}`);
		if (outcome.ok) this.drain.start(request.operationId);
		else this.options.releaseNewWork?.();
		return answer(operation);
	}

	dispose(): void {
		this.disposed = true;
		this.drain.dispose();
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

function answer(operation: Operation): HandoverAnswer {
	return { kind: "operation", view: operation.view };
}
