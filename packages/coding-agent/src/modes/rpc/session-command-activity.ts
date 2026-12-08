import { rpcMethodEffect } from "./method-effects.ts";

/** Whether the command itself refreshes activity, apart from attached-client keepalives: every command but a read. */
export function refreshesSessionActivity(command: string): boolean {
	return rpcMethodEffect(command) !== "read";
}
