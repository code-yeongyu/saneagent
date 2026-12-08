import type { Transport, TransportFrame } from "../transport/transport.ts";
import { createPlaneServer, decodePlaneMessage, type PlaneHandler } from "./plane.ts";
import { createEpochGate } from "./remote-epoch-gate.ts";
import {
	decodeRemoteMessage,
	encodeRemoteMessage,
	type RemoteFile,
	type RemoteHandMessage,
	type RemoteHello,
	type RemoteInvoke,
	type RemoteTerminal,
	type RemoteToolResult,
} from "./remote-protocol.ts";

/** How a dispatched call or file operation ended, as the session saw it. */
export type HandReply =
	/**
	 * `ack`: tells the hand the session accepted this outcome, so it may drop its record (senpi#5867). The receiver calls
	 * it once the outcome is durably taken, never on receipt: an outcome a session lost before taking it stays with the
	 * hand for the next session to recover.
	 */
	| { readonly kind: "settled"; readonly result: RemoteToolResult; readonly ack: () => void }
	| { readonly kind: "terminal"; readonly terminal: RemoteTerminal; readonly ack: () => void }
	| { readonly kind: "refused"; readonly reason: string }
	| { readonly kind: "aborted"; readonly sent: boolean }
	| { readonly kind: "unreachable"; readonly reason: string }
	/** The link closed before the call settled; `sent`: its invoke had been handed to the transport, so it may have run. */
	| { readonly kind: "closed"; readonly sent: boolean }
	/** The session's epoch never opened the lane (S35): a newer owner holds it, or the hand refused this sender. */
	| { readonly kind: "epoch_refused"; readonly reason: string };

export interface HandLink {
	dispatch(message: RemoteInvoke | RemoteFile, signal?: AbortSignal): Promise<HandReply>;
	/** The hand's `hello`, waiting at most `ms` for it (never past `signal`); `undefined` when none came. */
	hello(ms: number, signal?: AbortSignal): Promise<RemoteHello | undefined>;
	close(): void;
}

interface Pending {
	readonly message: RemoteInvoke | RemoteFile;
	readonly resolve: (reply: HandReply) => void;
}

/**
 * The session's end of the link to a hand (S27a, S40): every waiting call and file operation by execution ID, their
 * replies and acks, a forwarded abort, and the hand's `hello`. The only re-send is on a `hello` that says `durable`: a
 * hand with a record answers what it already holds, while a hand without one would run a re-sent call again or refuse
 * it as a duplicate, so its waiting calls are left to the paths that already end them.
 */
export function createHandLink(
	transport: Transport,
	planeHandlers: Readonly<Record<string, PlaneHandler>> = {},
	filePlanes: readonly string[] = [],
	epoch?: number,
): HandLink {
	const pending = new Map<string, Pending>();
	// A closed link sends nothing more: its transport is closed, and the one designed re-send (a durable hand's hello)
	// happens on a link that is still open. A call made after close() is settled at once as never sent.
	let closed = false;
	const stamp = epoch === undefined ? {} : { epoch };
	/** Messages handed to the transport: a hand's `hello` re-sends only these, never one still waiting on its floor. */
	const sent = new Set<string>();
	/** Outcomes the receiver took (`ack` called): a replay of one of them is acknowledged again, never kept. */
	const taken = new Set<string>();
	// Nested requests (S31) are admitted only while their parent CALL is live on its lane. A pending file operation
	// (S40) hosts only the planes in `filePlanes` (a two-sided extension's forwarded tool events, S29); every other
	// plane under it is refused as if it had no live parent. An abort names no plane and reaches what was admitted.
	const planes = createPlaneServer({
		transport,
		planes: planeHandlers,
		liveLane: (executionId, plane) => {
			const waiting = pending.get(executionId)?.message;
			if (waiting?.kind === "invoke") return waiting.scope.id;
			if (waiting?.kind === "file" && (plane === undefined || filePlanes.includes(plane))) return waiting.scope.id;
			return undefined;
		},
	});
	let announced: RemoteHello | undefined;
	// A wait that ran out is remembered: later operations answer at once instead of each waiting again.
	let waitedOut = false;
	const helloWaiters = new Set<(hello: RemoteHello) => void>();

	const settle = (executionId: string, reply: HandReply): void => {
		const waiter = pending.get(executionId);
		if (waiter === undefined) return;
		pending.delete(executionId);
		sent.delete(executionId);
		planes.parentEnded(executionId);
		waiter.resolve(reply);
	};
	const send = (lane: string, message: RemoteHandMessage): Promise<void> =>
		transport.send(lane, encodeRemoteMessage(message));
	const gate = epoch === undefined ? undefined : createEpochGate(epoch, (lane, floor) => send(lane, floor));
	/** Runs `go` once the lane's floor is acked at this epoch (at once without an epoch); a refusal ends the message. */
	const whenOpen = (lane: string, executionId: string, go: () => void): void => {
		if (gate === undefined) return go();
		void gate.open(lane).then((refusal) => {
			if (!pending.has(executionId)) return;
			if (refusal === undefined) return go();
			settle(executionId, { kind: "epoch_refused", reason: refusal });
		});
	};

	transport.onFrame((frame: TransportFrame) => {
		// A closed link ignores every inbound frame, so it writes nothing: no ack for a late settled or terminal reply, no
		// floor re-send on a hello, and no plane.refused (or any other plane answer) for a nested plane.request.
		if (closed) return;
		const nested = decodePlaneMessage(frame.payload);
		if (nested !== undefined) return planes.receive(frame.lane, nested);
		let message: RemoteHandMessage;
		try {
			message = decodeRemoteMessage(frame.payload);
		} catch {
			return;
		}
		const ack = (executionId: string): void =>
			void send(frame.lane, { kind: "ack", executionId, ...stamp }).catch(() => undefined);
		if (message.kind === "hello") {
			announced = message;
			for (const waiter of [...helloWaiters]) waiter(message);
			gate?.resend();
			if (message.durable)
				for (const { message: waiting } of pending.values()) {
					if (!sent.has(waiting.executionId)) continue;
					whenOpen(
						waiting.scope.id,
						waiting.executionId,
						() => void send(waiting.scope.id, waiting).catch(() => undefined),
					);
				}
			return;
		}
		if (message.kind === "floor_ack" || message.kind === "floor_refused") return gate?.answer(frame.lane, message);
		if (message.kind === "settled" || message.kind === "terminal") {
			const { executionId } = message;
			if (!pending.has(executionId)) {
				// A replay of an outcome this link already took (its ack was lost, say to a hand restart) is acknowledged
				// again. Any other outcome nobody here waits for was never taken, and no waiter is not consumption: the hand
				// keeps it for a later dispatch of the same call or a later session to recover.
				if (taken.has(executionId)) ack(executionId);
				return;
			}
			const accepted = (): void => {
				taken.add(executionId);
				if (!closed) ack(executionId);
			};
			settle(
				executionId,
				message.kind === "settled"
					? { kind: "settled", result: message.result, ack: accepted }
					: { kind: "terminal", terminal: message, ack: accepted },
			);
		} else if (message.kind === "refused") settle(message.executionId, { kind: "refused", reason: message.reason });
	});

	const served = Object.keys(planeHandlers);
	return {
		dispatch(unstamped, signal) {
			const stamped: RemoteInvoke | RemoteFile = { ...unstamped, ...stamp };
			const message: RemoteInvoke | RemoteFile =
				stamped.kind === "invoke" && served.length > 0 ? { ...stamped, planes: served } : stamped;
			const { executionId } = message;
			const replied = new Promise<HandReply>((resolve) => {
				pending.set(executionId, { message, resolve });
			});
			if (closed) {
				settle(executionId, { kind: "closed", sent: false });
				return replied;
			}
			if (signal?.aborted) {
				settle(executionId, { kind: "aborted", sent: false });
				return replied;
			}
			const onAbort = (): void => {
				if (!pending.has(executionId)) return;
				const reached = sent.has(executionId);
				if (reached) void send(message.scope.id, { kind: "abort", executionId, ...stamp }).catch(() => undefined);
				settle(executionId, { kind: "aborted", sent: reached });
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			void replied.then(() => signal?.removeEventListener("abort", onAbort));
			whenOpen(message.scope.id, executionId, () => {
				sent.add(executionId);
				send(message.scope.id, message).catch((error: unknown) => {
					settle(executionId, {
						kind: "unreachable",
						reason: error instanceof Error ? error.message : String(error),
					});
				});
			});
			return replied;
		},
		hello(ms, signal) {
			if (announced !== undefined || waitedOut || signal?.aborted) return Promise.resolve(announced);
			return new Promise((resolve) => {
				const done = (hello: RemoteHello | undefined): void => {
					clearTimeout(timer);
					helloWaiters.delete(done);
					signal?.removeEventListener("abort", onAbort);
					resolve(hello);
				};
				const onAbort = (): void => done(undefined);
				const timer = setTimeout(() => {
					waitedOut = true;
					done(undefined);
				}, ms);
				helloWaiters.add(done);
				signal?.addEventListener("abort", onAbort, { once: true });
			});
		},
		close() {
			closed = true;
			for (const executionId of [...pending.keys()])
				settle(executionId, { kind: "closed", sent: sent.has(executionId) });
			transport.close();
		},
	};
}
