/**
 * The rule-data language (senpi#6318): a record-dependent method-class rule that is one field lookup, published as data
 * so a forwarder classifies such records itself instead of asking `classify_record` for each one or keeping its own
 * copy of the rule. The engine's classifier for those types is built from this same data, so the published rule and
 * the engine's decision cannot diverge. Published data is never an authorization: the engine re-decides at dispatch.
 *
 * Version 1: read `record[field]`; when it is a string and an own key of `map`, the class is `map[value]`, otherwise
 * `default`.
 */
import type { RpcMethodClass } from "./method-classes.ts";

export const RPC_METHOD_CLASS_RULE_DATA_VERSION = 1;

export interface RpcMethodClassRuleData {
	readonly version: typeof RPC_METHOD_CLASS_RULE_DATA_VERSION;
	readonly field: string;
	readonly map: Readonly<Record<string, RpcMethodClass>>;
	readonly default: RpcMethodClass;
}

export function classifyByRuleData(data: RpcMethodClassRuleData, record: object): RpcMethodClass {
	const value: unknown = Reflect.get(record, data.field);
	return typeof value === "string" && Object.hasOwn(data.map, value)
		? (data.map[value] ?? data.default)
		: data.default;
}
