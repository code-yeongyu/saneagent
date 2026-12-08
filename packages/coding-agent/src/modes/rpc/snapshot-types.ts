import type { SessionEntry } from "../../core/session-manager.ts";
import type { RpcExtensionUIRequest } from "./rpc-question-types.ts";
import type { RpcRemoteOrigin } from "./remote-origin.ts";
import type { RpcSessionState } from "./rpc-session-state-types.ts";

export type RpcSnapshot = {
	readonly state: RpcSessionState;
	readonly entries: SessionEntry[];
	readonly next_before: string | null;
	readonly history_truncated: boolean;
	readonly markerId: string;
};

export type RpcSnapshotMarker = {
	readonly type: "snapshot_marker";
	readonly sessionId: string;
	readonly markerId: string;
};

export type UiRequestChange =
	| {
			readonly type: "ui_request_pending";
			readonly uiRequestId: string;
			readonly method: RpcExtensionUIRequest["method"];
			readonly request: RpcExtensionUIRequest;
	  }
	| {
			readonly type: "ui_request_settled";
			readonly uiRequestId: string;
			readonly disposition: "answered" | "cancelled";
			/** The answering connection's declared origin, only when an answer from such a connection settled it (senpi#5638). */
			readonly answeredBy?: RpcRemoteOrigin;
	  };

export type RpcUiRequestEvent = UiRequestChange & { readonly sessionId: string };
