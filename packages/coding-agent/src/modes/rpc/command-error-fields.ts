/**
 * The machine-readable half (`errorCode`, `errorData`) of a command that threw instead of answering: a registry
 * refusal (`switch_session` onto a file another handle holds, senpi#6495) keeps its code and detail on the wire,
 * as the router's own answers do.
 */
import { RpcSessionRegistryError } from "./session-registry-types.ts";

export function commandErrorFields(cause: unknown): { readonly errorCode?: string; readonly errorData?: unknown } {
	if (cause instanceof RpcSessionRegistryError) return { errorCode: cause.code, errorData: cause.detail };
	if (cause instanceof Error && cause.name === "MissingSessionCwdError" && "issue" in cause)
		return { errorCode: "missing_session_cwd", errorData: cause.issue };
	return {};
}
