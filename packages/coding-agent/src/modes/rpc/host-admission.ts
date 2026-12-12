import type { ChildUnresponsive } from "./host-child-health.ts";
import type { HostReply, SessionListingRequest } from "./host-observe-request.ts";

/** Reads the host's `list_sessions` over a connection that outlives the drain; `undefined` when it does not answer. */
export type HostSessionCensus = (request: SessionListingRequest) => Promise<HostReply | undefined>;

/**
 * The public admission authority lives on the supervisor's loop. A ready probe is
 * informational: every open must still pass this gate, including on held sockets.
 */
export class HostAdmission {
	private stopped = false;
	private unresponsiveChild: ChildUnresponsive | undefined;
	private readonly unresponsiveListeners = new Set<() => void>();
	private readonly listeners = new Set<() => Promise<void>>();
	private replies: Promise<void> = Promise.resolve();
	private info: Readonly<Record<string, unknown>>;
	private readonly census: HostSessionCensus | undefined;

	constructor(info: Readonly<Record<string, unknown>>, census?: HostSessionCensus) {
		this.info = info;
		this.census = census;
	}

	get stopping(): boolean {
		return this.stopped;
	}

	/** The child stopped answering new connections (oh-my-openagent#14659); `undefined` while it answers. */
	get unresponsive(): ChildUnresponsive | undefined {
		return this.unresponsiveChild;
	}

	/** Whether a new public client may be hopped to the child. */
	get acceptsHop(): boolean {
		return !this.stopped && this.unresponsiveChild === undefined;
	}

	protocol(): Readonly<Record<string, unknown>> {
		if (this.stopped) return { ...this.info, lifecycle: "stopping" };
		const child = this.unresponsiveChild;
		if (child === undefined) return { ...this.info, lifecycle: "ready" };
		return { ...this.info, lifecycle: "unresponsive", unresponsive: unresponsiveData(child) };
	}

	markUnresponsive(state: ChildUnresponsive): void {
		this.unresponsiveChild = state;
		for (const listener of [...this.unresponsiveListeners]) listener();
	}

	markAnswering(): void {
		this.unresponsiveChild = undefined;
	}

	/** Called when the child turns unresponsive; a hop still waiting for its handshake gives up on it. */
	onUnresponsive(listener: () => void): () => void {
		this.unresponsiveListeners.add(listener);
		return () => {
			this.unresponsiveListeners.delete(listener);
		};
	}

	observe(info: Readonly<Record<string, unknown>>): void {
		this.info = info;
	}

	/**
	 * What the host holds, for a client accepted after the stop (senpi#7132): a stop decision must read the host's
	 * own count, and a refusal it reads as "nothing open" ends a turn that is still streaming.
	 */
	listSessions(request: SessionListingRequest): Promise<HostReply | undefined> {
		return this.census?.(request) ?? Promise.resolve(undefined);
	}

	/** Synchronous and monotonic; runs before any child signal or awaited teardown. */
	stop(): void {
		if (this.stopped) return;
		this.stopped = true;
		this.replies = Promise.all([...this.listeners].map((listener) => listener())).then(() => {});
	}

	/** Flush within the caller's existing five-second cleanup allowance; a stalled reader cannot pin exit. */
	async flush(): Promise<void> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				this.replies,
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, 2_000);
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	}

	onStop(listener: () => Promise<void>): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
}

export function hostStoppingResponse(id: unknown, command: string, admission: HostAdmission): object {
	return {
		...(typeof id === "string" ? { id } : {}),
		type: "response",
		command,
		success: false,
		error: "host_stopping",
		errorCode: "host_stopping",
		errorData: { instanceId: admission.protocol().instanceId },
	};
}

function unresponsiveData(child: ChildUnresponsive): Readonly<Record<string, unknown>> {
	return {
		since: new Date(child.since).toISOString(),
		last_answered_at: child.lastAnsweredAt === null ? null : new Date(child.lastAnsweredAt).toISOString(),
	};
}

/**
 * The child is alive but stopped answering new connections (oh-my-openagent#14659): the request was never delivered,
 * and the turns the child already holds keep running. An ensure hands the socket to a successor.
 */
export function hostUnresponsiveResponse(id: unknown, command: string, admission: HostAdmission): object {
	const child = admission.unresponsive;
	return {
		...(typeof id === "string" ? { id } : {}),
		type: "response",
		command,
		success: false,
		error: "host_unresponsive: the host process is alive but stopped answering new connections; the request was not delivered",
		errorCode: "host_unresponsive",
		errorData: { instanceId: admission.protocol().instanceId, ...(child ? unresponsiveData(child) : {}) },
	};
}

/** Why a connection has no hop to the host; `retryAfterMs` when the host answered that it is busy (senpi#7168). */
export type HopFailure = { readonly detail: string; readonly retryAfterMs?: number };

/**
 * The host is alive but could not take this connection in its pre-auth budget (senpi#7168): the request was never
 * delivered, and the same request may be retried after `retry_after_ms`.
 */
export function hostBusyResponse(id: unknown, command: string, detail: string, retryAfterMs: number): object {
	return {
		...(typeof id === "string" ? { id } : {}),
		type: "response",
		command,
		success: false,
		error: `host_busy: ${detail}`,
		errorCode: "host_busy",
		errorData: { reason: "internal_connection_busy", detail, retry_after_ms: retryAfterMs },
	};
}

/** The supervisor could not reach its host for this connection (senpi#7388): the request was never delivered. */
export function hostUnavailableResponse(id: unknown, command: string, detail: string): object {
	return {
		...(typeof id === "string" ? { id } : {}),
		type: "response",
		command,
		success: false,
		error: `host_unavailable: ${detail}`,
		errorCode: "host_unavailable",
		errorData: { reason: "internal_connection_failed", detail },
	};
}
