/**
 * WHY a supervised generation ended, for the process that embeds the engine (senpi#7806).
 *
 * The supervisor already decides every planned end - its idle window, its owner's death, a drain for a handoff, a
 * stop someone requested - but it only wrote the decision to its stderr and, for the child's end, to crashes.jsonl.
 * An embedder that records its own exits (oh-my-openagent's host exit record) saw exit code 0 for every planned end.
 * The supervisor publishes the reason here before its teardown starts, in a process-global slot, so an embedder's
 * `exit` hook reads it through `@code-yeongyu/senpi/host-shutdown-reason` whichever engine copy published it.
 */
import type { HostStopSender } from "./host-crash-record.ts";
import type { HostStopIntent } from "./host-stop-intent.ts";

/**
 * `idle`: the idle window elapsed. `owner_gone`: the lifetime owner died. `handoff`: the generation drained for a
 * successor. `stop_request`: a stop someone requested (`host stop`, an ensure replacing it). `signal`: a signal nobody
 * announced. `host_exit`: the host child ended on its own with code 0. `failure`: anything that ends it non-zero.
 */
export type HostShutdownKind = "idle" | "owner_gone" | "handoff" | "stop_request" | "signal" | "host_exit" | "failure";

export interface HostShutdownReason {
	readonly role: "supervisor";
	readonly kind: HostShutdownKind;
	/** The supervisor's own reason text, or the stop request's reason. */
	readonly detail: string;
	readonly exitCode: number;
	/** Who asked, for a `stop_request` or a `handoff` that arrived as a stop. */
	readonly requestedBy?: HostStopSender["kind"];
}

/** The supervisor's reason texts the kind is read from; the ticker and the child-exit verdict use these. */
export const IDLE_SHUTDOWN = "idle";
export const OWNER_GONE_SHUTDOWN = "owner_gone";

const SLOT = Symbol.for("senpi.rpc-host.shutdown-reason");
type ReasonSlot = { [SLOT]?: HostShutdownReason };

const isHandoffSender = (kind: HostStopSender["kind"]): boolean => kind === "handoff" || kind === "successor";

/**
 * The kind of a supervisor shutdown. A signal is a stop request only when a fresh stop intent names THIS process;
 * a clean end of the child while the generation drains is the handoff that drain served.
 */
export function describeSupervisorShutdown(
	reason: string,
	exitCode: number,
	context: { readonly draining: boolean; readonly intent: HostStopIntent | undefined; readonly pid: number },
): HostShutdownReason {
	const base = { role: "supervisor" as const, detail: reason, exitCode };
	if (reason.startsWith("signal:")) {
		const intent = context.intent;
		if (intent === undefined || intent.targetPid !== context.pid) return { ...base, kind: "signal" };
		const kind = isHandoffSender(intent.sender.kind) ? "handoff" : "stop_request";
		return { ...base, kind, detail: intent.reason, requestedBy: intent.sender.kind };
	}
	if (exitCode !== 0) return { ...base, kind: "failure" };
	if (reason === IDLE_SHUTDOWN) return { ...base, kind: "idle" };
	if (reason === OWNER_GONE_SHUTDOWN) return { ...base, kind: "owner_gone" };
	return { ...base, kind: context.draining ? "handoff" : "host_exit" };
}

/** The first shutdown wins: a later trigger joins the same teardown and never renames it. */
export function publishHostShutdownReason(reason: HostShutdownReason): void {
	const slot = globalThis as ReasonSlot;
	slot[SLOT] ??= reason;
}

/** The reason this process's supervisor published, or undefined while none ended it (or it is not a supervisor). */
export function hostShutdownReason(): HostShutdownReason | undefined {
	return (globalThis as ReasonSlot)[SLOT];
}
