/**
 * RPC protocol and host lifecycle contracts (senpi#7691): the engine's method-class table that remote attach and relay
 * parity enumerate, the authenticated (challenge-response) socket dial, how many client attachments a host session
 * admits, the JSON event line format, and the host stop budget an embedder's own stop budget must cover.
 */
export {
	describeRpcMethodClasses,
	RPC_METHOD_CLASS,
	type RpcMethodClass,
	type RpcMethodClassesDescription,
} from "../modes/rpc/method-classes.ts";
export { connectAuthenticatedRpcSocket, type RpcKeyOptions } from "../modes/rpc/rpc-auth-client.ts";
export { ClientOccupancy } from "../modes/rpc/host-client-occupancy.ts";
export { toJsonEvent } from "../modes/json-event.ts";
export { DEFAULT_STOP_TIMEOUT_MS, SIGKILL_GRACE_MS, STOP_WAIT_BUDGET_MS } from "../modes/rpc/host-ensure-stop.ts";
export { CHILD_KILL_EXIT_TIMEOUT_MS, CHILD_STOP_TIMEOUT_MS } from "../modes/rpc/host-stop-intent.ts";
export { childStalledStopMaxMs } from "../modes/rpc/host-stalled-evidence.ts";
