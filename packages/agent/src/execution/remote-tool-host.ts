import { TOOL_RESULT_PLACEHOLDER, type ToolResultMessage } from "@earendil-works/pi-ai";
import type { Transport } from "../transport/transport.ts";
import type { AgentToolCall } from "../types.ts";
import { canonicalJson } from "./canonical-digest.ts";
import type { DeviceFiles } from "./device-files.ts";
import { createRemoteDeviceFiles } from "./remote-device-files.ts";
import type { PlaneHandler } from "./plane.ts";
import { createHandLink, type HandReply, type OpenScopeResult } from "./remote-link.ts";
import type { RemoteInvoke, RemoteTerminal, RemoteToolResult } from "./remote-protocol.ts";
import type { ExecutionScope, ToolHost, ToolHostCall, ToolHostOptions, ToolHostResult } from "./tool-host.ts";

/**
 * Where the hand runs relative to the session. It decides what a call that ended without a result (the hand restarted
 * while it ran) looks like to the model, and is always stated, never inferred:
 * - `split-local`: one machine. Recovery equals today's: the call gets today's placeholder result and is not run again.
 * - `cross-machine`: the endpoint contract. The call is reported as uncertain, never run again.
 */
export type HandPlacement = "split-local" | "cross-machine";

/**
 * A call's execution id from durable turn state (senpi#5867): the canonical JSON of (session scope, turn, the call's
 * block index in the message, tool call id): the same for every brain that dispatches this call of this turn in this
 * session, so a resumed or moved brain reaches the hand's record of it instead of running it again. The index keeps two
 * calls a provider gave one id apart.
 *
 * Precondition: the id is only as durable as `scope.id` (senpi#6043). A coding-agent session binds a scope id derived from
 * its durable session id and root (`bindPipelineWitness`); a loop given no scope falls back to a random one per `Agent`
 * or per batch (`agent.ts`, `agent-loop.ts`), and its ids then hold for that instance only.
 */
export function remoteExecutionId(scope: ExecutionScope, turn: string, index: number, toolCallId: string): string {
	return canonicalJson({ scope: scope.id, turn, index, toolCallId });
}

export interface RemoteToolHostOptions {
	/** The session's end of the link to the hand; lanes are execution scope IDs. */
	readonly transport: Transport;
	readonly placement: HandPlacement;
	/** What the session says about itself; the hand never acts on it (R16). */
	readonly sessionRef?: string;
	readonly mintId?: () => string;
	/**
	 * The planes this session serves to its running calls' nested requests (S31), keyed by plane name (`MODEL_PLANE`).
	 * A request is admitted only while its parent call is live on the lane it came on; absent: every request is refused
	 * `plane_unavailable`.
	 */
	readonly planes?: Readonly<Record<string, PlaneHandler>>;
	/**
	 * The planes a pending device file operation (S40) may host, on its own lane: a two-sided extension's forwarded tool
	 * events (S29), so its handler runs on the loop's copy for a file operation as for a tool call. Absent: none, so
	 * every nested request under a file operation is refused `parent_terminal`.
	 */
	readonly filePlanes?: readonly string[];
	/**
	 * The session's owner epoch (brain/hand S35), read at each transmission (senpi#6034). With it, each scope lane first
	 * raises the hand's floor to the current epoch and dispatches only after the hand acked exactly it, raising it again
	 * once the epoch rose; every invoke, file operation, abort and ack carries the epoch current when it is sent, and a
	 * call refused at an older epoch is re-issued at the current one (see `createHandLink`). Without it, nothing about
	 * epochs is sent (a session that never moves).
	 */
	readonly epoch?: () => number;
	/** The session's prompt surface, read for each batch and sent with every call of it (senpi#6921). */
	readonly promptSurface?: () => string | undefined;
	/** Whether the session's client shows a page inline, read for each batch and sent with every call (senpi#6346). */
	readonly inlineHtml?: () => boolean;
}

function errorResult(text: string): RemoteToolResult {
	return { content: [{ type: "text", text }], details: {}, isError: true };
}

function terminalResult(
	placement: HandPlacement,
	terminal: Pick<RemoteTerminal, "reason" | "uncertain" | "hooksRan">,
): RemoteToolResult {
	if (placement === "split-local")
		return { content: [{ type: "text", text: TOOL_RESULT_PLACEHOLDER }], details: {}, isError: false };
	const { reason, uncertain, hooksRan } = terminal;
	const effects = uncertain ? "Its effects are uncertain." : "It had no effect.";
	return {
		content: [
			{ type: "text", text: `The tool call ended without a result (${reason}) and was not run again. ${effects}` },
		],
		details: { outcome: reason, uncertain, hooksRan },
		isError: true,
	};
}

/**
 * The ToolHost that runs a session's tool calls on a hand (brain/hand split, S27a). The hand resolves, prepares,
 * validates, runs the extensions' `tool_call`/`tool_result` handlers (permission checks among them) and executes each
 * call; this host keeps the loop's side: tool events, the batch's ordering, a forwarded abort and the result messages in
 * source order. A call whose send is refused (the transport closed) becomes an error result, never a retry. The one
 * re-send is on a durable hand's `hello` (see `createHandLink`). `deviceFiles(scope)` reaches the hand's files (S40).
 */
export function createRemoteToolHost(options: RemoteToolHostOptions): ToolHost & {
	deviceFiles(scope: ExecutionScope): DeviceFiles;
	/** Opens the scope's epoch floor before its first call (see `HandLink.openScope`); loop hooks run after it. */
	openScope(scopeId: string, signal?: AbortSignal): Promise<OpenScopeResult>;
	close(): void;
} {
	const mintId = options.mintId ?? (() => crypto.randomUUID());
	const link = createHandLink(options.transport, options.planes ?? {}, options.filePlanes ?? [], options.epoch);

	const resultOf = (reply: HandReply): RemoteToolResult => {
		switch (reply.kind) {
			case "settled":
				return reply.result;
			case "terminal":
				return terminalResult(options.placement, reply.terminal);
			case "refused":
				return errorResult(`The hand refused this tool call: ${reply.reason}`);
			case "aborted":
				return errorResult(reply.sent ? "Tool execution aborted" : "Operation aborted");
			case "unreachable":
				return errorResult(`The hand is unreachable: ${reply.reason}`);
			case "closed":
				// The hand died or was replaced while the call was in flight (omo-service#997). A call it may have received
				// ends as a hand restart with its outcome unknown; one it never received had no effect. Neither runs again.
				return terminalResult(
					options.placement,
					reply.sent
						? { reason: "hand_restarted", uncertain: true, hooksRan: true }
						: { reason: "cancelled", uncertain: false, hooksRan: false },
				);
			case "epoch_refused":
				return errorResult(`The hand refused this session's epoch: ${reply.reason}`);
		}
	};
	/** `accepted`: acknowledges the hand's outcome once the loop took the result message (a no-op for other replies). */
	const dispatch = (
		invoke: RemoteInvoke,
		signal: AbortSignal | undefined,
	): Promise<{ readonly result: RemoteToolResult; readonly accepted: () => void }> =>
		link.dispatch(invoke, signal).then((reply) => ({
			result: resultOf(reply),
			accepted: reply.kind === "settled" || reply.kind === "terminal" ? reply.ack : () => {},
		}));

	return {
		async execute(call: ToolHostCall, hostOptions: ToolHostOptions): Promise<ToolHostResult> {
			const { emit, signal } = hostOptions;
			const batchId = mintId();
			const { turn } = call;
			const promptSurface = options.promptSurface?.();
			const inlineHtml = options.inlineHtml?.();
			const invokeOf = (raw: AgentToolCall, index: number): RemoteInvoke => ({
				kind: "invoke",
				executionId: turn === undefined ? mintId() : remoteExecutionId(call.scope, turn, index, raw.id),
				batchId,
				index,
				scope: call.scope,
				toolCallId: raw.id,
				name: raw.name,
				arguments: raw.arguments,
				...(options.sessionRef === undefined ? {} : { sessionRef: options.sessionRef }),
				...(promptSurface === undefined ? {} : { promptSurface }),
				...(inlineHtml === undefined ? {} : { inlineHtml }),
			});
			const finish = async (raw: AgentToolCall, result: RemoteToolResult): Promise<RemoteToolResult> => {
				await emit({
					type: "tool_execution_end",
					toolCallId: raw.id,
					toolName: raw.name,
					result,
					isError: result.isError,
				});
				return result;
			};
			const outcomes: Promise<{ readonly result: RemoteToolResult; readonly accepted: () => void }>[] = [];
			for (const [index, raw] of call.calls.entries()) {
				await emit({ type: "tool_execution_start", toolCallId: raw.id, toolName: raw.name, args: raw.arguments });
				const outcome = dispatch(invokeOf(raw, index), signal).then(async (reply) => ({
					...reply,
					result: await finish(raw, reply.result),
				}));
				outcomes.push(outcome);
				if (call.mode === "sequential") {
					await outcome;
					if (signal?.aborted) break;
				}
			}
			const replies = await Promise.all(outcomes);
			const results = replies.map((reply) => reply.result);
			const messages: ToolResultMessage[] = [];
			for (const [index, result] of results.entries()) {
				const raw = call.calls[index];
				if (raw === undefined) continue;
				const message: ToolResultMessage = {
					role: "toolResult",
					toolCallId: raw.id,
					toolName: raw.name,
					content: result.content,
					details: result.details,
					...(result.addedToolNames?.length ? { addedToolNames: [...result.addedToolNames] } : {}),
					isError: result.isError,
					timestamp: Date.now(),
				};
				await emit({ type: "message_start", message });
				await emit({ type: "message_end", message });
				// The hand may drop its outcome only once the session durably recorded the result message (senpi#5867); one
				// that was not recorded stays with the hand for a later dispatch or session to recover. Without a durable
				// record (no session), the emitted message is all the loop keeps.
				const accepted = replies[index]?.accepted;
				if (hostOptions.recorded === undefined) accepted?.();
				else
					void hostOptions.recorded(message).then(
						() => accepted?.(),
						() => undefined,
					);
				messages.push(message);
			}
			return {
				messages,
				terminate: results.length > 0 && results.every((result) => result.terminate === true),
			};
		},
		deviceFiles: (scope) => createRemoteDeviceFiles(link, scope, mintId),
		openScope: (scopeId, signal) => link.openScope(scopeId, signal),
		close: () => link.close(),
	};
}
