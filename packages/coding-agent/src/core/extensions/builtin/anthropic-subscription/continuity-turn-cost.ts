import type { SDKMessage } from "./sdk-boundary.ts";
import { asRecord } from "./stream-protocol.ts";

/** What the retained attempt's SDK `result` reported for the turn: the cache bill of a re-send or delta (senpi#1976). */
export type ContinuityTurnCost = {
	cacheRead?: number;
	cacheWrite?: number;
	inputTokens?: number;
	numTurns?: number;
};

function count(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Reads the last `result` of a turn; fields the SDK did not report stay absent. */
export function continuityTurnCost(messages: readonly SDKMessage[]): ContinuityTurnCost {
	const result = messages.findLast((message) => message.type === "result");
	if (result === undefined) return {};
	const record = asRecord(result);
	const usage = asRecord(record.usage);
	const fields: Array<[keyof ContinuityTurnCost, number | undefined]> = [
		["cacheRead", count(usage.cache_read_input_tokens)],
		["cacheWrite", count(usage.cache_creation_input_tokens)],
		["inputTokens", count(usage.input_tokens)],
		["numTurns", count(record.num_turns)],
	];
	const cost: ContinuityTurnCost = {};
	for (const [name, value] of fields) if (value !== undefined) cost[name] = value;
	return cost;
}
