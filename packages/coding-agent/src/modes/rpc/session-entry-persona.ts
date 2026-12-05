import type { SessionPersona } from "../../core/session-persona.ts";
import { SessionPersonaRefusedError } from "../../core/session-persona-record.ts";
import { frozenProfile, type RpcSessionEntry, RpcSessionRegistryError } from "./session-registry-types.ts";

/**
 * The entry's profile takes the persona its runtime runs under (senpi#7979): an open that named none of a file that
 * records one, or a switch to such a file. The attach check, a hand selection and a park record read the entry's
 * profile, so they see the persona the session really has.
 */
export function adoptRuntimePersona(entry: RpcSessionEntry, persona: SessionPersona | undefined): void {
	if (persona === undefined || persona === entry.profile.persona) return;
	entry.profile = frozenProfile({ ...entry.profile, persona });
}

/**
 * The registry's typed refusal for a persona the session file forbids: another persona keeps the live attach's shape
 * (`session_path_in_use` / `persona_mismatch`); every other reason is an `open_failed` naming it.
 */
export function personaRefusal(cause: unknown): RpcSessionRegistryError | undefined {
	if (!(cause instanceof SessionPersonaRefusedError)) return undefined;
	if (cause.reason === "persona_mismatch")
		return new RpcSessionRegistryError("session_path_in_use", "the session file records another persona", {
			reason: "persona_mismatch",
			action: "open_a_new_session",
		});
	return new RpcSessionRegistryError("open_failed", cause.message, {
		reason: cause.reason,
		...(cause.recordedCwd !== undefined
			? { action: "open_with_recorded_cwd", recordedCwd: cause.recordedCwd }
			: { action: "open_a_new_session" }),
	});
}
