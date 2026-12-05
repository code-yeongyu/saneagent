/** A host-issued transport incarnation. Never constructed from extension request JSON. */
export interface ExtensionRpcRequestContext {
	readonly ownerId: string;
	/** Lasts beyond one request and aborts when the captured owner/binding retires. */
	readonly disconnectSignal: AbortSignal;
	/**
	 * Admit and immediately dispatch one effect. The callback may return its in-flight
	 * promise, but must not await preparation before starting the effect.
	 */
	readonly admit: <T>(dispatch: () => T) => T;
}

/** Internal calls without a transport explicitly pass undefined. */
export type ExtensionRpcRequestHandler = (
	data: unknown,
	context?: ExtensionRpcRequestContext,
) => unknown | Promise<unknown>;

/** How far an observable read's answer reaches (senpi#7107). */
export type ExtensionRpcObserveScope = "device" | "session";

export interface ExtensionRpcHandleOptions {
	/**
	 * Marks the handler as a side-effect-free read that `read_extension_state` may reach (senpi#7107). Such a read is
	 * always called with no request context. `"device"`: the answer is the same from every session of this host, so a
	 * read that names no session may ask it. `"session"`: the answer depends on the session that gives it, so the read
	 * must name that session.
	 */
	readonly observe?: ExtensionRpcObserveScope;
}
