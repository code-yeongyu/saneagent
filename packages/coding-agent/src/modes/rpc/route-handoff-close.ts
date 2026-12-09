/**
 * The predecessor's close of a successor's route connection once a handoff parked everything it held (senpi#8043).
 *
 * A deliberate park is the one close where this host knows the outcome of every routed request it read, so it leaves
 * none unknown. The order is the contract the successor relies on:
 * 1. stop reading the socket: a line not read by now is never handled;
 * 2. settle every request already read and flush its answer (its real result, or `generation_session_parked`);
 * 3. write `socket_closing {code: "host_handoff"}`;
 * 4. half-close.
 * So a request still pending at the successor when the record arrives was never read here, and the successor replays it
 * locally. A successor that does not know the record ignores it (it carries no `sessionId`) and sees the close as before.
 */
import { serializeJsonLine } from "./jsonl.ts";
import { PEER_END_REPLY_GRACE_MS } from "./host-peer-end.ts";
import { type RpcSocketClosingEvent, SOCKET_CLOSING_CODES } from "./socket-closing.ts";

export interface RouteHandoffConnection {
	readonly stopReading: () => void;
	readonly answered: () => Promise<void>;
	readonly flush: () => Promise<void>;
	readonly writeRaw: (chunk: string) => void;
	readonly halfClose: () => void;
}

export function routeHandoffClosing(): RpcSocketClosingEvent {
	return { type: "socket_closing", code: "host_handoff", retryable: SOCKET_CLOSING_CODES.host_handoff.retryable };
}

export async function closeRouteForHandoff(
	connection: RouteHandoffConnection,
	graceMs = PEER_END_REPLY_GRACE_MS,
): Promise<void> {
	connection.stopReading();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<void>((resolve) => {
		timer = setTimeout(resolve, graceMs);
		timer.unref?.();
	});
	try {
		// A request that outlives the grace stays unanswered; the successor then reads the close as an abrupt one.
		const settled = await Promise.race([connection.answered().then(() => true), deadline.then(() => false)]);
		await connection.flush();
		if (settled) connection.writeRaw(serializeJsonLine(routeHandoffClosing()));
	} finally {
		clearTimeout(timer);
		connection.halfClose();
	}
}
