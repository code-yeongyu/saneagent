import type { Transport, TransportFrame } from "../transport/transport.ts";
import { createPlaneServer, decodePlaneMessage, type PlaneHandler } from "./plane.ts";
import { createEpochGate, type EpochGate, type GateVerdict } from "./remote-epoch-gate.ts";
import {
	decodeRemoteMessage,
	encodeRemoteMessage,
	type RemoteFile,
	type RemoteHandMessage,
	type RemoteHello,
	type RemoteInvoke,
	type RemoteRefused,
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

/** Whether a scope lane's epoch floor is open: the hand acked exactly this epoch, or why it never will (or `aborted`). */
export type OpenScopeResult = { readonly kind: "open" } | { readonly kind: "refused"; readonly reason: string };

export interface HandLink {
	dispatch(message: RemoteInvoke | RemoteFile, signal?: AbortSignal): Promise<HandReply>;
	/**
	 * Opens `scopeId`'s epoch floor now (S35, senpi#5932): sends `floor` on that lane and resolves once the hand acked
	 * exactly this epoch, or with the refusal a dispatch on the lane would get. A caller opens it before anything else
	 * reaches the hand for the scope (loop hooks), so the hand fences an old owner from the start. Without an epoch it is
	 * open at once; an aborted `signal` resolves `aborted` and leaves the lane waiting for its answer.
	 */
	openScope(scopeId: string, signal?: AbortSignal): Promise<OpenScopeResult>;
	/** The hand's `hello`, waiting at most `ms` for it (never past `signal`); `undefined` when none came. */
	hello(ms: number, signal?: AbortSignal): Promise<RemoteHello | undefined>;
	close(): void;
}

const OPEN: OpenScopeResult = { kind: "open" };
/** A lane that never opens, in the shape both `openScope` and the gate answer. */
type LaneRefused = Extract<GateVerdict, { readonly kind: "refused" }>;
const ABORTED: LaneRefused = { kind: "refused", reason: "aborted" };
const CLOSED: LaneRefused = { kind: "refused", reason: "hand_closed" };

interface Pending {
	/** Unstamped: the epoch is stamped at each transmission. */
	readonly message: RemoteInvoke | RemoteFile;
	readonly resolve: (reply: HandReply) => void;
	/** The epoch this message was last re-issued at after a stale refusal: at most one re-issue per epoch. */
	reissuedAt?: number;
}

/**
 * The session's end of the link to a hand (S27a, S40): every waiting call and file operation by execution ID, their
 * replies and acks, a forwarded abort, and the hand's `hello`. The only re-send is on a `hello` that says `durable`: a
 * hand with a record answers what it already holds, while a hand without one would run a re-sent call again or refuse
 * it as a duplicate, so its waiting calls are left to the paths that already end them. The other is a call refused at
 * an epoch older than the session's current one (see `epoch`).
 *
 * `epoch` is the session's owner epoch, read at each transmission (senpi#6034): a call created at E and sent again
 * after a same-instance reclaim carries E+1, and a lane's floor is raised to the new epoch before anything more is sent
 * on it. Every message is stamped with the epoch the hand acked on its lane, never a newer one the provider rose to
 * while that answer was on its way: such a send asks the newer floor and waits for its answer first (senpi#8426).
 * A refusal echoing an epoch below the current one is a stale re-delivery (the transport re-sent stored bytes):
 * the same execution ID is re-issued at the current epoch, once per epoch. Absent: nothing about epochs is sent.
 */
export function createHandLink(
	transport: Transport,
	planeHandlers: Readonly<Record<string, PlaneHandler>> = {},
	filePlanes: readonly string[] = [],
	epoch?: () => number,
): HandLink {
	const pending = new Map<string, Pending>();
	// A closed link sends nothing more: its transport is closed, and the one designed re-send (a durable hand's hello)
	// happens on a link that is still open. A call made after close() is settled at once as never sent.
	let closed = false;
	/** An abort's or ack's stamp on `lane`: the epoch acked there (the provider's only before any ack). */
	const stamp = (lane: string): { readonly epoch?: number } =>
		epoch === undefined ? {} : { epoch: gate?.acked(lane) ?? epoch() };
	const at = (acked: number | undefined): { readonly epoch?: number } => (acked === undefined ? {} : { epoch: acked });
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
	/** Sends `message` stamped with `acked`, the epoch whose floor the hand acked on its lane. */
	const transmit = (message: RemoteInvoke | RemoteFile, acked: number | undefined): Promise<void> =>
		send(message.scope.id, { ...message, ...at(acked) });
	/** Transmits a waiting message; a send the transport refuses ends it `unreachable`. */
	const deliver = (message: RemoteInvoke | RemoteFile, acked: number | undefined): void =>
		void transmit(message, acked).catch((error: unknown) => {
			settle(message.executionId, {
				kind: "unreachable",
				reason: error instanceof Error ? error.message : String(error),
			});
		});
	const gate = epoch === undefined ? undefined : createEpochGate(epoch, (lane, floor) => send(lane, floor));
	/** Every openScope still waiting for its lane's answer: close() ends them, since no answer can arrive after it. */
	const opening = new Set<(result: GateVerdict) => void>();
	/** The lane's floor answer: `open` at the acked epoch, or the refusal (`gate` absent: the caller sends unstamped). */
	const openLane = (gate: EpochGate, scopeId: string, signal?: AbortSignal): Promise<GateVerdict> => {
		if (closed) return Promise.resolve(CLOSED);
		if (signal?.aborted) return Promise.resolve(ABORTED);
		return new Promise((resolve) => {
			const done = (result: GateVerdict): void => {
				if (!opening.delete(done)) return;
				signal?.removeEventListener("abort", onAbort);
				resolve(result);
			};
			const onAbort = (): void => done(ABORTED);
			opening.add(done);
			signal?.addEventListener("abort", onAbort, { once: true });
			void gate.open(scopeId).then(done);
		});
	};
	const openScope = async (scopeId: string, signal?: AbortSignal): Promise<OpenScopeResult> => {
		if (gate === undefined) return closed ? CLOSED : OPEN;
		const verdict = await openLane(gate, scopeId, signal);
		return verdict.kind === "open" ? OPEN : verdict;
	};
	/**
	 * Runs `go` with the epoch the hand acked on the lane once that is the session's epoch (at once, unstamped, without
	 * an epoch); a refusal ends the message. An ack for a floor the provider has since risen past opens nothing: the lane
	 * asks the newer floor and waits again.
	 */
	const whenOpen = (lane: string, executionId: string, go: (acked: number | undefined) => void): void => {
		if (gate === undefined) return go(undefined);
		void openLane(gate, lane).then((opened) => {
			if (!pending.has(executionId)) return;
			if (opened.kind === "refused") return settle(executionId, { kind: "epoch_refused", reason: opened.reason });
			if (opened.epoch !== epoch?.()) return whenOpen(lane, executionId, go);
			go(opened.epoch);
		});
	};
	const onRefused = (refused: RemoteRefused): void => {
		const { executionId } = refused;
		const waiter = pending.get(executionId);
		if (waiter === undefined) return;
		const current = epoch?.();
		// Only a refusal echoing an epoch below ours is stale; any other, one echoing no epoch included, ends the call.
		if (current === undefined || refused.epoch === undefined || refused.epoch >= current)
			return settle(executionId, { kind: "refused", reason: refused.reason });
		if (waiter.reissuedAt === current) return;
		waiter.reissuedAt = current;
		whenOpen(waiter.message.scope.id, executionId, (acked) => deliver(waiter.message, acked));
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
			void send(frame.lane, { kind: "ack", executionId, ...stamp(frame.lane) }).catch(() => undefined);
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
						(acked) => void transmit(waiting, acked).catch(() => undefined),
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
		} else if (message.kind === "refused") onRefused(message);
	});

	const served = Object.keys(planeHandlers);
	return {
		dispatch(unstamped, signal) {
			const message: RemoteInvoke | RemoteFile =
				unstamped.kind === "invoke" && served.length > 0 ? { ...unstamped, planes: served } : unstamped;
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
				if (reached)
					void send(message.scope.id, { kind: "abort", executionId, ...stamp(message.scope.id) }).catch(
						() => undefined,
					);
				settle(executionId, { kind: "aborted", sent: reached });
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			void replied.then(() => signal?.removeEventListener("abort", onAbort));
			whenOpen(message.scope.id, executionId, (acked) => {
				sent.add(executionId);
				deliver(message, acked);
			});
			return replied;
		},
		openScope,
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
			// After the dispatches: their whenOpen continuations then find nothing pending and send nothing.
			for (const done of [...opening]) done(CLOSED);
			transport.close();
		},
	};
}
