/**
 * The running host's own say over a generation handoff (senpi#7044).
 *
 * The older-engine refusal of senpi#7018 runs in the requester, so a requester without it (any client released before
 * it) could hand a newer host down to its older engine. The host now judges the successor itself: before a requester
 * spawns anything it sends `admit_handoff { successor_engine, allow_downgrade? }` on the public socket, and the host
 * answers with the same ordering rule its idle handover applies (`olderEngineDetail`, senpi CalVer only). A host that
 * answers it advertises `handoff_admission` INSTEAD of `generation_handoff`, the capability a client from before the
 * fix reads before it spawns or signals anything, so that client refuses `handoff_unsupported` on its own.
 *
 * `admit_handoff` is answered with `success: true` whatever the verdict, like `begin_handover`:
 * `{ admitted: true }` or `{ refused, detail }`.
 */
import { type EngineBuildIdentity, engineIdentityOf, olderEngineDetail } from "../../core/engine-build-identity.ts";
import { requestOnSocket } from "./host-probe.ts";
import { parseEngineOrdinal } from "./host-protocol-info.ts";

export const ADMIT_HANDOFF_COMMAND = "admit_handoff";

/** A requester's stated engine `{ text, ordinal }`: `undefined` when it sent none, `null` when what it sent is malformed. */
export function parseWireEngine(value: unknown): EngineBuildIdentity | undefined | null {
	if (value === undefined) return undefined;
	if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
	const { text, ordinal } = value as Record<string, unknown>;
	if (typeof text !== "string") return null;
	const parsed = parseEngineOrdinal(ordinal);
	return parsed === undefined ? null : engineIdentityOf(text, parsed);
}

export type HandoffAdmission =
	| { readonly admitted: true }
	| { readonly refused: "older_engine" | "invalid_request"; readonly detail: string };

/** The host's verdict on a successor engine a requester stated, judged against this host's own `engine`. */
export function judgeHandoffAdmission(
	record: Readonly<Record<string, unknown>>,
	engine: EngineBuildIdentity,
): HandoffAdmission {
	const allowDowngrade = record.allow_downgrade;
	if (allowDowngrade !== undefined && typeof allowDowngrade !== "boolean") {
		return { refused: "invalid_request", detail: "allow_downgrade must be a boolean" };
	}
	const successor = parseWireEngine(record.successor_engine);
	if (successor === null) {
		return { refused: "invalid_request", detail: "successor_engine must be { text, ordinal: [y, m, d, n, epoch] }" };
	}
	if (allowDowngrade === true) return { admitted: true };
	const detail =
		successor === undefined
			? `the requester did not state its successor's engine, so it cannot be proven not older than this host's ${engine.text}`
			: olderEngineDetail(successor, engine);
	return detail === undefined ? { admitted: true } : { refused: "older_engine", detail };
}

export function handoffAdmissionResponse(id: unknown, admission: HandoffAdmission): Record<string, unknown> {
	return {
		...(typeof id === "string" && { id }),
		type: "response",
		command: ADMIT_HANDOFF_COMMAND,
		success: true,
		data: admission,
	};
}

/** The host log line for a verdict; an admission by `allow_downgrade` names the override. */
export function handoffAdmissionLogLine(
	record: Readonly<Record<string, unknown>>,
	admission: HandoffAdmission,
	engine: EngineBuildIdentity,
): string {
	if ("refused" in admission) return `handoff admission refused (${admission.refused}): ${admission.detail}`;
	const successor = parseWireEngine(record.successor_engine);
	return record.allow_downgrade === true
		? `handoff admitted by allow_downgrade: successor engine ${successor?.text ?? "unstated"} replaces this host's ${engine.text}`
		: `handoff admitted: successor engine ${successor?.text ?? "unstated"}`;
}

/** Asks the running host to admit `successor`; `undefined` when it gives no usable answer. */
export async function requestHandoffAdmission(
	socket: string,
	successor: EngineBuildIdentity,
	allowDowngrade: boolean,
	timeoutMs: number,
): Promise<HandoffAdmission | undefined> {
	const answer = await requestOnSocket(
		socket,
		{
			type: ADMIT_HANDOFF_COMMAND,
			successor_engine: { text: successor.text, ordinal: successor.ordinal },
			...(allowDowngrade && { allow_downgrade: true }),
		},
		timeoutMs,
	);
	if (typeof answer !== "object" || answer === null) return undefined;
	const { admitted, refused, detail } = answer as Record<string, unknown>;
	if (admitted === true) return { admitted: true };
	if ((refused === "older_engine" || refused === "invalid_request") && typeof detail === "string") {
		return { refused, detail };
	}
	return undefined;
}
