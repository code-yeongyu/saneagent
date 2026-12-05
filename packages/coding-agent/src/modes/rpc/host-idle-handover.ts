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
 *      the host exits after its last one. A turn is never aborted for the handover before
 *      `IDLE_HANDOVER_WAIT_LIMIT_MS` (or `SENPI_RPC_IDLE_HANDOVER_LIMIT_MS`): a host still holding
 *      work then is ended through its ordinary shutdown (`onDrainLimit`), so a turn that never stops
 *      cannot keep two generations alive forever (senpi#7427).
 *
 * A repeated `operationId` with the same terms answers with the operation that already exists,
 * whatever its state, so a caller that lost a reply can ask again without starting a second one; the
 * same id with other terms is refused (`operation_conflict`). Another id for the same target joins
 * the operation and is answered with ITS id; another target is refused (`handover_in_progress`)
 * unless the operation is blocked.
 */
import { type EngineBuildIdentity, olderEngineDetail } from "../../core/engine-build-identity.ts";
import { installGoneReplaces } from "./host-install-rule.ts";
import type { HostLifecyclePolicyInput } from "./host-lifecycle.ts";
import { parseIdleExitMs } from "./host-lifecycle-policy.ts";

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
	/** How long a drained host may keep running work after its successor took over; `IDLE_HANDOVER_WAIT_LIMIT_MS` when absent. */
	readonly waitLimitMs?: number;
	/** Ends this host once that limit passed and it still runs: its ordinary shutdown. */
	readonly onDrainLimit?: () => void;
	readonly log?: (line: string) => void;
}

/** senpi#7427, omo#10091: how long a handed-over host may keep running work before it is ended. */
export const IDLE_HANDOVER_WAIT_LIMIT_MS = 10 * 60_000;
export const IDLE_HANDOVER_LIMIT_MS_ENV = "SENPI_RPC_IDLE_HANDOVER_LIMIT_MS";

/** The handover limit in effect: the operator's `SENPI_RPC_IDLE_HANDOVER_LIMIT_MS`, else the default. */
export function idleHandoverLimitMs(env: Readonly<Record<string, string | undefined>>): number {
	return parseIdleExitMs(env[IDLE_HANDOVER_LIMIT_MS_ENV]) ?? IDLE_HANDOVER_WAIT_LIMIT_MS;
}

interface Operation {
	readonly request: IdleHandoverRequest;
	view: HandoverView;
}

export class HostIdleHandover {
	private readonly options: HostIdleHandoverOptions;
	private operation: Operation | undefined;
	private deadline: ReturnType<typeof setTimeout> | undefined;

	constructor(options: HostIdleHandoverOptions) {
		this.options = options;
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
			? { ...operation.view, state: "handover_completed", successor: outcome.successor }
			: { ...operation.view, state: "handover_blocked", reason: outcome.reason };
		this.options.log?.(`handover ${request.operationId} ${operation.view.state}`);
		if (outcome.ok) this.armDrainLimit(request.operationId);
		else this.options.releaseNewWork?.();
		return answer(operation);
	}

	dispose(): void {
		if (this.deadline !== undefined) clearTimeout(this.deadline);
		this.deadline = undefined;
	}

	/** Unref'd: the sessions still running keep this host alive, never the limit itself. */
	private armDrainLimit(operationId: string): void {
		const limitMs = this.options.waitLimitMs ?? IDLE_HANDOVER_WAIT_LIMIT_MS;
		this.deadline = setTimeout(() => {
			this.deadline = undefined;
			this.options.log?.(`handover ${operationId}: work still running ${limitMs} ms after the successor took over; ending`);
			this.options.onDrainLimit?.();
		}, limitMs);
		this.deadline.unref?.();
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
