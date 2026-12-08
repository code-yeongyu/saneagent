/**
 * `session_relocation` (docs/rpc.md "Continuing a session on another computer"): the session asks the connection that
 * offers relocation with `host_request`, only that connection's `host_response` counts, and an accepted move is
 * announced to it with `relocation_due` once the run that asked for it settles. The engine never interrupts that run and
 * never moves anything itself: the host runs the existing `release_session` reason `move` and `move_session` steps.
 */
import type { AgentSession } from "../../core/agent-session.ts";
import { isPlainId } from "../../core/session-move/bundle.ts";
import {
	RELOCATION_NOT_OFFERED,
	RELOCATION_TOOL_NAMES,
	type RelocationRefused,
	type RelocationRequest,
	type RelocationRequestResult,
	type RelocationTarget,
	type RelocationTargetsResult,
	type SessionRelocationHost,
} from "../../core/session-relocation.ts";
import type { RpcHostRequest, RpcHostResponse, RpcRelocationDueEvent } from "./rpc-types.ts";
import type { HostResponseOutcome, RelocationChannel } from "./session-relocation-channel.ts";

/** Longest the session waits for the host's answer before refusing the request itself. */
const HOST_ANSWER_TIMEOUT_MS = 60_000;

type Answer = { readonly data: unknown } | RelocationRefused;
type Pending = { readonly connection: string; readonly finish: (answer: Answer) => void };
type Scheduled = {
	readonly moveId: string;
	readonly target: string;
	readonly reason: string;
	readonly connection: string;
	readonly dropReason?: "aborted";
};
type HostAsk = { method: "list_relocation_targets" } | { method: "relocate_session"; target: string; reason: string };
type Settling = { readonly running: Set<string>; readonly settled: () => void };

export interface RpcSessionRelocationDeps {
	readonly session: Pick<
		AgentSession,
		"sessionFile" | "subscribe" | "isStreaming" | "currentAbortSource" | "sendCustomMessage" | "agent"
	>;
	/** `prompt` calls not yet returned; `release_session` counts them as a running turn (`busy: ["prompt"]`). */
	readonly pendingPrompts: () => readonly Promise<unknown>[];
	readonly channel: RelocationChannel;
}

const refused = (reason: string, detail: string): RelocationRefused => ({ status: "refused", reason, detail });
const record = (value: unknown): Record<string, unknown> | undefined =>
	typeof value === "object" && value !== null && !Array.isArray(value) ? { ...value } : undefined;

function parseTarget(value: unknown): RelocationTarget | undefined {
	const fields = record(value);
	if (typeof fields?.name !== "string" || fields.name === "" || typeof fields.online !== "boolean") return undefined;
	return {
		name: fields.name,
		online: fields.online,
		...(typeof fields.capacity === "string" ? { capacity: fields.capacity } : {}),
		...(typeof fields.aboutToSleep === "boolean" ? { aboutToSleep: fields.aboutToSleep } : {}),
	};
}

/** The relocation tool calls the run started and has not ended: their answers are still on the way to the agent. */
function runningRelocationCalls(state: AgentSession["agent"]["state"]): Set<string> {
	const assistant = state.messages.findLast((message) => message.role === "assistant");
	const content = assistant?.role === "assistant" ? assistant.content : [];
	return new Set(
		content.flatMap((part) =>
			part.type === "toolCall" && state.pendingToolCalls.has(part.id) && RELOCATION_TOOL_NAMES.includes(part.name)
				? [part.id]
				: [],
		),
	);
}

export class RpcSessionRelocation implements SessionRelocationHost {
	private readonly deps: RpcSessionRelocationDeps;
	private readonly pending = new Map<string, Pending>();
	private readonly unsubscribe: () => void;
	private scheduled: Scheduled | undefined;
	private requesting = false;
	private disposed = false;
	private settling: Settling | undefined;
	/** The run settled with a move scheduled that agent_idle has not announced yet (senpi#5870). */
	private settledAwaitingIdle = false;

	constructor(deps: RpcSessionRelocationDeps) {
		this.deps = deps;
		this.unsubscribe = deps.session.subscribe((event) => {
			if (event.type === "tool_execution_end") this.settling?.running.delete(event.toolCallId);
			// The run's end ends every call it started: the agent clears its pending calls with it.
			else if (event.type === "agent_end") this.settling?.running.clear();
			if (this.settling?.running.size === 0) this.settling.settled();
			// A run the user stopped takes its scheduled move with it: the user chose to stay here.
			if (event.type === "agent_end" && deps.session.currentAbortSource === "user" && this.scheduled !== undefined)
				this.scheduled = { ...this.scheduled, dropReason: "aborted" };
			// A user abort can also join the agent_end boundary after agent_end was seen (senpi#4129): read it again here.
			if (
				event.type === "agent_settled" &&
				this.scheduled !== undefined &&
				deps.session.currentAbortSource === "user"
			)
				this.scheduled = { ...this.scheduled, dropReason: "aborted" };
			// A user abort that joins the settle window after agent_settled (senpi#5870) emits session_abort before
			// agent_idle: the move is dropped before it is announced, at once when the run has settled, else at settlement.
			if (
				event.type === "session_abort" &&
				this.scheduled !== undefined &&
				this.scheduled.dropReason === undefined
			) {
				if (this.settledAwaitingIdle) this.dropScheduled("aborted");
				else this.scheduled = { ...this.scheduled, dropReason: "aborted" };
			}
			if (event.type === "agent_settled") this.settledAwaitingIdle = false;
			if (event.type === "agent_idle") this.settledAwaitingIdle = false;
			// agent_end still streams: wait until settlement so the correction is appended, not parked.
			if (event.type === "agent_settled" && this.scheduled?.dropReason !== undefined)
				this.dropScheduled(this.scheduled.dropReason);
			else if (event.type === "agent_settled" && this.scheduled !== undefined) this.settledAwaitingIdle = true;
			// The move itself waits for agent_idle: settle-time extension handlers may still be writing (omo#11419).
			else if (
				event.type === "agent_idle" &&
				this.scheduled !== undefined &&
				this.scheduled.dropReason === undefined
			)
				void this.announceWhenReleasable();
		});
	}

	offered(): boolean {
		return this.deps.channel.offerer() !== undefined;
	}

	async targets(signal?: AbortSignal): Promise<RelocationTargetsResult> {
		if (this.disposed) return refused("session_closed", "this session was closed");
		const connection = this.deps.channel.offerer();
		if (connection === undefined) return RELOCATION_NOT_OFFERED;
		const answer = await this.ask({ method: "list_relocation_targets" }, connection, signal);
		if ("status" in answer) return answer;
		const raw = record(answer.data)?.targets;
		const targets = Array.isArray(raw) ? raw.map(parseTarget) : undefined;
		if (targets === undefined || targets.some((target) => target === undefined))
			return refused("invalid_host_answer", "the app sent a list of computers this session cannot read");
		return { status: "listed", targets: targets.filter((target) => target !== undefined) };
	}

	async request(request: RelocationRequest, signal?: AbortSignal): Promise<RelocationRequestResult> {
		if (this.disposed) return refused("session_closed", "this session was closed");
		const connection = this.deps.channel.offerer();
		if (connection === undefined) return RELOCATION_NOT_OFFERED;
		if (this.deps.session.sessionFile === undefined)
			return { status: "unavailable", reason: "not_releasable", detail: "this session is not saved to a file" };
		if (this.scheduled !== undefined || this.requesting)
			return refused(
				"already_scheduled",
				`a move to ${this.scheduled?.target ?? "another computer"} is already set for the end of this turn`,
			);
		this.requesting = true;
		try {
			const ask: HostAsk = { method: "relocate_session", target: request.target, reason: request.reason };
			const answer = await this.ask(ask, connection, signal);
			if ("status" in answer) return answer;
			return this.settleRequest(request, record(answer.data), connection);
		} finally {
			this.requesting = false;
		}
	}

	/** Settles one `host_response`; only the connection the request went to may answer it. */
	respond(frame: RpcHostResponse): HostResponseOutcome {
		const pending = this.pending.get(frame.id);
		if (pending === undefined) return "unknown";
		if (this.deps.channel.current() !== pending.connection) return "not_offering_connection";
		pending.finish(typeof frame.error === "string" ? refused("host_error", frame.error) : { data: frame.data });
		return "answered";
	}

	/** The connection `connectionId` left the session: what it accepted or was asked ends here, never later. */
	connectionDetached(connectionId: string): void {
		if (this.scheduled?.connection === connectionId && this.scheduled.dropReason === undefined)
			this.dropScheduled("disconnected");
		for (const pending of [...this.pending.values()])
			if (pending.connection === connectionId)
				pending.finish(refused("app_disconnected", "the app that was asked left this session"));
	}

	/**
	 * Refuses what is still waiting and resolves once every relocation tool call the run is executing has handed its
	 * answer to the agent. The session teardown aborts the run only after this resolves, so an answer that exists - a
	 * refusal from the client that left, or this `session_closed` - is the tool's result by construction, never
	 * `Tool execution aborted`, however many hops either path takes (senpi#5811).
	 */
	dispose(): Promise<void> {
		this.disposed = true;
		this.scheduled = undefined;
		for (const { finish } of [...this.pending.values()]) finish(refused("session_closed", "this session was closed"));
		const running = runningRelocationCalls(this.deps.session.agent.state);
		const settled =
			running.size === 0
				? Promise.resolve()
				: new Promise<void>((resolve) => {
						this.settling = { running, settled: resolve };
					});
		return settled.then(() => {
			this.settling = undefined;
			this.unsubscribe();
		});
	}

	private dropScheduled(reason: "disconnected" | "aborted" | "withdrawn"): void {
		const scheduled = this.scheduled;
		if (scheduled === undefined) return;
		this.scheduled = undefined;
		const { moveId, target } = scheduled;
		void this.deps.session.sendCustomMessage(
			{
				customType: "session_relocation",
				content: `The session will not continue on ${target} (${reason}). The session stays on this computer; keep working here.`,
				display: false,
				details: { status: "dropped", reason, moveId, target },
			},
			{ triggerTurn: false },
		);
	}

	private settleRequest(
		request: RelocationRequest,
		data: Record<string, unknown> | undefined,
		connection: string,
	): RelocationRequestResult {
		if (data?.accepted === false)
			return refused(
				typeof data.reason === "string" && data.reason !== "" ? data.reason : "declined",
				typeof data.detail === "string" && data.detail !== "" ? data.detail : "the app declined the move",
			);
		if (data?.accepted !== true || !isPlainId(data.moveId))
			return refused("invalid_host_answer", "the app accepted the move without a usable move id");
		const target = typeof data.target === "string" && data.target !== "" ? data.target : request.target;
		this.scheduled = { moveId: data.moveId, target, reason: request.reason, connection };
		return { status: "scheduled", target, moveId: data.moveId };
	}

	/** After the run settled, waits out the prompt calls behind it, so a `release_session` answering the notice finds the session quiet. */
	private async announceWhenReleasable(): Promise<void> {
		for (let calls = this.deps.pendingPrompts(); calls.length > 0; calls = this.deps.pendingPrompts())
			await Promise.allSettled(calls);
		const due = this.scheduled;
		// A new run took over meanwhile: its own settle announces the move.
		if (due === undefined || this.deps.session.isStreaming) return;
		// Only the connection that accepted, while it still offers relocation here, is told to move the session.
		if (this.deps.channel.offerer() !== due.connection) {
			this.dropScheduled("withdrawn");
			return;
		}
		this.scheduled = undefined;
		const { connection, moveId, target, reason } = due;
		this.deps.channel.send(
			connection,
			{ type: "relocation_due", moveId, target, reason } satisfies RpcRelocationDueEvent,
			"event",
		);
	}

	private ask(fields: HostAsk, connection: string, signal?: AbortSignal): Promise<Answer> {
		if (signal?.aborted) return Promise.resolve(refused("cancelled", "the request was cancelled"));
		const id = `hr_${crypto.randomUUID()}`;
		const answer = new Promise<Answer>((resolve) => {
			const finish = (answer: Answer): void => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				this.pending.delete(id);
				resolve(answer);
			};
			const onAbort = (): void => finish(refused("cancelled", "the request was cancelled"));
			const timer = setTimeout(
				() => finish(refused("no_answer", "the app did not answer in time")),
				HOST_ANSWER_TIMEOUT_MS,
			);
			this.pending.set(id, { connection, finish });
			signal?.addEventListener("abort", onAbort, { once: true });
		});
		// Delivery waits until the synchronous call that asked has returned, so every waiter on this answer exists before
		// the record can reach anyone: the caller's await and, above it, the tool body's race against the run's abort.
		// Writing the record can reach an in-process client at once (an idle sink delivers it synchronously), and a client
		// that leaves right there refuses this request and starts the teardown in that same stack; a waiter attached after
		// that would be queued behind the teardown (senpi#5801). Holding a waiter here instead is not enough: the body's
		// race attaches only when execute() returns. Run-to-completion makes this independent of how many hops the sink takes.
		// A send that throws ends the request at once with a typed refusal: thrown from this microtask it would be an
		// uncaught exception, which ends an RPC host process, and the request would wait out the answer timeout.
		queueMicrotask(() => {
			const pending = this.pending.get(id);
			if (pending === undefined) return;
			try {
				this.deps.channel.send(
					connection,
					{ type: "host_request", id, ...fields } satisfies RpcHostRequest,
					"request",
				);
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				pending.finish(refused("send_failed", `the request could not be sent to the app: ${detail}`));
			}
		});
		return answer;
	}
}
