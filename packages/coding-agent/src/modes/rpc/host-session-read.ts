/** `senpi host session read`: transcript entries after a cursor, or the session's context messages. */
import { HOST_EXIT_OK, type HostOutcome } from "./host-outcome.ts";
import type { RpcClient } from "./rpc-client.ts";

export interface HostSessionRead {
	readonly tail?: number;
	readonly since?: string;
	readonly messages: boolean;
}

export async function readHostSession(
	client: RpcClient,
	sessionId: string | undefined,
	request: HostSessionRead,
): Promise<HostOutcome> {
	if (request.messages) {
		const all = await client.getMessages();
		const messages = request.tail === undefined ? all : all.slice(-request.tail);
		return { exitCode: HOST_EXIT_OK, payload: { action: "read", sessionId, messages, count: messages.length } };
	}
	const { entries, leafId } = await client.getEntries(request.since);
	const slice = request.tail === undefined ? entries : entries.slice(-request.tail);
	return {
		exitCode: HOST_EXIT_OK,
		payload: {
			action: "read",
			sessionId,
			entries: slice,
			count: slice.length,
			total: entries.length,
			leafId,
			nextSince: slice.at(-1)?.id ?? request.since ?? null,
			...(request.since !== undefined && { since: request.since }),
		},
	};
}
