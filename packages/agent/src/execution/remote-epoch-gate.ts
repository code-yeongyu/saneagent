import type { RemoteFloor, RemoteFloorAck, RemoteFloorRefused } from "./remote-protocol.ts";

/**
 * A session's side of the epoch floor (brain/hand S35): an owner at `epoch` dispatches a scope lane's calls only after
 * the hand acked exactly that epoch on the lane. An ack above it means a newer owner holds the session, an ack below it
 * means the owner record names a later epoch than this owner's (senpi#5860), and a refusal means this sender may not own
 * it; in each case the lane never dispatches again at that epoch (`epoch_superseded`, or the refusal). An ack below the
 * epoch caused by a hand defect reads the same as a real supersede: the separate `epoch_floor_mismatch` diagnostic is
 * gone (senpi#6040).
 */
export interface EpochGate {
	/**
	 * Resolves once the hand answered `lane`'s floor: `open` at the epoch the hand acked, or the reason the lane never
	 * dispatches. The first ask sends the floor, and so does the first ask after the epoch rose (a same-instance reclaim,
	 * senpi#6034). The epoch may have risen again while the answer was on its way: a caller sends only at the acked one.
	 */
	open(lane: string): Promise<GateVerdict>;
	/** The epoch the hand acked last on `lane`, kept while a newer floor waits; `undefined` before any ack. */
	acked(lane: string): number | undefined;
	/** Counts only while the lane waits for an answer to its latest floor; a late or duplicate answer changes nothing. */
	answer(lane: string, message: RemoteFloorAck | RemoteFloorRefused): void;
	/**
	 * The hand restarted: sends the floor again on every lane not refused, and each of them waits for its new answer
	 * before anything dispatches there again, re-sent calls included.
	 */
	resend(): void;
}

export type GateVerdict =
	| { readonly kind: "open"; readonly epoch: number }
	| { readonly kind: "refused"; readonly reason: string };

interface Lane {
	decided: PromiseWithResolvers<GateVerdict>;
	verdict: GateVerdict | undefined;
	/** The epoch of the lane's latest `open` verdict. */
	acked: number | undefined;
	/** The epoch of the lane's latest floor: only the answer to that floor decides. */
	asked: number;
	/** The epochs of the floors sent and not yet answered, oldest first: a hand answers a lane's floors in order. */
	unanswered: number[];
}

/** `epoch` is read at each floor, so a session whose owner epoch rises raises the floor before it dispatches again. */
export function createEpochGate(
	epoch: () => number,
	send: (lane: string, floor: RemoteFloor) => Promise<void>,
): EpochGate {
	const lanes = new Map<string, Lane>();
	const decide = (state: Lane, refusal: string | undefined): void => {
		const verdict: GateVerdict =
			refusal === undefined ? { kind: "open", epoch: state.asked } : { kind: "refused", reason: refusal };
		if (refusal === undefined) state.acked = state.asked;
		state.verdict = verdict;
		state.decided.resolve(verdict);
	};
	const ask = (lane: string, state: Lane): void => {
		if (state.verdict !== undefined) {
			state.verdict = undefined;
			state.decided = Promise.withResolvers();
		}
		const asked = state.decided;
		const at = epoch();
		state.asked = at;
		state.unanswered.push(at);
		send(lane, { kind: "floor", epoch: at }).catch((error: unknown) => {
			state.unanswered.splice(state.unanswered.indexOf(at), 1);
			const reason = error instanceof Error ? error.message : String(error);
			if (state.decided === asked && state.verdict === undefined) decide(state, `hand_unreachable: ${reason}`);
		});
	};
	return {
		open(lane) {
			const known = lanes.get(lane);
			if (known === undefined) {
				const state: Lane = {
					decided: Promise.withResolvers(),
					verdict: undefined,
					acked: undefined,
					asked: 0,
					unanswered: [],
				};
				lanes.set(lane, state);
				ask(lane, state);
				return state.decided.promise;
			}
			if (known.asked !== epoch()) ask(lane, known);
			return known.verdict === undefined ? known.decided.promise : Promise.resolve(known.verdict);
		},
		acked: (lane) => lanes.get(lane)?.acked,
		answer(lane, message) {
			const state = lanes.get(lane);
			if (state === undefined || state.verdict !== undefined) return;
			// An answer to an earlier floor of this lane (sent before the epoch rose) decides nothing.
			const answered = state.unanswered.shift() ?? state.asked;
			if (answered !== state.asked) return;
			if (message.kind === "floor_refused") return decide(state, message.reason);
			if (message.floor === answered) return decide(state, undefined);
			// Above: a newer owner holds the session. Below: the record names a later epoch than this owner's (senpi#5860).
			decide(state, "epoch_superseded");
		},
		resend() {
			for (const [lane, state] of lanes)
				if (state.verdict?.kind !== "refused") {
					// The restarted hand answers only the floors it receives from now on.
					state.unanswered = [];
					ask(lane, state);
				}
		},
	};
}
