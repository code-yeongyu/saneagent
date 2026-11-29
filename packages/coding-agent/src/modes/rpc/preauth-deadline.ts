export const SOCKET_HANDSHAKE_TIMEOUT_MS = 2_000;

/**
 * A pre-auth deadline that judges the client's lateness, not this process's (omo#15004). After a stall (a starved event
 * loop on a loaded host) the runtime runs due timers before it reads the sockets, so a frame the client sent in time may
 * still be unread when an ordinary timer fires. A fire later than half a window past its due time therefore grants the
 * client a fresh window instead of expiring it; an on-time fire expires as before. The answer cancels the deadline.
 */
export function preAuthDeadline(onExpired: () => void, windowMs = SOCKET_HANDSHAKE_TIMEOUT_MS): () => void {
	let timer: ReturnType<typeof setTimeout>;
	const arm = (): void => {
		const due = Date.now() + windowMs;
		timer = setTimeout(() => (Date.now() - due > windowMs / 2 ? arm() : onExpired()), windowMs);
	};
	arm();
	return () => clearTimeout(timer);
}
