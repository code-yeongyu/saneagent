import type { RpcUnloadAnswer } from "./rpc-effect-answer-types.ts";
import type { RpcSubscriptionLimitsEvent } from "./rpc-host-lifecycle-types.ts";
import type { RpcProtocolInfo } from "./rpc-protocol-info-types.ts";
import type { RpcSessionState } from "./rpc-session-state-types.ts";
import type { SessionStatusRecord } from "./session-status.ts";

/**
 * Whether the machines a session depends on are reachable (C2, K7; senpi#5652). Only a headless host built with a
 * presence binding reports it: `state` is the owning machine's (the placement's) reachability, `paused` is true while
 * any machine the session waits on is offline, and `held` counts the steps parked until those machines reconnect.
 */
export interface RpcSessionPresence {
	readonly placement: string;
	readonly state: "online" | "offline";
	readonly paused: boolean;
	readonly waitingOn: readonly { readonly machine: string; readonly role: "owner" | "hand" }[];
	readonly held: number;
}

/**
 * Why `detach_connection` still counts a session for the detaching connection (senpi#3283): `turn_running` releases
 * when the session's running turn settles, `host_draining` when the drain releases it.
 */
export type RpcDetachDeferredReason = "turn_running" | "host_draining";

export type RpcHostCommandResponse =
	| {
			id?: string;
			type: "response";
			command: "park_session";
			success: true;
			data: { state: "parked" | "already_parked" | "full" };
	  }
	| {
			id?: string;
			type: "response";
			command: "claim_session";
			success: true;
			data:
				| { claimed: false }
				| { sessionId: string; state: RpcSessionState; attached?: boolean; presence?: RpcSessionPresence };
	  }
	| {
			id?: string;
			type: "response";
			command: "list_hands";
			success: true;
			data: {
				hands: ReadonlyArray<{ device: string; label: string; platform: string; reachable: boolean }>;
				/** Present when the command named a session: its recorded hand, `null` when local. */
				selected?: string | null;
			};
	  }
	| {
			id?: string;
			type: "response";
			command: "select_hand";
			success: true;
			data: { sessionId: string; selected: string | null };
	  }
	| {
			id?: string;
			type: "response";
			command: "cancel_attempt";
			success: true;
			data: { outcome: "cancelled" | "already_complete" | "unknown" };
	  }
	| {
			id?: string;
			type: "response";
			command: "get_protocol_info";
			success: true;
			data: RpcProtocolInfo;
	  }
	| {
			id?: string;
			type: "response";
			command: "open_session";
			success: true;
			data: {
				sessionId: string;
				/** The session's durable id (its file's header id), the id `session_opened`, `list_sessions` and a wake carry (omo#13600). */
				durableSessionId: string;
				state: RpcSessionState;
				attached?: boolean;
				presence?: RpcSessionPresence;
				/** Whether this connection answers the run's prompts (senpi#7572, `prompt_answerer`). */
				answerer?: boolean;
				/** The new run's answer key, in this reply only: keep it in memory, never in a file or the environment. */
				answerKey?: string;
				/** Why nobody can answer the run: the host reopened it after a handover (close and reopen for a new key). */
				answererUnavailable?: "host_handover";
			};
	  }
	| { id?: string; type: "response"; command: "close_session"; success: true; data: Record<string, never> }
	| {
			id?: string;
			type: "response";
			command: "unload_session";
			success: true;
			/** A refusal changes nothing and names why (`reason`, `detail`) and what to do (`action`). */
			data: RpcUnloadAnswer;
	  }
	| {
			id?: string;
			type: "response";
			command: "release_session";
			success: true;
			/**
			 * `attachments`: clients that were still attached (non-zero only with `force`). `dropped`: what an
			 * `interrupt` took out of the queues - delivery ids their sender must redeliver to the next owner,
			 * and the user's queued steer/follow-up text in enqueue order, for the adopting client to handle.
			 */
			data: {
				released: true;
				/** The file of the session that was sealed. */
				session_path: string;
				/** The durable id of the session that was sealed (the id its `session_released` entry records). */
				session_id: string;
				attachments: number;
				dropped: { deliveries: readonly string[]; user_messages: readonly string[] };
			};
	  }
	| {
			id?: string;
			type: "response";
			command: "warm";
			success: true;
			/** `unsupported`: this host's session runtime cannot be warmed from the host process (worker isolates). */
			data: { state: "warmed" | "already_warm" | "unsupported" };
	  }
	| {
			id?: string;
			type: "response";
			command: "find_session";
			success: true;
			/**
			 * Which session file of this host carries the durable id (senpi#6429). `open` says an engine holds it now.
			 * `ambiguous` names no file: two of them carry that id. `unknown`: no session file of this host does.
			 */
			data: import("./find-session.ts").FindSessionAnswer;
	  }
	| {
			id?: string;
			type: "response";
			command: "retire_session";
			success: true;
			/** The session's retirement record; `alreadyRetired` when an earlier retirement is the one kept. */
			data: { retirement: import("../../core/session-retirement.ts").SessionRetirement; alreadyRetired: boolean };
	  }
	| {
			id?: string;
			type: "response";
			command: "detach_connection";
			success: true;
			/**
			 * Sessions that still count this connection: releasing it would end a turn still running (it
			 * releases when the turn settles), or the host is draining. Empty when every attachment is gone.
			 * `deferredReasons` names why each of them still counts it.
			 */
			data: { deferred: string[]; deferredReasons: Record<string, RpcDetachDeferredReason> };
	  }
	| {
			id?: string;
			type: "response";
			command: "get_subscription_limits";
			success: true;
			/** An account nothing has reported for is absent: unknown, never 0%. */
			data: { accounts: ReadonlyArray<Omit<RpcSubscriptionLimitsEvent, "type">> };
	  }
	| {
			id?: string;
			type: "response";
			command: "list_sessions";
			success: true;
			data: {
				sessions: Array<{
					sessionId: string;
					/** The generation currently writing this session, not necessarily the one answering the listing. */
					generation?: number;
					hostInstanceId?: string;
					durableSessionId?: string;
					sessionPath?: string;
					cwd: string;
					name?: string;
					status: "opening" | "open" | "closing" | "closed";
					/** Live client attachments; `0` is a retained session with no client attached. */
					attachments: number;
					/** The session outlives its last attachment; absent from hosts older than this field. */
					retain_on_disconnect?: boolean;
					retirement?: import("../../core/session-retirement.ts").SessionRetirement;
					/** Milliseconds since the session's idle window was last refreshed. */
					idleMs?: number;
					/** The session's tool child (senpi#3566): `none` until its first job, then `live` or `exited`. */
					tool_child?: { state: "none" | "live" | "exited"; generation?: number; pid?: number };
					presence?: RpcSessionPresence;
				}>;
				/**
				 * senpi#7020: present while this host is still taking over a predecessor's sessions after a handoff, so
				 * `sessions` is not yet the whole set: `pending` parks not yet reopened, and whether the predecessor still runs.
				 */
				handover?: { pending: number; predecessor_draining: boolean };
			};
	  }
	| {
			id?: string;
			type: "response";
			command: "subscribe_sessions";
			success: true;
			data: {
				subscriptionId: string;
				snapshot: readonly SessionStatusRecord[];
				seq: number;
				hostGeneration: string;
				hostInstanceId: string;
			};
	  }
	| { id?: string; type: "response"; command: "unsubscribe_sessions"; success: true }
	| {
			id?: string;
			type: "response";
			command: "set_session_context";
			success: true;
			data: { context: Readonly<Record<string, string | number | boolean>> };
	  }
	| { id?: string; type: "response"; command: "set_telemetry_consent"; success: true };
