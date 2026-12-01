import { foldAtLoad, type HistoryReducer } from "../../core/session-history-reduce.ts";
import type { SessionEntry } from "../../core/session-manager.ts";
import {
	CLIENT_ADMISSION_ENTRY,
	type ClientAdmissionRecord,
	clientAdmissionRecordSchema,
} from "./client-admission-record.ts";
import { RPC_EFFECT_ENTRY, type RpcEffectRecord, rpcEffectRecordSchema } from "./effect-record.ts";

/**
 * The RPC receipts a reopened session restores, folded while its file loads (senpi#3968, omo#15434). Reading them with a
 * stream of every entry made each open read and parse the whole transcript twice more, after the load had already seen
 * every entry once. Keyed by durable session id: a transcript carries the receipts of every session it was ever part of.
 */
export interface EffectReceiptHistory {
	readonly switchedBy: Set<string>;
	readonly thinkingBy: Set<string>;
	readonly effects: Map<string, Map<string, RpcEffectRecord>>;
}

export const effectReceiptHistory: HistoryReducer<EffectReceiptHistory> = {
	initial: () => ({ switchedBy: new Set(), thinkingBy: new Set(), effects: new Map() }),
	add: (state, entry: SessionEntry) => {
		if (entry.type === "model_change" && entry.effectId !== undefined) state.switchedBy.add(entry.effectId);
		if (entry.type === "thinking_level_change" && entry.effectId !== undefined) state.thinkingBy.add(entry.effectId);
		if (entry.type !== "custom" || entry.customType !== RPC_EFFECT_ENTRY) return state;
		const parsed = rpcEffectRecordSchema.safeParse(entry.data);
		if (parsed.success) bySession(state.effects, parsed.data.durableSessionId).set(parsed.data.effectId, parsed.data);
		return state;
	},
};

export const admissionReceiptHistory: HistoryReducer<Map<string, Map<string, ClientAdmissionRecord>>> = {
	initial: () => new Map(),
	add: (state, entry: SessionEntry) => {
		if (entry.type !== "custom" || entry.customType !== CLIENT_ADMISSION_ENTRY) return state;
		// A custom entry is opaque transcript data: one that does not parse as an admission (an extension reusing the
		// type, a hand-edited file) is not an admission and must not keep the session from opening.
		const parsed = clientAdmissionRecordSchema.safeParse(entry.data);
		if (parsed.success) bySession(state, parsed.data.durableSessionId).set(parsed.data.clientMessageId, parsed.data);
		return state;
	},
};

foldAtLoad(effectReceiptHistory, admissionReceiptHistory);

function bySession<T>(records: Map<string, Map<string, T>>, durableSessionId: string): Map<string, T> {
	let held = records.get(durableSessionId);
	if (held === undefined) {
		held = new Map();
		records.set(durableSessionId, held);
	}
	return held;
}
