import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AcpClock } from "../acp/settlement-clock.ts";

export type SettlementCause =
	| "cancelled"
	| "max_tokens"
	| "max_turn_requests"
	| "peer_refusal"
	| "unknown_stop"
	| "malformed_rpc_response"
	| "wire_corrupt"
	| "raw_frame_limit"
	| "observer_failure"
	| "cleanup_unconfirmed"
	| "invalid_reply"
	| "empty_no_tools"
	| "overflow"
	| "budget"
	| "host_delivery_guard"
	| "host_error_loop"
	| "host_tool_batch_failed"
	| "host_batch_without_answer";

export class SettlementFailure extends Error {
	readonly cause: SettlementCause;

	constructor(cause: SettlementCause) {
		super(`senpi:no-turn-retry:MISTRAL_SUB_SETTLEMENT/${cause}`);
		this.cause = cause;
	}
}

interface SettlementSeal {
	readonly clock: AcpClock;
	readonly cutoff: number;
	readonly expected: AssistantMessage;
}

const seals = new WeakMap<AssistantMessage, SettlementSeal>();
const sealedHookAnswers = new WeakSet<object>();

export function markSealedHookAnswer(message: AssistantMessage): void {
	sealedHookAnswers.add(message);
}

export function isSealedHookAnswer(message: object): boolean {
	return sealedHookAnswers.has(message);
}

export function sealSettlement(message: AssistantMessage, time: Pick<SettlementSeal, "clock" | "cutoff">): void {
	seals.set(message, { ...time, expected: structuredClone(message) });
}

export function getSettlementSeal(message: AssistantMessage): SettlementSeal | undefined {
	return seals.get(message);
}
